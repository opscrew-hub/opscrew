/**
 * The control core (feature 091, spec FR-9143 to FR-9146, plan.md D4): runs one control request
 * through D4's checks in order, then its handler, over injected ports. Every refusal sends nothing.
 * No imports but types and this folder: this is bundled into the agents' fragment.
 */
import type { Receipt } from "../game-rcon/receipt";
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
  readonly code?: string;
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
  /** Appends one line to the agent's audit log. */
  audit(entry: ControlAuditEntry): void;
}

/** Why a control was refused or failed. */
export type ControlCode =
  | "rate-limited"
  | "busy"
  | "not-granted"
  | "stale-version"
  | "no-handler"
  | "invalid-args"
  | "restart-needed"
  | "rcon-refused"
  | "rcon-off"
  | "game-stopped"
  | "failed";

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
    error:
      "The game refused the RCON password; restart the game or run the deploy again, then retry.",
  },
  off: {
    code: "rcon-off",
    error: "RCON is off on this server; apply a plan that turns it on.",
  },
};

/**
 * Makes the dispatcher of one agent: a function that runs a control request through D4's checks,
 * in order (the rate limit, `busy`, `not-granted`, `stale-version`, `no-handler`, `invalid-args`,
 * then for RCON handlers RCON's state and `game-stopped`), then its handler. One control runs at a
 * time. `handlers` is the built-in table; tests pass the dialects' handlers until T9104 adds them.
 */
export function createControlDispatcher(
  bounds: ControlBounds,
  ports: ControlPorts,
  handlers: Readonly<Record<string, ControlHandler>> = GAME_CONTROL_HANDLERS,
): (request: ControlRequest) => Promise<ControlReply> {
  let running = false;

  return async (request) => {
    const { requestId } = request;
    const refuse = (
      code: ControlCode,
      error: string,
      fields: Omit<ControlAuditFields, "requestId" | "outcome" | "code"> = {},
    ): ControlReply => {
      ports.audit(controlAuditEntry({ requestId, outcome: "refused", code, ...fields }));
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
      const handler = controlHandler(handlers, control.handler);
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
      const params = controlParams(handler, control);
      const checked = checkBoundArgs(handler, control, request.args);
      if (!checked.ok) {
        return refuse("invalid-args", checked.error, { ...named, handler: control.handler });
      }
      const ran = { ...named, handler: control.handler, args: checked.args, params };

      if (kind === "ping") {
        ports.audit(controlAuditEntry({ requestId, outcome: "ok", ...ran }));
        return { ok: true, requestId, ...named, args: checked.args };
      }

      if (kind === "action") {
        try {
          const reply = await ports.runAction(handler.action as string, checked.args, requestId);
          ports.audit(
            controlAuditEntry({
              requestId,
              outcome: reply.ok ? "ok" : "failed",
              ...(!reply.ok && typeof reply.code === "string" ? { code: reply.code } : {}),
              ...ran,
            }),
          );
          return { ...reply, requestId, ...named };
        } catch (err) {
          ports.audit(controlAuditEntry({ requestId, outcome: "failed", code: "failed", ...ran }));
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
        ports.audit(
          controlAuditEntry({ requestId, outcome: "failed", code: "failed", receipt, ...ran }),
        );
        return { ok: false, requestId, ...named, code: "failed", receipt, error };
      };
      let state: RconState;
      let gameRunning: boolean;
      try {
        state = rcon.state();
        gameRunning = state === "ready" && (await rcon.gameRunning());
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
      let result: RconControlReply;
      try {
        result = await rcon.run(control.handler, checked.args, requestId);
      } catch {
        return failed(
          "unknown",
          "The control stopped before it finished, and its command may have run; check the game before trying again.",
        );
      }
      const { answerLength, ...reply } = result;
      ports.audit(
        controlAuditEntry({
          requestId,
          outcome: reply.ok ? "ok" : "failed",
          ...(reply.code !== undefined ? { code: reply.code } : {}),
          receipt: reply.receipt,
          ...(answerLength !== undefined ? { answerLength } : {}),
          ...ran,
        }),
      );
      return { ...reply, requestId, ...named };
    } finally {
      running = false;
    }
  };
}
