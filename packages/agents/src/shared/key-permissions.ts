import { execFile } from "node:child_process";
import { chmod } from "node:fs/promises";
import { userInfo } from "node:os";
import { posix, win32 } from "node:path";
import { promisify } from "node:util";
import { OpsCrewError } from "@opscrew/core";

const execFileAsync = promisify(execFile);

/** Well-known locale-independent Windows SID for NT AUTHORITY\SYSTEM. */
const WINDOWS_SYSTEM_SID = "*S-1-5-18";

/** Matches the SID column in `whoami /user /fo csv /nh` (`"DOMAIN\user","S-1-5-21-..."`). */
const WINDOWS_SID_CSV = /"(S-\d+(?:-\d+)+)"\s*$/;

/** Matches OpenSSH stderr when a private key file's permissions are too open on any platform. */
const OPENSSH_BAD_KEY_PERMISSIONS =
  /UNPROTECTED PRIVATE KEY FILE|Permissions(?:\s+[0-7]+)?\s+for\s+[^\r\n]+\bare too open|Load key\s+[^\r\n]+:\s*bad permissions|bad permissions:\s*ignore key/i;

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
  const { stdout, stderr } = await execFileAsync(file, [...args], {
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

/** True when OpenSSH stderr reports that a local private key file has overly broad permissions. */
export function isOpenSshBadKeyPermissions(text: string): boolean {
  return OPENSSH_BAD_KEY_PERMISSIONS.test(text);
}

/** Extracts all unique key paths quoted in OpenSSH's bad-permissions stderr in order of appearance. */
export function extractBadKeyPaths(text: string): string[] {
  const patterns = [
    /Permissions(?:\s+[0-7]+)?\s+for\s+'([^'\r\n]+)'\s+are too open/gi,
    /Load key\s+"([^"\r\n]+)":\s*bad permissions/gi,
    /bad permissions:\s*ignore key:\s*([^\r\n]+)/gi,
  ];
  const paths: string[] = [];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const found = match[1]?.trim();
      if (found && !paths.includes(found)) paths.push(found);
    }
  }
  return paths;
}

/** Extracts the first key path quoted in OpenSSH's bad-permissions stderr when present. */
export function extractBadKeyPath(text: string): string | undefined {
  return extractBadKeyPaths(text)[0];
}

function normalizeKeyPath(filePath: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return win32.normalize(filePath.replace(/\//g, "\\")).replace(/\\+$/, "").toLowerCase();
  }
  return posix.normalize(filePath).replace(/\/+$/, "");
}

/**
 * True when OpenSSH stderr reports bad permissions for `keyFile` (or when `keyFile` is unspecified
 * or stderr did not name any key path). Ignores warnings for unrelated keys in `~/.ssh/config` so
 * booting retries are not aborted by another key.
 */
export function isBadKeyPermissionsFor(
  text: string,
  keyFile?: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!isOpenSshBadKeyPermissions(text)) return false;
  if (keyFile === undefined) return true;
  const reported = extractBadKeyPaths(text);
  if (reported.length === 0) return true;
  const expected = normalizeKeyPath(keyFile, platform);
  return reported.some((candidate) => normalizeKeyPath(candidate, platform) === expected);
}

/** Actionable stop when OpenSSH rejects a private key for overly broad local file permissions. */
export function badKeyPermissionsError(
  options: { keyFile?: string; stderr?: string; platform?: NodeJS.Platform } = {},
): OpsCrewError {
  const platform = options.platform ?? process.platform;
  const reported = options.stderr ? extractBadKeyPaths(options.stderr) : [];
  const matched =
    options.keyFile !== undefined
      ? reported.find(
          (candidate) =>
            normalizeKeyPath(candidate, platform) ===
            normalizeKeyPath(options.keyFile as string, platform),
        )
      : undefined;
  const target = matched ?? reported[0] ?? options.keyFile;
  const quoted = target ?? "<path-to-private-key>";
  const message = target
    ? `SSH refused to use the private key at ${target} because its file permissions are too open, so OpsCrew stopped waiting.`
    : "SSH refused to use the private key because its file permissions are too open, so OpsCrew stopped waiting.";
  const hint =
    platform === "win32"
      ? `Lock down the key's Windows permissions so only you and SYSTEM can read it, then try again (PowerShell): icacls "${quoted}" /reset; icacls "${quoted}" /inheritance:r /grant:r "$($env:USERNAME):(F)" /grant:r "${WINDOWS_SYSTEM_SID}:(F)"`
      : `Make the private key readable only by you (\`chmod 600 "${quoted}"\`), then try again.`;
  return new OpsCrewError("PHASE_PRECONDITION", message, { hint });
}
