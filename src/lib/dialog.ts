// The one dialog the app can show at a time, as a promise.
// `ask` resolves with the id of the action that was chosen, or "cancel".

import { create } from 'zustand';

export interface DialogAction {
  id: string;
  label: string;
  kind?: 'primary' | 'danger';
  disabled?: boolean;
}

export interface Question {
  title: string;
  body?: string;
  actions: DialogAction[];
  /** The label of the button that dismisses the dialog. */
  cancel: string;
}

export interface NamePrompt {
  title: string;
  label: string;
  placeholder?: string;
  confirm: string;
}

export interface FormField {
  key: string;
  label: string;
  kind: 'text' | 'password' | 'select' | 'file';
  options?: [string, string][];
  placeholder?: string;
  hint?: string;
  /** The field is only shown when this says so. */
  when?: (values: Record<string, string>) => boolean;
}

export interface FormPrompt {
  title: string;
  fields: FormField[];
  confirm: string;
}

interface OpenForm {
  form: FormPrompt;
  resolve: (values: Record<string, string> | null) => void;
}

interface OpenQuestion {
  question: Question;
  resolve: (id: string) => void;
}

interface OpenPrompt {
  prompt: NamePrompt;
  resolve: (value: string | null) => void;
}

interface DialogState {
  question: OpenQuestion | null;
  namePrompt: OpenPrompt | null;
  /** The keyboard shortcut sheet. */
  sheet: boolean;
  form: OpenForm | null;
  ask: (question: Question) => Promise<string>;
  promptFor: (prompt: NamePrompt) => Promise<string | null>;
  /** Asks for several values at once. Resolves with the visible fields, or null. */
  promptForm: (form: FormPrompt) => Promise<Record<string, string> | null>;
  submitForm: (values: Record<string, string> | null) => void;
  answer: (id: string) => void;
  submitName: (value: string | null) => void;
  showShortcuts: () => void;
  hideShortcuts: () => void;
}

export const useDialog = create<DialogState>()((set, get) => {
  const dismiss = () => {
    get().question?.resolve('cancel');
    get().namePrompt?.resolve(null);
    get().form?.resolve(null);
    set({ question: null, namePrompt: null, form: null });
  };

  return {
    question: null,
    namePrompt: null,
    sheet: false,
    form: null,

    ask: (question) =>
      new Promise<string>((resolve) => {
        dismiss();
        set({ question: { question, resolve } });
      }),

    promptFor: (prompt) =>
      new Promise<string | null>((resolve) => {
        dismiss();
        set({ namePrompt: { prompt, resolve } });
      }),

    promptForm: (form) =>
      new Promise<Record<string, string> | null>((resolve) => {
        dismiss();
        set({ form: { form, resolve } });
      }),

    submitForm: (values) => {
      const open = get().form;
      set({ form: null });
      open?.resolve(values);
    },

    answer: (id) => {
      const open = get().question;
      set({ question: null });
      open?.resolve(id);
    },

    submitName: (value) => {
      const open = get().namePrompt;
      set({ namePrompt: null });
      open?.resolve(value);
    },

    showShortcuts: () => set({ sheet: true }),
    hideShortcuts: () => set({ sheet: false }),
  };
});
