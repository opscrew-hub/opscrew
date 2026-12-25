/**
 * Feature 079 (T7910): reads whether an app was stopped on purpose (`.stopped` marker on servers /
 * localhost, or stack status 2 on standalone Portainer) and formats the `opscrew status` lines.
 * With it, whether `opscrew maintenance on` closed the app, since when and why (feature 107).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { appDirs, STOPPED_MARKER, StoppedMarkerSchema } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { listText } from "@opscrew/core";
import {
  maintenanceServers,
  portainerStackName,
  portainerTarget,
  shellQuote,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, webProcessOf } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { localRoots } from "../localhost/services";
import { requirePortainerConnection, requirePortainerToken } from "../provision/portainer";
import { portainerClientFor } from "../shared";
import { isPromotionMarker } from "../shared/app-hold";
import { closedReadLines, parseClosedReading, type ServerClosedReading } from "../shared/closed";
import { appServers } from "../shared/servers";
import type { ComponentStatusOptions } from "./run";
import { serverShell } from "./servers";

/** Sentinel printed by {@link stoppedReadCommand} when `.stopped` exists. */
export const STOPPED_READ_PRESENT = "---OPSCREW-STOPPED-PRESENT---";
/** Sentinel printed by {@link stoppedReadCommand} when `.stopped` is absent. */
export const STOPPED_READ_ABSENT = "---OPSCREW-STOPPED-ABSENT---";

/** Where {@link closedReadLines}' part of {@link stoppedReadCommand}'s output begins. */
const CLOSED_SECTION = /\n---OPSCREW-CLOSED-[A-Z]+---\n/;

const READ_TIMEOUT_MS = 15_000;

/** Set when the marker is a promotion's, under which the app runs on ({@link isPromotionMarker}). */
interface MarkedBy {
  by?: "promotion";
}

/** What reading `.stopped` on one server found. */
export type ServerStoppedReading =
  | { kind: "absent" }
  | ({ kind: "stopped"; since: string } & MarkedBy)
  | { kind: "unreadable" };

/** Overall stopped-on-purpose state for `opscrew status`. */
export type AppStoppedStatus =
  | { kind: "absent" }
  | ({ kind: "stopped"; since: string; servers: string[]; unreadable: string[] } & MarkedBy)
  | { kind: "unreadable"; servers: string[] }
  | { kind: "portainer-stopped" };

/** An app `opscrew maintenance on` closed, for `opscrew status` and its JSON (feature 107). */
export interface AppClosedStatus {
  /** Since when (UTC); absent when no server's marker can be read. */
  since?: string;
  /** Why, as `--reason` said it. */
  reason?: string;
  /** The servers it is closed on. */
  servers: string[];
  /** Servers with a web copy or workers it isn't closed on: closing or opening stopped on its way. */
  open?: string[];
}

/** What one server says of the app: stopped on purpose, or closed for maintenance. */
interface ServerReading {
  stopped: ServerStoppedReading;
  closed?: ServerClosedReading;
}

/**
 * Read-only POSIX sh command that checks `<appDir>/.stopped` with unambiguous sentinels so
 * arbitrary command output is never misread as an unreadable marker, and then whether the app is
 * closed for maintenance ({@link closedReadLines}).
 */
export function stoppedReadCommand(app: string): string {
  const path = shellQuote(`${appDirs(app).app}/${STOPPED_MARKER}`);
  return [
    `if [ -f ${path} ]; then`,
    `  printf '%s\\n' ${shellQuote(STOPPED_READ_PRESENT)}`,
    `  dd if=${path} bs=4096 count=1 2>/dev/null || true`,
    "else",
    `  printf '%s\\n' ${shellQuote(STOPPED_READ_ABSENT)}`,
    "fi",
    ...closedReadLines(app),
  ].join("\n");
}

/** Parses raw `.stopped` text with {@link StoppedMarkerSchema}; never returns raw content. */
export function parseStoppedMarkerText(text: string): ServerStoppedReading {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { kind: "unreadable" };
  }
  const parsed = StoppedMarkerSchema.safeParse(json);
  if (!parsed.success) return { kind: "unreadable" };
  const { stoppedAt, runId } = parsed.data;
  return {
    kind: "stopped",
    since: stoppedAt,
    ...(isPromotionMarker(runId) ? { by: "promotion" as const } : {}),
  };
}

/** Parses stdout from {@link stoppedReadCommand}. */
export function parseStoppedReadOutput(stdout: string): ServerStoppedReading {
  const [normalized = ""] = stdout.replace(/\r\n/g, "\n").split(CLOSED_SECTION);
  if (normalized.startsWith(`${STOPPED_READ_PRESENT}\n`)) {
    return parseStoppedMarkerText(normalized.slice(STOPPED_READ_PRESENT.length + 1));
  }
  if (normalized.trim() === STOPPED_READ_PRESENT) {
    return { kind: "unreadable" };
  }
  return { kind: "absent" };
}

async function readLocalStopped(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions,
): Promise<ServerStoppedReading> {
  if (options.services?.remote !== undefined) {
    try {
      const result = await options.services
        .remote("localhost")
        .run(stoppedReadCommand(plan.app.name), {
          timeoutMs: READ_TIMEOUT_MS,
        });
      return result.exitCode === 0 ? parseStoppedReadOutput(result.stdout) : { kind: "absent" };
    } catch {
      return { kind: "absent" };
    }
  }
  const file = join(localRoots(deps.paths).apps, plan.app.name, STOPPED_MARKER);
  try {
    const text = await readFile(file, "utf8");
    return parseStoppedMarkerText(text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable" };
  }
}

async function readPortainerStopped(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions,
): Promise<AppStoppedStatus> {
  const target = portainerTarget(plan.target);
  if (target.swarm === true) return { kind: "absent" };
  try {
    const client = portainerClientFor(deps, {
      connection: await requirePortainerConnection(deps, plan),
      token: requirePortainerToken(deps),
      client: options.services?.portainer?.client,
    });
    const stacks = await client.listStacks(target.environmentId);
    const stackName = portainerStackName(plan);
    const stack = stacks.find((s) => s.name === stackName);
    if (stack?.status === 2) return { kind: "portainer-stopped" };
  } catch {
    // Best-effort read; componentStatusReport already handles Portainer connection errors.
  }
  return { kind: "absent" };
}

/** What one server says; undefined when it can't be read. */
async function readServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  serverName: string,
  options: ComponentStatusOptions,
  shells?: ReadonlyMap<string, RemoteExec>,
): Promise<ServerReading | undefined> {
  try {
    const existing = shells?.get(serverName);
    const remote = existing ?? (await serverShell(deps, plan, serverName, options.services)).remote;
    const result = await remote.run(stoppedReadCommand(plan.app.name), {
      timeoutMs: READ_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) return undefined;
    const closed = parseClosedReading(result.stdout);
    return {
      stopped: parseStoppedReadOutput(result.stdout),
      ...(closed === undefined ? {} : { closed }),
    };
  } catch {
    return undefined;
  }
}

/** The app's closed state from what its servers say; undefined for an open app. */
function closedStatus(
  plan: DeployPlan,
  readings: ReadonlyMap<string, ServerReading>,
): AppClosedStatus | undefined {
  const closed = [...readings].flatMap(([name, { closed }]) =>
    closed === undefined ? [] : [{ name, closed }],
  );
  if (closed.length === 0) return undefined;
  // Every server has the same marker, the app's own first.
  const marker = closed.map((each) => each.closed).find((each) => each !== "unreadable");
  const open = maintenanceServers(plan)
    .map(({ name }) => name)
    .filter((name) => readings.has(name) && readings.get(name)?.closed === undefined);
  return {
    ...(marker === undefined ? {} : { since: marker.closedAt }),
    ...(marker?.reason === undefined ? {} : { reason: marker.reason }),
    servers: closed.map(({ name }) => name),
    ...(open.length === 0 ? {} : { open }),
  };
}

/**
 * Reads whether the environment's app was stopped on purpose (`.stopped` on servers / localhost,
 * or stack status 2 on standalone Portainer) or closed for maintenance. Never throws so
 * `opscrew status` stays resilient.
 */
async function readAppState(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions,
  shells?: ReadonlyMap<string, RemoteExec>,
): Promise<{ stopped: AppStoppedStatus; closed?: AppClosedStatus }> {
  if (plan.target.provider === "portainer") {
    return { stopped: await readPortainerStopped(deps, plan, options) };
  }
  if (plan.target.provider === "localhost") {
    const local = await readLocalStopped(deps, plan, options);
    if (local.kind === "stopped") {
      return {
        stopped: { kind: "stopped", since: local.since, servers: [APP_SERVER], unreadable: [] },
      };
    }
    return {
      stopped:
        local.kind === "unreadable"
          ? { kind: "unreadable", servers: [APP_SERVER] }
          : { kind: "absent" },
    };
  }
  const readings = new Map<string, ServerReading>();
  for (const name of appServers(plan)) {
    const reading = await readServer(deps, plan, name, options, shells);
    if (reading !== undefined) readings.set(name, reading);
  }
  const closed = closedStatus(plan, readings);
  return {
    stopped: stoppedStatus(readings),
    ...(closed === undefined ? {} : { closed }),
  };
}

/** The app's stopped state from what its servers say. */
function stoppedStatus(readings: ReadonlyMap<string, ServerReading>): AppStoppedStatus {
  const stoppedServers: string[] = [];
  const unreadableServers: string[] = [];
  let since: string | undefined;
  let marked: MarkedBy = {};
  for (const [name, { stopped: reading }] of readings) {
    if (reading.kind === "stopped") {
      stoppedServers.push(name);
      if (name === APP_SERVER || since === undefined) since = reading.since;
      // A promotion marks only the app's own server.
      if (reading.by !== undefined) marked = { by: reading.by };
    } else if (reading.kind === "unreadable") {
      unreadableServers.push(name);
    }
  }
  if (stoppedServers.length > 0 && since !== undefined) {
    return {
      kind: "stopped",
      since,
      servers: stoppedServers,
      unreadable: unreadableServers,
      ...marked,
    };
  }
  if (unreadableServers.length > 0) {
    return { kind: "unreadable", servers: unreadableServers };
  }
  return { kind: "absent" };
}

/** The lines of `opscrew status` on an app closed for maintenance (feature 107). */
export function closedStatusLines(
  plan: DeployPlan,
  status: AppClosedStatus,
  flags: string,
): string[] {
  const { since, reason, servers, open = [] } = status;
  const workers = maintenanceServers(plan).some((server) => server.workers.length > 0);
  const lines = [
    `The app: closed for maintenance${since === undefined ? "" : ` (since ${formatUtc(since)})`} on ${listText(servers)}${reason === undefined ? "" : `: ${reason}`}${reason !== undefined && /[.!?]$/.test(reason) ? "" : "."} Visitors get its maintenance page, and a deploy leaves it closed. Open it with \`opscrew maintenance off${flags}\`.`,
    `  The web copies${workers ? ", workers and cron" : ""} are stopped meanwhile: that is expected, not a fault.`,
  ];
  if (open.length > 0) {
    lines.push(
      `  It is not closed on ${listText(open)}: closing or opening it stopped on its way. Run \`opscrew maintenance on${flags}\` to finish closing it, or \`opscrew maintenance off${flags}\` to open it.`,
    );
  }
  return lines;
}

/**
 * Formats the app-stopped status lines for `opscrew status` (T7910):
 * - empty when no marker / not stopped (output unchanged, including for a one-service stop);
 * - valid marker: `"The app: stopped (since <time>) on <servers>. Start it with \`opscrew start<flags>\`."`
 *   plus a site-check line explaining that not answering is expected while stopped, not a fault;
 * - a promotion's marker: who holds the app and how that ends, since the app runs on under it;
 * - Portainer stack status 2: `"The app: stopped (Portainer reports the stack stopped). Start it with \`opscrew start<flags>\`."`
 *   plus the expected site-check line;
 * - unreadable marker: says the marker can't be read, without quoting any of its text.
 */
export function stoppedStatusLines(
  plan: DeployPlan,
  status: AppStoppedStatus,
  flags: string,
): string[] {
  if (status.kind === "absent") return [];
  const hasWeb = webProcessOf(plan) !== undefined;
  const siteLine = hasWeb
    ? ["  Site check: a failing site check is expected while the app is stopped, not a fault."]
    : [];
  if (status.kind === "portainer-stopped") {
    return [
      `The app: stopped (Portainer reports the stack stopped). Start it with \`opscrew start${flags}\`.`,
      ...siteLine,
    ];
  }
  if (status.kind === "unreadable") {
    return [
      `The app: the stopped marker on ${listText(status.servers)} can't be read. Start it with \`opscrew start${flags}\` or stop it again with \`opscrew stop${flags}\`.`,
    ];
  }
  if (status.by === "promotion") {
    return [
      `The app: a database promotion holds it (since ${formatUtc(status.since)}), so no deploy, restore or controller changes it. If none runs now, run the same \`opscrew db promote${flags}\` again: it finishes the promotion, or ends it without promoting while the old primary still runs.`,
    ];
  }
  const lines = [
    `The app: stopped (since ${formatUtc(status.since)}) on ${listText(status.servers)}. Start it with \`opscrew start${flags}\`.`,
    ...siteLine,
  ];
  if (status.unreadable.length > 0) {
    lines.push(`  Note: the stopped marker on ${listText(status.unreadable)} can't be read.`);
  }
  return lines;
}

/** Reads the app's stopped and closed state and renders its status lines for `status/run.ts`. */
export async function appStoppedReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions = {},
  shells?: ReadonlyMap<string, RemoteExec>,
): Promise<{ status: AppStoppedStatus; closed?: AppClosedStatus; lines: string[] }> {
  const { stopped: status, closed } = await readAppState(deps, plan, options, shells);
  if (status.kind === "absent" && closed === undefined) return { status, lines: [] };
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  return {
    status,
    ...(closed === undefined ? {} : { closed }),
    lines: [
      ...stoppedStatusLines(plan, status, flags),
      ...(closed === undefined ? [] : closedStatusLines(plan, closed, flags)),
    ].map((line) => deps.redactor.redact(line)),
  };
}
