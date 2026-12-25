/**
 * The look at the app's lock before a command that no lock on the server keeps apart from a deploy:
 * shutting a server down or replacing its disk can cut a deploy off in the middle of a migration.
 */
import { OpsCrewError } from "@opscrew/core";
import { START_LOCK } from "@opscrew/iac-templates";
import { NOTHING_CHANGED } from "../promote/shared";
import { serverWords } from "../shared/server-address";
import { READ_TIMEOUT_MS, serverHost } from "./hosts";
import type { SnapshotRun } from "./run";

/** Opened for reading only, so that the look makes no file. */
const LOOK = `if [ -f ${START_LOCK} ] && ! ( exec 7< ${START_LOCK} && flock -n 7 ); then echo busy; else echo free; fi`;

/** What the app's lock on `server` says; `unknown` when the server doesn't. */
async function lockOn(run: SnapshotRun, server: string): Promise<"busy" | "free" | "unknown"> {
  try {
    const said = await (await serverHost(run, server)).run(LOOK, READ_TIMEOUT_MS);
    const word = said.exitCode === 0 ? said.stdout.trim() : "";
    return word === "busy" || word === "free" ? word : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Where the repository's host can't say whether a deploy runs (`run.unseenDeploy`), asks each of
 * `servers` itself: a deploy holds the app's lock there while it changes the app. A server that
 * doesn't answer may be what the command repairs, so in a terminal the command goes on to its
 * approval, which says that OpsCrew can't see the deploys; a script is refused.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before the change; `command` is the one to run again.
 */
export async function requireNoDeployAtWork(
  run: SnapshotRun,
  servers: readonly string[],
  command: string,
): Promise<void> {
  if (run.unseenDeploy === undefined) return;
  for (const server of new Set(servers)) {
    const lock = await lockOn(run, server);
    if (lock === "busy") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A deploy or another change of the app is at work on ${serverWords(server)}. ${NOTHING_CHANGED}`,
        { hint: `Let it end, then run \`${command}\` again.` },
      );
    }
    if (lock === "unknown" && !run.deps.interactive) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${run.unseenDeploy} OpsCrew could not see on ${serverWords(server)} whether a deploy is at work there either, and this command could cut one off halfway. ${NOTHING_CHANGED}`,
        {
          hint: `Make sure that no deploy runs, then run \`${command}\` in a terminal and approve it there.`,
        },
      );
    }
  }
}
