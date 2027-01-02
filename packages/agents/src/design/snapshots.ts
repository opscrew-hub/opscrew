/**
 * Design's snapshots (FR-2410, 024 plan.md 8.): on the user's own server, their Portainer or a
 * cloud provider that offers no automated backups through OpsCrew, where no provider backs the data
 * up, design proposes scheduled snapshots with the encrypted copy off the server when the interview
 * says the data matters, as it turns on a cloud provider's backups.
 */
import { listText } from "@opscrew/core";
import {
  drillSlotText,
  onSwarm,
  portainerSwarmScheduleStopReasons,
  serviceSpec,
  storageDrillName,
  storageDrillPartName,
} from "@opscrew/iac-templates";
import {
  type CloudProvider,
  type DeployPlan,
  type DeployProvider,
  isCloudProvider,
  isHostingTarget,
  isServerlessTarget,
  kubernetesDatabases,
  type Requirements,
  snapshotStopOf,
} from "@opscrew/plan-schema";
import { providerProfile } from "../providers";
import { planFile } from "../runners/words";
import {
  appStopsText,
  liveDatabaseFix,
  liveDatabaseProblem,
  liveDatabases,
  notCopiedText,
  releaseSnapshots,
  stoppedVolumes,
} from "../snapshot/folders";
import { dataServers } from "../snapshot/hosts";
import { backupsBucketName, offsitePriceText, offsiteText } from "../snapshot/offsite";
import {
  leftOutLine,
  nothingScheduledLine,
  scheduleCopiesNothing,
  scheduleText,
  undrilledLine,
} from "../snapshot/schedule";
import { swarmCopyHint } from "../snapshot/settings";
import { storageServerOf } from "../storage-server/provision";
import { scheduleStopsNote, withScheduleStops } from "./strategy";

/**
 * True where no provider backs the app's data up, so OpsCrew's snapshots are proposed for it: the
 * user's own server, Portainer, and a cloud provider without automated backups through OpsCrew
 * (`offering.providerBackups` false).
 */
export function noProviderBackups(provider: DeployProvider): boolean {
  return (
    provider === "own" ||
    provider === "portainer" ||
    (isCloudProvider(provider) && !providerProfile(provider).providerBackups)
  );
}

/** What design says of a cloud provider that offers no automated backups through OpsCrew. */
export function noProviderBackupsText(provider: CloudProvider): string {
  return `${providerProfile(provider).displayName} offers no automatic backups through OpsCrew: OpsCrew's own snapshots of the app's data (\`opscrew snapshot\`) cover it instead.`;
}

/** True on the targets where design proposes snapshots ({@link noProviderBackups}). */
function ownsData(plan: Pick<DeployPlan, "target">): boolean {
  return noProviderBackups(plan.target.provider);
}

/**
 * `plan` with its `snapshots`:
 * - none on a Docker Swarm in Portainer, with `deploy.snapshots: false` ({@link SWARM_SNAPSHOTS_LINE});
 * - on the same kind of target, the previous plan's (the user's, through `opscrew snapshot
 *   schedule|offsite`), on a Docker Swarm without its copy off the server ({@link droppedOffsiteLine});
 *   its schedule, or the one proposed after a change of target, stops the services the user named that
 *   the plan can have ({@link scheduleStopNote});
 * - after a change of target, the previous plan's off-server copy, whose bucket does not depend on
 *   the target, wherever snapshots can be (not this computer, a site, a hosting account, a preview
 *   environment or a Docker Swarm);
 * - and on an own server or a Portainer whose data matters (`dataCriticality` not `none`), with
 *   data to snapshot, design's proposal: weekly, the last 4 kept (unless that would copy nothing,
 *   {@link scheduleCopiesNothing}), and when the plan has no copy,
 *   one kept 90 days in the bucket `<app>-<env>-backups` on Cloudflare R2 when the domain is there
 *   (the other providers need a region, which only the user knows here).
 *
 * In the user's cluster: {@link withClusterSnapshots}.
 */
export function withDesignedSnapshots(
  plan: DeployPlan,
  previous: DeployPlan | undefined,
  requirements: Pick<Requirements, "dataCriticality">,
): DeployPlan {
  if (plan.target.provider === "kubernetes") return withClusterSnapshots(plan, previous);
  const { snapshots: _fresh, ...rest } = plan;
  if (previous !== undefined && previous.target.provider === plan.target.provider) {
    const kept = onSwarm(plan) ? withoutOffsite(previous.snapshots) : previous.snapshots;
    if (kept === undefined) return rest;
    const { schedule } = kept;
    return {
      ...rest,
      snapshots:
        schedule === undefined
          ? kept
          : { ...kept, schedule: withScheduleStops(plan, schedule, schedule.stop) },
    };
  }
  // A hosting account's snapshots are dumps the agent on the account takes (ADR 0030 D5).
  const allowed =
    plan.target.provider !== "localhost" &&
    !isServerlessTarget(plan.target) &&
    !isHostingTarget(plan.target) &&
    plan.environment?.previews === undefined;
  // OpsCrew makes no copy of a Swarm's snapshots off the server.
  const copies = allowed && !onSwarm(plan);
  const kept = copies ? previous?.snapshots?.offsite : undefined;
  const proposed =
    allowed &&
    ownsData(plan) &&
    requirements.dataCriticality !== "none" &&
    dataServers(plan).length > 0;
  // On Portainer Swarm, scheduled snapshots run without a Docker socket and cannot stop services;
  // only propose snapshots.schedule when no stop-required data is present (FR-11311).
  const portainerSwarmStopRequired =
    plan.target.provider === "portainer" &&
    plan.target.swarm === true &&
    portainerSwarmScheduleStopReasons({
      ...plan,
      snapshots: { ...plan.snapshots, schedule: {} },
    }).length > 0;
  const proposeSchedule = proposed && !portainerSwarmStopRequired && !scheduleCopiesNothing(plan);
  const r2 = plan.dns.provider === "cloudflare" && plan.dns.domain !== undefined;
  const offsite =
    kept ??
    (proposed && copies && r2
      ? { provider: "r2" as const, bucket: backupsBucketName(plan), days: 90 }
      : undefined);
  const snapshots = {
    ...(proposeSchedule
      ? {
          schedule: withScheduleStops(
            plan,
            { every: "weekly", keep: 4 },
            previous?.snapshots?.schedule?.stop,
          ),
        }
      : {}),
    ...(offsite === undefined ? {} : { offsite }),
  };
  return Object.keys(snapshots).length === 0 ? rest : { ...rest, snapshots };
}

/**
 * `plan` for the user's cluster with the snapshot settings of the previous plan it can have: all of
 * them from a plan for a cluster, the off-site place from another target's, and the user's
 * `deploy.snapshots`, which needs that place. None without a database of OpsCrew's there.
 */
function withClusterSnapshots(plan: DeployPlan, previous: DeployPlan | undefined): DeployPlan {
  const { snapshots: _fresh, ...rest } = plan;
  if (previous === undefined || kubernetesDatabases(plan).length === 0) return rest;
  const offsite = previous.snapshots?.offsite;
  const snapshots =
    previous.target.provider === "kubernetes" ? previous.snapshots : offsite && { offsite };
  const release = previous.deploy.snapshots;
  const kept = release === false || (release === true && offsite !== undefined);
  return {
    ...rest,
    ...(snapshots === undefined ? {} : { snapshots }),
    ...(kept ? { deploy: { ...plan.deploy, snapshots: release } } : {}),
  };
}

/** What design says of the previous plan's snapshot settings a plan for a cluster can't have. */
export function clusterSnapshotNote(
  plan: DeployPlan,
  previous: DeployPlan | undefined,
): string | undefined {
  if (plan.target.provider !== "kubernetes" || previous === undefined) return undefined;
  const settings: [name: string, before: boolean, now: boolean][] = (
    [
      ["snapshots.schedule", (of) => of.snapshots?.schedule],
      ["snapshots.offsite", (of) => of.snapshots?.offsite],
      ["snapshots.drills", (of) => of.snapshots?.drills],
      ["deploy.snapshots", (of) => of.deploy.snapshots || undefined],
      ["deploy.keepSnapshots", (of) => of.deploy.keepSnapshots],
    ] satisfies [string, (of: DeployPlan) => unknown][]
  ).map(([name, of]) => [name, of(previous) !== undefined, of(plan) !== undefined]);
  const gone = settings.filter(([, before, now]) => before && !now).map(([name]) => name);
  if (gone.length === 0) return undefined;
  const why =
    kubernetesDatabases(plan).length === 0
      ? "OpsCrew runs no database in your cluster now, so there is nothing to copy."
      : "no snapshot stays in a cluster. `opscrew snapshot offsite on` sets where they go, and `opscrew snapshot schedule` when they are taken.";
  const copies = gone.includes("snapshots.offsite")
    ? " OpsCrew deletes none of the copies made so far."
    : "";
  return `Took ${listText(gone)} out of ${planFile(plan)}: ${why}${copies}`;
}

/**
 * What design says when `plan` has not all the services the previous plan's scheduled snapshots stop
 * (`snapshots.schedule.stop`, #785): those it can't have, or all with a schedule it doesn't propose.
 */
export function scheduleStopNote(
  plan: DeployPlan,
  previous: DeployPlan | undefined,
): string | undefined {
  const before = previous?.snapshots?.schedule;
  const stop = before?.stop ?? [];
  if (stop.length === 0) return undefined;
  return plan.snapshots?.schedule === undefined
    ? `snapshots.schedule.stop (${listText(stop)}) is left out with the schedule: design turns on no scheduled snapshots on the new target.`
    : scheduleStopsNote(plan, before);
}

/** `snapshots` without its copy off the server; undefined when nothing else is set. */
function withoutOffsite(snapshots: DeployPlan["snapshots"]): DeployPlan["snapshots"] {
  const { offsite: _offsite, ...rest } = snapshots ?? {};
  return Object.keys(rest).length === 0 ? undefined : rest;
}

/**
 * What design says when it takes the previous plan's copy off the server out, because the app runs on
 * a Docker Swarm now; the copies already made stay where they are.
 */
export function droppedOffsiteLine(
  plan: DeployPlan,
  previous: DeployPlan | undefined,
): string | undefined {
  if (!onSwarm(plan) || previous?.snapshots?.offsite === undefined) return undefined;
  return `Took snapshots.offsite out of ${planFile(plan)}: OpsCrew makes no copy of a Docker Swarm's snapshots off the server yet (before: ${offsiteText(previous)}). OpsCrew deletes none of the copies made so far. ${swarmCopyHint(plan)}`;
}

/** Said on Portainer Swarm when stop-required data prevents scheduled snapshots (FR-11311). */
export const SWARM_SNAPSHOTS_LINE =
  "Scheduled snapshots are off on this Portainer Swarm because stopping services requires a Docker socket, which the scheduled stack never holds. `opscrew snapshot` can't take one by hand there either, so back the app's data up yourself, or run the app on your own Docker Swarm over SSH or in a Portainer without Swarm.";

/**
 * The services the snapshot before each release stops while it copies them ({@link snapshotStopOf},
 * by default ClickHouse and Neo4j), and how to keep them running; undefined when there are none.
 */
function stoppedForReleaseText(plan: DeployPlan): string | undefined {
  if (!releaseSnapshots(plan)) return undefined;
  const stop = snapshotStopOf(plan);
  const stopped = plan.services.filter((service) => stop.includes(service.name));
  if (stopped.length === 0) return undefined;
  const names = listText(
    stopped.map((service) => `${service.name} (${serviceSpec(service.kind).title})`),
  );
  const [verb, them] = stopped.length === 1 ? ["stops", "it"] : ["stop", "them"];
  return `${names} ${verb} for a moment on each deploy while the snapshot before the release copies ${them}, so a rollback can restore ${them}. To keep one running, set \`deploy.snapshotStop\` in ${planFile(plan)} to the services to keep copying (\`[]\` keeps them all running); the snapshot then holds no copy of the others.`;
}

/**
 * What design says of the app's own folders in snapshots (#617): the app stops before each release
 * for those copied `stopped`, no snapshot holds those with `none`, and a companion's database copied
 * while it writes.
 */
function folderSnapshotLines(plan: DeployPlan): string[] {
  if (dataServers(plan).length === 0 && plan.storage?.volumes === undefined) return [];
  const stopped = releaseSnapshots(plan) ? stoppedVolumes(plan) : [];
  const notCopied = notCopiedText(plan);
  return [
    ...(stopped.length === 0
      ? []
      : [
          `${appStopsText(plan, stopped, "at each deploy")} \`deploy.snapshots: false\` in ${planFile(plan)} deploys without that copy.`,
        ]),
    ...(notCopied === undefined ? [] : [notCopied]),
    ...liveDatabases(plan).map(
      (live) => `${liveDatabaseProblem(live)}. ${liveDatabaseFix(plan, live, planFile(plan))}.`,
    ),
  ];
}

/**
 * What design says of the plan's snapshots: the services the snapshot before each release stops
 * ({@link stoppedForReleaseText}), the schedule with what it leaves out in Portainer and on a Docker
 * Swarm, and its drills there, the off-server copy with its expected cost, and
 * on an own server or Portainer with a schedule but no copy, how to add one; its commands carry
 * `flags` (` --app …`/` --env …`).
 */
export function snapshotDesignLines(plan: DeployPlan, flags: string): string[] {
  const stopped = stoppedForReleaseText(plan);
  const lines: string[] = [
    ...(stopped === undefined ? [] : [stopped]),
    ...folderSnapshotLines(plan),
  ];
  const { snapshots } = plan;
  if (
    plan.target.provider === "portainer" &&
    plan.target.swarm === true &&
    snapshots?.schedule === undefined &&
    portainerSwarmScheduleStopReasons({
      ...plan,
      snapshots: { ...plan.snapshots, schedule: {} },
    }).length > 0
  ) {
    lines.push(SWARM_SNAPSHOTS_LINE);
  } else if (ownsData(plan) && plan.environment?.previews === undefined && !snapshots?.schedule) {
    const nothing = nothingScheduledLine(plan, flags);
    if (nothing !== undefined) lines.push(nothing);
  }
  if (snapshots === undefined) return lines;
  const where =
    onSwarm(plan) && plan.target.provider === "portainer"
      ? "the Portainer Swarm data node (static non-Git stack, no Docker socket or Portainer token)"
      : plan.target.provider === "kubernetes"
        ? "your cluster"
        : onSwarm(plan)
          ? "the Swarm manager data node (systemd timer)"
          : plan.target.provider === "portainer"
            ? "the Portainer host"
            : "the server";
  if (snapshots.schedule !== undefined) {
    lines.push(
      `Scheduled snapshots of the app's data (snapshots.schedule): ${scheduleText(plan)}, on ${where}; \`opscrew snapshot schedule off${flags}\` turns them off.`,
    );
    // On a server each scheduled snapshot says itself what it left out.
    const left =
      plan.target.provider === "portainer" || onSwarm(plan) ? leftOutLine(plan, flags) : undefined;
    const undrilled = undrilledLine(plan);
    lines.push(
      ...(left === undefined ? [] : [left]),
      ...(undrilled === undefined ? [] : [undrilled]),
    );
  }
  const storageServer = storageServerOf(plan);
  if (snapshots.drills?.schedule !== undefined && storageServer !== undefined) {
    const storagePart = storageDrillPartName(plan, storageServer.name) ?? storageServer.name;
    lines.push(
      `Scheduled restore drills on storage server ${storageServer.name} (${storagePart}): ${drillSlotText(snapshots.drills.schedule)} in throwaway project ${storageDrillName(plan.app.name)} with no internet; root and the deploy user on the storage server can exceed these bounds.`,
    );
  }
  if (snapshots.offsite !== undefined) {
    lines.push(
      `An encrypted copy of each snapshot off ${where} (snapshots.offsite): ${offsiteText(plan)}. ${offsitePriceText(snapshots.offsite.provider)}`,
    );
  } else if (onSwarm(plan)) {
    lines.push(
      `The snapshots stay on ${where}, so losing it loses them too, and OpsCrew makes no copy of them off a Docker Swarm yet. ${swarmCopyHint(plan)}`,
    );
  } else if (ownsData(plan)) {
    lines.push(
      `The snapshots stay on ${where}, so losing it loses them too: \`opscrew snapshot offsite on --to hetzner --region <region>${flags}\` (or \`--to digitalocean\`) keeps an encrypted copy elsewhere, and \`--to s3\` or \`--to sftp\` keeps it in your own S3-compatible bucket or on your own machine, which OpsCrew prices nothing for.`,
    );
  }
  return lines;
}
