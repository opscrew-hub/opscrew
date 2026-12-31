import { canonicalJson, OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { LogLineJoiner } from "./log-parts";

/** One line of a container's or Swarm service's log (`containerLogs` / `serviceLogs`). */
export interface ContainerLogLine {
  stream: "stdout" | "stderr";
  /** Docker's timestamp of the line (RFC 3339, nanoseconds); {@link sinceAfter} reads past it. */
  time: string;
  line: string;
  /** How many log entries Docker kept the line in, when more than one. */
  parts?: number;
}

/** Result of {@link PortainerClient.serviceLogs}: lines read and any partial-stream warning. */
export interface ServiceLogResult {
  lines: ContainerLogLine[];
  /**
   * Redacted warning when Swarm reported an incomplete log stream (for example, an unavailable
   * node); the lines from reachable nodes are still returned in {@link lines}.
   */
  warning?: string;
}

/** A container's CPU and memory from one stats sample (`PortainerClient.containerStats`). */
export interface ContainerFigures {
  /** Of one CPU: 100 is one CPU fully busy. */
  cpuPercent: number;
  /** Used memory without the page cache Docker can reclaim. */
  memoryUsedBytes: number;
}

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
const INCOMPLETE_STREAM = /incomplete log stream\b/i;
const INCOMPLETE_REASONS = /for the following reasons:\s*(.+)$/i;

/**
 * Extracts a redacted "Some lines are missing: …" sentence from a Docker Swarm incomplete log
 * stream warning; returns `undefined` for any other Docker error text.
 */
export function incompleteLogWarning(
  text: string,
  redact: (input: string) => string,
): string | undefined {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!INCOMPLETE_STREAM.test(cleaned)) return undefined;
  const reasonMatch = INCOMPLETE_REASONS.exec(cleaned);
  const rawReason = reasonMatch?.[1]?.trim();
  const safeReason =
    rawReason === undefined || rawReason === ""
      ? ""
      : redact(rawReason).replace(/\.+$/, "").slice(0, 300);
  return safeReason === ""
    ? "Some lines are missing: Docker reported an incomplete log stream."
    : `Some lines are missing: ${safeReason}.`;
}

/**
 * Demultiplexes Docker's `…/logs?timestamps=1` answer, sorted by time. A container/task without a
 * TTY answers in Docker's framing: 8-byte headers (stream in byte 0, big-endian size in bytes
 * 4–7) before each chunk, and a line may span frames ({@link LogLineJoiner} joins its entries).
 * A TTY answers a raw stream (CRLF) as stdout.
 * When `kind === "service"`, a type-3 frame reporting an incomplete log stream (e.g. a down node)
 * becomes a redacted `warning` while keeping all lines already parsed; any other type-3 frame
 * throws redacted with `redact`.
 */
function parseLogStream(
  body: Uint8Array,
  redact: (text: string) => string,
  kind: "container" | "service",
): ServiceLogResult {
  const out: ContainerLogLine[] = [];
  if (body.length === 0) return { lines: out };
  const joiner = new LogLineJoiner();
  if ((body[0] ?? 0) > 3) {
    const rest = splitLines(Buffer.from(body), "stdout", joiner, out);
    if (rest.length > 0) out.push(...timed(joiner.push("stdout", rest.toString("utf8"))));
    out.push(...joiner.end("stdout"));
    return { lines: out };
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const pending: Record<ContainerLogLine["stream"], Buffer> = {
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
  };
  let warning: string | undefined;
  let offset = 0;
  while (offset < body.length) {
    const end = offset + 8 <= body.length ? offset + 8 + view.getUint32(offset + 4) : Infinity;
    if (end > body.length) {
      throw new OpsCrewError("PROVIDER_ERROR", "Portainer's log answer ended inside a frame.", {
        hint: "Try again; if it keeps failing, please report it to OpsCrew.",
      });
    }
    const type = body[offset];
    const payload = Buffer.from(body.subarray(offset + 8, end));
    offset = end;
    if (type === 1 || type === 2) {
      const stream = type === 1 ? "stdout" : "stderr";
      pending[stream] = splitLines(Buffer.concat([pending[stream], payload]), stream, joiner, out);
    } else if (type === 3) {
      const detail = payload.toString("utf8").trim();
      const partial = kind === "service" ? incompleteLogWarning(detail, redact) : undefined;
      if (partial !== undefined) {
        warning ??= partial;
        continue;
      }
      const subject = kind === "service" ? "the Swarm service's logs" : "the container's logs";
      const target = kind === "service" ? "service" : "container";
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Docker could not read ${subject}: ${redact(detail).slice(0, 400)}.`,
        { hint: `Check the ${target} in Portainer, then try again.` },
      );
    }
  }
  for (const stream of ["stdout", "stderr"] as const) {
    const rest = pending[stream];
    if (rest.length > 0) out.push(...timed(joiner.push(stream, rest.toString("utf8"))));
    out.push(...joiner.end(stream));
  }
  // Oldest first, so polling after the last line's time repeats none. Docker's timestamps are
  // fixed-width UTC, so text order is time order; the sort is stable for equal times.
  out.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  return { lines: out, ...(warning === undefined ? {} : { warning }) };
}

/**
 * The lines of a container `…/logs?timestamps=1` answer, sorted by time. Docker's own error is
 * thrown redacted with `redact`; the lines are not.
 */
export function logLines(body: Uint8Array, redact: (text: string) => string): ContainerLogLine[] {
  return parseLogStream(body, redact, "container").lines;
}

/**
 * The lines of a Swarm service `…/services/{id}/logs?timestamps=1` answer, sorted by time.
 * An incomplete log stream frame (e.g. an unavailable node) keeps the lines already received and
 * returns a redacted `warning`; any other error frame throws redacted with `redact`.
 */
export function serviceLogLines(
  body: Uint8Array,
  redact: (text: string) => string,
): ServiceLogResult {
  return parseLogStream(body, redact, "service");
}

/** What a command run without a TTY wrote to stdout: Docker's frames without their headers. */
export function execOutput(body: Uint8Array): string {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset + 8 <= body.length; ) {
    const end = Math.min(offset + 8 + view.getUint32(offset + 4), body.length);
    if (body[offset] === 1) parts.push(body.subarray(offset + 8, end));
    offset = end;
  }
  return Buffer.concat(parts).toString("utf8");
}

/** Appends each complete line of `data` to `out`; returns what follows the last newline. */
function splitLines(
  data: Buffer,
  stream: ContainerLogLine["stream"],
  joiner: LogLineJoiner,
  out: ContainerLogLine[],
) {
  let start = 0;
  for (let index = data.indexOf(10); index !== -1; index = data.indexOf(10, start)) {
    out.push(...timed(joiner.push(stream, data.subarray(start, index).toString("utf8"))));
    start = index + 1;
  }
  return data.subarray(start);
}

/** `lines`, or the error of a line that had no timestamp. */
function timed(lines: ContainerLogLine[] | undefined): ContainerLogLine[] {
  if (lines === undefined) {
    throw new OpsCrewError("PROVIDER_ERROR", "Portainer returned a log line without a timestamp.", {
      hint: "OpsCrew supports Portainer 2.45 or newer; if yours is, please report this to OpsCrew.",
    });
  }
  return lines;
}

/**
 * The `since` value that asks for the lines after one with timestamp `time`:
 * `<seconds>.<nanoseconds>`, one nanosecond later (whole milliseconds would repeat the line).
 */
export function sinceAfter(time: string): string {
  const match = TIMESTAMP.exec(time);
  const ms = match === null ? Number.NaN : Date.parse(`${match[1]}${match[3]}`);
  if (match === null || Number.isNaN(ms)) {
    throw new OpsCrewError("INTERNAL", `"${time}" is not a Docker log timestamp.`);
  }
  let seconds = ms / 1000;
  let nanos = Number((match[2] ?? "").padEnd(9, "0")) + 1;
  if (nanos === 1_000_000_000) {
    seconds += 1;
    nanos = 0;
  }
  return `${seconds}.${String(nanos).padStart(9, "0")}`;
}

const cpuSchema = z.object({
  cpu_usage: z
    .object({
      total_usage: z.number().optional(),
      percpu_usage: z.array(z.number()).nullable().optional(),
    })
    .optional(),
  system_cpu_usage: z.number().optional(),
  online_cpus: z.number().optional(),
});

/** Docker's `…/stats?stream=false` answer, reduced to what the figures need. */
export const dockerStatsSchema = z.object({
  cpu_stats: cpuSchema,
  precpu_stats: cpuSchema,
  memory_stats: z.object({
    usage: z.number().optional(),
    stats: z.record(z.string(), z.number()).optional(),
  }),
});

/**
 * CPU % = (CPU delta / system delta) × online CPUs × 100. Memory is usage without `cache` on
 * cgroup v1 (where Docker reports it), else without `inactive_file` (cgroup v2), as `docker stats`
 * shows it. The limit is `containerInspect`'s (`HostConfig.Memory`), not this sample's.
 */
export function containerFigures(stats: z.output<typeof dockerStatsSchema>): ContainerFigures {
  const now = stats.cpu_stats;
  const before = stats.precpu_stats;
  const cpuDelta = (now.cpu_usage?.total_usage ?? 0) - (before.cpu_usage?.total_usage ?? 0);
  const systemDelta = (now.system_cpu_usage ?? 0) - (before.system_cpu_usage ?? 0);
  const cpus = now.online_cpus || now.cpu_usage?.percpu_usage?.length || 0;
  const cpuPercent = cpuDelta > 0 && systemDelta > 0 ? (cpuDelta / systemDelta) * cpus * 100 : 0;

  const memory = stats.memory_stats;
  const usage = memory.usage ?? 0;
  const reclaimable = memory.stats?.cache ?? memory.stats?.inactive_file ?? 0;
  return { cpuPercent, memoryUsedBytes: reclaimable < usage ? usage - reclaimable : usage };
}

/** One task of a Swarm stack's service: a container Swarm made for it, on any node. */
export interface StackTask {
  id: string;
  /** Swarm's `Status.State`: `running` only once its health check passed, `complete`, `failed`, … */
  state: string;
  /** The command's exit code, once it ended. */
  exitCode?: number;
  /** What Docker says of a task that didn't start or failed, redacted. */
  error?: string;
  /** Whether it was made from the service's settings as they are now, not from earlier ones. */
  current: boolean;
}

/** How one service of a Swarm stack is doing (`PortainerClient.swarmStackState`). */
export interface StackServiceState {
  /** `<stack>_<service>`. */
  name: string;
  /** The tasks it should have. */
  replicas: number;
  /** Swarm's `UpdateStatus.State`; absent before its first update. */
  update?: string;
  /** Its `OPSCREW_RELEASE`: `run` while it holds the release command, `skip` at rest. */
  release?: string;
  /** The names of the values asked for that one of its variables holds now. */
  holds: string[];
  tasks: StackTask[];
}

const containerSpecSchema = z.looseObject({ Env: z.array(z.string()).nullish() });

/** One service of Docker's `GET /services`, reduced to what {@link stackServices} needs. */
export const stackServiceSchema = z.object({
  ID: z.string().min(1),
  Spec: z.object({
    Name: z.string().min(1),
    TaskTemplate: z.object({ ContainerSpec: containerSpecSchema.optional() }),
    Mode: z
      .object({ Replicated: z.object({ Replicas: z.int().nonnegative().nullish() }).nullish() })
      .nullish(),
  }),
  UpdateStatus: z.object({ State: z.string().optional() }).nullish(),
});

/** One task of Docker's `GET /tasks`, reduced to what {@link stackServices} needs. */
export const stackTaskSchema = z.object({
  ID: z.string().min(1),
  ServiceID: z.string().min(1),
  Spec: z.object({ ContainerSpec: containerSpecSchema.optional() }),
  Status: z.object({
    State: z.string().min(1),
    Err: z.string().optional(),
    ContainerStatus: z.object({ ExitCode: z.int().nullish() }).nullish(),
  }),
});

/**
 * The state of each of `services` and its `tasks`. A task's settings are compared with its
 * service's here, and of `values` only the names of those a service holds are kept: none of the
 * settings themselves go further.
 */
export function stackServices(
  services: readonly z.output<typeof stackServiceSchema>[],
  tasks: readonly z.output<typeof stackTaskSchema>[],
  values: Readonly<Record<string, string>>,
  redact: (text: string) => string,
): StackServiceState[] {
  const named = Object.entries(values).filter(([, value]) => value !== "");
  return services.map(({ ID, Spec, UpdateStatus }) => {
    const settings = Spec.TaskTemplate.ContainerSpec;
    const now = canonicalJson(settings ?? null);
    const env = (settings?.Env ?? []).map((entry): [string, string] => {
      const at = entry.indexOf("=");
      return at < 0 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 1)];
    });
    const release = env.find(([name]) => name === "OPSCREW_RELEASE")?.[1];
    return {
      name: Spec.Name,
      replicas: Spec.Mode?.Replicated?.Replicas ?? 1,
      ...(UpdateStatus?.State ? { update: UpdateStatus.State } : {}),
      ...(release ? { release } : {}),
      holds: named
        .filter(([, value]) => env.some(([, held]) => held.includes(value)))
        .map(([name]) => name),
      tasks: tasks
        .filter((task) => task.ServiceID === ID)
        .map(({ ID: id, Spec: made, Status }) => ({
          id,
          state: Status.State,
          ...(typeof Status.ContainerStatus?.ExitCode === "number"
            ? { exitCode: Status.ContainerStatus.ExitCode }
            : {}),
          ...(Status.Err ? { error: redact(Status.Err) } : {}),
          current: canonicalJson(made.ContainerSpec ?? null) === now,
        })),
    };
  });
}
