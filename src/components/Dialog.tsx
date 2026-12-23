// The dialog the app shows for a question or a name, drawn from the dialog store.

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { open } from '@tauri-apps/plugin-dialog';

import { useDialog, type FormPrompt, type NamePrompt, type Question } from '../lib/dialog';
import { useApp } from '../store/app';
import { formatKeys, SHORTCUTS } from '../lib/shortcuts';

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled)';

/** Focuses the dialog's own control, keeps Tab inside it, and closes on Escape. */
function useDialogKeys(root: RefObject<HTMLElement | null>, onCancel: () => void): void {
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const first = root.current?.querySelector<HTMLElement>('[data-autofocus]');
    if (first) first.focus();
    else root.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
        return;
      }
      if (e.key !== 'Tab' || !root.current) return;
      const items = Array.from(root.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (!items.length) return;
      const head = items[0];
      const tail = items[items.length - 1];
      if (e.shiftKey && document.activeElement === head) {
        e.preventDefault();
        tail.focus();
      } else if (!e.shiftKey && document.activeElement === tail) {
        e.preventDefault();
        head.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      previous?.focus();
    };
  }, [root, onCancel]);
}

function Backdrop({ onCancel, children }: { onCancel: () => void; children: React.ReactNode }) {
  return createPortal(
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      {children}
    </div>,
    document.body,
  );
}

function QuestionDialog({ question }: { question: Question }) {
  const answer = useDialog((s) => s.answer);
  const ref = useRef<HTMLDivElement>(null);
  const cancel = useCallback(() => answer('cancel'), [answer]);
  useDialogKeys(ref, cancel);

  return (
    <Backdrop onCancel={cancel}>
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dialog-title" aria-describedby={question.body ? 'dialog-body' : undefined} ref={ref} tabIndex={-1}>
        <h2 id="dialog-title">{question.title}</h2>
        {question.body && <p id="dialog-body">{question.body}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={cancel}>
            {question.cancel}
          </button>
          {question.actions.map((action) => (
            <button key={action.id} type="button" className={`btn ${action.kind ?? ''}`} disabled={action.disabled} data-autofocus={action.kind === 'primary' || undefined} onClick={() => answer(action.id)}>
              {action.label}
            </button>
          ))}
        </div>
      </div>
    </Backdrop>
  );
}

function NameDialog({ prompt }: { prompt: NamePrompt }) {
  const submit = useDialog((s) => s.submitName);
  const [value, setValue] = useState('');
  const ref = useRef<HTMLFormElement>(null);
  const cancel = useCallback(() => submit(null), [submit]);
  useDialogKeys(ref, cancel);

  return (
    <Backdrop onCancel={cancel}>
      <form
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dialog-title"
        ref={ref}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = value.trim();
          if (trimmed) submit(trimmed);
        }}
      >
        <h2 id="dialog-title">{prompt.title}</h2>
        <label className="field">
          <span>{prompt.label}</span>
          <input data-autofocus value={value} placeholder={prompt.placeholder} onChange={(e) => setValue(e.target.value)} />
        </label>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={cancel}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!value.trim()}>
            {prompt.confirm}
          </button>
        </div>
      </form>
    </Backdrop>
  );
}

function FormDialog({ form }: { form: FormPrompt }) {
  const submit = useDialog((s) => s.submitForm);
  const projectPath = useApp((s) => s.project?.path);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(form.fields.map((f) => [f.key, f.options?.[0][0] ?? ''])));
  const ref = useRef<HTMLFormElement>(null);
  const cancel = useCallback(() => submit(null), [submit]);
  useDialogKeys(ref, cancel);

  const shown = form.fields.filter((f) => !f.when || f.when(values));
  const complete = shown.every((f) => values[f.key]?.trim());
  const set = (key: string, value: string) => setValues((was) => ({ ...was, [key]: value }));

  // A file inside the project folder is kept relative to it, so the project can be moved.
  const browse = async (key: string) => {
    const picked = await open({ directory: false, title: 'Choose a database file' });
    if (typeof picked !== 'string') return;
    const inside = projectPath && picked.startsWith(`${projectPath}/`);
    set(key, inside ? picked.slice(projectPath.length + 1) : picked);
  };

  return (
    <Backdrop onCancel={cancel}>
      <form
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dialog-title"
        ref={ref}
        tabIndex={-1}
        onSubmit={(e) => {
          e.preventDefault();
          if (complete) submit(Object.fromEntries(shown.map((f) => [f.key, values[f.key].trim()])));
        }}
      >
        <h2 id="dialog-title">{form.title}</h2>
        {shown.map((field, i) => (
          <label className="field" key={field.key}>
            <span>{field.label}</span>
            {field.kind === 'select' ? (
              <select value={values[field.key]} data-autofocus={i === 0 || undefined} onChange={(e) => set(field.key, e.target.value)}>
                {field.options?.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            ) : field.kind === 'file' ? (
              <span className="file-field">
                <input value={values[field.key]} placeholder={field.placeholder} onChange={(e) => set(field.key, e.target.value)} />
                <button type="button" className="btn" onClick={() => void browse(field.key)}>
                  Browse…
                </button>
              </span>
            ) : (
              <input
                type={field.kind === 'password' ? 'password' : 'text'}
                value={values[field.key]}
                placeholder={field.placeholder}
                data-autofocus={i === 0 || undefined}
                onChange={(e) => set(field.key, e.target.value)}
              />
            )}
            {field.hint && <small className="hint">{field.hint}</small>}
          </label>
        ))}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={cancel}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!complete}>
            {form.confirm}
          </button>
        </div>
      </form>
    </Backdrop>
  );
}

function ShortcutsSheet() {
  const hide = useDialog((s) => s.hideShortcuts);
  const ref = useRef<HTMLDivElement>(null);
  useDialogKeys(ref, hide);

  return (
    <Backdrop onCancel={hide}>
      <div className="dialog sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title" ref={ref} tabIndex={-1}>
        <h2 id="sheet-title">Keyboard shortcuts</h2>
        <div className="sheet-groups">
          {SHORTCUTS.map((group) => (
            <section key={group.group}>
              <h3>{group.group}</h3>
              <dl>
                {group.items.map(([label, keys]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>
                      <kbd>{formatKeys(keys)}</kbd>
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
        <div className="dialog-actions">
          <button type="button" className="btn" data-autofocus onClick={hide}>
            Close
          </button>
        </div>
      </div>
    </Backdrop>
  );
}

/** Draws whichever dialog is open. Mount it once, near the root. */
export function DialogHost() {
  const question = useDialog((s) => s.question);
  const prompt = useDialog((s) => s.namePrompt);
  const sheet = useDialog((s) => s.sheet);
  const form = useDialog((s) => s.form);
  if (question) return <QuestionDialog question={question.question} />;
  if (prompt) return <NameDialog prompt={prompt.prompt} />;
  if (form) return <FormDialog form={form.form} />;
  if (sheet) return <ShortcutsSheet />;
  return null;
}
