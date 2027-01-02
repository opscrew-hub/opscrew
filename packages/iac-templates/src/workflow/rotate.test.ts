// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@opscrew/core";
import type { DeployPlan, PlanService } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderContext, SERVICE_SPECS, serviceRotation } from "../catalog";
import { withPooler, withServices } from "../catalog/__fixtures__/plans";
import { renderCompose } from "../runtime";
import { nativePlan, nativeServersPlan } from "./__fixtures__/native-servers";
import { withOwnDatabase } from "./__fixtures__/own-database";
import { splitPlan, withMonitoring, withProcesses, withSqlite } from "./__fixtures__/plans";
import { poolPlan } from "./__fixtures__/scaling";
import { fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { agentReload } from "./agent";
import { CREATED_SET } from "./created";
import {
  ROTATE_APPROVAL_FILE,
  ROTATE_DROPPING,
  ROTATE_LOG,
  type RotateAction,
  type RotateStep,
  renderRotateCheck,
  renderRotateScript,
  rotateApprovalLine,
  rotateEnvFiles,
  rotateInput,
} from "./rotate";
import { RESTORE_APPROVAL_FILE, restoreApprovalLine, snapshotScript } from "./snapshot-script";
import { SNAPSHOT_GENERATIONS } from "./snapshots";
import { rollbackCommands, switchCommands } from "./switch";

/**
 * `shop` with a worker and five services: PostgreSQL `db` (a swap), Valkey `cache` and `jobs` (two
 * passwords at once), Meilisearch `search` (a restart) and Redpanda `stream` (a swap whose service
 * restarts with its new env).
 */
const PLAN = withProcesses(
  withServices([
    { kind: "postgres", name: "db" },
    { kind: "valkey", name: "cache" },
    { kind: "valkey", name: "jobs", options: { mode: "queue" } },
    { kind: "meilisearch", name: "search" },
    { kind: "redpanda", name: "stream" },
  ]),
  { workers: [{ name: "worker", command: "node worker.js" }] },
);

/** A command the fake docker plays in the service's container: `change`, `add`, `drop`, `own`. */
const play = (action: string) => ["sh", "-c", action];

const STEPS: RotateStep[] = [
  {
    service: "db",
    envFile: "db.env",
    mode: "swap",
    begin: [play("change")],
    finish: [],
    recreate: false,
  },
  {
    service: "cache",
    envFile: "cache.env",
    mode: "dual",
    begin: [play("add")],
    finish: [play("drop")],
    recreate: false,
  },
  {
    service: "jobs",
    envFile: "jobs.env",
    mode: "dual",
    begin: [play("add")],
    finish: [play("drop")],
    recreate: false,
  },
  {
    service: "search",
    envFile: "search.env",
    mode: "restart",
    begin: [],
    finish: [],
    recreate: true,
  },
  {
    service: "stream",
    envFile: "stream.env",
    mode: "swap",
    begin: [play("change")],
    finish: [],
    recreate: true,
  },
];
const SERVICES = STEPS.map((step) => step.service);

/** The split plan's services on its server `data`: PostgreSQL `db` (a swap), MongoDB `docs` (dual). */
const SPLIT = splitPlan();
const EXTRA: RotateStep[] = [
  STEPS[0] as RotateStep,
  {
    service: "docs",
    envFile: "docs.env",
    mode: "dual",
    begin: [play("add")],
    finish: [play("drop")],
    recreate: false,
  },
];

/** The hash of the approved rotation plan, and of another one. */
const HASH = sha256Hex("the rotation plan of the tests");
const OTHER = sha256Hex("another rotation plan");

/** The running version's image. */
const IMAGE = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;

/**
 * The fake `docker`: logs every call (its arguments only) to $WORK/docker.log.
 * - `exec -e OPSCREW_OLD -e OPSCREW_NEW c-<service> sh -c <action>` plays the service's values in
 *   $WORK/values/<service> (one valid value per line), logging `<service> <action>` to
 *   $WORK/exec.log and printing both values on both streams, as a tool's output can: `change` logs
 *   in with OPSCREW_OLD and makes OPSCREW_NEW the only value, `add` logs in with OPSCREW_OLD and adds
 *   OPSCREW_NEW (both change nothing once OPSCREW_NEW logs in, as the catalog's recipes), `drop`
 *   logs in with OPSCREW_NEW and removes OPSCREW_OLD, `own` only logs. A login
 *   with a value the service doesn't have fails, and so does the action EXEC_FAIL names (any other
 *   action succeeds); the one HOLD_DURING names leaves a restore's hold, as if one began meanwhile.
 *   `own` also logs the service and its two values to $WORK/own.log.
 *   The action EXEC_CUT names is cut off: it did its work, and the script never learns that it did.
 * - Once $WORK/files exists (the container's own files), `exec` runs the command itself, with the
 *   stand-in clients of $WORK/bin. The one the pattern CUT matches, or the CUT_ATth, is cut off
 *   (with CUT_BEFORE: before it did anything).
 * - `compose ps -q <service>` prints `c-<service>` while $WORK/running/<service> exists; `ps -aq app`
 *   the app's containers ($WORK/apps/list); `ps -aq <worker>` `p-<worker>` for those in PROCESSES.
 * - `compose up` of services or workers creates again each whose env file (the app's for those in
 *   PROCESSES, its database's for a pooler `<service>-pooler`) differs from the one it was created with ($WORK/created/<service>), or every one with
 *   `--force-recreate`, logging it to $WORK/recreated.log; it fails for the service UP_FAIL names,
 *   and is cut off once it created the one UP_CUT names.
 *   `--scale app=<n>` starts app containers `a<k>` up to n, each keeping the `app.env` it started
 *   with ($WORK/apps/a<k>.env); `up … app` alone replaces them with one.
 * - kamal-proxy's `deploy` in the edge's project routes the app to its `--target`
 *   ($WORK/route), or fails with HEALTH_FAIL; `pause` and `resume` are logged to $WORK/kamal.log.
 * - The container `old1` of the companion OLD_COMPANION runs PostgreSQL and writes to OLD_VOLUME (or
 *   only reads it, with OLD_READS); with DOCKER_DOWN Docker lists no container of a volume.
 *   `docker stop` of it ends it.
 * - `stop` and `rm` remove an app container; `inspect --format` names it `/shop-app-<k>`, and gives
 *   a worker's status `running` and its restart count ($WORK/restarts/p-<worker>, 0 by default).
 */
const FAKE_DOCKER = [
  // Bash's own commands only: a new process costs a lot under Git Bash.
  "#!/bin/bash",
  'echo "docker $*" >> "$WORK/docker.log"',
  'project="${PWD##*/}"',
  'if [[ "$1" == compose ]]; then',
  "  shift",
  '  while [[ "$1" == -p || "$1" == -f ]]; do',
  '    if [[ "$1" == -p ]]; then project="$2"; fi',
  "    shift 2",
  "  done",
  '  set -- compose "$@"',
  // With OpsCrew's agent (REQUIRE_IDS), Compose refuses a project whose .env lacks the ids.
  '  if [[ -n "${REQUIRE_IDS:-}" && "$project" != opscrew-edge ]]; then',
  "    for id in OPSCREW_DEPLOY_UID OPSCREW_DEPLOY_GID; do",
  '      grep -q "^$id=[0-9]" .env || { echo "required variable $id is missing a value" >&2; exit 1; }',
  "    done",
  "  fi",
  "fi",
  'last="${*: -1}"',
  'apps="$WORK/apps"',
  // A file's whole text in $text.
  'slurp() { text=""; IFS= read -r -d "" text < "$1" || true; }',
  "start_app() {",
  '  local n; read -r n < "$WORK/next"',
  '  echo $(( n + 1 )) > "$WORK/next"',
  '  echo "a$n" >> "$apps/list"',
  '  slurp app.env; printf "%s" "$text" > "$apps/a$n.env"',
  "}",
  'case "$1 $2" in',
  '  "exec -e")',
  '    svc="${6#c-}"; action="$last"',
  '    echo "$svc $action" >> "$WORK/exec.log"',
  '    echo "$action $svc: ${OPSCREW_OLD:-} to ${OPSCREW_NEW:-}"',
  '    echo "$action $svc: ${OPSCREW_OLD:-} to ${OPSCREW_NEW:-}" >&2',
  '    [[ "${EXEC_FAIL:-}" != "$svc $action" ]] || exit 1',
  '    [[ "${HOLD_DURING:-}" != "$svc $action" ]] || : > .snapshots/.held',
  '    if [[ -d "$WORK/files" ]]; then',
  '      echo >> "$WORK/execs"; mapfile -t execs < "$WORK/execs"',
  '      cut=""; [[ "$action" != ${CUT:-} && "${#execs[@]}" != "${CUT_AT:-}" ]] || cut=1',
  '      [[ -z "$cut" || -z "${CUT_BEFORE:-}" ]] || exit 137',
  "      for path in /tmp/ /etc/nats/ /etc/clickhouse-server/users.d/; do",
  '        action="${action//"$path"opscrew-/$WORK/files/opscrew-}"',
  "      done",
  '      "$7" "$8" "${action//"/opt/kafka/bin/"/}" || exit',
  '      [[ -z "$cut" ]] || exit 137',
  "      exit 0",
  "    fi",
  '    v="$WORK/values/$svc"',
  '    mapfile -t have < "$v"',
  '    has() { local x; for x in "${have[@]}"; do [[ "$x" == "$1" ]] && return 0; done; return 1; }',
  '    case "$action" in',
  '      change) has "$OPSCREW_NEW" || { has "$OPSCREW_OLD" || exit 2; printf "%s\\n" "$OPSCREW_NEW" > "$v"; } ;;',
  '      add) has "$OPSCREW_NEW" || { has "$OPSCREW_OLD" || exit 2; printf "%s\\n" "$OPSCREW_NEW" >> "$v"; } ;;',
  "      drop)",
  '        has "$OPSCREW_NEW" || exit 2',
  '        : > "$v"; for x in "${have[@]}"; do [[ "$x" == "$OPSCREW_OLD" ]] || printf "%s\\n" "$x" >> "$v"; done ;;',
  '      own) echo "$svc $OPSCREW_OLD $OPSCREW_NEW" >> "$WORK/own.log" ;;',
  "    esac",
  '    [[ "${EXEC_CUT:-}" != "$svc $action" ]] || exit 137 ;;',
  '  "compose ps")',
  '    if [[ "$last" == app ]]; then',
  '      mapfile -t ids < "$apps/list"; for id in "${ids[@]}"; do echo "$id"; done',
  '    elif [[ " ${PROCESSES:-} " == *" $last "* ]]; then echo "p-$last"',
  '    elif [[ -f "$WORK/running/$last" ]]; then echo "c-$last"; fi ;;',
  '  "compose up")',
  '    [[ "$project" != opscrew-edge ]] || exit 0',
  '    scale=" --scale app=([0-9]+) "',
  '    if [[ " $* " =~ $scale ]]; then',
  '      mapfile -t ids < "$apps/list"',
  "      for (( k = ${#ids[@]}; k < BASH_REMATCH[1]; k++ )); do start_app; done",
  '    elif [[ "$last" == app ]]; then',
  '      : > "$apps/list"; start_app',
  "    else",
  '      for arg in "${@:3}"; do',
  '        [[ "$arg" != -* && "$arg" != app-proxy && "$arg" != kamal-proxy ]] || continue',
  '        if [[ "${UP_FAIL:-}" == "$arg" ]]; then echo "container $arg is unhealthy" >&2; exit 1; fi',
  '        env="$arg.env"; [[ " ${PROCESSES:-} " != *" $arg "* ]] || env=app.env; [[ "$arg" != *-pooler ]] || env="${arg%-pooler}.env"',
  '        slurp "$env"; now="$text"; slurp "$WORK/created/$arg"',
  '        if [[ " $* " == *" --force-recreate "* || "$now" != "$text" ]]; then',
  '          printf "%s" "$now" > "$WORK/created/$arg"; echo "$arg" >> "$WORK/recreated.log"',
  "        fi",
  '        [[ "${UP_CUT:-}" != "$arg" ]] || exit 137',
  "      done",
  "    fi ;;",
  '  "compose exec")',
  '    [[ "$4" == app-proxy || "$4" == kamal-proxy ]] || exit 1',
  '    if [[ "$project" == opscrew-edge && "$6" == remove ]]; then exit 0; fi',
  '    if [[ "$6" == deploy ]]; then',
  '      if [[ -n "${HEALTH_FAIL:-}" ]]; then echo "Error: target failed to become healthy within configured timeout (60s)" >&2; exit 1; fi',
  '      target=""; prev=""; for arg in "$@"; do [[ "$prev" == --target ]] && target="$arg"; prev="$arg"; done',
  '      echo "${target%%:*}" > "$WORK/route"',
  '    elif [[ "$project" != opscrew-edge ]]; then echo "$6" >> "$WORK/kamal.log"; fi ;;',
  '  "ps -aq")',
  '    [[ -z "${DOCKER_DOWN:-}" ]] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; }',
  '    [[ -z "${OLD_COMPANION:-}" || "$*" != *"volume=$OLD_VOLUME "* ]] || echo old1 ;;',
  '  "inspect --format")',
  '    if [[ "$last" == old1 ]]; then',
  '      case "$3" in',
  '        *State.Status*) if [[ -f "$WORK/old1.stopped" ]]; then echo exited; else echo running; fi ;;',
  '        *Mounts*) [[ -n "${OLD_READS:-}" ]] || echo "$OLD_VOLUME " ;;',
  '        *Config.Image*) echo "postgres:17@sha256:0" ;;',
  '        *) echo "$OLD_COMPANION" ;;',
  "      esac",
  "      exit 0",
  "    fi",
  '    restarts=0; [[ ! -f "$WORK/restarts/$last" ]] || read -r restarts < "$WORK/restarts/$last"',
  '    case "$3" in',
  '      "{{.Name}}") echo "/$project-app-${last#a}" ;;',
  '      "{{.RestartCount}}") echo "$restarts" ;;',
  '      *) echo "running:$restarts" ;;',
  "    esac ;;",
  '  "stop "* | "rm "*)',
  '    [[ "$last" != old1 ]] || : > "$WORK/old1.stopped"',
  '    mapfile -t ids < "$apps/list"; : > "$apps/list"',
  '    for id in "${ids[@]}"; do [[ "$id" == "$last" ]] || echo "$id" >> "$apps/list"; done ;;',
  "esac",
].join("\n");

/**
 * The stand-in `mysql` and `mysqladmin`: accounts in $WORK/accounts/<user>@<host>, the password on
 * the first line and the one it retains, if any, on the second, as MySQL keeps them. `mysql` logs in
 * with either (root over the socket) and takes the recipe's statements on stdin; `mysqladmin ping`
 * passes, also with a refused login, unless PING_FAIL is set.
 */
const FAKE_MYSQL = [
  "#!/bin/bash",
  'if [[ "${0##*/}" == mysqladmin ]]; then [[ -z "${PING_FAIL:-}" ]]; exit; fi',
  'password=""',
  'while IFS= read -r line; do [[ "$line" != password=* ]] || password="${line#password=}"; done < "${1#--defaults-extra-file=}"',
  'for arg in "$@"; do [[ "$arg" != -u* ]] || user="${arg#-u}"; done',
  "host=%; [[ $user != root ]] || host=localhost",
  'mapfile -t have < "$WORK/accounts/$user@$host"',
  'if [[ "$password" != "${have[0]}" && "$password" != "${have[1]:-none}" ]]; then echo "ERROR 1045: Access denied" >&2; exit 1; fi',
  '[[ " $* " != *" -e "* ]] || exit 0',
  `statement="^[[:space:]]*ALTER USER '([a-z]+)'@'([^']+)' (.+)$"`,
  `identified="^IDENTIFIED BY '([^']*)'( RETAIN CURRENT PASSWORD)?$"`,
  'while IFS= read -r -d ";" sql; do',
  '  [[ "$sql" =~ $statement ]] || exit 2',
  '  account="$WORK/accounts/${BASH_REMATCH[1]}@${BASH_REMATCH[2]}"; change="${BASH_REMATCH[3]}"',
  '  mapfile -t have < "$account"',
  '  if [[ "$change" == "DISCARD OLD PASSWORD" ]]; then echo "${have[0]}" > "$account"',
  '  elif [[ "$change" =~ $identified ]]; then',
  '    kept="${have[1]:-}"; [[ -z "${BASH_REMATCH[2]}" ]] || kept="${have[0]}"',
  '    echo "${BASH_REMATCH[1]}" > "$account"; [[ -z "$kept" ]] || echo "$kept" >> "$account"',
  "  else exit 2; fi",
  "done",
].join("\n");

/** The stand-in clients of the other services, one script for all of them. */
const FAKE_CLIENTS = readFileSync(
  new URL("./__fixtures__/service-clients.sh", import.meta.url),
  "utf8",
);

/**
 * Every service whose values change with commands (Garage's key has no value, and its own tests):
 * its options, and for each secret of its recipe, in order, the accounts of $WORK/accounts it is
 * the password of.
 */
const RECIPES: readonly [
  kind: PlanService["kind"],
  options: Record<string, unknown>,
  accounts: readonly (readonly string[])[],
][] = [
  ["postgres", { logins: "separate" }, [["app"], ["app_owner"], ["app_runtime"]]],
  ["mysql", {}, [["app@%"], ["root@localhost", "root@%"]]],
  ["mariadb", {}, [["app@%"], ["root@localhost", "root@%"]]],
  ["mongodb", {}, [["app"]]],
  ["valkey", { mode: "cache" }, [["default"]]],
  ["redis", { mode: "cache" }, [["default"]]],
  ["dragonfly", { mode: "cache" }, [["default"]]],
  ["rabbitmq", {}, [["app"]]],
  ["nats", {}, [["token"]]],
  ["kafka", { login: true }, [["app"]]],
  ["redpanda", { login: true }, [["app"]]],
  ["opensearch", {}, [["admin"]]],
  ["elasticsearch", {}, [["elastic"]]],
  ["clickhouse", {}, [["app"]]],
  ["neo4j", {}, [["neo4j"]]],
];

/** The fake `flock`: logged; with FLOCK_BUSY, `-n` finds the lock held, as while a deploy runs. */
const FAKE_FLOCK = [
  "#!/bin/sh",
  'echo "flock $*" >> "$WORK/docker.log"',
  'if [ "$1" = -n ] && [ -n "${FLOCK_BUSY:-}" ]; then exit 1; fi',
].join("\n");

/** The fake `sleep`: logged, returns at once; meanwhile the worker CRASH names restarts once. */
const FAKE_SLEEP = [
  "#!/bin/bash",
  'echo "sleep $*" >> "$WORK/docker.log"',
  'if [[ -n "${CRASH:-}" ]]; then mkdir -p "$WORK/restarts"; echo 1 > "$WORK/restarts/p-$CRASH"; fi',
].join("\n");

/** This system's `cp`, which the fake one runs for every copy but one to a `.previous` file. */
const REAL_CP = spawnSync("sh", ["-c", "command -v cp"], { encoding: "utf8" }).stdout?.trim();
const FAKE_CP = [
  "#!/bin/sh",
  'case "$*" in *.previous) echo "cp: No space left on device" >&2; exit 1 ;; esac',
  `exec ${REAL_CP} "$@"`,
].join("\n");

/**
 * This system's `mv`, which the fake one runs for every move but the CUT_MVth, or the first onto
 * CUT_MV_TO: there the script is cut off before it.
 */
const REAL_MV = spawnSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).stdout?.trim();
const FAKE_MV = [
  "#!/bin/sh",
  'echo >> "$WORK/mv.count"',
  'for last in "$@"; do :; done',
  'if [ "$(wc -l < "$WORK/mv.count")" -eq "${CUT_MV:-0}" ] || [ "$last" = "${CUT_MV_TO:-}" ]; then exit 137; fi',
  `exec ${REAL_MV} "$@"`,
].join("\n");

let work = "";
const appDir = () => `${work}/srv/apps/shop`;
const at = (name: string) => `${appDir()}/${name}`;
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
const lines = (path: string) => (read(path) ?? "").split("\n").filter(Boolean);
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
const windows = process.platform === "win32";

/**
 * The services with values: those of {@link STEPS} on the app's server, and MongoDB `docs`, which
 * the split plan keeps on the server `data` beside `db` ({@link EXTRA}).
 */
const NAMES = [...SERVICES, "docs"];

/** Each service's old and new value, made for each test. */
let values: { old: string; new: string }[] = [];
const value = (service: string) => values[NAMES.indexOf(service)] ?? { old: "", new: "" };

/**
 * The env files with the old or the new values: the app's, the workers' beside a pooler (050),
 * which only a plan with one reads, and `<service>.env` of each.
 */
function envFiles(which: "old" | "new"): Record<string, string> {
  const pick = (service: string) => value(service)[which];
  return {
    "worker.db.env": `DB_SECRET=${pick("db")}\n`,
    "app.env": `${NAMES.map((service) => `${service.toUpperCase()}_SECRET=${pick(service)}`).join("\n")}\nPORT=3000\n`,
    ...Object.fromEntries(NAMES.map((service) => [`${service}.env`, `SECRET=${pick(service)}\n`])),
  };
}

/**
 * A server before the rotation: `.env` naming the image that runs, every env file with the old
 * values, every service running with them, the web as `a0` (kamal-proxy's route) and the worker
 * created from the old `app.env`.
 */
function server(): void {
  write(at(".env"), `APP_IMAGE=${IMAGE}\n`);
  const old = envFiles("old");
  for (const [file, content] of Object.entries(old)) write(at(file), content);
  for (const service of NAMES) {
    write(`${work}/running/${service}`, "");
    write(`${work}/values/${service}`, `${value(service).old}\n`);
    write(`${work}/created/${service}`, old[`${service}.env`] ?? "");
  }
  write(`${work}/created/worker`, old["app.env"] ?? "");
  write(`${work}/apps/list`, "a0\n");
  write(`${work}/apps/a0.env`, old["app.env"] ?? "");
  write(`${work}/route`, "shop-app-0\n");
  write(`${work}/next`, "1\n");
}

/** The one-time approval of `action` for `hash`, valid for `seconds` more. */
function approve(action: RotateAction = "rotate", hash = HASH, seconds = 1800): void {
  const line = rotateApprovalLine(hash, action, Math.floor(Date.now() / 1000) + seconds);
  write(at(ROTATE_APPROVAL_FILE), `${line}\n`);
}

/** Every output of the runs of a test, which must never hold a value. */
let outputs: string[] = [];

/**
 * `sh rotate.sh <args>` as opscrew rotate runs it, the fakes first on PATH, with `input` (the new
 * env files and the values by default) on stdin.
 */
function run(
  args: readonly string[] = [HASH],
  env: Record<string, string> = {},
  o: {
    steps?: readonly RotateStep[];
    plan?: DeployPlan;
    server?: string;
    input?: string;
  } = {},
) {
  const steps = o.steps ?? STEPS;
  const script = `${work}/rotate.sh`;
  write(script, `${renderRotateScript(o.plan ?? PLAN, steps, o.server).join("\n")}\n`);
  const input =
    o.input ??
    rotateInput(
      o.plan ?? PLAN,
      steps,
      { envFiles: envFiles("new"), values: steps.map((s) => value(s.service)) },
      o.server,
    );
  const result = spawnSync(
    "sh",
    [
      "-c",
      'PATH="$(cd "$WORK/bin" && pwd):$PATH"; export PATH; exec sh "$0" "$@"',
      script,
      ...args,
    ],
    {
      input,
      env: {
        ...process.env,
        WORK: work,
        OPSCREW_APPS_DIR: `${work}/srv/apps`,
        OPSCREW_EDGE_DIR: `${work}/srv/edge`,
        PROCESSES: "worker",
        ...env,
      },
      encoding: "utf8",
    },
  );
  const output = `${result.stdout}${result.stderr}`;
  outputs.push(output);
  return { status: result.status, output, stdout: result.stdout, stderr: result.stderr };
}

/** The valid values of each service now. */
const valid = (service: string) => lines(`${work}/values/${service}`);
/** How often each service's action ran, failed tries included (`<service> <action>`). */
const ran = (call: string) => lines(`${work}/exec.log`).filter((line) => line === call).length;
const recreatedList = () => lines(`${work}/recreated.log`);
/** The `app.env` of the app's copy kamal-proxy routes to. */
const routedEnv = () => {
  const name = (read(`${work}/route`) ?? "").trim();
  return read(`${work}/apps/a${name.replace(/^shop-app-/, "")}.env`);
};
const held = () => existsSync(at(".snapshots/.held"));

/**
 * Each service takes one value only, the one the app that gets the requests was started with. A
 * `restart` service takes the value of the env file it was created with: no command changes it, so
 * the fake's `values/` keeps its old one.
 */
function expectAppLogsIn(which: "old" | "new"): void {
  const app = new Map(
    (routedEnv() ?? "").split("\n").map((line) => line.split("=", 2) as [string, string]),
  );
  expect(read(at("app.env"))).toBe(routedEnv());
  for (const { service, mode } of STEPS) {
    const takes =
      mode === "restart"
        ? lines(`${work}/created/${service}`).map((line) => line.replace(/^SECRET=/, ""))
        : valid(service);
    expect(takes, service).toEqual([value(service)[which]]);
    expect(app.get(`${service.toUpperCase()}_SECRET`), service).toBe(takes[0]);
  }
}

/** The server holds the new values everywhere and the old ones nowhere: the rotation is done. */
function expectRotated(): void {
  const fresh = envFiles("new");
  for (const file of rotateEnvFiles(PLAN, STEPS)) expect(read(at(file)), file).toBe(fresh[file]);
  expect(valid("db")).toEqual([value("db").new]);
  expect(valid("cache")).toEqual([value("cache").new]);
  expect(valid("jobs")).toEqual([value("jobs").new]);
  expect(valid("stream")).toEqual([value("stream").new]);
  expect(read(`${work}/created/search`)).toBe(fresh["search.env"]);
  expect(read(`${work}/created/stream`)).toBe(fresh["stream.env"]);
  expect(read(`${work}/created/worker`)).toBe(fresh["app.env"]);
  expect(routedEnv()).toBe(fresh["app.env"]);
  expect(lines(`${work}/apps/list`)).toHaveLength(1);
  expect(held()).toBe(false);
  for (const file of rotateEnvFiles(PLAN, STEPS)) {
    expect(existsSync(at(`.rotate/${file}.previous`)), file).toBe(false);
  }
  expect(existsSync(at(".rotate/state"))).toBe(false);
}

/** The server holds the old values everywhere and the new ones nowhere: as before the rotation. */
function expectUndone(): void {
  const old = envFiles("old");
  for (const [file, content] of Object.entries(old)) expect(read(at(file)), file).toBe(content);
  for (const service of ["db", "cache", "jobs", "stream"]) {
    expect(valid(service), service).toEqual([value(service).old]);
  }
  expect(held()).toBe(false);
  expect(existsSync(at(".rotate/state"))).toBe(false);
  for (const file of rotateEnvFiles(PLAN, STEPS)) {
    expect(existsSync(at(`.rotate/${file}.previous`)), file).toBe(false);
  }
}

/** Nothing on the server changed (the refusals). */
function expectUnchanged(): void {
  const old = envFiles("old");
  for (const [file, content] of Object.entries(old)) expect(read(at(file)), file).toBe(content);
  for (const step of STEPS) expect(valid(step.service)).toEqual([value(step.service).old]);
  expect(read(`${work}/exec.log`)).toBeUndefined();
  expect(read(`${work}/recreated.log`)).toBeUndefined();
  expect(held()).toBe(false);
  expect(existsSync(at(".rotate/state"))).toBe(false);
}

describe("rotateInput and rotateEnvFiles", () => {
  it("lists the app's env file first, then each step's once", () => {
    const [db, cache] = STEPS as [RotateStep, RotateStep];
    expect(rotateEnvFiles(PLAN, [cache, cache, db])).toEqual(["app.env", "cache.env", "db.env"]);
  });

  it("puts each env file in base64 on a line, then each step's two values", () => {
    const steps = [STEPS[0] as RotateStep];
    const input = rotateInput(PLAN, steps, {
      envFiles: { "app.env": "A=1\n", "db.env": "B=two words\n" },
      values: [{ old: "first", new: "second" }],
    });
    const decoded = input.split("\n");
    expect(Buffer.from(decoded[0] ?? "", "base64").toString()).toBe("A=1\n");
    expect(Buffer.from(decoded[1] ?? "", "base64").toString()).toBe("B=two words\n");
    expect(decoded.slice(2)).toEqual(["first", "second", ""]);
  });

  it("refuses an input without an env file, a value per step, or with a line break in a value", () => {
    const steps = [STEPS[0] as RotateStep];
    const pair = { old: "first", new: "second" };
    expect(() => rotateInput(PLAN, steps, { envFiles: { "app.env": "" }, values: [pair] })).toThrow(
      "no new db.env",
    );
    expect(() =>
      rotateInput(PLAN, steps, { envFiles: { "app.env": "", "db.env": "" }, values: [] }),
    ).toThrow("each step");
    expect(() =>
      rotateInput(PLAN, steps, {
        envFiles: { "app.env": "", "db.env": "" },
        values: [{ old: "a\nb", new: "c" }],
      }),
    ).toThrow("line break");
  });
});

describe("renderRotateScript", () => {
  const script = renderRotateScript(PLAN, STEPS).join("\n");

  it("gives a service's command the values only in docker's environment", () => {
    expect(script).toContain(
      `OPSCREW_OLD="$rot_old_1" OPSCREW_NEW="$rot_new_1" docker exec -e OPSCREW_OLD -e OPSCREW_NEW "$rot_c" 'sh' '-c' 'change' < /dev/null >> ${ROTATE_LOG} 2>&1`,
    );
  });

  it("moves only the app and the services whose step recreates them, and pulls nothing", () => {
    expect(script).not.toContain("pull");
    expect(script).not.toMatch(/compose (exec -T (?!app-proxy|kamal-proxy)|run)/);
    const ups = script.split("\n").filter((line) => line.includes("docker compose up"));
    for (const line of ups) expect(line).not.toMatch(/ (db|cache|jobs)( |$)/);
    expect(ups.some((line) => line.includes("--scale"))).toBe(true);
    expect(
      ups.some((line) => line.trim().startsWith("docker compose up -d --no-deps worker")),
    ).toBe(true);
  });

  it("writes .env with the ids the server's .env has, never ids of its own", () => {
    expect(script).not.toContain("id -u");
    expect(script).not.toMatch(/printf 'APP_IMAGE=%s\\n' "\$APP_IMAGE" > \.env/);
  });

  it("creates OpsCrew's agent again after each write of env files, its undo's too", () => {
    const all = renderRotateScript(withMonitoring(PLAN), STEPS).map((line) => line.trim());
    const [reload] = agentReload([], ROTATE_LOG);
    const writes = all.flatMap((line, i) =>
      /^mv -f \S+\.env\.new \S+\.env$/.test(line) ? [i] : [],
    );
    // search's restart in step 3, the env files in step 4, and the undo's old ones.
    expect(writes.length).toBe(1 + 2 * rotateEnvFiles(withMonitoring(PLAN), STEPS).length);
    const written =
      /^(printf '%s' "\$rot_env_\d+" \| base64 -d > |mv -f \S+\.env\.new |cp \.rotate\/|bash -c )/;
    for (const i of writes) {
      const next = all.slice(i + 1).find((line) => !written.test(line));
      expect(next, all[i]).toBe(reload);
    }
  });
});

describe.skipIf(!shWorks())("rotate.sh", { timeout: 180_000 }, () => {
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-rotate-")).replaceAll("\\", "/");
    fakeBin(work, { docker: FAKE_DOCKER, flock: FAKE_FLOCK, sleep: FAKE_SLEEP });
    values = NAMES.map(() => ({
      old: randomBytes(16).toString("hex"),
      new: randomBytes(16).toString("hex"),
    }));
    outputs = [];
    server();
  });
  afterEach(() => {
    // Nothing a run printed, and no command line docker got, holds an old or a new value.
    const calls = read(`${work}/docker.log`) ?? "";
    for (const pair of values) {
      for (const secret of [pair.old, pair.new]) {
        for (const output of outputs) expect(output).not.toContain(secret);
        expect(calls).not.toContain(secret);
      }
    }
    rmSync(work, { recursive: true, force: true });
  });

  it("rotates every step in order, the app switching with the image that runs, and holds the deploys meanwhile", () => {
    approve();
    const result = run();
    expect(result.status, result.output).toBe(0);
    expect(result.stdout).toContain("OpsCrew rotated the credentials on the app's server");
    expectRotated();
    // Each step's change ran once, in order; only Redpanda and Meilisearch were created again
    // (Meilisearch first, in step 3), then the worker with the app.
    for (const call of ["db change", "cache add", "jobs add", "stream change", "cache drop"]) {
      expect(ran(call), call).toBe(1);
    }
    expect(lines(`${work}/exec.log`)).toEqual([
      "db change",
      "cache add",
      "jobs add",
      "stream change",
      "cache drop",
      "jobs drop",
    ]);
    expect(recreatedList()).toEqual(["search", "stream", "worker"]);
    const calls = lines(`${work}/docker.log`);
    const callAt = (text: string) => calls.findIndex((call) => call.includes(text));
    expect(calls[0]).toBe("flock -n 7");
    expect(callAt("--scale app=2 app")).toBeGreaterThan(callAt("--wait stream"));
    expect(callAt("kamal-proxy deploy shop --target shop-app-1:3000")).toBeGreaterThan(
      callAt("--scale app=2 app"),
    );
    expect(callAt("c-cache sh -c drop")).toBeGreaterThan(callAt("kamal-proxy deploy shop"));
    expect(calls.some((call) => call.includes("pull"))).toBe(false);
    // No compose.yaml with OpsCrew's agent here: it is never created again.
    expect(calls.some((call) => call.includes("opscrew-agent"))).toBe(false);
    // The image is the one .env names, written back unchanged.
    expect(read(at(".env"))).toBe(`APP_IMAGE=${IMAGE}\n`);
    // The approval is used, and the commands' output stays on the server only.
    expect(existsSync(at(ROTATE_APPROVAL_FILE))).toBe(false);
    expect(read(at(ROTATE_LOG))).toContain(value("db").new);
    if (!windows) {
      for (const file of [...rotateEnvFiles(PLAN, STEPS), ROTATE_LOG])
        expect(mode(at(file))).toBe("600");
    }
    // The approval was used: a run needs a new one.
    const again = run();
    expect(again.status).toBe(1);
    expect(again.stderr).toContain("A rotation needs its one-time approval");
    expect(ran("db change")).toBe(1);
  });

  describe("with PgBouncer beside db (050)", () => {
    const plan = withPooler(PLAN);
    /** {@link STEPS} with db's step the rotation of `secret`. */
    const rotating = (secret: string) =>
      STEPS.map((step) => (step.service === "db" ? { ...step, secrets: [secret] } : step));
    const calls = () => lines(`${work}/docker.log`);
    const callAt = (text: string) => calls().findIndex((call) => call.includes(text));
    const pooler = "--force-recreate db-pooler";

    it("creates db-pooler again from the new db.env once db has the runtime login's new password, before the app's switch", () => {
      approve();
      const steps = rotating("runtime-password");
      const result = run([HASH], {}, { plan, steps });
      expect(result.status, result.output).toBe(0);
      expectRotated();
      expect(read(`${work}/created/db-pooler`)).toBe(envFiles("new")["db.env"]);
      // The workers' own env file holds the runtime login's new password before they restart.
      expect(read(at("worker.db.env"))).toBe(envFiles("new")["worker.db.env"]);
      if (!windows) expect(mode(at("worker.db.env"))).toBe("600");
      expect(recreatedList().filter((name) => name === "db-pooler")).toHaveLength(1);
      expect(callAt(pooler)).toBeGreaterThan(callAt("c-db sh -c change"));
      expect(callAt(pooler)).toBeGreaterThan(callAt("--wait stream"));
      expect(callAt(pooler)).toBeLessThan(callAt("--scale app=2 app"));
    });

    it("creates it again from the old db.env on an undo, once db has the old password, before the app's switch back", () => {
      approve();
      const steps = rotating("runtime-password");
      expect(run([HASH], { HEALTH_FAIL: "1" }, { plan, steps }).status).toBe(1);
      expect(read(`${work}/created/db-pooler`)).toBe(envFiles("new")["db.env"]);
      write(`${work}/docker.log`, "");
      approve("undo");
      const undone = run(["--undo", HASH], {}, { plan, steps });
      expect(undone.status, undone.output).toBe(0);
      expectUndone();
      expect(read(`${work}/created/db-pooler`)).toBe(envFiles("old")["db.env"]);
      expect(read(at("worker.db.env"))).toBe(envFiles("old")["worker.db.env"]);
      expect(callAt(pooler)).toBeGreaterThan(callAt("c-db sh -c change"));
      expect(callAt(pooler)).toBeLessThan(callAt("kamal-proxy deploy shop"));
    });

    it("leaves it alone when another of db's passwords rotates", () => {
      approve();
      const result = run([HASH], {}, { plan, steps: rotating("password") });
      expect(result.status, result.output).toBe(0);
      expect(recreatedList()).not.toContain("db-pooler");
      expect(read(`${work}/docker.log`)).not.toContain("db-pooler");
    });
  });

  it("creates OpsCrew's agent again after the env files change where the server's compose.yaml runs it", () => {
    const agentUps = () =>
      lines(`${work}/docker.log`).filter((call) =>
        call.includes("--force-recreate opscrew-agent-proxy opscrew-agent"),
      );
    write(
      at("compose.yaml"),
      renderCompose(PLAN, { serverAgent: "on", opscrewVersion: "0.1.0" }).content,
    );
    approve();
    expect(run([HASH], { HEALTH_FAIL: "1" }).status).toBe(1);
    // After search's new env file (step 3) and after the others (step 4), each time before the
    // services start with them.
    const calls = lines(`${work}/docker.log`);
    const indexes = (text: string) => calls.flatMap((call, i) => (call.includes(text) ? [i] : []));
    const agent = indexes("opscrew-agent");
    const waits = indexes("--no-deps --wait ");
    expect(agentUps()).toHaveLength(2);
    expect(waits).toHaveLength(2);
    expect([agent[0], waits[0], agent[1], waits[1]]).toEqual(
      [...agent, ...waits].sort((a, b) => a - b),
    );
    approve("undo");
    const undone = run(["--undo", HASH]);
    expect(undone.status, undone.output).toBe(0);
    expectUndone();
    expect(agentUps()).toHaveLength(3);
    // A failure only warns, on stderr, and the rotation goes on.
    approve();
    const failed = run([HASH], { UP_FAIL: "opscrew-agent-proxy" });
    expect(failed.status, failed.output).toBe(0);
    expectRotated();
    expect(failed.stderr).toContain(
      "OpsCrew's agent for the dashboard did not start again with the changed env files",
    );
  });

  it("keeps the deploy user's ids the server's .env has (OpsCrew's agent), through an undo and a rotation", () => {
    // Ids no `id -u` of the test's user gives: they come from the server's .env.
    const ids = `APP_IMAGE=${IMAGE}\nOPSCREW_DEPLOY_UID=4242\nOPSCREW_DEPLOY_GID=4343\n`;
    write(at(".env"), ids);
    approve();
    expect(run([HASH], { REQUIRE_IDS: "1", HEALTH_FAIL: "1" }).status).toBe(1);
    approve("undo");
    const undone = run(["--undo", HASH], { REQUIRE_IDS: "1" });
    expect(undone.status, undone.output).toBe(0);
    expectUndone();
    expect(read(at(".env"))).toBe(ids);
    approve();
    const rotated = run([HASH], { REQUIRE_IDS: "1" });
    expect(rotated.status, rotated.output).toBe(0);
    expectRotated();
    expect(read(at(".env"))).toBe(ids);
    // A later Compose call in the app's folder, as the next deploy or opscrew logs makes.
    const after = runSh([`cd ${appDir()}`, "docker compose ps -q db"], [], {
      WORK: work,
      REQUIRE_IDS: "1",
    });
    expect(after.status, after.output).toBe(0);
    expect(after.stdout).toBe("c-db");
  });

  it("keeps OPSCREW_PRIVATE_IPV4 in .env alongside deploy ids through an undo and a rotation so plain docker compose ps works", () => {
    const envWithPrivateIp = `APP_IMAGE=${IMAGE}\nOPSCREW_DEPLOY_UID=4242\nOPSCREW_DEPLOY_GID=4343\nOPSCREW_PRIVATE_IPV4=10.114.0.5\n`;
    write(at(".env"), envWithPrivateIp);
    approve();
    expect(run([HASH], { REQUIRE_IDS: "1", HEALTH_FAIL: "1" }).status).toBe(1);
    approve("undo");
    const undone = run(["--undo", HASH], { REQUIRE_IDS: "1" });
    expect(undone.status, undone.output).toBe(0);
    expect(read(at(".env"))).toBe(envWithPrivateIp);
    approve();
    const rotated = run([HASH], { REQUIRE_IDS: "1" });
    expect(rotated.status, rotated.output).toBe(0);
    expect(read(at(".env"))).toBe(envWithPrivateIp);
    const after = runSh(
      [
        `cd ${appDir()}`,
        "unset OPSCREW_PRIVATE_IPV4",
        'grep -qxF "OPSCREW_PRIVATE_IPV4=10.114.0.5" .env',
        "docker compose ps -q db",
      ],
      [],
      { WORK: work, REQUIRE_IDS: "1" },
    );
    expect(after.status, after.output).toBe(0);
    expect(after.stdout).toBe("c-db");
  });

  describe("refuses before any change", () => {
    it.each([
      {
        case: "without its approval",
        prepare: () => undefined,
        message: "A rotation needs its one-time approval on the app's server (.rotate/approval",
      },
      {
        case: "with an approval of another rotation",
        prepare: () => approve("rotate", OTHER),
        message: "is for another rotation, so OpsCrew removed it and changed nothing",
      },
      {
        case: "with an approval of an undo",
        prepare: () => approve("undo"),
        message: "is for another rotation, so OpsCrew removed it and changed nothing",
      },
      {
        case: "with an expired approval",
        prepare: () => approve("rotate", HASH, -5),
        message: "expired before it started, so nothing was changed",
      },
    ])("$case", ({ prepare, message }) => {
      prepare();
      const result = run();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(result.stderr).toContain("Run opscrew rotate again.");
      expect(existsSync(at(ROTATE_APPROVAL_FILE))).toBe(false);
      expectUnchanged();
    });

    it("at once while a deploy holds the app's start lock, saying what runs", () => {
      approve();
      const result = run([HASH], { FLOCK_BUSY: "1" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "A deploy, a rollback or a restore of the app is running on the app's server, which holds the app's start lock, so the rotation changed nothing. Run opscrew rotate again once it has finished.",
      );
      expectUnchanged();
    });

    it("while a snapshot is being taken", () => {
      approve();
      write(at(".snapshots/20261108T060000Z.taking/db.dump"), "");
      const result = run([HASH], { FLOCK_BUSY: "1" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "OpsCrew is taking a snapshot of the app's data on the app's server, which holds the app's start lock",
      );
    });

    it("while a restore holds the app", () => {
      approve();
      write(at(".snapshots/.held"), "");
      const result = run();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "The rotation changed nothing: a restore holds the app (.snapshots/.held in its folder)",
      );
      expect(read(`${work}/exec.log`)).toBeUndefined();
    });

    it("while the app has no image recorded, or misses an env file", () => {
      approve();
      write(at(".env"), "");
      expect(run().stderr).toContain("The app's .env on the app's server names no image");
      write(at(".env"), `APP_IMAGE=${IMAGE}\n`);
      rmSync(at("jobs.env"));
      approve();
      expect(run().stderr).toContain("The app's server has no jobs.env in the app's folder");
      expect(read(`${work}/exec.log`)).toBeUndefined();
      expect(held()).toBe(false);
    });

    it("with an incomplete or unreadable input", () => {
      approve();
      const input = rotateInput(PLAN, STEPS, {
        envFiles: envFiles("new"),
        values: STEPS.map((s) => value(s.service)),
      });
      const short = run([HASH], {}, { input: input.split("\n").slice(0, 7).join("\n") });
      expect(short.status).toBe(1);
      expect(short.stderr).toContain(
        "The rotation's input (the new env files and values on stdin) is incomplete or unreadable, so nothing was changed.",
      );
      approve();
      expect(run([HASH], {}, { input: `!!!\n${input}` }).status).toBe(1);
      expectUnchanged();
    });

    it("without a hash", () => {
      approve();
      const result = run([]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Usage: sh rotate.sh <hash> | --undo <hash>");
      expect(existsSync(at(ROTATE_APPROVAL_FILE))).toBe(true);
    });

    it("while another rotation is unfinished", () => {
      approve();
      expect(run([HASH], { EXEC_FAIL: "jobs add" }).status).toBe(1);
      approve("rotate", OTHER);
      const other = run([OTHER]);
      expect(other.status).toBe(1);
      expect(other.stderr).toContain(
        "An earlier rotation stopped on the app's server before it finished, so this one changed nothing.",
      );
      approve("undo", OTHER);
      expect(run(["--undo", OTHER]).stderr).toContain("is another one than this");
      expect(ran("db change")).toBe(1);
    });
  });

  describe("stops at a failure, says the step, and goes on after it when run again", () => {
    interface Failure {
      at: string;
      step: string;
      env: Record<string, string>;
      /** Before the run that fails, and after it. */
      prepare?: () => void;
      repair?: () => void;
      /** Whether the message offers the undo. */
      undo: boolean;
      /** Whether the env files' `.previous` copies are made by then. */
      kept: boolean;
    }
    const failures: Failure[] = [
      {
        at: "the hold",
        step: "step 1 of 6 (holding the app's deploys), and nothing was changed",
        env: {},
        prepare: () => write(at(".snapshots"), "a file where the folder goes"),
        repair: () => rmSync(at(".snapshots")),
        undo: false,
        kept: false,
      },
      {
        at: "the copies of the env files",
        step: "step 2 of 6 (keeping the current env files)",
        env: {},
        prepare: () => fakeBin(work, { cp: FAKE_CP }),
        repair: () => rmSync(`${work}/bin/cp`),
        undo: true,
        kept: false,
      },
      {
        at: "a service's change",
        step: "step 3 of 6 (changing cache to its new value)",
        env: { EXEC_FAIL: "cache add" },
        undo: true,
        kept: true,
      },
      {
        at: "a restart with the new value",
        step: "step 3 of 6 (restarting search with its new value)",
        env: { UP_FAIL: "search" },
        undo: true,
        kept: true,
      },
      {
        at: "the env files and the restarts",
        step: "step 4 of 6 (writing the new env files and restarting search, stream with them)",
        env: { UP_FAIL: "stream" },
        undo: true,
        kept: true,
      },
      {
        at: "the app's switch",
        step: "step 5 of 6 (switching the app to the new values)",
        env: { HEALTH_FAIL: "1" },
        undo: true,
        kept: true,
      },
      {
        at: "the first drop of an old value",
        step: "step 6 of 6 (dropping the old value of cache)",
        env: { EXEC_FAIL: "cache drop" },
        undo: false,
        kept: true,
      },
    ];
    it.each(failures)("at $at", ({ step, env, prepare, repair, undo, kept }) => {
      prepare?.();
      approve();
      const failed = run([HASH], env);
      expect(failed.status, failed.output).not.toBe(0);
      expect(failed.stderr).toContain(`The rotation stopped at ${step}`);
      if (kept) {
        expect(read(at(".rotate/app.env.previous"))).toBe(envFiles("old")["app.env"]);
      }
      if (undo) {
        expect(failed.stderr).toContain("so deploys stay held.");
        expect(failed.stderr).toContain(
          "/.rotate/rotate.log (it can quote a value, so it is not printed here). Fix the cause, then run opscrew rotate again to go on from this step, or opscrew rotate --undo to put the old values back.",
        );
        expect(held()).toBe(true);
      } else if (step.startsWith("step 6")) {
        // Step 6 began: only going on is offered.
        expect(failed.stderr).toContain("so it can no longer be undone.");
        expect(failed.stderr).not.toContain("--undo");
      }
      repair?.();
      approve();
      const resumed = run();
      expect(resumed.status, resumed.output).toBe(0);
      expectRotated();
      // No step that finished ran again; the one that failed ran once more.
      const tries = (call: string) => (env.EXEC_FAIL === call ? 2 : 1);
      for (const call of ["db change", "cache add", "jobs add", "stream change", "cache drop"]) {
        expect(ran(call), call).toBe(tries(call));
      }
    });
  });

  describe("records each service's generation for the snapshots, one whose value logs in", () => {
    /** Each service's generation once rotated; before, one less (`db`, `search`, `stream`: none). */
    const NEXT: Record<string, number> = { db: 2, cache: 3, jobs: 5, search: 2, stream: 2 };
    const steps = STEPS.map((step) => ({ ...step, generation: NEXT[step.service] }));
    const recorded = (service: string) =>
      Number(
        lines(at(SNAPSHOT_GENERATIONS))
          .find((line) => line.startsWith(`${service} `))
          ?.split(" ")[1] ?? 1,
      );
    /** The data of each service logs in with the value of the generation recorded. */
    function expectLogsIn(): void {
      for (const service of SERVICES) {
        const generation = recorded(service);
        const which = generation === NEXT[service] ? "new" : "old";
        if (which === "old") expect(generation, service).toBe((NEXT[service] ?? 0) - 1);
        if (service === "search") {
          // A restart service runs on the env file it was created from.
          expect(read(`${work}/created/search`), service).toBe(envFiles(which)["search.env"]);
        } else {
          expect(valid(service), `${service} at generation ${generation}`).toContain(
            value(service)[which],
          );
        }
      }
      // A service the rotation doesn't change keeps its line.
      expect(lines(at(SNAPSHOT_GENERATIONS))).toContain("other 7");
    }
    beforeEach(() => write(at(SNAPSHOT_GENERATIONS), "cache 2\njobs 4\nother 7\n"));

    it("names the new ones once rotated, owner-only", () => {
      approve();
      const done = run([HASH], {}, { steps });
      expect(done.status, done.output).toBe(0);
      expect(lines(at(SNAPSHOT_GENERATIONS)).sort()).toEqual(
        ["cache 3", "db 2", "jobs 5", "other 7", "search 2", "stream 2"].sort(),
      );
      if (!windows) expect(mode(at(SNAPSHOT_GENERATIONS))).toBe("600");
    });

    it.each([
      ["a swap's change", { EXEC_FAIL: "stream change" }],
      ["a dual's change, after another's", { EXEC_FAIL: "jobs add" }],
      ["a restart", { UP_FAIL: "search" }],
      ["the env files and the restarts", { UP_FAIL: "stream" }],
      ["the app's switch", { HEALTH_FAIL: "1" }],
    ])("after a failure at %s, and after its undo", (_at, env) => {
      approve();
      expect(run([HASH], env, { steps }).status).not.toBe(0);
      expectLogsIn();
      approve("undo");
      const undone = run(["--undo", HASH], {}, { steps });
      expect(undone.status, undone.output).toBe(0);
      expectLogsIn();
      for (const service of SERVICES) {
        expect(recorded(service), service).toBe((NEXT[service] ?? 0) - 1);
      }
    });

    it("after a failure once the old values are being dropped, and once it goes on", () => {
      approve();
      expect(run([HASH], { EXEC_FAIL: "cache drop" }, { steps }).status).not.toBe(0);
      expectLogsIn();
      approve();
      expect(run([HASH], {}, { steps }).status).toBe(0);
      expectLogsIn();
      for (const service of SERVICES) expect(recorded(service), service).toBe(NEXT[service]);
    });
  });

  describe("--undo", () => {
    it("puts the old values back after a failed switch: env files, services, the app and its worker", () => {
      approve();
      expect(run([HASH], { HEALTH_FAIL: "1" }).status).toBe(1);
      // The new copy got no traffic: the app keeps serving with the old values.
      expect(routedEnv()).toBe(envFiles("old")["app.env"]);
      approve("undo");
      const undone = run(["--undo", HASH]);
      expect(undone.status, undone.output).toBe(0);
      expect(undone.stdout).toContain("OpsCrew put the old values back on the app's server");
      expectUndone();
      // Without the agent's ids, the switch back writes .env as the deploy does.
      expect(read(at(".env"))).toBe(`APP_IMAGE=${IMAGE}\n`);
      const old = envFiles("old");
      expect(read(`${work}/created/search`)).toBe(old["search.env"]);
      expect(read(`${work}/created/stream`)).toBe(old["stream.env"]);
      expect(read(`${work}/created/worker`)).toBe(old["app.env"]);
      expect(routedEnv()).toBe(old["app.env"]);
      // The steps in reverse, each change with the values swapped, the new values dropped after
      // the app's switch back.
      expect(lines(`${work}/exec.log`).slice(4)).toEqual([
        "stream change",
        "jobs add",
        "cache add",
        "db change",
        "jobs drop",
        "cache drop",
      ]);
      // A rotation after the undo starts afresh.
      approve();
      expect(run().status).toBe(0);
      expectRotated();
    });

    it.each([
      ["before it did anything", { EXEC_FAIL: "jobs add" }],
      ["after it did its work", { EXEC_CUT: "jobs add" }],
    ])(
      "undoes what may have begun, the change that stopped %s too, and nothing after it",
      (_at, env) => {
        approve();
        expect(run([HASH], env).status).not.toBe(0);
        approve("undo");
        expect(run(["--undo", HASH]).status).toBe(0);
        expectUndone();
        // The others first, `jobs`, which may be what doesn't work, last. `stream`, after it, never
        // began: it isn't touched.
        expect(lines(`${work}/exec.log`)).toEqual([
          "db change",
          "cache add",
          "jobs add",
          "cache add",
          "db change",
          "jobs add",
          "cache drop",
          "jobs drop",
        ]);
        // Nothing was created again, and the app never switched.
        expect(recreatedList()).toEqual([]);
        expect(lines(`${work}/apps/list`)).toEqual(["a0"]);
      },
    );

    it("puts a restart's old value back when it was cut off after the service had the new one", () => {
      approve();
      expect(run([HASH], { UP_CUT: "search" }).status).not.toBe(0);
      expect(read(`${work}/created/search`)).toBe(envFiles("new")["search.env"]);
      approve("undo");
      expect(run(["--undo", HASH]).status).toBe(0);
      expectUndone();
      expect(read(`${work}/created/search`)).toBe(envFiles("old")["search.env"]);
      expect(ran("stream change")).toBe(0);
    });

    it("stops while the service that may have changed is down, and goes on once it runs", () => {
      approve();
      expect(run([HASH], { EXEC_CUT: "db change" }).status).not.toBe(0);
      expect(valid("db")).toEqual([value("db").new]);
      rmSync(`${work}/running/db`);
      approve("undo");
      const down = run(["--undo", HASH]);
      expect(down.status).toBe(1);
      expect(down.stderr).toContain("db is not running, so OpsCrew could not change its value.");
      expect(down.stderr).toContain("then run opscrew rotate --undo again to finish the undo.");
      expect(held()).toBe(true);
      write(`${work}/running/db`, "");
      approve("undo");
      expect(run(["--undo", HASH]).status).toBe(0);
      expectUndone();
      expect(ran("cache add")).toBe(0);
    });

    it("puts the other services back before the one that stopped it, which is down", () => {
      approve();
      expect(run([HASH], { EXEC_CUT: "cache add" }).status).not.toBe(0);
      expect(valid("db")).toEqual([value("db").new]);
      rmSync(`${work}/running/cache`);
      approve("undo");
      const down = run(["--undo", HASH]);
      expect(down.status).toBe(1);
      expect(down.stderr).toContain(
        "cache is not running, so OpsCrew could not change its value. Start it in the app's folder on the server with docker compose up -d cache.",
      );
      // The app runs on the old values, and so does db again.
      expect(valid("db")).toEqual([value("db").old]);
      expect(held()).toBe(true);
      write(`${work}/running/cache`, "");
      approve("undo");
      const undone = run(["--undo", HASH]);
      expect(undone.status, undone.output).toBe(0);
      expectUndone();
      expect(ran("db change")).toBe(2);
    });

    it("puts the other services back before the one that no longer starts, then that one", () => {
      approve();
      expect(run([HASH], { UP_FAIL: "search" }).status).toBe(1);
      approve("undo");
      const down = run(["--undo", HASH], { UP_FAIL: "search" });
      expect(down.status).toBe(1);
      expect(down.stderr).toContain("while restarting search");
      expect(valid("db")).toEqual([value("db").old]);
      approve("undo");
      expect(run(["--undo", HASH]).status).toBe(0);
      expectUndone();
      expect(read(`${work}/created/search`)).toBe(envFiles("old")["search.env"]);
    });

    it("keeps the steps of the service that stopped it together, the last first", () => {
      const step = (service: string, action: string): RotateStep => ({
        service,
        envFile: `${service}.env`,
        mode: "dual",
        begin: [play(action)],
        finish: [],
        recreate: false,
      });
      const steps = [step("db", "change"), step("cache", "user"), step("cache", "root")];
      approve();
      expect(run([HASH], { EXEC_FAIL: "cache root" }, { steps }).status).toBe(1);
      rmSync(`${work}/exec.log`);
      approve("undo");
      expect(run(["--undo", HASH], {}, { steps }).status).toBe(0);
      expect(lines(`${work}/exec.log`)).toEqual(["db change", "cache root", "cache user"]);
    });

    it("goes on after the last unit it finished, and the rotation waits for it", () => {
      approve();
      expect(run([HASH], { HEALTH_FAIL: "1" }).status).toBe(1);
      approve("undo");
      const failed = run(["--undo", HASH], { EXEC_FAIL: "db change" });
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain(
        "Undoing the rotation stopped while changing db back to its old value, so deploys stay held.",
      );
      expect(failed.stderr).toContain("then run opscrew rotate --undo again to finish the undo.");
      approve();
      expect(run().stderr).toContain("Undoing this rotation stopped before it finished");
      approve("undo");
      expect(run(["--undo", HASH]).status).toBe(0);
      expectUndone();
      expect(ran("stream change")).toBe(2);
      expect(ran("cache add")).toBe(2);
    });

    it("is refused once step 6 began, even when its first drop failed, and after the rotation finished", () => {
      approve();
      const failed = run([HASH], { EXEC_FAIL: "cache drop" });
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain(
        "The rotation stopped at step 6 of 6 (dropping the old value of cache), so deploys stay held.",
      );
      expect(failed.stderr).toContain(
        "then run opscrew rotate again to finish it: it has begun to drop the old values, so it can no longer be undone.",
      );
      expect(read(at(ROTATE_DROPPING))).toBe(`${HASH}\n`);
      approve("undo");
      const late = run(["--undo", HASH]);
      expect(late.status).toBe(1);
      expect(late.stderr).toContain(
        "This rotation has begun to drop the old values (step 6), so it can't be undone, and nothing was changed. Run opscrew rotate again to finish it.",
      );
      approve();
      expect(run().status).toBe(0);
      approve("undo");
      const finished = run(["--undo", HASH]);
      expect(finished.status).toBe(1);
      expect(finished.stderr).toContain(
        "This rotation finished, and its old values no longer work",
      );
      expectRotated();
      // Run again, the finished rotation changes nothing.
      approve();
      const again = run();
      expect(again.status).toBe(0);
      expect(again.stderr).toContain(
        "This rotation finished on the app's server already, so nothing was changed.",
      );
      expect(ran("db change")).toBe(1);
    });

    it("removes the hold a finished rotation left, and only its own", () => {
      approve();
      expect(run().status).toBe(0);
      // Its release stopped after the record and before the hold went.
      write(at(".snapshots/.held"), `rotation ${HASH}\n`);
      approve();
      const left = run();
      expect(left.status, left.output).toBe(0);
      expect(left.stderr).toContain(
        "This rotation finished on the app's server already; OpsCrew removed the hold of the app's deploys it had left there.",
      );
      expect(held()).toBe(false);
      expect(ran("db change")).toBe(1);
      // Another rotation's hold stays.
      write(at(".snapshots/.held"), `rotation ${OTHER}\n`);
      approve();
      expect(run().status).toBe(0);
      expect(read(at(".snapshots/.held"))).toBe(`rotation ${OTHER}\n`);
    });

    it("has nothing to undo where no rotation of the plan began", () => {
      approve("undo");
      const result = run(["--undo", HASH]);
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("there is nothing to undo");
      expectUnchanged();
    });

    describe("where the rotation was cut off between its hold and its first state", () => {
      it("removes that hold, and never another's", () => {
        write(at(".snapshots/.held"), `rotation ${HASH}\n`);
        approve("undo");
        const result = run(["--undo", HASH]);
        expect(result.status).toBe(0);
        expect(result.stderr).toContain("there is nothing to undo");
        expectUnchanged();
        for (const hold of [`rotation ${OTHER}\n`, ""]) {
          write(at(".snapshots/.held"), hold);
          approve("undo");
          expect(run(["--undo", HASH]).status).toBe(0);
          expect(read(at(".snapshots/.held"))).toBe(hold);
        }
      });

      it("rotates when it is run again under that hold", () => {
        write(at(".snapshots/.held"), `rotation ${HASH}\n`);
        approve();
        const result = run();
        expect(result.status, result.output).toBe(0);
        expectRotated();
      });
    });

    it("runs a step's own undo instead of its begin and finish swapped, after the app's switch back", () => {
      const steps: RotateStep[] = [
        STEPS[0] as RotateStep,
        {
          service: "stream",
          envFile: "stream.env",
          mode: "dual",
          begin: [play("own")],
          finish: [play("own")],
          recreate: true,
          undo: [play("own"), play("own")],
        },
      ];
      approve();
      expect(run([HASH], { HEALTH_FAIL: "1" }, { steps }).status).toBe(1);
      approve("undo");
      expect(run(["--undo", HASH], {}, { steps }).status).toBe(0);
      expect(lines(`${work}/exec.log`)).toEqual([
        "db change",
        "stream own",
        "db change",
        "stream own",
        "stream own",
      ]);
      expect(valid("db")).toEqual([value("db").old]);
      // The own undo gets the values as `begin` does, not swapped: OPSCREW_OLD is the one to put back.
      const { old, new: next } = value("stream");
      expect(lines(`${work}/own.log`)).toEqual(Array(3).fill(`stream ${old} ${next}`));
      // The own undo comes after the switch back, the last kamal-proxy deploy.
      const calls = lines(`${work}/docker.log`);
      const back = calls.findLastIndex((call) => call.includes("kamal-proxy deploy shop"));
      const owns = calls.flatMap((call, i) => (call.includes("c-stream sh -c own") ? [i] : []));
      expect(owns).toHaveLength(3);
      expect(back).toBeGreaterThan(owns[0] ?? -1);
      expect(owns[1] ?? -1).toBeGreaterThan(back);
    });

    it("runs a step's own undo after a begin that was cut off too, but not before its turn came", () => {
      const steps: RotateStep[] = [
        STEPS[0] as RotateStep,
        {
          service: "stream",
          envFile: "stream.env",
          mode: "dual",
          begin: [play("own")],
          finish: [],
          recreate: false,
          undo: [play("own")],
        },
      ];
      approve();
      expect(run([HASH], { EXEC_FAIL: "db change" }, { steps }).status).toBe(1);
      approve("undo");
      expect(run(["--undo", HASH], {}, { steps }).status).toBe(0);
      expect(ran("stream own")).toBe(0);
      approve();
      expect(run([HASH], { EXEC_FAIL: "stream own" }, { steps }).status).toBe(1);
      approve("undo");
      expect(run(["--undo", HASH], {}, { steps }).status).toBe(0);
      expect(ran("stream own")).toBe(2);
      expect(valid("db")).toEqual([value("db").old]);
    });

    describe("with each service's own recipe", () => {
      /** The accounts and the container's files of `kind` with its old values, and its rotation. */
      function serviceOf(
        kind: PlanService["kind"],
        options: Record<string, unknown>,
        accounts: readonly (readonly string[])[],
      ) {
        const plan = withServices([{ kind, name: kind, options } as never]);
        const service = plan.services[0] as PlanService;
        const ctx = renderContext(plan, service);
        const steps = serviceRotation(service).secrets.map(
          (r): RotateStep => ({
            service: kind,
            envFile: `${kind}.env`,
            mode: r.mode,
            secrets: r.secrets,
            begin: r.begin(ctx),
            finish: r.finish(ctx),
            recreate: r.recreate,
            ...(r.undo === undefined ? {} : { undo: r.undo(ctx) }),
          }),
        );
        expect(steps).toHaveLength(accounts.length);
        // A value of the test's for each secret, which no output may hold.
        const pairs = accounts.map((_, i) => values[i] ?? { old: "", new: "" });
        const files = rotateEnvFiles(plan, steps);
        const envOf = (which: "old" | "new") => ({
          ...Object.fromEntries(files.map((file) => [file, `SECRET=${pairs[0]?.[which]}\n`])),
          "app.env": envFiles(which)["app.env"] ?? "",
        });
        for (const [file, content] of Object.entries(envOf("old"))) write(at(file), content);
        write(`${work}/running/${kind}`, "");
        const clients =
          "psql mongosh rabbitmqctl nats-server kafka-configs.sh rpk curl clickhouse-client cypher-shell valkey-cli redis-cli chown";
        fakeBin(work, {
          ...Object.fromEntries(clients.split(" ").map((name) => [name, FAKE_CLIENTS])),
          mysql: FAKE_MYSQL,
          mysqladmin: FAKE_MYSQL,
          mariadb: FAKE_MYSQL,
        });
        accounts.forEach((names, i) => {
          for (const name of names) write(`${work}/accounts/${name}`, `${pairs[i]?.old}\n`);
        });
        write(`${work}/files/opscrew-password`, pairs[0]?.old ?? "");
        write(`${work}/files/opscrew-root-password`, pairs[1]?.old ?? "");
        const account = (name: string) => lines(`${work}/accounts/${name}`);
        const file = (name: string) => read(`${work}/files/opscrew-${name}`);
        return {
          steps,
          pairs,
          account,
          rotate: (args: readonly string[], env: Record<string, string> = {}) => {
            write(`${work}/execs`, "");
            approve(args[0] === "--undo" ? "undo" : "rotate");
            const input = rotateInput(plan, steps, { envFiles: envOf("new"), values: pairs });
            return run(args, env, { plan, steps, input });
          },
          /** Only the `which` values log in, and the container's files hold them. */
          expectOnly: (which: "old" | "new", at = "") => {
            accounts.forEach((names, i) => {
              for (const name of names) {
                expect(account(name), `${name} ${at}`).toEqual([pairs[i]?.[which]]);
              }
            });
            expect(file("password"), at).toBe(pairs[0]?.[which]);
            expect(file("root-password"), at).toBe(pairs[1]?.[which] ?? "");
            expect(file("old-password"), at).toBeUndefined();
          },
        };
      }
      const mysql = () => serviceOf(...(RECIPES[1] as (typeof RECIPES)[number]));

      it("has every service here but Garage and those a restart changes", () => {
        const left = SERVICE_SPECS.filter(
          (spec) =>
            spec.rotation.secrets.some((r) => r.mode !== "restart") &&
            !RECIPES.some(([kind]) => kind === spec.kind),
        );
        expect(left.map((spec) => spec.kind)).toEqual(["garage"]);
      });

      it("puts MySQL's app's and root's old passwords back after a failed switch, then rotates again", () => {
        const { rotate, account, expectOnly, pairs } = mysql();
        const [app, root] = pairs;
        const failed = rotate([HASH], { HEALTH_FAIL: "1" });
        expect(failed.stderr).toContain("The rotation stopped at step 5 of 6");
        // Both work until the end, so the app's running copy keeps its login.
        expect(account("app@%")).toEqual([app?.new, app?.old]);
        expect(account("root@%")).toEqual([root?.new, root?.old]);
        const undone = rotate(["--undo", HASH]);
        expect(undone.status, undone.output).toBe(0);
        expectOnly("old");
        const again = rotate([HASH]);
        expect(again.status, again.output).toBe(0);
        expectOnly("new");
      });

      it("puts MySQL's old password back after a begin that stopped between its change and its files", () => {
        const { rotate, expectOnly } = mysql();
        expect(rotate([HASH], { PING_FAIL: "1" }).stderr).toContain("stopped at step 3 of 6");
        const undone = rotate(["--undo", HASH]);
        expect(undone.status, undone.output).toBe(0);
        expectOnly("old");
      });

      it.each(RECIPES)(
        "puts %s's old values back wherever its begin was cut off",
        (kind, options, accounts) => {
          const { steps, pairs, account, rotate, expectOnly } = serviceOf(kind, options, accounts);
          /** The step of each `begin` command, in the order they run. */
          const begins = steps.flatMap((step, i) => step.begin.map(() => i));
          expect(begins.length).toBeGreaterThan(0);
          for (const [n, i] of begins.entries()) {
            for (const before of [true, false]) {
              const at = `${steps[i]?.secrets?.join()}, command ${n + 1} ${before ? "never ran" : "cut off"}`;
              const env = { CUT_AT: String(n + 1), ...(before ? { CUT_BEFORE: "1" } : {}) };
              expect(rotate([HASH], env).stderr, at).toContain(
                "The rotation stopped at step 3 of 6",
              );
              if (!before && steps[i]?.mode === "swap") {
                // It did change it: only the new value logs in, while the app has the old one.
                expect(account(accounts[i]?.[0] ?? ""), at).toEqual([pairs[i]?.new]);
              }
              const undone = rotate(["--undo", HASH]);
              expect(undone.status, `${at}: ${undone.output}`).toBe(0);
              expectOnly("old", at);
            }
          }
        },
      );
    });
  });

  it("holds the app's requests around a recreate switch, and resumes them when it fails", () => {
    const plan = withSqlite(PLAN);
    approve();
    const failed = run([HASH], { HEALTH_FAIL: "1" }, { plan });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain(
      "The app's new copy did not pass its health check with the new values (kamal-proxy's reason is above), so OpsCrew removed it, and the app is not serving now.",
    );
    expect(failed.stderr).toContain(
      "The rotation stopped at step 5 of 6 (switching the app to the new values)",
    );
    expect(lines(`${work}/kamal.log`)).toEqual(["pause", "resume"]);
    approve();
    expect(run([HASH], {}, { plan }).status).toBe(0);
    expect(routedEnv()).toBe(envFiles("new")["app.env"]);
  });

  it("checks the app with the new values while it is closed for maintenance, and leaves it closed (107)", () => {
    const plan = withSqlite(PLAN);
    const closed = { closedAt: "2026-12-24T10:00:00Z", runId: "99-1" };
    writeFileSync(at(".maintenance"), `${JSON.stringify({ ...closed, services: ["app"] })}\n`);
    approve();
    const result = run([HASH], {}, { plan });
    expect(result.status, result.output).toBe(0);
    const calls = lines(`${work}/docker.log`);
    const checked = calls.findIndex((call) => call.includes("kamal-proxy deploy shop"));
    const refused = calls.findLastIndex((call) => call.includes("kamal-proxy stop shop"));
    expect(checked).toBeGreaterThan(-1);
    expect(refused).toBeGreaterThan(checked);
    const stopped = calls.findLastIndex((call) => call.startsWith("docker compose stop app"));
    expect(stopped).toBeGreaterThan(refused);
    // No request came in, and the worker has its new container, not started.
    expect(calls.filter((call) => /kamal-proxy (pause|resume)/.test(call))).toEqual([]);
    expect(calls).toContain("docker compose up --no-start --no-deps worker");
    expect(JSON.parse(readFileSync(at(".maintenance"), "utf8"))).toEqual({
      ...closed,
      services: ["app", "worker"],
    });
  });

  it("stops the app of a closed app again when its check with the new values fails (107)", () => {
    writeFileSync(at(".maintenance"), "{}\n");
    approve();
    expect(run([HASH], { HEALTH_FAIL: "1" }).status).toBe(1);
    const calls = lines(`${work}/docker.log`);
    const checked = calls.findLastIndex((call) => call.includes("kamal-proxy deploy shop"));
    expect(checked).toBeGreaterThan(-1);
    expect(calls.lastIndexOf("docker compose stop app worker")).toBeGreaterThan(checked);
  });

  it("checks that the workers keep running with the new values, as the deploy does", () => {
    approve();
    const failed = run([HASH], { CRASH: "worker" });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain(
      "The worker container did not keep running after it started with the new values.",
    );
    expect(failed.stderr).toContain(
      "The rotation stopped at step 5 of 6 (switching the app to the new values)",
    );
    expect(lines(`${work}/docker.log`)).toContain("sleep 30");
    rmSync(`${work}/restarts`, { recursive: true });
    approve();
    expect(run().status).toBe(0);
    expectRotated();
  });

  describe("holds the app under its own name", () => {
    /** The start or rollback script of `plan` on this server, `IMAGE` its `$1`. */
    const script = (lines: readonly string[]) =>
      runSh(lines, [IMAGE], {
        WORK: work,
        OPSCREW_APPS_DIR: `${work}/srv/apps`,
        OPSCREW_EDGE_DIR: `${work}/srv/edge`,
      });
    const message = `a credential rotation holds the app (the rotation of the plan ${HASH}), so its services may have new values the app does not use yet: on the computer that began it, finish it with opscrew rotate <name>, its command, or put the old values back with opscrew rotate <name> --undo, then try again.`;

    it("which the deploy's start script and the rollback script read, with or without data", () => {
      approve();
      expect(run([HASH], { EXEC_FAIL: "cache add" }).status).toBe(1);
      expect(read(at(".snapshots/.held"))).toBe(`rotation ${HASH}\n`);
      for (const plan of [PLAN, withProcesses(withServices([]), {})]) {
        const start = script(switchCommands(plan, []));
        expect(start.status).toBe(1);
        expect(start.output).toContain(
          `::error::OpsCrew changed nothing on the server: ${message}`,
        );
        const rollback = script(rollbackCommands(plan));
        expect(rollback.status).toBe(0);
        expect(rollback.stdout).toBe(`held rotation ${HASH}`);
      }
      // A restore's hold is an empty file, read as before.
      write(at(".snapshots/.held"), "");
      expect(script(switchCommands(PLAN, [])).output).toContain(
        "::error::OpsCrew changed nothing on the server: a restore holds the app (.snapshots/.held in its folder)",
      );
    });

    it("and another rotation refuses while it holds the app", () => {
      write(at(".snapshots/.held"), `rotation ${OTHER}\n`);
      approve();
      const result = run();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `The rotation changed nothing: a credential rotation holds the app (the rotation of the plan ${OTHER})`,
      );
      expect(read(`${work}/exec.log`)).toBeUndefined();
    });
  });

  it("rewrites Grafana Alloy's masking file from the new app.env, and from the old one on an undo", () => {
    const plan = withMonitoring(PLAN);
    const mask = () => read(at("mask.re")) ?? "";
    approve();
    expect(run([HASH], { HEALTH_FAIL: "1" }, { plan }).status).toBe(1);
    for (const service of SERVICES) {
      expect(mask(), service).toContain(value(service).new);
      expect(mask(), service).not.toContain(value(service).old);
    }
    if (!windows) expect(mode(at("mask.re"))).toBe("600");
    approve("undo");
    expect(run(["--undo", HASH], {}, { plan }).status).toBe(0);
    for (const service of SERVICES) {
      expect(mask(), service).toContain(value(service).old);
      expect(mask(), service).not.toContain(value(service).new);
    }
  });

  it("keeps each begin command a step of its own: an undo reverses only those that may have run", () => {
    const steps: RotateStep[] = [
      STEPS[0] as RotateStep,
      {
        service: "cache",
        envFile: "cache.env",
        mode: "dual",
        begin: [play("add"), play("grant"), play("note")],
        finish: [play("drop")],
        recreate: false,
      },
    ];
    approve();
    const failed = run([HASH], { EXEC_FAIL: "cache grant" }, { steps });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain(
      "The rotation stopped at step 3 of 6 (changing cache to its new value)",
    );
    approve("undo");
    expect(run(["--undo", HASH], {}, { steps }).status).toBe(0);
    // Its `add` ran and its `grant` may have: both are reversed, the last first, after db. Its
    // `note` never began and isn't. Its finish drops the new value.
    expect(lines(`${work}/exec.log`)).toEqual([
      "db change",
      "cache add",
      "cache grant",
      "db change",
      "cache grant",
      "cache add",
      "cache drop",
    ]);
    expect(valid("cache")).toEqual([value("cache").old]);
    expect(valid("db")).toEqual([value("db").old]);
  });

  it("runs a conditional command only when each of its checks succeeds", () => {
    const conditional: RotateStep[] = [
      {
        service: "cache",
        envFile: "cache.env",
        mode: "dual",
        begin: [play("add")],
        finish: [{ when: [play("check"), play("look")], run: play("drop") }],
        recreate: false,
      },
    ];
    approve();
    expect(run([HASH], {}, { steps: conditional }).status).toBe(0);
    expect(valid("cache")).toEqual([value("cache").new]);
    expect(lines(`${work}/exec.log`)).toEqual([
      "cache add",
      "cache check",
      "cache look",
      "cache drop",
    ]);
    // A check that fails skips the command, and is no failure.
    rmSync(`${work}/exec.log`);
    write(`${work}/values/cache`, `${value("cache").old}\n`);
    rmSync(at(".rotate/finished"));
    approve();
    expect(run([HASH], { EXEC_FAIL: "cache check" }, { steps: conditional }).status).toBe(0);
    expect(lines(`${work}/exec.log`)).toEqual(["cache add", "cache check"]);
    expect(valid("cache")).toEqual([value("cache").old, value("cache").new]);
  });

  it("runs a command with an `unless` check only while that check fails", () => {
    const conditional: RotateStep[] = [
      {
        service: "cache",
        envFile: "cache.env",
        mode: "dual",
        begin: [{ unless: [play("look")], run: play("add") }],
        finish: [{ when: [play("check")], unless: [play("look")], run: play("drop") }],
        recreate: false,
      },
    ];
    // `look` succeeds: neither command runs, and that is no failure.
    approve();
    expect(run([HASH], {}, { steps: conditional }).status).toBe(0);
    expect(lines(`${work}/exec.log`)).toEqual(["cache look", "cache check", "cache look"]);
    expect(valid("cache")).toEqual([value("cache").old]);
    // `look` fails: both run, the `when` check first.
    rmSync(`${work}/exec.log`);
    rmSync(at(".rotate/finished"));
    approve();
    expect(run([HASH], { EXEC_FAIL: "cache look" }, { steps: conditional }).status).toBe(0);
    expect(lines(`${work}/exec.log`)).toEqual([
      "cache look",
      "cache add",
      "cache check",
      "cache look",
      "cache drop",
    ]);
    expect(valid("cache")).toEqual([value("cache").new]);
  });

  it("passes values with blanks, quotes, $(…), backslashes and base64-looking text exactly", () => {
    const tricky = [
      { old: "two words", new: `it's "quoted"` },
      { old: '$(echo ran > "$WORK/ran")', new: "back\\slash\\n `echo ran`" },
      { old: "  padded both ends  ", new: "QUJD==" },
      { old: "\tleading tab", new: "trailing blank " },
      { old: "; rm -rf / #", new: "'single' & | > <" },
      { old: "=equals=at=ends=", new: "%s %d %%" },
    ];
    values = NAMES.map((_name, i) => tricky[i] ?? { old: `old ${i}`, new: `new ${i}` });
    server();
    approve();
    expect(run([HASH], { HEALTH_FAIL: "1" }).status).toBe(1);
    approve("undo");
    expect(run(["--undo", HASH]).status).toBe(0);
    expectUndone();
    approve();
    const result = run();
    expect(result.status, result.output).toBe(0);
    expectRotated();
    expect(existsSync(`${work}/ran`)).toBe(false);
  });

  describe("goes on only under its own hold", () => {
    it("refuses to go on once the hold is gone, and undoes", () => {
      approve();
      expect(run([HASH], { EXEC_FAIL: "cache add" }).status).toBe(1);
      rmSync(at(".snapshots/.held"));
      approve();
      const gone = run();
      expect(gone.status).toBe(1);
      expect(gone.stderr).toContain(
        "This rotation's hold on the app's server (.snapshots/.held in the app's folder) is gone, so a deploy may have changed the app since the rotation stopped, and nothing was changed. Put the old values back with opscrew rotate --undo, then rotate again.",
      );
      expect(ran("cache add")).toBe(1);
      approve("undo");
      expect(run(["--undo", HASH]).status).toBe(0);
      expectUndone();
    });

    it("refuses to go on or undo under a restore's hold, and keeps it", () => {
      approve();
      expect(run([HASH], { EXEC_FAIL: "cache add" }).status).toBe(1);
      write(at(".snapshots/.held"), "");
      for (const [action, args] of [
        ["rotate", [HASH]],
        ["undo", ["--undo", HASH]],
      ] as const) {
        approve(action);
        const refused = run(args);
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain(
          "The rotation changed nothing: a restore holds the app (.snapshots/.held in its folder)",
        );
      }
      expect(read(at(".snapshots/.held"))).toBe("");
      expect(ran("cache add")).toBe(1);
    });

    it("releases the hold only when it is its own", () => {
      approve();
      expect(run([HASH], { HOLD_DURING: "cache drop" }).status).toBe(0);
      expect(read(at(".snapshots/.held"))).toBe("");
    });

    it("and snapshot.sh hold, resume and restore refuse while a rotation holds the app", () => {
      write(at("snapshot.sh"), `${snapshotScript(PLAN).join("\n")}\n`);
      write(at(".snapshots/.held"), `rotation ${HASH}\n`);
      const snap = (args: string[]) =>
        spawnSync(
          "sh",
          [
            "-c",
            'PATH="$(cd "$WORK/bin" && pwd):$PATH"; export PATH; exec sh "$0" "$@"',
            at("snapshot.sh"),
            ...args,
          ],
          {
            env: { ...process.env, WORK: work, OPSCREW_APPS_DIR: `${work}/srv/apps` },
            encoding: "utf8",
          },
        );
      const id = "20261108T060000Z";
      write(
        at(RESTORE_APPROVAL_FILE),
        `${restoreApprovalLine(id, undefined, Math.floor(Date.now() / 1000) + 600)}\n`,
      );
      for (const args of [["hold"], ["resume"], ["restore", id]]) {
        const refused = snap(args);
        expect(refused.status, args.join(" ")).toBe(1);
        expect(refused.stderr).toContain(
          `OpsCrew changed nothing: a credential rotation holds the app (the rotation of the plan ${HASH}), so its services may have new values the app does not use yet: on the computer that began it, finish it with opscrew rotate <name>, its command, or put the old values back with opscrew rotate <name> --undo, then try again.`,
        );
      }
      expect(read(at(".snapshots/.held"))).toBe(`rotation ${HASH}\n`);
      expect(lines(`${work}/docker.log`).filter((call) => call.startsWith("docker"))).toEqual([]);
    });
  });

  describe("on an extra server", () => {
    /** `sh rotate.sh <args>` on the split plan's server `data`, for its services. */
    const onData = (args: readonly string[], env: Record<string, string> = {}, plan = SPLIT) =>
      run(args, env, { plan, steps: EXTRA, server: "data" });
    const files = rotateEnvFiles(SPLIT, EXTRA, "data");

    it("reads only its services' env files", () => {
      expect(files).toEqual(["db.env", "docs.env"]);
      const script = renderRotateScript(SPLIT, EXTRA, "data").join("\n");
      expect(script).not.toContain("kamal-proxy");
      expect(script).not.toContain("APP_IMAGE");
    });

    it("gives the services their new values with begin, and drops the old ones with finish", () => {
      approve("begin");
      const begun = onData(["begin", HASH]);
      expect(begun.status, begun.output).toBe(0);
      expect(begun.stdout).toContain(
        "OpsCrew gave the services on the server data their new values; once the app runs on them, opscrew rotate drops the old ones there.",
      );
      const fresh = envFiles("new");
      for (const file of files) expect(read(at(file)), file).toBe(fresh[file]);
      expect(valid("db")).toEqual([value("db").new]);
      expect(valid("docs")).toEqual([value("docs").old, value("docs").new]);
      expect(held()).toBe(true);
      expect(read(at(".rotate/db.env.previous"))).toBe(envFiles("old")["db.env"]);
      // Its begin is done: run again, it changes nothing; the app's server never moves here.
      approve("begin");
      expect(onData(["begin", HASH]).stderr).toContain(
        "This rotation's services have their new values on the server data already",
      );
      expect(read(`${work}/route`)).toBe("shop-app-0\n");
      approve("finish");
      const finished = onData(["finish", HASH]);
      expect(finished.status, finished.output).toBe(0);
      expect(finished.stdout).toContain(
        "OpsCrew rotated the credentials on the server data: the old values no longer work, and deploys are no longer held.",
      );
      expect(valid("docs")).toEqual([value("docs").new]);
      expect(held()).toBe(false);
      expect(existsSync(at(".rotate/db.env.previous"))).toBe(false);
      expect(lines(`${work}/exec.log`)).toEqual(["db change", "docs add", "docs drop"]);
      approve("finish");
      expect(onData(["finish", HASH]).stderr).toContain(
        "This rotation finished on the server data already",
      );
    });

    it("refuses finish before begin, and an approval of another run", () => {
      approve("finish");
      const early = onData(["finish", HASH]);
      expect(early.status).toBe(1);
      expect(early.stderr).toContain(
        "This rotation's services don't have their new values on the server data yet, so nothing was changed.",
      );
      approve("begin");
      expect(onData(["finish", HASH]).stderr).toContain("is for another rotation");
      approve("rotate");
      expect(onData([HASH]).stderr).toContain(
        "Usage: sh rotate.sh begin <hash> | finish <hash> | --undo <hash>",
      );
      expect(read(`${work}/exec.log`)).toBeUndefined();
    });

    it("goes on after a failure, and undoes its begin", () => {
      approve("begin");
      const failed = onData(["begin", HASH], { EXEC_FAIL: "docs add" });
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain(
        "The rotation stopped at step 3 of 6 (changing docs to its new value), so deploys stay held.",
      );
      approve("begin");
      expect(onData(["begin", HASH]).status).toBe(0);
      approve("undo");
      const undone = onData(["--undo", HASH]);
      expect(undone.status, undone.output).toBe(0);
      expect(undone.stdout).toContain(
        "OpsCrew put the old values back on the server data: deploys are no longer held.",
      );
      const old = envFiles("old");
      for (const file of files) expect(read(at(file)), file).toBe(old[file]);
      expect(valid("db")).toEqual([value("db").old]);
      expect(valid("docs")).toEqual([value("docs").old]);
      expect(held()).toBe(false);
      expect(lines(`${work}/exec.log`).slice(3)).toEqual(["docs add", "db change", "docs drop"]);
    });

    it("refuses the undo once finish dropped an old value", () => {
      const twoDrops = [
        {
          ...(EXTRA[0] as RotateStep),
          mode: "dual" as const,
          begin: [play("add")],
          finish: [play("drop")],
        },
        EXTRA[1] as RotateStep,
      ];
      const steps = (args: readonly string[], env: Record<string, string> = {}) =>
        run(args, env, { plan: SPLIT, steps: twoDrops, server: "data" });
      approve("begin");
      expect(steps(["begin", HASH]).status).toBe(0);
      approve("finish");
      expect(steps(["finish", HASH], { EXEC_FAIL: "docs drop" }).status).toBe(1);
      approve("undo");
      expect(steps(["--undo", HASH]).stderr).toContain("so it can't be undone");
      approve("finish");
      expect(steps(["finish", HASH]).status).toBe(0);
    });

    it("rewrites the masking file from its services' env files where Alloy runs", () => {
      const plan = withMonitoring(SPLIT);
      approve("begin");
      expect(onData(["begin", HASH], {}, plan).status).toBe(0);
      const mask = read(at("mask.re")) ?? "";
      for (const service of ["db", "docs"]) {
        expect(mask, service).toContain(value(service).new);
        expect(mask, service).not.toContain(value(service).old);
      }
    });
  });

  // The app's server brings those copies to what `.controllers/created` says, so a rotation changes
  // that folder and the servers themselves are never in it.
  describe("with copies on servers created on demand (100, T10020)", () => {
    const POOL: DeployPlan = { ...poolPlan(), services: PLAN.services };
    const steps = STEPS.slice(0, 2);
    const own = ["app.env", "db.env", "cache.env"];
    const SETTINGS = `${CREATED_SET}/app.env`;
    /** The created copies' settings, which reach the services at another address than `app`'s. */
    const settings = (which: "old" | "new") =>
      `AT=10.200.4.1\nDB_SECRET=${value("db")[which]}\nCACHE_SECRET=${value("cache")[which]}\n`;
    const onApp = (args: readonly string[], env: Record<string, string> = {}) =>
      run(
        args,
        { PROCESSES: "mailer reports", ...env },
        {
          plan: POOL,
          steps,
          input: rotateInput(POOL, steps, {
            envFiles: { ...envFiles("new"), [SETTINGS]: settings("new") },
            values: steps.map((s) => value(s.service)),
          }),
        },
      );
    const set = () => readdirSync(at(CREATED_SET)).sort();
    const FILES = ["app.compose.yaml", "app.env", "app.start.sh", "image"];

    beforeEach(() => {
      for (const dir of [CREATED_SET, `${CREATED_SET}.previous`, "created"]) {
        write(at(`${dir}/app.compose.yaml`), "services: {}\n");
        write(at(`${dir}/app.start.sh`), "exit 0\n");
        write(at(`${dir}/app.env`), settings("old"));
      }
      write(at(`${CREATED_SET}/image`), `${IMAGE}\n`);
      // This plan has no pooler, whose workers' settings would be there.
      rmSync(at("worker.db.env"));
    });

    it("reads their settings after its own env files, only for a plan with such copies", () => {
      expect(rotateEnvFiles(POOL, steps)).toEqual([...own, SETTINGS]);
      expect(rotateEnvFiles({ ...POOL, scaling: undefined }, steps)).toEqual(own);
      expect(renderRotateScript(PLAN, STEPS).join("\n")).not.toContain(".controllers/created");
    });

    it("gives them the new settings with app's own, and keeps no old ones once it finished", () => {
      approve("begin");
      const begun = onApp(["begin", HASH]);
      expect(begun.status, begun.output).toBe(0);
      expect(read(at(SETTINGS))).toBe(settings("new"));
      expect(set()).toEqual(FILES);
      expect(read(at(`${CREATED_SET}/image`))).toBe(`${IMAGE}\n`);
      // What the last deploy uploaded has them too: a start without an upload would use it.
      expect(read(at("created/app.env"))).toBe(settings("new"));
      expect(held()).toBe(true);
      approve("finish");
      const finished = onApp(["finish", HASH]);
      expect(finished.status, finished.output).toBe(0);
      expect(read(at(SETTINGS))).toBe(settings("new"));
      const left = spawnSync("grep", ["-rl", value("db").old, "srv/apps/shop"], {
        cwd: work,
        encoding: "utf8",
      });
      // The commands' own output is all that still quotes it, on the server only.
      expect(left.stdout.trim().split("\n").filter(Boolean)).toEqual([
        `srv/apps/shop/${ROTATE_LOG}`,
      ]);
      if (!windows) expect(mode(at(SETTINGS))).toBe("600");
    });

    it("puts their old settings back with an undo, also after a failed switch", () => {
      approve("begin");
      expect(onApp(["begin", HASH], { HEALTH_FAIL: "1" }).status).toBe(1);
      expect(read(at(SETTINGS))).toBe(settings("new"));
      approve("undo");
      const undone = onApp(["--undo", HASH]);
      expect(undone.status, undone.output).toBe(0);
      expect(read(at(SETTINGS))).toBe(settings("old"));
      expect(read(at("created/app.env"))).toBe(settings("old"));
      expect(set()).toEqual(FILES);
      expect(existsSync(at(".rotate/created"))).toBe(false);
      expect(held()).toBe(false);
    });

    it("leaves them alone when it stopped before the env files", () => {
      approve("begin");
      expect(onApp(["begin", HASH], { EXEC_FAIL: "cache add" }).status).toBe(1);
      expect(read(at(SETTINGS))).toBe(settings("old"));
      approve("begin");
      expect(onApp(["begin", HASH]).status).toBe(0);
      expect(read(at(SETTINGS))).toBe(settings("new"));
    });

    it("goes on when the server went off while it changed the folder", () => {
      approve("begin");
      expect(onApp(["begin", HASH], { EXEC_FAIL: "cache add" }).status).toBe(1);
      rmSync(at(CREATED_SET), { recursive: true });
      approve("begin");
      const again = onApp(["begin", HASH]);
      expect(again.status, again.output).toBe(0);
      expect(read(at(SETTINGS))).toBe(settings("new"));
      expect(set()).toEqual(FILES);
    });

    it("changes nothing before a deploy gave them their settings", () => {
      rmSync(at(CREATED_SET), { recursive: true });
      approve("begin");
      const refused = onApp(["begin", HASH]);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(
        "The app's server has no .controllers/created/image in the app's folder (each deploy writes it), so the rotation changed nothing. Deploy the app, then run opscrew rotate again.",
      );
      expect(read(`${work}/exec.log`)).toBeUndefined();
      expect(held()).toBe(false);
    });
  });

  describe("of a native LinuxGSM game (093)", () => {
    const [DB, CACHE] = STEPS as [RotateStep, RotateStep];
    /** `plan` under the name of the folder these tests rotate in. */
    const asShop = (plan: DeployPlan): DeployPlan => ({
      ...plan,
      app: { ...plan.app, name: "shop" },
    });
    /** PostgreSQL `db` on the game host itself. */
    const ONE_HOST = asShop(nativePlan("own", { postgres: true }));
    /** `db` behind a pooler on the server `data`, and Valkey `cache` on the game host. */
    const TWO_HOSTS = asShop(
      nativeServersPlan({
        host: "own",
        game: "armarserver",
        pooler: true,
        serviceOnGameHost: true,
      }),
    );
    /** The same with nothing in Compose on the game host, which has only `app.env`. */
    const LOGIN_ONLY = asShop(
      nativeServersPlan({ host: "own", game: "armarserver", pooler: true }),
    );
    const HOSTS: [string, DeployPlan, RotateStep[], string[]][] = [
      ["its database on the game host", ONE_HOST, [DB], ["app.env", "db.env"]],
      [
        "its database on another server and a cache on the game host",
        TWO_HOSTS,
        [CACHE],
        ["app.env", "worker.db.env", "cache.env"],
      ],
      ["its services on another server only", LOGIN_ONLY, [], ["app.env"]],
    ];

    /** The game host as the native deploy leaves it: only its `files`, and no `.env`. */
    function gameHost(files: readonly string[]): void {
      for (const file of [".env", ...Object.keys(envFiles("old"))]) {
        if (!files.includes(file)) rmSync(at(file));
      }
    }

    /** `files` and the values of `steps`' services hold `which`; nothing is held or kept. */
    function expectOn(
      files: readonly string[],
      steps: readonly RotateStep[],
      which: "old" | "new",
    ): void {
      for (const file of files) expect(read(at(file)), file).toBe(envFiles(which)[file]);
      for (const { service } of steps) expect(valid(service)).toEqual([value(service)[which]]);
      expect(held()).toBe(false);
      expect(existsSync(at(".rotate/state"))).toBe(false);
      for (const file of files) expect(existsSync(at(`.rotate/${file}.previous`))).toBe(false);
      expect(existsSync(at(".env"))).toBe(false);
    }

    it.each(HOSTS)(
      "rotates with %s, no image there and no app to switch",
      (_n, plan, steps, files) => {
        expect(rotateEnvFiles(plan, steps)).toEqual(files);
        gameHost(files);
        approve();
        const result = run([HASH], {}, { plan, steps });
        expect(result.status, result.output).toBe(0);
        expectOn(files, steps, "new");
        expect(result.stdout).toContain(
          "OpsCrew rotated the credentials on the app's server: app.env there has the new values for the game, the old values no longer work, and deploys are no longer held.",
        );
        const calls = lines(`${work}/docker.log`);
        expect(calls.some((call) => /kamal-proxy|--scale| up /.test(call))).toBe(false);
        expect(lines(`${work}/apps/list`)).toEqual(["a0"]);
      },
    );

    it.each(HOSTS)("undoes the unfinished rotation with %s", (_n, plan, steps, files) => {
      gameHost(files);
      // The last write before the old values are dropped is cut off.
      fakeBin(work, { mv: FAKE_MV });
      approve();
      expect(run([HASH], { CUT_MV_TO: "app.env" }, { plan, steps }).status).not.toBe(0);
      expect(held()).toBe(true);
      approve("undo");
      const undone = run(["--undo", HASH], {}, { plan, steps });
      expect(undone.status, undone.output).toBe(0);
      expectOn(files, steps, "old");
      expect(undone.stdout).toContain(
        "OpsCrew put the old values back on the app's server: app.env there has them again, and deploys are no longer held.",
      );
    });

    it.each(HOSTS)(
      "goes on, or undoes, after a cut at any step with %s",
      (_n, plan, steps, files) => {
        fakeBin(work, { mv: FAKE_MV });
        const all = envFiles("old");
        let cuts = 0;
        for (let at_ = 1; ; at_ += 1) {
          for (const then of ["go on", "undo"] as const) {
            rmSync(`${work}/srv`, { recursive: true });
            rmSync(`${work}/mv.count`, { force: true });
            for (const file of files) write(at(file), all[file] ?? "");
            for (const { service } of steps) {
              write(`${work}/values/${service}`, `${value(service).old}\n`);
            }
            approve();
            const cut = run([HASH], { CUT_MV: String(at_) }, { plan, steps });
            if (cut.status === 0) {
              expect(cuts).toBeGreaterThan(5);
              return;
            }
            cuts += 1;
            if (then === "undo") {
              approve("undo");
              const undone = run(["--undo", HASH], {}, { plan, steps });
              if (undone.status === 0) {
                expectOn(files, steps, "old");
                continue;
              }
              expect(undone.stderr, `cut ${at_}`).toContain("it can't be undone");
            }
            approve();
            const again = run([HASH], {}, { plan, steps });
            expect(again.status, `cut ${at_}: ${again.output}`).toBe(0);
            expectOn(files, steps, "new");
          }
        }
      },
    );

    it("rotates the database on its own server between the game host's halves", () => {
      const env = { OPSCREW_APPS_DIR: `${work}/data/apps` };
      const there = (name: string) => `${work}/data/apps/shop/${name}`;
      const allow = (action: RotateAction) =>
        write(
          there(ROTATE_APPROVAL_FILE),
          `${rotateApprovalLine(HASH, action, Math.floor(Date.now() / 1000) + 1800)}\n`,
        );
      write(there("db.env"), envFiles("old")["db.env"] ?? "");
      gameHost(["app.env"]);
      const onData = { plan: LOGIN_ONLY, steps: [DB], server: "data" };
      allow("begin");
      const begun = run(["begin", HASH], env, onData);
      expect(begun.status, begun.output).toBe(0);
      approve();
      const game = run([HASH], {}, { plan: LOGIN_ONLY, steps: [] });
      expect(game.status, game.output).toBe(0);
      allow("finish");
      const finished = run(["finish", HASH], env, onData);
      expect(finished.status, finished.output).toBe(0);
      expect(read(there("db.env"))).toBe(envFiles("new")["db.env"]);
      expect(existsSync(there(".snapshots/.held"))).toBe(false);
      expectOn(["app.env"], [DB], "new");
    });

    it("gives a companion that reads the game's login its new values", () => {
      const plan: DeployPlan = {
        ...ONE_HOST,
        companions: [
          {
            name: "bot",
            enabled: true,
            image: IMAGE,
            memoryMb: 128,
            envFrom: ["DB_SECRET"],
          } as unknown as NonNullable<DeployPlan["companions"]>[number],
        ],
      };
      gameHost(["app.env", "db.env"]);
      approve();
      const result = run([HASH], {}, { plan, steps: [DB] });
      expect(result.status, result.output).toBe(0);
      expect(read(at("companion-bot.env"))).toBe(`DB_SECRET=${value("db").new}\n`);
      expect(recreatedList()).toEqual(["bot"]);
    });
  });

  // A deploy that changed the companion's name failed: `db` goes on, and the app's folder and the
  // plan know only `pg` (#621, finding 26).
  describe("while an old companion still writes to a companion's folder", () => {
    const own: DeployPlan = { ...withOwnDatabase(PLAN), services: PLAN.services };
    const OLD = { OLD_COMPANION: "old-db" };
    const said =
      "On the app's server, the container of the companion old-db still writes to the folder pgdata, which opscrew/plan.yaml now gives to the companion pg. Two at once can damage the data, so the rotation changed nothing: the app goes on as it is. This happens after a deploy that failed when it changed a companion's name. Deploy a version that starts, or give pg its old name old-db again and deploy.";
    const changing = () =>
      lines(`${work}/docker.log`).filter((call) =>
        /^docker (compose (.* )?(up|start|restart|create|run|stop|rm|exec) |exec |start |stop |rm )/.test(
          `${call} `,
        ),
      );

    it.each([
      ["a folder with snapshots", "shop_vol_pgdata", "pgdata"],
      ["a folder without them", "shop_vol_scratch", "scratch"],
    ])("rotates and undoes nothing, with %s", (_name, OLD_VOLUME, folder) => {
      approve();
      const result = run([HASH], { ...OLD, OLD_VOLUME }, { plan: own });
      expect(result.status, result.output).toBe(1);
      expect(result.stderr).toContain(said.replace("pgdata", folder));
      expect(result.stderr).toContain("opscrew rotate --undo");
      expect(changing()).toEqual([]);
      expectUnchanged();
      expect(held()).toBe(false);
    });

    const OLD_RUNS = { ...OLD, OLD_VOLUME: "shop_vol_pgdata" };
    /** Runs the command the refusal names, as the user would. */
    const follow = (stderr: string) => {
      const command = /`(docker stop [^`]+)`/.exec(stderr)?.[1];
      expect(command).toBe("docker stop -t 120 old1");
      const done = runSh([command ?? ""], [], { WORK: work });
      expect(done.status, done.output).toBe(0);
    };

    it.each([
      ["goes on", "rotate", "jobs add", [HASH], "new"],
      ["finishes once old values are being dropped", "rotate", "cache drop", [HASH], "new"],
      ["is undone", "undo", "jobs add", ["--undo", HASH], "old"],
    ] as const)(
      "a rotation that began %s after its refusal's way out",
      (_name, action, fails, args, which) => {
        approve();
        expect(run([HASH], { EXEC_FAIL: fails }, { plan: own }).status).toBe(1);
        expect(held()).toBe(true);
        approve(action);
        const refused = run(args, OLD_RUNS, { plan: own });
        expect(refused.status, refused.output).toBe(1);
        expect(refused.stderr).toContain(
          "so nothing more was changed. Stop the old container with",
        );
        // No deploy: the rotation holds them.
        expect(refused.stderr).not.toContain("give pg its old name");
        expect(refused.stderr).not.toContain("first");
        follow(refused.stderr);
        approve(action);
        const again = run(args, OLD_RUNS, { plan: own });
        expect(again.status, again.output).toBe(0);
        expect(held()).toBe(false);
        expectAppLogsIn(which);
      },
    );

    it("puts no old value back beside it either", () => {
      approve();
      expect(run([HASH], { EXEC_FAIL: "jobs add" }, { plan: own }).status).toBe(1);
      const before = changing().length;
      approve("undo");
      const undone = run(
        ["--undo", HASH],
        { ...OLD, OLD_VOLUME: "shop_vol_pgdata" },
        { plan: own },
      );
      expect(undone.status, undone.output).toBe(1);
      expect(undone.stderr).toContain("the container of the companion old-db still writes");
      expect(changing()).toHaveLength(before);
    });

    it("rotates nothing while Docker does not say which companions run", () => {
      approve();
      const result = run([HASH], { DOCKER_DOWN: "1" }, { plan: own });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "Docker on the app's server did not say which companions run, so nothing was changed.",
      );
      expect(changing()).toEqual([]);
      expectUnchanged();
    });

    it("goes on when it only reads the folder, or is the plan's own companion", () => {
      for (const env of [
        { ...OLD, OLD_READS: "1", OLD_VOLUME: "shop_vol_pgdata" },
        { OLD_COMPANION: "pg", OLD_VOLUME: "shop_vol_pgdata" },
      ]) {
        rmSync(`${work}/srv`, { recursive: true });
        server();
        write(`${work}/recreated.log`, "");
        approve();
        const result = run([HASH], env, { plan: own });
        expect(result.status, result.output).toBe(0);
        expect(recreatedList()).toContain("pg");
      }
    });

    it("looks for none where the rotation starts no companion that writes", () => {
      const quiet: DeployPlan = {
        ...own,
        companions: own.companions?.map(({ envFrom: _envFrom, ...companion }) => companion),
      };
      for (const plan of [PLAN, quiet]) {
        expect(renderRotateScript(plan, STEPS).join("\n")).not.toContain("old_writers");
        expect(renderRotateCheck(plan, STEPS).join("\n")).not.toContain("old_writers");
      }
    });
  });

  describe("renderRotateCheck", () => {
    /** What the read-only check says of this server, one line each. */
    function check(
      o: { plan?: DeployPlan; steps?: readonly RotateStep[]; server?: string } = {},
      env: Record<string, string> = {},
    ): string[] {
      const result = runSh(
        [`cd "${appDir()}"`, ...renderRotateCheck(o.plan ?? PLAN, o.steps ?? STEPS, o.server)],
        [],
        { WORK: work, ...env },
      );
      expect(result.status, result.output).toBe(0);
      outputs.push(result.output);
      return result.stdout.split("\n").filter(Boolean);
    }

    it("says nothing of a server that is ready, and changes nothing there", () => {
      const before = readdirSync(appDir()).sort();
      expect(check()).toEqual([]);
      expect(readdirSync(appDir()).sort()).toEqual(before);
      expectUnchanged();
    });

    it("names each thing that would stop the rotation there", () => {
      rmSync(at("jobs.env"));
      write(at(".env"), "OTHER=1\n");
      write(at(".rotate/state"), `${OTHER} 3 0\n`);
      write(at(".snapshots/.held"), `rotation ${OTHER}\n`);
      write(at(".start.lock"), "");
      expect(check({}, { FLOCK_BUSY: "1" })).toEqual([
        "unfinished",
        `held rotation ${OTHER}`,
        "busy",
        "missing jobs.env",
        "no-image",
      ]);
    });

    it("names an old companion that still writes to a companion's folder (#621)", () => {
      const plan: DeployPlan = { ...withOwnDatabase(PLAN), services: PLAN.services };
      const env = { OLD_COMPANION: "old-db", OLD_VOLUME: "shop_vol_pgdata" };
      expect(check({ plan }, env)).toEqual(["companion old-db pg pgdata"]);
      expect(check({ plan }, { ...env, OLD_COMPANION: "pg" })).toEqual([]);
      expect(check({ plan })).toEqual([]);
    });

    it("asks for no image where none runs: a service's server, and a native game's host", () => {
      rmSync(at(".env"));
      expect(check({ plan: SPLIT, steps: EXTRA, server: "data" })).toEqual([]);
      const plan = nativePlan("own", { postgres: true });
      expect(check({ plan, steps: [STEPS[0] as RotateStep] })).toEqual([]);
      expect(check()).toEqual(["no-image"]);
    });
  });
});
