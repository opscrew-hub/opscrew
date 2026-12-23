import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { isUserFacingError, OpsCrewError } from "./errors";
import { restrictPrivateKeyPermissions } from "./key-permissions";
import { isPpk, openSshFromPpk } from "./ppk";
import type { Redactor } from "./redact";

export interface SshKeyFileDeps {
  /** OpsCrew's per-user folder (`ProjectPaths.homeDir`), which holds a converted key while it is used. */
  homeDir: string;
  /** The key's private values are registered with it before they are used. */
  redactor: Pick<Redactor, "addLiteral">;
  /** Makes a file owner-only, false when it can't. Defaults to {@link restrictPrivateKeyPermissions}. */
  restrict?: (file: string) => Promise<boolean>;
  /** Whether a process runs, by its id. Defaults to asking the system. */
  isRunning?: (pid: number) => boolean;
}

/** A key file OpenSSH reads, from {@link openSshKeyFile}. */
export interface OpenSshKeyFile {
  /** The path for `-i`: the user's own file, or the converted one. */
  file: string;
  /** `text` (OpenSSH's messages) with the user's path wherever it names the converted file. */
  named(text: string): string;
  /**
   * Removes the converted file, and never fails: one that can't be removed yet goes with the next
   * conversion or when this process ends. The user's own file always stays.
   */
  remove(): Promise<void>;
}

/**
 * The converted files of this process that are still on disk, and whether each is in use: one that
 * isn't couldn't be removed yet.
 */
const converted = new Map<string, boolean>();

/** Removes every converted file of this process, as it ends. */
function removeAll(): void {
  for (const file of converted.keys()) {
    try {
      rmSync(file, { force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // The next run's sweep removes it.
    }
  }
}

/**
 * Removes the files when a signal is about to end the process, then lets it end as it would have.
 * With another listener the signal isn't the end: that listener stops the work, which removes its
 * own file, or ends the process.
 */
function onSignal(signal: NodeJS.Signals): void {
  if (process.listenerCount(signal) > 1) return;
  removeAll();
  stopListening();
  // On Windows a process can't send itself these signals: this is Ctrl+C's own exit code there.
  if (process.platform === "win32") process.exit(0xc000013a);
  process.kill(process.pid, signal);
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function stopListening(): void {
  process.off("exit", removeAll);
  for (const signal of SIGNALS) process.off(signal, onSignal);
}

/** Notes a converted file, and listens for the process's end from the first one on. */
function track(file: string): void {
  if (converted.size === 0) {
    process.on("exit", removeAll);
    // First in line, so that it counts a listener that removes itself when it hears the signal.
    for (const signal of SIGNALS) process.prependListener(signal, onSignal);
  }
  converted.set(file, true);
}

/** Removes a converted file of this process; with the last one, it stops listening. */
async function discard(file: string): Promise<void> {
  converted.set(file, false);
  try {
    await removeFile(file);
  } catch {
    return;
  }
  if (converted.delete(file) && converted.size === 0) stopListening();
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs as another user.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Whether `text`, given where a key file's path belongs, is a private key itself (OpenSSH's, PEM or
 * PuTTY's). Never show such a text.
 */
export function looksLikePrivateKey(text: string): boolean {
  return /-----BEGIN|PRIVATE KEY|PuTTY-User-Key-File-/.test(text);
}

/**
 * The content of `keyFile` when it is PuTTY's; undefined for any other file, of which only the first
 * bytes are read, or one that can't be read.
 */
export async function readPpkFile(keyFile: string): Promise<Buffer | undefined> {
  // OpenSSH expands `~/` in `-i` itself.
  const file = /^~[\\/]/.test(keyFile) ? path.join(homedir(), keyFile.slice(2)) : keyFile;
  try {
    const handle = await open(file, "r");
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(32), 0, 32, 0);
      if (!isPpk(buffer.toString("latin1", 0, bytesRead))) return undefined;
    } finally {
      await handle.close();
    }
  } catch {
    // OpenSSH says what is wrong with a key file it can't read.
    return undefined;
  }
  return readFile(file);
}

/** This computer's name, with only characters every file system takes. */
const hostTag = () =>
  hostname()
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .slice(0, 63);

/** `<pid>.<host>.<random>`, or an earlier version's `<pid>-<random>`. */
const CONVERTED_NAME = /^(\d+)(?:-|\.([A-Za-z0-9_-]+)\.)/;

const DAY_MS = 86_400_000;

/**
 * Removes the converted files whose process no longer runs (a killed run's), and this process's own
 * that couldn't be removed before. Another computer may share the folder (this one's dev
 * container), and its process ids mean nothing here: its files go only when they are older than a
 * day.
 */
async function sweep(folder: string, isRunning: (pid: number) => boolean): Promise<void> {
  for (const [file, used] of converted) if (!used) await discard(file);
  const here = hostTag();
  for (const name of await readdir(folder)) {
    const [, id, host = here] = CONVERTED_NAME.exec(name) ?? [];
    const file = path.join(folder, name);
    if (id === undefined || converted.has(file)) continue;
    if (host !== here) {
      const made = await stat(file).catch(() => undefined);
      if (made === undefined || Date.now() - made.mtimeMs < DAY_MS) continue;
    } else if (Number(id) !== process.pid && isRunning(Number(id))) {
      // A file with this process's own id that it isn't using is an earlier process's.
      continue;
    }
    // Another run may be removing it too; one that can't be removed now is tried again next time.
    await removeFile(file).catch(() => undefined);
  }
}

/** Windows can keep a file open a moment after the process that read it ends. */
const removeFile = (file: string) => rm(file, { force: true, maxRetries: 10, retryDelay: 100 });

/** Makes `folder`, readable only by the user. On Windows a mode does nothing, so it gets an ACL. */
async function makeFolder(folder: string, deps: SshKeyFileDeps): Promise<void> {
  const made = await mkdir(folder, { recursive: true, mode: 0o700 });
  // Each file in it is made owner-only and checked itself, also where the folder can't be.
  if (made !== undefined && process.platform === "win32") {
    await (deps.restrict ?? restrictPrivateKeyPermissions)(folder);
  }
}

/** Whether `file` was made owner-only. A file system without modes accepts `chmod` and ignores it. */
async function makeOwnerOnly(file: string, deps: SshKeyFileDeps): Promise<boolean> {
  if (!(await (deps.restrict ?? restrictPrivateKeyPermissions)(file))) return false;
  return process.platform === "win32" || ((await stat(file)).mode & 0o077) === 0;
}

/**
 * `keyFile` as OpenSSH reads it. A PuTTY key file (`.ppk`) is converted into a file in
 * `<homeDir>/tmp-keys/`, created empty, made owner-only and only then filled; the caller must
 * `remove` it when the process that uses it ends. When this process ends first (`process.exit`, or a
 * signal nobody else listens for), the file is removed then. Any other file is given back as it is.
 * Prefer {@link withOpenSshKeyFile}, which removes it itself.
 * @throws OpsCrewError `INVALID_INPUT` for a PuTTY file OpsCrew can't use (`openSshFromPpk`), and
 * `PHASE_PRECONDITION` when the converted file can't be written or made owner-only.
 */
export async function openSshKeyFile(
  keyFile: string,
  deps: SshKeyFileDeps,
): Promise<OpenSshKeyFile> {
  const ppk = await readPpkFile(keyFile);
  if (ppk === undefined) {
    return { file: keyFile, named: (text) => text, remove: async () => {} };
  }
  const key = openSshFromPpk(ppk, keyFile, deps.redactor);
  const folder = path.join(deps.homeDir, "tmp-keys");
  const file = path.join(folder, `${process.pid}.${hostTag()}.${randomUUID()}`);
  try {
    await makeFolder(folder, deps);
    await sweep(folder, deps.isRunning ?? isProcessRunning);
    track(file);
    await writeFile(file, "", { mode: 0o600, flag: "wx" });
    if (!(await makeOwnerOnly(file, deps))) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew couldn't make its temporary copy of the key ${keyFile} readable only by you, so it didn't use the key.`,
        {
          hint:
            process.platform === "win32"
              ? "Keep OpsCrew's folder on an NTFS drive (or point OPSCREW_HOME at one), then try again."
              : `Check that you own ${deps.homeDir} and may change its files' permissions, then try again.`,
        },
      );
    }
    // `r+` never makes the file again when the process's end has just removed it.
    await writeFile(file, key, { flag: "r+" });
  } catch (error) {
    if (converted.has(file)) await discard(file);
    if (isUserFacingError(error)) throw error;
    const { code } = error as NodeJS.ErrnoException;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew couldn't write its temporary copy of the key ${keyFile} in its folder ${folder}${code === undefined ? "" : ` (${code})`}, so it didn't use the key.`,
      {
        hint: `Check that you may write in ${deps.homeDir} and that its disk has space (or point OPSCREW_HOME at another folder), then try again.`,
      },
    );
  }
  // OpenSSH doubles the backslashes of a Windows path in its messages.
  const spellings = [file.replaceAll("\\", "\\\\"), file];
  return {
    file,
    named: (text) => spellings.reduce((out, name) => out.replaceAll(name, () => keyFile), text),
    remove: () => discard(file),
  };
}

/**
 * Runs `use`, one `ssh`, `scp` or `sftp` process, with the path of the key file it takes with
 * `-i`: `keyFile` itself, or for a PuTTY key file a converted one that is removed when `use` ends,
 * however it ends ({@link openSshKeyFile}). `named` puts the user's path back into OpenSSH's
 * messages.
 */
export async function withOpenSshKeyFile<T>(
  keyFile: string,
  deps: SshKeyFileDeps,
  use: (file: string, named: (text: string) => string) => Promise<T>,
): Promise<T> {
  const key = await openSshKeyFile(keyFile, deps);
  try {
    return await use(key.file, key.named);
  } finally {
    await key.remove();
  }
}
