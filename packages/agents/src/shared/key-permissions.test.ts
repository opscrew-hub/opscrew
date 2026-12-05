import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  badKeyPermissionsError,
  extractBadKeyPath,
  extractBadKeyPaths,
  isBadKeyPermissionsFor,
  isOpenSshBadKeyPermissions,
  restrictPrivateKeyPermissions,
} from "./key-permissions";

const execFileAsync = promisify(execFile);

describe("restrictPrivateKeyPermissions", () => {
  it("applies mode 0600 on POSIX platforms without running icacls", async () => {
    const chmodCalls: Array<[string, number]> = [];
    const execCalls: Array<[string, readonly string[]]> = [];
    const ok = await restrictPrivateKeyPermissions("/home/alice/.opscrew/deploy_key", {
      platform: "linux",
      chmodFile: async (file, mode) => {
        chmodCalls.push([file, mode]);
      },
      exec: async (file, args) => {
        execCalls.push([file, args]);
        return { stdout: "", stderr: "" };
      },
    });
    expect(ok).toBe(true);
    expect(chmodCalls).toEqual([["/home/alice/.opscrew/deploy_key", 0o600]]);
    expect(execCalls).toEqual([]);
  });

  it("resets explicit ACEs, disables NTFS inheritance, and grants only current user SID and SYSTEM on Windows", async () => {
    const calls: Array<[string, readonly string[]]> = [];
    const keyPath = "C:\\Users\\Alice\\.opscrew\\projects\\p1\\deploy_key";
    const ok = await restrictPrivateKeyPermissions(keyPath, {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      exec: async (file, args) => {
        calls.push([file, args]);
        if (file.endsWith("whoami.exe")) {
          return {
            stdout: '"WORKSTATION\\Alice","S-1-5-21-100-200-300-1001"\r\n',
            stderr: "",
          };
        }
        return { stdout: "Successfully processed 1 files\r\n", stderr: "" };
      },
    });
    expect(ok).toBe(true);
    expect(calls).toEqual([
      ["C:\\Windows\\System32\\whoami.exe", ["/user", "/fo", "csv", "/nh"]],
      ["C:\\Windows\\System32\\icacls.exe", [keyPath, "/reset", "/Q"]],
      [
        "C:\\Windows\\System32\\icacls.exe",
        [
          keyPath,
          "/inheritance:r",
          "/grant:r",
          "*S-1-5-21-100-200-300-1001:(F)",
          "/grant:r",
          "*S-1-5-18:(F)",
          "/Q",
        ],
      ],
    ]);
  });

  it("falls back to DOMAIN\\USERNAME when whoami.exe fails on Windows", async () => {
    const calls: Array<[string, readonly string[]]> = [];
    const keyPath = "C:\\Users\\Alice\\.opscrew\\projects\\p1\\check_key";
    const ok = await restrictPrivateKeyPermissions(keyPath, {
      platform: "win32",
      env: { SystemRoot: "D:\\Win", USERDOMAIN: "CORP", USERNAME: "Alice" },
      exec: async (file, args) => {
        calls.push([file, args]);
        if (file.endsWith("whoami.exe")) throw new Error("whoami missing");
        return { stdout: "", stderr: "" };
      },
    });
    expect(ok).toBe(true);
    expect(calls[1]).toEqual(["D:\\Win\\System32\\icacls.exe", [keyPath, "/reset", "/Q"]]);
    expect(calls[2]).toEqual([
      "D:\\Win\\System32\\icacls.exe",
      [keyPath, "/inheritance:r", "/grant:r", "CORP\\Alice:(F)", "/grant:r", "*S-1-5-18:(F)", "/Q"],
    ]);
  });

  it("does not run icacls if no user principal can be resolved", async () => {
    const calls: Array<[string, readonly string[]]> = [];
    const ok = await restrictPrivateKeyPermissions("C:\\Users\\Alice\\deploy_key", {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      username: () => "",
      exec: async (file, args) => {
        calls.push([file, args]);
        if (file.endsWith("whoami.exe")) return { stdout: "", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    expect(ok).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe("C:\\Windows\\System32\\whoami.exe");
  });

  it("returns false cleanly when icacls fails (for example on a non-NTFS volume)", async () => {
    const ok = await restrictPrivateKeyPermissions("E:\\deploy_key", {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      exec: async (file) => {
        if (file.endsWith("whoami.exe")) {
          return { stdout: '"PC\\User","S-1-5-21-1-2-3-1001"\r\n', stderr: "" };
        }
        throw new Error("icacls exit 1");
      },
    });
    expect(ok).toBe(false);
  });

  it.runIf(process.platform === "win32")(
    "strips inherited and explicit NTFS ACEs leaving only current user SID and SYSTEM in locale-independent SDDL",
    async () => {
      const dir = await tempDir("opscrew-key-acl-");
      const file = join(dir, "deploy_key");
      const aclFile = join(dir, "deploy_key.acl");
      const sys32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
      const icacls = join(sys32, "icacls.exe");
      const whoami = join(sys32, "whoami.exe");
      try {
        await writeFile(file, "fake-key\n", { mode: 0o600 });
        // Grant an explicit Everyone (S-1-1-0) ACE to confirm /reset clears pre-existing explicit entries too.
        await execFileAsync(icacls, [file, "/grant", "*S-1-1-0:(R)", "/Q"], { windowsHide: true });
        expect(await restrictPrivateKeyPermissions(file)).toBe(true);
        const { stdout: whoamiOut } = await execFileAsync(whoami, ["/user", "/fo", "csv", "/nh"], {
          encoding: "utf8",
          windowsHide: true,
        });
        const sid = /"(S-\d+(?:-\d+)+)"\s*$/.exec(whoamiOut.trim())?.[1];
        expect(sid).toBeDefined();
        await execFileAsync(icacls, [file, "/save", aclFile, "/Q"], { windowsHide: true });
        // icacls /save writes UTF-16LE SDDL lines: line 1 is filename, line 2 is e.g. D:PAI(A;;FA;;;SY)(A;;FA;;;S-1-5-21-...).
        const sddlText = await readFile(aclFile, "utf16le");
        const sddlLine = sddlText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.startsWith("D:"));
        expect(sddlLine).toBeDefined();
        expect(sddlLine).toMatch(/^D:P/);
        const aces = [...(sddlLine ?? "").matchAll(/\([^)]+\)/g)].map((m) => m[0]).sort();
        const userTrustee = sid?.endsWith("-500") ? "LA" : sid;
        expect(aces).toEqual([`(A;;FA;;;${userTrustee})`, "(A;;FA;;;SY)"].sort());
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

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
