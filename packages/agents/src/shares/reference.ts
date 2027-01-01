/**
 * A second app's reference to the first app, whose server OpsCrew created and this app shares:
 * where that app's repository is on this computer, or the server's facts that app's project
 * exported (`.opscrew/server.json` → `own.shares`), and the first app's paths from its folder.
 * Local only: nothing of it is committed.
 */
import { statSync } from "node:fs";
import { posix } from "node:path";
import {
  type OpsCrewError,
  type ProjectPaths,
  prepareProjectHome,
  requireOwnLocalState,
  resolveProjectPaths,
} from "@opscrew/core";
import { refusedBeforeChange } from "../previews/host";
import { readOwnServerRecord } from "../shared/own-server";
import type { OwnShares, ServerRecordPaths, SharesReference } from "../shared/server-record";

/**
 * The reference this app keeps to the first app (`own.shares`): its folder or the server's facts;
 * `undefined` when the app is not a second app on another app's server. A damaged
 * `.opscrew/server.json` stops with `ARTIFACT_INVALID`.
 */
export async function readShares(paths: ServerRecordPaths): Promise<OwnShares | undefined> {
  return (await readOwnServerRecord(paths))?.shares;
}

/** True when `folder` is a full path as `platform` writes one: never one of another system's. */
export function isPathHere(folder: string, platform: NodeJS.Platform = process.platform): boolean {
  // On Windows `/home/you/shop` would be read from the current drive, which nobody meant.
  return platform === "win32"
    ? /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(folder)
    : posix.isAbsolute(folder);
}

/** True when `folder` is a full path as another system than `platform` writes one. */
export function isForeignPath(
  folder: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const full = posix.isAbsolute(folder) || /^(?:[A-Za-z]:[\\/]|\\\\)/.test(folder);
  return full && !isPathHere(folder, platform);
}

/**
 * True when `folder`, recorded on this or another computer (the recovery copy carries it), is a
 * folder here. Another system's path never is: here it would read as one inside the current folder.
 */
export function isFolderHere(folder: string): boolean {
  if (!isPathHere(folder)) return false;
  try {
    return statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/** Said of a folder reference whose folder isn't here, by every stop. */
const NEEDS_FOLDER =
  "needs the repository folder of the app whose server this app shares, and that folder isn't on this computer";

/**
 * The stop, before any change, of a command that needs the first app's folder when it isn't on this
 * computer, as in CI (#783). It doesn't repeat the recorded path, which is another computer's and
 * would be in a CI run's log. `why` is what the command needs the folder for.
 */
export function firstAppFolderMissing(
  why = "it checks there that the two apps fit together",
): OpsCrewError {
  return refusedBeforeChange(
    "PHASE_PRECONDITION",
    `This command ${NEEDS_FOLDER}: ${why}.`,
    "Run the command on the computer that has that folder, or run `opscrew interview` with its place here in server.shares. In CI, or without that folder, use the server's facts instead: run `opscrew shares export` in that app's project, then `opscrew interview` here with the facts file in server.shares.",
  );
}

/** True when this app knows the first app by its folder, and that folder is on this computer. */
export function hasFirstAppFolder(ref: OwnShares): ref is SharesReference {
  return "root" in ref && isFolderHere(ref.root);
}

/**
 * Stops with {@link firstAppFolderMissing} when this app knows the first app by a folder that isn't
 * on this computer; for a command that would ask for approval before it reads that folder.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export async function requireFirstAppHere(paths: ServerRecordPaths): Promise<void> {
  const ref = await readShares(paths);
  if (ref !== undefined && "root" in ref && !hasFirstAppFolder(ref)) throw firstAppFolderMissing();
}

/**
 * The first app's paths, from its repository folder, app key and environment in `ref`, laid out
 * as every phase lays out a project's, with the OpsCrew home of `paths` (this computer's: the
 * first app's deploy key and pinned host key are there). Prepares the first app's project home
 * so a pre-upgrade legacy home is migrated and its preserved `projectId` is forwarded (#274 B1).
 * @throws OpsCrewError `INVALID_INPUT` when the app key or the environment is not a valid name;
 * `PHASE_PRECONDITION` when that folder isn't on this computer ({@link firstAppFolderMissing}), or
 * the records in it came with its repository.
 */
export function firstAppPaths(paths: Pick<ProjectPaths, "homeDir">, ref: SharesReference) {
  if (!isFolderHere(ref.root)) throw firstAppFolderMissing();
  const prepared = prepareProjectHome(ref.root, { env: { OPSCREW_HOME: paths.homeDir } });
  const first = resolveProjectPaths(ref.root, {
    env: { OPSCREW_HOME: paths.homeDir },
    projectHomeId: prepared.projectHomeId,
    projectId: prepared.projectId,
    ...(ref.app === undefined ? {} : { app: ref.app }),
    environment: ref.environment,
  });
  requireOwnLocalState(first);
  return first;
}

/**
 * The stop, before any change, of a command that reads the first app's folder (`what`: a move
 * beside it, a move to another Cloudflare account, another environment on its server) in a second
 * app that knows the first app only by the server's facts, or by a folder that isn't on this
 * computer (`ref`, not {@link hasFirstAppFolder}). `hint` says what to do instead.
 */
export function firstAppFolderNeeded(ref: OwnShares, what: string, hint: string): OpsCrewError {
  if (!("facts" in ref)) {
    return refusedBeforeChange("PHASE_PRECONDITION", `${what} ${NEEDS_FOLDER}.`, hint);
  }
  const name = `"${ref.facts.plan.app.name}"`;
  return refusedBeforeChange(
    "PHASE_PRECONDITION",
    `${what} needs the repository folder of ${name} on this computer, and this app knows the server of ${name} only from the server's facts.`,
    hint,
  );
}
