/**
 * Which side of a move between a server and a managed cloud may run the app (feature 104, plan.md
 * decision 10). Every path that starts, stops or empties a side asks here, in both directions.
 *
 * What is known is kept in `move.json` ({@link Turn}). Each fact is written before the action that it
 * is about, and changes back only after an answer that proves the opposite: a call whose answer was
 * lost may have worked. A fact says what OpsCrew did last, never what is so now: a server that comes
 * back, a push or a person starts an app without a word. So each stop is made again where it matters.
 *
 * 1. An app starts only when the other side is proven stopped, just now, or can't hold the same data.
 * 2. A whole copy is emptied only once the old app runs and answers again.
 * 3. A copy that was not loaded whole, or that OpsCrew began to empty, is never started.
 * 4. When neither side can be proven, nothing changes. {@link runFrom}, {@link runTo} or
 *    {@link bringBack} goes on from there; where only the user can know, they type it: that the app is
 *    off at the old side, or at a new one whose server gives no answer at all.
 * 5. What only one side has is lost only when the user said so: also what an app wrote that ran
 *    again after its stop, or that nobody can say didn't.
 * 6. Visitors are led back only to an app that answers.
 * 7. Workers and scheduled jobs start only while the other side is proven stopped, also without a
 *    database of the app's own: both sides may use the same one elsewhere, and send the same mail. At
 *    the new side {@link keepTo} alone starts them; at the old one they start with its app, in
 *    {@link runFrom}. One start rests on an earlier stop: a window cut before it copied anything
 *    starts the old app without asking the new side again. Its workers were proven stopped before
 *    the first deploy there and nothing of OpsCrew's starts them before the switch, while asking
 *    again would keep the old app offline whenever the cloud doesn't answer.
 */
import { upperFirst } from "@opscrew/core";
import { z } from "zod";

/** The side that the app leaves, or the one it moves to. */
export type TurnSide = "from" | "to";

export const TurnSchema = z.strictObject({
  /** Whether the app may run there. */
  from: z.enum(["may-run", "stopped"]),
  to: z.enum(["may-run", "stopped"]),
  /**
   * The copy at the new side: `loading` may be a part, `whole` still needs the release command (or
   * the first start), and `released` runs. `emptying` may be a part again, whatever it looks like.
   */
  copy: z.enum(["none", "loading", "whole", "released", "emptying"]),
  /** The side that may have what the other hasn't; `both` when each may. */
  newest: z.enum(["from", "to", "same", "both"]),
  /** Where the visitors are. */
  visitors: z.enum(["from", "to", "unsure"]),
});
export type Turn = z.infer<typeof TurnSchema>;

/** Before the first deploy: nothing of the app is at the new side. */
export const FIRST_TURN: Turn = {
  from: "may-run",
  to: "stopped",
  copy: "none",
  newest: "from",
  visitors: "from",
};

/** The two sides as one direction of a move reaches them. Each call throws unless it was proven. */
export interface TurnSides {
  /** False for an app without a database: then its two sides never share data. */
  readonly data: boolean;
  /** Whether the app has workers or scheduled jobs. */
  readonly beside: boolean;
  read(): Promise<Turn>;
  note(change: Partial<Turn>): Promise<void>;
  /** Why the app can't start there now, in words. Changes nothing. */
  cant(side: "from"): Promise<string | undefined>;
  /**
   * Whether the app ran there since the last stop that was proven, as far as the side can tell:
   * `undefined` when it can't. Stopping what is stopped is cheap, and counts as done.
   */
  stop(side: TurnSide): Promise<boolean | undefined>;
  /** Whether OpsCrew stopped the app at the new side, or began to, and hasn't started it since. */
  halted(): Promise<boolean>;
  /**
   * Starts it, also one that somebody else stopped. For `to`, also records where the move goes on,
   * before it starts anything, and leaves the workers and jobs to {@link startBeside}.
   */
  start(side: TurnSide): Promise<void>;
  /** Whether the old app runs, as OpsCrew started it or left it: then its start changes nothing. */
  runs(): Promise<boolean>;
  /** Whether the workers and jobs at the new side are stopped until {@link startBeside}. */
  waits(): Promise<boolean>;
  /** Starts the workers and jobs at the new side. Only {@link keepTo} calls it. */
  startBeside(): Promise<void>;
  /** Waits until the app answers there, or is closed for maintenance there. */
  answers(side: "from"): Promise<boolean>;
  /** Whether a copy noted as `loading` is whole after all. */
  loaded(): Promise<boolean>;
  /** Takes the copy out of the new side's database. */
  empty(): Promise<void>;
  /**
   * Has the user type each of these; throws unless they do. `gone` says why OpsCrew can't see whether
   * the app at the old side is off, and `silent` the same of the new one: they say that it is.
   * `lost` is the side whose newer data goes.
   */
  confirm(why: { gone?: unknown; silent?: string; lost?: TurnSide }): Promise<void>;
  /**
   * After a stop at the new side failed: why its server is taken for gone, in words, once nothing
   * answers there. `undefined` when something does. Absent where the new side can't disappear.
   */
  silent?(): Promise<string | undefined>;
  /** Says that the app at the new side may still run beside the old one, which shares no data. */
  unstopped(error: unknown): Promise<void>;
}

/**
 * Why neither side was started: `gone` when the old one can't start the app (nothing changed),
 * `not-stopped` when the app at the new side couldn't be stopped and its whole copy stays,
 * `not-emptied` when neither did a part copy go, `beside` when it couldn't be stopped and only the
 * workers and jobs of both would run beside each other, `no-answer` when the old app was started and doesn't
 * answer, and `no-copy` when the new side has no whole copy to run on.
 */
export class TurnRefused extends Error {
  constructor(
    readonly why: "gone" | "not-stopped" | "not-emptied" | "beside" | "no-answer" | "no-copy",
    readonly causes: { gone?: string; stop?: unknown; empty?: unknown } = {},
  ) {
    super(why);
  }
}

/** `error` in words, without its full stop: `say` gives those of one that isn't a refusal here. */
export function refusalText(
  { why, causes }: TurnRefused,
  { from, to }: { from: string; to: string },
  say: (error: unknown) => string,
): string {
  switch (why) {
    case "gone":
      return `${upperFirst(causes.gone ?? "")}, so the app can't go back there`;
    case "not-stopped":
      return `OpsCrew couldn't stop the app on ${to} (${say(causes.stop)}), so it didn't start the app on ${from}: both would work on the same data`;
    case "not-emptied":
      return `OpsCrew could neither stop the app on ${to} (${say(causes.stop)}) nor take the copied data out of its database there (${say(causes.empty)}). It didn't start the app on ${from}, since both would work on the same data`;
    case "beside":
      return `OpsCrew couldn't stop the app on ${to} (${say(causes.stop)}), so it didn't start the app on ${from}: the workers and scheduled commands of both would run`;
    case "no-answer":
      return `The app on ${from} didn't answer its health check within 3 minutes`;
    case "no-copy":
      return `${to} has no whole copy of the app's data`;
  }
}

/** Whether the app may run on `copy`, or may once its release command has run. */
export const isWhole = ({ copy }: Pick<Turn, "copy">): boolean =>
  copy === "whole" || copy === "released";

/** Takes the copy out. It counts as gone only once the database said so. */
export async function emptyCopy(sides: TurnSides): Promise<void> {
  const { copy, from } = await sides.read();
  if (copy === "none") return;
  if (isWhole({ copy }) && from === "stopped") throw new Error("This copy is the app's data.");
  await sides.note({ copy: "emptying" });
  await sides.empty();
  await sides.note({ copy: "none" });
}

/** Whether the copy is whole, also one whose load ended without a word to OpsCrew: that is noted. */
async function provenWhole(sides: TurnSides): Promise<boolean> {
  const turn = await sides.read();
  if (turn.copy !== "loading") return isWhole(turn);
  if (!(await sides.loaded())) return false;
  await sides.note({ copy: "whole" });
  return true;
}

/** Whether `side` may have what the other hasn't. */
const hasNewer = ({ newest }: Pick<Turn, "newest">, side: TurnSide): boolean =>
  newest === side || newest === "both";
const withNewer = (newest: Turn["newest"], side: TurnSide): Turn["newest"] =>
  newest === "same" || newest === side ? side : "both";
/** `newest` once what `side` alone has is let go, or proven not to be there. */
export const withoutNewer = (newest: Turn["newest"], side: TurnSide): Turn["newest"] =>
  newest === "both" ? (side === "from" ? "to" : "from") : newest === side ? "same" : newest;

/**
 * Stops the app at `side`, whatever is noted. One that was noted as stopped and ran since wrote
 * there: that side has newer data from here on. Where nobody can tell, it may have: but not at the
 * new side while no visitor was there, nor where the user `approved` the way back.
 */
async function proveStopped(
  sides: TurnSides,
  side: TurnSide,
  { approved = false } = {},
): Promise<void> {
  const turn = await sides.read();
  const again = turn[side] === "stopped" && sides.data;
  const newest = withNewer(turn.newest, side);
  const may = isWhole(turn) && (side === "from" || (turn.visitors !== "from" && !approved));
  let ran: boolean | undefined;
  try {
    ran = await sides.stop(side);
  } catch (error) {
    // What it wrote is asked about once it can be stopped, or once the old one is gone for good.
    if (again && may && side === "to") await sides.note({ newest });
    throw error;
  }
  const wrote = again && (ran === true ? turn.copy !== "none" : ran === undefined && may);
  await sides.note({ [side]: "stopped", ...(wrote ? { newest } : {}) });
}

/**
 * Runs the app at the old side, with nobody at the new one. The copy stays: {@link emptyCopy} takes
 * it out once nothing can go back to it. What only the new side has is lost only with the user's word,
 * asked here. `loses`: they approved the whole way back, and the caller noted what that let go
 * ({@link withoutNewer}); so what is noted since is asked about, and what nobody can tell isn't.
 */
export async function runFrom(sides: TurnSides, { loses = false } = {}): Promise<void> {
  const gone = await sides.cant("from");
  if (gone !== undefined) throw new TurnRefused("gone", { gone });
  let approved = !sides.data;
  const approve = async () => {
    if (approved || !hasNewer(await sides.read(), "to")) return;
    await sides.confirm({ lost: "to" });
    approved = true;
  };
  // Before the app there stops, when it is known by now.
  await approve();
  const { copy, visitors } = await sides.read();
  // Until the window the app there works on an empty database of its own.
  if (copy !== "none" || !sides.data) {
    const { to: before } = await sides.read();
    try {
      await proveStopped(sides, "to", { approved: loses });
    } catch (stop) {
      // Otherwise the old app starts, or runs, whatever the other one does.
      const matters = sides.data || (sides.beside && !(await sides.runs()));
      const silent = matters ? await sides.silent?.() : undefined;
      if (silent !== undefined) {
        // What it had is out of reach for good: an earlier approval counted on a stop.
        const may = isWhole({ copy }) && before === "may-run" && visitors !== "from";
        const lost = !approved && sides.data && (may || hasNewer(await sides.read(), "to"));
        await sides.confirm({ silent, ...(lost ? { lost: "to" } : {}) });
        if (lost) approved = true;
        await sides.note({ to: "stopped" });
      } else if (sides.data) {
        let whole: boolean;
        try {
          whole = await provenWhole(sides);
          if (!whole) await emptyCopy(sides);
        } catch (empty) {
          throw new TurnRefused("not-emptied", { stop, empty });
        }
        if (whole) throw new TurnRefused("not-stopped", { stop });
      } else if (matters) {
        throw new TurnRefused("beside", { stop });
      }
      if (silent === undefined) {
        await sides.note({ to: "may-run" });
        if (!sides.data) await sides.unstopped(stop);
      }
    }
    await approve();
  }
  // From here on its own start hides whether it had run again: the new side may yet have to go on.
  if (sides.data && visitors === "to" && (await sides.read()).from === "stopped") {
    try {
      await proveStopped(sides, "from");
    } catch {
      // Nobody can tell then.
      const { newest: known } = await sides.read();
      await sides.note({ newest: withNewer(known, "from") });
    }
  }
  const { newest } = await sides.read();
  await sides.note({
    from: "may-run",
    ...(visitors === "to" ? {} : { newest: withNewer(newest, "from") }),
  });
  await sides.start("from");
  if (!(await sides.answers("from"))) throw new TurnRefused("no-answer");
  // What the new side had is gone from here on, with the user's word.
  if (visitors !== "to") await sides.note({ newest: "from" });
}

/**
 * Proves that the old app is stopped, or has the user say so: before the new side's app starts on the
 * copy, or visitors are led there. With `serves` that one runs already: then an old side that can't be
 * reached stays as it was noted. What the old app wrote since the copy goes only with the user's word.
 */
async function leaveFrom(sides: TurnSides, { serves }: { serves: boolean }): Promise<void> {
  const before = await sides.read();
  const cant = await sides.cant("from");
  // Before it stops: until then it may serve.
  const asked = sides.data && cant === undefined && hasNewer(before, "from");
  if (asked) await sides.confirm({ lost: "from" });
  let failed: { why: unknown } | undefined;
  try {
    await proveStopped(sides, "from");
  } catch (error) {
    failed = { why: cant ?? error };
  }
  const lost = sides.data && !asked && hasNewer(await sides.read(), "from");
  const unknown = failed !== undefined && (!serves || before.from === "may-run");
  if (unknown || lost) {
    await sides.confirm({
      ...(unknown ? { gone: failed?.why } : {}),
      ...(lost ? { lost: "from" } : {}),
    });
  }
  const { newest } = await sides.read();
  await sides.note({ from: "stopped", newest: withoutNewer(newest, "from") });
}

/** Before visitors are led to the new side: nothing that the old one wrote since the copy is left behind. */
export const readyToSwitch = (sides: TurnSides): Promise<void> =>
  leaveFrom(sides, { serves: false });

/**
 * While the new side serves: stops an old app that still runs, or that runs again. Then starts the
 * workers and jobs that wait there, once the visitors are there too: before the switch a way back would
 * lose their work. For them an earlier stop of the old app is no proof.
 */
export async function keepTo(sides: TurnSides): Promise<void> {
  const waits = (await sides.read()).visitors === "to" && (await sides.waits());
  await leaveFrom(sides, { serves: !waits });
  if (waits) await sides.startBeside();
}

/** While the visitors come back to the old side: stops the app at the new one again. */
export async function keepFrom(sides: TurnSides): Promise<void> {
  const { copy } = await sides.read();
  if (copy !== "none" || !sides.data) await proveStopped(sides, "to", { approved: true });
}

/**
 * Copies the data with `load`, which notes the copy as `loading`, while the old app is stopped. True
 * when the copy is whole. False when that app was started again meanwhile, and `undefined` when nobody
 * can tell: then the copy may not be what the old side has.
 */
export async function takeCopy(
  sides: TurnSides,
  load: () => Promise<void>,
): Promise<boolean | undefined> {
  const { to, visitors } = await sides.read();
  // An earlier window stopped it; if it runs again, the copy replaces what it wrote.
  if (to === "stopped" && (await sides.stop("to")) === true && visitors !== "from") {
    await sides.confirm({ lost: "to" });
  }
  await proveStopped(sides, "from");
  await load();
  const ran = await sides.stop("from");
  if (ran !== false) {
    await sides.note({ newest: "from" });
    return ran === true ? false : undefined;
  }
  await sides.note({ copy: "whole", newest: "same" });
  return true;
}

/**
 * Runs the app at the new side on its copy, with the old one stopped. `whole` when that copy still
 * needs its release command: then it starts nothing, and the window's own deploy does. Once visitors
 * are there its workers and jobs start too; `waits` says why they didn't. With `later` the caller goes
 * on to {@link keepTo} itself, once the app answers.
 */
export async function runTo(
  sides: TurnSides,
  { later = false } = {},
): Promise<{ at: "to" | "whole"; waits?: unknown }> {
  if (sides.data) {
    if (!(await provenWhole(sides))) throw new TurnRefused("no-copy");
    const { copy, to } = await sides.read();
    const serves = copy === "released" && to === "may-run" && !(await sides.halted());
    await leaveFrom(sides, { serves });
  }
  const { copy, newest: known, visitors } = await sides.read();
  const newest = visitors === "from" ? known : "to";
  if (sides.data && copy === "whole") {
    await sides.note({ newest });
    return { at: "whole" };
  }
  await sides.note({ to: "may-run", newest });
  await sides.start("to");
  if (later || visitors !== "to" || !(await sides.waits())) return { at: "to" };
  try {
    await keepTo(sides);
    return { at: "to" };
  } catch (waits) {
    return { at: "to", waits };
  }
}

/** Which side a way back that failed ended with, why, and why the new side doesn't run either. */
export interface NotBrought {
  readonly at: "to" | "whole" | "nowhere";
  readonly error: unknown;
  readonly again?: unknown;
  /** Why the workers and jobs there don't run, though the app does. */
  readonly waits?: unknown;
}
export type Brought = { readonly at: "from" } | NotBrought;

/** After `error` kept the app from the old side: {@link runTo}, where the copy lets it. */
export async function orRunTo(sides: TurnSides, error: unknown): Promise<NotBrought> {
  try {
    return { ...(await runTo(sides)), error };
  } catch (again) {
    return { at: "nowhere", error, again };
  }
}

/** {@link runFrom}, and where that fails {@link runTo}: one of the two runs, or nothing changed. */
export async function bringBack(sides: TurnSides, how?: { loses?: boolean }): Promise<Brought> {
  try {
    await runFrom(sides, how);
    return { at: "from" };
  } catch (error) {
    return orRunTo(sides, error);
  }
}
