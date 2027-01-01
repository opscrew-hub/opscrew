// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateAgeIdentity } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testContext } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { localhostPlan } from "../edge/__fixtures__/localhost";
import { ageFunctions } from "../offsite";
import { IMAGES, TOOLS, toolDownloadUrl } from "../pins";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { inEnvironment, ofApp, splitPlan, withProcesses, withSqlite } from "./__fixtures__/plans";
import {
  COMPOSE_PROLOGUE,
  FAKE_DF,
  FAKE_FLOCK,
  FULL_MKDIR,
  fakeBin,
  runSh,
  runShLost,
  shWorks,
  write,
} from "./__fixtures__/sh";
import { deploySecretNamesFor } from "./index";
import {
  OFFSITE_ENV_FILE,
  OFFSITE_ENV_SECRET,
  RESTORE_APPROVAL_FILE,
  RESTORE_STUCK,
  restoreApprovalLine,
  snapshotScript,
} from "./snapshot-script";
import {
  SNAPSHOT_FUNCTIONS,
  SNAPSHOT_GENERATIONS,
  snapshotParts,
  snapshotScheduleLines,
} from "./snapshots";
import {
  appHoldCommands,
  HELD_ROLLBACK,
  HELD_STOP,
  rollbackCommands,
  rotationHeldFunction,
  serverCommands,
  switchCommands,
} from "./switch";

/** The running version's digest. */
const A = "a".repeat(64);
const image = (hex: string) => `ghcr.io/acme/shop@sha256:${hex}`;

/**
 * `shop` in staging on SQLite with a worker and one service of each way a snapshot copies:
 * PostgreSQL `db`, Valkey as a cache and a queue, Dragonfly as a queue (`dfq`) and a cache
 * (`dfc`), and the stop-only Kafka and RabbitMQ (`mq`).
 */
const BASE = withProcesses(
  withSqlite(
    inEnvironment(
      withServices([
        { kind: "postgres", name: "db" },
        { kind: "valkey", name: "cache" },
        { kind: "valkey", name: "queue", options: { mode: "queue" } },
        { kind: "dragonfly", name: "dfq", options: { mode: "queue" } },
        { kind: "dragonfly", name: "dfc" },
        { kind: "kafka", name: "kafka" },
        { kind: "rabbitmq", name: "mq" },
      ]),
      { name: "staging" },
    ),
  ),
  { workers: [{ name: "worker", command: "node worker.js" }] },
);
const APP = BASE.app.name;
const PARTS = ["db", "cache", "queue", "dfq", "dfc", "kafka", "mq", "sqlite"];
const ONLINE = ["db", "cache", "queue", "dfq", "dfc", "sqlite"];

/** `plan` with `deploy.snapshotStop` and `snapshots` set. */
function withSnapshots(
  plan: DeployPlan,
  o: { snapshotStop?: string[]; keepSnapshots?: number; snapshots?: DeployPlan["snapshots"] },
): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    deploy: {
      ...plan.deploy,
      ...(o.snapshotStop === undefined ? {} : { snapshotStop: o.snapshotStop }),
      ...(o.keepSnapshots === undefined ? {} : { keepSnapshots: o.keepSnapshots }),
    },
    ...(o.snapshots === undefined ? {} : { snapshots: o.snapshots }),
  });
}

/** A failed upload's error line in rclone's log, and its summary, as rclone 1.75 prints them. */
const RCLONE_ERROR =
  "2026/11/07 16:19:13 ERROR : about.json.age: Post request rcat error: operation error S3: PutObject, https response error StatusCode: 403, api error AccessDenied: Access Denied";
const RCLONE_FAILED =
  "2026/11/07 16:19:13 NOTICE: Failed to rcat with 2 errors: last error was: operation error S3: PutObject, https response error StatusCode: 403, api error AccessDenied: Access Denied";

/**
 * The fake `docker`: logs every call to $WORK/docker.log. Each part's data is the file
 * $WORK/data/<part>; a service runs while $WORK/running/<service> exists, and its container is
 * `c-<service>` (none when NO_CONTAINER names it). `compose stop` stops the named services (with
 * exit code 137 for those UNCLEAN names), `compose start` and `up` start them (`up` fails for
 * START_FAIL, and with START_NEEDS_ROOM while the service's unfinished copy is on the disk). With
 * FILL_DISK, the copy of that part fills the disk. One-offs play the copies and restores:
 * - `compose run … -v <folder>:/snapshot … <service> -c <script>`: a dump or `--rdb` copies the
 *   data to `<folder>/<file>` (failing for DUMP_FAIL, with DUMP_CODE), a restore copies the file back, Dragonfly's
 *   `SAVE RDB` keeps the data as `<service>.saved`, its `DFLY LOAD` loads `<service>.placed`;
 * - busybox with `--volumes-from c-<service>`: a tar or `cat` of the saved file to stdout, and
 *   every write from stdin into the data (`<service>.placed` for Dragonfly's cache), and with
 *   `-v <volume>:/data` the SQLite volume's restore;
 * - python with `-v <volume>:/data`: the SQLite volume's copy to stdout, or exit 3 when its data
 *   is empty.
 * A restore of content that matches the pattern RESTORE_FAIL fails and leaves `partial`. Failures
 * print SECRET_ROW, as a database's error can quote a row. kamal-proxy's `pause` and `resume` mark
 * $WORK/paused.
 *
 * The off-server copy's one-off (`run --rm --env-file <file> … -v <folder>:/snapshot:ro … -c
 * <script> sh <to> <file>...`) keeps its script in $WORK/upload.sh and "uploads" each file it is
 * given, then `about.json`, as `$WORK/bucket/<to>/<file>.age` (`age:` and the file), each logged in
 * $WORK/uploads.log, and notes in $WORK/upload-lock.log whether it holds the start lock (fd 7). A
 * script that deletes the id's about.json.age first has it removed. Without its env file it fails
 * as Docker does (125); with UPLOAD_FAIL it fails (after that deletion) printing the env file (the
 * bucket's key), then rclone's error and its summary as rclone prints them, and with DELETE_FAIL
 * it exits 4 after the upload.
 */
const FAKE_DOCKER = [
  "#!/bin/sh",
  'echo "docker $*" >> "$WORK/docker.log"',
  // With LOST, Compose says what it does, and a write that fails ends it before it starts anything.
  'case "${LOST:-} $1 $2" in "1 compose start" | "1 compose up") echo " Container starts" >&2 || exit 1 ;; esac',
  'case " $* " in *" --env-file "*)',
  '  envfile=""; snap=""; script=""; to=""; files=""; p1=""; n=0',
  '  for arg in "$@"; do',
  '    if [ "$n" -eq 2 ]; then to="$arg"; fi',
  '    if [ "$n" -gt 2 ]; then files="$files $arg"; fi',
  '    if [ "$n" -gt 0 ]; then n=$((n + 1)); fi',
  '    case "$p1" in',
  '      --env-file) envfile="$arg" ;;',
  '      -v) case "$arg" in *:/snapshot:ro) snap="${arg%:/snapshot:ro}" ;; esac ;;',
  '      -c) script="$arg"; n=1 ;;',
  "    esac",
  '    p1="$arg"',
  "  done",
  '  [ -f "$envfile" ] || { echo "docker: open $envfile: no such file or directory" >&2; exit 125; }',
  '  printf \'%s\\n\' "$script" > "$WORK/upload.sh"',
  '  if { true >&7; } 2> /dev/null; then echo held >> "$WORK/upload-lock.log"; else echo free >> "$WORK/upload-lock.log"; fi',
  '  case "$script" in *"rclone deletefile"*) rm -f "$WORK/bucket/$to/about.json.age" ;; esac',
  '  if [ -n "${UPLOAD_FAIL:-}" ]; then',
  '    echo "upload failed with $(cat "$envfile")" >&2',
  `    echo "${RCLONE_ERROR}" >&2`,
  `    echo "${RCLONE_FAILED}" >&2`,
  "    exit 1",
  "  fi",
  '  mkdir -p "$WORK/bucket/$to"',
  "  for f in $files about.json; do",
  '    { echo age:; cat "$snap/$f"; } > "$WORK/bucket/$to/$f.age"',
  '    echo "$to/$f.age" >> "$WORK/uploads.log"',
  "  done",
  '  if [ -n "${DELETE_FAIL:-}" ]; then exit 4; fi',
  "  exit 0 ;;",
  "esac",
  ...COMPOSE_PROLOGUE,
  'd="$WORK/data"',
  'mkdir -p "$d" "$WORK/running"',
  'dump_fail() { if [ "${FILL_DISK:-}" = "$1" ]; then touch "$WORK/disk-full"; fi; case " ${DUMP_FAIL:-} " in *" $1 "*) echo "copy failed at $SECRET_ROW" >&2; exit "${DUMP_CODE:-1}" ;; esac; }',
  'restore_fail() { if [ -n "${RESTORE_FAIL:-}" ] && grep -qE "$RESTORE_FAIL" "$1"; then echo partial > "$2"; echo "restore failed at $SECRET_ROW" >&2; exit 1; fi; }',
  'from_stdin() { cat > "$1.in"; restore_fail "$1.in" "$1"; mv "$1.in" "$1"; }',
  'case "$1 $2" in',
  '  "compose ps")',
  '    if [ "$3" = -aq ]; then',
  '      case " ${NO_CONTAINER:-} " in *" $last "*) ;; *) echo "c-$last" ;; esac',
  '    elif [ -f "$WORK/running/$last" ]; then echo "c-$last"; fi ;;',
  '  "compose stop")',
  '    for s in "$@"; do',
  '      case "$s" in compose | stop | -t | 120) continue ;; esac',
  '      if [ -f "$WORK/running/$s" ]; then',
  '        rm -f "$WORK/running/$s"',
  '        case " ${UNCLEAN:-} " in *" $s "*) echo 137 > "$WORK/exit-$s" ;; *) echo 0 > "$WORK/exit-$s" ;; esac',
  "      fi",
  // A cancelled run's hangup once HANGUP has stopped: the script and the shell that stopped it.
  '      if [ "$s" = "${HANGUP:-}" ]; then kill -HUP "$SNAP_PID" "$PPID"; fi',
  "    done",
  // The connection is lost once the app has stopped: the reader of the script's output ends.
  '    if [ ! -f "$WORK/running/app" ] && [ -f "$WORK/reader" ]; then',
  '      reader="$(cat "$WORK/reader")"; rm "$WORK/reader"; kill "$reader"',
  '      for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$reader" 2> /dev/null || break; sleep 0.1; done',
  "    fi ;;",
  '  "compose start") for s in "$@"; do case "$s" in compose | start) ;; *) touch "$WORK/running/$s" ;; esac; done ;;',
  '  "compose up")',
  '    case " ${START_FAIL:-} " in *" $last "*) exit 1 ;; esac',
  '    if [ -n "${START_NEEDS_ROOM:-}" ] && ls .snapshots/*/"$last".tar > /dev/null 2>&1; then exit 1; fi',
  '    touch "$WORK/running/$last" ;;',
  '  "inspect --format")',
  '    s="${last#c-}"',
  '    if [ -f "$WORK/running/$s" ]; then echo "running 0"; else echo "exited $(cat "$WORK/exit-$s" 2> /dev/null || echo 0)"; fi ;;',
  '  "volume inspect") [ -z "${NO_VOLUME:-}" ] ;;',
  '  "image inspect") if [ -n "${LOCAL_IMAGE_ID:-}" ]; then echo "sha256:$LOCAL_IMAGE_ID"; else exit 1; fi ;;',
  '  "compose run")',
  '    host=""; service=""; script=""; p1=""; p2=""',
  '    for arg in "$@"; do',
  '      if [ "$p1" = -v ]; then host="${arg%%:/snapshot*}"; fi',
  '      if [ "$p2" = --entrypoint ] && [ "$p1" = sh ]; then service="$arg"; fi',
  '      if [ "$p1" = -c ]; then script="$arg"; fi',
  '      p2="$p1"; p1="$arg"',
  "    done",
  "    file=\"$(printf '%s' \"$script\" | grep -o '/snapshot/[^ ]*' | head -n 1)\"",
  '    file="$host/${file#/snapshot/}"',
  '    case "$script" in',
  '      *"DFLY LOAD"*) restore_fail "$d/$service.placed" "$d/$service"; cp "$d/$service.placed" "$d/$service" ;;',
  '      *"SAVE RDB"*) dump_fail "$service"; cp "$d/$service" "$d/$service.saved" ;;',
  '      *pg_restore* | *mongorestore* | *"DROP DATABASE"*) restore_fail "$file" "$d/$service"; cp "$file" "$d/$service" ;;',
  '      *) dump_fail "$service"; cp "$d/$service" "$file" ;;',
  "    esac ;;",
  '  "run --rm")',
  '    service=""; script=""; p1=""',
  '    for arg in "$@"; do',
  '      if [ "$p1" = --volumes-from ]; then service="${arg%%:*}"; service="${service#c-}"; fi',
  '      if [ "$p1" = -v ]; then service=sqlite; fi',
  '      if [ "$p1" = -c ]; then script="$arg"; fi',
  '      p1="$arg"',
  "    done",
  '    case "$script" in',
  '      "find /data -mindepth 1 -delete") : > "$d/$service" ;;',
  '      *"sys.stdout"*) dump_fail sqlite; if [ -s "$d/sqlite" ]; then cat "$d/sqlite"; else exit 3; fi ;;',
  '      *"-cf -"*) dump_fail "$service"; cat "$d/$service" ;;',
  '      *"cat > /data/opscrew-snapshot.rdb"*) cat > "$d/$service.placed" ;;',
  '      *"cat /data/opscrew-snapshot.rdb"*) cat "$d/$service.saved" ;;',
  '      *"rm -f /data/opscrew-snapshot.rdb"*) rm -f "$d/$service.saved" "$d/$service.placed" ;;',
  '      *"-xpf -"* | *"> /data/dump.rdb"* | *appendonlydir*) from_stdin "$d/$service" ;;',
  "    esac ;;",
  '  "compose exec")',
  '    if [ "$5 $6" = "kamal-proxy pause" ]; then touch "$WORK/paused"; fi',
  '    if [ "$5 $6" = "kamal-proxy resume" ]; then rm -f "$WORK/paused"; fi ;;',
  "esac",
].join("\n");

/**
 * The fake `crontab`: the deploy user's table in $WORK/crontab; `-` replaces it once its input
 * ends, as cron's own does (logged).
 */
const FAKE_CRONTAB = [
  "#!/bin/sh",
  'if [ "$1" = -l ]; then',
  '  if [ -f "$WORK/crontab" ]; then cat "$WORK/crontab"; else echo "no crontab for deploy" >&2; exit 1; fi',
  "else",
  '  echo "crontab $*" >> "$WORK/docker.log"',
  '  cat > "$WORK/crontab.new" && mv "$WORK/crontab.new" "$WORK/crontab"',
  "fi",
].join("\n");

/** This system's `date`, which the fake one runs for everything but `+%s` with FAKE_NOW. */
const REAL_DATE = spawnSync("sh", ["-c", "command -v date"], { encoding: "utf8" }).stdout?.trim();
const FAKE_DATE = [
  "#!/bin/sh",
  'if [ "$1" = +%s ] && [ -n "${FAKE_NOW:-}" ]; then echo "$FAKE_NOW"; exit 0; fi',
  `exec ${REAL_DATE} "$@"`,
].join("\n");

let work = "";
const appsDir = () => `${work}/srv/apps`;
const appDir = (plan: DeployPlan = BASE) => `${appsDir()}/${plan.app.name}`;
const at = (name: string) => `${appDir()}/${name}`;
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
const data = (part: string) => read(`${work}/data/${part}`);
const calls = () => (read(`${work}/docker.log`) ?? "").split("\n").filter(Boolean);
const callAt = (text: string) => calls().findIndex((call) => call.includes(text));
const running = (service: string) => existsSync(`${work}/running/${service}`);
const snapshots = () =>
  existsSync(at(".snapshots"))
    ? readdirSync(at(".snapshots"))
        .filter((name) => !name.endsWith(".log"))
        .sort()
    : [];
const about = (id: string) => JSON.parse(read(at(`.snapshots/${id}/about.json`)) ?? "null");
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
const windows = process.platform === "win32";

const ID = /^\d{8}T\d{6}Z$/;
const TAKEN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

/**
 * The app's folder with `plan`'s snapshot script, `.env` naming A; every part holds `<part>
 * <content>`, and every service, the web and the worker run.
 */
function server(plan: DeployPlan = BASE, content = "rows of before"): void {
  write(`${appDir(plan)}/snapshot.sh`, `${snapshotScript(plan).join("\n")}\n`);
  write(`${appDir(plan)}/.env`, `APP_IMAGE=${image(A)}\n`);
  setData(content, plan);
  for (const service of [...PARTS, "app", "worker"]) write(`${work}/running/${service}`, "");
}

/** Every part's data: `<part> <content>`. */
function setData(content: string, plan: DeployPlan = BASE): void {
  for (const part of snapshotParts(plan))
    write(`${work}/data/${part.name}`, `${part.name} ${content}`);
}

/** `sh snapshot.sh <args>` in `plan`'s app folder on this computer, the fakes first on PATH. */
function snap(args: string[], env: Record<string, string> = {}, plan: DeployPlan = BASE) {
  const result = spawnSync(
    "sh",
    [
      "-c",
      'PATH="$(cd "$WORK/bin" && pwd):$PATH"; SNAP_PID=$$; export PATH SNAP_PID; exec sh "$0" "$@"',
      `${appDir(plan)}/snapshot.sh`,
      ...args,
    ],
    {
      env: {
        ...process.env,
        WORK: work,
        OPSCREW_APPS_DIR: appsDir(),
        OPSCREW_EDGE_DIR: `${work}/srv/edge`,
        SECRET_ROW: "row-value-from-the-database",
        ...env,
      },
      encoding: "utf8",
    },
  );
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    stderr: result.stderr,
    output: `${result.stdout}${result.stderr}`,
  };
}

/**
 * {@link snap} over a connection that is lost: the reader of the script's output ends right after
 * the app has stopped, or with `now` before the script starts. Returns the exit code.
 */
function snapLost(args: string[], env: Record<string, string> = {}, now = false): number | null {
  const lines = [
    'PATH="$(cd "$WORK/bin" && pwd):$PATH"; SNAP_PID=$$; export PATH SNAP_PID',
    'rm -f "$WORK/said.pipe" "$WORK/reader"; mkfifo "$WORK/said.pipe"',
    now
      ? '(exec < "$WORK/said.pipe") &'
      : 'cat "$WORK/said.pipe" > "$WORK/said" & echo "$!" > "$WORK/reader"',
    'exec > "$WORK/said.pipe" 2>&1',
    ...(now ? ["wait"] : []),
    'exec sh "$0" "$@"',
  ];
  const result = spawnSync("sh", ["-c", lines.join("\n"), `${appDir()}/snapshot.sh`, ...args], {
    env: {
      ...process.env,
      WORK: work,
      OPSCREW_APPS_DIR: appsDir(),
      OPSCREW_EDGE_DIR: `${work}/srv/edge`,
      SECRET_ROW: "row-value-from-the-database",
      LOST: "1",
      ...env,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(existsSync(`${work}/reader`), "the reader ended").toBe(false);
  return result.status;
}

/** The one-time approval of restoring `id` (`only` one service), valid for `seconds` more. */
function approve(id: string, only?: string, seconds = 1800): void {
  const line = restoreApprovalLine(id, only, Math.floor(Date.now() / 1000) + seconds);
  write(at(RESTORE_APPROVAL_FILE), `${line}\n`);
}

describe.skipIf(!shWorks())("snapshot.sh", { timeout: 300_000 }, () => {
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-snapshot-script-")).replaceAll("\\", "/");
    fakeBin(work, {
      docker: FAKE_DOCKER,
      df: FAKE_DF,
      flock: FAKE_FLOCK,
      crontab: FAKE_CRONTAB,
      date: FAKE_DATE,
    });
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  describe("take", () => {
    it("copies every part that runs, by hand, leaving the stop-only ones out, and prints its id", () => {
      server();
      const result = snap(["take", "manual"]);
      expect(result.status, result.output).toBe(0);
      const id = result.stdout;
      expect(id).toMatch(ID);
      expect(snapshots()).toEqual([id]);
      for (const part of ONLINE) {
        const file = snapshotParts(BASE).find((p) => p.name === part)?.file ?? "";
        expect(read(at(`.snapshots/${id}/${file}`))).toBe(`${part} rows of before`);
      }
      expect(existsSync(at(`.snapshots/${id}/kafka.tar`))).toBe(false);
      const json = about(id);
      expect(Object.keys(json)).toEqual(["id", "kind", "taken", "version", "services"]);
      expect(json).toMatchObject({ id, kind: "manual", version: `sha256:${A}` });
      expect(json.taken).toMatch(TAKEN);
      expect(read(at(`.snapshots/${id}/taken`))).toBe(`${json.taken}\n`);
      expect(json.services).toEqual(
        snapshotParts(BASE).map((part) =>
          part.online
            ? {
                name: part.name,
                kind: part.kind,
                file: part.file,
                size: `${part.name} rows of before`.length,
                // The image the service runs, as its Compose service pins it; none for SQLite.
                ...(part.image === undefined ? {} : { image: part.image }),
              }
            : { name: part.name, kind: part.kind, skipped: true },
        ),
      );
      expect(read(at(`.snapshots/${id}/about.json`))?.split("\n")).toHaveLength(2);
      expect(result.stderr).toContain(
        "kafka was left out: it must stop for its copy. Name it with --stop kafka to stop it for its copy.",
      );
      expect(result.stderr).toContain("mq was left out");
      // Nothing stops; a manual snapshot is taken in `<id>.taking`.
      expect(calls().filter((call) => call.includes("compose stop"))).toEqual([]);
      expect(callAt(`.snapshots/${id}.taking:/snapshot:rw --entrypoint sh db `)).toBeGreaterThan(
        -1,
      );
      expect(calls()[0]).toBe("flock 7");
      // Dragonfly's own saved file goes once copied.
      expect(existsSync(`${work}/data/dfq.saved`)).toBe(false);
      if (!windows) {
        expect(mode(at(".snapshots"))).toBe("700");
        expect(mode(at(`.snapshots/${id}`))).toBe("700");
        for (const name of readdirSync(at(`.snapshots/${id}`))) {
          expect(mode(at(`.snapshots/${id}/${name}`))).toBe("600");
        }
      }
    });

    it("stops a stop-only service named with --stop alone and cleanly for its copy, and --skip leaves one out", () => {
      server();
      const result = snap(["take", "manual", "--stop", "kafka", "--skip", "cache"]);
      expect(result.status, result.output).toBe(0);
      const id = result.stdout;
      expect(read(at(`.snapshots/${id}/kafka.tar`))).toBe("kafka rows of before");
      expect(existsSync(at(`.snapshots/${id}/cache.rdb`))).toBe(false);
      const entry = (name: string) =>
        about(id).services.find((s: { name: string }) => s.name === name);
      expect(entry("kafka")).toEqual({
        name: "kafka",
        kind: "kafka",
        file: "kafka.tar",
        size: 20,
        image: IMAGES.kafka.ref,
      });
      expect(entry("cache")).toEqual({ name: "cache", kind: "valkey", skipped: true });
      expect(entry("mq")).toEqual({ name: "mq", kind: "rabbitmq", skipped: true });
      const order = [
        "docker compose stop -t 120 kafka",
        "docker inspect --format {{.State.Status}} {{.State.ExitCode}} c-kafka",
        "--volumes-from c-kafka:ro",
        "docker compose up -d --no-deps --no-recreate --wait kafka",
      ].map(callAt);
      expect(order).toEqual([...order].sort((x, y) => x - y));
      expect(order[0]).toBeGreaterThan(-1);
      expect(calls().find((call) => call.includes("c-kafka:ro"))).toContain(
        "tar -C / -cf - var/lib/kafka/data etc/kafka/secrets mnt/shared/config",
      );
      expect(calls().filter((call) => call.includes("compose stop"))).toEqual([
        "docker compose stop -t 120 kafka",
      ]);
      expect(running("kafka")).toBe(true);
    });

    it("records the generation of a stop-only service's volume copy, the only one with its logins", () => {
      server();
      write(at(SNAPSHOT_GENERATIONS), "db 3\nmq 2\ncache x\nqueue 3\nkafka 2\nkafka 4\n");
      const result = snap(["take", "manual", "--stop", "kafka"]);
      expect(result.status, result.output).toBe(0);
      const entry = (name: string) =>
        about(result.stdout).services.find((s: { name: string }) => s.name === name);
      // Its last line counts.
      expect(entry("kafka")).toMatchObject({ name: "kafka", file: "kafka.tar", generation: 4 });
      // A part left out, the dumps' and caches' copies (no login in them), and SQLite: nothing.
      expect(entry("mq")).toEqual({ name: "mq", kind: "rabbitmq", skipped: true });
      for (const name of ["db", "cache", "queue", "dfq", "sqlite"]) {
        expect(Object.keys(entry(name))).not.toContain("generation");
      }
      // The file is no snapshot.
      expect(snap(["list"]).stdout.split("\n")).toHaveLength(1);
    });

    it("refuses a snapshot by hand while a rotation holds the app, and skips a scheduled one with a warning", () => {
      server();
      write(at(".snapshots/.held"), `rotation ${"c".repeat(64)}\n`);
      const manual = snap(["take", "manual"]);
      expect(manual.status).toBe(1);
      expect(manual.stderr).toContain(
        `OpsCrew took no snapshot: a credential rotation holds the app (the rotation of the plan ${"c".repeat(64)})`,
      );
      expect(snapshots().filter((name) => !name.startsWith("."))).toEqual([]);

      const plan = withSnapshots(BASE, { snapshots: { schedule: { every: "6h", keep: 2 } } });
      server(plan);
      const slot = Date.UTC(2026, 10, 6, 18) / 1000;
      const scheduled = snap(["take", "scheduled"], { FAKE_NOW: String(slot + 120) }, plan);
      expect(scheduled.status, scheduled.output).toBe(0);
      expect(read(at(".snapshots/scheduled.log"))).toContain(
        "Warning: OpsCrew skipped this scheduled snapshot: a credential rotation holds the app",
      );
      expect(snapshots().filter((name) => !name.startsWith("."))).toEqual([]);
      // A restore's own hold takes nothing away: only a rotation's refuses.
      write(at(".snapshots/.held"), "");
      expect(snap(["take", "manual"]).status).toBe(0);
    });

    it("lists an empty SQLite volume as skipped", () => {
      server();
      write(`${work}/data/sqlite`, "");
      const result = snap(["take", "manual"]);
      expect(result.status, result.output).toBe(0);
      const id = result.stdout;
      expect(existsSync(at(`.snapshots/${id}/sqlite.tar`))).toBe(false);
      expect(about(id).services).toContainEqual({ name: "sqlite", kind: "sqlite", skipped: true });
    });

    it("takes one id across servers with --id, and the version from .running on an extra server or --version", () => {
      const plan = splitPlan();
      const data = (name: string) => `${appDir(plan)}/${name}`;
      write(data("snapshot.sh"), `${snapshotScript(plan, "data").join("\n")}\n`);
      for (const part of ["db", "docs"]) write(`${work}/data/${part}`, `${part} rows`);
      const B = "b".repeat(64);
      write(data(".running"), `ghcr.io/acme/shop@sha256:${B}\n`);
      const extra = (args: string[]) => snap(args, {}, plan);
      const ID = "20261106T120000Z";
      const manual = extra(["take", "manual", "--id", ID]);
      expect(manual.status, manual.output).toBe(0);
      expect(manual.stdout).toBe(ID);
      const json = JSON.parse(read(data(`.snapshots/${ID}/about.json`)) ?? "");
      expect(json).toMatchObject({ id: ID, kind: "manual", version: `sha256:${B}` });
      expect(extra(["take", "manual", "--id", ID]).stderr).toContain(
        `There is already a snapshot ${ID} on the server data.`,
      );
      // The version the CLI names wins, and a release snapshot is named by it.
      const release = extra(["take", "release", "--version", `sha256:${A}`]);
      expect(release.status, release.output).toBe(0);
      expect(release.stdout).toBe(A);
      expect(JSON.parse(read(data(`.snapshots/${A}/about.json`)) ?? "").version).toBe(
        `sha256:${A}`,
      );
      for (const [args, said] of [
        [["--version", A], "--version needs an image digest"],
        [["--version", `sha256:${A.slice(1)}X`], "--version needs an image digest"],
        [["--id", "../x"], "A snapshot's id has only letters and digits."],
      ] as const) {
        const refused = extra(["take", "manual", ...args]);
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain(said);
      }
      rmSync(data(".running"));
      expect(extra(["take", "release"]).stderr).toContain("no --version names one");
    });

    it("says how to start a stop-only service that did not start again after its copy", () => {
      server();
      const result = snap(["take", "manual", "--stop", "kafka"], { START_FAIL: "kafka" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `kafka did not start again after its copy. Its output is in ${appDir()}/.snapshots/snapshot.log; start it with docker compose up -d kafka in ${appDir()}.`,
      );
      expect(snapshots()).toEqual([]);
    });

    describe("when the disk is full after a stop-only service's copy (#786)", () => {
      const plan = withSnapshots(BASE, {
        snapshotStop: ["kafka"],
        snapshots: { schedule: { every: "6h", keep: 2, stop: ["kafka"] } },
      });
      const slot = String(Date.UTC(2026, 10, 6, 18) / 1000);
      const takes: [kind: string, args: string[]][] = [
        ["by hand", ["take", "manual", "--stop", "kafka"]],
        ["before a release", ["take", "release"]],
        ["on the schedule", ["take", "scheduled"]],
      ];
      const copies: [copy: string, env: Record<string, string>][] = [
        ["failed", { FILL_DISK: "kafka", DUMP_FAIL: "kafka" }],
        ["complete", { FILL_DISK: "kafka" }],
      ];
      /** What the command said: a scheduled one only in its log. */
      const said = (result: ReturnType<typeof snap>) =>
        `${result.output}${read(at(".snapshots/scheduled.log")) ?? ""}`;

      it.each(
        takes.flatMap(([kind, args]) => copies.map(([copy, env]) => ({ kind, args, copy, env }))),
      )(
        "fails, and names the service, when it does not start again: $kind, its copy $copy",
        ({ args, env }) => {
          server(plan);
          const result = snap(args, { ...env, START_FAIL: "kafka", FAKE_NOW: slot }, plan);
          expect(result.status, result.output).toBe(1);
          expect(said(result)).toContain("kafka did not start again after its copy.");
          expect(said(result)).not.toContain("Free some space");
          expect(running("kafka")).toBe(false);
          expect(snapshots()).toEqual([]);
        },
      );

      it.each(copies)("starts it with its %s copy off the disk, which is too full", (_, env) => {
        server(plan);
        const result = snap(["take", "release"], { ...env, START_NEEDS_ROOM: "1" }, plan);
        expect(result.status, result.output).toBe(2);
        expect(result.stderr).toContain("so OpsCrew took no snapshot. Free some space");
        expect(running("kafka")).toBe(true);
        expect(snapshots()).toEqual([]);
      });

      it("names it when it does not start after a hangup either", () => {
        server(plan);
        const result = snap(["take", "release"], { HANGUP: "kafka", START_FAIL: "kafka" }, plan);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("kafka did not start again after its copy.");
        expect(existsSync(at(`.snapshots/${A}`))).toBe(false);
      });
    });

    it("records a local build's image ID as the version, and none without one", () => {
      const local = "e".repeat(64);
      server();
      write(at(".env"), "APP_IMAGE=opscrew-local/shop:0123456789ab\n");
      const recorded = snap(["take", "manual"], { LOCAL_IMAGE_ID: local });
      expect(recorded.status, recorded.output).toBe(0);
      expect(about(recorded.stdout).version).toBe(`sha256:${local}`);
      const unknown = snap(["take", "manual"]);
      expect(unknown.status, unknown.output).toBe(0);
      expect(about(unknown.stdout).version).toBe("");
    });

    it("never replaces a snapshot taken by hand in the same second", () => {
      server();
      const first = snap(["take", "manual"]);
      const second = snap(["take", "manual"]);
      expect(second.status, second.output).toBe(0);
      expect(second.stdout).not.toBe(first.stdout);
      expect(snapshots()).toEqual([first.stdout, second.stdout].sort());
    });

    it("refuses --stop of a service copied while it runs, a service it doesn't have, and other arguments", () => {
      server();
      for (const [args, said] of [
        [["--stop", "db"], "db is copied while it runs, so it never stops: leave out --stop db."],
        [["--skip", "nope"], "nope is no service with data on the app's server."],
        [["--stop"], "Usage: sh snapshot.sh take"],
        [["--all"], "Usage: sh snapshot.sh take"],
      ] as const) {
        const result = snap(["take", "manual", ...args]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(said);
      }
      expect(snap(["take", "weekly"]).stderr).toContain("Usage:");
      expect(snapshots()).toEqual([]);
    });

    it("copies nothing of a stop-only service that did not stop cleanly, and starts it again", () => {
      server();
      const result = snap(["take", "manual", "--stop", "kafka"], { UNCLEAN: "kafka" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "kafka did not stop cleanly within 120 seconds (Docker killed it when the time ran out, or it ran out of memory), so OpsCrew did not copy its files.",
      );
      expect(result.stderr).toContain("The copy of kafka failed.");
      expect(result.stderr).toContain(
        `OpsCrew took no snapshot. The output of the copies stays on the server in ${appDir()}/.snapshots/snapshot.log`,
      );
      expect(callAt("c-kafka:ro")).toBe(-1);
      expect(running("kafka")).toBe(true);
      expect(snapshots()).toEqual([]);
    });

    it("leaves no snapshot when a copy fails, printing none of its output", () => {
      server();
      for (const part of ["db", "queue", "dfq", "sqlite", "kafka"]) {
        rmSync(at(".snapshots"), { recursive: true, force: true });
        const result = snap(["take", "manual", "--stop", "kafka"], { DUMP_FAIL: part });
        expect(result.status, part).toBe(1);
        expect(result.stderr).toContain(`The copy of ${part} failed.`);
        expect(result.output).not.toContain("row-value-from-the-database");
        expect(read(at(".snapshots/snapshot.log"))).toContain("row-value-from-the-database");
        expect(snapshots()).toEqual([]);
        expect(running("kafka")).toBe(true);
      }
    });

    it("takes a copy whose tool ends with 3 for a failed one, never for nothing to copy (#571)", () => {
      server();
      // mysqldump has an exit code 3 of its own; only SQLite's copy says "empty" by it.
      for (const part of PARTS.filter((name) => name !== "sqlite")) {
        rmSync(at(".snapshots"), { recursive: true, force: true });
        const result = snap(["take", "manual", "--stop", "kafka", "--stop", "mq"], {
          DUMP_FAIL: part,
          DUMP_CODE: "3",
        });
        expect(result.status, part).toBe(1);
        expect(result.stderr).toContain(`The copy of ${part} failed.`);
        expect(snapshots(), part).toEqual([]);
      }
    });

    it("takes the kept folder's and a named volume's copy that ends with 3 for a failed one (#571)", () => {
      const plan = DeployPlanSchema.parse({
        ...BASE,
        storage: {
          ...BASE.storage,
          files: { dir: "uploads" },
          volumes: [{ name: "media", dir: "media" }],
        },
      });
      const text = snapshotScript(plan).join("\n");
      const from = text.indexOf("part_take() {");
      const take = text.slice(from, text.indexOf("\n}\n", from));
      const copies = take.split("\n").filter((line) => / > "?\.snapshots/.test(line));
      expect(copies.length).toBeGreaterThan(2);
      for (const line of copies) {
        // SQLite's program alone says "empty" by its exit code.
        if (line.includes("sqlite3")) expect(line).not.toContain("return 1");
        else expect(line).toMatch(/ \|\| return 1$/);
      }
    });

    it("takes nothing when the disk has less than 1 GiB or 10% free", () => {
      server();
      const result = snap(["take", "manual"], { DISK_TOTAL_KB: "5000000", DISK_FREE_KB: "900000" });
      expect(result.status, result.output).toBe(2);
      expect(result.stderr).toContain(
        `The disk that holds ${appDir()} has less than 1 GiB or 10% free, so OpsCrew took no snapshot.`,
      );
      expect(snapshots()).toEqual([]);
    });

    it("refuses with exit 2 on a disk nothing can be written to (#786)", () => {
      server();
      fakeBin(work, { mkdir: FULL_MKDIR });
      // The first time the disk fills at the first write; the second it is full before.
      for (let i = 0; i < 2; i++) {
        const result = snap(["take", "manual"]);
        expect(result.status, result.output).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("so OpsCrew took no snapshot. Free some space");
        expect(existsSync(at(".snapshots"))).toBe(false);
      }
    });

    it("takes a release snapshot under the running digest with deploy.snapshotStop's services, keeping deploy.keepSnapshots", () => {
      const plan = withSnapshots(BASE, { snapshotStop: ["kafka"], keepSnapshots: 2 });
      server(plan);
      for (const [hex, taken] of [
        ["1".repeat(64), "2020-11-01T10:00:00Z"],
        ["2".repeat(64), "2020-11-02T10:00:00Z"],
      ] as const) {
        write(at(`.snapshots/${hex}/taken`), `${taken}\n`);
      }
      write(at(".snapshots/20201101T100000Z/taken"), "2020-10-01T10:00:00Z\n");
      const result = snap(["take", "release"], {}, plan);
      expect(result.status, result.output).toBe(0);
      expect(result.stdout).toBe(A);
      expect(about(A)).toMatchObject({ id: A, kind: "release", version: `sha256:${A}` });
      expect(read(at(`.snapshots/${A}/kafka.tar`))).toBe("kafka rows of before");
      expect(result.stderr).toContain(
        "mq was left out of the snapshot before this release: it must stop for its copy. Name it in deploy.snapshotStop in opscrew/environments/staging/plan.yaml to copy it before each release.",
      );
      expect(callAt(`.snapshots/${A}.partial:/snapshot:rw`)).toBeGreaterThan(-1);
      // The newest two release snapshots stay; a snapshot by hand is never pruned.
      expect(snapshots()).toEqual(["2".repeat(64), "20201101T100000Z", A].sort());
    });

    it("stops and copies the ClickHouse and Neo4j services before a release when deploy.snapshotStop is absent, and none when it is set", () => {
      const plan = DeployPlanSchema.parse({
        ...BASE,
        services: [
          ...BASE.services,
          ...withServices([
            { kind: "clickhouse", name: "events" },
            { kind: "neo4j", name: "graph" },
          ]).services,
        ],
      });
      server(plan);
      for (const service of ["events", "graph"]) write(`${work}/running/${service}`, "");
      const result = snap(["take", "release"], {}, plan);
      expect(result.status, result.output).toBe(0);
      expect(read(at(`.snapshots/${A}/events.tar`))).toBe("events rows of before");
      expect(read(at(`.snapshots/${A}/graph.tar`))).toBe("graph rows of before");
      expect(calls().filter((call) => call.includes("compose stop"))).toEqual([
        "docker compose stop -t 120 events",
        "docker compose stop -t 120 graph",
      ]);
      expect(running("events") && running("graph")).toBe(true);
      expect(result.stderr).toContain("kafka was left out of the snapshot before this release");

      const none = withSnapshots(plan, { snapshotStop: [] });
      server(none);
      const left = snap(["take", "release", "--version", `sha256:${"b".repeat(64)}`], {}, none);
      expect(left.status, left.output).toBe(0);
      expect(left.stderr).toContain(
        "events was left out of the snapshot before this release: it must stop for its copy. Name it in deploy.snapshotStop",
      );
      expect(left.stderr).toContain("graph was left out of the snapshot before this release");
    });

    it("starts a stopped service again when a hangup ends the run between its stop and its copy", () => {
      const plan = withSnapshots(BASE, { snapshotStop: ["kafka"] });
      server(plan);
      const result = snap(["take", "release"], { HANGUP: "kafka" }, plan);
      expect(calls()).toContain("docker compose stop -t 120 kafka");
      expect(calls().filter((call) => call.includes("--volumes-from c-kafka"))).toEqual([]);
      expect(running("kafka"), result.output).toBe(true);
      expect(existsSync(at(`.snapshots/${A}`))).toBe(false);
    });

    it("refuses a release snapshot without a running digest", () => {
      server();
      write(at(".env"), "APP_IMAGE=opscrew-local/shop:latest\n");
      const result = snap(["take", "release"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "No version runs here by its image digest (the app's .env, or .running on an extra server), and no --version names one",
      );
    });

    it("takes a scheduled snapshot only in its hours, under the slot's id, with snapshots.schedule.stop, keeping snapshots.schedule.keep", () => {
      const plan = withSnapshots(BASE, {
        snapshots: { schedule: { every: "6h", keep: 2, stop: ["mq"] } },
      });
      server(plan);
      // 2026-11-06T18:00:00Z is a slot of every 6 hours (from the epoch, UTC); 19:00 isn't.
      const slot = Date.UTC(2026, 10, 6, 18) / 1000;
      const outside = snap(["take", "scheduled"], { FAKE_NOW: String(slot + 3600) }, plan);
      expect(outside.status, outside.output).toBe(0);
      expect(outside.output).toBe("");
      expect(snapshots()).toEqual([]);

      for (const [id, kind] of [
        ["20261105T000000Z", "scheduled"],
        ["20261105T060000Z", "scheduled"],
        ["20261104T000000Z", "manual"],
      ] as const) {
        write(at(`.snapshots/${id}/about.json`), `{"id":"${id}","kind":"${kind}"}\n`);
      }
      const result = snap(["take", "scheduled"], { FAKE_NOW: String(slot + 120) }, plan);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toBe("");
      const id = "20261106T180000Z";
      expect(read(at(".snapshots/scheduled.log"))).toContain(`${id}\n`);
      expect(read(at(".snapshots/scheduled.log"))).toContain(
        "kafka was left out of the scheduled snapshot",
      );
      expect(about(id)).toMatchObject({ id, kind: "scheduled" });
      expect(read(at(`.snapshots/${id}/mq.tar`))).toBe("mq rows of before");
      expect(callAt(`.snapshots/${id}.partial:/snapshot:rw`)).toBeGreaterThan(-1);
      expect(snapshots()).toEqual(["20261104T000000Z", "20261105T060000Z", id]);

      // The same slot again, as after a deploy held the lock past its tick: nothing more.
      rmSync(`${work}/docker.log`);
      const again = snap(["take", "scheduled"], { FAKE_NOW: String(slot + 900) }, plan);
      expect(again.status, again.output).toBe(0);
      expect(calls().filter((call) => !call.startsWith("flock"))).toEqual([]);
    });

    it("skips a scheduled snapshot with 'skipped: the app is stopped' when .stopped is present (T7911)", () => {
      const plan = withSnapshots(BASE, {
        snapshots: { schedule: { every: "6h", keep: 2, stop: ["mq"] } },
      });
      server(plan);
      write(at(".stopped"), '{"stoppedAt":"2026-11-06T12:00:00Z","runId":"local-0123456789ab"}\n');
      const slot = Date.UTC(2026, 10, 6, 18) / 1000;
      const result = snap(["take", "scheduled"], { FAKE_NOW: String(slot + 120) }, plan);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toBe("");
      expect(read(at(".snapshots/scheduled.log"))).toBe("skipped: the app is stopped\n");
      expect(snapshots()).toEqual([]);
      expect(calls().filter((call) => !call.startsWith("flock"))).toEqual([]);
    });

    it("says scheduled snapshots are off without snapshots.schedule", () => {
      server();
      const result = snap(["take", "scheduled"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Scheduled snapshots are off");
    });
  });

  describe("restore", () => {
    /** A snapshot by hand of every part (Kafka and RabbitMQ stopped for it), then newer data. */
    const taken = () => {
      server();
      const result = snap(["take", "manual", "--stop", "kafka", "--stop", "mq"]);
      expect(result.status, result.output).toBe(0);
      setData("rows of now");
      rmSync(`${work}/docker.log`);
      return result.stdout;
    };

    it("refuses without its one-time approval, with one for another restore, or past its time", () => {
      const id = taken();
      const cases: [() => void, string][] = [
        [() => {}, "A restore needs its one-time approval on this server (.restore-snapshot)"],
        [() => approve("20250101T000000Z"), "is for another restore, so OpsCrew removed it"],
        [() => approve(id, "db"), "is for another restore"],
        [() => approve(id, undefined, -1), "expired before it started, so nothing was changed"],
        [() => approve(id, undefined, 100_000_000_000), "expired before it started"],
      ];
      for (const [arrange, said] of cases) {
        arrange();
        const result = snap(["restore", id]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(said);
        expect(existsSync(at(RESTORE_APPROVAL_FILE))).toBe(false);
      }
      expect(calls().filter((call) => !call.startsWith("flock"))).toEqual([]);
      for (const part of PARTS) expect(data(part)).toBe(`${part} rows of now`);
    });

    it("refuses a snapshot that is not complete, or without the service --only names", () => {
      const id = taken();
      approve(id, "nope");
      expect(snap(["restore", id, "--only", "nope"]).stderr).toContain("nope is no service");
      rmSync(at(`.snapshots/${id}/db.dump`));
      approve(id);
      const missing = snap(["restore", id]);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain(`The snapshot ${id} is not complete on this server`);
      const other = snap(["take", "manual"]);
      approve(other.stdout, "kafka");
      const without = snap(["restore", other.stdout, "--only", "kafka"]);
      expect(without.status).toBe(1);
      expect(without.stderr).toContain(`The snapshot ${other.stdout} holds no copy of kafka`);
      expect(callAt("compose stop app")).toBe(-1);
    });

    it("refuses on a full disk before the app is held or stopped (#786)", () => {
      const id = taken();
      const before = snapshots();
      approve(id);
      const result = snap(["restore", id], { DISK_TOTAL_KB: "5000000", DISK_FREE_KB: "900000" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `The disk that holds ${appDir()} has too little free space to copy the current data before the restore, so nothing was changed. Free some space and run opscrew restore again.`,
      );
      expect(calls().filter((call) => !call.startsWith("flock"))).toEqual([]);
      expect(snapshots()).toEqual(before);
      for (const part of PARTS) expect(data(part)).toBe(`${part} rows of now`);
    });

    it("counts the room without what an earlier copy left, which it removes (#786)", () => {
      const id = taken();
      approve(id);
      const left = at(".snapshots/20200101T000000Z.taking");
      write(`${left}/db.dump`, "half");
      const result = snap(["restore", id], { FULL_WHILE: left });
      expect(result.status, result.output).toBe(0);
      for (const part of PARTS) expect(data(part)).toBe(`${part} rows of before`);
      expect(existsSync(left)).toBe(false);
    });

    it("starts a service --no-wait names without waiting for its health check, and waits for the others", () => {
      const id = taken();
      approve(id);
      const result = snap(["restore", id, "--no-wait", "mq"]);
      expect(result.status, result.output).toBe(0);
      for (const part of PARTS) expect(data(part)).toBe(`${part} rows of before`);
      // After the copy just before (which waits for both again), the restore's own starts.
      const starts = calls().filter((call) => /compose up -d --no-deps --no-recreate/.test(call));
      expect(starts.slice(-2)).toEqual([
        "docker compose up -d --no-deps --no-recreate --wait kafka",
        "docker compose up -d --no-deps --no-recreate mq",
      ]);
      expect(starts).toContain("docker compose up -d --no-deps --no-recreate --wait mq");
      approve(id);
      expect(snap(["restore", id, "--no-wait", "nope"]).stderr).toContain("nope is no service");
    });

    it("restores every part exactly: requests held, the app stopped, the data copied first", () => {
      const id = taken();
      approve(id);
      const result = snap(["restore", id]);
      expect(result.status, result.output).toBe(0);
      for (const part of PARTS) expect(data(part)).toBe(`${part} rows of before`);
      expect(existsSync(at(RESTORE_APPROVAL_FILE))).toBe(false);
      const saved = snapshots().find((name) => name !== id) ?? "";
      expect(saved).toMatch(ID);
      expect(about(saved)).toMatchObject({ kind: "manual" });
      for (const part of snapshotParts(BASE)) {
        expect(read(at(`.snapshots/${saved}/${part.file}`))).toBe(`${part.name} rows of now`);
      }
      expect(result.stderr).toContain(
        `OpsCrew restored the snapshot ${id}. The data from just before the restore is the snapshot ${saved}.`,
      );
      // The copy from just before, named on stdout for opscrew restore.
      expect(result.stdout).toBe(`saved ${saved}`);
      const order = [
        "flock 7",
        "kamal-proxy pause shop-staging --drain-timeout 30s --max-pause 90s",
        "docker compose stop app worker",
        `.snapshots/${saved}.taking:/snapshot:rw --entrypoint sh db `,
        `.snapshots/${id}:/snapshot:ro --entrypoint sh db `,
        "docker compose start app",
        "kamal-proxy resume shop-staging",
      ].map(callAt);
      expect(order).toEqual([...order].sort((x, y) => x - y));
      expect(order.every((index) => index > -1)).toBe(true);
      // Each kind's restore: Valkey's cache placed and its file removed once loaded, the queue
      // as its append-only base, Dragonfly's queue as its only dump, its cache loaded running.
      expect(
        calls().find((call) => call.includes("c-cache:rw") && call.includes("dump.rdb")),
      ).toContain("cat > /data/dump.rdb");
      expect(callAt("rm -f /data/dump.rdb")).toBeGreaterThan(
        callAt("docker compose up -d --no-deps --no-recreate --wait cache"),
      );
      expect(callAt("appendonly.aof.1.base.rdb seq 1 type b")).toBeGreaterThan(
        callAt("docker compose stop -t 120 queue"),
      );
      expect(callAt("rm -f /data/dump* && cat > /data/dump.rdb")).toBeGreaterThan(
        callAt("docker compose stop -t 120 dfq"),
      );
      expect(callAt("DFLY LOAD opscrew-snapshot.rdb")).toBeGreaterThan(-1);
      expect(callAt("docker compose stop -t 120 dfc")).toBe(-1);
      expect(running("app")).toBe(true);
      expect(running("worker")).toBe(true);
      expect(existsSync(`${work}/paused`)).toBe(false);
      expect(result.output).not.toContain("row-value-from-the-database");
    });

    it("restores only the service --only names, copying only it first", () => {
      const id = taken();
      approve(id, "db");
      const result = snap(["restore", id, "--only", "db"]);
      expect(result.status, result.output).toBe(0);
      expect(data("db")).toBe("db rows of before");
      expect(data("cache")).toBe("cache rows of now");
      const saved = snapshots().find((name) => name !== id) ?? "";
      expect(readdirSync(at(`.snapshots/${saved}`)).sort()).toEqual([
        "about.json",
        "db.dump",
        "taken",
      ]);
    });

    it("puts the copy taken just before back when a restore fails, and starts the app", () => {
      const id = taken();
      approve(id);
      const result = snap(["restore", id], { RESTORE_FAIL: "kafka rows of before" });
      expect(result.status).toBe(1);
      for (const part of PARTS) expect(data(part)).toBe(`${part} rows of now`);
      const saved = snapshots().find((name) => name !== id) ?? "";
      expect(result.stderr).toContain(
        `Restoring the snapshot ${id} failed, so OpsCrew put the data back as it was before the restore (the snapshot ${saved}), and the app starts again: nothing changed. The output of the copies and restores stays on the server in ${appDir()}/.snapshots/snapshot.log`,
      );
      expect(result.output).not.toContain("row-value-from-the-database");
      expect(read(at(".snapshots/snapshot.log"))).toContain("row-value-from-the-database");
      expect(running("app")).toBe(true);
      expect(existsSync(`${work}/paused`)).toBe(false);
    });

    it("empties a SQLite volume that was empty just before when it puts the data back, and starts the app (#571)", () => {
      const id = taken();
      write(`${work}/data/sqlite`, "");
      approve(id);
      const result = snap(["restore", id], { RESTORE_FAIL: "sqlite rows of before" });
      expect(result.status, result.output).toBe(1);
      expect(result.stderr).toContain("so OpsCrew put the data back as it was before the restore");
      for (const part of PARTS) {
        expect(data(part)).toBe(part === "sqlite" ? "" : `${part} rows of now`);
      }
      expect(running("app")).toBe(true);
    });

    it("empties no SQLite volume for a snapshot the user chose, only for a put-back from another machine's failure (#571)", () => {
      server();
      write(`${work}/data/sqlite`, "");
      const empty = snap(["take", "manual"]).stdout;
      write(`${work}/data/sqlite`, "sqlite rows of now");
      approve(empty);
      const chosen = snap(["restore", empty]);
      expect(chosen.status, chosen.output).toBe(0);
      expect(data("sqlite")).toBe("sqlite rows of now");

      approve(empty);
      const back = snap(["restore", empty], { SNAPSHOT_PUT_BACK: "1" });
      expect(back.status, back.output).toBe(0);
      expect(data("sqlite")).toBe("");

      // One left out of the copy, though it held data, is never emptied.
      write(`${work}/data/sqlite`, "sqlite rows of now");
      const without = snap(["take", "manual", "--skip", "sqlite"]).stdout;
      approve(without);
      const left = snap(["restore", without], { SNAPSHOT_PUT_BACK: "1" });
      expect(left.status, left.output).toBe(0);
      expect(data("sqlite")).toBe("sqlite rows of now");
    });

    it("leaves an app closed for maintenance closed, restored or not (107)", () => {
      const id = taken();
      writeFileSync(at(".maintenance"), "{}\n");
      // As `opscrew maintenance on` left it: the web, workers and cron stopped, the data running.
      for (const service of ["app", "worker"])
        rmSync(`${work}/running/${service}`, { force: true });
      approve(id);
      const failed = snap(["restore", id], { RESTORE_FAIL: "kafka rows of before" });
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain(
        ", and the app stays closed for maintenance: nothing changed.",
      );
      approve(id);
      const restored = snap(["restore", id]);
      expect(restored.status, restored.output).toBe(0);
      for (const part of PARTS) expect(data(part)).toBe(`${part} rows of before`);
      expect(callAt("docker compose start app")).toBe(-1);
      expect(callAt("kamal-proxy pause")).toBe(-1);
      expect(callAt("kamal-proxy resume")).toBe(-1);
      expect(running("app")).toBe(false);
      expect(running("worker")).toBe(false);
      expect(existsSync(at(".maintenance"))).toBe(true);
    });

    it("ends an unfinished restore's hold and leaves an app closed for maintenance closed (107)", () => {
      server();
      writeFileSync(at(".maintenance"), "{}\n");
      for (const service of ["app", "worker"])
        rmSync(`${work}/running/${service}`, { force: true });
      const names = "restore\ndata:db=20261107T120000Z\n";
      write(at(".snapshots/.held"), names);
      const held = snap(["hold"]);
      expect(held.status, held.output).toBe(0);
      expect(read(at(".snapshots/.held"))).toBe(names);
      const resumed = snap(["resume"]);
      expect(resumed.status, resumed.output).toBe(0);
      expect(existsSync(at(".snapshots/.held"))).toBe(false);
      expect(callAt("docker compose start app")).toBe(-1);
      expect(callAt("kamal-proxy resume")).toBe(-1);
      expect(running("app")).toBe(false);
      expect(running("worker")).toBe(false);
      expect(existsSync(at(".maintenance"))).toBe(true);
    });

    it("starts no app on data it could not put back", () => {
      const id = taken();
      approve(id);
      const result = snap(["restore", id], { RESTORE_FAIL: "db rows" });
      expect(result.status).toBe(RESTORE_STUCK);
      const saved = snapshots().find((name) => name !== id) ?? "";
      expect(result.stderr).toContain(
        `Restoring the snapshot ${id} failed, and putting the data back as it was before the restore failed too, so it may be partly changed, and the app was not started. The copy from just before the restore stays in ${appDir()}/.snapshots/${saved}: restore it with opscrew restore ${saved} once the cause is fixed.`,
      );
      expect(callAt("docker compose start app")).toBe(-1);
      expect(running("app")).toBe(false);
      expect(existsSync(`${work}/paused`)).toBe(false);
    });

    it("changes nothing when the copy just before ends with 3: no database goes with nothing to load (#571)", () => {
      const id = taken();
      approve(id);
      const result = snap(["restore", id], { DUMP_FAIL: "db", DUMP_CODE: "3" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "OpsCrew could not copy the current data before the restore, so nothing was changed.",
      );
      for (const part of PARTS) expect(data(part)).toBe(`${part} rows of now`);
      expect(snapshots()).toEqual([id]);
      expect(running("app")).toBe(true);
    });

    it("touches no part whose copy is missing or empty, and says so in the log (#571)", () => {
      const id = taken();
      const files = snapshotParts(BASE);
      expect(files.map((part) => part.name).sort()).toEqual([...PARTS].sort());
      for (const { name, file } of files) {
        for (const without of ["empty", "missing"]) {
          const path = at(`.snapshots/${id}/${file}`);
          const copy = read(path) ?? "";
          if (without === "empty") writeFileSync(path, "");
          else rmSync(path);
          rmSync(`${work}/docker.log`, { force: true });
          const result = runSh(
            [
              `cd "$OPSCREW_APPS_DIR"/${APP}`,
              SNAPSHOT_FUNCTIONS,
              `rc=0; snapshot_restore ${id} ${name} || rc=$?`,
              'echo "rc=$rc"',
            ],
            [],
            { WORK: work, OPSCREW_APPS_DIR: appsDir() },
          );
          expect(result.stdout, `${name} ${without}`).toBe("rc=1");
          expect(calls(), `${name} ${without}`).toEqual([]);
          expect(data(name)).toBe(`${name} rows of now`);
          expect(read(at(".snapshots/snapshot.log"))).toContain(
            `OpsCrew: the snapshot ${id} has no usable copy of ${name} (its file is missing or empty), so its data was not touched.`,
          );
          write(path, copy);
        }
      }
    });

    it("holds the app and resumes it, with no approval, and a restore while held never starts it", () => {
      const id = taken();
      const held = snap(["hold"]);
      expect(held.status, held.output).toBe(0);
      expect(existsSync(`${work}/paused`)).toBe(true);
      expect(existsSync(at(".snapshots/.held"))).toBe(true);
      expect(running("app")).toBe(false);
      expect(running("worker")).toBe(false);
      expect(calls()).toContain("docker compose stop app worker");

      approve(id);
      const restored = snap(["restore", id]);
      expect(restored.status, restored.output).toBe(0);
      // Held: the requests wait and the app stays stopped until resume.
      expect(callAt("docker compose start")).toBe(-1);
      expect(callAt("kamal-proxy resume")).toBe(-1);
      expect(existsSync(`${work}/paused`)).toBe(true);
      expect(running("app")).toBe(false);

      const resumed = snap(["resume"]);
      expect(resumed.status, resumed.output).toBe(0);
      // The workers that ran before the hold start again with the web.
      expect(calls()).toContain("docker compose start app worker");
      expect(running("app")).toBe(true);
      expect(running("worker")).toBe(true);
      expect(existsSync(`${work}/paused`)).toBe(false);
      expect(existsSync(at(".snapshots/.held"))).toBe(false);
      expect(snap(["hold", "now"]).stderr).toContain("Usage:");
    });

    it("restores and starts the app again when the connection is lost right after it stopped", () => {
      const id = taken();
      approve(id);
      expect(snapLost(["restore", id])).toBe(0);
      expect(data("db")).toBe("db rows of before");
      expect(running("app")).toBe(true);
      expect(running("worker")).toBe(true);
      expect(existsSync(`${work}/paused`)).toBe(false);
    });

    it("puts the data back and starts the app when the restore fails after a lost connection", () => {
      const id = taken();
      approve(id);
      expect(snapLost(["restore", id], { RESTORE_FAIL: "rows of before" })).toBe(1);
      expect(data("db")).toBe("db rows of now");
      expect(running("app")).toBe(true);
    });

    it("keeps the exit code of a restore that got stuck after a lost connection", () => {
      const id = taken();
      approve(id);
      expect(snapLost(["restore", id], { RESTORE_FAIL: "rows of" })).toBe(RESTORE_STUCK);
      expect(running("app")).toBe(false);
    });

    it("holds and resumes the app to the end when the connection is lost", () => {
      server();
      expect(snapLost(["hold"])).toBe(0);
      expect(running("app")).toBe(false);
      expect(existsSync(at(".snapshots/.held"))).toBe(true);
      expect(snapLost(["resume"], {}, true)).toBe(0);
      expect(running("app")).toBe(true);
      expect(running("worker")).toBe(true);
      expect(existsSync(`${work}/paused`)).toBe(false);
      expect(existsSync(at(".snapshots/.held"))).toBe(false);
    });

    it("holds and resumes the app for its extra servers' data when the connection is lost", () => {
      server();
      const lost = (...args: string[]) =>
        runShLost(appHoldCommands(BASE), args, {
          WORK: work,
          OPSCREW_APPS_DIR: appsDir(),
          OPSCREW_EDGE_DIR: `${work}/srv/edge`,
          LOST: "1",
        });
      expect(lost("hold", "1.1")).toBe(0);
      expect(running("app")).toBe(false);
      expect(running("worker")).toBe(false);
      expect(read(at(".others.held"))).toBe("1.1\n");
      expect(lost("resume")).toBe(0);
      expect(running("app")).toBe(true);
      expect(running("worker")).toBe(true);
      expect(existsSync(`${work}/paused`)).toBe(false);
      expect(existsSync(at(".others.held"))).toBe(false);
    });

    it("keeps what an unfinished restore's hold says when it holds again", () => {
      const names = "restore\ndata:db=20261107T120000Z\n";
      server();
      write(at(".snapshots/.held"), names);
      const held = snap(["hold"]);
      expect(held.status, held.output).toBe(0);
      expect(read(at(".snapshots/.held"))).toBe(names);
      expect(running("app")).toBe(false);
      expect(snap(["resume"]).status).toBe(0);
      expect(existsSync(at(".snapshots/.held"))).toBe(false);
    });

    it.each([
      ["names no service", ""],
      ["names what is unfinished", "restore\ngame\ndata:db=20261107T120000Z\n"],
    ])(
      "refuses a deploy, a rollback dispatch and the rollback step while a restore's hold %s, and runs them once resumed",
      (_what, text) => {
        server();
        expect(snap(["hold"]).status).toBe(0);
        write(at(".snapshots/.held"), text);
        rmSync(`${work}/docker.log`);
        const env = {
          WORK: work,
          OPSCREW_APPS_DIR: appsDir(),
          OPSCREW_EDGE_DIR: `${work}/srv/edge`,
        };
        const next = image("b".repeat(64));
        const start = switchCommands(BASE, []);
        for (const mode of ["deploy", "rollback"]) {
          const refused = runSh(start, [next, mode], env);
          expect(refused.status).toBe(1);
          expect(refused.output).toContain(
            "OpsCrew changed nothing on the server: a restore holds the app (.snapshots/.held in its folder)",
          );
        }
        const back = runSh(rollbackCommands(BASE), [next], env);
        expect(back.status, back.output).toBe(0);
        expect(back.stdout.trim()).toBe(
          `held ${text.split("\n").join(" ")}`.replace(/ +/g, " ").trim(),
        );
        // The workflow's own hold of the app, for its other servers' data, neither.
        for (const step of [["hold", "1.1"], ["stop"], ["resume"]]) {
          const others = runSh(appHoldCommands(BASE), step, env);
          expect(others.status).toBe(1);
          expect(others.output).toContain("a restore holds the app");
        }
        expect(runSh(appHoldCommands(BASE), ["held", "1.1"], env).stdout).toBe("none");
        // Nothing ran but the locks and the start script's registry logout.
        expect(calls().filter((call) => !/^flock |^docker logout /.test(call))).toEqual([]);
        expect(read(at(".env"))).toBe(`APP_IMAGE=${image(A)}\n`);

        expect(snap(["resume"]).status).toBe(0);
        const resumed = runSh(start, [next, "deploy"], env);
        expect(resumed.output).not.toContain("a restore holds the app");
        expect(callAt("docker compose pull")).toBeGreaterThan(-1);
        expect(runSh(rollbackCommands(BASE), [next], env).stdout).not.toBe("held");
      },
    );

    it("lets no request through and starts no app while held, when a restore fails and its data goes back", () => {
      const id = taken();
      expect(snap(["hold"]).status).toBe(0);
      approve(id);
      const result = snap(["restore", id], { RESTORE_FAIL: "kafka rows of before" });
      expect(result.status).toBe(1);
      for (const part of PARTS) expect(data(part)).toBe(`${part} rows of now`);
      expect(result.stderr).toContain(
        ", and the app stays stopped while opscrew restore holds it: nothing changed.",
      );
      expect(callAt("docker compose start")).toBe(-1);
      expect(callAt("kamal-proxy resume")).toBe(-1);
      expect(existsSync(`${work}/paused`)).toBe(true);
      expect(running("app")).toBe(false);
    });

    it("holds and resumes the app on its server when only extra servers hold data (D13)", () => {
      const plan = extraOnly();
      write(`${appDir(plan)}/snapshot.sh`, `${snapshotScript(plan).join("\n")}\n`);
      for (const service of ["app"]) write(`${work}/running/${service}`, "");
      const held = snap(["hold"], {}, plan);
      expect(held.status, held.output).toBe(0);
      expect(existsSync(`${work}/paused`)).toBe(true);
      expect(running("app")).toBe(false);
      expect(calls()[0]).toBe("flock 7");
      const resumed = snap(["resume"], {}, plan);
      expect(resumed.status, resumed.output).toBe(0);
      expect(running("app")).toBe(true);
      expect(existsSync(`${work}/paused`)).toBe(false);
      for (const other of [["take", "manual"], ["list"], ["hold", "now"]]) {
        const refused = snap(other, {}, plan);
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain("Usage: sh snapshot.sh hold | resume");
      }
    });

    it("changes nothing when the data can't be copied first", () => {
      const id = taken();
      approve(id);
      const result = snap(["restore", id], { DUMP_FAIL: "queue" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "OpsCrew could not copy the current data before the restore, so nothing was changed.",
      );
      for (const part of PARTS) expect(data(part)).toBe(`${part} rows of now`);
      expect(callAt(`.snapshots/${id}:/snapshot:ro`)).toBe(-1);
      expect(running("app")).toBe(true);
    });
  });

  describe("list, delete and offsite", () => {
    it("lists each snapshot's about.json, deletes one by id, and refuses anything else", () => {
      server();
      const first = snap(["take", "manual"]).stdout;
      write(at(".snapshots/20251231T000000Z/about.json"), '{"id":"20251231T000000Z"}\n');
      // Snapshots being taken are not listed.
      write(at(".snapshots/20251230T000000Z.partial/about.json"), '{"id":"partial"}\n');
      write(at(".snapshots/20251230T000000Z.taking/about.json"), '{"id":"taking"}\n');
      rmSync(`${work}/docker.log`);
      const list = snap(["list"]);
      expect(list.status).toBe(0);
      expect(list.stdout.split("\n").map((line) => JSON.parse(line).id)).toEqual([
        "20251231T000000Z",
        first,
      ]);
      expect(calls()).toEqual([]);

      expect(snap(["delete", "20251231T000000Z"]).status).toBe(0);
      rmSync(at(".snapshots/20251230T000000Z.partial"), { recursive: true });
      rmSync(at(".snapshots/20251230T000000Z.taking"), { recursive: true });
      expect(snapshots()).toEqual([first]);
      const missing = snap(["delete", "20251231T000000Z"]);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain(
        "There is no snapshot 20251231T000000Z on the app's server.",
      );
      for (const id of ["..", "../shop", ""]) {
        const result = snap(["delete", id]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("A snapshot's id has only letters and digits.");
      }
      expect(snapshots()).toEqual([first]);
      // Without the off-server copy there is nothing to copy.
      rmSync(`${work}/docker.log`, { force: true });
      expect(snap(["offsite", first]).status).toBe(0);
      expect(calls()).toEqual([]);
      expect(snap(["nothing"]).stderr).toContain("Usage: sh snapshot.sh take");
    });
  });

  describe("offsite", () => {
    const r2 = withSnapshots(BASE, {
      snapshots: { offsite: { provider: "r2", bucket: "shop-staging-backups" } },
    });
    const spaces = withSnapshots(BASE, {
      snapshots: {
        offsite: { provider: "digitalocean", bucket: "shop-staging-backups", region: "fra1" },
      },
    });
    const hetzner = withSnapshots(BASE, {
      snapshots: {
        offsite: { provider: "hetzner", bucket: "shop-staging-backups", region: "fsn1", days: 30 },
      },
    });
    /** The bucket's made-up key and recipient, which only the env file holds. */
    let secrets: string[] = [];

    const ownBucket = withSnapshots(BASE, {
      snapshots: {
        offsite: {
          provider: "s3",
          endpoint: "https://s3.eu-central-1.wasabisys.com",
          bucket: "shop-backups",
          region: "eu-central-1",
          days: 14,
        },
      },
    });
    const HOST_KEY =
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
    const machine = withSnapshots(BASE, {
      snapshots: {
        offsite: {
          provider: "sftp",
          host: "backup.example.com",
          user: "shop-backups",
          path: "/backups",
          hostKey: HOST_KEY,
        },
      },
    });
    /**
     * `plan`'s server with {@link OFFSITE_ENV_FILE} (mode 600) holding a made-up login: a bucket's
     * key, or an SFTP machine's private key on one line.
     */
    function offsiteServer(plan: DeployPlan): void {
      server(plan);
      const sftp = plan.snapshots?.offsite?.provider === "sftp";
      const pem = fakeSecret("private-key-pem", "offsite");
      secrets = sftp
        ? [pem.split("\n")[1] ?? ""]
        : [
            fakeSecret("aws-access-key-id", "offsite"),
            fakeSecret("aws-secret-access-key", "offsite"),
          ];
      const login = sftp
        ? [`OPSCREW_OFFSITE_SSH_KEY=${pem.split("\n").join("\\n")}`]
        : [
            `OPSCREW_OFFSITE_ENDPOINT=https://${randomBytes(16).toString("hex")}.r2.cloudflarestorage.com`,
            `OPSCREW_OFFSITE_ACCESS_KEY_ID=${secrets[0]}`,
            `OPSCREW_OFFSITE_SECRET_ACCESS_KEY=${secrets[1]}`,
          ];
      const lines = [...login, `OPSCREW_OFFSITE_RECIPIENT=${generateAgeIdentity().recipient}`];
      write(at(OFFSITE_ENV_FILE), `${lines.join("\n")}\n`);
      if (!windows) chmodSync(at(OFFSITE_ENV_FILE), 0o600);
    }
    const uploads = () => (read(`${work}/uploads.log`) ?? "").split("\n").filter(Boolean);
    const uploaded = (path: string) => read(`${work}/bucket/${path}`);
    const script = () => read(`${work}/upload.sh`) ?? "";
    /** Whether fd 7, the start lock, was open in each upload's one-off. */
    const lockDuringUploads = () =>
      (read(`${work}/upload-lock.log`) ?? "").split("\n").filter(Boolean);
    const uploadCalls = () => calls().filter((call) => call.includes("--env-file"));
    const files = (id: string) =>
      (about(id).services as { file?: string }[]).flatMap((s) => (s.file ? [s.file] : []));
    const expectNoSecret = (...texts: string[]) => {
      for (const text of [...texts, calls().join("\n")]) {
        for (const secret of secrets) expect(text).not.toContain(secret);
      }
    };
    /** A complete snapshot `id` of `kind`, taken at `taken`, holding the database's dump. */
    const stored = (id: string, kind: string, taken: string) => {
      write(at(`.snapshots/${id}/db.dump`), `db of ${id}`);
      write(at(`.snapshots/${id}/taken`), `${taken}\n`);
      const services = [{ name: "db", kind: "postgres", file: "db.dump", size: 1 }];
      write(
        at(`.snapshots/${id}/about.json`),
        `${JSON.stringify({ id, kind, taken, version: `sha256:${A}`, services })}\n`,
      );
    };
    /** A complete snapshot `id` whose every part was left out. */
    const emptySnapshot = (id: string) => {
      write(at(`.snapshots/${id}/taken`), `${iso(new Date())}\n`);
      const services = [{ name: "db", kind: "postgres", skipped: true }];
      write(
        at(`.snapshots/${id}/about.json`),
        `${JSON.stringify({ id, kind: "manual", services })}\n`,
      );
    };
    const iso = (date: Date) => `${date.toISOString().slice(0, 19)}Z`;

    it("streams each file through the checked age into rclone, about.json last, then marks it", () => {
      offsiteServer(r2);
      const id = "20261106T120000Z";
      stored(id, "manual", iso(new Date()));
      const result = snap(["offsite", id]);
      expect(result.status, result.output).toBe(0);
      expect(uploads()).toEqual([...files(id), "about.json"].map((file) => `${id}/${file}.age`));
      for (const file of [...files(id), "about.json"]) {
        expect(uploaded(`${id}/${file}.age`)).toBe(`age:\n${read(at(`.snapshots/${id}/${file}`))}`);
      }
      expect(existsSync(at(`.snapshots/${id}/offsite.done`))).toBe(true);
      if (!windows) expect(mode(at(`.snapshots/${id}/offsite.done`))).toBe("600");
      // The key reaches the one-off only through its env file, the snapshot read-only, and the
      // region is the plan's.
      const [call] = calls();
      expect(call).toContain(`docker run --rm --env-file ${OFFSITE_ENV_FILE} `);
      expect(call).toContain("-e RCLONE_CONFIG_OFFSITE_PROVIDER=Cloudflare");
      expect(call).toContain("-e RCLONE_CONFIG_OFFSITE_REGION=auto");
      expect(call).toContain(`${appDir()}/.snapshots/${id}:/snapshot:ro`);
      expect(call).toContain(`${appDir()}/.offsite:/tools`);
      expect(call).toContain(IMAGES.rclone.ref);
      expect(calls()).toHaveLength(1);
      expectNoSecret(result.output);
      // The pinned age's archive, fetched through rclone, checked and unpacked before each use.
      const text = script();
      for (const line of ageFunctions("amd64")) expect(text).toContain(line);
      expect(text).toContain(`rclone copyurl '${toolDownloadUrl("age", "amd64")}'`);
      expect(text).toContain(`echo '${TOOLS.age.sha256.amd64}  /tools/age.tar.gz'`);
      expect(text).toContain("age_ready || exit 1");
      // The id's about.json goes before any file: a copy that fails part-way never looks complete.
      expect(text).toContain(
        `unmark() { rclone deletefile 'offsite:shop-staging-backups/backups/'"$to/about.json.age" || [ "$?" -eq 4 ]; }`,
      );
      expect(text).toContain(
        `put() { /tmp/age/age/age -r "$OPSCREW_OFFSITE_RECIPIENT" < /snapshot/"$1" | rclone rcat 'offsite:shop-staging-backups/backups/'"$to/$1.age"; }`,
      );
      const removed = text.indexOf("late unmark || exit 1");
      const loop = text.indexOf('for f in "$@" about.json; do late put "$f" || exit 1; done');
      expect(removed).toBeGreaterThan(-1);
      expect(removed).toBeLessThan(loop);
      expect(text).toContain("set -o pipefail");
      // R2 expires the copies itself.
      expect(text).not.toContain("rclone delete ");
    });

    it("leaves no about.json.age when a copy of an id copied before fails part-way", () => {
      offsiteServer(r2);
      const id = "20261106T120000Z";
      stored(id, "manual", iso(new Date()));
      expect(snap(["offsite", id]).status).toBe(0);
      expect(uploaded(`${id}/about.json.age`)).toBeDefined();
      const failed = snap(["offsite", id], { UPLOAD_FAIL: "1" });
      expect(failed.status).toBe(1);
      expect(uploaded(`${id}/about.json.age`)).toBeUndefined();
      expect(existsSync(at(`.snapshots/${id}/offsite.done`))).toBe(false);
    });

    it("copies a snapshot by hand off the server once the start lock is free, and a failed copy only warns", () => {
      offsiteServer(r2);
      const taken = snap(["take", "manual"]);
      expect(taken.status, taken.output).toBe(0);
      expect(taken.stdout).toMatch(ID);
      expect(uploads().at(-1)).toBe(`${taken.stdout}/about.json.age`);
      expect(existsSync(at(`.snapshots/${taken.stdout}/offsite.done`))).toBe(true);
      // The upload's one-off ran after the take, without the start lock.
      expect(lockDuringUploads()).toEqual(["free"]);
      expect(calls().indexOf(uploadCalls()[0] ?? "")).toBeGreaterThan(callAt("flock 7"));

      const failed = snap(["take", "manual"], { UPLOAD_FAIL: "1" });
      expect(failed.status, failed.output).toBe(0);
      expect(failed.stdout).toMatch(ID);
      expect(failed.stderr).toContain(
        `Copying the snapshot ${failed.stdout} off the server failed, so the bucket has no complete copy of it yet; the snapshot itself stays on the app's server, and the next snapshot tries again. The upload's output is in ${appDir()}/.snapshots/offsite.log; its last error: ${RCLONE_FAILED}`,
      );
      expect(existsSync(at(`.snapshots/${failed.stdout}/offsite.done`))).toBe(false);
      // The rest of the output went to the log alone.
      expect(failed.stderr).not.toContain("upload failed with");
      expect(read(at(".snapshots/offsite.log"))).toContain("upload failed with");
      expect(read(at(".snapshots/offsite.log"))).toContain(RCLONE_ERROR);
      expectNoSecret(taken.output, failed.output);
    });

    it("sends again what a node that does not know the new bucket yet refused, for up to 15 minutes, and stops at once on any other error", () => {
      offsiteServer(hetzner);
      const id = "20261106T120000Z";
      stored(id, "manual", iso(new Date()));
      expect(snap(["offsite", id]).status).toBe(0);
      // The one-off's own script, with age, rclone and sleep made up: deletefile fails as many
      // times as $WORK/unmark says, then finds nothing (exit 4); rcat fails as many times as
      // $WORK/fails says; each failure prints $ERR, as rclone prints its errors.
      const upload = script()
        .trim()
        .replace("age_ready || exit 1", "true")
        .replaceAll('/tmp/age/age/age -r "$OPSCREW_OFFSITE_RECIPIENT"', "cat")
        .replaceAll("/snapshot/", `${at(`.snapshots/${id}`)}/`)
        .replaceAll("/tmp/rclone.log", `${work}/rclone.log`);
      const stubs = [
        'fail() { n="$(cat "$WORK/$1")"; [ "$n" -gt 0 ] || return 1; echo "$((n - 1))" > "$WORK/$1"; echo "$ERR" >&2; }',
        'rclone() { case "$1" in',
        '  deletefile) if fail unmark; then return 1; fi; echo "$2: object not found" >&2; return 4 ;;',
        '  rcat) cat > /dev/null; if fail fails; then return 1; fi; echo "$2" >> "$WORK/sent" ;;',
        "esac; }",
        'sleep() { echo "$1" >> "$WORK/slept"; }',
      ];
      const lines = (file: string) => (read(`${work}/${file}`) ?? "").split("\n").filter(Boolean);
      const send = (o: { unmark?: number; fails?: number; error: string }) => {
        write(`${work}/unmark`, `${o.unmark ?? 0}\n`);
        write(`${work}/fails`, `${o.fails ?? 0}\n`);
        rmSync(`${work}/sent`, { force: true });
        rmSync(`${work}/slept`, { force: true });
        // The rclone image's busybox `sh` has `pipefail`; Debian's `dash` doesn't, so bash stands in.
        const run = runSh(
          [...stubs, upload],
          [id, "db.dump"],
          { WORK: work, ERR: o.error },
          "bash",
        );
        return { ...run, sent: lines("sent"), slept: lines("slept") };
      };
      const all = ["db.dump", "about.json"].map(
        (f) => `offsite:shop-staging-backups/backups/${id}/${f}.age`,
      );
      // As Hetzner's nodes answered in the live run, and rclone's read of an upload back.
      const missing = RCLONE_FAILED.replace("403", "404").replace(
        "AccessDenied: Access Denied",
        "NoSuchBucket: UnknownError",
      );
      const unread =
        "2026/11/07 18:08:50 NOTICE: Failed to rcat with 2 errors: last error was: object not found";

      const twice = send({ unmark: 1, fails: 2, error: missing });
      expect(twice.status, twice.output).toBe(0);
      expect(twice.sent).toEqual(all);
      expect(twice.slept).toEqual(["60", "60", "60"]);
      // rclone's words still reach the upload's log.
      expect(twice.output).toContain(missing);
      const readBack = send({ fails: 1, error: unread });
      expect(readBack.status, readBack.output).toBe(0);
      expect(readBack.sent).toEqual(all);
      expect(readBack.slept).toEqual(["60"]);
      const gone = send({ fails: 99, error: missing });
      expect(gone.status).toBe(1);
      expect(gone.slept).toHaveLength(15);
      expect(gone.sent).toEqual([]);
      const refused = send({ fails: 1, error: RCLONE_FAILED });
      expect(refused.status).toBe(1);
      expect(refused.slept).toEqual([]);
      expect(refused.sent).toEqual([]);
    });

    it("stops the copies not made yet at the first that fails, which the next snapshot tries again", () => {
      offsiteServer(hetzner);
      stored("20261101T000000Z", "manual", iso(new Date(Date.now() - 86_400_000)));
      const taken = snap(["take", "manual"], { UPLOAD_FAIL: "1" });
      expect(taken.status, taken.output).toBe(0);
      expect(uploadCalls()).toHaveLength(1);
      expect(uploadCalls()[0]).toContain(`/.snapshots/${taken.stdout}:/snapshot:ro`);
      expect(existsSync(at(".snapshots/20261101T000000Z/offsite.done"))).toBe(false);
    });

    it("tries the copies not made yet again at each snapshot, newest first, within the retention", () => {
      offsiteServer(hetzner);
      const now = Date.now();
      // Not copied yet: one by hand and one scheduled, within the 30 days.
      stored("20261101T000000Z", "manual", iso(new Date(now - 5 * 86_400_000)));
      stored("20261102T000000Z", "scheduled", iso(new Date(now - 4 * 86_400_000)));
      // Copied already, older than the retention, before a release, or holding no file.
      stored("20261103T000000Z", "manual", iso(new Date(now - 3 * 86_400_000)));
      write(at(".snapshots/20261103T000000Z/offsite.done"), "");
      stored("20250101T000000Z", "manual", iso(new Date(now - 60 * 86_400_000)));
      stored(A, "release", iso(new Date(now - 86_400_000)));
      emptySnapshot("20261104T000000Z");
      const taken = snap(["take", "manual"]);
      expect(taken.status, taken.output).toBe(0);
      expect(
        uploads()
          .filter((path) => path.endsWith("/about.json.age"))
          .map((path) => path.split("/")[0]),
      ).toEqual([taken.stdout, "20261102T000000Z", "20261101T000000Z"]);
      for (const id of [taken.stdout, "20261101T000000Z", "20261102T000000Z"]) {
        expect(existsSync(at(`.snapshots/${id}/offsite.done`))).toBe(true);
      }
      for (const id of ["20250101T000000Z", A, "20261104T000000Z"]) {
        expect(existsSync(at(`.snapshots/${id}/offsite.done`))).toBe(false);
      }
      expect(lockDuringUploads().every((state) => state === "free")).toBe(true);
    });

    it("never copies a snapshot before a release, neither in the deploy nor by take release", () => {
      offsiteServer(r2);
      stored("20261101T000000Z", "manual", iso(new Date()));
      const release = snap(["take", "release"]);
      expect(release.status, release.output).toBe(0);
      expect(release.stdout).toBe(A);
      expect(uploadCalls()).toEqual([]);
      const deploy = runSh(
        [`cd "$OPSCREW_APPS_DIR"/${APP}`, SNAPSHOT_FUNCTIONS, "snapshot_cmd_take release"],
        [],
        { WORK: work, OPSCREW_APPS_DIR: appsDir() },
      );
      expect(deploy.status, deploy.output).toBe(0);
      expect(uploadCalls()).toEqual([]);
    });

    it("copies nothing without the env file, a complete snapshot, or a file in it", () => {
      offsiteServer(r2);
      const id = "20261106T120000Z";
      stored(id, "manual", iso(new Date()));
      rmSync(at(OFFSITE_ENV_FILE));
      const missing = snap(["offsite", id]);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain(
        `The off-server copy is on, but the app's server has no offsite.env with its bucket's key yet, so the snapshot ${id} was not copied off the server. Run opscrew provision, then deploy again.`,
      );
      offsiteServer(r2);
      const incomplete = snap(["offsite", "20251231T000000Z"]);
      expect(incomplete.status).toBe(1);
      expect(incomplete.stderr).toContain(
        "The snapshot 20251231T000000Z is not complete on the app's server, so it was not copied off the server.",
      );
      emptySnapshot("20261104T000000Z");
      const empty = snap(["offsite", "20261104T000000Z"]);
      expect(empty.status, empty.output).toBe(0);
      expect(empty.stderr).toContain(
        "The snapshot 20261104T000000Z holds no copy of any service on the app's server, so there is nothing to copy off the server.",
      );
      expect(uploadCalls()).toEqual([]);
      expect(snap(["offsite", "../x"]).stderr).toContain(
        "A snapshot's id has only letters and digits.",
      );
    });

    it("deletes the copies older than the retention itself on Spaces, whose bucket expires none", () => {
      offsiteServer(spaces);
      const result = snap(["take", "manual"]);
      expect(result.status, result.output).toBe(0);
      expect(script()).toContain(
        "rclone delete --min-age 90d 'offsite:shop-staging-backups/backups' || exit 4",
      );
      expect(uploadCalls()[0]).toContain("-e RCLONE_CONFIG_OFFSITE_PROVIDER=DigitalOcean");
      expect(uploadCalls()[0]).toContain("-e RCLONE_CONFIG_OFFSITE_REGION=fra1");
      const kept = snap(["offsite", result.stdout], { DELETE_FAIL: "1" });
      expect(kept.status, kept.output).toBe(0);
      expect(kept.stderr).toContain(
        `OpsCrew copied the snapshot ${result.stdout} off the server, but could not delete the copies there older than 90 days. The upload's output is in ${appDir()}/.snapshots/offsite.log.`,
      );
      expect(existsSync(at(`.snapshots/${result.stdout}/offsite.done`))).toBe(true);
    });

    it("reaches the user's own S3-compatible bucket as rclone's Other provider, and deletes its old copies itself", () => {
      offsiteServer(ownBucket);
      const result = snap(["take", "manual"]);
      expect(result.status, result.output).toBe(0);
      const [call] = uploadCalls();
      expect(call).toContain("-e RCLONE_CONFIG_OFFSITE_TYPE=s3");
      expect(call).toContain("-e RCLONE_CONFIG_OFFSITE_PROVIDER=Other");
      expect(call).toContain("-e RCLONE_CONFIG_OFFSITE_REGION=eu-central-1");
      expect(call).toContain("-e RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET=true");
      // The endpoint and the key come from offsite.env, never the command line.
      expect(call).not.toContain("wasabisys");
      const text = script();
      expect(text).toContain(
        `export HOME=/tmp RCLONE_CONFIG_OFFSITE_ENDPOINT="$OPSCREW_OFFSITE_ENDPOINT" RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID="$OPSCREW_OFFSITE_ACCESS_KEY_ID" RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY="$OPSCREW_OFFSITE_SECRET_ACCESS_KEY"`,
      );
      expect(text).toContain(
        `rclone rcat 'offsite:shop-backups/shop-staging/backups/'"$to/$1.age"`,
      );
      expect(text).toContain(
        "rclone delete --min-age 14d 'offsite:shop-backups/shop-staging/backups' || exit 4",
      );
      expectNoSecret(result.output);
    });

    it("reaches an SFTP machine with its pinned host key and no shell, the private key only in offsite.env, in the environment's own folder", () => {
      offsiteServer(machine);
      const id = "20261106T120000Z";
      stored(id, "manual", iso(new Date()));
      const result = snap(["offsite", id]);
      expect(result.status, result.output).toBe(0);
      expect(uploads()).toEqual([...files(id), "about.json"].map((file) => `${id}/${file}.age`));
      const [call] = uploadCalls();
      expect(call).toContain(`docker run --rm --env-file ${OFFSITE_ENV_FILE} `);
      for (const setting of [
        "-e RCLONE_CONFIG_OFFSITE_TYPE=sftp",
        "-e RCLONE_CONFIG_OFFSITE_HOST=backup.example.com",
        "-e RCLONE_CONFIG_OFFSITE_PORT=22",
        "-e RCLONE_CONFIG_OFFSITE_USER=shop-backups",
        `-e RCLONE_CONFIG_OFFSITE_HOST_KEYS=${HOST_KEY}`,
        "-e RCLONE_CONFIG_OFFSITE_SHELL_TYPE=none",
      ]) {
        expect(call).toContain(setting);
      }
      expect(call).not.toMatch(/PROVIDER|REGION|ENDPOINT/);
      const text = script();
      expect(text).toContain(
        `export HOME=/tmp RCLONE_CONFIG_OFFSITE_KEY_PEM="$OPSCREW_OFFSITE_SSH_KEY"`,
      );
      expect(text).not.toContain("ACCESS_KEY");
      // The environment's folder in the user's, so two apps on one machine never mix.
      expect(text).toContain(
        `unmark() { rclone deletefile 'offsite:/backups/shop-staging/backups/'"$to/about.json.age" || [ "$?" -eq 4 ]; }`,
      );
      expect(text).toContain(`rclone rcat 'offsite:/backups/shop-staging/backups/'"$to/$1.age"`);
      // No lifecycle rule there: the copies older than 90 days go, then the folders they left empty.
      expect(text).toContain(
        "{ rclone delete --min-age 90d 'offsite:/backups/shop-staging/backups' && rclone rmdirs --leave-root 'offsite:/backups/shop-staging/backups'; } || exit 4",
      );
      expectNoSecret(result.output);
      const failed = snap(["offsite", id], { UPLOAD_FAIL: "1" });
      expect(failed.stderr).toContain(
        `Copying the snapshot ${id} off the server failed, so the folder has no complete copy of it yet;`,
      );
      expectNoSecret(failed.output);
      rmSync(at(OFFSITE_ENV_FILE));
      expect(snap(["offsite", id]).stderr).toContain(
        "The off-server copy is on, but the app's server has no offsite.env with its folder's key yet,",
      );
    });

    it("gives Hetzner the plan's region, and an extra server's parts a folder of their own", () => {
      offsiteServer(hetzner);
      expect(snap(["take", "manual"]).status).toBe(0);
      expect(uploadCalls()[0]).toContain("-e RCLONE_CONFIG_OFFSITE_PROVIDER=Hetzner");
      expect(uploadCalls()[0]).toContain("-e RCLONE_CONFIG_OFFSITE_REGION=fsn1");
      expect(script()).not.toContain("rclone delete ");
      const split = withSnapshots(splitPlan(), {
        snapshots: { offsite: { provider: "r2", bucket: "shop-backups" } },
      });
      const text = snapshotScript(split, "data").join("\n");
      expect(text).toContain(`sh "$1"/data $_offsite_files`);
      expect(snapshotScript(split).join("\n")).toContain(`sh "$1" $_offsite_files`);
    });
  });

  it("gives the start and rollback scripts its functions alone, running nothing", () => {
    server();
    const result = runSh(
      [
        `cd "$OPSCREW_APPS_DIR"/${APP}`,
        SNAPSHOT_FUNCTIONS,
        "for f in snapshot_take snapshot_restore snapshot_cmd_take; do command -v $f > /dev/null; done",
        "echo defined",
      ],
      ["take", "manual"],
      { WORK: work, OPSCREW_APPS_DIR: appsDir() },
    );
    expect(result.status, result.output).toBe(0);
    expect(result.stdout).toBe("defined");
    expect(calls()).toEqual([]);
  });

  describe("the game-server agent's world backups", () => {
    /** {@link BASE} as a game server whose agent keeps world backups in `game-backups/worlds`. */
    const GAME = withSnapshots(
      DeployPlanSchema.parse({
        ...BASE,
        deploy: { ...BASE.deploy, strategy: "recreate" },
        gameServer: {
          agent: {
            enabled: true,
            worldDir: "world",
            allowedActions: ["world-backup"],
            backupLimits: { dir: "worlds" },
          },
        },
      }),
      { snapshots: { offsite: { provider: "r2", bucket: "shop-staging-backups" } } },
    );
    const backups = () => readdirSync(at("game-backups/worlds")).sort();

    it("copies game-backups/<dir> into the snapshot, off the server with it, and restores it in place", () => {
      server(GAME);
      write(at("game-backups/worlds/world-1/level.dat"), "world one");
      write(at("game-backups/worlds/world-2/level.dat"), "world two");
      const taken = snap(["take", "manual"], {}, GAME);
      expect(taken.status, taken.output).toBe(0);
      const id = taken.stdout;
      const file = at(`.snapshots/${id}/game-backups.tar`);
      expect(about(id).services.at(-1)).toEqual({
        name: "game-backups",
        kind: "game-backups",
        file: "game-backups.tar",
        size: statSync(file).size,
      });

      // The encrypted off-server copy takes it with the snapshot's other files.
      write(
        at(OFFSITE_ENV_FILE),
        [
          `OPSCREW_OFFSITE_ENDPOINT=https://${randomBytes(16).toString("hex")}.r2.cloudflarestorage.com`,
          `OPSCREW_OFFSITE_ACCESS_KEY_ID=${fakeSecret("aws-access-key-id", "offsite")}`,
          `OPSCREW_OFFSITE_SECRET_ACCESS_KEY=${fakeSecret("aws-secret-access-key", "offsite")}`,
          `OPSCREW_OFFSITE_RECIPIENT=${generateAgeIdentity().recipient}`,
          "",
        ].join("\n"),
      );
      if (!windows) chmodSync(at(OFFSITE_ENV_FILE), 0o600);
      const offsite = snap(["offsite", id], {}, GAME);
      expect(offsite.status, offsite.output).toBe(0);
      expect(read(`${work}/uploads.log`)?.split("\n")).toContain(`${id}/game-backups.tar.age`);
      expect(read(`${work}/bucket/${id}/game-backups.tar.age`)).toBe(`age:\n${read(file)}`);

      // A newer backup and a changed one: the restore puts the snapshot's folder back exactly.
      write(at("game-backups/worlds/world-3/level.dat"), "world three");
      write(at("game-backups/worlds/world-1/level.dat"), "changed");
      approve(id);
      const restored = snap(["restore", id], {}, GAME);
      expect(restored.status, restored.output).toBe(0);
      expect(backups()).toEqual(["world-1", "world-2"]);
      expect(read(at("game-backups/worlds/world-1/level.dat"))).toBe("world one");
      expect(read(at("game-backups/worlds/world-2/level.dat"))).toBe("world two");
      // The copy taken just before the restore keeps the newer backups.
      const saved = snapshots().find((name) => name !== id) ?? "";
      expect(about(saved).services.at(-1)).toMatchObject({ file: "game-backups.tar" });
    });

    it("keeps the folder when the snapshot's copy of it is missing or empty (#571)", () => {
      server(GAME);
      write(at("game-backups/worlds/world-1/level.dat"), "world one");
      write(at(".snapshots/20261107T100000Z/game-backups.tar"), "");
      for (const id of ["20261107T100000Z", "20261107T110000Z"]) {
        const result = runSh(
          [
            `cd "$OPSCREW_APPS_DIR"/${GAME.app.name}`,
            SNAPSHOT_FUNCTIONS,
            `rc=0; snapshot_restore ${id} game-backups || rc=$?`,
            'echo "rc=$rc"',
          ],
          [],
          { WORK: work, OPSCREW_APPS_DIR: appsDir() },
        );
        expect(result.stdout).toBe("rc=1");
        expect(backups()).toEqual(["world-1"]);
      }
    });

    it("skips the part while the folder does not exist yet", () => {
      server(GAME);
      const taken = snap(["take", "manual"], {}, GAME);
      expect(taken.status, taken.output).toBe(0);
      expect(about(taken.stdout).services.at(-1)).toEqual({
        name: "game-backups",
        kind: "game-backups",
        skipped: true,
      });
    });
  });

  describe("the schedule's crontab line", () => {
    const scheduled = withSnapshots(BASE, { snapshots: { schedule: { every: "daily" } } });
    const lines = (plan: DeployPlan, server = "app") => [
      `APPS_DIR=${appsDir()}`,
      ...snapshotScheduleLines(plan, server),
    ];
    const line = () =>
      `0 * * * * sh ${appsDir()}/${APP}/snapshot.sh take scheduled > /dev/null 2>&1 # opscrew-snapshots ${APP}`;
    const env = () => ({ WORK: work });

    it("writes the deploy user's line once, keeping the others, and removes it when the schedule is off", () => {
      write(`${work}/crontab`, "15 3 * * * /home/deploy/own-job\n");
      for (let i = 0; i < 2; i++) {
        const result = runSh(lines(scheduled), [], env());
        expect(result.status, result.output).toBe(0);
        // The next deploy writes nothing, so a full disk, which takes no crontab, can't stop it (#786).
        expect(calls()).toEqual(i === 0 ? ["crontab -"] : []);
        rmSync(`${work}/docker.log`, { force: true });
      }
      expect(read(`${work}/crontab`)).toBe(`15 3 * * * /home/deploy/own-job\n${line()}\n`);
      const off = runSh(lines(BASE), [], env());
      expect(off.status, off.output).toBe(0);
      expect(read(`${work}/crontab`)).toBe("15 3 * * * /home/deploy/own-job\n");
      // Without the app's line nothing is written.
      rmSync(`${work}/docker.log`, { force: true });
      expect(runSh(lines(BASE), [], env()).status).toBe(0);
      expect(calls()).toEqual([]);
    });

    it("never touches the line of another app whose name starts with this one's", () => {
      const daily = { snapshots: { schedule: { every: "daily" as const } } };
      const shop = withSnapshots(withServices([{ kind: "postgres", name: "db" }]), daily);
      const admin = ofApp(shop, "shop-admin");
      const lineOf = (app: string) =>
        `0 * * * * sh ${appsDir()}/${app}/snapshot.sh take scheduled > /dev/null 2>&1 # opscrew-snapshots ${app}`;
      const deploy = (plan: DeployPlan) => {
        const result = runSh(lines(plan), [], env());
        expect(result.status, result.output).toBe(0);
      };
      deploy(shop);
      deploy(admin);
      expect(read(`${work}/crontab`)).toBe(`${lineOf("shop")}\n${lineOf("shop-admin")}\n`);
      const weekly = { snapshots: { schedule: { every: "weekly" as const } } };
      deploy(withSnapshots(withServices([{ kind: "postgres", name: "db" }]), weekly));
      expect(read(`${work}/crontab`)).toBe(`${lineOf("shop")}\n${lineOf("shop-admin")}\n`);
      // Off for shop: only its own line goes, and then shop's deploy writes nothing.
      const off = withServices([{ kind: "postgres", name: "db" }]);
      deploy(off);
      expect(read(`${work}/crontab`)).toBe(`${lineOf("shop-admin")}\n`);
      rmSync(`${work}/docker.log`, { force: true });
      deploy(off);
      expect(calls()).toEqual([]);
      deploy(ofApp(off, "shop-admin"));
      expect(read(`${work}/crontab`)).toBe("");
    });

    it("stops the deploy on a server without crontab while a schedule is on", () => {
      rmSync(`${work}/bin/crontab`);
      // Only the fakes, without crontab, on PATH.
      const script = ['PATH="$(cd "$WORK/bin" && pwd)"', ...lines(scheduled)];
      const result = runSh(script, [], env());
      expect(result.status).toBe(1);
      expect(result.output).toContain(
        "::error::This server has no crontab, which runs the scheduled snapshots (snapshots.schedule in opscrew/environments/staging/plan.yaml).",
      );
    });
  });

  describe("storage-files space check (B8)", () => {
    it("refuses with exit 2 and prints how much space is needed when the storage volume is too full", () => {
      const split = splitPlan();
      const storagePlan = DeployPlanSchema.parse({
        ...split,
        services: split.services.filter((s) => s.server !== "data"),
        servers: [
          {
            name: "data",
            target: { provider: "own", mode: "vps-compose", arch: "amd64" },
            storage: {
              kind: "sftp-links",
              hostname: "files.example.com",
              dir: "/srv/storage",
            },
          },
          ...(split.servers ?? []).filter((s) => s.name !== "data"),
        ],
      });
      const storageRoot = `${work}/srv/storage`;
      const storageDir = `${storageRoot}/${storagePlan.app.name}/files`;
      write(`${storageRoot}/.opscrew-volume`, `opscrew-volume 1 ${storagePlan.app.name} data\n`);
      write(`${storageDir}/file.txt`, "hello");
      const scriptText = snapshotScript(storagePlan, "data")
        .join("\n")
        .replaceAll("/srv/storage", storageRoot);
      write(`${appDir(storagePlan)}/snapshot.sh`, `${scriptText}\n`);
      write(`${appDir(storagePlan)}/.env`, `APP_IMAGE=${image(A)}\n`);
      fakeBin(work, {
        du: ["#!/bin/sh", 'echo "5000000\t$2"'].join("\n"),
      });
      // snapshot_room passes (3 GiB free on a 20 GiB disk = 15% >= 10%), then storage-files needs
      // 5000000 + 1048576 = 6048576 KiB > 3000000 KiB and refuses with return 2.
      const result = snap(
        ["take", "manual"],
        { DISK_TOTAL_KB: "20000000", DISK_FREE_KB: "3000000" },
        storagePlan,
      );
      expect(result.status, result.output).toBe(2);
      expect(result.output).toContain(
        "needs 6048576 KiB free (its size plus 1 GiB) on the storage volume, but only 3000000 KiB is free, so OpsCrew took no snapshot.",
      );
      expect(snapshots()).toEqual([]);
      expect(calls().filter((c) => c.startsWith("docker"))).toEqual([]);
    });
  });
});

describe("a restore on a game server (#259)", () => {
  const GAME = DeployPlanSchema.parse({
    ...BASE,
    deploy: { ...BASE.deploy, strategy: "recreate" },
    gameServer: { agent: { enabled: true, allowedActions: ["status", "restart"] } },
  });
  /** The guarded start {@link startApp} ends with: `docker compose start` fails without a container. */
  const START =
    'if [ -n "$(docker compose ps -aq opscrew-game-agent 2> /dev/null)" ]; then docker compose start opscrew-game-agent; fi';
  /** The lines of `snapshot_cmd_<name>` in `plan`'s script. */
  const command = (plan: DeployPlan, name: string) => {
    const lines = snapshotScript(plan);
    const from = lines.indexOf(`snapshot_cmd_${name}() {`);
    return lines.slice(from, lines.indexOf("}", from) + 1);
  };

  it("stops the game agent with the app (stopApp) before any part is restored", () => {
    const restore = command(GAME, "restore");
    const stop = restore.findIndex(
      (line) =>
        line.trim().startsWith("docker compose stop app") && line.endsWith(" opscrew-game-agent"),
    );
    const first = restore.findIndex((line) => line.includes('snapshot_restore "$_id"'));
    expect(stop).toBeGreaterThan(-1);
    expect(first).toBeGreaterThan(stop);
    expect(command(BASE, "restore").join("\n")).not.toContain("opscrew-game-agent");
  });

  it("starts it again wherever the app starts again, never on data it could not put back", () => {
    const restore = command(GAME, "restore");
    const starts = restore.filter((line) => line.includes("docker compose start app"));
    expect(starts.length).toBeGreaterThan(0);
    for (const line of starts) expect(line).toContain(`; ${START}; fi`);
    // RESTORE_STUCK: from the failed put-back to the return, nothing starts.
    const stuck = restore.findIndex((line) => line.includes(`return ${RESTORE_STUCK}`));
    const putBack = restore.findIndex((line) => line.includes('snapshot_restore "$_saved"'));
    const tail = restore.slice(putBack + 1, stuck + 1);
    const failed = tail.findIndex((line) => line.trim() === "fi");
    expect(tail.slice(failed + 1).join("\n")).not.toContain("docker compose start");
    // A held restore leaves both stopped: resume starts the agent with the app.
    expect(command(GAME, "resume").join("\n")).toContain(START);
    expect(command(BASE, "resume").join("\n")).not.toContain("opscrew-game-agent");
  });
});

describe("the script's text", () => {
  /** Whether `sh -n` reads `lines` without a syntax error. */
  const parses = (lines: readonly string[]) =>
    spawnSync("sh", ["-n"], { input: `${lines.join("\n")}\n`, encoding: "utf8" }).status === 0;

  it.skipIf(!shWorks())("is POSIX sh for every target and server", () => {
    const sqliteOnly = withSqlite(inEnvironment(withServices([]), { name: "staging" }));
    for (const script of [
      snapshotScript(BASE),
      snapshotScript(splitPlan(), "data"),
      snapshotScript(splitPlan(), "box-2"),
      snapshotScript(localhostPlan()),
      snapshotScript(sqliteOnly),
      snapshotScript(
        withSnapshots(BASE, {
          snapshots: { offsite: { provider: "hetzner", bucket: "shop-backups", region: "fsn1" } },
        }),
      ),
    ]) {
      expect(script.length).toBeGreaterThan(0);
      expect(parses(script)).toBe(true);
    }
  });

  it("has one line per element, as the deploy's YAML embeds it", () => {
    for (const line of snapshotScript(BASE)) expect(line).not.toContain("\n");
    const offsite = withSnapshots(BASE, {
      snapshots: { offsite: { provider: "digitalocean", bucket: "shop-backups", region: "fra1" } },
    });
    for (const line of snapshotScript(offsite)) expect(line).not.toContain("\n");
  });

  it("copies nothing off the server and runs no rclone without the off-server copy", () => {
    const script = snapshotScript(BASE).join("\n");
    expect(script).not.toMatch(/snapshot_offsite|rclone|offsite\.env|\/\.offsite/);
  });

  it("is none on a server without data", () => {
    const plain = inEnvironment(withServices([]), { name: "staging" });
    expect(snapshotScript(plain)).toEqual([]);
    expect(snapshotScript(splitPlan(), "missing")).toEqual([]);
  });

  it("has only hold and resume on the app's server when only extra servers hold data (D13)", () => {
    const script = snapshotScript(extraOnly());
    const text = script.join("\n");
    expect(text).toContain("snapshot_cmd_hold() {");
    expect(text).toContain("snapshot_cmd_resume() {");
    expect(text).toContain("kamal-proxy pause shop");
    expect(text).not.toMatch(/SNAPSHOT_PARTS|snapshot_cmd_take|snapshot_cmd_restore/);
    for (const line of script) expect(line).not.toContain("\n");
    if (shWorks()) expect(parses(script)).toBe(true);
    // The extra server keeps its own full script.
    expect(snapshotScript(extraOnly(), "data").join("\n")).toContain("SNAPSHOT_PARTS='db docs'");
  });

  it("has each extra server's own services, and no hold or stop of the app there", () => {
    const script = snapshotScript(splitPlan(), "data").join("\n");
    expect(script).toContain("SNAPSHOT_PARTS='db docs'");
    expect(script).not.toMatch(/kamal-proxy|docker compose stop app|edge\(\)|snapshot_cmd_hold/);
    expect(script).toContain("is no service with data on the server data.");
    const app = snapshotScript(splitPlan()).join("\n");
    expect(app).toContain("SNAPSHOT_PARTS='cache'");
  });

  it("untars a stop-only service's copy only into its own folders", () => {
    expect(snapshotScript(BASE).join("\n")).toContain(
      `snapshot_untar kafka "$2" 'find /var/lib/kafka/data /etc/kafka/secrets /mnt/shared/config -mindepth 1 -delete && tar -C / -xpf - var/lib/kafka/data etc/kafka/secrets mnt/shared/config'`,
    );
  });

  it("logs each one-off in with the password from the service's env file, never in an argument", () => {
    const script = snapshotScript(BASE).join("\n");
    expect(script).toContain(
      `snapshot_run "$2" rw cache 'umask 077 && export REDISCLI_AUTH="$VALKEY_PASSWORD" && valkey-cli -h cache --rdb /snapshot/cache.rdb'`,
    );
    expect(script).toContain(`[ "$(redis-cli -h dfq SAVE RDB opscrew-snapshot)" = OK ]`);
    expect(script).toContain('export REDISCLI_AUTH="$DFLY_requirepass"');
    for (const line of script.split("\n").filter((l) => l.includes('snapshot_run "$2"'))) {
      expect(line).not.toMatch(/\s(-a|--pass|--password|-p)[\s=]|PASSWORD=[^"]/);
    }
  });

  it("has its crontab line in the start script of every server with data", () => {
    const plan = withSnapshots(splitPlan(), { snapshots: { schedule: { every: "weekly" } } });
    expect(serverCommands(plan, "data", []).join("\n")).toContain(
      "take scheduled > /dev/null 2>&1 %s",
    );
    expect(switchCommands(plan, []).join("\n")).toContain("take scheduled > /dev/null 2>&1 %s");
    // On this computer, never.
    expect(snapshotScheduleLines(localhostPlan(), "app")).toEqual([]);
  });
});

describe("the deploy's upload of snapshot.sh", () => {
  /** The lines of the workflow's step `name`, up to the next step. */
  const step = (content: string, name: string) => {
    const lines = content.split("\n");
    // A step with an `id` names itself on its second line.
    const start = lines.findIndex(
      (line) => /^ {6}(?:- | {2})name: /.test(line) && line.endsWith(`name: ${name}`),
    );
    const end = lines.findIndex((line, i) => i > start && /^ {6}- (name|id|uses):/.test(line));
    return lines.slice(start, end).join("\n");
  };
  const UPLOAD = "Upload runtime files and environment";

  it("writes each server's script beside its runtime files, renamed in place, over SSH or on the runner's machine", () => {
    const plan = splitPlan();
    const content = workflowWithScripts(plan, testContext()).content;
    const upload = step(content, UPLOAD);
    expect(upload).toContain(
      `ssh "\${ssh_opts[@]}" "deploy@\${HOST}" 'umask 077 && cat > /srv/apps/shop/snapshot.sh.new && mv -f /srv/apps/shop/snapshot.sh.new /srv/apps/shop/snapshot.sh' <<'SNAPSHOT'`,
    );
    expect(upload).toContain("          SNAPSHOT_PARTS='cache'");
    expect(upload).toMatch(/\n {10}SNAPSHOT$/);
    expect(step(content, "Update the services on the server data")).toContain(
      "          SNAPSHOT_PARTS='db docs'",
    );
    const own = workflowWithScripts(
      inEnvironment(serverPlanWithRunner(), { name: "staging", runner: "server" }),
      testContext(),
    ).content;
    expect(own).toContain(
      `(umask 077 && cat > "$dir"/snapshot.sh.new && mv -f "$dir"/snapshot.sh.new "$dir"/snapshot.sh) <<'SNAPSHOT'`,
    );
  });

  it("writes the app's server's hold and resume when only extra servers hold data (D13)", () => {
    const upload = step(workflowWithScripts(extraOnly(), testContext()).content, UPLOAD);
    expect(upload).toContain("/srv/apps/shop/snapshot.sh.new");
    expect(upload).toContain("          snapshot_cmd_hold() {");
  });

  it("stops the job at its first contact with the app's server while a restore or a rotation holds the app", () => {
    // One server: the upload checks first, before it makes the app's folder.
    const one = workflowWithScripts(serverPlanWithRunner(), testContext()).content;
    const upload = step(one, UPLOAD);
    const check = upload.indexOf(
      `hold="$(ssh "\${ssh_opts[@]}" "deploy@\${HOST}" 'if [ -f /srv/apps/shop/.snapshots/.held ]; then echo held $(cat /srv/apps/shop/.snapshots/.held); fi')"`,
    );
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(upload.indexOf('if [[ "$hold" == held* ]]; then'));
    expect(upload.indexOf('if [[ "$hold" == held* ]]; then')).toBeLessThan(
      upload.indexOf("mkdir -p /srv/apps/shop"),
    );
    expect(upload).toContain(
      `case "$hold" in "held rotation "*) printf '${HELD_STOP}a credential rotation holds the app (the rotation of the plan %s)`,
    );
    expect(upload).toContain(`*) printf '${HELD_STOP}a restore holds the app (.snapshots/.held`);
    expect(one.split("hold=")).toHaveLength(2);
    expect(one).not.toContain("- name: Check that no restore holds the app");
    // With extra servers, before theirs: the step that reads the app's version does it.
    const split = workflowWithScripts(splitPlan(), testContext()).content;
    const first = split.indexOf("- id: outgoing");
    expect(first).toBeGreaterThan(-1);
    expect(first).toBeLessThan(split.indexOf("- name: Update the services on the server data"));
    const staging = workflowWithScripts(
      inEnvironment(splitPlan(), { name: "staging" }),
      testContext(),
    ).content;
    const outgoing = staging.indexOf("- id: outgoing");
    expect(outgoing).toBeGreaterThan(-1);
    expect(staging.indexOf(".snapshots/.held")).toBeGreaterThan(outgoing);
    expect(staging.indexOf(".snapshots/.held")).toBeLessThan(
      staging.indexOf("- name: Update the services on the server data"),
    );
    expect(staging).not.toContain("- name: Check that no restore holds the app");
    // No data: the check too, as a rotation of the app's secrets holds the app.
    const plain = workflowWithScripts(
      inEnvironment(withServices([]), { name: "staging" }),
      testContext(),
    ).content;
    expect(step(plain, UPLOAD)).toContain('if [[ "$hold" == held* ]]; then');
    expect(plain).toContain("if [ -f .snapshots/.held ]; then echo held $(cat .snapshots/.held)");
  });

  it("names a promotion's hold where a database has a standby, and only there", () => {
    const plan = splitPlan();
    const standby = DeployPlanSchema.parse({
      ...plan,
      services: plan.services.map((s) =>
        s.name === "db" ? { ...s, replica: { server: "box-2" } } : s,
      ),
    });
    const said = "a database promotion holds the app, so part of it may still use the old primary";
    const content = workflowWithScripts(standby, testContext()).content;
    for (const prefix of [HELD_STOP, HELD_ROLLBACK, "%s"]) {
      expect(content).toContain(`"held promotion "*) printf '${prefix}${said}`);
    }
    expect(workflowWithScripts(plan, testContext()).content).not.toContain(said);
    // The hold script asks again once it has the lock, as a promotion may have come meanwhile.
    const checks = (p: DeployPlan) => appHoldCommands(p).filter((l) => l.includes(".held ]"));
    expect(checks(plan)).toHaveLength(1);
    expect(checks(standby)).toHaveLength(2);

    // Its hold is not snapshot.sh's to take or end.
    const dir = mkdtempSync(join(tmpdir(), "opscrew-promotion-hold-"));
    try {
      mkdirSync(join(dir, ".snapshots"));
      const script = [
        ...rotationHeldFunction(standby),
        "if snapshot_rotation_held 'OpsCrew changed nothing: '; then echo refused; fi",
      ].join("\n");
      const run = (held: string) => {
        writeFileSync(join(dir, ".snapshots/.held"), held);
        return spawnSync("sh", ["-c", script], { cwd: dir, encoding: "utf8" });
      };
      const promotion = run("promotion 2026-12-23T10:00:00.000Z\n");
      expect(promotion.stdout).toBe("refused\n");
      expect(promotion.stderr).toContain(
        `OpsCrew changed nothing: ${said}: finish or end it with opscrew db promote, or with opscrew db replica rebuild on a server that was off when the promotion ended, then try again.`,
      );
      expect(run("")).toMatchObject({ stdout: "", stderr: "" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names a move's hold in an app with a bucket on R2, which snapshot.sh neither takes nor ends", () => {
    const plan = splitPlan();
    const moved = DeployPlanSchema.parse({
      ...plan,
      storage: {
        ...plan.storage,
        objectStorage: {
          provider: "r2",
          bucket: "shop-uploads",
          region: "auto",
          cors: true,
          expected: { storageGb: 10, egressGbPerMonth: 50 },
          price: { monthly: 0, currency: "USD", source: "test", checkedOn: "2026-10-19" },
        },
      },
    });
    const said =
      "a move to another Cloudflare account holds the app, so a file it writes now could be missing in the new account";
    const content = workflowWithScripts(moved, testContext()).content;
    for (const prefix of [HELD_STOP, HELD_ROLLBACK, "%s"]) {
      expect(content).toContain(`"held move "*) printf '${prefix}${said}`);
    }
    expect(workflowWithScripts(plan, testContext()).content).not.toContain(said);
    // snapshot.sh hold, resume and restore ask the function, given here what the file says.
    const refuse = (p: DeployPlan) => {
      const script = [
        "cat() { echo 'move cloudflare:2026-12-23T10:00:00.000Z'; }",
        ...rotationHeldFunction(p),
        "if snapshot_rotation_held 'OpsCrew changed nothing: '; then echo refused; fi",
      ].join("\n");
      return spawnSync("sh", ["-c", script], { encoding: "utf8" });
    };
    const refused = refuse(moved);
    expect(refused.stdout).toBe("refused\n");
    expect(refused.stderr).toContain(`OpsCrew changed nothing: ${said}`);
    expect(refused.stderr).toContain("(opscrew status names its next command)");
    expect(refused.stderr).not.toContain("resume");
    expect(refuse(plan).stdout).toBe("");
  });

  it("checks for a hold first in the start step, and the rollback step says plainly which", () => {
    const content = workflowWithScripts(splitPlan(), testContext()).content;
    expect(content).toContain(
      `if [ -f .snapshots/.held ]; then held="held $(cat .snapshots/.held)"; case "$held" in "held rotation "*) printf '${HELD_STOP}a credential rotation holds the app`,
    );
    expect(content).toContain(`*) printf '${HELD_STOP}a restore holds the app`);
    expect(content).toContain(
      "if [ -f .snapshots/.held ]; then echo held $(cat .snapshots/.held); exit 0; fi",
    );
    expect(content).toContain(
      `*:held*) case "$outcome" in "held rotation "*) printf '${HELD_ROLLBACK}a credential rotation holds the app`,
    );
    expect(content).toContain(`*) printf '${HELD_ROLLBACK}a restore holds the app`);
  });

  it("writes none for an app without data", () => {
    const content = workflowWithScripts(
      inEnvironment(withServices([]), { name: "staging" }),
      testContext(),
    ).content;
    expect(content).not.toContain("snapshot.sh");
  });

  it("writes offsite.env from its secret on each server with data, on stdin, only with the off-server copy", () => {
    const offsite = withSnapshots(splitPlan(), {
      snapshots: { offsite: { provider: "r2", bucket: "shop-backups" } },
    });
    const content = workflowWithScripts(offsite, testContext()).content;
    const write = (dir: string) =>
      `printf '%s\\n' "\${OPSCREW_OFFSITE_ENV:-}" | ssh "\${ssh_opts[@]}" "deploy@\${HOST}" 'umask 077 && cat > ${dir}/offsite.env'`;
    const servers = ["data", "box-2"].map((name) => `Update the services on the server ${name}`);
    for (const name of [UPLOAD, ...servers]) {
      const lines = step(content, name);
      expect(lines).toContain("OPSCREW_OFFSITE_ENV: ${{ secrets.OPSCREW_OFFSITE_ENV }}");
      expect(lines).toContain(write("/srv/apps/shop"));
    }
    // The file only ever goes from the secret's reference to stdin, never into an argument.
    for (const line of content.split("\n").filter((l) => /OPSCREW_OFFSITE_ENV\b/.test(l))) {
      expect(line.trim()).toMatch(
        /^(OPSCREW_OFFSITE_ENV: \$\{\{ secrets\.OPSCREW_OFFSITE_ENV \}\}|printf '%s\\n' "\$\{OPSCREW_OFFSITE_ENV:-\}" \| ssh .*'umask 077 && cat > \/srv\/apps\/shop\/offsite\.env')$/,
      );
    }
    expect(deploySecretNamesFor(offsite)).toContain(OFFSITE_ENV_SECRET);

    // On the server's own runner, written in place.
    const own = workflowWithScripts(
      withSnapshots(inEnvironment(serverPlanWithRunner(), { name: "staging", runner: "server" }), {
        snapshots: { offsite: { provider: "r2", bucket: "shop-backups" } },
      }),
      testContext(),
    ).content;
    expect(own).toContain(
      `printf '%s\\n' "\${OPSCREW_OFFSITE_ENV:-}" | (umask 077 && cat > "$dir"/offsite.env)`,
    );

    // Without it: no file, no secret.
    const plain = workflowWithScripts(splitPlan(), testContext()).content;
    expect(plain).not.toContain("OFFSITE");
    expect(deploySecretNamesFor(splitPlan())).not.toContain(OFFSITE_ENV_SECRET);
  });

  it("uploads snapshot.sh and installs the schedule on an sftp-links storage server with no compose services (B7)", () => {
    const split = withSnapshots(splitPlan(), { snapshots: { schedule: { every: "daily" } } });
    const plan = DeployPlanSchema.parse({
      ...split,
      services: split.services.filter((s) => s.server !== "data"),
      servers: [
        {
          name: "data",
          target: { provider: "own", mode: "vps-compose", arch: "amd64" },
          storage: {
            kind: "sftp-links",
            hostname: "files.example.com",
            dir: "/srv/storage",
          },
        },
        ...(split.servers ?? []).filter((s) => s.name !== "data"),
      ],
    });
    const content = workflowWithScripts(plan, testContext()).content;
    const filesStep = step(content, "Update snapshots on the storage server data");
    expect(filesStep).toContain("SNAPSHOT_PARTS='data'");
    expect(filesStep).toContain("storage-files.tar");
    expect(filesStep).toContain("/srv/apps/shop/snapshot.sh.new");
    expect(filesStep).toContain("take scheduled > /dev/null 2>&1");
  });
});

/** {@link splitPlan} with data only on its extra servers: no service on the app's server. */
function extraOnly(): DeployPlan {
  const plan = splitPlan();
  return DeployPlanSchema.parse({
    ...plan,
    services: plan.services.filter((service) => service.server !== undefined),
    network: { ...plan.network, grants: [] },
  });
}

/** The shared Hetzner test plan, which the server's runner can deploy. */
function serverPlanWithRunner(): DeployPlan {
  return withServices([{ kind: "postgres", name: "db" }]);
}
