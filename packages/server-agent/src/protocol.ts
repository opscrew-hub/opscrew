/**
 * The protocol between OpsCrew's agent and the dashboard, version 1 (ADR 0036): one JSON object per
 * WebSocket text message, each with `v` and `type`. The schemas follow the ADR's tables field for
 * field; unknown fields are accepted and dropped.
 */
import * as z from "zod/mini";

/** The protocol's major version, sent as `v` on every message. */
export const PROTOCOL_VERSION = 1;

/** The protocol's limits (ADR 0036, decision 6). */
export const LIMITS = {
  /** Each message, in bytes. */
  messageBytes: 65536,
  /** A follow stops after this long. */
  followMinutes: 30,
  /** Follows running at once. */
  follows: 4,
  /** Log lines a second per stream, beyond which the agent sends `dropped` counts. */
  linesPerSecond: 200,
  /** The largest `tail` a `logs` request may ask for. */
  tail: 5000,
  /** A failed deploy's output the agent sends, masked, in bytes: its tail. */
  outputBytes: 262144,
  /** Each `deploy_output` part's `text`, in bytes. */
  outputPartBytes: 32768,
  /** A `container_event`'s `stderrTail`, in bytes. */
  stderrTailBytes: 16384,
  /** At most one `container_event` per service in this many seconds. */
  eventSeconds: 60,
  /** At most this many `container_event` messages an hour, per agent. */
  eventsPerHour: 30,
} as const;

/** The codes an `error` message carries. */
export const ERROR_CODES = [
  "unknown_type",
  "unsupported_version",
  "no_such_service",
  "too_many_follows",
  "bad_request",
  "unavailable",
] as const;

/** One of {@link ERROR_CODES}. */
export type ErrorCode = (typeof ERROR_CODES)[number];

const v = z.literal(PROTOCOL_VERSION);
const id = z.string().check(z.minLength(1));
const rfc3339 = z.iso.datetime({ offset: true });
const count = z.number().check(z.int(), z.nonnegative());

// --- From the agent ---

const HelloSchema = z.object({
  v,
  type: z.literal("hello"),
  agent: z.string(),
  app: z.string(),
  environment: z.string(),
  opscrew: z.string(),
  services: z.array(z.string()),
});

const LogSchema = z.object({
  v,
  type: z.literal("log"),
  id,
  service: z.string(),
  ts: rfc3339,
  stream: z.enum(["stdout", "stderr"]),
  line: z.string(),
});

const DroppedSchema = z.object({
  v,
  type: z.literal("dropped"),
  id,
  count: z.number().check(z.int(), z.positive()),
});

const EndSchema = z.object({
  v,
  type: z.literal("end"),
  id,
  reason: z.enum(["done", "cancelled", "limit", "gone"]),
});

const ServiceStatusSchema = z.object({
  name: z.string(),
  state: z.string(),
  health: z.optional(z.string()),
  restarts: z.number().check(z.int(), z.nonnegative()),
  startedAt: z.optional(rfc3339),
  memoryMb: z.number().check(z.nonnegative()),
  memoryLimitMb: z.optional(z.number().check(z.nonnegative())),
  image: z.string(),
  /**
   * What the container received and sent over all its network interfaces since it started. Absent
   * means unknown, never zero: a container on the server's own network or a stopped one has no
   * figure, and older agents send none.
   */
  network: z.optional(z.object({ rxBytes: count, txBytes: count })),
  /**
   * How many of the service's containers run on this server, only for an app that scales (feature
   * 100). Its copies on other servers are unknown to the agent and never counted.
   */
  running: z.optional(count),
  /**
   * Whether autoscaling keeps this worker stopped on this server, so its stop is no failure. With
   * `running` above 0 it is finishing its last job, or has just been started again. Only for a worker
   * that scales, and absent while the agent can't tell. It says nothing of other servers.
   */
  stoppedByAutoscaling: z.optional(z.boolean()),
});

const StatusReplySchema = z.object({
  v,
  type: z.literal("status"),
  id,
  /** The agent's clock when it sends the message; agents before feature 101 leave it out. */
  at: z.optional(rfc3339),
  services: z.array(ServiceStatusSchema),
  /** The memory of the server the agent runs on, all of it; older agents leave it out. */
  host: z.optional(
    z.object({
      memoryMb: z.number().check(z.nonnegative()),
      /** What programs can still take, the page cache the kernel would give up included. */
      memoryAvailableMb: z.number().check(z.nonnegative()),
    }),
  ),
});

const DeploySchema = z.object({
  v,
  type: z.literal("deploy"),
  deploy: z.string(),
  step: z.string(),
  state: z.enum(["running", "done", "failed"]),
  at: rfc3339,
});

const DeployTelemetrySchema = z.object({
  v,
  type: z.literal("deploy_telemetry"),
  deploy: z.string(),
  outcome: z.enum(["done", "failed"]),
  at: rfc3339,
  steps: z.array(
    z.object({
      name: z.string(),
      state: z.enum(["done", "failed", "skipped"]),
      durationMs: count,
    }),
  ),
  service: z.optional(z.string()),
  exitCode: z.optional(z.number().check(z.int())),
  oomKilled: z.boolean(),
  outputBytes: z.number().check(z.int(), z.nonnegative(), z.lte(LIMITS.outputBytes)),
});

const DeployOutputSchema = z.object({
  v,
  type: z.literal("deploy_output"),
  deploy: z.string(),
  part: z.number().check(z.int(), z.gte(1)),
  parts: z.number().check(z.int(), z.gte(1)),
  text: z.string().check(z.maxLength(LIMITS.outputPartBytes)),
});

const ContainerEventSchema = z.object({
  v,
  type: z.literal("container_event"),
  service: z.string(),
  kind: z.enum(["restart", "oom"]),
  at: rfc3339,
  exitCode: z.optional(z.number().check(z.int())),
  restarts: count,
  image: z.string(),
  startedAt: z.optional(rfc3339),
  stderrTail: z.string().check(z.maxLength(LIMITS.stderrTailBytes)),
  /** The service's events held back beside this one: `1 + suppressed`, added up, counts the deaths. */
  suppressed: count,
});

const ErrorSchema = z.object({
  v,
  type: z.literal("error"),
  id: z.optional(id),
  code: z.enum(ERROR_CODES),
  message: z.string(),
});

const PongSchema = z.object({ v, type: z.literal("pong"), id });

/** Every message the agent sends. */
export const AgentMessageSchema = z.discriminatedUnion("type", [
  HelloSchema,
  LogSchema,
  DroppedSchema,
  EndSchema,
  StatusReplySchema,
  DeploySchema,
  DeployTelemetrySchema,
  DeployOutputSchema,
  ContainerEventSchema,
  ErrorSchema,
  PongSchema,
]);

/** A message the agent sends. */
export type AgentMessage = z.infer<typeof AgentMessageSchema>;

/** The agent's `error` message. */
export type ErrorMessage = z.infer<typeof ErrorSchema>;

// --- From the dashboard ---

/** RFC 3339, or a duration: a number then `s`, `m`, `h` or `d`. */
const since = z.union([rfc3339, z.string().check(z.regex(/^\d+[smhd]$/))]);

const LogsSchema = z.object({
  v,
  type: z.literal("logs"),
  id,
  service: z.string(),
  since: z.optional(since),
  tail: z.optional(z.number().check(z.int(), z.gte(1), z.lte(LIMITS.tail))),
  follow: z.optional(z.boolean()),
});

const CancelSchema = z.object({ v, type: z.literal("cancel"), id });

const StatusRequestSchema = z.object({ v, type: z.literal("status"), id });

const PingSchema = z.object({ v, type: z.literal("ping"), id });

/** Every message the dashboard sends. */
export const DashboardMessageSchema = z.discriminatedUnion("type", [
  LogsSchema,
  CancelSchema,
  StatusRequestSchema,
  PingSchema,
]);

/** A message the dashboard sends. */
export type DashboardMessage = z.infer<typeof DashboardMessageSchema>;

const DASHBOARD_TYPES: ReadonlySet<string> = new Set(
  DashboardMessageSchema.def.options.flatMap((o) => o.shape.type.def.values),
);

/** The outcome of {@link parseDashboardMessage}. */
export type ParsedDashboardMessage =
  | { ok: true; message: DashboardMessage }
  | { ok: false; error: ErrorMessage };

/**
 * Parses one text message from the dashboard, following the contract's checks in order: not JSON
 * or no `type`, a higher `v`, an unknown `type`, then the message's schema. Returns the message,
 * or the `error` to send back. An error never repeats what the dashboard sent, other than its `id`.
 */
export function parseDashboardMessage(text: string): ParsedDashboardMessage {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return refuse(
      "bad_request",
      "That message is not valid JSON; send one JSON object per message.",
    );
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return refuse(
      "bad_request",
      "That message is not a JSON object; send one object with v and type.",
    );
  }
  const fields = raw as Record<string, unknown>;
  if (typeof fields.type !== "string") {
    return refuse("bad_request", "That message has no type; give each message a type.");
  }
  const requestId = typeof fields.id === "string" && fields.id !== "" ? fields.id : undefined;
  if (typeof fields.v === "number" && fields.v > PROTOCOL_VERSION) {
    return refuse(
      "unsupported_version",
      `This agent speaks version ${PROTOCOL_VERSION} of the protocol; send v: ${PROTOCOL_VERSION}.`,
      requestId,
    );
  }
  if (!DASHBOARD_TYPES.has(fields.type)) {
    return refuse(
      "unknown_type",
      "This agent doesn't know that message type; send logs, cancel, status or ping.",
      requestId,
    );
  }
  const parsed = DashboardMessageSchema.safeParse(raw);
  if (!parsed.success) {
    const where = parsed.error.issues[0]?.path.join(".") || "the message";
    return refuse(
      "bad_request",
      `That message has a missing or invalid field (${where}); check it against version ${PROTOCOL_VERSION} of the protocol.`,
      requestId,
    );
  }
  return { ok: true, message: parsed.data };
}

function refuse(code: ErrorCode, message: string, requestId?: string): ParsedDashboardMessage {
  const error: ErrorMessage = { v: PROTOCOL_VERSION, type: "error", code, message };
  if (requestId !== undefined) error.id = requestId;
  return { ok: false, error };
}

/**
 * The protocol as a JSON Schema (draft 2020-12), for the dashboard: `AgentMessage` and
 * `DashboardMessage` under `$defs`. Written to `schemas/agent-protocol-v1.json` by `gen:schema`.
 * Objects don't forbid extra fields, since a field may be added within the same `v`.
 */
export function protocolJsonSchema(): object {
  const definition = (schema: z.ZodMiniType) => {
    const { $schema: _, ...rest } = z.toJSONSchema(schema, { io: "input" });
    return rest;
  };
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "OpsCrew's agent protocol, version 1",
    description:
      "One JSON object per WebSocket text message between OpsCrew's agent and the dashboard (ADR 0036). Generated from @opscrew/server-agent; do not edit.",
    $defs: {
      AgentMessage: definition(AgentMessageSchema),
      DashboardMessage: definition(DashboardMessageSchema),
    },
    anyOf: [{ $ref: "#/$defs/AgentMessage" }, { $ref: "#/$defs/DashboardMessage" }],
  };
}
