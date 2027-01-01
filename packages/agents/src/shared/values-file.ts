/**
 * The files the app's values come from, and that ciphertext is never one of them (feature 116):
 * OpsCrew has no key to an encrypted file, and an app can't use the encrypted text.
 */
import { isAbsolute, join, resolve } from "node:path";
import {
  ENCRYPTION_TOOLS,
  type EncryptedFile,
  type EncryptionTool,
  encryptedFile,
  gitSync,
  isEncryptedValue,
  listText,
  OpsCrewError,
  orText,
  readTextIfExists,
} from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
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
  const { opensInPlace } = ENCRYPTION_TOOLS[tool];
  return new OpsCrewError(
    "INVALID_INPUT",
    `${file} is encrypted with ${tool}, and OpsCrew can't decrypt it, so the app would get the encrypted text as its values. ${stopped}`,
    {
      hint:
        opensInPlace === undefined
          ? NEXT_STEP[from](file)
          : `Open the repository's files with \`${opensInPlace}\`, then run the command again.`,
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

/** True when `a` and `b` refer to the same file path under `root`. */
export function sameProjectFile(root: string, a: string, b: string): boolean {
  const pathOf = (file: string) => resolve(isAbsolute(file) ? file : join(root, file));
  return pathOf(a) === pathOf(b);
}

/** Variable names declared in `plan.environment.encryptedEnvFile` (read without ever decrypting). */
export interface EncryptedEnvNames {
  file: string;
  /** What encrypted it. */
  tool: EncryptionTool;
  /** Empty when {@link unread}. */
  names: ReadonlySet<string>;
  /**
   * The file is encrypted as a whole, so nothing here tells which variables it has. Nobody guesses
   * them: the deploy, which decrypts the file, checks its names (FR-12705).
   */
  unread?: true;
}

/**
 * The encrypted file at `file`, from the project's folder, as Git has it: `text` is what is there
 * now, and where a tool opened it on this computer, such as `git-crypt unlock`, what the last
 * commit stores counts. Undefined when it isn't encrypted.
 */
function encryptedInGit(root: string, file: string, text: string): EncryptedFile | undefined {
  const here = encryptedValues(file, text);
  if (here !== undefined) return here;
  let stored: string;
  try {
    stored = gitSync(["-C", root, "cat-file", "blob", `HEAD:./${file}`], { timeout: 10_000 });
  } catch {
    return undefined;
  }
  const found = encryptedFile(file, stored);
  // Another tool's file that is plain here is one somebody decrypted and would commit.
  return found !== undefined && ENCRYPTION_TOOLS[found.tool].opensInPlace !== undefined
    ? found
    : undefined;
}

/**
 * What `plan.environment.encryptedEnvFile` is encrypted with, for `opscrew design`; undefined
 * without the setting, without the file, and for a file that isn't encrypted.
 */
export async function readEncryptedEnvFile(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "environment">,
): Promise<EncryptedFile | undefined> {
  const file = plan.environment?.encryptedEnvFile;
  if (file === undefined) return undefined;
  const text = await readTextIfExists(join(deps.paths.root, file));
  return text === undefined ? undefined : encryptedInGit(deps.paths.root, file, text);
}

/**
 * What the first boot of a server OpsCrew creates installs so that its runner opens the encrypted
 * file: the login `deploy` can't install it later. Undefined for none.
 */
export async function firstBootPackages(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<readonly string[] | undefined> {
  if (plan.environment?.runner !== "server") return undefined;
  const tool = (await readEncryptedEnvFile(deps, plan))?.tool;
  return tool === undefined ? undefined : ENCRYPTION_TOOLS[tool].packages;
}

/**
 * Reads the variable names declared in `plan.environment.encryptedEnvFile` without ever decrypting
 * it (feature 116, FR-11610, D6). Returns `undefined` when `encryptedEnvFile` is not set.
 * @throws OpsCrewError `INVALID_INPUT` when the file is missing, is not an encrypted dotenv file,
 * is damaged, or contains any non-empty plain (unencrypted) value.
 */
export async function readEncryptedEnvNames(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "environment">,
  stopped = "Nothing was changed.",
): Promise<EncryptedEnvNames | undefined> {
  const file = plan.environment?.encryptedEnvFile;
  if (file === undefined) return undefined;
  const text = await readTextIfExists(join(deps.paths.root, file));
  if (text === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${file} does not exist, and opscrew/plan.yaml names it as environment.encryptedEnvFile. ${stopped}`,
      {
        hint: `Create and encrypt ${file}, or clear environment.encryptedEnvFile with \`opscrew env set --no-encrypted-env-file\`.`,
      },
    );
  }
  const parsed = encryptedInGit(deps.paths.root, file, text);
  const tool = parsed === undefined ? undefined : ENCRYPTION_TOOLS[parsed.tool];
  if (
    parsed === undefined ||
    tool === undefined ||
    (tool.readable !== undefined && parsed.format !== "dotenv")
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${file} is not a dotenv file encrypted with ${orText(Object.keys(ENCRYPTION_TOOLS))}. ${stopped}`,
      {
        hint: `Encrypt it with one of them, then run the command again. With SOPS: ${ENCRYPTION_TOOLS.SOPS.encrypt(file)}.`,
      },
    );
  }
  if (parsed.damage !== undefined) {
    throw new OpsCrewError("INVALID_INPUT", `${file} is damaged (${parsed.damage}). ${stopped}`, {
      hint: `Fix or re-encrypt ${file} with ${parsed.tool}, then run the command again.`,
    });
  }
  const plainNames = [
    ...new Set(parsed.plain.filter((entry) => entry.value !== "").map((entry) => entry.name)),
  ].filter((name) => name.length > 0);
  if (plainNames.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${file} has plain (unencrypted) values for ${listText(plainNames)}. ${stopped}`,
      {
        hint: `For each of them, ${tool.readable?.encryptPlain(file)}. Rotate any exposed secret before running the command again.`,
      },
    );
  }
  return {
    file,
    tool: parsed.tool,
    names: new Set(parsed.names),
    ...(tool.readable === undefined ? { unread: true as const } : {}),
  };
}
