// The signed-in account: who they are, their password, and the way out.

import { useState, type CSSProperties, type FormEvent } from 'react';
import { open } from '@tauri-apps/plugin-dialog';

import { emailError, formatDay, formatMoment, formatMonth, nameError, passwordError } from '../lib/account';
import * as actions from '../lib/actions';
import { useDialog } from '../lib/dialog';
import { errorText } from '../lib/errors';
import { squarePhoto } from '../lib/photo';
import type { Account, ProfileInput, Session } from '../lib/types';
import { useApp } from '../store/app';
import { useAuth } from '../store/auth';
import { Avatar, AVATAR_COLORS } from './Avatar';
import { FieldGroup, FormError, Group, PasswordField, Row, Strength, TextAreaField, TextField } from './forms';

const ROLE_LIMIT = 80;
const BIO_LIMIT = 240;

type ProfileErrors = Partial<Record<'name' | 'email' | 'role' | 'bio', string>>;
type PasswordErrors = Partial<Record<'current' | 'next', string>>;

const profileOf = (account: Account): ProfileInput => ({
  name: account.name,
  email: account.email,
  role: account.role,
  bio: account.bio,
  color: account.color,
  avatar: account.avatar,
});

function profileErrors(form: ProfileInput): ProfileErrors {
  const errors: ProfileErrors = {};
  const name = nameError(form.name);
  if (name) errors.name = name;
  const email = emailError(form.email);
  if (email) errors.email = email;
  if ([...form.role.trim()].length > ROLE_LIMIT) errors.role = `Keep the role to ${ROLE_LIMIT} characters or fewer.`;
  if ([...form.bio.trim()].length > BIO_LIMIT) errors.bio = `Keep the description to ${BIO_LIMIT} characters or fewer.`;
  return errors;
}

export function ProfilePage() {
  const session = useAuth((s) => s.session);
  // The page is only shown to someone signed in; without an account there is nothing to draw.
  return session ? <Profile session={session} /> : null;
}

function Profile({ session }: { session: Session }) {
  const { account } = session;
  const saveProfile = useAuth((s) => s.saveProfile);
  const changePassword = useAuth((s) => s.changePassword);
  const deleteAccount = useAuth((s) => s.deleteAccount);
  const toast = useApp((s) => s.toast);

  const [form, setForm] = useState(() => profileOf(account));
  const [errors, setErrors] = useState<ProfileErrors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [editing, setEditing] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [passwordErrors, setPasswordErrors] = useState<PasswordErrors>({});
  const [passwordFailure, setPasswordFailure] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);

  function set<K extends keyof ProfileInput>(key: K, value: ProfileInput[K]) {
    setForm((was) => ({ ...was, [key]: value }));
    setErrors((was) => {
      if (!(key in was)) return was;
      const rest = { ...was };
      delete rest[key as keyof ProfileErrors];
      return rest;
    });
  }

  const changed = (Object.keys(form) as (keyof ProfileInput)[]).some((key) => form[key] !== account[key]);

  const pickPhoto = async () => {
    let path: string | null;
    try {
      path = await open({ title: 'Choose a profile photo', filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }] });
    } catch (err) {
      setFailure(errorText(err));
      return;
    }
    if (typeof path !== 'string') return;
    try {
      set('avatar', await squarePhoto(path));
      setFailure(null);
    } catch (err) {
      setFailure(errorText(err));
    }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const found = profileErrors(form);
    setErrors(found);
    if (Object.keys(found).length) return;
    setSaving(true);
    const wrong = await saveProfile(form);
    setSaving(false);
    setFailure(wrong);
    if (!wrong) toast('info', 'Profile saved');
  };

  const closePassword = () => {
    setEditing(false);
    setCurrent('');
    setNext('');
    setPasswordErrors({});
    setPasswordFailure(null);
  };

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    const found: PasswordErrors = {};
    if (!current) found.current = 'Enter your current password.';
    const tooShort = passwordError(next);
    if (tooShort) found.next = tooShort;
    setPasswordErrors(found);
    if (Object.keys(found).length) return;
    setChanging(true);
    const wrong = await changePassword(current, next);
    setChanging(false);
    if (wrong) {
      setPasswordFailure(wrong);
      return;
    }
    closePassword();
    toast('info', 'Password changed');
  };

  const remove = async () => {
    const answer = await useDialog.getState().ask({
      title: `Delete the account ${account.email}?`,
      body: 'Your profile and password are removed from this Mac, and you are signed out. Notebooks, data and projects are not touched.',
      actions: [{ id: 'delete', label: 'Delete account', kind: 'danger' }],
      cancel: 'Keep it',
    });
    if (answer !== 'delete') return;
    const wrong = await deleteAccount();
    toast(wrong ? 'error' : 'info', wrong ?? 'The account was deleted');
  };

  return (
    <>
      <header className="pid">
        <button type="button" className="pid-avatar" onClick={() => void pickPhoto()} aria-label="Choose a profile photo" title="Choose a profile photo">
          <Avatar account={{ ...account, color: form.color, avatar: form.avatar }} size={72} />
        </button>
        <div className="pid-text">
          <h1>{account.name}</h1>
          <p>{account.email}</p>
          <p className="pid-since">Member since {formatMonth(account.created_at)}</p>
        </div>
      </header>

      <form className="sgroup" onSubmit={(e) => void save(e)} noValidate>
        <h2>Profile</h2>
        <p className="sgroup-hint">How you appear in Analyzer.</p>
        <div className="pform">
          <TextField label="Name" value={form.name} onChange={(value) => set('name', value)} autoComplete="name" error={errors.name} />
          <TextField label="Email" type="email" value={form.email} onChange={(value) => set('email', value)} autoComplete="username" hint="You sign in with this." error={errors.email} />
          <TextField label="Role" value={form.role} onChange={(value) => set('role', value)} hint="Optional. For example, Data analyst." maxLength={ROLE_LIMIT} error={errors.role} />
          <TextAreaField
            label="About"
            value={form.bio}
            onChange={(value) => set('bio', value)}
            rows={3}
            maxLength={BIO_LIMIT}
            hint={`${[...form.bio].length} of ${BIO_LIMIT} characters.`}
            error={errors.bio}
          />
          <FieldGroup label="Photo" hint="A small picture, kept with your account on this Mac.">
            <div className="btnrow">
              <button className="btn" type="button" onClick={() => void pickPhoto()}>
                Choose photo
              </button>
              {form.avatar && (
                <button className="btn" type="button" onClick={() => set('avatar', null)}>
                  Remove
                </button>
              )}
            </div>
          </FieldGroup>
          <FieldGroup label="Colour" hint={form.avatar ? 'Behind your initials, when there is no photo.' : 'Behind your initials.'}>
            <div className="swatches" role="group" aria-label="Avatar colour">
              {AVATAR_COLORS.map((color, index) => (
                <button
                  key={color}
                  type="button"
                  className="swatch"
                  style={{ '--av': color } as CSSProperties}
                  aria-pressed={form.color === index}
                  aria-label={`Colour ${index + 1}`}
                  onClick={() => set('color', index)}
                />
              ))}
            </div>
          </FieldGroup>
          {failure && <FormError>{failure}</FormError>}
          <div className="savebar">
            <button className="btn primary" type="submit" disabled={!changed || saving}>
              {saving ? 'Saving' : 'Save changes'}
            </button>
            {changed && (
              <button
                className="btn"
                type="button"
                onClick={() => {
                  setForm(profileOf(account));
                  setErrors({});
                  setFailure(null);
                }}
              >
                Discard
              </button>
            )}
          </div>
        </div>
      </form>

      <Group title="Security">
        <Row label="Password" hint={`Last changed ${formatDay(account.password_changed_at)}.`}>
          <button className="btn" type="button" aria-expanded={editing} onClick={() => (editing ? closePassword() : setEditing(true))}>
            Change password
          </button>
        </Row>
        {editing && (
          <form className="pform pwform" onSubmit={(e) => void submitPassword(e)} noValidate>
            <PasswordField label="Current password" value={current} onChange={setCurrent} autoComplete="current-password" autoFocus error={passwordErrors.current} />
            <PasswordField label="New password" value={next} onChange={setNext} autoComplete="new-password" hint="At least 8 characters." error={passwordErrors.next}>
              <Strength value={next} />
            </PasswordField>
            {passwordFailure && <FormError>{passwordFailure}</FormError>}
            <div className="savebar">
              <button className="btn primary" type="submit" disabled={changing}>
                {changing ? 'Changing' : 'Change password'}
              </button>
              <button className="btn" type="button" onClick={closePassword}>
                Cancel
              </button>
            </div>
          </form>
        )}
        <Row label="Session" hint={`Signed in since ${formatMoment(session.since)}. Signing out closes every open notebook.`}>
          <button className="btn" type="button" onClick={() => void actions.signOut()}>
            Sign out
          </button>
        </Row>
      </Group>

      <Group title="Danger">
        <Row label="Delete account" hint="Removes your profile and password from this Mac. Notebooks, data and projects are not touched.">
          <button className="btn danger" type="button" onClick={() => void remove()}>
            Delete account
          </button>
        </Row>
      </Group>
    </>
  );
}
