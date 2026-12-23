import { describe, expect, it } from "vitest";
import {
  badKeyPermissionsError,
  extractBadKeyPath,
  extractBadKeyPaths,
  isBadKeyPermissionsFor,
  isOpenSshBadKeyPermissions,
} from "./key-permissions";

describe("OpenSSH bad key permission detection", () => {
  const winStderr = [
    "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
    "@         WARNING: UNPROTECTED PRIVATE KEY FILE!          @",
    "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
    "Permissions for 'C:\\Users\\Alice\\.opscrew\\projects\\p1\\deploy_key' are too open.",
    "It is required that your private key files are NOT accessible by others.",
    "This private key will be ignored.",
    'Load key "C:\\Users\\Alice\\.opscrew\\projects\\p1\\deploy_key": bad permissions',
    "deploy@203.0.113.10: Permission denied (publickey).",
  ].join("\r\n");

  const posixStderr =
    "Permissions 0644 for '/home/alice/.opscrew/projects/p1/deploy_key' are too open.\n" +
    'Load key "/home/alice/.opscrew/projects/p1/deploy_key": bad permissions\n';

  it("recognizes Windows and POSIX OpenSSH bad-permission stderr and ignores normal auth failures", () => {
    expect(isOpenSshBadKeyPermissions(winStderr)).toBe(true);
    expect(isOpenSshBadKeyPermissions(posixStderr)).toBe(true);
    expect(isOpenSshBadKeyPermissions("bad permissions: ignore key: /tmp/id_ed25519")).toBe(true);
    expect(isOpenSshBadKeyPermissions("deploy@203.0.113.10: Permission denied (publickey).")).toBe(
      false,
    );
    expect(
      isOpenSshBadKeyPermissions("ssh: connect to host 203.0.113.10 port 22: Connection refused"),
    ).toBe(false);
  });

  it("matches only the expected keyFile (case- and slash-insensitive on Windows) and ignores unrelated ~/.ssh/config keys", () => {
    expect(
      isBadKeyPermissionsFor(winStderr, "c:/users/alice/.opscrew/projects/p1/deploy_key", "win32"),
    ).toBe(true);
    expect(isBadKeyPermissionsFor(winStderr, "C:\\Users\\Alice\\.ssh\\other_key", "win32")).toBe(
      false,
    );
    expect(
      isBadKeyPermissionsFor(posixStderr, "/home/alice/.opscrew/projects/p1/deploy_key", "linux"),
    ).toBe(true);
    expect(isBadKeyPermissionsFor(posixStderr, "/home/alice/.ssh/id_rsa", "linux")).toBe(false);
    // When both an unrelated key and OpsCrew's key appear in stderr, still matches OpsCrew's key.
    const both = `Permissions 0644 for '/home/alice/.ssh/id_rsa' are too open.\n${posixStderr}`;
    expect(extractBadKeyPaths(both)).toEqual([
      "/home/alice/.ssh/id_rsa",
      "/home/alice/.opscrew/projects/p1/deploy_key",
    ]);
    expect(
      isBadKeyPermissionsFor(both, "/home/alice/.opscrew/projects/p1/deploy_key", "linux"),
    ).toBe(true);
    // When stderr has the warning without a path, still matches.
    expect(
      isBadKeyPermissionsFor(
        "WARNING: UNPROTECTED PRIVATE KEY FILE!",
        "/home/alice/.opscrew/projects/p1/deploy_key",
        "linux",
      ),
    ).toBe(true);
  });

  it("extracts the quoted key path and formats platform-appropriate remediation hints", () => {
    expect(extractBadKeyPath(winStderr)).toBe(
      "C:\\Users\\Alice\\.opscrew\\projects\\p1\\deploy_key",
    );
    expect(extractBadKeyPath(posixStderr)).toBe("/home/alice/.opscrew/projects/p1/deploy_key");

    const winErr = badKeyPermissionsError({ stderr: winStderr, platform: "win32" });
    expect(winErr.code).toBe("PHASE_PRECONDITION");
    expect(winErr.message).toContain("C:\\Users\\Alice\\.opscrew\\projects\\p1\\deploy_key");
    expect(winErr.hint).toContain("icacls");
    expect(winErr.hint).toContain("/reset");
    expect(winErr.hint).toContain("/inheritance:r");
    expect(winErr.hint).toContain("*S-1-5-18:(F)");

    const posixErr = badKeyPermissionsError({ stderr: posixStderr, platform: "linux" });
    expect(posixErr.code).toBe("PHASE_PRECONDITION");
    expect(posixErr.hint).toContain('chmod 600 "/home/alice/.opscrew/projects/p1/deploy_key"');
  });
});
