import { describe, expect, it } from "vitest";
import {
  type Brought,
  bringBack,
  emptyCopy,
  FIRST_TURN,
  isWhole,
  orRunTo,
  type Turn,
  TurnRefused,
  TurnSchema,
  type TurnSide,
  type TurnSides,
} from "./managed-turn";

/** Calls `run` once for each way that its questions to `pick` can be answered. */
async function everyAnswer(run: (pick: <T>(of: readonly T[]) => T) => Promise<void>) {
  const path: { at: number; of: number }[] = [];
  for (;;) {
    let next = 0;
    await run((of) => {
      const step = path[next] ?? { at: 0, of: of.length };
      path[next] = step;
      next += 1;
      return of[step.at] as (typeof of)[number];
    });
    path.length = next;
    while (path.length > 0) {
      const last = path[path.length - 1] as { at: number; of: number };
      last.at += 1;
      if (last.at < last.of) break;
      path.pop();
    }
    if (path.length === 0) return;
  }
}

type Pick = <T>(of: readonly T[]) => T;
const first = ((of) => of[0]) as Pick;
/** The call did it; it didn't; it did, and its answer was lost. */
const ANSWERS = ["ok", "refused", "no answer"] as const;

/** Two sides whose every call can fail, which note what breaks a rule. */
function world(data: boolean, facts: Turn, runs: Record<TurnSide, boolean>, broken: string[]) {
  const w = {
    turn: { ...facts },
    runs: { ...runs },
    /** The old server answers, the app there answers its health check, and the user types it. */
    reached: true,
    healthy: true,
    types: true,
    /** What the copy noted as `loading` is; `undefined` while its database doesn't answer. */
    loaded: true as boolean | undefined,
    pick: first,
  };
  const rule = (holds: boolean, what: string) => {
    if (!holds) broken.push(what);
  };
  /** Whether the two sides share data now. */
  const shares = () => data && w.turn.copy !== "none";
  const act = (effect: () => void, can = true) => {
    const answer = can ? w.pick(ANSWERS) : "refused";
    if (answer !== "refused") effect();
    if (answer !== "ok") throw new Error(answer);
  };
  const sides: TurnSides = {
    data,
    read: async () => ({ ...w.turn }),
    note: async (change) => {
      Object.assign(w.turn, change);
      for (const side of ["from", "to"] as const) {
        rule(w.turn[side] === "may-run" || !w.runs[side], `noted as stopped while ${side} runs`);
      }
    },
    cant: async () => (w.reached ? undefined : "the old server doesn't answer"),
    stop: async (side) =>
      act(
        () => {
          w.runs[side] = false;
        },
        side === "to" || w.reached,
      ),
    start: async (side) => {
      rule(w.turn[side] === "may-run", `${side} started before it was noted`);
      act(
        () => {
          const other = side === "from" ? "to" : "from";
          rule(!shares() || !w.runs[other], `${side} started beside ${other}`);
          rule(side === "from" || !data || w.turn.copy === "released", "started on no whole copy");
          w.runs[side] = true;
        },
        side === "to" || w.reached,
      );
    },
    answers: async () => w.runs.from && w.healthy,
    loaded: async () => {
      if (w.loaded === undefined) throw new Error("no answer");
      return w.loaded;
    },
    empty: async () => act(() => undefined),
    confirm: async ({ gone }) => {
      // An honest user: not while the app runs there.
      if (!w.types || (gone !== undefined && w.runs.from)) throw new Error("no");
    },
  };
  return { w, sides };
}

const turns: Turn[] = (["may-run", "stopped"] as const).flatMap((from) =>
  (["may-run", "stopped"] as const).flatMap((to) =>
    TurnSchema.shape.copy.options.flatMap((copy) =>
      TurnSchema.shape.newest.options.flatMap((newest) =>
        TurnSchema.shape.visitors.options.map((visitors) => ({ from, to, copy, newest, visitors })),
      ),
    ),
  ),
);

/** Each state of the facts with what may be true behind them. */
const states = [true, false].flatMap((data) =>
  turns.flatMap((turn) => {
    // No path leads here: rule 1.
    if (data && turn.copy !== "none" && turn.from === "may-run" && turn.to === "may-run") return [];
    const may = (side: TurnSide) => (turn[side] === "may-run" ? [true, false] : [false]);
    return may("from").flatMap((from) => may("to").map((to) => ({ data, turn, from, to })));
  }),
);

const name = (state: (typeof states)[number]) => JSON.stringify(state);

describe("which side of a move may run the app (feature 104)", () => {
  it.each(["back", "stay"] as const)(
    "keeps the rules in every state, whatever the answers: %s",
    async (goal) => {
      const broken: string[] = [];
      for (const state of states) {
        const { data, turn } = state;
        await everyAnswer(async (pick) => {
          const found: string[] = [];
          const { w, sides } = world(data, turn, state, found);
          Object.assign(w, {
            pick,
            reached: pick([true, false]),
            healthy: pick([true, false]),
            types: pick([true, false]),
            loaded: pick([true, false, undefined]),
          });
          const before = w.turn.copy;
          const loses = { loses: turn.newest === "to" };
          const end: Brought =
            goal === "back"
              ? await bringBack(sides, loses)
              : await orRunTo(sides, new TurnRefused("gone"));
          const say = (what: string) => found.push(what);
          if (end.at === "from" && !w.runs.from) say("ended without the old app");
          if (end.at === "to" && !w.runs.to) say("ended without the new app");
          if (end.at !== "nowhere" && data && w.turn.copy !== "none" && w.runs.from && w.runs.to) {
            say("ended with both");
          }
          const kept = isWhole({ copy: before }) || (before === "loading" && w.loaded !== false);
          if (data && kept && ["emptying", "none"].includes(w.turn.copy)) {
            say("emptied a copy that may be whole");
          }
          if (before === "emptying" && isWhole(w.turn)) say("took an emptied copy for a whole one");

          // The way out once everything answers: the old side with exactly one app ...
          w.pick = first;
          Object.assign(w, { healthy: true, types: true, loaded: w.loaded ?? true });
          const left = { turn: { ...w.turn }, runs: { ...w.runs } };
          w.reached = true;
          if ((await bringBack(sides, { loses: true })).at !== "from") say("no way back");
          await emptyCopy(sides);
          if (!w.runs.from || (data && left.turn.copy !== "none" && w.runs.to)) {
            say("the way back ended with two apps");
          }
          // ... and with the old server off for good, the new one, as long as its copy is whole.
          Object.assign(w.turn, left.turn);
          Object.assign(w, { runs: { ...left.runs, from: false }, reached: false });
          const on = await bringBack(sides, { loses: true });
          const good = isWhole(left.turn) || (left.turn.copy === "loading" && w.loaded) || !data;
          const wanted = !good ? "nowhere" : data && w.turn.copy === "whole" ? "whole" : "to";
          if (on.at !== wanted) say(`with the old server gone: ${on.at}, not ${wanted}`);
          if (on.at === "to" && !w.runs.to) say("no app with the old server gone");
          for (const what of found) broken.push(`${what}: ${name(state)}`);
        });
        if (broken.length > 5) break;
      }
      expect(broken.slice(0, 5)).toEqual([]);
    },
    60_000,
  );

  it("asks the user only where OpsCrew can't know", async () => {
    const asked = async (change: Partial<Turn>, reached = true) => {
      const turn: Turn = { ...FIRST_TURN, copy: "released", ...change };
      const { w, sides } = world(true, turn, { from: false, to: false }, []);
      w.reached = reached;
      const whys: { gone?: unknown; stale: boolean }[] = [];
      await orRunTo({ ...sides, confirm: async (why) => void whys.push(why) }, new Error("no"));
      return whys;
    };
    expect(await asked({ from: "stopped" }, false)).toEqual([]);
    expect(await asked({ newest: "to", visitors: "to" })).toEqual([]);
    expect(await asked({ newest: "from" })).toEqual([{ stale: true }]);
    expect(await asked({ newest: "to", visitors: "to" }, false)).toEqual([
      { stale: false, gone: "the old server doesn't answer" },
    ]);
  });

  it("never empties the app's data, nor goes back over what isn't approved", async () => {
    const only: Turn = { ...FIRST_TURN, from: "stopped", copy: "whole" };
    await expect(
      emptyCopy(world(true, only, { from: false, to: false }, []).sides),
    ).rejects.toThrow();
    const newer: Turn = { ...only, copy: "released", to: "may-run", newest: "to", visitors: "to" };
    const { w, sides } = world(true, newer, { from: false, to: true }, []);
    expect((await bringBack(sides)).at).toBe("to");
    expect(w.runs).toEqual({ from: false, to: true });
  });
});
