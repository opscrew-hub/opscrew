import type { AppServer, ServerSnapshot, ServerSnapshotApi } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { CloudProvider, DeployPlan } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { createdPlan } from "../design/created";
import { recordOwnServer } from "../shared";
import { firstAppLook, noOtherApps, OWN_IPV4, ownPlan } from "../testing";
import { type SnapshotWorld, snapshotWorld, stagingPlan } from "./__fixtures__/world";
import { deleteSnapshot } from "./delete";
import { restoreServerSnapshot, type ServerSnapshotServices, takeServerSnapshot } from "./server";

/** The first provider whose servers are set up by host plans, as the registry lists it. */
const creator = (() => {
  const found = CLOUD_PROVIDERS.find(
    ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
  );
  if (found === undefined) throw new Error("no provider sets its servers up by host plans");
  return found;
})();
const CREATOR = creator.id as CloudProvider;
const VM_ID = creator.samples.server.id;
/** The id the creator's connector gives a snapshot it took. */
const TAKEN_ID = creator.samples.snapshotId;

/** The app's own server in staging, which OpsCrew created at the creator. */
function createdStagingPlan(): DeployPlan {
  return stagingPlan([], {
    base: createdPlan(
      { ...ownPlan({ deployed: true, proxied: false }), services: [] },
      { provider: CREATOR, serverType: creator.samples.serverType },
    ),
  });
}

/** The world of {@link createdStagingPlan}, with the login the hand-off recorded. */
async function createdWorld(): Promise<SnapshotWorld> {
  const world = await snapshotWorld(createdStagingPlan());
  await recordOwnServer(world.deps.paths, {
    host: OWN_IPV4,
    port: 22,
    user: "alice",
    agent: true,
    reachable: true,
  });
  // The deploy key for the look at the server for apps from other repositories before a restore.
  await firstAppLook(world.deps.paths);
  return world;
}

/** The error `promise` rejects with. */
async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof OpsCrewError)) throw new Error(`expected an OpsCrewError, got ${error}`);
  return error;
}

/**
 * The creator's connector as a fake: the app's VM `shop-staging`, every call recorded in `events`;
 * `noSnapshots` answers a snapshot as a storage without snapshots does, before any is requested;
 * `snapshots` are those it already holds.
 */
function fakeCreator(o: { noSnapshots?: boolean; snapshots?: ServerSnapshot[] } = {}) {
  const events: string[] = [];
  const snapshots: ServerSnapshot[] = [...(o.snapshots ?? [])];
  const servers: AppServer[] = [{ id: VM_ID, name: "shop-staging", status: "running" }];
  const api: ServerSnapshotApi = {
    findAppServers: async () => servers,
    snapshotServer: async (serverId) => {
      if (o.noSnapshots === true) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `Storage "local-lvm" (lvm) of VM ${serverId} does not support VM snapshots.`,
          { hint: "Use a storage with snapshots, or OpsCrew's encrypted off-server snapshots." },
        );
      }
      events.push(`snapshot ${serverId}`);
      snapshots.push({ id: TAKEN_ID, createdAt: "2026-12-08T12:00:00Z" });
      return { snapshotId: TAKEN_ID };
    },
    listSnapshots: async (serverId) => (serverId === VM_ID ? snapshots : []),
    deleteSnapshot: async (id) => {
      events.push(`delete ${id}`);
      snapshots.splice(
        snapshots.findIndex((snapshot) => snapshot.id === id),
        1,
      );
    },
    rebuild: async (serverId, id) => {
      events.push(`rebuild ${serverId} ${id}`);
    },
    powerOff: async (serverId) => {
      events.push(`powerOff ${serverId}`);
    },
    powerOn: async (serverId) => {
      events.push(`powerOn ${serverId}`);
    },
  };
  return { api, events };
}

/** The world's services with `api` as the creator's server API; `asked` records the providers. */
function services(world: SnapshotWorld, api: ServerSnapshotApi, asked: string[]) {
  const result: ServerSnapshotServices = {
    ...world.services,
    github: world.services.github as ServerSnapshotServices["github"],
    serverSnapshots: (provider) => {
      asked.push(provider);
      return provider === CREATOR ? api : undefined;
    },
    catalog: () => {
      throw new Error("a server the user owns has no price to read");
    },
    sleep: async () => {},
    otherApps: { inspect: noOtherApps },
  };
  return result;
}

describe("opscrew snapshot --server on an own server OpsCrew created", () => {
  it("snapshots the whole server through the creator's connector, which lives and dies with it", async () => {
    const world = await createdWorld();
    const creatorApi = fakeCreator();
    const asked: string[] = [];
    const taken = await takeServerSnapshot(world.deps, {
      services: services(world, creatorApi.api, asked),
    });

    expect(taken).toEqual({
      id: TAKEN_ID,
      where: `at ${creator.displayName} (${creator.serverNoun} shop-staging)`,
      server: { provider: CREATOR, id: VM_ID, name: "shop-staging" },
    });
    expect(new Set(asked)).toEqual(new Set([CREATOR]));
    expect(creatorApi.events).toEqual([`snapshot ${VM_ID}`]);
    // Its memory written to its disk first, over the login of a server the user owns.
    expect(world.servers.app?.commands.at(-1)).toBe("sync");
    const text = world.deps.reporter.text();
    const noun = creator.serverNoun;
    expect(text).toContain(
      `It is kept on the ${noun}'s own storage, so it lives and dies with the ${noun}: deleting the ${noun} deletes it too. OpsCrew's encrypted off-server snapshots (\`opscrew snapshot\`) stay the durable backup.`,
    );
    // A server the user owns has no price, and the VM's snapshot holds every disk it has.
    expect(text).not.toMatch(/costs|price|per GB/);
    expect(text).not.toContain("volumes attached");
    expect(world.deps.audit.entries.map((entry) => entry.action)).toEqual([
      "write data to disk",
      "create snapshot",
      "snapshot ready",
    ]);
    expect(world.deps.audit.entries[1]?.target).toBe(`${CREATOR} server ${VM_ID}`);
    // Deleted with OpsCrew, which reaches it (below), not only in the creator's console.
    expect(text).toContain(`Delete it with \`opscrew snapshot delete ${TAKEN_ID}\``);
  });

  it("stops with the creator's reason on a storage without snapshots, taking none", async () => {
    const world = await createdWorld();
    const creatorApi = fakeCreator({ noSnapshots: true });
    const error = await failure(
      takeServerSnapshot(world.deps, { services: services(world, creatorApi.api, []) }),
    );

    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("does not support VM snapshots");
    expect(error.hint).toContain("OpsCrew's encrypted off-server snapshots");
    expect(creatorApi.events).toEqual([]);
    expect(world.deps.audit.entries.map((entry) => entry.action)).not.toContain("snapshot ready");
  });

  it("with --stop on a storage without snapshots, starts the VM again and says so", async () => {
    const world = await createdWorld();
    const creatorApi = fakeCreator({ noSnapshots: true });
    const error = await failure(
      takeServerSnapshot(world.deps, {
        stop: true,
        services: services(world, creatorApi.api, []),
      }),
    );

    expect(creatorApi.events).toEqual([`powerOff ${VM_ID}`, `powerOn ${VM_ID}`]);
    expect(error.message).toContain("does not support VM snapshots");
    expect(error.message).toContain(`The ${creator.serverNoun} was started again.`);
  });

  it("needs the creator's credentials", async () => {
    const world = await createdWorld();
    const error = await failure(
      takeServerSnapshot(world.deps, {
        services: { ...services(world, fakeCreator().api, []), serverSnapshots: () => undefined },
      }),
    );
    expect(error.code).toBe("CREDENTIALS_MISSING");
  });
});

describe("a created VM's whole-server snapshot, deleted and rolled back destroy-grade", () => {
  const held: ServerSnapshot = { id: TAKEN_ID, createdAt: "2026-12-08T12:00:00Z" };

  it("deletes it at the creator after the id is typed", async () => {
    const world = await createdWorld();
    const creatorApi = fakeCreator({ snapshots: [held] });
    const deleted = await deleteSnapshot(world.deps, TAKEN_ID, {
      services: services(world, creatorApi.api, []),
    });

    expect(deleted.outcome).toBe("deleted");
    expect(world.handler.requests[0]).toMatchObject({
      allowDestroy: true,
      confirmPhrase: TAKEN_ID,
    });
    expect(creatorApi.events).toEqual([`delete ${TAKEN_ID}`]);
  });

  it("rolls the VM back after its name is typed, keeping its id, then checks the app", async () => {
    const world = await createdWorld();
    world.deps.fetch = async () => new Response("ok", { status: 200 });
    const creatorApi = fakeCreator({ snapshots: [held] });
    const restored = await restoreServerSnapshot(world.deps, TAKEN_ID, {
      services: services(world, creatorApi.api, []),
    });

    expect(restored).toMatchObject({
      id: TAKEN_ID,
      server: { provider: CREATOR, id: VM_ID, name: "shop-staging" },
      checked: true,
    });
    const [request] = world.handler.requests;
    expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-staging" });
    expect(request?.planHash).toMatch(/^[0-9a-f]{64}$/);
    // The VM's snapshot holds every disk it has.
    expect(request?.details).toContain(`Every disk of the ${creator.serverNoun} goes back`);
    expect(request?.details).not.toContain("Volumes attached");
    expect(creatorApi.events).toEqual([`rebuild ${VM_ID} ${TAKEN_ID}`]);
  });

  it("never says the creator deletes the snapshots taken after the one it rolls back to", async () => {
    const world = await createdWorld();
    world.deps.fetch = async () => new Response("ok", { status: 200 });
    const newer: ServerSnapshot = {
      id: `${VM_ID}:opscrew-newer`,
      createdAt: "2026-12-09T12:00:00Z",
    };
    const creatorApi = fakeCreator({ snapshots: [held, newer] });
    await restoreServerSnapshot(world.deps, TAKEN_ID, {
      services: services(world, creatorApi.api, []),
    });

    const [request] = world.handler.requests;
    expect(request?.details).toContain(`The snapshot ${TAKEN_ID} of the ${creator.serverNoun}`);
    expect(request?.details).not.toContain("It is not the newest");
    expect(request?.details).not.toContain(newer.id);
    expect(creatorApi.events).toEqual([`rebuild ${VM_ID} ${TAKEN_ID}`]);
  });

  it("rolls nothing back unless the VM's name is typed", async () => {
    const world = await snapshotWorld(createdStagingPlan(), {
      answer: () => ({ approved: true, confirmation: "shop" }),
    });
    await firstAppLook(world.deps.paths);
    const creatorApi = fakeCreator({ snapshots: [held] });
    const error = await failure(
      restoreServerSnapshot(world.deps, TAKEN_ID, {
        services: services(world, creatorApi.api, []),
      }),
    );

    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(creatorApi.events).toEqual([]);
  });
});

describe("opscrew snapshot --server on a server the user ordered, which OpsCrew adopted", () => {
  const adopter = (() => {
    const found = CLOUD_PROVIDERS.find(({ terraform }) => terraform.connectorServerAdoption);
    if (found === undefined) throw new Error("no provider adopts servers");
    return found;
  })();
  const ADOPTER = adopter.id as CloudProvider;
  const ID = adopter.samples.server.id;

  it("finds it by the app's name at its provider and snapshots it there", async () => {
    const world = await snapshotWorld(
      stagingPlan([], {
        base: createdPlan(
          { ...ownPlan({ deployed: true, proxied: false }), services: [] },
          {
            provider: ADOPTER,
            serverType: adopter.samples.serverType,
            location: adopter.samples.location,
          },
        ),
      }),
    );
    await recordOwnServer(world.deps.paths, {
      host: OWN_IPV4,
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
    });
    await firstAppLook(world.deps.paths);
    const events: string[] = [];
    // The provider reports the server its tag names by OpsCrew's name for it, the app's.
    const api: ServerSnapshotApi = {
      findAppServers: async (app) => [{ id: ID, name: app, status: "running" }],
      snapshotServer: async (serverId) => {
        events.push(`snapshot ${serverId}`);
        return { snapshotId: adopter.samples.snapshotId };
      },
      listSnapshots: async () => [
        { id: adopter.samples.snapshotId, createdAt: "2026-12-10T12:00:00Z" },
      ],
      deleteSnapshot: async () => {},
      rebuild: async () => {},
      powerOff: async () => {},
      powerOn: async () => {},
    };
    const asked: string[] = [];
    const taken = await takeServerSnapshot(world.deps, {
      services: {
        ...services(world, api, asked),
        serverSnapshots: (provider) => {
          asked.push(provider);
          return provider === ADOPTER ? api : undefined;
        },
      },
    });
    expect(taken).toMatchObject({
      id: adopter.samples.snapshotId,
      server: { provider: ADOPTER, id: ID, name: "shop-staging" },
    });
    expect(new Set(asked)).toEqual(new Set([ADOPTER]));
    expect(events).toEqual([`snapshot ${ID}`]);
  });
});
