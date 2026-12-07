import type { AppServer, FetchLike, RemoteExec, ServerSnapshotApi } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { localPlan } from "../localhost/__fixtures__/computer";
import { snapshotWorld, splitStagingPlan, stagingPlan } from "../snapshot/__fixtures__/world";
import { firstAppLook, noOtherApps, ownPlan, portainerPlan, secondAppRecord } from "../testing";
import {
  isServerRebootRequest,
  REBOOT_REQUIRED_CMD,
  type RebootServices,
  rebootServer,
} from "./run";

const TOKEN = fakeSecret("hcloud-token");

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof OpsCrewError)) {
    throw new Error(`expected an OpsCrewError, got ${String(error)}`);
  }
  return error;
}

function fakeServerApi(
  options: { servers?: AppServer[]; failRestart?: Error; withoutRestart?: boolean } = {},
) {
  const events: string[] = [];
  const servers: AppServer[] = options.servers ?? [
    { id: "42", name: "shop-staging", status: "running" },
    { id: "43", name: "shop-staging-data", status: "running" },
  ];
  const api: ServerSnapshotApi = {
    async findAppServers(_app, names = []) {
      events.push(`find:${names.join(",")}`);
      return servers.filter((server) => names.includes(server.name));
    },
    async listSnapshots() {
      return [];
    },
    async snapshotServer() {
      return { snapshotId: "unused" };
    },
    async deleteSnapshot() {},
    async powerOff() {},
    async powerOn() {},
    async rebuild() {
      return {};
    },
    ...(options.withoutRestart === true
      ? {}
      : {
          async restart(serverId: string) {
            events.push(`restart:${serverId}`);
            if (options.failRestart !== undefined) throw options.failRestart;
          },
        }),
  };
  return { api, events };
}

function fakeRemote(stdout: string, exitCode = 0): (host: string) => RemoteExec {
  return (host) => ({
    host,
    async run(command) {
      if (command === REBOOT_REQUIRED_CMD) {
        return { exitCode, stdout, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
}

function healthyFetch(failTimes = 0): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  let remaining = failTimes;
  const fetch: FetchLike = async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push(url);
    if (remaining > 0) {
      remaining -= 1;
      throw new Error("ECONNREFUSED");
    }
    return new Response("ok", { status: 200 });
  };
  return { fetch, calls };
}

async function keyedWorld(
  plan: DeployPlan,
  options: {
    approve?: boolean;
    runs?: { status: string; htmlUrl: string }[];
    fetch?: FetchLike;
    env?: Record<string, string>;
  } = {},
) {
  const world = await snapshotWorld(plan, {
    answer: () => options.approve !== false,
    ...(options.runs === undefined ? {} : { runs: options.runs }),
  });
  await firstAppLook(world.deps.paths);
  world.deps.env = { ...world.deps.env, HCLOUD_TOKEN: TOKEN, ...options.env };
  if (options.fetch !== undefined) world.deps.fetch = options.fetch;
  return world;
}

describe("rebootServer", () => {
  it("reboots a cloud server after hash-bound approval and polls /up until healthy", async () => {
    const { fetch, calls } = healthyFetch(1);
    const sleeps: number[] = [];
    const world = await keyedWorld(stagingPlan([]), { fetch });
    const provider = fakeServerApi();
    const services: RebootServices = {
      serverSnapshots: () => provider.api,
      github: world.services.github as RebootServices["github"],
      remote: fakeRemote("yes\n"),
      otherApps: { remote: fakeRemote(""), inspect: noOtherApps },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    };

    const result = await rebootServer(world.deps, { services });

    expect(result.server).toEqual({ provider: "hetzner", id: "42", name: "shop-staging" });
    expect(result.serverName).toBe("app");
    expect(result.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.rebootRequired).toBe("yes");
    expect(result.checked).toBe(true);
    expect(provider.events).toEqual(["find:shop-staging", "restart:42"]);
    // Settle sleep (15s) + one retry interval (10s) after first failed health check.
    expect(sleeps).toEqual([15_000, 10_000]);
    expect(calls).toHaveLength(2);
    expect(world.handler.requests).toHaveLength(1);
    const [req] = world.handler.requests;
    if (req === undefined) throw new Error("expected an approval request");
    expect(isServerRebootRequest(req)).toBe(true);
    expect(req.planHash).toBe(result.planHash);
    expect(req.details).toContain("Pending security reboot (/var/run/reboot-required): yes");

    const audit = JSON.stringify(world.deps.audit.entries);
    expect(audit).toContain("check reboot-required (read-only)");
    expect(audit).toContain("server-reboot");
    expect(audit).toContain("restart server");
    expect(audit).toContain("server restarted");
  });

  it("refuses without calling api.restart when approval is declined", async () => {
    const world = await keyedWorld(stagingPlan([]), { approve: false });
    const provider = fakeServerApi();
    const err = await failure(
      rebootServer(world.deps, {
        services: {
          serverSnapshots: () => provider.api,
          github: world.services.github as RebootServices["github"],
          remote: fakeRemote("no\n"),
          otherApps: { remote: fakeRemote(""), inspect: noOtherApps },
        },
      }),
    );

    expect(err.code).toBe("APPROVAL_REFUSED");
    expect(err.message).toContain("was not rebooted");
    expect(err.hint).toContain("--approve");
    expect(provider.events).toEqual(["find:shop-staging"]);
  });

  it("warns about other active apps sharing the server inside the approval summary", async () => {
    const { fetch } = healthyFetch(0);
    const world = await keyedWorld(stagingPlan([]), { fetch });
    const provider = fakeServerApi();

    const result = await rebootServer(world.deps, {
      services: {
        serverSnapshots: () => provider.api,
        github: world.services.github as RebootServices["github"],
        remote: fakeRemote("yes\n"),
        otherApps: {
          remote: fakeRemote(""),
          inspect: async () => ({
            ...(await noOtherApps()),
            apps: [{ name: "blog", record: secondAppRecord({ app: "blog" }) }],
          }),
        },
        sleep: async () => {},
      },
    });

    expect(result.checked).toBe(true);
    expect(world.handler.requests[0]?.details).toContain("Other apps sharing this server");
    expect(world.handler.requests[0]?.details).toContain("blog");
  });

  it("proceeds cleanly with rebootRequired='unknown' when SSH is unreachable", async () => {
    const { fetch } = healthyFetch(0);
    const world = await keyedWorld(stagingPlan([]), { fetch });
    const provider = fakeServerApi();

    const result = await rebootServer(world.deps, {
      services: {
        serverSnapshots: () => provider.api,
        github: world.services.github as RebootServices["github"],
        remote: (host) => ({
          host,
          async run() {
            throw new Error("ssh timed out");
          },
        }),
        otherApps: { remote: fakeRemote(""), inspect: noOtherApps },
        sleep: async () => {},
      },
    });

    expect(result.rebootRequired).toBe("unknown");
    expect(result.checked).toBe(true);
    expect(world.handler.requests[0]?.details).toContain("unknown (could not read over SSH)");
  });

  it("skips health polling when --no-wait is passed", async () => {
    const { fetch, calls } = healthyFetch(0);
    const sleeps: number[] = [];
    const world = await keyedWorld(stagingPlan([]), { fetch });
    const provider = fakeServerApi();

    const result = await rebootServer(world.deps, {
      wait: false,
      services: {
        serverSnapshots: () => provider.api,
        github: world.services.github as RebootServices["github"],
        remote: fakeRemote("yes\n"),
        otherApps: { remote: fakeRemote(""), inspect: noOtherApps },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    });

    expect(result.checked).toBe(false);
    expect(result.skippedHealthReason).toContain("--no-wait");
    expect(provider.events).toEqual(["find:shop-staging", "restart:42"]);
    expect(sleeps).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("reboots an extra server via --server-name and skips web health check", async () => {
    const { fetch, calls } = healthyFetch(0);
    const world = await keyedWorld(splitStagingPlan(), { fetch });
    const provider = fakeServerApi();

    const result = await rebootServer(world.deps, {
      serverName: "data",
      services: {
        serverSnapshots: () => provider.api,
        github: world.services.github as RebootServices["github"],
        remote: fakeRemote("yes\n"),
        sleep: async () => {},
      },
    });

    expect(result.server).toEqual({ provider: "hetzner", id: "43", name: "shop-staging-data" });
    expect(result.serverName).toBe("data");
    expect(result.checked).toBe(false);
    expect(provider.events).toEqual(["find:shop-staging-data", "restart:43"]);
    expect(calls).toEqual([]);
  });

  it("throws INVALID_INPUT for an unknown --server-name", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const err = await failure(
      rebootServer(world.deps, {
        serverName: "nonexistent",
        services: {
          serverSnapshots: () => fakeServerApi().api,
          github: world.services.github as RebootServices["github"],
        },
      }),
    );
    expect(err.code).toBe("INVALID_INPUT");
    expect(err.message).toContain("has no server nonexistent");
  });

  it("skips web health polling for a non-web app (feature 068)", async () => {
    const base = stagingPlan([]);
    const { port: _port, healthPath: _healthPath, ...restApp } = base.app;
    const nonWeb = DeployPlanSchema.parse({
      ...base,
      app: {
        ...restApp,
        healthCheck: { kind: "process" },
      },
      deploy: { ...base.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false },
    });
    const { fetch, calls } = healthyFetch(0);
    const world = await keyedWorld(nonWeb, { fetch });
    const provider = fakeServerApi();

    const result = await rebootServer(world.deps, {
      services: {
        serverSnapshots: () => provider.api,
        github: world.services.github as RebootServices["github"],
        remote: fakeRemote("yes\n"),
        otherApps: { remote: fakeRemote(""), inspect: noOtherApps },
        sleep: async () => {},
      },
    });

    expect(result.checked).toBe(false);
    expect(result.skippedHealthReason).toContain("no public web");
    expect(provider.events).toEqual(["find:shop-staging", "restart:42"]);
    expect(calls).toEqual([]);
  });

  it("refuses own servers, shared-server second apps, Portainer, and localhost", async () => {
    const own = stagingPlan([], { base: ownPlan() });
    const cases = [
      { label: "own server", plan: own, expectText: "your own server" },
      {
        label: "shared second app",
        plan: DeployPlanSchema.parse({
          ...own,
          target: {
            ...own.target,
            shares: { app: "first-app", provider: "hetzner" },
          },
        }),
        expectText: 'shares the server OpsCrew created for "first-app"',
      },
      {
        label: "portainer",
        plan: stagingPlan([], { base: portainerPlan() }),
        expectText: "your Portainer",
      },
      {
        label: "localhost",
        plan: stagingPlan([], { base: localPlan() }),
        expectText: "this computer",
      },
    ];
    for (const c of cases) {
      const world = await snapshotWorld(c.plan);
      const err = await failure(
        rebootServer(world.deps, {
          services: { github: world.services.github as RebootServices["github"] },
        }),
      );
      expect(err.code, c.label).toBe("PHASE_PRECONDITION");
      expect(err.message, c.label).toContain(c.expectText);
    }
  });

  it("refuses when a deploy workflow run is in progress", async () => {
    const world = await keyedWorld(stagingPlan([]), {
      runs: [{ status: "in_progress", htmlUrl: "https://github.com/acme/shop/actions/runs/99" }],
    });
    const provider = fakeServerApi();
    const err = await failure(
      rebootServer(world.deps, {
        services: {
          serverSnapshots: () => provider.api,
          github: world.services.github as RebootServices["github"],
        },
      }),
    );

    expect(err.code).toBe("PHASE_PRECONDITION");
    expect(err.message).toContain("deploy workflow is queued or in progress");
    expect(provider.events).toEqual(["find:shop-staging"]);
  });

  it("throws COMMAND_FAILED when the app does not become healthy within 5 minutes", async () => {
    const { fetch } = healthyFetch(100);
    let nowMs = 0;
    const world = await keyedWorld(stagingPlan([]), { fetch });
    const provider = fakeServerApi();
    const err = await failure(
      rebootServer(world.deps, {
        services: {
          serverSnapshots: () => provider.api,
          github: world.services.github as RebootServices["github"],
          remote: fakeRemote("yes\n"),
          otherApps: { remote: fakeRemote(""), inspect: noOtherApps },
          now: () => nowMs,
          sleep: async (ms) => {
            nowMs += ms;
          },
        },
      }),
    );

    expect(err.code).toBe("COMMAND_FAILED");
    expect(err.message).toContain("did not answer within 5 minutes");
  });

  it("wraps provider restart failures in PROVIDER_ERROR and records audit", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi({ failRestart: new Error("API 503 overloaded") });
    const err = await failure(
      rebootServer(world.deps, {
        services: {
          serverSnapshots: () => provider.api,
          github: world.services.github as RebootServices["github"],
          remote: fakeRemote("yes\n"),
          otherApps: { remote: fakeRemote(""), inspect: noOtherApps },
        },
      }),
    );

    expect(err.code).toBe("PROVIDER_ERROR");
    expect(err.message).toContain("API 503 overloaded");
    expect(JSON.stringify(world.deps.audit.entries)).toContain("restart failed");
  });

  it("throws CREDENTIALS_MISSING when the provider token is absent", async () => {
    const world = await snapshotWorld(stagingPlan([]));
    world.deps.env = {};
    const err = await failure(
      rebootServer(world.deps, {
        services: {
          serverSnapshots: () => undefined,
          github: world.services.github as RebootServices["github"],
        },
      }),
    );
    expect(err.code).toBe("CREDENTIALS_MISSING");
  });

  it("refuses cleanly if a provider API does not expose restart()", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi({ withoutRestart: true });
    const err = await failure(
      rebootServer(world.deps, {
        services: {
          serverSnapshots: () => provider.api,
          github: world.services.github as RebootServices["github"],
        },
      }),
    );
    expect(err.code).toBe("PHASE_PRECONDITION");
    expect(err.message).toContain("does not support API-triggered reboots");
  });
});
