import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, win32 } from "node:path";
import { promisify } from "node:util";

/** Well-known locale-independent Windows SID for NT AUTHORITY\SYSTEM. */
export const WINDOWS_SYSTEM_SID = "*S-1-5-18";

/** Matches the SID column in `whoami /user /fo csv /nh` (`"DOMAIN\user","S-1-5-21-..."`). */
const WINDOWS_SID_CSV = /"(S-\d+(?:-\d+)+)"\s*$/;

export interface RestrictPrivateKeyPermissionsOptions {
  /** Override `process.platform` (for tests). */
  platform?: NodeJS.Platform;
  /** Override process execution (for tests). */
  exec?: (file: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>;
  /** Override environment variables (for tests). */
  env?: NodeJS.ProcessEnv;
  /** Override `os.userInfo().username` fallback (for tests). */
  username?: () => string;
  /** Override `fs.chmod` on POSIX (for tests). */
  chmodFile?: (file: string, mode: number) => Promise<void>;
}

let cachedWindowsUserSid: string | undefined;

async function defaultExec(
  file: string,
  args: readonly string[],
): Promise<{ stdout: string; stderr: string }> {
  // Promisified here, not at the top of the module: a top-level call would keep this module (and
  // node:child_process) in the controllers' decision bundle, which reaches core through its index.
  const { stdout, stderr } = await promisify(execFile)(file, [...args], {
    timeout: 15_000,
    windowsHide: true,
    encoding: "utf8",
  });
  return { stdout, stderr };
}

function system32Path(binary: string, env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || "C:\\Windows";
  return win32.join(root, "System32", binary);
}

async function resolveWindowsUserPrincipal(
  exec: (file: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>,
  env: NodeJS.ProcessEnv,
  username: () => string,
  useCache: boolean,
): Promise<string | undefined> {
  if (useCache && cachedWindowsUserSid !== undefined) return cachedWindowsUserSid;
  try {
    const { stdout } = await exec(system32Path("whoami.exe", env), ["/user", "/fo", "csv", "/nh"]);
    const match = WINDOWS_SID_CSV.exec(stdout.trim());
    if (match?.[1]) {
      const principal = `*${match[1]}`;
      if (useCache) cachedWindowsUserSid = principal;
      return principal;
    }
  } catch {
    // Fall back to environment / os.userInfo() when whoami.exe is unavailable.
  }
  let user = env.USERNAME?.trim();
  if (!user) {
    try {
      user = username().trim();
    } catch {
      user = "";
    }
  }
  if (!user) return undefined;
  const domain = env.USERDOMAIN?.trim();
  return domain ? `${domain}\\${user}` : user;
}

/**
 * Restricts `filePath` so OpenSSH accepts it as a private key: mode `0600` on POSIX, and explicit
 * NTFS ACLs (explicit entries reset, inheritance removed, Full Control granted only to the current
 * user and `SYSTEM`) on Windows, where Node's `chmod(0o600)` leaves inherited ACL entries intact.
 *
 * Returns `true` when permissions were applied and `false` when the OS/filesystem could not apply
 * them (for example a non-NTFS drive), leaving OpenSSH's error to be surfaced if the key is used.
 */
export async function restrictPrivateKeyPermissions(
  filePath: string,
  options: RestrictPrivateKeyPermissionsOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    const doChmod = options.chmodFile ?? chmod;
    try {
      await doChmod(filePath, 0o600);
      return true;
    } catch {
      return false;
    }
  }

  const useCache = options.exec === undefined && options.env === undefined;
  const exec = options.exec ?? defaultExec;
  const env = options.env ?? process.env;
  const username = options.username ?? (() => userInfo().username);
  const principal = await resolveWindowsUserPrincipal(exec, env, username, useCache);
  if (principal === undefined) return false;

  const icacls = system32Path("icacls.exe", env);
  try {
    // Reset any pre-existing explicit ACEs (e.g. Everyone or Users on a reused/copied file) first,
    // then strip inherited ACEs and grant Full Control exclusively to the current user and SYSTEM.
    await exec(icacls, [filePath, "/reset", "/Q"]);
    await exec(icacls, [
      filePath,
      "/inheritance:r",
      "/grant:r",
      `${principal}:(F)`,
      "/grant:r",
      `${WINDOWS_SYSTEM_SID}:(F)`,
      "/Q",
    ]);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the Windows ACL of `filePath` grants access only to the current user and `SYSTEM`, as
 * {@link restrictPrivateKeyPermissions} leaves it. Reads the ACL as locale-independent SDDL
 * (`icacls <file> /save`, into a temporary folder): every entry but a deny must name the user's
 * SID or `SY` (`LA` when the user is the built-in Administrator). False whenever that can't be
 * confirmed: no SID for the user, `icacls` failing, a missing or null DACL.
 */
export async function windowsFileIsOwnerOnly(
  filePath: string,
  options: Pick<RestrictPrivateKeyPermissionsOptions, "exec" | "env" | "username"> = {},
): Promise<boolean> {
  const useCache = options.exec === undefined && options.env === undefined;
  const exec = options.exec ?? defaultExec;
  const env = options.env ?? process.env;
  const username = options.username ?? (() => userInfo().username);
  const principal = await resolveWindowsUserPrincipal(exec, env, username, useCache);
  if (principal === undefined || !principal.startsWith("*S-")) return false;
  const sid = principal.slice(1);
  const allowed = new Set([sid, "SY", ...(sid.endsWith("-500") ? ["LA"] : [])]);

  const dir = await mkdtemp(join(tmpdir(), "opscrew-acl-"));
  const saved = join(dir, "acl");
  try {
    await exec(system32Path("icacls.exe", env), [filePath, "/save", saved, "/Q"]);
    // `icacls /save` writes UTF-16LE: the file's name, then its SDDL (`D:PAI(A;;FA;;;SY)…`).
    const sddl = (await readFile(saved, "utf16le"))
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith("D:"));
    if (sddl === undefined || sddl.includes("NO_ACCESS_CONTROL")) return false;
    const dacl = sddl.split("S:")[0] as string;
    for (const [, ace] of dacl.matchAll(/\(([^)]*)\)/g)) {
      const fields = (ace as string).split(";");
      if (fields[0] === "D") continue;
      if (!allowed.has(fields[5] ?? "")) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
