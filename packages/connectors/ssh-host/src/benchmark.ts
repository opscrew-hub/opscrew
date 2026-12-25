// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell parameter expansion in scripts.
/**
 * Runs a benchmark's approved plan on a server (feature 106): `startBenchmark` puts the runner in
 * a transient systemd unit, so nothing depends on the connection; `readBenchmark` follows its log
 * as the login itself, also after the run ended; `stopBenchmark` ends it, or removes what an
 * interrupted one left, and says what it could not remove; `runningBenchmark` tells other commands.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { HOLD_FILE, holdTest, moveWaitingTest, OpsCrewError } from "@opscrew/core";
import {
  BENCHMARK_DIR,
  BENCHMARK_LABEL,
  BENCHMARK_REPORTS_DIR,
  BENCHMARK_UNIT,
  BenchmarkRunIdSchema,
} from "./benchmark-look";
import { type BenchmarkPlan, BenchmarkPlanSchema, benchmarkPlanHash } from "./benchmark-plan";
import {
  CLEAN_FUNCTIONS,
  ID_FUNCTIONS,
  REPORT_UNIT_PREFIX,
  renderBenchmarkScript,
} from "./benchmark-script";
import { APPS_DIR } from "./constants";
import { linesOf } from "./parse";
import { readFailure, requireRootImage, runAsRoot } from "./privilege";
import { asLogin, buildScript, FAIL_FUNCTION } from "./shell";

/** What the runner's own processes, and the tools without Docker, may use together. */
const UNIT_MEMORY_MB = 768;

/** The most a removal may take, a Docker that is slow to answer included. */
const REMOVAL_SECONDS = 300;

/**
 * Removes earlier runs' folders and what they brought. Prints `left <run id>` for one that is still
 * there. Never called while a run is at work.
 */
const CLEAN_EARLIER = `clean_earlier() {
  for folder in "$BASE"/*/; do
    [ -d "$folder" ] && [ ! -L "\${folder%/}" ] || continue
    id=$(basename "$folder")
    case "$id" in *[!0-9a-f]* | '') continue ;; esac
    clean_folder "$id" || echo "left $id"
  done
  # An empty parent that a cut-off start made.
  rmdir -- "$BASE" 2>/dev/null || true
}`;

const WORKING = `working() {
  case "$(systemctl show -p ActiveState --value "$UNIT" 2>/dev/null)" in
    active | activating | deactivating | reloading) return 0 ;;
  esac
  return 1
}`;

const RUNNING = `running() {
  for folder in "$BASE"/*/; do
    [ -f "$folder/ends" ] || continue
    echo "running $(basename "$folder") $(cat "$folder/ends" 2>/dev/null)"
  done
}
# A run that removed everything already is over in a moment.
settle() {
  m=0
  while working && [ -z "$(running)" ] && [ "$m" -lt 30 ]; do m=$((m + 1)); sleep 1; done
}`;

/** The lock of a start and a removal, on a folder every systemd has, so that it leaves no file. */
const ONE_AT_A_TIME = "[ ! -d /run/systemd/system ] || exec 8< /run/systemd/system";

/** A benchmark at work: its run's id, and when it was planned to end, in seconds since 1970. */
export interface RunningBenchmark {
  run: string;
  ends?: number;
}

function runningIn(line: string): RunningBenchmark | undefined {
  const [, run, ends] = /^running ([0-9a-f]{12})(?: (\d+))?\s*$/.exec(line) ?? [];
  if (run === undefined) return undefined;
  return { run, ...(Number(ends) > 0 ? { ends: Number(ends) } : {}) };
}

/** What tells one start from another is written like a run's id. */
const markOf = (mark: string | undefined): string =>
  mark === undefined || mark === "" ? "" : BenchmarkRunIdSchema.parse(mark);

/** The start: it refuses beside anything else, writes the runner and hands it to systemd. */
export function startBenchmarkScript(
  plan: BenchmarkPlan,
  run: string,
  /** The image OpsCrew becomes root in, when the run has to remove it at its end. */
  rootImage = "",
  /** Tells this start from another one with the same id ({@link stopBenchmarkScript}). */
  mark = "",
): string {
  return buildScript(
    "benchmark-start",
    {
      UNIT: BENCHMARK_UNIT,
      RUN: BenchmarkRunIdSchema.parse(run),
      REPORTS: BENCHMARK_REPORTS_DIR,
      APPS: plan.apps.join(" "),
      MODE: plan.mode,
      TOTAL: plan.totalSeconds,
      MAX: plan.maxSeconds,
      ROOT_IMAGE: rootImage,
      MARK: markOf(mark),
    },
    `${FAIL_FUNCTION}
${CLEAN_FUNCTIONS}
${CLEAN_EARLIER}
${WORKING}
${RUNNING}
${ID_FUNCTIONS}
REPORT=$REPORTS/$RUN
drop_report() { rm -rf -- "$REPORT"; rmdir -- "$REPORTS" 2>/dev/null || true; }
[ -d /run/systemd/system ] || fail "This server has no systemd, which a benchmark needs to end by itself when the connection drops. Nothing was changed."
for tool in flock setpriv base64 timeout; do
  command -v "$tool" > /dev/null 2>&1 || fail "This server has no $tool command (from util-linux or coreutils), which a benchmark needs. Nothing was changed."
done
if [ "$MODE" = docker ]; then
  docker info > /dev/null 2>&1 || fail "Docker doesn't answer on this server. Nothing was changed."
fi
${ONE_AT_A_TIME}
# Another start that takes this long is one at work.
flock -w 120 8 || exit 75
settle
if working; then
  running
  exit 75
fi
for app in $APPS; do
  dir=${APPS_DIR}/$app
  if ${holdTest("$dir")}; then echo "held $app $(head -n 1 "$dir/${HOLD_FILE}")"; exit 76; fi
  if ${moveWaitingTest("$dir")}; then echo "held $app move waiting"; exit 76; fi
done
if [ -e "$REPORT" ]; then echo "used report"; exit 77; fi
if used "$RUN"; then echo used; exit 77; fi
# An app that was never deployed has no start lock yet: its first deploy makes it. It is made now,
# empty and as the folder's owner, so that this deploy waits too. It stays: a deploy may wait at it.
for app in $APPS; do
  dir=${APPS_DIR}/$app; lock=$dir/.start.lock
  [ -d "$dir" ] || continue
  if [ ! -e "$lock" ] && [ ! -L "$lock" ]; then
    setpriv --reuid="$(stat -c %u "$dir")" --regid="$(stat -c %g "$dir")" --clear-groups \\
      sh -c 'umask 022; set -C; : > "$1"' sh "$lock" 2>/dev/null || true
  fi
  { [ -f "$lock" ] && [ ! -L "$lock" ]; } ||
    fail "OpsCrew could not hold the app $app on the server, so a deploy could run beside the benchmark. Nothing was started."
done
clean_earlier > /dev/null
# One that a run before this brought is this one's to remove.
ROOT_IMAGE=\${ROOT_IMAGE:-$ROOT_LEFT}
DIR=$BASE/$RUN
made=''
if mkdir -m 0755 "$BASE" 2>/dev/null; then made=1; fi
[ -d "$BASE" ] && [ ! -L "$BASE" ] || fail "OpsCrew could not make its folder $BASE. Nothing was changed."
mkdir -m 0711 "$DIR" || fail "OpsCrew could not make its folder $DIR. Nothing was changed."
printf '%s\\n' "$RUN" > "$DIR/run"
if [ -n "$ROOT_IMAGE" ]; then printf '%s\\n' "$ROOT_IMAGE" | tee "$DIR/root-image" > "$DIR/pulled"; fi
if [ -n "$made" ]; then : > "$DIR/made-base"; fi
( umask 077; cat > "$DIR/run.sh" )
[ -s "$DIR/run.sh" ] || { clean_folder "$RUN"; fail "The benchmark's script did not reach the server. Nothing was changed."; }
printf '%s\\n' "$(($(date +%s) + TOTAL))" > "$DIR/ends"
# Only a run's id is in the way of another login there, so the folder shows none.
mkdir -m 0711 "$REPORTS" 2>/dev/null || true
{ [ -d "$REPORTS" ] && [ ! -L "$REPORTS" ] && [ "$(stat -c %u "$REPORTS")" = 0 ] && mkdir -m 0711 "$REPORT" && : > "$REPORT/log" && chmod 644 "$REPORT/log" && printf '%s\\n' "$MARK" > "$REPORT/mark"; } ||
  { clean_folder "$RUN"; fail "OpsCrew could not make its folder $REPORT. Nothing was left on the server."; }
systemd-run --quiet --collect --unit="$UNIT" --description="OpsCrew's benchmark, which removes itself" \\
  -p KillMode=mixed -p RuntimeMaxSec="$MAX" -p TimeoutStopSec=${REMOVAL_SECONDS} \\
  -p MemoryMax=${UNIT_MEMORY_MB}M -p TasksMax=1024 -p OOMScoreAdjust=800 \\
  -p "ExecStopPost=/bin/sh $DIR/run.sh clean" /bin/sh "$DIR/run.sh" run >&2 ||
  { clean_folder "$RUN"; drop_report; fail "systemd did not start the benchmark. Nothing was left on the server."; }
n=0
while [ "$n" -lt 100 ]; do
  if [ -s "$REPORT/log" ]; then
    first=$(head -n 1 "$REPORT/log")
    case "$first" in *" busy "*) systemctl stop "$UNIT" > /dev/null 2>&1 || true ;; esac
    echo "$first"
    exit 0
  fi
  working || break
  n=$((n + 1))
  sleep 0.2
done
if [ ! -e "$DIR" ]; then echo gone; exit 0; fi
echo started`,
  );
}

/** Something else is at work on the server, so the benchmark did not start. */
export type BenchmarkRefusal =
  | { why: "running"; run?: string; ends?: number }
  /** `line` is what the app's hold says (`parseHold`). */
  | { why: "held"; app: string; line: string }
  /** A deploy, a snapshot or a timer has the app's lock. */
  | { why: "busy"; app: string }
  /** There was a run with this id already; `report`: its report waits to be fetched. */
  | { why: "used"; report: boolean };

export type BenchmarkStart = { started: true } | { started: false; refusal: BenchmarkRefusal };

const ROOT_ERROR =
  "OpsCrew cannot become root on this server, so it cannot run a benchmark that removes itself.";

/**
 * Starts the approved `plan` as `run` on the server, unless something else is at work there.
 * `approvedHash` is the hash the approval is bound to.
 * @throws OpsCrewError `INVALID_INPUT` when the plan isn't the approved one, `COMMAND_FAILED` when
 * the server refuses or fails; then nothing of the run stays there.
 */
export async function startBenchmark(
  remote: RemoteExec,
  input: {
    plan: BenchmarkPlan;
    run: string;
    approvedHash: string;
    rootImage?: string;
    /** A new one for each start, as 12 characters 0-9a-f: {@link stopBenchmark}'s `undo` takes it. */
    mark?: string;
    /** The server didn't have `rootImage` ({@link rootImageMissing}): the run removes it at its end. */
    dropRootImage?: boolean;
    /** What `readBenchmark` gives back as its `note` event, on any computer. It is no secret. */
    note?: string;
  },
): Promise<BenchmarkStart> {
  const plan = BenchmarkPlanSchema.parse(input.plan);
  if (benchmarkPlanHash(plan) !== input.approvedHash) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The benchmark's plan is not the approved one, so nothing was started.",
      { hint: "Run the command again and approve the plan it shows." },
    );
  }
  const drop = input.dropRootImage === true ? input.rootImage : undefined;
  const result = await runAsRoot(remote, startBenchmarkScript(plan, input.run, drop, input.mark), {
    input: renderBenchmarkScript(plan, input.run, input.note),
    timeoutMs: (REMOVAL_SECONDS + 60) * 1000,
    privilegeError: ROOT_ERROR,
    ...(input.rootImage === undefined ? {} : { rootImage: input.rootImage }),
  });
  const last = linesOf(result.stdout).at(-1) ?? "";
  if (result.exitCode === 75) {
    return { started: false, refusal: { why: "running", ...runningIn(last) } };
  }
  if (result.exitCode === 76) {
    const [, app = "", ...line] = last.split(" ");
    return { started: false, refusal: { why: "held", app, line: line.join(" ") } };
  }
  if (result.exitCode === 77) {
    return { started: false, refusal: { why: "used", report: last === "used report" } };
  }
  if (result.exitCode !== 0 || last === "gone") {
    throw readFailure(
      result,
      "OpsCrew could not start the benchmark on the server.",
      "Check that the server is on and reachable over SSH, then try again. `opscrew benchmark --stop` removes anything a cut-off start left.",
    );
  }
  const busy = /^\d+ busy (\S+)$/.exec(last);
  if (busy !== null) return { started: false, refusal: { why: "busy", app: busy[1] ?? "" } };
  return { started: true };
}

/**
 * Whether the server lacks `image`, which the login becomes root in, before the first call that
 * brings it. `false` when it can't say: an image nobody is sure of stays.
 */
export async function rootImageMissing(remote: RemoteExec, image: string): Promise<boolean> {
  const script = buildScript(
    "benchmark-image",
    { IMAGE: requireRootImage(image) },
    `if ! docker info > /dev/null 2>&1; then echo unknown
elif docker image inspect "$IMAGE" > /dev/null 2>&1; then echo there
else echo missing; fi`,
    { tolerant: true },
  );
  const result = await remote.run(asLogin(script), { timeoutMs: 60_000 }).catch(() => undefined);
  return result?.exitCode === 0 && result.stdout.trim() === "missing";
}

/**
 * Removes `image` as the login, after the last root call; one that something uses stays. `false`
 * when that has to be tried again.
 */
export async function dropRootImage(remote: RemoteExec, image: string): Promise<boolean> {
  const script = buildScript(
    "benchmark-image-drop",
    { IMAGE: requireRootImage(image) },
    `if ! docker info > /dev/null 2>&1; then echo unknown
elif ! docker image inspect "$IMAGE" > /dev/null 2>&1 || docker image rm "$IMAGE" > /dev/null 2>&1; then echo gone
elif [ -n "$(docker ps -aq --filter "ancestor=$IMAGE")" ]; then echo used
else echo left; fi`,
    { tolerant: true },
  );
  const result = await remote.run(asLogin(script), { timeoutMs: 60_000 }).catch(() => undefined);
  return result?.exitCode === 0 && /^(gone|used)$/.test(result.stdout.trim());
}

const SKIPS = ["memory", "disk", "tool", "image", "container"] as const;
/** Why the runner's guard, or the unit's end, ended a run. */
export const BENCHMARK_STOPS = [
  "memory",
  "pressure",
  "killed",
  "disk",
  "app",
  "asked",
  "folder",
  /** The run's id could not be recorded (`BENCHMARK_IDS_FILE`). */
  "ids",
  "time",
  "interrupted",
] as const;

/** One line of a run's log. */
export type BenchmarkEvent = {
  at: number;
} /** `measured`: every test is through; `done`: the run is over and its log is whole. */ & (
  | { event: "start" | "measured" | "cleaned" | "left" | "done" }
  /** What the start was given to keep. */
  | { event: "note"; text: string }
  | { event: "tools"; names: string[] }
  /** The first line of `/proc/stat`, before and after each CPU test. */
  | { event: "steal"; line: string }
  /** The kernel's counter of UDP packets it could not deliver, at the start and at the end. */
  | { event: "udp"; errors: number }
  | { event: "busy"; app: string }
  | { event: "begin" | "end"; test: string }
  | { event: "ready"; test: string; seconds: number }
  /**
   * `memory`, `disk`: too little is free by now; `tool` (`what`), `image`: it could not be brought;
   * `container`: the app doesn't run.
   */
  | { event: "skipped"; test: string; why: (typeof SKIPS)[number]; what?: string }
  | { event: "result"; test: string; step: string; run: number; output: string }
  | { event: "failed"; test: string; step: string; run: number; code: number; error: string }
  /** The run ended early; `app` is whose answer stopped. */
  | { event: "stopped"; why: (typeof BENCHMARK_STOPS)[number]; app?: string }
);

const decoded = (text: string): string => Buffer.from(text, "base64").toString("utf8");

/** One line of the log, or `undefined` for one that isn't whole or isn't known. */
export function parseBenchmarkEvent(line: string): BenchmarkEvent | undefined {
  const [time = "", event = "", ...rest] = line.trim().split(" ");
  if (!/^\d{9,11}$/.test(time)) return undefined;
  const at = Number(time);
  const [a = "", b = "", c = "", d = "", e = ""] = rest;
  switch (event) {
    case "start":
    case "measured":
    case "cleaned":
    case "left":
    case "done":
      return { at, event };
    case "note":
      return { at, event, text: decoded(a) };
    case "tools":
      return { at, event, names: rest.filter((name) => name !== "") };
    case "steal":
      return { at, event, line: rest.join(" ") };
    case "udp":
      return /^\d+$/.test(a) ? { at, event, errors: Number(a) } : undefined;
    case "busy":
      return { at, event, app: a };
    case "begin":
    case "end":
      return a === "" ? undefined : { at, event, test: a };
    case "ready":
      return { at, event, test: a, seconds: Number(b) || 0 };
    case "skipped": {
      const why = SKIPS.find((known) => known === b);
      if (why === undefined) return undefined;
      return { at, event, test: a, why, ...(c === "" ? {} : { what: c }) };
    }
    case "result":
      return { at, event, test: a, step: b, run: Number(c), output: decoded(d) };
    case "failed":
      return { at, event, test: a, step: b, run: Number(c), code: Number(d), error: decoded(e) };
    case "stopped": {
      const why = BENCHMARK_STOPS.find((known) => known === a);
      if (why === undefined) return undefined;
      return { at, event, why, ...(b === "" ? {} : { app: b }) };
    }
    default:
      return undefined;
  }
}

/** What {@link readBenchmark} answers: the new events, and whether the run goes on. */
export interface BenchmarkReading {
  events: BenchmarkEvent[];
  /** The line to go on from. */
  next: number;
  /** `ended`: the log is whole; `gone`: the server has nothing of the run any more. */
  state: "working" | "ended" | "gone";
}

/** How long one reading waits for news before it answers without any. */
const READ_WAIT_SECONDS = 50;

/** Waits for the run to begin or a test to end, and prints the log from the line `from`. It reads only. */
export function readBenchmarkScript(run: string, from: number): string {
  return buildScript(
    "benchmark-read",
    {
      LOG: `${BENCHMARK_REPORTS_DIR}/${BenchmarkRunIdSchema.parse(run)}/log`,
      FROM: from,
      WAIT: READ_WAIT_SECONDS,
      UNIT: BENCHMARK_UNIT,
    },
    `${WORKING}
n=0
dead=''
while [ "$n" -lt "$WAIT" ]; do
  if [ ! -f "$LOG" ]; then echo "@@gone"; exit 0; fi
  # At the start, then only at the end of a test, so that this login doesn't come in the middle of
  # the next one.
  if tail -n "+$FROM" "$LOG" | grep -Eq '^[0-9]+ (start|end|done|stopped|tools)( |$)'; then break; fi
  # Nothing of the run is at work and it wrote no last line: there comes no more.
  if working; then dead=''; elif [ -n "$dead" ]; then echo "@@dead"; break; else dead=1; fi
  sleep 2
  n=$((n + 2))
done
echo "@@log"
tail -n "+$FROM" "$LOG" 2>/dev/null
echo "@@end"`,
    { tolerant: true },
  );
}

/**
 * The run's new events from the log's line `from` (1 at first): it waits on the server for the end
 * of a test, for less than a minute.
 * @throws OpsCrewError `COMMAND_FAILED` when the server doesn't answer; the run goes on without.
 */
export async function readBenchmark(
  remote: RemoteExec,
  run: string,
  from: number,
): Promise<BenchmarkReading> {
  const result = await remote.run(asLogin(readBenchmarkScript(run, from)), {
    timeoutMs: (READ_WAIT_SECONDS + 40) * 1000,
  });
  if (result.exitCode !== 0 || !/(^@@gone|@@end)$/m.test(result.stdout)) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "The server did not answer while the benchmark runs. The run goes on without the connection.",
      { hint: "Run `opscrew benchmark` again to go on reading it." },
    );
  }
  if (/^@@gone$/m.test(result.stdout)) return { events: [], next: from, state: "gone" };
  const text = result.stdout.slice(
    result.stdout.indexOf("@@log\n") + "@@log\n".length,
    result.stdout.lastIndexOf("@@end"),
  );
  // The runner may be in the middle of its last line, which then comes again.
  const lines = text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .slice(0, -1);
  const events = lines.flatMap((line) => parseBenchmarkEvent(line) ?? []);
  return {
    events,
    next: from + lines.length,
    state:
      events.some((event) => event.event === "done") || /^@@dead$/m.test(result.stdout)
        ? "ended"
        : "working",
  };
}

/** Says whether a benchmark is at work, as any login. It reads only. */
export function runningBenchmarkScript(): string {
  return buildScript(
    "benchmark-running",
    { UNIT: BENCHMARK_UNIT, BASE: BENCHMARK_DIR },
    `${WORKING}
${RUNNING}
if working; then running; fi`,
    { tolerant: true },
  );
}

/**
 * The benchmark at work on a server, for the commands that don't run beside one (FR-10608). None
 * when the server can't say: the benchmark holds each app's own start lock as well, which every
 * command takes on the server itself.
 */
export async function runningBenchmark(remote: RemoteExec): Promise<RunningBenchmark | undefined> {
  const result = await remote
    .run(asLogin(runningBenchmarkScript()), { timeoutMs: 20_000 })
    .catch(() => undefined);
  if (result === undefined || result.exitCode !== 0) return undefined;
  return linesOf(result.stdout).flatMap((line) => runningIn(line) ?? [])[0];
}

/**
 * Ends the run at work, if any, then removes what it or an earlier one left. With `run`, only a
 * run with that id is ended; with `forget`, the report of that run goes too. `undo` is the
 * mark of a start of `run` that was cut off. While none of its tests has begun, its report goes and
 * its id is free again (`undone`); after that the run is only stopped. A run with that id which
 * another start began is left alone, and one that ran before and has no report any more is `used`.
 */
export function stopBenchmarkScript(
  options: { run?: string; forget?: string; undo?: string } = {},
): string {
  const id = (run: string | undefined) =>
    run === undefined ? "" : BenchmarkRunIdSchema.parse(run);
  return buildScript(
    "benchmark-stop",
    {
      UNIT: BENCHMARK_UNIT,
      ONLY: id(options.run),
      FORGET: id(options.forget),
      UNDO: options.run === undefined ? "" : markOf(options.undo),
      REPORTS: BENCHMARK_REPORTS_DIR,
    },
    `${CLEAN_FUNCTIONS}
${CLEAN_EARLIER}
${WORKING}
${RUNNING}
${ID_FUNCTIONS}
found=''
mine() { [ "$(cat "$REPORTS/$ONLY/mark" 2>/dev/null)" = "$UNDO" ]; }
undo() { # after the run's end
  if [ ! -d "$REPORTS/$ONLY" ]; then
    # Used, and its report is gone: it ran before, and somebody read it.
    if used "$ONLY"; then echo used; else echo undone; fi
  elif ! mine; then echo undone
  elif ! grep -Eq '^[0-9]+ begin ' "$REPORTS/$ONLY/log"; then
    if keep_ids "$ONLY"; then FORGET=$ONLY; echo undone; else echo "left id"; fi
  fi
}
${ONE_AT_A_TIME}
# A start that is on its way first gets there, so its folder isn't taken from under it.
flock -w 120 8 2>/dev/null || true
settle
if working; then
  if [ -n "$ONLY" ] && ! own "$BASE/$ONLY" "$ONLY"; then running; echo other; exit 0; fi
  if [ -n "$UNDO" ] && ! mine; then echo undone; running; echo other; exit 0; fi
  found=1
  # The unit's own end removes everything, and this waits for it.
  systemctl stop "$UNIT" > /dev/null 2>&1 || true
  n=0
  while working && [ "$n" -lt ${REMOVAL_SECONDS} ]; do n=$((n + 1)); sleep 1; done
  if working; then echo "left unit"; echo removed; exit 0; fi
fi
if [ -n "$UNDO" ]; then undo; fi
systemctl reset-failed "$UNIT" > /dev/null 2>&1 || true
if [ -d "$BASE" ]; then found=1; clean_earlier; fi
if [ -d "$BASE" ]; then echo "left folder"; fi
if command -v docker > /dev/null 2>&1; then
  if [ -n "$(docker ps -aq --filter "label=${BENCHMARK_LABEL}" 2>/dev/null)" ]; then echo "left containers"; fi
fi
# The image a run brought for becoming root: this may run in it, so whoever asked removes it.
if [ -n "$ROOT_LEFT" ] || grep -Eqs '^[0-9]+ root-image$' "$REPORTS"/*/log; then echo root-image; fi
if [ -n "$FORGET" ]; then
  systemctl stop "${REPORT_UNIT_PREFIX}$FORGET.timer" > /dev/null 2>&1 || true
  rm -rf -- "$REPORTS/$FORGET" || echo "left report"
fi
# A run whose end was cut off set no timer for its report.
for folder in "$REPORTS"/*/; do
  [ -d "$folder" ] || continue
  tail -n 1 "$folder/log" 2>/dev/null | grep -Eq '^[0-9]+ done$' || rm -rf -- "$folder"
done
rmdir -- "$REPORTS" 2>/dev/null || true
if [ -n "$found" ]; then echo removed; else echo nothing; fi`,
  );
}

/** What {@link stopBenchmark} did. */
export interface BenchmarkRemoval {
  /** There was a run, or something an earlier one left. */
  found: boolean;
  /** Nothing of a benchmark is left, but for a report that waits and the last runs' ids. */
  clean: boolean;
  /** What is still there when it isn't clean. */
  left: ("files" | "containers" | "the run itself")[];
  /** The image the login became root in is there because a run brought it ({@link dropRootImage}). */
  rootImage?: true;
  /** With `undo`: none of the start's tests began, and nothing of it is left to fetch. */
  undone?: true;
  /** With `undo`: the id had run before this start, and its report is gone. */
  used?: true;
  /** Another run than the one asked for is at work, or another start's, so nothing was done. */
  other?: RunningBenchmark;
}

/**
 * Ends the run at work (only `run`, when given) and removes everything a benchmark brought to the
 * server, whichever run did. The run's report waits there to be read; `forget` removes one that was,
 * and `undo` lets a start of `run` with that mark be repeated ({@link stopBenchmarkScript}).
 * @throws OpsCrewError `COMMAND_FAILED` when the server doesn't answer or can't do it.
 */
export async function stopBenchmark(
  remote: RemoteExec,
  options: { rootImage?: string; run?: string; forget?: string; undo?: string } = {},
): Promise<BenchmarkRemoval> {
  const result = await runAsRoot(remote, stopBenchmarkScript(options), {
    timeoutMs: (REMOVAL_SECONDS * 2 + 60) * 1000,
    privilegeError: ROOT_ERROR,
    ...(options.rootImage === undefined ? {} : { rootImage: options.rootImage }),
  });
  const lines = linesOf(result.stdout);
  if (result.exitCode !== 0 || !/^(removed|nothing|other)$/.test(lines.at(-1) ?? "")) {
    throw readFailure(
      result,
      "OpsCrew could not check that the benchmark is gone from the server.",
      "Check that the server is on and reachable over SSH, then run `opscrew benchmark --stop`.",
    );
  }
  const undone = {
    ...(lines.includes("undone") ? ({ undone: true } as const) : {}),
    ...(lines.includes("used") ? ({ used: true } as const) : {}),
  };
  if (lines.at(-1) === "other") {
    const other = lines.flatMap((line) => runningIn(line) ?? [])[0];
    return {
      found: false,
      clean: true,
      left: [],
      ...undone,
      ...(other === undefined ? {} : { other }),
    };
  }
  const left = lines.flatMap((line) => /^left (.+)$/.exec(line)?.[1] ?? []);
  return {
    found: lines.at(-1) === "removed",
    clean: left.length === 0,
    left: [
      ...(left.includes("unit") ? (["the run itself"] as const) : []),
      ...(left.some((what) => what !== "unit" && what !== "containers")
        ? (["files"] as const)
        : []),
      ...(left.includes("containers") ? (["containers"] as const) : []),
    ],
    ...undone,
    ...(lines.includes("root-image") ? { rootImage: true } : {}),
  };
}
