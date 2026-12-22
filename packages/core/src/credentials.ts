import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isSecretEnvName } from "./env";
import { isUserFacingError, OpsCrewError } from "./errors";
import {
  restrictPrivateKeyPermissions,
  WINDOWS_SYSTEM_SID,
  windowsFileIsOwnerOnly,
} from "./key-permissions";
import type { Redactor } from "./redact";

/** Where the credentials file is and how its permissions are read and set (injected in tests). */
export interface CredentialsIo {
  /** The credentials file: {@link credentialsFile}. */
  file: string;
  /**
   * The token names the file may hold: the caller's list of OpsCrew's provider and service tokens
   * (the CLI's `CREDENTIAL_VARIABLES`, read from the provider registry, so a provider package alone
   * adds its names; ADR 0041), without settings such as `OPSCREW_HOME`.
   */
  allowed: readonly string[];
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** The file's mode bits on POSIX. Defaults to `fs.stat`. */
  fileMode?: (file: string) => Promise<number>;
  /**
   * Whether only the current user (and SYSTEM) can open the file on Windows. Defaults to
   * {@link windowsFileIsOwnerOnly}.
   */
  windowsOwnerOnly?: (file: string) => Promise<boolean>;
  /**
   * Makes a file owner-only, false when it can't. Defaults to
   * {@link restrictPrivateKeyPermissions} (mode 0600, or an owner-only ACL on Windows).
   */
  restrict?: (file: string) => Promise<boolean>;
}

/** The tokens read from the credentials file, and one warning per line it ignored. */
export interface StoredTokens {
  /** Token name to value, OpsCrew's token names only. */
  tokens: Record<string, string>;
  /** One per ignored line, naming its line number, never its text. */
  warnings: string[];
}

/** `NAME=value`, with no quoting or expansion. */
const TOKEN_LINE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

/** The file's lines, without a byte-order mark or the empty string after a final line break. */
function linesOf(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** True for a blank line or a `#` comment, which the file keeps without a warning. */
function isNote(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === "" || trimmed.startsWith("#");
}

/** Errors that mean the path is there but OpsCrew can't read it: another owner, or a folder. */
const UNREADABLE = new Set(["EACCES", "EPERM", "EISDIR"]);

/**
 * The file's text, `undefined` when there is no file. Refuses one OpsCrew can't read (owned by
 * root after a `sudo` run, or a folder at that path) with what to do.
 */
async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code !== undefined && UNREADABLE.has(code)) {
      throw new OpsCrewError("PHASE_PRECONDITION", `OpsCrew can't read ${file}.`, {
        hint: "Make sure it's a file you own (a run with sudo can leave it owned by root), or remove it, then try again.",
        cause: error,
      });
    }
    throw error;
  }
}

async function ownerOnly(io: CredentialsIo, platform: NodeJS.Platform): Promise<boolean> {
  if (platform === "win32") return (io.windowsOwnerOnly ?? windowsFileIsOwnerOnly)(io.file);
  const mode = await (io.fileMode ?? (async (file: string) => (await stat(file)).mode))(io.file);
  return (mode & 0o077) === 0;
}

function unknownName(name: string): OpsCrewError {
  return new OpsCrewError("INVALID_INPUT", `${name} isn't one of the tokens OpsCrew uses.`, {
    hint: "Run `npx opscrew credentials list` to see the names OpsCrew accepts.",
  });
}

/**
 * The tokens stored in the credentials file, each secret value ({@link isSecretEnvName}, as
 * `registerEnvSecrets` masks the environment's) registered with `redactor` (labelled with its name)
 * before it is returned. A missing file holds none. Lines that aren't blank, a comment or
 * `NAME=value` with one of `io.allowed` are ignored with a warning naming their line
 * number. Refuses a file OpsCrew can't read, and one other users may be able to open: POSIX mode
 * bits for group or others, or on Windows an ACL that isn't owner-only.
 */
export async function readStoredTokens(
  io: CredentialsIo,
  redactor: Redactor,
): Promise<StoredTokens> {
  const text = await readText(io.file);
  if (text === undefined) return { tokens: {}, warnings: [] };
  const platform = io.platform ?? process.platform;
  if (!(await ownerOnly(io, platform))) {
    const quoted = `"${io.file}"`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew won't read the tokens in ${io.file}, because other users on this computer may be able to open it.`,
      {
        hint:
          platform === "win32"
            ? `Let only you and SYSTEM open it, then try again (PowerShell): icacls ${quoted} /reset; icacls ${quoted} /inheritance:r /grant:r "$($env:USERNAME):(F)" /grant:r "${WINDOWS_SYSTEM_SID}:(F)"`
            : `Make it readable only by you (\`chmod 600 ${quoted}\`), then try again.`,
      },
    );
  }
  const tokens: Record<string, string> = {};
  const warnings: string[] = [];
  for (const [index, line] of linesOf(text).entries()) {
    if (isNote(line)) continue;
    const match = TOKEN_LINE.exec(line.trim());
    const value = match?.[2]?.trim();
    if (match === null || !io.allowed.includes(match[1] as string) || !value) {
      warnings.push(
        `Line ${index + 1} of credentials.env isn't NAME=value with a token name from \`npx opscrew credentials list\`, so OpsCrew ignored it.`,
      );
      continue;
    }
    tokens[match[1] as string] = value;
  }
  for (const [name, value] of Object.entries(tokens)) {
    if (isSecretEnvName(name)) redactor.addLiteral(value, name);
  }
  return { tokens, warnings };
}

/**
 * Replaces the credentials file with `lines` atomically: a temp file in the same folder, created
 * empty and made owner-only before the tokens go in (Windows ignores the mode), then a rename over
 * the file. Saves nothing when the temp file can't be made owner-only.
 */
async function replaceFile(io: CredentialsIo, lines: string[], change: string): Promise<void> {
  const platform = io.platform ?? process.platform;
  const folder = path.dirname(io.file);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temp = path.join(folder, `.credentials.${randomUUID()}.tmp`);
  const restrict =
    io.restrict ?? ((file: string) => restrictPrivateKeyPermissions(file, { platform }));
  try {
    await writeFile(temp, "", { mode: 0o600, flag: "wx" });
    if (!(await restrict(temp))) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew couldn't make ${io.file} readable only by you, so it didn't ${change}.`,
        {
          hint:
            platform === "win32"
              ? "Keep OpsCrew's folder on an NTFS drive (or point OPSCREW_HOME at one), then try again."
              : `Check that you own ${folder} and may change its files' permissions, then try again.`,
        },
      );
    }
    await writeFile(temp, lines.map((line) => `${line}\n`).join(""));
    await rename(temp, io.file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** The index of every line that sets `name`. */
function linesSetting(lines: readonly string[], name: string): number[] {
  return lines.flatMap((line, index) =>
    TOKEN_LINE.exec(line.trim())?.[1] === name ? [index] : [],
  );
}

/**
 * Stores `value` (trimmed) for the token `name` in the credentials file, atomically and
 * owner-only: replaces the name's first line and drops its repeats, or adds a line; comments and
 * other lines stay. Refuses a name that isn't one of `io.allowed`, and an empty
 * value or one with a line break.
 */
export async function writeStoredToken(
  io: CredentialsIo,
  name: string,
  value: string,
): Promise<void> {
  if (!io.allowed.includes(name)) throw unknownName(name);
  const hint = `Copy the token again, then run \`npx opscrew credentials set ${name}\` and paste it.`;
  const token = value.trim();
  if (token === "") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The value for ${name} is empty, so OpsCrew didn't save it.`,
      {
        hint,
      },
    );
  }
  if (/[\r\n]/.test(token)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The value for ${name} has a line break, so OpsCrew didn't save it: a token is one line.`,
      { hint },
    );
  }
  const lines = linesOf((await readText(io.file)) ?? "");
  const [first, ...repeats] = linesSetting(lines, name);
  const line = `${name}=${token}`;
  if (first === undefined) lines.push(line);
  else lines[first] = line;
  await replaceFile(
    io,
    lines.filter((_, index) => !repeats.includes(index)),
    `save ${name}`,
  );
}

/**
 * Removes the token `name` from the credentials file, atomically, keeping every other line. False
 * (and nothing written) when the file or the name isn't there. Refuses a name that isn't one of
 * `io.allowed`.
 */
export async function removeStoredToken(io: CredentialsIo, name: string): Promise<boolean> {
  if (!io.allowed.includes(name)) throw unknownName(name);
  const text = await readText(io.file);
  if (text === undefined) return false;
  const lines = linesOf(text);
  const setting = linesSetting(lines, name);
  if (setting.length === 0) return false;
  await replaceFile(
    io,
    lines.filter((_, index) => !setting.includes(index)),
    `remove ${name}`,
  );
  return true;
}

/**
 * `env` with the stored tokens it lacks: a variable set (not empty) in the environment always
 * wins over the file. Inputs are not changed.
 */
export function tokenEnv(
  env: Readonly<Record<string, string | undefined>>,
  stored: Readonly<Record<string, string>>,
): Record<string, string | undefined> {
  const result = { ...env };
  for (const [name, value] of Object.entries(stored)) {
    if (!env[name]?.trim()) result[name] = value;
  }
  return result;
}

/**
 * The added next step for a missing-token error (`CREDENTIALS_MISSING`) whose message or hint names
 * one of `allowed`: store it with `npx opscrew credentials set <NAME>` in a terminal, then `retry`
 * (for example "call the tool again"). Undefined for any other error, or one that names none.
 */
export function credentialsSetHint(
  error: unknown,
  allowed: readonly string[],
  retry: string,
): string | undefined {
  if (!isUserFacingError(error) || error.code !== "CREDENTIALS_MISSING") return undefined;
  const text = `${error.message} ${error.hint ?? ""}`;
  const named = allowed
    .map((name) => ({ name, at: text.search(new RegExp(`\\b${name}\\b`)) }))
    .filter(({ at }) => at >= 0)
    .sort((a, b) => a.at - b.at)
    .map(({ name }) => name);
  if (named.length === 0) return undefined;
  const command =
    named.length === 1
      ? `\`npx opscrew credentials set ${named[0]}\``
      : `\`npx opscrew credentials set <NAME>\` for the one you use (${named.slice(0, -1).join(", ")} or ${named.at(-1)})`;
  return `Or store it in OpsCrew's credentials file: run ${command} in your terminal and paste the token at its hidden prompt, then ${retry}.`;
}
