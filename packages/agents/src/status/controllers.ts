/**
 * What a server's controllers wrote in `/srv/apps/<app>/.controllers/` (feature 058, ADR 0042 D9):
 * the fixed read-only command and its parser, and this computer's record of the recipes the user
 * approved. Other phases and shared code read a server through it, so it imports no phase;
 * `status`'s own section of it is in `./controllers-report`.
 */
import { join } from "node:path";
import {
  bootIdOf,
  type PoolRecipe,
  PoolRecipeSchema,
  type PoolSlotState,
  parsePoolSlots,
} from "@opscrew/controllers";
import { formatMoney, listText, type ProjectPaths, plural, writeFileAtomic } from "@opscrew/core";
import {
  appDir,
  CONTROLLER_STALE_SECONDS,
  CONTROLLER_WAITS,
  CONTROLLER_WAITS_SECONDS,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, POOL_HOURS_A_MONTH } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { z } from "zod";
import { roundCents } from "../design/round-cents";
import { readValidJson } from "../shared/files";
import { sections } from "../shared/server-output";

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
  selfStartedAt: z.number().int().nonnegative().optional(),
});
export type ControllerActionEntry = z.infer<typeof ControllerActionEntrySchema>;

/** `/srv/apps/<app>/.controllers/crash-loop.state.json`. Accepts both `armed` and `disarmed`. */
const CrashLoopStateFileSchema = z.object({
  armed: z.boolean().optional(),
  disarmed: z.boolean().optional(),
  disarmedReason: z.string().max(500).transform(stripControlChars).optional(),
  lastRollbackAt: z.string().regex(ISO_UTC).optional(),
  rolledBackReleases: z.array(z.string().max(256)).optional(),
  rollbackProgress: z.enum(["in-progress", "completed", "failed", "interrupted"]).optional(),
  failedServer: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
    .optional(),
  serverReleases: z
    .record(
      z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      z.string().max(256).transform(stripControlChars),
    )
    .optional(),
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

/** The latest time a JavaScript date holds, in milliseconds. */
const MAX_DATE_MS = 8.64e15;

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
  /** Multi-server rollback progress recorded by the crash-loop controller (Feature 115, FR-11506). */
  rollbackProgress?: "in-progress" | "completed" | "failed" | "interrupted";
  /** Server where a multi-server rollback stopped; its alert says if it is in load (FR-11506). */
  failedServer?: string;
  /** Per-server release digest recorded during or after a multi-server rollback (FR-11506). */
  serverReleases?: Record<string, string>;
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
  /** Latest fail-open self-start recorded on a kept copy behind a provider load balancer (FR-11204). */
  lastSelfStart?: { at: string; reason: string; copies?: string[] };
  /** The servers it created that run now; absent when it only uses servers that are kept. */
  onDemand?: ServersOnDemand;
  /** The autoscaler's workers (feature 100); absent without them. */
  workers?: ScaledWorkerSummary[];
  /** The servers on demand that exist or that wait; only for `pool`. */
  pool?: PoolServerSummary[] | "unreadable";
  /** Only for `pool`: no scaling controller asks for its servers yet, so none was tried either. */
  scalingWaits?: true;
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

/** The own id of the pool of servers on demand, from the recipe in what `app` answered. */
export function poolIdOnApp(stdout: string): string | undefined {
  const recipe = sections(stdout, CONTROLLERS_MARK).get("pool-recipe");
  return parseJsonSection(recipe, PoolRecipeSchema)?.poolId;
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
  /** The installed scaling controller asks for servers on demand. */
  const usesPool = [autoscaleRecipe?.policy, autoscaleRecipe?.workers?.policy].some(
    (each) => each?.poolMode === "on-demand",
  );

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
      ...(crashLoopState?.rollbackProgress !== undefined
        ? { rollbackProgress: crashLoopState.rollbackProgress }
        : {}),
      ...(crashLoopState?.failedServer !== undefined
        ? { failedServer: crashLoopState.failedServer }
        : {}),
      ...(crashLoopState?.serverReleases !== undefined
        ? { serverReleases: crashLoopState.serverReleases }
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
    const lastSelfStartEntry = autoscaleEntries.findLast((entry) => entry.action === "self-start");
    const lastScaleAtMs = autoscaleState?.lastScaleAtMs;
    const onDemand =
      autoscaleRecipe === undefined ||
      !usesPool ||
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
      ...(lastSelfStartEntry !== undefined
        ? {
            lastSelfStart: {
              at:
                lastSelfStartEntry.selfStartedAt !== undefined &&
                lastSelfStartEntry.selfStartedAt * 1000 <= MAX_DATE_MS
                  ? new Date(lastSelfStartEntry.selfStartedAt * 1000).toISOString()
                  : lastSelfStartEntry.time,
              reason: lastSelfStartEntry.reason,
              ...(lastSelfStartEntry.copies !== undefined
                ? { copies: lastSelfStartEntry.copies }
                : {}),
            },
          }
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
      ...(poolHash !== undefined && !usesPool ? { scalingWaits: true as const } : {}),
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
