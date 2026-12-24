/**
 * Provision and a PostgreSQL's standby (feature 057, plan 17., design 4.):
 * - before rendering, the slot's cap (`replica.maxSlotWalKeepGb`) filled in from the primary's
 *   disk, and the lines of provision's plan for a standby added or removed;
 * - after everything else, once the deploy turned replication on, the standby's first copy behind
 *   its own `remote-exec` approval, the wait for `streaming` and `deployment.replicas`; and for a
 *   removed standby, its slot dropped behind its approval and the record cleared.
 *
 * A plan without `replica` and without `deployment.replicas` makes no call and changes nothing.
 */
import { posix } from "node:path";
import type { ComputeCatalog, RemoteExec } from "@opscrew/contracts";
import { canonicalJson, realSleep, sha256Hex } from "@opscrew/core";
import { DEFAULT_MAX_SLOT_WAL_KEEP_GB } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  isCloudTarget,
  type PlanService,
  postgresReplica,
  type ReplicaRecord,
  replicaSlot,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { workflowBranch } from "../environments/branches";
import { type MoveShell, moveShell, runningServices } from "../move/shells";
import { providerProfile } from "../providers";
import {
  type CopyRun,
  copyAndWait,
  primaryReady,
  primaryServer,
  type ReplicatedService,
  readPrimary,
  readStandbyFolder,
  replicaMajor,
  replicatedServices,
  runAudited,
  STREAMING_WAIT_MS,
  standbyCopyOf,
  waitForStreaming,
  withReplicaRecord,
} from "../replica/bootstrap";
import {
  copyStandby,
  dropSlot,
  REBUILD_COMMAND,
  type ServerCommand,
  shownCommand,
} from "../replica/commands";
import type { PrimaryReading } from "../replica/readings";
import { sizeText } from "../retarget/texts";
import { hasDeployment, serverWords, writePlanIfChanged } from "../shared";
import { requestApproval } from "../shared/approvals";
import type { ProvisionServices } from "./types";

/** The command that copies the standby the first time. */
const PROVISION_COMMAND = "opscrew provision";

/** The most changes, in GB, the primary keeps for its standby, whatever its disk. */
const MAX_CAP_GB = DEFAULT_MAX_SLOT_WAL_KEEP_GB;

/** The share of the primary's disk the kept changes may take. */
const CAP_SHARE = 0.2;

/** The records of standbys the plan no longer has, with the service they belong to (if any). */
function removed(plan: DeployPlan): { db: string; record: ReplicaRecord; service?: PlanService }[] {
  return Object.entries(plan.deployment.replicas ?? {}).flatMap(([db, record]) => {
    const service = plan.services.find((s) => s.name === db);
    if (service?.enabled && postgresReplica(service) !== undefined) {
      return [];
    }
    return [{ db, record, ...(service?.enabled === true ? { service } : {}) }];
  });
}

/** The databases whose standby still has to be copied or whose removed standby still has its slot. */
export function replicasLeft(plan: DeployPlan): string[] {
  return [
    ...replicatedServices(plan)
      .filter((service) => plan.deployment.replicas?.[service.name] === undefined)
      .map((service) => service.name),
    ...removed(plan).map(({ db }) => db),
  ];
}

/** The provider of the server `name` (`app` or an extra server). */
function providerOf(plan: DeployPlan, name: string): string {
  if (name === APP_SERVER) return plan.target.provider;
  return plan.servers?.find((server) => server.name === name)?.target.provider ?? "own";
}

/** A provider in words: its name, or the host of a server the user owns. */
function providerWords(provider: string): string {
  return provider === "own"
    ? "your server's host"
    : providerProfile(provider as CloudProvider).displayName;
}

/** What {@link planReplicas} reads from. */
export interface ReplicaPlanInput {
  /** The provider's catalogue for `location`, as the disk check reads it. */
  catalogFor: (provider: CloudProvider, location: string) => Promise<ComputeCatalog>;
  /** The admin login's shell on a server the user owns (`app` or an extra one), when connected. */
  ownShell: (server: string) => RemoteExec | undefined;
  /** The deploy user's shell on one of the app's servers (`moveShell`). */
  shell: (server: string) => Promise<MoveShell>;
  /** `--plan-only`: the caps are shown, and `opscrew/plan.yaml` gets them from the run that applies. */
  planOnly?: boolean;
}

/**
 * The size in GB of the disk of the server `name`: a cloud server's type in the provider's
 * catalogue; a server the user owns, the file system of `/srv/data`; `undefined` when unknown.
 */
async function diskGb(
  plan: DeployPlan,
  name: string,
  input: ReplicaPlanInput,
): Promise<number | undefined> {
  const target =
    name === APP_SERVER
      ? plan.target
      : plan.servers?.find((server) => server.name === name)?.target;
  if (target === undefined) return undefined;
  if (isCloudTarget(target)) {
    const offers = await (await input.catalogFor(target.provider, target.location)).listOffers();
    return offers.find((offer) => offer.id === target.serverType)?.diskGb;
  }
  const remote = target.provider === "own" ? input.ownShell(name) : undefined;
  if (remote === undefined) return undefined;
  const result = await remote.run("df -Pk /srv/data", { timeoutMs: 30_000 });
  const kb = Number(result.stdout.trim().split("\n")[1]?.trim().split(/\s+/)[1]);
  return result.exitCode === 0 && Number.isFinite(kb) ? Math.floor(kb / 1024 ** 2) : undefined;
}

/**
 * `plan` with each standby's `maxSlotWalKeepGb` filled in where absent: the smaller of 10 and 20 %
 * of the primary's disk ({@link diskGb}), or 10 when the disk is unknown; with one line for each.
 */
async function withCaps(
  plan: DeployPlan,
  input: ReplicaPlanInput,
): Promise<{ plan: DeployPlan; lines: string[] }> {
  const lines: string[] = [];
  const services: PlanService[] = [];
  for (const service of plan.services) {
    const replica = postgresReplica(service);
    if (!service.enabled || replica === undefined || replica.maxSlotWalKeepGb !== undefined) {
      services.push(service);
      continue;
    }
    const primary = primaryServer(service);
    const disk = await diskGb(plan, primary, input);
    const cap =
      disk === undefined
        ? MAX_CAP_GB
        : Math.max(1, Math.min(MAX_CAP_GB, Math.floor(disk * CAP_SHARE)));
    const why =
      disk === undefined
        ? `OpsCrew can't tell the size of ${serverWords(primary)}'s disk, so it keeps the most, ${MAX_CAP_GB} GB`
        : `the smaller of ${MAX_CAP_GB} GB and 20 % of ${serverWords(primary)}'s ${disk} GB disk`;
    const keeps = `the primary keeps at most ${cap} GB of changes for a standby that fell behind (${why})`;
    lines.push(
      input.planOnly === true
        ? `${service.name}'s replica.maxSlotWalKeepGb is ${cap} in this plan: ${keeps}. --plan-only changes nothing, so the run that applies writes it into opscrew/plan.yaml.`
        : `OpsCrew set ${service.name}'s replica.maxSlotWalKeepGb to ${cap} in opscrew/plan.yaml: ${keeps}.`,
    );
    services.push({ ...service, replica: { ...replica, maxSlotWalKeepGb: cap } });
  }
  return { plan: lines.length === 0 ? plan : { ...plan, services }, lines };
}

/**
 * `plan` without the caps {@link planReplicas} filled in: each service whose standby had no
 * `maxSlotWalKeepGb` in `before` has none again (what a `--plan-only` run may write).
 */
export function withoutFilledCaps(plan: DeployPlan, before: DeployPlan): DeployPlan {
  const filled = new Set(
    before.services
      .filter((service) => {
        const replica = postgresReplica(service);
        return replica !== undefined && replica.maxSlotWalKeepGb === undefined;
      })
      .map((service) => service.name),
  );
  if (filled.size === 0) return plan;
  return {
    ...plan,
    services: plan.services.map((service) => {
      if (!filled.has(service.name) || service.replica === undefined) return service;
      const { maxSlotWalKeepGb: _filled, ...replica } = service.replica;
      return { ...service, replica };
    }),
  };
}

/**
 * The primary's readings for the standby `service` adds, or `undefined` for a database that does
 * not run yet (a new one: nothing to read, an empty copy).
 */
async function deployedReading(
  plan: DeployPlan,
  service: ReplicatedService,
  input: ReplicaPlanInput,
): Promise<PrimaryReading | undefined> {
  const primary = primaryServer(service);
  if (
    !hasDeployment(plan) ||
    (plan.deployment.placement?.[service.name] ?? APP_SERVER) !== primary
  ) {
    return undefined;
  }
  const shell = await input.shell(primary);
  if (!(await runningServices(shell, plan)).includes(service.name)) return undefined;
  return readPrimary(shell, standbyCopyOf(plan, service));
}

/** Bytes a day the primary writes: its WAL since the statistics' reset; `undefined` when unknown. */
function dailyBytes(reading: PrimaryReading, now: Date): number | undefined {
  if (reading.walSince === undefined) return undefined;
  const days = (now.getTime() - Date.parse(reading.walSince)) / 86_400_000;
  return days > 0 ? Math.round(reading.walBytes / days) : undefined;
}

/** Provision's plan lines for the standby `service` adds (it has no record yet). */
function addedLines(
  deps: Pick<PhaseDeps, "clock">,
  plan: DeployPlan,
  service: ReplicatedService,
  reading: PrimaryReading | undefined,
): string[] {
  const { name: db, replica } = service;
  const primary = primaryServer(service);
  const cap = replica.maxSlotWalKeepGb ?? MAX_CAP_GB;
  const size = reading === undefined ? undefined : sizeText(reading.databaseBytes);
  const lines = [
    `${db} gets a standby on ${serverWords(replica.server)}: a copy that follows ${db} on ${serverWords(primary)} over the private network, a few moments behind. The primary keeps at most ${cap} GB of changes for it (replica.maxSlotWalKeepGb); a standby further behind must be copied again with \`${REBUILD_COMMAND}\`.`,
    reading === undefined
      ? `After the first deploy, \`${PROVISION_COMMAND}\` copies ${db} to ${serverWords(replica.server)} once you approve it: the database is new, so the first copy is empty.`
      : `${db} restarts once (a few seconds) at the next deploy, to turn replication on. After that deploy, \`${PROVISION_COMMAND}\` copies ${db} (${size}) to ${serverWords(replica.server)} once you approve it.`,
  ];
  const from = providerOf(plan, primary);
  const to = providerOf(plan, replica.server);
  if (from === to) return lines;
  const daily = reading === undefined ? undefined : dailyBytes(reading, deps.clock.now());
  const volumes =
    reading === undefined
      ? "the first copy is of an empty database, and how much it changes a day is not known yet"
      : `the first copy moves ${size}, then about ${daily === undefined ? "an unknown amount" : sizeText(daily)} a day (${db}'s changes since ${reading.walSince?.slice(0, 10) ?? "its statistics were reset"})`;
  lines.push(
    `Cost: the replication traffic leaves ${providerWords(from)} for ${providerWords(to)}: ${volumes}. OpsCrew reads no traffic prices: compare these with ${providerWords(from)}'s traffic terms.`,
  );
  return lines;
}

/** Provision's plan line for a standby the plan no longer has. */
function removedLine(db: string, record: ReplicaRecord, service: PlanService | undefined): string {
  if (service === undefined) {
    return `OpsCrew forgets the standby of ${db} on ${serverWords(record.server)}: ${db} no longer runs.`;
  }
  return `The standby of ${db} on ${serverWords(record.server)} is removed: ${db} restarts once (a few seconds) at the next deploy to turn replication off, and \`${PROVISION_COMMAND}\` then drops its replication slot on ${serverWords(primaryServer(service))}, once you approve it.`;
}

/**
 * Before provision renders: `plan` with the standbys' caps filled in ({@link withCaps}), and the
 * lines of provision's plan for each standby added (reading a deployed primary's size and daily
 * changes, read-only) or removed. Nothing is read without `replica` or `deployment.replicas`.
 * @throws OpsCrewError `COMMAND_FAILED` when a deployed primary can't be read.
 */
export async function planReplicas(
  deps: Pick<PhaseDeps, "clock">,
  plan: DeployPlan,
  input: ReplicaPlanInput,
): Promise<{ plan: DeployPlan; lines: string[] }> {
  if (replicatedServices(plan).length === 0 && removed(plan).length === 0)
    return { plan, lines: [] };
  const capped = await withCaps(plan, input);
  const lines = [...capped.lines];
  for (const service of replicatedServices(capped.plan)) {
    if (capped.plan.deployment.replicas?.[service.name] !== undefined) continue;
    const reading = await deployedReading(capped.plan, service, input);
    lines.push(...addedLines(deps, capped.plan, service, reading));
  }
  for (const { db, record, service } of removed(capped.plan)) {
    lines.push(removedLine(db, record, service));
  }
  return { plan: capped.plan, lines };
}

/** The approval's hash: what it runs, where, for which app and environment. */
function commandsHash(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  step: string,
  commands: { server: string; command: ServerCommand }[],
): string {
  return sha256Hex(
    canonicalJson({
      replica: step,
      app: plan.app.name,
      environment: deps.paths.environment,
      commands,
    }),
  );
}

/** What a replica's step after the deploy reaches the servers with. */
interface ReplicaStep {
  deps: PhaseDeps;
  shell: (server: string) => Promise<MoveShell>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/**
 * The standby of `service` once the deploy turned replication on: refused (a warning) when its
 * record is fenced or the primary's slot is `lost`; recorded when it streams already. Otherwise
 * its data folder is read first: a finished copy (an earlier run whose wait ran out) is awaited
 * and recorded, its slot kept; files of a copy that failed part way are left to the rebuild (a
 * warning; its slot kept too); an empty folder is copied after one `remote-exec` approval, then
 * awaited and recorded. Returns the plan, with the record when one was made.
 * @throws PlanRefusedError when the copy is not approved (nothing runs); OpsCrewError
 * `COMMAND_FAILED` when a command fails or the standby does not stream in time.
 */
async function standbyStep(
  step: ReplicaStep,
  plan: DeployPlan,
  service: ReplicatedService,
): Promise<DeployPlan> {
  const { deps } = step;
  const { name: db, replica } = service;
  const record = plan.deployment.replicas?.[db];
  const standbyWords = serverWords(replica.server);
  if (record?.fencedAt !== undefined) {
    deps.reporter.warn(
      `OpsCrew does not copy ${db} to ${standbyWords}: that server holds ${db}'s old primary, stopped since a promotion (${record.fencedAt}). Run \`${REBUILD_COMMAND}\` to make it ${db}'s standby again.`,
    );
    return plan;
  }
  if (record !== undefined) return plan;
  const copy = standbyCopyOf(plan, service);
  const primary = await step.shell(primaryServer(service));
  const primaryWords = serverWords(primary.name);
  if (!(await primaryReady(primary, copy))) {
    deps.reporter.info(
      `The standby of ${db} on ${standbyWords} gets its copy once the deploy has turned replication on for ${db} on ${primaryWords}: merge the pull request with the deployment files, wait for the deploy to succeed, then run \`${PROVISION_COMMAND}\` again.`,
    );
    return plan;
  }
  const reading = await readPrimary(primary, copy);
  if (reading.slot?.walStatus === "lost") {
    deps.reporter.warn(
      `The standby of ${db} on ${standbyWords} can no longer catch up: ${primaryWords} dropped changes it still needed (its slot ${copy.slot} is lost), so OpsCrew does not copy it here. Run \`${REBUILD_COMMAND}\` to copy it again.`,
    );
    return plan;
  }
  const done: ReplicaRecord = { server: replica.server, major: replicaMajor(service) };
  const standby = await step.shell(replica.server);
  const run: CopyRun = {
    deps,
    copy,
    primary,
    standby,
    sizeBytes: reading.databaseBytes,
    phase: "provision",
    again: PROVISION_COMMAND,
    fromScratch: false,
    sleep: step.sleep,
    now: step.now,
  };
  const folder =
    reading.standby.state === "streaming" ? "copy" : await readStandbyFolder(deps, standby, copy);
  if (folder === "other") {
    deps.reporter.warn(
      `The data folder of ${db} on ${standbyWords} holds files but no finished copy (a copy that failed part way), so OpsCrew neither copies ${db} there nor drops its slot ${copy.slot} on ${primaryWords}. Run \`${REBUILD_COMMAND}\`: it empties the folder and copies ${db} again.`,
    );
    return plan;
  }
  if (reading.standby.state !== "streaming" && folder === "copy") {
    // A copy an earlier run made: its slot holds what it needs, so it is only awaited.
    deps.reporter.info(
      `The data folder of ${db} on ${standbyWords} holds a finished copy already, so OpsCrew waits for it to stream instead of copying again.`,
    );
    await waitForStreaming(run, done.major);
  } else if (folder === "empty") {
    const { onPrimary, onStandby } = copyStandby(copy);
    const hash = commandsHash(deps, plan, "copy", [
      { server: primary.name, command: onPrimary },
      { server: standby.name, command: onStandby },
    ]);
    await requestApproval(deps, {
      title: `Copy ${db} to its standby on ${standbyWords}`,
      details: [
        `${db} on ${primaryWords} is copied to its standby on ${standbyWords} over the private network (${sizeText(reading.databaseBytes)}). ${db} keeps running, and nothing on ${primaryWords} is deleted.`,
        `On ${primaryWords}, as deploy (drops the replication slot ${copy.slot} when a copy that failed left it unused):`,
        ...shownCommand(onPrimary),
        `On ${standbyWords}, as deploy (copies ${db} with pg_basebackup in a one-off container of the same image, logged in as replicator with the password the container reads from its env file, then starts ${db} on the copy):`,
        ...shownCommand(onStandby),
        `Then OpsCrew waits up to ${STREAMING_WAIT_MS / 60_000} minutes for the standby to stream, and records it in deployment.replicas.${db} in opscrew/plan.yaml.`,
      ].join("\n"),
      hash,
      refused: {
        plan: `copy of ${db} to its standby`,
        unchanged: "Nothing was changed on the servers.",
        again: PROVISION_COMMAND,
        scripted: false,
      },
    });
    await copyAndWait(run, done.major);
  }
  const next = withReplicaRecord(plan, db, done);
  await writePlanIfChanged(deps, next);
  await deps.audit.append({
    kind: "phase",
    actor: "opscrew",
    action: `record the standby of ${db}`,
    phase: "provision",
    target: `server ${replica.server}`,
    detail: `it streams from ${primary.name}; PostgreSQL ${done.major}`,
  });
  deps.reporter.success(`The standby of ${db} on ${standbyWords} streams from ${primaryWords}.`);
  deps.reporter.info(
    `The next \`${PROVISION_COMMAND}\` stores DATABASE_REPLICA_URL (and DB_READ_HOST and DB_READ_PORT where the app reads them) naming the standby, and the app gets them at the deploy after it. Merging that provision's pull request starts one only when it changes the deployment files, not opscrew/plan.yaml alone: otherwise run ${posix.basename(plan.cicd.workflowPath)} on ${workflowBranch(plan, "your default branch")} in GitHub Actions, or wait for the next push. Until then they name ${db} on ${primaryWords}.`,
  );
  return next;
}

/**
 * The slot of the standby the plan no longer has, dropped on the primary after one `remote-exec`
 * approval once no standby uses it, and its record cleared; while the standby still streams, it
 * waits for the deploy. Without the database, the record is cleared only.
 * @throws PlanRefusedError when the drop is not approved (nothing runs); OpsCrewError
 * `COMMAND_FAILED` when it fails.
 */
async function removalStep(
  step: ReplicaStep,
  plan: DeployPlan,
  db: string,
  record: ReplicaRecord,
  service: PlanService | undefined,
): Promise<DeployPlan> {
  const { deps } = step;
  const forget = async (detail: string) => {
    const next = withReplicaRecord(plan, db, undefined);
    await writePlanIfChanged(deps, next);
    await deps.audit.append({
      kind: "phase",
      actor: "opscrew",
      action: `forget the standby of ${db}`,
      phase: "provision",
      target: `server ${record.server}`,
      detail,
    });
    return next;
  };
  if (service === undefined) return forget(`${db} no longer runs`);
  const slot = replicaSlot({ name: db, replica: { server: record.server } });
  const target = { app: plan.app.name, db, server: record.server, slot };
  const primary = await step.shell(primaryServer(service));
  const primaryWords = serverWords(primary.name);
  const reading = await readPrimary(primary, target);
  if (reading.slot === undefined) return forget(`${primary.name} has no slot ${slot}`);
  if (reading.slot.active) {
    deps.reporter.info(
      `The standby of ${db} on ${serverWords(record.server)} still streams from ${primaryWords}, so its slot ${slot} stays until the deploy has turned replication off: merge the pull request with the deployment files, wait for the deploy to succeed, then run \`${PROVISION_COMMAND}\` again.`,
    );
    return plan;
  }
  const command = dropSlot({ app: plan.app.name, db, slot });
  await requestApproval(deps, {
    title: `Drop the replication slot of ${db}'s removed standby on ${primaryWords}`,
    details: [
      `The standby of ${db} on ${serverWords(record.server)} is removed. Its replication slot ${slot} on ${primaryWords} keeps changes for it, so OpsCrew drops it (only when no standby uses it). ${db}'s data is not touched.`,
      `On ${primaryWords}, as deploy:`,
      ...shownCommand(command),
      `Then deployment.replicas.${db} is cleared in opscrew/plan.yaml.`,
    ].join("\n"),
    hash: commandsHash(deps, plan, "drop-slot", [{ server: primary.name, command }]),
    refused: {
      plan: `drop of ${db}'s replication slot`,
      unchanged: "Nothing was changed on the servers.",
      again: PROVISION_COMMAND,
      scripted: false,
    },
  });
  deps.reporter.step(`Dropping the replication slot ${slot} of ${db} on ${primaryWords}`);
  await runAudited(deps, primary, command, {
    action: `drop the replication slot ${slot} of ${db}`,
    phase: "provision",
    failed: `Could not drop the replication slot ${slot} of ${db}`,
    hint: `Check that ${db} runs on ${primaryWords}, then run \`${PROVISION_COMMAND}\` again.`,
    detail: "its standby was removed",
    timeoutMs: 60_000,
  });
  const next = await forget("its slot was dropped");
  deps.reporter.success(`Dropped the replication slot of ${db}'s removed standby.`);
  return next;
}

/**
 * After everything else of provision: each standby's first copy (`standbyStep`), then each removed
 * standby's slot (`removalStep`). Returns the plan as written to `opscrew/plan.yaml`.
 */
export async function provisionReplicas(
  deps: PhaseDeps,
  input: { plan: DeployPlan; services: ProvisionServices },
): Promise<DeployPlan> {
  let { plan } = input;
  const { services } = input;
  const standbys = replicatedServices(plan);
  const gone = removed(plan);
  if (standbys.length === 0 && gone.length === 0) return plan;
  const step: ReplicaStep = {
    deps,
    shell: (server) => moveShell(deps, plan, services, server),
    sleep: services.sleep ?? realSleep,
    now: services.now ?? Date.now,
  };
  for (const service of standbys) plan = await standbyStep(step, plan, service);
  for (const { db, record, service } of gone) {
    plan = await removalStep(step, plan, db, record, service);
  }
  return plan;
}
