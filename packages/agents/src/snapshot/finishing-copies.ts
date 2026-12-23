/**
 * The restore's look for a copy of the app that still writes to the database although the plan has
 * none (feature 100): one the autoscaler told to stop that is finishing its job, also on a server
 * that left the plan, and one it could not stop. A restore under it would lose its writes or mix
 * them into the restored data.
 */
import { COPY_CONTROL_IDLE_WORKERS_REL, FINISHING_COPIES_REL } from "@opscrew/connector-ssh-host";
import { durationText, OpsCrewError, upperFirst } from "@opscrew/core";
import { appDir, CONTROLLERS_DIR, shellQuote } from "@opscrew/iac-templates";
import { NOTHING_CHANGED } from "../promote/shared";
import { hostFailure, READ_TIMEOUT_MS, type ScriptHost, serverHost } from "./hosts";
import type { SnapshotRun } from "./run";

const NAME = "[a-z][a-z0-9-]{0,62}";
/** The exit code of a command whose machine has no app's folder (`hosts.ts`). */
const NO_FOLDER = 3;

/**
 * On `app`: `controllers` when it has or had one, then `finishing <worker> <server> <seconds left>`
 * for each copy that may still be at its job ({@link FINISHING_COPIES_REL}), by the server's clock.
 */
const FINISHING = [
  `[ -d ${CONTROLLERS_DIR} ] || exit 0`,
  "echo controllers",
  `if [ -f ${FINISHING_COPIES_REL} ] && [ ! -L ${FINISHING_COPIES_REL} ]; then`,
  "  now=$(date -u +%s)",
  "  while read -r worker server until rest; do",
  '    case "$until" in "" | *[!0-9]*) continue ;; esac',
  '    if [ "$until" -gt "$now" ]; then echo "finishing $worker $server $((until - now))"; fi',
  `  done < ${FINISHING_COPIES_REL}`,
  "fi",
].join("\n");

/** On an extra server: `runs <service>` for each running container, `idle <worker>` per marker. */
function runningScript(app: string): string {
  const services = `docker ps --filter ${shellQuote(`label=com.docker.compose.project=${app}`)} --filter label=com.docker.compose.oneoff=False --format ${shellQuote('runs {{.Label "com.docker.compose.service"}}')}`;
  return [
    `${services} || exit 1`,
    `for f in ${COPY_CONTROL_IDLE_WORKERS_REL}/*; do`,
    '  if [ -f "$f" ]; then echo "idle $(basename "$f")"; fi',
    "done",
  ].join("\n");
}

/** The first group of each line of `stdout` that `pattern` matches. */
function named(stdout: string, pattern: RegExp): string[] {
  return stdout.split(/\r?\n/).flatMap((line) => pattern.exec(line.trim())?.[1] ?? []);
}

/**
 * Refuses a restore while a copy may still write to the app's data. The plan has no copies when
 * this runs; an app that never had a controller costs one read on its own server (`app`).
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the worker, its server and the way out, and
 * `COMMAND_FAILED` when a server that may still run a copy doesn't answer.
 */
export async function requireNoFinishingCopies(run: SnapshotRun, app: ScriptHost): Promise<void> {
  if (app.local) return;
  const { plan } = run;
  const what = "see whether a copy of the app still runs";
  const read = await app.run(FINISHING, READ_TIMEOUT_MS);
  if (read.exitCode !== 0 || read.timedOut === true) throw hostFailure(run, app, read, what);
  for (const line of read.stdout.split(/\r?\n/)) {
    const found = new RegExp(`^finishing (${NAME}) (${NAME}) (\\d{1,9})$`).exec(line.trim());
    if (found === null) continue;
    const [, worker, server, left] = found;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A copy of ${worker} on server ${server} was told to stop and may still be finishing its job, so it would write to the database while OpsCrew restores it. ${NOTHING_CHANGED}`,
      {
        hint: `It has stopped in ${durationText(Math.ceil(Number(left) / 60) * 60_000)} at the latest: try again then.`,
      },
    );
  }
  if (!/^controllers$/m.test(read.stdout)) return;
  const workers = new Set(["app", ...plan.processes.workers.map((worker) => worker.name)]);
  for (const { name } of plan.servers ?? []) {
    const host = await serverHost(run, name);
    const result = await host.run(runningScript(plan.app.name), READ_TIMEOUT_MS);
    if (result.exitCode === NO_FOLDER) continue;
    if (result.exitCode !== 0 || result.timedOut === true) {
      throw hostFailure(run, host, result, `${what} there`);
    }
    const idle = named(result.stdout, new RegExp(`^idle (${NAME})$`));
    const copy = named(result.stdout, new RegExp(`^runs (${NAME})$`)).find(
      (service) => workers.has(service) || idle.includes(service),
    );
    if (copy === undefined) continue;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${upperFirst(host.name)} still runs a copy of ${copy}, which the plan no longer has there, so it would write to the database while OpsCrew restores it. ${NOTHING_CHANGED}`,
      {
        hint: `If it was told to stop, it ends with its job: try again then. Otherwise stop it on that server as deploy: \`docker compose -p ${plan.app.name} -f ${appDir(plan)}/compose.yaml stop ${copy}\`.`,
      },
    );
  }
}
