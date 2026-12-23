/**
 * The argument checks of a control request (feature 091, spec FR-9142, FR-9143, plan.md D4 step
 * 5): unknown, missing or invalid arguments are refused before anything runs. No imports but
 * types: this is bundled into the agents' fragment.
 */
import type { ControlHandler, ControlParam } from "./handlers";

/** A validated argument's value. */
export type ControlArgValue = string | number | boolean;

/** Validated arguments, by parameter name. */
export type ControlArgs = Readonly<Record<string, ControlArgValue>>;

/** The result of {@link checkControlArgs}. */
export type ArgsCheck =
  | { readonly ok: true; readonly args: ControlArgs }
  | { readonly ok: false; readonly error: string };

/**
 * The parameters a control takes: `test.ping`'s are the control's own; an action handler's are its
 * own, with the limits the plan narrowed in their place.
 */
export function controlParams(
  handler: ControlHandler,
  control: { readonly params?: Readonly<Record<string, ControlParam>> },
): Readonly<Record<string, ControlParam>> {
  if (handler.params === "any") return control.params ?? {};
  const own = control.params ?? {};
  return Object.fromEntries(
    Object.entries(handler.params).map(([name, param]) => [
      name,
      Object.hasOwn(own, name) ? (own[name] as ControlParam) : param,
    ]),
  );
}

/**
 * Checks a control's arguments against its handler's own limits, then against the bounds': the
 * bounds may only narrow a handler, so a wider limit there never lets a value through.
 */
export function checkBoundArgs(
  handler: ControlHandler,
  control: { readonly params?: Readonly<Record<string, ControlParam>> },
  args: unknown,
): ArgsCheck {
  if (handler.params !== "any") {
    const own = checkControlArgs(handler.params, args);
    if (!own.ok) return own;
  }
  return checkControlArgs(controlParams(handler, control), args);
}

/** Why `value` doesn't fit `param`, or `undefined` when it does. */
function valueIssue(param: ControlParam, value: unknown): string | undefined {
  switch (param.type) {
    case "integer":
      if (!Number.isSafeInteger(value)) return "must be a whole number";
      return (value as number) < param.min || (value as number) > param.max
        ? `must be from ${param.min} to ${param.max}`
        : undefined;
    case "boolean":
      return typeof value === "boolean" ? undefined : "must be true or false";
    case "enum":
      return typeof value === "string" && param.values.includes(value)
        ? undefined
        : `must be one of: ${param.values.join(", ")}`;
    case "string":
      if (typeof value !== "string") return "must be text";
      if ([...value].length > param.maxLength) {
        return `must be at most ${param.maxLength} characters`;
      }
      // Wrapped, so a top-level alternation such as `^a|b$` still bounds the whole value.
      return new RegExp(`^(?:${param.pattern})$`, "u").test(value)
        ? undefined
        : "doesn't have the form the plan allows";
  }
}

/**
 * Checks a request's `args` against the control's parameters: every parameter present, no other
 * key, each value of its type and within its limits. Returns a fresh object of the checked values.
 */
export function checkControlArgs(
  params: Readonly<Record<string, ControlParam>>,
  args: unknown,
): ArgsCheck {
  const given = args ?? {};
  if (typeof given !== "object" || Array.isArray(given)) {
    return { ok: false, error: "The control's arguments must be an object of named values." };
  }
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(params, key)) {
      return {
        ok: false,
        error: "The request has an argument this control doesn't take; send only its parameters.",
      };
    }
  }
  const checked: [string, ControlArgValue][] = [];
  for (const [name, param] of Object.entries(params)) {
    if (!Object.hasOwn(given, name)) {
      return { ok: false, error: `The argument ${name} is missing; send every parameter.` };
    }
    const value = (given as Record<string, unknown>)[name];
    const issue = valueIssue(param, value);
    if (issue !== undefined) {
      return { ok: false, error: `The argument ${name} ${issue}.` };
    }
    checked.push([name, value as ControlArgValue]);
  }
  return { ok: true, args: Object.fromEntries(checked) };
}
