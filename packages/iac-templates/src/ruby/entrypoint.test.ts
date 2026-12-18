import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { RUBY_RUNTIMES, type RubyRuntime } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import {
  RUBY_ENTRYPOINT_PATH,
  RUBY_IMAGE_ENTRYPOINT,
  RUBY_RUNTIME_USER,
  RUBY_TMPFS,
  type RubyEntrypointRoots,
  rubyEntrypointEnv,
  rubyEntrypointSh,
} from "./entrypoint";
import { rubySizerEnv } from "./sizer";

const WORKERS = `\${WEB_CONCURRENCY}`;
const THREADS = `\${RAILS_MAX_THREADS}`;
const DRAIN = `\${OPSCREW_RUBY_DRAIN_SECONDS}`;

describe("the image's entrypoint", () => {
  it("runs tini as PID 1 without -g, so only the server gets SIGTERM and drains", () => {
    expect(RUBY_IMAGE_ENTRYPOINT).toEqual(["/usr/local/bin/tini", "--", RUBY_ENTRYPOINT_PATH]);
    expect(RUBY_IMAGE_ENTRYPOINT).not.toContain("-g");
  });

  it("runs as uid 10001 with a /tmp in memory only that user can open", () => {
    expect(RUBY_RUNTIME_USER).toBe("10001:10001");
    expect(RUBY_TMPFS).toBe("/tmp:mode=0700,uid=10001,gid=10001");
  });
});

describe("rubyEntrypointEnv", () => {
  it("passes the drain seconds to the web command through the environment", () => {
    expect(rubyEntrypointEnv(30)).toEqual({ OPSCREW_RUBY_DRAIN_SECONDS: "30" });
  });

  it("refuses a drain that is not a whole number of seconds of at least 1", () => {
    for (const drain of [0, -5, 1.5, Number.NaN]) {
      expect(() => rubyEntrypointEnv(drain)).toThrow(/whole number of seconds/);
    }
  });
});

describe("rubyEntrypointSh", () => {
  it("starts with a shebang, set -eu and umask 077, in the image's WORKDIR", () => {
    const script = rubyEntrypointSh({ runtime: "puma", webCommand: ["x"] });
    expect(script.split("\n")[0]).toBe("#!/bin/sh");
    expect(script).toContain("\nset -eu\numask 077\nif ");
    expect(script).not.toMatch(/^cd /m);
    expect(script.trimEnd().split("\n").at(-1)).toBe("exec x");
  });

  it("runs any arguments as they are, before the web server's steps", () => {
    const script = rubyEntrypointSh({ runtime: "puma", webCommand: ["x"] });
    const passthrough = script.indexOf('if [ "$#" -gt 0 ]; then\n  exec "$@"\nfi\n');
    expect(passthrough).toBeGreaterThan(0);
    expect(passthrough).toBeLessThan(script.indexOf("OPSCREW_RUBY_DRAIN_SECONDS"));
    expect(passthrough).toBeLessThan(script.indexOf("opscrew_ruby_size"));
  });

  it("sizes the workers for every Ruby runtime, before it checks what the web command reads", () => {
    for (const runtime of RUBY_RUNTIMES) {
      const script = rubyEntrypointSh({ runtime, webCommand: ["x", `-w=${WORKERS}`] });
      expect(script, runtime).toContain("\nopscrew_ruby_size\n");
      expect(script, runtime).toContain("_opscrew_root='/sys/fs/cgroup'");
      expect(script.indexOf("\nopscrew_ruby_size\n")).toBeLessThan(
        script.indexOf(': "${WEB_CONCURRENCY:?'),
      );
    }
  });

  it("quotes the web command's words that read a variable", () => {
    const script = rubyEntrypointSh({
      runtime: "puma",
      webCommand: ["bundle", "exec", "puma", `--workers=${WORKERS}`, `--threads=${THREADS}`],
    });
    expect(script.trimEnd().split("\n").at(-1)).toBe(
      `exec bundle exec puma "--workers=${WORKERS}" "--threads=${THREADS}"`,
    );
  });

  it.each([
    ["a space", ["puma", "a b"]],
    ["a semicolon", ["puma;", "x"]],
    ["a command substitution", ["$(id)"]],
    ["a bare variable", ["$HOME"]],
    ["a quote", ["it's"]],
    ["a backtick", ["`id`"]],
    ["parentheses", ["app()"]],
    ["an empty word", ["puma", ""]],
  ])("refuses a web command word with %s", (_name, webCommand) => {
    expect(() => rubyEntrypointSh({ runtime: "puma", webCommand })).toThrow(/can hold only/);
  });

  it("reads only OpsCrew's Ruby variables and the sizes, so no secret reaches the server's command line", () => {
    for (const word of [
      `--key=\${SECRET_KEY_BASE}`,
      `\${RAILS_MASTER_KEY}`,
      `\${DATABASE_URL}`,
      `\${OPSCREW_RUBY}`,
      `\${opscrew_ruby_x}`,
      `\${WEB_CONCURRENCY_X}`,
      // OpsCrew's own secrets are OPSCREW_ variables too.
      `--password=\${OPSCREW_DB_PASSWORD}`,
      `\${OPSCREW_DATA_KEY}`,
    ]) {
      expect(() => rubyEntrypointSh({ runtime: "falcon", webCommand: ["falcon", word] })).toThrow(
        /OPSCREW_RUBY_/,
      );
    }
  });

  it("checks each variable the web command reads, once, right before it starts", () => {
    const script = rubyEntrypointSh({
      runtime: "puma",
      webCommand: ["x", `--a=\${OPSCREW_RUBY_A}`, `\${OPSCREW_RUBY_B}:\${OPSCREW_RUBY_A}`],
    });
    const tail = script.trimEnd().split("\n").slice(-3);
    expect(tail).toEqual([
      `: "\${OPSCREW_RUBY_A:?is not set or is empty: the web command reads it from the environment OpsCrew renders}"`,
      `: "\${OPSCREW_RUBY_B:?is not set or is empty: the web command reads it from the environment OpsCrew renders}"`,
      `exec x "--a=\${OPSCREW_RUBY_A}" "\${OPSCREW_RUBY_B}:\${OPSCREW_RUBY_A}"`,
    ]);
  });

  it("refuses an empty web command and roots a shell can't hold as they are", () => {
    expect(() => rubyEntrypointSh({ runtime: "puma", webCommand: [] })).toThrow(/can't be empty/);
    for (const tmp of ["/t'mp", '/t"mp', "/t$mp", "/t mp", "C:\\tmp", "/t%smp"]) {
      const roots = { tmp, cgroup: "/sys/fs/cgroup" };
      expect(() => rubyEntrypointSh({ runtime: "puma", webCommand: ["x"] }, roots)).toThrow(
        /root can hold only/,
      );
    }
  });
});

/**
 * The shell the harness runs the entrypoint with: `sh` (dash on Debian and Ubuntu, so on Linux
 * CI and in the Ruby image; bash from Git Bash on Windows), or OPSCREW_TEST_SH, such as `dash`.
 */
const SHELL = (process.env.OPSCREW_TEST_SH || "sh").split(" ");

/** Whether {@link SHELL} runs here (Git Bash on Windows); the sh tests skip without it. */
function shellWorks(): boolean {
  try {
    const result = spawnSync(SHELL[0] as string, [...SHELL.slice(1), "-c", "echo ok"], {
      encoding: "utf8",
    });
    return result.stdout?.trim() === "ok";
  } catch {
    return false;
  }
}

/** A fake server in the app's folder: prints its arguments and the variables it was given. */
const FAKE_SERVER = `printf 'args:%s\\n' "$*"
printf 'workers:%s\\n' "\${WEB_CONCURRENCY-unset}"
printf 'drain:%s\\n' "\${OPSCREW_RUBY_DRAIN_SECONDS-unset}"
`;

describe.skipIf(!shellWorks())(`the entrypoint in ${SHELL.join(" ")}`, () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /**
   * Fake app, /tmp and cgroup folders (2 CPUs, 1 GiB), with the fake server in the app's, which
   * the harness runs the entrypoint in, as the image's WORKDIR.
   */
  function roots(): RubyEntrypointRoots & { app: string } {
    dir = mkdtempSync(join(tmpdir(), "opscrew-ruby-entrypoint-"));
    const root = dir.replaceAll("\\", "/");
    const made = { app: `${root}/app`, tmp: `${root}/tmp`, cgroup: `${root}/cgroup` };
    for (const folder of Object.values(made)) mkdirSync(folder);
    chmodSync(made.tmp, 0o700);
    writeFileSync(`${made.app}/server.sh`, FAKE_SERVER);
    writeFileSync(`${made.cgroup}/cpu.max`, "200000 100000\n");
    writeFileSync(`${made.cgroup}/memory.max`, `${1024 * 1024 * 1024}\n`);
    return made;
  }

  /** Writes the entrypoint for `runtime` and runs it with `args` and only `env` (plus PATH). */
  function run(
    runtime: RubyRuntime,
    r: RubyEntrypointRoots & { app: string },
    env: Record<string, string>,
    args: string[] = [],
    webCommand = ["sh", "./server.sh", `--workers=${WORKERS}`, `--drain=${DRAIN}`],
  ) {
    const script = rubyEntrypointSh({ runtime, webCommand }, { tmp: r.tmp, cgroup: r.cgroup });
    const file = `${r.app}/entrypoint.sh`;
    writeFileSync(file, script);
    return spawnSync(SHELL[0] as string, [...SHELL.slice(1), file, ...args], {
      cwd: r.app,
      env: { PATH: process.env.PATH, ...env },
      encoding: "utf8",
    });
  }

  const WEB_ENV = { ...rubySizerEnv({}), ...rubyEntrypointEnv(30) };

  it("starts the web server in the app's folder with WEB_CONCURRENCY sized and the drain", () => {
    const result = run("puma", roots(), WEB_ENV);
    expect(result.status, result.stderr).toBe(0);
    // min(2 CPUs x 1, (1024 - 128) / 160)
    expect(result.stdout.trim().split("\n")).toEqual([
      "args:--workers=2 --drain=30",
      "workers:2",
      "drain:30",
    ]);
    expect(result.stderr).toContain("opscrew: Ruby workers (WEB_CONCURRENCY): 2, sized by min(");
  });

  it("starts the web server with rubyWorkers' count when the plan fixes it", () => {
    const env = { ...rubySizerEnv({ rubyWorkers: 3 }), ...rubyEntrypointEnv(30) };
    const result = run("falcon", roots(), env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("workers:3\n");
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
  ])("stops with a plain error when a variable the web command reads is %s", (_name, value) => {
    const web = ["sh", "./server.sh", `--threads=${THREADS}`];
    const env: Record<string, string> = { ...WEB_ENV };
    if (value !== undefined) env.RAILS_MAX_THREADS = value;
    const result = run("puma", roots(), env, [], web);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /RAILS_MAX_THREADS: is not set or is empty: the web command reads it from the environment OpsCrew renders\n$/,
    );
  });

  it("runs a Sidekiq, GoodJob or Solid Queue worker's command as it is, without the web server's steps", () => {
    const r = roots();
    // No drain and no /tmp: neither is needed to run a worker's command, which isn't sized.
    rmSync(r.tmp, { recursive: true });
    writeFileSync(`${r.app}/marker`, "the app's folder");
    const result = run("puma", r, {}, [
      "sh",
      "-c",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a JavaScript template.
      'echo "$0 $1 in $(cat marker), WEB_CONCURRENCY ${WEB_CONCURRENCY-unset}"',
      "bundle",
      "exec",
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("bundle exec in the app's folder, WEB_CONCURRENCY unset");
    expect(result.stderr).toBe("");
  });

  it("passes a worker's exit status on", () => {
    const result = run("puma-thruster", roots(), {}, ["sh", "-c", "exit 3"]);
    expect(result.status).toBe(3);
  });

  it.each<[string, string | undefined]>([
    ["unset", undefined],
    ["empty", ""],
    ["zero", "0"],
    ["a fraction", "1.5"],
    ["a leading zero", "030"],
    ["ten digits", "1234567890"],
  ])("stops with a plain error when the drain is %s", (_name, value) => {
    const env: Record<string, string> = { ...WEB_ENV };
    delete env.OPSCREW_RUBY_DRAIN_SECONDS;
    if (value !== undefined) env.OPSCREW_RUBY_DRAIN_SECONDS = value;
    const result = run("puma", roots(), env);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe(
      `opscrew: OPSCREW_RUBY_DRAIN_SECONDS must be a whole number of seconds of at least 1 with fewer than 10 digits, not "${value ?? ""}"; the web server drains for it, and OpsCrew renders it into the container's environment.`,
    );
  });

  it("stops with a plain error when /tmp is missing", () => {
    const r = roots();
    rmSync(r.tmp, { recursive: true });
    const result = run("puma", r, WEB_ENV);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe(
      `opscrew: ${r.tmp} is not a folder the app's user can write, so the app does not start; OpsCrew's Compose file mounts it in memory (tmpfs mode=0700,uid=10001,gid=10001), so give the container a writable ${r.tmp}.`,
    );
  });

  /**
   * The web environment with a fake `ls` first on PATH, which shows `mode` for any folder: Windows
   * has no Unix modes, so a real /tmp's can't be set there.
   */
  function withMode(r: RubyEntrypointRoots & { app: string }, mode: string) {
    const bin = `${r.app}/../bin`;
    mkdirSync(bin);
    writeFileSync(`${bin}/ls`, `#!/bin/sh\necho '${mode} 2 app app 40 Dec 17 12:00 /tmp'\n`, {
      mode: 0o755,
    });
    return { ...WEB_ENV, PATH: `${bin}${delimiter}${process.env.PATH}` };
  }

  it.each(["drwxrwxrwt", "drwxr-xr-x"])("warns when /tmp is %s, open to other users", (mode) => {
    const r = roots();
    const result = run("puma", r, withMode(r, mode));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(
      `opscrew: warning: ${r.tmp} is open to other users; OpsCrew's Compose file mounts it in memory with mode 0700 for uid 10001.\n`,
    );
  });

  it("says nothing of a /tmp only its user can open", () => {
    const r = roots();
    const result = run("puma", r, withMode(r, "drwx------"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("warning");
  });
});
