/**
 * The program on `app` that creates and deletes an app's on-demand servers (feature 100, T10019;
 * ADR 0042, amendment of 2026-12-23, points 4 to 7).
 *
 * The provider's list is the state. What this writes on `app` (`pool.slots`) is for the scaling
 * controller, `opscrew status` and the paid hours: losing it can cost an hour or a wait, never a
 * server that serves or one that nobody knows of.
 *
 * It works in rounds. A round reads the files, lists the provider, carries out what an earlier round
 * wrote down, and writes down what comes next. So each change is on disk before its call, the
 * controller can see it, and a program that is killed anywhere just starts another round.
 *
 * Nothing here reads a clock of `app`: hours and waits count by the provider's own times.
 *
 * Both files say which start of `app` they are from. One from an earlier start may have come back with
 * an image of `app`, from before a server was made, so it is taken as not written yet: nothing is
 * deleted on its word.
 */
import type { CreatedServer, Money, PoolResource, ServerPoolApi } from "@opscrew/contracts";
import { isUserFacingError, UnusableServerError } from "@opscrew/core";
import { ServerNameSchema } from "@opscrew/plan-schema";
import { z } from "zod";

const text = z.string().min(1).max(100);

/** A pool's own id (`ServerPoolOptions.poolId`): what makes a server at the provider this pool's. */
export const PoolIdSchema = z.string().regex(/^[0-9a-f]{12}$/);

/** The approved bounds (`.controllers/pool.json`), whose hash is in root's drop-in. */
export const PoolRecipeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  controller: z.literal("pool"),
  app: text,
  environment: text,
  poolId: PoolIdSchema,
  provider: text,
  location: text,
  /** Whether the provider bills each started hour whole. */
  startedHours: z.boolean(),
  /** Whether the provider's API has prices. Without, only the count and these prices bound it. */
  apiPrices: z.boolean(),
  /** Every server the pool may have. */
  slots: z
    .array(
      z.strictObject({
        name: ServerNameSchema,
        serverType: text,
        /** The approved price of an hour, with its address and its disk. */
        hourlyPrice: z.strictObject({
          amount: z.number().finite().positive(),
          currency: z.enum(["EUR", "USD"]),
        }),
      }),
    )
    .min(1)
    .refine((slots) => new Set(slots.map((slot) => slot.name)).size === slots.length, {
      message: "must not name a server twice",
    }),
});
export type PoolRecipe = z.output<typeof PoolRecipeSchema>;

/** A server that isn't ready after this long is deleted: its create failed. */
const READY_WITHIN_SEC = 15 * 60;
/** How long a slot waits after each failed create in a row; the last one repeats. */
const RETRY_AFTER_SEC = [2, 5, 15, 30, 60].map((minutes) => minutes * 60);
const HOUR = 3600;
/** The part of a paid hour in which a server that isn't wanted is deleted, and not after it. */
const LAST_MINUTES = { from: 55 * 60, to: 59 * 60 };
/** How long a server that isn't wanted stays where no hour is paid ahead. */
const SPARE_SEC = 5 * 60;
/** After a create without a known end, how long the list has to show its server before another. */
const UNSEEN_SEC = 2 * 60;
/** How long a server that left the list on its own has to come back before its slot is free. */
const VANISHED_SEC = 5 * 60;
/** A deleted server's hour is over this long after its end: its delete takes a moment. */
const MARGIN_SEC = 60;
/** For how long the record from before a restart still says how long a slot without a server waits. */
const RESTART_SEC = 15 * 60;

/** What the scaling controller says of a name in `.controllers/pool.wanted`. */
export interface WantedName {
  name: string;
  /**
   * `used`: its copy runs or may run. `new`: asked for, and nothing was ever started there. `gone`:
   * its copy ran and its server left the list, so none is asked for, and one that comes back stays.
   * `failed`: the server with this id never answered the controller, so it goes.
   */
  word: "used" | "new" | "gone" | "failed";
  /** The server's id, as `pool.slots` has it. */
  id?: string | undefined;
}

export interface PoolWanted {
  /** Which start of `app` it is from ({@link bootIdOf}). */
  boot: string;
  /** The pool goes: nothing is wanted, and no server stays as a spare. */
  remove: boolean;
  names: ReadonlyMap<string, WantedName>;
}

/**
 * What names `app`'s present start, from what the kernel says (`/proc/sys/kernel/random/boot_id`), or
 * `-` where nothing does. Then a restart can't be told, and both files count as this start's.
 */
export function bootIdOf(text: string | undefined): string {
  const id = text?.trim() ?? "";
  return /^[0-9a-f-]+$/.test(id) ? id : "-";
}

/** The lines of a file that ends whole, without the first and the last; undefined for any other. */
function wholeLines(file: string | undefined, head: RegExp): [string, string[]] | undefined {
  const lines = file?.split("\n") ?? [];
  const first = lines[0] ?? "";
  if (!head.test(first) || lines.at(-1) !== "" || lines.at(-2) !== "end" || lines.length < 3) {
    return undefined;
  }
  return [first, lines.slice(1, -2)];
}

const WANTED_LINE = /^([a-z][a-z0-9-]*) (used|new|gone|failed)(?: (\S+)(?: \d+)*)?$/;

/**
 * Reads `pool.wanted`: `wanted 1 <boot>` or `remove 1 <boot>`, a line `<name> <word> [<id> …]` per
 * name, and `end`. Undefined unless it is whole: then the controller hasn't said, which isn't "nothing".
 */
export function parsePoolWanted(file: string | undefined): PoolWanted | undefined {
  const whole = wholeLines(file, /^(wanted|remove) 1 [0-9a-f-]+$/);
  if (whole === undefined) return undefined;
  const [first, lines] = whole;
  const names = new Map<string, WantedName>();
  for (const line of lines) {
    const [, name, word, id] = WANTED_LINE.exec(line) ?? [];
    if (name === undefined || names.has(name) || (word === "failed" && id === undefined)) {
      return undefined;
    }
    names.set(name, {
      name,
      word: word as WantedName["word"],
      ...(id === undefined ? {} : { id }),
    });
  }
  const [kind, , boot = "-"] = first.split(" ");
  const remove = kind === "remove";
  return remove && names.size > 0 ? undefined : { boot, remove, names };
}

/** Writes `pool.wanted` as the controller does. */
export function poolWantedText(boot: string, names: readonly WantedName[]): string {
  const lines = names.map(({ name, word, id }) => `${name} ${word}${id ? ` ${id}` : ""}\n`);
  return `wanted 1 ${boot}\n${lines.join("")}end\n`;
}

const SLOT_STATES = [
  /** No server, and one may be made. */
  "none",
  /** No server, and none may be made before `until`. */
  "waiting",
  /** The next round makes its server. */
  "asked",
  /**
   * A create failed or got no answer, something was left behind, or the server left the list on its
   * own, so a server, an address or a disk may be there. It stays so until the list has shown nothing
   * of it for a while. None is made before `until`.
   */
  "unsure",
  /** Made, and not ready yet. */
  "making",
  "ready",
  /** Ready and not wanted: it stays while its time is paid, for the next copy. */
  "spare",
  /** Was ready, or may have been, and the provider says it isn't now. */
  "down",
  /** The next round deletes it, unless it is wanted again. */
  "leaving",
  /** Its delete was asked for: it finishes, whatever is wanted. */
  "deleting",
] as const;
export type PoolSlotState = (typeof SLOT_STATES)[number];

/** A line of `pool.slots`. Times are the provider's, in Unix seconds. */
export interface PoolSlotRecord {
  name: string;
  state: PoolSlotState;
  /** The provider's id of its server, or of its last one; for `asked`, the run that wrote it. */
  id: string | undefined;
  /** Whether a copy may ever have run on that server. */
  used: boolean;
  /** When that server was made. */
  created: number | undefined;
  /** Since when it has this state. */
  since: number | undefined;
  until: number | undefined;
  /** Failed creates in a row. */
  fails: number;
}

export interface PoolSlots {
  /** Which start of `app` it is from ({@link bootIdOf}). */
  boot: string;
  /** How much of the pool the provider listed at the start of the last round. */
  listed: number;
  /** The provider's time of that list, in Unix seconds; undefined when it didn't say. */
  readAt: number | undefined;
  slots: PoolSlotRecord[];
}

/** `pool.slots` of a pool that never had a server: each slot is free at once. */
export function newPoolSlots(boot: string): string {
  return poolSlotsText({ boot, listed: 0, readAt: undefined, slots: [] });
}

const SLOT_LINE = new RegExp(
  `^([a-z][a-z0-9-]*) (${SLOT_STATES.join("|")}) (\\S+) (used|new) (\\d+|-) (\\d+|-) (\\d+|-) (\\d+)$`,
);

/** Reads `pool.slots` (`slots 1 <listed> <boot> <readAt>` first); undefined unless it is whole. */
export function parsePoolSlots(file: string | undefined): PoolSlots | undefined {
  const whole = wholeLines(file, /^slots 1 \d+ [0-9a-f-]+ (?:\d+|-)$/);
  if (whole === undefined) return undefined;
  const [first, lines] = whole;
  const slots: PoolSlotRecord[] = [];
  const time = (value: string | undefined) =>
    value === undefined || value === "-" ? undefined : Number(value);
  for (const line of lines) {
    const [, name, state, id, used, created, since, until, fails] = SLOT_LINE.exec(line) ?? [];
    if (name === undefined || slots.some((slot) => slot.name === name)) return undefined;
    slots.push({
      name,
      state: state as PoolSlotState,
      id: id === "-" ? undefined : id,
      used: used === "used",
      created: time(created),
      since: time(since),
      until: time(until),
      fails: Number(fails),
    });
  }
  const [, , listed, boot = "-", readAt] = first.split(" ");
  return { boot, listed: Number(listed), readAt: time(readAt), slots };
}

export function poolSlotsText(record: PoolSlots): string {
  const lines = record.slots.map((slot) =>
    [
      slot.name,
      slot.state,
      slot.id ?? "-",
      slot.used ? "used" : "new",
      slot.created ?? "-",
      slot.since ?? "-",
      slot.until ?? "-",
      slot.fails,
    ].join(" "),
  );
  const head = ["slots", 1, record.listed, record.boot, record.readAt ?? "-"].join(" ");
  return `${[head, ...lines, "end"].join("\n")}\n`;
}

/** Something wrong or unfinished. The wrapper alerts once it has lasted ten minutes. */
export interface PoolTrouble {
  /** Names it from run to run: `<what>` or `<what>:<server>`. */
  key: string;
  action: "refused-state" | "refused-budget";
  /** Plain English, with what to do. */
  reason: string;
}

export interface PoolRoundInput {
  recipe: PoolRecipe;
  api: ServerPoolApi;
  /** The provider's name for people; the recipe has its id. */
  providerName?: string | undefined;
  /** Which start of `app` this is ({@link bootIdOf}). */
  boot: string;
  /** `pool.wanted` and `pool.slots` as they are now; undefined when they can't be read. */
  wanted: string | undefined;
  slots: string | undefined;
  /** Names this run of the wrapper, so a round knows its own marks from an ended run's. */
  run: string;
  /**
   * What the server runs at its first boot; undefined when there is none for this name. It holds the
   * copy's private key. T10020 makes it.
   */
  firstBoot(name: string): Promise<string | undefined>;
}

export interface PoolRoundResult {
  /** `pool.slots` from now on; undefined leaves the file as it is. */
  slots?: string;
  /** Another round has something to do at once. */
  again: boolean;
  troubles: PoolTrouble[];
  /** Keys of troubles said in an earlier run that last, with nothing new to say. */
  still: string[];
  /** What was made and deleted. */
  notes: { action: "server-made" | "server-deleted"; reason: string }[];
  /** Whether it refused or couldn't do something. A server on its way isn't that. */
  refused: boolean;
}

/** Why a create is refused before the provider is asked. */
class Refusal extends Error {
  readonly action: PoolTrouble["action"];

  constructor(action: PoolTrouble["action"], message: string) {
    super(message);
    this.action = action;
  }
}

/** An error in one line: a provider's own words only when its package made them fit to show. */
function why(error: unknown): string {
  if (error instanceof Refusal || isUserFacingError(error)) return (error as Error).message;
  return "it gave no answer that OpsCrew can read.";
}

const seconds = (iso: string | undefined): number | undefined => {
  const ms = Date.parse(iso ?? "");
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
};

/** What of a name is still there, for people. */
const kinds = (resources: readonly PoolResource[]) =>
  resources.map((r) => (r.kind === "address" ? "an address" : `a ${r.kind}`)).join(" and ");

const money = (price: Money) => `${price.amount} ${price.currency}`;

const HAS_SERVER: readonly PoolSlotState[] = [
  "making",
  "ready",
  "spare",
  "down",
  "leaving",
  "deleting",
];

/**
 * One round. At most one server is made, and every call was written down by the round before it.
 *
 * A server is deleted only when `pool.wanted` is whole and
 * - the controller doesn't want it, which it says once it saw its copy stopped, and the time paid
 *   for it is nearly over;
 * - or no copy can ever have run there: it never got ready by this program's own record, or the
 *   controller gave it up.
 */
export async function runPoolRound(input: PoolRoundInput): Promise<PoolRoundResult> {
  const { recipe, api, run, boot } = input;
  const at = input.providerName ?? recipe.provider;
  const result: PoolRoundResult = {
    again: false,
    troubles: [],
    still: [],
    notes: [],
    refused: false,
  };
  /** Something in its way that isn't a failure yet. */
  const unfinished = (key: string, reason: string) =>
    result.troubles.push({ key, action: "refused-state", reason });
  const refuse = (key: string, reason: string, action: PoolTrouble["action"] = "refused-state") => {
    result.troubles.push({ key, action, reason });
    result.refused = true;
  };

  let resources: readonly PoolResource[];
  let now: number | undefined;
  try {
    const listing = await api.list();
    resources = listing.resources;
    now = seconds(listing.readAt);
  } catch (error) {
    refuse(
      "list",
      `The pool's servers at ${at} can't be listed, so none is made or deleted: ${why(error)}`,
    );
    return result;
  }

  const said = parsePoolWanted(input.wanted);
  const wanted = said?.boot === boot ? said : undefined;
  const written = parsePoolSlots(input.slots);
  const record = written?.boot === boot ? written : undefined;
  /**
   * The record from before a restart, when that was a moment ago by the provider's own time. It is
   * believed only about a name without a server: how long the slot waits for its next one.
   */
  const recent =
    record === undefined &&
    now !== undefined &&
    written?.readAt !== undefined &&
    written.readAt <= now &&
    now - written.readAt < RESTART_SEC
      ? written
      : undefined;
  const allServers = resources.filter((r): r is CreatedServer => r.kind === "server");
  if (record === undefined) {
    // For this run only: an alert that is open isn't over because nobody remembers why.
    unfinished(
      "record",
      `What the program knew of the servers on demand (.controllers/pool.slots) was missing, damaged or from before app's last restart, so it starts again from ${at}'s list.`,
    );
  }
  if (now === undefined) {
    refuse(
      "time",
      `${at} doesn't say what time it is, and the clock of app may be wrong, so no server is deleted when its paid hour ends. One that failed or that you remove still is.`,
    );
  }
  // An address or a disk without its server costs money too.
  if (wanted === undefined && resources.length > 0) {
    refuse(
      "wanted",
      said?.remove === true
        ? "App restarted while its servers on demand were being taken away, so none is deleted now, and what exists of them costs money. Run `npx opscrew provision`, or `npx opscrew destroy` when the whole app goes, again, with `--app <key>` and `--env <name>` for an app or environment other than the first app's prod: it goes on with them."
        : "The scaling controller hasn't said which servers it uses (.controllers/pool.wanted is missing, damaged or from before app's last restart), so none is made or deleted, and what exists of them costs money. Look at `npx opscrew status`: it says why the controller doesn't run.",
    );
  }

  /** When a slot whose server is gone may have the next one. */
  const freeAgain = (slot: PoolSlotRecord, vanished: boolean): number | undefined => {
    if (now === undefined) return undefined;
    const waits = [slot.until ?? now, now];
    if (vanished) waits.push(now + VANISHED_SEC);
    if (slot.fails > 0) waits.push(now + retryAfter(slot.fails));
    // Without an id there was no server, only what a refused create left.
    if (recipe.startedHours && slot.id !== undefined) {
      waits.push(slot.created === undefined ? now + HOUR : paidUntil(slot.created, now));
    }
    return Math.max(...waits);
  };

  /**
   * Whether the server of a slot whose address or disk was deleted can still turn up: without an id, that
   * was left by a create that failed, and the provider may not have answered for the server itself.
   */
  const lateServer = (slot: PoolSlotRecord) => slot.id === undefined;

  /**
   * What a slot without a server is while no record of this start has it. One list isn't enough to say
   * that none is there when all of the pool goes, or while nothing says yet what `app` uses.
   */
  const unlisted =
    record === undefined && (wanted === undefined || wanted.remove) ? "unsure" : "waiting";

  const slots: PoolSlotRecord[] = [];
  /** What this round deletes, and the one it makes: each written down before. */
  const deletes: PoolSlotRecord[] = [];
  let create: PoolSlotRecord | undefined;
  const mark = (slot: PoolSlotRecord, state: PoolSlotState) => {
    slot.state = state;
    result.again = true;
  };

  const names = new Set([
    ...recipe.slots.map((slot) => slot.name),
    ...((record ?? recent)?.slots ?? []).map((slot) => slot.name),
    ...resources.map((r) => r.name).sort(),
  ]);
  for (const name of names) {
    const own = recipe.slots.find((slot) => slot.name === name);
    const servers = allServers.filter((server) => server.name === name);
    const known = servers.length > 0 ? record : (record ?? recent);
    const before = known?.slots.find((slot) => slot.name === name);
    const word = wanted?.names.get(name);
    const asks = word?.word === "used" || word?.word === "new";
    const server =
      servers.find((s) => encodeURIComponent(s.id) === before?.id) ??
      servers.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))[0];

    if (server !== undefined) {
      const id = encodeURIComponent(server.id);
      const same = before?.id === id;
      const created = seconds(server.createdAt);
      // The record says that a create may have made one, so this one came of it.
      const ours =
        !same &&
        before?.since !== undefined &&
        ["asked", "unsure", "waiting"].includes(before.state) &&
        created !== undefined &&
        created >= before.since - 5 * 60;
      const usedBefore = same ? before.used : !ours;
      const ready = server.ready && (server.unfit !== true || usedBefore);
      const used = ready || usedBefore;
      const age =
        now === undefined || created === undefined ? undefined : Math.max(0, now - created);
      const givenUp = word?.word === "failed" && word.id === id;
      const stuck =
        !ready &&
        !used &&
        age !== undefined &&
        age >= READY_WITHIN_SEC &&
        servers.length === 1;
      const resting = same && ["spare", "down", "leaving"].includes(before.state);
      // A name outside the recipe is one the controller can't speak for, unless it did before.
      const spoken =
        own !== undefined ||
        !used ||
        (same && ["spare", "leaving", "deleting"].includes(before.state));
      const dropped = wanted !== undefined && word === undefined && spoken;
      const paidUp = recipe.startedHours
        ? age !== undefined && age % HOUR >= LAST_MINUTES.from && age % HOUR < LAST_MINUTES.to
        : resting &&
          now !== undefined &&
          before.since !== undefined &&
          now - before.since >= SPARE_SEC;
      const due =
        wanted !== undefined && (wanted.remove || givenUp || stuck || (dropped && used && paidUp));
      const slot: PoolSlotRecord = {
        name,
        state: "ready",
        id,
        used,
        created,
        since: same ? before.since : undefined,
        until: undefined,
        fails: before?.fails ?? 0,
      };
      slots.push(slot);
      if (same && before.state === "deleting") {
        slot.state = "deleting";
        if (wanted !== undefined) deletes.push(slot);
      } else if (due && same && before.state === "leaving") {
        slot.state = "deleting";
        if (givenUp || stuck) {
          slot.fails += 1;
          refuse(
            `create:${name}`,
            givenUp
              ? `The server made for ${name} never answered, so it is deleted and made again later. If this comes back, look at its console at ${at}.`
              : `The server made for ${name} wasn't ready after ${READY_WITHIN_SEC / 60} minutes, so it is deleted and made again later. If this comes back, look at ${at}'s status page.`,
          );
        }
        deletes.push(slot);
      } else if (due) {
        mark(slot, "leaving");
        if (!resting) slot.since = now;
      } else {
        if (ready) {
          slot.state =
            dropped || (wanted === undefined && same && before.state === "spare")
              ? "spare"
              : "ready";
          // Only the controller's own look says that it isn't one more create that came to nothing.
          if (word?.word === "used" || word?.word === "gone") slot.fails = 0;
        } else {
          slot.state = used ? "down" : "making";
        }
        if (!same || before.state !== slot.state) slot.since = now;
        if (slot.state === "making") {
          unfinished(`making:${name}`, `The server for ${name} isn't ready yet.`);
        } else if (slot.state === "down") {
          const stays = dropped
            ? `Nothing needs it, so OpsCrew deletes it ${recipe.startedHours ? "at the end of its paid hour" : "in a few minutes"}.`
            : `OpsCrew keeps it, as a copy may have work there. Start it at ${at}, or delete it there${own === undefined ? "" : ": a new one is made when it is needed"}.`;
          refuse(`down:${name}`, `The server of ${name} was made and doesn't run. ${stays}`);
        }
      }
      // A create that failed isn't over while a server of it costs money and serves nothing.
      if (slot.fails > 0 && !result.troubles.some((t) => t.key === `create:${name}`)) {
        result.still.push(`create:${name}`);
      }
      if (servers.length > 1) {
        refuse(
          `twice:${name}`,
          `${at} has ${servers.length} servers for ${name}. OpsCrew deletes them once ${name} isn't needed. To end it sooner, delete at ${at} the one without the app.`,
        );
      }
      if (!spoken && wanted?.remove !== true) {
        refuse(
          `stranger:${name}`,
          `${name} is a server of this pool that the approved plan doesn't have. OpsCrew keeps it, as a copy may run there, and it costs money. If nothing you need runs on it, delete it at ${at}.`,
        );
      } else if (
        own !== undefined &&
        (server.serverType !== own.serverType || server.location !== recipe.location)
      ) {
        refuse(
          `other:${name}`,
          `The server of ${name} is a ${server.serverType} in ${server.location}, and the approved plan has a ${own.serverType} in ${recipe.location}. It is made anew once it isn't needed. To change it sooner, delete it at ${at}.`,
        );
      }
      continue;
    }

    // No server under this name.
    const slot: PoolSlotRecord = before
      ? { ...before }
      : {
          name,
          // A whole record without the name: the slot is new. Without one, nobody knows what it had.
          state: known === undefined ? unlisted : "none",
          id: undefined,
          used: false,
          created: undefined,
          since: now,
          until:
            known === undefined && now !== undefined
              ? now + (recipe.startedHours ? HOUR : UNSEEN_SEC)
              : undefined,
          fails: 0,
        };
    slots.push(slot);
    const remains = resources.filter((r) => r.name === name);
    const left = remains.length > 0;
    const cleared =
      wanted !== undefined &&
      (word === undefined || word.word === "gone") &&
      (wanted.remove ||
        own !== undefined ||
        !slot.used ||
        before === undefined ||
        ["deleting", "none"].includes(before.state));
    if (left && cleared) {
      // An address or a disk that a create or a delete left. No copy can be here.
      if (slot.fails > 0) result.still.push(`create:${name}`);
      if (before?.state === "deleting") {
        deletes.push(slot);
      } else {
        // The id of a slot that was asked for is the run's, not a server's.
        if (slot.state === "asked") slot.id = undefined;
        mark(slot, "deleting");
      }
      continue;
    }
    if (left && wanted === undefined) {
      // Its delete goes on once the controller says what it uses. Until then it is as unfinished as before.
      result.still.push(`delete:${name}`);
      if (before?.state === "deleting") {
        if (slot.fails > 0) result.still.push(`create:${name}`);
        continue;
      }
    }
    if (left && wanted !== undefined && own === undefined) {
      // Its server was deleted at the provider, and nothing here will ever need its name again.
      refuse(
        `stranger:${name}`,
        `The approved plan doesn't have ${name}. Its server is gone, and ${at} still lists ${kinds(remains)} of it, which costs money. Delete it at ${at}.`,
      );
    }
    if (before !== undefined && HAS_SERVER.includes(before.state)) {
      // Only a server that this program deleted is gone at once: a list of another project is empty too.
      const deleted = before.state === "deleting" && unlisted !== "unsure";
      if (deleted && !left) {
        result.notes.push({ action: "server-deleted", reason: `Deleted the server of ${name}.` });
      }
      const vanished = !deleted || lateServer(before);
      slot.until = freeAgain(slot, vanished);
      slot.state = vanished ? "unsure" : "waiting";
      slot.since = now;
      continue;
    }
    if (record === undefined && wanted?.remove === true && !left) {
      slot.state = "unsure";
      slot.since = now;
      continue;
    }
    if (slot.state === "asked") {
      if (slot.fails > 0) result.still.push(`create:${name}`);
      const mine = slot.id === run;
      const within = wanted?.remove === true ? VANISHED_SEC : UNSEEN_SEC;
      const unseen = now !== undefined && slot.since !== undefined && now - slot.since >= within;
      slot.since ??= now;
      if (wanted === undefined || !(mine || unseen)) continue;
      if (own !== undefined && asks) {
        create = slot;
        continue;
      }
      slot.state = "none";
      slot.since = now;
    }
    if (now !== undefined) {
      if (slot.state === "waiting") slot.until ??= now + (recipe.startedHours ? HOUR : UNSEEN_SEC);
      if (slot.state === "unsure" && slot.fails > 0) slot.until ??= now + retryAfter(slot.fails);
      if (slot.state === "unsure" && slot.since === undefined) {
        // It left the list while nothing said what time it was.
        slot.since = now;
        slot.until ??= now + VANISHED_SEC;
      }
      const unseenFor =
        slot.id === undefined && wanted?.remove === false ? UNSEEN_SEC : VANISHED_SEC;
      if (left && slot.state !== "unsure") {
        slot.state = "unsure";
        slot.since = now;
      } else if (!left && slot.state === "unsure" && now - (slot.since ?? now) >= unseenFor) {
        slot.state = "waiting";
        slot.since = now;
      }
      if (slot.state === "waiting" && now >= (slot.until ?? now)) {
        slot.state = "none";
        slot.since = now;
        slot.until = undefined;
      }
    }
    const age = now === undefined || slot.since === undefined ? 0 : now - slot.since;
    if (slot.state === "none" && age >= HOUR) slot.fails = 0;
    // The controller asks again within a few runs, or nobody needs the server any more.
    if (slot.fails > 0 && (slot.state !== "none" || asks || age < VANISHED_SEC)) {
      result.still.push(`create:${name}`);
    }
  }

  for (const slot of deletes) {
    const { name } = slot;
    try {
      const remains = await api.delete(name);
      if (remains.length > 0) {
        unfinished(
          `delete:${name}`,
          `The server of ${name} is being deleted, and ${at} still lists ${kinds(remains)} of it. If it stays, delete it at ${at}: it costs money.`,
        );
        continue;
      }
      result.notes.push({ action: "server-deleted", reason: `Deleted the server of ${name}.` });
      slot.until = freeAgain(slot, lateServer(slot));
      slot.state = lateServer(slot) ? "unsure" : "waiting";
      slot.since = now;
    } catch (error) {
      refuse(
        `delete:${name}`,
        `The server of ${name} couldn't be deleted, and is tried again every minute: ${why(error)} If it stays, delete it at ${at}: it costs money.`,
      );
    }
  }

  // One create at a time, and only after its mark was written.
  if (create !== undefined) {
    await make(create);
  } else if (wanted !== undefined) {
    const free = ({ state, until }: PoolSlotRecord) =>
      state === "none" || (state === "unsure" && now !== undefined && now >= (until ?? now));
    const next = slots.find(
      (slot) =>
        free(slot) &&
        ["used", "new"].includes(wanted.names.get(slot.name)?.word ?? "") &&
        recipe.slots.some((own) => own.name === slot.name),
    );
    if (next !== undefined && !slots.some((slot) => slot.state === "asked")) {
      mark(next, "asked");
      next.id = run;
      next.used = false;
      next.created = undefined;
      next.since = now;
      next.until = undefined;
    }
  }

  async function make(slot: PoolSlotRecord): Promise<void> {
    const { name } = slot;
    const own = recipe.slots.find((item) => item.name === name) as PoolRecipe["slots"][number];
    try {
      const count = allServers.length;
      if (count >= recipe.slots.length) {
        throw new Refusal(
          "refused-state",
          `the pool has ${count} servers already, as many as the approved plan allows.`,
        );
      }
      const userData = await input.firstBoot(name);
      if (userData === undefined || userData === "") {
        throw new Refusal(
          "refused-state",
          "app has no first-boot data for it. Run `npx opscrew provision`, which makes it.",
        );
      }
      await checkPrice(own);
      const made = await api.create({ name, serverType: own.serverType, userData });
      slot.id = encodeURIComponent(made.id);
      slot.created = seconds(made.createdAt);
      slot.used = made.ready && made.unfit !== true;
      slot.state = slot.used ? "ready" : "making";
      slot.since = now;
      slot.until = undefined;
      result.notes.push({
        action: "server-made",
        reason: `Made a ${made.serverType} in ${made.location} for ${name}.`,
      });
    } catch (error) {
      slot.fails += 1;
      slot.id = undefined;
      // Refused here, the provider wasn't asked for anything.
      const asked = !(error instanceof Refusal) || resources.some((r) => r.name === name);
      slot.state = asked ? "unsure" : "waiting";
      slot.since = now;
      let wait = retryAfter(slot.fails);
      const madeAt = error instanceof UnusableServerError ? seconds(error.madeAt) : undefined;
      // It made a server and deleted it again: the next one before the end of that hour costs another.
      if (recipe.startedHours && madeAt !== undefined && now !== undefined) {
        wait = Math.max(wait, paidUntil(madeAt, now) - now);
      }
      slot.until = now === undefined ? undefined : now + wait;
      refuse(
        `create:${name}`,
        `No server could be made for ${name}: ${why(error)} OpsCrew tries again in ${Math.ceil(wait / 60)} minutes if it is still needed.`,
        error instanceof Refusal ? error.action : "refused-state",
      );
    }
  }

  /** The price now, against the approved one, right before the create. */
  async function checkPrice(own: PoolRecipe["slots"][number]): Promise<void> {
    const approved = own.hourlyPrice;
    let price: Money | undefined;
    try {
      price = await api.hourlyPrice(own.serverType);
    } catch (error) {
      throw new Refusal(
        "refused-budget",
        `the price of a ${own.serverType} can't be read, so it can't be compared with the approved one: ${why(error)}`,
      );
    }
    if (price === undefined) {
      if (!recipe.apiPrices) return;
      throw new Refusal("refused-budget", `${at} gave no price for a ${own.serverType}.`);
    }
    if (price.currency !== approved.currency || !(price.amount <= approved.amount)) {
      throw new Refusal(
        "refused-budget",
        `an hour of a ${own.serverType} now costs ${money(price)}, and you approved ${money(approved)}. Run \`npx opscrew design\` and \`npx opscrew provision\` to see the new price and approve it.`,
      );
    }
  }

  const kept = slots.filter(
    (slot) =>
      slot.state !== "none" || slot.fails > 0 || recipe.slots.some((own) => own.name === slot.name),
  );
  result.slots = poolSlotsText({ boot, listed: resources.length, readAt: now, slots: kept });
  return result;
}

/** When the last hour started of a server that was made at `created` and is deleted by `now` is over. */
function paidUntil(created: number, now: number): number {
  const hours = Math.max(1, Math.ceil((now + MARGIN_SEC - created) / HOUR));
  return created + hours * HOUR + MARGIN_SEC;
}

function retryAfter(fails: number): number {
  return RETRY_AFTER_SEC[Math.min(fails, RETRY_AFTER_SEC.length) - 1] ?? 0;
}
