/**
 * A second app's reference to the first app, whose server OpsCrew created and this app shares:
 * where that app's repository is on this computer, or the server's facts that app's project
 * exported (`.opscrew/server.json` → `own.shares`), and the first app's paths from its folder.
 * Local only: nothing of it is committed.
 */
import {
  type OpsCrewError,
  type ProjectPaths,
  prepareProjectHome,
  requireOwnLocalState,
  resolveProjectPaths,
} from "@opscrew/core";
import { refusedBeforeChange } from "../previews/host";
import { readOwnServerRecord } from "../shared/own-server";
import type {
  FactsReference,
  OwnShares,
  ServerRecordPaths,
  SharesReference,
} from "../shared/server-record";

/**
 * The reference this app keeps to the first app (`own.shares`): its folder or the server's facts;
 * `undefined` when the app is not a second app on another app's server. A damaged
 * `.opscrew/server.json` stops with `ARTIFACT_INVALID`.
 */
export async function readShares(paths: ServerRecordPaths): Promise<OwnShares | undefined> {
  return (await readOwnServerRecord(paths))?.shares;
}

/**
 * The first app's paths, from its repository folder, app key and environment in `ref`, laid out
 * as every phase lays out a project's, with the OpsCrew home of `paths` (this computer's: the
 * first app's deploy key and pinned host key are there). Prepares the first app's project home
 * so a pre-upgrade legacy home is migrated and its preserved `projectId` is forwarded (#274 B1).
 * @throws OpsCrewError `INVALID_INPUT` when the app key or the environment is not a valid name;
 * `PHASE_PRECONDITION` when the records in that folder came with its repository.
 */
export function firstAppPaths(paths: Pick<ProjectPaths, "homeDir">, ref: SharesReference) {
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
 * app that knows the first app only by the server's facts (`ref`). `hint` says what to do instead.
 */
export function firstAppFolderNeeded(
  ref: FactsReference,
  what: string,
  hint: string,
): OpsCrewError {
  const name = `"${ref.facts.plan.app.name}"`;
  return refusedBeforeChange(
    "PHASE_PRECONDITION",
    `${what} needs the repository folder of ${name} on this computer, and this app knows the server of ${name} only from the server's facts.`,
    hint,
  );
}
