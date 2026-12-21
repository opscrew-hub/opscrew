// Feature 087 (T8704): Compose, Portainer, Swarm, and kamal-proxy wiring for Elixir / Phoenix apps.
import type { AppBuild, DeployPlan } from "@opscrew/plan-schema";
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
import {
  ELIXIR_RUNTIME_USER,
  ELIXIR_STOP_BUFFER_SECONDS,
  ELIXIR_TMPFS,
  elixirStopGraceSeconds,
} from "./dockerfile";
import {
  elixirKamalProxyFlags,
  elixirReadOnly,
  elixirTmpfs,
  isElixirGeneratedImage,
  isElixirPlan,
} from "./server";

const CTX = testContext({ cloudflare: testCloudflareAccount() });

function elixirPlan(
  base: DeployPlan = testPlan(),
  builder: AppBuild["builder"] = "generated-dockerfile",
  overrides: Partial<DeployPlan> = {},
): DeployPlan {
  const built = withBuild(base, builder, { language: "elixir", version: "1.18" });
  return {
    ...built,
    ...overrides,
    app: {
      ...built.app,
      port: 4000,
      healthPath: "/up",
      releaseCommand: 'bin/demo_phoenix eval "DemoPhoenix.Release.migrate"',
      ...overrides.app,
    },
  };
}

function appCompose(plan: DeployPlan): Record<string, Record<string, unknown>> {
  const files = renderDeployment(plan, CTX);
  const compose = files.find((f) => f.path === "opscrew/runtime/compose.yaml") as RenderedFile;
  return parse(compose.content).services;
}

function proxyDeploys(plan: DeployPlan): string[] {
  return renderDeployment(plan, CTX)
    .flatMap((f) => f.content.split("\n"))
    .filter((line) => / deploy shop --target /.test(line));
}

describe("Elixir stop grace alignment", () => {
  it("adds ELIXIR_STOP_BUFFER_SECONDS (10s) beyond deploy.drainSeconds", () => {
    expect(ELIXIR_STOP_BUFFER_SECONDS).toBe(10);
    expect(elixirStopGraceSeconds(30)).toBe(40);
    expect(appStopGraceSeconds(elixirPlan())).toBe(40);
    expect(
      appStopGraceSeconds(
        elixirPlan(testPlan(), "generated-dockerfile", {
          deploy: { strategy: "rolling", drainSeconds: 60 },
        }),
      ),
    ).toBe(70);
  });
});

describe("Elixir server Compose hardening", () => {
  it("hardens app, release, workers, and cron with read_only, cap_drop ALL, private /tmp tmpfs, and stop_grace_period", () => {
    const plan = elixirPlan(testPlan(), "generated-dockerfile", {
      processes: {
        workers: [
          {
            name: "oban",
            command: 'bin/demo_phoenix eval "DemoPhoenix.Worker.start"',
            source: "user",
            count: 1,
            single: false,
            enabled: true,
            memoryMb: 256,
            stopGraceSeconds: 30,
          },
        ],
        cron: [
          {
            name: "prune",
            schedule: "0 3 * * *",
            command: 'bin/demo_phoenix eval "DemoPhoenix.Cleanup.run"',
            enabled: true,
          },
        ],
      },
    });
    const services = appCompose(plan);
    const app = services.app as Record<string, unknown>;
    const release = services.release as Record<string, unknown>;
    const oban = services.oban as Record<string, unknown>;
    const cron = services.cron as Record<string, unknown>;

    expect(isElixirPlan(plan)).toBe(true);
    expect(isElixirGeneratedImage(plan)).toBe(true);

    expect(app.read_only).toBe(true);
    expect(app.tmpfs).toEqual([ELIXIR_TMPFS]);
    expect(app.cap_drop).toEqual(["ALL"]);
    expect(app.stop_grace_period).toBe("40s");
    expect(app).not.toHaveProperty("user");

    // Ecto release hook container runs hardened too
    expect(release.read_only).toBe(true);
    expect(release.tmpfs).toEqual([ELIXIR_TMPFS]);
    expect(release.cap_drop).toEqual(["ALL"]);
    expect(release.command).toEqual([
      "sh",
      "-c",
      'bin/demo_phoenix eval "DemoPhoenix.Release.migrate"',
    ]);

    // Worker and cron services share the read_only + /tmp tmpfs hardening
    expect(oban.read_only).toBe(true);
    expect(oban.tmpfs).toEqual([ELIXIR_TMPFS]);
    expect(cron.read_only).toBe(true);
    expect(cron.tmpfs).toEqual([ELIXIR_TMPFS]);
  });

  it("gives an own-dockerfile Elixir app stop_grace_period without forcing read_only or tmpfs", () => {
    const plan = elixirPlan(testPlan(), "own-dockerfile");
    expect(isElixirPlan(plan)).toBe(true);
    expect(isElixirGeneratedImage(plan)).toBe(false);
    expect(elixirReadOnly(plan)).toEqual({});
    expect(elixirTmpfs(plan)).toEqual({});
    const app = appCompose(plan).app as Record<string, unknown>;
    expect(app.read_only).toBeUndefined();
    expect(app.tmpfs).toBeUndefined();
    expect(app.stop_grace_period).toBe("40s");
  });

  it("uses uid 10001 for SQLite volumes on generated Elixir images only", () => {
    expect(sqliteVolumeOwner(elixirPlan(testPlan(), "generated-dockerfile"))).toBe(
      ELIXIR_RUNTIME_USER,
    );
    expect(sqliteVolumeOwner(elixirPlan(testPlan(), "own-dockerfile"))).toBeUndefined();
  });

  it("leaves non-Elixir plans untouched", () => {
    const nodePlan = withBuild(testPlan(), "generated-dockerfile", {
      language: "node",
      version: "24",
    });
    expect(isElixirPlan(nodePlan)).toBe(false);
    expect(elixirReadOnly(nodePlan)).toEqual({});
    expect(elixirTmpfs(nodePlan)).toEqual({});
    expect(elixirKamalProxyFlags(nodePlan)).toBe("");
    const app = appCompose(nodePlan).app as Record<string, unknown>;
    expect(app.read_only).toBeUndefined();
    expect(app.tmpfs).toBeUndefined();
    expect(app.stop_grace_period).toBe("35s");
  });
});

describe("kamal-proxy --forward-headers", () => {
  it("adds --forward-headers to every kamal-proxy deploy for Elixir plans", () => {
    const plan = elixirPlan();
    expect(elixirKamalProxyFlags(plan)).toBe(" --forward-headers");
    const deploys = proxyDeploys(plan);
    expect(deploys.length).toBeGreaterThan(0);
    for (const line of deploys) {
      expect(line).toContain(" --forward-headers");
      expect(line).toContain("--drain-timeout 30s");
    }
  });

  it("does not add --forward-headers to non-Elixir plans", () => {
    const plan = withBuild(testPlan(), "generated-dockerfile", {
      language: "node",
      version: "24",
    });
    for (const line of proxyDeploys(plan)) {
      expect(line).not.toContain("--forward-headers");
    }
  });
});

describe("Portainer and Swarm stacks for Elixir", () => {
  it("hardens Portainer stack app and release services with read_only, tmpfs, and stop_grace_period", () => {
    const plan = elixirPlan(portainerTestPlan(), "generated-dockerfile");
    const stack = parse(renderPortainerStack(plan, CTX).content);
    expect(stack.services.app.read_only).toBe(true);
    expect(stack.services.app.tmpfs).toEqual([ELIXIR_TMPFS]);
    expect(stack.services.app.stop_grace_period).toBe("40s");
    expect(stack.services.release.read_only).toBe(true);
    expect(stack.services.release.tmpfs).toEqual([ELIXIR_TMPFS]);
  });

  it("sets stop_grace_period on Swarm without tmpfs or read_only (Swarm tmpfs uid/mode limitation)", () => {
    const base = elixirPlan();
    const plan: DeployPlan = {
      ...base,
      app: { ...base.app, releaseCommand: undefined },
      deploy: { ...base.deploy, snapshots: false },
    };
    const stack = parse(
      renderSwarmStack(plan, CTX, {
        configs: "file",
        dataNodeId: "x7g2m9k4p1q8r5t3v6w0y2z4a",
      }).stack.content,
    );
    expect(stack.services.app.stop_grace_period).toBe("40s");
    expect(stack.services.app.tmpfs).toBeUndefined();
    expect(stack.services.app.read_only).toBeUndefined();
  });
});
