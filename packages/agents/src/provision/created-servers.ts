/**
 * What provisioning prepares for the servers an app's pool creates (feature 100, T10020; ADR 0042,
 * amendment of 2026-12-23, points 9 and 10): the first-boot file each of them starts with, and their
 * places as peers of the app's servers, once `app` has made their keys.
 */
import { createdServerSetup, type DesiredPool } from "@opscrew/connector-ssh-host";
import type { PhaseName } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { renderCreatedServerBoot } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, networkInterface, poolServers } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  KEEPALIVE_SECONDS,
  serverNetworkInputs,
  servesCopies,
  wireGuardEndpoint,
} from "../network";
import type { HostPlanOutcome } from "../shared";
import { applyNetworkPlans, type NetworkServer } from "./network";

/** What the created servers' first-boot file needs besides the plan. */
export interface CreatedServerInputs {
  /** The public half of the key `app` reaches its copies with. */
  copyPublicKey: string;
  /** The public address of each of the app's servers, by name (`publicEndpoints`). */
  endpoints: Readonly<Record<string, string>>;
  /** Public keys of theirs that are given up (`opscrew rotate network`). */
  retiredKeys?: readonly string[] | undefined;
}

/**
 * The app's servers a created server has a tunnel to: `app`, and each one with a service its copy
 * uses, a database's standby among them. None of them hosts a dashboard for it.
 */
export function createdServerPeers(plan: DeployPlan): string[] {
  return (plan.network?.members ?? [])
    .map((member) => member.name)
    .filter(
      (name) =>
        name === APP_SERVER || servesCopies(serverNetworkInputs(plan, name, false).published),
    );
}

/**
 * The servers the plan's pool may create, with the first-boot file they start with; undefined
 * without a pool.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the app has no private network yet, or when this
 * computer doesn't know the public address of a server they have a tunnel to.
 */
export function createdServersOf(
  plan: DeployPlan,
  inputs: CreatedServerInputs,
): DesiredPool["created"] | undefined {
  if (plan.scaling?.pool === undefined) return undefined;
  const { network } = plan;
  const app = network?.members.find((member) => member.name === APP_SERVER);
  if (network === undefined || app === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${plan.app.name} has no private network in opscrew/plan.yaml, and its servers on demand reach it only there. Nothing was changed.`,
      { hint: "Run `opscrew design`, which adds it, then run the command again." },
    );
  }
  const peers = createdServerPeers(plan).flatMap((name) => {
    const member = network.members.find((m) => m.name === name);
    if (member === undefined) return [];
    const host = inputs.endpoints[name];
    if (host === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew does not know a public address of server ${name}, and a server on demand opens its connection there. Nothing was changed.`,
        {
          hint: "Run the command on the computer that ran `opscrew provision` (it keeps the servers' addresses in .opscrew/server.json).",
        },
      );
    }
    return [
      {
        name,
        publicKey: member.publicKey,
        endpoint: wireGuardEndpoint(host, member.port),
        allowedIp: `${member.address}/32`,
        keepalive: KEEPALIVE_SECONDS,
      },
    ];
  });
  const name = networkInterface(app);
  return {
    interface: name,
    firstBoot: renderCreatedServerBoot(
      createdServerSetup({
        app: plan.app.name,
        copyPublicKey: inputs.copyPublicKey,
        interface: name,
        prefix: Number((network.range ?? "10.200.0.0/24").split("/")[1]),
        appAddress: app.address,
        peers,
      }),
    ),
    servers: poolServers(plan).map(({ name, address, runs }) => ({ name, address, service: runs })),
    ...(inputs.retiredKeys === undefined ? {} : { retiredKeys: [...inputs.retiredKeys] }),
  };
}

/** `plan` with the public keys `app` made for the pool's servers; the same plan when it has them. */
export function withSlotKeys(plan: DeployPlan, keys: Readonly<Record<string, string>>): DeployPlan {
  const pool = plan.scaling?.pool;
  if (pool === undefined) return plan;
  let changed = false;
  const slots = pool.slots.map((slot) => {
    const publicKey = keys[slot.name];
    if (publicKey === undefined || publicKey === slot.publicKey) return slot;
    changed = true;
    return { ...slot, publicKey };
  });
  return changed ? { ...plan, scaling: { ...plan.scaling, pool: { ...pool, slots } } } : plan;
}

/** `plan` without the pool's servers' keys: those that have them are off the app's network for good. */
export function withoutSlotKeys(plan: DeployPlan): DeployPlan {
  const pool = plan.scaling?.pool;
  if (pool === undefined) return plan;
  const slots = pool.slots.map(({ publicKey: _given, ...slot }) => slot);
  return { ...plan, scaling: { ...plan.scaling, pool: { ...pool, slots } } };
}

/**
 * Stops unless `app` has a private network key for every server the pool may create.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export function requireCreatedServerKeys(
  plan: DeployPlan,
  keys: Readonly<Record<string, string>>,
  command: string,
): void {
  const without = poolServers(plan)
    .map((server) => server.name)
    .filter((name) => keys[name] === undefined);
  if (without.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app's server has no private network key for ${listText(without)}, so no server on demand can join.`,
      { hint: `Run \`${command}\` again, which makes the keys.` },
    );
  }
}

/** How {@link linkCreatedServers} saves the keys and reaches the app's servers. */
export interface CreatedServersLink {
  /** Saves the plan with the servers' public keys, by server name. */
  save: (keys: Readonly<Record<string, string>>) => Promise<void>;
  /** One of the app's servers, as its network host plan reaches it. */
  server: (plan: DeployPlan, name: string) => Promise<NetworkServer>;
}

/**
 * Records the public keys `app` made for the pool's servers and has the app's servers take them as
 * peers, each through its own network host plan. Nothing is left to do when the plan has these keys
 * already: the network's own step ran before. A server made before its peers know it could reach
 * nothing, so this comes before the controller that asks for one.
 * @throws OpsCrewError `PHASE_PRECONDITION` when `app` has no key for one of them.
 */
export async function linkCreatedServers(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    keys: Readonly<Record<string, string>>;
    link: CreatedServersLink;
    command: string;
    phase: PhaseName;
  },
): Promise<HostPlanOutcome[]> {
  const { plan, keys, link, command, phase } = input;
  requireCreatedServerKeys(plan, keys, command);
  const linked = withSlotKeys(plan, keys);
  if (linked === plan) return [];
  await link.save(keys);
  deps.reporter.info(
    `The app's server made the private network keys of its servers on demand (${listText(poolServers(linked).map((server) => server.name))}). The app's own servers now learn them, before any of them is created.`,
  );
  const servers: NetworkServer[] = [];
  for (const name of createdServerPeers(linked)) servers.push(await link.server(linked, name));
  const outcomes = await applyNetworkPlans(deps, { plan: linked, servers, command, phase });
  return [...outcomes.values()];
}
