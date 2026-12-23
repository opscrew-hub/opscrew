import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findExecutable,
  NodeCommandRunner,
  Redactor,
  windowsFileIsOwnerOnly,
  withOpenSshKeyFile,
} from "./index";
import { fakePpk, tempDir } from "./testing";

vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  return { ...os, homedir: vi.fn(os.homedir) };
});
afterEach(() => vi.mocked(homedir).mockReset());

const POSIX = process.platform !== "win32";

async function setup() {
  const dir = await tempDir("opscrew-ssh-key-");
  const homeDir = join(dir, ".opscrew");
  const ppk = fakePpk();
  const keyFile = join(dir, "server key"); // any name: the first line decides
  await writeFile(keyFile, ppk.text);
  const redactor = new Redactor();
  const folder = join(homeDir, "tmp-keys");
  const left = async () => (existsSync(folder) ? readdir(folder) : []);
  return { dir, homeDir, folder, keyFile, ppk, redactor, deps: { homeDir, redactor }, left };
}

describe("withOpenSshKeyFile", () => {
  it("passes any other key file as it is, and a missing one", async () => {
    const s = await setup();
    const other = join(s.dir, "id_ed25519.ppk");
    await writeFile(other, "-----BEGIN OPENSSH PRIVATE KEY-----\n");
    for (const file of [other, join(s.dir, "none"), "~/none"]) {
      await withOpenSshKeyFile(file, s.deps, async (given, named) => {
        expect(given).toBe(file);
        expect(named("x")).toBe("x");
      });
    }
    expect(existsSync(s.homeDir)).toBe(false);
  });

  it("gives a converted, owner-only file in OpsCrew's folder and removes it afterwards", async () => {
    const s = await setup();
    const result = await withOpenSshKeyFile(s.keyFile, s.deps, async (file) => {
      expect(file.startsWith(join(s.folder, `${process.pid}-`))).toBe(true);
      if (POSIX) expect((await stat(file)).mode & 0o777).toBe(0o600);
      else expect(await windowsFileIsOwnerOnly(file)).toBe(true);
      const text = await readFile(file, "utf8");
      expect(s.redactor.redact(text)).not.toContain(text.split("\n")[2]);
      return "done";
    });
    expect(result).toBe("done");
    expect(await s.left()).toEqual([]);
  });

  it("converts a `~/` path, which OpenSSH expands itself", async () => {
    const s = await setup();
    vi.mocked(homedir).mockReturnValue(s.dir);
    await withOpenSshKeyFile("~/server key", s.deps, async (file) => {
      expect(file.startsWith(s.folder)).toBe(true);
    });
    expect(await s.left()).toEqual([]);
  });

  it("is empty while it isn't owner-only yet, and is removed when it can't be", async () => {
    const s = await setup();
    const seen: string[] = [];
    const restrict = async (file: string) => {
      seen.push(await readFile(file, "utf8"));
      return false;
    };
    const use = vi.fn();
    await expect(withOpenSshKeyFile(s.keyFile, { ...s.deps, restrict }, use)).rejects.toMatchObject(
      {
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(s.keyFile),
      },
    );
    expect(seen).toEqual([""]);
    expect(use).not.toHaveBeenCalled();
    expect(await s.left()).toEqual([]);
  });

  it.runIf(POSIX)("stops when the file system ignores modes", async () => {
    const s = await setup();
    const restrict = async (file: string) => {
      const { chmod } = await import("node:fs/promises");
      await chmod(file, 0o644);
      return true;
    };
    await expect(
      withOpenSshKeyFile(s.keyFile, { ...s.deps, restrict }, async () => {}),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(await s.left()).toEqual([]);
  });

  it("leaves no file after a failure, a timeout or a cancelled command (SC-9902)", async () => {
    const s = await setup();
    const runner = new NodeCommandRunner();
    const wait = ["-e", "setTimeout(() => {}, 60000)"];
    await expect(
      withOpenSshKeyFile(s.keyFile, s.deps, async () => {
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(await s.left()).toEqual([]);

    const timedOut = await withOpenSshKeyFile(s.keyFile, s.deps, () =>
      runner.run(process.execPath, wait, { timeoutMs: 200 }),
    );
    expect(timedOut.timedOut).toBe(true);
    expect(await s.left()).toEqual([]);

    const stop = new AbortController();
    const cancelled = withOpenSshKeyFile(s.keyFile, s.deps, () => {
      setTimeout(() => stop.abort(), 200);
      return runner.run(process.execPath, wait, { signal: stop.signal });
    });
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(await s.left()).toEqual([]);
  });

  it("removes a killed run's files first, never one in use", async () => {
    const s = await setup();
    await mkdir(s.folder, { recursive: true });
    // 7 no longer runs, 8 does; this process's id was an earlier process's (a container's, say).
    for (const name of ["7-a", "8-b", `${process.pid}-c`, "notes"]) {
      await writeFile(join(s.folder, name), "");
    }
    const deps = { ...s.deps, isRunning: (pid: number) => pid === 8 };
    await withOpenSshKeyFile(s.keyFile, deps, async (first) => {
      await withOpenSshKeyFile(s.keyFile, deps, async (second) => {
        expect(second).not.toBe(first);
        const names = [first, second].map((file) => file.slice(s.folder.length + 1));
        expect((await s.left()).sort()).toEqual(["8-b", "notes", ...names].sort());
      });
      expect(existsSync(first)).toBe(true);
    });
    expect((await s.left()).sort()).toEqual(["8-b", "notes"]);
  });

  it("asks the system whether a process runs", async () => {
    const s = await setup();
    await mkdir(s.folder, { recursive: true });
    const ended = spawnSync(process.execPath, ["-e", ""]).pid;
    for (const pid of [ended, process.ppid]) await writeFile(join(s.folder, `${pid}-a`), "");
    await withOpenSshKeyFile(s.keyFile, s.deps, async () => {});
    expect(await s.left()).toEqual([`${process.ppid}-a`]);
  });

  it("puts the user's path back into OpenSSH's messages", async () => {
    const s = await setup();
    await withOpenSshKeyFile(s.keyFile, s.deps, async (file, named) => {
      const doubled = file.replaceAll("\\", "\\\\");
      expect(named(`Load key "${doubled}": x\nno such identity: ${file}`)).toBe(
        `Load key "${s.keyFile}": x\nno such identity: ${s.keyFile}`,
      );
    });
  });

  it("stops at an encrypted file before it writes anything", async () => {
    const s = await setup();
    await writeFile(s.keyFile, fakePpk({ encryption: "aes256-cbc" }).text);
    await expect(withOpenSshKeyFile(s.keyFile, s.deps, async () => {})).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(existsSync(s.homeDir)).toBe(false);
  });

  const sshKeygen = findExecutable("ssh-keygen");
  it.skipIf(sshKeygen === undefined)(
    "OpenSSH accepts the file and its permissions (skipped without ssh-keygen on PATH)",
    async () => {
      const s = await setup();
      await withOpenSshKeyFile(s.keyFile, s.deps, async (file) => {
        const read = spawnSync(sshKeygen as string, ["-y", "-f", file], { encoding: "utf8" });
        expect(read.stdout).toContain(s.ppk.publicKey);
      });
    },
  );
});
