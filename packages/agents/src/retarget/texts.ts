import type { ApprovalRequest, Currency, VpsProviderId } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import { thirdPartyEdgeId } from "@opscrew/iac-templates";
import type { CostEstimate, DeployPlan } from "@opscrew/plan-schema";
import { noServerCost, sharedServerCostItem } from "../design/own";
import { providerProfile } from "../providers";
import { HUNDRED_MB } from "./server-ops";
import type { RetargetSummary } from "./types";

/** Continues a move. */
export const RUN_COMMAND = "opscrew retarget";
/** Ends a move after the switch: deletes a cloud old server, or removes the app from the old side. */
export const FINISH_COMMAND = "opscrew retarget --finish";
/** Undoes a move before the switch. */
export const ABORT_COMMAND = "opscrew retarget --abort";
/** A move as a refusal for copies on other servers names it (`MoveWords.what`). */
export const MOVE_WHAT = "a move to another server";
/** How a refusal undoes the recorded move of `plan` and starts it again (`MoveWords.abort`). */
export function abortWords(plan: DeployPlan, flags: string): { command: string; restart: string } {
  return {
    command: `${ABORT_COMMAND}${flags}`,
    restart: `${RUN_COMMAND} --to ${plan.target.provider}${flags}`,
  };
}

/** The next step when no move is in progress. */
export const START_MOVE_HINT = `Start one with \`${RUN_COMMAND} --to <target>\`.`;

/** The stop of `--finish` or `--abort` (`verb`) when no move is in progress. */
export function noMove(verb: "finish" | "abort"): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `No move is in progress, so there is nothing to ${verb}.`,
    { hint: START_MOVE_HINT },
  );
}

/** The next step while a move is being aborted. */
export const FINISH_ABORT_HINT = `Run \`${ABORT_COMMAND}\` to complete the abort.`;

/** Start of the title of the maintenance window's `remote-exec` approval. */
export const MAINTENANCE_WINDOW_TITLE = "Maintenance window:";

/**
 * True for the maintenance window's approval request (a `remote-exec` request whose title starts
 * with {@link MAINTENANCE_WINDOW_TITLE}). A non-interactive CLI run approves exactly this request
 * when `--allow-downtime` was given, and nothing else.
 */
export function isMaintenanceWindowRequest(
  request: Pick<ApprovalRequest, "kind" | "title">,
): boolean {
  return request.kind === "remote-exec" && request.title.startsWith(MAINTENANCE_WINDOW_TITLE);
}

/** `opscrew retarget … --approve <hash>` with the flags a scripted run needs. */
export function approveCommand(base: string, planHash: string, flags: readonly string[] = []) {
  return [base, ...flags, "--approve", planHash].join(" ");
}

/** The provider's name and what it calls a server, e.g. `DigitalOcean` and `Droplet`. */
export function providerWords(provider: VpsProviderId): { name: string; noun: string } {
  const profile = providerProfile(provider);
  return { name: profile.displayName, noun: profile.serverNoun };
}

/** The app's AAAA record in the DNS module. */
export const AAAA_RECORD = "module.dns.cloudflare_dns_record.aaaa[0]";

/** The app's AAAA record at a third-party DNS provider (#607). */
export const EDGE_AAAA_RECORD = /^module\.(edge|dns)\.\w+\.aaaa\[0\]$/;

/** True when OpsCrew manages the app's DNS records (Cloudflare with a domain). */
export function managedDns(plan: Pick<DeployPlan, "dns">): boolean {
  return plan.dns.provider === "cloudflare" && plan.dns.domain !== undefined;
}

/**
 * True when the infrastructure switches the app: its records on Cloudflare, or a third-party
 * provider's origin server or records (#607).
 */
export function rootSwitches(plan: Pick<DeployPlan, "dns">): boolean {
  return managedDns(plan) || thirdPartyEdgeId(plan) !== undefined;
}

/** The third-party edge in front of the app, or the provider that has its records, by name. */
export function edgeName(plan: Pick<DeployPlan, "dns">): string {
  return edgeProvider(thirdPartyEdgeId(plan) ?? "").displayName;
}

/**
 * True when the old app stays stopped beyond the maintenance window: data is copied (`copies`)
 * and OpsCrew does not switch the records (Cloudflare, OpsCrew Managed DNS, #187, or a third-party
 * edge or DNS provider, #607), so the app
 * is offline until the user's own DNS change (or, without a domain, the users' move to the new
 * address) has taken effect.
 */
export function downtimeUntilDnsChange(plan: Pick<DeployPlan, "dns">, copies: boolean): boolean {
  const switchedByOpsCrew =
    rootSwitches(plan) || (plan.dns.provider === "dnssrv" && plan.dns.domain !== undefined);
  return copies && !switchedByOpsCrew;
}

/** `until your DNS change has reached your users` (or, without a domain, the new address). */
export function untilSwitched(plan: Pick<DeployPlan, "dns">): string {
  return plan.dns.domain !== undefined
    ? "until your DNS change has reached your users"
    : "until your users use the new address";
}

/**
 * What the downtime means without OpsCrew-managed DNS and with a database to copy: it lasts for
 * the copy plus the user's DNS change, so lower the TTL first, and in scripts pass
 * `--allow-downtime --dns-switched` together only when the records are ready. `sides` are the old
 * and the new side in words. Empty otherwise.
 */
export function manualSwitchDowntime(
  plan: Pick<DeployPlan, "dns">,
  sides: { old: string; fresh: string },
  copies: boolean,
): string[] {
  if (!downtimeUntilDnsChange(plan, copies)) return [];
  const domain = plan.dns.domain;
  if (domain === undefined) {
    return [
      `Without a domain, the downtime lasts for the copy plus the time your users need to switch to the new address: the app on ${sides.old} stays stopped from the copy on.`,
      `In scripts, pass \`--allow-downtime --dns-switched\` together only when your users can switch right after the copy; with \`--allow-downtime\` alone the run stops after the copy, with the app offline, until you run \`${RUN_COMMAND} --dns-switched\`.`,
    ];
  }
  return [
    `Without OpsCrew-managed DNS, the downtime lasts for the copy plus your DNS change: the app on ${sides.old} stays stopped until the DNS records of ${domain} point to ${sides.fresh} and the change has reached your users.`,
    "Lower the TTL of those records beforehand (for example to 60 seconds), so the change reaches your users quickly.",
    `In scripts, pass \`--allow-downtime --dns-switched\` together only when the records are ready to change right after the copy; with \`--allow-downtime\` alone the run stops after the copy, with the app offline, until you change them and run \`${RUN_COMMAND} --dns-switched\`.`,
  ];
}

/** The cost of a side that costs a move nothing more: the user's own server, or their Portainer. */
export function noSideCost(
  side: { provider: "own"; shares?: { app: string } } | { provider: "portainer" },
  currency: Currency,
  asOf: string,
): CostEstimate {
  const item =
    side.provider === "portainer"
      ? "Your Portainer (you already run it)"
      : side.shares !== undefined
        ? sharedServerCostItem(side.shares.app)
        : "Your own server (you already pay for it)";
  return noServerCost(item, currency, asOf);
}

/** Rough maintenance window: two minutes plus one per started 100 MB copied through this computer. */
export function downtimeMinutes(databaseBytes: number): number {
  return 2 + Math.ceil(Math.max(0, databaseBytes) / HUNDRED_MB);
}

/** About 15 MB/s, the slower way (the archive `PUT`) through Portainer's Docker proxy (R5). */
const PORTAINER_BYTES_PER_MINUTE = 15 * 1024 * 1024 * 60;

/**
 * The minutes `bytes` take through this computer: one per started 100 MB between two servers over
 * SSH, one per started 900 MB when a side is the user's Portainer (about 15 MB/s through its
 * Docker proxy).
 */
function copyMinutes(bytes: number, portainer: boolean): number {
  return Math.ceil(Math.max(0, bytes) / (portainer ? PORTAINER_BYTES_PER_MINUTE : HUNDRED_MB));
}

/** Rough length of a copy of `bytes` of data through this computer: two minutes plus its copy. */
export function windowMinutes(bytes: number, portainer: boolean): number {
  return 2 + copyMinutes(bytes, portainer);
}

/**
 * The minutes the new side's deploy takes when that side is a server (FR-3027): the deploy
 * workflow's run with the image's digest builds nothing, so it is the check of the image, the
 * deploy job's steps (the release command, the switch) and its 30-second check of the workers.
 */
export const DEPLOY_RUN_MINUTES = 5;

/** The share of a move's files that its estimate counts as changed between the copies. */
const CHANGED_SHARE = 0.05;

/** A move's data by how the maintenance window copies it. */
export interface MoveSizes {
  /** The mounts of which only what changed since the first copy goes in the window. */
  files: number;
  /**
   * What the window copies about whole: Postgres's data folder (it counts for its dump, dumped
   * and restored again), and MySQL's and MariaDB's (their files differ after the restore before
   * the window, so their folders are copied about whole).
   */
  whole: number;
}

/**
 * Rough minutes of a move with data, apart: the first copy of all of it while the app serves
 * (`preCopy`, {@link windowMinutes}, the databases by their dumps, plus the deploy that starts the
 * app on that copy when the new side is a `server`), and the maintenance window after it
 * (`window`): a minute, plus what it copies about whole, plus a twentieth of the other files for
 * what changed since.
 */
export function moveMinutes(
  sizes: MoveSizes,
  sides: { portainer: boolean; server: boolean },
): { preCopy: number; window: number } {
  const { files, whole } = sizes;
  return {
    preCopy:
      windowMinutes(files + whole, sides.portainer) + (sides.server ? DEPLOY_RUN_MINUTES : 0),
    window:
      1 + copyMinutes(whole, sides.portainer) + copyMinutes(files * CHANGED_SHARE, sides.portainer),
  };
}

/**
 * `, after about N minutes of copying while your app serves` (of starting the app there, for a
 * move whose only data is its bucket): the time before the window, said after its downtime; empty
 * without any.
 */
export function preCopyWords(summary: Pick<RetargetSummary, "preCopyMinutes" | "data">): string {
  if (summary.preCopyMinutes === undefined) return "";
  const what = summary.data.some((mount) => mount.copy) ? "copying" : "starting the app there";
  return `, after about ${summary.preCopyMinutes} minutes of ${what} while your app serves`;
}

/** What starting each kind of service empty loses, in a few words. */
const LOSES: Partial<Record<string, string>> = {
  postgres: "every table and row in it",
  mysql: "every table and row in it",
  mariadb: "every table and row in it",
  mongodb: "every collection and document in it",
  clickhouse: "every table and row in it",
  neo4j: "every node and relationship in it",
  rabbitmq: "the messages waiting in its queues",
  nats: "the messages its streams keep",
  kafka: "the messages its topics keep",
  redpanda: "the messages its topics keep",
  garage: "every file stored in it",
  opensearch: "its search index, which the app must build again",
  elasticsearch: "its search index, which the app must build again",
  meilisearch: "its search index, which the app must build again",
  typesense: "its search index, which the app must build again",
};

/**
 * What starting `owner` empty on the new side loses, in one sentence: a service of the plan by
 * its kind (a cache loses little, a queue its waiting jobs), `app` the app's own files (a SQLite
 * database, uploads), `monitoring` the metrics and logs collected so far.
 */
export function emptyLoses(plan: Pick<DeployPlan, "services">, owner: string): string {
  if (owner === "app")
    return "Starting it empty loses the app's own files (its SQLite database, uploads).";
  if (owner === "monitoring") {
    return "Starting it empty loses the metrics, logs and dashboards' history collected so far.";
  }
  const service = plan.services.find((s) => s.name === owner);
  const kind = service?.kind ?? "";
  if (kind === "valkey" || kind === "redis" || kind === "dragonfly") {
    return service !== undefined && "mode" in service.options && service.options.mode === "queue"
      ? "Starting it empty loses the jobs waiting in its queue: let the queue drain first, or copy it."
      : "Starting it empty loses its cached values, which is usually fine for a cache: the app fills it again.";
  }
  return `Starting it empty loses ${LOSES[kind] ?? "everything it stores"}.`;
}

/** `52.4 MB`, `1.2 GB`: a database size in plain words (1 MB is 1024 KB, as for the estimates). */
export function sizeText(bytes: number): string {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${bytes} bytes` : `${value.toFixed(1)} ${units[unit]}`;
}
