/**
 * What each command says of the app's folders by how a snapshot copies them
 * (`storage.files.snapshot`, `storage.volumes[].snapshot`, #617): those the app stops for, those
 * no snapshot holds, and a
 * companion's database copied while it writes.
 */
import { listText, upperFirst } from "@opscrew/core";
import { companionsMounting, isDatabaseCompanion, onSwarm } from "@opscrew/iac-templates";
import {
  companionsOf,
  type DeployPlan,
  type SnapshotFolder,
  snapshotFolders,
  snapshotScheduleOf,
  snapshotsOn,
  storageVolumesCopied,
} from "@opscrew/plan-schema";
import { STOP_SECONDS } from "../retarget/sides/types";

/** `the app`, or `the app and its companion db`: what stops for the copy of `volumes`. */
export function stoppedForCopy(plan: DeployPlan, volumes: readonly string[]): string {
  const companions = companionsMounting(plan, volumes).map((companion) => companion.name);
  if (companions.length === 0) return "the app";
  return `the app and its ${companions.length === 1 ? "companion" : "companions"} ${listText(companions)}`;
}

/** The folders whose copy stops the app, among `parts` (`files`, `vol_<name>`) when given. */
export function stoppedVolumes(plan: DeployPlan, parts?: readonly string[]): string[] {
  return snapshotFolders(plan, "stopped")
    .filter(({ part }) => parts === undefined || parts.includes(part))
    .map(({ name }) => name);
}

/**
 * That the app isn't reachable while a snapshot copies `volumes`, for how long, and that what
 * stopped starts again: a part of each approval of such a snapshot or schedule. `when`: `on each
 * scheduled snapshot`, say.
 */
export function appStopsText(plan: DeployPlan, volumes: readonly string[], when: string): string {
  const who = stoppedForCopy(plan, volumes);
  // SQLite's folder and the kept one stop the app on the user's own Docker Swarm without being asked.
  const asked = snapshotFolders(plan, "stopped").every(
    ({ name, field }) => field !== undefined || !volumes.includes(name),
  );
  // A service Swarm scaled to 0 stays there after a restart, until the next snapshot finds it.
  const again = onSwarm(plan)
    ? "also when the copy fails; if the connection is lost or the server restarts during the copy, the next snapshot starts them"
    : "also when the copy fails or the server restarts";
  return `${upperFirst(who)} stop${who === "the app" ? "s" : ""} ${when} while OpsCrew copies ${listText(volumes)}${asked ? ' (snapshot: "stopped")' : ""}, so the app isn't reachable meanwhile: up to ${STOP_SECONDS} seconds for each to stop, then as long as copying the files takes. Then they start again, ${again}.`;
}

/** True when a deploy of `plan` takes a snapshot first; on a Docker Swarm none does. */
export function releaseSnapshots(plan: DeployPlan): boolean {
  return snapshotsOn(plan) && !onSwarm(plan);
}

/**
 * {@link appStopsText} of the snapshots `plan` takes by itself, for the pull request that installs
 * them: before each release, on its schedule, or both. Undefined when none stops the app.
 */
export function planStopsText(plan: DeployPlan): string | undefined {
  const volumes = stoppedVolumes(plan);
  const when = [
    ...(releaseSnapshots(plan) ? ["before each release"] : []),
    ...(snapshotScheduleOf(plan) === undefined ? [] : ["at each scheduled snapshot"]),
  ];
  if (volumes.length === 0 || when.length === 0) return undefined;
  return appStopsText(plan, volumes, when.join(" and "));
}

/** The plan's fields that say how `folders` are copied, each once. */
export function snapshotFields(folders: readonly SnapshotFolder[]): string {
  return listText([...new Set(folders.flatMap(({ field }) => field ?? []))]);
}

/** True on a Swarm in the user's Portainer, whose snapshots hold databases and no folder. */
function copiesNoFolder(plan: DeployPlan): boolean {
  return onSwarm(plan) && plan.target.provider === "portainer";
}

/** The folders no snapshot holds, by name, and why; undefined without one. */
export function notCopiedText(plan: DeployPlan): string | undefined {
  const asked = askedOutText(plan);
  const others = copiesNoFolder(plan) ? snapshotFolders(plan, "live") : [];
  if (others.length === 0) return asked;
  const names = listText(others.map(({ name }) => name));
  const portainer = `Not in any snapshot${asked === undefined ? "" : " either"}: ${names}. On a Docker Swarm in Portainer, OpsCrew's scheduled snapshots copy databases and no folder of the app, so back ${others.length === 1 ? "it" : "them"} up yourself.`;
  return asked === undefined ? portainer : `${asked} ${portainer}`;
}

/** The folders the plan keeps out of every snapshot; undefined without one. */
function askedOutText(plan: DeployPlan): string | undefined {
  const folders = snapshotFolders(plan, "none");
  const names = folders.map(({ name }) => name);
  if (names.length === 0) return undefined;
  const one = names.length === 1;
  return `Not in any snapshot, as the plan says (${snapshotFields(folders)}: "none"): ${listText(names)}. A restore leaves ${one ? "that folder as it is" : "those folders as they are"}, and a restore drill starts with ${one ? "an empty one" : "empty ones"}.`;
}

/** A known database server's folder that is copied while the database writes to it. */
export interface LiveDatabase {
  companion: string;
  volume: string;
}

/** The {@link LiveDatabase}s of `plan`, each folder once. */
export function liveDatabases(plan: DeployPlan): LiveDatabase[] {
  if (copiesNoFolder(plan)) return [];
  const live = new Set(storageVolumesCopied(plan, "live").map((volume) => volume.name));
  const found: LiveDatabase[] = [];
  for (const companion of companionsOf(plan)) {
    if (!isDatabaseCompanion(companion)) continue;
    for (const mount of companion.volumes ?? []) {
      if (mount.readOnly || !live.delete(mount.volume)) continue;
      found.push({ companion: companion.name, volume: mount.volume });
    }
  }
  return found;
}

/** What is wrong with a {@link LiveDatabase}'s copy, without a full stop. */
export function liveDatabaseProblem({ companion, volume }: LiveDatabase): string {
  return `The companion ${companion} is a database, and snapshots copy its folder ${volume} while it writes there, so a restored copy may not open`;
}

/** What to do about it where `plan` runs: Portainer can't stop the app for a copy. */
export function liveDatabaseFix(plan: DeployPlan, { volume }: LiveDatabase, file: string): string {
  return plan.target.provider === "portainer"
    ? `In your Portainer OpsCrew can't stop the app for a copy: use one of OpsCrew's own database services instead of the companion, or set snapshot: "none" on ${volume} (storage.volumes in ${file}) and back it up yourself`
    : `Set snapshot: "stopped" on ${volume} (storage.volumes in ${file}): the app and the database stop for each copy and start again, so the app isn't reachable meanwhile. Or set "none" and back it up yourself`;
}
