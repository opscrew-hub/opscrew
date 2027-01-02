/**
 * A move off a server that is gone for good (feature 105): `opscrew retarget --to <target>
 * --server-lost app`. It takes the move's own steps without the old side:
 * - **start:** what this version can't do is refused, the old side is asked whether it still exists
 *   (`lost-check.ts`), each part without a source is named by the user, and one approval bound to
 *   its hash, with `app` typed, shows what comes back, what is lost and that there is no way back;
 * - **create:** asked again right before; then the new server, and the app's DNS records with it;
 * - **no window:** nothing is copied, stopped or measured on the old side;
 * - **`--finish`:** the old side is forgotten. Nothing of it is deleted, as nothing answered.
 *
 * Its records, secrets and keys stay on this computer until `--finish`. `plan.retarget.lost` says
 * the move is one of these. A server OpsCrew created is asked for at its provider first
 * (`lost-provider.ts`), and its replacement may be on that provider again. The user's own server may
 * be set up anew at the address of the lost one ({@link inPlace}).
 */
import {
  appDirs,
  drillScheduleTag,
  STOPPED_MARKER,
  snapshotScheduleTag,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import {
  canonicalJson,
  formatMoney,
  isUserFacingError,
  listText,
  OpsCrewError,
  sha256Hex,
  upperFirst,
} from "@opscrew/core";
import { hasLogin, portainerStackName } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  isCloudProvider,
  isCloudTarget,
  readArtifact,
  secretsOnServer,
  servicesOn,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { destroyTexts } from "../destroy/texts";
import { followsBranch, workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { appImageOf, imageReference } from "../promote/image";
import { readPromotion } from "../promote/record";
import type { LargerApproval } from "../provision/pool-from-here";
import {
  assembleAppEnv,
  type GeneratedValues,
  readPortainerConnection,
  readServerAddresses,
} from "../shared";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { readableDeployPause } from "../shared/deploy-pause";
import { reasonOf } from "../shared/errors";
import { readValidJson } from "../shared/files";
import { requireOwnServerRecord } from "../shared/own-server";
import { mayGoBack } from "../shared/running-release";
import { serverWords } from "../shared/server-address";
import { readValuesFile } from "../shared/values-file";
import { typedApprovalRefused } from "../snapshot/restore-checks";
import { bucketKeyVariable, readAppValues } from "../values/record";
import { edgeMove } from "./edge";
import { oldSideTarget } from "./layouts";
import { balancedCopies, balancerServes } from "./lost-balancer";
import { copiesRelease } from "./lost-balancer-steps";
import { askOldSide, type LostAnswer } from "./lost-check";
import type { LostPool } from "./lost-pool";
import { askProvider, endItHint } from "./lost-provider";
import {
  EXTRA_LOST_TITLE,
  LOST_FLAG,
  LOST_NAME,
  NOTHING,
  refused,
  SERVER_LOST_TITLE,
  startCommand,
} from "./lost-refusals";
import { dataLines, type LostData, readRestoreRecord } from "./lost-source";
import { foundById, lookInState, newServerMade, type StateEngine } from "./lost-state";
import { oldPrimaries } from "./old-primary";
import { oldServer, sameAddress, sharesHost } from "./servers";
import { auditMove, type MoveSession, moveOf, remoteFor } from "./session";
import { placeWords, sideWords } from "./sides";
import {
  ABORT_COMMAND,
  edgeName,
  FINISH_COMMAND,
  managedDns,
  providerWords,
  RUN_COMMAND,
  rootSwitches,
} from "./texts";
import type { RetargetOptions } from "./types";
import { stepBefore } from "./window";

export {
  LOST_NAME,
  lostParts,
  refuseUnsupportedLost,
} from "./lost-refusals";

/** Three tries over about a minute before silence counts; a later run asks once. */
const FULL_TRIES = 3;
/** The user's own word for a machine at the old address that OpsCrew can't place. */
export const offFlag = (server: string = LOST_NAME): string => `--confirm-off ${server}`;

/**
 * True for the approval that gives a lost server up (`remote-exec`, by its title). A script grants
 * it with `--approve <hash> --confirm app` together, and no other request that way.
 */
export function isServerLostRequest(request: Pick<ApprovalRequest, "kind" | "title">): boolean {
  return (
    request.kind === "remote-exec" &&
    [SERVER_LOST_TITLE, EXTRA_LOST_TITLE].some((title) => request.title.startsWith(title))
  );
}

/** True while the recorded move leaves a server that is lost. */
export function isLostMove(session: { plan: Pick<DeployPlan, "retarget"> }): boolean {
  return session.plan.retarget?.lost !== undefined;
}

/**
 * Stops on a `--confirm-off` that confirms nothing: another name, or no move off a lost server.
 * @throws OpsCrewError `INVALID_INPUT`.
 */
export function requireConfirmOff(
  name: string | undefined,
  lost: boolean,
  server: string = LOST_NAME,
): void {
  if (name === undefined) return;
  if (name === server && lost) return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    lost
      ? `--confirm-off ${name}: the lost server's name here is ${server}. ${NOTHING}`
      : `--confirm-off says that a machine isn't the server you gave up, so it needs ${LOST_FLAG}. ${NOTHING}`,
    { hint: `Use \`--server-lost ${server} ${offFlag(server)}\` together.` },
  );
}

/**
 * How the old side is asked from what this computer knows, before a move and during one: a server
 * OpsCrew created at its provider first, whose list decides, and then where it answered.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the provider can't be asked.
 */
async function askFor(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: NonNullable<RetargetOptions["services"]>,
  how: {
    tries: number;
    domain: boolean;
    confirmedOff?: boolean | undefined;
    /** A created server's id, before the move records it. */
    id?: string | undefined;
    /** False once a new server of its name is at the same provider. */
    byName?: boolean | undefined;
    /**
     * The state that still has a created server, on the checks before anything of it is given up:
     * only the look by its id there proves that it is deleted. Later the state forgot it.
     */
    state?: (() => Promise<StateEngine>) | undefined;
  },
): Promise<LostAnswer & { id?: string | undefined }> {
  const { id, byName, confirmedOff, state, ...asked } = how;
  const local = await readServerAddresses(deps.paths);
  const move = plan.retarget;
  const target = move === undefined ? plan.target : oldSideTarget(move);
  let listed: { proof: "deleted" | "silent"; lines: string[]; id?: string | undefined } | undefined;
  if (isCloudTarget(target)) {
    const answer = await askProvider(deps, plan, target.provider, services, {
      id: id ?? local.retarget?.fromId,
      byName,
    });
    if (answer.kind === "listed") return { ...answer, kind: "answers" };
    listed = { proof: "silent", lines: [answer.line], id: answer.id };
    // One its provider cancelled is still there until its term ends.
    if (state !== undefined && answer.id === undefined) {
      const seen = await lookById(deps, target.provider, state, {
        confirmedOff,
        id: id ?? local.retarget?.fromId,
      });
      if (seen.kind !== "lost") return seen;
      listed = { proof: seen.proof, lines: [answer.line, ...seen.lines] };
    }
  }
  const answer = await askOldSide({
    deps,
    services,
    plan,
    target,
    address: move === undefined ? local.deployment : local.retarget?.from,
    own: move === undefined ? local.own : local.retarget?.fromOwn,
    portainer:
      move === undefined
        ? await readPortainerConnection(deps.paths)
        : local.retarget?.fromPortainer,
    ...asked,
    confirmedOff: confirmedOff === true,
  });
  if (listed === undefined || answer.kind !== "lost") return answer;
  return {
    kind: "lost",
    proof: listed.proof,
    lines: [...listed.lines, ...answer.lines],
    id: id ?? listed.id,
  };
}

/**
 * Whether `provider` still has the app's server by the id in OpsCrew's state (`lost-state.ts`):
 * `deleted` needs its "not found", while the same token still finds something else of the app. A
 * look that fails is no answer, unless the user says that the server is gone (`confirmedOff`).
 */
export async function lookById(
  deps: PhaseDeps,
  provider: CloudProvider,
  open: () => Promise<StateEngine>,
  how: {
    confirmedOff?: boolean | undefined;
    id?: string | undefined;
    /** Another server of the app than its own, by its name in the plan. */
    extra?: string | undefined;
  },
): Promise<LostAnswer> {
  const { name, noun } = providerWords(provider);
  const id = how.id === undefined ? "its id" : `its id (${how.id})`;
  deps.reporter.step(`Looking for the ${noun} at ${name} by its id (it changes nothing)`);
  const seen = await lookInState(
    deps,
    open,
    provider,
    how.extra === undefined ? undefined : `server_${how.extra}`,
  );
  switch (seen.kind) {
    case "there":
      return {
        kind: "answers",
        how: `${name} still finds your ${noun} by ${id}, also if someone renamed it or switched it off.`,
        hint: endItHint(provider),
      };
    case "deleted":
      return {
        kind: "lost",
        proof: "deleted",
        lines: [
          `${name}: has no ${noun} with ${id} any more, while your token still finds what else ${seen.others.length === 1 ? "is" : "are"} there of the app (${listText(seen.others)}), so it is deleted.`,
        ],
      };
    case "blind":
      return {
        kind: "lost",
        proof: "silent",
        lines: [
          `${name}: finds no ${noun} with ${id}, but finds nothing else of the app there either. Your token may be one of another account or project, so OpsCrew doesn't count it as deleted.`,
        ],
      };
    case "unknown":
      return {
        kind: "lost",
        proof: "silent",
        lines: [
          foundById(provider)
            ? `${name}: OpsCrew's records on this computer have no id of that ${noun}, so it could look for it only by its name. One that was renamed would not be found.`
            : `${name}: OpsCrew finds a ${noun} there only by its name. One that was renamed would not be found.`,
        ],
      };
    case "failed":
      if (how.confirmedOff === true) {
        return {
          kind: "lost",
          proof: "silent",
          lines: [
            `${name}: OpsCrew could not look for the ${noun} by its id (${seen.why}). You say that it is gone (${offFlag(how.extra)}).`,
          ],
        };
      }
      return {
        kind: "unclear",
        why: `It could not look for the ${noun} at ${name} by its id: ${seen.why}`,
        hint: `Try again in a few minutes. If it fails again, look in ${destroyTexts(provider).console}: when ${how.extra === undefined ? `no ${noun} of the app is` : `that ${noun} isn't`} there under any name, run the same command again with \`${offFlag(how.extra)}\`.`,
      };
  }
}

/**
 * True when nothing of a lost server can come back: OpsCrew created it, and its provider deleted
 * it. Nobody is asked about it after the new side is made: its address may be someone else's.
 */
function deletedForGood(session: Pick<MoveSession, "plan">): boolean {
  const move = moveOf(session);
  return isCloudProvider(move.from.target.provider) && move.lost?.proof === "deleted";
}

/** True when `--finish` asks the old side once more before it forgets it. */
export const asksOldSide = async (
  session: Pick<MoveSession, "plan" | "servers" | "deps">,
): Promise<boolean> => !deletedForGood(session) && !(await inPlace(session));

/**
 * True when the new side is where the lost server was: the same machine set up anew, or an address
 * the provider gave again. What answers there is the new side, so the old one is asked no more.
 */
export async function inPlace(
  session: Pick<MoveSession, "plan" | "servers" | "deps">,
): Promise<boolean> {
  const { from, next } = session.servers;
  if (from !== undefined && next !== undefined && sameAddress(from, next)) return true;
  if (session.plan.target.provider !== "own") return false;
  const { own, retarget } = await readServerAddresses(session.deps.paths);
  return own !== undefined && sharesHost(own, [from, retarget?.fromOwn]);
}

/** What the check of a lost server came to: `retarget.lost`, and what was asked, line by line. */
export interface LostProof {
  proof: "deleted" | "silent";
  lines: string[];
  /** A created server's id at its provider, when anything here knows it. */
  id?: string | undefined;
}

/**
 * Asks the old side whether it still exists, before the move's first approval (plan 2.2).
 * @throws OpsCrewError `PHASE_PRECONDITION`, with nothing changed, when anything answers or OpsCrew
 * can't tell.
 */
export async function requireLost(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: NonNullable<RetargetOptions["services"]>,
  how: {
    confirmedOff: boolean;
    id: string | undefined;
    /** The state's engine, for a server OpsCrew created. */
    state: () => Promise<StateEngine>;
  },
): Promise<LostProof> {
  const words = sideWords(plan.target, "old");
  deps.reporter.step(
    `Asking whether ${words} still exists (up to about a minute; it changes nothing)`,
  );
  const answer = await askFor(deps, plan, services, { ...how, tries: FULL_TRIES, domain: true });
  if (answer.kind === "lost") return answer;
  throw notLost(words, answer, NOTHING);
}

/**
 * The same look once more, right before the servers on demand are deleted (`lost-pool.ts`): the first
 * approval may have waited for hours. Needs the sides' addresses on this computer's record.
 * @throws OpsCrewError `PHASE_PRECONDITION`, with nothing changed, when anything answers or OpsCrew
 * can't tell.
 */
export async function lostSinceApproval(
  session: MoveSession,
  state: () => Promise<StateEngine>,
): Promise<LostProof["proof"]> {
  // What answers at its address is the new side.
  if (await inPlace(session)) return "silent";
  const { deps, plan, services, confirmedOff } = session;
  const words = sideWords(moveOf(session).from.target, "old");
  deps.reporter.step(`Asking once more whether ${words} still exists, before anything is deleted`);
  const answer = await askFor(deps, plan, services, {
    tries: FULL_TRIES,
    domain: true,
    confirmedOff,
    state,
  });
  if (answer.kind === "lost") return answer.proof;
  throw notLost(words, answer, NOTHING);
}

/**
 * The same look during a move that began with its old side, for `gave-up.ts`: `domain` is false once
 * the app's domain leads to the new side.
 * @throws OpsCrewError `PHASE_PRECONDITION` when its provider can't be asked.
 */
export async function giveUpAnswer(
  session: Pick<MoveSession, "deps" | "plan" | "services">,
  how: {
    confirmedOff: boolean;
    id: string | undefined;
    domain: boolean;
    state: () => Promise<StateEngine>;
  },
): Promise<LostAnswer & { id?: string | undefined }> {
  const { deps, plan, services } = session;
  const words = sideWords(moveOf(session).from.target, "old");
  deps.reporter.step(
    `Asking whether ${words} still exists (up to about a minute; it changes nothing)`,
  );
  return askFor(deps, plan, services, { ...how, tries: FULL_TRIES });
}

export function notLost(
  words: string,
  answer: Exclude<LostAnswer, { kind: "lost" }>,
  unchanged: string,
  hint = answer.hint,
  server: string = LOST_NAME,
): OpsCrewError {
  const other =
    answer.kind === "unclear" && answer.machine === true
      ? ` If you know that this isn't your old server, for example because its provider gave the address to someone else, run the same command again with \`${offFlag(server)}\`.`
      : "";
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    answer.kind === "answers"
      ? `${upperFirst(words)} is not lost. ${answer.how} ${unchanged}`
      : `OpsCrew can't tell whether ${words} is lost, so it goes no further. ${answer.why} ${unchanged}`,
    { hint: `${hint}${other}` },
  );
}

/**
 * The app's values this computer lacks, by name: the new server's deploy needs each one, and the
 * lost server can't be asked. Assembled as the deploy assembles them, writing nothing.
 */
async function missingValues(deps: PhaseDeps, plan: DeployPlan): Promise<string[]> {
  const named = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  const file = named || (deps.interactive ? localEnvFile(deps) : undefined);
  const dotenvText =
    file === undefined
      ? undefined
      : await readValuesFile(deps, file, { from: "script", stopped: "Nothing was changed." });
  const previous = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
  const recorded = await readAppValues(deps);
  const missing: string[] = [];
  try {
    const { generated } = await assembleAppEnv({
      plan,
      ...(dotenvText !== undefined ? { dotenvText } : {}),
      ...(previous !== undefined ? { previous: { ...previous } as GeneratedValues } : {}),
      ...(recorded !== undefined ? { kept: { ...recorded.app, ...recorded.build } } : {}),
    });
    for (const name of Object.keys(generated.env ?? {})) {
      if (previous?.env?.[name] === undefined) missing.push(name);
    }
  } catch (error) {
    const names = /^Production values are missing for: (.+)\.$/.exec(
      isUserFacingError(error) ? error.message : "",
    )?.[1];
    if (names === undefined) throw error;
    // The key of the app's own bucket is asked for apart, before this.
    missing.push(...names.split(", ").filter((name) => !bucketKeyVariable(plan, name)));
  }
  // A database that runs on keeps its password: a new one here would lock the app out of it.
  for (const service of plan.services) {
    if (!service.enabled || (service.server ?? APP_SERVER) === APP_SERVER) continue;
    if (!hasLogin(service)) continue;
    const known =
      previous?.services?.[service.name] !== undefined ||
      (service.kind === "postgres" && previous?.dbPassword !== undefined);
    if (!known) missing.push(`the password of ${service.name}`);
  }
  return [...new Set(missing)];
}

const localEnvFile = ({ paths }: Pick<PhaseDeps, "paths">): string =>
  paths.environment === "prod" ? ".env" : `.env.${paths.environment}`;

/** Stops before any change, by name, when this computer lacks a value the new server needs. */
export async function requireLostValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  flags: string,
): Promise<void> {
  const missing = await missingValues(deps, plan);
  if (missing.length === 0) return;
  throw refused(
    `This computer doesn't have ${listText(missing)} of ${plan.app.name}, and the lost server can't be asked any more.`,
    `Run the command on the computer that set the app up, or put the values back from your recovery copy (\`opscrew secrets restore${flags}\`). Your own values you can also put in ${deps.interactive ? localEnvFile(deps) : "the file OPSCREW_APP_ENV_FILE names"}. Then run the same command again.`,
  );
}

/**
 * The version that ran on the lost server, whose containers can't be asked: the one the other
 * servers behind a provider's load balancer run ({@link copiesRelease}); else the one a rollback
 * holds the app at (`rollback`), which GitHub keeps with the deploys' pause; else the last promotion
 * or rollback this computer recorded, or the one its data's copy was made with (`copy`), whichever
 * is newer. Another computer may have promoted since this one's record.
 */
async function lostVersion(
  session: MoveSession,
): Promise<{ digest: string; by: "servers" | "rollback" | "record" | "copy" } | undefined> {
  const running = await copiesRelease(session);
  if (running !== undefined) return { digest: running.digest, by: "servers" };
  const pinned = await rolledBackTo(session);
  if (pinned !== undefined) return { digest: pinned, by: "rollback" };
  const promoted = await readPromotion(session.deps.paths);
  const copy = session.copyVersion ?? (await readRestoreRecord(session))?.copy;
  const copied = copy === undefined || copy.version === "" ? undefined : copy;
  if (
    promoted !== undefined &&
    (copied === undefined || Date.parse(promoted.at) >= Date.parse(copied.taken))
  ) {
    return { digest: promoted.digest, by: "record" };
  }
  return copied === undefined ? undefined : { digest: copied.version, by: "copy" };
}

/** The digest `opscrew rollback` holds the app at while the deploys are paused for it. */
export async function rolledBackTo(
  session: Pick<MoveSession, "github" | "plan">,
): Promise<string | undefined> {
  const pause = await readableDeployPause(session.github, session.plan);
  return pause?.reason === "rollback" ? pause.image : undefined;
}

/** The image that ran on the lost server ({@link lostVersion}). `outcome` ends the refusal. */
export async function lostImage(session: MoveSession, outcome: string): Promise<string> {
  const { deps, plan, github, githubApi } = session;
  const version = await lostVersion(session);
  if (version !== undefined) {
    const source = appImageOf(deps, plan, {
      api: githubApi,
      owner: github.owner,
      repo: github.repo,
    });
    return imageReference(source, version.digest);
  }
  const portainer = plan.target.provider === "portainer" && followsBranch(plan);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew can't tell which version of the app ran on the lost server (this computer has no record of a promotion), ${outcome}`,
    {
      hint: portainer
        ? `Move the app to a server instead (\`${RUN_COMMAND} --to own ${LOST_FLAG}\`, or a cloud provider): its deploy workflow builds the app there.`
        : "Run the command on the computer that ran the last `opscrew promote`, or copy its .opscrew folder's promotion.json for this environment here, then run the same command again.",
    },
  );
}

/** The commands that take the app off the old side by hand, should it ever start again. */
export function clearByHand(plan: DeployPlan, target: DeployPlan["target"]): string[] {
  const { name } = plan.app;
  if (target.provider === "portainer") {
    return [
      `In Portainer, delete the stack ${portainerStackName({ ...plan, target })} (its volumes stay until you delete them too).`,
    ];
  }
  const tags = `(${[snapshotScheduleTag(name), drillScheduleTag(name)].map((tag) => tag.trim()).join("|")})$`;
  return [
    `docker ps -aq --filter label=com.docker.compose.project=${name} | xargs -r docker rm -f`,
    `sudo -u deploy sh -c "crontab -l | grep -vE '${tags}' | crontab -"`,
    `sudo mv ${appDirs(name).app} ${appDirs(name).app}.old`,
  ];
}

/** What the old side can still do if it is ever switched on again (plan 3), with the commands. */
export function comesBackText(
  plan: DeployPlan,
  target: DeployPlan["target"],
  which: "old" | "new" = "old",
): string {
  const { name } = plan.app;
  const portainer = target.provider === "portainer";
  const side = portainer
    ? `the machine of your ${which} Portainer environment`
    : `your ${which} server`;
  return [
    `OpsCrew could not reach ${side}, so nothing was stopped or deleted there. If it is ever switched on again, it starts its ${which === "old" ? "old " : ""}copy of ${name}: no visitor sees it, but it can send mail and run scheduled jobs with old data. Keep it off, or wipe it.`,
    portainer
      ? "To clear it by hand:"
      : "To clear it by hand, run these commands on it before it gets network access:",
    ...clearByHand(plan, target).map((line) => `  ${line}`),
  ].join("\n");
}

/** What to rotate because the lost server's disk held it, the most urgent first (plan 3). */
export function rotationLines(plan: DeployPlan, flags: string): string[] {
  const logins = plan.services.filter((service) => service.enabled && hasLogin(service));
  const own = plan.app.env.filter((each) => each.secret && each.source === "user");
  const generated = plan.app.env.some((each) => each.secret && each.source === "generated");
  return [
    ...(snapshotOffsiteOf(plan) === undefined
      ? []
      : [
          `\`opscrew rotate recovery-key${flags}\`, first of all: the key of your copies off the server`,
        ]),
    ...logins.map((service) => `\`opscrew rotate ${service.name}${flags}\``),
    ...(generated ? [`\`opscrew rotate app${flags}\` (it may log your users out)`] : []),
    ...(own.length === 0
      ? []
      : [`at their own providers: ${listText(own.map((each) => each.name))}`]),
  ];
}

/** {@link rotationLines} as said at the start and at the end; empty without any. */
export function rotationText(plan: DeployPlan, flags: string): string[] {
  const lines = rotationLines(plan, flags);
  if (lines.length === 0) return [];
  return [
    "The lost server's disk held passwords and keys of the app. If someone else may have it now, change them once the app runs again:",
    ...lines.map((line) => `  - ${line}`),
  ];
}

/**
 * True when the new side starts a version on record ({@link lostVersion}). An app that follows a
 * branch starts with what its deploy workflow builds, but not at a Portainer, for which nothing
 * builds it, nor while a rollback holds it at a version.
 */
async function startsRecorded(session: MoveSession): Promise<boolean> {
  const { plan } = session;
  const builds = followsBranch(plan) && plan.target.provider !== "portainer";
  return !builds || (await startsPinned(session));
}

/**
 * True when the app starts with a version on record although it follows a branch: the one its other
 * servers run behind the load balancer (126), or the one it was rolled back to.
 */
export async function startsPinned(session: MoveSession, unchanged?: string): Promise<boolean> {
  return (
    (await copiesRelease(session, unchanged)) !== undefined ||
    (await rolledBackTo(session)) !== undefined
  );
}

/** The version the new server starts with, for the approval. */
async function versionLine(session: MoveSession): Promise<string> {
  const { plan, github } = session;
  if (!(await startsRecorded(session))) {
    return `The app starts with the latest version of ${workflowBranch(plan, github.defaultBranch)}, which your deploy workflow builds.`;
  }
  const image = await lostImage(session, "so the new side has none to start.");
  switch ((await lostVersion(session))?.by) {
    case "servers": {
      const { servers = [], behind = [] } = (await copiesRelease(session)) ?? {};
      return `The app starts with the version that ${listText(servers)} ${servers.length === 1 ? "runs" : "run"}: ${image}.${behind.length === 0 ? "" : ` ${listText(behind)} ${behind.length === 1 ? "runs" : "run"} another one, deployed earlier, and ${behind.length === 1 ? "gets" : "get"} this one once the new server serves.`}`;
    }
    case "rollback":
      return `The app starts with the version it was rolled back to: ${image}.`;
    case "copy":
      return `The app starts with the version that ran when its data's copy was made: ${image}.`;
    default:
      return `The app starts with the version that ran last by OpsCrew's record on this computer: ${image}.`;
  }
}

/**
 * For a move that starts a version on record: the lost server's crash-loop rollback may have gone
 * back from it, which only that server recorded (#557).
 */
async function wentBackLines(
  session: MoveSession,
  from: DeployPlan["target"],
  flags: string,
): Promise<string[]> {
  const { deps, plan } = session;
  if (!(await startsRecorded(session))) return [];
  // The other servers say which version runs.
  if ((await copiesRelease(session)) !== undefined) return [];
  if (!(await mayGoBack(deps.paths, { ...plan, target: from }))) return [];
  return [
    `The lost server had the crash-loop rollback on, so it may have gone back from that version by itself, and nobody can ask it now. The move starts that version all the same. To run another one, finish the move first (\`${FINISH_COMMAND}${flags}\`). Then \`opscrew rollback --list${flags}\` shows the versions, and \`opscrew rollback --to <version>${flags}\` puts one of them live.`,
  ];
}

/** What visitors notice behind a provider's load balancer, for the approval (126). */
function balancedText(plan: DeployPlan, data: LostData): string {
  const others = balancedCopies(plan);
  const gone = servicesOn(plan, APP_SERVER).map(({ name }) => name);
  return [
    `The DNS records of ${plan.dns.domain} stay at the load balancer.`,
    others.length === 0
      ? "No other server is behind it, so your app stays offline until the new server is ready."
      : `${upperFirst(listText(others))} ${others.length === 1 ? "goes" : "go"} on serving your visitors, and the new server gets some once the app is healthy there.`,
    ...(gone.length > 0 && others.length > 0
      ? [
          `What needs ${listText(gone)} gives errors until ${gone.length === 1 ? "it runs" : "they run"} again on the new server${data.copy === undefined ? "" : " with the data of the copy"}; then ${listText(others)} ${others.length === 1 ? "is" : "are"} deployed again to use ${gone.length === 1 ? "it" : "them"} there.`,
        ]
      : []),
  ].join(" ");
}

/**
 * The one approval that gives the lost server up, before anything is created or recorded: a
 * `remote-exec` request bound to the SHA-256 of all it says, with `app` typed. The plans after it
 * are approved by their own hashes as in any move.
 * @returns the approval, under which the servers on demand it lists (`pool`) are deleted.
 * @throws OpsCrewError `APPROVAL_REFUSED`, naming how to give it, with nothing changed.
 */
export async function approveLost(
  session: MoveSession,
  input: {
    proof: LostProof;
    data: LostData;
    flags: string;
    to: RetargetOptions["to"];
    /** The design option of a cloud provider the move takes. */
    option?: string | undefined;
    startFlags?: readonly string[] | undefined;
    /** More about the new side: its builder, the bucket that stays, the apps beside it. */
    notes: readonly string[];
    /** The servers on demand that go first. */
    pool?: LostPool | undefined;
  },
): Promise<LargerApproval> {
  const { deps, plan } = session;
  const { proof, data, flags } = input;
  const { empty, copy } = data;
  const from = oldSideTarget(moveOf(session));
  const { name } = plan.app;
  const old = sideWords(from, "old");
  const fresh = placeWords(plan.target);
  const price = plan.cost.monthly;
  const promoted = oldPrimaries(plan);
  const created = isCloudProvider(from.provider);
  const comesBack = !(created && proof.proof === "deleted") && !(await inPlace(session));
  const details = [
    `${upperFirst(old)} is given up, and ${name} is set up again on ${fresh}.`,
    "",
    "What OpsCrew asked, and what answered:",
    ...proof.lines.map((line) => `  - ${line}`),
    "",
    ...dataLines(plan, data, flags),
    ...promoted.map(
      ({ name: db, on }) =>
        `${db} runs on ${serverWords(on)} since its promotion and keeps its data: this move writes nothing to it.`,
    ),
    `Any other app on that server is lost too: this move brings back only ${name}.`,
    "",
    await versionLine(session),
    ...(await wentBackLines(session, from, flags)),
    price.amount === 0
      ? `It costs nothing extra on ${fresh}.`
      : `It costs ${formatMoney(price)} per month on ${fresh}.${created && proof.proof === "deleted" ? "" : " What you still pay for the lost server, you cancel yourself."}`,
    ...(created
      ? [
          `What the lost server left at ${placeWords(from)} (such as its firewall and its SSH key) goes with the plan you approve next. That plan deletes no server, volume or snapshot.`,
        ]
      : []),
    ...input.notes,
    ...(secretsOnServer(plan)
      ? [
          `The deploy secrets on the new server are the ones this computer has. The lost server had the app's own, and nobody can compare them now: if another computer changed one since, bring it here first (\`git pull\`, then \`opscrew secrets restore${flags}\`).`,
        ]
      : []),
    ...(input.pool === undefined ? [] : ["", ...input.pool.lines, ""]),
    balancerServes(plan)
      ? balancedText(plan, data)
      : managedDns(plan)
        ? `The DNS records of ${plan.dns.domain} point to the new address as soon as OpsCrew has it.`
        : edgeMove(plan)
          ? `${edgeName(plan)} gets the new server as its origin server; the records of ${plan.dns.domain} stay as they are.`
          : rootSwitches(plan)
            ? `The DNS records of ${plan.dns.domain} at ${edgeName(plan)} point to the new address as soon as OpsCrew has it.`
            : "OpsCrew shows you the new address for your DNS records as soon as it has it.",
    `There is no way back once the new side exists: until then \`${ABORT_COMMAND}${flags}\` undoes the move.`,
    ...(comesBack ? ["", comesBackText(plan, from)] : []),
    ...rotationText(plan, flags),
  ].join("\n");
  const bound = { environment: deps.paths.environment, target: plan.target, empty, details };
  const hash = sha256Hex(canonicalJson(bound));
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `${SERVER_LOST_TITLE} set ${name} up again without it${input.pool?.deletes === true ? ", and delete its servers on demand" : ""}`,
    details,
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: LOST_NAME,
  });
  if (!approval.approved) {
    throw typedApprovalRefused(
      "The move was not started",
      approval.reason,
      `${startCommand(input, { empty, option: input.option, restore: copy?.id })}${flags}`,
      LOST_NAME,
      hash,
    );
  }
  if (session.approve === hash) session.approve = undefined;
  await auditMove(session, {
    kind: "phase",
    action: "retarget server lost",
    decision: "approved",
    detail: `${old} counts as lost (proof: ${proof.proof}). ${proof.lines.join(" ")}${copy === undefined ? "" : ` Its data comes back from the copy ${copy.id} (record ${copy.sha256}).`}`,
  });
  return { kind: "remote-exec", hash, bound };
}

/**
 * Whether the new side holds anything yet, after which the move only goes forward: the created
 * server (`newServerMade`; what else a stopped apply left is no server, and an abort removes it), the user's own server
 * once its host plan ran, or the app's stacks in Portainer.
 */
export async function newSideExists(session: MoveSession): Promise<boolean> {
  const { deps, plan } = session;
  const { step } = moveOf(session);
  if (isCloudProvider(plan.target.provider)) {
    if (session.servers.next !== undefined || !stepBefore(step, "created")) return true;
    return newServerMade(session, plan.target.provider);
  }
  if (plan.target.provider === "portainer") {
    if (!stepBefore(step, "deployed")) return true;
    return ((await readPortainerConnection(deps.paths))?.created.stacks.length ?? 0) > 0;
  }
  return !stepBefore(step, "created");
}

/** The stop when the old side answers while an abort still gives everything back. */
const goBackHint = (flags: string): string =>
  `Run \`${ABORT_COMMAND}${flags}\` to undo the move and keep the app where it was. To move it with its data then, run \`${RUN_COMMAND} --to <target>${flags}\` without --server-lost.`;

/**
 * Stops when another command took the move on, ended it or undid it while this run waited for an
 * approval: what this one is about to make would be a second server, or one of no move.
 */
async function requireSameMove(session: MoveSession): Promise<void> {
  const { deps } = session;
  const mine = moveOf(session);
  const { retarget: now } = await readArtifact("plan", deps.paths.files.plan);
  if (
    now?.startedAt === mine.startedAt &&
    now.step === mine.step &&
    (now.abort === undefined) === (mine.abort === undefined)
  ) {
    return;
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "Another OpsCrew command changed this move while this one waited, so this one stopped. Nothing was created.",
    { hint: `Run \`opscrew status${await flagsOf(deps)}\` to see where the app stands now.` },
  );
}

/**
 * The second full check, right before the first change on the new side (plan 2.2). Skipped once
 * something exists there: from then on the move only goes forward. Skipped too where the new
 * server has the old one's address: only the new one's pinned host key can log in there.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the old side answers or OpsCrew can't tell.
 */
export async function requireStillLost(session: MoveSession): Promise<void> {
  if (!isLostMove(session)) return;
  await requireSameMove(session);
  if ((await newSideExists(session)) || (await inPlace(session))) return;
  const { deps, plan, services, confirmedOff } = session;
  const words = sideWords(moveOf(session).from.target, "old");
  deps.reporter.step(`Asking once more whether ${words} still exists, before anything is created`);
  const answer = await askFor(deps, plan, services, {
    tries: FULL_TRIES,
    domain: true,
    confirmedOff,
  });
  if (answer.kind === "lost") {
    if (confirmedOff !== true) return;
    await auditMove(session, {
      kind: "phase",
      action: "retarget server lost",
      decision: "approved",
      detail: answer.lines.join(" "),
    });
    return;
  }
  const back = goBackHint(await flagsOf(deps));
  throw notLost(
    words,
    answer,
    "Nothing was created.",
    answer.kind === "answers" ? back : `${answer.hint} Or go back: ${back}`,
  );
}

/** The stop when a lost server's provider has it again before the new one is planned. */
export async function listedAgain(
  session: Pick<MoveSession, "plan" | "deps">,
  answer: Exclude<LostAnswer, { kind: "lost" }>,
): Promise<OpsCrewError> {
  const back = goBackHint(await flagsOf(session.deps));
  return notLost(
    sideWords(moveOf(session).from.target, "old"),
    answer,
    "Nothing was created.",
    answer.kind === "answers" ? back : `${answer.hint} Or go back: ${back}`,
  );
}

const flagsOf = ({ paths }: Pick<PhaseDeps, "paths">): Promise<string> =>
  commandFlags(paths.root, paths.environment, paths.app);

/** False once the move's new server has the lost one's name at the same provider. */
async function stillByName(session: MoveSession): Promise<boolean> {
  const { plan } = session;
  return (
    moveOf(session).from.target.provider !== plan.target.provider || !(await newSideExists(session))
  );
}

/** One short question to the old side; what goes wrong while asking says nothing about it. */
async function askOnce(session: MoveSession): Promise<LostAnswer> {
  const { deps, plan, services } = session;
  try {
    // From then on the domain may lead to the new side: OpsCrew or the user changed its records.
    const domain = stepBefore(moveOf(session).step, "created") && !(await newSideExists(session));
    return await askFor(deps, plan, services, {
      byName: await stillByName(session),
      tries: 1,
      domain,
    });
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { kind: "unclear", why: reasonOf(error), hint: error.hint ?? "" };
  }
}

/**
 * Each later run of a lost move asks the old side once (plan 3). While nothing exists on the new
 * side an answer stops the run and points to `--abort`. Afterwards OpsCrew warns, and offers to
 * stop what runs there. Nobody is asked where nothing of it can answer ({@link asksOldSide}).
 */
export async function lookAtOldSide(session: MoveSession): Promise<void> {
  if (!isLostMove(session) || !(await asksOldSide(session))) return;
  const answer = await askOnce(session);
  if (answer.kind !== "answers") return;
  const { deps, plan } = session;
  const from = moveOf(session).from.target;
  const words = sideWords(from, "old");
  if (!(await newSideExists(session))) {
    throw notLost(words, answer, "Nothing was created.", goBackHint(await flagsOf(deps)));
  }
  deps.reporter.warn(
    `${upperFirst(words)} answers again. ${answer.how} The move goes on: the new side takes the app's place. The old copy of ${plan.app.name} gets no visitors, but it can send mail and run scheduled jobs with old data. If you want its data, copy it off before you run \`${FINISH_COMMAND}${await flagsOf(deps)}\`.`,
  );
  await offerStop(session);
}

/** Looks, and then stops: what the app runs on its old server, and what is scheduled there. */
function stopScripts(app: string): { look: string; stop: string } {
  const project = `label=com.docker.compose.project=${app}`;
  const tags = `(${[snapshotScheduleTag(app), drillScheduleTag(app)].join("|")})$`;
  const marker = `${appDirs(app).app}/${STOPPED_MARKER}`;
  return {
    look: [
      "set -eu",
      `ids=$(docker ps -q --filter ${project})`,
      '[ -z "$ids" ] || echo runs',
      `if { crontab -l 2>/dev/null || :; } | grep -qE '${tags}'; then echo scheduled; fi`,
    ].join("\n"),
    stop: [
      "set -eu",
      // The deploys and the controllers there leave a stopped app alone, also after a restart.
      `printf '{"stoppedAt":"%s","runId":"local-lost"}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > ${marker}.new`,
      `mv ${marker}.new ${marker}`,
      `ids=$(docker ps -q --filter ${project})`,
      '[ -z "$ids" ] || docker stop -t 120 $ids',
      `if { crontab -l 2>/dev/null || :; } | grep -qE '${tags}'; then crontab -l | grep -vE '${tags}' | crontab -; fi`,
    ].join("\n"),
  };
}

/**
 * Offers to stop the app and its services on the old server that answers again, and to turn off
 * its schedules there: one script as `deploy`, approved by its hash. It deletes nothing. A refusal,
 * a login that fails and a Portainer leave it to the user, with the commands; the move goes on.
 */
async function offerStop(session: MoveSession): Promise<void> {
  const { deps, plan } = session;
  const from = oldSideTarget(moveOf(session));
  const byHand = () =>
    deps.reporter.warn(
      [
        "OpsCrew stopped nothing there. To clear it by hand:",
        ...clearByHand(plan, from).map((line) => `  ${line}`),
      ].join("\n"),
    );
  if (from.provider === "portainer") {
    byHand();
    return;
  }
  const { name } = plan.app;
  const { look, stop } = stopScripts(name);
  try {
    const { host, port } =
      from.provider === "own"
        ? await requireOwnServerRecord(deps.paths, "fromOwn")
        : { host: oldServer(session).ipv4, port: 22 };
    const shell = remoteFor(deps, session.services, session.deployKey.privateKeyFile, host, port);
    const seen = await shell.run(look, { timeoutMs: 60_000 });
    if (seen.exitCode !== 0) throw new Error("its Docker did not answer");
    if (!/^(?:runs|scheduled)$/m.test(seen.stdout)) {
      deps.reporter.info(
        `Nothing of ${name} runs on your old server, and nothing is scheduled there.`,
      );
      return;
    }
    const hash = sha256Hex(stop);
    const approval = await deps.approvals.request({
      kind: "remote-exec",
      title: `Stop ${name} on your old server, which answers again`,
      details: [
        `This stops ${name} and its services there, and turns off its scheduled snapshots and restore drills. It deletes nothing. OpsCrew runs, as the deploy user:`,
        ...stop.split("\n").map((line) => `  ${line}`),
      ].join("\n"),
      planHash: hash,
    });
    if (!approval.approved) {
      byHand();
      return;
    }
    if (session.approve === hash) session.approve = undefined;
    const done = await shell.run(stop, { timeoutMs: 10 * 60_000 });
    if (done.exitCode !== 0) throw new Error("the commands there failed");
    await auditMove(session, {
      kind: "remote-exec",
      action: "stop the app on the server that was lost",
      target: "your old server",
      decision: "approved",
      detail: `script ${hash}`,
    });
    deps.reporter.success(`Stopped ${name} on your old server; its data is still there.`);
  } catch (error) {
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew could not stop ${name} on your old server: ${reasonOf(error)}.`,
      ),
    );
    byHand();
  }
}

/**
 * `--finish` asks the old side in full once more: `true` when the user's own answers as itself, so
 * the app is taken off it as in any move. A server its provider cancelled only gets a warning: it
 * ends by itself. Otherwise nothing there is touched: OpsCrew only forgets it. A look
 * that can't tell never keeps the move open for good.
 */
export async function oldSideReturned(session: MoveSession): Promise<boolean> {
  if (!(await asksOldSide(session))) return false;
  const { deps, plan, services } = session;
  const { provider } = moveOf(session).from.target;
  const words = sideWords(moveOf(session).from.target, "old");
  deps.reporter.step(`Asking whether ${words} is still gone (up to about a minute)`);
  const byName = await stillByName(session);
  const answer = await askFor(deps, plan, services, {
    tries: FULL_TRIES,
    domain: false,
    byName,
  }).catch((error: unknown): LostAnswer => {
    if (!isUserFacingError(error)) throw error;
    return { kind: "unclear", why: reasonOf(error), hint: "" };
  });
  if (answer.kind === "answers" && isCloudProvider(provider)) {
    deps.reporter.warn(
      `${upperFirst(words)} still exists. ${answer.how} OpsCrew deletes nothing there and forgets it now: copy off it what you need, then end it in ${destroyTexts(provider).console}.`,
    );
    return false;
  }
  if (answer.kind === "answers") {
    deps.reporter.warn(
      `${upperFirst(words)} answers again. ${answer.how} It may hold data that is newer than what the app runs on now: copy what you need before you type ${plan.app.name}, since finishing deletes the app's data there.`,
    );
    return true;
  }
  if (answer.kind === "unclear") {
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew can't tell whether ${words} is still gone, so it removes nothing there. ${answer.why}`,
      ),
    );
  }
  return false;
}

/** The abort's stop once the new side exists: there is nothing to go back to (plan 2.4). */
export async function requireLostAbort(session: MoveSession): Promise<void> {
  if (!isLostMove(session) || moveOf(session).abort !== undefined) return;
  if (await newSideExists(session)) throw noWayBack(await flagsOf(session.deps));
}

/**
 * The standbys that were on the lost server and that the user took out of the plan: their
 * primaries keep a replication slot for each, with its log and no limit once the deploy took
 * `replica` out, until `opscrew provision` drops it.
 */
export function slotLines(plan: DeployPlan, flags: string): string[] {
  const names = plan.services
    .filter(
      (service) =>
        service.enabled &&
        service.replica === undefined &&
        (service.server ?? APP_SERVER) !== APP_SERVER &&
        plan.deployment.replicas?.[service.name]?.server === APP_SERVER,
    )
    .map((service) => service.name);
  if (names.length === 0) return [];
  return [
    `Run \`opscrew provision${flags}\` soon: ${listText(names)} still ${names.length === 1 ? "keeps up to 10 GB of its" : "keep up to 10 GB each of their"} log for the standby that was on the lost server. It drops that, after you approve. Then put \`replica\` back in opscrew/plan.yaml and run it again for a new standby.`,
  ];
}

/** Why a lost move whose new side exists can't be aborted, with the way on. */
export function noWayBack(flags: string): OpsCrewError {
  return refused(
    "Your old server is gone, and the new side exists already, so there is nothing to go back to.",
    `Finish this move (\`${RUN_COMMAND}${flags}\` continues it, then \`${FINISH_COMMAND}${flags}\`); then move again if you want another place.`,
  );
}
