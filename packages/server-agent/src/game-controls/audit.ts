/**
 * A control's audit entry (feature 091, spec FR-9145, plan.md D4). It holds no player data and
 * never an answer's text. No imports but types: this is bundled into the agents' fragment.
 */
import type { Receipt } from "../game-rcon/receipt";
import type { ControlArgs } from "./args";
import type { ControlParam } from "./handlers";

/**
 * How far a control came: `requested` before it runs, then `ok` or `failed`; or a check refused it
 * before anything ran.
 */
export type ControlOutcome = "requested" | "ok" | "failed" | "refused";

/** One line of the agent's audit log for a control. */
export interface ControlAuditEntry {
  readonly requestId: string;
  readonly action: "control";
  readonly controlId?: string;
  readonly controlVersion?: number;
  readonly handler?: string;
  readonly outcome: ControlOutcome;
  readonly code?: string;
  readonly receipt?: Receipt;
  /** With an `answered` receipt: the answer's length in characters, never its text. */
  readonly answerLength?: number;
  /** Values for integers, booleans and enums (so `playerId`); lengths for strings. */
  readonly args?: Readonly<Record<string, ControlArgValueAudit>>;
}

/** An argument as the audit keeps it. */
export type ControlArgValueAudit = number | boolean | string | { readonly length: number };

/** What {@link controlAuditEntry} records. */
export interface ControlAuditFields {
  readonly requestId: string;
  readonly controlId?: string;
  readonly controlVersion?: number;
  readonly handler?: string;
  readonly outcome: ControlOutcome;
  readonly code?: string;
  readonly receipt?: Receipt;
  readonly answerLength?: number;
  /** The checked arguments, with the parameters they were checked against. */
  readonly args?: ControlArgs;
  readonly params?: Readonly<Record<string, ControlParam>>;
}

/**
 * The audit entry of one control request. A string is kept as it is only for an `enum` parameter;
 * any other string (a name, an `identityId`, free text) by its length in characters. Integers and
 * booleans are kept as they are.
 */
export function controlAuditEntry(fields: ControlAuditFields): ControlAuditEntry {
  const { args, params, ...rest } = fields;
  const kept = (name: string, value: ControlArgs[string]): ControlArgValueAudit =>
    typeof value !== "string" || params?.[name]?.type === "enum"
      ? value
      : { length: [...value].length };
  return {
    requestId: rest.requestId,
    action: "control",
    ...(rest.controlId !== undefined ? { controlId: rest.controlId } : {}),
    ...(rest.controlVersion !== undefined ? { controlVersion: rest.controlVersion } : {}),
    ...(rest.handler !== undefined ? { handler: rest.handler } : {}),
    outcome: rest.outcome,
    ...(rest.code !== undefined ? { code: rest.code } : {}),
    ...(rest.receipt !== undefined ? { receipt: rest.receipt } : {}),
    ...(rest.answerLength !== undefined ? { answerLength: rest.answerLength } : {}),
    ...(args !== undefined
      ? {
          args: Object.fromEntries(
            Object.entries(args).map(([name, value]) => [name, kept(name, value)]),
          ),
        }
      : {}),
  };
}
