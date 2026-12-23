// The Compose files, Portainer and Swarm stacks and kamal-proxy deploys of an app on a JavaScript
// runtime (T8603). The tests set `jsRuntime` on a parsed plan, so they don't depend on the release
// gate (ENABLED_JS_RUNTIMES).
import { type AppBuild, type DeployPlan, JS_RUNTIMES, type JsRuntime } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { renderPortainerStack } from "../portainer-target";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { appStopGraceSeconds } from "../python/server";
import { renderDeployment } from "../render";
import { sqliteVolumeOwner } from "../runtime";
import { cronMemoryMb } from "../runtime/components";
import { renderSwarmStack } from "../swarm";
import type { RenderedFile } from "../types";
import { withBuild } from "../workflow/__fixtures__/plans";
import { JS_TMPFS } from "./entrypoint";
import { jsKamalProxyFlags, jsRuntimeEnvironment, jsRuntimeSecurity } from "./server";

const CTX = testContext({ cloudflare: testCloudflareAccount() });

type Service = Record<string, unknown> & { healthcheck?: { test: string[] } };

/** `plan` built from OpsCrew's Dockerfile, with `jsRuntime` set, workers, cron and a release. */
function onRuntime(plan: DeployPlan, runtime: JsRuntime | undefined, jobs = false): DeployPlan {
  const built = withBuild(plan, "generated-dockerfile", { language: "node", version: "24" });
  const build = built.app.build as AppBuild;
  return {
    ...built,
    app: {
      ...built.app,
      ...(jobs ? { releaseCommand: "true" } : {}),
      build: runtime === undefined ? build : { ...build, jsRuntime: runtime, probe: runtime },
    },
    ...(jobs
      ? {
          processes: {
            workers: [
              {
                name: "jobs",
                command: "run-jobs",
                source: "user",
                enabled: true,
                count: 1,
                memoryMb: 256,
                stopGraceSeconds: 30,
              },
            ],
            cron: [{ name: "ping", schedule: "@hourly", route: "/ping", enabled: true }],
          } as unknown as DeployPlan["processes"],
        }
      : {}),
  };
}

/** The services of a server's Compose file. */
function services(plan: DeployPlan): Record<string, Service> {
  const compose = renderDeployment(plan, CTX).find(
    (f) => f.path === "opscrew/runtime/compose.yaml",
  ) as RenderedFile;
  return parse(compose.content).services;
}

function proxyDeploys(plan: DeployPlan): string[] {
  return renderDeployment(plan, CTX)
    .flatMap((f) => f.content.split("\n"))
    .filter((line) => / deploy shop --target /.test(line));
}

describe("a server's Compose file", () => {
  it.each(JS_RUNTIMES)("runs every container of the %s image read-only and hardened", (runtime) => {
    const all = services(onRuntime(testPlan(), runtime, true));
    for (const name of ["app", "release", "jobs", "cron"]) {
      const service = all[name];
      expect(service?.read_only, name).toBe(true);
      expect(service?.tmpfs, name).toEqual([JS_TMPFS]);
      expect(service?.cap_drop, name).toEqual(["ALL"]);
      expect(service?.security_opt, name).toEqual(["no-new-privileges:true"]);
      // The image runs as uid 10001 (its USER): Compose sets no other user.
      expect(service, name).not.toHaveProperty("user");
    }
    expect(all.app?.stop_grace_period).toBe("40s");
  });

  it("gives only Node.js the plan's memory, for a container without a limit", () => {
    const node = onRuntime(testPlan(), "node");
    const memory = { OPSCREW_NODE_FALLBACK_MEMORY_MB: String(node.app.memoryMb) };
    expect(jsRuntimeEnvironment(node)).toEqual(memory);
    expect(services(node).app?.environment).toMatchObject(memory);
    expect(jsRuntimeEnvironment(onRuntime(testPlan(), "bun"))).toEqual({});
    expect(jsRuntimeEnvironment(onRuntime(testPlan(), "deno"))).toEqual({});
  });

  it("probes the app's health with the runtime the image has", () => {
    const test = (runtime: JsRuntime) =>
      services(onRuntime(testPlan(), runtime)).app?.healthcheck?.test ?? [];
    expect(test("node").slice(0, 3)).toEqual(["CMD", "node", "-e"]);
    expect(test("bun").slice(0, 3)).toEqual(["CMD", "bun", "-e"]);
    expect(test("deno").slice(0, 3)).toEqual(["CMD", "deno", "run"]);
  });

  it("gives a new SQLite volume the image's user", () => {
    for (const runtime of JS_RUNTIMES) {
      expect(sqliteVolumeOwner(onRuntime(testPlan(), runtime))).toBe("10001:10001");
    }
    expect(sqliteVolumeOwner(onRuntime(testPlan(), undefined))).toBe("1000:1000");
  });

  it("gives cron twice the memory for a Bun or Deno route call, and the app's for a command", () => {
    const memory = (runtime: JsRuntime | undefined) =>
      cronMemoryMb(onRuntime(testPlan(), runtime, true));
    expect([undefined, ...JS_RUNTIMES].map(memory)).toEqual([64, 64, 128, 128]);
  });

  it("leaves an app without a jsRuntime as it was", () => {
    const plan = onRuntime(testPlan(), undefined);
    const { app } = services(plan);
    expect(app).not.toHaveProperty("tmpfs");
    expect(app).not.toHaveProperty("read_only");
    expect(app?.stop_grace_period).toBe("35s");
    expect(appStopGraceSeconds(plan)).toBe(35);
    expect(jsRuntimeSecurity(plan)).toEqual({});
    expect(jsKamalProxyFlags(plan)).toBe("");
  });
});

describe("kamal-proxy", () => {
  it("forwards Caddy's headers to a JavaScript runtime's server", () => {
    for (const runtime of JS_RUNTIMES) {
      const deploys = proxyDeploys(onRuntime(testPlan(), runtime));
      expect(deploys.length).toBeGreaterThan(0);
      for (const line of deploys) expect(line).toContain(" --forward-headers");
    }
    for (const line of proxyDeploys(onRuntime(testPlan(), undefined))) {
      expect(line).not.toContain("--forward-headers");
    }
  });
});

describe("a Portainer stack", () => {
  it("hardens the app and gives it the drain and the buffer to stop", () => {
    for (const runtime of JS_RUNTIMES) {
      const plan = onRuntime(portainerTestPlan(), runtime);
      const { app } = parse(renderPortainerStack(plan, CTX).content).services;
      expect(app).toMatchObject({
        read_only: true,
        tmpfs: [JS_TMPFS],
        cap_drop: ["ALL"],
        stop_grace_period: `${plan.deploy.drainSeconds + 10}s`,
      });
    }
  });
});

describe("a Swarm stack", () => {
  const swarm = (runtime: JsRuntime | undefined) => {
    const plan = onRuntime(portainerTestPlan({ web: { mode: "caddy" } }), runtime);
    const still = { ...plan, deploy: { ...plan.deploy, snapshots: false } } as DeployPlan;
    const options = { configs: "file", dataNodeId: "a".repeat(25) } as const;
    return parse(renderSwarmStack(still, {}, options).stack.content).services.app;
  };

  // `withBuild`'s plan names Node.js as its probe: an app without a runtime is probed with it since
  // #522, which gave every image OpsCrew builds Compose's own probe on Swarm.
  it("probes the app with its runtime, as Compose does", () => {
    for (const runtime of JS_RUNTIMES) {
      const app = swarm(runtime);
      expect(app.healthcheck.test[1]).toBe(runtime);
      expect(app.healthcheck.start_period).toBe("30s");
      expect(app.stop_grace_period).toBe("40s");
      // `docker stack deploy` ignores a service's tmpfs, so no read-only root either.
      expect(app).not.toHaveProperty("read_only");
    }
    expect(swarm(undefined).healthcheck.test[1]).toBe("node");
  });
});
