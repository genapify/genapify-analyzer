// Sign in, create an account, or reset one. Shown in place of the workspace until someone is signed in.

import { useEffect, useRef, useState, type FormEvent } from 'react';

import { authProblem, type AuthField, type AuthMode } from '../lib/account';
import { useDialog } from '../lib/dialog';
import { useApp } from '../store/app';
import { useAuth } from '../store/auth';
import { FormError, PasswordField, Strength, TextField } from './forms';
import { ThemeButton } from './ui';

type Mode = AuthMode;
type Field = AuthField;
type Errors = Partial<Record<Field, string>>;

const COPY: Record<Mode, { title: string; lead: string; submit: string; busy: string }> = {
  signin: { title: 'Sign in', lead: 'Use the account you created on this Mac.', submit: 'Sign in', busy: 'Signing in' },
  register: { title: 'Create your account', lead: 'It stays on this Mac. Nothing is sent anywhere.', submit: 'Create account', busy: 'Creating the account' },
  reset: {
    title: 'Reset your account',
    lead: 'Analyzer cannot recover a password. It can remove the account from this Mac, so that you can create it again with the same email. Your notebooks and data stay where they are.',
    submit: 'Remove account',
    busy: 'Removing the account',
  },
};

const FIELDS: Field[] = ['name', 'email', 'password'];

export function AuthScreen() {
  const signIn = useAuth((s) => s.signIn);
  const register = useAuth((s) => s.register);
  const resetAccount = useAuth((s) => s.resetAccount);
  const version = useApp((s) => s.version);

  const [mode, setMode] = useState<Mode>('signin');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(true);
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);

  // After a send that found fields wrong, the first of them takes the caret, so it can be put right at once.
  useEffect(() => {
    if (refused) formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [refused]);

  const values: Record<Field, string> = { name, email, password };

  /** Goes to another form, keeping the email and forgetting the rest. */
  const go = (next: Mode) => {
    setMode(next);
    setPassword('');
    setErrors({});
    setFailure(null);
    setNotice(null);
  };

  /** Changes a field, and clears the error on it as soon as it is right. */
  const edit = (field: Field, value: string) => {
    if (field === 'name') setName(value);
    else if (field === 'email') setEmail(value);
    else setPassword(value);
    setErrors((was) => {
      if (!was[field]) return was;
      const wrong = authProblem(mode, field, value);
      if (wrong) return { ...was, [field]: wrong };
      const rest = { ...was };
      delete rest[field];
      return rest;
    });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const found: Errors = {};
    for (const field of FIELDS) {
      const wrong = authProblem(mode, field, values[field]);
      if (wrong) found[field] = wrong;
    }
    setErrors(found);
    setFailure(null);
    if (Object.keys(found).length) {
      setRefused((was) => was + 1);
      return;
    }

    if (mode === 'reset') {
      const answer = await useDialog.getState().ask({
        title: `Remove the account ${email.trim()}?`,
        body: 'Its profile and password are deleted from this Mac. Your notebooks and data are not touched.',
        actions: [{ id: 'remove', label: 'Remove account', kind: 'danger' }],
        cancel: 'Keep it',
      });
      if (answer !== 'remove') return;
    }

    setBusy(true);
    const wrong = mode === 'signin' ? await signIn(email, password, remember) : mode === 'register' ? await register(name, email, password, remember) : await resetAccount(email);
    setBusy(false);
    if (wrong) {
      setFailure(wrong);
      return;
    }
    if (mode === 'reset') {
      go('register');
      setNotice('The account was removed. Create it again to carry on.');
    }
  };

  return (
    <div className="auth">
      <aside className="auth-side">
        <div className="auth-bar" data-tauri-drag-region>
          <span className="brand">
            <span className="mark" />
            Analyzer
          </span>
        </div>
        <div className="auth-pitch">
          <h1>Every answer comes with the cells that made it.</h1>
          <p>SQL and Python cells share one DuckDB engine. Run one, and everything that depends on it runs.</p>
          <Specimen />
        </div>
        {version && <p className="auth-foot">Version {version}</p>}
      </aside>

      <main className="auth-main">
        <div className="auth-bar" data-tauri-drag-region>
          <ThemeButton />
        </div>
        {/* A form of its own for each mode, so the first field of the new one takes the caret. */}
        <form ref={formRef} className="auth-form" key={mode} onSubmit={(e) => void submit(e)} noValidate>
          <h2>{COPY[mode].title}</h2>
          <p className="auth-lead">{COPY[mode].lead}</p>
          {notice && (
            <p className="form-notice" role="status">
              {notice}
            </p>
          )}

          {mode === 'register' && <TextField label="Name" value={name} onChange={(value) => edit('name', value)} autoComplete="name" autoFocus error={errors.name} />}
          <TextField label="Email" type="email" value={email} onChange={(value) => edit('email', value)} autoComplete="username" autoFocus={mode !== 'register' && !email} error={errors.email} />
          {mode !== 'reset' && (
            <PasswordField
              label="Password"
              value={password}
              onChange={(value) => edit('password', value)}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              autoFocus={mode === 'signin' && !!email}
              error={errors.password}
              hint={mode === 'register' ? 'At least 8 characters.' : undefined}
            >
              {mode === 'register' && <Strength value={password} />}
            </PasswordField>
          )}

          {mode === 'signin' && (
            <div className="auth-row">
              <label className="check">
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                Keep me signed in
              </label>
              <button type="button" className="link" onClick={() => go('reset')}>
                Forgot password?
              </button>
            </div>
          )}

          {failure && <FormError>{failure}</FormError>}

          <button type="submit" className={`btn ${mode === 'reset' ? 'danger' : 'primary'} auth-submit`} disabled={busy}>
            {busy && <i className="glyph g-running" aria-hidden="true" />}
            {busy ? COPY[mode].busy : COPY[mode].submit}
          </button>

          <p className="auth-alt">
            {mode === 'signin' && (
              <>
                New to Analyzer?{' '}
                <button type="button" className="link" onClick={() => go('register')}>
                  Create an account
                </button>
              </>
            )}
            {mode === 'register' && (
              <>
                Already have an account?{' '}
                <button type="button" className="link" onClick={() => go('signin')}>
                  Sign in
                </button>
              </>
            )}
            {mode === 'reset' && (
              <button type="button" className="link" onClick={() => go('signin')}>
                Back to sign in
              </button>
            )}
          </p>
        </form>
      </main>
    </div>
  );
}

/** A cell of the sample notebook, drawn as the app draws it. It is a picture of the product, not something to read. */
function Specimen() {
  const regions: [string, number][] = [
    ['North', 62],
    ['West', 46],
    ['East', 36],
    ['South', 30],
    ['Central', 18],
  ];
  return (
    <div className="cell sql specimen" aria-hidden="true">
      <div className="cellhead">
        <span className="kind sql">sql</span>
        <span className="cname">top_regions</span>
        <span className="sp" />
        <span className="st">
          <i className="glyph g-ok" />
          12 ms
        </span>
      </div>
      <pre className="specimen-code">
        <span className="kw">SELECT</span> region, <span className="fn">round</span>(<span className="fn">sum</span>(amount)) <span className="kw">AS</span> revenue{'\n'}
        <span className="kw">FROM</span> sales_2026{'\n'}
        <span className="kw">GROUP BY</span> 1 <span className="kw">ORDER BY</span> 2 <span className="kw">DESC</span>
      </pre>
      <div className="specimen-chart">
        {regions.map(([region, share]) => (
          <div key={region}>
            <i style={{ height: `${share}%` }} />
            <span>{region}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
