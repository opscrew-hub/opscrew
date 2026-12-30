import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import * as z from "zod/mini";
import {
  AgentMessageSchema,
  DashboardMessageSchema,
  ERROR_CODES,
  LIMITS,
  PROTOCOL_VERSION,
  parseDashboardMessage,
  protocolJsonSchema,
} from "./protocol";

const SCHEMA_FILE = new URL("../schemas/agent-protocol-v1.json", import.meta.url);

/** The error `parseDashboardMessage` gives for `text`, failing the test when it parses. */
function errorFor(text: string) {
  const result = parseDashboardMessage(text);
  if (result.ok) throw new Error(`expected an error for ${text}`);
  return result.error;
}

describe("the constants", () => {
  it("match ADR 0036", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(LIMITS).toEqual({
      messageBytes: 65536,
      followMinutes: 30,
      follows: 4,
      linesPerSecond: 200,
      tail: 5000,
      outputBytes: 262144,
      outputPartBytes: 32768,
      stderrTailBytes: 16384,
      eventSeconds: 60,
      eventsPerHour: 30,
    });
    expect([...ERROR_CODES]).toEqual([
      "unknown_type",
      "unsupported_version",
      "no_such_service",
      "too_many_follows",
      "bad_request",
      "unavailable",
    ]);
  });
});

describe("AgentMessageSchema", () => {
  it("accepts each of the agent's messages, as the ADR's table", () => {
    const messages = [
      {
        v: 1,
        type: "hello",
        agent: "1.0.0",
        app: "shop",
        environment: "prod",
        opscrew: "0.2.13",
        services: ["shop", "shop-admin"],
      },
      {
        v: 1,
        type: "log",
        id: "r1",
        service: "shop",
        ts: "2026-11-26T10:00:00.123456789Z",
        stream: "stdout",
        line: "listening on 3000",
      },
      { v: 1, type: "dropped", id: "r1", count: 800 },
      { v: 1, type: "end", id: "r1", reason: "gone" },
      {
        v: 1,
        type: "status",
        id: "r2",
        at: "2026-11-26T10:00:00.250Z",
        services: [
          {
            name: "shop",
            state: "running",
            health: "healthy",
            restarts: 0,
            startedAt: "2026-11-26T09:00:00Z",
            memoryMb: 120.5,
            memoryLimitMb: 512,
            image: "ghcr.io/example/shop:abc",
          },
          { name: "shop-admin", state: "missing", restarts: 0, memoryMb: 0, image: "" },
        ],
      },
      {
        v: 1,
        type: "deploy",
        deploy: "123456789",
        step: "release",
        state: "running",
        at: "2026-11-26T10:00:00Z",
      },
      {
        v: 1,
        type: "deploy_telemetry",
        deploy: "123456789",
        outcome: "failed",
        at: "2026-11-26T10:02:00Z",
        steps: [
          { name: "upload", state: "done", durationMs: 4000 },
          { name: "release", state: "skipped", durationMs: 0 },
          { name: "start", state: "failed", durationMs: 61000 },
          { name: "switch", state: "skipped", durationMs: 0 },
        ],
        service: "worker",
        exitCode: 137,
        oomKilled: true,
        outputBytes: 1200,
      },
      {
        v: 1,
        type: "deploy_telemetry",
        deploy: "123456790",
        outcome: "done",
        at: "2026-11-26T10:02:00Z",
        steps: [],
        oomKilled: false,
        outputBytes: 0,
      },
      { v: 1, type: "deploy_output", deploy: "123456789", part: 1, parts: 1, text: "Error: x" },
      {
        v: 1,
        type: "container_event",
        service: "worker",
        kind: "oom",
        at: "2026-11-26T10:05:00.123Z",
        exitCode: 137,
        restarts: 2,
        image: "ghcr.io/example/shop:abc",
        startedAt: "2026-11-26T09:00:00.123456789Z",
        stderrTail: "FATAL: out of memory",
        suppressed: 3,
      },
      {
        v: 1,
        type: "container_event",
        service: "app",
        kind: "restart",
        at: "2026-11-26T10:05:00Z",
        restarts: 0,
        image: "",
        stderrTail: "",
        suppressed: 0,
      },
      { v: 1, type: "error", code: "bad_request", message: "That message is not valid JSON." },
      { v: 1, type: "error", id: "r3", code: "unavailable", message: "Docker didn't answer." },
      { v: 1, type: "pong", id: "r4" },
    ];
    for (const message of messages) expect(AgentMessageSchema.parse(message)).toEqual(message);
  });

  it("refuses a message without v: 1, a bad stream and an unknown error code", () => {
    expect(AgentMessageSchema.safeParse({ type: "pong", id: "a" }).success).toBe(false);
    expect(AgentMessageSchema.safeParse({ v: 2, type: "pong", id: "a" }).success).toBe(false);
    const log = {
      v: 1,
      type: "log",
      id: "a",
      service: "shop",
      ts: "x",
      stream: "stdout",
      line: "",
    };
    expect(AgentMessageSchema.safeParse(log).success).toBe(false);
    expect(
      AgentMessageSchema.safeParse({ ...log, ts: "2026-11-26T10:00:00Z", stream: "stdin" }).success,
    ).toBe(false);
    expect(
      AgentMessageSchema.safeParse({ v: 1, type: "error", code: "oops", message: "m" }).success,
    ).toBe(false);
  });

  it("refuses output over its caps, a part 0, a bad outcome and a negative count", () => {
    const telemetry = {
      v: 1,
      type: "deploy_telemetry",
      deploy: "1",
      outcome: "failed",
      at: "2026-11-26T10:02:00Z",
      steps: [],
      oomKilled: false,
      outputBytes: 262144,
    };
    expect(AgentMessageSchema.safeParse(telemetry).success).toBe(true);
    for (const bad of [
      { ...telemetry, outputBytes: 262145 },
      { ...telemetry, outcome: "running" },
      { ...telemetry, steps: [{ name: "start", state: "running", durationMs: 0 }] },
      { ...telemetry, steps: [{ name: "start", state: "done", durationMs: -1 }] },
    ]) {
      expect(AgentMessageSchema.safeParse(bad).success).toBe(false);
    }
    const output = { v: 1, type: "deploy_output", deploy: "1", part: 1, parts: 1, text: "" };
    expect(AgentMessageSchema.safeParse({ ...output, part: 0 }).success).toBe(false);
    expect(AgentMessageSchema.safeParse({ ...output, text: "x".repeat(32769) }).success).toBe(
      false,
    );
    const event = {
      v: 1,
      type: "container_event",
      service: "app",
      kind: "restart",
      at: "2026-11-26T10:05:00Z",
      restarts: 0,
      image: "",
      stderrTail: "",
      suppressed: 0,
    };
    expect(AgentMessageSchema.safeParse({ ...event, kind: "crash" }).success).toBe(false);
    expect(AgentMessageSchema.safeParse({ ...event, suppressed: -1 }).success).toBe(false);
    expect(AgentMessageSchema.safeParse({ ...event, stderrTail: "x".repeat(16385) }).success).toBe(
      false,
    );
  });

  it("takes a service's scaling fields, and a status without them from an older agent (feature 100)", () => {
    const service = { name: "worker", state: "exited", restarts: 0, memoryMb: 0, image: "" };
    const status = (extra: object) => ({
      v: 1,
      type: "status",
      id: "a",
      services: [{ ...service, ...extra }],
    });
    for (const extra of [{}, { running: 0 }, { running: 2, stoppedByAutoscaling: true }]) {
      expect(AgentMessageSchema.parse(status(extra))).toEqual(status(extra));
    }
    for (const extra of [{ running: -1 }, { running: 0.5 }, { stoppedByAutoscaling: "yes" }]) {
      expect(AgentMessageSchema.safeParse(status(extra)).success).toBe(false);
    }
  });

  it("takes a status without the agent's clock, from an older agent, but no bad one (feature 101)", () => {
    const status = { v: 1, type: "status", id: "a", services: [] };
    expect(AgentMessageSchema.parse(status)).toEqual(status);
    expect(AgentMessageSchema.safeParse({ ...status, at: "yesterday" }).success).toBe(false);
  });

  describe("a status with the network bytes and the server's memory", () => {
    const service = { name: "app", state: "running", restarts: 0, memoryMb: 80, image: "shop:1" };
    const status = { v: 1, type: "status", id: "a", services: [service] };
    const network = { rxBytes: 0, txBytes: 70_000 };
    const host = { memoryMb: 3915.8, memoryAvailableMb: 1204.5 };

    it("takes both, neither from an older agent, and no bad figure", () => {
      for (const message of [
        status,
        { ...status, services: [{ ...service, network }], host },
        { ...status, services: [service, { ...service, network }] },
      ]) {
        expect(AgentMessageSchema.parse(message)).toEqual(message);
      }
      for (const bad of [
        { rxBytes: 1 },
        { rxBytes: -1, txBytes: 0 },
        { rxBytes: 0.5, txBytes: 0 },
      ]) {
        const message = { ...status, services: [{ ...service, network: bad }] };
        expect(AgentMessageSchema.safeParse(message).success).toBe(false);
      }
      for (const bad of [{ memoryMb: 1 }, { memoryMb: 1, memoryAvailableMb: -1 }]) {
        expect(AgentMessageSchema.safeParse({ ...status, host: bad }).success).toBe(false);
      }
    });

    it("is still read by a dashboard that doesn't know them", () => {
      // The status message as the protocol had it before these fields.
      const known = z.object({
        v: z.literal(1),
        type: z.literal("status"),
        id: z.string(),
        services: z.array(
          z.object({
            name: z.string(),
            state: z.string(),
            restarts: z.number(),
            memoryMb: z.number(),
            image: z.string(),
          }),
        ),
      });
      const sent = AgentMessageSchema.parse({
        ...status,
        services: [{ ...service, network }],
        host,
      });
      expect(known.parse(JSON.parse(JSON.stringify(sent)))).toEqual(status);
    });
  });

  it("drops unknown fields", () => {
    expect(AgentMessageSchema.parse({ v: 1, type: "pong", id: "a", extra: true })).toEqual({
      v: 1,
      type: "pong",
      id: "a",
    });
  });
});

describe("DashboardMessageSchema", () => {
  it("accepts each of the dashboard's messages", () => {
    const messages = [
      { v: 1, type: "logs", id: "a", service: "shop", since: "15m", tail: 100, follow: true },
      { v: 1, type: "logs", id: "b", service: "shop" },
      { v: 1, type: "cancel", id: "a" },
      { v: 1, type: "status", id: "c" },
      { v: 1, type: "ping", id: "d" },
    ];
    for (const message of messages) expect(DashboardMessageSchema.parse(message)).toEqual(message);
  });
});

describe("parseDashboardMessage", () => {
  it("returns a valid message", () => {
    expect(parseDashboardMessage('{"v":1,"type":"ping","id":"p1"}')).toEqual({
      ok: true,
      message: { v: 1, type: "ping", id: "p1" },
    });
  });

  it("gives bad_request with no id for text that isn't JSON", () => {
    const error = errorFor("{not json");
    expect(error).toMatchObject({ v: 1, type: "error", code: "bad_request" });
    expect(error.id).toBeUndefined();
    expect(AgentMessageSchema.parse(error)).toEqual(error);
  });

  it("gives bad_request with no id for JSON that isn't an object", () => {
    for (const text of ["[]", "null", '"ping"', "3"]) {
      const error = errorFor(text);
      expect(error.code).toBe("bad_request");
      expect(error.id).toBeUndefined();
    }
  });

  it("gives bad_request with no id for a message without type", () => {
    const error = errorFor('{"v":1,"id":"a"}');
    expect(error.code).toBe("bad_request");
    expect(error.id).toBeUndefined();
  });

  it("gives unsupported_version for v: 2, before the type is looked at", () => {
    expect(errorFor('{"v":2,"type":"ping","id":"a"}')).toMatchObject({
      id: "a",
      code: "unsupported_version",
    });
    expect(errorFor('{"v":2,"type":"reboot","id":"a"}').code).toBe("unsupported_version");
  });

  it("gives unknown_type for an unknown type", () => {
    expect(errorFor('{"v":1,"type":"exec","id":"a"}')).toMatchObject({
      id: "a",
      code: "unknown_type",
    });
    expect(errorFor('{"v":1,"type":"hello"}').code).toBe("unknown_type");
  });

  it("gives bad_request for a missing id", () => {
    expect(errorFor('{"v":1,"type":"ping"}')).toMatchObject({ code: "bad_request" });
    expect(errorFor('{"v":1,"type":"logs","service":"shop"}').code).toBe("bad_request");
  });

  it("gives bad_request for tail 0 and 5001, and accepts 1 and 5000", () => {
    const logs = (tail: number) =>
      JSON.stringify({ v: 1, type: "logs", id: "t", service: "shop", tail });
    expect(errorFor(logs(0))).toMatchObject({ id: "t", code: "bad_request" });
    expect(errorFor(logs(5001))).toMatchObject({ id: "t", code: "bad_request" });
    expect(parseDashboardMessage(logs(1)).ok).toBe(true);
    expect(parseDashboardMessage(logs(5000)).ok).toBe(true);
  });

  it("accepts since as RFC 3339 and as s, m, h and d, and refuses w", () => {
    const logs = (since: string) =>
      JSON.stringify({ v: 1, type: "logs", id: "s", service: "shop", since });
    for (const since of [
      "2026-11-26T10:00:00Z",
      "2026-11-26T10:00:00.5+01:00",
      "30s",
      "15m",
      "2h",
      "3d",
    ]) {
      expect(parseDashboardMessage(logs(since))).toMatchObject({ ok: true, message: { since } });
    }
    for (const since of ["5w", "yesterday", "m15", "2026-11-26"]) {
      expect(errorFor(logs(since))).toMatchObject({ id: "s", code: "bad_request" });
    }
  });

  it("keeps an extra field out of the result", () => {
    const result = parseDashboardMessage('{"v":1,"type":"status","id":"a","command":"rm -rf /"}');
    expect(result).toEqual({ ok: true, message: { v: 1, type: "status", id: "a" } });
  });

  it("gives plain-English messages that repeat none of the input", () => {
    const texts = [
      "{not json",
      '{"v":1}',
      '{"v":2,"type":"ping","id":"a"}',
      '{"v":1,"type":"secret-type","id":"a"}',
      '{"v":1,"type":"logs","id":"a","service":"shop","since":"secret-value"}',
    ];
    for (const text of texts) {
      const { message } = errorFor(text);
      expect(message).toMatch(/^[A-Z].*\.$/);
      expect(message).not.toContain("secret");
    }
  });
});

describe("the JSON Schema file", () => {
  it("is current; run `pnpm --filter @opscrew/server-agent gen:schema` when it isn't", async () => {
    // The committed file is Biome-formatted (the generator runs `biome format`), so compare the
    // parsed content; `pnpm lint` guards the formatting itself.
    const committed = await readFile(SCHEMA_FILE, "utf8");
    expect(committed.endsWith("}\n")).toBe(true);
    expect(JSON.parse(committed)).toEqual(protocolJsonSchema());
  });

  it("describes both directions", () => {
    const schema = protocolJsonSchema() as {
      $defs: { AgentMessage: { oneOf: unknown[] }; DashboardMessage: { oneOf: unknown[] } };
    };
    expect(Object.keys(schema.$defs)).toEqual(["AgentMessage", "DashboardMessage"]);
    expect(schema.$defs.AgentMessage.oneOf).toHaveLength(11);
    expect(schema.$defs.DashboardMessage.oneOf).toHaveLength(4);
  });
});
