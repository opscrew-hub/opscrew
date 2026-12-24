/**
 * A move to another Cloudflare account whose app server is gone for good (feature 105, plan 4.2):
 * `opscrew cloudflare move --finish --server-lost app` after the switch, `--abort --server-lost
 * app` before it. `opscrew retarget --server-lost app`, which sets the app up on a new server, waits
 * for the move to end, so the move must be able to end without the old one:
 * - each covered environment's server is asked whether it still exists, on every run. Silence is
 *   enough, also for a server OpsCrew created: `retarget` wants it deleted, and asks again;
 * - one approval bound to its hash, with `app` typed, gives them up; it is kept for later runs;
 * - from then on `MoveEnvironment.lost` tells every step that no server may be asked: the app's
 *   values come from this computer's record, nothing is stopped, deployed or read there, and the
 *   buckets are copied and emptied from this computer.
 */
import { canonicalJson, listText, OpsCrewError, sha256Hex, upperFirst } from "@opscrew/core";
import { addressUpdaterName } from "@opscrew/iac-templates";
import { isHostingTarget, isServerlessProvider } from "@opscrew/plan-schema";
import { notLost, requireConfirmOff } from "../retarget/lost";
import { askOldSide, type LostAnswer } from "../retarget/lost-check";
import {
  LOST_FLAG,
  LOST_NAME,
  NOTHING,
  refused,
  SERVER_LOST_TITLE,
} from "../retarget/lost-refusals";
import { RUN_COMMAND } from "../retarget/texts";
import { tunnelModules } from "../rotate/infra";
import {
  hasDeployment,
  readPortainerConnection,
  readServerAddresses,
  serverAddress,
} from "../shared";
import { clearDeployPause } from "../shared/deploy-pause";
import { typedApprovalRefused } from "../snapshot/restore-checks";
import { bucketKeyVariable, readAppValues } from "../values/record";
import { moveBuckets, resumeCheck } from "./buckets";
import { serverWords } from "./connector";
import { clearWindow, readAppProgress, recordServersLost } from "./progress";
import {
  ABORT_COMMAND,
  appCommand,
  appWords,
  environmentDeps,
  FINISH_COMMAND,
  moveAudit,
} from "./texts";
import type { MoveEnvironment, MoveSession } from "./types";

/** As `retarget --server-lost` asks: three tries over about a minute before silence counts. */
const TRIES = 3;

/** What `--server-lost` and `--confirm-off` say. */
export interface GiveUpServers {
  serverLost?: string | undefined;
  confirmOff?: string | undefined;
}

/** The server or the Portainer of `environment` in words, with its name when the move covers more. */
function placeOf(session: MoveSession, environment: MoveEnvironment): string {
  const { plan } = environment;
  const words = plan.target.provider === "portainer" ? "your Portainer" : serverWords(plan);
  return session.environments.length === 1 ? words : `${words} (${environment.environment})`;
}

const hasServer = ({ plan }: MoveEnvironment): boolean =>
  hasDeployment(plan) &&
  !isServerlessProvider(plan.target.provider) &&
  !isHostingTarget(plan.target);

/** Asks the environment's server, or its Portainer, whether it still exists. Changes nothing. */
async function ask(
  session: MoveSession,
  environment: MoveEnvironment,
  confirmedOff: boolean,
): Promise<LostAnswer> {
  const deps = environmentDeps(session, environment);
  const { plan } = environment;
  session.deps.reporter.step(
    `Asking whether ${placeOf(session, environment)} still exists (up to about a minute; it changes nothing)`,
  );
  const { own } = await readServerAddresses(deps.paths);
  const { engine } = session.services;
  const address = await serverAddress(deps, plan, { engine });
  // Silence says something only of an address that was asked.
  if (plan.target.provider !== "portainer" && address === undefined && own === undefined) {
    throw refused(
      `This computer doesn't know the address of ${placeOf(session, environment)}, so OpsCrew can't ask whether it still exists.`,
      "Run the command on the computer that ran `opscrew provision` (it keeps the servers' addresses in .opscrew/server.json).",
    );
  }
  return askOldSide({
    deps,
    services: session.services,
    plan,
    target: plan.target,
    address,
    own,
    portainer: await readPortainerConnection(deps.paths),
    domain: true,
    tries: TRIES,
    confirmedOff,
  });
}

/** The app's values the finish needs and this computer's record lacks, by name. */
async function missingValues(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<string[]> {
  const { plan } = environment;
  // Only the settings of an app whose bucket is on R2 name the account.
  if (!moveBuckets(plan).some((bucket) => bucket.root === "storage")) return [];
  const recorded = await readAppValues(environmentDeps(session, environment));
  const known = { ...recorded?.build, ...recorded?.app };
  return plan.app.env
    .filter((variable) => variable.optional !== true && !bucketKeyVariable(plan, variable.name))
    .map((variable) => variable.name)
    .filter((name) => known[name] === undefined);
}

/** What this version can't finish without the server, and the values only that server had. */
async function requireSupported(session: MoveSession, environment: MoveEnvironment) {
  const { plan } = environment;
  const app = appWords(environment);
  const restore = `If its provider has a backup or a snapshot of the whole server, restore it in its console, then run \`${FINISH_COMMAND}\` again. Without one, this version can't end the move: say in an issue that you need it.`;
  if (tunnelModules(plan).length > 0) {
    throw refused(
      `${upperFirst(app)} is reached through a Cloudflare Tunnel whose connector ran on the lost server, and the finish can't move that connector without it yet.`,
      restore,
    );
  }
  if (addressUpdaterName(plan) !== undefined) {
    throw refused(
      `${upperFirst(app)} ran on a server at home, whose address updater the finish has to change there, so it can't end without that server yet.`,
      restore,
    );
  }
  const missing = await missingValues(session, environment);
  if (missing.length > 0) {
    throw refused(
      `This computer has no record of ${listText(missing)} of ${app}, and the lost server can't be asked any more.`,
      `Run the command on the computer that set the app up, or bring its recovery copy here (\`opscrew secrets restore\`). Then run the same command again.`,
    );
  }
}

/** What the finish, or the abort, does without the servers given up. */
function consequences(lost: readonly MoveEnvironment[], mode: "finish" | "abort"): string[] {
  const buckets = lost.some(({ plan }) => moveBuckets(plan).length > 0);
  const next = `\`${RUN_COMMAND} --to <target> ${LOST_FLAG}\``;
  if (mode === "abort") {
    return [
      `The abort goes on without ${lost.length === 1 ? "that server" : "those servers"}: it asks nothing there and leaves what the move put there.`,
      ...(buckets ? ["The buckets in the new account are emptied from this computer."] : []),
      `The app stays offline until you set it up on a new server: ${next}, once the abort has ended.`,
    ];
  }
  return [
    "Nothing is stopped or deployed: no maintenance window is needed, as nothing writes there any more.",
    ...(buckets
      ? [
          "The app's settings for the new account come from OpsCrew's record on this computer, and the buckets are copied from this computer.",
        ]
      : []),
    `The app stays offline until you set it up on a new server: ${next}, once the finish has ended. That deletes nothing at your provider by itself, and asks once more whether the old server is gone.`,
  ];
}

/**
 * Gives up the servers that are lost, before the finish or the abort changes anything: with
 * `--server-lost app`, or once an earlier run of the move recorded it. Each is asked again on every
 * run, and an environment whose server answers goes the ordinary way.
 * @throws OpsCrewError `INVALID_INPUT` for another name; `PHASE_PRECONDITION` when none is lost,
 * OpsCrew can't tell, or the finish can't do without one; `APPROVAL_REFUSED`. Nothing was changed.
 */
export async function giveUpLostServers(
  session: MoveSession,
  options: GiveUpServers,
  mode: "finish" | "abort",
): Promise<void> {
  const { serverLost, confirmOff } = options;
  const command = mode === "finish" ? FINISH_COMMAND : ABORT_COMMAND;
  const recorded = new Set((await readAppProgress(session.paths)).serverLost ?? []);
  requireConfirmOff(confirmOff, serverLost !== undefined || recorded.size > 0);
  if (serverLost === undefined && recorded.size === 0) return;
  if (serverLost !== undefined && serverLost !== LOST_NAME) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--server-lost ${serverLost}: this move only waits for the app's own server, whose name is ${LOST_NAME}. ${NOTHING}`,
      { hint: `Run \`${command} ${LOST_FLAG}\`.` },
    );
  }
  const lost: { environment: MoveEnvironment; lines: string[] }[] = [];
  let alive: (() => OpsCrewError) | undefined;
  for (const environment of session.environments) {
    const { environment: name } = environment;
    if (!hasServer(environment) || (serverLost === undefined && !recorded.has(name))) continue;
    const answer = await ask(session, environment, confirmOff !== undefined);
    if (answer.kind === "lost") {
      lost.push({ environment, lines: answer.lines });
      continue;
    }
    const words = placeOf(session, environment);
    if (answer.kind === "unclear") throw notLost(words, answer, NOTHING);
    alive ??= () =>
      notLost(
        words,
        answer,
        NOTHING,
        `Run \`${command}\` without --server-lost: it goes on with that server. If you want to give the server up with its data, switch it off in your provider's console first, then run the same command again.`,
      );
    if (recorded.has(name)) {
      session.deps.reporter.warn(
        `${upperFirst(words)} answers again, so the move goes on with it. ${answer.how}`,
      );
    }
  }
  if (lost.length === 0) {
    await recordServersLost(session.deps, []);
    if (serverLost === undefined) return;
    throw (
      alive?.() ??
      refused("The app has no server of its own that could be lost.", `Run \`${command}\`.`)
    );
  }
  const names = lost.map(({ environment }) => environment.environment);
  if (mode === "finish") {
    for (const { environment } of lost) {
      // Once it is adopted, only the old account's pieces are left to remove.
      if (environment.plan.cloudflareMove?.step === "adopted") continue;
      await requireSupported(session, environment);
    }
  }
  if (!names.every((name) => recorded.has(name))) {
    await approve(session, lost, {
      mode,
      command: await appCommand(session, `${command} ${LOST_FLAG}`),
    });
  }
  await recordServersLost(session.deps, names);
  for (const { environment } of lost) environment.lost = true;
  // Every command a stop names keeps the flag.
  session.command = `${command} ${LOST_FLAG}`;
}

/** The one approval that gives the servers up: bound to the hash of all it says, `app` typed. */
async function approve(
  session: MoveSession,
  lost: readonly { environment: MoveEnvironment; lines: string[] }[],
  { mode, command }: { mode: "finish" | "abort"; command: string },
): Promise<void> {
  const { deps, zone } = session;
  const environments = lost.map(({ environment }) => environment);
  const details = [
    ...lost.flatMap(({ environment, lines }) => [
      `${upperFirst(placeOf(session, environment))} is given up. What OpsCrew asked, and what answered:`,
      ...lines.map((line) => `  - ${line}`),
    ]),
    "",
    ...consequences(environments, mode),
  ].join("\n");
  const hash = sha256Hex(
    canonicalJson({
      mode,
      zone,
      environments: environments.map((one) => one.environment),
      details,
    }),
  );
  const app = environments[0]?.plan.app.name ?? zone;
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `${SERVER_LOST_TITLE} ${mode} the move of ${app} to the other Cloudflare account without it`,
    details,
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: LOST_NAME,
  });
  if (!approval.approved) {
    throw typedApprovalRefused(
      "The lost server was not given up",
      approval.reason,
      command,
      LOST_NAME,
      hash,
    );
  }
  if (session.approve === hash) session.approve = undefined;
  await moveAudit(deps, {
    kind: "remote-exec",
    action: "server lost",
    target: app,
    decision: "approved",
    detail: lost
      .map(({ environment, lines }) => `${environment.environment}: ${lines.join(" ")}`)
      .join(" "),
  });
}

/**
 * Ends what a maintenance window left when the server was lost during it: the app's deploys and its
 * scheduled check run again, and the window's record goes. Its hold went with the server.
 */
export async function endLostWindow(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<void> {
  const deps = environmentDeps(session, environment);
  const { window } = await readAppProgress(deps.paths);
  const own = window?.environment === environment.environment;
  const paused = await clearDeployPause(deps, session.github, environment.plan, "move");
  if (own) await clearWindow(deps);
  if (own || paused) await resumeCheck(session, environment);
}
