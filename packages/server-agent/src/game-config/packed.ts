/**
 * A packed INI value (spec FR-8964, plan.md D12): Unreal's `(Name=Value,…)`, which holds many
 * settings on one line, as Palworld's `OptionSettings` does. This finds each member's place, so one
 * can change while every other keeps its bytes; the adapter never returns those.
 */

import { MAX_CONFIG_SETTINGS } from "./adapter";

/** One member's value: its offsets in the packed text, quotes included. */
export interface PackedMember {
  readonly name: string;
  readonly start: number;
  readonly end: number;
  /** In double quotes, or bare; `false` for a nested `(…)`, which is kept whole. */
  readonly form: "quoted" | "bare" | false;
}

const NAME = /[A-Za-z_][A-Za-z0-9_]*(?=[ \t]*=)/y;
const BARE = /[^\s,()"=]*/y;

/**
 * The members of `raw`, or `undefined` when it isn't exactly `(Name=Value,…)`. A `\"` makes that
 * unsure, because readers don't agree on whether it ends a string, and more members than the agent
 * keeps of a file aren't read.
 */
export function parsePacked(raw: string): PackedMember[] | undefined {
  if (!raw.startsWith("(") || !raw.endsWith(")") || raw.includes('\\"')) return undefined;
  const members: PackedMember[] = [];
  const last = raw.length - 1;
  let at = 1;
  const blanks = () => {
    while (raw[at] === " " || raw[at] === "\t") at++;
  };
  blanks();
  if (at === last) return members;
  for (;;) {
    NAME.lastIndex = at;
    const name = NAME.exec(raw)?.[0];
    if (name === undefined) return undefined;
    at += name.length;
    blanks();
    at++;
    blanks();
    const start = at;
    let form: PackedMember["form"] = "bare";
    if (raw[at] === '"') {
      const close = raw.indexOf('"', at + 1);
      if (close === -1) return undefined;
      form = "quoted";
      at = close + 1;
    } else if (raw[at] === "(") {
      form = false;
      let depth = 0;
      do {
        if (raw[at] === "(") depth++;
        else if (raw[at] === ")") depth--;
        else if (raw[at] === '"') {
          at = raw.indexOf('"', at + 1);
          if (at === -1) return undefined;
        }
        at++;
      } while (depth > 0 && at < last);
      if (depth > 0) return undefined;
    } else {
      BARE.lastIndex = at;
      at += BARE.exec(raw)?.[0].length ?? 0;
    }
    if (members.length === MAX_CONFIG_SETTINGS) return undefined;
    members.push({ name, start, end: at, form });
    blanks();
    if (at === last) return members;
    if (raw[at] !== ",") return undefined;
    at++;
    blanks();
  }
}
