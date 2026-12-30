/**
 * Feature 086's images on Docker (T8604, T8605): Elysia and Hono on Bun, Oak and Fresh on Deno
 * (which also gets only the permissions the plan lists), and a plain Node.js server and Next.js
 * with `jsRuntime: "node"` (`__fixtures__/`). Each is built from the Dockerfile
 * {@link renderDockerAssets} writes and started hardened: read-only, no network, no capabilities.
 *
 * Each case checks the image holds no token, `.env` file or development setting, the server answers
 * 200 as uid 10001 under tini and passes the probe Compose's health check runs, sees the scheme
 * kamal-proxy forwards, can't write the app's files, finishes the request in flight when the
 * container stops and exits as it does on its own, and runs another command as it is. Next.js also
 * makes a page again while it runs, which it can only keep in memory.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build: the build downloads the
 * pinned images, tini and the fixtures' packages from their registries.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeCommandRunner } from "@opscrew/core";
import type { AppBuild, JsRuntime, ProjectFacts } from "@opscrew/plan-schema";
import { localDocker, scanJsImage } from "@opscrew/secops";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { testPlan } from "../__fixtures__/plans";
import { renderDockerAssets } from "../docker";
import { IMAGES } from "../pins";
import { appHealthcheck } from "../runtime/healthcheck";
import { facts } from "./__fixtures__/facts";
import type { JsBuiltApp } from "./app";
import { JS_ENTRYPOINT_PATH, JS_TMPFS, jsStopGraceSeconds } from "./entrypoint";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) {
  console.warn(`Skipping the JavaScript runtimes' smoke tests: ${SKIP}.`);
}

const THIRTY_MINUTES = 1_800_000;
const PORT = 3000;
const DRAIN_SECONDS = 20;
/** A request still running when the container stops, well within the drain. */
const SLOW_SECONDS = 8;

/** How OpsCrew starts an app's container, short of its network. */
const HARDENED = [
  "--network=none",
  "--read-only",
  `--tmpfs=${JS_TMPFS}`,
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--user=10001:10001",
  "--memory=512m",
  "--cpus=1",
  "-e",
  `PORT=${PORT}`,
];

const containers: string[] = [];
const images: string[] = [];
const dirs: string[] = [];
/** The pinned images this run pulls: they go with the rest. */
const bases = [
  IMAGES.bunSlim.ref,
  IMAGES.debianBookwormSlim.ref,
  IMAGES.denoBin.ref,
  IMAGES.nodeAlpine.ref,
];
const hadBases = new Set(SKIP === undefined ? bases.filter((ref) => hasImage(ref)) : bases);

// Removing the cases' containers and images takes longer than a hook's default 10 seconds.
afterAll(() => {
  for (const name of containers) docker(["rm", "-f", "-v", name], { timeoutMs: 120_000 });
  for (const tag of images) {
    if (hasImage(tag)) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  }
  for (const ref of bases) {
    if (!hadBases.has(ref) && hasImage(ref)) docker(["image", "rm", ref], { timeoutMs: 120_000 });
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}, 600_000);

interface Case {
  runtime: JsRuntime;
  /** The app in `__fixtures__/`. */
  fixture: string;
  facts: Partial<ProjectFacts>;
  app: JsBuiltApp;
  denoPermissions?: string[];
  /** What `/whoami` answers besides the scheme. */
  whoami: Record<string, unknown>;
  /** How the server ends once it has stopped: 0 and its own last line when left out. */
  exitCode?: number;
  /** `/` is a page the server makes again while it runs (Next.js's `revalidate`). */
  regenerates?: boolean;
  /** Runs `script` with the image's own runtime, as a worker's command. */
  evaluate: (script: string) => string[];
}

const BUN: Omit<Case, "app"> = {
  runtime: "bun",
  fixture: "bun",
  facts: { packageManager: "bun", frameworks: [], build: {} },
  whoami: { bun: "1.4.5", nodeEnv: "production", uid: 10001 },
  evaluate: (script) => ["bun", "-e", script],
};

const DENO: Omit<Case, "app" | "fixture"> = {
  runtime: "deno",
  facts: { packageManager: "none", frameworks: [], build: {} },
  whoami: { deno: "2.9.10" },
  evaluate: (script) => ["deno", "eval", script],
};

const CASES: Record<string, Case> = {
  "Elysia on Bun": { ...BUN, app: { entry: "src/elysia.ts" } },
  "Hono on Bun": { ...BUN, app: { entry: "src/hono.ts" } },
  "Oak on Deno": {
    ...DENO,
    fixture: "deno",
    app: { entry: "main.ts" },
    denoPermissions: [`net=0.0.0.0:${PORT}`, "env=PORT"],
  },
  "Fresh on Deno, with deno serve": {
    ...DENO,
    fixture: "fresh",
    app: { entry: "_fresh/server.js", serve: true, buildTask: true },
    denoPermissions: ["env", "read=/app"],
  },
  "A Node.js server": {
    runtime: "node",
    fixture: "node",
    facts: { build: { startCommand: "npm start" } },
    app: {},
    whoami: { nodeEnv: "production" },
    evaluate: (script) => ["node", "-e", script],
  },
  "Next.js": {
    runtime: "node",
    fixture: "next",
    facts: {
      appKind: "fullstack",
      frameworks: [{ name: "next", path: "." }],
      build: { buildCommand: "npm run build", startCommand: "npm start" },
    },
    app: {},
    whoami: { nodeEnv: "production" },
    // Next.js ends the requests in flight, then exits with SIGTERM's own code.
    exitCode: 143,
    regenerates: true,
    evaluate: (script) => ["node", "-e", script],
  },
};

/** `c`'s `app.build`, as design records it for a JavaScript runtime. */
function appBuild(c: Case): AppBuild {
  return {
    builder: "generated-dockerfile",
    chosen: "auto",
    reason: "smoke test",
    runtime: { language: "node", version: "24" },
    probe: c.runtime,
    jsRuntime: c.runtime,
    ...(c.denoPermissions === undefined ? {} : { denoPermissions: c.denoPermissions }),
  } as AppBuild;
}

/** Builds `c`'s image from a copy of its fixture; its tag. */
function build(c: Case): string {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-js-image-"));
  dirs.push(dir);
  const ctx = join(dir, "context");
  const fixture = fileURLToPath(new URL(`./__fixtures__/${c.fixture}`, import.meta.url));
  cpSync(fixture, ctx, { recursive: true });
  const files = renderDockerAssets(facts(c.facts), {
    appPort: PORT,
    healthPath: "/healthz",
    app: { build: appBuild(c) },
    jsApp: c.app,
  });
  for (const file of files) writeFileSync(join(ctx, file.path), file.content);
  // `.dockerignore` keeps it out of the image.
  writeFileSync(join(ctx, ".env"), "LOCAL=1\n");
  const tag = `opscrew-js-smoke-${randomBytes(4).toString("hex")}:test`;
  images.push(tag);
  docker(["build", "--quiet", "-t", tag, ctx], { timeoutMs: THIRTY_MINUTES });
  return tag;
}

/** A script that GETs `path` as kamal-proxy would, and prints `<status> <body>`. */
const getScript = (path: string) =>
  `fetch("http://127.0.0.1:${PORT}${path}", { headers: { "X-Forwarded-Proto": "https" } }).then(async (r) => console.log(r.status + " " + (await r.text())))`;

/** Starts `tag` hardened and waits until `/healthz` answers 200 from inside. */
async function start(c: Case, tag: string): Promise<string> {
  const name = `opscrew-js-smoke-${randomBytes(4).toString("hex")}`;
  containers.push(name);
  docker(["run", "-d", "--name", name, ...HARDENED, tag]);
  const until = Date.now() + 120_000;
  for (;;) {
    try {
      if (get(c, name, "/healthz") === "200 ok") return name;
    } catch {
      // Not serving yet.
    }
    if (docker(["inspect", "-f", "{{.State.Running}}", name]) !== "true" || Date.now() > until) {
      throw new Error(`/healthz never answered 200:\n${logs(name)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

const get = (c: Case, name: string, path: string) =>
  docker(["exec", name, ...c.evaluate(getScript(path))]);

/**
 * A request from a container of its own on `name`'s network, left running: a client inside `name`
 * dies with it, before it prints the answer it got.
 */
function inFlight(c: Case, name: string, tag: string, path: string): Promise<string> {
  const client = `${name}-client`;
  containers.push(client);
  const [program = "", ...args] = c.evaluate(getScript(path));
  const run = ["run", "--name", client, `--network=container:${name}`, "--memory=512m"];
  return new Promise((resolve, reject) => {
    const child = spawn("docker", [...run, "--entrypoint", program, tag, ...args], {
      env: { ...process.env, MSYS_NO_PATHCONV: "1" },
    });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", reject);
    child.on("close", () => resolve(out.trim()));
  });
}

/** Waits until the server has an accepted connection whose request it read. */
async function untilInProgress(name: string): Promise<void> {
  const port = PORT.toString(16).toUpperCase().padStart(4, "0");
  const until = Date.now() + 60_000;
  for (;;) {
    const table = docker(["exec", name, "sh", "-c", "cat /proc/net/tcp /proc/net/tcp6"]);
    const taken = table.split("\n").some((line) => {
      const [, local, , state, queues, , , , , inode] = line.trim().split(/\s+/);
      const established = local?.endsWith(`:${port}`) && state === "01";
      return established && queues?.endsWith(":00000000") && inode !== "0";
    });
    if (taken) return;
    if (Date.now() > until) throw new Error(`No request in progress:\n${table}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function logs(name: string): string {
  const result = spawnSync("docker", ["logs", name], { encoding: "utf8" });
  return `${result.stdout}${result.stderr}`;
}

/** The probe Compose's health check runs in the app's container, for a plan on this runtime. */
function healthProbe(c: Case): string[] {
  const plan = testPlan();
  const app = { ...plan.app, build: appBuild(c), port: PORT, healthPath: "/healthz" };
  const check = appHealthcheck({ ...plan, app }) as { test: string[] };
  expect(check.test[0]).toBe("CMD");
  // Compose reads `$$` as a dollar sign.
  return check.test.slice(1).map((word) => word.replaceAll("$$", "$"));
}

describe.skipIf(SKIP !== undefined)("the JavaScript runtimes' images", () => {
  describe.each(Object.entries(CASES))("%s", (_title, c) => {
    let tag = "";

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
        expect(config.Entrypoint).toEqual(["/usr/local/bin/tini", "--", JS_ENTRYPOINT_PATH]);
        expect(config.Cmd ?? null).toBeNull();
      },
      THIRTY_MINUTES,
    );

    it("passes OpsCrew's scan of the built image: no token, no .env, production", async () => {
      const local = localDocker(new NodeCommandRunner({ defaultTimeoutMs: 600_000 }));
      expect(await scanJsImage(local, tag)).toEqual([]);
    }, 600_000);

    it("serves 200 hardened and offline, and finishes the request in flight on a stop", async () => {
      const name = await start(c, tag);
      docker(["exec", name, ...healthProbe(c)]);
      expect(docker(["exec", name, "cat", "/proc/1/cmdline"])).toContain("/usr/local/bin/tini");
      const uids = docker(["exec", name, "sh", "-c", "grep -h '^Uid:' /proc/[0-9]*/status"]);
      for (const line of uids.split("\n")) {
        expect(line).toMatch(/^Uid:\s+10001\s+10001\s+10001\s+10001$/);
      }
      const whoami = JSON.parse(get(c, name, "/whoami").slice("200 ".length));
      expect(whoami).toMatchObject({ proto: "https", ...c.whoami });
      if (c.runtime === "node") {
        // Three quarters of the container's 512 MiB, plus V8's own young generation.
        expect(whoami.heapMb).toBeGreaterThanOrEqual(384);
        expect(whoami.heapMb).toBeLessThan(512);
      }
      if (c.fixture === "deno") {
        // What the plan doesn't list is denied, also to code of a hijacked package.
        expect(JSON.parse(get(c, name, "/permissions").slice("200 ".length))).toEqual({
          port: "allowed",
          otherEnv: "denied",
          read: "denied",
          run: "denied",
          connect: "denied",
        });
      }
      // Read-only, and the app's files are root's where it isn't (Swarm).
      expect(() => docker(["exec", name, "touch", "/app/x"])).toThrow(/Read-only file system/);
      const owned = "find /app -maxdepth 2 ! -user root | head -1";
      expect(docker(["exec", name, "sh", "-c", owned])).toBe("");

      if (c.regenerates === true) {
        const made = () => /made at (\d+)/.exec(get(c, name, "/"))?.[1];
        const first = made();
        expect(first).toBeDefined();
        const until = Date.now() + 60_000;
        // The first request after the page's second still gets the page the build made.
        while (made() === first) {
          expect(Date.now(), `the page never changed:\n${logs(name)}`).toBeLessThan(until);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        // It is served from memory: the image's files can't be written.
        expect(logs(name)).toContain("Failed to update prerender cache");
      }

      const request = inFlight(c, name, tag, `/slow?s=${SLOW_SECONDS}`);
      await untilInProgress(name);
      const grace = String(jsStopGraceSeconds(DRAIN_SECONDS));
      docker(["stop", "-t", grace, name], { timeoutMs: 300_000 });
      expect(await request, logs(name)).toBe("200 done");
      if (c.exitCode === undefined) expect(logs(name)).toContain("stopping");
      expect(docker(["inspect", "-f", "{{.State.ExitCode}}", name])).toBe(String(c.exitCode ?? 0));
    }, 300_000);

    it("runs a command as it is, without starting the server", () => {
      const command = c.evaluate('console.log("release ok")');
      expect(docker(["run", "--rm", ...HARDENED, tag, ...command])).toBe("release ok");
    }, 120_000);
  });
});
