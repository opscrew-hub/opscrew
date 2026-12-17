// The Compose files and kamal-proxy deploys of an app on a Python runtime (T8404). The plan schema
// takes no Python runtime yet (ENABLED_PYTHON_RUNTIMES is empty until the smoke tests pass on
// amd64 and arm64), so the tests set `pythonRuntime` on a parsed plan.
import type { AppBuild, DeployPlan, PythonRuntime } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { renderPortainerStack } from "../portainer-target";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderDeployment } from "../render";
import { renderSwarmStack } from "../swarm";
import type { RenderedFile } from "../types";
import { withBuild } from "../workflow/__fixtures__/plans";
import {
  appStopGraceSeconds,
  pythonKamalProxyFlags,
  pythonRuntimeEnvironment,
  pythonTmpfs,
} from "./server";

const CTX = testContext({ cloudflare: testCloudflareAccount() });

/** `plan` built by `builder` for Python, with `pythonRuntime` set. */
function onRuntime(
  plan: DeployPlan,
  runtime: PythonRuntime | undefined,
  builder: AppBuild["builder"] = "generated-dockerfile",
): DeployPlan {
  const built = withBuild(plan, builder, { language: "python", version: "3.14" });
  const build = built.app.build as AppBuild;
  return {
    ...built,
    app: {
      ...built.app,
      build: runtime === undefined ? build : { ...build, pythonRuntime: runtime },
    },
  };
}

/** A server's app Compose service. */
function appService(plan: DeployPlan): Record<string, unknown> {
  const files = renderDeployment(plan, CTX);
  const compose = files.find((f) => f.path === "opscrew/runtime/compose.yaml") as RenderedFile;
  return parse(compose.content).services.app;
}

/** Every `kamal-proxy deploy` line of the deployment's files. */
function proxyDeploys(plan: DeployPlan): string[] {
  return renderDeployment(plan, CTX)
    .flatMap((f) => f.content.split("\n"))
    .filter((line) => / deploy shop --target /.test(line));
}

describe("a server's Compose file", () => {
  it("gives the app on the image OpsCrew writes a private /tmp, the drain and a longer stop grace", () => {
    const plan = onRuntime(testPlan(), "gunicorn");
    const app = appService(plan);
    expect(app.tmpfs).toEqual(["/tmp:mode=0700,uid=10001,gid=10001"]);
    expect(app.environment).toMatchObject({ OPSCREW_PYTHON_DRAIN_SECONDS: "30" });
    expect(app.stop_grace_period).toBe("40s");
    expect(app.cap_drop).toEqual(["ALL"]);
  });

  it("gives the workers and the release command the drain too, which their command ignores", () => {
    const plan = onRuntime(testPlan(), "uvicorn");
    expect(pythonRuntimeEnvironment(plan)).toEqual({
      OPSCREW_PYTHON_DRAIN_SECONDS: "30",
      OPSCREW_PYTHON_FALLBACK_MEMORY_MB: String(plan.app.memoryMb),
    });
  });

  it("gives the sizer the plan's memory for a container without a memory limit", () => {
    const plan = onRuntime(testPlan(), "gunicorn");
    const sized = { ...plan, app: { ...plan.app, memoryMb: 768 } };
    expect(appService(sized).environment).toMatchObject({
      OPSCREW_PYTHON_FALLBACK_MEMORY_MB: "768",
    });
    // Hypercorn runs one worker and Daphne one process: nothing is sized.
    for (const runtime of ["hypercorn", "daphne"] as const) {
      expect(pythonRuntimeEnvironment(onRuntime(testPlan(), runtime))).toEqual({
        OPSCREW_PYTHON_DRAIN_SECONDS: "30",
      });
    }
  });

  it("gives Railpack's image only the stop grace, whose user and entrypoint OpsCrew doesn't set", () => {
    const plan = onRuntime(testPlan(), "gunicorn", "railpack");
    expect(pythonTmpfs(plan)).toEqual({});
    expect(pythonRuntimeEnvironment(plan)).toEqual({});
    expect(appService(plan).stop_grace_period).toBe("40s");
  });

  it("leaves an app without a Python runtime as it was", () => {
    const plan = onRuntime(testPlan(), undefined);
    const app = appService(plan);
    expect(app).not.toHaveProperty("tmpfs");
    expect(JSON.stringify(app)).not.toContain("OPSCREW_PYTHON");
    expect(app.stop_grace_period).toBe("35s");
    expect(appStopGraceSeconds(plan)).toBe(35);
  });
});

describe("kamal-proxy", () => {
  it("forwards Caddy's headers to a Python runtime's server", () => {
    const deploys = proxyDeploys(onRuntime(testPlan(), "gunicorn-uvicorn"));
    expect(deploys.length).toBeGreaterThan(0);
    for (const line of deploys) expect(line).toContain(" --forward-headers");
  });

  it("deploys any other app as before", () => {
    const plan = onRuntime(testPlan(), undefined);
    expect(pythonKamalProxyFlags(plan)).toBe("");
    for (const line of proxyDeploys(plan)) expect(line).not.toContain("--forward-headers");
  });
});

describe("a Portainer stack", () => {
  it("gives the app a private /tmp, the drain and a stop grace", () => {
    const plan = onRuntime(portainerTestPlan(), "uvicorn");
    const app = parse(renderPortainerStack(plan, CTX).content).services.app;
    expect(app.tmpfs).toEqual(["/tmp:mode=0700,uid=10001,gid=10001"]);
    expect(app.environment).toMatchObject({ OPSCREW_PYTHON_DRAIN_SECONDS: "30" });
    // The sizer's plan step: the plan's memory, for a container without a memory limit.
    expect(app.environment).toMatchObject({
      OPSCREW_PYTHON_FALLBACK_MEMORY_MB: String(plan.app.memoryMb),
    });
    expect(app.stop_grace_period).toBe("40s");
  });

  it("leaves an app without a Python runtime as it was", () => {
    const plan = onRuntime(portainerTestPlan(), undefined);
    const app = parse(renderPortainerStack(plan, CTX).content).services.app;
    expect(app).not.toHaveProperty("tmpfs");
    expect(app).not.toHaveProperty("stop_grace_period");
  });
});

describe("a Swarm stack", () => {
  const swarm = (plan: DeployPlan) =>
    parse(
      renderSwarmStack({ ...plan, deploy: { ...plan.deploy, snapshots: false } }, CTX, {
        configs: "file",
        dataNodeId: "x7g2m9k4p1q8r5t3v6w0y2z4a",
      }).stack.content,
    ).services.app;

  it("gives the app the drain and a stop grace, but no tmpfs, which Swarm can't give a mode", () => {
    const plan = onRuntime(portainerTestPlan(), "gunicorn");
    const app = swarm(plan);
    expect(app.environment).toMatchObject({ OPSCREW_PYTHON_DRAIN_SECONDS: "30" });
    expect(app.environment).toMatchObject({
      OPSCREW_PYTHON_FALLBACK_MEMORY_MB: String(plan.app.memoryMb),
    });
    expect(app.stop_grace_period).toBe("40s");
    expect(app).not.toHaveProperty("tmpfs");
  });

  it("leaves an app without a Python runtime as it was", () => {
    const app = swarm(onRuntime(portainerTestPlan(), undefined));
    expect(app).not.toHaveProperty("stop_grace_period");
    expect(JSON.stringify(app)).not.toContain("OPSCREW_PYTHON");
  });
});
