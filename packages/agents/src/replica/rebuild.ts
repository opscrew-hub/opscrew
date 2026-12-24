/**
 * `opscrew db replica rebuild [<db>]` (feature 057, plan 21., design 7.): a standby copied again
 * from scratch, after its slot was `lost`, after a promotion (the old primary becomes the standby)
 * or after a whole-server restore of either server. One `remote-exec` approval with
 * `allowDestroy` and the standby's server typed; then `fence` (an old primary) and the end of the
 * hold its promotion may have left on a server that was off when it ended, `clearStandby`,
 * `copyStandby` and the wait for `streaming`, each audited, and the record written without
 * `fencedAt`. `clearStandby` can't tell a standby from a primary, so it runs only on the server
 * `deployment.replicas` records as the standby or as the fenced old primary
 * ({@link requireClearable}).
 */
import {
  canonicalJson,
  HOLD_FILE,
  listText,
  OpsCrewError,
  realSleep,
  sha256Hex,
} from "@opscrew/core";
import { checkEnvironmentKey, serverDataFolder } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  postgresPooler,
  type ReplicaRecord,
  readArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { failureReason } from "../destroy/deletion";
import { commandFlags } from "../environments/choice";
import { confirmedServices, type MoveShell, moveShell } from "../move/shells";
import { setupGitHub } from "../provision/credentials";
import type { ProvisionServices } from "../provision/types";
import { sizeText } from "../retarget/texts";
import { hasDeployment, requireGitRepo, serverWords, writePlanIfChanged } from "../shared";
import { releaseHold } from "../shared/app-hold";
import { deployPauseOf } from "../shared/deploy-pause";
import { refuseMailServer } from "../shared/mail-server";
import { refuseDatabaseOnCloud } from "../shared/managed-cloud";
import { typedApprovalRefused } from "../snapshot/restore-checks";
import {
  copyAndWait,
  primaryServer,
  type ReplicatedService,
  reachableHint,
  readPrimary,
  readStandby,
  replicaMajor,
  replicatedServices,
  runAudited,
  STREAMING_WAIT_MS,
  standbyCopyOf,
  withReplicaRecord,
} from "./bootstrap";
import {
  clearStandby,
  copyStandby,
  fence,
  PROMOTE_COMMAND,
  REBUILD_COMMAND,
  type ServerCommand,
  type StandbyCopy,
  shownCommand,
} from "./commands";
import { pauseOwner } from "./left-over";

/** What `opscrew db promote` and `opscrew db replica rebuild` take. */
export interface ReplicaCommandOptions {
  /** The database (`opscrew db promote <db>`); needed only when several have a replica. */
  db?: string;
  /** The servers' shells, GitHub and the clock of the waits (each defaults to the real one). */
  services?: ProvisionServices;
}

/**
 * The PostgreSQL service with a standby that `db` names, or the only one when `db` is not given.
 * @throws OpsCrewError `PHASE_PRECONDITION`, changing nothing, when no database has a replica,
 * `db` names none of them, or several have one and `db` is not given.
 */
export function chooseReplica(plan: DeployPlan, db: string | undefined): ReplicatedService {
  const replicated = replicatedServices(plan);
  const names = replicated.map((service) => service.name);
  if (db !== undefined) {
    const found = replicated.find((service) => service.name === db);
    if (found !== undefined) return found;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${db} is no PostgreSQL with a replica in opscrew/plan.yaml. Nothing was changed.`,
      {
        hint:
          names.length > 0
            ? `Name one of ${names.join(", ")}.`
            : "Add `replica` to the database first: see the guide's Read replicas and a standby.",
      },
    );
  }
  const [only, ...more] = replicated;
  if (only !== undefined && more.length === 0) return only;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    only === undefined
      ? "No database in opscrew/plan.yaml has a replica. Nothing was changed."
      : `More than one database has a replica (${names.join(", ")}). Nothing was changed.`,
    {
      hint:
        only === undefined
          ? "Add `replica` to the database first: see the guide's Read replicas and a standby."
          : `Name the database, for example \`npx opscrew db promote ${only.name}\`.`,
    },
  );
}

/** Stops `command` for a mail server, whose database is mailcow's own. */
export function refuseMailReplica(plan: DeployPlan, command: string): void {
  refuseMailServer(
    plan,
    command,
    "mailcow runs its own database, without a standby",
    "`opscrew snapshot` keeps copies of the mail server's data.",
  );
}

/**
 * `command` as the user runs it again: the database when they named it, then the app's and the
 * environment's flags.
 */
export async function againCommand(
  deps: Pick<PhaseDeps, "paths">,
  command: string,
  db: string | undefined,
): Promise<string> {
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  return `${command}${db === undefined ? "" : ` ${db}`}${flags}`;
}

/**
 * The guard before any data is deleted: `service`'s standby is rebuilt only on `replica.server`,
 * never the primary's own server (as the plan places it, and as `deployment.placement` records
 * it), and when `deployment.replicas.<db>` records a standby, only on the server it records, as
 * the standby or as the fenced old primary. Without a record (a first copy that failed or never
 * streamed), the rebuild's live look ({@link requireStandbyLive}) comes next. Returns the record.
 * @throws OpsCrewError `PHASE_PRECONDITION` for any other server, before anything is read or
 * deleted.
 */
export function requireClearable(
  plan: DeployPlan,
  service: ReplicatedService,
  again: string,
): ReplicaRecord | undefined {
  const { name: db, replica } = service;
  const record = plan.deployment.replicas?.[db];
  const primary = primaryServer(service);
  const placed = plan.deployment.placement?.[db] ?? primary;
  if (record === undefined && replica.server !== primary && replica.server !== placed) {
    return undefined;
  }
  if (
    record === undefined ||
    record.server !== replica.server ||
    replica.server === primary ||
    replica.server === placed
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      record === undefined
        ? `${serverWords(replica.server)} holds ${db}'s primary, so OpsCrew deletes nothing there. Nothing was changed.`
        : `OpsCrew deletes ${db}'s data only on the server deployment.replicas.${db} records as its standby or its stopped old primary (${serverWords(record.server)}), and ${serverWords(replica.server)} is not that one, or holds the primary. Nothing was changed.`,
      {
        hint:
          record === undefined
            ? `Check ${db}'s server and replica.server in opscrew/plan.yaml (\`git pull\` for the latest), then run \`${again}\` again.`
            : `Set ${db}'s replica.server in opscrew/plan.yaml back to ${record.server}, then run \`${again}\` again.`,
      },
    );
  }
  return record;
}

/**
 * Refuses a rebuild while the deploys are paused for `service`'s promotion, or one that names no
 * database: `opscrew provision` knows a promotion whose files it may publish by the fence in the
 * record, which a rebuild removes, so it would refuse from then on.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before anything is read on a server or deleted.
 */
async function requirePublished(
  deps: PhaseDeps,
  plan: DeployPlan,
  service: ReplicatedService,
  record: ReplicaRecord | undefined,
  again: string,
  services: ProvisionServices,
): Promise<void> {
  // Only an app on GitHub has a promotion, or its pause.
  if (plan.cicd.provider !== "github-actions") return;
  const db = service.name;
  const github = await setupGitHub(deps, await requireGitRepo(deps), services);
  const pause = await deployPauseOf(github, plan);
  if (pause?.reason !== "promote" || (pause.db !== undefined && pause.db !== db)) return;
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const publish = `\`opscrew provision${flags}\` until it has resumed the deploys, then run \`${again}\` again`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The deploys of ${checkEnvironmentKey(plan)} are paused since ${pause.since} for ${pauseOwner(pause)}, and until its files are published OpsCrew needs the record of the old primary that a rebuild replaces. Nothing was changed.`,
    {
      hint:
        record?.fencedAt === undefined
          ? `Finish or end the promotion with \`${PROMOTE_COMMAND} ${db}${flags}\` first. If it finished, run ${publish}. If the standby no longer answers and no promotion finished, end the promotion by hand, as OpsCrew's databases guide shows under "Switching to the standby".`
          : `Run ${publish}.`,
    },
  );
}

/**
 * The live look before a standby that isn't fenced is cleared, since the plan may be out of date:
 * `db` on `shell`'s server must be stopped, or in recovery (`pg_is_in_recovery()`, read-only, as
 * the readings read it). A database there that answers as a primary is refused.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a primary, before any approval; `COMMAND_FAILED`
 * when the server, its Docker or its database can't be read.
 */
export async function requireStandbyLive(
  shell: MoveShell,
  plan: DeployPlan,
  db: string,
  again: string,
): Promise<void> {
  if (!(await confirmedServices(shell, plan, again)).includes(db)) return;
  const reading = await readStandby(shell, { app: plan.app.name, db });
  if (reading.inRecovery) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${db} on ${serverWords(shell.name)} answers as a primary (pg_is_in_recovery() is false), though opscrew/plan.yaml records it as ${db}'s standby: this plan may be out of date. OpsCrew deletes nothing there. Nothing was changed.`,
    {
      hint: `Pull the latest opscrew/plan.yaml (\`git pull\`) and check where ${db} runs with \`npx opscrew status\`, then run \`${again}\` again.`,
    },
  );
}

/** A rebuild, planned: what it runs where, and the lines its approval shows. */
export interface RebuildPlan {
  service: ReplicatedService;
  /** `deployment.replicas.<db>`; absent for a standby provision never recorded. */
  record?: ReplicaRecord;
  copy: StandbyCopy;
  /** The standby's server, and the primary's. */
  standby: string;
  primary: string;
  /** `fence` on the standby's server: set when the record is the fenced old primary. */
  fence?: ServerCommand;
  /** With `fence`: the servers its promotion may still hold, the standby's first. */
  holdServers?: string[];
  clear: ServerCommand;
  /** The database's size as the primary was read, when it was. */
  sizeBytes?: number;
  /** The command that runs it again. */
  again: string;
  /** What the approval shows (without the typed name), and what its hash covers. */
  lines: string[];
  /** The commands and servers the hash binds. */
  binding: unknown;
}

/**
 * The rebuild of `service`'s standby, after {@link requireClearable}: its commands and lines;
 * `sizeBytes` is the primary's database size when it was read.
 */
export function planRebuild(
  plan: DeployPlan,
  service: ReplicatedService,
  again: string,
  sizeBytes?: number,
): RebuildPlan {
  const record = requireClearable(plan, service, again);
  const { name: db, replica } = service;
  const target = { app: plan.app.name, db };
  const copy = standbyCopyOf(plan, service);
  const standby = replica.server;
  const primary = primaryServer(service);
  const fenced =
    record?.fencedAt === undefined
      ? undefined
      : fence({ ...target, pooler: postgresPooler(service) });
  const clear = clearStandby(target);
  const { onPrimary, onStandby } = copyStandby(copy);
  const [s, p] = [serverWords(standby), serverWords(primary)];
  // Every server the promotion may have held, this one first and the app's own last: it holds the
  // controllers.
  const holdServers = [
    ...new Set([standby, ...(plan.servers ?? []).map((server) => server.name)]),
  ].filter((server) => server === standby || server !== APP_SERVER);
  if (standby !== APP_SERVER) holdServers.push(APP_SERVER);
  const lines = [
    `The standby of ${db} on ${s} is copied again from ${db} on ${p}${sizeBytes === undefined ? "" : ` (${sizeText(sizeBytes)})`}, over the private network. ${db} on ${p} keeps running.`,
    ...(record === undefined
      ? [
          `${s} holds a standby of ${db} that provision never recorded (a first copy that failed part way or never streamed). Everything in its data folder is deleted first.`,
        ]
      : record.fencedAt === undefined
        ? [`Everything in ${db}'s data folder on ${s} is deleted first.`]
        : [
            `${s} holds ${db}'s old primary, stopped since a promotion (${record.fencedAt}). Its data is deleted first, with the writes the standby never got before the promotion: to keep them, copy its folder first, as the guide shows.`,
            `On ${s}, as deploy (stops ${db} again, with its restart off):`,
            ...shownCommand(fenced as ServerCommand),
            `If that promotion still holds the app on ${listText(holdServers.map(serverWords))} (${HOLD_FILE} in its folder begins with promotion ${db}: when a server was off as it ended), OpsCrew ends that hold. Any other hold stays.`,
          ]),
    `On ${s}, as deploy (stops ${db} and deletes everything in its data folder ${serverDataFolder(plan, db)}):`,
    ...shownCommand(clear),
    `On ${p}, as deploy (drops the replication slot ${copy.slot} when no standby uses it):`,
    ...shownCommand(onPrimary),
    `On ${s}, as deploy (copies ${db} with pg_basebackup in a one-off container of the same image, logged in as replicator with the password the container reads from its env file, then starts ${db} on the copy):`,
    ...shownCommand(onStandby),
    `Then OpsCrew waits up to ${STREAMING_WAIT_MS / 60_000} minutes for the standby to stream, and records it in deployment.replicas.${db} in opscrew/plan.yaml.`,
  ];
  return {
    service,
    ...(record === undefined ? {} : { record }),
    copy,
    standby,
    primary,
    ...(fenced === undefined ? {} : { fence: fenced, holdServers }),
    clear,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
    again,
    lines,
    binding: {
      rebuild: db,
      standby,
      primary,
      ...(fenced === undefined ? {} : { endHold: `promotion ${db}`, onServers: holdServers }),
      commands: [
        ...(fenced === undefined ? [] : [{ server: standby, command: fenced }]),
        { server: standby, command: clear },
        { server: primary, command: onPrimary },
        { server: standby, command: onStandby },
      ],
    },
  };
}

/** What {@link runRebuild} reaches the servers with. */
export interface RebuildSteps {
  shell: (server: string) => Promise<MoveShell>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/**
 * The approved rebuild `rebuild`: on the standby's server `fence` (an old primary), the end of the
 * promotion's hold on every server that answers, and `clearStandby`, then the copy and the wait (`copyAndWait`), each audited; then `plan` with the
 * standby recorded without `fencedAt`, written to `opscrew/plan.yaml` and returned.
 * @throws OpsCrewError `COMMAND_FAILED` when a step fails or the standby does not stream in time.
 */
export async function runRebuild(
  deps: PhaseDeps,
  plan: DeployPlan,
  rebuild: RebuildPlan,
  steps: RebuildSteps,
): Promise<DeployPlan> {
  const { service, copy, again } = rebuild;
  const db = service.name;
  const standby = await steps.shell(rebuild.standby);
  const primary = await steps.shell(rebuild.primary);
  deps.reporter.step(`Emptying the standby of ${db} on ${serverWords(standby.name)}`);
  if (rebuild.fence !== undefined) {
    await runAudited(deps, standby, rebuild.fence, {
      action: `fence the old primary ${db} before its rebuild`,
      phase: "provision",
      failed: `Could not stop the old primary ${db}`,
      hint: reachableHint(standby.name, again),
    });
    // The promotion is recorded as finished, so nothing else would end what it left on a server.
    for (const server of rebuild.holdServers ?? []) {
      try {
        const on = server === standby.name ? standby : await steps.shell(server);
        await releaseHold(deps, on, plan, { by: "promotion", what: db, again }, { runs: true });
      } catch (error) {
        // The rebuild needs only the standby's server; another may be gone for good.
        if (server === standby.name) throw error;
        deps.reporter.warn(
          `${failureReason(error)}. If the promotion of ${db} still holds the app there, deploys, restores and \`opscrew start\` refuse on that server: once it answers, run \`${again.replace(REBUILD_COMMAND, PROMOTE_COMMAND)}\` and don't approve its plan, and OpsCrew asks whether to end that hold.`,
        );
        continue;
      }
      await deps.audit.append({
        kind: "remote-exec",
        actor: "opscrew",
        action: `end the hold of the promotion of ${db}`,
        phase: "provision",
        target: `server ${server}`,
        decision: "approved",
      });
    }
  }
  await runAudited(deps, standby, rebuild.clear, {
    action: `delete the data of ${db}'s standby for its rebuild`,
    phase: "provision",
    failed: `Could not empty the data folder of ${db}`,
    hint: reachableHint(standby.name, again),
  });
  const record = await copyAndWait(
    {
      deps,
      copy,
      primary,
      standby,
      ...(rebuild.sizeBytes === undefined ? {} : { sizeBytes: rebuild.sizeBytes }),
      phase: "provision",
      again,
      fromScratch: true,
      sleep: steps.sleep,
      now: steps.now,
    },
    replicaMajor(service),
  );
  const next = withReplicaRecord(plan, db, record);
  await writePlanIfChanged(deps, next);
  await deps.audit.append({
    kind: "phase",
    actor: "opscrew",
    action: `record the rebuilt standby of ${db}`,
    phase: "provision",
    target: `server ${rebuild.standby}`,
    detail: `it streams from ${rebuild.primary}; PostgreSQL ${record.major}`,
  });
  deps.reporter.success(
    `The standby of ${db} on ${serverWords(rebuild.standby)} was copied again and streams from ${serverWords(rebuild.primary)}.`,
  );
  return next;
}

/** The shells and waits of `services` (each defaulting to the real one). */
export function rebuildSteps(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote" | "sleep" | "now">,
): RebuildSteps {
  return {
    shell: (server) => moveShell(deps, plan, services, server),
    sleep: services.sleep ?? realSleep,
    now: services.now ?? Date.now,
  };
}

/**
 * `opscrew db replica rebuild [<db>]` on the environment `deps` belong to: the standby checked
 * ({@link requireClearable}), the primary read (the copy's size), one `remote-exec` approval with
 * `allowDestroy` and the standby's server name typed, then {@link runRebuild}. Returns the plan as
 * written.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a refusal (nothing changed), `APPROVAL_REFUSED`
 * when not approved (nothing changed), `COMMAND_FAILED` when a read or step fails.
 */
export async function rebuildReplica(
  deps: PhaseDeps,
  options: ReplicaCommandOptions = {},
): Promise<DeployPlan> {
  const services = options.services ?? {};
  const plan = await readArtifact("plan", deps.paths.files.plan);
  refuseMailReplica(plan, "opscrew db replica rebuild");
  refuseDatabaseOnCloud(plan, "copy a database's standby again");
  if (!hasDeployment(plan)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${checkEnvironmentKey(plan)} is not deployed, so it has no standby to copy again. Nothing was changed.`,
      { hint: "Run `npx opscrew provision` first." },
    );
  }
  const service = chooseReplica(plan, options.db);
  const again = await againCommand(deps, REBUILD_COMMAND, options.db);
  const record = requireClearable(plan, service, again);
  await requirePublished(deps, plan, service, record, again, services);
  const steps = rebuildSteps(deps, plan, services);
  if (record?.fencedAt === undefined) {
    await requireStandbyLive(await steps.shell(service.replica.server), plan, service.name, again);
  }
  const primary = await steps.shell(primaryServer(service));
  const reading = await readPrimary(primary, standbyCopyOf(plan, service));
  const rebuild = planRebuild(plan, service, again, reading.databaseBytes);
  const hash = sha256Hex(
    canonicalJson({
      app: plan.app.name,
      environment: deps.paths.environment,
      ...(rebuild.binding as object),
    }),
  );
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Copy the standby of ${service.name} on ${serverWords(rebuild.standby)} again, deleting its data there`,
    details: [
      ...rebuild.lines,
      `Typing ${rebuild.standby} approves it.`,
      `Rebuild hash: ${hash}`,
    ].join("\n"),
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: rebuild.standby,
  });
  if (!approval.approved) {
    throw typedApprovalRefused(
      `The standby of ${service.name} was not copied again`,
      approval.reason,
      again,
      rebuild.standby,
      hash,
    );
  }
  return runRebuild(deps, plan, rebuild, steps);
}
