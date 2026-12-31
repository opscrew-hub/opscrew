/**
 * The contract's request table for one connection: `logs` (a tail, or a follow until `cancel`,
 * 30 minutes, or its containers stop), `status` and `cancel`, with the limits and the checks in
 * the contract's order.
 */
import {
  ContainerGoneError,
  type ContainerInspect,
  type ContainerSummary,
  type DockerApi,
  DockerUnavailableError,
  type LogLine,
  toMb,
} from "../docker/api";
import { tsNanos } from "../docker/logs";
import {
  type AgentMessage,
  type DashboardMessage,
  type ErrorCode,
  LIMITS,
  PROTOCOL_VERSION,
} from "../protocol";
import type { Clock, HostMemory } from "./io";
import { LineMasks } from "./line-masks";
import type { Outbox } from "./send";

type LogsRequest = Extract<DashboardMessage, { type: "logs" }>;
type StatusRequest = Extract<DashboardMessage, { type: "status" }>;
type ServiceStatus = Extract<AgentMessage, { type: "status" }>["services"][number];

/** The lines a `logs` request gets without `tail`. */
export const DEFAULT_TAIL = 200;

const FOLLOW_MS = LIMITS.followMinutes * 60 * 1000;
const NANOS_PER_SECOND = 1_000_000_000n;
const v = PROTOCOL_VERSION;

/** The `error` messages a request can get, besides the protocol's own checks. */
export const REFUSALS = {
  noSuchService:
    "That service isn't one this agent offers; ask for one of the services its hello lists.",
  tooManyFollows: `This connection already has ${LIMITS.follows} follows running; cancel one before starting another.`,
  running: "A request with that id is still running; give each request its own id.",
  unavailable: new DockerUnavailableError().message,
  unmasked:
    "OpsCrew's agent can't read the app's env files, so it couldn't mask their values; it sends nothing and restarts to check them again. Try again in a minute.",
} as const;

/** An env file can't be read, so its values couldn't be masked: the request reads nothing. */
class UnmaskedError extends Error {}

/** The refusal for a request that failed with `error`. */
function failure(error: unknown): string {
  return error instanceof UnmaskedError ? REFUSALS.unmasked : REFUSALS.unavailable;
}

/** Whether a container runs a game; a later look can find that it does. */
interface Game {
  runs: boolean;
}

/** Why a request stopped before its end. `closed`: the connection went, so nothing is sent. */
type StopReason = "cancelled" | "limit" | "closed";

interface Running {
  kind: "logs" | "status";
  follow: boolean;
  controller: AbortController;
  reason?: StopReason;
}

export interface RequestDeps {
  docker: DockerApi;
  hostMemory(): HostMemory;
  project: string;
  services: readonly string[];
  /** Whether the app scales: only then does `status` count containers and name planned stops. */
  scales: boolean;
  /** Whether autoscaling keeps `service` stopped here; `undefined` when unknown or not scaled. */
  stoppedByAutoscaling(service: string): Promise<boolean | undefined>;
  clock: Clock;
  outbox: Outbox;
  /**
   * Reads the env files again where they changed, before a request reads Docker. It throws when
   * one can't be read: the request then answers `unavailable` and reads nothing.
   */
  refresh(): Promise<void>;
  /** Whether `service`'s container, as Docker inspected it, runs a game. */
  runsGame(service: string, inspected: Pick<ContainerInspect, "game">): boolean;
  /** A line, masked; a game's also without the secrets among its start parameters. */
  redactLine(game: boolean, text: string): string;
  /** A capped line's text without the end where the cap could have cut a value to mask. */
  withoutSplitValue(text: string): string;
}

/**
 * The requests running on one connection, by `id`. Tails and status replies take turns in the
 * order they came, so however many the dashboard asks for, one reads Docker at a time.
 */
export class Requests {
  private readonly running = new Map<string, Running>();
  /** The last tail or status reply asked for: the next one starts once it is done. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: RequestDeps) {}

  logs(request: LogsRequest): void {
    const { id } = request;
    const follows = [...this.running.values()].filter((running) => running.follow).length;
    if (!this.deps.services.includes(request.service)) {
      this.refuse(id, "no_such_service", REFUSALS.noSuchService);
    } else if (request.follow && follows >= LIMITS.follows) {
      this.refuse(id, "too_many_follows", REFUSALS.tooManyFollows);
    } else if (this.running.has(id)) {
      this.refuse(id, "bad_request", REFUSALS.running);
    } else {
      const running: Running = {
        kind: "logs",
        follow: request.follow === true,
        controller: new AbortController(),
      };
      this.running.set(id, running);
      void this.streamLogs(request, running);
    }
  }

  status(request: StatusRequest): void {
    const { id } = request;
    if (this.running.has(id)) {
      this.refuse(id, "bad_request", REFUSALS.running);
    } else {
      const running: Running = { kind: "status", follow: false, controller: new AbortController() };
      this.running.set(id, running);
      void this.reportStatus(id, running);
    }
  }

  /** Stops the `logs` request `id`; any other `id` is ignored. */
  cancel(id: string): void {
    const running = this.running.get(id);
    if (running?.kind === "logs") this.stop(running, "cancelled");
  }

  /** The connection closed: every request stops, and sends nothing more. */
  closeAll(): void {
    for (const running of this.running.values()) this.stop(running, "closed");
  }

  private stop(running: Running, reason: StopReason): void {
    if (running.reason !== undefined) return;
    running.reason = reason;
    running.controller.abort();
  }

  private refuse(id: string, code: ErrorCode, message: string): void {
    this.deps.outbox.sendNow({ v, type: "error", id, code, message });
  }

  /**
   * A tail: each container's last `tail` lines, merged by `ts`, the last `tail` of them. With
   * `follow`, then each container's new lines from just before the tail was read, skipping the
   * lines the tail already read, until a stop or until every container's stream ends (`gone`).
   */
  private async streamLogs(request: LogsRequest, running: Running): Promise<void> {
    const { id, service } = request;
    const { docker, clock, outbox } = this.deps;
    const { signal } = running.controller;
    const tail = request.tail ?? DEFAULT_TAIL;
    const since = sinceSeconds(request.since, clock.now());
    const limiter = new LineLimiter();
    const stopTimer = request.follow
      ? clock.after(FOLLOW_MS, () => this.stop(running, "limit"))
      : () => {};
    const masksFor = (game: Game) =>
      new LineMasks((line) =>
        this.deps.redactLine(
          game.runs,
          line.capped ? this.deps.withoutSplitValue(line.text) : line.text,
        ),
      );
    /**
     * Sends `line`, masked by its container's `masks` unless it already is, once the outbox has
     * room, so a slow dashboard holds lines back at Docker.
     */
    const emit = async (line: LogLine, masks?: LineMasks): Promise<void> => {
      await outbox.room();
      if (signal.aborted) return;
      if (limiter.take(line.ts, clock.now())) {
        outbox.push({
          v,
          type: "log",
          id,
          service,
          ts: line.ts,
          stream: line.stream,
          line: masks === undefined ? line.text : masks.next(line),
        });
      } else {
        masks?.skip(line);
      }
      const count = limiter.due(clock.now());
      if (count > 0) outbox.push({ v, type: "dropped", id, count });
    };

    let failed: string | undefined;
    try {
      // The tail takes its turn; a follow then goes on alone.
      const read = await this.inTurn(async () => {
        if (signal.aborted) return undefined;
        await this.refresh();
        const readAt = clock.now();
        const containers = (await docker.containers(this.deps.project)).filter(
          (container) => container.service === service,
        );
        const askGames = () => Promise.all(containers.map((container) => this.runsGame(container)));
        const before = await askGames();
        const tails = await Promise.all(
          containers.map((container) =>
            collect(
              docker.logs(container.name, { tail, ...(since !== undefined && { since }) }, signal),
            ),
          ),
        );
        // Asked again after the read: a deploy can have put a game behind the name meanwhile.
        const after = await askGames();
        const games = before.map((runs, i): Game => ({ runs: runs || after[i] === true }));
        const masks = games.map(masksFor);
        const masked = tails.map((lines, i) => masks[i]?.tail(lines) ?? []);
        for (const line of mergeTail(masked, tail)) {
          if (signal.aborted) break;
          await emit(line);
        }
        return { readAt, containers, tails, games, masks };
      });
      if (read !== undefined && request.follow && !signal.aborted) {
        const from = Math.max(since ?? 0, Math.floor(read.readAt / 1000) - 1);
        await Promise.all(
          read.containers.map((container, i) =>
            this.follow(container, read.games[i], read.tails[i]?.at(-1), from, signal, (line) =>
              emit(line, read.masks[i]),
            ),
          ),
        );
      }
    } catch (error) {
      if (!signal.aborted) {
        failed = failure(error);
        running.controller.abort();
      }
    }
    stopTimer();
    this.running.delete(id);
    if (running.reason === "closed") return;
    const count = limiter.rest();
    if (count > 0) outbox.push({ v, type: "dropped", id, count });
    if (failed !== undefined) {
      outbox.push({ v, type: "error", id, code: "unavailable", message: failed });
    } else {
      outbox.push({
        v,
        type: "end",
        id,
        reason: running.reason ?? (request.follow ? "gone" : "done"),
      });
    }
  }

  /** One container's new lines, after `last` (the tail's newest line from it). */
  private async follow(
    container: ContainerSummary,
    game: Game | undefined,
    last: LogLine | undefined,
    from: number,
    signal: AbortSignal,
    emit: (line: LogLine) => Promise<void>,
  ): Promise<void> {
    const after = last === undefined ? undefined : tsNanos(last.ts);
    let asked = false;
    for await (const line of this.deps.docker.logs(
      container.name,
      { since: from, follow: true },
      signal,
    )) {
      // Asked once the stream is open, so the answer is of its container or a newer one.
      if (!asked && game !== undefined) game.runs = (await this.runsGame(container)) || game.runs;
      asked = true;
      if (after === undefined || tsNanos(line.ts) > after) await emit(line);
    }
  }

  private async reportStatus(id: string, running: Running): Promise<void> {
    const reply = await this.inTurn(async (): Promise<AgentMessage | undefined> => {
      if (running.controller.signal.aborted) return undefined;
      try {
        await this.refresh();
        const services = await this.services();
        const at = new Date(this.deps.clock.now()).toISOString();
        const memory = this.deps.hostMemory();
        const host = { memoryMb: toMb(memory.total), memoryAvailableMb: toMb(memory.available) };
        return { v, type: "status", id, at, services, host };
      } catch (error) {
        return { v, type: "error", id, code: "unavailable", message: failure(error) };
      }
    });
    this.running.delete(id);
    if (reply !== undefined) this.deps.outbox.push(reply);
  }

  /**
   * Whether `container` runs a game. One Docker no longer finds counts as a game, the safe side:
   * lines can still come under its name.
   */
  private async runsGame(container: ContainerSummary): Promise<boolean> {
    try {
      return this.deps.runsGame(container.service, await this.deps.docker.inspect(container.name));
    } catch (error) {
      if (error instanceof ContainerGoneError) return true;
      throw error;
    }
  }

  /** The env files read again; {@link UnmaskedError} when one can't be. */
  private async refresh(): Promise<void> {
    try {
      await this.deps.refresh();
    } catch {
      throw new UnmaskedError();
    }
  }

  /**
   * Runs `read` once every tail and status reply asked for before it is done, so one reads Docker
   * at a time.
   */
  private inTurn<T>(read: () => Promise<T>): Promise<T> {
    const result = this.turn.then(read);
    this.turn = result.catch(() => {});
    return result;
  }

  /** One entry per offered service. */
  private async services(): Promise<ServiceStatus[]> {
    const { docker, project, services } = this.deps;
    const containers = await docker.containers(project);
    return Promise.all(
      services.map((name) =>
        this.service(
          name,
          containers
            .filter((container) => container.service === name)
            .sort((a, b) => b.created - a.created),
        ),
      ),
    );
  }

  /** `name`'s entry from the newest of `own`, its containers here, or `missing` without one. */
  private async service(name: string, own: readonly ContainerSummary[]): Promise<ServiceStatus> {
    const { docker } = this.deps;
    const newest = own[0];
    if (newest === undefined) return { ...missing(name), ...(await this.scaling(name, own)) };
    try {
      const [inspected, stats] = await Promise.all([
        docker.inspect(newest.name),
        docker.stats(newest.name),
      ]);
      return {
        name,
        state: newest.state,
        ...(inspected.health !== undefined && { health: inspected.health }),
        restarts: inspected.restarts,
        ...(inspected.startedAt !== undefined && { startedAt: inspected.startedAt }),
        memoryMb: stats.memoryMb,
        ...(inspected.memoryLimitMb !== undefined && { memoryLimitMb: inspected.memoryLimitMb }),
        image: newest.image,
        ...(stats.network !== undefined && { network: stats.network }),
        ...(await this.scaling(name, own)),
      };
    } catch (error) {
      // Removed between the listing and the inspect: the next newest speaks for the service.
      if (error instanceof ContainerGoneError) return this.service(name, own.slice(1));
      throw error;
    }
  }

  /** The fields only an app that scales has, for `name` and its containers here. */
  private async scaling(
    name: string,
    own: readonly ContainerSummary[],
  ): Promise<Pick<ServiceStatus, "running" | "stoppedByAutoscaling">> {
    if (!this.deps.scales) return {};
    const stopped = await this.deps.stoppedByAutoscaling(name);
    return {
      running: own.filter((container) => container.state === "running").length,
      ...(stopped !== undefined && { stoppedByAutoscaling: stopped }),
    };
  }
}

function missing(name: string): ServiceStatus {
  return { name, state: "missing", restarts: 0, memoryMb: 0, image: "" };
}

/** `since` as Docker takes it, Unix seconds: from RFC 3339, or `<n>s|m|h|d` before `now`. */
function sinceSeconds(since: string | undefined, now: number): number | undefined {
  if (since === undefined) return undefined;
  const duration = since.match(/^(\d+)([smhd])$/);
  if (duration === null) return Math.floor(Date.parse(since) / 1000);
  const unit = { s: 1, m: 60, h: 3600, d: 86400 }[duration[2] as "s" | "m" | "h" | "d"];
  return Math.floor(now / 1000) - Number(duration[1]) * unit;
}

/** Every container's lines merged by `ts` (a stable sort), the last `tail` of them. */
function mergeTail(lists: LogLine[][], tail: number): LogLine[] {
  const lines = lists.flat().map((line) => ({ line, at: tsNanos(line.ts) }));
  lines.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return lines.slice(-tail).map(({ line }) => line);
}

async function collect(lines: AsyncIterable<LogLine>): Promise<LogLine[]> {
  const out: LogLine[] = [];
  for await (const line of lines) out.push(line);
  return out;
}

/**
 * One request's rate limit: {@link LIMITS.linesPerSecond} lines for each second of the lines' own
 * time (`ts`), so a tail keeps its newest lines and only a burst is cut; the rest are counted.
 * The count goes out at most once a second of the agent's clock, and the rest at the end.
 */
class LineLimiter {
  private second: bigint | undefined;
  private inSecond = 0;
  private dropped = 0;
  /** When the count last went out, or when the first line was left out. */
  private countedFrom: number | undefined;

  /** True when the line with `ts` is sent; false when it is counted instead. */
  take(ts: string, now: number): boolean {
    const second = tsNanos(ts) / NANOS_PER_SECOND;
    // Only a later second starts a new count: a line out of order (another container's, or
    // stderr's behind stdout's) counts in the current one, so nothing passes 200 a second.
    if (this.second === undefined || second > this.second) {
      this.second = second;
      this.inSecond = 0;
    }
    this.inSecond += 1;
    if (this.inSecond <= LIMITS.linesPerSecond) return true;
    this.dropped += 1;
    this.countedFrom ??= now;
    return false;
  }

  /** The count to send now, once a second has passed since the last one; else 0. */
  due(now: number): number {
    if (this.dropped === 0 || this.countedFrom === undefined || now - this.countedFrom < 1000) {
      return 0;
    }
    this.countedFrom = now;
    return this.rest();
  }

  /** The count not sent yet, for the end. */
  rest(): number {
    const count = this.dropped;
    this.dropped = 0;
    return count;
  }
}
