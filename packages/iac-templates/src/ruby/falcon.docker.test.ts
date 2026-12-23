/**
 * Feature 085's Falcon images on Docker (T8505): a Rack app on Ruby 4.0, the same app on the
 * oldest gems the image takes with one worker, and the Rails 8 app (`__fixtures__/`,
 * `__fixtures__/gems/`). Each is built from the Dockerfile {@link renderDockerAssets} writes and
 * started as `puma.docker.test.ts` starts Puma's: hardened, and only here also with a read-only
 * file system and no network.
 *
 * Each case checks the server answers 200 as uid 10001 under tini, passes the probe Compose's
 * health check runs, runs the sized workers, sees the scheme kamal-proxy forwards, serves many
 * waiting requests at once in a worker (fibers), finishes the requests in flight when the
 * container stops and exits 0 within Docker's stop grace, kills a worker still busy after the
 * drain, and runs a worker's command as it is.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build: the build downloads the
 * pinned Ruby images, tini and the fixtures' gems from rubygems.org.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeCommandRunner } from "@opscrew/core";
import type { AppBuild, ProjectFacts } from "@opscrew/plan-schema";
import { localDocker, scanRubyImage } from "@opscrew/secops";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { testPlan } from "../__fixtures__/plans";
import { renderDockerAssets } from "../docker";
import { RUBY_RUNTIME_IMAGES, type RubyMinor } from "../pins";
import { appHealthcheck } from "../runtime/healthcheck";
import { withBuild } from "../workflow/__fixtures__/plans";
import type { RubyBuiltApp } from "./dockerfile";
import { RUBY_STOP_BUFFER_SECONDS, RUBY_TMPFS } from "./entrypoint";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping the Falcon images' smoke tests: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;
const PORT = 3000;
/** The `PORT` the containers get, unlike Compose: Falcon listens on the plan's port whatever it is. */
const OTHER_PORT = 4000;
const DRAIN_SECONDS = 20;
const STOP_GRACE_SECONDS = DRAIN_SECONDS + RUBY_STOP_BUFFER_SECONDS;
/** A request still running when the container stops, well within the drain. */
const SLOW_SECONDS = 15;

/** How OpsCrew starts an app's container, short of its network. */
const HARDENED = [
  "--network=none",
  "--read-only",
  `--tmpfs=${RUBY_TMPFS}`,
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--user=10001:10001",
  "--memory=1g",
  "--cpus=2",
];

const containers: string[] = [];
const images: string[] = [];
const dirs: string[] = [];
/** The pinned Ruby images this run pulls: they go with the rest. */
const bases = (["3.4", "4.0"] as const).map((minor) => RUBY_RUNTIME_IMAGES[minor].ref);
const hadBases = new Set(SKIP === undefined ? bases.filter((ref) => hasImage(ref)) : bases);

// Removing the cases' containers and images takes longer than a hook's default 10 seconds.
afterAll(() => {
  for (const name of containers) docker(["rm", "-f", "-v", name], { timeoutMs: 120_000 });
  for (const tag of images) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  for (const ref of bases) {
    if (!hadBases.has(ref) && hasImage(ref)) docker(["image", "rm", ref], { timeoutMs: 120_000 });
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}, 600_000);

const RAILS_8: RubyBuiltApp = {
  framework: "rails",
  bootsnap: true,
  assetPipelines: ["propshaft"],
  activeStorage: false,
};
const RACK: RubyBuiltApp = {
  framework: "ruby",
  bootsnap: false,
  assetPipelines: [],
  activeStorage: false,
};

interface Case {
  fixture: string;
  /** The Gemfile and Gemfile.lock in `__fixtures__/gems/<gems>` that replace the fixture's. */
  gems?: string;
  rubyVersion: RubyMinor;
  app: RubyBuiltApp;
  /** A fixed worker count (`rubyWorkers`). */
  rubyWorkers?: number;
  /** The workers the sizer sets (`--cpus=2`, `--memory=1g`), or `rubyWorkers`. */
  workers: number;
}

const CASES: Record<string, Case> = {
  "A Rack app on Ruby 4.0": {
    fixture: "rack-falcon",
    rubyVersion: "4.0",
    app: RACK,
    workers: 2,
  },
  "A Rack app on the oldest gems the image takes, with one worker": {
    fixture: "rack-falcon",
    gems: "rack-falcon-0.55",
    rubyVersion: "3.4",
    app: RACK,
    rubyWorkers: 1,
    workers: 1,
  },
  "Rails 8, with Propshaft and Bootsnap": {
    fixture: "rails-8",
    gems: "rails-8-falcon",
    rubyVersion: "3.4",
    app: RAILS_8,
    workers: 2,
  },
};

function facts(c: Case): ProjectFacts {
  return {
    name: "app",
    languages: ["ruby"],
    packageManager: "none",
    frameworks: [{ name: c.app.framework === "rails" ? "rails" : "rack", path: "." }],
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

/** `c`'s `app.build`, as design records it for a Ruby runtime. */
function appBuild(c: Case): AppBuild {
  return {
    builder: "generated-dockerfile",
    chosen: "auto",
    reason: "smoke test",
    runtime: { language: "ruby", version: c.rubyVersion },
    probe: "ruby",
    rubyRuntime: "falcon",
    rubyVersion: c.rubyVersion,
    ...(c.rubyWorkers === undefined ? {} : { rubyWorkers: c.rubyWorkers }),
  } as AppBuild;
}

/**
 * Builds `c`'s image from a copy of its fixture, as `renderDockerAssets` writes it; its tag.
 */
function build(c: Case): string {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-falcon-image-"));
  dirs.push(dir);
  const ctx = join(dir, "context");
  cpSync(fileURLToPath(new URL(`./__fixtures__/${c.fixture}`, import.meta.url)), ctx, {
    recursive: true,
  });
  if (c.gems !== undefined) {
    for (const file of ["Gemfile", "Gemfile.lock"]) {
      const gems = new URL(`./__fixtures__/gems/${c.gems}/${file}`, import.meta.url);
      cpSync(fileURLToPath(gems), join(ctx, file));
    }
  }
  const files = renderDockerAssets(facts(c), {
    appPort: PORT,
    healthPath: "/up",
    app: { build: appBuild(c) },
    rubyApp: c.app,
  });
  for (const file of files) writeFileSync(join(ctx, file.path), file.content);
  const tag = `opscrew-falcon-smoke-${randomBytes(4).toString("hex")}:test`;
  images.push(tag);
  docker(["build", "--quiet", "-t", tag, ctx], { timeoutMs: THIRTY_MINUTES });
  return tag;
}

/** `docker run`'s flags for the hardened container with `env`. */
function runFlags(env: Record<string, string>): string[] {
  return [...HARDENED, ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`])];
}

/** Starts `tag` hardened with `env`, and waits until `/up` answers 200 from inside. */
async function start(tag: string, env: Record<string, string>): Promise<string> {
  const name = `opscrew-falcon-smoke-${randomBytes(4).toString("hex")}`;
  containers.push(name);
  docker(["run", "-d", "--name", name, ...runFlags(env), tag]);
  const until = Date.now() + 120_000;
  for (;;) {
    try {
      if (get(name, "/up").startsWith("200 ")) return name;
    } catch {
      // Not serving yet.
    }
    if (docker(["inspect", "-f", "{{.State.Running}}", name]) !== "true" || Date.now() > until) {
      throw new Error(`/up never answered 200:\n${logs(name)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/**
 * A Ruby one-liner that GETs `ARGV[0]` over loopback as kamal-proxy would, with the scheme Caddy
 * terminated, and prints `<status> <body>`. `RUBYOPT` cleared, as Compose's probe does.
 */
const GET = [
  "require 'net/http'",
  `uri = URI("http://127.0.0.1:${PORT}" + ARGV[0])`,
  "req = Net::HTTP::Get.new(uri)",
  "req['X-Forwarded-Proto'] = 'https'",
  "res = Net::HTTP.start(uri.host, uri.port, read_timeout: 120) { |http| http.request(req) }",
  'puts "#{res.code} #{res.body}"',
].join("; ");

function getArgs(name: string, path: string): string[] {
  return ["exec", name, "env", "RUBYOPT=", "ruby", "-e", GET, path];
}

function get(name: string, path: string): string {
  return docker(getArgs(name, path));
}

/** A request from inside the container, left running: `<status> <body>`. */
function inFlight(name: string, path: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const exec = spawn("docker", getArgs(name, path), {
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

/**
 * `count` requests at once from a container of their own on `name`'s network, which outlives it: a
 * client inside `name` dies with it, before it prints the answer it got. Each one's
 * `<status> <body>`, or its error.
 */
function manyInFlight(name: string, tag: string, path: string, count: number): Promise<string[]> {
  const client = `${name}-client`;
  containers.push(client);
  const one = GET.replace(/puts (.*)$/, "$1");
  const script = `require 'net/http'; puts Array.new(${count}) { Thread.new { begin; ${one}; rescue => e; e.inspect; end } }.map(&:value)`;
  const args = ["run", "--name", client, "--network", `container:${name}`, "-e", "RUBYOPT="];
  return new Promise((resolve, reject) => {
    const run = spawn("docker", [...args, "--entrypoint", "ruby", tag, "-e", script, path], {
      env: { ...process.env, MSYS_NO_PATHCONV: "1" },
    });
    let out = "";
    run.stdout.on("data", (chunk) => {
      out += chunk;
    });
    run.stderr.on("data", (chunk) => {
      out += chunk;
    });
    run.on("error", reject);
    run.on("close", () => resolve(out.trim().split("\n")));
  });
}

/**
 * Waits until the server has taken `count` requests: connections to its port that it accepted (a
 * socket still in the backlog has inode 0) and whose request it read (nothing left to receive).
 */
async function untilInProgress(name: string, count: number): Promise<void> {
  const port = PORT.toString(16).toUpperCase().padStart(4, "0");
  const until = Date.now() + 60_000;
  for (;;) {
    const table = docker(["exec", name, "cat", "/proc/net/tcp"]);
    const taken = table.split("\n").filter((line) => {
      const [, local, , state, queues, , , , , inode] = line.trim().split(/\s+/);
      const established = local?.endsWith(`:${port}`) && state === "01";
      return established && queues?.endsWith(":00000000") && inode !== "0";
    });
    if (taken.length >= count) return;
    if (Date.now() > until) throw new Error(`Never ${count} requests in progress:\n${table}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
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
    // `[p]uma` matches `puma` but not the grep's own command line, nor its shell's.
    docker([
      "exec",
      name,
      "sh",
      "-c",
      `grep -l '[${pattern[0]}]${pattern.slice(1)}' /proc/[0-9]*/cmdline | wc -l`,
    ]),
  );
}

/**
 * `docker stop`s the container with the stop grace; its exit code, and how long it took from
 * Falcon's own "Stopping container..." log line (whole seconds) to its end. Docker's command takes
 * seconds more on a busy machine, for any container.
 */
function stop(name: string): { exitCode: number; seconds: number } {
  docker(["stop", "-t", String(STOP_GRACE_SECONDS), name], { timeoutMs: 300_000 });
  const state = docker(["inspect", "-f", "{{.State.ExitCode}} {{.State.FinishedAt}}", name]);
  const [exitCode, finished] = state.split(" ");
  const line = logs(name)
    .split("\n")
    .find((entry) => entry.includes('"Stopping container..."'));
  if (line === undefined) throw new Error(`Falcon never logged its stop:\n${logs(name)}`);
  const { time } = JSON.parse(line) as { time: string };
  const seconds = (Date.parse(String(finished)) - Date.parse(time)) / 1000;
  return { exitCode: Number(exitCode), seconds };
}

/**
 * The probe Compose's health check runs in the app's container, from a plan on this runtime. It
 * reads the app's port from `PORT`, which Compose sets to it.
 */
function healthProbe(c: Case): string[] {
  const plan = withBuild(testPlan(), "generated-dockerfile", {
    language: "ruby",
    version: c.rubyVersion,
  });
  const check = appHealthcheck({ ...plan, app: { ...plan.app, healthPath: "/up" } }) as {
    test: string[];
  };
  expect(check.test[0]).toBe("CMD");
  return check.test.slice(1);
}

describe.skipIf(SKIP !== undefined)("the Falcon images", () => {
  describe.each(Object.entries(CASES))("%s", (_title, c) => {
    let tag = "";
    const secret: Record<string, string> =
      c.app.framework === "rails" ? { SECRET_KEY_BASE: randomBytes(32).toString("hex") } : {};
    const env: Record<string, string> = {
      PORT: String(OTHER_PORT),
      OPSCREW_RUBY_DRAIN_SECONDS: String(DRAIN_SECONDS),
      OPSCREW_RUBY_FALLBACK_MEMORY_MB: "1024",
      ...secret,
    };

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
          "/usr/local/bin/opscrew-ruby-entrypoint",
        ]);
        expect(config.Cmd ?? null).toBeNull();
      },
      THIRTY_MINUTES,
    );

    it("passes OpsCrew's scan of the built image: no key, no development setting, no compiler", async () => {
      const local = localDocker(new NodeCommandRunner({ defaultTimeoutMs: 600_000 }));
      expect(await scanRubyImage(local, tag)).toEqual([]);
    }, 600_000);

    it("serves 200 hardened, sized, with the scheme kamal-proxy forwards, and drains a stop", async () => {
      const name = await start(tag, env);
      // Compose's health check passes, with the PORT Compose sets.
      docker(["exec", "-e", `PORT=${PORT}`, name, ...healthProbe(c)]);
      expect(docker(["exec", name, "cat", "/proc/1/cmdline"])).toContain("/usr/local/bin/tini");
      const uids = docker(["exec", name, "sh", "-c", "grep -h '^Uid:' /proc/[0-9]*/status"]);
      for (const line of uids.split("\n")) {
        expect(line).toMatch(/^Uid:\s+10001\s+10001\s+10001\s+10001$/);
      }
      const log = logs(name);
      expect(log).toContain(`opscrew: Ruby workers (WEB_CONCURRENCY): ${c.workers}, `);
      expect(log).not.toContain("is not writable");
      // Falcon titles each worker's process with the service's name and its requests.
      expect(processes(name, "falcon (C=")).toBe(c.workers);
      const whoami = JSON.parse(get(name, "/whoami").slice("200 ".length)) as { scheme: string };
      expect(whoami.scheme).toBe("https");
      expect(() => docker(["exec", name, "touch", "/app/x"])).toThrow(/Read-only file system/);
      // Eight requests at once wait together in one or two workers, and all finish in the drain:
      // one after another they would take far longer.
      const requests = manyInFlight(name, tag, `/slow?s=${SLOW_SECONDS}`, 8);
      await untilInProgress(name, 8);
      const stopped = stop(name);
      expect(await requests, logs(name)).toEqual(Array(8).fill("200 done"));
      expect(stopped.exitCode, logs(name)).toBe(0);
      expect(stopped.seconds).toBeLessThan(DRAIN_SECONDS);
    }, 300_000);

    it("kills a worker still busy after the drain, before Docker's stop grace ends", async () => {
      const drain = 3;
      const name = await start(tag, { ...env, OPSCREW_RUBY_DRAIN_SECONDS: String(drain) });
      const request = inFlight(name, "/slow?s=60");
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const stopped = stop(name);
      expect(await request).not.toContain("200 done");
      expect(stopped.seconds).toBeGreaterThanOrEqual(drain);
      expect(stopped.seconds).toBeLessThan(drain + RUBY_STOP_BUFFER_SECONDS);
    }, 300_000);

    it("runs a command as it is, without the drain or the web server's steps", () => {
      const command =
        c.app.framework === "rails"
          ? ["bin/rails", "runner", "puts ActiveSupport::IsolatedExecutionState.isolation_level"]
          : ["ruby", "-e", 'puts "release ok"'];
      const out = docker(["run", "--rm", ...runFlags(secret), tag, ...command]);
      // Falcon's railtie moves Rails' own state from threads to fibers.
      expect(out.split("\n").at(-1)).toBe(c.app.framework === "rails" ? "fiber" : "release ok");
    });
  });
});
