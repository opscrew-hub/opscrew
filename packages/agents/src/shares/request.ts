/**
 * The join request (feature 095): what a second app asks the first app's project to authorize on
 * the server OpsCrew created for the first app, so the second app can log in there with its own
 * deploy key. Written in the second app's project, read by the join in the first app's. Not
 * secret and no address: the second app's name, environment and repository, the public half of
 * its deploy key, and the first app it asks to join. The repository may be on any Git platform
 * OpsCrew knows (feature 102).
 */
import { resolve } from "node:path";
import type { RunReportJoinRequest } from "@opscrew/contracts";
import { JoinRepositorySchema, type ProjectPaths, writeFileAtomic } from "@opscrew/core";
import { readArtifact, readOptionalArtifact } from "@opscrew/plan-schema";
import { appNameFor } from "../design/components";
import { refusedBeforeChange } from "../previews/host";
import { isPlatform, knownPlace, repositoryUrl } from "../runners/repository";
import { requireGitPlatformRemote } from "../shared/git-platform";
import { ensureDeployKey } from "../shared/ssh-keys";
import { type FirstAppDeps, firstAppView } from "./first-app";
import { isOutsideRepository } from "./outside-repository";
import { readShares } from "./reference";

/** The join request, as `report.json` carries it (`joinRequest`). */
export type JoinRequest = RunReportJoinRequest;

/**
 * The join request of this project's app and environment (`deps.paths`), which knows the first
 * app by the server's facts or its folder (`own.shares`). Every refusal comes before any change:
 * no `own.shares`, a first app {@link firstAppView} refuses, no remote named `origin` on a Git
 * platform OpsCrew knows, or one whose address a request can't name.
 * Then makes the app's deploy key once (`ensureDeployKey`; a second run reuses it) and returns
 * its public half, type and key only.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export async function joinRequest(deps: FirstAppDeps): Promise<JoinRequest> {
  const { paths } = deps;
  const ref = await readShares(paths);
  if (ref === undefined) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      "This app does not run on the server of another app, so it has no app to ask to join.",
      "Answer the interview's server question with the facts file `opscrew shares export` wrote in the first app's project (`opscrew interview`), then run this command again.",
    );
  }
  const first = await firstAppView(deps, ref);
  const which = "facts" in ref ? ref.facts : ref;
  const app = await appName(paths);
  const repository = await requestRepository(deps);
  const [type, key] = (await ensureDeployKey(paths, deps.redactor)).publicKeyOpenSsh.split(" ");
  return {
    schemaVersion: 1,
    kind: "opscrew-join-request",
    app,
    environment: paths.environment,
    repository,
    publicKey: `${type} ${key}`,
    first: {
      ...(which.app === undefined ? {} : { app: which.app }),
      environment: which.environment,
      name: first.plan.app.name,
    },
  };
}

/**
 * This project's repository as its join request names it: `owner/repo` on GitHub, elsewhere the
 * `https://` address its host record gets too (`repositoryUrl`). `origin`'s user name and password
 * are never part of it, and a refusal doesn't repeat `origin`, which may hold a token.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
async function requestRepository(deps: FirstAppDeps): Promise<string> {
  // Without a remote OpsCrew knows, the second one refuses, naming every platform.
  const place = (await knownPlace(deps)) ?? (await requireGitPlatformRemote(deps));
  const repository = isPlatform(place) ? repositoryUrl(place) : `${place.owner}/${place.repo}`;
  if (JoinRepositorySchema.safeParse(repository).success) return repository;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    "A join request can't name the address of this repository's remote named origin: after the host it may hold only names of letters, digits, dots, dashes and underscores.",
    "Point origin at the repository's own address, with nothing after the repository's name (`git remote set-url origin https://<host>/<path>`), and run the command again. If a name in it has a space or another character, rename that project or repository on the Git host first.",
  );
}

/**
 * Writes `request` to `file` (mode 0600) and returns its full path. A relative `file` is taken
 * from the repository folder `paths.root`; a file inside that folder is refused before anything
 * is written, since the request travels between projects and is never committed.
 * @throws OpsCrewError `INVALID_INPUT`, ending "Nothing was changed.".
 */
export async function writeRequestFile(
  paths: Pick<ProjectPaths, "root">,
  file: string,
  request: JoinRequest,
): Promise<string> {
  const full = resolve(paths.root, file);
  if (!isOutsideRepository(paths.root, full)) {
    throw refusedBeforeChange(
      "INVALID_INPUT",
      `The join request would be written inside the repository folder (${full}), where it could be committed.`,
      "Pick a file outside the repository folder, for example in your home folder, and run the command again.",
    );
  }
  await writeFileAtomic(full, `${JSON.stringify(request, null, 2)}\n`, { mode: 0o600 });
  return full;
}

/**
 * The app's name: its plan's, or before design the name design will give it (a further app's
 * key, the first app's from what detection found).
 */
async function appName(paths: ProjectPaths): Promise<string> {
  const plan = await readOptionalArtifact("plan", paths.files.plan);
  if (plan !== undefined) return plan.app.name;
  if (paths.app !== undefined) return paths.app;
  return appNameFor((await readArtifact("architecture", paths.files.architecture)).facts);
}
