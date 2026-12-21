import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { restrictPrivateKeyPermissions, windowsFileIsOwnerOnly } from "./index";
import { tempDir } from "./testing";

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

describe("windowsFileIsOwnerOnly", () => {
  const USER_SID = "S-1-5-21-100-200-300-1001";
  const FILE = "C:\\Users\\Alice\\.opscrew\\credentials.env";

  /** An `exec` answering `whoami` with `sid` and `icacls /save` with `sddl` (UTF-16LE, as icacls). */
  function fakeWindows(sddl: string, sid: string | undefined = USER_SID) {
    const calls: Array<[string, readonly string[]]> = [];
    const exec = async (file: string, args: readonly string[]) => {
      calls.push([file, args]);
      if (file.endsWith("whoami.exe")) {
        if (sid === undefined) throw new Error("whoami missing");
        return { stdout: `"PC\\Alice","${sid}"\r\n`, stderr: "" };
      }
      await writeFile(args[2] as string, `\uFEFF${args[0]}\r\n${sddl}\r\n`, "utf16le");
      return { stdout: "", stderr: "" };
    };
    return { calls, exec, env: { SystemRoot: "C:\\Windows", USERNAME: "Alice" } };
  }

  it("accepts the ACL restrictPrivateKeyPermissions leaves: the user and SYSTEM only", async () => {
    const fake = fakeWindows(`D:PAI(A;;FA;;;SY)(A;;FA;;;${USER_SID})`);
    expect(await windowsFileIsOwnerOnly(FILE, fake)).toBe(true);
    expect(fake.calls[1]?.[0]).toBe("C:\\Windows\\System32\\icacls.exe");
    expect(fake.calls[1]?.[1].slice(0, 2)).toEqual([FILE, "/save"]);
    expect(fake.calls[1]?.[1][3]).toBe("/Q");
  });

  it("accepts LA for the built-in Administrator and ignores deny entries", async () => {
    const sid = "S-1-5-21-100-200-300-500";
    const fake = fakeWindows("D:PAI(D;;FA;;;WD)(A;;FA;;;SY)(A;;FA;;;LA)", sid);
    expect(await windowsFileIsOwnerOnly(FILE, fake)).toBe(true);
  });

  it.each([
    ["Everyone", `D:PAI(A;;FA;;;SY)(A;;FA;;;${USER_SID})(A;;FR;;;WD)`],
    ["Users, inherited", `D:AI(A;ID;FA;;;SY)(A;ID;FA;;;${USER_SID})(A;ID;0x1200a9;;;BU)`],
    ["Administrators", `D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;${USER_SID})`],
    ["another user", "D:PAI(A;;FA;;;SY)(A;;FA;;;S-1-5-21-100-200-300-1002)"],
    ["a null DACL", "D:NO_ACCESS_CONTROL"],
    ["no DACL", "O:BA"],
  ])("refuses an ACL that grants %s", async (_label, sddl) => {
    expect(await windowsFileIsOwnerOnly(FILE, fakeWindows(sddl))).toBe(false);
  });

  it("refuses when the user's SID is unknown or icacls fails", async () => {
    const noSid = fakeWindows(`D:PAI(A;;FA;;;SY)(A;;FA;;;${USER_SID})`, undefined);
    expect(await windowsFileIsOwnerOnly(FILE, noSid)).toBe(false);
    expect(noSid.calls).toHaveLength(1);

    const failing = async (file: string) => {
      if (file.endsWith("whoami.exe")) return { stdout: `"PC\\Alice","${USER_SID}"`, stderr: "" };
      throw new Error("icacls exit 2");
    };
    expect(await windowsFileIsOwnerOnly(FILE, { exec: failing, env: {} })).toBe(false);
  });

  it.runIf(process.platform === "win32")(
    "says yes after restrictPrivateKeyPermissions and no once Everyone may read it",
    async () => {
      const dir = await tempDir("opscrew-owner-only-");
      const file = join(dir, "credentials.env");
      const icacls = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
      try {
        await writeFile(file, "# OpsCrew\n", { mode: 0o600 });
        expect(await restrictPrivateKeyPermissions(file)).toBe(true);
        expect(await windowsFileIsOwnerOnly(file)).toBe(true);
        await execFileAsync(icacls, [file, "/grant", "*S-1-1-0:(R)", "/Q"], { windowsHide: true });
        expect(await windowsFileIsOwnerOnly(file)).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
