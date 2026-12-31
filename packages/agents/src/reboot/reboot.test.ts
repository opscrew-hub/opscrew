import type {
  ApprovalRequest,
  AppServer,
  FetchLike,
  RemoteExec,
  ServerSnapshotApi,
} from "@opscrew/contracts";
import { OpsCrewError, registerEnvSecrets } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  AwsTargetSchema,
  type CloudProvider,
  type DeployPlan,
  DeployPlanSchema,
} from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { createdPlan } from "../design/created";
import { localPlan } from "../localhost/__fixtures__/computer";
import { recordOwnServer } from "../shared";
import { snapshotWorld, splitStagingPlan, stagingPlan } from "../snapshot/__fixtures__/world";
import { STOPPED_READ_ABSENT, STOPPED_READ_PRESENT, stoppedReadCommand } from "../status/stopped";
import {
  firstAppLook,
  noOtherApps,
  OWN_IPV4,
  ownPlan,
  portainerPlan,
  secondAppRecord,
} from "../testing";
import { pagesTestPlan } from "../testing/pages";
import { BOOT_ID_CMD, isServerRebootRequest, type RebootServices, rebootServer } from "./run";

const TOKEN = fakeSecret("hcloud-token");
const BOOT_A = "0f6d2c1e-8a4b-4c3d-9e2f-1a2b3c4d5e6f";
const BOOT_B = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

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
  options: { servers?: AppServer[]; fail?: { powerOff?: Error; powerOn?: Error } } = {},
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
    async powerOff(serverId) {
      events.push(`powerOff:${serverId}`);
      if (options.fail?.powerOff !== undefined) throw options.fail.powerOff;
    },
    async powerOn(serverId) {
      events.push(`powerOn:${serverId}`);
      if (options.fail?.powerOn !== undefined) throw options.fail.powerOn;
    },
    async rebuild() {
      return {};
    },
    async restart(serverId) {
      events.push(`restart:${serverId}`);
    },
  };
  return { api, events };
}

/** The deploy login's shell: answers the boot ID read with `bootId` (a failure when `undefined`). */
function fakeRemote(
  bootId: string | undefined,
  stopped?: { app: string; raw: string },
  held?: () => string | undefined,
): (host: string) => RemoteExec {
  return (host) => ({
    host,
    async run(command) {
      if (command === BOOT_ID_CMD) {
        if (bootId === undefined) throw new Error("ssh: connect timed out");
        return { exitCode: 0, stdout: `${bootId}\n`, stderr: "" };
      }
      const hold = command.includes(".snapshots/.held") ? held?.() : undefined;
      if (hold !== undefined) return { exitCode: 0, stdout: `held ${hold}\n`, stderr: "" };
      if (stopped !== undefined && command === stoppedReadCommand(stopped.app)) {
        return { exitCode: 0, stdout: `${STOPPED_READ_PRESENT}\n${stopped.raw}\n`, stderr: "" };
      }
      if (command.includes(STOPPED_READ_PRESENT)) {
        return { exitCode: 0, stdout: `${STOPPED_READ_ABSENT}\n`, stderr: "" };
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
    answer?: (request: ApprovalRequest) => boolean;
    runs?: { status: string; htmlUrl: string }[];
    fetch?: FetchLike;
  } = {},
) {
  const world = await snapshotWorld(plan, {
    answer: options.answer ?? (() => true),
    ...(options.runs === undefined ? {} : { runs: options.runs }),
  });
  await firstAppLook(world.deps.paths);
  world.deps.env = { ...world.deps.env, HCLOUD_TOKEN: TOKEN };
  // As the CLI's context does with the environment's secrets.
  registerEnvSecrets(world.deps.redactor, world.deps.env);
  if (options.fetch !== undefined) world.deps.fetch = options.fetch;
  return world;
}

type World = Awaited<ReturnType<typeof keyedWorld>>;

/** The services of one run: the provider's API, the boot ID and the apps beside this one. */
function services(
  world: World,
  api: ServerSnapshotApi,
  o: {
    bootId?: string | undefined;
    stopped?: { app: string; raw: string };
    others?: string[];
    sleeps?: number[];
  } = {},
): RebootServices {
  const bootId = "bootId" in o ? o.bootId : BOOT_A;
  return {
    serverSnapshots: () => api,
    github: world.services.github as RebootServices["github"],
    remote: fakeRemote(bootId, o.stopped),
    otherApps: {
      remote: fakeRemote(bootId, o.stopped),
      inspect: async () => ({
        ...(await noOtherApps()),
        apps: (o.others ?? []).map((app) => ({ name: app, record: secondAppRecord({ app }) })),
      }),
    },
    sleep: async (ms) => {
      o.sleeps?.push(ms);
    },
  };
}

/** The plan hash a run offers, refused so that nothing reboots. */
async function offeredHash(plan: DeployPlan, o: Parameters<typeof services>[2] = {}) {
  const world = await keyedWorld(plan, { answer: () => false });
  const provider = fakeServerApi();
  await failure(rebootServer(world.deps, { services: services(world, provider.api, o) }));
  const [request] = world.handler.requests;
  if (request?.planHash === undefined) throw new Error("expected a hash-bound request");
  return { request, hash: request.planHash };
}

describe("rebootServer", () => {
  it("shuts the server down gracefully, starts it again and polls /up until healthy", async () => {
    const { fetch, calls } = healthyFetch(1);
    const sleeps: number[] = [];
    const world = await keyedWorld(stagingPlan([]), { fetch });
    const provider = fakeServerApi();

    const result = await rebootServer(world.deps, {
      services: services(world, provider.api, { sleeps }),
    });

    expect(result).toEqual({
      server: { provider: "hetzner", id: "42", name: "shop-staging" },
      checked: true,
    });
    // Never the provider's restart, which some providers force.
    expect(provider.events).toEqual(["find:shop-staging", "powerOff:42", "powerOn:42"]);
    // No fixed settle: the health check starts once the provider reports the server on.
    expect(sleeps).toEqual([10_000]);
    expect(calls).toHaveLength(2);
    const [request] = world.handler.requests;
    if (request === undefined) throw new Error("expected an approval request");
    expect(request.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(isServerRebootRequest(request)).toBe(true);
    expect(request.details).toContain(`Boot ID: ${BOOT_A}`);
    expect(request.details).toContain("works once");
    expect(request.details).toContain('Hetzner Cloud reports the server as "running"');
    expect(request.details).toContain("never forces it off");
    const actions = world.deps.audit.entries.map((entry) => entry.action);
    expect(actions).toEqual(
      expect.arrayContaining(["read boot id (read-only)", "shut down server", "start server"]),
    );
  });

  it("checks the approval record before the provider call", async () => {
    const world = await keyedWorld(stagingPlan([]), { fetch: healthyFetch().fetch });
    const provider = fakeServerApi();
    const asked: string[] = [];
    const assert = world.deps.approvals.assertApprovedRemoteExec.bind(world.deps.approvals);
    world.deps.approvals.assertApprovedRemoteExec = async (hash) => {
      asked.push(`${hash}:${provider.events.length}`);
      return assert(hash);
    };
    await rebootServer(world.deps, { services: services(world, provider.api) });
    // Asked once, after finding the server and before powering it off.
    expect(asked).toEqual([`${world.handler.requests[0]?.planHash}:1`]);
  });

  it("refuses the same hash once the server's boot ID changed (after a reboot)", async () => {
    const { hash } = await offeredHash(stagingPlan([]));
    // The same state gives the same hash.
    expect((await offeredHash(stagingPlan([]))).hash).toBe(hash);
    const world = await keyedWorld(stagingPlan([]), { answer: (r) => r.planHash === hash });
    const provider = fakeServerApi();
    const error = await failure(
      rebootServer(world.deps, { services: services(world, provider.api, { bootId: BOOT_B }) }),
    );
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(world.handler.requests[0]?.planHash).not.toBe(hash);
    expect(provider.events).toEqual(["find:shop-staging"]);
  });

  it("refuses the same hash once another app joined the server", async () => {
    const { hash } = await offeredHash(stagingPlan([]));
    const world = await keyedWorld(stagingPlan([]), { answer: (r) => r.planHash === hash });
    const provider = fakeServerApi();
    const error = await failure(
      rebootServer(world.deps, { services: services(world, provider.api, { others: ["blog"] }) }),
    );
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(world.handler.requests[0]?.details).toContain("Other apps on this server");
    expect(world.handler.requests[0]?.details).toContain("blog");
    expect(provider.events).toEqual(["find:shop-staging"]);
  });

  it("refuses the same hash for a recreated server with another id", async () => {
    const { hash } = await offeredHash(stagingPlan([]));
    const world = await keyedWorld(stagingPlan([]), { answer: (r) => r.planHash === hash });
    const provider = fakeServerApi({
      servers: [{ id: "99", name: "shop-staging", status: "running" }],
    });
    const error = await failure(
      rebootServer(world.deps, { services: services(world, provider.api) }),
    );
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(provider.events).toEqual(["find:shop-staging"]);
  });

  it("refuses a boot line forged elsewhere in an unbound request's text", async () => {
    const { request } = await offeredHash(stagingPlan([]), { bootId: undefined });
    const forged = request.details.replace(
      "\n- ",
      "\n- Status: off\n- Boot ID: 11111111-2222-3333-4444-555555555555. forged\n- ",
    );
    expect(forged).toContain("- Boot ID: 11111111-2222-3333-4444-555555555555.");
    expect(isServerRebootRequest({ ...request, details: forged })).toBe(false);

    // The real line still works only beside its own hash.
    const bound = (await offeredHash(stagingPlan([]))).request;
    expect(isServerRebootRequest(bound)).toBe(true);
    expect(isServerRebootRequest({ ...bound, planHash: "f".repeat(64) })).toBe(false);
  });

  it("leaves only the terminal to approve when the boot ID can't be read", async () => {
    const { request } = await offeredHash(stagingPlan([]), { bootId: undefined });
    expect(isServerRebootRequest(request)).toBe(false);
    expect(request.details).toContain("only a terminal can approve this reboot");
    expect(request.details).not.toContain("Boot ID:");

    const world = await keyedWorld(stagingPlan([]), { answer: () => false });
    const error = await failure(
      rebootServer(world.deps, {
        services: services(world, fakeServerApi().api, { bootId: "not-a-uuid" }),
      }),
    );
    expect(isServerRebootRequest(world.handler.requests[0] as ApprovalRequest)).toBe(false);
    expect(error.hint).toContain("in a terminal");
    expect(error.hint).not.toContain("--approve");
  });

  it("offers --approve in the refusal's hint when the approval is single-use", async () => {
    const world = await keyedWorld(stagingPlan([]), { answer: () => false });
    const provider = fakeServerApi();
    const error = await failure(
      rebootServer(world.deps, { services: services(world, provider.api) }),
    );
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.message).toContain("was not rebooted");
    expect(error.hint).toContain(`--approve ${world.handler.requests[0]?.planHash}`);
    expect(provider.events).toEqual(["find:shop-staging"]);
  });

  it("says plainly what state the provider reports for a server that isn't running", async () => {
    const world = await keyedWorld(stagingPlan([]), { fetch: healthyFetch().fetch });
    const provider = fakeServerApi({
      servers: [{ id: "42", name: "shop-staging", status: "off" }],
    });
    await rebootServer(world.deps, { services: services(world, provider.api) });
    expect(world.handler.requests[0]?.details).toContain(
      'Hetzner Cloud reports the server as "off"',
    );
  });

  it("starts the server again when its shutdown fails, and says what state it is in", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi({
      fail: { powerOff: new Error("server 42 was not off within 5 minutes: it is running.") },
    });
    const error = await failure(
      rebootServer(world.deps, { services: services(world, provider.api) }),
    );
    expect(provider.events).toEqual(["find:shop-staging", "powerOff:42", "powerOn:42"]);
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toContain("was not off within 5 minutes");
    expect(error.message).toContain("OpsCrew asked the server to start again");
    expect(error.hint).toContain("Hetzner Cloud Console");
  });

  it("says the server is off when it could not be started again", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi({ fail: { powerOn: new Error("API 503 overloaded") } });
    const error = await failure(
      rebootServer(world.deps, { services: services(world, provider.api) }),
    );
    expect(provider.events).toEqual(["find:shop-staging", "powerOff:42", "powerOn:42"]);
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toContain("API 503 overloaded");
    expect(error.message).toContain("It is off, so the app is offline");
    expect(error.hint).toContain("Hetzner Cloud Console");
    expect(world.deps.audit.entries.map((entry) => entry.detail)).toContain("shop-staging: failed");
  });

  it("redacts a token in the provider's error", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi({
      fail: { powerOff: new Error(`request with token ${TOKEN} was refused`) },
    });
    const error = await failure(
      rebootServer(world.deps, { services: services(world, provider.api) }),
    );
    expect(error.message).toContain("was refused");
    expect(`${error.message} ${error.hint}`).not.toContain(TOKEN);
    expect(JSON.stringify(world.deps.audit.entries)).not.toContain(TOKEN);
  });

  it("names other apps that share the server in the approval", async () => {
    const world = await keyedWorld(stagingPlan([]), { fetch: healthyFetch().fetch });
    const provider = fakeServerApi();
    await rebootServer(world.deps, {
      services: services(world, provider.api, { others: ["blog", "api"] }),
    });
    expect(world.handler.requests[0]?.details).toContain("Other apps on this server");
    expect(world.handler.requests[0]?.details).toContain("api and blog");
  });

  it("skips health polling with --no-wait", async () => {
    const { fetch, calls } = healthyFetch(0);
    const world = await keyedWorld(stagingPlan([]), { fetch });
    const provider = fakeServerApi();
    const result = await rebootServer(world.deps, {
      wait: false,
      services: services(world, provider.api),
    });
    expect(result.checked).toBe(false);
    expect(provider.events).toEqual(["find:shop-staging", "powerOff:42", "powerOn:42"]);
    expect(calls).toEqual([]);
  });

  it("reboots an extra server with --server-name and skips the web health check", async () => {
    const { fetch, calls } = healthyFetch(0);
    const world = await keyedWorld(splitStagingPlan(), { fetch });
    const provider = fakeServerApi();
    const result = await rebootServer(world.deps, {
      serverName: "data",
      services: services(world, provider.api),
    });
    expect(result).toEqual({
      server: { provider: "hetzner", id: "43", name: "shop-staging-data" },
      checked: false,
    });
    expect(provider.events).toEqual(["find:shop-staging-data", "powerOff:43", "powerOn:43"]);
    expect(isServerRebootRequest(world.handler.requests[0] as ApprovalRequest)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("throws INVALID_INPUT for an unknown --server-name", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const error = await failure(
      rebootServer(world.deps, {
        serverName: "nonexistent",
        services: services(world, fakeServerApi().api),
      }),
    );
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toContain("has no server nonexistent");
    expect(error.message).toContain("Nothing was changed");
  });

  it("skips web health polling for a non-web app (feature 068)", async () => {
    const base = stagingPlan([]);
    const { port: _port, healthPath: _healthPath, ...restApp } = base.app;
    const nonWeb = DeployPlanSchema.parse({
      ...base,
      app: { ...restApp, healthCheck: { kind: "process" } },
      deploy: { ...base.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false },
    });
    const { fetch, calls } = healthyFetch(0);
    const world = await keyedWorld(nonWeb, { fetch });
    const provider = fakeServerApi();
    const result = await rebootServer(world.deps, { services: services(world, provider.api) });
    expect(result.checked).toBe(false);
    expect(calls).toEqual([]);
  });

  it("refuses own servers, shared-server second apps, Portainer and this computer", async () => {
    const own = stagingPlan([], { base: ownPlan() });
    const cases = [
      { label: "own server", plan: own, expectText: "your own server" },
      {
        label: "shared second app",
        plan: DeployPlanSchema.parse({
          ...own,
          target: { ...own.target, shares: { app: "first-app", provider: "hetzner" } },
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
      const error = await failure(
        rebootServer(world.deps, {
          services: { github: world.services.github as RebootServices["github"] },
        }),
      );
      expect(error.code, c.label).toBe("PHASE_PRECONDITION");
      expect(error.message, c.label).toContain(c.expectText);
    }
  });

  it("reboots an own server OpsCrew created through its creator's power off and on", async () => {
    const creator = CLOUD_PROVIDERS.find(
      ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
    );
    if (creator === undefined) throw new Error("no provider sets its servers up by host plans");
    const plan = stagingPlan([], {
      base: createdPlan(
        { ...ownPlan({ deployed: true, proxied: false }), services: [] },
        { provider: creator.id as CloudProvider, serverType: creator.samples.serverType },
      ),
    });
    const world = await keyedWorld(plan, { fetch: healthyFetch().fetch });
    // The login provision's hand-off recorded.
    await recordOwnServer(world.deps.paths, {
      host: OWN_IPV4,
      port: 22,
      user: "admin",
      agent: true,
      reachable: true,
    });
    const vm = creator.samples.server.id;
    const provider = fakeServerApi({
      servers: [{ id: vm, name: "shop-staging", status: "running" }],
    });
    const asked: string[] = [];
    const result = await rebootServer(world.deps, {
      services: {
        ...services(world, provider.api),
        serverSnapshots: (id) => {
          asked.push(id);
          return id === creator.id ? provider.api : undefined;
        },
      },
    });

    expect(result).toEqual({
      server: { provider: creator.id, id: vm, name: "shop-staging" },
      checked: true,
    });
    expect(new Set(asked)).toEqual(new Set([creator.id]));
    expect(provider.events).toEqual(["find:shop-staging", `powerOff:${vm}`, `powerOn:${vm}`]);
    expect(world.handler.requests[0]?.details).toContain(creator.displayName);
  });

  it("names GitHub Pages only for a serverless site", async () => {
    const world = await snapshotWorld(stagingPlan([], { base: pagesTestPlan() }));
    const error = await failure(
      rebootServer(world.deps, {
        services: { github: world.services.github as RebootServices["github"] },
      }),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("GitHub Pages");
  });

  it("says there is nothing to reboot on a managed cloud", async () => {
    const managed: DeployPlan = {
      ...stagingPlan([]),
      target: AwsTargetSchema.parse({
        provider: "aws",
        mode: "aws-managed",
        preset: "lean",
        region: "eu-central-1",
        compute: "ecs-fargate",
        components: {
          compute: {
            service: "ecs-fargate",
            config: { cpu: 512, memoryMb: 1024, desiredCount: 1 },
            monthlyCostUsd: 20,
            why: "fixture",
          },
        },
      }),
    };
    const world = await snapshotWorld(managed);
    const error = await failure(
      rebootServer(world.deps, {
        services: { github: world.services.github as RebootServices["github"] },
      }),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(
      "reboots only a server OpsCrew created at a cloud server provider",
    );
    expect(error.message).not.toContain("GitHub Pages");
    expect(error.message).not.toContain("Cloudflare");
  });

  it("refuses while a deploy workflow run is in progress", async () => {
    const world = await keyedWorld(stagingPlan([]), {
      runs: [{ status: "in_progress", htmlUrl: "https://github.com/acme/shop/actions/runs/99" }],
    });
    const provider = fakeServerApi();
    const error = await failure(
      rebootServer(world.deps, { services: services(world, provider.api) }),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("deploy workflow is queued or in progress");
    expect(provider.events).toEqual(["find:shop-staging"]);
  });

  it("leaves an app closed for maintenance closed, and waits only for its page (107)", async () => {
    const world = await keyedWorld(stagingPlan([]), {
      fetch: async () =>
        new Response("closed", { status: 503, headers: { "X-OpsCrew-Maintenance": "on" } }),
    });
    const result = await rebootServer(world.deps, {
      services: services(world, fakeServerApi().api),
    });
    expect(result.checked).toBe(false);
    expect(world.deps.reporter.text()).toContain("The app is closed for maintenance");
  });

  it("doesn't take Cloudflare Access's login page for the app's answer (#756)", async () => {
    const world = await keyedWorld(stagingPlan([]), {
      fetch: async () =>
        new Response(null, {
          status: 302,
          headers: {
            location: "https://acme.cloudflareaccess.com/cdn-cgi/access/login/shop.example.com",
          },
        }),
    });
    const result = await rebootServer(world.deps, {
      services: services(world, fakeServerApi().api),
    });
    expect(result.checked).toBe(false);
    expect(world.deps.reporter.text()).toContain("the app itself couldn't be asked from outside");
  });

  it("refuses while a restore holds the app, before and after the approval, and says how it ends", async () => {
    const world = await keyedWorld(stagingPlan([]), { fetch: healthyFetch().fetch });
    const provider = fakeServerApi();
    let held: string | undefined = "restore\ndata:db=20261107T120000Z";
    const reboot = () =>
      rebootServer(world.deps, {
        services: {
          ...services(world, provider.api),
          remote: fakeRemote(BOOT_A, undefined, () => held),
        },
      });
    await expect(reboot()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("OpsCrew does not reboot the server"),
      hint: expect.stringContaining("`opscrew restore 20261107T120000Z` (db)"),
    });
    expect(world.handler.requests).toEqual([]);
    // Another's hold is no reason, and a restore that begins while the approval waits is.
    held = undefined;
    const assert = world.deps.approvals.assertApprovedRemoteExec.bind(world.deps.approvals);
    world.deps.approvals.assertApprovedRemoteExec = async (hash) => {
      held = "";
      return assert(hash);
    };
    await expect(reboot()).rejects.toThrow("A restore holds the app");
    expect(provider.events.filter((event) => event.startsWith("power"))).toEqual([]);
  });

  it("points at the provider's console when the app does not answer within 5 minutes", async () => {
    const { fetch } = healthyFetch(100);
    let nowMs = 0;
    const world = await keyedWorld(stagingPlan([]), { fetch });
    const provider = fakeServerApi();
    const error = await failure(
      rebootServer(world.deps, {
        services: {
          ...services(world, provider.api),
          now: () => nowMs,
          sleep: async (ms) => {
            nowMs += ms;
          },
        },
      }),
    );
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toContain("did not answer within 5 minutes");
    expect(error.hint).toContain("Hetzner Cloud Console");
  });

  it("throws CREDENTIALS_MISSING when the provider token is absent", async () => {
    const world = await snapshotWorld(stagingPlan([]));
    world.deps.env = {};
    const error = await failure(
      rebootServer(world.deps, {
        services: {
          serverSnapshots: () => undefined,
          github: world.services.github as RebootServices["github"],
        },
      }),
    );
    expect(error.code).toBe("CREDENTIALS_MISSING");
  });

  it("says the app is stopped and stays stopped, and skips the health check when .stopped is present (T7911)", async () => {
    const { fetch, calls } = healthyFetch(100);
    const plan = stagingPlan([]);
    const world = await keyedWorld(plan, { fetch });
    const provider = fakeServerApi();

    const result = await rebootServer(world.deps, {
      services: services(world, provider.api, {
        stopped: {
          app: plan.app.name,
          raw: JSON.stringify({ stoppedAt: "2026-12-12T10:15:30Z", runId: "local-0123456789ab" }),
        },
      }),
    });

    expect(result).toEqual({
      server: { provider: "hetzner", id: "42", name: "shop-staging" },
      checked: false,
    });
    expect(provider.events).toEqual(["find:shop-staging", "powerOff:42", "powerOn:42"]);
    expect(calls).toEqual([]);
    const [request] = world.handler.requests;
    expect(request?.details).toContain(
      "The app is stopped (since 2026-12-12 10:15 UTC) and stays stopped.",
    );
    expect(request?.details).toContain(
      "The app's health is not checked: the app is stopped and stays stopped.",
    );
  });

  it("takes an app that a promotion holds for one that runs, whatever its marker says", async () => {
    const { fetch, calls } = healthyFetch(100);
    const plan = stagingPlan([]);
    const world = await keyedWorld(plan, { fetch });

    await rebootServer(world.deps, {
      services: services(world, fakeServerApi().api, {
        stopped: {
          app: plan.app.name,
          raw: JSON.stringify({ stoppedAt: "2026-12-24T10:00:00Z", runId: "promotion-db" }),
        },
      }),
    });

    const [request] = world.handler.requests;
    expect(request?.details).toContain("The app's containers start again on their own.");
    expect(request?.details).not.toContain("stays stopped");
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe("isServerRebootRequest", () => {
  const bound: ApprovalRequest = {
    kind: "remote-exec",
    title: "Reboot the server shop-staging of staging at Hetzner Cloud",
    details: `Reboot the server…\n- Boot ID: ${BOOT_A}. This approval works once.\nPlan hash: ${"a".repeat(64)}`,
    planHash: "a".repeat(64),
  };

  it("accepts a reboot request bound to the server's boot ID", () => {
    expect(isServerRebootRequest(bound)).toBe(true);
  });

  it("rejects a request without the boot-ID binding", () => {
    expect(isServerRebootRequest({ ...bound, details: "Reboot the server…\nPlan hash: x" })).toBe(
      false,
    );
  });

  it("rejects other remote-exec requests, unbound hashes and destroy-grade requests", () => {
    expect(isServerRebootRequest({ ...bound, title: "Run a command on shop-staging" })).toBe(false);
    expect(isServerRebootRequest({ ...bound, kind: "iac-apply" })).toBe(false);
    const { planHash: _hash, ...unhashed } = bound;
    expect(isServerRebootRequest(unhashed)).toBe(false);
    expect(isServerRebootRequest({ ...bound, planHash: "short" })).toBe(false);
    expect(isServerRebootRequest({ ...bound, allowDestroy: true })).toBe(false);
    expect(isServerRebootRequest({ ...bound, confirmPhrase: "shop-staging" })).toBe(false);
  });
});
