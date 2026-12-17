/**
 * Feature 084's Python images on Docker: a Django app in a `src/` layout on Gunicorn, a Flask app
 * factory on Gunicorn, and a FastAPI app on Gunicorn with Uvicorn's workers and on Uvicorn's own
 * workers (T8404); a FastAPI app, a Flask app factory and the Django app in a `src/` layout on
 * Granian and on Hypercorn, and a Django Channels app in a `src/` layout on Daphne (T8405)
 * (`__fixtures__/`), each built from the Dockerfile
 * and `.dockerignore` {@link renderDockerAssets} writes and started as OpsCrew starts an app's
 * container (uid 10001, every capability dropped, no-new-privileges, `/tmp` a 0700 tmpfs of uid
 * 10001, a memory and CPU limit, the drain in the environment), and also, only here, with a
 * read-only file system and no network: production Compose doesn't make the root read-only
 * (feature 084's plan), and the test shows the image needs nothing writable but `/tmp` and its
 * volumes. The Flask case keeps `media/`, a folder the repository already has, on a new volume
 * (`storage.files`), which the app's user must be able to write to. Requests come from inside
 * the container (Python's `urllib` over loopback), standing in for kamal-proxy.
 *
 * Each case checks the server answers 200 as uid 10001 under tini, starts the sized workers,
 * trusts `X-Forwarded-Proto` from the proxy's loopback (Gunicorn, Uvicorn) or no forwarded header
 * at all (Granian, Hypercorn, Daphne), finishes a request in flight when the container stops
 * (but Daphne, which cancels it: its case documents that) and exits 0 within Docker's stop grace,
 * and runs a command (a worker, the release command) as it is. Hypercorn runs one worker, which
 * drains (pgjones/hypercorn#386).
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build: the build downloads the
 * pinned Python image, tini and the apps' packages from PyPI.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppBuild, ProjectFacts, PythonRuntime } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { renderDockerAssets } from "../docker";
import { IMAGES } from "../pins";
import type { PythonServedApp } from "./dockerfile";
import { PYTHON_STOP_BUFFER_SECONDS, PYTHON_TMPFS } from "./entrypoint";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping the Python worker images' smoke tests: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;
const PORT = 8000;
const DRAIN_SECONDS = 20;
const STOP_GRACE_SECONDS = DRAIN_SECONDS + PYTHON_STOP_BUFFER_SECONDS;
/** A request still running when the container stops, well within the drain. */
const SLOW_SECONDS = 6;

/** How OpsCrew starts an app's container, short of its network. */
const HARDENED = [
  "--network=none",
  "--read-only",
  `--tmpfs=${PYTHON_TMPFS}`,
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--user=10001:10001",
  "--memory=1g",
  "--cpus=2",
];

const containers: string[] = [];
const images: string[] = [];
const dirs: string[] = [];
/** The pinned Python image, when this run pulled it: it goes with the rest. */
const pythonBase = IMAGES.python.ref;
const hadPythonBase = SKIP === undefined && hasImage(pythonBase);

afterAll(() => {
  // `-v` removes the anonymous volumes the kept folder gets.
  for (const name of containers) docker(["rm", "-f", "-v", name], { timeoutMs: 120_000 });
  for (const tag of images) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  if (SKIP === undefined && !hadPythonBase && hasImage(pythonBase)) {
    docker(["image", "rm", pythonBase], { timeoutMs: 120_000 });
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function facts(framework: string): ProjectFacts {
  return {
    name: "app",
    languages: ["python"],
    packageManager: "pip",
    frameworks: [{ name: framework, path: "." }],
    appKind: "api",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: {},
    envVars: [],
    services: [],
    docker: {},
    monorepo: false,
    appDir: ".",
    git: {},
    port: PORT,
  };
}

interface Case {
  fixture: string;
  runtime: PythonRuntime;
  app: PythonServedApp;
  /**
   * The worker count the sizer gives the container (`--cpus=2`, `--memory=1g`); none on Daphne and
   * Hypercorn, which the image doesn't size.
   */
  workers?: number;
  /** A `grep` pattern for the command line of each of the server's processes. */
  worker: string;
  /** How many processes match `worker`. */
  processes: number;
  /** The scheme the app sees for a request kamal-proxy forwards from HTTPS. */
  scheme: "https" | "http";
  /** A fixed worker count (`pythonWorkers`), which Hypercorn's image ignores. */
  pythonWorkers?: number;
  /** False when the server cancels a request in flight on SIGTERM instead of finishing it. */
  drains?: false;
  /** Environment the app needs. */
  env?: Record<string, string>;
  /** A folder of the image a new volume keeps (`storage.files`), which the app writes to. */
  kept?: string;
}

const CASES: Record<string, Case> = {
  "Django in a src/ layout on Gunicorn": {
    fixture: "django-src",
    runtime: "gunicorn",
    app: { target: "src.config.wsgi:application", framework: "django", managePyFolder: "src" },
    // min(2 CPUs x 2, (1024 - 96) / 64)
    workers: 4,
    worker: "gunicorn",
    // Gunicorn's arbiter is one more process with its name.
    processes: 5,
    scheme: "https",
    env: { DJANGO_SECRET_KEY: randomBytes(24).toString("hex") },
  },
  "Flask's app factory on Gunicorn": {
    fixture: "flask",
    runtime: "gunicorn",
    app: { target: "app:create_app()", framework: "flask" },
    workers: 4,
    worker: "gunicorn",
    processes: 5,
    scheme: "https",
    kept: "/app/media",
  },
  "FastAPI on Gunicorn with Uvicorn's workers": {
    fixture: "fastapi",
    runtime: "gunicorn-uvicorn",
    app: { target: "main:app", framework: "fastapi" },
    // min(2 CPUs x 1, (1024 - 96) / 80)
    workers: 2,
    worker: "gunicorn",
    processes: 3,
    scheme: "https",
  },
  "FastAPI on Uvicorn's workers": {
    fixture: "fastapi",
    runtime: "uvicorn",
    app: { target: "main:app", framework: "fastapi" },
    workers: 2,
    worker: "multiprocessing-fork",
    processes: 2,
    scheme: "https",
  },
  "Django in a src/ layout on Gunicorn with Uvicorn's workers over ASGI": {
    fixture: "django-src",
    runtime: "gunicorn-uvicorn",
    app: { target: "src.config.asgi:application", framework: "django", managePyFolder: "src" },
    workers: 2,
    worker: "gunicorn",
    processes: 3,
    scheme: "https",
    env: { DJANGO_SECRET_KEY: randomBytes(24).toString("hex") },
  },
  "Django in a src/ layout on Uvicorn's workers over ASGI": {
    fixture: "django-src",
    runtime: "uvicorn",
    app: { target: "src.config.asgi:application", framework: "django", managePyFolder: "src" },
    workers: 2,
    worker: "multiprocessing-fork",
    processes: 2,
    scheme: "https",
    env: { DJANGO_SECRET_KEY: randomBytes(24).toString("hex") },
  },
  "FastAPI on Granian over ASGI": {
    fixture: "fastapi",
    runtime: "granian",
    app: { target: "main:app", framework: "fastapi" },
    // min(2 CPUs x 1, (1024 - 64) / 64)
    workers: 2,
    // Granian's workers are multiprocessing's spawned processes.
    worker: "multiprocessing-fork",
    processes: 2,
    scheme: "http",
  },
  "Flask's app factory on Granian over WSGI": {
    fixture: "flask",
    runtime: "granian",
    app: { target: "app:create_app()", framework: "flask" },
    workers: 2,
    worker: "multiprocessing-fork",
    processes: 2,
    scheme: "http",
    kept: "/app/media",
  },
  "Django in a src/ layout on Granian over ASGI": {
    fixture: "django-src",
    runtime: "granian",
    app: { target: "src.config.asgi:application", framework: "django", managePyFolder: "src" },
    // min(2 CPUs x 1, (1024 - 64) / 64)
    workers: 2,
    worker: "multiprocessing-fork",
    processes: 2,
    scheme: "http",
    env: { DJANGO_SECRET_KEY: randomBytes(24).toString("hex") },
  },
  // Hypercorn runs one worker, unsized, until a release fixes pgjones/hypercorn#386.
  "FastAPI on Hypercorn's one worker, whatever pythonWorkers says": {
    fixture: "fastapi",
    runtime: "hypercorn",
    app: { target: "main:app", framework: "fastapi" },
    pythonWorkers: 4,
    worker: "multiprocessing-fork",
    processes: 1,
    scheme: "http",
  },
  "Flask's app factory on Hypercorn's one worker over WSGI": {
    fixture: "flask",
    runtime: "hypercorn",
    app: { target: "app:create_app()", framework: "flask" },
    worker: "multiprocessing-fork",
    processes: 1,
    scheme: "http",
  },
  "Django in a src/ layout on Hypercorn's one worker over ASGI": {
    fixture: "django-src",
    runtime: "hypercorn",
    app: { target: "src.config.asgi:application", framework: "django", managePyFolder: "src" },
    worker: "multiprocessing-fork",
    processes: 1,
    scheme: "http",
    env: { DJANGO_SECRET_KEY: randomBytes(24).toString("hex") },
  },
  "Django Channels in a src/ layout on Daphne, documenting Daphne's behaviour: a stop cancels the request in flight":
    {
      fixture: "django-channels",
      runtime: "daphne",
      app: { target: "src.config.asgi:application", framework: "django", managePyFolder: "src" },
      worker: "daphne",
      processes: 1,
      scheme: "http",
      drains: false,
      env: { DJANGO_SECRET_KEY: randomBytes(24).toString("hex") },
    },
};

/**
 * Builds `c`'s image from a copy of its fixture, as `renderDockerAssets` writes it, and returns
 * its tag.
 */
function build(c: Case): string {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-python-image-"));
  dirs.push(dir);
  const ctx = join(dir, "context");
  cpSync(fileURLToPath(new URL(`./__fixtures__/${c.fixture}`, import.meta.url)), ctx, {
    recursive: true,
  });
  const appBuild = {
    builder: "generated-dockerfile",
    chosen: "auto",
    reason: "smoke test",
    runtime: { language: "python", version: "3.14" },
    probe: "python",
    pythonRuntime: c.runtime,
    ...(c.pythonWorkers === undefined ? {} : { pythonWorkers: c.pythonWorkers }),
  } as AppBuild;
  const files = renderDockerAssets(facts(c.app.framework), {
    appPort: PORT,
    healthPath: "/health",
    app: { build: appBuild },
    pythonApp: c.app,
    ...(c.kept === undefined ? {} : { filesFolder: c.kept }),
  });
  for (const file of files) writeFileSync(join(ctx, file.path), file.content);
  const tag = `opscrew-python-smoke-${randomBytes(4).toString("hex")}:test`;
  images.push(tag);
  docker(["build", "--quiet", "-t", tag, ctx], { timeoutMs: THIRTY_MINUTES });
  return tag;
}

/** `docker run`'s flags for the hardened container with `env`. */
function runFlags(env: Record<string, string>): string[] {
  return [...HARDENED, ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`])];
}

/**
 * Starts `tag` hardened with `env`, with a new volume on `kept` (Docker seeds it from the image's
 * folder), and waits until `/health` answers 200 from inside.
 */
async function start(tag: string, env: Record<string, string>, kept?: string): Promise<string> {
  const name = `opscrew-python-smoke-${randomBytes(4).toString("hex")}`;
  containers.push(name);
  const volume = kept === undefined ? [] : ["--mount", `type=volume,target=${kept}`];
  docker(["run", "-d", "--name", name, ...runFlags(env), ...volume, tag]);
  const until = Date.now() + 120_000;
  for (;;) {
    try {
      if (get(name, "/health").startsWith("200 ")) return name;
    } catch {
      // Not serving yet.
    }
    if (docker(["inspect", "-f", "{{.State.Running}}", name]) !== "true" || Date.now() > until) {
      throw new Error(`/health never answered 200:\n${logs(name)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/**
 * A Python one-liner that GETs `argv[1]` over loopback as kamal-proxy would, and prints
 * `<status> <body>`.
 */
const GET = [
  "import sys, urllib.request as u",
  `r = u.urlopen(u.Request('http://127.0.0.1:${PORT}' + sys.argv[1], headers={'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.9'}), timeout=120)`,
  "print(r.status, r.read().decode())",
].join("; ");

function get(name: string, path: string): string {
  return docker(["exec", name, "python", "-c", GET, path]);
}

/** A request from inside the container, left running: `<status> <body>`. */
function inFlight(name: string, path: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const exec = spawn("docker", ["exec", name, "python", "-c", GET, path], {
      env: { ...process.env, MSYS_NO_PATHCONV: "1" },
    });
    let out = "";
    exec.stdout.on("data", (chunk) => {
      out += chunk;
    });
    exec.stderr.on("data", (chunk) => {
      out += chunk;
    });
    exec.on("error", reject);
    exec.on("close", () => resolve(out.trim()));
  });
}

function logs(name: string): string {
  const result = spawnSync("docker", ["logs", name], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return `${result.stdout}${result.stderr}`;
}

/** How many of the container's processes have a command line matching `pattern` (a grep regex). */
function processes(name: string, pattern: string): number {
  return Number(
    // `[g]unicorn` matches `gunicorn` but not the grep's own command line, nor its shell's.
    docker([
      "exec",
      name,
      "sh",
      "-c",
      `grep -l '[${pattern[0]}]${pattern.slice(1)}' /proc/[0-9]*/cmdline | wc -l`,
    ]),
  );
}

/** `docker stop`s the container with the stop grace; its exit code and how long the stop took. */
function stop(name: string): { exitCode: number; seconds: number } {
  const started = Date.now();
  docker(["stop", "-t", String(STOP_GRACE_SECONDS), name], { timeoutMs: 300_000 });
  const seconds = (Date.now() - started) / 1000;
  return { exitCode: Number(docker(["inspect", "-f", "{{.State.ExitCode}}", name])), seconds };
}

describe.skipIf(SKIP !== undefined)("the Python worker images", () => {
  describe.each(Object.entries(CASES))("%s", (_title, c) => {
    let tag = "";
    const env = { OPSCREW_PYTHON_DRAIN_SECONDS: String(DRAIN_SECONDS), ...c.env };

    it(
      "builds an image that runs as uid 10001 under tini, with no CMD",
      () => {
        tag = build(c);
        const config = JSON.parse(docker(["image", "inspect", "-f", "{{json .Config}}", tag])) as {
          User: string;
          Entrypoint: string[];
          Cmd: string[] | null;
        };
        expect(config.User).toBe("10001:10001");
        expect(config.Entrypoint).toEqual([
          "/usr/local/bin/tini",
          "--",
          "/usr/local/bin/opscrew-python-entrypoint",
        ]);
        expect(config.Cmd ?? null).toBeNull();
      },
      THIRTY_MINUTES,
    );

    it("serves 200 hardened, with its processes, the scheme it should see, and a stop as it handles one", async () => {
      const name = await start(tag, env, c.kept);
      expect(get(name, "/health")).toBe("200 ok");
      expect(docker(["exec", name, "cat", "/proc/1/cmdline"])).toContain("/usr/local/bin/tini");
      // Every process in the container, the server's included, runs as uid 10001.
      const uids = docker(["exec", name, "sh", "-c", "grep -h '^Uid:' /proc/[0-9]*/status"]);
      for (const line of uids.split("\n"))
        expect(line).toMatch(/^Uid:\s+10001\s+10001\s+10001\s+10001$/);
      if (c.workers === undefined) {
        expect(logs(name)).not.toContain("opscrew: Python workers:");
      } else {
        expect(logs(name)).toContain(`opscrew: Python workers: ${c.workers}, sized by`);
      }
      expect(processes(name, c.worker)).toBe(c.processes);
      const whoami = JSON.parse(get(name, "/whoami").slice("200 ".length)) as { scheme: string };
      expect(whoami.scheme).toBe(c.scheme);
      if (c.kept !== undefined) {
        // The folder the repository already had is the app's user's on its new volume.
        docker(["exec", name, "sh", "-c", `echo upload > ${c.kept}/upload.txt`]);
        expect(docker(["exec", name, "cat", `${c.kept}/upload.txt`])).toBe("upload");
        expect(docker(["exec", name, "ls", c.kept])).toContain("README.txt");
        expect(docker(["exec", name, "stat", "-c", "%u:%g", c.kept])).toBe("10001:10001");
      }
      // Nothing outside /tmp and the volumes is writable.
      expect(() => docker(["exec", name, "touch", "/app/x"])).toThrow(/Read-only file system/);
      const request = inFlight(name, `/slow?s=${SLOW_SECONDS}`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const stopped = stop(name);
      if (c.drains === false) {
        // Daphne has no graceful shutdown: kamal-proxy's drain is what lets a request finish.
        expect(await request).not.toBe("200 done");
      } else {
        expect(await request).toBe("200 done");
      }
      expect(stopped.exitCode, logs(name)).toBe(0);
      expect(stopped.seconds).toBeLessThan(STOP_GRACE_SECONDS);
    }, 300_000);

    it("runs a command as it is, without the drain or the web server's steps", () => {
      const out = docker([
        "run",
        "--rm",
        ...runFlags(c.env ?? {}),
        tag,
        "python",
        "-c",
        "print('release ok')",
      ]);
      expect(out).toBe("release ok");
    });

    it("refuses to start the server without the drain OpsCrew renders", () => {
      const result = spawnSync("docker", ["run", "--rm", ...runFlags(c.env ?? {}), tag], {
        encoding: "utf8",
        env: { ...process.env, MSYS_NO_PATHCONV: "1" },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("OPSCREW_PYTHON_DRAIN_SECONDS must be a whole number");
    });
  });
});
