/**
 * `status`'s scaling controller section (Feature 058, ADR 0042 D9 & Decision 7): reads the
 * target's `/srv/apps/<app>/.controllers/` state, pause marker, recipe hashes and `actions.log`
 * over `status`'s existing read-only SSH path (never adding a credential or reading secrets),
 * deduplicates new actions by `(time, holder, controller, action)` and copies each once into the
 * user's local audit log via `recordCrashLoopAudit` / `recordAutoscaleAudit`, and formats the
 * per-controller summary.
 */
import { join } from "node:path";
import type { ServerPoolApi } from "@opscrew/contracts";
import {
  bootIdOf,
  type PoolRecipe,
  PoolRecipeSchema,
  type PoolSlotState,
  parsePoolSlots,
} from "@opscrew/controllers";
import {
  errorText,
  formatMoney,
  isUserFacingError,
  listText,
  type ProjectPaths,
  plural,
  writeFileAtomic,
} from "@opscrew/core";
import {
  appDir,
  CONTROLLER_STALE_SECONDS,
  CONTROLLER_WAITS,
  CONTROLLER_WAITS_SECONDS,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, onOneServer, POOL_HOURS_A_MONTH } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { roundCents } from "../design/cost";
import { commandFlags } from "../environments/choice";
import { reprobeAutoscalePoolToken } from "../provision/autoscale-pool";
import { shortImage } from "../rollback/versions";
import { recordAutoscaleAudit, recordCrashLoopAudit } from "../scaling";
import { readValidJson } from "../shared/files";
import { leftPoolLine, unreadPoolLine } from "../shared/pool-record";
import { appServerCommand, sections } from "./resources";
import type { ComponentStatusOptions } from "./run";

/**
 * The controllers supported under `/srv/apps/<app>/.controllers/`. `pool` makes and deletes the
 * servers on demand that `autoscale` asks for (feature 100).
 */
export const CONTROLLER_NAMES = ["crash-loop", "autoscale", "pool"] as const;
export type ControllerName = (typeof CONTROLLER_NAMES)[number];

/** Actions in `.controllers/actions.log` that always open an owner alert (ADR 0042 D9). */
export const CONTROLLER_ALERT_ACTIONS = [
  "rollback-once",
  "stop-schema-unknown",
  "stop-invalid-target",
  "disarmed",
  "already-rolled-back",
  "recipe-changed",
  "refused-state",
  "refused-budget",
] as const;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;

/** Strips ASCII control characters (including ANSI escape sequences' ESC) from server-supplied strings. */
function stripControlChars(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal control characters from untrusted server text.
  return value.replace(/[\u0000-\u001f\u007f]/g, "");
}

/** One JSONL line of `/srv/apps/<app>/.controllers/actions.log` (ADR 0042 D9). */
export const ControllerActionEntrySchema = z.object({
  time: z.string().regex(ISO_UTC),
  controller: z.enum(CONTROLLER_NAMES),
  recipeHash: z.string().regex(SHA256_HEX),
  action: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/),
  reason: z.string().max(500).transform(stripControlChars),
  copies: z.array(z.string().min(1).max(64)).optional(),
  from: z.string().max(256).optional(),
  to: z.string().max(256).optional(),
  holder: z.string().min(1).max(128).transform(stripControlChars),
  alertOwner: z.boolean().optional(),
});
export type ControllerActionEntry = z.infer<typeof ControllerActionEntrySchema>;

/** `/srv/apps/<app>/.controllers/crash-loop.state.json`. Accepts both `armed` and `disarmed`. */
const CrashLoopStateFileSchema = z.object({
  armed: z.boolean().optional(),
  disarmed: z.boolean().optional(),
  disarmedReason: z.string().max(500).transform(stripControlChars).optional(),
  lastRollbackAt: z.string().regex(ISO_UTC).optional(),
  rolledBackReleases: z.array(z.string().max(256)).optional(),
});

/** `/srv/apps/<app>/.controllers/autoscale.state.json`. */
const AutoscaleStateFileSchema = z.object({
  armed: z.boolean().optional(),
  disarmed: z.boolean().optional(),
  disarmedReason: z.string().max(500).transform(stripControlChars).optional(),
  activeStatelessCopies: z.array(z.string().min(1).max(64)).optional(),
  activeCopies: z.array(z.string().min(1).max(64)).optional(),
  lastScaleAtMs: z.number().finite().nonnegative().optional(),
  cooldownSeconds: z.number().int().nonnegative().optional(),
  /** Each scaled worker (feature 100), in the plan's order. */
  workers: z
    .array(
      z.object({
        worker: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
        activeCopies: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)).max(50),
        draining: z
          .string()
          .regex(/^[a-z][a-z0-9-]{0,63}$/)
          .optional(),
        scaledAtMs: z.number().finite().nonnegative().optional(),
        lastChange: z.enum(["start", "stop"]).optional(),
        backlog: z.number().finite().nonnegative().optional(),
        readAtMs: z.number().finite().nonnegative().optional(),
        silent: z
          .string()
          .regex(/^[a-z][a-z0-9-]{0,63}$/)
          .optional(),
      }),
    )
    .max(10)
    .optional(),
});

/** What the recipe says of the servers the controller creates (`poolMode: "on-demand"`). */
const RecipePricingSchema = z.object({
  provider: z.string().regex(/^[a-z0-9-]{1,64}$/),
  serverType: z.string().regex(/^[A-Za-z0-9._/-]{1,64}$/),
  unitMonthlyCost: z.number().finite().positive(),
  currency: z.enum(["EUR", "USD"]),
});

/** Minimal non-secret fields read from `.controllers/autoscale.json` for display. */
const AutoscaleRecipeHintSchema = z.object({
  cooldownSeconds: z.number().int().nonnegative().optional(),
  policy: z.object({ poolMode: z.string().optional() }).optional().catch(undefined),
  pricing: RecipePricingSchema.optional().catch(undefined),
  pricingAsOf: z
    .string()
    .regex(/^\d{4}-\d\d-\d\d/)
    .optional()
    .catch(undefined),
  workers: z
    .object({
      policy: z.object({
        poolMode: z.string().optional(),
        workers: z.array(
          z.object({ worker: z.string(), cooldownSeconds: z.number().int().nonnegative() }),
        ),
      }),
    })
    .optional(),
});

/** One scaled worker as `status` shows it: where its copies run and what it last read. */
export interface ScaledWorkerSummary {
  worker: string;
  /** Servers whose copy runs, `app` included. */
  activeCopies: string[];
  /** The server whose copy got its stop and is finishing its job. */
  draining?: string;
  /** The server that didn't answer the last run, so more copies may run than `activeCopies` says. */
  silent?: string;
  /** The last backlog reading; absent when the last one failed. */
  backlog?: number;
  readAt?: string;
  cooldownLeftSeconds?: number;
  /** When the last copy of it started or stopped. */
  lastScaleAt?: string;
}

/** A server on demand as the program that makes it last wrote it down (`.controllers/pool.slots`). */
export interface PoolServerSummary {
  name: string;
  state: Exclude<PoolSlotState, "none">;
  /** Since when, by the provider's clock. */
  since?: string;
  /** No new one is made before this. */
  until?: string;
}

/**
 * The servers the controller created that run now (feature 100): the user pays for each while it
 * runs. `opscrew secure` and the scheduled disk check don't look at them.
 */
export interface ServersOnDemand {
  /** Their names, in the order they start. */
  servers: string[];
  /** Where they are and their type, as the approved recipe says. */
  provider?: string;
  serverType?: string;
  /** What one costs when it runs a whole month; absent when the recipe has no price for it. */
  monthlyEach?: { amount: number; currency: "EUR" | "USD" };
  /** The date of that price. */
  asOf?: string;
  /** What all of `servers` cost at most in a whole month, at the prices approved for each. */
  monthlyAll?: { amount: number; currency: "EUR" | "USD" };
}

/** `/srv/apps/<app>/.controllers/paused`. */
export const ControllerPauseFileSchema = z.object({
  fromDigest: z.string().max(256).optional(),
  toDigest: z.string().max(256).optional(),
  pausedAt: z.string().regex(ISO_UTC).optional(),
  reason: z.string().max(500).transform(stripControlChars).optional(),
});
export type ControllerPauseFile = z.infer<typeof ControllerPauseFileSchema>;

/** Machine-local record of approved controller recipe SHA-256 hashes (`.opscrew/controllers.json`). */
const ApprovedControllerHashesSchema = z.object({
  "crash-loop": z.string().regex(SHA256_HEX).optional(),
  autoscale: z.string().regex(SHA256_HEX).optional(),
  pool: z.string().regex(SHA256_HEX).optional(),
});
export type ApprovedControllerHashes = z.infer<typeof ApprovedControllerHashesSchema>;

/** Machine-local deduplication cursor for target-originated audit log entries. */
const AuditSeenStoreSchema = z.object({
  version: z.literal(1),
  seen: z.array(z.string()),
});

/** The latest time a JavaScript date holds, in milliseconds. */
const MAX_DATE_MS = 8.64e15;

/** Maximum `(time, holder)` keys retained in the local deduplication cursor. */
const MAX_SEEN_KEYS = 2000;

/** The mark a controller's last run left on the server (ADR 0042, "one hold", point 3). */
export interface ControllerLastRun {
  at: string;
  /** `ok`, `new` (installed, not run yet) or why it did nothing, a key of `CONTROLLER_WAITS`. */
  result: string;
  /** Since when it gives that result. */
  since: string;
  /** `stale`: it doesn't run; `waits`: it has done nothing for too long. Absent when all is well. */
  alert?: "stale" | "waits";
}

/** Status of one controller on the app's primary server (ADR 0042 D9). */
export interface ControllerStateSummary {
  controller: ControllerName;
  state: "armed" | "disarmed" | "paused";
  armed: boolean;
  paused: boolean;
  disarmedReason?: string;
  lastRollbackAt?: string;
  rolledBackReleases?: string[];
  pause?: ControllerPauseFile;
  installedRecipeHash?: string;
  approvedRecipeHash?: string;
  recipeHashMatches?: boolean;
  /** Absent when the installed controller is an older OpsCrew's, which leaves no mark. */
  lastRun?: ControllerLastRun;
  activeCopies?: string[];
  cooldownLeftSeconds?: number;
  /** When the autoscaler last started or stopped a web copy. */
  lastScaleAt?: string;
  /** The servers it created that run now; absent when it only uses servers that are kept. */
  onDemand?: ServersOnDemand;
  /** The autoscaler's workers (feature 100); absent without them. */
  workers?: ScaledWorkerSummary[];
  /** The servers on demand that exist or that wait; only for `pool`. */
  pool?: PoolServerSummary[] | "unreadable";
  openAlert?: ControllerActionEntry;
  /** Up to the last 5 actions recorded for this controller in `actions.log`, newest first. */
  recentActions: ControllerActionEntry[];
}

/** Combined controller status returned by `componentStatusReport` and surfaced in CLI/MCP JSON. */
export interface ControllersStatus {
  controllers: ControllerStateSummary[];
  /** Number of new target-originated actions copied into the local audit log during this read. */
  syncedAuditCount: number;
  /** Alert set when read-only re-probing of an on-demand pool's controller token detects foreign resources or fails. */
  poolIsolationAlert?: string;
  /** Informational note when on-demand pool token re-probing was skipped (e.g. token not set locally). */
  poolIsolationNote?: string;
}

/** Mark before each section printed by {@link CONTROLLERS_READ_SNIPPET} and {@link controllersCommand}. */
export const CONTROLLERS_MARK = "==opscrew-controllers:";

/**
 * Bounded, read-only POSIX shell snippet appended to `deploysCommand` (from `/srv/apps/<app>`) so
 * `status` reads `.controllers/` in the same SSH connection without adding a second connection or
 * touching `.env`, `app.env`, or any credential.
 */
export const CONTROLLERS_READ_SNIPPET = [
  "if [ -d .controllers ]; then",
  `echo '${CONTROLLERS_MARK}present';`,
  `echo '${CONTROLLERS_MARK}crash-loop-hash';`,
  'if [ -f .controllers/crash-loop.json ]; then sha256sum .controllers/crash-loop.json 2>/dev/null | cut -d " " -f 1; fi;',
  `echo '${CONTROLLERS_MARK}autoscale-hash';`,
  'if [ -f .controllers/autoscale.json ]; then sha256sum .controllers/autoscale.json 2>/dev/null | cut -d " " -f 1; fi;',
  `echo '${CONTROLLERS_MARK}crash-loop-state';`,
  'if [ -f .controllers/crash-loop.state.json ]; then head -c 16384 .controllers/crash-loop.state.json 2>/dev/null; echo ""; fi;',
  `echo '${CONTROLLERS_MARK}autoscale-state';`,
  'if [ -f .controllers/autoscale.state.json ]; then head -c 16384 .controllers/autoscale.state.json 2>/dev/null; echo ""; fi;',
  `echo '${CONTROLLERS_MARK}autoscale-recipe';`,
  'if [ -f .controllers/autoscale.json ]; then head -c 16384 .controllers/autoscale.json 2>/dev/null; echo ""; fi;',
  `echo '${CONTROLLERS_MARK}paused-present';`,
  "if [ -f .controllers/paused ]; then echo yes; fi;",
  `echo '${CONTROLLERS_MARK}paused';`,
  'if [ -f .controllers/paused ]; then head -c 8192 .controllers/paused 2>/dev/null; echo ""; fi;',
  `echo '${CONTROLLERS_MARK}active-copies';`,
  "if [ -f .controllers/active-copies ]; then head -n 64 .controllers/active-copies 2>/dev/null; fi;",
  `echo '${CONTROLLERS_MARK}runs';`,
  'date -u +%s; for c in crash-loop autoscale pool; do if [ -f .controllers/$c.run ]; then echo "$c $(head -c 80 .controllers/$c.run 2>/dev/null | head -n 1)"; fi; done;',
  "if [ -f .controllers/pool.json ]; then",
  `echo '${CONTROLLERS_MARK}pool-hash';`,
  'sha256sum .controllers/pool.json 2>/dev/null | cut -d " " -f 1;',
  `echo '${CONTROLLERS_MARK}pool-recipe';`,
  'head -c 32768 .controllers/pool.json 2>/dev/null; echo "";',
  `echo '${CONTROLLERS_MARK}pool-boot';`,
  'head -n 1 /proc/sys/kernel/random/boot_id 2>/dev/null; echo "";',
  `echo '${CONTROLLERS_MARK}pool-slots';`,
  // The next mark keeps a line of its own, also after a file that was cut short.
  "awk 1 .controllers/pool.slots 2>/dev/null; fi;",
  `echo '${CONTROLLERS_MARK}actions';`,
  "if [ -f .controllers/actions.log ]; then tail -n 200 .controllers/actions.log 2>/dev/null; fi;",
  `else echo '${CONTROLLERS_MARK}absent'; fi`,
].join(" ");

/**
 * Fixed, bounded, read-only shell command reading `/srv/apps/<app>/.controllers/`: recipe hashes,
 * controller state files, pause marker, active copies list, and the last 200 lines of
 * `actions.log`. Never reads `.env`, `app.env`, or any credential.
 */
export function controllersCommand(plan: DeployPlan): string {
  return `cd ${appDir(plan)} 2> /dev/null || exit 3; ${CONTROLLERS_READ_SNIPPET}; true`;
}

/** Parses `.controllers/actions.log` JSONL text, skipping blank or malformed lines. */
export function parseControllerActionsLog(text: string): ControllerActionEntry[] {
  const entries: ControllerActionEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const result = ControllerActionEntrySchema.safeParse(parsed);
    if (result.success) entries.push(result.data);
  }
  return entries;
}

/** True when an action line from `actions.log` should alert the owner (ADR 0042 D9). */
export function isControllerAlertAction(
  entry: Pick<ControllerActionEntry, "action" | "alertOwner">,
): boolean {
  return (
    entry.alertOwner === true ||
    (CONTROLLER_ALERT_ACTIONS as readonly string[]).includes(entry.action)
  );
}

/**
 * Returns the latest unresolved alerting action for `controller` (or across all controllers when
 * omitted). An alert stays open while the controller's latest recorded line in `actions.log` is
 * alert-worthy; a subsequent non-alerting line for that controller resolves it.
 */
export function openControllerAlert(
  entries: readonly ControllerActionEntry[],
  controller?: ControllerName,
): ControllerActionEntry | undefined {
  if (controller !== undefined) {
    const latest = entries.findLast((entry) => entry.controller === controller);
    return latest !== undefined && isControllerAlertAction(latest) ? latest : undefined;
  }
  const latestByController = new Map<ControllerName, ControllerActionEntry>();
  for (const entry of entries) {
    latestByController.set(entry.controller, entry);
  }
  let newest: ControllerActionEntry | undefined;
  for (const entry of latestByController.values()) {
    if (!isControllerAlertAction(entry)) continue;
    if (newest === undefined || entry.time >= newest.time) newest = entry;
  }
  return newest;
}

/** Parses JSON from joined section lines; returns `undefined` when empty or invalid. */
function parseJsonSection<T extends z.ZodType>(
  lines: readonly string[] | undefined,
  schema: T,
): z.output<T> | undefined {
  const text = lines?.join("\n").trim() ?? "";
  if (text === "") return undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Extracts a valid 64-char SHA-256 hex digest from a section's first line. */
function parseHashSection(lines: readonly string[] | undefined): string | undefined {
  const value = lines?.[0]?.trim().toLowerCase();
  return value !== undefined && SHA256_HEX.test(value) ? value : undefined;
}

/**
 * Each controller's last run from the `runs` section: the server's clock, then its mark. Both
 * limits are the scheduled check's, by the server's own clock.
 */
function lastRuns(lines: readonly string[] | undefined): Map<string, ControllerLastRun> {
  const runs = new Map<string, ControllerLastRun>();
  const now = Number(lines?.[0]?.trim());
  for (const line of lines?.slice(1) ?? []) {
    const match = /^([a-z-]+) (\d{1,12}) ([a-z][a-z-]{0,31}) (\d{1,12})$/.exec(line.trim());
    if (match === null) continue;
    const [, controller = "", at, result = "", since] = match;
    // The timers go on while the app is stopped on purpose, and then the runs do nothing.
    const waits = !["ok", "new", "refused", "stopped"].includes(result);
    const alert =
      now - Number(at) > CONTROLLER_STALE_SECONDS
        ? "stale"
        : waits && now - Number(since) > CONTROLLER_WAITS_SECONDS
          ? "waits"
          : undefined;
    const iso = (seconds: string | undefined) => new Date(Number(seconds) * 1000).toISOString();
    runs.set(controller, {
      at: iso(at),
      result,
      since: iso(since),
      ...(alert === undefined ? {} : { alert }),
    });
  }
  return runs;
}

/** `status`'s line on a controller's last run, with what to do when it doesn't run or waits for long. */
function lastRunLine(
  controller: ControllerName,
  run: ControllerLastRun | undefined,
  flags: string,
): string {
  const provision = `\`npx opscrew provision${flags}\``;
  if (run === undefined) return `    Last run: not known until ${provision} updates it`;
  const { at, result, since, alert } = run;
  const why = Object.hasOwn(CONTROLLER_WAITS, result) ? CONTROLLER_WAITS[result] : undefined;
  const said =
    result === "new"
      ? `none yet, installed ${formatUtc(at)}`
      : why === undefined
        ? `${formatUtc(at)}, ${result}`
        : `${formatUtc(at)}. It did nothing: ${why} (since ${formatUtc(since)})`;
  if (alert === undefined) return `    Last run: ${said}`;
  const todo =
    alert === "stale"
      ? `It last ran over ${CONTROLLER_STALE_SECONDS / 60} minutes ago, so it doesn't run now. ${provision} starts its timer again; on the server, \`systemctl status 'opscrew-${controller}@*'\` says why it stopped.`
      : `It has done nothing for over ${CONTROLLER_WAITS_SECONDS / 60} minutes.`;
  return `    Last run: ${said}. ${todo}`;
}

/** The states of a slot whose server exists, and is billed. */
const EXISTS: readonly PoolSlotState[] = [
  "making",
  "ready",
  "spare",
  "down",
  "leaving",
  "deleting",
];

/** The servers on demand from their program's own record and recipe, which know what exists. */
function poolServersNow(
  servers: readonly PoolServerSummary[],
  recipe: PoolRecipe,
): ServersOnDemand {
  const names = servers.filter((s) => EXISTS.includes(s.state)).map((s) => s.name);
  const prices = names.map((name) => recipe.slots.find((s) => s.name === name)?.hourlyPrice);
  const [first] = prices;
  const known = prices.every((price) => price !== undefined && price.currency === first?.currency);
  const hour = prices.reduce((sum, price) => sum + (price?.amount ?? 0), 0);
  return {
    servers: names,
    provider: recipe.provider,
    ...(first === undefined || !known
      ? {}
      : {
          monthlyAll: { amount: roundCents(hour * POOL_HOURS_A_MONTH), currency: first.currency },
        }),
  };
}

/** ` since <time>` and the like; empty without a time. */
const when = (word: string, time: string | undefined) =>
  time === undefined ? "" : ` ${word} ${formatUtc(time)}`;

/** What `status` says of each state. */
const POOL_WORDS: Record<PoolServerSummary["state"], (server: PoolServerSummary) => string> = {
  waiting: (s) => `none, and no new one${when("before", s.until) || " yet"}`,
  asked: () => "about to be made",
  unsure: (s) =>
    `making it failed or your provider doesn't list it any more, so something of it may be there and cost money; no new one${when("before", s.until) || " yet"}`,
  making: (s) => `being made${when("since", s.since)}`,
  ready: (s) => `ready${when("since", s.since)}`,
  spare: () => "ready, without a copy: it goes unless the app needs it soon",
  down: (s) => `made, but not running${when("since", s.since)}`,
  leaving: () => "about to be deleted",
  deleting: (s) => `being deleted${when("since", s.since)}`,
};

/** `status`'s line on the servers on demand. */
function poolLine(pool: PoolServerSummary[] | "unreadable"): string {
  if (pool === "unreadable") {
    return "    Servers: not known: .controllers/pool.slots is missing, damaged or from before the server's last restart. Its program writes it again when it next runs; until then, look at your provider for what exists.";
  }
  if (pool.length === 0) return "    Servers: none now, so they cost nothing";
  return `    Servers: ${listText(pool.map((s) => `${s.name} (${POOL_WORDS[s.state](s)})`))}`;
}

/** The created servers among `active`, `app`'s copy left out, with the recipe's price for one. */
function serversOnDemand(
  active: readonly string[],
  recipe: z.output<typeof AutoscaleRecipeHintSchema>,
): ServersOnDemand {
  const { pricing, pricingAsOf } = recipe;
  return {
    servers: [...new Set(active)].filter((name) => name !== APP_SERVER),
    ...(pricing === undefined
      ? {}
      : {
          provider: pricing.provider,
          serverType: pricing.serverType,
          monthlyEach: { amount: roundCents(pricing.unitMonthlyCost), currency: pricing.currency },
          ...(pricingAsOf === undefined ? {} : { asOf: pricingAsOf }),
        }),
  };
}

/**
 * How many servers the autoscaler created run now and what they cost, for `status` and `advise`,
 * with what doesn't look at them.
 */
export function serversOnDemandText(o: ServersOnDemand): string {
  const count = o.servers.length;
  const what =
    count === 0
      ? "none run now, so they cost nothing now"
      : `${plural(count, "server")} ${count === 1 ? "runs" : "run"} now (${listText(o.servers)})`;
  const { monthlyEach: each, monthlyAll: all } = o;
  const dated = o.asOf === undefined ? "" : `, prices of ${o.asOf.slice(0, 10)}`;
  const cost =
    count === 0
      ? ""
      : all !== undefined
        ? `, each billed for the hours it runs: at most ${formatMoney(all)} for ${count === 1 ? "" : "all of them for "}a whole month`
        : each === undefined
          ? "; what they cost is not known: the installed recipe has no price for them"
          : `, each billed for the hours it runs: ${formatMoney(each)} for a whole month${count === 1 ? "" : `, ${formatMoney({ ...each, amount: each.amount * count })} for all of them`} (${o.serverType}${dated})`;
  return `Servers on demand: ${what}${cost}. \`opscrew secure\` and the scheduled disk check don't look at them: autoscaling deletes each one and makes a new one instead`;
}

/** Parses the stdout of {@link controllersCommand} into structured per-controller summaries. */
export function parseControllersOutput(
  stdout: string,
  input: { nowMs: number; approvedHashes?: ApprovedControllerHashes },
): { present: boolean; entries: ControllerActionEntry[]; controllers: ControllerStateSummary[] } {
  if (!stdout.includes(CONTROLLERS_MARK)) {
    return { present: false, entries: [], controllers: [] };
  }
  const parts = sections(stdout, CONTROLLERS_MARK);
  if (parts.has("absent") || !parts.has("present")) {
    return { present: false, entries: [], controllers: [] };
  }

  const entries = parseControllerActionsLog((parts.get("actions") ?? []).join("\n"));
  const crashLoopHash = parseHashSection(parts.get("crash-loop-hash"));
  const autoscaleHash = parseHashSection(parts.get("autoscale-hash"));
  const crashLoopState = parseJsonSection(parts.get("crash-loop-state"), CrashLoopStateFileSchema);
  const autoscaleState = parseJsonSection(parts.get("autoscale-state"), AutoscaleStateFileSchema);
  const autoscaleRecipe = parseJsonSection(
    parts.get("autoscale-recipe"),
    AutoscaleRecipeHintSchema,
  );
  const pause = parseJsonSection(parts.get("paused"), ControllerPauseFileSchema);
  const pausedPresent = parts.get("paused-present")?.[0]?.trim() === "yes";
  const activeCopiesFile = (parts.get("active-copies") ?? [])
    .map((line) => line.trim())
    .filter((line) => /^[a-z0-9][a-z0-9-]*$/.test(line));

  const poolHash = parseHashSection(parts.get("pool-hash"));
  const poolRecipe = parseJsonSection(parts.get("pool-recipe"), PoolRecipeSchema);
  const pool = poolSummary(parts.get("pool-slots"), parts.get("pool-boot"));

  const controllers: ControllerStateSummary[] = [];
  const runs = lastRuns(parts.get("runs"));
  const lastRun = (controller: ControllerName) => {
    const run = runs.get(controller);
    return run === undefined ? {} : { lastRun: run };
  };

  const crashEntries = entries.filter((entry) => entry.controller === "crash-loop");
  const paused = pausedPresent || pause !== undefined;
  const hasCrashLoop =
    crashLoopHash !== undefined ||
    crashLoopState !== undefined ||
    paused ||
    crashEntries.length > 0 ||
    input.approvedHashes?.["crash-loop"] !== undefined;

  if (hasCrashLoop) {
    const armed =
      crashLoopState?.armed !== undefined
        ? crashLoopState.armed
        : crashLoopState?.disarmed !== undefined
          ? !crashLoopState.disarmed
          : !paused;
    const state: ControllerStateSummary["state"] = paused ? "paused" : armed ? "armed" : "disarmed";
    const approvedRecipeHash = input.approvedHashes?.["crash-loop"];
    const openAlert = openControllerAlert(crashEntries, "crash-loop");
    controllers.push({
      controller: "crash-loop",
      state,
      armed,
      paused,
      ...(crashLoopState?.disarmedReason !== undefined
        ? { disarmedReason: crashLoopState.disarmedReason }
        : {}),
      ...(crashLoopState?.lastRollbackAt !== undefined
        ? { lastRollbackAt: crashLoopState.lastRollbackAt }
        : {}),
      ...(crashLoopState?.rolledBackReleases !== undefined
        ? { rolledBackReleases: crashLoopState.rolledBackReleases }
        : {}),
      ...(pause !== undefined ? { pause } : {}),
      ...(crashLoopHash !== undefined ? { installedRecipeHash: crashLoopHash } : {}),
      ...(approvedRecipeHash !== undefined ? { approvedRecipeHash } : {}),
      ...(crashLoopHash !== undefined && approvedRecipeHash !== undefined
        ? { recipeHashMatches: crashLoopHash === approvedRecipeHash }
        : {}),
      ...lastRun("crash-loop"),
      ...(openAlert !== undefined ? { openAlert } : {}),
      recentActions: crashEntries.slice(-5).reverse(),
    });
  }

  const autoscaleEntries = entries.filter((entry) => entry.controller === "autoscale");
  const hasAutoscale =
    autoscaleHash !== undefined ||
    autoscaleState !== undefined ||
    activeCopiesFile.length > 0 ||
    autoscaleEntries.length > 0 ||
    input.approvedHashes?.autoscale !== undefined;

  if (hasAutoscale) {
    const armed =
      autoscaleState?.armed !== undefined
        ? autoscaleState.armed
        : autoscaleState?.disarmed !== undefined
          ? !autoscaleState.disarmed
          : true;
    const state: ControllerStateSummary["state"] = armed ? "armed" : "disarmed";
    const approvedRecipeHash = input.approvedHashes?.autoscale;
    const activeCopies =
      activeCopiesFile.length > 0
        ? activeCopiesFile
        : (autoscaleState?.activeStatelessCopies ?? autoscaleState?.activeCopies);
    const cooldownSeconds = autoscaleState?.cooldownSeconds ?? autoscaleRecipe?.cooldownSeconds;
    const cooldownLeftSeconds =
      autoscaleState?.lastScaleAtMs !== undefined && cooldownSeconds !== undefined
        ? Math.max(
            0,
            Math.ceil((autoscaleState.lastScaleAtMs + cooldownSeconds * 1000 - input.nowMs) / 1000),
          )
        : undefined;
    const workers = autoscaleState?.workers?.map((entry): ScaledWorkerSummary => {
      const cooldown = autoscaleRecipe?.workers?.policy.workers.find(
        (w) => w.worker === entry.worker,
      )?.cooldownSeconds;
      return {
        worker: entry.worker,
        activeCopies: entry.activeCopies,
        ...(entry.draining !== undefined ? { draining: entry.draining } : {}),
        ...(entry.silent !== undefined ? { silent: entry.silent } : {}),
        ...(entry.backlog !== undefined ? { backlog: entry.backlog } : {}),
        ...(entry.readAtMs !== undefined && entry.readAtMs <= MAX_DATE_MS
          ? { readAt: new Date(entry.readAtMs).toISOString() }
          : {}),
        ...(entry.scaledAtMs !== undefined && entry.scaledAtMs <= MAX_DATE_MS
          ? { lastScaleAt: new Date(entry.scaledAtMs).toISOString() }
          : {}),
        // A sleeping worker's first copy doesn't wait for the cooldown its stop left.
        ...(entry.scaledAtMs !== undefined &&
        cooldown !== undefined &&
        !(entry.activeCopies.length === 0 && entry.lastChange === "stop")
          ? {
              cooldownLeftSeconds: Math.max(
                0,
                Math.ceil((entry.scaledAtMs + cooldown * 1000 - input.nowMs) / 1000),
              ),
            }
          : {}),
      };
    });
    const openAlert = openControllerAlert(autoscaleEntries, "autoscale");
    const lastScaleAtMs = autoscaleState?.lastScaleAtMs;
    const pools = [autoscaleRecipe?.policy, autoscaleRecipe?.workers?.policy];
    const onDemand =
      autoscaleRecipe === undefined ||
      !pools.some((each) => each?.poolMode === "on-demand") ||
      (poolRecipe !== undefined && pool === "unreadable")
        ? undefined
        : poolRecipe !== undefined && pool !== "unreadable"
          ? poolServersNow(pool, poolRecipe)
          : serversOnDemand(
              [
                ...(activeCopies ?? []),
                ...(workers ?? []).flatMap((w) => w.activeCopies),
                ...(workers ?? []).flatMap((w) => w.draining ?? []),
              ],
              autoscaleRecipe,
            );
    controllers.push({
      controller: "autoscale",
      state,
      armed,
      paused: false,
      ...(autoscaleState?.disarmedReason !== undefined
        ? { disarmedReason: autoscaleState.disarmedReason }
        : {}),
      ...(autoscaleHash !== undefined ? { installedRecipeHash: autoscaleHash } : {}),
      ...(approvedRecipeHash !== undefined ? { approvedRecipeHash } : {}),
      ...(autoscaleHash !== undefined && approvedRecipeHash !== undefined
        ? { recipeHashMatches: autoscaleHash === approvedRecipeHash }
        : {}),
      ...lastRun("autoscale"),
      ...(activeCopies !== undefined ? { activeCopies } : {}),
      ...(cooldownLeftSeconds !== undefined ? { cooldownLeftSeconds } : {}),
      ...(lastScaleAtMs !== undefined && lastScaleAtMs > 0 && lastScaleAtMs <= MAX_DATE_MS
        ? { lastScaleAt: new Date(lastScaleAtMs).toISOString() }
        : {}),
      ...(onDemand !== undefined ? { onDemand } : {}),
      ...(workers !== undefined ? { workers } : {}),
      ...(openAlert !== undefined ? { openAlert } : {}),
      recentActions: autoscaleEntries.slice(-5).reverse(),
    });
  }

  const poolEntries = entries.filter((entry) => entry.controller === "pool");
  const approvedPoolHash = input.approvedHashes?.pool;
  if (poolHash !== undefined || poolEntries.length > 0 || approvedPoolHash !== undefined) {
    const openAlert = openControllerAlert(poolEntries, "pool");
    controllers.push({
      controller: "pool",
      state: "armed",
      armed: true,
      paused: false,
      ...(poolHash !== undefined ? { installedRecipeHash: poolHash, pool } : {}),
      ...(approvedPoolHash !== undefined ? { approvedRecipeHash: approvedPoolHash } : {}),
      ...(poolHash !== undefined && approvedPoolHash !== undefined
        ? { recipeHashMatches: poolHash === approvedPoolHash }
        : {}),
      ...lastRun("pool"),
      ...(openAlert !== undefined ? { openAlert } : {}),
      recentActions: poolEntries.slice(-5).reverse(),
    });
  }

  return { present: true, entries, controllers };
}

/**
 * The `pool-slots` section, without the slots that are simply free. One from an earlier start of the
 * server (`pool-boot`) may have come back with an image of it, so it says nothing.
 */
function poolSummary(
  lines: readonly string[] | undefined,
  boot: readonly string[] | undefined,
): PoolServerSummary[] | "unreadable" {
  const record = parsePoolSlots(`${lines?.join("\n").trimEnd() ?? ""}\n`);
  if (record === undefined || record.boot !== bootIdOf(boot?.[0])) return "unreadable";
  const iso = (seconds: number | undefined) =>
    seconds === undefined || seconds * 1000 > MAX_DATE_MS
      ? undefined
      : new Date(seconds * 1000).toISOString();
  return record.slots.flatMap(({ name, state, since, until }) => {
    if (state === "none") return [];
    const [from, before] = [iso(since), iso(until)];
    return [
      {
        name,
        state,
        ...(from === undefined ? {} : { since: from }),
        ...(before === undefined ? {} : { until: before }),
      },
    ];
  });
}

/** Local state file storing approved controller recipe hashes. */
function approvedHashesFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "controllers.json");
}

/** Reads the locally recorded approved recipe hashes for this environment (empty if absent). */
export async function readApprovedControllerHashes(
  paths: Pick<ProjectPaths, "stateDir">,
): Promise<ApprovedControllerHashes> {
  return (await readValidJson(approvedHashesFile(paths), ApprovedControllerHashesSchema)) ?? {};
}

/** Records the approved recipe SHA-256 hash for a controller on this computer. */
export async function recordApprovedControllerHash(
  paths: Pick<ProjectPaths, "stateDir">,
  controller: ControllerName,
  recipeHash: string,
): Promise<void> {
  const existing = await readApprovedControllerHashes(paths);
  const next: ApprovedControllerHashes = { ...existing, [controller]: recipeHash };
  await writeFileAtomic(approvedHashesFile(paths), `${JSON.stringify(next, null, 2)}\n`);
}

/** Clears a controller's locally recorded approved recipe hash when the controller is removed. */
export async function clearApprovedControllerHash(
  paths: Pick<ProjectPaths, "stateDir">,
  controller: ControllerName,
): Promise<void> {
  const existing = await readApprovedControllerHashes(paths);
  if (existing[controller] === undefined) return;
  const next: ApprovedControllerHashes = { ...existing };
  delete next[controller];
  await writeFileAtomic(approvedHashesFile(paths), `${JSON.stringify(next, null, 2)}\n`);
}

/** Local state file recording `(time, holder)` keys already copied into the user's audit log. */
function auditSeenFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "controller-audit-seen.json");
}

/**
 * Deduplication key for a target action entry: `(time, holder, controller, action)` — a superset
 * of ADR 0042 D9's `(time, holder)` so two distinct actions recorded within the same second by one
 * invocation are never conflated.
 */
export function controllerActionDedupKey(
  entry: Pick<ControllerActionEntry, "time" | "holder" | "controller" | "action">,
): string {
  return `${entry.time}|${entry.holder}|${entry.controller}|${entry.action}`;
}

/**
 * Copies new target-originated controller actions from `entries` into `deps.audit` once,
 * deduplicating by `(time, holder, controller, action)` across runs using an atomically written
 * machine-local cursor in `.opscrew/` (best-effort across concurrent local processes).
 * Returns the count of newly appended entries.
 */
export async function syncControllerActionsToAudit(
  deps: Pick<PhaseDeps, "audit" | "paths" | "redactor">,
  plan: Pick<DeployPlan, "app" | "environment">,
  entries: readonly ControllerActionEntry[],
): Promise<number> {
  if (entries.length === 0) return 0;
  const stored = await readValidJson(auditSeenFile(deps.paths), AuditSeenStoreSchema);
  const seenList = stored?.seen ?? [];
  const seen = new Set(seenList);
  const policy = {
    app: plan.app.name,
    environment: plan.environment?.name ?? "prod",
  };
  let appended = 0;

  for (const entry of entries) {
    if (
      entry.action === "noop" ||
      (entry.controller === "autoscale" && entry.action === "cooldown")
    ) {
      continue;
    }
    const key = controllerActionDedupKey(entry);
    if (seen.has(key)) continue;
    const meta = {
      origin: "target" as const,
      at: entry.time,
      holder: deps.redactor.redact(entry.holder),
      recipeHash: entry.recipeHash,
    };
    const decision = { action: entry.action, reason: deps.redactor.redact(entry.reason) };
    if (entry.controller === "crash-loop") {
      await recordCrashLoopAudit(deps.audit, policy, decision, meta);
    } else if (entry.controller === "pool") {
      await deps.audit.append({
        at: meta.at,
        kind: "provider-call",
        actor: "opscrew",
        action: `pool:${decision.action}`,
        target: `${policy.app}:${policy.environment}`,
        decision: isControllerAlertAction(entry) ? "deny" : "allow",
        detail: `[target holder=${meta.holder} recipe=${meta.recipeHash.slice(0, 12)}] ${decision.reason}`,
      });
    } else {
      await recordAutoscaleAudit(deps.audit, policy, decision, meta);
    }
    seen.add(key);
    seenList.push(key);
    appended++;
  }

  if (appended > 0) {
    const bounded = seenList.length > MAX_SEEN_KEYS ? seenList.slice(-MAX_SEEN_KEYS) : seenList;
    await writeFileAtomic(
      auditSeenFile(deps.paths),
      `${JSON.stringify({ version: 1, seen: bounded }, null, 2)}\n`,
    );
  }
  return appended;
}

/** Formats a single action line for `opscrew status` human output. */
function formatActionLine(entry: ControllerActionEntry): string {
  const details: string[] = [];
  if (entry.from !== undefined && entry.to !== undefined) {
    details.push(`from ${shortImage(entry.from)} to ${shortImage(entry.to)}`);
  }
  if (entry.copies !== undefined && entry.copies.length > 0) {
    details.push(`copies: ${entry.copies.join(", ")}`);
  }
  const suffix = details.length === 0 ? "" : ` (${details.join("; ")})`;
  return `      ${formatUtc(entry.time)}  ${entry.action}  ${entry.reason}${suffix}`;
}

const CONTROLLER_TITLES: Record<ControllerName, string> = {
  "crash-loop": "Crash-loop rollback",
  autoscale: "Autoscaler",
  pool: "Servers on demand",
};

/** Formats the human-readable `Controllers` section for `opscrew status` and `opscrew_status`. */
export function controllerStatusLines(status: ControllersStatus, flags: string): string[] {
  if (
    status.controllers.length === 0 &&
    status.poolIsolationAlert === undefined &&
    status.poolIsolationNote === undefined
  ) {
    return [];
  }
  const lines: string[] = ["Controllers (read from the server now):"];
  for (const ctrl of status.controllers) {
    const title = CONTROLLER_TITLES[ctrl.controller];
    const stateWords =
      ctrl.paused && !ctrl.armed
        ? "paused and disarmed"
        : ctrl.paused
          ? "paused"
          : ctrl.armed
            ? ctrl.controller === "pool"
              ? "on"
              : "armed"
            : "disarmed";
    const reasonSuffix = ctrl.disarmedReason === undefined ? "" : ` (${ctrl.disarmedReason})`;
    lines.push(`  ${title}: ${stateWords}${reasonSuffix}`);

    if (ctrl.paused) {
      const since =
        ctrl.pause?.pausedAt === undefined ? "" : ` since ${formatUtc(ctrl.pause.pausedAt)}`;
      const reason = ctrl.pause?.reason === undefined ? "" : `: ${ctrl.pause.reason}`;
      lines.push(
        `    Paused${since}${reason}. Run \`npx opscrew rollback${flags} --resume\` once the fix is ready.`,
      );
    }

    if (ctrl.installedRecipeHash !== undefined) {
      const installedShort = `sha256:${ctrl.installedRecipeHash.slice(0, 12)}`;
      if (ctrl.approvedRecipeHash !== undefined) {
        const approvedShort = `sha256:${ctrl.approvedRecipeHash.slice(0, 12)}`;
        lines.push(
          ctrl.recipeHashMatches === true
            ? `    Recipe: ${installedShort} (matches approved recipe)`
            : `    Recipe: ${installedShort} (mismatch: approved ${approvedShort})`,
        );
      } else {
        lines.push(`    Recipe: ${installedShort} (approved hash not recorded on this computer)`);
      }
    } else if (ctrl.approvedRecipeHash !== undefined) {
      lines.push(
        `    Recipe: missing on server (approved sha256:${ctrl.approvedRecipeHash.slice(0, 12)})`,
      );
    }

    if (ctrl.installedRecipeHash !== undefined || ctrl.lastRun !== undefined) {
      lines.push(lastRunLine(ctrl.controller, ctrl.lastRun, flags));
    }

    if (ctrl.activeCopies !== undefined || ctrl.cooldownLeftSeconds !== undefined) {
      const parts: string[] = [];
      if (ctrl.activeCopies !== undefined) {
        parts.push(
          `Active copies: ${ctrl.activeCopies.length === 0 ? "none" : ctrl.activeCopies.join(", ")}`,
        );
      }
      if (ctrl.cooldownLeftSeconds !== undefined) {
        parts.push(
          ctrl.cooldownLeftSeconds === 0
            ? "cooldown: ready"
            : `cooldown left: ${ctrl.cooldownLeftSeconds}s`,
        );
      }
      lines.push(`    ${parts.join("; ")}`);
    }

    for (const w of ctrl.workers ?? []) {
      const parts = [
        `running on: ${w.activeCopies.length > 0 ? w.activeCopies.join(", ") : w.silent === undefined ? "none" : "not known"}`,
        ...(w.silent === undefined ? [] : [`${w.silent} doesn't answer`]),
        ...(w.draining === undefined ? [] : [`finishing its job on ${w.draining}`]),
        w.backlog === undefined
          ? "no valid backlog reading"
          : `backlog ${w.backlog}${w.readAt === undefined ? "" : ` at ${formatUtc(w.readAt)}`}`,
        ...(w.cooldownLeftSeconds === undefined || w.cooldownLeftSeconds === 0
          ? []
          : [`cooldown left: ${w.cooldownLeftSeconds}s`]),
      ];
      lines.push(`    Worker ${w.worker}: ${parts.join("; ")}`);
    }

    if (ctrl.onDemand !== undefined) lines.push(`    ${serversOnDemandText(ctrl.onDemand)}.`);
    if (ctrl.pool !== undefined) lines.push(poolLine(ctrl.pool));

    if (ctrl.openAlert !== undefined) {
      lines.push(
        `    Open alert: ${ctrl.openAlert.action} at ${formatUtc(ctrl.openAlert.time)}: ${ctrl.openAlert.reason}`,
      );
    } else {
      lines.push("    Open alert: none");
    }

    if (ctrl.recentActions.length > 0) {
      lines.push("    Last actions:");
      for (const action of ctrl.recentActions) {
        lines.push(formatActionLine(action));
      }
    }
  }
  if (status.poolIsolationAlert !== undefined) {
    lines.push(
      `  Pool token isolation alert: ${status.poolIsolationAlert} Remove the foreign resource(s) from the pool project or rotate the token with \`npx opscrew rotate${flags} controller-token\`.`,
    );
  } else if (status.poolIsolationNote !== undefined) {
    lines.push(`  Pool token isolation: ${status.poolIsolationNote}`);
  }
  return lines;
}

/** True when `plan` declares a scaling controller (forward-compatible with PR 3 / PR 6). */
function planHasController(plan: DeployPlan): boolean {
  const { scaling } = plan;
  return (
    scaling?.crashLoopRollback !== undefined ||
    scaling?.autoscale !== undefined ||
    scaling?.workerAutoscale !== undefined
  );
}

/**
 * Reads the scaling controllers' status from the app's primary server over `status`'s existing
 * read-only SSH path (or from `serverOutput` already read by `deploysCommand`, opening no second
 * connection), copies new actions once into the user's audit log, and returns both redacted
 * display lines and structured {@link ControllersStatus}.
 */
export async function controllerStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  optionsOrOutput: ComponentStatusOptions | string = {},
  poolOptions?: { pool?: ServerPoolApi | undefined },
): Promise<{ lines: string[]; controllers?: ControllersStatus }> {
  const report = await readControllerStatus(deps, plan, optionsOrOutput, poolOptions);
  // Servers on demand that no plan names any more: nothing else in the status would say so.
  const left = await leftPoolLine(deps, plan);
  if (left === undefined) return report;
  return { ...report, lines: [...report.lines, deps.redactor.redact(left)] };
}

/**
 * What this computer can say of the servers on demand while `app` couldn't be read: the pool on its
 * record, and what the provider answers about the pool's token. Nothing, and no question to the
 * provider, without a record.
 */
export async function unreadPoolReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { pool?: ServerPoolApi | undefined } = {},
): Promise<{ lines: string[]; controllers?: ControllersStatus }> {
  const read = await unreadPoolLine(deps, plan);
  if (read === undefined) return { lines: [] };
  const line = deps.redactor.redact(read);
  const isolation = await poolIsolation(deps, plan, options.pool);
  const { poolIsolationAlert, poolIsolationNote } = isolation;
  // A damaged record says the same in both.
  if ((poolIsolationAlert ?? poolIsolationNote ?? line) === line) return { lines: [line] };
  const status: ControllersStatus = { controllers: [], syncedAuditCount: 0, ...isolation };
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const [, ...isolationLines] = controllerStatusLines(status, flags);
  return {
    lines: [line, ...isolationLines.map((each) => deps.redactor.redact(each))],
    controllers: status,
  };
}

/** What the provider says about the pool's token, as an alert or a note; neither when it is fine. */
async function poolIsolation(
  deps: PhaseDeps,
  plan: DeployPlan,
  pool: ServerPoolApi | undefined,
): Promise<Pick<ControllersStatus, "poolIsolationAlert" | "poolIsolationNote">> {
  const probed = await reprobeAutoscalePoolToken(deps, plan, { pool });
  if (probed?.status === "failed") return { poolIsolationAlert: probed.detail };
  if (probed?.status === "skipped") return { poolIsolationNote: probed.reason };
  // A provider that can't be asked says nothing about the token (T10021).
  if (probed?.status === "error") return { poolIsolationNote: probed.detail };
  return {};
}

async function readControllerStatus(
  deps: PhaseDeps,
  plan: DeployPlan,
  optionsOrOutput: ComponentStatusOptions | string,
  poolOptions: { pool?: ServerPoolApi | undefined } | undefined,
): Promise<{ lines: string[]; controllers?: ControllersStatus }> {
  if (!onOneServer(plan.target.provider)) {
    return { lines: [] };
  }
  const approvedHashes = await readApprovedControllerHashes(deps.paths);
  const expected =
    planHasController(plan) ||
    approvedHashes["crash-loop"] !== undefined ||
    approvedHashes.autoscale !== undefined ||
    approvedHashes.pool !== undefined;

  const { poolIsolationAlert, poolIsolationNote } = await poolIsolation(
    deps,
    plan,
    poolOptions?.pool ??
      (typeof optionsOrOutput === "string" ? undefined : optionsOrOutput.services?.serverPool),
  );

  let stdout: string;
  let openedConnection = false;
  if (typeof optionsOrOutput === "string") {
    stdout = optionsOrOutput;
  } else {
    try {
      const { remote, command } = await appServerCommand(
        deps,
        plan,
        optionsOrOutput,
        controllersCommand(plan),
        "the controllers' status",
      );
      const result = await remote.run(command, { timeoutMs: 30_000 });
      openedConnection = true;
      if (result.exitCode !== 0 || !result.stdout.includes(CONTROLLERS_MARK)) {
        if (!expected && poolIsolationAlert === undefined) return { lines: [] };
        const errLines = [
          deps.redactor.redact(
            `Controllers: OpsCrew could not read them over SSH (exit code ${result.exitCode}).`,
          ),
        ];
        if (poolIsolationAlert !== undefined) {
          const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
          errLines.push(
            deps.redactor.redact(
              `  Pool token isolation alert: ${poolIsolationAlert} Remove the foreign resource(s) from the pool project or rotate the token with \`npx opscrew rotate${flags} controller-token\`.`,
            ),
          );
          return {
            lines: errLines,
            controllers: { controllers: [], syncedAuditCount: 0, poolIsolationAlert },
          };
        }
        return { lines: errLines };
      }
      stdout = result.stdout;
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      if (!expected && poolIsolationAlert === undefined) return { lines: [] };
      const errLines = [
        deps.redactor.redact(`Controllers: OpsCrew could not read them. ${errorText(error)}`),
      ];
      if (poolIsolationAlert !== undefined) {
        const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
        errLines.push(
          deps.redactor.redact(
            `  Pool token isolation alert: ${poolIsolationAlert} Remove the foreign resource(s) from the pool project or rotate the token with \`npx opscrew rotate${flags} controller-token\`.`,
          ),
        );
        return {
          lines: errLines,
          controllers: { controllers: [], syncedAuditCount: 0, poolIsolationAlert },
        };
      }
      return { lines: errLines };
    }
  }

  const parsed = parseControllersOutput(stdout, {
    nowMs: deps.clock.now().getTime(),
    approvedHashes,
  });
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  if (!parsed.present || parsed.controllers.length === 0) {
    if (!expected && poolIsolationAlert === undefined && poolIsolationNote === undefined) {
      return { lines: [] };
    }
    const status: ControllersStatus = {
      controllers: [],
      syncedAuditCount: 0,
      ...(poolIsolationAlert !== undefined ? { poolIsolationAlert } : {}),
      ...(poolIsolationNote !== undefined ? { poolIsolationNote } : {}),
    };
    const extraLines =
      poolIsolationAlert !== undefined || poolIsolationNote !== undefined
        ? controllerStatusLines(status, flags).slice(1)
        : [];
    return {
      lines: [
        "Controllers (read from the server now):",
        "  No installed controller state found in .controllers/ on the server.",
        ...extraLines,
      ].map((line) => deps.redactor.redact(line)),
      ...(poolIsolationAlert !== undefined || poolIsolationNote !== undefined
        ? { controllers: status }
        : {}),
    };
  }

  if (openedConnection) {
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "read the controllers' status (read-only)",
      target: plan.target.provider === "own" ? "own server" : "server",
      decision: "allow",
    });
  }

  const syncedAuditCount = await syncControllerActionsToAudit(deps, plan, parsed.entries);
  const status: ControllersStatus = {
    controllers: parsed.controllers,
    syncedAuditCount,
    ...(poolIsolationAlert !== undefined ? { poolIsolationAlert } : {}),
    ...(poolIsolationNote !== undefined ? { poolIsolationNote } : {}),
  };
  return {
    lines: controllerStatusLines(status, flags).map((line) => deps.redactor.redact(line)),
    controllers: status,
  };
}
