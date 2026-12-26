// What counts as a name, an email and a password, and how an account's details are shown.
// The backend checks the same things; these are here so a form can say so at once.

export const EMAIL_HINT = 'Enter an email address, like name@example.com.';

/** What is wrong with an email, or null when it is one. */
export function emailError(value: string): string | null {
  const email = value.trim().toLowerCase();
  const parts = email.split('@');
  if (parts.length !== 2) return EMAIL_HINT;
  const [local, domain] = parts;
  const ok =
    local.length > 0 &&
    domain.includes('.') &&
    !domain.startsWith('.') &&
    !domain.endsWith('.') &&
    !domain.includes('..') &&
    !/\s/.test(email) &&
    email.length <= 254;
  return ok ? null : EMAIL_HINT;
}

export function nameError(value: string): string | null {
  const name = value.trim();
  if (!name) return 'Enter your name.';
  if ([...name].length > 80) return 'Keep the name to 80 characters or fewer.';
  return null;
}

export function passwordError(value: string): string | null {
  const length = [...value].length;
  if (length < 8) return 'Use at least 8 characters.';
  if (length > 128) return 'Keep the password to 128 characters or fewer.';
  return null;
}

// ---- The sign-in form ----

export type AuthMode = 'signin' | 'register' | 'reset';
export type AuthField = 'name' | 'email' | 'password';

/** What is wrong with one field of the form in `mode`, or null when nothing is. A field the form does not ask for is always right. */
export function authProblem(mode: AuthMode, field: AuthField, value: string): string | null {
  if (field === 'name') return mode === 'register' ? nameError(value) : null;
  if (field === 'email') return emailError(value);
  if (mode === 'reset') return null;
  return mode === 'register' ? passwordError(value) : value ? null : 'Enter your password.';
}

// Passwords that are guessed first, however long they are.
const COMMON = new Set([
  'password', 'password1', 'password123', 'passw0rd', '12345678', '123456789', '1234567890', 'qwertyui', 'qwerty123', 'qwertyuiop',
  'letmein1', 'welcome1', 'admin123', 'iloveyou', 'football', 'baseball', 'sunshine', 'princess', 'dragon12', 'monkey12', 'abc12345',
  'trustno1', 'whatever', 'starwars', 'superman', 'batman12', 'master12', 'shadow12', 'michael1', 'jennifer', 'computer',
]);

const LABELS = ['Too short', 'Weak', 'Fair', 'Good', 'Strong'];

/**
 * How strong a password is, from 0 to 4. Length counts most; a mix of letters, digits and
 * symbols helps a little. It is a rough guide for the person choosing, not a guarantee.
 */
export function passwordStrength(value: string): { score: number; label: string } {
  if ([...value].length < 8) return { score: 0, label: LABELS[0] };
  if (COMMON.has(value.toLowerCase())) return { score: 1, label: 'Too common' };
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((pattern) => pattern.test(value)).length;
  const length = [...value].length;
  const score = 1 + (length >= 10 || kinds >= 2 ? 1 : 0) + (length >= 12 && kinds >= 2 ? 1 : 0) + (length >= 14 && kinds >= 3 ? 1 : 0);
  return { score, label: LABELS[score] };
}

/** The letters that stand for a name on an avatar: two from one word, or the first and last of several. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const first = (word: string) => [...word][0] ?? '';
  const letters = words.length === 1 ? [...words[0]].slice(0, 2) : [first(words[0]), first(words[words.length - 1])];
  return letters.join('').toUpperCase();
}

const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
const month = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric' });

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

/** A time of day for today, or a date and a time for any other day. */
export function formatMoment(seconds: number): string {
  const date = new Date(seconds * 1000);
  return sameDay(date, new Date()) ? time.format(date) : `${day.format(date)}, ${time.format(date)}`;
}

export function formatDay(seconds: number): string {
  return day.format(new Date(seconds * 1000));
}

export function formatMonth(seconds: number): string {
  return month.format(new Date(seconds * 1000));
}
