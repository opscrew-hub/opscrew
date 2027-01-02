/**
 * Starts the version that runs once more, with no build (feature 123, FR-12307): `opscrew release
 * --again`, and the start after a changed value or key. The app then has the deploy secrets its server
 * has now. It takes the deployment files from the server's own repository, so neither the commit nor the
 * Git host is needed on this computer.
 */
import type { ApprovalRequest } from "@opscrew/contracts";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import { hashListed } from "../app-control/plan";
import type { PhaseDeps } from "../context";
import { NOTHING_CHANGED } from "../promote/shared";
import {
  afterChange,
  type CoveredChange,
  coveredHash,
  coveredRequest,
  requireApproval,
} from "./change";
import { openRun, releaseCommandLine, releasedEnvironment, requireReleased } from "./environment";
import {
  auditOf,
  doneText,
  newRunId,
  type Run,
  refuse,
  requireStarted,
  type Start,
  settleLastRun,
  startAndFollow,
} from "./follow";
import type { ReleaseResult } from "./run";
import { type ReleasedVersion, releasedVersions, releaseFacts } from "./server";
import { shortCommit } from "./show";

export interface AgainOptions {
  /** `--plan-only`: show the plan, and neither follow nor note another run. */
  planOnly?: boolean;
  /** `--approve <hash>` of a script. */
  approved?: readonly string[];
  /** A change the same approval covers, made just before the start. */
  change?: CoveredChange;
}

/** A version in an approval: `0123456789ab "Show prices"`, or its image's id. */
export const versionWords = (
  version: Pick<ReleasedVersion, "id" | "commit" | "subject">,
): string =>
  version.commit === undefined
    ? `a version without a commit (image ${version.id.slice(7, 19)})`
    : `${shortCommit(version.commit)}${version.subject === undefined ? "" : ` "${version.subject}"`}`;

/** The end of a start's text: what it is good for, and its own hash ({@link isReleaseRequest}). */
export const startTail = (what: string, hash: string): string[] => [
  "",
  `This approval works once: for this ${what}, on this server, over what it runs now.`,
  `Plan hash: ${hash}`,
];

/** What a start without a build is made of. */
export interface ExistingStart {
  start: Start & { start: NonNullable<Start["start"]>; image: { id: string } };
  /** The last run there, so an approval works once. */
  lastRun: string | undefined;
}

/** The hash of {@link ExistingStart}: everything that decides what happens on which server. */
export function existingStartHash(run: Run, { start, lastRun }: ExistingStart): string {
  return sha256Hex(
    canonicalJson({
      kind: start.start.what,
      app: run.plan.app.name,
      environment: run.environment,
      version: start.image.id,
      files: start.commit,
      script: start.scriptSha256,
      lastRun: lastRun ?? null,
      server: [...run.server.hostKeys].sort(),
    }),
  );
}

/** Starts the running version again on the environment `deps` belong to. */
export async function startAgain(
  deps: PhaseDeps,
  options: AgainOptions = {},
): Promise<ReleaseResult> {
  const { change } = options;
  const environment = await releasedEnvironment(deps, "start the app again");
  const opened = await openRun(environment);
  const { run } = opened;
  let { facts } = opened;
  if (options.planOnly !== true) {
    // Another start is never this one: the values may have changed since it read them.
    await settleLastRun(run, facts, () => false);
    facts = await releaseFacts(run.server, run.plan);
  }
  const versions = await releasedVersions(run.server, run.plan);
  const { files, running } = requireReleased(run, versions, "start the running version again");
  const version = versions.versions.find(({ id }) => id === running) ?? {
    id: running,
    ...(facts.running === "" ? {} : { commit: facts.running }),
  };
  const start: ExistingStart["start"] = {
    commit: files.commit,
    scriptSha256: files.scriptSha256,
    image: { id: running },
    start: {
      what: "again",
      ...(version.commit === undefined ? {} : { commit: version.commit }),
    },
  };
  const own = existingStartHash(run, { start, lastRun: facts.run?.id });
  const hash = coveredHash(own, change);
  const command = change?.command ?? `opscrew release --again${run.flags}`;
  if ((options.approved?.length ?? 0) > 0 && !hashListed(options.approved ?? [], hash)) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `What this would do changed since that plan was made: ${change === undefined ? "" : "the change itself, "}the running version, its deployment files or the server's host key. ${NOTHING_CHANGED}`,
      { hint: `Run \`${command} --plan-only\` to make a new plan.` },
    );
  }
  const audit = auditOf(run, version.commit ?? "");
  const bound = `script ${files.scriptSha256}; image ${running}; plan ${hash}`;
  await audit("plan again", "ask", bound);
  const request: ApprovalRequest & { planHash: string } = {
    kind: "remote-exec",
    title: `Release ${version.commit === undefined ? "the running version" : shortCommit(version.commit)} of ${run.plan.app.name} to ${run.environment} again`,
    details: [
      `Running now: ${versionWords(version)}`,
      "It starts again from the image the server has: nothing is built, and the app gets the values its server has now.",
      ...releaseCommandLine(run.plan),
      `Files:       the deployment files of ${shortCommit(files.commit)}, as they run now`,
      `Server:      ${run.server.hostKeys.length === 0 ? "no host key is pinned for it" : `host key ${run.server.hostKeys.join(", ")}`}`,
      `Script:      SHA-256 ${files.scriptSha256}`,
      ...startTail("start", hash),
    ].join("\n"),
    planHash: hash,
  };
  const approval = await requireApproval(
    deps,
    { ...coveredRequest(request, change), planHash: hash },
    {
      plan: change === undefined ? "new start" : "change",
      unchanged: NOTHING_CHANGED,
      command,
    },
  ).catch(async (error: unknown) => {
    await audit("again refused", "deny", bound);
    throw error;
  });
  const now = await releaseFacts(run.server, run.plan);
  if (now.image !== facts.image) {
    throw refuse(
      "The server runs another version than when you approved this.",
      `Run \`${command}\` again to see what it does now.`,
    );
  }
  const ended = await afterChange(change, approval, hash, async () => {
    const after = await startAndFollow(run, { id: newRunId(), start, plan: run.plan, bound });
    requireStarted(run, after, { image: running, words: versionWords(version) });
    return after;
  });
  const commit = version.commit ?? ended.running;
  const summary = doneText(run, { what: "again", commit });
  deps.reporter.success(summary);
  return { changed: true, commit, summary };
}
