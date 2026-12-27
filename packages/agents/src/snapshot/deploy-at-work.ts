/**
 * The look at the app's lock before a command that no lock on the server keeps apart from a deploy:
 * shutting a server down or replacing its disk can cut a deploy off in the middle of a migration.
 */
import { OpsCrewError } from "@opscrew/core";
import { START_LOCK } from "@opscrew/iac-templates";
import { onGitHub } from "@opscrew/plan-schema";
import { NOTHING_CHANGED } from "../promote/shared";
import { serverWords } from "../shared/server-address";
import { READ_TIMEOUT_MS, serverHost } from "./hosts";
import { type SnapshotRun, unsureServersText } from "./run";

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
 * For a repository that isn't on GitHub, asks each of `servers` whether a deploy is at work there: it
 * holds the app's lock while it changes the app. Looked at whatever the host said, since a run that
 * was cancelled there may go on here, and a deploy may start while an approval waits. A server that
 * doesn't answer may be what the command repairs, so only a script whose host couldn't say either is
 * refused; otherwise the approval names it (`unseenDeployLines`), and the `last` look, right before
 * the change, warns of one the approval didn't name.
 *
 * Each of a deploy's scripts takes the lock of the server it changes, the app's other servers too
 * (`serverCommands`), and none is held between two of them, so a free lock doesn't say that no
 * deploy runs.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before the change; `command` is the one to run again.
 */
export async function requireNoDeployAtWork(
  run: SnapshotRun,
  servers: readonly string[],
  command: string,
  o: { last?: boolean } = {},
): Promise<void> {
  if (onGitHub(run.plan.cicd)) return;
  const unsure: string[] = [];
  for (const server of new Set(servers)) {
    const lock = await lockOn(run, server);
    if (lock === "busy") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A deploy or another change of the app is at work on ${serverWords(server)}. ${NOTHING_CHANGED}`,
        {
          hint: `Let it end, then run \`${command}\` again. If no deploy runs any more and this stays so, it hangs: restart that server yourself (in its provider's console, or on the machine), then run it again.`,
        },
      );
    }
    if (lock === "unknown") unsure.push(server);
  }
  if (unsure.length === 0) return;
  if (run.unseenDeploy !== undefined && !run.deps.interactive) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${run.unseenDeploy} ${unsureServersText(run, unsure)} ${NOTHING_CHANGED}`,
      {
        hint: `Make sure that no deploy runs, then run \`${command}\` in a terminal and approve it there.`,
      },
    );
  }
  if (o.last !== true) {
    run.unsureServers = new Set(unsure);
    return;
  }
  const unsaid = unsure.filter((server) => run.unsureServers?.has(server) !== true);
  if (unsaid.length > 0) run.deps.reporter.warn(unsureServersText(run, unsaid));
}
