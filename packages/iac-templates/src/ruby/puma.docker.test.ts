/**
 * Feature 085's Puma images on Docker (T8504): a Rails 8 app on Puma's workers and on Puma behind
 * Thruster, a Rails 7 app with Rails 7.1's `config/puma.rb` in Puma's single mode, and a Rack app
 * on Puma's workers on Ruby 4.0 (`__fixtures__/`), all on Puma 7.2 or 8.2; and three on the Pumas
 * that drop the first option the command line sets when they give a plugin its settings (6.5 to
 * 8.1, `__fixtures__/gems/`): the Rails 7 app on Puma 6.5.0, the oldest the image takes, the Rails
 * 8 app behind Thruster on Puma 8.1.4, and the Rack app, which has no `config/puma.rb`, on Puma
 * 7.2.4. Each is built from the Dockerfile and
 * `.dockerignore` {@link renderDockerAssets} writes and started as OpsCrew starts an app's
 * container (uid 10001, every capability dropped, no-new-privileges, `/tmp` a 0700 tmpfs of uid
 * 10001, a memory and CPU limit, the drain and the plan's memory in the environment), and also,
 * only here, with a read-only file system and no network: production Compose doesn't make the
 * root read-only (as for feature 084), and the test shows the image needs nothing writable but
 * `/tmp`, Puma's pid file and Bundler's home included. Requests come from inside the container
 * (Ruby's `net/http` over loopback), standing in for kamal-proxy.
 *
 * The containers get a `PORT` other than the app's port, which the apps' `config/puma.rb` binds
 * (Thruster sets it to its own target port for Puma), so a server that lost the address OpsCrew's
 * plugin gives it doesn't answer on the app's port, or listens on another address.
 *
 * Each case checks the server answers 200 as uid 10001 under tini, passes the probe Compose's
 * health check runs, runs the sized workers (Puma's cluster, or its single mode for one worker),
 * sees the scheme kamal-proxy forwards (`X-Forwarded-Proto`, through Thruster too), finishes a
 * request in flight when the container stops and exits 0 within Docker's stop grace, runs a
 * command (the release command) as it is, and refuses to start without the drain or on threads
 * that are not a count. The Rack case on Ruby 4.0 also runs the build's Puma check against a Puma
 * too old and a gem the app lacks.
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
import type { AppBuild, ProjectFacts, RubyRuntime } from "@opscrew/plan-schema";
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
if (SKIP !== undefined) console.warn(`Skipping the Puma images' smoke tests: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;
const PORT = 3000;
/** The `PORT` the containers get, unlike Compose, which passes the app's port (module comment). */
const OTHER_PORT = 4000;
const DRAIN_SECONDS = 20;
const STOP_GRACE_SECONDS = DRAIN_SECONDS + RUBY_STOP_BUFFER_SECONDS;
/** A request still running when the container stops, well within the drain. */
const SLOW_SECONDS = 6;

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
const bases = (["3.3", "3.4", "4.0"] as const).map((minor) => RUBY_RUNTIME_IMAGES[minor].ref);
const hadBases = new Set(SKIP === undefined ? bases.filter((ref) => hasImage(ref)) : bases);

// Removing seven cases' containers and images takes longer than a hook's default 10 seconds.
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
  activeStorage: true,
};
const RAILS_7: RubyBuiltApp = {
  framework: "rails",
  bootsnap: false,
  assetPipelines: [],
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
  /** Runs the build's gem check against a Puma too old and a gem the app lacks. */
  checksGems?: true;
  runtime: Extract<RubyRuntime, "puma" | "puma-thruster">;
  rubyVersion: RubyMinor;
  app: RubyBuiltApp;
  /** A fixed worker count (`rubyWorkers`). */
  rubyWorkers?: number;
  /** The workers the sizer sets (`--cpus=2`, `--memory=1g`), or `rubyWorkers`. */
  workers: number;
  /** Puma's cluster workers: none in single mode. */
  clusterWorkers: number;
  /** The pid file the app's `config/puma.rb` writes, in the app's `tmp/pids`. */
  pidFile?: string;
}

const CASES: Record<string, Case> = {
  "Rails 8 on Puma's workers, with Propshaft, Bootsnap and Active Storage's libvips": {
    fixture: "rails-8",
    runtime: "puma",
    rubyVersion: "3.4",
    app: RAILS_8,
    // min(2 CPUs x 1, (1024 - 128) / 160)
    workers: 2,
    clusterWorkers: 2,
  },
  "Rails 8 on Puma behind Thruster": {
    fixture: "rails-8",
    runtime: "puma-thruster",
    rubyVersion: "3.4",
    app: { ...RAILS_8, activeStorage: false },
    workers: 2,
    clusterWorkers: 2,
  },
  "Rails 7 on Puma's single mode, with its pid file on a read-only root": {
    fixture: "rails-7",
    runtime: "puma",
    rubyVersion: "3.3",
    app: RAILS_7,
    rubyWorkers: 1,
    workers: 1,
    clusterWorkers: 0,
    pidFile: "/app/tmp/pids/server.pid",
  },
  "A Rack app on Puma's workers, on Ruby 4.0": {
    fixture: "rack-puma",
    runtime: "puma",
    rubyVersion: "4.0",
    app: RACK,
    workers: 2,
    clusterWorkers: 2,
    checksGems: true,
  },
  "Rails 7 on Puma 6.5.0, the oldest the image takes, with its workers": {
    fixture: "rails-7",
    gems: "rails-7-puma-6.5",
    runtime: "puma",
    rubyVersion: "3.3",
    app: RAILS_7,
    workers: 2,
    clusterWorkers: 2,
    pidFile: "/app/tmp/pids/server.pid",
  },
  "Rails 8 on Puma 8.1.4 behind Thruster": {
    fixture: "rails-8",
    gems: "rails-8-puma-8.1",
    runtime: "puma-thruster",
    rubyVersion: "3.4",
    app: { ...RAILS_8, activeStorage: false },
    workers: 2,
    clusterWorkers: 2,
  },
  "A Rack app without a config/puma.rb on Puma 7.2.4": {
    fixture: "rack-puma",
    gems: "rack-puma-7.2",
    runtime: "puma",
    rubyVersion: "3.4",
    app: RACK,
    workers: 2,
    clusterWorkers: 2,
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
    rubyRuntime: c.runtime,
    rubyVersion: c.rubyVersion,
    ...(c.rubyWorkers === undefined ? {} : { rubyWorkers: c.rubyWorkers }),
  } as AppBuild;
}

/**
 * Builds `c`'s image from a copy of its fixture, as `renderDockerAssets` writes it; its tag and
 * Dockerfile.
 */
function build(c: Case): { tag: string; dockerfile: string } {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-puma-image-"));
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
  const tag = `opscrew-puma-smoke-${randomBytes(4).toString("hex")}:test`;
  images.push(tag);
  docker(["build", "--quiet", "-t", tag, ctx], { timeoutMs: THIRTY_MINUTES });
  const dockerfile = files.find((file) => file.path === "Dockerfile")?.content ?? "";
  return { tag, dockerfile };
}

/** `docker run`'s flags for the hardened container with `env`. */
function runFlags(env: Record<string, string>): string[] {
  return [...HARDENED, ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`])];
}

/** Starts `tag` hardened with `env`, and waits until `/up` answers 200 from inside. */
async function start(tag: string, env: Record<string, string>): Promise<string> {
  const name = `opscrew-puma-smoke-${randomBytes(4).toString("hex")}`;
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

/** `docker stop`s the container with the stop grace; its exit code and how long the stop took. */
function stop(name: string): { exitCode: number; seconds: number } {
  const started = Date.now();
  docker(["stop", "-t", String(STOP_GRACE_SECONDS), name], { timeoutMs: 300_000 });
  const seconds = (Date.now() - started) / 1000;
  return { exitCode: Number(docker(["inspect", "-f", "{{.State.ExitCode}}", name])), seconds };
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

describe.skipIf(SKIP !== undefined)("the Puma images", () => {
  describe.each(Object.entries(CASES))("%s", (_title, c) => {
    let tag = "";
    let dockerfile = "";
    const env: Record<string, string> = {
      PORT: String(OTHER_PORT),
      OPSCREW_RUBY_DRAIN_SECONDS: String(DRAIN_SECONDS),
      OPSCREW_RUBY_FALLBACK_MEMORY_MB: "1024",
      ...(c.app.framework === "rails" ? { SECRET_KEY_BASE: randomBytes(32).toString("hex") } : {}),
    };

    it(
      "builds an image that runs as uid 10001 under tini, with no CMD",
      () => {
        ({ tag, dockerfile } = build(c));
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
      expect(get(name, "/up")).toMatch(/^200 /);
      // Compose's health check passes, with the PORT Compose sets.
      docker(["exec", "-e", `PORT=${PORT}`, name, ...healthProbe(c)]);
      expect(docker(["exec", name, "cat", "/proc/1/cmdline"])).toContain("/usr/local/bin/tini");
      // Every process in the container, the server's included, runs as uid 10001.
      const uids = docker(["exec", name, "sh", "-c", "grep -h '^Uid:' /proc/[0-9]*/status"]);
      for (const line of uids.split("\n")) {
        expect(line).toMatch(/^Uid:\s+10001\s+10001\s+10001\s+10001$/);
      }
      const log = logs(name);
      expect(log).toContain(`opscrew: Ruby workers (WEB_CONCURRENCY): ${c.workers}, `);
      // OpsCrew's plugin: Puma's cluster for more than one worker, its single mode for one.
      expect(processes(name, "puma: cluster worker")).toBe(c.clusterWorkers);
      expect(log).toContain(c.clusterWorkers === 0 ? "single mode" : "cluster mode");
      expect(log).not.toMatch(/cluster mode with 1 worker/i);
      // Bundler's home is in /tmp: no warning about the read-only one.
      expect(log).not.toContain("is not writable");
      // Puma binds only the address OpsCrew gives it, not PORT, which the app's config/puma.rb
      // reads: behind Thruster, loopback, with Thruster on the app's port.
      const bind = c.runtime === "puma-thruster" ? "127.0.0.1:3001" : `0.0.0.0:${PORT}`;
      expect(log.match(/Listening on \S+/g)).toEqual([`Listening on http://${bind}`]);
      if (c.runtime === "puma-thruster") expect(processes(name, "thrust")).toBe(1);
      const whoami = JSON.parse(get(name, "/whoami").slice("200 ".length)) as { scheme: string };
      expect(whoami.scheme).toBe("https");
      if (c.pidFile !== undefined) {
        // tmp/pids is /tmp: Puma wrote the pid file the app's config/puma.rb names.
        const pid = docker(["exec", name, "cat", c.pidFile]);
        expect(pid).toMatch(/^\d+$/);
        expect(docker(["exec", name, "cat", `/tmp/${c.pidFile.split("/").at(-1)}`])).toBe(pid);
      }
      if (c.app.activeStorage) {
        const vips = 'require "fiddle"; Fiddle.dlopen("libvips.so.42"); puts "libvips"';
        expect(docker(["exec", name, "ruby", "-e", vips])).toBe("libvips");
      }
      if (c.app.assetPipelines.includes("propshaft")) {
        const css = docker([
          "exec",
          name,
          "sh",
          "-c",
          "ls /app/public/assets | grep '^application-'",
        ]);
        expect(get(name, `/assets/${css}`)).toMatch(/^200 body \{/);
      }
      // Nothing outside /tmp is writable.
      expect(() => docker(["exec", name, "touch", "/app/x"])).toThrow(/Read-only file system/);
      const request = inFlight(name, `/slow?s=${SLOW_SECONDS}`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const stopped = stop(name);
      expect(await request).toBe("200 done");
      expect(stopped.exitCode, logs(name)).toBe(0);
      expect(stopped.seconds).toBeLessThan(STOP_GRACE_SECONDS);
    }, 300_000);

    it("runs a command as it is, without the drain or the web server's steps", () => {
      const command =
        c.app.framework === "rails"
          ? ["bin/rails", "runner", "puts Rails.env"]
          : ["ruby", "-e", 'puts "release ok"'];
      const secret: Record<string, string> =
        c.app.framework === "rails" ? { SECRET_KEY_BASE: env.SECRET_KEY_BASE as string } : {};
      const out = docker(["run", "--rm", ...runFlags(secret), tag, ...command]);
      expect(out.split("\n").at(-1)).toBe(
        c.app.framework === "rails" ? "production" : "release ok",
      );
    });

    it("refuses to start the server without the drain OpsCrew renders, or on threads that aren't a count", () => {
      const run = (env: Record<string, string>) =>
        spawnSync("docker", ["run", "--rm", ...runFlags(env), tag], {
          encoding: "utf8",
          env: { ...process.env, MSYS_NO_PATHCONV: "1" },
        });
      const result = run({});
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("OPSCREW_RUBY_DRAIN_SECONDS must be a whole number");
      // OpsCrew's Puma plugin stops Puma, behind Thruster too.
      const threads = run({
        OPSCREW_RUBY_DRAIN_SECONDS: String(DRAIN_SECONDS),
        RAILS_MAX_THREADS: "many",
      });
      expect(threads.status).not.toBe(0);
      expect(threads.stderr).toContain(
        'opscrew: RAILS_MAX_THREADS must be a whole number of at least 1, not "many"',
      );
    });

    it.runIf(c.checksGems === true)(
      "stops the build on a Puma older than the plugin needs, or a server the app lacks",
      () => {
        const line = dockerfile
          .split("\n")
          .find((l) => l.startsWith(`RUN bundle exec ruby -e 'spec = Gem.loaded_specs["puma"]`));
        expect(line).toBeDefined();
        const check = (line as string).slice("RUN ".length);
        const run = (script: string) =>
          spawnSync("docker", ["run", "--rm", ...runFlags({}), tag, "sh", "-c", script], {
            encoding: "utf8",
            env: { ...process.env, MSYS_NO_PATHCONV: "1" },
          });
        expect(run(check).status).toBe(0);
        const old = run(check.replaceAll("6.5.0", "99.0.0"));
        expect(old.status).toBe(1);
        expect(old.stderr).toMatch(
          /^OpsCrew: puma \d+\.\d+\.\d+ is installed, and OpsCrew needs 99\.0\.0 or later for the --plugin option/m,
        );
        // Only the gem the check looks up changes: the message still names Puma.
        const missing = run(
          check.replace('Gem.loaded_specs["puma"]', 'Gem.loaded_specs["opscrew-none"]'),
        );
        expect(missing.status).toBe(1);
        expect(missing.stderr).toContain(
          'OpsCrew: rubyRuntime "puma" runs the puma gem, which the app does not install; add gem "puma" to the Gemfile, then run bundle lock.',
        );
      },
    );
  });
});
