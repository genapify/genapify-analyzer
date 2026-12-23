// Short messages that appear above the status bar and go away by themselves.

import { AlertCircle, CheckCircle2, X } from 'lucide-react';
import { createPortal } from 'react-dom';

import { useApp } from '../store/app';

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  if (!toasts.length) return null;

  return createPortal(
    <div className="toasts" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast ${toast.kind}`} role={toast.kind === 'error' ? 'alert' : 'status'}>
          {toast.kind === 'error' ? <AlertCircle size={15} strokeWidth={1.75} /> : <CheckCircle2 size={15} strokeWidth={1.75} />}
          <span>{toast.text}</span>
          <button type="button" className="iconbtn" aria-label="Dismiss" onClick={() => dismiss(toast.id)}>
            <X size={13} strokeWidth={1.5} />
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
