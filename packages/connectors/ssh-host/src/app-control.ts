// biome-ignore-all lint/suspicious/noTemplateCurlyInString: POSIX shell scripts for remote and localhost execution.
/**
 * Feature 079 (T7901): typed host-adapter operation for `opscrew start`, `opscrew stop` and
 * `opscrew restart` on servers OpsCrew created, the user's own servers, home servers and
 * `localhost`.
 *
 * - {@link STOPPED_MARKER} and {@link StoppedMarkerSchema}: the `.stopped` marker written in the
 *   app's folder on a whole-app stop and removed on a whole-app start, restart or deploy.
 * - {@link readAppControl}: read-only probe of the app's Compose containers, `.stopped` marker,
 *   `.start.lock`, `.snapshots/.held`, `.controllers/active-copies`, on-demand pool copies and
 *   installed controller versions.
 * - {@link containersFingerprint}: SHA-256 over the sorted container lines, byte-identical to what
 *   the on-target script computes under `LC_ALL=C sort`.
 * - {@link applyAppControl}: takes `.start.lock` (`flock -n`), refuses a held app, verifies the
 *   containers' fingerprint before changing anything, runs fixed `docker compose` commands with
 *   validated service names as separate words, and writes or removes `.stopped` only when every
 *   step passes.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { bootIdOf, parsePoolSlots } from "@opscrew/controllers";
import {
  CLOSED_FILE,
  closedTest,
  HOLD_FILE,
  holdTest,
  OpsCrewError,
  otherHoldTest,
  parseHold,
  sha256Hex,
} from "@opscrew/core";
import { z } from "zod";
import { AUTOSCALE_SCRIPT } from "./autoscale";
import { APPS_DIR } from "./constants";
import { BOOT_ID_SH } from "./controller-run";
import { CRASH_LOOP_SCRIPT } from "./crash-loop";
import { POOL_SLOTS_FILE } from "./pool-files";
import { shellQuote } from "./shell";
import { AppNameSchema, ServerNameSchema, ServiceNameSchema, Sha256Schema } from "./types";

/** How much of the app's hold is read: far more than the names of any app's services. */
export const HOLD_READ_BYTES = 65_536;

/** Marker file in the app's folder while the whole app is stopped on purpose (FR-7912). */
export const STOPPED_MARKER = ".stopped";

/** Maximum marker file size read from disk; anything larger is treated as unreadable. */
const MAX_MARKER_BYTES = 4096;

/** Default timeout for the read-only probe. */
const READ_TIMEOUT_MS = 30_000;

/** Default timeout for applying start/stop/restart steps on one server. */
const APPLY_TIMEOUT_MS = 600_000;

/** UTC ISO-8601 timestamp to the second (`YYYY-MM-DDTHH:MM:SSZ`) with calendar validation. */
const UtcSecondSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, {
    message: "must be a UTC ISO-8601 timestamp to the second (YYYY-MM-DDTHH:MM:SSZ)",
  })
  .refine(
    (value) => {
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) && `${new Date(parsed).toISOString().slice(0, 19)}Z` === value;
    },
    { message: "must be a valid calendar date and time" },
  );

/** Run id written into `.stopped` (`GITHUB_RUN_ID-GITHUB_RUN_ATTEMPT` or `local-<hex>`). */
export const AppControlRunIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/, {
  message: "must be 1–64 ASCII letters, digits and dashes starting with a letter or digit",
});

/**
 * The run ids of `opscrew stop` itself, as an extended regular expression for `grep -E` too: what
 * else marks an app as stopped (a promotion, a move) writes its own name there.
 */
export const APP_CONTROL_RUN_ID_ERE = "(local-[0-9a-f]{12}|[0-9]+-[0-9]+)";

/** Contents of `.stopped` in the app's folder (FR-7912, design 3). */
export const StoppedMarkerSchema = z.strictObject({
  stoppedAt: UtcSecondSchema,
  runId: AppControlRunIdSchema,
});
export type StoppedMarker = z.infer<typeof StoppedMarkerSchema>;

/** The longest reason `opscrew maintenance on --reason` takes, in characters. */
export const MAX_CLOSED_REASON = 200;

/** Contents of {@link CLOSED_FILE} in the app's folder on each of its servers (feature 107). */
export const ClosedMarkerSchema = z.strictObject({
  closedAt: UtcSecondSchema,
  runId: AppControlRunIdSchema,
  reason: z
    .string()
    .min(1)
    .refine((text) => [...text].length <= MAX_CLOSED_REASON, {
      message: `must be at most ${MAX_CLOSED_REASON} characters`,
    })
    // The reason is one line of text: no control characters, line breaks included.
    .refine((text) => !/\p{Cc}|\p{Zl}|\p{Zp}/u.test(text), { message: "must be one line of text" })
    .optional(),
  /** What closing stopped on this server: after a restart, unlocking its encrypted data starts the rest. */
  services: z.array(ServiceNameSchema).optional(),
});
export type ClosedMarker = z.infer<typeof ClosedMarkerSchema>;

/** One non-one-off container of the app's Compose project read from `docker inspect`. */
export const AppControlContainerSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_.:-]+$/),
  service: ServiceNameSchema,
  state: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  startedAt: z.string().regex(/^[^\r\n|\0]*$/),
  image: z.string().regex(/^[^\r\n|\0\s]+$/),
});
export type AppControlContainer = z.infer<typeof AppControlContainerSchema>;

/** Read-only facts gathered on one server for `opscrew start`, `stop` and `restart`. */
export const AppControlFactsSchema = z.strictObject({
  containers: z.array(AppControlContainerSchema),
  marker: z.union([StoppedMarkerSchema, z.literal("unreadable")]).optional(),
  /** When the marker was written, by this server's clock (UTC): what {@link startedSinceStop} compares. */
  markerAt: UtcSecondSchema.optional(),
  /** `opscrew maintenance on` closed the app (feature 107). */
  closed: z.union([ClosedMarkerSchema, z.literal("unreadable")]).optional(),
  locked: z.boolean(),
  held: z.string().optional(),
  activeCopies: z.array(ServerNameSchema).optional(),
  /** Per worker that scales on its queue (feature 100), the servers whose copy may run, `app` included. */
  activeWorkers: z.record(z.string(), z.array(z.string())).optional(),
  /**
   * The servers made on demand (feature 100) on which a copy may run. "unreadable": the app has such a
   * pool, and its record can't be read.
   */
  poolServers: z.union([z.array(ServerNameSchema), z.literal("unreadable")]),
  /** Those of {@link poolServers} that the provider says are off, or gone. */
  poolDown: z.array(ServerNameSchema).optional(),
  controllers: z.strictObject({
    autoscale: z.number().int().positive().optional(),
    crashLoop: z.number().int().positive().optional(),
  }),
});
export type AppControlFacts = z.infer<typeof AppControlFactsSchema>;

/** One fixed `docker compose` step inside {@link applyAppControl}. */
export interface AppControlStep {
  verb: "stop" | "start" | "restart";
  services: readonly string[];
  /** Shutdown timeout for data services (`docker compose stop -t 120`). */
  timeoutSeconds?: 120;
  /** Wait for healthy/running on data services (`docker compose start --wait --wait-timeout 300`). */
  wait?: true;
}

/** Marker action applied on a server after every step succeeds. */
export type AppControlMarkerAction = { write: StoppedMarker } | "remove" | "keep";

/** Parameters for {@link applyAppControl}. */
export interface ApplyAppControlInput {
  app: string;
  steps: readonly AppControlStep[];
  /** Expected {@link containersFingerprint} from the approved plan. */
  expected: string;
  marker?: AppControlMarkerAction;
  /** True on `localhost`, where `flock` is used only when available on the machine. */
  localhost?: boolean;
  timeoutMs?: number;
}

/** Byte-order comparator matching POSIX `LC_ALL=C sort`. */
function compareBytes(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Canonical line for one container, matching the on-target shell script byte for byte. */
function containerLine(container: AppControlContainer): string {
  return `${container.id}|${container.service}|${container.state}|${container.startedAt}|${container.image}`;
}

/**
 * SHA-256 hex fingerprint of the app's containers, matching what the on-target script computes
 * with `LC_ALL=C sort | sha256sum` (FR-7905, design 3).
 */
export function containersFingerprint(containers: readonly AppControlContainer[]): string {
  if (containers.length === 0) return sha256Hex("");
  const sorted = containers.map(containerLine).sort(compareBytes);
  return sha256Hex(`${sorted.join("\n")}\n`);
}

function assertAppName(app: string): string {
  const checked = AppNameSchema.safeParse(app);
  if (!checked.success) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid app name "${app}".`);
  }
  return checked.data;
}

function assertServiceName(service: string): string {
  const checked = ServiceNameSchema.safeParse(service);
  if (!checked.success) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Compose service name "${service}".`);
  }
  return checked.data;
}

/**
 * Shared POSIX shell helpers embedded into both the read and apply scripts:
 * - `_valid_service` mirrors `ServiceNameSchema` (`^[a-z0-9][a-z0-9_.-]{0,62}$`) without relying
 *   on `awk` interval expressions;
 * - `_list_containers` lists non-one-off project containers sorted under `LC_ALL=C`.
 */
export const CONTAINER_HELPERS = [
  "_valid_service() {",
  '  case "$1" in',
  '    "" | [!a-z0-9]* | *[!a-z0-9_.-]*) return 1 ;;',
  "  esac",
  '  [ "${#1}" -le 63 ]',
  "}",
  "_list_containers() {",
  '  _ids=$(docker ps -aq --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.oneoff=False")',
  '  if [ -n "$_ids" ]; then',
  `    docker inspect --format '{{.Id}}|{{index .Config.Labels "com.docker.compose.service"}}|{{.State.Status}}|{{.State.StartedAt}}|{{.Image}}' $_ids | while IFS='|' read -r _cid _csvc _cstate _cstart _cimg; do`,
  '      if _valid_service "$_csvc"; then',
  `        printf '%s|%s|%s|%s|%s\\n' "$_cid" "$_csvc" "$_cstate" "$_cstart" "$_cimg"`,
  "      fi",
  "    done | LC_ALL=C sort",
  "  fi",
  "}",
  "_sha256_stdin() {",
  "  if command -v sha256sum > /dev/null 2>&1; then",
  "    sha256sum | awk '{print $1}'",
  "  else",
  "    shasum -a 256 | awk '{print $1}'",
  "  fi",
  "}",
].join("\n");

/** The lines that print a marker file of the app's folder: absent, unreadable, or present and its text. */
function printMarker(file: string): string[] {
  return [
    `if [ -L "$APP_DIR/${file}" ]; then`,
    '  printf "%s\\n" "unreadable"',
    `elif [ -f "$APP_DIR/${file}" ]; then`,
    `  _bytes=$(wc -c < "$APP_DIR/${file}" | tr -d '[:space:]')`,
    `  if [ "$_bytes" -le ${MAX_MARKER_BYTES} ]; then`,
    '    printf "%s\\n" "present"',
    `    cat "$APP_DIR/${file}"`,
    '    printf "\\n"',
    "  else",
    '    printf "%s\\n" "unreadable"',
    "  fi",
    "else",
    '  printf "%s\\n" "absent"',
    "fi",
  ];
}

/** Renders the fixed, read-only shell script for {@link readAppControl}. */
export function renderReadAppControlScript(app: string): string {
  const safeApp = assertAppName(app);
  return [
    "# opscrew-host: app-control.read",
    "set -eu",
    "LC_ALL=C",
    "LANG=C",
    "export LC_ALL LANG",
    `APP=${shellQuote(safeApp)}`,
    `APPS_DIR="\${OPSCREW_APPS_DIR:-${APPS_DIR}}"`,
    'APP_DIR="$APPS_DIR/$APP"',
    CONTAINER_HELPERS,
    'printf "%s\\n" "===CONTAINERS==="',
    "_list_containers",
    'printf "%s\\n" "===MARKER==="',
    ...printMarker(STOPPED_MARKER),
    'printf "%s\\n" "===MARKER_AT==="',
    // GNU and BusyBox know `-c`, macOS `-f`.
    `if [ -f "$APP_DIR/${STOPPED_MARKER}" ]; then stat -c %Y "$APP_DIR/${STOPPED_MARKER}" 2>/dev/null || stat -f %m "$APP_DIR/${STOPPED_MARKER}" 2>/dev/null || true; fi`,
    'printf "%s\\n" "===CLOSED==="',
    ...printMarker(CLOSED_FILE),
    'printf "%s\\n" "===LOCK==="',
    'if [ -f "$APP_DIR/.start.lock" ] && command -v flock > /dev/null 2>&1; then',
    '  if (exec 7< "$APP_DIR/.start.lock" && flock -n 7) 2>/dev/null; then',
    '    printf "%s\\n" "free"',
    "  else",
    '    printf "%s\\n" "held"',
    "  fi",
    "else",
    '  printf "%s\\n" "free"',
    "fi",
    'printf "%s\\n" "===HELD==="',
    `if ${holdTest("$APP_DIR")}; then`,
    `  _holder=$(head -c ${HOLD_READ_BYTES} "$APP_DIR/${HOLD_FILE}" 2>/dev/null | tr "\\r\\n" "  " || true)`,
    '  printf "held %s\\n" "$_holder"',
    "else",
    '  printf "%s\\n" "none"',
    "fi",
    'printf "%s\\n" "===ACTIVE_COPIES==="',
    'if [ -f "$APP_DIR/.controllers/active-copies" ]; then',
    '  printf "%s\\n" "present"',
    '  cat "$APP_DIR/.controllers/active-copies" 2>/dev/null || true',
    "else",
    '  printf "%s\\n" "absent"',
    "fi",
    'printf "%s\\n" "===ACTIVE_WORKERS==="',
    'if [ ! -L "$APP_DIR/.controllers/active-workers" ]; then',
    '  for _aw in "$APP_DIR/.controllers/active-workers"/*; do',
    '    if [ ! -f "$_aw" ] || [ -L "$_aw" ]; then continue; fi',
    '    printf "%s %s\\n" "${_aw##*/}" "$(tr "\\n" " " < "$_aw" 2>/dev/null || true)"',
    "  done",
    "fi",
    'printf "%s\\n" "===POOL_COPIES==="',
    'if [ -e "$APP_DIR/.controllers/pool.json" ]; then',
    BOOT_ID_SH,
    '  printf "present %s\\n" "$BOOT"',
    // `awk` ends the last line of a file cut short, so the next marker keeps its own line.
    `  awk 1 "$APP_DIR/.controllers/${POOL_SLOTS_FILE}" 2>/dev/null || true`,
    "fi",
    'printf "%s\\n" "===CONTROLLERS==="',
    `if [ -f ${shellQuote(AUTOSCALE_SCRIPT)} ] && [ ! -L ${shellQuote(AUTOSCALE_SCRIPT)} ]; then`,
    `  _av=$(sed -n '2s/^# opscrew-autoscale version \\([0-9][0-9]*\\)$/\\1/p' ${shellQuote(AUTOSCALE_SCRIPT)} 2>/dev/null || true)`,
    '  [ -n "$_av" ] && printf "autoscale=%s\\n" "$_av"',
    "fi",
    `if [ -f ${shellQuote(CRASH_LOOP_SCRIPT)} ] && [ ! -L ${shellQuote(CRASH_LOOP_SCRIPT)} ]; then`,
    `  _cv=$(sed -n '2s/^# opscrew-crash-loop version \\([0-9][0-9]*\\)$/\\1/p' ${shellQuote(CRASH_LOOP_SCRIPT)} 2>/dev/null || true)`,
    '  [ -n "$_cv" ] && printf "crash-loop=%s\\n" "$_cv"',
    "fi",
    'printf "%s\\n" "===END==="',
    "",
  ].join("\n");
}

const SECTIONS = [
  "CONTAINERS",
  "MARKER",
  "MARKER_AT",
  "CLOSED",
  "LOCK",
  "HELD",
  "ACTIVE_COPIES",
  "ACTIVE_WORKERS",
  "POOL_COPIES",
  "CONTROLLERS",
  "END",
] as const;

type SectionName = Exclude<(typeof SECTIONS)[number], "END">;

function splitSections(stdout: string): Record<SectionName, string[]> {
  const out: Record<SectionName, string[]> = {
    CONTAINERS: [],
    MARKER: [],
    MARKER_AT: [],
    CLOSED: [],
    LOCK: [],
    HELD: [],
    ACTIVE_COPIES: [],
    ACTIVE_WORKERS: [],
    POOL_COPIES: [],
    CONTROLLERS: [],
  };
  let current: SectionName | undefined;
  let sawEnd = false;
  for (const rawLine of stdout.replace(/\r\n/g, "\n").split("\n")) {
    const match = /^===([A-Z_]+)===$/.exec(rawLine);
    if (match !== null) {
      const name = match[1];
      if (name === "END") {
        sawEnd = true;
        current = undefined;
        continue;
      }
      if (name !== undefined && name in out) {
        current = name as SectionName;
        continue;
      }
    }
    if (current !== undefined) {
      out[current].push(rawLine);
    }
  }
  if (!sawEnd) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "The server returned an incomplete response while reading the app's containers.",
    );
  }
  return out;
}

function parseServerNames(lines: readonly string[]): string[] {
  const result: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const parsed = ServerNameSchema.safeParse(trimmed);
    if (parsed.success) result.push(parsed.data);
  }
  return result;
}

/** What {@link printMarker} printed, read with the marker's schema. */
function parseMarker<T>(
  lines: readonly string[],
  schema: z.ZodType<T>,
): T | "unreadable" | undefined {
  const head = lines[0]?.trim() ?? "absent";
  if (head !== "present") return head === "unreadable" ? "unreadable" : undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(lines.slice(1).join("\n").trim()));
    return parsed.success ? parsed.data : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** Parses and zod-validates {@link renderReadAppControlScript}'s stdout. */
export function parseReadAppControlOutput(stdout: string): AppControlFacts {
  const sections = splitSections(stdout);

  const containers: AppControlContainer[] = [];
  for (const line of sections.CONTAINERS) {
    if (line.trim() === "") continue;
    const parts = line.split("|");
    if (parts.length !== 5) continue;
    const [id = "", service = "", state = "", startedAt = "", image = ""] = parts;
    const parsed = AppControlContainerSchema.safeParse({ id, service, state, startedAt, image });
    if (parsed.success) containers.push(parsed.data);
  }

  const marker = parseMarker(sections.MARKER, StoppedMarkerSchema);
  const [writtenAt = ""] = sections.MARKER_AT;
  const markerAt = /^\d{1,10}$/.test(writtenAt.trim())
    ? `${new Date(Number(writtenAt) * 1000).toISOString().slice(0, 19)}Z`
    : undefined;
  const closed = parseMarker(sections.CLOSED, ClosedMarkerSchema);

  const locked = sections.LOCK[0]?.trim() === "held";

  const heldLine = sections.HELD[0]?.trim() ?? "none";
  let held: string | undefined;
  if (heldLine === "held") {
    held = "restore";
  } else if (heldLine.startsWith("held ")) {
    const read = heldLine.slice("held ".length);
    // Cut at the limit, its last word may be half a name.
    const rest = (read.length < HOLD_READ_BYTES ? read : read.replace(/\S*$/, "")).trim();
    held = rest === "" ? "restore" : parseHold(rest).by === "unknown" ? "unknown" : rest;
  }

  const activeHead = sections.ACTIVE_COPIES[0]?.trim() ?? "absent";
  const activeCopies =
    activeHead === "present" ? parseServerNames(sections.ACTIVE_COPIES.slice(1)) : undefined;

  const activeWorkers: Record<string, string[]> = {};
  for (const line of sections.ACTIVE_WORKERS) {
    const [worker = "", ...servers] = line.trim().split(/\s+/);
    if (!/^[a-z][a-z0-9-]*$/.test(worker)) continue;
    activeWorkers[worker] = servers.filter((name) => /^[a-z][a-z0-9-]*$/.test(name));
  }

  let poolServers: AppControlFacts["poolServers"] = [];
  let poolDown: string[] = [];
  const [poolHead = "", boot] = sections.POOL_COPIES[0]?.trim().split(" ") ?? [];
  if (poolHead === "present") {
    const written = parsePoolSlots(`${sections.POOL_COPIES.slice(1).join("\n")}\n`);
    // From an earlier start of the server it may have come back with an image: it says nothing.
    const record = written?.boot === bootIdOf(boot) ? written : undefined;
    // Of the others, no copy runs there: they have no server, a new one, or one whose copy has stopped.
    poolServers =
      record?.slots.filter((s) => ["ready", "down"].includes(s.state)).map((s) => s.name) ??
      "unreadable";
    poolDown = record?.slots.filter((s) => s.state === "down").map((s) => s.name) ?? [];
  }

  const controllers: { autoscale?: number; crashLoop?: number } = {};
  for (const line of sections.CONTROLLERS) {
    const autoscaleMatch = /^autoscale=(\d+)$/.exec(line.trim());
    if (autoscaleMatch?.[1] !== undefined) {
      const n = Number(autoscaleMatch[1]);
      if (Number.isInteger(n) && n > 0) controllers.autoscale = n;
    }
    const crashMatch = /^crash-loop=(\d+)$/.exec(line.trim());
    if (crashMatch?.[1] !== undefined) {
      const n = Number(crashMatch[1]);
      if (Number.isInteger(n) && n > 0) controllers.crashLoop = n;
    }
  }

  return AppControlFactsSchema.parse({
    containers,
    ...(marker !== undefined ? { marker } : {}),
    ...(markerAt !== undefined ? { markerAt } : {}),
    ...(closed !== undefined ? { closed } : {}),
    locked,
    ...(held !== undefined ? { held } : {}),
    ...(activeCopies !== undefined ? { activeCopies } : {}),
    ...(Object.keys(activeWorkers).length > 0 ? { activeWorkers } : {}),
    poolServers,
    ...(poolDown.length > 0 ? { poolDown } : {}),
    controllers,
  });
}

/**
 * Whether one of `services` started again after `opscrew stop` left its marker, without the start,
 * restart or deploy that takes the marker away: then the marker says nothing about the app any more,
 * also when it is down now. Docker keeps each container's last start. False without a valid marker.
 */
export function startedSinceStop(
  facts: Pick<AppControlFacts, "containers" | "marker" | "markerAt">,
  services: readonly string[],
): boolean {
  const { marker } = facts;
  if (marker === undefined || marker === "unreadable") return false;
  const second = (time: string) => Math.floor(Date.parse(time) / 1000);
  const stopped = second(facts.markerAt ?? marker.stoppedAt);
  return facts.containers.some(
    ({ service, startedAt }) => services.includes(service) && second(startedAt) > stopped,
  );
}

/**
 * Reads the app's containers, `.stopped` marker, lock/hold state, active copies and controller
 * versions on one server through a single fixed, read-only command (FR-7905, FR-7906, FR-7912).
 */
export async function readAppControl(
  docker: RemoteExec,
  app: string,
  options: { timeoutMs?: number; serverName?: string } = {},
): Promise<AppControlFacts> {
  const target = options.serverName === undefined ? "the server" : `server ${options.serverName}`;
  const script = renderReadAppControlScript(app);
  const result = await docker.run(script, { timeoutMs: options.timeoutMs ?? READ_TIMEOUT_MS });
  if (result.timedOut) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Timed out reading the app's containers on ${target}.`,
    );
  }
  if (result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not read the app's containers on ${target} (exit ${result.exitCode}).`,
    );
  }
  return parseReadAppControlOutput(result.stdout);
}

/** Validates and normalizes {@link ApplyAppControlInput}, throwing `INVALID_INPUT` on any fault. */
function validateApplyInput(input: ApplyAppControlInput): {
  app: string;
  steps: {
    verb: "stop" | "start" | "restart";
    services: string[];
    timeoutSeconds?: 120;
    wait?: true;
  }[];
  expected: string;
  marker: AppControlMarkerAction;
  localhost: boolean;
} {
  const app = assertAppName(input.app);
  const expected = Sha256Schema.safeParse(input.expected);
  if (!expected.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Expected containers fingerprint must be a SHA-256 hex digest.",
    );
  }

  const steps = input.steps.map((step, index) => {
    if (step.services.length === 0) {
      throw new OpsCrewError("INVALID_INPUT", `App-control step ${index + 1} has no services.`);
    }
    const services = step.services.map(assertServiceName);
    if (step.timeoutSeconds !== undefined && step.verb !== "stop") {
      throw new OpsCrewError("INVALID_INPUT", "Stop timeout is only allowed on stop steps.");
    }
    if (step.wait !== undefined && step.verb !== "start") {
      throw new OpsCrewError("INVALID_INPUT", "Start --wait is only allowed on start steps.");
    }
    return {
      verb: step.verb,
      services,
      ...(step.timeoutSeconds !== undefined ? { timeoutSeconds: step.timeoutSeconds } : {}),
      ...(step.wait !== undefined ? { wait: step.wait } : {}),
    };
  });

  const marker: AppControlMarkerAction = input.marker ?? "keep";
  if (typeof marker === "object") {
    const parsedMarker = StoppedMarkerSchema.safeParse(marker.write);
    if (!parsedMarker.success) {
      throw new OpsCrewError("INVALID_INPUT", "Stopped marker is invalid.");
    }
  }

  return {
    app,
    steps,
    expected: expected.data,
    marker,
    localhost: input.localhost === true,
  };
}

/** Renders the fixed shell command for one validated {@link AppControlStep}. */
function stepCommand(step: {
  verb: "stop" | "start" | "restart";
  services: readonly string[];
  timeoutSeconds?: 120;
  wait?: true;
}): string {
  const words = step.services.map(shellQuote).join(" ");
  if (step.verb === "stop") {
    return step.timeoutSeconds === 120
      ? `docker compose stop -t 120 ${words}`
      : `docker compose stop ${words}`;
  }
  if (step.verb === "start") {
    return step.wait === true
      ? `docker compose start --wait --wait-timeout 300 ${words}`
      : `docker compose start ${words}`;
  }
  return `docker compose restart --no-deps ${words}`;
}

/** Renders the fixed shell script for {@link applyAppControl} (all inputs validated first). */
export function renderApplyAppControlScript(input: ApplyAppControlInput): string {
  const valid = validateApplyInput(input);
  const lockLine = valid.localhost
    ? "if command -v flock > /dev/null 2>&1; then exec 7> .start.lock; flock -n 7 || exit 75; fi"
    : "exec 7> .start.lock; flock -n 7 || exit 75";

  const stepLines = valid.steps.flatMap((step, index) => {
    const num = index + 1;
    return [
      `if ! ${stepCommand(step)} > /dev/null 2>&1; then`,
      `  printf 'failed-step %d\\n' ${num}`,
      "  exit 78",
      "fi",
    ];
  });

  const markerLines: string[] = [];
  if (valid.marker === "remove") {
    markerLines.push(`rm -f ${STOPPED_MARKER}`);
  } else if (typeof valid.marker === "object") {
    const json = JSON.stringify({
      stoppedAt: valid.marker.write.stoppedAt,
      runId: valid.marker.write.runId,
    });
    markerLines.push(
      "_tmp=$(mktemp .stopped.XXXXXX)",
      `printf '%s\\n' ${shellQuote(json)} > "$_tmp"`,
      'chmod 644 "$_tmp"',
      `mv -f "$_tmp" ${STOPPED_MARKER}`,
    );
  }

  return [
    "# opscrew-host: app-control.apply",
    "set -eu",
    "LC_ALL=C",
    "LANG=C",
    "export LC_ALL LANG",
    `APP=${shellQuote(valid.app)}`,
    `EXPECTED=${shellQuote(valid.expected)}`,
    `APPS_DIR="\${OPSCREW_APPS_DIR:-${APPS_DIR}}"`,
    'APP_DIR="$APPS_DIR/$APP"',
    'cd "$APP_DIR"',
    lockLine,
    `if ${otherHoldTest()}; then exit 76; fi`,
    `if ${closedTest()}; then exit 79; fi`,
    CONTAINER_HELPERS,
    "_actual=$(_list_containers | _sha256_stdin)",
    'if [ "$_actual" != "$EXPECTED" ]; then exit 77; fi',
    ...stepLines,
    ...markerLines,
    "",
  ].join("\n");
}

/** What to do when `opscrew stop` finds another app than its plan did, again and again. */
export const KEEPS_RESTARTING_HINT =
  "If a container keeps restarting, `opscrew logs` shows why. To stop it at once, run `docker compose stop` in the app's folder on its server, then `opscrew stop` to mark the app as stopped.";

/**
 * Applies validated `docker compose` start/stop/restart steps on one server under `.start.lock`,
 * checking `.snapshots/.held` and the live containers' fingerprint before changing anything, and
 * updating `.stopped` only after every step succeeds (FR-7905, FR-7911, FR-7912).
 */
export async function applyAppControl(
  docker: RemoteExec,
  input: ApplyAppControlInput & { serverName?: string },
): Promise<void> {
  const target = input.serverName === undefined ? "the server" : `server ${input.serverName}`;
  const valid = validateApplyInput(input);
  const script = renderApplyAppControlScript(input);
  const result = await docker.run(script, { timeoutMs: input.timeoutMs ?? APPLY_TIMEOUT_MS });
  if (result.timedOut) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Timed out running the app-control steps on ${target}; nothing else was changed on this server.`,
    );
  }
  if (result.exitCode === 0) return;
  if (result.exitCode === 75) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "A deploy or OpsCrew's controller is changing the app right now; nothing else was changed on this server.",
      { hint: "Wait for it to finish, then try again." },
    );
  }
  if (result.exitCode === 76) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "A restore, a credential rotation, a move or a database promotion holds the app; nothing else was changed on this server.",
      { hint: "Finish or undo it first, then try again." },
    );
  }
  if (result.exitCode === 79) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The app is closed for maintenance; nothing else was changed on this server.",
      { hint: "Open it with `opscrew maintenance off` first." },
    );
  }
  if (result.exitCode === 77) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      "The app changed since that plan was made (a deploy, a start, a stop or a restart), so nothing else was changed on this server.",
      {
        hint: `Run the command again to make a new plan.${valid.steps.some((step) => step.verb === "stop") ? ` ${KEEPS_RESTARTING_HINT}` : ""}`,
      },
    );
  }
  if (result.exitCode === 78) {
    const match = /^failed-step (\d+)$/m.exec(result.stdout);
    const num = match?.[1] !== undefined ? Number(match[1]) : undefined;
    const failedStep = num !== undefined ? valid.steps[num - 1] : undefined;
    if (failedStep !== undefined && num !== undefined) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Could not ${failedStep.verb} ${failedStep.services.join(", ")} (step ${num} of ${valid.steps.length}); nothing else was changed on this server.`,
      );
    }
  }
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `Could not apply the app-control change on ${target} (exit ${result.exitCode}); nothing else was changed on this server.`,
  );
}
