import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { OpsCrewError } from "./errors";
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
  /** Removes the converted file. The user's own file always stays. */
  remove(): Promise<void>;
}

/** The converted files this process is using. */
const inUse = new Set<string>();

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs as another user.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** The content of `keyFile` when it is PuTTY's; undefined for any other file, or one that can't be read. */
async function readPpk(keyFile: string): Promise<Buffer | undefined> {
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

/** Removes the converted files whose process no longer runs (a killed run's). */
async function sweep(folder: string, isRunning: (pid: number) => boolean): Promise<void> {
  for (const name of await readdir(folder)) {
    const pid = Number(/^(\d+)-/.exec(name)?.[1]);
    const file = path.join(folder, name);
    if (!Number.isInteger(pid) || inUse.has(file)) continue;
    // A file with this process's own id that it isn't using is an earlier process's.
    if (pid !== process.pid && isRunning(pid)) continue;
    // Another run may be removing it too; one that can't be removed now is tried again next time.
    await removeFile(file).catch(() => undefined);
  }
}

/** Windows can keep a file open a moment after the process that read it ends. */
const removeFile = (file: string) => rm(file, { force: true, maxRetries: 10, retryDelay: 100 });

/** Whether `file` was made owner-only. A file system without modes accepts `chmod` and ignores it. */
async function makeOwnerOnly(file: string, deps: SshKeyFileDeps): Promise<boolean> {
  if (!(await (deps.restrict ?? restrictPrivateKeyPermissions)(file))) return false;
  return process.platform === "win32" || ((await stat(file)).mode & 0o077) === 0;
}

/**
 * `keyFile` as OpenSSH reads it. A PuTTY key file (`.ppk`) is converted into a file in
 * `<homeDir>/tmp-keys/`, created empty, made owner-only and only then filled; the caller must
 * `remove` it when the process that uses it ends. Any other file is given back as it is. Prefer
 * {@link withOpenSshKeyFile}, which removes it itself.
 * @throws OpsCrewError `INVALID_INPUT` for a PuTTY file OpsCrew can't use (`openSshFromPpk`), and
 * `PHASE_PRECONDITION` when the converted file can't be made owner-only.
 */
export async function openSshKeyFile(
  keyFile: string,
  deps: SshKeyFileDeps,
): Promise<OpenSshKeyFile> {
  const ppk = await readPpk(keyFile);
  if (ppk === undefined) {
    return { file: keyFile, named: (text) => text, remove: async () => {} };
  }
  const key = openSshFromPpk(ppk, keyFile, deps.redactor);
  const folder = path.join(deps.homeDir, "tmp-keys");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await sweep(folder, deps.isRunning ?? isProcessRunning);

  const file = path.join(folder, `${process.pid}-${randomUUID()}`);
  const remove = async () => {
    try {
      await removeFile(file);
    } finally {
      inUse.delete(file);
    }
  };
  inUse.add(file);
  try {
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
    await writeFile(file, key);
  } catch (error) {
    await remove();
    throw error;
  }
  // OpenSSH doubles the backslashes of a Windows path in its messages.
  const spellings = [file.replaceAll("\\", "\\\\"), file];
  return {
    file,
    named: (text) => spellings.reduce((out, name) => out.replaceAll(name, () => keyFile), text),
    remove,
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
