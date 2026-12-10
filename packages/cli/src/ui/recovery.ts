import { homedir } from "node:os";
import path from "node:path";
import type { ProvisionOptions } from "@opscrew/agents";
import {
  type AgeKeyKind,
  ageKeyKind,
  agePostQuantumAvailable,
  isAgeRecipient,
} from "@opscrew/core";
import type { CliContext } from "../context";
import { promptsOf } from "../deps";

/** A path the user typed, relative to the project directory unless it is a full path. */
export function userPath(ctx: Pick<CliContext, "cwd">, file: string): string {
  return path.resolve(ctx.cwd, file.trim());
}

/**
 * Asks where to write a new age key: a full path, which OpsCrew writes once and never shows.
 * `undefined` when the user cancels.
 */
export async function askKeyOut(ctx: CliContext): Promise<string | undefined> {
  const prompts = promptsOf(ctx);
  const answer = await prompts.text({
    message:
      "Where should OpsCrew write your new age key, which opens the recovery copy of this app's secrets? Give a full path outside this repository. OpsCrew writes the file once and never shows the key.",
    placeholder: path.join(homedir(), "opscrew-age-key.txt"),
    validate: (value) =>
      path.isAbsolute((value ?? "").trim())
        ? undefined
        : "Give a full path, for example in your home folder.",
  });
  return prompts.isCancel(answer) ? undefined : answer.trim();
}

/** The main key the backup must match (078 FR-7807): the user's own key, or the new key. */
interface MainKey {
  owner: "main" | "new";
  kind: AgeKeyKind;
}

/** How each kind is named and written in a prompt's line. */
const KINDS = {
  "post-quantum": { name: "a post-quantum", form: "age1pq1…" },
  legacy: { name: "a legacy", form: "age1…" },
} as const;

/**
 * The line that refuses a backup of the other kind than `main`, saying which kind to paste; it
 * never repeats what was pasted.
 */
function otherKindLine(main: MainKey): string {
  const { name, form } = KINDS[main.kind];
  const update =
    main.owner === "new" && main.kind === "legacy"
      ? " Or update Node.js to 24.15 or later, which makes post-quantum keys."
      : "";
  return `Your ${main.owner} key is ${name} age key: paste ${name} backup key (${form}), or leave this empty.${update}`;
}

/** The key OpsCrew makes for the first copy: post-quantum whenever this Node.js can make one. */
function newKey(): MainKey {
  return { owner: "new", kind: agePostQuantumAvailable() ? "post-quantum" : "legacy" };
}

/**
 * Asks for an optional age recipient (`age1…` or `age1pq1…`); `undefined` when left empty or
 * cancelled. A recipient of the other kind than `main`'s key, once known, is refused.
 */
async function askRecipient(
  ctx: CliContext,
  message: string,
  main: () => MainKey | undefined = () => undefined,
): Promise<string | undefined> {
  const prompts = promptsOf(ctx);
  const answer = await prompts.text({
    message,
    placeholder: "age1…",
    validate: (value) => {
      const text = (value ?? "").trim();
      if (text === "") return undefined;
      if (!isAgeRecipient(text)) {
        return "Paste the public key, one line starting with age1 (`age-keygen -y <key file>` prints it), or leave it empty.";
      }
      const key = main();
      return key === undefined || ageKeyKind(text) === key.kind ? undefined : otherKindLine(key);
    },
  });
  if (prompts.isCancel(answer)) return undefined;
  const text = answer.trim();
  return text === "" ? undefined : text;
}

/**
 * What the recovery copy's first key needs, for `opscrew provision`: with `--key-out`, the new key
 * goes to that file; in a terminal, OpsCrew asks for the user's own age key, else where to write a
 * new one, and offers a backup key. A script without `--key-out` makes no copy yet, and says so.
 * `recipient` is a `--recipient` main key, whose kind the backup prompt checks against.
 */
export function recoveryOptions(
  ctx: CliContext,
  keyOut: string | undefined,
  recipient?: string,
): Pick<ProvisionOptions, "recovery"> {
  // The main key once the flags, a prompt or the key file name it.
  const given = recipient === undefined ? undefined : ageKeyKind(recipient);
  let main: MainKey | undefined = given === undefined ? undefined : { owner: "main", kind: given };
  const backup = () =>
    askRecipient(
      ctx,
      "Add a second, offline backup key for the recovery copy? Paste its public key (age1…), or leave this empty for none.",
      () => main,
    );
  if (keyOut !== undefined) {
    main = newKey();
    return {
      recovery: {
        keyOut: async () => userPath(ctx, keyOut),
        ...(ctx.isInteractive ? { backup } : {}),
      },
    };
  }
  if (!ctx.isInteractive) {
    const sealed = ctx.report?.sealedSecrets;
    if (sealed !== undefined) {
      return {
        recovery: {
          sealFirstKey: async (identity) => {
            await sealed.seal("OPSCREW_RECOVERY_KEY", identity, { kind: "repo" });
          },
        },
      };
    }
    return {};
  }
  return {
    recovery: {
      recipient: async () => {
        const own = await askRecipient(
          ctx,
          "OpsCrew keeps an encrypted recovery copy of this app's secrets in the repository. Do you already have an age key for it? Paste its public key (age1…), or leave this empty and OpsCrew makes a new key.",
        );
        const kind = own === undefined ? undefined : ageKeyKind(own);
        if (kind !== undefined) main = { owner: "main", kind };
        return own;
      },
      keyOut: async () => {
        const file = await askKeyOut(ctx);
        if (file !== undefined) main = newKey();
        return file;
      },
      backup,
    },
  };
}
