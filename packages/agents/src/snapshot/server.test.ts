import { writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AppRecord } from "@opscrew/connector-ssh-host";
import type {
  AppServer,
  ComputeCatalog,
  FetchLike,
  ServerSnapshot,
  ServerSnapshotApi,
  SnapshotRequest,
} from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { fakeSecret, fakeToken } from "@opscrew/core/testing";
import { CLOSED_PAGE_HTML, DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import {
  type CloudProvider,
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
} from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, cloudProvider } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { maintenancePagePath } from "../app-control/maintenance-page";
import { localPlan } from "../localhost/__fixtures__/computer";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { inEnvironment } from "../promote/__fixtures__/world";
import { teach } from "../replica/__fixtures__/switch";
import { FakeDatabaseServer } from "../replica/__fixtures__/world";
import { updateServerAddresses } from "../shared/server-record";
import {
  firstAppLook,
  noOtherApps,
  ownPlan,
  portainerPlan,
  SERVER_IPV4,
  secondAppRecord,
  testPlan,
} from "../testing";
import type { FakeSnapshotServer } from "./__fixtures__/server";
import {
  DATA_IPV4,
  everythingShown,
  type SnapshotWorld,
  snapshotWorld,
  splitStagingPlan,
  stagingPlan,
} from "./__fixtures__/world";
import { restoreServerSnapshot, type ServerSnapshotServices, takeServerSnapshot } from "./server";

const TOKEN = fakeSecret("hcloud-token");

/** The error `promise` rejects with. */
async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof OpsCrewError)) throw new Error(`expected an OpsCrewError, got ${error}`);
  return error;
}

/** OpsCrew's snapshot of the app's server, taken before. */
const EARLIER: ServerSnapshot = {
  id: "770011",
  createdAt: "2026-11-05T08:00:00Z",
  sizeGb: 2,
};

/**
 * The provider of the app's servers `shop-staging` (id 42) and `shop-staging-data` (id 43), as the
 * connectors' fakes answer: every call is recorded in `events`; `fail` makes one throw.
 */
function fakeServerApi(
  o: {
    snapshots?: ServerSnapshot[];
    fail?: Partial<Record<string, Error>>;
    /** The app's server's id (default 42). */
    appId?: string;
    /** The app's server's name at the provider (default shop-staging). */
    appName?: string;
    /** The server whose snapshots are listed (default the app's). */
    listedId?: string;
    /** The billed size of the snapshot it takes (default 2.5 GB). */
    takenGb?: number;
  } = {},
) {
  const events: string[] = [];
  const requests: SnapshotRequest[] = [];
  const snapshots = [...(o.snapshots ?? [EARLIER])];
  const appId = o.appId ?? "42";
  const servers: AppServer[] = [
    { id: appId, name: o.appName ?? "shop-staging", status: "running" },
    { id: "43", name: "shop-staging-data", status: "running" },
  ];
  const step = async (name: string) => {
    events.push(name);
    const error = o.fail?.[name.split(" ")[0] ?? ""];
    if (error !== undefined) throw error;
  };
  const api: ServerSnapshotApi = {
    findAppServers: async () => servers,
    snapshotServer: async (serverId, request) => {
      requests.push(request);
      await step(`snapshot ${serverId}`);
      snapshots.push({
        id: "880022",
        createdAt: "2026-11-07T12:00:00Z",
        sizeGb: o.takenGb ?? 2.5,
      });
      return { snapshotId: "880022" };
    },
    listSnapshots: async (serverId) => (serverId === (o.listedId ?? appId) ? snapshots : []),
    deleteSnapshot: async () => {
      throw new Error("not in these tests");
    },
    rebuild: async (serverId, snapshotId) => step(`rebuild ${serverId} ${snapshotId}`),
    powerOff: async (serverId) => step(`powerOff ${serverId}`),
    powerOn: async (serverId) => step(`powerOn ${serverId}`),
  };
  return { api, events, requests };
}

/** A price catalogue with the plan's server types and the providers' snapshot rates. */
function fakeCatalog(provider: CloudProvider): ComputeCatalog {
  const currency = provider === "hetzner" ? "EUR" : "USD";
  return {
    provider,
    listOffers: async (location) => [
      {
        provider,
        id: provider === "hetzner" ? "cx23" : "s-1vcpu-2gb",
        vcpus: 2,
        memoryGb: 4,
        diskGb: 40,
        cpuType: "shared",
        architecture: "x86",
        location: location ?? "nbg1",
        monthly: { amount: 4, currency },
        pricesIncludeVat: false,
        deprecated: false,
        available: true,
        source: "live",
        asOf: "2026-11-07T00:00:00Z",
      },
    ],
    extras: async () => ({
      snapshotPerGbMonth: { amount: provider === "hetzner" ? 0.011 : 0.06, currency },
      ...(provider === "digitalocean" ? { snapshotRateAsOf: "2026-11-06T00:00:00.000Z" } : {}),
      pricesIncludeVat: false,
      source: "live",
      asOf: "2026-11-07T00:00:00Z",
    }),
  };
}

/**
 * The snapshot world of `plan`, with a deploy key on this computer for the look at the server for
 * apps from other repositories (none there, see {@link services}).
 */
async function keyedWorld(plan: DeployPlan, o?: Parameters<typeof snapshotWorld>[1]) {
  const made = await snapshotWorld(plan, o);
  await firstAppLook(made.deps.paths);
  return made;
}

/** The world's services with `api` as every provider's server API and the fake catalogue. */
function services(
  world: SnapshotWorld,
  api: ServerSnapshotApi | undefined,
  extra: Partial<ServerSnapshotServices> = {},
): ServerSnapshotServices {
  return {
    ...world.services,
    // The world's GitHub answers its deploy runs only: no test here restores after a rotation.
    github: world.services.github as ServerSnapshotServices["github"],
    serverSnapshots: () => api,
    catalog: fakeCatalog,
    sleep: async () => {},
    otherApps: { inspect: noOtherApps },
    ...extra,
  };
}

/** A fetch answering the app's health endpoint with `statuses` in turn (the last one repeated). */
function health(statuses: number[]): { fetch: FetchLike; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (input) => {
      urls.push(String(input));
      const status = statuses.length > 1 ? (statuses.shift() as number) : (statuses[0] ?? 200);
      return new Response(status === 200 ? "ok" : "starting", { status });
    },
  };
}

describe("opscrew snapshot --server", () => {
  it("takes the app's server's snapshot while it runs, with the warning, price and volumes", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi();
    const taken = await takeServerSnapshot(world.deps, {
      services: services(world, provider.api),
    });

    expect(taken).toEqual({
      id: "880022",
      where: "at Hetzner Cloud (server shop-staging)",
      server: { provider: "hetzner", id: "42", name: "shop-staging" },
      sizeGb: 2.5,
      monthly: { amount: 2.5 * 0.011, currency: "EUR" },
    });
    expect(provider.events).toEqual(["snapshot 42"]);
    expect(world.handler.requests).toEqual([]);
    expect(provider.requests[0]?.labels).toMatchObject({
      "created-by": "opscrew",
      app: "shop-staging",
      env: "staging",
    });
    expect(provider.requests[0]?.name).toMatch(/^opscrew-shop-staging-\d{8}T\d{6}Z$/);
    const text = world.deps.reporter.text();
    expect(text).toContain(
      "OpsCrew first writes what the server holds in memory to its disk, so the data the app saved is in it; data being written at that very moment can still be incomplete.",
    );
    expect(text).toContain(
      "It costs up to €0.44 a month: the server's 40 GB disk at €0.011 per GB per month, excl. VAT.",
    );
    expect(text).toContain("volumes attached to it at Hetzner Cloud are not included");
    expect(text).toContain("(2.5 GB, €0.03 a month excl. VAT)");
    // An instant snapshot (Contabo's) holds only what reached the disk (026 research R8).
    expect(world.servers.app?.commands).toEqual([expect.stringContaining("benchmark-"), "sync"]);
    expect(world.deps.audit.entries.map((entry) => entry.action)).toEqual([
      "write data to disk",
      "create snapshot",
      "snapshot ready",
    ]);
  });

  it("takes the live snapshot with a warning when the server's data can't be written to disk first", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const app = world.servers.app as FakeSnapshotServer;
    app.answer = () => ({ exitCode: 255, stdout: "", stderr: "ssh: connect to host: timed out" });
    const provider = fakeServerApi();
    const taken = await takeServerSnapshot(world.deps, {
      services: services(world, provider.api),
    });

    expect(taken.id).toBe("880022");
    expect(provider.events).toEqual(["snapshot 42"]);
    expect(world.deps.reporter.text()).toContain(
      "OpsCrew could not write what the server shop-staging holds in memory to its disk first",
    );
    expect(world.deps.reporter.text()).toContain(
      "the snapshot may miss the data the app saved in the last seconds",
    );
  });

  it("with --stop, approves the downtime first, then shuts down, snapshots and starts again", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi();
    world.handler.requests.length = 0;
    await takeServerSnapshot(world.deps, { stop: true, services: services(world, provider.api) });

    expect(world.handler.requests).toHaveLength(1);
    expect(world.handler.requests[0]?.title).toBe(
      "Maintenance window: shut down the server shop-staging of staging for a snapshot",
    );
    expect(world.handler.requests[0]?.details).toContain("the app is offline meanwhile");
    expect(provider.events).toEqual(["powerOff 42", "snapshot 42", "powerOn 42"]);
  });

  it("with --stop not approved, stops and takes nothing", async () => {
    const world = await keyedWorld(stagingPlan([]), { answer: () => false });
    const provider = fakeServerApi();
    const error = await failure(
      takeServerSnapshot(world.deps, { stop: true, services: services(world, provider.api) }),
    );
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.message).toBe("Nothing was stopped. No snapshot was taken.");
    expect(provider.events).toEqual([]);
  });

  it("with --stop, starts the server again when the snapshot fails, and says so", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi({ fail: { snapshot: new Error("image quota reached") } });
    const error = await failure(
      takeServerSnapshot(world.deps, { stop: true, services: services(world, provider.api) }),
    );
    expect(provider.events).toEqual(["powerOff 42", "snapshot 42", "powerOn 42"]);
    expect(error.message).toContain("image quota reached");
    expect(error.message).toContain("The server was started again.");
  });

  it("with --stop, tries to start the server when its shutdown did not finish", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi({
      fail: {
        powerOff: new Error("Hetzner server 42 was not off within 5 minutes: it is running."),
      },
    });
    const error = await failure(
      takeServerSnapshot(world.deps, { stop: true, services: services(world, provider.api) }),
    );
    expect(provider.events).toEqual(["powerOff 42", "powerOn 42"]);
    expect(error.message).toContain("was not off within 5 minutes: it is running");
    expect(error.message).toContain("OpsCrew asked the server to start again");
    expect(error.message).not.toContain("was started again");
  });

  it.each([
    ["the snapshot", { snapshot: new Error("image quota reached") }],
    ["the shutdown", { powerOff: new Error("server is locked") }],
  ])("says the server may be off when %s and the start both fail", async (_what, fail) => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi({ fail: { ...fail, powerOn: new Error("API unavailable") } });
    const error = await failure(
      takeServerSnapshot(world.deps, { stop: true, services: services(world, provider.api) }),
    );
    expect(provider.events.at(-1)).toBe("powerOn 42");
    expect(error.message).toContain("Starting the server again failed too (API unavailable)");
    expect(error.message).toContain(
      "it may be off and the app offline: check it in the Hetzner Cloud Console and start it there",
    );
  });

  it("says the server is off when it cannot be started again", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi({ fail: { powerOn: new Error("server is locked") } });
    const error = await failure(
      takeServerSnapshot(world.deps, { stop: true, services: services(world, provider.api) }),
    );
    expect(error.message).toContain("took the snapshot 880022");
    expect(error.message).toContain("It is off, so the app is offline.");
    expect(error.hint).toContain("Start the server in the Hetzner Cloud Console");
  });

  it("takes an extra server's snapshot with --server-name, and refuses an unknown one", async () => {
    const world = await keyedWorld(splitStagingPlan());
    const provider = fakeServerApi();
    const taken = await takeServerSnapshot(world.deps, {
      serverName: "data",
      services: services(world, provider.api),
    });
    expect(taken.server).toEqual({ provider: "hetzner", id: "43", name: "shop-staging-data" });
    expect(provider.events).toEqual(["snapshot 43"]);

    const error = await failure(
      takeServerSnapshot(world.deps, {
        serverName: "cache",
        services: services(world, provider.api),
      }),
    );
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.hint).toContain("Name one of data with --server-name");
  });

  it("shows DigitalOcean's published rate in dollars", async () => {
    const world = await keyedWorld(
      stagingPlan([], { base: testPlan({ deployed: true, provider: "digitalocean" }) }),
    );
    const provider = fakeServerApi();
    await takeServerSnapshot(world.deps, { services: services(world, provider.api) });
    const text = world.deps.reporter.text();
    expect(text).toContain(
      "the Droplet's 40 GB disk at $0.06 per GB per month, excl. tax (the published rate of 2026-11-06)",
    );
    expect(text).toContain("volumes attached to it at DigitalOcean are not included");
  });

  it("says under €0.01 for a price two decimals would show as nothing", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const taken = await takeServerSnapshot(world.deps, {
      services: services(world, fakeServerApi({ takenGb: 0.2 }).api),
    });
    expect(taken.monthly?.amount).toBeCloseTo(0.0022);
    expect(world.deps.reporter.text()).toContain("(0.2 GB, under €0.01 a month excl. VAT)");
  });

  it("needs the provider's token", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const error = await failure(
      takeServerSnapshot(world.deps, { services: services(world, undefined) }),
    );
    expect(error.code).toBe("CREDENTIALS_MISSING");
    expect(error.message).toContain("HCLOUD_TOKEN");
  });

  it("refuses while a deploy runs, before anything is taken", async () => {
    const world = await keyedWorld(stagingPlan([]), {
      runs: [{ status: "in_progress", htmlUrl: "https://github.com/acme/shop/actions/runs/7" }],
    });
    const provider = fakeServerApi();
    const error = await failure(
      takeServerSnapshot(world.deps, { services: services(world, provider.api) }),
    );
    expect(error.message).toContain("deploy workflow is queued or in progress");
    expect(provider.events).toEqual([]);
  });
});

describe("--server refused where OpsCrew created no server", () => {
  const plans = {
    "your own server": () =>
      stagingPlan([], { base: { ...ownPlan({ deployed: true }), services: [] } }),
    "your Portainer": () => stagingPlan([], { base: portainerPlan({ deployed: true }) }),
    "this computer": () => stagingPlan([], { base: { ...localPlan(), services: [] } }),
  };

  it.each(Object.entries(plans))("on %s, naming the data snapshot", async (_where, plan) => {
    const world = await keyedWorld(plan());
    const provider = fakeServerApi();
    for (const run of [
      () => takeServerSnapshot(world.deps, { services: services(world, provider.api) }),
      () =>
        restoreServerSnapshot(world.deps, "770011", { services: services(world, provider.api) }),
    ]) {
      const error = await failure(run());
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("only works on a server OpsCrew created");
      // Every provider whose whole-server snapshots OpsCrew takes, those set up by host plans too.
      for (const { displayName } of CLOUD_PROVIDERS) expect(error.message).toContain(displayName);
      expect(error.hint).toContain("`opscrew snapshot` takes a snapshot of the app's data");
    }
    expect(provider.events).toEqual([]);
  });

  it("on an extra server the user owns", async () => {
    const { plan } = networked(splitPlan({ data: "own" }), {
      data: { udpPortsInUse: [], wireguardInterfaces: [] },
    });
    const world = await keyedWorld(inEnvironment(DeployPlanSchema.parse(plan), "staging"));
    const error = await failure(
      takeServerSnapshot(world.deps, {
        serverName: "data",
        services: services(world, fakeServerApi().api),
      }),
    );
    expect(error.message).toContain("Server data of staging is your own server");
  });

  it.each([
    ["in your Portainer", plans["your Portainer"]],
    ["on this computer", plans["this computer"]],
  ])("with --server-name, says the environment runs %s", async (where, plan) => {
    const world = await keyedWorld(plan());
    const error = await failure(
      takeServerSnapshot(world.deps, {
        serverName: "data",
        services: services(world, fakeServerApi().api),
      }),
    );
    expect(error.message).toContain(`staging runs ${where}`);
  });
});

describe("opscrew restore --server", () => {
  it("rebuilds the server after the destroy-grade approval, then checks the app answers", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi();
    const app = health([503, 503, 200]);
    world.deps.fetch = app.fetch;
    const restored = await restoreServerSnapshot(world.deps, "770011", {
      services: services(world, provider.api),
    });

    expect(restored).toEqual({
      id: "770011",
      where: "at Hetzner Cloud (server shop-staging)",
      server: { provider: "hetzner", id: "42", name: "shop-staging" },
      checked: true,
    });
    expect(provider.events).toEqual(["rebuild 42 770011"]);
    const [request] = world.handler.requests;
    expect(request).toMatchObject({
      kind: "remote-exec",
      title: "Rebuild the server shop-staging of staging from the snapshot 770011",
      allowDestroy: true,
      confirmPhrase: "shop-staging",
    });
    expect(request?.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(request?.details).toContain(`Restore hash: ${request?.planHash}`);
    expect(request?.details).toContain("is lost for good. Its addresses and firewall stay.");
    expect(request?.details).toContain(
      "delete and rebuild protection is lifted for the rebuild and set again right after it",
    );
    expect(request?.details).toContain("Volumes attached to the server are not in the snapshot");
    expect(app.urls).toEqual([
      `http://${SERVER_IPV4}/api/health`,
      `http://${SERVER_IPV4}/api/health`,
      `http://${SERVER_IPV4}/api/health`,
    ]);
    expect(world.deps.audit.entries.map((entry) => entry.action)).toContain("server rebuilt");
    const shown = everythingShown(world);
    expect(shown).toContain("the app answers");
    expect(shown).not.toContain(SERVER_IPV4);
    expect(shown).not.toContain(DATA_IPV4);
    expect(shown).not.toContain(TOKEN);
  });

  it.each(["private/42", "fr-par-1/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"])(
    "restores the provider snapshot with native ID %s",
    async (id) => {
      const world = await keyedWorld(stagingPlan([]));
      world.deps.fetch = health([200]).fetch;
      const provider = fakeServerApi({ snapshots: [{ ...EARLIER, id }] });
      await restoreServerSnapshot(world.deps, id, { services: services(world, provider.api) });
      expect(world.handler.requests[0]).toMatchObject({
        allowDestroy: true,
        confirmPhrase: "shop-staging",
      });
      expect(provider.events).toEqual([`rebuild 42 ${id}`]);
    },
  );

  it("binds its hash to the snapshot and the server", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const second = { ...EARLIER, id: "770012", createdAt: "2026-11-06T08:00:00Z" };
    const provider = fakeServerApi({ snapshots: [EARLIER, second] });
    world.deps.fetch = health([200]).fetch;
    for (const id of ["770011", "770012"]) {
      await restoreServerSnapshot(world.deps, id, { services: services(world, provider.api) });
    }
    // The same snapshot id on another server, and at another provider.
    await restoreServerSnapshot(world.deps, "770011", {
      services: services(world, fakeServerApi({ appId: "44" }).api),
    });
    const droplet = await keyedWorld(
      stagingPlan([], { base: testPlan({ deployed: true, provider: "digitalocean" }) }),
    );
    droplet.deps.fetch = health([200]).fetch;
    await restoreServerSnapshot(droplet.deps, "770011", {
      services: services(droplet, fakeServerApi().api),
    });
    const hashes = [...world.handler.requests, ...droplet.handler.requests].map(
      (request) => request.planHash,
    );
    expect(hashes).toHaveLength(4);
    expect(new Set(hashes).size).toBe(4);
    expect(hashes).not.toContain(sha256Hex(""));
  });

  it("rebuilds nothing while a move or a promotion pauses the deploys", async () => {
    for (const [reason, what, risk] of [
      ["move", "a move", "a deploy can then start the app in the middle of the move"],
      ["promote", "a database's promotion", "can start the database's old primary again"],
    ] as const) {
      const world = await keyedWorld(stagingPlan([]));
      const provider = fakeServerApi();
      const github = {
        ...world.services.github,
        getRepoVariable: async (_owner: string, _repo: string, name: string) =>
          name === DEPLOY_PAUSED_VARIABLE
            ? JSON.stringify({ "shop/staging": { reason, since: "2026-11-07T11:00:00.000Z" } })
            : undefined,
      } as unknown as ServerSnapshotServices["github"];
      const error = await failure(
        restoreServerSnapshot(world.deps, "770011", {
          services: services(world, provider.api, { github }),
        }),
      );
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(
        `The deploys of shop/staging are paused since 2026-11-07T11:00:00.000Z for ${what}`,
      );
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain("remove shop/staging from OPSCREW_DEPLOY_PAUSED");
      expect(error.hint).toContain(risk);
      expect(world.handler.requests).toEqual([]);
      expect(provider.events).toEqual([]);
    }
  });

  it("rebuilds nothing while something else holds the app, before the approval or since", async () => {
    const HELD = {
      exitCode: 0,
      stdout: "held promotion db:2026-11-07T11:00:00.000Z\n",
      stderr: "",
    };
    const reads = (command: string) => command.includes(".snapshots/.held");
    const world = await keyedWorld(stagingPlan([]));
    const app = world.servers.app as FakeSnapshotServer;
    app.answer = (command) => (reads(command) ? HELD : undefined);
    const provider = fakeServerApi();
    const error = await failure(
      restoreServerSnapshot(world.deps, "770011", { services: services(world, provider.api) }),
    );
    expect(error.message).toContain("A database promotion holds the app. Nothing was changed.");
    expect(error.hint).toContain("opscrew db promote");
    expect(world.handler.requests).toEqual([]);

    let held = false;
    const later = await keyedWorld(stagingPlan([]), {
      answer: () => {
        held = true;
        return true;
      },
    });
    (later.servers.app as FakeSnapshotServer).answer = (command) =>
      held && reads(command) ? HELD : undefined;
    const since = await failure(
      restoreServerSnapshot(later.deps, "770011", { services: services(later, provider.api) }),
    );
    expect(since.message).toContain("A database promotion holds the app.");
    expect(later.handler.requests).toHaveLength(1);
    expect(provider.events).toEqual([]);
  });

  it("restores a dead server all the same, saying that its hold couldn't be read", async () => {
    const world = await keyedWorld(stagingPlan([]));
    world.deps.fetch = health([200]).fetch;
    (world.servers.app as FakeSnapshotServer).answer = () => ({
      exitCode: 255,
      stdout: "",
      stderr: "ssh: connect to host: timed out",
    });
    const provider = fakeServerApi();
    await restoreServerSnapshot(world.deps, "770011", { services: services(world, provider.api) });
    expect(provider.events).toEqual(["rebuild 42 770011"]);
    const text = world.deps.reporter.text();
    const said = "OpsCrew could not read on the app's server whether something else holds the app";
    expect(text.split(said)).toHaveLength(2);
  });

  describe("of an app closed for maintenance (107)", () => {
    const CLOSED = JSON.stringify({ closedAt: "2026-11-07T10:00:00Z", runId: "1-1" });
    const DOWN = { exitCode: 255, stdout: "", stderr: "ssh: connect to host: timed out" };
    /** The app's server, closed until the rebuild puts back the image from before. */
    const closedWorld = async (
      o: {
        unread?: true;
        fails?: true;
        old?: true;
        page?: string;
        /** The page's file while the approval waits. */
        later?: string;
      } = {},
    ) => {
      const workers = [{ name: "mailer", command: "node mailer.js", source: "user" }];
      const world = await keyedWorld(
        stagingPlan([], { fields: { processes: { workers, cron: [] } } }),
        {
          answer: () => {
            if (o.later !== undefined) writeFileSync(own, o.later);
            return true;
          },
        },
      );
      const provider = fakeServerApi();
      const did: string[] = [];
      const own = maintenancePagePath(world.deps.paths);
      if (o.page !== undefined) {
        await mkdir(dirname(own), { recursive: true });
        await writeFile(own, o.page);
      }
      /** The SHA-256 of the page the rebuilt server got. */
      const sent: string[] = [];
      let waking = 2;
      (world.servers.app as FakeSnapshotServer).answer = (command) => {
        const rebuilt = provider.events.length > 0;
        if (command.includes("---OPSCREW-CLOSED-PRESENT---")) {
          if (o.unread) return DOWN;
          const stdout = rebuilt ? "" : `\n---OPSCREW-CLOSED-PRESENT---\n${CLOSED}\n`;
          return { exitCode: 0, stdout, stderr: "" };
        }
        if (command.includes("maintenance.read")) {
          const old = o.old ? "old /usr/local/lib/opscrew/autoscale.sh\n" : "";
          return { exitCode: 0, stdout: `${old}site ready\nend\n`, stderr: "" };
        }
        if (!command.includes("maintenance.step")) return undefined;
        // The rebuilt server takes a while to answer.
        if (rebuilt && waking-- > 0) return DOWN;
        if (o.fails) return { exitCode: 1, stdout: "", stderr: "" };
        const stopped = /^docker compose stop (.+)$/m.exec(command)?.[1];
        did.push(command.includes("mktemp .maintenance") ? "close" : `stop ${stopped}`);
        const page = /!= ([0-9a-f]{64}) \]; then\n {2}echo "failed page"/.exec(command)?.[1];
        if (page !== undefined) sent.push(page);
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      world.deps.fetch = async () => {
        did.push("health");
        return new Response("closed", {
          status: 503,
          headers: { "X-OpsCrew-Maintenance": "on" },
        });
      };
      let clock = 0;
      const restore = () =>
        restoreServerSnapshot(world.deps, "770011", {
          services: {
            ...services(world, provider.api),
            now: () => {
              clock += 1_000;
              return clock;
            },
          },
        });
      return { world, did, sent, restore };
    };

    it("closes it again right after the rebuild, and says that visitors may get in until then", async () => {
      const { world, did, restore } = await closedWorld();
      await restore();
      expect(world.handler.requests[0]?.details).toContain(
        "The app is closed for maintenance, and this snapshot may be from before it closed",
      );
      expect(did.slice(0, 2)).toEqual(["close", "stop app mailer"]);
    });

    it("puts the approved page there, whatever became of its file since", async () => {
      const { world, sent, restore } = await closedWorld({
        page: "<h1>Back at 10</h1>",
        later: "",
      });
      await restore();
      const page = sha256Hex("<h1>Back at 10</h1>");
      expect(world.handler.requests[0]?.details).toContain(
        `opscrew/maintenance.html (SHA-256 ${page})`,
      );
      expect(sent).toEqual([page]);
    });

    it("closes it with OpsCrew's page when the user's own can't be used, and says so before", async () => {
      const { world, did, sent, restore } = await closedWorld({ page: " \n" });
      await restore();
      const details = world.handler.requests[0]?.details ?? "";
      expect(details).toContain("opscrew/maintenance.html is empty");
      expect(details).toContain(`OpsCrew's page (SHA-256 ${sha256Hex(CLOSED_PAGE_HTML)})`);
      expect(details).not.toContain("Nothing was changed");
      expect(sent).toEqual([sha256Hex(CLOSED_PAGE_HTML)]);
      expect(did.slice(0, 2)).toEqual(["close", "stop app mailer"]);
    });

    it("says that a provision is needed when the image's programs don't know a closed app", async () => {
      const { world, restore } = await closedWorld({ old: true });
      await restore();
      expect(world.deps.reporter.text()).toMatch(/can't keep an app closed.*opscrew provision/s);
      const now = await closedWorld();
      await now.restore();
      expect(now.world.deps.reporter.text()).not.toContain("can't keep an app closed");
    });

    it("says how to close it when that fails", async () => {
      const { did, restore } = await closedWorld({ fails: true });
      const error = await failure(restore());
      expect(error.message).toContain("may be open");
      expect(error.hint).toContain("opscrew maintenance on");
      expect(did).not.toContain("health");
    });

    it("says so when it can't tell whether the app is closed", async () => {
      const { world, did, restore } = await closedWorld({ unread: true });
      await restore();
      expect(world.handler.requests[0]?.details).toContain(
        "OpsCrew can't tell now whether the app is closed for maintenance",
      );
      expect(did).not.toContain("close");
    });
  });

  it("needs the provider's token, as taking one does", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const error = await failure(
      restoreServerSnapshot(world.deps, "770011", { services: services(world, undefined) }),
    );
    expect(error.code).toBe("CREDENTIALS_MISSING");
    expect(error.message).toContain("HCLOUD_TOKEN");
    expect(world.handler.requests).toEqual([]);
  });

  it("rebuilds nothing unless the server's name is typed", async () => {
    const world = await keyedWorld(stagingPlan([]), {
      answer: () => ({ approved: true, confirmation: "shop" }),
    });
    const provider = fakeServerApi();
    const error = await failure(
      restoreServerSnapshot(world.deps, "770011", { services: services(world, provider.api) }),
    );
    expect(error.code).toBe("APPROVAL_REFUSED");
    const hash = world.handler.requests[0]?.planHash;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(error.hint).toContain(
      `type shop-staging (in a script: --confirm shop-staging --approve ${hash}).`,
    );
    expect(provider.events).toEqual([]);
  });

  it("refuses an unknown id and one that is no provider's", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi();
    const unknown = await failure(
      restoreServerSnapshot(world.deps, "999", { services: services(world, provider.api) }),
    );
    expect(unknown.code).toBe("PHASE_PRECONDITION");
    expect(unknown.message).toContain("has no whole-server snapshot 999");
    const data = await failure(
      restoreServerSnapshot(world.deps, "20261106T190000Z", {
        services: services(world, provider.api),
      }),
    );
    expect(data.code).toBe("INVALID_INPUT");
    expect(provider.events).toEqual([]);
  });

  it("passes on a failed rebuild, audited", async () => {
    const world = await keyedWorld(stagingPlan([]));
    const provider = fakeServerApi({
      fail: { rebuild: new OpsCrewError("PROVIDER_ERROR", "Hetzner action 77 failed") },
    });
    const error = await failure(
      restoreServerSnapshot(world.deps, "770011", { services: services(world, provider.api) }),
    );
    expect(error.message).toBe("Hetzner action 77 failed");
    expect(world.deps.audit.entries.map((entry) => entry.action)).toContain("rebuild failed");
  });

  it("fails plainly when the app does not answer within 5 minutes", async () => {
    const world = await keyedWorld(stagingPlan([]));
    world.deps.fetch = health([502]).fetch;
    let now = 0;
    const error = await failure(
      restoreServerSnapshot(world.deps, "770011", {
        services: services(world, fakeServerApi().api, {
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
        }),
      }),
    );
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toContain("but the app did not answer within 5 minutes");
    expect(error.message).toContain("answered with HTTP 502");
    expect(error.hint).toContain("`opscrew logs`");
    expect(`${error.message} ${error.hint}`).not.toContain(SERVER_IPV4);
  });

  it("doesn't take Cloudflare Access's login page for the app's answer (#756)", async () => {
    const world = await keyedWorld(stagingPlan([]));
    world.deps.fetch = async () =>
      new Response(null, {
        status: 302,
        headers: {
          location: "https://acme.cloudflareaccess.com/cdn-cgi/access/login/shop.example.com",
        },
      });
    const restored = await restoreServerSnapshot(world.deps, "770011", {
      services: services(world, fakeServerApi().api),
    });
    expect(restored.checked).toBe(false);
    const shown = everythingShown(world);
    expect(shown).toContain("the app itself couldn't be asked from outside");
    expect(shown).not.toContain("and the app answers");
  });

  it("waits as long as deploy.healthTimeoutSeconds, and says so (#617)", async () => {
    const base = testPlan({ deployed: true });
    const slow = { ...base, deploy: { ...base.deploy, healthTimeoutSeconds: 600 } };
    const world = await keyedWorld(stagingPlan([], { base: slow }));
    world.deps.fetch = health([502]).fetch;
    let now = 0;
    const error = await failure(
      restoreServerSnapshot(world.deps, "770011", {
        services: services(world, fakeServerApi().api, {
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
        }),
      }),
    );
    expect(now).toBeGreaterThanOrEqual(9 * 60_000);
    expect(world.deps.reporter.text()).toContain(
      "Checking that the app answers (up to 10 minutes)",
    );
    expect(error.message).toContain("but the app did not answer within 10 minutes");
  });

  it("names no protection on DigitalOcean, which has none", async () => {
    const world = await keyedWorld(
      stagingPlan([], { base: testPlan({ deployed: true, provider: "digitalocean" }) }),
    );
    world.deps.fetch = health([200]).fetch;
    await restoreServerSnapshot(world.deps, "770011", {
      services: services(world, fakeServerApi().api),
    });
    expect(world.handler.requests[0]?.details).not.toContain("protection");
    expect(world.handler.requests[0]?.title).toContain("Droplet shop-staging");
  });

  it("reaches appHealth and surfaces retired-volume warnings when Scaleway reconciles a lost poweron or failed cleanup", async () => {
    const scwEnv = {
      SCW_ACCESS_KEY: fakeToken("SCW{{upper:17}}", "agent-restore"),
      SCW_SECRET_KEY: fakeToken(
        "{{hex:8}}-{{hex:4}}-4{{hex:3}}-8{{hex:3}}-{{hex:12}}",
        "agent-restore-secret",
      ),
      SCW_DEFAULT_PROJECT_ID: fakeToken(
        "{{hex:8}}-{{hex:4}}-4{{hex:3}}-8{{hex:3}}-{{hex:12}}",
        "agent-restore-project",
      ),
    };
    const jsonResp = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    const runScalewayRestore = async (
      mode: "poweron-lost-confirmed-running" | "delete-old-root-fails",
    ) => {
      let serverState = "running";
      let attachedRootId = "vol-old";
      const deletedVolumes: string[] = [];
      const fetchStub: FetchLike = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/servers") {
          return jsonResp({
            servers: [
              {
                id: "srv-1",
                name: "shop-staging",
                state: serverState,
                zone: "fr-par-1",
                tags: ["opscrew-app:shop-staging"],
              },
            ],
            total_count: 1,
          });
        }
        if (method === "GET" && /^\/instance\/v1\/zones\/[^/]+\/servers$/.test(url.pathname)) {
          return jsonResp({ servers: [], total_count: 0 });
        }
        if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/snapshots") {
          return jsonResp({
            snapshots: [
              {
                id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
                name: "opscrew-shop-staging",
                state: "available",
                size: 20_000_000_000,
                creation_date: "2026-11-05T08:00:00Z",
                tags: ["managed-by:opscrew", "opscrew-server:fr-par-1/srv-1"],
              },
            ],
            total_count: 1,
          });
        }
        if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1") {
          return jsonResp({
            server: {
              id: "srv-1",
              name: "shop-staging",
              state: serverState,
              zone: "fr-par-1",
              volumes: {
                "0": {
                  id: attachedRootId,
                  volume_type: "l_ssd",
                  size: 20_000_000_000,
                  state: "available",
                },
              },
            },
          });
        }
        if (
          method === "GET" &&
          url.pathname ===
            "/instance/v1/zones/fr-par-1/snapshots/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        ) {
          return jsonResp({
            snapshot: {
              id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
              name: "opscrew-shop-staging",
              state: "available",
            },
          });
        }
        if (method === "POST" && url.pathname === "/instance/v1/zones/fr-par-1/volumes") {
          return jsonResp({
            volume: {
              id: "vol-new",
              volume_type: "l_ssd",
              size: 20_000_000_000,
              state: "available",
            },
          });
        }
        if (method === "GET" && url.pathname === "/instance/v1/zones/fr-par-1/volumes/vol-new") {
          return jsonResp({
            volume: {
              id: "vol-new",
              volume_type: "l_ssd",
              size: 20_000_000_000,
              state: "available",
            },
          });
        }
        if (
          method === "POST" &&
          url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1/action"
        ) {
          const action = (JSON.parse(String(init?.body)) as { action: string }).action;
          if (action === "poweroff") {
            serverState = "stopped";
            return jsonResp({ task: { id: "t-off" } });
          }
          if (action === "poweron") {
            serverState = "running";
            if (mode === "poweron-lost-confirmed-running") {
              throw new TypeError("connection reset after poweron accepted");
            }
            return jsonResp({ task: { id: "t-on" } });
          }
        }
        if (method === "PATCH" && url.pathname === "/instance/v1/zones/fr-par-1/servers/srv-1") {
          attachedRootId = "vol-new";
          return jsonResp({ server: { id: "srv-1", name: "shop-staging", state: serverState } });
        }
        if (method === "DELETE" && url.pathname === "/instance/v1/zones/fr-par-1/volumes/vol-old") {
          if (mode === "delete-old-root-fails") {
            return jsonResp({ message: "volume still busy" }, 409);
          }
          deletedVolumes.push("vol-old");
          return new Response(null, { status: 204 });
        }
        throw new Error(`Unexpected Scaleway call: ${method} ${url.pathname}`);
      };

      const world = await keyedWorld(
        stagingPlan([], { base: testPlan({ deployed: true, provider: "scaleway" }) }),
      );
      const app = health([503, 200]);
      world.deps.fetch = app.fetch;
      const scwApi = cloudProvider("scaleway").connector({ env: scwEnv, fetch: fetchStub }).servers;
      const restored = await restoreServerSnapshot(
        world.deps,
        "fr-par-1/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        {
          services: services(world, scwApi),
        },
      );
      return { restored, app, world, deletedVolumes, attachedRootId };
    };

    const lostPoweron = await runScalewayRestore("poweron-lost-confirmed-running");
    expect(lostPoweron.restored).toMatchObject({
      id: "fr-par-1/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      checked: true,
      server: { provider: "scaleway", id: "fr-par-1/srv-1", name: "shop-staging" },
    });
    expect(lostPoweron.restored.warnings).toBeUndefined();
    expect(lostPoweron.attachedRootId).toBe("vol-new");
    expect(lostPoweron.deletedVolumes).toEqual(["vol-old"]);
    expect(lostPoweron.app.urls).toEqual([
      `http://${SERVER_IPV4}/api/health`,
      `http://${SERVER_IPV4}/api/health`,
    ]);

    const cleanupWarn = await runScalewayRestore("delete-old-root-fails");
    expect(cleanupWarn.restored.checked).toBe(true);
    expect(cleanupWarn.restored.warnings).toHaveLength(1);
    expect(cleanupWarn.restored.warnings?.[0]).toContain("fr-par-1/vol-old");
    expect(cleanupWarn.app.urls).toEqual([
      `http://${SERVER_IPV4}/api/health`,
      `http://${SERVER_IPV4}/api/health`,
    ]);
    expect(cleanupWarn.world.deps.reporter.text()).toContain("fr-par-1/vol-old");
    expect(cleanupWarn.world.deps.audit.entries).toContainEqual(
      expect.objectContaining({
        action: "rebuild warning",
        detail: expect.stringContaining("fr-par-1/vol-old"),
      }),
    );
  });
});

describe("opscrew restore --server beside apps from other repositories (FR-3012)", () => {
  /**
   * The world of `plan` with the app's server holding `records` (or failing to be inspected), at
   * a provider as `api` sets it up.
   */
  async function sharedWorld(
    look: { records?: AppRecord[]; fails?: Error } = {},
    o: { plan?: DeployPlan; api?: Parameters<typeof fakeServerApi>[0] } = {},
  ) {
    const world = await keyedWorld(o.plan ?? stagingPlan([]));
    const { records = [], ...how } = look;
    const server = await firstAppLook(world.deps.paths, records, how);
    const provider = fakeServerApi(o.api);
    world.deps.fetch = health([200]).fetch;
    const restore = (o: { skipOtherAppsCheck?: boolean } = {}) =>
      restoreServerSnapshot(world.deps, "770011", {
        ...o,
        services: services(world, provider.api, { otherApps: server }),
      });
    return { world, server, provider, restore };
  }

  it("refuses while another app runs on the server, before any change", async () => {
    const t = await sharedWorld({ records: [secondAppRecord()] });
    const error = await failure(t.restore());
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toBe(
      'The server also runs "inventory" (from github.com/example/inventory), and restoring the whole server would break it. Nothing was changed.',
    );
    expect(error.hint).toContain("then run `opscrew restore --server 770011` again.");
    expect(t.provider.events).toEqual([]);
    expect(t.world.handler.requests).toEqual([]);
    expect(everythingShown(t.world)).not.toContain(SERVER_IPV4);
  });

  it("looks at the app's server by whatever name it has at the provider now", async () => {
    const t = await sharedWorld(
      { records: [secondAppRecord()] },
      { api: { appName: "shop-staging-renamed" } },
    );
    const error = await failure(t.restore());
    expect(error.message).toContain("and restoring the whole server would break it");
    expect(t.provider.events).toEqual([]);
  });

  it("doesn't look before restoring an extra server, which holds no other app", async () => {
    const t = await sharedWorld(
      { records: [secondAppRecord()] },
      { plan: splitStagingPlan(), api: { listedId: "43" } },
    );
    await t.restore().catch(() => undefined);
    expect(t.server.inspections).toEqual([]);
    expect(t.provider.events).toEqual(["rebuild 43 770011"]);
  });

  it("rebuilds as before without one", async () => {
    const t = await sharedWorld();
    await t.restore();
    expect(t.server.inspections).toHaveLength(1);
    expect(t.provider.events).toEqual(["rebuild 42 770011"]);
  });

  it("stops when the server can't be reached, unless --skip-other-apps-check", async () => {
    const down = await sharedWorld({ fails: new Error(`ssh: connect to host ${SERVER_IPV4}`) });
    const error = await failure(down.restore());
    expect(error.message).toContain("OpsCrew couldn't look at the server for other apps");
    expect(down.provider.events).toEqual([]);
    expect(everythingShown(down.world)).not.toContain(SERVER_IPV4);

    const skipped = await sharedWorld({ fails: new Error("unreachable") });
    await skipped.restore({ skipOtherAppsCheck: true });
    expect(skipped.provider.events).toEqual(["rebuild 42 770011"]);
    expect(skipped.world.deps.reporter.text()).toContain("going on as you asked");
  });
});

describe("--server refused for a second app (FR-3011)", () => {
  it("names the first app, whose server it is, and the data snapshot instead", async () => {
    const own = ownPlan({ deployed: true });
    const plan = stagingPlan([], {
      base: {
        ...own,
        services: [],
        target: { ...own.target, shares: { app: "shop", provider: "hetzner" } },
      } as DeployPlan,
    });
    const world = await keyedWorld(plan);
    const provider = fakeServerApi();
    for (const [run, command] of [
      [
        () => takeServerSnapshot(world.deps, { services: services(world, provider.api) }),
        "opscrew snapshot --server",
      ],
      [
        () =>
          restoreServerSnapshot(world.deps, "770011", { services: services(world, provider.api) }),
        "opscrew restore --server",
      ],
    ] as const) {
      const error = await failure(run());
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toBe(
        `This app shares the server OpsCrew created for "shop", and \`${command}\` works on that whole server, which is "shop"'s. Nothing was changed.`,
      );
      expect(error.hint).toContain("`opscrew snapshot` takes a snapshot of this app's data");
    }
    expect(provider.events).toEqual([]);
  });
});

describe("opscrew restore --server of a database's primary or standby (057, plan 22.)", () => {
  const STANDBY_IPV4 = "203.0.113.31";

  /**
   * The split staging plan, `db`'s primary on `primary` and its standby on `standby` (with the
   * server `standby` on the network when it is used), recorded as streaming; `cache` on `data`
   * when `db` is not there.
   */
  function replicaPlan(primary: "data" | "app", standby: "data" | "standby"): DeployPlan {
    const onData = primary === "data" || standby === "data";
    const split = splitStagingPlan();
    const { network: _network, ...rest } = split;
    const { plan } = networked({
      ...rest,
      servers: [
        ...(split.servers ?? []),
        ...(standby === "data"
          ? []
          : [
              {
                name: "standby",
                target: {
                  provider: "hetzner" as const,
                  mode: "vps-compose" as const,
                  location: "nbg1",
                  serverType: "cx23",
                  backups: false,
                },
              },
            ]),
      ],
      services: split.services.map((s) => {
        if (s.name === "cache") return onData ? s : { ...s, server: "data" };
        if (s.name !== "db") return s;
        const { server: _server, ...db } = s;
        return {
          ...db,
          ...(primary === "app" ? {} : { server: primary }),
          replica: { server: standby },
        };
      }),
    });
    const db = plan.services.find((s) => s.name === "db");
    return DeployPlanSchema.parse({
      ...plan,
      deployment: {
        ...plan.deployment,
        lastApplyAt: "2026-11-01T08:00:00.000Z",
        placement: { db: primary, cache: onData ? "app" : "data" },
        replicas: { db: { server: standby, major: Number.parseInt(db?.version ?? "", 10) } },
      },
    });
  }

  /** The world of `plan`, its database's two servers faked as the replica's commands see them. */
  async function replicaWorldOf(
    plan: DeployPlan,
    primaryHost: string,
    standbyHost: string,
    standbyName: string,
  ) {
    const world = await keyedWorld(plan);
    world.deps.fetch = health([200]).fetch;
    await updateServerAddresses(world.deps.paths, (current) => ({
      ...current,
      servers: { ...current.servers, standby: { ipv4: STANDBY_IPV4 } },
    }));
    const log: string[] = [];
    const primary = new FakeDatabaseServer(primaryHost);
    const standby = new FakeDatabaseServer(standbyHost);
    teach(standby, "standby", log);
    // The primary's readings name the standby's server and slot.
    teach(primary, "primary", log).peer = { server: standbyName, slot: `opscrew_${standbyName}` };
    primary.ready = true;
    primary.running.add("db");
    // The restore cut the standby off: its slot is kept, unused.
    primary.slot = { active: false, walStatus: "reserved" };
    standby.primary = primary;
    standby.copied = true;
    const byHost = new Map([
      [primaryHost, primary],
      [standbyHost, standby],
    ]);
    const remote = (host: string) => {
      const server = byHost.get(host);
      if (server === undefined) throw new Error(`no fake database server at ${host}`);
      return server;
    };
    // A clock that moves only when the waits sleep.
    let clock = 0;
    const waits = {
      remote,
      sleep: async (ms: number) => {
        clock += ms;
      },
      now: () => clock,
    };
    return { world, log, primary, standby, waits };
  }

  for (const [which, primary, standby, primaryHost, standbyHost] of [
    ["the primary's", "data", "standby", DATA_IPV4, STANDBY_IPV4],
    ["the standby's", "app", "data", SERVER_IPV4, DATA_IPV4],
  ] as const) {
    it(`copies the standby again after a restore of ${which} server, in the same plan`, async () => {
      const t = await replicaWorldOf(
        replicaPlan(primary, standby),
        primaryHost,
        standbyHost,
        standby,
      );
      const provider = fakeServerApi({ listedId: "43" });
      await restoreServerSnapshot(t.world.deps, "770011", {
        services: services(t.world, provider.api, t.waits),
      });

      expect(provider.events).toEqual(["rebuild 43 770011"]);
      expect(t.world.handler.requests).toHaveLength(1);
      const details = t.world.handler.requests[0]?.details ?? "";
      expect(details).toContain(
        "Then OpsCrew copies the standby of db again (`opscrew db replica rebuild`), since the restore replaced a data folder that replication can't follow:",
      );
      expect(details).toContain(`find "$PGDATA" -mindepth 1 -delete`);
      expect(details).toContain("pg_basebackup");
      expect(t.log).toEqual(["standby: clear"]);
      expect(t.standby.calls.some((c) => c.command.includes("pg_basebackup"))).toBe(true);
      const actions = t.world.deps.audit.entries.map((entry) => entry.action);
      expect(actions.indexOf("server rebuilt")).toBeLessThan(
        actions.indexOf("delete the data of db's standby for its rebuild"),
      );
      expect(actions).toContain("record the rebuilt standby of db");
      const written = await readArtifact("plan", t.world.deps.paths.files.plan);
      expect(written.deployment.replicas?.db?.server).toBe(standby);
      expect(written.deployment.replicas?.db?.fencedAt).toBeUndefined();
    });
  }

  it("copies no standby after a restore of a server without one", async () => {
    const t = await replicaWorldOf(
      replicaPlan("app", "standby"),
      SERVER_IPV4,
      STANDBY_IPV4,
      "standby",
    );
    const provider = fakeServerApi({ listedId: "43" });
    await restoreServerSnapshot(t.world.deps, "770011", {
      services: services(t.world, provider.api, t.waits),
    });
    expect(t.world.handler.requests[0]?.details).not.toContain("copies the standby");
    expect(t.log).toEqual([]);
  });
});
