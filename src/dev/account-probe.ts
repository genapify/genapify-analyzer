// Dev only: the walk through the account pages — signing in, the profile, the settings, and the way out.
//
// It is called from the probe's walk (src/dev/probe.ts) with the probe's own helpers. The walk
// signs in with an account of its own when nobody is signed in, and gives the session back when
// it ends, so the app is left as it was found. An account that was already signed in is never
// signed out.
//
// Two settings change what a run does, for checking that a session survives a restart:
//   VITE_ANALYZER_PROBE_KEEP_SESSION=1   end the run signed in, and delete nothing
//   VITE_ANALYZER_PROBE_REMEMBER=0       do not tick "Keep me signed in"

import { api } from '../lib/ipc';
import type { ProfileInput } from '../lib/types';
import { useApp } from '../store/app';
import { useAuth } from '../store/auth';

export interface ProbeKit {
  step: (name: string, run: () => Promise<void>) => Promise<void>;
  send: (label: string, data: unknown) => Promise<unknown>;
  until: <T>(what: string, check: () => T | null | undefined | false, timeout?: number) => Promise<T>;
  sleep: (ms: number) => Promise<unknown>;
  byText: (selector: string, label: string) => HTMLElement | null;
  text: (el: Element | null | undefined) => string;
  rect: (el: Element | null) => number[] | null;
  setValue: (field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) => void;
  /** An app-level shortcut, as the window hears it. */
  key: (init: KeyboardEventInit) => void;
}

const PROBE = { name: 'Probe', email: 'probe@analyzer.local', password: 'probe-account-1' };
const NEW_PASSWORD = 'probe-account-2';
const OTHER = { name: 'Other', email: 'other@analyzer.local', password: 'other-account-1' };
const GONE = { name: 'Gone', email: 'gone@analyzer.local', password: 'gone-account-1' };
const KEEP = !!import.meta.env.VITE_ANALYZER_PROBE_KEEP_SESSION;
const REMEMBER = import.meta.env.VITE_ANALYZER_PROBE_REMEMBER !== '0';

let signedInByProbe = false;
let accountCreated = false;
/** Accounts the walk made by calling the backend itself. They are removed when it ends. */
const made: string[] = [];

/** What each sign-in was asked for, so that a run can say whether the session was to be kept. */
const logins: { email: string; remember: boolean }[] = [];
const login = api.login;
api.login = (email, password, remember) => {
  logins.push({ email, remember });
  return login(email, password, remember);
};

const flat = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const form = () => document.querySelector<HTMLFormElement>('.auth-form');
const field = (autocomplete: string) => form()?.querySelector<HTMLInputElement>(`input[autocomplete="${autocomplete}"]`) ?? null;
const account = () => useAuth.getState().session?.account;
const ownAccount = () => account()?.email === PROBE.email;
const rows = () => Array.from(document.querySelectorAll('.srow')).map((row) => `${flat(row.querySelector('.srow-label'))} | ${flat(row.querySelector('.srow-control'))}`);
const avatarColour = (selector: string) => document.querySelector<HTMLElement>(selector)?.style.getPropertyValue('--av') ?? null;

async function windowTitle(): Promise<string> {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow().title();
}

/** A small picture, as a profile photo would be. */
function picture(): string {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 96;
  const context = canvas.getContext('2d');
  if (!context) return '';
  context.fillStyle = '#2a64a8';
  context.fillRect(0, 0, 96, 96);
  context.fillStyle = '#ffffff';
  context.fillRect(24, 24, 48, 48);
  return canvas.toDataURL('image/png');
}

/** Opens the project's first notebook when the one that is open has no cells: signing out closes them all. */
async function openSample(): Promise<void> {
  const project = useApp.getState().project;
  const first = project?.notebooks[0];
  if (first && !useApp.getState().nb?.cells.length) await useApp.getState().act(api.openNotebook(`${project!.path}/${first}`));
}

/** Brings up the form for a mode, whichever form is showing. */
async function showForm(kit: ProbeKit, mode: 'signin' | 'register'): Promise<void> {
  const { until, byText } = kit;
  if (mode === 'register') {
    if (!field('name')) byText('.auth-alt .link', 'Create an account')?.click();
    await until('the registration form', () => field('name'));
    return;
  }
  // The registration form has a name field, and the reset form has no password field.
  if (field('name') || !field('current-password')) {
    byText('.auth-alt .link', field('name') ? 'Sign in' : 'Back to sign in')?.click();
    await until('the sign-in form', () => field('current-password') && !field('name'));
  }
}

/** Fills in the sign-in or the registration form and sends it. What the form said when it went wrong, or null. */
async function sendAuth(kit: ProbeKit, mode: 'signin' | 'register', values: { name?: string; email: string; password: string }): Promise<string | null> {
  const { until, setValue } = kit;
  await showForm(kit, mode);
  // The name is only asked for when an account is being created.
  if (mode === 'register') setValue(field('name')!, values.name ?? '');
  setValue(field('username')!, values.email);
  setValue(field(mode === 'register' ? 'new-password' : 'current-password')!, values.password);
  // An error left by an earlier try is still on the page when the next one is sent, so an
  // answer is an error that says something else, or the workspace.
  const stale = flat(form()?.querySelector('.form-error'));
  form()!.querySelector<HTMLElement>('button[type="submit"]')?.click();
  const answer = await until('an answer', () => document.querySelector('.topbar .avatar-btn') ?? Array.from(form()?.querySelectorAll('.form-error') ?? []).find((el) => flat(el) !== stale));
  return answer.classList.contains('form-error') ? flat(answer) : null;
}

/** Signs out the way a person would: from the account menu. Work that is not saved is let go. */
async function signOut(kit: ProbeKit): Promise<void> {
  const { until, byText } = kit;
  document.querySelector<HTMLElement>('.topbar .avatar-btn')?.click();
  (await until('the account menu', () => byText('.menu-item', 'Sign out'))).click();
  const next = await until('the sign-in screen or a question', () => form() ?? document.querySelector('.dialog'));
  if (next.classList.contains('dialog')) {
    byText('.dialog .btn', "Don't save")?.click();
    await until('the sign-in screen', () => form());
  }
}

/** Gets into the app: signs the probe's account in when nobody is, and creates it when it does not exist yet. */
export async function enterAccount(kit: ProbeKit): Promise<void> {
  const { until, send } = kit;
  try {
    await until('the session to be known', () => useAuth.getState().checked);
    const restored = !!useAuth.getState().session;
    if (!restored) {
      await until('the sign-in screen', () => form());
      signedInByProbe = true;
      if (!REMEMBER) form()!.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
      if (await sendAuth(kit, 'signin', PROBE)) {
        accountCreated = true;
        const failed = await sendAuth(kit, 'register', PROBE);
        if (failed) throw new Error(`could not create the probe's account: ${failed}`);
      }
    }
    await openSample();
    await send('account-enter', { restored, created: accountCreated, remember: REMEMBER, account: account()?.email ?? null, logins: [...logins] });
  } catch (err) {
    await send('failed:enter', String(err));
    throw err;
  }
}

/** Gives the session back when the walk is the one that started it. */
export async function leaveAccount(): Promise<void> {
  if (KEEP) return;
  for (const email of made.splice(0)) await api.resetAccount(email).catch(() => undefined);
  if (!signedInByProbe) return;
  const wrong = accountCreated ? await useAuth.getState().deleteAccount() : await useAuth.getState().signOut();
  if (wrong) throw new Error(wrong);
}

/** The settings: every control on every section, the shortcuts, the palette and the window's title. */
async function settings(kit: ProbeKit): Promise<void> {
  const { until, send, byText, sleep, setValue, key } = kit;
  const root = document.documentElement;
  const theme = () => root.dataset.theme ?? null;
  const code = () => getComputedStyle(root).getPropertyValue('--code').trim();
  const open = async () => {
    document.querySelector<HTMLElement>('.topbar .avatar-btn')?.click();
    (await until('the account menu', () => byText('.menu-item span', 'Settings'))).click();
    await until('the settings', () => document.querySelector('.page-main'));
    await sleep(150);
  };
  const back = async () => {
    byText('.topbar .btn', 'Notebook')?.click();
    await until('the notebook', () => document.querySelector('.cols'));
    // An editor mounts when its cell comes into view. A window that is covered is given no
    // frames, so then the walk opens the first few itself.
    await until('an editor', () => {
      if (document.querySelector('.cell .cm-editor')) return true;
      document.querySelectorAll<HTMLElement>('.cell .code.ghost').forEach((ghost) => ghost.click());
      return false;
    });
    await sleep(300);
  };
  const choose = async (label: string) => {
    (await until(`the ${label} choice`, () => byText('.seg button', label))).click();
    await sleep(150);
  };
  const section = async (title: string) => {
    byText('.nav-item', title)?.click();
    await until(`the ${title} section`, () => byText('.page-main h1', title));
    await sleep(150);
  };

  await open();
  await send('settings-open', {
    nav: Array.from(document.querySelectorAll('.page-nav button')).map((button) => `${flat(button)}${button.getAttribute('aria-current') ? ' *' : ''}`),
    title: flat(document.querySelector('.page-main h1')),
    rows: rows(),
    focus: document.activeElement?.className ?? null,
  });
  if (!ownAccount()) {
    await back();
    return;
  }

  // Appearance follows the choice at once.
  const before = { ...useApp.getState().prefs };
  await choose('Dark');
  const dark = theme();
  await choose('System');
  const system = theme();
  await choose('Light');
  const light = theme();

  // The size of code is taken by the cells from the page.
  await choose('16');
  const large = code();
  await back();
  const inCells = getComputedStyle(document.querySelector('.cell .cm-content')!).fontSize;
  await open();
  await choose(String(before.codeSize));

  // Line numbers show in the notebook, which the page covers.
  (await until('the line numbers switch', () => document.querySelector<HTMLElement>('.switch'))).click();
  await back();
  const editors = document.querySelectorAll('.cell .cm-editor').length;
  const withNumbers = document.querySelectorAll('.cell .cm-gutters').length;
  await open();
  document.querySelector<HTMLElement>('.switch')?.click();
  await back();
  const withoutNumbers = document.querySelectorAll('.cell .cm-gutters').length;
  await open();
  await send('settings-general', { dark, system, light, large, inCells, editors, withNumbers, withoutNumbers, prefs: useApp.getState().prefs, saved: localStorage.getItem(`analyzer-prefs-v1:${account()?.id}`) });

  // Recent projects: opening the project again remembers it, and Clear forgets it.
  const opened = await api.openProject(useApp.getState().project!.path);
  useApp.getState().setProject(opened.project);
  useApp.getState().setRecent(opened.recent);
  await openSample();
  await sleep(200);
  const remembered = flat(document.querySelector('.srow-value'));
  const clear = byText('.srow .btn', 'Clear');
  const couldClear = !!clear && !clear.hasAttribute('disabled');
  if (couldClear) {
    clear!.click();
    await until('the recent projects to be forgotten', () => byText('.srow .btn', 'Clear')?.hasAttribute('disabled'));
  }
  await send('settings-recent', { remembered, couldClear, after: flat(document.querySelector('.srow-value')), recent: useApp.getState().recent });

  // The assistant's settings are the assistant's own form, held in the page.
  await section('Assistant');
  await send('settings-assistant', { rows: rows(), fields: Array.from(document.querySelectorAll('.page-main .field > label')).map(flat) });

  // Python: the kernel restarts from here.
  await section('Python');
  const status = flat(document.querySelector('.srow-value'));
  byText('.srow .btn', 'Restart kernel')?.click();
  const restarted = await until('the kernel to restart', () => byText('.toast', 'Python kernel restarted'), 30000).then(
    () => true,
    () => false,
  );
  await send('settings-python', { rows: rows(), status, restarted });

  // About: the list of shortcuts opens from here, and closes on Escape.
  await section('About');
  byText('.srow .btn', 'Show')?.click();
  const sheet = await until('the shortcut sheet', () => document.querySelector('.sheet'), 5000);
  const listsSettings = Array.from(sheet.querySelectorAll('dl div')).some((row) => flat(row).startsWith('Settings'));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  const sheetClosed = await until('the sheet to close', () => !document.querySelector('.sheet'), 5000).then(
    () => true,
    () => false,
  );
  await send('settings-about', { rows: rows(), listsSettings, sheetClosed });

  // Cmd+, closes the settings from a page, and opens them again from the notebook.
  key({ key: ',', metaKey: true });
  await until('the notebook', () => document.querySelector('.cols'));
  const closedByKey = !document.querySelector('.page-main');
  key({ key: ',', metaKey: true });
  await until('the settings', () => document.querySelector('.page-main'));
  await send('settings-key', { closedByKey, title: await windowTitle() });

  // The command palette offers the pages, and the way back.
  key({ key: 'k', metaKey: true });
  const palette = await until('the palette', () => document.querySelector<HTMLInputElement>('.palette-input'));
  setValue(palette, 'profile');
  await sleep(150);
  const offered = Array.from(document.querySelectorAll('.palette-item')).map((el) => `${el.getAttribute('aria-selected')}:${flat(el)}`);
  palette.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await until('the profile', () => document.querySelector('.pid'));
  const profileTitle = await windowTitle();
  key({ key: 'k', metaKey: true });
  const again = await until('the palette again', () => document.querySelector<HTMLInputElement>('.palette-input'));
  setValue(again, 'back to the notebook');
  await sleep(150);
  const offeredOnPage = Array.from(document.querySelectorAll('.palette-item')).map(flat);
  again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await until('the notebook', () => document.querySelector('.cols'));
  await send('settings-palette', { offered, profileTitle, offeredOnPage, page: useApp.getState().page });
}

/** The profile: every field, the photo, the password, and deleting the account. */
async function profilePage(kit: ProbeKit): Promise<void> {
  const { until, send, byText, text, sleep, setValue } = kit;
  const P = '.pform:not(.pwform)';
  // Through another page first, so that the profile starts afresh from the session.
  const open = async () => {
    useApp.getState().openPage('general');
    await until('the settings', () => document.querySelector('.page-main h1'));
    useApp.getState().openPage('profile');
    await until('the profile', () => document.querySelector('.pid'));
    await sleep(150);
  };
  const inputs = () => ({
    name: document.querySelector<HTMLInputElement>(`${P} input[autocomplete="name"]`)!,
    email: document.querySelector<HTMLInputElement>(`${P} input[autocomplete="username"]`)!,
    role: document.querySelector<HTMLInputElement>(`${P} input:not([autocomplete])`)!,
    bio: document.querySelector<HTMLTextAreaElement>(`${P} textarea`)!,
  });
  const dismissToasts = () => document.querySelectorAll<HTMLElement>('.toast .iconbtn').forEach((button) => button.click());
  const fieldErrors = (scope: string) => Array.from(document.querySelectorAll(`${scope} .f-error`)).map(text);

  /** Saves the form, and says what came of it. */
  const save = async (): Promise<{ saved?: boolean; error?: string; fields?: string[] }> => {
    // An error from the last try goes when the field is put right; one that stays is the answer.
    await until('the old errors to clear', () => !document.querySelector(`${P} .f-error`), 1000).catch(() => undefined);
    const stale = text(document.querySelector(`${P} .form-error`));
    const button = await until('the save button', () => {
      const found = byText(`${P} .savebar .btn`, 'Save changes');
      return found && !found.hasAttribute('disabled') ? found : null;
    }, 3000);
    button.click();
    // An error left by an earlier try is still on the page when the next save is sent, so an
    // answer is an error that says something else, or the toast.
    const answer = await until(
      'an answer',
      () => byText('.toast', 'Profile saved') ?? Array.from(document.querySelectorAll(`${P} .form-error`)).find((el) => text(el) !== stale) ?? document.querySelector(`${P} .f-error`),
      6000,
    );
    if (answer.classList.contains('f-error')) return { fields: fieldErrors(P) };
    if (answer.classList.contains('form-error')) return { error: text(answer) };
    return { saved: true };
  };

  await open();
  await send('profile', {
    name: text(document.querySelector('.pid h1')),
    since: text(document.querySelector('.pid-since')),
    groups: Array.from(document.querySelectorAll('.page-main h2')).map(text),
    fields: Array.from(document.querySelectorAll(`${P} .f > label, ${P} .f-label`)).map(text),
  });
  if (!ownAccount()) {
    useApp.getState().closePage();
    return;
  }

  // A name is saved, and shows wherever the account does. It is changed to something else each
  // run, so that there is always a change to save.
  const name = account()!.name === 'Probe Account' ? 'Probe' : 'Probe Account';
  dismissToasts();
  setValue(inputs().name, name);
  const named = await save();
  await send('profile-name', { ...named, name, header: text(document.querySelector('.pid h1')), nav: text(document.querySelector('.nav-account b')), session: account()?.name });

  // An email that is not one is refused; one that another account has is refused by the backend.
  // The other account is made through the sign-in screen, because registering signs whoever registers in.
  await signOut(kit);
  await api.resetAccount(OTHER.email).catch(() => undefined);
  const madeOther = await sendAuth(kit, 'register', OTHER);
  if (!madeOther) made.push(OTHER.email);
  await signOut(kit);
  const backIn = await sendAuth(kit, 'signin', PROBE);
  await open();
  dismissToasts();
  setValue(inputs().email, 'not an email');
  const malformed = await save();
  setValue(inputs().email, OTHER.email);
  const taken = await save();
  // Putting the address back leaves nothing to save, and the account is as it was.
  setValue(inputs().email, PROBE.email);
  await sleep(150);
  const addressBack = { email: inputs().email.value, saveDisabled: byText(`${P} .savebar .btn`, 'Save changes')?.hasAttribute('disabled') ?? null };
  await send('profile-email', { madeOther, backIn, malformed, taken, addressBack, email: account()?.email });

  // The description, with its count. It is put in or taken out, whichever makes a change.
  const bio = account()!.bio ? '' : 'Walks the account pages.';
  dismissToasts();
  setValue(inputs().bio, bio);
  const count = text(document.querySelectorAll(`${P} .f-hint`)[2]);
  const described = await save();
  await send('profile-bio', { bio, count, ...described, session: account()?.bio });

  // The colour behind the initials: the next one along.
  const swatch = (account()!.color + 1) % 6;
  dismissToasts();
  document.querySelectorAll<HTMLElement>('.swatch')[swatch].click();
  await until('the colour to be chosen', () => document.querySelectorAll('.swatch')[swatch].getAttribute('aria-pressed') === 'true');
  const colour = avatarColour('.pid-avatar .avatar');
  const coloured = await save();
  await send('profile-colour', { swatch, colour, ...coloured, session: account()?.color, topbar: avatarColour('.topbar .avatar-btn .avatar') });

  // A photo is kept by the backend, shows wherever the account does, and can be taken away.
  const current = account()!;
  const profile: ProfileInput = { name: current.name, email: current.email, role: current.role, bio: current.bio, color: current.color, avatar: picture() };
  const wrong = await useAuth.getState().saveProfile(profile);
  await open();
  const image = document.querySelector<HTMLImageElement>('.pid-avatar img');
  await until('the photo to load', () => !!image && image.complete && image.naturalWidth > 0, 5000).catch(() => undefined);
  const photo = {
    wrong,
    header: !!image,
    topbar: !!document.querySelector('.topbar .avatar-btn img'),
    width: image?.naturalWidth ?? 0,
    kept: account()?.avatar?.startsWith('data:image/png;base64,') ?? false,
    hasRemove: !!byText('.btnrow .btn', 'Remove'),
  };
  dismissToasts();
  byText('.btnrow .btn', 'Remove')?.click();
  const removed = await save();
  await send('profile-photo', { ...photo, removed, avatar: account()?.avatar ?? null });

  // The password: a wrong one is refused, a right one is changed, and the new one opens the account.
  const openForm = async () => {
    if (document.querySelector('.pwform')) return;
    byText('.srow .btn', 'Change password')?.click();
    await until('the password form', () => document.querySelector('.pwform input'));
  };
  const closeForm = async () => {
    if (!document.querySelector('.pwform')) return;
    byText('.pwform .btn', 'Cancel')?.click();
    await until('the password form to close', () => !document.querySelector('.pwform'));
  };
  const submitPassword = async (from: string, to: string) => {
    await openForm();
    const fields = document.querySelectorAll<HTMLInputElement>('.pwform input');
    setValue(fields[0], from);
    setValue(fields[1], to);
    document.querySelector<HTMLElement>('.pwform button[type="submit"]')?.click();
    const answer = await until('an answer', () => document.querySelector('.pwform .form-error') ?? byText('.toast', 'Password changed') ?? document.querySelector('.pwform .f-error'), 15000);
    if (answer.classList.contains('form-error')) return { error: text(answer) };
    if (answer.classList.contains('f-error')) return { fields: fieldErrors('.pwform') };
    return { changed: true };
  };

  const refused = await submitPassword('not the password', NEW_PASSWORD);
  await closeForm();
  const changed = await submitPassword(PROBE.password, NEW_PASSWORD);
  const closedAfterChange = !document.querySelector('.pwform');
  await signOut(kit);
  const withNew = await sendAuth(kit, 'signin', { ...PROBE, password: NEW_PASSWORD });
  await signOut(kit);
  const withOld = await sendAuth(kit, 'signin', PROBE);
  const backWithNew = await sendAuth(kit, 'signin', { ...PROBE, password: NEW_PASSWORD });
  await open();
  const putBack = await submitPassword(NEW_PASSWORD, PROBE.password);
  await send('profile-password', { refused, changed, closedAfterChange, withNew, withOld, backWithNew, putBack });

  // Deleting an account from its own page: it asks first, and then the account is gone.
  await signOut(kit);
  await api.resetAccount(GONE.email).catch(() => undefined);
  const madeGone = await sendAuth(kit, 'register', GONE);
  await open();
  byText('.srow .btn', 'Delete account')?.click();
  const question = await until('the question', () => document.querySelector('.dialog'));
  const asked = { title: text(question.querySelector('h2')), actions: Array.from(question.querySelectorAll('button')).map(text) };
  byText('.dialog .btn', 'Keep it')?.click();
  await until('the question to close', () => !document.querySelector('.dialog'));
  const kept = !!useAuth.getState().session;
  dismissToasts();
  byText('.srow .btn', 'Delete account')?.click();
  await until('the question again', () => document.querySelector('.dialog'));
  byText('.dialog .btn', 'Delete account')?.click();
  await until('the sign-in screen', () => form());
  const deleted = { signedIn: !!useAuth.getState().session, toasts: Array.from(document.querySelectorAll('.toast')).map(text) };
  const goneSignIn = await sendAuth(kit, 'signin', GONE);
  await send('profile-delete', { madeGone, asked, kept, deleted, goneSignIn });

  // Back in as the probe's own account, with the notebook open again.
  const back = await sendAuth(kit, 'signin', PROBE);
  await openSample();
  useApp.getState().closePage();
  await send('profile-end', { back, account: account()?.email });
}

/** The sign-in screen itself: what it refuses, what it creates, and what it removes. */
async function signIn(kit: ProbeKit): Promise<void> {
  const { until, send, byText, text, sleep, setValue, rect } = kit;
  if (!ownAccount()) {
    await send('account', { skipped: 'another account is signed in' });
    return;
  }
  await signOut(kit);
  await sleep(300);
  await send('account-signin', {
    title: text(form()?.querySelector('h2')),
    lead: text(form()?.querySelector('.auth-lead')),
    fields: Array.from(form()?.querySelectorAll('.f > label') ?? []).map(text),
    side: rect(document.querySelector('.auth-side')),
    form: rect(form()),
    specimen: rect(document.querySelector('.specimen')),
    focus: document.activeElement?.getAttribute('autocomplete'),
  });
  logins.length = 0;

  // A wrong password is refused without saying which part was wrong.
  const wrong = await sendAuth(kit, 'signin', { email: PROBE.email, password: 'not the password' });

  // Unticking the box is passed on, and the account is signed in.
  form()!.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
  await sleep(100);
  const kept = await sendAuth(kit, 'signin', PROBE);
  await send('account-remember', { wrong, kept, logins: [...logins] });
  await signOut(kit);

  // An empty registration is refused field by field.
  byText('.auth-alt .link', 'Create an account')?.click();
  await until('the registration form', () => field('name'));
  form()!.querySelector<HTMLElement>('button[type="submit"]')?.click();
  await sleep(150);
  await send('account-empty', { errors: Array.from(form()?.querySelectorAll('.f-error') ?? []).map(text), focus: document.activeElement?.getAttribute('autocomplete') });

  // A second account is created, and is signed in at once.
  const second = { name: 'Second Probe', email: 'second@analyzer.local', password: 'second-account-1' };
  await api.resetAccount(second.email).catch(() => undefined);
  const created = await sendAuth(kit, 'register', second);
  await sleep(300);
  await send('account-registered', { created, account: account()?.email, notebooks: useApp.getState().nb?.tabs.length });

  // A forgotten password cannot be recovered, so the account is removed and can be made again.
  await signOut(kit);
  byText('.auth-row .link', 'Forgot password?')?.click();
  await until('the reset form', () => byText('.auth-form h2', 'Reset your account'));
  // An email that is no account's is refused, after the question that is asked either way.
  setValue(field('username')!, 'nobody@analyzer.local');
  form()!.querySelector<HTMLElement>('button[type="submit"]')?.click();
  const unknown = await until('the question for an unknown account', () => document.querySelector('.dialog'));
  const unknownTitle = text(unknown.querySelector('h2'));
  byText('.dialog .btn', 'Remove account')?.click();
  const nobody = await until('the refusal', () => form()?.querySelector('.form-error'));
  await send('account-reset-unknown', { asked: unknownTitle, refused: text(nobody) });
  setValue(field('username')!, second.email);
  form()!.querySelector<HTMLElement>('button[type="submit"]')?.click();
  const question = await until('the question', () => document.querySelector('.dialog'));
  await send('account-reset', { title: text(question.querySelector('h2')), actions: Array.from(question.querySelectorAll('button')).map(text) });
  byText('.dialog .btn', 'Remove account')?.click();
  const notice = await until('the notice', () => document.querySelector('.form-notice'));
  await send('account-reset-done', { notice: text(notice), email: field('username')?.value, name: field('name')?.value });

  // Back in as the probe's own account.
  const again = await sendAuth(kit, 'signin', PROBE);
  await openSample();
  await send('account', { again, account: account()?.email, notebooks: useApp.getState().nb?.tabs.length });
}

/** Signing out with work that is not saved: the question, and each of its three answers. */
async function signOutWithWork(kit: ProbeKit): Promise<void> {
  const { until, send, byText, text } = kit;
  if (!ownAccount()) return;
  await openSample();
  const original = useApp.getState().nb?.cells.find((cell) => cell.id === 'c1')?.source ?? '';
  const changed = `${original}\n-- changed by the walk`;
  const makeDirty = async () => {
    await useApp.getState().act(api.setSource('c1', changed));
    await until('the notebook to be unsaved', () => useApp.getState().nb?.dirty);
  };
  const ask = async () => {
    document.querySelector<HTMLElement>('.topbar .avatar-btn')?.click();
    (await until('the account menu', () => byText('.menu-item', 'Sign out'))).click();
    return until('the question', () => document.querySelector('.dialog'));
  };
  const source = () => useApp.getState().nb?.cells.find((cell) => cell.id === 'c1')?.source;

  // Calling the question off changes nothing.
  await makeDirty();
  const question = await ask();
  const asked = { title: text(question.querySelector('h2')), body: text(question.querySelector('p')), actions: Array.from(question.querySelectorAll('button')).map(text) };
  byText('.dialog .btn', 'Cancel')?.click();
  await until('the question to close', () => !document.querySelector('.dialog'));
  await send('signout-cancel', { asked, signedIn: !!useAuth.getState().session, dirty: !!useApp.getState().nb?.dirty, tabs: useApp.getState().nb?.tabs.length });

  // Not saving it signs out, and the change is gone.
  await ask();
  byText('.dialog .btn', "Don't save")?.click();
  await until('the sign-in screen', () => form());
  const signedOut = !useAuth.getState().session;
  await sendAuth(kit, 'signin', PROBE);
  const afterDiscard = { tabs: useApp.getState().nb?.tabs.map((tab) => tab.name), cells: useApp.getState().nb?.cells.length };
  await openSample();
  await send('signout-discard', { signedOut, afterDiscard, unchanged: source() === original });

  // Saving signs out too, and the change is in the file.
  await makeDirty();
  await ask();
  byText('.dialog .btn', 'Save all')?.click();
  await until('the sign-in screen', () => form());
  await sendAuth(kit, 'signin', PROBE);
  await openSample();
  const saved = source() === changed;
  // The sample notebook is put back as it was.
  await useApp.getState().act(api.setSource('c1', original));
  await useApp.getState().act(api.saveNotebook());
  await send('signout-save', { saved, restored: source() === original && !useApp.getState().nb?.dirty });
}

/** The account's part of the walk. */
export async function accountSteps(kit: ProbeKit): Promise<void> {
  await kit.step('leave', async () => {
    // The way out of a session that a run was asked to keep: the account is deleted.
    if (!ownAccount()) return;
    await kit.send('account-left', { wrong: await useAuth.getState().deleteAccount() });
  });
  await kit.step('settings', () => settings(kit));
  await kit.step('profile', () => profilePage(kit));
  await kit.step('account', () => signIn(kit));
  await kit.step('signout', () => signOutWithWork(kit));
}
