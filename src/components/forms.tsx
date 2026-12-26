// The pieces forms are made of: a labelled field, a password field, and what a settings row holds.

import { useId, useState, type ReactNode } from 'react';
import { Eye, EyeOff } from 'lucide-react';

import { passwordStrength } from '../lib/account';

interface FieldProps {
  label: string;
  hint?: ReactNode;
  error?: string;
  /** The label names a set of controls rather than one, so it is not attached to an input. */
  plain?: boolean;
  children: (props: { id: string; describedBy?: string; invalid: boolean }) => ReactNode;
}

/** A label, the control under it, and the hint or the error that goes with it. */
function Field({ label, hint, error, plain, children }: FieldProps) {
  const id = useId();
  const describedBy = [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(' ') || undefined;
  return (
    <div className="f">
      {plain ? <span className="f-label">{label}</span> : <label htmlFor={id}>{label}</label>}
      {children({ id, describedBy, invalid: !!error })}
      {hint && (
        <small id={`${id}-hint`} className="f-hint">
          {hint}
        </small>
      )}
      {error && (
        <p id={`${id}-error`} className="f-error">
          {error}
        </p>
      )}
    </div>
  );
}

/** A labelled set of controls: buttons, swatches, anything that is not a single input. */
export function FieldGroup({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <Field label={label} hint={hint} plain>
      {() => children}
    </Field>
  );
}

interface TextFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: 'text' | 'email';
  autoComplete?: string;
  placeholder?: string;
  hint?: ReactNode;
  error?: string;
  autoFocus?: boolean;
  maxLength?: number;
}

export function TextField({ label, value, onChange, type = 'text', hint, error, ...rest }: TextFieldProps) {
  return (
    <Field label={label} hint={hint} error={error}>
      {({ id, describedBy, invalid }) => (
        <input {...rest} id={id} type={type} value={value} aria-invalid={invalid || undefined} aria-describedby={describedBy} onChange={(e) => onChange(e.target.value)} />
      )}
    </Field>
  );
}

interface TextAreaFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  rows?: number;
  hint?: ReactNode;
  error?: string;
  maxLength?: number;
  placeholder?: string;
}

export function TextAreaField({ label, value, onChange, rows = 3, hint, error, ...rest }: TextAreaFieldProps) {
  return (
    <Field label={label} hint={hint} error={error}>
      {({ id, describedBy, invalid }) => (
        <textarea {...rest} id={id} rows={rows} value={value} aria-invalid={invalid || undefined} aria-describedby={describedBy} onChange={(e) => onChange(e.target.value)} />
      )}
    </Field>
  );
}

interface PasswordFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** Which password this is, for the browser's and the system's autofill. */
  autoComplete: 'current-password' | 'new-password';
  hint?: ReactNode;
  error?: string;
  autoFocus?: boolean;
  /** Shown under the field, before the hint: the strength meter, for one. */
  children?: ReactNode;
}

export function PasswordField({ label, value, onChange, autoComplete, hint, error, autoFocus, children }: PasswordFieldProps) {
  const [shown, setShown] = useState(false);
  return (
    <Field label={label} hint={hint} error={error}>
      {({ id, describedBy, invalid }) => (
        <>
          <div className="pw">
            <input
              id={id}
              type={shown ? 'text' : 'password'}
              value={value}
              autoComplete={autoComplete}
              autoFocus={autoFocus}
              aria-invalid={invalid || undefined}
              aria-describedby={describedBy}
              onChange={(e) => onChange(e.target.value)}
            />
            <button type="button" className="pw-toggle" aria-label={shown ? 'Hide password' : 'Show password'} aria-pressed={shown} onClick={() => setShown(!shown)}>
              {shown ? <EyeOff size={15} strokeWidth={1.5} /> : <Eye size={15} strokeWidth={1.5} />}
            </button>
          </div>
          {children}
        </>
      )}
    </Field>
  );
}

/** How strong a password is, as four bars and a word. The field's hint says what is required, for anyone who cannot see this. */
export function Strength({ value }: { value: string }) {
  if (!value) return null;
  const { score, label } = passwordStrength(value);
  return (
    <div className="strength" data-score={score} aria-hidden="true">
      <div className="strength-bars">
        {[1, 2, 3, 4].map((bar) => (
          <i key={bar} className={bar <= score ? 'on' : ''} />
        ))}
      </div>
      <span>{label}</span>
    </div>
  );
}

/** A control that is on or off. */
export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (next: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className="switch" onClick={() => onChange(!checked)}>
      <i />
    </button>
  );
}

/** A row of choices, one of which is on. */
export function Segmented<T extends string | number>({ label, value, options, onChange }: { label: string; value: T; options: [T, ReactNode][]; onChange: (next: T) => void }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([option, content]) => (
        <button key={String(option)} type="button" aria-pressed={option === value} className={option === value ? 'on' : ''} onClick={() => onChange(option)}>
          {content}
        </button>
      ))}
    </div>
  );
}

interface GroupProps {
  title: string;
  hint?: ReactNode;
  /** The page's own heading, when this group is the whole page. */
  heading?: 'h1' | 'h2';
  children: ReactNode;
}

/** A titled group of rows. */
export function Group({ title, hint, heading: Heading = 'h2', children }: GroupProps) {
  return (
    <section className="sgroup">
      <Heading>{title}</Heading>
      {hint && <p className="sgroup-hint">{hint}</p>}
      {children}
    </section>
  );
}

interface RowProps {
  label: string;
  hint?: ReactNode;
  /** The id of the control the label belongs to, when the row has one. */
  htmlFor?: string;
  /** The control takes the whole row, under the label, instead of sitting at its right. */
  wide?: boolean;
  children: ReactNode;
}

/** One setting: what it is and what it does on the left, its control on the right. */
export function Row({ label, hint, htmlFor, wide, children }: RowProps) {
  return (
    <div className={`srow ${wide ? 'wide' : ''}`}>
      <div className="srow-label">
        {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : <span>{label}</span>}
        {hint && <small>{hint}</small>}
      </div>
      <div className="srow-control">{children}</div>
    </div>
  );
}

/** Something that went wrong with a form as a whole, rather than with one of its fields. */
export function FormError({ children }: { children: ReactNode }) {
  return (
    <p className="form-error" role="alert">
      {children}
    </p>
  );
}
