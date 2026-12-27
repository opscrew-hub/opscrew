/**
 * The control core (feature 091, spec FR-9143 to FR-9146, plan.md D4): runs one control request
 * through D4's checks in order, then its handler, over injected ports. Every refusal sends nothing.
 * No imports but types and this folder: this is bundled into the agents' fragment.
 */
import type { RconRefusalCode, Receipt } from "../game-rcon/receipt";
import { type ControlArgs, checkBoundArgs, controlParams } from "./args";
import { type ControlAuditEntry, type ControlAuditFields, controlAuditEntry } from "./audit";
import {
  CONTROL_ID_RE,
  type ControlHandler,
  type ControlParam,
  controlHandler,
  GAME_CONTROL_HANDLERS,
  handlerKind,
} from "./handlers";

/** One control as the root-owned bounds carry it (spec FR-9140). */
export interface BoundControl {
  readonly id: string;
  readonly version: number;
  readonly handler: string;
  readonly params?: Readonly<Record<string, ControlParam>>;
}

/** What the dispatcher reads from the bounds manifest. */
export interface ControlBounds {
  readonly allowedActions: readonly string[];
  readonly controls?: readonly BoundControl[];
  readonly rcon?: { readonly dialect?: string };
}

/** A control request: `{ action: "control", requestId, controlId, controlVersion, args }`. */
export interface ControlRequest {
  /** The host's request id, generated when the request had none. */
  readonly requestId: string;
  readonly controlId?: unknown;
  readonly controlVersion?: unknown;
  readonly args?: unknown;
}

/** A reply: `ok`, the request id, and the handler's fields or a refusal's `code` and `error`. */
export type ControlReply = { readonly ok: boolean; readonly requestId: string } & Readonly<
  Record<string, unknown>
>;

/** RCON's state on this server (spec FR-9114, FR-9115). */
export type RconState = "ready" | "restart-needed" | "refused" | "off";

/** What an RCON handler's run gives back: its receipt, and a code when it didn't succeed. */
export type RconControlReply = {
  readonly ok: boolean;
  readonly receipt: Receipt;
  readonly code?: ControlCode | RconRefusalCode | (string & {});
  /** With `answered`: the answer's length in characters, for the audit entry only. */
  readonly answerLength?: number;
} & Readonly<Record<string, unknown>>;

/** The game's RCON, through the plan's dialect. */
export interface ControlRconPort {
  /** RCON's state now. */
  state(): RconState;
  /** True when the dialect has this handler. */
  supports(handler: string): boolean;
  /** True when the game is running. */
  gameRunning(): Promise<boolean>;
  /** Runs a dialect's handler over one RCON session. Never resends a command. */
  run(handler: string, args: ControlArgs, requestId: string): Promise<RconControlReply>;
}

/** What the dispatcher needs from the agent that hosts it. */
export interface ControlPorts {
  /** Takes one request from the agent's shared limit (60 a minute); false when it is spent. */
  withinRateLimit(): boolean;
  /** True while the agent runs another changing action (`mutating`, `updateInFlight`). */
  hostBusy(): boolean;
  /** Runs one of the agent's bounded actions with these arguments, as the action runs today. */
  runAction(
    action: string,
    args: ControlArgs,
    requestId: string,
  ): Promise<{ readonly ok: boolean } & Readonly<Record<string, unknown>>>;
  /** The game's RCON; absent when the plan has none. */
  readonly rcon?: ControlRconPort;
  /** Appends one line to the agent's audit log; throws when it can't, such as with a full disk. */
  audit(entry: ControlAuditEntry): void;
}

/** Moderation refusal codes returned by RCON dialects before sending an acting command (T9123). */
export const MODERATION_REFUSAL_CODES = [
  "player-gone",
  "player-changed",
  "ban-gone",
  "name-unsafe",
  "name-shared",
  "ambiguous",
] as const;

export type ModerationRefusalCode = (typeof MODERATION_REFUSAL_CODES)[number];

/**
 * Refusal and failure codes produced by the control dispatcher and moderation dialects
 * (plan.md D4, #634, T9123). RCON control replies may also carry a transport/adapter
 * {@link RconRefusalCode} from `../game-rcon/receipt` (`unreachable`, `login-refused`,
 * `login-timeout`, `malformed`, `oversized`, `timeout-after-send`, `closed-after-send`,
 * `refused-or-limited`, `ambiguous`).
 */
export const GAME_CONTROL_REFUSAL_CODES = [
  "rate-limited",
  "busy",
  "not-granted",
  "stale-version",
  "no-handler",
  "invalid-args",
  "restart-needed",
  "rcon-refused",
  "rcon-off",
  "game-stopped",
  "audit-unavailable",
  "failed",
  ...MODERATION_REFUSAL_CODES,
] as const;

/** Control-dispatcher or moderation refusal/failure code; RCON replies may also carry {@link RconRefusalCode}. */
export type ControlCode = (typeof GAME_CONTROL_REFUSAL_CODES)[number];

const RCON_STATE_REFUSALS: Readonly<
  Record<Exclude<RconState, "ready">, { code: ControlCode; error: string }>
> = {
  "restart-needed": {
    code: "restart-needed",
    error:
      "RCON's settings changed after the game started; restart the game, then run the control again.",
  },
  refused: {
    code: "rcon-refused",
    error: "The game refused the RCON password; restart the game, then try again.",
  },
  off: {
    code: "rcon-off",
    error:
      "RCON isn't ready on this server; run the deploy, then check the game's config file and the agent's action log.",
  },
};

/**
 * The most time the check whether the game runs may take: past it, nothing was sent. The host's own
 * check gives up earlier.
 */
export const GAME_CHECK_LIMIT_MS = 15_000;

/**
 * The most time one control's RCON may take: past it, its command may have run. Over the longest
 * session `RCON_LIMITS` allows: connect, log in, then four commands with their message windows.
 */
export const RCON_RUN_LIMIT_MS = 45_000;

/** `work`, or a rejection after `ms`: a host's promise that never settles can't hold `busy`. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out.")), ms);
    const done = () => clearTimeout(timer);
    work.then(resolve, reject).then(done, done);
  });
}

/**
 * Makes the dispatcher of one agent: a function that runs a control request through D4's checks,
 * in order (the rate limit, `busy`, `not-granted`, `stale-version`, `no-handler`, `invalid-args`,
 * then for RCON handlers RCON's state and `game-stopped`), then its handler. One control runs at a
 * time. Nothing runs before the audit log has its `requested` entry (`audit-unavailable`); an entry
 * that fails after that never hides what the control did. `handlers` is the built-in table; the
 * fragment adds its dialects' handlers.
 */
export function createControlDispatcher(
  bounds: ControlBounds,
  ports: ControlPorts,
  handlers: Readonly<Record<string, ControlHandler>> = GAME_CONTROL_HANDLERS,
  dialects?: Readonly<
    Record<
      string,
      {
        readonly handlers: Readonly<
          Record<string, { readonly params: Readonly<Record<string, ControlParam>> }>
        >;
      }
    >
  >,
): (request: ControlRequest) => Promise<ControlReply> {
  let running = false;

  const resolveHandler = (id: string): ControlHandler | undefined => {
    const base = controlHandler(handlers, id);
    if (base === undefined) return undefined;
    if (handlerKind(id, base) !== "rcon") return base;
    const dialectId = bounds.rcon?.dialect;
    if (dialectId !== undefined && dialects !== undefined && Object.hasOwn(dialects, dialectId)) {
      const entry = dialects[dialectId]?.handlers;
      if (entry !== undefined && Object.hasOwn(entry, id)) {
        const params = entry[id]?.params;
        if (params !== undefined) return { params };
      }
    }
    return base;
  };

  return async (request) => {
    const { requestId } = request;
    // False when the log can't take the entry: the reply still says what happened.
    const record = (fields: Omit<ControlAuditFields, "requestId">): boolean => {
      try {
        ports.audit(controlAuditEntry({ requestId, ...fields }));
        return true;
      } catch {
        return false;
      }
    };
    const refuse = (
      code: ControlCode,
      error: string,
      fields: Omit<ControlAuditFields, "requestId" | "outcome" | "code"> = {},
    ): ControlReply => {
      record({ outcome: "refused", code, ...fields });
      return { ok: false, requestId, code, error };
    };

    // 1. The rate limit (the host audits it once a window) and one control at a time.
    if (!ports.withinRateLimit()) {
      return {
        ok: false,
        requestId,
        code: "rate-limited",
        error: "Too many requests this minute; wait a minute, then try again.",
      };
    }
    const asked = {
      ...(typeof request.controlId === "string" && CONTROL_ID_RE.test(request.controlId)
        ? { controlId: request.controlId }
        : {}),
      ...(Number.isSafeInteger(request.controlVersion)
        ? { controlVersion: request.controlVersion as number }
        : {}),
    };
    if (running || ports.hostBusy()) {
      return refuse("busy", "Another control or change is running; try again when it ends.", asked);
    }
    running = true;
    try {
      // 2. The grant.
      const control = bounds.controls?.find((entry) => entry.id === request.controlId);
      if (control === undefined) {
        return refuse(
          "not-granted",
          "This control is not in the server's approved plan; apply a plan that lists it.",
          asked,
        );
      }
      const named = { controlId: control.id, controlVersion: control.version };
      // 3. The version.
      if (request.controlVersion !== control.version) {
        return refuse(
          "stale-version",
          `This server runs version ${control.version} of the control; reload and use it.`,
          asked,
        );
      }
      // 4. The handler, built in, for these actions and this dialect.
      const handler = resolveHandler(control.handler);
      const kind = handler === undefined ? undefined : handlerKind(control.handler, handler);
      if (
        handler === undefined ||
        (kind === "action" && !bounds.allowedActions.includes(handler.action as string)) ||
        (kind === "rcon" && ports.rcon?.supports(control.handler) !== true)
      ) {
        return refuse(
          "no-handler",
          "This agent can't run this control here; update the agent by running the deploy, or change the plan.",
          { ...named, handler: control.handler },
        );
      }
      // 5. The arguments.
      let params: ReturnType<typeof controlParams>;
      let checked: ReturnType<typeof checkBoundArgs>;
      try {
        params = controlParams(handler, control);
        checked = checkBoundArgs(handler, control, request.args);
      } catch {
        // The bounds' own parameters are at fault, such as a pattern that doesn't compile.
        return refuse(
          "failed",
          "The agent couldn't check the arguments against the approved plan, so nothing ran; fix the control's params in the plan and apply it.",
          { ...named, handler: control.handler },
        );
      }
      if (!checked.ok) {
        return refuse("invalid-args", checked.error, { ...named, handler: control.handler });
      }
      const ran = { ...named, handler: control.handler, args: checked.args, params };
      // The last check before anything runs: a control never runs without a trace in the log.
      const unrecorded = (): ControlReply | undefined =>
        record({ outcome: "requested", ...ran })
          ? undefined
          : {
              ok: false,
              requestId,
              ...named,
              code: "audit-unavailable" satisfies ControlCode,
              error:
                "The agent couldn't write to its action log, so nothing ran; free disk space on the server, then try again.",
            };

      if (kind === "ping") {
        const stopped = unrecorded();
        if (stopped !== undefined) return stopped;
        record({ outcome: "ok", ...ran });
        return { ok: true, requestId, ...named, args: checked.args };
      }

      if (kind === "action") {
        const stopped = unrecorded();
        if (stopped !== undefined) return stopped;
        try {
          const reply = await ports.runAction(handler.action as string, checked.args, requestId);
          record({
            outcome: reply.ok ? "ok" : "failed",
            ...(!reply.ok && typeof reply.code === "string" ? { code: reply.code } : {}),
            ...ran,
          });
          return { ...reply, requestId, ...named };
        } catch (err) {
          record({ outcome: "failed", code: "failed", ...ran });
          return {
            ok: false,
            requestId,
            ...named,
            code: "failed",
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      // 6. RCON's state, then the game.
      const rcon = ports.rcon as ControlRconPort;
      // Neither the audit nor the reply repeats an error's text: it could hold the password.
      const failed = (receipt: Receipt, error: string): ControlReply => {
        record({ outcome: "failed", code: "failed", receipt, ...ran });
        return { ok: false, requestId, ...named, code: "failed", receipt, error };
      };
      let state: RconState;
      let gameRunning: boolean;
      try {
        state = rcon.state();
        gameRunning = state === "ready" && (await within(GAME_CHECK_LIMIT_MS, rcon.gameRunning()));
      } catch {
        return failed(
          "none",
          "The agent couldn't check whether the game is running, so nothing was sent; try again.",
        );
      }
      if (state !== "ready") {
        const { code, error } = RCON_STATE_REFUSALS[state];
        return refuse(code, error, { ...named, handler: control.handler });
      }
      if (!gameRunning) {
        return refuse("game-stopped", "The game is not running; start it, then try again.", {
          ...named,
          handler: control.handler,
        });
      }
      const stopped = unrecorded();
      if (stopped !== undefined) return stopped;
      let result: RconControlReply;
      try {
        result = await within(
          RCON_RUN_LIMIT_MS,
          rcon.run(control.handler, checked.args, requestId),
        );
      } catch {
        return failed(
          "unknown",
          "The control stopped before it finished, and its command may have run; check the game before trying again.",
        );
      }
      const { answerLength, ...reply } = result;
      record({
        outcome: reply.ok ? "ok" : "failed",
        ...(reply.code !== undefined ? { code: reply.code } : {}),
        receipt: reply.receipt,
        ...(answerLength !== undefined ? { answerLength } : {}),
        ...ran,
      });
      return { ...reply, requestId, ...named };
    } finally {
      running = false;
    }
  };
}
