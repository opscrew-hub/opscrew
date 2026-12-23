import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findExecutable,
  looksLikePrivateKey,
  NodeCommandRunner,
  Redactor,
  windowsFileIsOwnerOnly,
  withOpenSshKeyFile,
} from "./index";
import { fakePpk, fakeSecret, tempDir } from "./testing";

vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  return { ...os, homedir: vi.fn(os.homedir) };
});
afterEach(() => vi.mocked(homedir).mockReset());

const POSIX = process.platform !== "win32";
/** This computer's name as the converted files' names hold it. */
const HOST = hostname()
  .replace(/[^A-Za-z0-9_-]/g, "_")
  .slice(0, 63);
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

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
      expect(file.startsWith(join(s.folder, `${process.pid}.${HOST}.`))).toBe(true);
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
      if (file !== s.folder) seen.push(await readFile(file, "utf8"));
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
    for (const name of [`7.${HOST}.a`, `8.${HOST}.b`, `${process.pid}.${HOST}.c`, "notes"]) {
      await writeFile(join(s.folder, name), "");
    }
    const deps = { ...s.deps, isRunning: (pid: number) => pid === 8 };
    await withOpenSshKeyFile(s.keyFile, deps, async (first) => {
      await withOpenSshKeyFile(s.keyFile, deps, async (second) => {
        expect(second).not.toBe(first);
        const names = [first, second].map((file) => file.slice(s.folder.length + 1));
        expect((await s.left()).sort()).toEqual([`8.${HOST}.b`, "notes", ...names].sort());
      });
      expect(existsSync(first)).toBe(true);
    });
    expect((await s.left()).sort()).toEqual([`8.${HOST}.b`, "notes"]);
  });

  it("leaves another computer's files in a shared folder until they are a day old", async () => {
    const s = await setup();
    await mkdir(s.folder, { recursive: true });
    const names = [
      `7.${HOST}.a`,
      "7.other-pc.new",
      `${process.pid}.other-pc.new`,
      "8.other-pc.old",
    ];
    for (const name of names) await writeFile(join(s.folder, name), "");
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(join(s.folder, "8.other-pc.old"), old, old);
    // No process with these ids runs here, which says nothing about the other computer.
    await withOpenSshKeyFile(s.keyFile, { ...s.deps, isRunning: () => false }, async () => {});
    expect((await s.left()).sort()).toEqual(
      ["7.other-pc.new", `${process.pid}.other-pc.new`].sort(),
    );
  });

  it("keeps the command's own result when the file can't be removed, and removes it later", async () => {
    const s = await setup();
    const before = SIGNALS.map((signal) => process.listenerCount(signal));
    let stuck = "";
    // A folder in the file's place can't be removed as a file.
    const block = async (file: string) => {
      stuck = file;
      await rm(file);
      await mkdir(file);
    };
    const result = await withOpenSshKeyFile(s.keyFile, s.deps, async (file) => {
      await block(file);
      return "done";
    });
    expect(result).toBe("done");
    expect(existsSync(stuck)).toBe(true);
    await rm(stuck, { recursive: true });
    await writeFile(stuck, "");

    // The next conversion's sweep takes it.
    await withOpenSshKeyFile(s.keyFile, s.deps, async () => {
      expect(existsSync(stuck)).toBe(false);
    });
    expect(SIGNALS.map((signal) => process.listenerCount(signal))).toEqual(before);

    await expect(
      withOpenSshKeyFile(s.keyFile, s.deps, async (file) => {
        await block(file);
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    await rm(stuck, { recursive: true });
    await withOpenSshKeyFile(s.keyFile, s.deps, async () => {});
    expect(SIGNALS.map((signal) => process.listenerCount(signal))).toEqual(before);
  });

  it("names OpsCrew's folder when it can't write there", async () => {
    const s = await setup();
    await mkdir(s.homeDir);
    await writeFile(s.folder, "a file in the folder's place");
    await expect(withOpenSshKeyFile(s.keyFile, s.deps, async () => {})).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: `OpsCrew couldn't write its temporary copy of the key ${s.keyFile} in its folder ${s.folder} (EEXIST), so it didn't use the key.`,
      hint: expect.stringContaining(s.homeDir),
    });

    // The copy itself can't be written: its name is never said.
    await rm(s.folder);
    const restrict = async (file: string) => {
      if (file === s.folder) return true;
      await rm(file);
      await mkdir(file, { mode: 0o700 });
      return true;
    };
    const failed = await withOpenSshKeyFile(
      s.keyFile,
      { ...s.deps, restrict },
      async () => {},
    ).catch((error: Error) => error);
    expect(failed).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect((failed as Error).message).toContain(`in its folder ${s.folder} (`);
    expect((failed as Error).message).not.toContain(HOST);
    // What it left in the way goes with the next conversion.
    for (const name of await s.left()) {
      await rm(join(s.folder, name), { recursive: true });
    }
    await withOpenSshKeyFile(s.keyFile, s.deps, async () => {});
    expect(await s.left()).toEqual([]);
  });

  it("makes its folder owner-only when it creates it", async () => {
    const s = await setup();
    await withOpenSshKeyFile(s.keyFile, s.deps, async () => {
      if (POSIX) expect((await stat(s.folder)).mode & 0o777).toBe(0o700);
      else expect(await windowsFileIsOwnerOnly(s.folder)).toBe(true);
    });
  });

  it("asks the system whether a process runs", async () => {
    const s = await setup();
    await mkdir(s.folder, { recursive: true });
    const ended = spawnSync(process.execPath, ["-e", ""]).pid;
    for (const pid of [ended, process.ppid])
      await writeFile(join(s.folder, `${pid}.${HOST}.a`), "");
    await withOpenSshKeyFile(s.keyFile, s.deps, async () => {});
    expect(await s.left()).toEqual([`${process.ppid}.${HOST}.a`]);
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

describe("a converted key when the process ends (SC-9902)", () => {
  it("listens for the end only while a converted file is in use, before anyone else", async () => {
    const s = await setup();
    const counts = () => ["exit", ...SIGNALS].map((event) => process.listenerCount(event));
    const before = counts();
    const other = () => {};
    process.on("SIGTERM", other);
    try {
      await withOpenSshKeyFile(join(s.dir, "none"), s.deps, async () => {
        process.off("SIGTERM", other);
        expect(counts()).toEqual(before);
        process.on("SIGTERM", other);
      });
      await withOpenSshKeyFile(s.keyFile, s.deps, async () => {
        await withOpenSshKeyFile(s.keyFile, s.deps, async () => {});
        // It hears a signal first, so it still sees a listener that then removes itself.
        expect(process.listeners("SIGTERM").at(-1)).toBe(other);
        process.off("SIGTERM", other);
        expect(counts()).toEqual(before.map((count) => count + 1));
      });
    } finally {
      process.off("SIGTERM", other);
    }
    expect(counts()).toEqual(before);
  });

  /**
   * A child process that runs `body` (it sees `file`) while it uses a converted key, prints `ready`
   * and waits; with `signal`, it gets that signal then. How it ended, and the files it left.
   */
  async function child(body: string, signal?: NodeJS.Signals) {
    const s = await setup();
    const module = new URL("./ssh-key-file.ts", import.meta.url).href;
    const script = `
      const { existsSync } = await import("node:fs");
      const { withOpenSshKeyFile } = await import(${JSON.stringify(module)});
      const deps = { homeDir: ${JSON.stringify(s.homeDir)}, redactor: { addLiteral() {} } };
      await withOpenSshKeyFile(${JSON.stringify(s.keyFile)}, deps, async (file) => {
        if (!existsSync(file)) process.exit(99);
        ${body}
        console.log("ready");
        await new Promise((resolve) => setTimeout(resolve, 60_000));
      });`;
    const started = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let said = "";
    started.stderr.on("data", (chunk) => {
      said += chunk;
    });
    started.stdout.on("data", (chunk) => {
      said += chunk;
      if (signal !== undefined && String(chunk).includes("ready")) started.kill(signal);
    });
    const end = await new Promise<{ code: number | null; signal: string | null }>((resolve) =>
      started.on("close", (code, by) => resolve({ code, signal: by })),
    );
    return { ...end, said, left: await s.left() };
  }
  const SLOW = 180_000;

  it(
    "removes it on process.exit, and keeps the exit code",
    async () => {
      expect(await child("process.exit(7);")).toEqual({
        code: 7,
        signal: null,
        said: "",
        left: [],
      });
    },
    SLOW,
  );

  it(
    "removes it on a signal nobody else hears, and ends as that signal does",
    async () => {
      // Emitted, not sent: on Windows a sent signal ends the process before it can do anything.
      const end = await child('process.emit("SIGINT", "SIGINT");');
      expect(end.left).toEqual([]);
      expect(end).toMatchObject(
        POSIX ? { code: null, signal: "SIGINT" } : { code: 0xc000013a, signal: null },
      );
    },
    SLOW,
  );

  it(
    "leaves a signal to whoever else hears it, with the key still there for a clean stop",
    async () => {
      const end = await child(`
        process.once("SIGTERM", () => {
          setTimeout(() => process.exit(existsSync(file) ? 5 : 6), 50);
        });
        process.emit("SIGTERM", "SIGTERM");`);
      expect(end).toMatchObject({ code: 5, signal: null, left: [] });
    },
    SLOW,
  );

  it.runIf(POSIX).each(SIGNALS)(
    "removes it when %s is sent (skipped on Windows, where a sent signal is a hard stop)",
    async (signal) => {
      expect(await child("", signal)).toMatchObject({ code: null, signal, left: [] });
    },
    SLOW,
  );
});

describe("looksLikePrivateKey", () => {
  it("tells a key's text from a path", () => {
    const ppk = fakePpk().text;
    for (const text of [
      fakeSecret("private-key-pem", "looks-like"),
      ppk,
      ppk.replaceAll("\n", " "),
      `"${ppk.replaceAll("\n", "\\n")}"`,
    ]) {
      expect(looksLikePrivateKey(text)).toBe(true);
    }
    for (const path of [
      "~/.ssh/id_ed25519",
      "C:\\Users\\me\\PuTTY keys\\server.ppk",
      "agent",
      "",
    ]) {
      expect(looksLikePrivateKey(path)).toBe(false);
    }
  });
});
