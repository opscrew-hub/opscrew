// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell parameter expansion in scripts.
/**
 * Runs a benchmark's approved plan on a server (feature 106): `startBenchmark` puts the runner in
 * a transient systemd unit, so nothing depends on the connection; `readBenchmark` follows its log
 * as the login itself; `stopBenchmark` ends it, or removes what an interrupted one left, and says
 * what it could not remove.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { HOLD_FILE, holdTest, moveWaitingTest, OpsCrewError } from "@opscrew/core";
import {
  BENCHMARK_DIR,
  BENCHMARK_LABEL,
  BENCHMARK_UNIT,
  BenchmarkRunIdSchema,
} from "./benchmark-look";
import { type BenchmarkPlan, BenchmarkPlanSchema, benchmarkPlanHash } from "./benchmark-plan";
import { CLEAN_FUNCTIONS, RESULTS_WAIT_SECONDS, renderBenchmarkScript } from "./benchmark-script";
import { APPS_DIR } from "./constants";
import { linesOf } from "./parse";
import { readFailure, runAsRoot } from "./privilege";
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

/** The start: it refuses beside anything else, writes the runner and hands it to systemd. */
export function startBenchmarkScript(plan: BenchmarkPlan, run: string): string {
  return buildScript(
    "benchmark-start",
    {
      UNIT: BENCHMARK_UNIT,
      RUN: BenchmarkRunIdSchema.parse(run),
      APPS: plan.apps.join(" "),
      MODE: plan.mode,
      TOTAL: plan.totalSeconds,
      MAX: plan.maxSeconds,
    },
    `${FAIL_FUNCTION}
${CLEAN_FUNCTIONS}
${CLEAN_EARLIER}
${WORKING}
[ -d /run/systemd/system ] || fail "This server has no systemd, which a benchmark needs to end by itself when the connection drops. Nothing was changed."
for tool in flock setpriv base64 timeout; do
  command -v "$tool" > /dev/null 2>&1 || fail "This server has no $tool command (from util-linux or coreutils), which a benchmark needs. Nothing was changed."
done
if [ "$MODE" = docker ]; then
  docker info > /dev/null 2>&1 || fail "Docker doesn't answer on this server. Nothing was changed."
fi
if working; then
  for folder in "$BASE"/*/; do
    echo "running $(basename "$folder") $(cat "$folder/ends" 2>/dev/null)"
  done
  exit 75
fi
for app in $APPS; do
  dir=${APPS_DIR}/$app
  if ${holdTest("$dir")}; then echo "held $app $(head -n 1 "$dir/${HOLD_FILE}")"; exit 76; fi
  if ${moveWaitingTest("$dir")}; then echo "held $app move waiting"; exit 76; fi
done
clean_earlier > /dev/null
DIR=$BASE/$RUN
made=''
if mkdir -m 0755 "$BASE" 2>/dev/null; then made=1; fi
[ -d "$BASE" ] && [ ! -L "$BASE" ] || fail "OpsCrew could not make its folder $BASE. Nothing was changed."
mkdir -m 0711 "$DIR" || fail "OpsCrew could not make its folder $DIR. Nothing was changed."
printf '%s\\n' "$RUN" > "$DIR/run"
if [ -n "$made" ]; then : > "$DIR/made-base"; fi
( umask 077; cat > "$DIR/run.sh" )
[ -s "$DIR/run.sh" ] || { clean_folder "$RUN"; fail "The benchmark's script did not reach the server. Nothing was changed."; }
printf '%s\\n' "$(($(date +%s) + TOTAL))" > "$DIR/ends"
systemd-run --quiet --collect --unit="$UNIT" --description="OpsCrew's benchmark, which removes itself" \\
  -p KillMode=mixed -p RuntimeMaxSec="$((MAX + ${RESULTS_WAIT_SECONDS}))" -p TimeoutStopSec=${REMOVAL_SECONDS} \\
  -p MemoryMax=${UNIT_MEMORY_MB}M -p TasksMax=1024 -p OOMScoreAdjust=800 \\
  -p "ExecStopPost=/bin/sh $DIR/run.sh clean" /bin/sh "$DIR/run.sh" run >&2 ||
  { clean_folder "$RUN"; fail "systemd did not start the benchmark. Nothing was left on the server."; }
n=0
while [ "$n" -lt 100 ]; do
  if [ -s "$DIR/log" ]; then
    first=$(head -n 1 "$DIR/log")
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
  | { why: "running"; run: string; ends?: number }
  /** `line` is what the app's hold says (`parseHold`). */
  | { why: "held"; app: string; line: string }
  /** A deploy, a snapshot or a timer has the app's lock. */
  | { why: "busy"; app: string };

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
    /** How long the results of a finished run wait there to be read; ten minutes by default. */
    resultsSeconds?: number;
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
  const result = await runAsRoot(remote, startBenchmarkScript(plan, input.run), {
    input: renderBenchmarkScript(plan, input.run, input.resultsSeconds),
    timeoutMs: (REMOVAL_SECONDS + 60) * 1000,
    privilegeError: ROOT_ERROR,
    ...(input.rootImage === undefined ? {} : { rootImage: input.rootImage }),
  });
  const last = linesOf(result.stdout).at(-1) ?? "";
  if (result.exitCode === 75) {
    const [, run = "", ends] = last.split(" ");
    return {
      started: false,
      refusal: { why: "running", run, ...(Number(ends) > 0 ? { ends: Number(ends) } : {}) },
    };
  }
  if (result.exitCode === 76) {
    const [, app = "", ...line] = last.split(" ");
    return { started: false, refusal: { why: "held", app, line: line.join(" ") } };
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

const SKIPS = ["memory", "tool", "image", "container"] as const;
const STOPS = ["memory", "pressure", "killed", "disk", "app", "asked", "folder"] as const;

/** One line of a run's log. */
export type BenchmarkEvent = { at: number } & (
  | { event: "start" | "cleaned" | "left" | "done" }
  | { event: "tools"; names: string[] }
  /** The first line of `/proc/stat` at the start and at the end. */
  | { event: "steal"; line: string }
  /** The kernel's counter of UDP packets it could not deliver, at the start and at the end. */
  | { event: "udp"; errors: number }
  | { event: "busy"; app: string }
  | { event: "begin" | "end"; test: string }
  | { event: "ready"; test: string; seconds: number }
  /** `memory`: too little is free by now; `tool` (`what`), `image`: it could not be brought. */
  | { event: "skipped"; test: string; why: (typeof SKIPS)[number]; what?: string }
  | { event: "result"; test: string; step: string; run: number; output: string }
  | { event: "failed"; test: string; step: string; run: number; code: number; error: string }
  /** The runner's guard ended the run; `app` is whose answer stopped. */
  | { event: "stopped"; why: (typeof STOPS)[number]; app?: string }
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
    case "cleaned":
    case "left":
    case "done":
      return { at, event };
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
      const why = STOPS.find((known) => known === a);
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
  /** `ended`: everything is measured; `gone`: the server has nothing of the run any more. */
  state: "working" | "ended" | "gone";
}

/** How long one reading waits for news before it answers without any. */
const READ_WAIT_SECONDS = 50;

/** Waits for a test to end and prints the log from the line `from`. It reads only. */
export function readBenchmarkScript(run: string, from: number): string {
  return buildScript(
    "benchmark-read",
    {
      LOG: `${BENCHMARK_DIR}/${BenchmarkRunIdSchema.parse(run)}/log`,
      FROM: from,
      WAIT: READ_WAIT_SECONDS,
    },
    `n=0
while [ "$n" -lt "$WAIT" ]; do
  if [ ! -f "$LOG" ]; then echo "@@gone"; exit 0; fi
  # Only at the end of a test, so that this login doesn't come in the middle of the next one.
  if tail -n "+$FROM" "$LOG" | grep -Eq '^[0-9]+ (end|done|stopped|tools)( |$)'; then break; fi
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
    state: events.some((event) => event.event === "done") ? "ended" : "working",
  };
}

/** Ends the run at work, if any, then removes what it or an earlier one left. */
export function stopBenchmarkScript(): string {
  return buildScript(
    "benchmark-stop",
    { UNIT: BENCHMARK_UNIT },
    `${CLEAN_FUNCTIONS}
${CLEAN_EARLIER}
${WORKING}
found=''
if working; then
  found=1
  # The unit's own end removes everything, and this waits for it.
  systemctl stop "$UNIT" > /dev/null 2>&1 || true
  n=0
  while working && [ "$n" -lt ${REMOVAL_SECONDS} ]; do n=$((n + 1)); sleep 1; done
  if working; then echo "left unit"; echo removed; exit 0; fi
fi
systemctl reset-failed "$UNIT" > /dev/null 2>&1 || true
if [ -d "$BASE" ]; then found=1; clean_earlier; fi
if [ -d "$BASE" ]; then echo "left folder"; fi
if command -v docker > /dev/null 2>&1; then
  if [ -n "$(docker ps -aq --filter "label=${BENCHMARK_LABEL}" 2>/dev/null)" ]; then echo "left containers"; fi
fi
if [ -n "$found" ]; then echo removed; else echo nothing; fi`,
  );
}

/** What {@link stopBenchmark} did. */
export interface BenchmarkRemoval {
  /** There was a run, or something an earlier one left. */
  found: boolean;
  /** The server has nothing of a benchmark left. */
  clean: boolean;
}

/**
 * Ends the run at work and removes everything a benchmark brought to the server, whichever run did.
 * @throws OpsCrewError `COMMAND_FAILED` when the server doesn't answer or can't do it.
 */
export async function stopBenchmark(
  remote: RemoteExec,
  options: { rootImage?: string } = {},
): Promise<BenchmarkRemoval> {
  const result = await runAsRoot(remote, stopBenchmarkScript(), {
    timeoutMs: (REMOVAL_SECONDS * 2 + 60) * 1000,
    privilegeError: ROOT_ERROR,
    ...(options.rootImage === undefined ? {} : { rootImage: options.rootImage }),
  });
  const lines = linesOf(result.stdout);
  if (result.exitCode !== 0 || !/^(removed|nothing)$/.test(lines.at(-1) ?? "")) {
    throw readFailure(
      result,
      "OpsCrew could not check that the benchmark is gone from the server.",
      "Check that the server is on and reachable over SSH, then run `opscrew benchmark --stop`.",
    );
  }
  return {
    found: lines.at(-1) === "removed",
    clean: !lines.some((line) => line.startsWith("left ")),
  };
}
