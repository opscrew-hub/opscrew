/**
 * Outside A2S_INFO baseline probe and post-start destination check for moving a game server
 * between Docker (`docker-linuxgsm`) and native LinuxGSM (feature 092, T9210, plan.md D8,
 * research.md R7, spec FR-9250 to FR-9252).
 *
 * Security & privacy invariants:
 * - Uses `@opscrew/server-agent`'s root `queryA2sInfo` export only; server names are skipped as
 *   raw bytes and never decoded, returned, logged, or stored.
 * - Reads the server's public IPv4 address from the same sources as `opscrew verify`
 *   (`.opscrew/server.json` or read-only infrastructure outputs) and NEVER writes it to any file.
 */
import { createSocket as createUdpSocket } from "node:dgram";
import {
  type GameMigrateBaseline,
  type GameMigrateInspectResult,
  type GameMigrationRuntime,
  linuxGsmUnitName,
  linuxGsmUser,
} from "@opscrew/connector-ssh-host";
import { tunnelMode } from "@opscrew/iac-templates";
import { type DeployPlan, gameServerAgentOf, gameServerRuntimeOf } from "@opscrew/plan-schema";
import { type CreateQuerySocket, queryA2sInfo } from "@opscrew/server-agent";
import {
  addressFromOutputs,
  type EngineDeps,
  hasDeployment,
  infrastructureOutputs,
  type OutputsOptions,
  readServerAddresses,
  type ServerAddress,
} from "../shared";
import { ownServerPublicAddress } from "../shared/own-server";
import { dockerServicesMountingGameData } from "./plans";
import type { A2SBaselineProbe, A2SBaselineProbeOutcome, A2SBaselineResult } from "./refusals";
import { formatPublicPort, GAME_START_TIMEOUT_SECONDS, MIGRATE_COMMAND, refused } from "./texts";

/** Interval between post-start status and A2S polls (10 seconds, plan.md D8, T9210). */
export const GAME_MIGRATION_CHECK_POLL_INTERVAL_MS = 10_000;

/** Maximum time waited for the destination game to start and answer checks (15 minutes, FR-9251). */
export const GAME_MIGRATION_CHECK_TIMEOUT_MS = GAME_START_TIMEOUT_SECONDS * 1000;

/** Minimum continuous running duration without a restart (60 seconds, FR-9251, plan.md D8). */
export const GAME_MIGRATION_STABLE_UPTIME_MS = 60_000;

const UNKNOWN_SERVER_ADDRESS_HINT =
  "Run `opscrew game migrate` on the computer that ran `opscrew provision` (its `.opscrew/server.json` holds the server's address).";

/**
 * Reads the server's public address from the same sources as `opscrew verify` (`.opscrew/server.json`,
 * or read-only OpenTofu/Terraform outputs for an applied deployment), and NEVER writes it to a file.
 */
export async function resolveMigrationServerAddress(
  deps: EngineDeps,
  plan: DeployPlan,
  options: OutputsOptions = {},
): Promise<ServerAddress | undefined> {
  if (tunnelMode(plan) || plan.environment?.previews?.server !== undefined) {
    return undefined;
  }
  const record = await readServerAddresses(deps.paths);
  if (record.deployment !== undefined) {
    return record.deployment;
  }
  if (plan.target.provider === "own" && record.own !== undefined) {
    const ownPublic = ownServerPublicAddress(record.own);
    if (ownPublic !== undefined) return ownPublic;
  }
  if (!hasDeployment(plan)) {
    return undefined;
  }
  const outputs = await infrastructureOutputs(deps, plan, options);
  return outputs === undefined ? undefined : addressFromOutputs(outputs);
}

/**
 * Projects an {@link A2SBaselineResult} to the strict four-field shape stored in
 * `<id>/state.json` (FR-9230): map, folder, game, and maxPlayers — never server name.
 */
export function toStoredBaseline(baseline: A2SBaselineResult): GameMigrateBaseline {
  return {
    map: baseline.map,
    folder: baseline.folder,
    game: baseline.game,
    maxPlayers: baseline.maxPlayers,
  };
}

export interface ProbeA2sBaselineOptions {
  /** Public IPv4 address of the server to query. */
  readonly host: string;
  /** UDP query port (`gameServer.agent.query.port`). */
  readonly port: number;
  /** Injected UDP socket factory (defaults to Node's `dgram.createSocket`). */
  readonly createSocket?: CreateQuerySocket | undefined;
  /** Exchange deadline in milliseconds (defaults to `@opscrew/server-agent`'s 1500 ms). */
  readonly deadlineMs?: number | undefined;
}

/**
 * Sends one A2S_INFO query via `@opscrew/server-agent`'s root `queryA2sInfo` and returns the
 * sanitized baseline (`map`, `folder`, `game`, `maxPlayers`, optional `gamePort`) or a
 * plain-English failure reason. Never decodes or returns the server's name.
 */
export async function probeA2sBaseline(
  options: ProbeA2sBaselineOptions,
): Promise<A2SBaselineProbeOutcome> {
  const result = await queryA2sInfo({
    createSocket: options.createSocket ?? createUdpSocket,
    host: options.host,
    port: options.port,
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
  });

  if (result.state === "unavailable") {
    return {
      ok: false,
      reason: "no A2S_INFO reply before the deadline or the query port refused the connection",
    };
  }
  if (result.state === "malformed") {
    return {
      ok: false,
      reason: "the server returned a malformed A2S_INFO reply",
    };
  }

  const { map, folder, game, maxPlayers, gamePort } = result.info;
  if (map.length === 0 || folder.length === 0 || game.length === 0) {
    return {
      ok: false,
      reason: "the A2S_INFO reply was missing map, folder, or game",
    };
  }

  return {
    ok: true,
    baseline: {
      map,
      folder,
      game,
      maxPlayers,
      ...(gamePort !== undefined ? { gamePort } : {}),
    },
  };
}

export interface CreateA2sBaselineProbeOptions {
  /** Explicit server public IPv4 address (resolved via {@link resolveMigrationServerAddress} if omitted). */
  readonly host?: string | undefined;
  readonly createSocket?: CreateQuerySocket | undefined;
  readonly deadlineMs?: number | undefined;
  readonly outputs?: OutputsOptions | undefined;
}

/**
 * Builds an {@link A2SBaselineProbe} backed by `@opscrew/server-agent`'s `queryA2sInfo` for use in
 * `previewGameMigration` (FR-9250). Never writes the server's address to any file.
 */
export function createA2sBaselineProbe(
  deps: EngineDeps,
  plan: DeployPlan,
  options: CreateA2sBaselineProbeOptions = {},
): A2SBaselineProbe {
  return async ({ port, protocol }) => {
    if (protocol !== "a2s") {
      return {
        ok: false,
        reason: `unsupported query protocol "${protocol}" (only "a2s" is supported)`,
      };
    }
    const host =
      options.host ?? (await resolveMigrationServerAddress(deps, plan, options.outputs))?.ipv4;
    if (host === undefined) {
      return {
        ok: false,
        reason: "OpsCrew does not know the server's public IPv4 address on this computer",
      };
    }
    return probeA2sBaseline({
      host,
      port,
      createSocket: options.createSocket,
      deadlineMs: options.deadlineMs,
    });
  };
}

export interface RequireA2sBaselineBeforeHoldInput {
  readonly plan: DeployPlan;
  readonly deps?: EngineDeps | undefined;
  readonly host?: string | undefined;
  readonly createSocket?: CreateQuerySocket | undefined;
  readonly deadlineMs?: number | undefined;
  readonly outputs?: OutputsOptions | undefined;
}

/**
 * Takes the outside A2S_INFO baseline right before `hold` (FR-9250).
 *
 * Refuses with `PHASE_PRECONDITION` ("Nothing was changed.") if `gameServer.agent.query` is
 * missing, the server's public address is unknown, A2S_INFO fails, or an advertised `gamePort`
 * falls outside `app.publicPorts`. A reply without a `gamePort` in EDF passes that check.
 */
export async function requireA2sBaselineBeforeHold(
  input: RequireA2sBaselineBeforeHoldInput,
): Promise<A2SBaselineResult> {
  const query = gameServerAgentOf(input.plan)?.query;
  if (query === undefined || query.protocol !== "a2s") {
    throw refused(
      "Cannot take the pre-hold A2S baseline because `gameServer.agent.query` (protocol: a2s) is not configured on the source plan.",
      `Configure \`gameServer.agent.query\` in opscrew/plan.yaml, provision it, and run \`${MIGRATE_COMMAND}\` again.`,
    );
  }

  const host =
    input.host ??
    (input.deps !== undefined
      ? (await resolveMigrationServerAddress(input.deps, input.plan, input.outputs))?.ipv4
      : undefined);
  if (host === undefined) {
    throw refused(
      "Cannot take the pre-hold A2S baseline because OpsCrew does not know the server's public IPv4 address on this computer.",
      UNKNOWN_SERVER_ADDRESS_HINT,
    );
  }

  const outcome = await probeA2sBaseline({
    host,
    port: query.port,
    createSocket: input.createSocket,
    deadlineMs: input.deadlineMs,
  });
  if (!outcome.ok) {
    throw refused(
      `The running game did not answer A2S_INFO on ${query.port}/udp right before hold (${outcome.reason}).`,
      `Verify the game is still online and reachable on ${query.port}/udp from this computer, then run \`${MIGRATE_COMMAND}\` again.`,
    );
  }

  const publicPorts = input.plan.app.publicPorts ?? [];
  if (
    outcome.baseline.gamePort !== undefined &&
    !isPortAllowedInPublicPorts(outcome.baseline.gamePort, publicPorts)
  ) {
    throw refused(
      `The running game advertises UDP port ${outcome.baseline.gamePort} in A2S_INFO, which is outside \`app.publicPorts\` (${formatAllowedPorts(publicPorts)}).`,
      `Add \`{ port: ${outcome.baseline.gamePort}, protocol: udp }\` to \`app.publicPorts\` (with containerPort equal to port), run \`opscrew provision\`, then run \`${MIGRATE_COMMAND}\` again.`,
    );
  }

  return outcome.baseline;
}

type PublicPortEntry = {
  readonly port: number;
  readonly protocol: "tcp" | "udp";
  readonly containerPort?: number | undefined;
};

/**
 * True when `app.publicPorts` publishes `port/udp` with `containerPort` equal to `port`.
 * Valve's A2S_INFO EDF `0x80` advertises the game's UDP port, so a TCP-only entry does not match.
 */
function isPortAllowedInPublicPorts(
  port: number,
  publicPorts: readonly PublicPortEntry[],
): boolean {
  return publicPorts.some(
    (p) =>
      p.protocol === "udp" &&
      p.port === port &&
      (p.containerPort === undefined || p.containerPort === p.port),
  );
}

function formatAllowedPorts(publicPorts: readonly PublicPortEntry[]): string {
  return publicPorts.length === 0 ? "(none)" : publicPorts.map(formatPublicPort).join(", ");
}

/**
 * Returns true when a Docker `{{.Ports}}` string publishes `port/protocol` on the host with
 * matching container port (handling IPv4, IPv6, and port ranges, and rejecting exposed-only
 * unmapped entries such as `2456/udp`).
 */
export function containerPublishesPort(
  portsStr: string,
  port: number,
  protocol: "tcp" | "udp",
): boolean {
  if (portsStr.trim() === "") return false;
  for (const rawSegment of portsStr.split(",")) {
    const segment = rawSegment.trim();
    if (!segment.includes("->")) continue;
    const match = /^.+:(\d+)(?:-(\d+))?->(\d+)(?:-(\d+))?\/(tcp|udp)$/.exec(segment);
    if (!match) continue;
    const hostStart = Number(match[1]);
    const hostEnd = match[2] !== undefined ? Number(match[2]) : hostStart;
    const containerStart = Number(match[3]);
    const containerEnd = match[4] !== undefined ? Number(match[4]) : containerStart;
    const proto = match[5];
    if (proto !== protocol) continue;
    if (hostStart > hostEnd || containerStart > containerEnd) continue;
    if (port < hostStart || port > hostEnd) continue;
    const mappedContainerPort = containerStart + (port - hostStart);
    if (mappedContainerPort === port) return true;
  }
  return false;
}

export type A2sComparisonResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "a2s-mismatch" | "advertised-port-outside-public-ports";
      readonly reason: string;
    };

/**
 * Compares a post-start A2S_INFO reply against the baseline (`map`, `folder`, `game`,
 * `maxPlayers`) and checks any advertised EDF `gamePort` against `app.publicPorts`.
 * A reply without a `gamePort` in EDF passes the port check.
 */
export function compareA2sToBaseline(
  baseline: Pick<A2SBaselineResult, "map" | "folder" | "game" | "maxPlayers">,
  actual: A2SBaselineResult,
  publicPorts: readonly PublicPortEntry[],
): A2sComparisonResult {
  const diffs: string[] = [];
  if (actual.map !== baseline.map) {
    diffs.push(`map changed (expected "${baseline.map}", got "${actual.map}")`);
  }
  if (actual.folder !== baseline.folder) {
    diffs.push(`folder changed (expected "${baseline.folder}", got "${actual.folder}")`);
  }
  if (actual.game !== baseline.game) {
    diffs.push(`game changed (expected "${baseline.game}", got "${actual.game}")`);
  }
  if (actual.maxPlayers !== baseline.maxPlayers) {
    diffs.push(
      `capacity (maxPlayers) changed (expected ${baseline.maxPlayers}, got ${actual.maxPlayers})`,
    );
  }
  if (diffs.length > 0) {
    return {
      ok: false,
      code: "a2s-mismatch",
      reason: `Destination A2S_INFO did not match the baseline: ${diffs.join("; ")}.`,
    };
  }
  if (actual.gamePort !== undefined && !isPortAllowedInPublicPorts(actual.gamePort, publicPorts)) {
    return {
      ok: false,
      code: "advertised-port-outside-public-ports",
      reason: `Destination A2S_INFO advertised UDP game port ${actual.gamePort}, which is outside app.publicPorts (${formatAllowedPorts(publicPorts)}).`,
    };
  }
  return { ok: true };
}

/**
 * Checks that every declared public port has a listener belonging to the destination runtime:
 * - native (`linuxgsm`): a socket listener in `inspect.listeners` owned by `gamesrv-<app>`;
 * - Docker (`docker`): a running destination container publishing that port, with no native
 *   `gamesrv-<app>` listener holding it.
 *
 * Returns an empty array when all public ports pass, or one plain-English reason per missing port.
 */
export function checkDestinationListeners(
  inspect: GameMigrateInspectResult,
  toRuntime: GameMigrationRuntime,
  appName: string,
  dockerServices: readonly string[],
  publicPorts: readonly PublicPortEntry[],
): readonly string[] {
  const nativeUser = linuxGsmUser(appName);
  const issues: string[] = [];

  if (toRuntime === "linuxgsm") {
    for (const p of publicPorts) {
      const matching = inspect.listeners.filter((l) => l.port === p.port && l.proto === p.protocol);
      const ownedByDest = matching.some((l) => l.owner === nativeUser);
      if (!ownedByDest) {
        if (matching.length > 0) {
          const holders = matching
            .map((l) => (l.process ? `${l.owner} (${l.process})` : l.owner))
            .join(", ");
          issues.push(
            `public port ${p.port}/${p.protocol} is held by ${holders}, not native destination user ${nativeUser}`,
          );
        } else {
          issues.push(
            `public port ${p.port}/${p.protocol} has no listener of native destination user ${nativeUser}`,
          );
        }
      }
    }
    return issues;
  }

  const allowedServices = new Set(dockerServices.length > 0 ? dockerServices : ["app"]);
  const runningDestContainers = inspect.containers.filter(
    (c) => c.state === "running" && allowedServices.has(c.service),
  );
  for (const p of publicPorts) {
    const heldByNative = inspect.listeners.some(
      (l) => l.port === p.port && l.proto === p.protocol && l.owner === nativeUser,
    );
    if (heldByNative) {
      issues.push(
        `public port ${p.port}/${p.protocol} is still held by native user ${nativeUser} instead of the Docker destination`,
      );
      continue;
    }
    const published = runningDestContainers.some((c) =>
      containerPublishesPort(c.ports, p.port, p.protocol),
    );
    if (!published) {
      issues.push(
        `public port ${p.port}/${p.protocol} is not published by a running Docker container of the destination`,
      );
    }
  }
  return issues;
}

export type DestinationCheckFailureCode =
  | "a2s-mismatch"
  | "advertised-port-outside-public-ports"
  | "restarted-within-60s"
  | "missing-listener"
  | "timeout"
  | "missing-query-config"
  | "missing-server-address";

export type DestinationCheckResult =
  | {
      readonly ok: true;
      readonly actual: A2SBaselineResult;
      readonly inspect: GameMigrateInspectResult;
      readonly polls: number;
      readonly elapsedMs: number;
    }
  | {
      readonly ok: false;
      readonly code: DestinationCheckFailureCode;
      readonly reason: string;
      readonly polls: number;
      readonly elapsedMs: number;
      readonly timedOut: boolean;
    };

export interface WaitForDestinationCheckOptions {
  readonly destination: DeployPlan;
  readonly baseline: Pick<A2SBaselineResult, "map" | "folder" | "game" | "maxPlayers">;
  /** Public IPv4 address of the server (resolved via `resolveMigrationServerAddress` when `deps` is provided). */
  readonly host?: string | undefined;
  readonly deps?: EngineDeps | undefined;
  readonly outputs?: OutputsOptions | undefined;
  /** On-server read-only inspection callback (T9204's `inspectGameMigration`). */
  readonly inspect: () => Promise<GameMigrateInspectResult>;
  /** Injected UDP socket maker (defaults to Node's `dgram.createSocket`). */
  readonly createSocket?: CreateQuerySocket | undefined;
  /** Injected clock in ms since epoch (defaults to `Date.now`). */
  readonly now?: (() => number) | undefined;
  /** Injected sleep function in ms (defaults to `setTimeout`). */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Poll interval in ms (defaults to {@link GAME_MIGRATION_CHECK_POLL_INTERVAL_MS}, 10 s). */
  readonly pollIntervalMs?: number | undefined;
  /** Start timeout in ms (defaults to {@link GAME_MIGRATION_CHECK_TIMEOUT_MS}, 15 min). */
  readonly timeoutMs?: number | undefined;
  /** Required continuous uptime without restart in ms (defaults to {@link GAME_MIGRATION_STABLE_UPTIME_MS}, 60 s). */
  readonly stableUptimeMs?: number | undefined;
  /** Single A2S exchange deadline in ms (defaults to `@opscrew/server-agent`'s 1500 ms). */
  readonly a2sDeadlineMs?: number | undefined;
  /** Compose services mounting game data (defaults to `dockerServicesMountingGameData(destination)`). */
  readonly dockerServices?: readonly string[] | undefined;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Allowlisted Node/SSH error codes safe to surface when `inspect()` throws (never raw messages/IPs). */
const SAFE_INSPECT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
  "EPIPE",
  "ERR_TIMED_OUT",
]);

function safeInspectErrorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" && SAFE_INSPECT_ERROR_CODES.has(code) ? code : undefined;
}

/**
 * Polls both on-server inspection (`options.inspect`) and outside A2S_INFO every 10 seconds for at
 * most 15 minutes (FR-9251, FR-9252, plan.md D8).
 *
 * Passes ONLY when:
 * 1. the destination's unit or container runs and has not restarted for 60 seconds;
 * 2. every declared public port has a listener of the destination;
 * 3. A2S_INFO matches the baseline (`map`, `folder`, `game`, `maxPlayers`);
 * 4. any advertised `gamePort` in EDF is in `app.publicPorts` (absent `gamePort` passes).
 */
export async function waitForDestinationCheck(
  options: WaitForDestinationCheckOptions,
): Promise<DestinationCheckResult> {
  const {
    destination,
    baseline,
    inspect,
    createSocket,
    now = Date.now,
    sleep = defaultSleep,
    pollIntervalMs = GAME_MIGRATION_CHECK_POLL_INTERVAL_MS,
    timeoutMs = GAME_MIGRATION_CHECK_TIMEOUT_MS,
    stableUptimeMs = GAME_MIGRATION_STABLE_UPTIME_MS,
    a2sDeadlineMs,
  } = options;

  const query = gameServerAgentOf(destination)?.query;
  if (query === undefined || query.protocol !== "a2s") {
    return {
      ok: false,
      code: "missing-query-config",
      reason:
        "Destination plan has no `gameServer.agent.query` (protocol: a2s) configured for the outside check.",
      polls: 0,
      elapsedMs: 0,
      timedOut: false,
    };
  }

  const host =
    options.host ??
    (options.deps !== undefined
      ? (await resolveMigrationServerAddress(options.deps, destination, options.outputs))?.ipv4
      : undefined);
  if (host === undefined) {
    return {
      ok: false,
      code: "missing-server-address",
      reason: "OpsCrew does not know the server's public IPv4 address on this computer.",
      polls: 0,
      elapsedMs: 0,
      timedOut: false,
    };
  }

  const toRuntime = gameServerRuntimeOf(destination);
  const appName = destination.app.name;
  const publicPorts = destination.app.publicPorts ?? [];
  /**
   * Docker liveness & listener invariant: every Compose service mounting the game's data
   * (`options.dockerServices`, defaulting to `dockerServicesMountingGameData(destination)` and
   * falling back to `["app"]` only when empty) must run continuously without restarting across the
   * 60-second stability window.
   */
  const rawDockerServices =
    options.dockerServices ??
    (toRuntime === "docker" ? dockerServicesMountingGameData(destination) : []);
  const targetDockerServices =
    toRuntime === "docker" ? (rawDockerServices.length > 0 ? rawDockerServices : ["app"]) : [];
  const unitName = linuxGsmUnitName(appName);

  const startMs = now();
  const deadlineMs = startMs + timeoutMs;

  let polls = 0;
  let runningSinceMs: number | undefined;
  let observedActiveEnterUsec: number | undefined;
  const observedDockerContainers = new Map<
    string,
    {
      name: string;
      id?: string;
      startedAt?: string;
      restartCount?: number;
    }
  >();
  let consecutiveA2sMismatches = 0;
  let lastBlocker: { readonly code: string; readonly reason: string } | undefined;

  while (true) {
    const pollStartMs = now();
    polls++;

    let inspectResult: GameMigrateInspectResult | undefined;
    try {
      inspectResult = await inspect();
    } catch (error) {
      const code = safeInspectErrorCode(error);
      lastBlocker = {
        code: "inspect-failed",
        reason:
          code !== undefined
            ? `on-server inspection failed (${code})`
            : "on-server inspection failed (SSH or inspect error)",
      };
    }

    if (inspectResult !== undefined) {
      // 1. Check runtime running state & detect any restart within 60 seconds.
      let running = false;
      if (toRuntime === "linuxgsm") {
        const unit = inspectResult.unit;
        if (unit !== undefined && unit.restarts > 0) {
          return {
            ok: false,
            code: "restarted-within-60s",
            reason: `Destination native unit ${unitName} restarted within 60 seconds (${unit.restarts} restart(s) recorded by systemd).`,
            polls,
            elapsedMs: now() - startMs,
            timedOut: false,
          };
        }
        running = unit !== undefined && unit.activeState === "active" && unit.gameProcesses > 0;
        if (runningSinceMs !== undefined) {
          if (!running) {
            const elapsedRunningSec = Math.floor((pollStartMs - runningSinceMs) / 1000);
            return {
              ok: false,
              code: "restarted-within-60s",
              reason: `Destination native unit ${unitName} stopped or restarted within 60 seconds (after ${elapsedRunningSec}s; state: ${unit?.activeState ?? "missing"}, gameProcesses: ${unit?.gameProcesses ?? 0}).`,
              polls,
              elapsedMs: now() - startMs,
              timedOut: false,
            };
          }
          if (
            observedActiveEnterUsec !== undefined &&
            unit !== undefined &&
            unit.activeEnterMonotonicUsec !== observedActiveEnterUsec
          ) {
            const elapsedRunningSec = Math.floor((pollStartMs - runningSinceMs) / 1000);
            return {
              ok: false,
              code: "restarted-within-60s",
              reason: `Destination native unit ${unitName} restarted within 60 seconds (after ${elapsedRunningSec}s; unit start timestamp changed).`,
              polls,
              elapsedMs: now() - startMs,
              timedOut: false,
            };
          }
        } else if (running && unit !== undefined) {
          runningSinceMs = pollStartMs;
          observedActiveEnterUsec = unit.activeEnterMonotonicUsec;
        }
      } else {
        // Docker: check every target service for immediate active restarting state first.
        const byService = new Map(inspectResult.containers.map((c) => [c.service, c]));
        for (const svc of targetDockerServices) {
          const c = byService.get(svc);
          if (c === undefined) continue;
          if (c.state === "restarting") {
            return {
              ok: false,
              code: "restarted-within-60s",
              reason: `Destination Docker container "${c.name}" (service "${svc}") is restarting within 60 seconds.`,
              polls,
              elapsedMs: now() - startMs,
              timedOut: false,
            };
          }
        }

        running = targetDockerServices.every((svc) => byService.get(svc)?.state === "running");
        if (runningSinceMs !== undefined) {
          const elapsedRunningSec = Math.floor((pollStartMs - runningSinceMs) / 1000);
          for (const svc of targetDockerServices) {
            const c = byService.get(svc);
            const prev = observedDockerContainers.get(svc);
            if (c === undefined || c.state !== "running") {
              return {
                ok: false,
                code: "restarted-within-60s",
                reason: `Destination Docker container "${c?.name ?? svc}" (service "${svc}") stopped or restarted within 60 seconds (after ${elapsedRunningSec}s; state: ${c?.state ?? "missing"}).`,
                polls,
                elapsedMs: now() - startMs,
                timedOut: false,
              };
            }
            if (prev !== undefined) {
              if (c.name !== prev.name) {
                return {
                  ok: false,
                  code: "restarted-within-60s",
                  reason: `Destination Docker container for service "${svc}" restarted within 60 seconds (after ${elapsedRunningSec}s; container changed from "${prev.name}" to "${c.name}").`,
                  polls,
                  elapsedMs: now() - startMs,
                  timedOut: false,
                };
              }
              if (c.id !== undefined && prev.id !== undefined && c.id !== prev.id) {
                return {
                  ok: false,
                  code: "restarted-within-60s",
                  reason: `Destination Docker container "${c.name}" (service "${svc}") was recreated within 60 seconds (after ${elapsedRunningSec}s; container id changed).`,
                  polls,
                  elapsedMs: now() - startMs,
                  timedOut: false,
                };
              }
              if (
                c.startedAt !== undefined &&
                prev.startedAt !== undefined &&
                c.startedAt !== prev.startedAt
              ) {
                return {
                  ok: false,
                  code: "restarted-within-60s",
                  reason: `Destination Docker container "${c.name}" (service "${svc}") restarted within 60 seconds (after ${elapsedRunningSec}s; startedAt changed from "${prev.startedAt}" to "${c.startedAt}").`,
                  polls,
                  elapsedMs: now() - startMs,
                  timedOut: false,
                };
              }
              if (c.restartCount !== undefined) {
                const baseRestarts = prev.restartCount ?? 0;
                if (c.restartCount > baseRestarts) {
                  return {
                    ok: false,
                    code: "restarted-within-60s",
                    reason: `Destination Docker container "${c.name}" (service "${svc}") restarted within 60 seconds (after ${elapsedRunningSec}s; restartCount increased from ${baseRestarts} to ${c.restartCount}).`,
                    polls,
                    elapsedMs: now() - startMs,
                    timedOut: false,
                  };
                }
              }
              if (prev.id === undefined && c.id !== undefined) prev.id = c.id;
              if (prev.startedAt === undefined && c.startedAt !== undefined) {
                prev.startedAt = c.startedAt;
              }
              if (prev.restartCount === undefined && c.restartCount !== undefined) {
                prev.restartCount = c.restartCount;
              }
            }
          }
        } else if (running) {
          runningSinceMs = pollStartMs;
          for (const svc of targetDockerServices) {
            const c = byService.get(svc);
            if (c !== undefined) {
              observedDockerContainers.set(svc, {
                name: c.name,
                ...(c.id !== undefined ? { id: c.id } : {}),
                ...(c.startedAt !== undefined ? { startedAt: c.startedAt } : {}),
                ...(c.restartCount !== undefined ? { restartCount: c.restartCount } : {}),
              });
            }
          }
        }
      }

      if (!running) {
        if (toRuntime === "linuxgsm") {
          lastBlocker = {
            code: "not-running",
            reason: `native unit ${unitName} is not running yet (state: ${inspectResult.unit?.activeState ?? "missing"}, gameProcesses: ${inspectResult.unit?.gameProcesses ?? 0})`,
          };
        } else {
          const notUp = targetDockerServices
            .map((svc) => {
              const state = inspectResult.containers.find((c) => c.service === svc)?.state;
              return state === "running" ? undefined : `${svc} (${state ?? "missing"})`;
            })
            .filter((item): item is string => item !== undefined);
          lastBlocker = {
            code: "not-running",
            reason: `Docker destination service(s) not running yet: ${notUp.join(", ")}`,
          };
        }
      } else {
        // 2. Check destination listeners on every declared public port.
        const listenerIssues = checkDestinationListeners(
          inspectResult,
          toRuntime,
          appName,
          targetDockerServices,
          publicPorts,
        );

        // 3. Query outside A2S_INFO.
        const a2s = await probeA2sBaseline({
          host,
          port: query.port,
          createSocket,
          deadlineMs: a2sDeadlineMs,
        });

        if (!a2s.ok) {
          consecutiveA2sMismatches = 0;
          lastBlocker = {
            code: "a2s-failed",
            reason: `A2S_INFO on ${query.port}/udp failed (${a2s.reason})`,
          };
        } else {
          const cmp = compareA2sToBaseline(baseline, a2s.baseline, publicPorts);
          if (!cmp.ok) {
            if (cmp.code === "advertised-port-outside-public-ports") {
              return {
                ok: false,
                code: cmp.code,
                reason: cmp.reason,
                polls,
                elapsedMs: now() - startMs,
                timedOut: false,
              };
            }
            // A game may answer A2S with a transitional/default map while finishing save load:
            // require the mismatch to persist across at least 2 consecutive polls before failing.
            consecutiveA2sMismatches++;
            if (consecutiveA2sMismatches >= 2) {
              return {
                ok: false,
                code: cmp.code,
                reason: cmp.reason,
                polls,
                elapsedMs: now() - startMs,
                timedOut: false,
              };
            }
            lastBlocker = {
              code: "a2s-mismatch",
              reason: cmp.reason,
            };
          } else {
            consecutiveA2sMismatches = 0;
            if (listenerIssues.length > 0) {
              lastBlocker = {
                code: "missing-listener",
                reason: listenerIssues.join("; "),
              };
            } else {
              // Both on-server listeners and A2S passed; verify 60 seconds without restart.
              const stableElapsed = now() - (runningSinceMs ?? pollStartMs);
              if (stableElapsed >= stableUptimeMs) {
                return {
                  ok: true,
                  actual: a2s.baseline,
                  inspect: inspectResult,
                  polls,
                  elapsedMs: now() - startMs,
                };
              }
              lastBlocker = {
                code: "stabilizing",
                reason: `destination has run for ${Math.floor(stableElapsed / 1000)}s without restart (waiting for ${Math.ceil(stableUptimeMs / 1000)}s)`,
              };
            }
          }
        }
      }
    }

    const elapsedMs = now() - startMs;
    if (elapsedMs >= timeoutMs) {
      const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
      if (lastBlocker?.code === "missing-listener") {
        return {
          ok: false,
          code: "missing-listener",
          reason: `${lastBlocker.reason} (timed out after ${minutes} minutes).`,
          polls,
          elapsedMs,
          timedOut: true,
        };
      }
      if (lastBlocker?.code === "a2s-mismatch") {
        return {
          ok: false,
          code: "a2s-mismatch",
          reason: `${lastBlocker.reason} (timed out after ${minutes} minutes).`,
          polls,
          elapsedMs,
          timedOut: true,
        };
      }
      return {
        ok: false,
        code: "timeout",
        reason: `Timed out after ${minutes} minutes waiting for the destination game to start and answer checks${lastBlocker !== undefined ? ` (last status: ${lastBlocker.reason})` : ""}.`,
        polls,
        elapsedMs,
        timedOut: true,
      };
    }

    const pollSpent = Math.max(0, now() - pollStartMs);
    const remaining = Math.max(0, deadlineMs - now());
    const waitMs = Math.min(Math.max(0, pollIntervalMs - pollSpent), remaining);
    if (waitMs > 0) {
      await sleep(waitMs);
    }
  }
}
