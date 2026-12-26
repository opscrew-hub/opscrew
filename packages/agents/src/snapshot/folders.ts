/**
 * What each command says of the app's folders by how a snapshot copies them
 * (`storage.volumes[].snapshot`, #617): those the app stops for, those no snapshot holds, and a
 * companion's database copied while it writes.
 */
import { listText, upperFirst } from "@opscrew/core";
import { companionsInOrder, isDatabaseCompanion } from "@opscrew/iac-templates";
import {
  companionsOf,
  type DeployPlan,
  snapshotScheduleOf,
  snapshotsOn,
  storageVolumeKey,
  storageVolumesCopied,
} from "@opscrew/plan-schema";
import { STOP_SECONDS } from "../retarget/sides/types";

/** The companions that mount one of `volumes` (names of `storage.volumes`), as they start. */
function mounting(plan: DeployPlan, volumes: readonly string[]): string[] {
  return companionsInOrder(plan)
    .filter((companion) => companion.volumes?.some((mount) => volumes.includes(mount.volume)))
    .map((companion) => companion.name);
}

/** `the app`, or `the app and its companion db`: what stops for the copy of `volumes`. */
export function stoppedForCopy(plan: DeployPlan, volumes: readonly string[]): string {
  const companions = mounting(plan, volumes);
  if (companions.length === 0) return "the app";
  return `the app and its ${companions.length === 1 ? "companion" : "companions"} ${listText(companions)}`;
}

/** The volumes whose copy stops the app, among `parts` (`vol_<name>`) when given. */
export function stoppedVolumes(plan: DeployPlan, parts?: readonly string[]): string[] {
  return storageVolumesCopied(plan, "stopped")
    .map((volume) => volume.name)
    .filter((name) => parts === undefined || parts.includes(storageVolumeKey(name)));
}

/**
 * That the app isn't reachable while a snapshot copies `volumes`, for how long, and that what
 * stopped starts again: a part of each approval of such a snapshot or schedule. `when`: `on each
 * scheduled snapshot`, say.
 */
export function appStopsText(plan: DeployPlan, volumes: readonly string[], when: string): string {
  const who = stoppedForCopy(plan, volumes);
  return `${upperFirst(who)} stop${who === "the app" ? "s" : ""} ${when} while OpsCrew copies ${listText(volumes)} (snapshot: "stopped"), so the app isn't reachable meanwhile: up to ${STOP_SECONDS} seconds for each to stop, then as long as copying the files takes. Then they start again, also when the copy fails or the server restarts.`;
}

/**
 * {@link appStopsText} of the snapshots `plan` takes by itself, for the pull request that installs
 * them: before each release, on its schedule, or both. Undefined when none stops the app.
 */
export function planStopsText(plan: DeployPlan): string | undefined {
  const volumes = stoppedVolumes(plan);
  const when = [
    ...(snapshotsOn(plan) ? ["before each release"] : []),
    ...(snapshotScheduleOf(plan) === undefined ? [] : ["at each scheduled snapshot"]),
  ];
  if (volumes.length === 0 || when.length === 0) return undefined;
  return appStopsText(plan, volumes, when.join(" and "));
}

/** The folders no snapshot holds, by name; undefined without one. */
export function notCopiedText(plan: DeployPlan): string | undefined {
  const names = storageVolumesCopied(plan, "none").map((volume) => volume.name);
  if (names.length === 0) return undefined;
  const one = names.length === 1;
  return `Not in any snapshot, as the plan says (storage.volumes[].snapshot: "none"): ${listText(names)}. A restore leaves ${one ? "that folder as it is" : "those folders as they are"}, and a restore drill starts with ${one ? "an empty one" : "empty ones"}.`;
}

/** A known database server's folder that is copied while the database writes to it. */
export interface LiveDatabase {
  companion: string;
  volume: string;
}

/** The {@link LiveDatabase}s of `plan`, each folder once. */
export function liveDatabases(plan: DeployPlan): LiveDatabase[] {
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
