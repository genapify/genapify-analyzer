// What the account forms accept, and how an account's details are shown.

import { describe, expect, it } from 'vitest';

import { authProblem, emailError, formatDay, formatMoment, formatMonth, initials, nameError, passwordError, passwordStrength } from './account';

describe('an email', () => {
  it('is accepted with a local part and a dotted domain', () => {
    for (const email of ['ada@example.com', ' ada@Example.COM ', 'ada.lovelace+tag@sub.example.co.uk', "o'connor@example.org"]) {
      expect(emailError(email), email).toBeNull();
    }
  });

  it('is refused without one', () => {
    for (const email of ['', '   ', 'ada', 'ada@', '@example.com', 'ada@example', 'ada@.com', 'ada@example.', 'ada@ex..ample.com', 'ada @example.com', 'a@b@c.com']) {
      expect(emailError(email), email).toBe('Enter an email address, like name@example.com.');
    }
  });
});

describe('a name', () => {
  it('is needed, and is kept to eighty characters', () => {
    expect(nameError('  ')).toBe('Enter your name.');
    expect(nameError(' Ada Lovelace ')).toBeNull();
    expect(nameError('a'.repeat(80))).toBeNull();
    expect(nameError('a'.repeat(81))).toBe('Keep the name to 80 characters or fewer.');
  });
});

describe('a password', () => {
  it('is at least eight characters, and at most 128', () => {
    expect(passwordError('sevench')).toBe('Use at least 8 characters.');
    expect(passwordError('eightchr')).toBeNull();
    expect(passwordError('a'.repeat(128))).toBeNull();
    expect(passwordError('a'.repeat(129))).toBe('Keep the password to 128 characters or fewer.');
  });

  it('is scored by its length, and a little by its variety', () => {
    expect(passwordStrength('short').score).toBe(0);
    expect(passwordStrength('password').label).toBe('Too common');
    expect(passwordStrength('12345678').label).toBe('Too common');
    expect(passwordStrength('eightchr')).toEqual({ score: 1, label: 'Weak' });
    expect(passwordStrength('eightchr1')).toEqual({ score: 2, label: 'Fair' });
    expect(passwordStrength('tenletters')).toEqual({ score: 2, label: 'Fair' });
    expect(passwordStrength('twelvechars1')).toEqual({ score: 3, label: 'Good' });
    expect(passwordStrength('Fourteenchars')).toEqual({ score: 3, label: 'Good' });
    expect(passwordStrength('Fourteenchars1')).toEqual({ score: 4, label: 'Strong' });
  });
});

describe('the sign-in form', () => {
  it('asks for a name only when an account is being created', () => {
    expect(authProblem('register', 'name', '')).toBe('Enter your name.');
    expect(authProblem('signin', 'name', '')).toBeNull();
    expect(authProblem('reset', 'name', '')).toBeNull();
  });

  it('asks for a password unless the account is being reset', () => {
    expect(authProblem('signin', 'password', '')).toBe('Enter your password.');
    expect(authProblem('signin', 'password', 'anything')).toBeNull();
    expect(authProblem('register', 'password', 'short')).toBe('Use at least 8 characters.');
    expect(authProblem('reset', 'password', '')).toBeNull();
  });

  it('always asks for an email that is one', () => {
    for (const mode of ['signin', 'register', 'reset'] as const) {
      expect(authProblem(mode, 'email', 'ada@example')).toBe('Enter an email address, like name@example.com.');
      expect(authProblem(mode, 'email', 'ada@example.com')).toBeNull();
    }
  });
});

describe('initials', () => {
  it('take two letters from one word, and the first and last of several', () => {
    expect(initials('Ada Lovelace')).toBe('AL');
    expect(initials('  grace   hopper ')).toBe('GH');
    expect(initials('Jean-Luc Picard')).toBe('JP');
    expect(initials('Ada Byron King-Noel')).toBe('AK');
    expect(initials('ada')).toBe('AD');
    expect(initials('')).toBe('?');
  });

  it('are the characters themselves where a word is not Latin', () => {
    expect(initials('王芳')).toBe('王芳');
    expect(initials('王 芳')).toBe('王芳');
  });
});

describe('a date', () => {
  // A local time, so that the test says the same thing in any time zone.
  const seconds = new Date(2026, 11, 26, 20, 31).getTime() / 1000;

  it('is written in English, whatever the system uses', () => {
    expect(formatDay(seconds)).toBe('26 December 2026');
    expect(formatMonth(seconds)).toBe('December 2026');
  });

  it('is the time of day for today, and the date as well for any other day', () => {
    // Today's own clock time, so that the test says the same thing on any day.
    const today = new Date();
    today.setHours(20, 31, 0, 0);
    expect(formatMoment(today.getTime() / 1000)).toBe('20:31');
    expect(formatMoment(Date.now() / 1000)).toMatch(/^\d{2}:\d{2}$/);
    expect(formatMoment(Date.now() / 1000 - 3 * 86400)).toMatch(/^\d{1,2} [A-Z][a-z]+ \d{4}, \d{2}:\d{2}$/);
  });
});
