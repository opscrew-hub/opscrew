import { describe, expect, it } from "vitest";
import {
  type Brought,
  bringBack,
  emptyCopy,
  FIRST_TURN,
  isWhole,
  keepFrom,
  keepTo,
  orRunTo,
  type Turn,
  TurnRefused,
  TurnSchema,
  type TurnSide,
  type TurnSides,
  takeCopy,
  withoutNewer,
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

/** What the world answers, each picked when it is first asked. */
const ASKED = {
  /** The old server answers. */
  reached: [true, false],
  /** The app there answers its health check. */
  healthy: [true, false],
  /** The user types it. */
  types: [true, false],
  /** What the copy noted as `loading` is; `undefined` while its database doesn't answer. */
  loaded: [true, false, undefined],
  /** A side can tell whether its app ran since OpsCrew stopped it. */
  tells: [true, false],
} as const;
type Asked = { -readonly [Key in keyof typeof ASKED]: (typeof ASKED)[Key][number] };

/** What the app at a side did since OpsCrew's last word on it, by itself or by someone's hand. */
type Outside = "off" | "runs" | "ran";

interface State {
  data: boolean;
  /** The app has workers or jobs. */
  beside: boolean;
  turn: Turn;
  from: Outside;
  to: Outside;
}

const newer = ({ newest }: Turn, side: TurnSide) => newest === side || newest === "both";

/** Two sides whose every call can fail, which note what breaks a rule. */
function world({ data, beside, turn, from, to }: State, broken: string[]) {
  /** An app that ran on its own over a whole copy wrote there: a side that can't tell says so. */
  const wrote = (side: TurnSide, did: Outside) =>
    data && isWhole(turn) && turn[side] === "stopped" && did !== "off";
  /** From the switch on they run with the app there, unless OpsCrew stopped it. */
  const started = beside && turn.visitors === "to" && turn.to === "may-run";
  const w = {
    turn: { ...turn },
    /** The new side's workers and jobs: whether they run, and whether OpsCrew's own start is due. */
    beside: started && to === "runs" && (!data || isWhole(turn)),
    waits: beside && !started,
    runs: { from: from === "runs", to: to === "runs" } as Record<TurnSide, boolean>,
    /** It ran since the last stop that was proven. */
    ran: { from: from === "ran", to: to === "ran" } as Record<TurnSide, boolean>,
    /** What only that side has, and whether the user let it go. */
    only: { from: newer(turn, "from") || wrote("from", from), to: newer(turn, "to") },
    lost: { from: false, to: false },
    asked: {} as Partial<Asked>,
    answered: false,
    /** A side didn't say that its app is stopped. */
    unproven: false,
    /** The new side's app was started, not only left running. */
    begun: false,
    said: [] as unknown[],
    pick: first,
  };
  const is = <Key extends keyof Asked>(key: Key): Asked[Key] => {
    if (!(key in w.asked)) Object.assign(w.asked, { [key]: w.pick<unknown>(ASKED[key]) });
    return w.asked[key] as Asked[Key];
  };
  if (wrote("to", to)) w.only.to = true;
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
  const reaches = (side: TurnSide) => side === "to" || is("reached");
  const sides: TurnSides = {
    data,
    beside,
    read: async () => ({ ...w.turn }),
    note: async (change) => {
      const before = { ...w.turn };
      Object.assign(w.turn, change);
      for (const side of ["from", "to"] as const) {
        const now = change[side] === "stopped" && before[side] !== "stopped";
        rule(!now || !w.runs[side], `noted as stopped while ${side} runs`);
      }
      rule(!shares() || w.turn.from !== "may-run" || w.turn.to !== "may-run", "noted both");
    },
    cant: async () => (is("reached") ? undefined : "the old server doesn't answer"),
    halted: async () => !w.runs.to,
    stop: async (side) => {
      const ran = w.runs[side] || w.ran[side];
      const seen = w.runs[side];
      try {
        act(() => {
          if (side === "to") Object.assign(w, { beside: false, waits: beside });
          w.runs[side] = false;
          w.ran[side] = ran;
        }, reaches(side));
      } catch (error) {
        w.unproven = true;
        throw error;
      }
      w.ran[side] = false;
      return seen || (is("tells") ? ran : undefined);
    },
    start: async (side) => {
      rule(w.turn[side] === "may-run", `${side} started before it was noted`);
      act(() => {
        const other = side === "from" ? "to" : "from";
        rule(!shares() || !w.runs[other] || w.runs[side], `${side} started beside ${other}`);
        rule(side === "from" || !data || w.turn.copy === "released", "started on no whole copy");
        rule(side === "to" || !w.beside || w.runs.from, "the old workers started beside the new");
        // One that runs already is left alone, and one that somebody stopped by hand starts too.
        if (side === "to" && !w.runs.to) w.begun = true;
        w.runs[side] = true;
      }, reaches(side));
    },
    runs: async () => w.runs.from && w.turn.from === "may-run",
    waits: async () => w.waits,
    startBeside: async () => {
      rule(w.turn.visitors === "to", "the workers started before the switch");
      act(() => {
        rule(!w.runs.from, "the new workers started beside the old");
        w.beside = true;
      });
      w.waits = false;
    },
    answers: async () => {
      w.answered = w.runs.from && is("healthy");
      return w.answered;
    },
    loaded: async () => {
      const loaded = is("loaded");
      if (loaded === undefined) throw new Error("no answer");
      return loaded;
    },
    empty: async () => act(() => undefined),
    confirm: async ({ gone, lost }) => {
      // An honest user: not while the app runs there.
      if (!is("types") || (gone !== undefined && w.runs.from)) throw new Error("no");
      // What an app that nobody can look at wrote goes with that word.
      if (gone !== undefined) w.lost.from = true;
      if (lost !== undefined) w.lost[lost] = true;
      const written = w.only.to || w.runs.to || to !== "off" || w.turn.visitors !== "from";
      rule(lost !== "to" || written, "asked about data that nobody can have written");
    },
    unstopped: async (error) => void w.said.push(error),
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

/**
 * Each state of the facts with what may be true behind them. An app noted as stopped may run again,
 * or have run: a server comes back, a push deploys, someone starts it.
 */
const states: State[] = [true, false].flatMap((data) =>
  turns.flatMap((turn) => {
    // Without a database there is no copy.
    if (!data && turn.copy !== "none") return [];
    const has = data ? [true] : [true, false];
    // No path leads here: rule 1.
    if (data && turn.copy !== "none" && turn.from === "may-run" && turn.to === "may-run") return [];
    const may = (side: TurnSide): Outside[] =>
      turn[side] === "may-run" ? ["runs", "off"] : ["off", "runs", "ran"];
    return has.flatMap((beside) =>
      may("from").flatMap((from) => may("to").map((to) => ({ data, beside, turn, from, to }))),
    );
  }),
);

const GOALS = {
  "goes back": (sides: TurnSides) => bringBack(sides),
  /** As after the approval of the whole way back: it covers what the new side had by then. */
  "goes back, approved": async (sides: TurnSides) => {
    const { newest } = await sides.read();
    await sides.note({ newest: withoutNewer(newest, "to") });
    return bringBack(sides, { loses: true });
  },
  stays: (sides: TurnSides) => orRunTo(sides, new TurnRefused("gone")),
} satisfies Record<string, (sides: TurnSides) => Promise<Brought>>;

describe("which side of a move may run the app (feature 104)", () => {
  it.each(Object.keys(GOALS) as (keyof typeof GOALS)[])(
    "keeps the rules in every state, whatever the answers: %s",
    async (goal) => {
      const broken: string[] = [];
      for (const state of states) {
        const { data, turn } = state;
        await everyAnswer(async (pick) => {
          const found: string[] = [];
          const { w, sides } = world(state, found);
          w.pick = pick;
          const approved = goal === "goes back, approved";
          // Not what an app writes that runs again after it.
          if (approved)
            w.only.to = data && isWhole(turn) && turn.to === "stopped" && state.to !== "off";
          const end = await GOALS[goal](sides);
          const say = (what: string) => found.push(what);
          if (end.at === "from" && !w.runs.from) say("ended without the old app");
          if (end.at === "from" && !w.answered) say("led back to an app that never answered");
          if (end.at === "to" && !w.runs.to) say("ended without the new app");
          const both = data && w.turn.copy !== "none" && w.runs.from && w.runs.to;
          // Where a side didn't answer, nothing was started beside it: `start` looks at that.
          if (end.at !== "nowhere" && both && !w.unproven) say("ended with both");
          if (!data && end.at === "from" && w.runs.to && w.said.length === 0) {
            say("left the new app running without a word");
          }
          if (end.at === "to" && w.turn.visitors === "to" && w.waits && !("waits" in end)) {
            say("left the workers off without a word");
          }
          // What only one side has goes with the user's word alone.
          if (data && isWhole(turn)) {
            // Nobody asks about what no side can tell where no visitor was, or where it was approved.
            const unknown = state.to === "ran" && w.asked.tells === false;
            const nobody = !newer(turn, "to") && turn.visitors === "from";
            const quiet = unknown && (approved || nobody);
            if (end.at === "from" && w.only.to && !w.lost.to && !quiet) {
              say("lost what the new side has");
            }
            if (["to", "whole"].includes(end.at) && w.only.from && !w.lost.from) {
              // The new app ran on, and the old side didn't answer: it is asked once that does.
              const later = !w.begun && w.unproven && end.at === "to" && w.turn.from === "stopped";
              if (later) {
                const { beside, waits } = w;
                const now = {
                  turn: { ...w.turn },
                  runs: { ...w.runs },
                  ran: { ...w.ran },
                  beside,
                  waits,
                };
                const { types, reached } = w.asked;
                Object.assign(w.asked, { types: true, reached: true });
                w.pick = first;
                await keepTo(sides);
                if (!w.lost.from) say("never asked about what the old side has");
                Object.assign(w, now);
                Object.assign(w.asked, { types, reached });
              } else say("lost what the old side has");
            }
          }
          const { copy: before } = turn;
          const kept = isWhole(turn) || (before === "loading" && w.asked.loaded !== false);
          if (data && kept && ["emptying", "none"].includes(w.turn.copy)) {
            say("emptied a copy that may be whole");
          }
          if (before === "emptying" && isWhole(w.turn)) say("took an emptied copy for a whole one");

          // The way out once everything answers: the old side with exactly one app ...
          w.pick = first;
          const loaded = w.asked.loaded ?? true;
          Object.assign(w.asked, { healthy: true, types: true, reached: true, loaded });
          const { beside, waits } = w;
          const left = { turn: { ...w.turn }, runs: { ...w.runs } };
          // The next run of the move starts the workers, whatever kept them off.
          if (end.at === "to" && w.turn.visitors === "to") {
            const ran = { ...w.ran };
            await keepTo(sides);
            if (w.runs.from || w.waits || (waits && !w.beside)) say("the workers stay off");
            Object.assign(w, {
              turn: { ...left.turn },
              runs: { ...left.runs },
              ran,
              beside,
              waits,
            });
          }
          // While the visitors come back, a push starts the new app, and somebody stops the old one.
          if (approved && end.at === "from" && data && isWhole(w.turn)) {
            for (const seen of [true, false]) {
              for (const how of [undefined, { loses: true }]) {
                Object.assign(w.turn, left.turn);
                await sides.note({ visitors: "unsure", newest: "from" });
                Object.assign(w, {
                  runs: { from: false, to: true },
                  lost: { from: false, to: false },
                });
                if (seen) await keepFrom(sides);
                const back = await bringBack(sides, how);
                if (back.at !== "from" || !w.runs.from || w.runs.to) say("didn't stay back");
                if (!w.lost.to) say("lost what was written after the approval");
              }
            }
            Object.assign(w.turn, left.turn);
            Object.assign(w, { runs: { ...left.runs } });
          }
          if ((await bringBack(sides, { loses: true })).at !== "from") say("no way back");
          await emptyCopy(sides);
          if (!w.runs.from || (data && left.turn.copy !== "none" && w.runs.to)) {
            say("the way back ended with two apps");
          }
          // ... and with the old server off for good, the new one, as long as its copy is whole.
          Object.assign(w.turn, left.turn);
          Object.assign(w, {
            runs: { ...left.runs, from: false },
            ran: { from: false, to: false },
            beside,
            waits,
          });
          w.asked.reached = false;
          const on = await bringBack(sides, { loses: true });
          const good = isWhole(left.turn) || (left.turn.copy === "loading" && loaded) || !data;
          const wanted = !good ? "nowhere" : data && w.turn.copy === "whole" ? "whole" : "to";
          if (on.at !== wanted) say(`with the old server gone: ${on.at}, not ${wanted}`);
          if (on.at === "to" && !w.runs.to) say("no app with the old server gone");
          if (on.at === "to" && data) {
            // That server comes back, and starts its app by itself.
            Object.assign(w, { lost: { from: false, to: false } });
            w.runs.from = true;
            w.asked.reached = true;
            await keepTo(sides);
            if (w.runs.from || !w.runs.to) say("the old app came back beside the new one");
            if (!w.lost.from) say("lost what the old app wrote when it came back");
          }
          for (const what of found) broken.push(`${what}: ${JSON.stringify(state)}`);
        });
        if (broken.length > 5) break;
      }
      expect(broken.slice(0, 5)).toEqual([]);
    },
    300_000,
  );

  const at = (change: Partial<Turn>, more: Partial<State> = {}) =>
    world(
      {
        data: true,
        beside: true,
        turn: { ...FIRST_TURN, ...change },
        from: "off",
        to: "off",
        ...more,
      },
      [],
    );
  type Why = Parameters<TurnSides["confirm"]>[0];
  /** The sides, with what the user is asked. */
  const asking = ({ sides }: ReturnType<typeof world>, whys: Why[]): TurnSides => ({
    ...sides,
    confirm: async (why) => {
      // The real sides ask once in a run whether the old app is off.
      const again = why.lost === undefined && whys.some(({ gone }) => gone !== undefined);
      if (!again) whys.push(why);
    },
  });

  it("asks the user only where OpsCrew can't know", async () => {
    const asked = async (change: Partial<Turn>, how: Partial<State> = {}, reached = true) => {
      const one = at({ copy: "released", ...change }, how);
      one.w.asked.reached = reached;
      const whys: Why[] = [];
      await orRunTo(asking(one, whys), new Error("no"));
      return whys;
    };
    const gone = "the old server doesn't answer";
    // A stop is proven anew before the new side starts, and not where that runs already.
    expect(await asked({ from: "stopped", newest: "same" })).toEqual([]);
    expect(await asked({ from: "stopped", newest: "same" }, {}, false)).toEqual([{ gone }]);
    const runs = { from: "stopped", to: "may-run", newest: "same" } as const;
    expect(await asked(runs, { to: "runs" }, false)).toEqual([]);
    expect(await asked({ newest: "to", visitors: "to" })).toEqual([]);
    expect(await asked({ newest: "from" })).toEqual([{ lost: "from" }]);
    expect(await asked({ newest: "from" }, {}, false)).toEqual([{ gone, lost: "from" }]);
    expect(await asked({ newest: "to", visitors: "to" }, {}, false)).toEqual([{ gone }]);
    expect(await asked({ from: "stopped", newest: "same" }, { from: "ran" })).toEqual([
      { lost: "from" },
    ]);
  });

  it("asks before it goes back over what the new side alone has", async () => {
    const asked = async (change: Partial<Turn>, how: Partial<State> = {}, tells = true) => {
      const one = at({ from: "stopped", copy: "released", newest: "same", ...change }, how);
      one.w.asked.tells = tells;
      const whys: Why[] = [];
      expect((await bringBack(asking(one, whys))).at).toBe("from");
      expect(one.w.runs).toEqual({ from: true, to: false });
      return whys;
    };
    expect(await asked({})).toEqual([]);
    expect(await asked({ to: "may-run" }, { to: "runs" })).toEqual([]);
    expect(await asked({ newest: "to" })).toEqual([{ lost: "to" }]);
    // It was started again after OpsCrew stopped it, or nobody can tell and visitors may have been there.
    expect(await asked({}, { to: "runs" })).toEqual([{ lost: "to" }]);
    expect(await asked({ visitors: "unsure" }, {}, false)).toEqual([{ lost: "to" }]);
    expect(await asked({}, {}, false)).toEqual([]);
  });

  it("never empties the app's data, nor goes back over what isn't approved", async () => {
    await expect(emptyCopy(at({ from: "stopped", copy: "whole" }).sides)).rejects.toThrow();
    const newest = { newest: "to", visitors: "to", to: "may-run" } as const;
    const { w, sides } = at({ from: "stopped", copy: "released", ...newest }, { to: "runs" });
    w.asked.types = false;
    expect((await bringBack(sides)).at).toBe("to");
    expect(w.runs).toEqual({ from: false, to: true });
  });

  it("copies the data only from an app that stays stopped", async () => {
    const one = at({}, { from: "runs" });
    const load = async () => one.sides.note({ copy: "loading" });
    expect(await takeCopy(one.sides, load)).toBe(true);
    expect(one.w.turn).toMatchObject({ from: "stopped", copy: "whole", newest: "same" });
    const again = at({}, { from: "runs" });
    const back = async () => {
      expect(again.w.runs.from).toBe(false);
      await again.sides.note({ copy: "loading" });
      again.w.runs.from = true;
    };
    expect(await takeCopy(again.sides, back)).toBe(false);
    expect(again.w.runs.from).toBe(false);
    expect(again.w.turn).toMatchObject({ copy: "loading", newest: "from" });
    const unread = at({}, { from: "runs" });
    unread.w.asked.tells = false;
    const blind = async () => unread.sides.note({ copy: "loading" });
    expect(await takeCopy(unread.sides, blind)).toBeUndefined();
    expect(unread.w.turn).toMatchObject({ copy: "loading", newest: "from" });
  });

  it("stops the new side again while the visitors come back", async () => {
    const { w, sides } = at({ copy: "released" }, { from: "runs", to: "runs" });
    await keepFrom(sides);
    expect(w.runs).toEqual({ from: true, to: false });
  });
});
