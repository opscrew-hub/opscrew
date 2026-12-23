/**
 * What design says and refuses for the app as a mail server (feature 103, `mailServer`): mailcow on
 * a server of its own, with nothing to build or deploy. Every refusal gives its reason and comes
 * before anything is written; `opscrew provision` checks the server itself before it changes it.
 */
import { CLOUD_PROVIDER_DECLARATIONS, type ComputeOffer } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  type DeclaredApp,
  type DeployPlan,
  type DeployProvider,
  isCloudProvider,
  MAIL_SERVER_ALONE,
  MAIL_SERVER_NEEDS,
  MAIL_SERVER_PORTS,
  MAIL_SERVER_UNAVAILABLE,
  type MailServer,
  mailServerEnabled,
  onOneServer,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { providerProfile } from "../providers";
import { SYSTEM_RESERVE_MB } from "../shared/memory";

const NEEDS = MAIL_SERVER_NEEDS;
const gb = (mb: number) => String(Math.round((mb / 1024) * 10) / 10);

/**
 * The memory a mail server's plan counts (`app.memoryMb`), beside the system's own share: together
 * what mailcow asks of a server.
 */
export const MAIL_SERVER_MEMORY_MB = NEEDS.memoryMb - SYSTEM_RESERVE_MB;

/** The disk of a server OpsCrew creates for a mail server: mailcow's own need, the system and mail. */
export const MAIL_SERVER_DISK_GB = 2 * NEEDS.diskGb;

/** Why a mail server's plan replaces it in place: said of `deploy.strategy`. */
export const MAIL_SERVER_RECREATE_NOTE =
  "a mail server runs once: two copies would both take its mail";

/** Said of a mail server's data in place of what OpsCrew backs up of an app's. */
export const MAIL_SERVER_BACKUPS_NOTE =
  "The mail is on this one server: keep a copy off it, or losing the server loses the mail.";

const CHOOSE_SERVER =
  "Choose a server OpsCrew creates or your own server in `opscrew interview`, then run `opscrew design` again.";

function refused(message: string, hint: string): OpsCrewError {
  return new OpsCrewError("PHASE_PRECONDITION", `${message} Nothing was written.`, { hint });
}

/**
 * Stops the interview and design while this release can't set up a whole mail server (the gate in
 * plan-schema).
 * @throws OpsCrewError `PHASE_PRECONDITION` when `declared` names one and the gate is closed.
 */
export function requireMailServerAvailable(declared: DeclaredApp | undefined): void {
  if (declared?.mailServer === undefined || mailServerEnabled()) return;
  throw refused(
    `mailServer in opscrew/declared.yaml ${MAIL_SERVER_UNAVAILABLE}.`,
    "Remove mailServer from opscrew/declared.yaml to deploy an app from this repository, or update OpsCrew once a release supports it.",
  );
}

/** Why a target that isn't one server can't hold a mail server. */
function targetReason(provider: DeployProvider): string {
  if (provider === "localhost") return "other mail servers can't reach this computer";
  if (provider === "portainer") {
    return "mailcow's installer needs root on the server itself, and OpsCrew changes nothing on a Portainer's host";
  }
  if (provider === "hosting") return "a hosting account can't run mailcow's containers";
  return `${MAIL_SERVER_ALONE}, and this target runs single containers or files instead`;
}

/**
 * Stops design for a mail server on a target that isn't one server (FR-10302); `name` names it.
 * @throws OpsCrewError `PHASE_PRECONDITION`, with that target's reason.
 */
export function requireMailServerProvider(provider: DeployProvider, name: string): void {
  if (onOneServer(provider)) return;
  throw refused(
    `${name} is not offered for a mail server: ${targetReason(provider)}.`,
    CHOOSE_SERVER,
  );
}

/** The refusal of a server of the user's own that can't hold a mail server for how it is reached. */
export function refuseMailServerAccess(how: "tunnel" | "home" | "unreachable"): OpsCrewError {
  const why = {
    tunnel:
      "A server behind a Cloudflare Tunnel is not offered for a mail server: other mail servers connect to it directly, which the tunnel can't carry.",
    home: "A server at home is not offered for a mail server: it needs a fixed public address with reverse DNS, which a home connection rarely has.",
    unreachable:
      "A server the internet can't reach is not offered for a mail server: other mail servers connect to it directly.",
  }[how];
  return refused(why, CHOOSE_SERVER);
}

/** The refusal of a preview environment of a mail server. */
export function refuseMailServerPreviews(): OpsCrewError {
  return refused(
    `Preview environments are not offered for a mail server: ${MAIL_SERVER_ALONE}.`,
    "Remove the preview environment with `opscrew env remove`, then run `opscrew design` again.",
  );
}

/**
 * Stops design for a mail server on a server of the user's own that another app runs on (FR-10302):
 * the server OpsCrew created for another app, one with other OpsCrew apps (`apps`, this app's own
 * record left out by `name`), or a Docker Swarm's.
 * @throws OpsCrewError `PHASE_PRECONDITION`, with the reason.
 */
export function requireMailServerAlone(server: {
  shares: string | undefined;
  apps: readonly { name: string }[];
  name: string | undefined;
  swarm: boolean;
}): void {
  const others = [
    ...new Set([
      ...(server.shares === undefined ? [] : [server.shares]),
      ...server.apps.map((app) => app.name).filter((name) => name !== server.name),
    ]),
  ];
  const again =
    "Choose a server nothing else runs on in `opscrew interview`, then run `opscrew design` again.";
  if (others.length > 0) {
    throw refused(
      `The server already runs ${listText(others.map((name) => `"${name}"`))}, and ${MAIL_SERVER_ALONE}.`,
      again,
    );
  }
  if (server.swarm) {
    throw refused(`The server is part of a Docker Swarm, and ${MAIL_SERVER_ALONE}.`, again);
  }
}

/**
 * Why mailcow doesn't support the system `os` (`Ubuntu 20.04.6 LTS`), or `undefined`: also for one
 * not known here, which `opscrew provision` reads on the server.
 */
function systemProblem(os: string | undefined): string | undefined {
  const match = /^(?:ubuntu|debian)\D*(\d+(?:\.\d+)?)/i.exec(os ?? "");
  if (match === null) return undefined;
  const { name, from, to } = NEEDS.systems[/^ubuntu/i.test(match[0]) ? "ubuntu" : "debian"];
  const version = Number(match[1]);
  if (version >= from && (to === undefined || version < to + 1)) return undefined;
  return `runs ${name} ${match[1]}, and mailcow needs ${name} ${from}${to === undefined ? " or later" : ` to ${to}`}`;
}

/**
 * Stops design for a mail server on a server of the user's own that is too small or runs a system
 * mailcow doesn't support, as inspection read it (`server`: the memory, the free disk and the
 * system), naming everything missing (FR-10303).
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export function requireMailServerSize(
  server: Pick<ComputeOffer, "memoryGb" | "diskGb" | "description">,
): void {
  const problems = [
    ...(server.memoryGb * 1024 < NEEDS.reportedMemoryMb
      ? [
          `has ${gb(server.memoryGb * 1024)} GB of memory, and mailcow needs ${gb(NEEDS.memoryMb)} GB`,
        ]
      : []),
    ...(server.diskGb < NEEDS.diskGb
      ? [
          `has ${Math.floor(server.diskGb * 10) / 10} GB of free disk, and mailcow needs ${NEEDS.diskGb} GB before any mail`,
        ]
      : []),
    ...[systemProblem(server.description)].filter((problem) => problem !== undefined),
  ];
  if (problems.length === 0) return;
  throw refused(
    `Your server can't hold the mail server: it ${problems.join("; it ")}.`,
    "Give the server what is missing, or choose another one in `opscrew interview`, then run `opscrew design` again.",
  );
}

/** The refusal of server sizes too small for a mail server: `subject` ends in "has" or "have". */
export function noMailServerSize(
  subject: string,
  fix = "Choose another region or provider in `opscrew interview`",
): OpsCrewError {
  return new OpsCrewError(
    "INVALID_INPUT",
    `${subject} the ${gb(NEEDS.memoryMb)} GB of memory and ${MAIL_SERVER_DISK_GB} GB of disk a mail server needs. Nothing was written.`,
    {
      hint: `${fix}, then run \`opscrew design\` again.`,
    },
  );
}

/**
 * Stops design where a plan would turn an app into a mail server or back, or name another mail
 * server, over the server it already has: `previous` is the plan on disk, `planFile` its path, and
 * `deployed` says it may have resources.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export function requireMailServerKept(
  previous: DeployPlan | undefined,
  mail: MailServer | undefined,
  planFile: string,
  deployed: boolean,
): void {
  if (previous === undefined) return;
  const before = previous.mailServer;
  const destroy =
    "remove what runs there first with `opscrew destroy`, then run `opscrew design` again";
  if (before === undefined) {
    if (mail === undefined || !deployed) return;
    throw refused(
      `${previous.app.name} is already deployed as an app, and ${MAIL_SERVER_ALONE}.`,
      `Set the mail server up from a repository of its own, or ${destroy}.`,
    );
  }
  if (mail === undefined) {
    throw refused(
      `${planFile} is a mail server's, but opscrew/declared.yaml has no mailServer.`,
      deployed
        ? `Put mailServer back in opscrew/declared.yaml, or ${destroy}.`
        : `Put mailServer back in opscrew/declared.yaml, or delete ${planFile} to plan an app instead, then run \`opscrew design\` again.`,
    );
  }
  if (deployed && (mail.hostname !== before.hostname || mail.domain !== before.domain)) {
    throw refused(
      `The mail server is deployed as ${before.hostname} for ${before.domain}, and OpsCrew can't rename it yet.`,
      `Set mailServer.hostname to ${before.hostname} and mailServer.domain to ${before.domain} in opscrew/declared.yaml, and add further mail domains on mailcow's own web page. Then run \`opscrew design\` again.`,
    );
  }
}

/**
 * The repository's facts for a mail server: where it is, and nothing of an app found in it, since
 * OpsCrew builds and deploys none of its code.
 */
export function mailServerFacts(facts: ProjectFacts): ProjectFacts {
  return {
    name: facts.name,
    languages: [],
    packageManager: facts.packageManager,
    frameworks: [],
    appKind: "worker",
    platformExport: facts.platformExport,
    build: {},
    runtimeVersions: {},
    envVars: [],
    services: [],
    docker: {},
    monorepo: facts.monorepo,
    appDir: facts.appDir,
    git: facts.git,
  };
}

/** What a server of `serverMb` leaves a mail server, and what mailcow advises. */
export function mailServerMemoryText(serverMb: number): string {
  return `Memory: this server has ${gb(serverMb)} GB; mailcow needs ${gb(NEEDS.memoryMb)} GB with ${gb(NEEDS.swapMb)} GB of swap, and advises ${gb(NEEDS.advisedMemoryMb)} GB for about 5 to 10 users.`;
}

/** The provider whose server the plan's mail server is on, when it is one's OpsCrew knows. */
function serverProvider(target: DeployPlan["target"]): string | undefined {
  if (target.provider === "own") return target.created?.provider;
  return isCloudProvider(target.provider) ? target.provider : undefined;
}

/**
 * What the user must know of outgoing mail and reverse DNS before approving a mail server
 * (FR-10309), from what the server's provider documents (`outgoingMail` in its declaration).
 * `warning` says mail can't leave the server until the user did something, or may not.
 */
export function outgoingMailText(
  target: DeployPlan["target"],
  hostname: string,
): { port25: { text: string; warning: boolean }; reverseDns: string } {
  const id = serverProvider(target);
  const mail = CLOUD_PROVIDER_DECLARATIONS.find((one) => one.id === id)?.outgoingMail;
  const name =
    id !== undefined && isCloudProvider(id)
      ? providerProfile(id).displayName
      : "whoever provides your server";
  const sentence = (text: string | undefined) => (text === undefined ? "" : ` ${text}`);
  const without =
    "While it is closed the server receives mail but can't send any to other mail servers.";
  const state = mail?.port25 ?? "unknown";
  const said = {
    open: `Outgoing port 25 is open at ${name}, so the server can send mail.${sentence(mail?.requires)}`,
    "on-request": `Outgoing port 25 can be closed at ${name} until you ask for it to be opened.${sentence(mail?.requires)} ${without}`,
    blocked: `Outgoing port 25 is closed at ${name}, which documents no way to open it.${sentence(mail?.requires)} ${without} Choose another provider if it must send mail.`,
    unknown: `OpsCrew doesn't know whether outgoing port 25 is open there: ask ${name}. ${without}`,
  }[state];
  const page = mail?.reverseDnsPage;
  return {
    port25: {
      text: `${said}${mail === undefined ? "" : ` See ${mail.page}`}`,
      warning: state !== "open",
    },
    reverseDns: `Reverse DNS: the server's address must lead back to ${hostname}, or other mail servers may refuse its mail; OpsCrew doesn't set it.${mail?.reverseDns === undefined ? ` Ask ${name} how to set it.` : ` ${mail.reverseDns}`}${page === undefined ? "" : ` See ${page}`}`,
  };
}

/** Design's lines on a mail server's plan, and its warnings; none for another plan. */
export function mailServerLines(plan: DeployPlan): { lines: string[]; warnings: string[] } {
  const { mailServer: mail, target } = plan;
  if (mail === undefined) return { lines: [], warnings: [] };
  const outgoing = outgoingMailText(target, mail.hostname);
  const own = target.provider === "own" && target.created === undefined;
  return {
    lines: [
      `Mail server: mailcow at ${mail.hostname}, with ${mail.domain} as its first mail domain. OpsCrew runs mailcow's own installer, as root; three of its containers can control the whole server, so nothing else runs there.`,
      `Open to the internet: ports ${listText(MAIL_SERVER_PORTS.map(({ port }) => String(port)))}, and SSH. Its DNS records are never behind a proxy, so they show the server's address.`,
      ...(own
        ? [
            `Your server also needs ${gb(NEEDS.swapMb)} GB of swap, nothing else on those ports, and neither ufw nor firewalld turned on.`,
          ]
        : []),
      ...(outgoing.port25.warning ? [] : [outgoing.port25.text]),
      outgoing.reverseDns,
    ],
    warnings: outgoing.port25.warning ? [outgoing.port25.text] : [],
  };
}
