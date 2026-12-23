import { confirm, isCancel, multiselect, password, select, text } from "@clack/prompts";
import { OpsCrewError } from "@opscrew/core";

/** One choice of a select prompt. */
export interface UiChoice {
  value: string;
  label: string;
  hint?: string;
}

/**
 * The terminal prompts the CLI asks with. The default is clack; tests pass scripted fakes. A
 * prompt returns a symbol when the user cancels (Ctrl+C), recognised by `isCancel`.
 */
export interface UiPrompts {
  select(options: {
    message: string;
    options: UiChoice[];
    initialValue?: string;
  }): Promise<string | symbol>;
  multiselect(options: {
    message: string;
    options: UiChoice[];
    initialValues?: string[];
    required?: boolean;
  }): Promise<string[] | symbol>;
  text(options: {
    message: string;
    placeholder?: string;
    initialValue?: string;
    validate?: (value: string | undefined) => string | undefined;
  }): Promise<string | symbol>;
  confirm(options: { message: string; initialValue?: boolean }): Promise<boolean | symbol>;
  /** A masked text prompt for a secret value: what is typed is never shown. */
  password(options: { message: string }): Promise<string | symbol>;
  isCancel(value: unknown): value is symbol;
}

/**
 * Makes a prompt with `create` while an inherited `TERM=dumb` is hidden from Node's readline, when
 * a person is at a terminal (issue #495). readline reads `TERM` once, as clack creates a prompt's
 * line editor, and with `dumb` it only appends: Backspace, Delete and the arrow keys stop editing
 * while the prompt still looks editable. On Windows `TERM` means nothing to the console, so a
 * `dumb` inherited from a parent process breaks a terminal that can edit. It applies on every OS,
 * safely: clack gives readline no output stream, so `TERM` only chooses readline's key handling,
 * and clack draws with ANSI codes whatever `TERM` says. Only stdin decides, since readline reads
 * the keys from it. `TERM` is put back before this returns, so child processes and everything
 * else still see the user's value.
 */
export function withEditableTerm<T>(
  create: () => T,
  terminal: { interactive: boolean } = { interactive: process.stdin.isTTY === true },
): T {
  if (!terminal.interactive || process.env.TERM !== "dumb") return create();
  delete process.env.TERM;
  try {
    return create();
  } finally {
    process.env.TERM = "dumb";
  }
}

/** The real prompts, from `@clack/prompts`, each made by {@link withEditableTerm}. */
export const clackPrompts: UiPrompts = {
  select: (options) => withEditableTerm(() => select<string>(options)),
  multiselect: (options) => withEditableTerm(() => multiselect<string>(options)),
  text: (options) => withEditableTerm(() => text(options)),
  confirm: (options) => withEditableTerm(() => confirm(options)),
  password: (options) => withEditableTerm(() => password(options)),
  isCancel,
};

/** Thrown when the user cancels a prompt; nothing has been written at that point. */
export function cancelled(what: string, rerun: string): OpsCrewError {
  return new OpsCrewError("APPROVAL_REFUSED", `You cancelled ${what}, so nothing was written.`, {
    hint: `Run \`${rerun}\` again when you are ready.`,
  });
}
