/**
 * The handlers built into the agent (feature 091, spec FR-9141, plan.md D4). This is the agent's
 * own copy of `@opscrew/plan-schema`'s `GAME_CONTROL_HANDLERS`, which this code can't import: it
 * runs on servers, bundled with Node built-ins only. A test here and T9111's parity test check that
 * the two are equal. No imports: this is bundled into the agents' fragment.
 */

/** A control's typed parameter, as the bounds carry it (spec FR-9142). */
export type ControlParam =
  | { readonly type: "string"; readonly pattern: string; readonly maxLength: number }
  | { readonly type: "integer"; readonly min: number; readonly max: number }
  | { readonly type: "boolean" }
  | { readonly type: "enum"; readonly values: readonly string[] };

/**
 * A handler: the action it runs (which `allowedActions` must also grant), and the parameters it
 * takes with its widest limits, which a control may only narrow (`"any"`: any names).
 */
export interface ControlHandler {
  readonly action?: string;
  readonly params: Readonly<Record<string, ControlParam>> | "any";
}

/**
 * The closed list of handlers: the bounded actions and `test.ping`. `console-command` and
 * `config-edit` are never handlers. The dialects' moderation handlers join it with T9104.
 */
export const GAME_CONTROL_HANDLERS = {
  start: { action: "start", params: {} },
  stop: { action: "stop", params: {} },
  restart: { action: "restart", params: {} },
  status: { action: "status", params: {} },
  "console-stream": {
    action: "console-stream",
    params: { tail: { type: "integer", min: 1, max: 500 } },
  },
  "world-backup": { action: "world-backup", params: {} },
  "game-update": { action: "game-update", params: {} },
  "test.ping": { params: "any" },
} as const satisfies Readonly<Record<string, ControlHandler>>;

/** A control's id: two parts joined by a dot, such as `players.kick` (spec FR-9140). */
export const CONTROL_ID_RE = /^[a-z][a-z0-9-]{1,31}\.[a-z][a-z0-9-]{1,31}$/;

/** The handler named `id` in `table`, never an inherited property. */
export function controlHandler(
  table: Readonly<Record<string, ControlHandler>>,
  id: string,
): ControlHandler | undefined {
  return Object.hasOwn(table, id) ? table[id] : undefined;
}

/**
 * How a handler runs: `action` through the agent's action code, `ping` as `test.ping`'s echo, and
 * every other handler through the RCON dialect.
 */
export function handlerKind(id: string, handler: ControlHandler): "action" | "ping" | "rcon" {
  if (handler.action !== undefined) return "action";
  return id === "test.ping" ? "ping" : "rcon";
}
