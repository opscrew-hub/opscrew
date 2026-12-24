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
 * the move is one of these.
 */
import { isAbsolute, join } from "node:path";
import {
  appDirs,
  drillScheduleTag,
  STOPPED_MARKER,
  snapshotScheduleTag,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import {
  canonicalJson,
  exists,
  formatMoney,
  isUserFacingError,
  listText,
  OpsCrewError,
  readTextIfExists,
  sha256Hex,
  tfstateFile,
  upperFirst,
} from "@opscrew/core";
import { hasLogin, portainerStackName, usesTunnel } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  gameServerAgentOf,
  hasLocalStorage,
  isCloudProvider,
  linuxGsmOf,
  monitoringServerName,
  servicesOn,
  snapshotOffsiteOf,
  webProcessOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { isDataEncrypted } from "../crypt";
import { followsBranch, workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { appImageOf, imageReference } from "../promote/image";
import { readPromotion } from "../promote/record";
import {
  assembleAppEnv,
  type GeneratedValues,
  readPortainerConnection,
  readServerAddresses,
} from "../shared";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { reasonOf } from "../shared/errors";
import { readValidJson } from "../shared/files";
import { refuseMailServer } from "../shared/mail-server";
import { requireOwnServerRecord } from "../shared/own-server";
import { serverWords } from "../shared/server-address";
import { typedApprovalRefused } from "../snapshot/restore-checks";
import { bucketKeyVariable, readAppValues } from "../values/record";
import { oldSideTarget } from "./layouts";
import { askOldSide, type LostAnswer } from "./lost-check";
import { oldPrimaries } from "./old-primary";
import { auditMove, type MoveSession, moveOf, remoteFor } from "./session";
import { placeWords, sideWords } from "./sides";
import { ABORT_COMMAND, emptyLoses, FINISH_COMMAND, managedDns, RUN_COMMAND } from "./texts";
import type { RetargetOptions } from "./types";
import { stepBefore } from "./window";

/** The name typed to give the app's server up, and the only one `--server-lost` takes so far. */
export const LOST_NAME = APP_SERVER;
const LOST_FLAG = `--server-lost ${LOST_NAME}`;
const NOTHING = "Nothing was changed.";
/** Three tries over about a minute before silence counts; a later run asks once. */
const FULL_TRIES = 3;

/** Start of the title of the approval that gives the app's server up. */
const SERVER_LOST_TITLE = "The app's server is lost:";

/**
 * True for the approval that gives a lost server up (`remote-exec`, by its title). A script grants
 * it with `--approve <hash> --confirm app` together, and no other request that way.
 */
export function isServerLostRequest(request: Pick<ApprovalRequest, "kind" | "title">): boolean {
  return request.kind === "remote-exec" && request.title.startsWith(SERVER_LOST_TITLE);
}

/** True while the recorded move leaves a server that is lost. */
export function isLostMove(session: { plan: Pick<DeployPlan, "retarget"> }): boolean {
  return session.plan.retarget?.lost !== undefined;
}

const refused = (message: string, hint: string): OpsCrewError =>
  new OpsCrewError("PHASE_PRECONDITION", `${message} ${NOTHING}`, { hint });

/** The way on where this version has no move for a lost server: nothing there needs the old one. */
const elsewhere = (data = "put its data back from your own copies"): string =>
  `If your provider has a backup or a snapshot of the whole server, restore it in its console: then nothing needs to move. Otherwise set the app up in a new environment (\`opscrew env add <name>\`, then \`opscrew design\` and \`opscrew provision\` with \`--env <name>\`), ${data}, and point its domain there.`;

/**
 * Servers the autoscaler made on demand (feature 100's pool) may still run and bill, and only the
 * lost server knew them. Refused until T10021, which replaces this with: delete them with the
 * pool's own token, then go on.
 */
export function requireNoPoolServers(plan: Pick<DeployPlan, "app" | "scaling">): void {
  if (plan.scaling?.pool === undefined) return;
  throw refused(
    `The autoscaler on the lost server also made servers for ${plan.app.name} (scaling.pool), and this version can't look after them without it.`,
    "Delete the servers it made in your provider's console, take scaling.pool out of opscrew/plan.yaml with the policy that uses it, then run the same command again.",
  );
}

/**
 * Every refusal of a lost server that needs no question to anyone, before any connection or change
 * (plan "Not in this version"). `flags` are the environment's command flags.
 */
export function refuseUnsupportedLost(plan: DeployPlan, name: string, flags: string): void {
  const { app, target } = plan;
  if (name !== LOST_NAME) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--server-lost ${name}: OpsCrew can only replace the app's own server so far. ${NOTHING}`,
      {
        hint: `Run \`${RUN_COMMAND} --to <target> ${LOST_FLAG}${flags}\` when the app's server is lost. A database whose standby runs on another server moves there with \`opscrew db promote <name>${flags}\`.`,
      },
    );
  }
  if (target.provider !== "own" && target.provider !== "portainer") {
    throw refused(
      isCloudProvider(target.provider)
        ? `OpsCrew created the server of ${app.name}, and this version replaces only your own server or your Portainer when it is lost.`
        : `${app.name} has no server of its own that could be lost: it runs on ${placeWords(target)}.`,
      elsewhere(),
    );
  }
  if (target.provider === "own" && madeByOpsCrew(target)) {
    throw refused(
      `OpsCrew created the server ${app.name} runs on, and this version replaces only your own server or your Portainer when it is lost.`,
      elsewhere(),
    );
  }
  refuseMailServer(
    plan,
    `${RUN_COMMAND} ${LOST_FLAG}`,
    "OpsCrew can't set a lost mail server up again yet",
    elsewhere("put the mailboxes back from your own copy"),
  );
  if (linuxGsmOf(plan) !== undefined || gameServerAgentOf(plan) !== undefined) {
    throw refused(
      `${app.name} runs a game server, whose world and saves were on the lost server, and OpsCrew can't replace such a server yet.`,
      elsewhere("put its world back from your own copy"),
    );
  }
  if (webProcessOf(plan) === undefined) {
    throw refused(
      `${app.name} has no web process, and OpsCrew can only replace the server of an app it can check through its address.`,
      elsewhere(),
    );
  }
  if (isDataEncrypted(plan)) {
    throw refused(
      `${app.name}'s data is encrypted at rest, and OpsCrew can't replace a lost server with encrypted data yet.`,
      `Your data isn't gone when it was copied off the server: \`opscrew restore <id> --from offsite --key-file <file>\` puts such a copy into another environment that runs. ${elsewhere("restore the copy there")}`,
    );
  }
  if (Object.keys(plan.deployment.postgresDataGenerations ?? {}).length > 0) {
    throw refused(
      `${app.name}'s PostgreSQL was moved to a newer version in place, and OpsCrew can't replace a lost server with such a database yet.`,
      `Your data isn't gone when it was copied off the server: \`opscrew restore <id> --from offsite --key-file <file>\` puts such a copy into another environment that runs. ${elsewhere("restore the copy there")}`,
    );
  }
  requireNoPoolServers(plan);
  if (target.provider === "own" && (target.home !== undefined || target.swarm === true)) {
    throw refused(
      `${app.name} ran ${target.home !== undefined ? "on a server at home" : "on a Docker Swarm"}, and OpsCrew can't replace one that is lost yet.`,
      elsewhere(),
    );
  }
  if (target.provider === "portainer" && target.swarm === true) {
    throw refused(
      `${app.name} ran on a Docker Swarm in your Portainer, and OpsCrew can't replace one that is lost yet.`,
      elsewhere(),
    );
  }
  const tunnel =
    usesTunnel(plan) ||
    (target.provider === "own" && target.access === "tunnel") ||
    (target.provider === "portainer" &&
      (target.web.mode === "tunnel" || target.redeploy === "cloudflare"));
  if (tunnel) {
    throw refused(
      `${app.name}, or an add-on of it, is reached through a Cloudflare Tunnel that ran on the lost server, and OpsCrew can't move that to a new server yet.`,
      elsewhere(),
    );
  }
  if (target.provider === "portainer" && target.web.mode === "proxy" && managedDns(plan)) {
    throw refused(
      `${app.name} was served behind your own proxy with its DNS on Cloudflare, and a move switches address records only.`,
      elsewhere(),
    );
  }
  if (plan.environment?.runner === "server") {
    throw refused(
      `${app.name}'s deploys ran on the lost server itself (environment.runner: server), so nothing can deploy to a new one.`,
      `Set \`runner: github\` under environment in opscrew/plan.yaml, run \`opscrew design${flags}\`, then run the same command again. After the move you can turn it back on.`,
    );
  }
  if (plan.network?.publicSsh === false) {
    throw refused(
      "Public SSH is closed on your servers, and the new server must reach them before it joins the app's private network. The lost server can't open it any more.",
      `On each of your other servers that still runs, allow SSH again: \`sudo ufw allow 22/tcp\` in your provider's console, and port 22 in its firewall there. Then in opscrew/plan.yaml set network.publicSsh to true, take network.publicSshAllowedCidrs out and put its addresses in security.sshAllowedCidrs, and run the same command again. After the move, \`opscrew secure --close-public-ssh${flags}\` closes it again.`,
    );
  }
  requirePromoted(plan, flags);
}

/** True for a server of the user's kind that OpsCrew made, for this app or for another. */
const madeByOpsCrew = (target: Extract<DeployPlan["target"], { provider: "own" }>): boolean =>
  target.created !== undefined || target.shares !== undefined;

/** A database with a standby has a better source than any copy: it is used first. */
function requirePromoted(plan: DeployPlan, flags: string): void {
  for (const service of plan.services) {
    if (!service.enabled || service.replica === undefined) continue;
    const on = service.server ?? APP_SERVER;
    const fenced = plan.deployment.replicas?.[service.name]?.fencedAt !== undefined;
    if (on === APP_SERVER) {
      throw refused(
        `${service.name} has a standby on ${serverWords(service.replica.server)}, which holds its data, and it has not taken over yet.`,
        `Run \`opscrew db promote ${service.name}${flags}\` first, then run the same command again.`,
      );
    }
    if (service.replica.server === APP_SERVER && !fenced) {
      throw refused(
        `The standby of ${service.name} was on the lost server. The database itself runs on ${serverWords(on)} and is not affected, but the plan still waits for that standby.`,
        `Take \`replica\` out of ${service.name} in opscrew/plan.yaml, then run the same command again. After the move, put it back and run \`opscrew provision${flags}\` to make a new standby.`,
      );
    }
  }
}

/** How the old side is asked from what this computer knows, before a move and during one. */
async function askFor(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: NonNullable<RetargetOptions["services"]>,
  how: { tries: number; domain: boolean },
): Promise<LostAnswer> {
  const local = await readServerAddresses(deps.paths);
  const move = plan.retarget;
  return askOldSide({
    deps,
    services,
    plan,
    target: move === undefined ? plan.target : oldSideTarget(move),
    address: move === undefined ? local.deployment : local.retarget?.from,
    own: move === undefined ? local.own : local.retarget?.fromOwn,
    portainer:
      move === undefined
        ? await readPortainerConnection(deps.paths)
        : local.retarget?.fromPortainer,
    ...how,
  });
}

/** What the check of a lost server came to: `retarget.lost`, and what was asked, line by line. */
export interface LostProof {
  proof: "deleted" | "silent";
  lines: string[];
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
): Promise<LostProof> {
  const words = sideWords(plan.target, "old");
  deps.reporter.step(
    `Asking whether ${words} still exists (up to about a minute; it changes nothing)`,
  );
  const answer = await askFor(deps, plan, services, { tries: FULL_TRIES, domain: true });
  if (answer.kind === "lost") return answer;
  throw notLost(words, answer, NOTHING);
}

function notLost(
  words: string,
  answer: Exclude<LostAnswer, { kind: "lost" }>,
  unchanged: string,
  hint = answer.hint,
): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    answer.kind === "answers"
      ? `${upperFirst(words)} is not lost. ${answer.how} ${unchanged}`
      : `OpsCrew can't tell whether ${words} is lost, so it goes no further. ${answer.why} ${unchanged}`,
    { hint },
  );
}

/** The parts of the app's data that were on its server, by the name `--empty` takes. */
export function lostParts(plan: DeployPlan): string[] {
  return [
    ...servicesOn(plan, APP_SERVER).map((service) => service.name),
    ...(hasLocalStorage(plan) ? ["app"] : []),
    ...(monitoringServerName(plan) === APP_SERVER ? ["monitoring"] : []),
  ];
}

/** A part in words: a service's name, the app's own files, the monitoring's figures. */
const partWords = (part: string): string =>
  part === "app"
    ? "the app's own files"
    : part === "monitoring"
      ? "the monitoring's figures and logs"
      : part;

/** What starting `part` empty loses, for a database with the plainest words (plan 2.3). */
function partLoses(plan: DeployPlan, part: string): string {
  const service = plan.services.find((each) => each.name === part);
  const kept = service === undefined || !["valkey", "redis", "dragonfly"].includes(service.kind);
  const loses = emptyLoses(plan, part);
  return kept ? `${loses} This deletes nothing, but starts it with no data.` : loses;
}

/**
 * The parts that start empty: every part of the lost server needs its name, since this version has
 * no source for any of them. A terminal asks for each name that `--empty` didn't give.
 * @throws OpsCrewError naming each part without one, with the three ways on; nothing changed.
 */
export async function lostEmpty(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Pick<RetargetOptions, "empty" | "nameEmpty" | "to">,
  flags: string,
): Promise<string[]> {
  const parts = lostParts(plan);
  const named = new Set(options.empty ?? []);
  const unknown = [...named].filter((name) => !parts.includes(name));
  if (unknown.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--empty ${listText(unknown)}: the lost server held nothing of that name. ${NOTHING}`,
      {
        hint:
          parts.length === 0
            ? "It held no data of the app: run the command without --empty."
            : `It held ${listText(parts)}.`,
      },
    );
  }
  if (deps.interactive && options.nameEmpty !== undefined) {
    for (const owner of parts.filter((part) => !named.has(part))) {
      if (await options.nameEmpty({ owner, loses: partLoses(plan, owner) })) named.add(owner);
    }
  }
  const missing = parts.filter((part) => !named.has(part));
  if (missing.length === 0) return parts;
  const all = parts.map((part) => `--empty ${part}`).join(" ");
  throw refused(
    `The lost server held ${listText(missing.map(partWords))}, and OpsCrew has nothing to bring ${missing.length === 1 ? "it" : "them"} back from.`,
    [
      "There are three ways on.",
      "1. If your provider has a backup or a snapshot of the whole server, restore it in its console: then this move isn't needed.",
      "2. If you have a dump or a copy on another computer, keep it safe: after the move you can load it into the new server yourself.",
      `3. To start without that data, name each part: \`${RUN_COMMAND} --to ${options.to ?? "<target>"} ${LOST_FLAG} ${all}${flags}\`.`,
    ].join(" "),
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
      : await readTextIfExists(isAbsolute(file) ? file : join(deps.paths.root, file));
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
 * The image that ran on the lost server, from the last promotion or rollback this computer
 * recorded: its containers can't be asked. `outcome` ends the refusal.
 */
export async function lostImage(session: MoveSession, outcome: string): Promise<string> {
  const { deps, plan, github, githubApi } = session;
  const record = await readPromotion(deps.paths);
  if (record !== undefined) {
    const source = appImageOf(deps, plan, {
      api: githubApi,
      owner: github.owner,
      repo: github.repo,
    });
    return imageReference(source, record.digest);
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
export function comesBackText(plan: DeployPlan, target: DeployPlan["target"]): string {
  const { name } = plan.app;
  const portainer = target.provider === "portainer";
  const old = portainer ? "the machine of your old Portainer environment" : "your old server";
  return [
    `OpsCrew could not reach ${old}, so nothing was stopped or deleted there. If it is ever switched on again, it starts its old copy of ${name}: no visitor sees it, but it can send mail and run scheduled jobs with old data. Keep it off, or wipe it.`,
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

/** The version the new server starts with, for the approval. */
async function versionLine(session: MoveSession): Promise<string> {
  const { plan, github } = session;
  if (followsBranch(plan) && plan.target.provider !== "portainer") {
    return `The app starts with the latest version of ${workflowBranch(plan, github.defaultBranch)}, which your deploy workflow builds.`;
  }
  const image = await lostImage(session, "so the new side has none to start.");
  return `The app starts with the version that ran last by OpsCrew's record on this computer: ${image}.`;
}

/**
 * The one approval that gives the lost server up, before anything is created or recorded: a
 * `remote-exec` request bound to the SHA-256 of all it says, with `app` typed. The plans after it
 * are approved by their own hashes as in any move.
 * @throws OpsCrewError `APPROVAL_REFUSED`, naming how to give it, with nothing changed.
 */
export async function approveLost(
  session: MoveSession,
  input: {
    proof: LostProof;
    empty: readonly string[];
    flags: string;
    to: string;
    /** More about the new side: its builder, the bucket that stays, the apps beside it. */
    notes: readonly string[];
  },
): Promise<void> {
  const { deps, plan } = session;
  const { proof, empty, flags } = input;
  const from = oldSideTarget(moveOf(session));
  const { name } = plan.app;
  const old = sideWords(from, "old");
  const fresh = placeWords(plan.target);
  const price = plan.cost.monthly;
  const parts = lostParts(plan);
  const promoted = oldPrimaries(plan);
  const details = [
    `${upperFirst(old)} is given up, and ${name} is set up again on ${fresh}.`,
    "",
    "What OpsCrew asked, and what answered:",
    ...proof.lines.map((line) => `  - ${line}`),
    "",
    ...(parts.length === 0
      ? [`Data: ${name} kept none on that server.`]
      : [
          "Data that was on that server. OpsCrew has no copy to bring back, so all of it is lost:",
          ...parts.map((part) => `  - ${upperFirst(partWords(part))}: ${partLoses(plan, part)}`),
        ]),
    ...promoted.map(
      ({ name: db, on }) =>
        `${db} runs on ${serverWords(on)} since its promotion and keeps its data: this move writes nothing to it.`,
    ),
    `Any other app on that server is lost too: this move brings back only ${name}.`,
    "",
    await versionLine(session),
    price.amount === 0
      ? `It costs nothing extra on ${fresh}.`
      : `It costs ${formatMoney(price)} per month on ${fresh}. What you still pay for the lost server, you cancel yourself.`,
    ...input.notes,
    managedDns(plan)
      ? `The DNS records of ${plan.dns.domain} point to the new address as soon as OpsCrew has it.`
      : "OpsCrew shows you the new address for your DNS records as soon as it has it.",
    `There is no way back once the new side exists: until then \`${ABORT_COMMAND}${flags}\` undoes the move.`,
    "",
    comesBackText(plan, from),
    ...rotationText(plan, flags),
  ].join("\n");
  const hash = sha256Hex(
    canonicalJson({ environment: deps.paths.environment, target: plan.target, empty, details }),
  );
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `${SERVER_LOST_TITLE} set ${name} up again without it`,
    details,
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: LOST_NAME,
  });
  if (!approval.approved) {
    const again = [
      `${RUN_COMMAND} --to ${input.to}`,
      LOST_FLAG,
      ...empty.map((part) => `--empty ${part}`),
    ].join(" ");
    throw typedApprovalRefused(
      "The move was not started",
      approval.reason,
      `${again}${flags}`,
      LOST_NAME,
      hash,
    );
  }
  if (session.approve === hash) session.approve = undefined;
  await auditMove(session, {
    kind: "phase",
    action: "retarget server lost",
    decision: "approved",
    detail: `${old} counts as lost (proof: ${proof.proof}). ${proof.lines.join(" ")}`,
  });
}

/**
 * Whether the new side holds anything yet, after which the move only goes forward: the created
 * server (in the state even when the apply that made it stopped part way), the user's own server
 * once its host plan ran, or the app's stacks in Portainer.
 */
export async function newSideExists(session: MoveSession): Promise<boolean> {
  const { deps, plan, engine, env } = session;
  const { step } = moveOf(session);
  if (isCloudProvider(plan.target.provider)) {
    if (session.servers.next !== undefined || !stepBefore(step, "created")) return true;
    // An app without managed DNS or other servers has no infrastructure state yet.
    const state = tfstateFile(deps.paths);
    if (!(await exists(state))) return false;
    const resources = await engine.stateResources(state, { env });
    return resources.some((address) => address.startsWith("module.server."));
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
 * The second full check, right before the first change on the new side (plan 2.2). Skipped once
 * something exists there: from then on the move only goes forward.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the old side answers or OpsCrew can't tell.
 */
export async function requireStillLost(session: MoveSession): Promise<void> {
  if (!isLostMove(session) || (await newSideExists(session))) return;
  const { deps, plan, services } = session;
  const words = sideWords(moveOf(session).from.target, "old");
  deps.reporter.step(`Asking once more whether ${words} still exists, before anything is created`);
  const answer = await askFor(deps, plan, services, { tries: FULL_TRIES, domain: true });
  if (answer.kind === "lost") return;
  const back = goBackHint(await flagsOf(deps));
  throw notLost(
    words,
    answer,
    "Nothing was created.",
    answer.kind === "answers" ? back : `${answer.hint} Or go back: ${back}`,
  );
}

const flagsOf = ({ paths }: Pick<PhaseDeps, "paths">): Promise<string> =>
  commandFlags(paths.root, paths.environment, paths.app);

/** One short question to the old side; what goes wrong while asking says nothing about it. */
async function askOnce(session: MoveSession): Promise<LostAnswer> {
  const { deps, plan, services } = session;
  try {
    const domain = !managedDns(plan) || stepBefore(moveOf(session).step, "created");
    return await askFor(deps, plan, services, {
      tries: 1,
      domain: domain && stepBefore(moveOf(session).step, "switched"),
    });
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { kind: "unclear", why: reasonOf(error), hint: error.hint ?? "" };
  }
}

/**
 * Each later run of a lost move asks the old side once (plan 3). While nothing exists on the new
 * side an answer stops the run and points to `--abort`. Afterwards OpsCrew warns, and offers to
 * stop what runs there.
 */
export async function lookAtOldSide(session: MoveSession): Promise<void> {
  if (!isLostMove(session)) return;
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
  if (from.provider !== "own") {
    byHand();
    return;
  }
  const { name } = plan.app;
  const { look, stop } = stopScripts(name);
  try {
    const { host, port } = await requireOwnServerRecord(deps.paths, "fromOwn");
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
 * `--finish` asks the old side in full once more: `true` when it answers as itself, so the app is
 * taken off it as in any move. Otherwise nothing there is touched: OpsCrew only forgets it. A look
 * that can't tell never keeps the move open for good.
 */
export async function oldSideReturned(session: MoveSession): Promise<boolean> {
  const { deps, plan, services } = session;
  const words = sideWords(moveOf(session).from.target, "old");
  deps.reporter.step(`Asking whether ${words} is still gone (up to about a minute)`);
  const answer = await askFor(deps, plan, services, { tries: FULL_TRIES, domain: false }).catch(
    (error: unknown): LostAnswer => {
      if (!isUserFacingError(error)) throw error;
      return { kind: "unclear", why: reasonOf(error), hint: "" };
    },
  );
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

/** Why a lost move whose new side exists can't be aborted, with the way on. */
export function noWayBack(flags: string): OpsCrewError {
  return refused(
    "Your old server is gone, and the new side exists already, so there is nothing to go back to.",
    `Finish this move (\`${RUN_COMMAND}${flags}\` continues it, then \`${FINISH_COMMAND}${flags}\`); then move again if you want another place.`,
  );
}
