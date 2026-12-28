/**
 * The files the app's values come from, and that ciphertext is never one of them (feature 116):
 * OpsCrew has no key to an encrypted file, and an app can't use the encrypted text.
 */
import { isAbsolute, join } from "node:path";
import {
  type EncryptedFile,
  type EncryptionTool,
  encryptedFile,
  isEncryptedValue,
  listText,
  OpsCrewError,
  readTextIfExists,
} from "@opscrew/core";
import type { PhaseDeps } from "../context";

/** What `text`, the content of the values file `file`, is encrypted with; undefined when it isn't. */
export function encryptedValues(file: string, text: string): EncryptedFile | undefined {
  // Its lines are read as a dotenv file's, whatever its name is.
  return encryptedFile(file, text) ?? encryptedFile(".env", text);
}

const IN_A_SCRIPT =
  "Decrypt it into a file outside the repository, set OPSCREW_APP_ENV_FILE to that file and run the command in a script, without a terminal. Delete the decrypted file afterwards.";

/** What to do about an encrypted values file, by how the command came to read it. */
const NEXT_STEP = {
  /** The environment's own file, whose values a terminal offers. */
  terminal: (file: string) =>
    `Move ${file} out of the project while the command runs, type the values when it asks, then put it back. To type nothing: ${IN_A_SCRIPT}`,
  /** The file `OPSCREW_APP_ENV_FILE` names. */
  script: () => IN_A_SCRIPT,
  /** A file the command itself names. */
  named: () =>
    "Decrypt it into a file outside the repository, run the command again with that file, then delete it.",
  /** The test values of previews and restore drills. */
  previews: (file: string) =>
    `Write the test values in ${file} as plain NAME=value lines, keep that file out of Git, then run the command again.`,
};

/** How a command came to read a values file, and what a stop leaves unchanged. */
interface ValuesRead {
  from: keyof typeof NEXT_STEP;
  stopped: string;
}

/** The stop for the values file `file` that `tool` encrypted. */
export function encryptedValuesStop(
  file: string,
  tool: EncryptionTool,
  { from, stopped }: ValuesRead,
): OpsCrewError {
  return new OpsCrewError(
    "INVALID_INPUT",
    `${file} is encrypted with ${tool}, and OpsCrew can't decrypt it, so the app would get the encrypted text as its values. ${stopped}`,
    {
      hint:
        tool === "git-crypt"
          ? "Open the repository's files with `git-crypt unlock`, then run the command again."
          : NEXT_STEP[from](file),
    },
  );
}

/**
 * The text of the values file `file` (from the project's folder, or absolute); undefined without
 * one.
 * @throws OpsCrewError `INVALID_INPUT` when the file is encrypted.
 */
export async function readValuesFile(
  deps: Pick<PhaseDeps, "paths">,
  file: string,
  read: ValuesRead,
): Promise<string | undefined> {
  const text = await readTextIfExists(isAbsolute(file) ? file : join(deps.paths.root, file));
  const tool = text === undefined ? undefined : encryptedValues(file, text)?.tool;
  if (tool !== undefined) throw encryptedValuesStop(file, tool, read);
  return text;
}

/**
 * Stops for an encrypted value from anywhere else: typed, in the terminal's environment, or
 * recorded by an earlier run.
 * @throws OpsCrewError `INVALID_INPUT` with names.
 */
export function requireDecrypted(values: Readonly<Record<string, string>>, stopped: string): void {
  const names = Object.entries(values)
    .filter(([, value]) => isEncryptedValue(value))
    .map(([name]) => name);
  if (names.length === 0) return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `The app would get ${listText(names)} still encrypted, which it can't use. ${stopped}`,
    { hint: "Give the decrypted value when you run the command again." },
  );
}
