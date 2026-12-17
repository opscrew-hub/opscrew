import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PYTHON_RUNTIMES, type PythonRuntime } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import {
  PYTHON_ENTRYPOINT_PATH,
  PYTHON_IMAGE_ENTRYPOINT,
  PYTHON_RUNTIME_USER,
  PYTHON_STOP_BUFFER_SECONDS,
  PYTHON_TMPFS,
  type PythonEntrypointRoots,
  pythonEntrypointEnv,
  pythonEntrypointSh,
  pythonStopGraceSeconds,
} from "./entrypoint";
import { pythonSizerEnv } from "./sizer";

const WORKERS = `\${OPSCREW_PYTHON_WORKERS}`;
const DRAIN = `\${OPSCREW_PYTHON_DRAIN_SECONDS}`;

/** A web command like the Gunicorn renderer's (T8404), with the sized workers and the drain. */
const GUNICORN = [
  "gunicorn",
  "config.wsgi:application",
  "--bind=0.0.0.0:8000",
  `--workers=${WORKERS}`,
  `--graceful-timeout=${DRAIN}`,
  "--worker-tmp-dir=/tmp",
];

describe("the image's entrypoint", () => {
  it("runs tini as PID 1 without -g, so only the server gets SIGTERM and drains", () => {
    expect(PYTHON_IMAGE_ENTRYPOINT).toEqual(["/usr/local/bin/tini", "--", PYTHON_ENTRYPOINT_PATH]);
    expect(PYTHON_IMAGE_ENTRYPOINT).not.toContain("-g");
  });

  it("runs as uid 10001 with a /tmp in memory only that user can open", () => {
    expect(PYTHON_RUNTIME_USER).toBe("10001:10001");
    expect(PYTHON_TMPFS).toBe("/tmp:mode=0700,uid=10001,gid=10001");
  });
});

describe("drain alignment", () => {
  it("passes the drain seconds to the web command through the environment", () => {
    expect(pythonEntrypointEnv(30)).toEqual({ OPSCREW_PYTHON_DRAIN_SECONDS: "30" });
  });

  it("refuses a drain that is not a whole number of seconds of at least 1", () => {
    for (const drain of [0, -5, 1.5, Number.NaN]) {
      expect(() => pythonEntrypointEnv(drain)).toThrow(/whole number of seconds/);
    }
  });

  it("gives Docker's stop grace the drain plus time to stop the workers", () => {
    expect(PYTHON_STOP_BUFFER_SECONDS).toBe(10);
    expect(pythonStopGraceSeconds(30)).toBe(40);
    expect(pythonStopGraceSeconds(120)).toBe(130);
  });
});

describe("pythonEntrypointSh", () => {
  it("starts with a shebang, set -eu and umask 077, in the image's WORKDIR", () => {
    const script = pythonEntrypointSh({ runtime: "gunicorn", webCommand: ["x"] });
    expect(script.split("\n")[0]).toBe("#!/bin/sh");
    expect(script).toContain("\nset -eu\numask 077\nif ");
    expect(script).not.toMatch(/^cd /m);
    expect(script.trimEnd().split("\n").at(-1)).toBe("exec x");
  });

  it("runs any arguments as they are, before the web server's steps", () => {
    const script = pythonEntrypointSh({ runtime: "gunicorn", webCommand: ["x"] });
    const passthrough = script.indexOf('if [ "$#" -gt 0 ]; then\n  exec "$@"\nfi\n');
    expect(passthrough).toBeGreaterThan(0);
    expect(passthrough).toBeLessThan(script.indexOf("OPSCREW_PYTHON_DRAIN_SECONDS"));
    expect(passthrough).toBeLessThan(script.indexOf("opscrew_python_size"));
  });

  it("sizes the workers for every runtime but Daphne and Hypercorn, which run one process", () => {
    for (const runtime of PYTHON_RUNTIMES) {
      const script = pythonEntrypointSh({ runtime, webCommand: ["x"] });
      const sized = runtime !== "daphne" && runtime !== "hypercorn";
      expect(script.includes("\nopscrew_python_size\n"), runtime).toBe(sized);
      expect(script.includes("_opscrew_root='/sys/fs/cgroup'"), runtime).toBe(sized);
    }
  });

  it("quotes the web command's words that read a variable or hold parentheses", () => {
    const script = pythonEntrypointSh({
      runtime: "gunicorn",
      webCommand: [...GUNICORN.slice(0, 1), "app:create_app()", ...GUNICORN.slice(2)],
    });
    expect(script.trimEnd().split("\n").at(-1)).toBe(
      `exec gunicorn 'app:create_app()' --bind=0.0.0.0:8000 "--workers=${WORKERS}" "--graceful-timeout=${DRAIN}" --worker-tmp-dir=/tmp`,
    );
  });

  it.each([
    ["a space", ["gunicorn", "a b"]],
    ["a semicolon", ["gunicorn;", "x"]],
    ["a command substitution", ["$(id)"]],
    ["a bare variable", ["$HOME"]],
    ["a quote", ["it's"]],
    ["a backtick", ["`id`"]],
    ["an empty word", ["gunicorn", ""]],
  ])("refuses a web command word with %s", (_name, webCommand) => {
    expect(() => pythonEntrypointSh({ runtime: "gunicorn", webCommand })).toThrow(/can hold only/);
  });

  it("reads only OpsCrew's Python variables, so no secret reaches the server's command line", () => {
    for (const word of [
      `--key=\${SECRET_KEY}`,
      `\${DATABASE_URL}`,
      `\${OPSCREW}`,
      `\${OPSCREW_PYTHON}`,
      `\${opscrew_python_x}`,
      // OpsCrew's own secrets are OPSCREW_ variables too.
      `--password=\${OPSCREW_DB_PASSWORD}`,
      `\${OPSCREW_DATA_KEY}`,
      `\${OPSCREW_AGENT_TOKEN}`,
    ]) {
      expect(() =>
        pythonEntrypointSh({ runtime: "uvicorn", webCommand: ["uvicorn", word] }),
      ).toThrow(/OPSCREW_PYTHON_/);
    }
  });

  it("checks each variable the web command reads, once, right before it starts", () => {
    const script = pythonEntrypointSh({
      runtime: "gunicorn",
      webCommand: ["x", `--a=\${OPSCREW_PYTHON_A}`, `\${OPSCREW_PYTHON_B}:\${OPSCREW_PYTHON_A}`],
    });
    const tail = script.trimEnd().split("\n").slice(-3);
    expect(tail).toEqual([
      `: "\${OPSCREW_PYTHON_A:?is not set or is empty: the web command reads it from the environment OpsCrew renders}"`,
      `: "\${OPSCREW_PYTHON_B:?is not set or is empty: the web command reads it from the environment OpsCrew renders}"`,
      `exec x "--a=\${OPSCREW_PYTHON_A}" "\${OPSCREW_PYTHON_B}:\${OPSCREW_PYTHON_A}"`,
    ]);
  });

  it("refuses an empty web command and roots a shell can't hold as they are", () => {
    expect(() => pythonEntrypointSh({ runtime: "gunicorn", webCommand: [] })).toThrow(
      /can't be empty/,
    );
    for (const tmp of ["/t'mp", '/t"mp', "/t$mp", "/t mp", "C:\\tmp", "/t%smp"]) {
      const roots = { app: "/app", tmp, cgroup: "/sys/fs/cgroup" };
      expect(() => pythonEntrypointSh({ runtime: "gunicorn", webCommand: ["x"] }, roots)).toThrow(
        /root can hold only/,
      );
    }
  });
});

/**
 * The shell the harness runs the entrypoint with: `sh` (dash on Debian and Ubuntu, so on Linux
 * CI; bash from Git Bash on Windows), or OPSCREW_TEST_SH, such as `dash`, or `busybox sh` for
 * ash, the shell of Alpine and BusyBox images.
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
printf 'workers:%s\\n' "\${OPSCREW_PYTHON_WORKERS-unset}"
printf 'drain:%s\\n' "\${OPSCREW_PYTHON_DRAIN_SECONDS-unset}"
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
  function roots(): PythonEntrypointRoots & { app: string } {
    dir = mkdtempSync(join(tmpdir(), "opscrew-python-entrypoint-"));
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
    runtime: PythonRuntime,
    r: PythonEntrypointRoots & { app: string },
    env: Record<string, string>,
    args: string[] = [],
    webCommand = ["sh", "./server.sh", `--workers=${WORKERS}`, `--timeout=${DRAIN}`],
  ) {
    const script = pythonEntrypointSh({ runtime, webCommand }, r);
    const file = `${r.app}/entrypoint.sh`;
    writeFileSync(file, script);
    return spawnSync(SHELL[0] as string, [...SHELL.slice(1), file, ...args], {
      cwd: r.app,
      env: { PATH: process.env.PATH, ...env },
      encoding: "utf8",
    });
  }

  const WEB_ENV = { ...pythonSizerEnv("gunicorn", {}), ...pythonEntrypointEnv(30) };

  it("starts the web server in the app's folder with the sized workers and the drain", () => {
    const result = run("gunicorn", roots(), WEB_ENV);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "args:--workers=4 --timeout=30",
      "workers:4",
      "drain:30",
    ]);
    expect(result.stderr).toContain("opscrew: Python workers: 4, sized by min(2 x 2,");
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
  ])("stops with a plain error when a variable the web command reads is %s", (_name, value) => {
    const web = ["sh", "./server.sh", `--max-requests=\${OPSCREW_PYTHON_MAX_REQUESTS}`];
    const env: Record<string, string> = { ...WEB_ENV };
    if (value !== undefined) env.OPSCREW_PYTHON_MAX_REQUESTS = value;
    const result = run("gunicorn", roots(), env, [], web);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /OPSCREW_PYTHON_MAX_REQUESTS: is not set or is empty: the web command reads it from the environment OpsCrew renders\n$/,
    );
  });

  it("starts Daphne without sizing workers", () => {
    const daphne = ["sh", "./server.sh", `--application-close-timeout=${DRAIN}`];
    const result = run("daphne", roots(), pythonEntrypointEnv(45), [], daphne);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("drain:45\n");
    expect(result.stdout).toContain("workers:unset\n");
    expect(result.stderr).not.toContain("Python workers");
  });

  it("runs a Celery or RQ worker's command as it is, without the web server's steps", () => {
    const r = roots();
    // No sizer settings, no drain and no /tmp: none is needed to run a worker's command.
    rmSync(r.tmp, { recursive: true });
    writeFileSync(`${r.app}/marker`, "the app's folder");
    const result = run("gunicorn", r, {}, [
      "sh",
      "-c",
      'echo "$0 $1 in $(cat marker)"',
      "celery",
      "worker",
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("celery worker in the app's folder");
    expect(result.stderr).toBe("");
  });

  it("passes a worker's exit status on", () => {
    const result = run("uvicorn", roots(), {}, ["sh", "-c", "exit 3"]);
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
    delete env.OPSCREW_PYTHON_DRAIN_SECONDS;
    if (value !== undefined) env.OPSCREW_PYTHON_DRAIN_SECONDS = value;
    const result = run("gunicorn", roots(), env);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe(
      `opscrew: OPSCREW_PYTHON_DRAIN_SECONDS must be a whole number of seconds of at least 1 with fewer than 10 digits, not "${value ?? ""}"; the web server drains for it, and OpsCrew renders it into the container's environment.`,
    );
  });

  it("stops with a plain error when /tmp is missing", () => {
    const r = roots();
    rmSync(r.tmp, { recursive: true });
    const result = run("gunicorn", r, WEB_ENV);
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
  function withMode(
    r: PythonEntrypointRoots & { app: string },
    mode: string,
  ): Record<string, string> {
    const bin = `${r.app}/../bin`;
    mkdirSync(bin);
    writeFileSync(`${bin}/ls`, `#!/bin/sh\necho '${mode} 2 app app 40 Dec 16 12:00 /tmp'\n`, {
      mode: 0o755,
    });
    return { ...WEB_ENV, PATH: `${bin}${delimiter}${process.env.PATH}` };
  }

  it.each(["drwxrwxrwt", "drwxr-xr-x", "drwx-----x"])(
    "warns when /tmp is %s, open to other users",
    (mode) => {
      const r = roots();
      const result = run("gunicorn", r, withMode(r, mode));
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(
        `opscrew: warning: ${r.tmp} is open to other users; OpsCrew's Compose file mounts it in memory with mode 0700 for uid 10001.\n`,
      );
    },
  );

  it.each(["drwx------", "drwx------+"])("says nothing of a /tmp that is %s", (mode) => {
    const r = roots();
    const result = run("gunicorn", r, withMode(r, mode));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("warning");
  });
});
