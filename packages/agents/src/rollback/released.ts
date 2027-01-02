/**
 * The rollback of an environment its user releases (`environment.runner: none`, feature 123,
 * FR-12306): an image its server still has, started with the deployment files that run there now.
 * Nothing is built and no Git host is asked, so it works while the Git host is switched off and when
 * this computer doesn't have the earlier commit. No pause follows: only the user's own releases deploy.
 */
import { OpsCrewError, toPosixRelative } from "@opscrew/core";
import { checkEnvironmentKey } from "@opscrew/iac-templates";
import { ArtifactError, type DeployPlan, parseArtifact } from "@opscrew/plan-schema";
import { refuseBesideBenchmark } from "../benchmark/refusal";
import { NOTHING_CHANGED } from "../promote/shared";
import { approve } from "../promote/site";
import { existingStartHash, startTail, versionWords } from "../release/again";
import { openRun, releasedEnvironment, requireReleased } from "../release/environment";
import {
  auditOf,
  newRunId,
  type Run,
  requireStarted,
  settleLastRun,
  startAndFollow,
} from "../release/follow";
import {
  type LastRun,
  type ReleasedVersion,
  type ReleasedVersions,
  releasedFile,
  releasedVersions,
  releaseFacts,
} from "../release/server";
import { shortCommit } from "../release/show";
import { databaseStep } from "./database";
import type { RollbackResult } from "./index";
import { imageRollbackHash } from "./record";
import type { RollbackRun } from "./run";
import type { LeftOutVersion, VersionView } from "./types";
import { addedToPlan } from "./versions";

/** `--resume` where no rollback ever pauses anything. */
export function nothingToResume(run: RollbackRun): RollbackResult {
  const { deps, environment, flags } = run;
  deps.reporter.info(
    `Nothing pauses ${environment}: no pipeline deploys it, so a rollback leaves nothing to resume. Release the fix with \`opscrew release <commit>${flags}\` when it is ready.`,
  );
  return { kind: "resumed", wasPaused: false };
}

export const stop = (message: string, hint: string, code: "PHASE_PRECONDITION" | "INVALID_INPUT") =>
  new OpsCrewError(code, `${message} ${NOTHING_CHANGED}`, { hint });

/** What to do about a version whose image the server no longer has. */
const buildAgain = ({ commit }: ReleasedVersion, flags: string): string =>
  commit === undefined
    ? "Its commit isn't known, so OpsCrew can't build it again."
    : `\`opscrew release ${shortCommit(commit)}${flags}\` builds it again and starts it, when this computer has the commit.`;

const gone = (version: ReleasedVersion) =>
  `The server no longer has the image of ${versionWords(version)}: it keeps the running version's and the one before it, and \`docker image prune -a\` removes the latter too.`;

/** The version before the running one, by when each was released. */
export const previousOf = ({
  versions,
  running,
}: ReleasedVersions): ReleasedVersion | undefined => {
  const at = versions.findIndex(({ id }) => id === running);
  return at < 0 ? undefined : versions[at + 1];
};

/**
 * The version to go back to: `to`'s, or the one before the running one. With `anyImage` also one whose
 * image is gone.
 * @throws OpsCrewError when there is none, or the server no longer has its image.
 */
export function choose(
  run: RollbackRun,
  list: ReleasedVersions,
  { anyImage = false }: { anyImage?: boolean } = {},
): ReleasedVersion {
  const { options, environment, command, flags } = run;
  const listed = `\`${command} --list\` shows the versions there`;
  const { to } = options;
  let target: ReleasedVersion | undefined;
  if (to === undefined) {
    target = previousOf(list);
    if (target === undefined) {
      throw stop(
        `The server knows no version of ${environment} from before the running one.`,
        list.versions.length > 1
          ? `Name one with --to: ${listed}.`
          : `Release an earlier commit instead: \`opscrew release <commit>${flags}\`.`,
        "PHASE_PRECONDITION",
      );
    }
  } else {
    const named = to.trim().toLowerCase();
    const byId = /^sha256:[0-9a-f]{12,64}$/.test(named);
    if (!byId && !/^[0-9a-f]{7,64}$/.test(named)) {
      throw stop(
        `"${to}" is not a commit or an image's id.`,
        `Name a commit (at least 7 hexadecimal digits) or an image (sha256: and at least 12 of its digits): ${listed}.`,
        "INVALID_INPUT",
      );
    }
    const matches = list.versions.filter(({ id, commit }) =>
      byId ? id.startsWith(named) : commit?.startsWith(named) === true,
    );
    const commits = new Set(matches.map(({ id, commit }) => commit ?? id));
    if (commits.size > 1 || (byId && matches.length > 1)) {
      throw stop(
        `${to} names ${matches.length} versions of ${environment}: ${matches.map(versionWords).join("; ")}.`,
        "Name one with more of its digits.",
        "INVALID_INPUT",
      );
    }
    // A commit released twice has two images: the newest the server still has.
    target = matches.find(({ builtAt }) => builtAt !== undefined) ?? matches[0];
    if (target === undefined) {
      throw stop(
        `${to} is not among the versions ${environment}'s server knows.`,
        `${listed[0]?.toUpperCase()}${listed.slice(1)}. To run another commit, release it: \`opscrew release ${byId ? "<commit>" : named}${flags}\`.`,
        "PHASE_PRECONDITION",
      );
    }
  }
  if (target.id === list.running) {
    throw stop(
      `${environment} runs ${versionWords(target)} already.`,
      `To start it again with the values its server has now, run \`opscrew release --again${flags}\`.`,
      "PHASE_PRECONDITION",
    );
  }
  if (target.builtAt === undefined && !anyImage) {
    throw stop(
      gone(target),
      `${buildAgain(target, flags)} Or name another version with --to: ${listed}.`,
      "PHASE_PRECONDITION",
    );
  }
  return target;
}

const viewOf = (
  version: ReleasedVersion,
  marks: NonNullable<VersionView["marks"]> = [],
): VersionView => ({
  digest: version.id,
  ...(version.commit === undefined ? {} : { commit: version.commit }),
  ...(version.subject === undefined ? {} : { message: version.subject }),
  ...(version.builtAt === undefined ? {} : { builtAt: version.builtAt }),
  marks,
});

/** `--list`: those the server can start, and those whose image is gone. */
function listOf(list: ReleasedVersions, flags: string): RollbackResult {
  const previous = previousOf(list);
  const leftOut: LeftOutVersion[] = [];
  const versions = list.versions.flatMap((version) => {
    if (version.builtAt === undefined) {
      leftOut.push({
        commit: version.commit ?? version.id.slice(7),
        digest: version.id,
        reason: `its image is gone from the server. ${buildAgain(version, flags)}`,
      });
      return [];
    }
    const running = version.id === list.running ? (["running"] as const) : [];
    return [
      viewOf(version, [...running, ...(version === previous ? (["previous"] as const) : [])]),
    ];
  });
  return { kind: "list", versions, leftOut };
}

/** The plan at `commit`, as the server's own copy of the repository has it. */
async function planAt(run: Run, commit: string): Promise<DeployPlan | undefined> {
  const { deps, plan, server } = run;
  const path = toPosixRelative(deps.paths.root, deps.paths.files.plan);
  const text = await releasedFile(server, plan, commit, path);
  if (text === undefined) return undefined;
  try {
    return parseArtifact("plan", text, `${path} of ${shortCommit(commit)}`);
  } catch (error) {
    // One this OpsCrew can't read.
    if (error instanceof ArtifactError) return undefined;
    throw error;
  }
}

/** Whether the last run there is the rollback this command asks for. */
const isThisRollback =
  ({ options: { to } }: RollbackRun) =>
  ({ what, commit, image }: LastRun): boolean => {
    if (what !== "rollback") return false;
    const named = to?.trim().toLowerCase();
    return (
      named === undefined ||
      (commit !== "" && commit.startsWith(named)) ||
      (named.startsWith("sha256:") && image?.includes(named.replace("sha256:", "sha256-")) === true)
    );
  };

/**
 * `opscrew rollback` where the user releases the app:
 * 1. a rollback that runs on the server, or ended while nobody watched, is followed or reported;
 * 2. the version: the one released before the running one, or `--to`'s, whose image the server must
 *    still have, with the services it ran with still there, and how to treat the database;
 * 3. the `promote` approval, bound to both images, the deployment files and script that start it, the
 *    database step, the server and its last run;
 * 4. the run on the server: the release script's own rollback, with its locks, holds and checks.
 * @throws OpsCrewError before any change, or when the earlier version didn't start.
 */
export async function rollbackReleased(run: RollbackRun): Promise<RollbackResult> {
  const { deps, options, environment, command, flags } = run;
  const opened = await openRun(await releasedEnvironment(deps, "roll back"));
  const release = opened.run;
  let { facts } = opened;
  if (options.list === true) {
    return listOf(await releasedVersions(release.server, release.plan), flags);
  }
  if (options.planOnly !== true) {
    const settled = await settleLastRun(release, facts, isThisRollback(run));
    if (settled !== undefined) {
      const { commit, image = "" } = settled.last;
      return {
        kind: "rolled-back",
        status: "deployed",
        target: {
          digest: `sha256:${image.slice(-64)}`,
          ...(commit === "" ? {} : { commit }),
        },
        paused: false,
        how: "image",
      };
    }
    facts = await releaseFacts(release.server, release.plan);
  }
  await refuseBesideBenchmark(deps, run.plan, "roll back", { services: run.services });

  const list = await releasedVersions(release.server, release.plan);
  const { files, running } = requireReleased(release, list, "roll back");
  const target = choose(run, list);
  const current: ReleasedVersion = list.versions.find(({ id }) => id === running) ?? {
    id: running,
    startedAt: "",
    before: false,
  };
  // The plan of the files that run: this computer's may be ahead of them, or behind.
  const there = await planAt(release, files.commit);
  const plan: DeployPlan =
    there === undefined ? run.plan : { ...there, deployment: run.plan.deployment };
  const old = target.commit === undefined ? undefined : await planAt(release, target.commit);
  const added =
    old === undefined
      ? [
          `OpsCrew could not read ${environment}'s plan of that version on the server, so it did not check it against today's: a service removed since then is not brought back.`,
        ]
      : addedToPlan(old, plan, environment, shortCommit(target.commit ?? ""), command);
  const words = versionWords(target);
  const database = await databaseStep(
    { ...run, plan },
    { current: running, target: target.id, words },
  );

  const start = {
    commit: files.commit,
    scriptSha256: files.scriptSha256,
    image: { id: target.id },
    start: {
      what: "rollback",
      ...(target.commit === undefined ? {} : { commit: target.commit }),
    },
  } as const;
  const hash = imageRollbackHash({
    environment: checkEnvironmentKey(plan),
    current: running,
    target: target.id,
    targetPlanHash: existingStartHash(release, { start, lastRun: facts.run?.id }),
    ...(database.binding === undefined ? {} : { database: database.binding }),
  });
  const audit = auditOf(release, target.commit ?? "");
  const bound = `script ${files.scriptSha256}; image ${target.id}; plan ${hash}`;
  await audit("plan rollback", "ask", bound);
  const { hostKeys } = release.server;
  await approve(
    { deps, approveHash: options.approveHash, target: environment, what: "rollback" },
    {
      title: `Roll ${environment} back to ${words}`,
      details: [
        `Now: ${versionWords(current)}`,
        `Back to: ${words}, built ${target.builtAt}`,
        ...(target.before
          ? [
              "  A pipeline deployed that version before your first release. A snapshot of the database from then may not be found under its name here.",
            ]
          : []),
        `Image: ${target.id}, which the server has; nothing is built, and the release command doesn't run`,
        ...database.lines,
        ...added,
        `Files: the deployment files of ${shortCommit(files.commit)}, as they run now, and the values the server has now`,
        `Server: ${hostKeys.length === 0 ? "no host key is pinned for it" : `host key ${hostKeys.join(", ")}`}`,
        `Script: SHA-256 ${files.scriptSha256}`,
        `Afterwards: nothing is paused. Your next \`opscrew release${flags}\` deploys again.`,
        ...startTail("rollback", hash),
      ].join("\n"),
      hash,
      later: `${command} --to ${target.id}${database.flags} --approve ${hash}`,
      ...(database.confirmPhrase === undefined ? {} : { confirmPhrase: database.confirmPhrase }),
    },
  );
  const now = await releaseFacts(release.server, release.plan);
  if (now.image !== facts.image) {
    throw stop(
      "The server runs another version than when you approved this rollback.",
      `Run \`${command}\` again to see what it does now.`,
      "PHASE_PRECONDITION",
    );
  }

  await database.leave();
  try {
    const ended = await startAndFollow(release, { id: newRunId(), start, plan, bound });
    requireStarted(release, ended, { image: target.id, words });
  } catch (error) {
    // While it may still go on, it needs the one-time approval of the database step.
    const after = await releaseFacts(release.server, release.plan).catch(() => undefined);
    if (after !== undefined && after.run?.state !== "running") {
      // One that stays expires by itself.
      await database.clear().catch(() => undefined);
    }
    throw error;
  }
  deps.reporter.success(
    `${environment} runs ${words} again: nothing was built, and no release command ran. ${database.outcome}`,
  );
  return {
    kind: "rolled-back",
    status: "deployed",
    target: viewOf(target),
    from: viewOf(current),
    paused: false,
    how: "image",
    database: database.record,
  };
}
