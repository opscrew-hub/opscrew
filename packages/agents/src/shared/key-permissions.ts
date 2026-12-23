import { posix, win32 } from "node:path";
import { OpsCrewError, WINDOWS_SYSTEM_SID } from "@opscrew/core";

/** Moved to `@opscrew/core` (feature 097), which the credentials file needs too. */
export {
  type RestrictPrivateKeyPermissionsOptions,
  restrictPrivateKeyPermissions,
} from "@opscrew/core";

/** Matches OpenSSH stderr when a private key file's permissions are too open on any platform. */
const OPENSSH_BAD_KEY_PERMISSIONS =
  /UNPROTECTED PRIVATE KEY FILE|Permissions(?:\s+[0-7]+)?\s+for\s+[^\r\n]+\bare too open|Load key\s+[^\r\n]+:\s*bad permissions|bad permissions:\s*ignore key/i;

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
