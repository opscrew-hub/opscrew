import * as z from "zod/mini";
import {
  askedFor,
  FrameDecoder,
  LineJoiner,
  type LogLine,
  STDERR,
  STDOUT,
  withoutCutStart,
} from "./logs";

export type { LogLine } from "./logs";

/** One of the app's containers, from Docker's listing. */
export interface ContainerSummary {
  /** `<project>-<service>-<n>`. */
  name: string;
  /** Its Compose service. */
  service: string;
  /** Docker's state: `running`, `exited`, `restarting`, … */
  state: string;
  image: string;
  /** When it was created, in Unix seconds. */
  created: number;
}

/** The facts the agent reads from a container's inspect, and nothing else. */
export interface ContainerInspect {
  restarts: number;
  /** Docker's `State.OOMKilled`: the kernel's OOM killer ended its last run. */
  oomKilled: boolean;
  /**
   * It runs, or Docker is about to start it again: Docker never does that after a stop someone asked
   * for. Absent when Docker's answer doesn't say.
   */
  up?: boolean;
  /** Absent for a container that never started. */
  startedAt?: string;
  /** Absent without a health check. */
  health?: string;
  /** Absent without a memory limit. */
  memoryLimitMb?: number;
  /** How long `docker stop` waits before it kills it. Absent when Docker's default counts. */
  stopGraceSeconds?: number;
  /** The signal `docker stop` sends, by name or number. Absent for `SIGTERM`. */
  stopSignal?: string;
  /** Its own environment sets `GAMESERVER` (LinuxGSM's image): it runs a game. */
  game?: true;
}

export interface ContainerStats {
  /** Memory used now, without the page cache, in MB. */
  memoryMb: number;
  /** All its interfaces' bytes since it started. Absent when Docker's answer has none. */
  network?: { rxBytes: number; txBytes: number };
}

export interface LogQuery {
  /** The newest lines to send; all of them when absent. */
  tail?: number;
  /** Only lines from this Unix time (seconds) on. */
  since?: number;
  follow?: boolean;
  /** Only the stderr lines. */
  stderrOnly?: boolean;
}

/** The container events the agent watches. */
export const WATCHED_EVENTS = ["die", "oom", "restart", "kill"] as const;

/** One of the app's containers changed, from Docker's event stream. */
export interface ContainerEvent {
  action: (typeof WATCHED_EVENTS)[number];
  /** The container's id. */
  id: string;
  /** `<project>-<service>-<n>`. */
  name: string;
  service: string;
  image: string;
  /** Its exit code, on `die`. */
  exitCode?: number;
  /** The signal's number, on `kill`. */
  signal?: number;
  /** When, in milliseconds since the epoch. */
  at: number;
}

/**
 * The agent's read-only view of Docker, through its proxy. Containers are always addressed by
 * name, and only the app's own (`<project>-<service>-<n>` for an offered service).
 */
export interface DockerApi {
  /** The project's containers, stopped ones included. */
  containers(project: string): Promise<ContainerSummary[]>;
  /** Throws {@link ContainerGoneError} when Docker no longer knows the container. */
  inspect(name: string): Promise<ContainerInspect>;
  /** Throws {@link ContainerGoneError} when Docker no longer knows the container. */
  stats(name: string): Promise<ContainerStats>;
  /**
   * The container's lines, oldest first. It ends when Docker closes the stream (a tail is done, or
   * a followed container stopped), when `signal` aborts, or at once, with no line, when Docker no
   * longer knows the container (404): it was removed since the listing.
   */
  logs(name: string, query: LogQuery, signal: AbortSignal): AsyncIterable<LogLine>;
  /**
   * The offered services' container events ({@link WATCHED_EVENTS}) from now on, filtered by
   * Docker to the project's containers, until `signal` aborts or Docker closes the stream.
   */
  events(signal: AbortSignal): AsyncIterable<ContainerEvent>;
}

/** Docker failed, or didn't answer in time. The session answers it with `unavailable`. */
export class DockerUnavailableError extends Error {
  readonly code = "unavailable";
  constructor(options?: { cause?: unknown }) {
    super(
      "Docker isn't answering on this server right now. Try again in a moment; if it keeps failing, check that the app's opscrew-agent-proxy service is running.",
      options,
    );
    this.name = "DockerUnavailableError";
  }
}

/**
 * Docker answered 404 for a container: it went between the listing and this call. The session
 * reports its service as missing.
 */
export class ContainerGoneError extends Error {
  constructor() {
    super("That container is gone.");
    this.name = "ContainerGoneError";
  }
}

/** An Engine API answer: its status and its body, as it streams. */
export interface EngineResponse {
  status: number;
  body: AsyncIterable<Uint8Array>;
}

/** How the reader reaches the Engine API. It only ever sends `GET`. */
export interface EngineTransport {
  request(method: "GET", path: string, signal: AbortSignal): Promise<EngineResponse>;
}

export interface DockerApiOptions {
  transport: EngineTransport;
  /** The Compose project, the first part of every container name. */
  project: string;
  /** The offered services, the only ones whose containers are read. */
  services: readonly string[];
  /** How long Docker has to answer (and, except for logs, to send its whole body). */
  timeoutMs?: number;
}

const PROJECT_LABEL = "com.docker.compose.project";
const SERVICE_LABEL = "com.docker.compose.service";
/** Docker's zero time, the `StartedAt` of a container that never started. */
const ZERO_TIME = "0001-01-01T00:00:00Z";
const MB = 1024 * 1024;

const ListingSchema = z.array(
  z.object({
    Names: z.array(z.string()),
    Image: z.string(),
    Created: z.number(),
    State: z.string(),
    Labels: z.nullish(z.record(z.string(), z.string())),
  }),
);

/**
 * Only these fields survive parsing, everything else is stripped. `Config.Env` is only checked for
 * `GAMESERVER`: no variable's value leaves {@link DockerApi.inspect}.
 */
const InspectSchema = z.object({
  RestartCount: z.number().check(z.int(), z.nonnegative()),
  State: z.object({
    StartedAt: z.string(),
    Health: z.nullish(z.object({ Status: z.string() })),
    OOMKilled: z.optional(z.boolean()),
    Running: z.optional(z.boolean()),
    Restarting: z.optional(z.boolean()),
  }),
  HostConfig: z.object({ Memory: z.number().check(z.nonnegative()) }),
  Config: z.optional(
    z.object({
      StopTimeout: z.nullish(z.number()),
      StopSignal: z.nullish(z.string()),
      Env: z.nullish(z.array(z.string())),
    }),
  ),
});

const EventSchema = z.object({
  Type: z.literal("container"),
  Action: z.enum(WATCHED_EVENTS),
  Actor: z.object({ ID: z.string(), Attributes: z.record(z.string(), z.string()) }),
  time: z.number(),
  timeNano: z.optional(z.number()),
});

/** The longest event line kept while Docker sends it. */
const EVENT_LINE_BYTES = 1024 * 1024;

const byteCount = z.number().check(z.int(), z.nonnegative());

const StatsSchema = z.object({
  memory_stats: z.object({
    usage: z.optional(z.number().check(z.nonnegative())),
    stats: z.optional(z.record(z.string(), z.number())),
  }),
  /** By interface. A figure that can't be read leaves the bytes unknown, and the memory stands. */
  networks: z.catch(
    z.nullish(z.record(z.string(), z.object({ rx_bytes: byteCount, tx_bytes: byteCount }))),
    undefined,
  ),
});

/** The reader over `transport`, bound to the app's project and offered services. */
export function dockerApi(options: DockerApiOptions): DockerApi {
  const { transport, project, services, timeoutMs = 10_000 } = options;
  const namePattern = new RegExp(
    `^${escapeRegExp(project)}-(${services.map(escapeRegExp).join("|")})-[0-9]+$`,
  );

  /** The container's path, only for one of the app's own containers. */
  function containerPath(name: string, action: "json" | "stats" | "logs"): string {
    if (services.length === 0 || !namePattern.test(name)) {
      throw new Error(`The container ${JSON.stringify(name)} isn't one of this app's containers.`);
    }
    return `/containers/${encodeURIComponent(name)}/${action}`;
  }

  /** `GET path`, its body read whole and parsed with `schema`. A 404 is {@link ContainerGoneError}. */
  async function getJson<T>(path: string, schema: z.ZodMiniType<T>): Promise<T> {
    const timer = AbortSignal.timeout(timeoutMs);
    try {
      const response = await transport.request("GET", path, timer);
      const text = await readText(response.body);
      if (response.status === 404) throw new ContainerGoneError();
      if (response.status < 200 || response.status > 299)
        throw new Error(`HTTP ${response.status}`);
      return schema.parse(JSON.parse(text));
    } catch (error) {
      if (error instanceof ContainerGoneError) throw error;
      throw new DockerUnavailableError({ cause: error });
    }
  }

  /**
   * `GET path` as a stream: Docker has `timeoutMs` to answer, then `read` takes the body as it
   * comes. A 404 ends it with nothing (a container removed since the listing has no lines now);
   * any other failure is {@link DockerUnavailableError}, unless `signal` aborted.
   */
  async function* readStream<T>(
    path: string,
    signal: AbortSignal,
    read: (body: AsyncIterable<Uint8Array>) => AsyncGenerator<T>,
  ): AsyncGenerator<T> {
    if (signal.aborted) return;
    const answered = new AbortController();
    const timer = setTimeout(() => answered.abort(), timeoutMs);
    const requestSignal = AbortSignal.any([signal, answered.signal]);
    try {
      const response = await transport.request("GET", path, requestSignal);
      clearTimeout(timer);
      if (response.status === 404) {
        await readText(response.body);
        return;
      }
      if (response.status < 200 || response.status > 299) {
        await readText(response.body);
        throw new Error(`HTTP ${response.status}`);
      }
      yield* read(response.body);
    } catch (error) {
      if (signal.aborted) return;
      throw new DockerUnavailableError({ cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  async function* logLines(body: AsyncIterable<Uint8Array>): AsyncGenerator<LogLine> {
    const decoder = new FrameDecoder();
    const lines = new LineJoiner();
    for await (const chunk of body) {
      for (const frame of decoder.push(chunk)) {
        if (frame.stream !== STDOUT && frame.stream !== STDERR) {
          throw new Error("Docker sent an error in the log stream");
        }
        yield* lines.push(frame);
      }
    }
    yield* lines.end();
  }

  /** The last `tail` lines (stderr's alone with `stderrOnly`) of an answer to {@link askedFor} them. */
  function tailLines(tail: number, stderrOnly = false) {
    return async function* (body: AsyncIterable<Uint8Array>): AsyncGenerator<LogLine> {
      const lines: LogLine[] = [];
      for await (const line of logLines(body)) lines.push(line);
      yield* withoutCutStart(lines, askedFor(tail))
        .filter((line) => !stderrOnly || line.stream === "stderr")
        .slice(-tail);
    };
  }

  /** Docker's events, one JSON object a line; only the offered services' containers are kept. */
  async function* containerEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<ContainerEvent> {
    let pending: Buffer = Buffer.alloc(0);
    for await (const chunk of body) {
      pending = Buffer.concat([pending, chunk]);
      for (let end = pending.indexOf(0x0a); end !== -1; end = pending.indexOf(0x0a)) {
        const event = containerEvent(pending.subarray(0, end).toString("utf8"));
        pending = pending.subarray(end + 1);
        if (event !== undefined) yield event;
      }
      if (pending.length > EVENT_LINE_BYTES) throw new Error("Docker sent an event too long");
    }
  }

  /** One line of Docker's events, for one of the offered services' containers, or `undefined`. */
  function containerEvent(line: string): ContainerEvent | undefined {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return undefined;
    }
    const parsed = EventSchema.safeParse(raw);
    if (!parsed.success) return undefined;
    const { Action: action, Actor: actor, time, timeNano } = parsed.data;
    const { name, image } = actor.Attributes;
    const service = actor.Attributes[SERVICE_LABEL];
    if (actor.Attributes[PROJECT_LABEL] !== project || !name || !service) return undefined;
    if (!namePattern.test(name) || !name.startsWith(`${project}-${service}-`)) return undefined;
    const exitCode = Number(actor.Attributes.exitCode);
    const signal = Number(actor.Attributes.signal);
    return {
      action,
      id: actor.ID,
      name,
      service,
      image: image ?? "",
      ...(action === "die" && Number.isInteger(exitCode) && { exitCode }),
      ...(action === "kill" && Number.isInteger(signal) && { signal }),
      at: timeNano === undefined ? time * 1000 : Math.floor(timeNano / 1_000_000),
    };
  }

  return {
    async containers(listed) {
      const filters = JSON.stringify({ label: [`${PROJECT_LABEL}=${listed}`] });
      const params = new URLSearchParams({ all: "1", filters });
      const listing = await getJson(`/containers/json?${params}`, ListingSchema);
      return listing.flatMap((entry) => {
        const labels = entry.Labels ?? {};
        const service = labels[SERVICE_LABEL];
        const name = entry.Names[0]?.replace(/^\//, "");
        // Docker's filter is the first check; the label and a Compose-shaped name (no one-off
        // `run` container) are the second, so another project's container is never read.
        if (labels[PROJECT_LABEL] !== listed || !service || !name) return [];
        if (!new RegExp(`^${escapeRegExp(`${listed}-${service}`)}-[0-9]+$`).test(name)) return [];
        return [{ name, service, state: entry.State, image: entry.Image, created: entry.Created }];
      });
    },

    async inspect(name) {
      const path = containerPath(name, "json");
      const inspected = await getJson(path, InspectSchema);
      const memory = inspected.HostConfig.Memory;
      const { StopTimeout: grace, StopSignal: stopSignal, Env: env } = inspected.Config ?? {};
      const { Running: running, Restarting: restarting } = inspected.State;
      return {
        restarts: inspected.RestartCount,
        oomKilled: inspected.State.OOMKilled === true,
        ...(running !== undefined && restarting !== undefined && { up: running || restarting }),
        ...(inspected.State.StartedAt !== ZERO_TIME && { startedAt: inspected.State.StartedAt }),
        ...(inspected.State.Health && { health: inspected.State.Health.Status }),
        ...(memory > 0 && { memoryLimitMb: toMb(memory) }),
        ...(typeof grace === "number" && grace >= 0 && { stopGraceSeconds: grace }),
        ...(stopSignal && { stopSignal }),
        ...(env?.some((entry) => /^GAMESERVER=./.test(entry)) && { game: true as const }),
      };
    },

    async stats(name) {
      const path = `${containerPath(name, "stats")}?stream=false&one-shot=true`;
      const { memory_stats: memory, networks } = await getJson(path, StatsSchema);
      const interfaces = Object.values(networks ?? {});
      return {
        memoryMb: toMb(usedWithoutCache(memory.usage ?? 0, memory.stats ?? {})),
        ...(interfaces.length > 0 && {
          network: {
            rxBytes: interfaces.reduce((sum, { rx_bytes }) => sum + rx_bytes, 0),
            txBytes: interfaces.reduce((sum, { tx_bytes }) => sum + tx_bytes, 0),
          },
        }),
      };
    },

    logs(name, query, signal) {
      const params = new URLSearchParams({
        // Docker counts a tail in both streams, so both are read to know where it starts.
        stdout: query.stderrOnly && query.tail === undefined ? "0" : "1",
        stderr: "1",
        timestamps: "1",
        follow: query.follow ? "1" : "0",
      });
      if (query.tail !== undefined) params.set("tail", String(askedFor(query.tail)));
      if (query.since !== undefined) params.set("since", String(query.since));
      const read = query.tail === undefined ? logLines : tailLines(query.tail, query.stderrOnly);
      return readStream(`${containerPath(name, "logs")}?${params}`, signal, read);
    },

    events(signal) {
      const filters = JSON.stringify({
        type: ["container"],
        event: [...WATCHED_EVENTS],
        label: [`${PROJECT_LABEL}=${project}`],
      });
      return readStream(`/events?${new URLSearchParams({ filters })}`, signal, containerEvents);
    },
  };
}

/** Memory in use without the page cache, as `docker stats` counts it (cgroup v1 and v2). */
function usedWithoutCache(usage: number, stats: Record<string, number>): number {
  const v1 = stats.total_inactive_file;
  if (v1 !== undefined && v1 < usage) return usage - v1;
  const v2 = stats.inactive_file;
  if (v2 !== undefined && v2 < usage) return usage - v2;
  return usage;
}

/** Bytes in MB, to one decimal. */
export function toMb(bytes: number): number {
  return Math.round((bytes / MB) * 10) / 10;
}

async function readText(body: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
