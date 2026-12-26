import { describe, expect, it, vi } from "vitest";
import { RCON_LIMITS } from "../game-rcon/adapter";
import type { ControlAuditEntry } from "./audit";
import {
  type ControlBounds,
  type ControlPorts,
  type ControlRconPort,
  type ControlReply,
  createControlDispatcher,
  GAME_CHECK_LIMIT_MS,
  RCON_RUN_LIMIT_MS,
  type RconState,
} from "./dispatch";
import { type ControlHandler, GAME_CONTROL_HANDLERS } from "./handlers";

// The moderation handlers are the dialects'; the tests name their own.
const HANDLERS: Readonly<Record<string, ControlHandler>> = {
  ...GAME_CONTROL_HANDLERS,
  "players.list": { params: {} },
  "players.kick": {
    params: {
      playerId: { type: "integer", min: 0, max: 2147483647 },
      playerName: { type: "string", pattern: "^[^\\p{Cc}]+$", maxLength: 64 },
    },
  },
};

const BOUNDS: ControlBounds = {
  allowedActions: ["status", "restart", "console-stream"],
  controls: [
    { id: "gamesrv.restart-now", version: 1, handler: "restart" },
    {
      id: "gamesrv.logs",
      version: 2,
      handler: "console-stream",
      params: { tail: { type: "integer", min: 10, max: 50 } },
    },
    {
      id: "test.echo",
      version: 1,
      handler: "test.ping",
      params: {
        count: { type: "integer", min: 1, max: 5 },
        loud: { type: "boolean" },
        note: { type: "string", pattern: "^[a-z]+$", maxLength: 8 },
      },
    },
    { id: "gamesrv.stop-now", version: 1, handler: "stop" },
    { id: "future.thing", version: 1, handler: "future.thing" },
    { id: "players.list", version: 1, handler: "players.list" },
    { id: "players.kick", version: 3, handler: "players.kick" },
  ],
};

const ANSWER_TEXT = "the game's raw answer text";

interface Fake {
  ports: ControlPorts;
  rcon: ControlRconPort;
  audits: ControlAuditEntry[];
  /** Everything that reached a port that acts or sends: actions and RCON commands. */
  sent: string[];
}

function fake(
  options: {
    rate?: boolean;
    hostBusy?: boolean;
    state?: RconState;
    running?: boolean;
    supports?: readonly string[];
    rconPort?: boolean;
  } = {},
): Fake {
  const audits: ControlAuditEntry[] = [];
  const sent: string[] = [];
  const rcon: ControlRconPort = {
    state: vi.fn(() => options.state ?? "ready"),
    supports: (handler) => (options.supports ?? ["players.list", "players.kick"]).includes(handler),
    gameRunning: vi.fn(async () => options.running ?? true),
    run: vi.fn(async (handler: string) => {
      sent.push(`rcon:${handler}`);
      return {
        ok: true,
        receipt: "answered" as const,
        answer: ANSWER_TEXT,
        answerLength: ANSWER_TEXT.length,
        players: [{ playerId: 1, name: "[redacted]" }],
      };
    }),
  };
  const ports: ControlPorts = {
    withinRateLimit: vi.fn(() => options.rate ?? true),
    hostBusy: vi.fn(() => options.hostBusy ?? false),
    runAction: vi.fn(async (action: string, args) => {
      sent.push(`action:${action}`);
      return { ok: true, requestId: "ignored", status: 204, echoed: args };
    }),
    ...(options.rconPort === false ? {} : { rcon }),
    audit: (entry) => audits.push(entry),
  };
  return { ports, rcon, audits, sent };
}

function request(controlId: unknown, controlVersion: unknown, args?: unknown) {
  return { requestId: "req-1", controlId, controlVersion, args };
}

function refusal(reply: ControlReply): string | undefined {
  return reply.ok ? undefined : (reply.code as string);
}

describe("the checks of D4, in order, each sending nothing", () => {
  // Each case breaks its own check and every later one, so only the order picks its code.
  const cases: {
    code: string;
    setup: Parameters<typeof fake>[0];
    request: ReturnType<typeof request>;
  }[] = [
    {
      code: "rate-limited",
      setup: { rate: false, hostBusy: true, state: "off", running: false },
      request: request("no.such", 9, { bad: 1 }),
    },
    {
      code: "busy",
      setup: { hostBusy: true, state: "off", running: false },
      request: request("no.such", 9, { bad: 1 }),
    },
    {
      code: "not-granted",
      setup: { state: "off", running: false },
      request: request("no.such", 9, { bad: 1 }),
    },
    {
      code: "stale-version",
      setup: { state: "off", running: false },
      request: request("players.kick", 2, { bad: 1 }),
    },
    {
      code: "no-handler",
      setup: { state: "off", running: false },
      request: request("future.thing", 1, { bad: 1 }),
    },
    {
      code: "invalid-args",
      setup: { state: "off", running: false },
      request: request("players.kick", 3, { playerId: -1, playerName: "x" }),
    },
    {
      code: "restart-needed",
      setup: { state: "restart-needed", running: false },
      request: request("players.list", 1),
    },
    {
      code: "rcon-refused",
      setup: { state: "refused", running: false },
      request: request("players.list", 1),
    },
    {
      code: "rcon-off",
      setup: { state: "off", running: false },
      request: request("players.list", 1),
    },
    {
      code: "game-stopped",
      setup: { state: "ready", running: false },
      request: request("players.list", 1),
    },
  ];
  for (const { code, setup, request: req } of cases) {
    it(code, async () => {
      const f = fake(setup);
      const reply = await createControlDispatcher(BOUNDS, f.ports, HANDLERS)(req);
      expect(reply.ok).toBe(false);
      expect(refusal(reply)).toBe(code);
      expect(reply.requestId).toBe("req-1");
      expect(String(reply.error)).toMatch(/\.$/);
      expect(f.sent).toEqual([]);
      expect(f.rcon.run).not.toHaveBeenCalled();
      expect(f.ports.runAction).not.toHaveBeenCalled();
    });
  }

  it("audits each refusal but the rate limit, which the host audits once a window", async () => {
    const limited = fake({ rate: false });
    await createControlDispatcher(BOUNDS, limited.ports, HANDLERS)(request("players.list", 1));
    expect(limited.audits).toEqual([]);

    const stale = fake();
    await createControlDispatcher(BOUNDS, stale.ports, HANDLERS)(request("players.kick", 1));
    expect(stale.audits).toEqual([
      {
        requestId: "req-1",
        action: "control",
        controlId: "players.kick",
        controlVersion: 1,
        outcome: "refused",
        code: "stale-version",
      },
    ]);
  });

  it("names a control id in the audit only when it has the id's shape", async () => {
    const f = fake();
    const dispatch = createControlDispatcher(BOUNDS, f.ports, HANDLERS);
    await dispatch(request("x".repeat(500), "1"));
    await dispatch(request("no.such", 1));
    expect(f.audits.map((entry) => entry.controlId)).toEqual([undefined, "no.such"]);
    expect(f.audits.map((entry) => entry.controlVersion)).toEqual([undefined, 1]);
  });

  it("refuses with not-granted when the bounds list no controls", async () => {
    const f = fake();
    const reply = await createControlDispatcher(
      { allowedActions: ["restart"] },
      f.ports,
    )(request("gamesrv.restart-now", 1));
    expect(refusal(reply)).toBe("not-granted");
  });

  it("refuses with no-handler an action the bounds don't allow", async () => {
    const f = fake();
    const reply = await createControlDispatcher(
      BOUNDS,
      f.ports,
      HANDLERS,
    )(request("gamesrv.stop-now", 1));
    expect(refusal(reply)).toBe("no-handler");
    expect(f.sent).toEqual([]);
  });

  it("refuses with no-handler an RCON handler without RCON or the dialect's support", async () => {
    const noRcon = fake({ rconPort: false });
    expect(
      refusal(
        await createControlDispatcher(BOUNDS, noRcon.ports, HANDLERS)(request("players.list", 1)),
      ),
    ).toBe("no-handler");
    const unsupported = fake({ supports: ["players.kick"] });
    expect(
      refusal(
        await createControlDispatcher(
          BOUNDS,
          unsupported.ports,
          HANDLERS,
        )(request("players.list", 1)),
      ),
    ).toBe("no-handler");
    expect([...noRcon.sent, ...unsupported.sent]).toEqual([]);
  });

  const invalid: [string, unknown][] = [
    ["an unknown key", { count: 1, loud: true, note: "ab", extra: 1 }],
    ["a missing key", { count: 1, loud: true }],
    ["a wrong type", { count: "1", loud: true, note: "ab" }],
    ["out of limits", { count: 6, loud: true, note: "ab" }],
    ["against the pattern", { count: 1, loud: true, note: "AB" }],
    ["over maxLength", { count: 1, loud: true, note: "abcdefghi" }],
  ];
  for (const [name, args] of invalid) {
    it(`refuses with invalid-args ${name}`, async () => {
      const f = fake();
      const reply = await createControlDispatcher(
        BOUNDS,
        f.ports,
        HANDLERS,
      )(request("test.echo", 1, args));
      expect(refusal(reply)).toBe("invalid-args");
      expect(f.sent).toEqual([]);
    });
  }

  it("refuses an action handler's argument outside the plan's narrowed limits", async () => {
    const f = fake();
    const reply = await createControlDispatcher(
      BOUNDS,
      f.ports,
      HANDLERS,
    )(request("gamesrv.logs", 2, { tail: 100 }));
    expect(refusal(reply)).toBe("invalid-args");
    expect(f.sent).toEqual([]);
  });

  it("tests a string against the whole-value pattern, never the bare one", async () => {
    const f = fake();
    const bounds: ControlBounds = {
      allowedActions: [],
      controls: [
        {
          id: "test.alt",
          version: 1,
          handler: "test.ping",
          params: { note: { type: "string", pattern: "^a|b$", maxLength: 32 } },
        },
      ],
    };
    const dispatch = createControlDispatcher(bounds, f.ports);
    expect(refusal(await dispatch(request("test.alt", 1, { note: "a-free-text" })))).toBe(
      "invalid-args",
    );
    expect((await dispatch(request("test.alt", 1, { note: "a" }))).ok).toBe(true);
  });
});

describe("bounds whose parameters can't be checked", () => {
  it("audits a pattern that doesn't compile, runs nothing and frees the slot", async () => {
    const f = fake();
    const broken: ControlBounds = {
      allowedActions: ["status"],
      controls: [
        {
          id: "test.echo",
          version: 1,
          handler: "test.ping",
          params: { note: { type: "string", pattern: "^[a-z$", maxLength: 8 } },
        },
        { id: "gamesrv.status", version: 1, handler: "status" },
      ],
    };
    const dispatch = createControlDispatcher(broken, f.ports, HANDLERS);
    const reply = await dispatch(request("test.echo", 1, { note: "hidden" }));
    expect(reply).toMatchObject({ ok: false, requestId: "req-1", code: "failed" });
    expect(reply.error).toContain("nothing ran");
    expect(f.audits).toEqual([
      {
        requestId: "req-1",
        action: "control",
        controlId: "test.echo",
        controlVersion: 1,
        handler: "test.ping",
        outcome: "refused",
        code: "failed",
      },
    ]);
    expect(JSON.stringify([reply, f.audits])).not.toContain("hidden");
    expect(f.sent).toEqual([]);
    expect((await dispatch(request("gamesrv.status", 1))).ok).toBe(true);
  });
});

describe("running a control", () => {
  it("calls the action port with the control's arguments and adds its id and version", async () => {
    const f = fake();
    const reply = await createControlDispatcher(
      BOUNDS,
      f.ports,
      HANDLERS,
    )(request("gamesrv.logs", 2, { tail: 20 }));
    expect(f.ports.runAction).toHaveBeenCalledTimes(1);
    expect(f.ports.runAction).toHaveBeenCalledWith("console-stream", { tail: 20 }, "req-1");
    expect(reply).toEqual({
      ok: true,
      requestId: "req-1",
      status: 204,
      echoed: { tail: 20 },
      controlId: "gamesrv.logs",
      controlVersion: 2,
    });
    const entry = {
      requestId: "req-1",
      action: "control",
      controlId: "gamesrv.logs",
      controlVersion: 2,
      handler: "console-stream",
      args: { tail: 20 },
    };
    expect(f.audits).toEqual([
      { ...entry, outcome: "requested" },
      { ...entry, outcome: "ok" },
    ]);
  });

  it("says what to check when RCON isn't ready, not to turn on what the plan already has", async () => {
    const f = fake({ state: "off" });
    const reply = await createControlDispatcher(
      BOUNDS,
      f.ports,
      HANDLERS,
    )(request("players.list", 1));
    expect(reply).toMatchObject({
      ok: false,
      code: "rcon-off",
      error:
        "RCON isn't ready on this server; run the deploy, then check the game's config file and the agent's action log.",
    });
    expect(f.sent).toEqual([]);
  });

  it("checks no RCON state for an action handler", async () => {
    const f = fake({ state: "off", running: false });
    const reply = await createControlDispatcher(
      BOUNDS,
      f.ports,
      HANDLERS,
    )(request("gamesrv.restart-now", 1));
    expect(reply.ok).toBe(true);
    expect(f.sent).toEqual(["action:restart"]);
  });

  it("reports a failed action as failed", async () => {
    const f = fake();
    vi.mocked(f.ports.runAction).mockResolvedValueOnce({
      ok: false,
      status: 500,
      code: "backup-failed",
    });
    const reply = await createControlDispatcher(
      BOUNDS,
      f.ports,
      HANDLERS,
    )(request("gamesrv.restart-now", 1));
    expect(reply).toMatchObject({ ok: false, controlId: "gamesrv.restart-now", status: 500 });
    expect(f.audits.at(-1)).toMatchObject({ outcome: "failed", code: "backup-failed" });
  });

  it("answers a thrown action error with failed and frees the slot", async () => {
    const f = fake();
    vi.mocked(f.ports.runAction).mockRejectedValueOnce(new Error("Docker said no."));
    const dispatch = createControlDispatcher(BOUNDS, f.ports, HANDLERS);
    const reply = await dispatch(request("gamesrv.restart-now", 1));
    expect(reply).toMatchObject({ ok: false, code: "failed", error: "Docker said no." });
    expect(f.audits.at(-1)).toMatchObject({ outcome: "failed", code: "failed" });
    expect(JSON.stringify(f.audits)).not.toContain("Docker said no.");
    expect((await dispatch(request("gamesrv.restart-now", 1))).ok).toBe(true);
  });

  it("test.ping echoes the validated arguments and calls no port", async () => {
    const f = fake();
    const reply = await createControlDispatcher(
      BOUNDS,
      f.ports,
      HANDLERS,
    )(request("test.echo", 1, { count: 2, loud: false, note: "hello" }));
    expect(reply).toEqual({
      ok: true,
      requestId: "req-1",
      controlId: "test.echo",
      controlVersion: 1,
      args: { count: 2, loud: false, note: "hello" },
    });
    expect(f.sent).toEqual([]);
    expect(f.ports.runAction).not.toHaveBeenCalled();
    expect(f.rcon.run).not.toHaveBeenCalled();
    expect(f.rcon.state).not.toHaveBeenCalled();
    expect(f.rcon.gameRunning).not.toHaveBeenCalled();
    expect(f.audits.map(({ outcome, args }) => ({ outcome, args }))).toEqual(
      ["requested", "ok"].map((outcome) => ({
        outcome,
        args: { count: 2, loud: false, note: { length: 5 } },
      })),
    );
  });

  it("runs an RCON handler once through the RCON port, auditing its receipt, never its answer", async () => {
    const f = fake();
    const reply = await createControlDispatcher(
      BOUNDS,
      f.ports,
      HANDLERS,
    )(request("players.kick", 3, { playerId: 17, playerName: "Some Player" }));
    expect(f.rcon.run).toHaveBeenCalledTimes(1);
    expect(f.rcon.run).toHaveBeenCalledWith(
      "players.kick",
      { playerId: 17, playerName: "Some Player" },
      "req-1",
    );
    expect(reply).toMatchObject({
      ok: true,
      requestId: "req-1",
      controlId: "players.kick",
      controlVersion: 3,
      receipt: "answered",
    });
    expect(reply).not.toHaveProperty("answerLength");
    const entry = {
      requestId: "req-1",
      action: "control",
      controlId: "players.kick",
      controlVersion: 3,
      handler: "players.kick",
      args: { playerId: 17, playerName: { length: 11 } },
    };
    expect(f.audits).toEqual([
      { ...entry, outcome: "requested" },
      { ...entry, outcome: "ok", receipt: "answered", answerLength: ANSWER_TEXT.length },
    ]);
    const audit = JSON.stringify(f.audits);
    expect(audit).not.toContain(ANSWER_TEXT);
    expect(audit).not.toContain("Some Player");
  });

  it("audits an RCON handler's refusal code and receipt", async () => {
    const f = fake();
    vi.mocked(f.rcon.run).mockResolvedValueOnce({
      ok: false,
      receipt: "none",
      code: "player-gone",
      error: "That player has left.",
    });
    const reply = await createControlDispatcher(
      BOUNDS,
      f.ports,
      HANDLERS,
    )(request("players.kick", 3, { playerId: 17, playerName: "Some Player" }));
    expect(reply).toMatchObject({ ok: false, code: "player-gone", receipt: "none" });
    expect(f.audits.at(-1)).toMatchObject({
      outcome: "failed",
      code: "player-gone",
      receipt: "none",
    });
  });
});

describe("an exception in the RCON path", () => {
  const SECRET = "the-password-in-an-error";
  const kick = request("players.kick", 3, { playerId: 17, playerName: "Some Player" });
  const cases: [string, (f: Fake) => void, "none" | "unknown", RegExp][] = [
    [
      "state() threw",
      (f) =>
        vi.mocked(f.rcon.state).mockImplementationOnce(() => {
          throw new Error(SECRET);
        }),
      "none",
      /nothing was sent/,
    ],
    [
      "gameRunning() threw",
      (f) => vi.mocked(f.rcon.gameRunning).mockRejectedValueOnce(new Error(SECRET)),
      "none",
      /nothing was sent/,
    ],
    [
      "run() threw",
      (f) => vi.mocked(f.rcon.run).mockRejectedValueOnce(new Error(SECRET)),
      "unknown",
      /may have run/,
    ],
  ];
  for (const [name, arrange, receipt, says] of cases) {
    it(`${name}: a failed audit entry, a reply with ${receipt}, and a free slot`, async () => {
      const f = fake();
      arrange(f);
      const dispatch = createControlDispatcher(BOUNDS, f.ports, HANDLERS);
      const reply = await dispatch(kick);
      expect(reply).toEqual({
        ok: false,
        requestId: "req-1",
        controlId: "players.kick",
        controlVersion: 3,
        code: "failed",
        receipt,
        error: expect.stringMatching(says),
      });
      const entry = {
        requestId: "req-1",
        action: "control",
        controlId: "players.kick",
        controlVersion: 3,
        handler: "players.kick",
        args: { playerId: 17, playerName: { length: 11 } },
      };
      // `requested` only once every check has passed, right before the command may go out.
      expect(f.audits).toEqual([
        ...(receipt === "unknown" ? [{ ...entry, outcome: "requested" }] : []),
        { ...entry, outcome: "failed", code: "failed", receipt },
      ]);
      expect(JSON.stringify([reply, f.audits])).not.toContain(SECRET);
      expect(f.sent).toEqual([]);
      expect((await dispatch(kick)).ok).toBe(true);
    });
  }
});

describe("an audit log that can't be written", () => {
  const FULL = "ENOSPC: no space left on device";
  const kick = request("players.kick", 3, { playerId: 17, playerName: "Some Player" });
  const ping = request("test.echo", 1, { count: 1, loud: true, note: "a" });
  /** `f` with a log that takes `lines` more entries, then throws as a full disk does. */
  const fullAfter = (f: Fake, lines: number) => {
    let left = lines;
    return createControlDispatcher(
      BOUNDS,
      {
        ...f.ports,
        audit: (entry) => {
          if (left <= 0) throw new Error(FULL);
          left -= 1;
          f.audits.push(entry);
        },
      },
      HANDLERS,
    );
  };

  for (const [name, asked] of [
    ["an RCON handler", kick],
    ["an action", request("gamesrv.restart-now", 1)],
    ["test.ping", ping],
  ] as const) {
    it(`refuses ${name} before it runs`, async () => {
      const f = fake();
      const dispatch = fullAfter(f, 0);
      const reply = await dispatch(asked);
      expect(reply).toEqual({
        ok: false,
        requestId: "req-1",
        controlId: asked.controlId,
        controlVersion: asked.controlVersion,
        code: "audit-unavailable",
        error:
          "The agent couldn't write to its action log, so nothing ran; free disk space on the server, then try again.",
      });
      expect(f.sent).toEqual([]);
      expect(f.rcon.run).not.toHaveBeenCalled();
      expect(f.ports.runAction).not.toHaveBeenCalled();
      // The slot is free again.
      expect(refusal(await dispatch(asked))).toBe("audit-unavailable");
    });
  }

  it("keeps the reply and its receipt when the log fills up while the control runs", async () => {
    const f = fake();
    expect(await fullAfter(f, 1)(kick)).toMatchObject({
      ok: true,
      controlId: "players.kick",
      receipt: "answered",
    });
    expect(f.sent).toEqual(["rcon:players.kick"]);
    expect(f.audits.map((entry) => entry.outcome)).toEqual(["requested"]);

    const thrown = fake();
    vi.mocked(thrown.rcon.run).mockRejectedValueOnce(new Error("socket"));
    expect(await fullAfter(thrown, 1)(kick)).toMatchObject({ ok: false, receipt: "unknown" });

    const action = fake();
    const restarted = await fullAfter(action, 1)(request("gamesrv.restart-now", 1));
    expect(restarted).toMatchObject({ ok: true, status: 204 });
    expect(action.sent).toEqual(["action:restart"]);
    expect(await fullAfter(fake(), 1)(ping)).toMatchObject({ ok: true });
  });

  it("keeps a refusal's own code", async () => {
    const f = fake();
    expect(refusal(await fullAfter(f, 0)(request("players.kick", 1)))).toBe("stale-version");
    expect(refusal(await fullAfter(f, 0)(request("no.such", 1)))).toBe("not-granted");
  });
});

describe("a host's promise that never settles", () => {
  const never = () => new Promise<never>(() => {});
  const cases: [string, number, (f: Fake) => void, "none" | "unknown"][] = [
    [
      "gameRunning()",
      GAME_CHECK_LIMIT_MS,
      (f) => vi.mocked(f.rcon.gameRunning).mockImplementationOnce(never),
      "none",
    ],
    [
      "run()",
      RCON_RUN_LIMIT_MS,
      (f) => vi.mocked(f.rcon.run).mockImplementationOnce(never),
      "unknown",
    ],
  ];
  for (const [name, limit, arrange, receipt] of cases) {
    it(`${name}: ends at its limit with ${receipt}, audited, and frees the slot`, async () => {
      vi.useFakeTimers();
      try {
        const f = fake();
        arrange(f);
        const dispatch = createControlDispatcher(BOUNDS, f.ports, HANDLERS);
        const first = dispatch(request("players.list", 1));
        await vi.advanceTimersByTimeAsync(limit - 1);
        expect(refusal(await dispatch(request("players.list", 1)))).toBe("busy");
        await vi.advanceTimersByTimeAsync(1);
        expect(await first).toMatchObject({ ok: false, code: "failed", receipt });
        expect(f.audits.at(-1)).toMatchObject({ outcome: "failed", receipt });
        expect((await dispatch(request("players.list", 1))).ok).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it("gives RCON longer than its longest session takes", () => {
    const { commandTimeoutMs, messageWindowMs, maxSteps } = RCON_LIMITS;
    expect(RCON_RUN_LIMIT_MS).toBeGreaterThan(
      2 * commandTimeoutMs + maxSteps * (commandTimeoutMs + messageWindowMs),
    );
  });
});

describe("one at a time", () => {
  it("answers a second control busy at once while one runs, and frees the slot after", async () => {
    const f = fake();
    let finish: (value: { ok: boolean }) => void = () => {};
    vi.mocked(f.ports.runAction).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const dispatch = createControlDispatcher(BOUNDS, f.ports, HANDLERS);
    const first = dispatch(request("gamesrv.restart-now", 1));
    const second = await dispatch(request("test.echo", 1, { count: 1, loud: true, note: "a" }));
    expect(refusal(second)).toBe("busy");
    expect(f.ports.runAction).toHaveBeenCalledTimes(1);
    finish({ ok: true });
    expect((await first).ok).toBe(true);
    expect((await dispatch(request("test.echo", 1, { count: 1, loud: true, note: "a" }))).ok).toBe(
      true,
    );
  });

  it("holds the slot while it checks whether the game runs", async () => {
    const f = fake();
    let running: (value: boolean) => void = () => {};
    vi.mocked(f.rcon.gameRunning).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          running = resolve;
        }),
    );
    const dispatch = createControlDispatcher(BOUNDS, f.ports, HANDLERS);
    const first = dispatch(request("players.list", 1));
    expect(refusal(await dispatch(request("players.list", 1)))).toBe("busy");
    running(true);
    expect((await first).ok).toBe(true);
    expect(f.rcon.run).toHaveBeenCalledTimes(1);
  });

  it("checks dialect-specific string playerId bounds and audits only string lengths (T9119)", async () => {
    const f = fake();
    const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const dialects = {
      "minecraft-java": {
        handlers: {
          "players.kick": {
            params: {
              playerId: {
                type: "string" as const,
                pattern:
                  "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$",
                maxLength: 36,
              },
              playerName: {
                type: "string" as const,
                pattern: "^[^\\p{Cc}\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069]*$",
                maxLength: 64,
              },
            },
          },
        },
      },
    };
    const bounds: ControlBounds = {
      ...BOUNDS,
      rcon: { dialect: "minecraft-java" },
    };
    const dispatch = createControlDispatcher(bounds, f.ports, HANDLERS, dialects);
    expect(
      refusal(
        await dispatch(request("players.kick", 3, { playerId: "not-a-uuid", playerName: "Alice" })),
      ),
    ).toBe("invalid-args");
    expect(f.rcon.run).not.toHaveBeenCalled();

    const ok = await dispatch(request("players.kick", 3, { playerId: uuid, playerName: "Alice" }));
    expect(ok.ok).toBe(true);
    expect(JSON.stringify(f.audits)).not.toContain(uuid);
    expect(JSON.stringify(f.audits)).not.toContain("Alice");
  });
});
