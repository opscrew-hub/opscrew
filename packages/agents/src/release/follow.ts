/**
 * What every start on the server of an environment its user releases shares (feature 123): the run of
 * `opscrew release`, of a rollback and of the running version's new start, each a process of its own
 * there, which a lost connection doesn't stop. Whoever comes next follows it, or is told how it ended.
 */
import { randomBytes } from "node:crypto";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import {
  RELEASE_BUSY_CODE,
  type ReleaseRun,
  type RunKind,
  releaseCleanScript,
  releaseFollowScript,
  releaseSeenScript,
  releaseStartScript,
  VALUES_END,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { NOTHING_CHANGED } from "../promote/shared";
import { type LastRun, type ReleaseFacts, type ReleaseServer, releaseFacts } from "./server";
import { harmless, shortCommit } from "./show";

const FOLLOW_MS = 12 * 60 * 60_000;
/** How many of a failed run's last lines are shown again. */
export const LAST_LINES = 30;

/** One start on the server, once its command knows the environment. */
export interface Run {
  deps: PhaseDeps;
  plan: DeployPlan;
  environment: string;
  /** What the commands in hints add. */
  flags: string;
  server: ReleaseServer;
}

/** A {@link Run} before, or without, a connection to the server. */
export type RunPlace = Omit<Run, "server">;

/** A refusal before any change. */
export const refuse = (message: string, hint: string) =>
  new OpsCrewError("PHASE_PRECONDITION", `${message} ${NOTHING_CHANGED}`, { hint });

/** A run in a few words: `release of 0123456789ab`. */
const runName = ({ what, commit }: Pick<LastRun, "what" | "commit">): string => {
  const words = { release: "release of", rollback: "rollback to", again: "new start of" };
  return `${words[what]} ${commit === "" ? "a version without a commit" : shortCommit(commit)}`;
};

/** The command that follows a run of this kind, or says how it ended. */
const followCommand = (what: RunKind, flags: string): string =>
  ({
    release: `opscrew release${flags}`,
    rollback: `opscrew rollback${flags}`,
    again: `opscrew release --again${flags}`,
  })[what];

/** The last line ssh or the server said, harmless. */
const reasonOf = (stderr: string): string => {
  const line = harmless(stderr.trim().split("\n").at(-1) ?? "");
  return line === "" ? "" : `: ${line.replace(/\.$/, "")}`;
};

/** Prints the run `id` until it ends, and returns its lines. */
export async function follow(
  run: Run,
  { id, what }: Pick<LastRun, "id" | "what">,
  print: boolean,
): Promise<string[]> {
  const { deps, plan, server } = run;
  const lines: string[] = [];
  const show = (line: string) => {
    lines.push(harmless(line));
    if (lines.length > 10 * LAST_LINES) lines.splice(0, lines.length - LAST_LINES);
    if (print) deps.reporter.info(harmless(line));
  };
  const result = await server.shell.run(releaseFollowScript(plan, id), {
    timeoutMs: FOLLOW_MS,
    onLine: (stream, line) => {
      if (stream === "stdout") show(line);
    },
  });
  if (result.exitCode !== 0) {
    throw lost(run, what, reasonOf(deps.redactor.redact(result.stderr)));
  }
  return lines;
}

/** The error for a connection that ended while the server goes on. */
export const lost = (run: Run, what: RunKind, reason: string) =>
  new OpsCrewError(
    "COMMAND_FAILED",
    `The connection to the server was lost${reason}. The ${what === "again" ? "new start" : what} goes on there without it.`,
    {
      hint: `Run \`${followCommand(what, run.flags)}\`: it follows the same run, or says how it ended.`,
    },
  );

/** Notes that the user was shown how `last` ended. */
export async function noteSeen({ server, plan }: Run, last: Pick<LastRun, "id">): Promise<void> {
  // A note that can't be written only shows the same result once more.
  await server.shell.run(releaseSeenScript(plan, last.id)).catch(() => undefined);
}

/** Writes what happens with `commit` to the audit log. */
export const auditOf =
  (run: RunPlace, commit: string) =>
  (action: string, decision: "ask" | "deny" | "approved", detail: string) =>
    run.deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action,
      target: run.plan.app.name,
      decision,
      detail: `env ${run.environment}; ${commit === "" ? "no commit" : `commit ${commit}`}; ${detail}`,
    });

/** Removes what a run that was cut off left on the server; the next run does it as well. */
async function cleanUp({ server, plan }: Run): Promise<void> {
  await server.shell.run(releaseCleanScript(plan), { timeoutMs: 120_000 }).catch(() => undefined);
}

/** What the server runs after a release that didn't go through, from what it says itself. */
export function stillRuns(facts: Pick<ReleaseFacts, "image" | "running">): string {
  if (facts.image === "") return "Nothing runs there yet.";
  return facts.running === ""
    ? "The version from before keeps running."
    : `The server runs ${shortCommit(facts.running)}.`;
}

/**
 * Says how the run `id` ended, from what the server left and never from its log.
 * @throws OpsCrewError when it failed, was cut off or still runs.
 */
async function conclude(
  run: Run,
  { id, what }: Pick<LastRun, "id" | "what">,
  lines: readonly string[],
): Promise<ReleaseFacts> {
  const facts = await releaseFacts(run.server, run.plan);
  const last = facts.run;
  if (last?.id !== id) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Another release started on the server meanwhile, so how this one ended isn't known. ${stillRuns(facts)}`,
      {
        hint: `\`${followCommand(last?.what ?? "release", run.flags)}\` follows the one that runs.`,
      },
    );
  }
  const audit = auditOf(run, last.commit);
  if (last.state === "running") throw lost(run, what, "");
  if (last.state === "done") {
    await audit(`${what} finished`, "approved", `run ${id}`);
    return facts;
  }
  await audit(`${what} ${last.state === "failed" ? "failed" : "cut off"}`, "approved", `run ${id}`);
  await noteSeen(run, last);
  if (last.state === "cut") {
    await cleanUp(run);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The ${runName(last)} was cut off on the server, as by a restart. ${stillRuns(facts)}`,
      {
        hint: `Check the app with \`opscrew status${run.flags}\`, then run \`${followCommand(what, run.flags)}\` again.`,
      },
    );
  }
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `The ${runName(last)} failed. ${stillRuns(facts)}${lines.length === 0 ? "" : `\nIts last lines:\n${lines.slice(-LAST_LINES).join("\n")}`}`,
    {
      hint: `Fix what the lines above name, then ${what === "release" ? "release again" : "run the command again"}.`,
    },
  );
}

/** @throws OpsCrewError when a run ended well, but the server runs another version than it started. */
export function requireStarted(
  run: Run,
  facts: ReleaseFacts,
  started: { commit: string } | { image: string; words: string },
): void {
  const byImage = "image" in started;
  if (byImage ? runsImage(facts, started.image) : facts.running === started.commit) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `The run on the server ended, but ${byImage ? started.words : shortCommit(started.commit)} isn't what runs there. ${stillRuns(facts)}`,
    {
      hint: `The lines above say why ${byImage ? "that" : "the new"} version was not started, or another release came after it. \`opscrew ${byImage ? "status" : "release"}${run.flags}\` shows what ${byImage ? "runs" : "would change"} now.`,
    },
  );
}

/** True when the app's folder names the image `id` (`sha256:…`) as the one that runs. */
const runsImage = (facts: ReleaseFacts, id: string): boolean =>
  facts.image !== "" && facts.image.endsWith(id.replace("sha256:", ""));

/**
 * Looks at the last run on the server before anything new: one that goes on is followed to its end, and
 * one that ended unseen is reported. Returns it when it is what this command would do too (`same`) and
 * its version still runs; `changed` says whether it ended just now.
 */
export async function settleLastRun(
  run: Run,
  facts: ReleaseFacts,
  same: (last: LastRun) => boolean,
): Promise<{ last: LastRun; changed: boolean } | undefined> {
  const { deps } = run;
  const { run: last } = facts;
  if (last === undefined) return undefined;
  const running = last.state === "running";
  if (!running && last.seen) return undefined;
  const wanted = same(last);
  const name = runName(last);
  if (!running && !wanted) {
    const how = { done: "succeeded", failed: "failed", cut: "was cut off" }[last.state as "done"];
    deps.reporter.info(`The ${name} before this one ${how}; nobody had been shown that yet.`);
    if (last.state === "cut") await cleanUp(run);
    await noteSeen(run, last);
    return undefined;
  }
  deps.reporter.step(
    running ? `A ${name} is running on the server. Following it` : `Reading how the ${name} ended`,
  );
  const lines = await follow(run, last, running);
  const now = await conclude(run, last, lines);
  await noteSeen(run, last);
  const stays = last.image === undefined ? now.running === last.commit : now.image === last.image;
  if (!stays) {
    deps.reporter.info(
      `The ${name} ended, but the server runs another version now. ${stillRuns(now)} This ${wanted ? last.what : "command"} goes on.`,
    );
    return undefined;
  }
  deps.reporter.success(doneText(run, last));
  if (wanted) return { last, changed: running };
  deps.reporter.info(
    last.what === "release"
      ? "That was another commit, so this release goes on with yours."
      : "That wasn't what you asked for now, so this command goes on.",
  );
  return undefined;
}

/** What is so once a run succeeded. */
export function doneText(
  { environment }: Pick<Run, "environment">,
  { what, commit }: Pick<LastRun, "what" | "commit">,
): string {
  const version = commit === "" ? "The version without a commit" : shortCommit(commit);
  return {
    release: `${version} was released to ${environment}.`,
    rollback: `${environment} runs ${commit === "" ? "the version without a commit" : version} again.`,
    again: `${version} started again on ${environment}.`,
  }[what];
}

/** Runs `script` on the server. @throws OpsCrewError with `what` when it fails. */
export async function onServer(
  { deps }: Run,
  shell: RemoteExec,
  script: string,
  what: string,
  input?: string,
): Promise<void> {
  const result = await shell.run(script, {
    timeoutMs: 120_000,
    ...(input === undefined ? {} : { input }),
  });
  if (result.exitCode === 0) return;
  const reason = reasonOf(deps.redactor.redact(result.stderr));
  if (result.exitCode === RELEASE_BUSY_CODE) {
    throw refuse("Another release is running on the server.", "Run the command again: it follows.");
  }
  throw new OpsCrewError("COMMAND_FAILED", `${what}${reason}.`, {
    hint: "Check that the server answers (`opscrew status`), then release again.",
  });
}

/** What a start does, as its approval bound it: a {@link ReleaseRun} without the id, which is its own. */
export type Start = Omit<ReleaseRun, "id">;

/**
 * Starts `start` on the server, follows it to its end and returns what the server then runs. `plan` is
 * the one whose files it starts with, `bound` what the audit log says of it, and `values` the public
 * values its build gets.
 * @throws OpsCrewError when it did not start, failed, was cut off or can't be followed.
 */
export async function startAndFollow(
  run: Run,
  input: { id: string; start: Start; plan: DeployPlan; bound: string; values?: readonly string[] },
): Promise<ReleaseFacts> {
  const { id, start, plan, bound } = input;
  const what: RunKind = start.start?.what ?? "release";
  const commit = start.start === undefined ? start.commit : (start.start.commit ?? "");
  await auditOf(run, commit)(`start ${what}`, "approved", `${bound}; run ${id}`);
  await onServer(
    run,
    run.server.shell,
    releaseStartScript(plan, { id, ...start }),
    `The ${what === "again" ? "new start" : what} could not be started on the server`,
    [...(input.values ?? []), VALUES_END, ""].join("\n"),
  );
  run.deps.reporter.step(
    {
      release: `Releasing ${shortCommit(commit)} on the server`,
      rollback: "Starting the earlier version on the server",
      again: "Starting the running version again on the server",
    }[what],
  );
  const lines = await follow(run, { id, what }, true);
  const facts = await conclude(run, { id, what }, lines);
  await noteSeen(run, { id });
  return facts;
}

/** An id for a new run. */
export const newRunId = (): string => randomBytes(8).toString("hex");
