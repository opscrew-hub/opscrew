/**
 * Feature 087's Mix Release images on Docker (T8704, SC-8702 & SC-8703):
 * - Phoenix (Bandit + Ecto release hook + assets.deploy) (`__fixtures__/phoenix-bandit`)
 * - Plain Plug (Cowboy, no Phoenix, no config/) (`__fixtures__/plug-cowboy`)
 *
 * Each image is built from the Dockerfile and `.dockerignore` that `renderDockerAssets` writes and
 * run with full OpsCrew hardening: `uid 10001`, `cap_drop: ALL`, `no-new-privileges`, `read_only`,
 * private `/tmp` tmpfs (`mode=0700,uid=10001,gid=10001`), `--network=none`, CPU & memory limits.
 *
 * Checks:
 * - Zero `releases/COOKIE` in any image layer (`docker save` tar inspection) and zero baked
 *   `SECRET_KEY_BASE` / `RELEASE_COOKIE` in image config/env (SC-8703).
 * - Zero compilers or Mix toolchain in the final slim Debian runtime image.
 * - Phoenix fails fast at boot when `SECRET_KEY_BASE` is missing.
 * - HTTP 200 on `/up`, Compose's `bash` health probe, `X-Forwarded-Proto` via `/whoami`,
 *   `RELEASE_DISTRIBUTION=none` (`node_alive: false`), `RELEASE_TMP=/tmp/elixir`, read-only `/app`.
 * - Phoenix serves compiled asset from `mix assets.deploy` and executes the Ecto release hook
 *   `bin/demo_phoenix eval "DemoPhoenix.Release.migrate"` on a read-only rootfs.
 * - In-flight `SIGTERM` graceful drain finishes `/slow?s=4` with HTTP 200 and exits 0 within
 *   `stop_grace_period`.
 * - Multi-arch verification: confirms pinned builder & runtime base images publish both
 *   `linux/amd64` and `linux/arm64` manifests (and builds arm64 when `OPSCREW_DOCKER_ARM64=1`).
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeCommandRunner } from "@opscrew/core";
import type { AppBuild, ProjectFacts } from "@opscrew/plan-schema";
import { localDocker, scanElixirImage } from "@opscrew/secops";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { testPlan } from "../__fixtures__/plans";
import { renderDockerAssets } from "../docker";
import { ELIXIR_RUNTIME_BASE, elixirBuilderImage } from "../pins";
import { appHealthcheck } from "../runtime/healthcheck";
import { withBuild } from "../workflow/__fixtures__/plans";
import {
  ELIXIR_RELEASE_TMP,
  ELIXIR_RUNTIME_USER,
  ELIXIR_STOP_BUFFER_SECONDS,
  ELIXIR_TMPFS,
  type ElixirBuiltApp,
} from "./dockerfile";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping Elixir Mix Release Docker smoke tests: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;
const PORT = 4000;
const DRAIN_SECONDS = 15;
const STOP_GRACE_SECONDS = DRAIN_SECONDS + ELIXIR_STOP_BUFFER_SECONDS;
const SLOW_SECONDS = 4;

const HARDENED = [
  "--network=none",
  "--read-only",
  `--tmpfs=${ELIXIR_TMPFS}`,
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  `--user=${ELIXIR_RUNTIME_USER}`,
  "--memory=512m",
  "--cpus=2",
];

const containers: string[] = [];
const images: string[] = [];
const dirs: string[] = [];

const builderBase = elixirBuilderImage("1.18", "27")?.ref as string;
const runtimeBase = ELIXIR_RUNTIME_BASE.ref;
const hadBuilderBase = SKIP === undefined && hasImage(builderBase);
const hadRuntimeBase = SKIP === undefined && hasImage(runtimeBase);

afterAll(() => {
  for (const name of containers) docker(["rm", "-f", "-v", name], { timeoutMs: 120_000 });
  for (const tag of images) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  if (SKIP === undefined && !hadBuilderBase && hasImage(builderBase)) {
    docker(["image", "rm", builderBase], { timeoutMs: 120_000 });
  }
  if (SKIP === undefined && !hadRuntimeBase && hasImage(runtimeBase)) {
    docker(["image", "rm", runtimeBase], { timeoutMs: 120_000 });
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}, 600_000);

interface Case {
  fixture: string;
  app: ElixirBuiltApp;
  requiresSecretKeyBase: boolean;
}

const CASES: Record<string, Case> = {
  "Phoenix (Bandit + Ecto release hook + assets.deploy)": {
    fixture: "phoenix-bandit",
    app: {
      appName: "demo_phoenix",
      phoenix: true,
      httpServer: "bandit",
      ectoSql: true,
      releaseModule: "DemoPhoenix.Release",
      hasAssetsDeploy: true,
    },
    requiresSecretKeyBase: true,
  },
  "Plain Plug (Cowboy)": {
    fixture: "plug-cowboy",
    app: {
      appName: "demo_plug",
      phoenix: false,
      httpServer: "plug_cowboy",
      ectoSql: false,
      hasAssetsDeploy: false,
    },
    requiresSecretKeyBase: false,
  },
};

function factsFor(c: Case): ProjectFacts {
  return {
    name: c.app.appName,
    languages: ["elixir"],
    packageManager: "none",
    frameworks: c.app.phoenix ? [{ name: "phoenix", path: "." }] : [],
    appKind: c.app.phoenix ? "fullstack" : "api",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: { elixir: "1.18" },
    envVars: [],
    services: c.app.ectoSql ? [{ kind: "postgres", evidence: ["mix.exs: ecto_sql"] }] : [],
    docker: {},
    monorepo: false,
    appDir: ".",
    git: {},
    port: PORT,
  };
}

function appBuild(): AppBuild {
  return {
    builder: "generated-dockerfile",
    chosen: "auto",
    reason: "Elixir smoke test",
    runtime: { language: "elixir", version: "1.18" },
    probe: "bash",
    elixirVersion: "1.18",
    otpVersion: "27",
  } as AppBuild;
}

function buildImage(c: Case, platform?: string): string {
  const dir = mkdtempSync(join(tmpdir(), `opscrew-elixir-${c.fixture}-`));
  dirs.push(dir);
  const ctx = join(dir, "context");
  cpSync(fileURLToPath(new URL(`./__fixtures__/${c.fixture}`, import.meta.url)), ctx, {
    recursive: true,
  });
  const files = renderDockerAssets(factsFor(c), {
    appPort: PORT,
    healthPath: "/up",
    app: { build: appBuild() },
    elixirApp: c.app,
  });
  for (const file of files) writeFileSync(join(ctx, file.path), file.content);
  const tag = `opscrew-elixir-smoke-${randomBytes(4).toString("hex")}:test`;
  images.push(tag);
  const args = platform
    ? ["buildx", "build", "--platform", platform, "--load", "--quiet", "-t", tag, ctx]
    : ["build", "--quiet", "-t", tag, ctx];
  docker(args, { timeoutMs: THIRTY_MINUTES });
  return tag;
}

function runFlags(env: Record<string, string>): string[] {
  return [...HARDENED, ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`])];
}

/** Pure bash HTTP/1.0 GET over `/dev/tcp` (no curl/python/ruby needed in slim Debian). */
function httpGetScript(path: string): string {
  return [
    `exec 3<>/dev/tcp/127.0.0.1/${PORT}`,
    `printf 'GET ${path} HTTP/1.0\\r\\nHost: 127.0.0.1\\r\\nX-Forwarded-Proto: https\\r\\n\\r\\n' >&3`,
    "read -r _ code _ <&3",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: bash parameter expansion.
    "code=\"${code%$'\\r'}\"",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: bash parameter expansion.
    'while IFS= read -r line <&3; do [ "${line%$\'\\r\'}" = "" ] && break; done',
    'body="$(cat <&3)"',
    'printf "%s %s" "$code" "$body"',
  ].join(" && ");
}

function get(name: string, path: string): string {
  return docker(["exec", name, "bash", "-c", httpGetScript(path)]);
}

function inFlight(name: string, path: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const exec = spawn("docker", ["exec", name, "bash", "-c", httpGetScript(path)], {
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

async function start(tag: string, env: Record<string, string>): Promise<string> {
  const name = `opscrew-elixir-smoke-${randomBytes(4).toString("hex")}`;
  containers.push(name);
  docker(["run", "-d", "--name", name, ...runFlags(env), tag]);
  const until = Date.now() + 60_000;
  for (;;) {
    try {
      if (get(name, "/up") === "200 ok") return name;
    } catch {
      // Not listening yet.
    }
    if (docker(["inspect", "-f", "{{.State.Running}}", name]) !== "true" || Date.now() > until) {
      throw new Error(`/up never answered 200 ok:\n${logs(name)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function stop(name: string): { exitCode: number; seconds: number } {
  const started = Date.now();
  docker(["stop", "-t", String(STOP_GRACE_SECONDS), name], { timeoutMs: 120_000 });
  const seconds = (Date.now() - started) / 1000;
  return { exitCode: Number(docker(["inspect", "-f", "{{.State.ExitCode}}", name])), seconds };
}

function healthProbe(): string[] {
  const plan = withBuild(testPlan(), "generated-dockerfile", {
    language: "elixir",
    version: "1.18",
  });
  const check = appHealthcheck({
    ...plan,
    app: { ...plan.app, port: PORT, healthPath: "/up" },
  }) as { test: string[] };
  expect(check.test[0]).toBe("CMD");
  // Compose unescapes `$$` -> `$` before passing healthcheck args to the container.
  return check.test.slice(1).map((arg) => arg.replaceAll("$$", "$"));
}

describe.skipIf(SKIP !== undefined)(
  "Elixir Mix Release images on Docker (SC-8702, SC-8703)",
  () => {
    it("pins multi-arch (linux/amd64 + linux/arm64) builder and runtime base images", () => {
      for (const ref of [builderBase, runtimeBase]) {
        const index = JSON.parse(
          docker(["buildx", "imagetools", "inspect", "--raw", ref], {
            timeoutMs: 60_000,
          }),
        ) as { manifests?: Array<{ platform?: { os?: string; architecture?: string } }> };
        const platforms = (index.manifests ?? []).map(
          (m) => `${m.platform?.os ?? ""}/${m.platform?.architecture ?? ""}`,
        );
        expect(platforms, ref).toContain("linux/amd64");
        expect(platforms, ref).toContain("linux/arm64");
      }
    });

    describe.each(Object.entries(CASES))("%s", (_title, c) => {
      let tag = "";
      const runtimeSecret = randomBytes(48).toString("hex");
      const env: Record<string, string> = c.requiresSecretKeyBase
        ? { SECRET_KEY_BASE: runtimeSecret }
        : {};

      it(
        "builds a hardened slim image with uid 10001, zero compilers, and zero secrets/COOKIE in layers",
        async () => {
          tag = buildImage(c);
          const config = JSON.parse(
            docker(["image", "inspect", "-f", "{{json .Config}}", tag]),
          ) as {
            User: string;
            Entrypoint: string[];
            Cmd: string[];
            Env: string[];
          };
          expect(config.User).toBe(ELIXIR_RUNTIME_USER);
          expect(config.Entrypoint).toEqual(["/usr/local/bin/tini", "--"]);
          expect(config.Cmd).toEqual([`/app/bin/${c.app.appName}`, "start"]);
          expect(config.Env).toContain(`RELEASE_TMP=${ELIXIR_RELEASE_TMP}`);
          expect(config.Env).toContain("RELEASE_DISTRIBUTION=none");
          expect(config.Env).toContain("ERL_EPMD_ADDRESS=127.0.0.1");
          if (c.app.phoenix) expect(config.Env).toContain("PHX_SERVER=true");
          for (const entry of config.Env) {
            expect(entry).not.toMatch(/^SECRET_KEY_BASE=/);
            expect(entry).not.toMatch(/^RELEASE_COOKIE=/);
          }

          // Zero releases/COOKIE in runtime filesystem AND zero compilers/mix
          const check = docker([
            "run",
            "--rm",
            ...HARDENED,
            tag,
            "sh",
            "-c",
            "find /app -name COOKIE; for b in cc gcc g++ make mix iex; do command -v $b; done; echo clean",
          ]);
          expect(check).toBe("clean");

          // Image-layer SecOps check passes with zero findings
          const imageFindings = await scanElixirImage(
            localDocker(new NodeCommandRunner({ defaultTimeoutMs: 120_000 })),
            tag,
          );
          expect(imageFindings).toEqual([]);
        },
        THIRTY_MINUTES,
      );

      it("refuses RELEASE_DISTRIBUTION=name without runtime RELEASE_COOKIE while RELEASE_DISTRIBUTION=none boots cleanly with no cookie file", () => {
        const res = spawnSync(
          "docker",
          [
            "run",
            "--rm",
            ...runFlags({ ...env, RELEASE_DISTRIBUTION: "name" }),
            tag,
            "sh",
            "-c",
            `bin/${c.app.appName} eval 'IO.puts("should_not_run")'`,
          ],
          {
            encoding: "utf8",
            env: { ...process.env, MSYS_NO_PATHCONV: "1" },
            timeout: 30_000,
          },
        );
        expect(res.status).toBe(1);
        expect(`${res.stdout}${res.stderr}`).toContain(
          "RELEASE_COOKIE must be set at runtime when RELEASE_DISTRIBUTION is enabled.",
        );
        expect(`${res.stdout}${res.stderr}`).not.toContain("should_not_run");

        const ok = docker([
          "run",
          "--rm",
          ...runFlags({ ...env, RELEASE_DISTRIBUTION: "none" }),
          tag,
          "sh",
          "-c",
          `bin/${c.app.appName} eval 'IO.puts("alive=#{Node.alive?()}")'`,
        ]);
        expect(ok).toContain("alive=false");
      });

      it.runIf(c.requiresSecretKeyBase)(
        "fails fast at boot when SECRET_KEY_BASE is missing",
        () => {
          const res = spawnSync("docker", ["run", "--rm", ...HARDENED, tag], {
            encoding: "utf8",
            env: { ...process.env, MSYS_NO_PATHCONV: "1" },
            timeout: 30_000,
          });
          expect(res.status).not.toBe(0);
          expect(`${res.stdout}${res.stderr}`).toContain("SECRET_KEY_BASE is missing");
        },
      );

      it("serves 200 on read-only rootfs as uid 10001, passes healthcheck, and drains in-flight SIGTERM cleanly", async () => {
        const name = await start(tag, env);
        expect(get(name, "/up")).toBe("200 ok");
        // Compose's bash healthcheck passes
        docker(["exec", name, ...healthProbe()]);
        // PID 1 is tini and every process runs as uid 10001
        expect(docker(["exec", name, "cat", "/proc/1/cmdline"])).toContain("/usr/local/bin/tini");
        const uids = docker(["exec", name, "sh", "-c", "grep -h '^Uid:' /proc/[0-9]*/status"]);
        for (const line of uids.split("\n")) {
          expect(line).toMatch(/^Uid:\s+10001\s+10001\s+10001\s+10001$/);
        }

        const whoami = JSON.parse(get(name, "/whoami").slice("200 ".length)) as {
          adapter: string;
          scheme: string;
          release_tmp: string;
          distribution: string;
          epmd_address: string;
          node_alive: boolean;
        };
        expect(whoami).toEqual({
          adapter: c.app.httpServer,
          scheme: "https",
          release_tmp: ELIXIR_RELEASE_TMP,
          distribution: "none",
          epmd_address: "127.0.0.1",
          node_alive: false,
        });

        if (c.app.hasAssetsDeploy) {
          expect(get(name, "/assets/app.css")).toContain("200 body { color: #111; }");
        }

        // Root filesystem is read-only
        expect(() => docker(["exec", name, "touch", "/app/x"])).toThrow(/Read-only file system/);

        // In-flight SIGTERM drain: wait until the handler actually received the request before
        // sending SIGTERM (eliminates any `docker exec` startup race under CPU load).
        const req = inFlight(name, `/slow?s=${SLOW_SECONDS}`);
        const waitUntil = Date.now() + 30_000;
        while (!logs(name).includes("opscrew_slow_started")) {
          if (Date.now() > waitUntil) {
            throw new Error(`/slow never reached handler:\n${logs(name)}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const stopped = stop(name);
        expect(await req).toBe("200 done");
        expect(stopped.exitCode, logs(name)).toBe(0);
        expect(stopped.seconds).toBeLessThan(STOP_GRACE_SECONDS);
      }, 180_000);

      it.runIf(c.app.ectoSql === true)(
        "runs the Ecto release migration hook on a read-only rootfs as uid 10001",
        () => {
          const out = docker([
            "run",
            "--rm",
            ...runFlags(env),
            tag,
            "sh",
            "-c",
            `bin/${c.app.appName} eval "${c.app.releaseModule}.migrate"`,
          ]);
          expect(out).toContain("DemoPhoenix.Release.migrate ok");
        },
      );

      it.runIf(process.env.OPSCREW_DOCKER_ARM64 === "1")(
        "builds for linux/arm64",
        () => {
          const armTag = buildImage(c, "linux/arm64");
          const arch = docker(["image", "inspect", "-f", "{{.Architecture}}", armTag]);
          expect(arch).toBe("arm64");
        },
        THIRTY_MINUTES,
      );
    });
  },
);
