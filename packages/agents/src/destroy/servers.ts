/**
 * `destroy` across an app's servers (feature 018, US2 #6, FR-1812): every server listed in the
 * confirmation, each extra cloud server deleted only after its own typed name (with Hetzner's
 * delete protection lifted), public SSH opened again before any private network is removed, and
 * on the user's own extra servers only what OpsCrew installed removed (the app's services, the
 * private network and its filter, then OpsCrew's setup), through host plans approved by hash.
 */
import { join } from "node:path";
import {
  appDirs,
  type HostFacts,
  otherActiveApps,
  planTeardown,
  planUndo,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRecord, RemoteExec, ResourceChange } from "@opscrew/contracts";
import { listText, OpsCrewError, plural, readTextIfExists } from "@opscrew/core";
import { STORAGE_MOUNT, shellQuote, storageFolder } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  isCloudProvider,
  isCloudTarget,
  servicesOn,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { readStorageServers, removeStorageServerRecord } from "../design/storage-server";
import { publicSshHostPlan } from "../network";
import { providerProfile } from "../providers";
import { deletedStorageVolumes, storageVolumeName } from "../provision/servers";
import { knownPlace, repositoryUrl } from "../runners";
import { type HostAdapterApi, withApprovals, writePlan } from "../shared";
import {
  approveAndApplyHostPlan,
  boundHostAdapter,
  type HostPlanOutcome,
} from "../shared/host-plan";
import { networkSshPort, reopenedPlan } from "../shared/server-address";
import { readServerAddresses, updateServerAddresses } from "../shared/server-record";
import {
  cloudServerName,
  type ExtraCloudServer,
  extraCloudServers,
  hasExtraServers,
  loginShell,
} from "../shared/servers";
import { scriptCommand } from "../snapshot/hosts";
import { offsiteLines, readListing } from "../snapshot/store";
import { serverShell } from "../status/servers";
import { tuningStopsRemoval } from "../tuning";
import { deletesServer, serverData, serverIdsInPlan } from "./checks";
import { COMMAND, SHOWS_PLAN_AGAIN } from "./common";
import {
  confirmDeletion,
  type DeletionScope,
  type DeletionSession,
  earlierSnapshotsLine,
  forgetHostKeys,
  listEarlierSnapshots,
  remainingAfterDeletion,
  type ServerApiInput,
  type SnapshotBeforeDeleteInput,
  snapshotWanted,
  takeSnapshotBeforeDelete,
} from "./deletion";
import { cancelTerm, destroyTexts, goneAtTermEnd, snapshotsOutlive } from "./texts";
import type { DestroyOptions, DestroyPreview, DestroyServices } from "./types";

/** The names of the plan's extra servers the user owns, in plan order. */
export function extraOwnServers(plan: DeployPlan): string[] {
  return (plan.servers ?? []).flatMap((server) =>
    server.target.provider === "own" ? [server.name] : [],
  );
}

/**
 * The data the plan's services keep on the extra servers the user owns, which only
 * `--delete-data` deletes, in words: `the MariaDB database on server data with any snapshots of it
 * there`.
 */
export function extraOwnData(plan: DeployPlan): string[] {
  return extraOwnServers(plan).flatMap((name) =>
    serverData({ services: servicesOn(plan, name), storage: undefined }).map(
      (item) => `${item} on server ${name} with any snapshots of it there`,
    ),
  );
}

/** The warning about {@link extraOwnData} alone, or `undefined` when there is none. */
export function extraDataLoss(plan: DeployPlan): string | undefined {
  const lost = extraOwnData(plan);
  return lost.length === 0
    ? undefined
    : `With \`--delete-data\`, removing the app also deletes ${listText(lost)}. OpsCrew takes no snapshot of your own server, so this cannot be undone unless you have your own backup.`;
}

const PlanBeforeSchema = z.looseObject({
  resource_changes: z
    .array(
      z.looseObject({
        address: z.string().optional(),
        change: z.looseObject({ before: z.unknown().optional() }).optional(),
      }),
    )
    .optional(),
});

const BeforeServerSchema = z.looseObject({
  name: z.string().trim().min(1).optional(),
  display_name: z.string().trim().min(1).optional(),
  backups: z.boolean().optional(),
});

/** The cloud provider that owns Terraform server resource type `type`, or `undefined`. */
function cloudProviderOfType(type: string): CloudProvider | undefined {
  const id = CLOUD_PROVIDERS.find((provider) => provider.terraform.serverResourceType === type)?.id;
  return id !== undefined && isCloudProvider(id) ? id : undefined;
}

/**
 * Extra cloud servers that the destroy preview deletes from Terraform state even though they were
 * already removed from `plan.yaml` (issue #57). Ordered as they appear in `preview.changes`.
 */
export function droppedExtraServers(
  plan: Pick<DeployPlan, "app" | "servers">,
  preview: { changes: readonly ResourceChange[]; planJson?: unknown },
): ExtraCloudServer[] {
  const planned = new Set(extraCloudServers(plan).map((server) => server.name));
  const seen = new Set<string>();
  const json = PlanBeforeSchema.safeParse(preview.planJson);
  const byAddress = new Map(
    json.success
      ? (json.data.resource_changes ?? []).flatMap((rc) =>
          rc.address !== undefined ? [[rc.address, rc.change?.before] as const] : [],
        )
      : [],
  );
  const dropped: ExtraCloudServer[] = [];
  for (const change of preview.changes) {
    if (change.action !== "delete" && change.action !== "replace") continue;
    const provider = cloudProviderOfType(change.type);
    if (provider === undefined) continue;
    const match = /^module\.server_([^.]+)\./.exec(change.address);
    const serverName = match?.[1];
    if (
      serverName === undefined ||
      serverName === "previous" ||
      planned.has(serverName) ||
      seen.has(serverName)
    ) {
      continue;
    }
    seen.add(serverName);
    const before = BeforeServerSchema.safeParse(byAddress.get(change.address));
    // Prefer `display_name` (Contabo sets `display_name = var.name` while `name` is its internal `vmi…` id).
    const resource =
      (before.success ? (before.data.display_name ?? before.data.name) : undefined) ??
      cloudServerName(plan, serverName);
    const backups = before.success ? (before.data.backups ?? false) : false;
    dropped.push({
      name: serverName,
      provider,
      resource,
      module: `module.server_${serverName}.`,
      backups,
    });
  }
  return dropped;
}

/** Extra servers from `snapshots` that are in state but no longer listed in `plan.yaml`. */
export function droppedSnapshots(
  plan: Pick<DeployPlan, "app" | "servers">,
  snapshots: readonly ServerSnapshot[] | undefined,
): ServerSnapshot[] {
  if (snapshots === undefined) return [];
  const planned = new Set(extraCloudServers(plan).map((server) => server.name));
  return snapshots.filter(
    (snapshot) =>
      snapshot.server !== APP_SERVER && snapshot.inState && !planned.has(snapshot.server),
  );
}

/**
 * Extra protected servers (`providerProfile(provider).deleteProtection`) whose `<name>_delete_protection`
 * variable is still declared: every planned one, plus any dropped from `plan.yaml` still in state
 * whose `variable "<name>_delete_protection"` exists in `dir/variables.tf` (so an earlier
 * re-render of `variables.tf` never passes an undeclared `-var` to OpenTofu/Terraform).
 */
export async function declaredExtraProtectedServers(
  dir: string,
  plan: DeployPlan,
  snapshots?: readonly ServerSnapshot[],
): Promise<ExtraCloudServer[]> {
  const fromPlan = extraCloudServers(plan).filter(
    (server) => providerProfile(server.provider).deleteProtection,
  );
  const droppedProtected = droppedSnapshots(plan, snapshots).filter(
    (snapshot) => providerProfile(snapshot.provider).deleteProtection,
  );
  if (droppedProtected.length === 0) return fromPlan;
  const variables = (await readTextIfExists(join(dir, "variables.tf"))) ?? "";
  const fromState = droppedProtected
    .filter((snapshot) => variables.includes(`variable "${snapshot.server}_delete_protection"`))
    .map(
      (snapshot): ExtraCloudServer => ({
        name: snapshot.server,
        provider: snapshot.provider,
        resource: snapshot.name ?? cloudServerName(plan, snapshot.server),
        module: snapshot.module,
        backups: snapshot.data.backups,
      }),
    );
  return [...fromPlan, ...fromState];
}

/** `-var <name>_delete_protection=false` for {@link declaredExtraProtectedServers}. */
export async function declaredExtraProtectionVars(
  dir: string,
  plan: DeployPlan,
  snapshots?: readonly ServerSnapshot[],
): Promise<Record<string, string>> {
  const servers = await declaredExtraProtectedServers(dir, plan, snapshots);
  return Object.fromEntries(servers.map((server) => [`${server.name}_delete_protection`, "false"]));
}

/** The plan's extra servers OpsCrew created whose provider has delete protection (Hetzner), plus any dropped from `plan.yaml` still in state. */
export function extraProtectedServers(
  plan: DeployPlan,
  snapshots?: readonly ServerSnapshot[],
): ExtraCloudServer[] {
  const fromPlan = extraCloudServers(plan).filter(
    (server) => providerProfile(server.provider).deleteProtection,
  );
  const fromState = droppedSnapshots(plan, snapshots)
    .filter((snapshot) => providerProfile(snapshot.provider).deleteProtection)
    .map(
      (snapshot): ExtraCloudServer => ({
        name: snapshot.server,
        provider: snapshot.provider,
        resource: snapshot.name ?? cloudServerName(plan, snapshot.server),
        module: snapshot.module,
        backups: snapshot.data.backups,
      }),
    );
  return [...fromPlan, ...fromState];
}

/**
 * `-var <name>_delete_protection=false` for each extra Hetzner server (only Hetzner has delete
 * protection), including any dropped from `plan.yaml` still deleted by the state, which the
 * protection-lifting plan and the teardown pass.
 */
export function extraProtectionVars(
  plan: DeployPlan,
  snapshots?: readonly ServerSnapshot[],
): Record<string, string> {
  return Object.fromEntries(
    extraProtectedServers(plan, snapshots).map((server) => [
      `${server.name}_delete_protection`,
      "false",
    ]),
  );
}

/**
 * What remains of each extra server OpsCrew created once the teardown deleted it: its snapshot
 * (`snapshotIds`, by server name), the snapshots taken earlier (`earlier`, by server name) and its
 * kept backups, each by its name at the provider. Includes extra servers dropped from `plan.yaml`
 * that were still deleted from the state (`snapshots`).
 */
export function extraServersRemaining(
  plan: DeployPlan,
  snapshotIds: Readonly<Record<string, string | undefined>>,
  earlier: EarlierSnapshots,
  snapshots?: readonly ServerSnapshot[],
): string[] {
  const servers: ExtraCloudServer[] = [
    ...extraCloudServers(plan),
    ...droppedSnapshots(plan, snapshots).map(
      (snapshot): ExtraCloudServer => ({
        name: snapshot.server,
        provider: snapshot.provider,
        resource: snapshot.name ?? cloudServerName(plan, snapshot.server),
        module: snapshot.module,
        backups: snapshot.data.backups,
      }),
    ),
  ];
  return servers.flatMap((server) =>
    remainingAfterDeletion({
      provider: server.provider,
      app: server.resource,
      snapshotId: snapshotIds[server.name],
      earlierSnapshots: earlier[server.name],
      backups: server.backups,
    }),
  );
}

/** The ids of the whole-server snapshots taken earlier of each server, by its name in the plan. */
export type EarlierSnapshots = Readonly<Record<string, readonly string[] | undefined>>;

/**
 * The whole-server snapshots taken earlier of each of `snapshots` the teardown deletes at a provider
 * whose snapshots outlive the server (`listEarlierSnapshots`), by server name. Read once, before the
 * confirmation and the approval, and reused for "What remains"; a list that cannot be read is said
 * and left out, and never stops the teardown.
 */
export async function readEarlierSnapshots(
  scope: Pick<DeletionScope, "deps" | "app" | "command">,
  snapshots: readonly ServerSnapshot[],
  input: ServerApiInput,
): Promise<EarlierSnapshots> {
  const earlier: Record<string, string[] | undefined> = {};
  for (const snapshot of snapshots.filter((s) => s.inState && snapshotsOutlive(s.provider))) {
    earlier[snapshot.server] = await listEarlierSnapshots(
      { ...scope, provider: snapshot.provider },
      { ...input, ids: snapshot.ids, name: snapshot.name },
    );
  }
  return earlier;
}

/**
 * The lines naming each server's snapshots taken earlier (`earlierSnapshotsLine`), but the one the
 * teardown took or reused of it (`snapshotIds`, once known), for the summary and the approval.
 */
export function earlierSnapshotsLines(
  app: string,
  snapshots: readonly ServerSnapshot[],
  earlier: EarlierSnapshots,
  snapshotIds: Readonly<Record<string, string | undefined>> = {},
): string[] {
  return snapshots.flatMap((s) => {
    const line = earlierSnapshotsLine(
      s.provider,
      s.name ?? app,
      earlier[s.server],
      snapshotIds[s.server],
    );
    return line === undefined ? [] : [line];
  });
}

/**
 * What happens to a server at `provider`: deleted, or cancelled where the provider cancels it at
 * the end of its term (`cancelTerm`).
 */
function goes(provider: string): string {
  return cancelTerm(provider) === undefined
    ? "is deleted"
    : "is cancelled, billed to the end of its term";
}

/**
 * ` with the PostgreSQL database on it and any snapshots of it there`: the data of the services on
 * `server`, or nothing.
 */
function dataOn(plan: DeployPlan, server: string): string {
  const data = serverData({ services: servicesOn(plan, server), storage: undefined });
  return data.length === 0
    ? ""
    : ` with ${listText(data)} on it and any snapshots of ${data.length === 1 ? "it" : "them"} there`;
}

/** A server OpsCrew created that the teardown deletes, and whether it gets a snapshot first. */
export interface ServerSnapshot {
  /** Its name in the plan: `app` or an extra server's. */
  server: string;
  provider: CloudProvider;
  /** An extra server's name at the provider (`<app>-<name>`); none for the app's server. */
  name?: string;
  /** Its module's address prefix, for example `module.server.`. */
  module: string;
  /** The preview deletes it, and its ids as the state records them. */
  inState: boolean;
  ids: string[];
  /** What lives only on it: its services' data, and the provider's backups. */
  data: { serverData: boolean; backups: boolean };
  /**
   * A snapshot is taken first (`--snapshot`, or `auto` with data on it; never `--no-snapshot`, and
   * never where the provider's snapshots go with the server).
   */
  wanted: boolean;
}

/**
 * Each server OpsCrew created whose module the preview deletes, in plan order (the app's first,
 * on a cloud target, then the plan's extra cloud servers, then any extra cloud server already
 * removed from `plan.yaml` that the preview still deletes from Terraform state), with whether it
 * gets a snapshot first: `choice`, or with `auto` when the services placed on it keep data (the
 * app's also its SQLite database), its backups are on, or it was dropped from `plan.yaml` (so
 * OpsCrew cannot tell from `plan.yaml` what data remains on it and fails safe).
 */
export function serverSnapshots(
  plan: DeployPlan,
  preview: { changes: readonly ResourceChange[]; planJson: unknown },
  choice: "auto" | boolean | undefined,
): ServerSnapshot[] {
  const target = plan.target;
  const app = isCloudTarget(target)
    ? [
        {
          server: APP_SERVER,
          provider: target.provider,
          module: "module.server.",
          backups: target.backups,
          storage: plan.storage,
          dropped: false,
        },
      ]
    : [];
  const extras = extraCloudServers(plan).map((server) => ({
    server: server.name,
    provider: server.provider,
    name: server.resource,
    module: server.module,
    backups: server.backups,
    storage: undefined,
    dropped: false,
  }));
  const dropped = droppedExtraServers(plan, preview).map((server) => ({
    server: server.name,
    provider: server.provider,
    name: server.resource,
    module: server.module,
    backups: server.backups,
    storage: undefined,
    dropped: true,
  }));
  return [...app, ...extras, ...dropped].map(
    ({ backups, storage, dropped: isDropped, ...server }) => {
      const { module } = server;
      const changes = preview.changes.filter((change) => change.address.startsWith(module));
      const inState = deletesServer(changes, server.provider);
      const data = {
        serverData:
          isDropped ||
          serverData({
            services: servicesOn(plan, server.server),
            storage,
            mailServer: server.server === APP_SERVER ? plan.mailServer : undefined,
          }).length > 0,
        backups,
      };
      return {
        ...server,
        inState,
        ids: serverIdsInPlan(preview.planJson, server.provider, module),
        data,
        wanted: inState && snapshotsOutlive(server.provider) && snapshotWanted(choice, data),
      };
    },
  );
}

/**
 * The snapshot of each of `snapshots` before the teardown deletes it (`takeSnapshotBeforeDelete`,
 * each with its own record), by server name. Each is taken through its provider's snapshot API
 * (`input.servers` replaces it in tests).
 */
export async function snapshotServers(
  session: DeletionSession,
  snapshots: readonly ServerSnapshot[],
  input: Pick<SnapshotBeforeDeleteInput, "choice" | "servers" | "sleep" | "now">,
): Promise<Record<string, string | undefined>> {
  const ids: Record<string, string | undefined> = {};
  // Where the provider's snapshots go with the server, none is taken (`serverSnapshots`).
  for (const snapshot of snapshots.filter((s) => snapshotsOutlive(s.provider))) {
    ids[snapshot.server] = await takeSnapshotBeforeDelete(
      { ...session, provider: snapshot.provider },
      {
        ...input,
        server: { inState: snapshot.inState, ids: snapshot.ids },
        data: snapshot.data,
        purpose: "destroy",
        ...(snapshot.name !== undefined ? { name: snapshot.name } : {}),
      },
    );
  }
  return ids;
}

/**
 * Reads the recorded volume sizes (from `.opscrew/storage-servers.json`) and newest off-site copy
 * dates (via `snapshot.sh list` + `offsiteLines`, as `snapshot/list.ts` does) for `serverLines`
 * and `removalNotes` (B6, F3, R5). Read-only and best-effort: an unreachable storage server
 * records `"unknown"` rather than claiming `"no off-site copy"`.
 */
export async function readStorageRemovalContext(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: { remote?: (host: string) => RemoteExec } = {},
): Promise<{
  recordedSizes: Record<string, number | undefined>;
  offsiteCopyDates: Record<string, string | "unknown" | undefined>;
}> {
  const recorded = await readStorageServers(deps.paths).catch(() => undefined);
  const recordedSizes: Record<string, number | undefined> = Object.fromEntries(
    Object.entries(recorded?.servers ?? {}).map(([k, v]) => [k, v.volumeGb]),
  );
  const offsiteCopyDates: Record<string, string | "unknown" | undefined> = {};
  if (snapshotOffsiteOf(plan) === undefined) {
    return { recordedSizes, offsiteCopyDates };
  }
  const storageNames = new Set<string>([
    ...(plan.servers ?? []).filter((s) => s.storage !== undefined).map((s) => s.name),
    ...Object.keys(recorded?.servers ?? {}),
  ]);
  for (const name of storageNames) {
    try {
      const folder = storageFolder(plan, name)?.root ?? STORAGE_MOUNT;
      const snapDir = `${folder}/.snapshots`;
      const shell = await serverShell(deps, plan, name, services);
      const command = `cd ${shellQuote(appDirs(plan.app.name).app)} && ${scriptCommand(["list"])} && ${offsiteLines(snapDir)}`;
      const result = await shell.remote.run(command, { timeoutMs: 15_000 });
      if (result.exitCode !== 0) {
        offsiteCopyDates[name] = "unknown";
        continue;
      }
      const listing = readListing(result.stdout);
      const newest = listing.abouts
        .filter((about) => listing.offsite.has(about.id))
        .map((about) => about.taken)
        .filter((taken) => taken !== "")
        .sort()
        .at(-1);
      if (newest !== undefined) offsiteCopyDates[name] = newest;
    } catch {
      offsiteCopyDates[name] = "unknown";
    }
  }
  return { recordedSizes, offsiteCopyDates };
}

/**
 * Summary lines for any storage volumes deleted by the teardown (listed FIRST, with size and
 * newest off-site copy date, "off-site copy unknown", or "no off-site copy", plan design 15, R5).
 */
export function storageVolumeLines(
  plan: DeployPlan,
  options: {
    changes?: readonly ResourceChange[];
    offsiteCopyDates?: Readonly<Record<string, string | "unknown" | undefined>>;
    recordedSizes?: Readonly<Record<string, number | undefined>>;
  } = {},
): string[] {
  const fromChanges =
    options.changes !== undefined ? deletedStorageVolumes(options.changes) : undefined;
  const servers =
    fromChanges !== undefined
      ? fromChanges
      : (plan.servers ?? [])
          .filter((s) => s.target.provider !== "own" && s.storage !== undefined)
          .map((s) => s.name);
  return servers.map((server) => {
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
    return `Storage volume ${storageVolumeName(plan, server)} (${sizeText}, ${copyText}): deleted with all files on it.`;
  });
}

/**
 * The confirmation's line for each server of an app with extra servers, by name (none without):
 * any deleted storage volume is listed FIRST with its size and newest off-site copy date (or
 * "no off-site copy"), then what happens to each server.
 */
export function serverLines(
  plan: DeployPlan,
  snapshots: readonly ServerSnapshot[] = [],
  options: {
    changes?: readonly ResourceChange[];
    offsiteCopyDates?: Readonly<Record<string, string | "unknown" | undefined>>;
    recordedSizes?: Readonly<Record<string, number | undefined>>;
  } = {},
): string[] {
  const dropped = droppedSnapshots(plan, snapshots);
  if (!hasExtraServers(plan) && dropped.length === 0) return [];
  const volumeLines = storageVolumeLines(plan, options);
  const snapshot = (server: string) =>
    snapshots.some((s) => s.server === server && s.wanted)
      ? "a snapshot of it is taken first"
      : "OpsCrew takes no snapshot of it";
  const app = plan.target.provider;
  const appTexts = isCloudProvider(app) ? destroyTexts(app) : undefined;
  const appLine =
    appTexts === undefined
      ? `Server ${APP_SERVER}: the app, its private network and OpsCrew's records of them are removed; your server stays.`
      : `Server ${APP_SERVER}: the ${appTexts.displayName} ${appTexts.noun} ${plan.app.name} ${goes(app)}${dataOn(plan, APP_SERVER)}; ${snapshot(APP_SERVER)}.`;
  const cloud = new Map(extraCloudServers(plan).map((server) => [server.name, server]));
  return [
    ...volumeLines,
    appLine,
    ...(plan.servers ?? []).map(({ name }) => {
      const server = cloud.get(name);
      if (server === undefined) {
        return `Server ${name}: OpsCrew's services, the private network and OpsCrew's setup are removed; your server stays.`;
      }
      const texts = destroyTexts(server.provider);
      return `Server ${name}: the ${texts.displayName} ${texts.noun} ${server.resource} ${goes(server.provider)}${dataOn(plan, name)}; ${snapshot(name)}.`;
    }),
    ...dropped.map((server) => {
      const texts = destroyTexts(server.provider);
      const resource = server.name ?? cloudServerName(plan, server.server);
      return `Server ${server.server} (removed from plan.yaml, still in the state): the ${texts.displayName} ${texts.noun} ${resource} ${goes(server.provider)}; ${snapshot(server.server)}.`;
    }),
  ];
}

/**
 * After the app's typed name, each extra cloud server the confirmed teardown deletes (its module
 * in `preview.resources`, including any server dropped from `plan.yaml` while still in the state)
 * needs its own typed name, its name at the provider (`<app>-<name>` or the name in the state):
 * `confirm` is asked again with that name and `server` set. A name not typed stops with nothing
 * changed.
 */
export async function confirmExtraServers(
  scope: DeletionScope,
  plan: DeployPlan,
  preview: DestroyPreview,
  confirm: DestroyOptions["confirm"],
  snapshots?: readonly ServerSnapshot[],
): Promise<void> {
  const fromPlan = extraCloudServers(plan);
  const fromState: ExtraCloudServer[] =
    snapshots !== undefined
      ? droppedSnapshots(plan, snapshots).map((snapshot) => ({
          name: snapshot.server,
          provider: snapshot.provider,
          resource: snapshot.name ?? cloudServerName(plan, snapshot.server),
          module: snapshot.module,
          backups: snapshot.data.backups,
        }))
      : droppedExtraServers(plan, { changes: preview.resources });
  for (const server of [...fromPlan, ...fromState]) {
    if (!preview.resources.some((change) => change.address.startsWith(server.module))) continue;
    const texts = destroyTexts(server.provider);
    await confirmDeletion(
      scope,
      {
        ...preview,
        name: server.resource,
        server: server.name,
        confirmPrompt:
          cancelTerm(server.provider) === undefined
            ? `Type ${server.resource} to delete server ${server.name} (the ${texts.displayName} ${texts.noun} ${server.resource}) and everything on it (anything else cancels)`
            : `Type ${server.resource} to cancel server ${server.name} (the ${texts.displayName} ${texts.noun} ${server.resource}, billed until the end of its term) and everything on it; ${goneAtTermEnd(server.provider)} (anything else stops with nothing changed)`,
      },
      confirm,
    );
  }
  for (const volumeServer of deletedStorageVolumes(preview.resources)) {
    const volName = storageVolumeName(plan, volumeServer);
    const plannedSize = plan.servers?.find((s) => s.name === volumeServer)?.storage?.volumeGb;
    const sizeNote = plannedSize !== undefined ? ` (${plannedSize} GB)` : "";
    await confirmDeletion(
      scope,
      {
        ...preview,
        name: volName,
        server: `${volumeServer}-volume`,
        confirmPrompt: `Type ${volName} to delete storage volume ${volName}${sizeNote} and ALL files on it (anything else cancels)`,
      },
      confirm,
    );
  }
}

/** The host adapter for the user's own servers: the services' fake in tests, else ssh-host's. */
export function hostAdapter(services: DestroyServices): HostAdapterApi {
  return boundHostAdapter(services.own?.host);
}

/** True when a new login on the server `name` works (`plan`'s address for it), for the safety switch. */
function loginWorks(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  services: DestroyServices,
): () => Promise<boolean> {
  if (services.own?.verifyLogin !== undefined) return services.own.verifyLogin;
  return async () => {
    const { remote } = await loginShell(deps, plan, name, services, { fresh: true });
    return (await remote.run("true", { timeoutMs: 30_000 })).exitCode === 0;
  };
}

/**
 * With public SSH closed (`network.publicSsh: false`), opens it again on each of `servers` (the
 * user's own servers whose private network the teardown removes) before any network is removed,
 * since removing a network deletes the SSH rule on its interface: one `public-ssh` host plan per
 * server, reached over the private network and approved by its hash, under the safety switch, to
 * the allow-list the plan held before it closed (`reopenedPlan`). Then `opscrew/plan.yaml` says
 * public SSH is open with that allow-list, every later connection goes to the public address, and
 * the plans' approvals are recorded in it. Returns the plan as written; `plan` itself without
 * closed SSH or such a server.
 */
export async function reopenPublicSsh(
  deps: PhaseDeps,
  plan: DeployPlan,
  servers: readonly string[],
  services: DestroyServices,
): Promise<DeployPlan> {
  if (plan.network?.publicSsh !== false || servers.length === 0) return plan;
  const open = reopenedPlan(plan);
  const allowedCidrs = open.security.sshAllowedCidrs;
  const adapter = hostAdapter(services);
  const outcomes: HostPlanOutcome[] = [];
  for (const name of servers) {
    const shell = await serverShell(deps, plan, name, services);
    const facts = await adapter.inspect(shell.remote);
    const hostPlan = publicSshHostPlan(plan, name, facts, {
      open: true,
      allowedCidrs,
      sshPort: networkSshPort(facts, shell.login.port),
      cloudServer: false,
      command: COMMAND,
    });
    const where = `server ${name}`;
    const outcome = await approveAndApplyHostPlan(deps, {
      plan: hostPlan,
      remote: shell.remote,
      apply: adapter.apply,
      verifyLogin: loginWorks(deps, open, name, services),
      title: `Open SSH on server ${name} again before its private network is removed`,
      server: where,
      planOf: where,
      upToDate: `SSH is open on server ${name} already.`,
      command: COMMAND,
      phase: "provision",
      intro: [
        `Public SSH is closed, and removing the private network deletes the SSH rule on its interface, so OpsCrew opens SSH on server ${name} to ${listText(allowedCidrs)} first. Nothing is removed yet.`,
      ],
      refused: {
        message: `SSH on server ${name} was not opened again, so nothing was removed.`,
        hint: SHOWS_PLAN_AGAIN,
      },
      secrets: async () => ({}),
    });
    outcomes.push(outcome);
  }
  const opened = withApprovals(open, outcomes);
  await writePlan(deps, deps.paths.files.plan, opened);
  deps.reporter.info(
    "Public SSH is open again on the servers whose private network the teardown removes; opscrew/plan.yaml says so.",
  );
  return opened;
}

/**
 * The project's repository (its remote `origin`), so the host plans never touch another
 * repository's runner; none without such a remote (they then leave every runner, and say so).
 */
export async function project(deps: PhaseDeps): Promise<{ repositoryUrl?: string }> {
  const place = await knownPlace(deps);
  return place === undefined ? {} : { repositoryUrl: repositoryUrl(place) };
}

/**
 * On each extra server the user owns, OpsCrew's part goes and what was there before stays (FR-1812):
 * the teardown host plan (the app's services and their files, the private network's interface and
 * filter, the app's record; its data only with `deleteData`), then, unless another OpsCrew app
 * still uses the server, the undo host plan (OpsCrew's setup from its record). Each is shown,
 * approved by its hash with `allowDestroy` and the typed app name, and applied through the host
 * adapter under the safety switch. Returns the approvals.
 */
export async function removeExtraOwnServers(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { deleteData: boolean; services: DestroyServices },
): Promise<ApprovalRecord[]> {
  const names = extraOwnServers(plan);
  if (names.length === 0) return [];
  const { services } = options;
  const app = plan.app.name;
  const adapter = hostAdapter(services);
  const repository = await project(deps);
  const approvals: ApprovalRecord[] = [];
  for (const name of names) {
    const shell = await serverShell(deps, plan, name, services);
    const where = `server ${name}`;
    const step = {
      remote: shell.remote,
      apply: adapter.apply,
      verifyLogin: loginWorks(deps, plan, name, services),
      server: where,
      planOf: where,
      command: COMMAND,
      phase: "provision" as const,
      allowDestroy: true,
      confirmPhrase: app,
      secrets: async () => ({}),
    };
    deps.reporter.step(`Reading server ${name}`);
    const facts: HostFacts = await adapter.inspect(shell.remote);
    // Before this server's first change, so that one run after the update finishes all of it.
    const newer = tuningStopsRemoval(facts, app);
    if (newer !== undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew can't remove ${app} from server ${name} yet, so it removed nothing from it. ${newer.message}`,
        { hint: newer.hint },
      );
    }
    const teardown = planTeardown(
      facts,
      { deleteData: options.deleteData, app, projectId: deps.paths.projectId, ...repository },
      COMMAND,
    );
    const changes = teardown.steps.filter((item) => item.state === "change").length;
    const removed = await approveAndApplyHostPlan(deps, {
      ...step,
      plan: teardown,
      title: `Remove ${app}'s services and private network from server ${name} (${plural(changes, "change")})`,
      upToDate: `Nothing of ${app} is left on server ${name}.`,
      intro: [
        options.deleteData
          ? `This removes ${app}'s services from server ${name}, including their data, and the private network's interface and filter.`
          : `This removes ${app}'s services from server ${name} and the private network's interface and filter; their data stays.`,
        "Your server itself stays.",
      ],
      refused: {
        message: `The removal of ${app} from server ${name} was not approved, so nothing on it was changed.`,
        hint: SHOWS_PLAN_AGAIN,
      },
      auditAs: "host teardown",
    });
    if (removed.approval !== undefined) approvals.push(removed.approval);
    const after = removed.applied ? await adapter.inspect(shell.remote) : facts;
    const others = otherActiveApps(after.apps, "").map((record) => record.app);
    if (others.length > 0) {
      deps.reporter.info(
        `OpsCrew's setup stays on server ${name}: the OpsCrew ${others.length === 1 ? "app" : "apps"} ${listText(others.map((other) => `"${other}"`))} still ${others.length === 1 ? "uses" : "use"} it.`,
      );
      continue;
    }
    const planServer = plan.servers?.find((s) => s.name === name);
    const undo = planUndo(
      after,
      {
        ...repository,
        ...(planServer?.storage !== undefined
          ? {
              storage: {
                app,
                dir: storageFolder(plan, name)?.root ?? STORAGE_MOUNT,
                deleteData: options.deleteData,
              },
            }
          : {}),
      },
      COMMAND,
    );
    const undoChanges = undo.steps.filter((item) => item.state === "change").length;
    const undone = await approveAndApplyHostPlan(deps, {
      ...step,
      plan: undo,
      title: `Undo OpsCrew's changes to server ${name} (${plural(undoChanges, "change")})`,
      upToDate: `OpsCrew's changes to server ${name} are undone already.`,
      intro: [
        `This reverses what OpsCrew changed on server ${name}, from its record in /etc/opscrew/host.json, and leaves alone anything OpsCrew did not install. Docker stays installed. SSH and firewall changes are undone under a safety switch.`,
        "Your server itself stays.",
      ],
      refused: {
        message: `Undoing OpsCrew's changes to server ${name} was not approved; ${app} is removed from it, and OpsCrew's setup stays.`,
        hint: SHOWS_PLAN_AGAIN,
      },
      auditAs: "host undo",
    });
    if (undone.approval !== undefined) approvals.push(undone.approval);
    if (planServer?.storage !== undefined) {
      await removeStorageServerRecord(deps.paths, name);
    }
    deps.reporter.success(`Removed what OpsCrew installed on server ${name}; the server stays.`);
  }
  return approvals;
}

/**
 * After the teardown deleted the extra cloud servers: their addresses leave this computer's server
 * record and their host keys OpsCrew's known_hosts. The user's own servers keep their logins, as
 * the app's own server does.
 */
export async function forgetExtraCloudServers(
  deps: PhaseDeps,
  plan: DeployPlan,
  snapshots?: readonly ServerSnapshot[],
): Promise<void> {
  const names = [
    ...new Set([
      ...extraCloudServers(plan).map((server) => server.name),
      ...droppedSnapshots(plan, snapshots).map((snapshot) => snapshot.server),
    ]),
  ];
  if (names.length === 0) return;
  const record = await readServerAddresses(deps.paths);
  const addresses = names.flatMap((name) => {
    const address = record.servers?.[name];
    return address === undefined ? [] : [address.ipv4, address.ipv6];
  });
  await forgetHostKeys(deps, addresses);
  await updateServerAddresses(deps.paths, ({ servers, ...rest }) => {
    const kept = Object.fromEntries(
      Object.entries(servers ?? {}).filter(([name]) => !names.includes(name)),
    );
    return Object.keys(kept).length === 0 ? rest : { ...rest, servers: kept };
  });
  for (const name of names) {
    await removeStorageServerRecord(deps.paths, name);
  }
}
