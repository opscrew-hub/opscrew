/**
 * What a plan alone says about an app whose server is lost (feature 105): what this version of
 * `opscrew retarget --server-lost app` refuses, each with a way on that works without that server,
 * and the parts of the app's data that server held. Nothing here asks or changes anything.
 */
import { listText, OpsCrewError } from "@opscrew/core";
import { usesTunnel } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  gameServerAgentOf,
  hasLocalStorage,
  isCloudProvider,
  isCloudTarget,
  linuxGsmOf,
  monitoringServerName,
  secretsOnServer,
  servicesOn,
  webProcessOf,
} from "@opscrew/plan-schema";
import { isDataEncrypted } from "../crypt";
import { refuseMailServer } from "../shared/mail-server";
import { serverWords } from "../shared/server-address";
import { placeWords } from "./sides";
import { emptyLoses, managedDns, RUN_COMMAND } from "./texts";
import type { RetargetOptions } from "./types";

/** The name typed to give the app's server up, and the only one `--server-lost` takes so far. */
export const LOST_NAME = APP_SERVER;
export const LOST_FLAG = `--server-lost ${LOST_NAME}`;
export const NOTHING = "Nothing was changed.";
/** Start of the title of the approval that gives the app's server up. */
export const SERVER_LOST_TITLE = "The app's server is lost:";
/** Start of the title of the approval that gives another server of the app up. */
export const EXTRA_LOST_TITLE = "One of the app's servers is lost:";
export const refused = (message: string, hint: string): OpsCrewError =>
  new OpsCrewError("PHASE_PRECONDITION", `${message} ${NOTHING}`, { hint });

/** The restore of a copy that is kept off the server, as the ways on name it. */
const RESTORE_COPY = "opscrew restore <id> --from offsite --key-file <file>";

/**
 * How a copy kept off the server goes onto a new, empty one. A database moved to a newer PostgreSQL
 * in place never starts without its data (`snapshot/cold-postgres.ts`), so its copy goes first.
 */
export function putCopyBack(plan: Pick<DeployPlan, "deployment">, flags: string): string {
  const migrated = Object.keys(plan.deployment.postgresDataGenerations ?? {});
  if (migrated.length === 0) return `put the copy back with \`${RESTORE_COPY}${flags}\``;
  const each = migrated.map((name) => `\`${RESTORE_COPY} --only ${name}${flags}\``);
  return `put the copy back with ${listText(each)} (${listText(migrated)} can't start without it, so the first deploy stops there: deploy again after the restore)`;
}

/**
 * The way on where this version has no move for a lost server: nothing there needs the old one. A
 * server OpsCrew created is made anew by `opscrew provision`, once the user typed the app's name
 * (`provision/lost-guard.ts`), and one of the user's is replaced by another's answers: both keep the
 * environment, whose copies `opscrew restore` finds. `data` puts the app's data back.
 */
function elsewhere(
  plan: Pick<DeployPlan, "target">,
  flags: string,
  data = "put its data back from your own copies",
): string {
  const backup =
    "If your provider has a backup or a snapshot of the whole server, restore it in its console: then nothing needs to move.";
  const { target } = plan;
  if (target.provider === "own" && !madeByOpsCrew(target)) {
    return `${backup} Otherwise give another server's address in \`opscrew interview${flags}\`, then run \`opscrew design${flags}\` and \`opscrew provision${flags}\`: that sets the app up there, with nothing in its databases. Then ${data}.`;
  }
  return isCloudProvider(target.provider)
    ? `${backup} Otherwise delete the server there if it is still listed, and run \`opscrew provision${flags}\`: once you type the app's name it makes a new, empty server. Then ${data}.`
    : `${backup} Otherwise set the app up in a new environment (\`opscrew env add <name>\`, then \`opscrew design\` and \`opscrew provision\` with \`--env <name>\`), ${data}, and point its domain there.`;
}

/**
 * Refuses to move an app whose deploy secrets are on the server it leaves (`environment.secrets:
 * server`, feature 122): a move deploys to the new server from the Git host's. Before any change.
 * @throws OpsCrewError `PHASE_PRECONDITION`, with the way through the Git host and back.
 */
export function refuseServerSecrets(plan: DeployPlan, flags: string, lost: boolean): void {
  if (!secretsOnServer(plan)) return;
  const again = `\`opscrew env set ${plan.environment?.name ?? "prod"} --runner server --secrets server\` keeps them on the new server`;
  throw refused(
    `${plan.app.name}'s deploy secrets are on ${lost ? "the lost server" : "the server it would leave"} (environment.secrets: server), and a move deploys to the new server with the Git host's.`,
    lost
      ? `This computer has the values, or the recovery copy brings them here (\`opscrew secrets restore${flags}\`). In opscrew/plan.yaml, take \`secrets: server\` out under environment and set \`runner: github\`, run \`opscrew design${flags}\`, then run the same command again. After the move, ${again}.`
      : `Move them to the Git host for the time of the move: in opscrew/plan.yaml, take \`secrets: server\` out under environment, run \`opscrew provision${flags}\`, merge its pull request and let the deploy pass, run it once more so that it removes them from the server, then run the same command again. After the move, ${again}.`,
  );
}

/**
 * Every refusal of a lost server that needs no question to anyone, before any connection or change
 * (plan "Not in this version"). `flags` are the environment's command flags.
 */
export function refuseUnsupportedLost(plan: DeployPlan, name: string, flags: string): void {
  if (name !== LOST_NAME) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--server-lost ${name}: OpsCrew can only replace the app's own server so far. ${NOTHING}`,
      {
        hint: `Run \`${RUN_COMMAND} --to <target> ${LOST_FLAG}${flags}\` when the app's server is lost. A database whose standby runs on another server moves there with \`opscrew db promote <name>${flags}\`.`,
      },
    );
  }
  refuseLostForGood(plan, flags);
  if (plan.environment?.runner === "server") {
    throw refused(
      `${plan.app.name}'s deploys ran on the lost server itself (environment.runner: server), so nothing can deploy to a new one.`,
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

/**
 * The refusals of {@link refuseUnsupportedLost} that no change to the plan lifts: `retarget` can't
 * replace the lost server of such an app at all in this version.
 */
export function refuseLostForGood(plan: DeployPlan, flags: string): void {
  const { app, target } = plan;
  const onward = (data?: string) => elsewhere(plan, flags, data);
  if (target.provider !== "own" && target.provider !== "portainer" && !isCloudTarget(target)) {
    throw refused(
      `${app.name} has no server of its own that could be lost: it runs on ${placeWords(target)}.`,
      onward(),
    );
  }
  if (target.provider === "own" && madeByOpsCrew(target)) {
    throw refused(
      `OpsCrew set the server of ${app.name} up for you ${target.shares === undefined ? "on your own hardware or adopted it" : `for ${target.shares.app}, which ${app.name} shares it with`}, and this version can't replace such a server when it is lost.`,
      onward(),
    );
  }
  refuseMailServer(
    plan,
    `${RUN_COMMAND} ${LOST_FLAG}`,
    "OpsCrew can't set a lost mail server up again yet",
    onward("put the mailboxes back from your own copy"),
  );
  if (linuxGsmOf(plan) !== undefined || gameServerAgentOf(plan) !== undefined) {
    throw refused(
      `${app.name} runs a game server, whose world and saves were on the lost server, and OpsCrew can't replace such a server yet.`,
      onward("put its world back from your own copy"),
    );
  }
  if (webProcessOf(plan) === undefined) {
    throw refused(
      `${app.name} has no web process, and OpsCrew can only replace the server of an app it can check through its address.`,
      onward(),
    );
  }
  const copied = `Your data isn't gone when it was copied off the server. ${onward(putCopyBack(plan, flags))}`;
  if (isDataEncrypted(plan)) {
    throw refused(
      `${app.name}'s data is encrypted at rest, and OpsCrew can't replace a lost server with encrypted data yet.`,
      copied,
    );
  }
  if (Object.keys(plan.deployment.postgresDataGenerations ?? {}).length > 0) {
    throw refused(
      `${app.name}'s PostgreSQL was moved to a newer version in place, and OpsCrew can't replace a lost server with such a database yet.`,
      copied,
    );
  }
  if (target.provider === "own" && (target.home !== undefined || target.swarm === true)) {
    throw refused(
      `${app.name} ran ${target.home !== undefined ? "on a server at home" : "on a Docker Swarm"}, and OpsCrew can't replace one that is lost yet.`,
      onward(),
    );
  }
  if (target.provider === "portainer" && target.swarm === true) {
    throw refused(
      `${app.name} ran on a Docker Swarm in your Portainer, and OpsCrew can't replace one that is lost yet.`,
      onward(),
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
      onward(),
    );
  }
  if (target.provider === "portainer" && target.web.mode === "proxy" && managedDns(plan)) {
    throw refused(
      `${app.name} was served behind your own proxy with its DNS on Cloudflare, and a move switches address records only.`,
      onward(),
    );
  }
  if (plan.scaling?.loadBalancer?.kind === "provider") {
    throw refused(
      `${app.name} is served through its provider's load balancer, and OpsCrew can't put a new server behind it without the lost one yet.`,
      onward(),
    );
  }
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
        `Take \`replica\` out of ${service.name} in opscrew/plan.yaml, then run the same command again. Right after the move, run \`opscrew provision${flags}\`: the database on ${serverWords(on)} still keeps up to 10 GB of its log for that standby until it does. Then put \`replica\` back and run it again to make a new standby.`,
      );
    }
  }
}

/** A part in words: a service's name, the app's own files, the monitoring's figures. */
export const partWords = (part: string): string =>
  part === "app"
    ? "the app's own files"
    : part === "monitoring"
      ? "the monitoring's figures and logs"
      : part;

/** The parts of the app's data that were on its server, by the name `--empty` takes. */
export function lostParts(plan: DeployPlan): string[] {
  return [
    ...servicesOn(plan, APP_SERVER).map((service) => service.name),
    ...(hasLocalStorage(plan) ? ["app"] : []),
    ...(monitoringServerName(plan) === APP_SERVER ? ["monitoring"] : []),
  ];
}

/** What starting `part` empty loses, for a database with the plainest words (plan 2.3). */
export function partLoses(plan: DeployPlan, part: string): string {
  const service = plan.services.find((each) => each.name === part);
  const kept = service === undefined || !["valkey", "redis", "dragonfly"].includes(service.kind);
  const loses = emptyLoses(plan, part);
  return kept ? `${loses} This deletes nothing, but starts it with no data.` : loses;
}

/** The command that starts this move again, with everything the user typed. */
export function startCommand(
  options: Pick<RetargetOptions, "to" | "startFlags">,
  chosen: {
    empty: readonly string[];
    option?: string | undefined;
    restore?: string | undefined;
  },
): string {
  return [
    `${RUN_COMMAND} --to ${options.to ?? "<target>"}`,
    LOST_FLAG,
    ...(chosen.option === undefined ? [] : [`--option ${chosen.option}`]),
    ...(options.startFlags ?? []),
    ...(chosen.restore === undefined ? [] : [`--restore ${chosen.restore}`]),
    ...chosen.empty.map((part) => `--empty ${part}`),
  ].join(" ");
}
