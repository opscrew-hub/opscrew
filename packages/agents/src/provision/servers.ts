/**
 * The app's extra servers in provision (feature 018, ADR 0022): the cloud servers the IaC plan
 * creates and deletes, their addresses on this computer, their readiness and the deploy's reach of
 * them, and where each service runs once a deploy succeeded.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { otherActiveApps } from "@opscrew/connector-ssh-host";
import type { ApprovalRecord, ApprovalRequest, IacEngine, PhaseName } from "@opscrew/contracts";
import { listText, OpsCrewError, orText, readTextIfExists, tfstateFile } from "@opscrew/core";
import { sharedResources } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  linuxGsmOf,
  serverOfService,
} from "@opscrew/plan-schema";
import { z } from "zod";
import type { CheckKey } from "../check/key";
import type { PhaseDeps } from "../context";
import { designMove } from "../design/moves";
import { removeStorageServerRecord } from "../design/storage-server";
import { PROTECTED_PROVIDERS } from "../destroy/checks";
import { deletionSession, LIFT_PROTECTION_TITLE, liftProtection } from "../destroy/deletion";
import { providerProfile, VPS_PROVIDERS } from "../providers";
import {
  continuesHint,
  extraLostWay,
  type HostPlanOutcome,
  hasDeployment,
  networkReach,
  readServerAddresses,
  readyNewServer,
  type ServerAddress,
  serverWords,
  updateServerAddresses,
} from "../shared";
import { inspectOwnHost } from "../shared/own-server";
import { networkSshPort } from "../shared/server-address";
import type { ServerAddresses } from "../shared/server-record";
import {
  appServers,
  cloudServerName,
  extraCloudServers,
  extraServers,
  hasExtraServers,
  loginShell,
} from "../shared/servers";
import { networkServer } from "../vpn/servers";
import { applyNetworkPlans, type NetworkServer, networkInPlace } from "./network";
import {
  addExtraServerCheckKey,
  applyExtraOwnHostPlan,
  type ExtraOwnServerRun,
  type OwnServerRun,
  removeExtraOwnServer,
} from "./own";
import { follows } from "./plan-steps";
import type { ServerReach } from "./secrets";
import type { LaterPlan, ProvisionServices, SavedPlan } from "./types";

/** The root module's `extra_servers` output: each extra cloud server's addresses, by name. */
const ExtraServersOutputSchema = z.record(
  z.string(),
  z.looseObject({ ipv4: z.ipv4(), ipv6: z.union([z.ipv6(), z.literal("")]).optional() }),
);

/**
 * The addresses of the extra cloud servers in the state, by name, from the root module's
 * `extra_servers` output; none when it has none or it is not valid.
 */
export function extraServerOutputs(
  outputs: Record<string, unknown>,
): Record<string, ServerAddress> {
  const parsed = ExtraServersOutputSchema.safeParse(outputs.extra_servers);
  if (!parsed.success) return {};
  return Object.fromEntries(
    Object.entries(parsed.data).map(([name, { ipv4, ipv6 }]) => [
      name,
      { ipv4, ...(ipv6 ? { ipv6 } : {}) },
    ]),
  );
}

/**
 * Records the extra cloud servers' addresses from the outputs after an apply in this computer's
 * server record (`servers`), which keeps the addresses of the extra servers the user owns as design
 * wrote them: a server the state no longer has is forgotten. Nothing is written for a plan that has
 * and had no extra server.
 */
export async function recordExtraServers(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "servers">,
  outputs: Record<string, unknown>,
): Promise<void> {
  const created = extraServerOutputs(outputs);
  const record = await readServerAddresses(deps.paths);
  const kept = new Set((plan.servers ?? []).map((s) => s.name));
  if (!hasExtraServers(plan) && record.servers === undefined && record.lostServers === undefined) {
    return;
  }
  await updateServerAddresses(deps.paths, ({ servers: current, lostServers, ...others }) => {
    // One given up stays so while the state still has something of it.
    const lost = (lostServers ?? []).filter((name) => name in created && !kept.has(name));
    const rest = { ...others, ...(lost.length > 0 ? { lostServers: lost } : {}) };
    const own = new Set(Object.keys(rest.ownServers ?? {}));
    const servers = {
      ...Object.fromEntries(Object.entries(current ?? {}).filter(([name]) => own.has(name))),
      ...Object.fromEntries(Object.entries(created).filter(([name]) => !lost.includes(name))),
    };
    return Object.keys(servers).length > 0 ? { ...rest, servers } : rest;
  });
  for (const name of [...Object.keys(record.servers ?? {}), ...(record.lostServers ?? [])]) {
    if (!kept.has(name) && !(name in created)) {
      await removeStorageServerRecord(deps.paths, name);
    }
  }
}

/**
 * Waits for each extra cloud server to accept SSH and finish its first boot, and pins its host
 * key, as provision does for the app's server (`readyNewServer`), over the private network once
 * public SSH is closed (`networkReach`). Returns how the deploy reaches each: its address (the
 * private one then) and its known hosts lines there.
 * @throws OpsCrewError `PHASE_PRECONDITION` when a server's address is not on this computer.
 */
export async function readyExtraServers(
  deps: PhaseDeps,
  input: { plan: DeployPlan; keyFile: string; command: string; services: ProvisionServices },
): Promise<ServerReach[]> {
  const addresses = (await readServerAddresses(deps.paths)).servers ?? {};
  const reach: ServerReach[] = [];
  for (const { name, provider } of extraCloudServers(input.plan)) {
    const address = addresses[name];
    if (address === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The address of server ${name} is not in the infrastructure state's outputs.`,
        { hint: `Run \`${input.command}\` again; it plans what is missing.` },
      );
    }
    const network = await networkReach(deps, input.plan, name, address.ipv4, input.services.remote);
    const pinned = await readyNewServer(deps, {
      host: address.ipv4,
      server: `server ${name}`,
      profile: providerProfile(provider),
      keyFile: input.keyFile,
      again: `${continuesHint(input.command)} ${extraLostWay(name)}`,
      services: input.services,
      ...(network !== undefined ? { network } : {}),
    });
    reach.push({ name, host: network?.host ?? address.ipv4, knownHosts: pinned.knownHostsLines });
  }
  return reach;
}

/**
 * The extra cloud servers the state holds (its `extra_servers` output, `outputs`) that the plan no
 * longer lists: the next infrastructure plan deletes them. Without those the user gave up (`lost`,
 * `lost-extra.ts`), of which it deletes only what they left.
 */
export function removedCloudServers(
  plan: Pick<DeployPlan, "app" | "servers">,
  outputs: Record<string, unknown> | undefined,
  lost: readonly string[] = [],
): string[] {
  const kept = new Set([...extraCloudServers(plan).map((server) => server.name), ...lost]);
  return Object.keys(extraServerOutputs(outputs ?? {})).filter((name) => !kept.has(name));
}

/**
 * The root's own resources an extra server at another provider shares (each provider's
 * `extraShared`: its deploy key, and DigitalOcean's app tag), by address, with that provider; they
 * go with the last.
 */
export const SHARED_EXTRA: ReadonlyMap<string, CloudProvider> = new Map(
  VPS_PROVIDERS.flatMap((provider) =>
    sharedResources(provider).map((address) => [address, provider] as const),
  ),
);

/** The extra server whose module holds the resource at `address`: `module.server_<name>.…`. */
export function extraServerOf(address: string): string | undefined {
  return /^module\.server_([a-z][a-z0-9-]*)\./.exec(address)?.[1];
}

/** The storage server whose volume module holds `address`: `module.volume_<name>.…`. */
export function storageVolumeOf(address: string): string | undefined {
  return /^module\.volume_([a-z][a-z0-9-]*)\./.exec(address)?.[1];
}

/** True when `change` is a volume attachment resource rather than the volume itself. */
function isVolumeAttachment(change: { address: string; type?: string }): boolean {
  const type = change.type ?? "";
  return type.includes("attachment") || /\.[^.]*attachment\b/i.test(change.address);
}

/**
 * Storage servers whose volume resource (`module.volume_<server>.*`, excluding attachment-only
 * changes) is deleted or replaced by `changes`, in order, deduplicated.
 */
export function deletedStorageVolumes(
  changes: readonly { address: string; action: string; type?: string }[],
): string[] {
  const seen = new Set<string>();
  const volumes: string[] = [];
  for (const change of changes) {
    if (change.action !== "delete" && change.action !== "replace") continue;
    const server = storageVolumeOf(change.address);
    if (server === undefined || isVolumeAttachment(change) || seen.has(server)) continue;
    seen.add(server);
    volumes.push(server);
  }
  return volumes;
}

/** Typed confirmation name for a storage server's volume: `<app>-<server>-volume`. */
export function storageVolumeName(plan: Pick<DeployPlan, "app">, server: string): string {
  return `${plan.app.name}-${server}-volume`;
}

/**
 * What the deletions of an infrastructure plan remove: the extra servers the plan no longer lists
 * (their modules, their volume modules, and the deploy key and tag an extra server at another
 * provider shares, which go with its last server), any deleted/replaced storage volumes, and
 * whether anything else is deleted or replaced.
 */
function deletions(
  plan: Pick<DeployPlan, "servers">,
  saved: Pick<SavedPlan, "changes">,
): { removed: string[]; volumes: string[]; others: boolean } {
  const kept = new Set((plan.servers ?? []).map((server) => server.name));
  const removed = new Set<string>();
  const volumes = deletedStorageVolumes(saved.changes);
  let shared = false;
  let others = false;
  for (const change of saved.changes) {
    if (change.action !== "delete" && change.action !== "replace") continue;
    const server = extraServerOf(change.address);
    const volServer = storageVolumeOf(change.address);
    if (server !== undefined && !kept.has(server) && change.action === "delete") {
      removed.add(server);
    } else if (volServer !== undefined) {
      if (isVolumeAttachment(change) && kept.has(volServer)) others = true;
    } else if (SHARED_EXTRA.has(change.address) && change.action === "delete") {
      shared = true;
    } else {
      others = true;
    }
  }
  return {
    removed: [...removed],
    volumes,
    others: others || (shared && removed.size === 0 && volumes.length === 0),
  };
}

/**
 * The name typed to approve an infrastructure plan that deletes: with extra servers the plan no
 * longer lists, their names at the provider (`<app>-<name>`), as `destroy` asks for a server's;
 * with any deleted or replaced storage volume (`module.volume_<server>`), `<app>-<server>-volume`
 * beside it (never for an attachment-only change); and the app's name too when the plan also
 * deletes or replaces anything else; otherwise the app's name.
 */
export function removalConfirmPhrase(plan: DeployPlan, saved: Pick<SavedPlan, "changes">): string {
  const { removed, volumes, others } = deletions(plan, saved);
  if (removed.length === 0 && volumes.length === 0) return plan.app.name;
  return [
    ...(others ? [plan.app.name] : []),
    ...removed.map((s) => cloudServerName(plan, s)),
    ...volumes.map((s) => storageVolumeName(plan, s)),
  ].join(" ");
}

/**
 * The approval's notes for an infrastructure plan that deletes extra servers or storage volumes:
 * any deleted/replaced volume is listed FIRST with its size and newest off-site copy date (or
 * "no off-site copy"), followed by each removed server. Of one the user gave up (`lost`) only what
 * it left is there to delete, unless its provider still has it.
 */
export function removalNotes(
  plan: DeployPlan,
  saved: Pick<SavedPlan, "changes" | "planJson">,
  cancelled: readonly string[] = [],
  options: {
    offsiteCopyDates?: Readonly<Record<string, string | "unknown" | undefined>>;
    recordedSizes?: Readonly<Record<string, number | undefined>>;
    /** The servers the user gave up ({@link removedCloudServers}). */
    lost?: readonly string[] | undefined;
  } = {},
): string[] {
  const { removed, volumes } = deletions(plan, saved);
  const volumeLines = volumes.map((server) => {
    const plannedSize =
      plan.servers?.find((s) => s.name === server)?.storage?.volumeGb ??
      options.recordedSizes?.[server];
    const sizeText = plannedSize !== undefined ? `${plannedSize} GB` : "unknown size";
    const copyDate = options.offsiteCopyDates?.[server];
    const copyText =
      copyDate === "unknown"
        ? `off-site copy unknown (server ${server} couldn't be read)`
        : copyDate !== undefined
          ? `newest off-site copy: ${copyDate}`
          : "no off-site copy";
    return `Storage volume ${storageVolumeName(plan, server)} (${sizeText}, ${copyText}): this plan deletes or replaces the volume and all files on it.`;
  });
  const serverLines = removed.map((server) =>
    options.lost?.includes(server)
      ? `Server ${server} was given up as lost, so this plan deletes what it left at its provider, and the server itself if it is still there (${cloudServerName(plan, server)}).`
      : cancelled.includes(server)
        ? `Server ${server} is no longer in servers in opscrew/plan.yaml, so this plan cancels it (${cloudServerName(plan, server)}).`
        : `Server ${server} is no longer in servers in opscrew/plan.yaml, so this plan deletes it (${cloudServerName(plan, server)}) with everything on it.`,
  );
  return [...volumeLines, ...serverLines];
}

/**
 * True for the approval request of a delete protection lift (an `iac-apply` whose title starts
 * with `LIFT_PROTECTION_TITLE`, which deletes nothing and asks for no typed name). A script's
 * `--confirm` run of provision, which applies nothing else, approves exactly this request: the
 * names were checked against the servers before the lift was planned (`liftRemovedProtection`).
 */
export function isRemovalLiftRequest(
  request: Pick<ApprovalRequest, "kind" | "title" | "allowDestroy" | "confirmPhrase">,
): boolean {
  return (
    request.kind === "iac-apply" &&
    request.title.startsWith(LIFT_PROTECTION_TITLE) &&
    request.allowDestroy !== true &&
    request.confirmPhrase === undefined
  );
}

/**
 * Before the infrastructure plan that deletes the removed extra Hetzner servers (`removed`), their
 * delete protection is lifted as `destroy` lifts it: a plan of the root as the last run left it
 * (it still declares `<name>_delete_protection`), with `-var <name>_delete_protection=false`,
 * which may change nothing but that protection, shown and approved by its hash. A server whose
 * variable is gone from the root (lifted by an earlier run) or that has no delete protection
 * (DigitalOcean) needs none. A run that applies nothing (`planOnly`) stops instead, since the
 * deletion plan it saved could not be applied while the protection is on, unless it is a script's
 * `--confirm` run (`confirmedBy`): there the lift goes ahead only when the names cover every
 * protected server's name at the provider (`<app>-<server>`), and stops before any plan otherwise.
 * The lift may change nothing outside those servers' modules. Returns the lift's approval, when
 * one was given.
 */
export async function liftRemovedProtection(
  deps: PhaseDeps,
  input: {
    engine: IacEngine;
    env: Record<string, string | undefined>;
    dir: string;
    plan: DeployPlan;
    removed: readonly string[];
    planOnly: boolean;
    /** The `--confirm` names of a script's run that lifts, then only plans (`liftConfirmedBy`). */
    confirmedBy?: readonly string[] | undefined;
    command: string;
    phase: PhaseName;
  },
): Promise<ApprovalRecord | undefined> {
  const variables = (await readTextIfExists(join(input.dir, "variables.tf"))) ?? "";
  const protectedServers = input.removed.filter((server) =>
    variables.includes(`variable "${server}_delete_protection"`),
  );
  // Only a provider with delete protection declares the variable (Hetzner).
  const [provider, ...more] = PROTECTED_PROVIDERS;
  if (protectedServers.length === 0 || provider === undefined) return undefined;
  if (more.length > 0) {
    throw new OpsCrewError(
      "INTERNAL",
      `OpsCrew cannot tell whether ${listText(protectedServers)} ${protectedServers.length === 1 ? "is" : "are"} on ${orText(PROTECTED_PROVIDERS.map((id) => providerProfile(id).displayName))}, so it lifted no delete protection. Nothing was changed.`,
      { hint: "This is a bug in OpsCrew; please report it." },
    );
  }
  const names = protectedServers.map((server) => cloudServerName(input.plan, server));
  const flags = (list: readonly string[]) => list.map((name) => `--confirm ${name}`).join(" ");
  const one = protectedServers.length === 1;
  if (input.confirmedBy !== undefined) {
    const missing = names.filter((name) => !input.confirmedBy?.includes(name));
    if (missing.length > 0) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `Lifting the delete protection on ${listText(names)} needs ${one ? "its name" : "their names"} confirmed, so nothing was changed.`,
        { hint: `Run \`${input.command}\` again with ${flags(missing)} added.` },
      );
    }
  } else if (input.planOnly) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${one ? "Server" : "Servers"} ${listText(protectedServers)} ${one ? "is" : "are"} no longer in servers, so the next plan deletes ${one ? "it" : "them"}, and ${one ? "its" : "their"} delete protection is lifted first, which a --plan-only run cannot do. Nothing was changed.`,
      {
        hint: `Run \`${input.command}\` without --plan-only: it shows each plan and asks for its approval. In a script, run \`${input.command} ${flags(names)} --yes\`: it lifts the protection, then plans the deletion and prints the command that approves it.`,
      },
    );
  }
  const { engine, env, dir } = input;
  await mkdir(deps.paths.files.plansDir, { recursive: true });
  await engine.init(dir, { env, backendConfig: { path: tfstateFile(deps.paths) } });
  const session = deletionSession(
    {
      deps,
      provider,
      app: input.plan.app.name,
      command: input.command,
      what: "removal",
      phase: input.phase,
    },
    { engine, env, dir },
  );
  const { approval } = await liftProtection(session, {
    vars: Object.fromEntries(protectedServers.map((s) => [`${s}_delete_protection`, "false"])),
    names,
    serverInState: true,
    within: protectedServers.flatMap(
      (server) => [`module.server_${server}.`, `module.volume_${server}.`] as const,
    ),
    mismatchHint: `Run \`${input.command}\` again once the infrastructure matches its files, or put the server back in servers. If ${one ? "that server is" : "one of those servers is"} gone for good, for example deleted in its provider's console, run \`opscrew provision --server-lost ${one ? protectedServers[0] : "<name>"}\` first.`,
  });
  return approval;
}

/**
 * Stops before any change when the plan places a service of the deployed app on another server
 * than where it runs (`deployment.placement`, or the app's server without one) and no move takes
 * it there (`plan.move`): design's own check (`designMove`), whose move copies the data in a
 * maintenance window. Its refusals (a kind whose data can't move yet, a second move) stop too.
 */
export function requireDesignedPlacement(plan: DeployPlan, command: string): void {
  const designed = designMove(plan, plan, plan.move);
  if (designed.move === undefined || plan.move !== undefined) return;
  const { service, from, to } = designed.move;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `opscrew/plan.yaml places ${service} on ${serverWords(to)}, but it runs on ${serverWords(from)}, and only a move that design plans takes its data there. Nothing was changed.`,
    {
      hint: `Run \`opscrew design\`: it plans the move and shows its maintenance window. Then run \`${command}\` again.`,
    },
  );
}

/**
 * The extra servers the user owns that the plan no longer lists: this computer still has their
 * logins (`record.ownServers`).
 */
export function removedOwnServers(
  plan: Pick<DeployPlan, "servers">,
  record: Pick<ServerAddresses, "ownServers">,
): string[] {
  const listed = new Set(extraServers(plan));
  return Object.keys(record.ownServers ?? {}).filter((name) => !listed.has(name));
}

/** `one` for a single server, else `many`: `it` or `them`, `its` or `their`. */
function pronoun(servers: readonly string[], one: string, many: string): string {
  return servers.length === 1 ? one : many;
}

/**
 * Stops before any change when the plan no longer lists an extra server the user owns (this
 * computer still has its login) while public SSH is closed (`network.publicSsh: false`): OpsCrew
 * reaches it only over the private network, at the address the plan no longer holds, and taking
 * the app off it removes its private network, and with it SSH there. Opening public SSH first,
 * with the server still in the plan, lets the removal reach it at its public address.
 */
export async function requirePublicSshForRemoval(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  command: string,
): Promise<void> {
  if (plan.network?.publicSsh !== false) return;
  const removed = removedOwnServers(plan, await readServerAddresses(deps.paths));
  if (removed.length === 0) return;
  const which = listText(removed.map((name) => `server ${name}`));
  const them = pronoun(removed, "it", "them");
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `opscrew/plan.yaml no longer lists ${which}, but public SSH is closed, so OpsCrew could not reach ${them} to take the app off. Nothing was changed.`,
    {
      hint: `If ${pronoun(removed, "it is", "one of them is")} gone for good, run \`opscrew provision --server-lost ${removed.length === 1 ? removed[0] : "<name>"}\`. Otherwise put ${which} back in opscrew/plan.yaml as ${pronoun(removed, "it was", "they were")} (with ${pronoun(removed, "its", "their")} network members), run \`opscrew secure --open-public-ssh\`, then remove ${them} again and run \`${command}\`.`,
    },
  );
}

/** What {@link serverHostPlans} needs. */
export interface ServerHostPlansInput {
  plan: DeployPlan;
  services: ProvisionServices;
  /** The app's server when the user owns it, as provision prepared it. */
  ownRun: OwnServerRun | undefined;
  /** The app's server the user owns has setup changes still to apply (`planOnly`). */
  appPending: boolean;
  /** The extra servers the user owns, prepared before any change. */
  extraOwn: readonly ExtraOwnServerRun[];
  /** The extra servers the user owns that the plan no longer lists. */
  removedOwn: readonly string[];
  deployPublicKey: string;
  deployKeyFile: string;
  passwordLogins?: "off" | "keep";
  /** The scheduled check's key (the repository's `repository`), when the check reads disks. */
  checkKey: CheckKey | undefined;
  repository: string;
  planOnly: boolean;
  command: string;
  phase: Extract<PhaseName, "provision" | "dns" | "retarget">;
  /**
   * How the app's server is reached when it is not the one recorded: a move's new app server
   * (`opscrew retarget`), whose address the record gives the old one's slot until `--finish`.
   */
  app?: NetworkServer;
  /** With `planOnly`: told why a plan can't be shown yet (`ProvisionResult.later`). */
  later?: LaterPlan[];
}

/**
 * The host plans of the app's servers once the infrastructure is applied, each shown with its
 * server's name and approved by its own hash: the undo host plans of each extra server the user
 * owns that the plan no longer lists, each extra own server's setup (`provision/own.ts`'s, per
 * server) and, with the scheduled check's key, its `check-key` step, then, with a private network,
 * each server's network plan, `app` first ({@link applyNetworkPlans}). With `planOnly` they are
 * only shown and saved, the network's once every server exists and has nothing left to set up.
 * Returns the outcomes in that order.
 */
export async function serverHostPlans(
  deps: PhaseDeps,
  input: ServerHostPlansInput,
): Promise<HostPlanOutcome[]> {
  const { plan, planOnly } = input;
  const run = { planOnly, command: input.command, phase: input.phase };
  const outcomes: HostPlanOutcome[] = [];
  for (const name of input.removedOwn) {
    outcomes.push(
      ...(await removeExtraOwnServer(deps, {
        ...run,
        plan,
        name,
        services: input.services,
        deployKeyFile: input.deployKeyFile,
      })),
    );
  }
  let pending = input.appPending;
  for (const server of input.extraOwn) {
    const outcome = await applyExtraOwnHostPlan(deps, server, {
      ...run,
      plan,
      deployPublicKey: input.deployPublicKey,
      ...(input.passwordLogins !== undefined ? { passwordLogins: input.passwordLogins } : {}),
    });
    if (outcome === undefined) continue;
    outcomes.push(outcome);
    if (planOnly && outcome.plan.steps.some((step) => step.state === "change")) pending = true;
    if (input.checkKey === undefined) continue;
    const checkKey = await addExtraServerCheckKey(deps, server, {
      ...run,
      plan,
      key: input.checkKey,
      repository: input.repository,
    });
    if (checkKey !== undefined) outcomes.push(checkKey);
  }
  const hasWireGuard = (plan.network?.members.length ?? 0) > 0;
  const hasMeshNodes = (plan.network?.mesh?.nodes.length ?? 0) > 0;
  if (plan.network === undefined || (!hasWireGuard && !hasMeshNodes)) return outcomes;
  if (planOnly && (pending || !(await serversExist(deps, plan)))) {
    // Each server is there with its part of it, and only something else on one changes first.
    const own = ownNetworkServers(input);
    const joined =
      own.length > 0 &&
      (await serversExist(deps, plan)) &&
      (await networkInPlace(deps, input, own));
    follows(deps, input.later, {
      plan: "the private network's host plans",
      ...(joined ? { when: "if they need a change" } : {}),
      why: "The private network's host plans follow once every server exists and is set up: they need each server's address and what it runs. Applying the plans above shows them and asks for their approval (in scripts: run with `--approve` and these hashes, then again with `--approve` and theirs).",
    });
    return outcomes;
  }
  const servers: NetworkServer[] = [];
  for (const name of appServers(plan)) servers.push(await serverForNetwork(deps, input, name));
  const network = await applyNetworkPlans(deps, {
    plan,
    servers,
    ...run,
  });
  return [...outcomes, ...network.values()];
}

/** The app's servers the user owns as the network's host plan reaches them, as inspected before. */
function ownNetworkServers(
  input: Pick<ServerHostPlansInput, "plan" | "ownRun" | "extraOwn">,
): NetworkServer[] {
  const app = input.ownRun === undefined ? [] : [{ ...input.ownRun, name: APP_SERVER }];
  return [...app, ...input.extraOwn].map(({ name, session, facts, host, verifyLogin }) => ({
    name,
    remote: session.remote,
    facts,
    apply: host.apply,
    verifyLogin,
    sshPort: networkSshPort(facts, session.connection.port),
    alone: otherActiveApps(facts.apps, input.plan.app.name).length === 0,
  }));
}

/** True when this computer knows the address of every server OpsCrew creates for the plan. */
async function serversExist(deps: PhaseDeps, plan: DeployPlan): Promise<boolean> {
  const record = await readServerAddresses(deps.paths);
  const app = plan.target.provider === "own" || record.deployment !== undefined;
  return (
    app && extraCloudServers(plan).every((server) => record.servers?.[server.name] !== undefined)
  );
}

/**
 * How the network's host plan reaches the server `name`, as drift reads it, with the port sshd
 * listens on there (`networkSshPort`): on the user's own (the app's or an extra one) its admin
 * login as provision prepared it, with what inspection finds there now, alone when no other
 * OpsCrew app is active there; on one OpsCrew created the deploy user's shell (`services.remote`,
 * else `serverRemote`), as `opscrew vpn` reaches it (`networkServer`). The app's server is
 * `input.app` when given (a move's new app server).
 */
export async function serverForNetwork(
  deps: PhaseDeps,
  input: Pick<ServerHostPlansInput, "plan" | "services" | "ownRun" | "extraOwn" | "phase" | "app">,
  name: string,
): Promise<NetworkServer> {
  if (name === APP_SERVER && input.app !== undefined) return input.app;
  const own =
    name === APP_SERVER ? input.ownRun : input.extraOwn.find((server) => server.name === name);
  if (own !== undefined) {
    const facts = await inspectOwnHost(deps, own.session, {
      services: { host: own.host },
      phase: input.phase,
      machine: { noun: `server ${name}`, target: `own server ${name}` },
    });
    return {
      name,
      remote: own.session.remote,
      facts,
      apply: own.host.apply,
      verifyLogin: own.verifyLogin,
      sshPort: networkSshPort(facts, own.session.connection.port),
      alone: otherActiveApps(facts.apps, input.plan.app.name).length === 0,
    };
  }
  const { remote } = await loginShell(deps, input.plan, name, input.services);
  const services = { remote: async () => remote, host: input.services.serverHost };
  return networkServer(deps, input.plan, name, services, input.phase);
}

/**
 * `plan` with `deployment.placement`, where each enabled service runs (`app` or its server), once
 * the deployment exists (`hasDeployment`) and no move is under way: the deploy this run sets up
 * starts each service there, and until it has, nothing runs anywhere to move. Design and
 * {@link requireDesignedPlacement} compare it with `services[].server` to find a move. A plan that
 * has and had no extra server is returned as it is, except a native LinuxGSM game's, whose
 * placement is always recorded (093): a service it adds later on another server never ran.
 */
export function withPlacement(plan: DeployPlan): DeployPlan {
  const { deployment } = plan;
  if (plan.move !== undefined || !hasDeployment(plan)) return plan;
  if (
    (plan.servers ?? []).length === 0 &&
    deployment.placement === undefined &&
    linuxGsmOf(plan) === undefined
  ) {
    return plan;
  }
  const placement = Object.fromEntries(
    plan.services
      .filter((service) => service.enabled)
      .map((service) => [service.name, serverOfService(plan, service.name)]),
  );
  const current = deployment.placement ?? {};
  const same =
    Object.keys(current).length === Object.keys(placement).length &&
    Object.entries(placement).every(([service, server]) => current[service] === server);
  return same ? plan : { ...plan, deployment: { ...deployment, placement } };
}
