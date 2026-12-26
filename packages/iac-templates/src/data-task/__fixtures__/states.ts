import { expect } from "vitest";
import type { DataTaskWorld } from "./world";

/** What may run after a run was cut: the same one again, another one, or a command that only reads. */
export const JOBS = [
  "copy",
  "copy other",
  "undo",
  "undo other",
  "finish",
  "finish other",
  "check",
] as const;

/** For each job, the word it ends with and what the app finds after it. */
export type After = Record<(typeof JOBS)[number], string>;

/** A place where a run is cut, what the app finds then, and what each job makes of it. */
export interface CutState {
  readonly name: string;
  readonly app: string;
  readonly after: After;
  /** Leaves the database as the cut does. */
  readonly make: () => void;
  readonly env?: Record<string, string>;
}

/** The word a run ended with, held against what the app really finds: they never contradict. */
function said(last: string, app: string): string {
  const [, reason, claims] = / reason=(\S+) app=(\S+)/.exec(last) ?? [];
  if (reason === undefined) {
    expect(last, "the last line").toMatch(/^done /);
    expect(app, last).toMatch(/^\d+$/);
    return / back=(\S+)/.exec(last)?.[1] === "no" ? "nothing" : "done";
  }
  expect([last, claims]).toEqual([last, app === "out" ? "out" : "in"]);
  return reason;
}

/** What `look` says of a cut run is what the other jobs then do. */
function looked(state: CutState, tools: Pick<Parameters<typeof walk>[1], "app" | "run">): void {
  state.make();
  const { last } = tools.run("look", { ...state.env });
  expect(last, state.name).toMatch(/^done job=look run=(snap-1|-) at=\S+ app=\S+ .*others=(\d+|-)( extensions=\S+)?$/);
  const say = (name: string) => new RegExp(` ${name}=(\\S+)`).exec(last)?.[1];
  const { undo, "copy other": other } = state.after;
  expect({ last, app: say("app"), none: say("at") === "-", back: say("back"), free: say("free") }).toEqual({
    last,
    app: state.app === "out" ? "out" : "in",
    none: undo.startsWith("nothing"),
    back: undo.startsWith("no-way-back") ? "no" : "yes",
    free: other.startsWith("other-run") ? "no" : "yes",
  });
  // The app has the new data, or the load's own run only has to give it its name.
  const whole = /^(ready|loaded)$/.test(say("at") ?? "");
  if (say("free") === "no") expect(whole, last).toBe(true);
  expect(tools.app()).toBe(state.app);
}

/** Runs every job on `state`, each on a database made anew, and the cut run to its end after it. */
export function walk(
  state: CutState,
  tools: {
    readonly app: () => string;
    readonly run: (job: string, env: Record<string, string>) => ReturnType<DataTaskWorld["task"]>;
    /** Whether nothing of a run is left once one has finished. */
    readonly clean: () => void;
  },
): Partial<After> {
  const [mine, other] = ["snap-1", "snap-2"];
  const found: Partial<After> = {};
  looked(state, tools);
  for (const name of JOBS) {
    state.make();
    expect(tools.app(), `${state.name}, before ${name}`).toBe(state.app);
    const [job = "", which] = name.split(" ");
    const { last } = tools.run(job, { ...state.env, DATA_RUN: which === "other" ? other : mine });
    const app = tools.app();
    found[name] = `${said(last, app)} ${app}`;
    // Whatever it was, one run to its end puts all right.
    const again = {
      ...state.env,
      DATA_RUN: name === "copy other" && found[name] === "done 25" ? other : mine,
    };
    const { last: ended } = tools.run("copy", again);
    expect(ended, `the run to its end after ${name}`).toMatch(/^done /);
    expect(tools.app()).toBe("25");
    expect(tools.run("finish", again).last).toBe("done job=finish");
    tools.clean();
  }
  return found;
}
