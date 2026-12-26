/**
 * Which side of a move between a server and a managed cloud may run the app (feature 104, plan.md
 * decision 10). Every path that starts, stops or empties a side asks here, in both directions.
 *
 * What is known is kept in `move.json` ({@link Turn}). Each fact is written before the action that it
 * is about, and changes back only after an answer that proves the opposite: a call whose answer was
 * lost may have worked.
 *
 * 1. An app starts only when the other side is proven stopped or can't hold the same data.
 * 2. A whole copy is emptied only once the old app runs and answers again.
 * 3. A copy that was not loaded whole, or that OpsCrew began to empty, is never started.
 * 4. When neither side can be proven, nothing changes. {@link runFrom}, {@link runTo} or
 *    {@link bringBack} goes on from there; where only the user can know, they type it.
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
  /** The side that may have what the other hasn't. */
  newest: z.enum(["from", "to", "same"]),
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
  read(): Promise<Turn>;
  note(change: Partial<Turn>): Promise<void>;
  /** Why the app can't start there now, in words. Changes nothing. */
  cant(side: "from"): Promise<string | undefined>;
  stop(side: TurnSide): Promise<void>;
  /** For `to`, also records where the move goes on, before it starts anything. */
  start(side: TurnSide): Promise<void>;
  /** Waits until the app answers there, or is closed for maintenance there. */
  answers(side: "from"): Promise<boolean>;
  /** Whether a copy noted as `loading` is whole after all. */
  loaded(): Promise<boolean>;
  /** Takes the copy out of the new side's database. */
  empty(): Promise<void>;
  /**
   * Has the user type that the app at the old side is off, where `gone` says why OpsCrew can't see
   * it, and that what it wrote since the copy may be lost, with `stale`. Throws unless they do.
   */
  confirm(why: { gone?: unknown; stale: boolean }): Promise<void>;
}

/**
 * Why neither side was started: `gone` when the old one can't start the app (nothing changed),
 * `not-stopped` when the app at the new side couldn't be stopped and its whole copy stays,
 * `not-emptied` when neither did a part copy go, `no-answer` when the old app was started and doesn't
 * answer, and `no-copy` when the new side has no whole copy to run on.
 */
export class TurnRefused extends Error {
  constructor(
    readonly why: "gone" | "not-stopped" | "not-emptied" | "no-answer" | "no-copy",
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

/**
 * Runs the app at the old side, with nobody at the new one. The copy stays: {@link emptyCopy} takes
 * it out once nothing can go back to it. `loses`: the user approved that what only the new side has
 * is lost.
 */
export async function runFrom(sides: TurnSides, { loses = false } = {}): Promise<void> {
  const gone = await sides.cant("from");
  if (gone !== undefined) throw new TurnRefused("gone", { gone });
  const { copy, newest, to, visitors } = await sides.read();
  if (newest === "to" && !loses) throw new Error("The user approves that loss first.");
  // Until the window the app there works on an empty database of its own.
  if (to === "may-run" && (copy !== "none" || !sides.data)) {
    try {
      await sides.stop("to");
      await sides.note({ to: "stopped" });
    } catch (stop) {
      if (sides.data) {
        let whole: boolean;
        try {
          whole = await provenWhole(sides);
          if (!whole) await emptyCopy(sides);
        } catch (empty) {
          throw new TurnRefused("not-emptied", { stop, empty });
        }
        if (whole) throw new TurnRefused("not-stopped", { stop });
      }
    }
  }
  await sides.note({ from: "may-run", ...(visitors === "to" ? {} : { newest: "from" }) });
  await sides.start("from");
  if (isWhole({ copy }) && !(await sides.answers("from"))) throw new TurnRefused("no-answer");
}

/**
 * Runs the app at the new side on its copy, with the old one stopped. `whole` when that copy still
 * needs its release command: then it starts nothing, and the window's own deploy does.
 */
export async function runTo(sides: TurnSides): Promise<"runs" | "whole"> {
  if (sides.data && !(await provenWhole(sides))) throw new TurnRefused("no-copy");
  const turn = await sides.read();
  if (sides.data && turn.from === "may-run") {
    const stale = turn.newest === "from";
    const gone = await sides.cant("from");
    if (stale || gone !== undefined) {
      await sides.confirm({ stale, ...(gone === undefined ? {} : { gone }) });
    }
    if (gone === undefined) {
      try {
        await sides.stop("from");
      } catch (error) {
        await sides.confirm({ stale: false, gone: error });
      }
    }
    await sides.note({ from: "stopped" });
  }
  const newest = turn.visitors === "from" ? "same" : "to";
  if (sides.data && turn.copy === "whole") {
    await sides.note({ newest });
    return "whole";
  }
  await sides.note({ to: "may-run", newest });
  await sides.start("to");
  return "runs";
}

/** Which side a way back that failed ended with, why, and why the new side doesn't run either. */
export interface NotBrought {
  readonly at: "to" | "whole" | "nowhere";
  readonly error: unknown;
  readonly again?: unknown;
}
export type Brought = { readonly at: "from" } | NotBrought;

/** After `error` kept the app from the old side: {@link runTo}, where the copy lets it. */
export async function orRunTo(sides: TurnSides, error: unknown): Promise<NotBrought> {
  try {
    return { at: (await runTo(sides)) === "runs" ? "to" : "whole", error };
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
