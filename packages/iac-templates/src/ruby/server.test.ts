// The Compose files and kamal-proxy deploys of an app on a Ruby runtime (T8504). The tests set
// `rubyRuntime` on a parsed plan, so they don't depend on the release gate (ENABLED_RUBY_RUNTIMES).
import {
  type AppBuild,
  type DeployPlan,
  RUBY_RUNTIMES,
  type RubyRuntime,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { renderPortainerStack } from "../portainer-target";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { appStopGraceSeconds } from "../python/server";
import { renderDeployment } from "../render";
import { sqliteVolumeOwner } from "../runtime";
import { renderSwarmStack } from "../swarm";
import type { RenderedFile } from "../types";
import { withBuild } from "../workflow/__fixtures__/plans";
import { RUBY_STOP_BUFFER_SECONDS, RUBY_TMPFS, rubyStopGraceSeconds } from "./entrypoint";
import { rubyKamalProxyFlags, rubyRuntimeEnvironment, rubyTmpfs } from "./server";

const CTX = testContext({ cloudflare: testCloudflareAccount() });

/** `plan` built by `builder` for Ruby, with `rubyRuntime` set. */
function onRuntime(
  plan: DeployPlan,
  runtime: RubyRuntime | undefined,
  builder: AppBuild["builder"] = "generated-dockerfile",
): DeployPlan {
  const built = withBuild(plan, builder, { language: "ruby", version: "3.4" });
  const build = built.app.build as AppBuild;
  return {
    ...built,
    app: {
      ...built.app,
      build: runtime === undefined ? build : { ...build, rubyRuntime: runtime },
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

describe("the stop grace", () => {
  it("is the drain plus a named buffer, for Puma's workers, then its master and Thruster", () => {
    expect(RUBY_STOP_BUFFER_SECONDS).toBe(10);
    expect(rubyStopGraceSeconds(30)).toBe(40);
  });
});

describe("a server's Compose file", () => {
  it("gives the app on the image OpsCrew writes a private /tmp, the drain and a longer stop grace", () => {
    for (const runtime of RUBY_RUNTIMES) {
      const plan = onRuntime(testPlan(), runtime);
      const app = appService(plan);
      expect(app.tmpfs).toEqual([RUBY_TMPFS]);
      expect(app.tmpfs).toEqual(["/tmp:mode=0700,uid=10001,gid=10001"]);
      expect(app.environment).toMatchObject({
        OPSCREW_RUBY_DRAIN_SECONDS: "30",
        OPSCREW_RUBY_FALLBACK_MEMORY_MB: String(plan.app.memoryMb),
      });
      expect(app.stop_grace_period).toBe("40s");
      expect(app.cap_drop).toEqual(["ALL"]);
      // The image runs as uid 10001 (its USER): Compose sets no other user.
      expect(app).not.toHaveProperty("user");
    }
  });

  it("probes the app's health with Ruby, which the image has", () => {
    const app = appService(onRuntime(testPlan(), "puma")) as { healthcheck: { test: string[] } };
    expect(app.healthcheck.test.join(" ")).toContain("ruby -rnet/http");
    expect(app.healthcheck.test.join(" ")).not.toContain("node");
  });

  it("gives the sizer the plan's memory for a container without a memory limit", () => {
    const plan = onRuntime(testPlan(), "puma");
    const sized = { ...plan, app: { ...plan.app, memoryMb: 768 } };
    expect(appService(sized).environment).toMatchObject({
      OPSCREW_RUBY_FALLBACK_MEMORY_MB: "768",
    });
  });

  it("gives the workers and the release command the drain too, which their command ignores", () => {
    const plan = onRuntime(testPlan(), "puma");
    expect(rubyRuntimeEnvironment(plan)).toEqual({
      OPSCREW_RUBY_DRAIN_SECONDS: "30",
      OPSCREW_RUBY_FALLBACK_MEMORY_MB: String(plan.app.memoryMb),
    });
  });

  it("gives the user's own image only the stop grace, whose user and entrypoint OpsCrew doesn't set", () => {
    const plan = onRuntime(testPlan(), "puma", "own-dockerfile");
    expect(rubyTmpfs(plan)).toEqual({});
    expect(rubyRuntimeEnvironment(plan)).toEqual({});
    expect(appService(plan).stop_grace_period).toBe("40s");
  });

  it("gives a new SQLite volume the image's user", () => {
    expect(sqliteVolumeOwner(onRuntime(testPlan(), "puma"))).toBe("10001:10001");
    expect(sqliteVolumeOwner(onRuntime(testPlan(), "puma", "own-dockerfile"))).toBeUndefined();
  });

  it("leaves an app without a Ruby runtime as it was", () => {
    const plan = onRuntime(testPlan(), undefined, "railpack");
    const app = appService(plan);
    expect(app).not.toHaveProperty("tmpfs");
    expect(JSON.stringify(app)).not.toContain("OPSCREW_RUBY");
    expect(app.stop_grace_period).toBe("35s");
    expect(appStopGraceSeconds(plan)).toBe(35);
  });
});

describe("kamal-proxy", () => {
  it("forwards Caddy's headers to a Ruby runtime's server", () => {
    const deploys = proxyDeploys(onRuntime(testPlan(), "puma-thruster"));
    expect(deploys.length).toBeGreaterThan(0);
    for (const line of deploys) expect(line).toContain(" --forward-headers");
  });

  it("deploys any other app as before", () => {
    const plan = onRuntime(testPlan(), undefined, "railpack");
    expect(rubyKamalProxyFlags(plan)).toBe("");
    for (const line of proxyDeploys(plan)) expect(line).not.toContain("--forward-headers");
  });
});

describe("a Portainer stack", () => {
  it("gives the app a private /tmp, the drain and a stop grace", () => {
    const plan = onRuntime(portainerTestPlan(), "puma");
    const app = parse(renderPortainerStack(plan, CTX).content).services.app;
    expect(app.tmpfs).toEqual([RUBY_TMPFS]);
    expect(app.environment).toMatchObject({
      OPSCREW_RUBY_DRAIN_SECONDS: "30",
      OPSCREW_RUBY_FALLBACK_MEMORY_MB: String(plan.app.memoryMb),
    });
    expect(app.stop_grace_period).toBe("40s");
  });

  it("gives an app without a Ruby runtime only the plan's own stop grace", () => {
    const plan = onRuntime(portainerTestPlan(), undefined, "railpack");
    const app = parse(renderPortainerStack(plan, CTX).content).services.app;
    expect(app).not.toHaveProperty("tmpfs");
    expect(app.stop_grace_period).toBe("35s");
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
    const plan = onRuntime(portainerTestPlan(), "puma");
    const app = swarm(plan);
    expect(app.environment).toMatchObject({
      OPSCREW_RUBY_DRAIN_SECONDS: "30",
      OPSCREW_RUBY_FALLBACK_MEMORY_MB: String(plan.app.memoryMb),
    });
    expect(app.stop_grace_period).toBe("40s");
    expect(app).not.toHaveProperty("tmpfs");
  });

  it("gives an app without a Ruby runtime only the plan's own stop grace", () => {
    const app = swarm(onRuntime(portainerTestPlan(), undefined, "railpack"));
    expect(app.stop_grace_period).toBe("35s");
    expect(JSON.stringify(app)).not.toContain("OPSCREW_RUBY");
  });
});
