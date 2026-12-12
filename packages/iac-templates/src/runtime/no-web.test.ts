/**
 * T6803: Compose file and runtime files for an app without a web process (FR-6806, SC-6803).
 */
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { noWebCommandPlan, noWebProcessPlan } from "../__fixtures__/plans";
import { withPlacement } from "../catalog/__fixtures__/plans";
import {
  appHealthcheck,
  commandHealthStartPeriodSeconds,
  commandHealthWaitSeconds,
} from "./healthcheck";
import { renderCompose, renderEdgeSite, renderRuntimeFiles, renderServerCompose } from "./index";

describe("apps without a web process: Compose and runtime files (FR-6806, SC-6803)", () => {
  it("renders Compose for a process-checked app without PORT, app-proxy, kamal-proxy-config or edge network", () => {
    const plan = noWebProcessPlan();
    const compose = renderCompose(plan);
    expect(compose.path).toBe("opscrew/runtime/compose.yaml");
    expect(compose.content).not.toMatch(/\bPORT\b|kamal-proxy|app-proxy|opscrew-edge/);

    const doc = parse(compose.content) as {
      services: Record<string, Record<string, unknown>>;
      networks: Record<string, unknown>;
      volumes?: Record<string, unknown>;
    };
    expect(Object.keys(doc.services)).toEqual(["app"]);
    expect(doc.services.app?.healthcheck).toEqual({ disable: true });
    expect(doc.services.app?.environment).toBeUndefined();
    expect(doc.networks).toEqual({ internal: {} });
    expect(doc.volumes).toBeUndefined();
    expect(compose.content).toMatchSnapshot("compose-process");

    const runtimePaths = [
      compose.path,
      ...renderRuntimeFiles(plan).map((f) => f.path),
      ...renderEdgeSite(plan, {}).map((f) => f.path),
    ];
    expect(runtimePaths).toMatchSnapshot("runtime-files-process");
  });

  it("renders Compose for a command-checked app with the command health check and fixed timings", () => {
    const plan = noWebCommandPlan("python -m bot.health");
    const compose = renderCompose(plan);
    expect(compose.content).not.toMatch(/\bPORT\b|kamal-proxy|app-proxy|opscrew-edge/);

    const doc = parse(compose.content) as {
      services: Record<string, Record<string, unknown>>;
      networks: Record<string, unknown>;
      volumes?: Record<string, unknown>;
    };
    expect(Object.keys(doc.services)).toEqual(["app"]);
    expect(doc.services.app?.healthcheck).toEqual({
      test: ["CMD", "python", "-m", "bot.health"],
      interval: "30s",
      timeout: "10s",
      retries: 3,
      start_period: "60s",
      start_interval: "2s",
    });
    expect(doc.networks).toEqual({ internal: {} });
    expect(doc.volumes).toBeUndefined();
    expect(compose.content).toMatchSnapshot("compose-command");

    const runtimePaths = [
      compose.path,
      ...renderRuntimeFiles(plan).map((f) => f.path),
      ...renderEdgeSite(plan, {}).map((f) => f.path),
    ];
    expect(runtimePaths).toMatchSnapshot("runtime-files-command");
  });

  it("renders command health checks for plain words, shell commands, and Buildpacks launcher", () => {
    expect(appHealthcheck(noWebCommandPlan("python -m bot.health"))).toEqual({
      test: ["CMD", "python", "-m", "bot.health"],
      interval: "30s",
      timeout: "10s",
      retries: 3,
      start_period: "60s",
      start_interval: "2s",
    });

    expect(
      appHealthcheck(noWebCommandPlan("test -f /tmp/ready && grep -q $STATUS /tmp/ready")),
    ).toEqual({
      test: ["CMD", "sh", "-c", "test -f /tmp/ready && grep -q $$STATUS /tmp/ready"],
      interval: "30s",
      timeout: "10s",
      retries: 3,
      start_period: "60s",
      start_interval: "2s",
    });

    expect(
      appHealthcheck(noWebCommandPlan("python -m bot.health", { builder: "buildpacks" })),
    ).toEqual({
      test: ["CMD", "/cnb/lifecycle/launcher", "--", "python", "-m", "bot.health"],
      interval: "30s",
      timeout: "10s",
      retries: 3,
      start_period: "60s",
      start_interval: "2s",
    });

    expect(
      appHealthcheck(noWebCommandPlan("test -f /tmp/ready && echo ok", { builder: "buildpacks" })),
    ).toEqual({
      test: ["CMD", "/cnb/lifecycle/launcher", "--", "sh", "-c", "test -f /tmp/ready && echo ok"],
      interval: "30s",
      timeout: "10s",
      retries: 3,
      start_period: "60s",
      start_interval: "2s",
    });
  });

  it("renders app.healthCheck.startPeriodSeconds as start_period (default 60s, bounds 0s–900s, #300)", () => {
    for (const [startPeriodSeconds, expected] of [
      [undefined, "60s"],
      [0, "0s"],
      [300, "300s"],
      [900, "900s"],
    ] as const) {
      const plan = noWebCommandPlan("python -m bot.health", { startPeriodSeconds });
      expect(appHealthcheck(plan)).toMatchObject({
        interval: "30s",
        timeout: "10s",
        retries: 3,
        start_period: expected,
        start_interval: "2s",
      });
      const doc = parse(renderCompose(plan).content) as {
        services: Record<string, { healthcheck?: { start_period?: string } }>;
      };
      expect(doc.services.app?.healthcheck?.start_period).toBe(expected);
    }
  });

  it("leaves out edge/compose.yaml and site files from renderRuntimeFiles and renderEdgeSite", () => {
    const processPlan = noWebProcessPlan();
    const commandPlan = noWebCommandPlan("python -m bot.health", { postgres: true });

    expect(renderRuntimeFiles(processPlan).map((f) => f.path)).toEqual([]);
    expect(renderEdgeSite(processPlan, {})).toEqual([]);

    const commandRuntime = renderRuntimeFiles(commandPlan);
    expect(commandRuntime.map((f) => f.path)).not.toContain("opscrew/runtime/edge/compose.yaml");
    expect(renderEdgeSite(commandPlan, {})).toEqual([]);
  });

  it("renders extra server Compose without app-proxy or PORT for a no-web plan with workers on an extra server", () => {
    const placed = withPlacement(noWebProcessPlan({ postgres: true }), {
      servers: { worker1: "hetzner" },
      placed: { db: "worker1" },
    });
    const plan = DeployPlanSchema.parse({
      ...placed,
      processes: {
        workers: [
          {
            name: "jobs",
            command: "python -m bot.worker",
            memoryMb: 256,
            enabled: true,
            source: "user",
            servers: ["worker1"],
          },
        ],
        cron: [],
      },
    });
    const file = renderServerCompose(plan, "worker1");
    expect(file.content).not.toMatch(/\bPORT\b|kamal-proxy|app-proxy|opscrew-edge/);
    const doc = parse(file.content) as { services: Record<string, Record<string, unknown>> };
    expect(Object.keys(doc.services)).toContain("jobs");
    expect(Object.keys(doc.services)).not.toContain("app-proxy");
    expect(doc.services.jobs?.environment).toBeUndefined();
  });

  it("computes command health start period and deploy wait from startPeriodSeconds (#300)", () => {
    expect(commandHealthStartPeriodSeconds({ kind: "command", command: "true" })).toBe(60);
    expect(commandHealthWaitSeconds({ kind: "command", command: "true" })).toBe(150);
    expect(
      commandHealthStartPeriodSeconds({ kind: "command", command: "true", startPeriodSeconds: 0 }),
    ).toBe(0);
    expect(
      commandHealthWaitSeconds({ kind: "command", command: "true", startPeriodSeconds: 0 }),
    ).toBe(90);
    expect(
      commandHealthStartPeriodSeconds({
        kind: "command",
        command: "true",
        startPeriodSeconds: 900,
      }),
    ).toBe(900);
    expect(
      commandHealthWaitSeconds({ kind: "command", command: "true", startPeriodSeconds: 900 }),
    ).toBe(990);
  });
});
