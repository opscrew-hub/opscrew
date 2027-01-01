// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { serviceSpec } from "../catalog";
import { garageStoragePlan, withServices } from "../catalog/__fixtures__/plans";
import { localhostPlan, onThisComputer } from "../edge/__fixtures__/localhost";
import { IMAGES } from "../pins";
import { renderCompose, renderEdgeSite, renderRuntimeFiles } from "../runtime";
import { runtimeDir } from "../runtime-dir";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import {
  inEnvironment,
  NIGHTLY,
  plainPhp,
  splitPlan,
  withBuild,
  withFiles,
  withPlan,
  withProcesses,
  withSqlite,
} from "./__fixtures__/plans";
import {
  COMPOSE_PROLOGUE,
  FAKE_DF,
  FAKE_FLOCK,
  FULL_MKDIR,
  fakeBin,
  runSh,
  shWorks,
  write,
} from "./__fixtures__/sh";
import { snapshotScript } from "./snapshot-script";
import {
  partRestore,
  ROLLBACK_APPROVAL_FILE,
  RUNNING_FILE,
  restoreFunctions,
  rollbackApprovalLine,
  SNAPSHOT_FUNCTIONS,
  snapshotFunctions,
  snapshotParts,
  storageSnapshotsDir,
} from "./snapshots";
import { rollbackCommands, switchCommands } from "./switch";

/** The digests of the earlier and the later version, and of another one. */
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const image = (hex: string) => `ghcr.io/acme/shop@sha256:${hex}`;

/** `shop` in staging (snapshots on by default) with PostgreSQL `db`, a worker and a cron job. */
const staging = withProcesses(inEnvironment(testPlan(), { name: "staging" }), {
  workers: [{ name: "worker", command: "node worker.js" }],
  cron: [NIGHTLY],
});
const APP = staging.app.name;

/** `plan` with Knex's down migrations (`app.migrations`) and its release command. */
const withMigrations = (plan: DeployPlan) =>
  DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      releaseCommand: "npx knex migrate:latest",
      migrations: {
        tool: "knex",
        status: "npx knex migrate:list",
        down: "npx knex migrate:down",
      },
    },
  });

/** The same app in staging with each of the four databases on its server. */
const fourDatabases = inEnvironment(
  withServices([
    { kind: "postgres", name: "db" },
    { kind: "mysql", name: "orders" },
    { kind: "mariadb", name: "shopdb" },
    { kind: "mongodb", name: "docs" },
  ]),
  { name: "staging" },
);

/**
 * The fake `docker`: logs every call to $WORK/docker.log. The app's containers live in
 * $WORK/containers-<project>, and its workers, cron and services always run (`p-<service>`, which
 * stop cleanly). A one-off container of a service (`--entrypoint sh <service> -c <script>`, the
 * snapshot's folder at `-v <folder>:/snapshot`) plays its data, the file $WORK/db-<service>: a
 * restore (the script names `pg_restore`, `mongorestore` or `DROP DATABASE`) copies the script's
 * `/snapshot/<file>` there, unless RESTORE_FAIL names the folder, or `<folder>:<service>` (it then leaves the database
 * `partial`); a copy writes it to `<folder>/<file>`, unless DUMP_FAIL names the service, and either
 * way with FILL_DISK (1, or the service) fills the disk ($WORK/disk-full). A busybox one-off with a service's volumes, or the
 * SQLite volume's Python one-off (the kept folder's busybox one-off: $WORK/db-files), reads or
 * writes the data on stdin and stdout. Failures print SECRET_ROW, as a
 * database's error can quote a row. kamal-proxy's `deploy` routes to a copy ($WORK/routes/<app>)
 * unless the copy's image is in UNHEALTHY; its `pause` and `resume` mark $WORK/paused. With
 * KILL_AT_STOP, `compose stop` kills the script that runs it, as a cancelled run would end; with
 * KILL_AT_RESTORE, a restore leaves its database `partial` and kills every process up to the
 * workflow step's (STEP_PID), as a cancel mid-restore would. A service NO_CONTAINER names has no
 * container yet, one START_FAIL names doesn't start again after its copy, and `compose port` answers
 * PRIVATE_ADDRESS. The app's volumes NO_VOLUME names
 * (`sqlite`, `files`) do not exist yet.
 */
const FAKE_DOCKER = [
  "#!/bin/sh",
  'echo "docker $*" >> "$WORK/docker.log"',
  ...COMPOSE_PROLOGUE,
  'fill() { if [ -n "${FILL_DISK:-}" ]; then case "$FILL_DISK" in 1 | "$1") touch "$WORK/disk-full" ;; esac; fi; }',
  'case "$1 $2" in',
  // With pipefail, closing stdin before the producer writes turns the step into SIGPIPE (141).
  '  "login "*) cat > /dev/null ;;',
  '  "network inspect") test -f "$WORK/network-$3" ;;',
  '  "volume inspect") case " ${NO_VOLUME:-} " in *" ${3##*_} "*) exit 1 ;; esac ;;',
  '  "network create") touch "$WORK/network-$3" ;;',
  '  "compose ps")',
  '    case " ${NO_CONTAINER:-} " in *" $last "*) exit 0 ;; esac',
  '    if [ "$last" = app ]; then cut -d " " -f 1 "$state"; else echo "p-$last"; fi ;;',
  '  "compose port") echo "${PRIVATE_ADDRESS:-}:$last" ;;',
  '  "compose up")',
  '    case " $* " in *" --no-recreate "*) case " ${BROKEN:-} " in *" $last "*) exit 1 ;; esac ;; esac',
  '    case " ${START_FAIL:-} " in *" $last "*) exit 1 ;; esac',
  '    for arg in "$@"; do case "$arg" in -* | compose | up) ;; *) touch "$WORK/started-$arg" ;; esac; done',
  '    if [ "$project" = opscrew-edge ] || [ "$last" != app ]; then exit 0; fi',
  '    n=$(( $(cat "$WORK/next" 2> /dev/null || echo 0) + 1 ))',
  '    echo "$n" > "$WORK/next"',
  '    case " $* " in *" --scale "*) ;; *) : > "$state" ;; esac',
  '    echo "c$n $project-app-$n $APP_IMAGE" >> "$state" ;;',
  '  "compose stop") if [ -n "${KILL_AT_STOP:-}" ]; then kill -9 "$PPID"; fi ;;',
  '  "compose run")',
  '    if [ "$last" = release ]; then exit 0; fi',
  // The release image's own one-offs (the down migrations, the records) succeed with DOWN_OK; Knex's
  // status then shows the two migrations of A, the version the down migrations went back to.
  '    case " $* " in *" -T release "*) if [ -n "${DOWN_OK:-}" ]; then case " $* " in *" migrate:list"*) echo "Found 2 Completed Migration files." ;; esac; exit 0; fi ;; esac',
  '    host=""; service=""; script=""; p1=""; p2=""',
  '    for arg in "$@"; do',
  '      if [ "$p1" = -v ]; then host="${arg%%:/snapshot*}"; fi',
  '      if [ "$p2" = --entrypoint ] && [ "$p1" = sh ]; then service="$arg"; fi',
  '      if [ "$p1" = -c ]; then script="$arg"; fi',
  '      p2="$p1"; p1="$arg"',
  "    done",
  '    folder="$(basename "$host")"',
  "    file=\"$host/$(printf '%s' \"$script\" | grep -o '/snapshot/[^ ]*' | head -n 1 | cut -d / -f 3)\"",
  '    case "$script" in',
  '      *pg_restore* | *mongorestore* | *"DROP DATABASE"*)',
  '        case " ${RESTORE_FAIL:-} " in *" $folder "* | *" $folder:$service "*) echo "restore failed at $SECRET_ROW"; echo partial > "$WORK/db-$service"; exit 1 ;; esac',
  // A cancel mid-restore: the data half changed, then every process up to the step's own is killed.
  '        if [ -n "${KILL_AT_RESTORE:-}" ] && [ -n "${STEP_PID:-}" ]; then',
  '          echo partial > "$WORK/db-$service"',
  '          up() { cat "/proc/$1/ppid" 2> /dev/null || awk \'{ print $4 }\' "/proc/$1/stat" 2> /dev/null || ps -o ppid= -p "$1"; }',
  '          chain=""; p="$PPID"',
  '          for _ in 1 2 3 4 5 6 7 8; do chain="$chain $p"; [ "$p" = "$STEP_PID" ] && break; p="$(up "$p" | tr -d " ")"; done',
  '          case " $chain " in *" $STEP_PID "*) kill -9 $chain ;; esac',
  "          exit 1",
  "        fi",
  '        cp "$file" "$WORK/db-$service" ;;',
  "      *)",
  '        case " ${DUMP_FAIL:-} " in *" $service "*) echo "dump failed at $SECRET_ROW"; fill "$service"; exit 1 ;; esac',
  '        if [ ! -f "$WORK/started-$service" ]; then case " ${HALTED:-} ${BROKEN:-} ${UNWELL:-} " in *" $service "*) echo "not running"; exit 1 ;; esac; fi',
  '        cp "$WORK/db-$service" "$file"',
  '        fill "$service" ;;',
  "    esac ;;",
  '  "run --rm")',
  '    service=""; script=""; p1=""',
  '    for arg in "$@"; do',
  '      if [ "$p1" = --volumes-from ]; then service="${arg%%:*}"; service="${service#p-}"; fi',
  '      if [ "$p1" = -v ]; then case "$arg" in *_files:*) service=files ;; *) service=sqlite ;; esac; fi',
  '      if [ "$p1" = -c ]; then script="$arg"; fi',
  '      p1="$arg"',
  "    done",
  '    case "$script" in',
  '      "find /data -mindepth 1 -delete") : > "$WORK/db-$service" ;;',
  '      *"sys.stdout"*) if [ -s "$WORK/db-$service" ]; then cat "$WORK/db-$service"; else exit 3; fi ;;',
  '      *"-cf -"*)',
  '        case " ${DUMP_FAIL:-} " in *" $service "*) fill "$service"; exit 1 ;; esac',
  '        cat "$WORK/db-$service" ;;',
  '      *"sys.stdin"* | *"-xpf -"* | *"> /data/dump.rdb"* | *appendonlydir*) cat > "$WORK/db-$service" ;;',
  "    esac ;;",
  '  "compose exec")',
  '    if [ "$5 $6" = "kamal-proxy pause" ]; then touch "$WORK/paused"; fi',
  '    if [ "$5 $6" = "kamal-proxy resume" ]; then rm -f "$WORK/paused"; fi',
  '    if [ "$5 $6" = "kamal-proxy deploy" ]; then',
  '      target=""; prev=""',
  '      for arg in "$@"; do if [ "$prev" = --target ]; then target="$arg"; fi; prev="$arg"; done',
  `      image="$(cat "$WORK"/containers-* | awk -v n="\${target%:*}" '$2 == n { print $3 }')"`,
  '      case " ${UNHEALTHY:-} " in *" $image "*) exit 1 ;; esac',
  '      mkdir -p "$WORK/routes"; echo "$target" > "$WORK/routes/$7"',
  "    fi ;;",
  '  "inspect --format")',
  '    case "$3:$last" in',
  '      "{{.State.Status}} {{.State.ExitCode}}":*) echo "exited 0" ;;',
  "    esac",
  '    case "$last" in',
  '      p-*) if [ "$3" = "{{.RestartCount}}" ]; then echo 0; elif [ "$3" = "{{.State.Status}}:{{.RestartCount}}" ]; then echo running:0; fi ;;',
  `      *) cat "$WORK"/containers-* | awk -v id="$last" '$1 == id { print "/" $2 }' ;;`,
  "    esac ;;",
  '  "logs --timestamps") echo "copy-line of $last" ;;',
  '  "rm "*) for f in "$WORK"/containers-*; do grep -v "^$last " "$f" > "$f.tmp" || true; mv "$f.tmp" "$f"; done ;;',
  "esac",
].join("\n");

let work = "";
const appsDir = () => `${work}/srv/apps`;
const appDir = () => `${appsDir()}/${APP}`;
const at = (name: string) => `${appDir()}/${name}`;
const read = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), "utf8") : undefined);
const db = (service = "db") => readFileSync(`${work}/db-${service}`, "utf8");
const setDb = (content: string, service = "db") => writeFileSync(`${work}/db-${service}`, content);
const calls = () =>
  existsSync(`${work}/docker.log`) ? readFileSync(`${work}/docker.log`, "utf8").split("\n") : [];
const paused = () => existsSync(`${work}/paused`);
const windows = process.platform === "win32";

/**
 * The app's runtime files in its folder, as the upload leaves them, with its snapshot script, and
 * its services' env files.
 */
function upload(plan: DeployPlan, secrets: Record<string, Record<string, string>> = {}): void {
  const dir = runtimeDir(plan);
  const files = [
    renderCompose(plan),
    ...renderRuntimeFiles(plan),
    ...renderEdgeSite(plan, testContext()),
  ];
  const folder = `${appsDir()}/${plan.app.name}`;
  for (const file of files) write(`${folder}/${file.path.slice(dir.length + 1)}`, file.content);
  const script = snapshotScript(plan);
  if (script.length > 0) write(`${folder}/snapshot.sh`, `${script.join("\n")}\n`);
  for (const service of plan.services) {
    const values = secrets[service.name] ?? {};
    const env = serviceSpec(service.kind).environment({
      plan,
      service,
      secretRef: (name) => values[name] ?? "unset",
    });
    write(
      `${folder}/${service.name}.env`,
      Object.entries(env)
        .map(([name, value]) => `${name}=${value}\n`)
        .join(""),
    );
  }
}

/**
 * A complete release snapshot of version `hex` taken at `taken`, holding `content` for each of
 * its PostgreSQL services, with its `about.json`.
 */
function snapshot(hex: string, taken: string, content: Record<string, string> = {}): void {
  write(at(`.snapshots/${hex}/taken`), `${taken}\n`);
  const services = Object.entries(content).map(([service, dump]) => {
    write(at(`.snapshots/${hex}/${service}.dump`), dump);
    return { name: service, kind: "postgres", file: `${service}.dump`, size: dump.length };
  });
  const about = { id: hex, kind: "release", taken, version: `sha256:${hex}`, services };
  write(at(`.snapshots/${hex}/about.json`), `${JSON.stringify(about)}\n`);
}

/**
 * The one-time approval for `hex`, valid for `seconds` more (negative: expired), keeping the
 * queues `kept` names.
 */
function approve(hex: string, choice: string, seconds = 1800, kept: string[] = []): void {
  const expiresAt = Math.floor(Date.now() / 1000) + seconds;
  // `choice` may be one the script refuses: the line is the exported format all the same.
  const line = rollbackApprovalLine(hex, choice as "snapshot" | "migrations", expiresAt, kept);
  write(
    at(ROLLBACK_APPROVAL_FILE),
    `${line}
`,
  );
}

/**
 * Runs `script` as the workflow does: piped to `sh -s` with the image as `$1` and the mode as
 * `$2`, the roots under the test's folder, and the fakes first on PATH.
 */
function run(
  script: readonly string[],
  hex: string,
  mode?: "deploy" | "rollback",
  env: Record<string, string> = {},
) {
  return runSh(script, [image(hex), ...(mode === undefined ? [] : [mode])], {
    WORK: work,
    OPSCREW_APPS_DIR: appsDir(),
    OPSCREW_EDGE_DIR: `${work}/srv/edge`,
    SECRET_ROW: "row-value-from-the-database",
    ...env,
  });
}

/** The index of the first call that contains `text`, or -1. */
const callAt = (text: string) => calls().findIndex((call) => call.includes(text));
/** The one-off containers of the databases: `<service> <folder> <rw|ro>` each. */
const oneOffs = () =>
  calls()
    .filter((call) => call.includes(" --entrypoint sh "))
    .map((call) => {
      const mount = /\.snapshots\/(\S+):\/snapshot:(rw|ro) --entrypoint sh (\S+) /.exec(call);
      return `${mount?.[3]} ${mount?.[1]} ${mount?.[2]}`;
    });
/** The snapshots' folders that exist, sorted. */
const snapshots = () =>
  existsSync(at(".snapshots"))
    ? readdirSync(at(".snapshots"))
        .filter((name) => name !== "snapshot.log")
        .sort()
    : [];
const mode = (name: string) => (statSync(at(name)).mode & 0o777).toString(8);

const TAKEN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/;

describe.skipIf(!shWorks())(
  "the snapshot and the rollback's database step",
  // A rollback case runs the shell scripts several times: over two minutes under a full test run.
  { timeout: 300_000 },
  () => {
    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-snapshots-")).replaceAll("\\", "/");
      fakeBin(work, { docker: FAKE_DOCKER, df: FAKE_DF, flock: FAKE_FLOCK, sleep: "#!/bin/sh" });
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    describe("at a deploy", () => {
      const release = withPlan(staging, { releaseCommand: "npm run migrate" });
      const deploy = (plan: DeployPlan, env: Record<string, string> = {}) =>
        run(switchCommands(plan, []), B, "deploy", env);
      /** The running version A, with the database's rows. */
      const runningA = (plan: DeployPlan = release) => {
        upload(plan);
        write(at(".env"), `APP_IMAGE=${image(A)}\n`);
        setDb("rows while A ran\n");
      };

      it("dumps the database under the running version before the release command", () => {
        runningA();
        const result = deploy(release);
        expect(result.status, result.output).toBe(0);
        expect(read(`.snapshots/${A}/db.dump`)).toBe("rows while A ran\n");
        expect(read(`.snapshots/${A}/taken`)).toMatch(TAKEN);
        expect(snapshots()).toEqual([A]);
        expect(oneOffs()).toEqual([`db ${A}.partial rw`]);
        expect(callAt(" --entrypoint sh db ")).toBeGreaterThan(callAt("--wait db"));
        expect(callAt(" --entrypoint sh db ")).toBeLessThan(
          callAt("run --rm --no-deps -T release"),
        );
        // The one-off runs as the deploy user, in the service's own image and env file.
        expect(calls().find((call) => call.includes(" --entrypoint sh db "))).toMatch(
          /^docker compose run --rm --no-deps -T --user \d+:\d+ -v \S+\/srv\/apps\/shop-staging\/\.snapshots\/a{64}\.partial:\/snapshot:rw --entrypoint sh db -c /,
        );
        expect(result.output).toContain("OpsCrew took a snapshot of the data before this release");
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        if (!windows) {
          expect(mode(".snapshots")).toBe("700");
          expect(mode(`.snapshots/${A}`)).toBe("700");
          expect(mode(`.snapshots/${A}/taken`)).toBe("600");
          expect(mode(`.snapshots/${A}/db.dump`)).toBe("600");
          expect(mode(".snapshots/snapshot.log")).toBe("600");
        }
      });

      it("takes one without a release command too", () => {
        runningA(staging);
        expect(deploy(staging).status).toBe(0);
        expect(read(`.snapshots/${A}/db.dump`)).toBe("rows while A ran\n");
      });

      it("has nothing to take on the first deploy, nor when the image runs already", () => {
        upload(release);
        setDb("rows\n");
        const first = deploy(release);
        expect(first.status, first.output).toBe(0);
        write(at(".env"), `APP_IMAGE=${image(B)}\n`);
        const same = deploy(release);
        expect(same.status, same.output).toBe(0);
        expect(oneOffs()).toEqual([]);
        expect(existsSync(at(".snapshots"))).toBe(false);
      });

      describe("when a database moves to another image (#766)", () => {
        const UP = "compose up -d --no-deps --wait db";

        it("takes the release's only snapshot before Compose recreates it", () => {
          runningA();
          const result = deploy(release, { MOVED: "db" });
          expect(result.status, result.output).toBe(0);
          expect(oneOffs()).toEqual([`db ${A}.partial rw`]);
          expect(callAt(" --entrypoint sh db ")).toBeLessThan(callAt(UP));
          expect(read(`.snapshots/${A}/db.dump`)).toBe("rows while A ran\n");
          expect(result.output).toContain(
            "OpsCrew took a snapshot of the data before this release, which starts these services on another image: db. A rollback to the previous version can restore it.",
          );
          expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        });

        it("takes one also when the app's own image stays", () => {
          runningA();
          write(at(".env"), `APP_IMAGE=${image(B)}\n`);
          const result = deploy(release, { MOVED: "db" });
          expect(result.status, result.output).toBe(0);
          expect(oneOffs()).toEqual([`db ${B}.partial rw`]);
        });

        it("takes none early on a first deploy, a rollback, or for a service without a container", () => {
          upload(release);
          setDb("rows\n");
          const first = deploy(release, { MOVED: "db" });
          expect(first.status, first.output).toBe(0);
          expect(oneOffs()).toEqual([]);

          runningA();
          const back = run(switchCommands(release, []), B, "rollback", { MOVED: "db" });
          expect(back.status, back.output).toBe(0);
          expect(oneOffs()).toEqual([]);
        });

        it("leaves out a service that this release adds, and copies the one that moves", () => {
          upload(fourDatabases);
          write(at(".env"), `APP_IMAGE=${image(A)}\n`);
          for (const service of ["db", "orders", "shopdb"]) setDb(`${service} rows\n`, service);
          const result = run(switchCommands(fourDatabases, []), B, "deploy", {
            MOVED: "orders",
            NO_CONTAINER: "docs",
          });
          expect(result.status, result.output).toBe(0);
          expect(oneOffs()).toEqual(
            ["db", "orders", "shopdb"].map((service) => `${service} ${A}.partial rw`),
          );
          expect(result.output).toContain("on another image: orders.");
        });

        it("stops with the old database running when the copy fails", () => {
          runningA();
          const result = deploy(release, { MOVED: "db", DUMP_FAIL: "db" });
          expect(result.status).toBe(1);
          expect(result.output).toContain(
            "::error::The snapshot of the data before this release failed, so the new version was not started and the previous version keeps serving.",
          );
          expect(result.output).not.toContain("row-value-from-the-database");
          expect(callAt(UP)).toBe(-1);
          expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
        });

        it("warns once and goes on with too little disk, but never moves pgvector without its snapshot", () => {
          const full = { MOVED: "db", DISK_TOTAL_KB: "5000000", DISK_FREE_KB: "900000" };
          runningA();
          const result = deploy(release, full);
          expect(result.status, result.output).toBe(0);
          expect(result.output.split("::warning::The disk that holds")).toHaveLength(2);
          expect(callAt(UP)).toBeGreaterThan(-1);
          expect(snapshots()).toEqual([]);

          rmSync(`${work}/docker.log`);
          const vector = DeployPlanSchema.parse({
            ...release,
            services: release.services.map((service) => ({
              ...service,
              options: { ...service.options, extensions: ["vector"] },
            })),
          });
          runningA(vector);
          const stopped = deploy(vector, full);
          expect(stopped.status).toBe(1);
          expect(stopped.output).toContain(
            "::error::OpsCrew could not take a snapshot before upgrading pgvector, so the database image was not changed and the previous version keeps serving.",
          );
          expect(callAt(UP)).toBe(-1);
        });

        it("starts a stopped service and copies it, also one that stays on its image (#773)", () => {
          runningA();
          const result = deploy(release, { MOVED: "db", HALTED: "db" });
          expect(result.status, result.output).toBe(0);
          expect(oneOffs()).toEqual([`db ${A}.partial rw`]);
          const start = callAt("compose up -d --no-deps --no-recreate --wait db");
          expect(start).toBeGreaterThan(-1);
          expect(start).toBeLessThan(callAt(" --entrypoint sh db "));
          expect(callAt(" --entrypoint sh db ")).toBeLessThan(callAt(UP));
          expect(result.output).not.toContain("::warning::");

          rmSync(`${work}/docker.log`);
          upload(fourDatabases);
          write(at(".env"), `APP_IMAGE=${image(A)}\n`);
          for (const service of ["db", "orders", "shopdb", "docs"]) setDb("rows\n", service);
          const both = run(switchCommands(fourDatabases, []), B, "deploy", {
            MOVED: "orders",
            HALTED: "docs",
          });
          expect(both.status, both.output).toBe(0);
          expect(oneOffs()).toEqual(
            ["db", "orders", "shopdb", "docs"].map((service) => `${service} ${A}.partial rw`),
          );
        });

        it.each([
          ["restarts again and again", "UNWELL"],
          ["is stopped and can't start", "BROKEN"],
        ])(
          "lets another image repair a database that %s, and copies it then (#773)",
          (_, state) => {
            for (const extensions of [[], ["vector"]]) {
              const plan = DeployPlanSchema.parse({
                ...release,
                services: release.services.map((service) => ({
                  ...service,
                  options: { ...service.options, extensions },
                })),
              });
              for (const running of [A, B]) {
                for (const name of ["docker.log", "started-db"]) {
                  rmSync(`${work}/${name}`, { force: true });
                }
                rmSync(at(".snapshots"), { recursive: true, force: true });
                runningA(plan);
                write(at(".env"), `APP_IMAGE=${image(running)}\n`);
                const result = deploy(plan, { MOVED: "db", [state]: "db" });
                expect(result.status, result.output).toBe(0);
                expect(result.output).toContain(
                  "::warning::db on the app's server isn't healthy, so OpsCrew can't copy its data before this release starts it.",
                );
                expect(oneOffs()).toEqual([`db ${running}.partial rw`]);
                expect(callAt(UP)).toBeGreaterThan(-1);
                expect(callAt(UP)).toBeLessThan(callAt(" --entrypoint sh db "));
                expect(result.output).toContain(
                  "OpsCrew took a snapshot of the data before this release",
                );
                expect(
                  result.output.includes("a rollback to the previous version can restore it"),
                ).toBe(running === A);
              }
            }
          },
        );

        it("copies the healthy services early, and all of them once the other is repaired (#773)", () => {
          upload(fourDatabases);
          write(at(".env"), `APP_IMAGE=${image(A)}\n`);
          const names = ["db", "orders", "shopdb", "docs"];
          for (const service of names) setDb(`${service} rows\n`, service);
          const result = run(switchCommands(fourDatabases, []), B, "deploy", {
            MOVED: "db docs",
            UNWELL: "docs",
          });
          expect(result.status, result.output).toBe(0);
          expect(oneOffs()).toEqual(
            [...names.slice(0, 3), ...names].map((service) => `${service} ${A}.partial rw`),
          );
          expect(snapshots()).toEqual([A]);
          for (const file of ["db.dump", "orders.dump", "shopdb.dump", "docs.dump"]) {
            expect(read(`.snapshots/${A}/${file}`), file).toBe(`${file.split(".")[0]} rows\n`);
          }
        });

        it("names the command that restores a snapshot of the same version", () => {
          runningA();
          write(at(".env"), `APP_IMAGE=${image(B)}\n`);
          const result = deploy(release, { MOVED: "db" });
          expect(result.output).toContain(
            "on another image: db. The app's version stays the same, so a rollback doesn't restore it: use opscrew restore with its id from opscrew snapshot list.",
          );
          expect(result.output).not.toContain("A rollback to the previous version can restore it");
        });

        it("counts a tag without a digest as moved when it names another build since (#773)", () => {
          runningA();
          const result = deploy(release, { RETAGGED: "db" });
          expect(result.status, result.output).toBe(0);
          expect(result.output).toContain("starts these services on another image: db.");
          expect(callAt(" --entrypoint sh db ")).toBeLessThan(callAt(UP));

          rmSync(`${work}/docker.log`);
          rmSync(at(".snapshots"), { recursive: true, force: true });
          runningA();
          const same = deploy(release, { TAGGED: "db" });
          expect(same.status, same.output).toBe(0);
          expect(same.output).not.toContain("on another image");
          expect(callAt(UP)).toBeLessThan(callAt(" --entrypoint sh db "));
        });

        it("counts no service as moved for the image of what it depends on (#773)", () => {
          runningA();
          const result = deploy(release);
          expect(result.status, result.output).toBe(0);
          expect(result.output).not.toContain("on another image");
          expect(callAt(UP)).toBeLessThan(callAt(" --entrypoint sh db "));
        });
      });

      it("warns and deploys without one when the disk has less than 1 GiB or 10% free", () => {
        for (const disk of [
          { DISK_TOTAL_KB: "5000000", DISK_FREE_KB: "900000" },
          { DISK_TOTAL_KB: "100000000", DISK_FREE_KB: "9000000" },
        ]) {
          rmSync(at(".snapshots"), { recursive: true, force: true });
          runningA();
          const result = deploy(release, disk);
          expect(result.status, result.output).toBe(0);
          expect(result.output).toContain(
            `::warning::The disk that holds ${appDir()} has less than 1 GiB or 10% free, so OpsCrew takes no snapshot of the data this time`,
          );
          expect(result.output).toContain(
            "deploy.keepSnapshots in opscrew/environments/staging/plan.yaml",
          );
          expect(snapshots()).toEqual([]);
          expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        }
        expect(oneOffs()).toEqual([]);
      });

      it("removes the partial snapshot when a dump leaves the disk too full, and deploys", () => {
        runningA();
        const result = deploy(release, { FILL_DISK: "1" });
        expect(result.status, result.output).toBe(0);
        expect(result.output).toContain("::warning::The disk that holds");
        expect(oneOffs()).toEqual([`db ${A}.partial rw`]);
        expect(snapshots()).toEqual([]);
        expect(callAt("run --rm --no-deps -T release")).toBeGreaterThan(-1);
      });

      it("deploys without one when a dump fails for want of room (#786)", () => {
        runningA();
        const result = deploy(release, { DUMP_FAIL: "db", FILL_DISK: "1" });
        expect(result.status, result.output).toBe(0);
        expect(result.output).toContain("The copy of db failed.");
        expect(result.output).toContain("::warning::The disk that holds");
        expect(snapshots()).toEqual([]);
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
      });

      it.each([
        ["from the start", true],
        ["from the first write on", false],
      ])("deploys without one on a disk nothing can be written to, %s (#786)", (_, full) => {
        runningA();
        fakeBin(work, { mkdir: FULL_MKDIR });
        if (full) write(`${work}/disk-full`, "");
        const result = deploy(release);
        expect(result.status, result.output).toBe(0);
        expect(result.output).toContain(
          `::warning::The disk that holds ${appDir()} has less than 1 GiB or 10% free, so OpsCrew takes no snapshot of the data this time`,
        );
        expect(existsSync(at(".snapshots"))).toBe(false);
        expect(oneOffs()).toEqual([]);
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
      });

      it("stops the deploy when a dump fails, naming the log and deploy.snapshots, printing none of it", () => {
        runningA();
        const result = deploy(release, { DUMP_FAIL: "db" });
        expect(result.status).toBe(1);
        expect(result.output).toContain(
          `::error::The snapshot of the data before this release failed, so the new version was not started and the previous version keeps serving. The copies' output stays on the server in ${appDir()}/.snapshots/snapshot.log (it can quote data from the database, so it is not printed here; opscrew/environments/staging/RUNBOOK.md has the SSH command). Fix its cause and push again, or set deploy.snapshots: false in opscrew/environments/staging/plan.yaml to deploy without snapshots.`,
        );
        expect(result.output).not.toContain("row-value-from-the-database");
        expect(read(".snapshots/snapshot.log")).toContain("row-value-from-the-database");
        expect(snapshots()).toEqual([]);
        expect(callAt("run --rm --no-deps -T release")).toBe(-1);
        expect(callAt("kamal-proxy deploy")).toBe(-1);
        expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
      });

      it("keeps the newest deploy.keepSnapshots snapshots, removing older ones and stale partials", () => {
        runningA();
        snapshot("1".repeat(64), "2026-11-01T10:00:00Z", { db: "1" });
        snapshot("2".repeat(64), "2026-11-02T10:00:00Z", { db: "2" });
        snapshot("3".repeat(64), "2026-11-03T10:00:00Z", { db: "3" });
        write(at(`.snapshots/${"4".repeat(64)}.partial/db.dump`), "half");
        expect(deploy(release).status).toBe(0);
        expect(snapshots()).toEqual(["2".repeat(64), "3".repeat(64), A].sort());

        // Each deploy uploads the snapshot script of its plan.
        write(at(".env"), `APP_IMAGE=${image(A)}\n`);
        const keepOne = withPlan(release, { deploy: { keepSnapshots: 1 } });
        upload(keepOne);
        expect(deploy(keepOne).status).toBe(0);
        expect(snapshots()).toEqual([A]);
      });

      it("replaces an earlier snapshot of the same version", () => {
        runningA();
        snapshot(A, "2026-11-01T10:00:00Z", { db: "older rows" });
        expect(deploy(release).status).toBe(0);
        expect(read(`.snapshots/${A}/db.dump`)).toBe("rows while A ran\n");
        expect(read(`.snapshots/${A}/taken`)).not.toContain("2026-11-01");
      });

      it("dumps and restores each of the four databases, every password staying in its container", () => {
        const secrets = Object.fromEntries(
          fourDatabases.services.map((service) => [
            service.name,
            {
              password: randomBytes(16).toString("hex"),
              "root-password": randomBytes(16).toString("hex"),
            },
          ]),
        );
        upload(fourDatabases, secrets);
        write(at(".env"), `APP_IMAGE=${image(A)}\n`);
        for (const service of ["db", "orders", "shopdb", "docs"])
          setDb(`${service} rows\n`, service);
        const result = run(switchCommands(fourDatabases, []), B, "deploy");
        expect(result.status, result.output).toBe(0);
        expect(oneOffs()).toEqual(
          ["db", "orders", "shopdb", "docs"].map((service) => `${service} ${A}.partial rw`),
        );
        for (const service of ["db", "orders", "shopdb", "docs"]) {
          expect(read(`.snapshots/${A}/${service}.dump`)).toBe(`${service} rows\n`);
        }
        const deployLog = read(".snapshots/snapshot.log") ?? "";

        // The rollback to A saves B's databases, then restores A's snapshot of each.
        for (const service of ["db", "orders", "shopdb", "docs"])
          setDb(`${service} newer\n`, service);
        approve(A, "snapshot");
        const back = run(switchCommands(fourDatabases, []), A, "rollback");
        expect(back.status, back.output).toBe(0);
        for (const service of ["db", "orders", "shopdb", "docs"]) {
          expect(db(service)).toBe(`${service} rows\n`);
          expect(read(`.snapshots/${B}/${service}.dump`)).toBe(`${service} newer\n`);
        }
        const passwords = Object.values(secrets).flatMap((values) => Object.values(values));
        const seen = [
          result.output,
          back.output,
          calls().join("\n"),
          deployLog,
          read(".snapshots/snapshot.log") ?? "",
        ];
        for (const password of passwords)
          for (const text of seen) expect(text).not.toContain(password);
      });
    });

    describe("in a rollback", () => {
      const rollback = (plan: DeployPlan = staging, env: Record<string, string> = {}) =>
        run(switchCommands(plan, []), A, "rollback", env);
      /** B runs on the database's newest rows; A's snapshot holds older ones. */
      const runningB = (plan: DeployPlan = staging) => {
        upload(plan);
        write(at(".env"), `APP_IMAGE=${image(B)}\n`);
        write(`${work}/containers-${APP}`, `c90 ${APP}-app-90 ${image(B)}\n`);
        mkdirSync(`${work}/routes`, { recursive: true });
        writeFileSync(`${work}/routes/${APP}`, `${APP}-app-90:3000\n`);
        setDb("rows of B\n");
        snapshot(A, "2026-11-05T09:30:00Z", { db: "rows of A\n" });
      };
      const STOP = `docker compose stop app worker cron`;
      const START = "docker compose start app worker cron";

      it("restores the snapshot with the approval: hold, stop, save, restore, recreate, resume", () => {
        runningB();
        approve(A, "snapshot");
        const result = rollback();
        expect(result.status, result.output).toBe(0);
        expect(existsSync(at(".rollback-database"))).toBe(false);
        expect(db()).toBe("rows of A\n");
        // The current database is saved under the running version first.
        expect(read(`.snapshots/${B}/db.dump`)).toBe("rows of B\n");
        expect(read(`.snapshots/${B}/taken`)).toMatch(TAKEN);
        expect(oneOffs()).toEqual([`db ${B}.partial rw`, `db ${A} ro`]);
        const order = [
          "kamal-proxy pause shop-staging --drain-timeout 30s --max-pause 90s",
          STOP,
          `${B}.partial:/snapshot:rw`,
          `${A}:/snapshot:ro`,
          "compose up -d --no-deps --remove-orphans app",
          "kamal-proxy deploy shop-staging",
          "kamal-proxy resume shop-staging",
        ].map(callAt);
        expect(order).toEqual([...order].sort((x, y) => x - y));
        expect(order[0]).toBeGreaterThan(-1);
        // The recreate switch, whatever deploy.strategy says, and no release command.
        expect(calls().join("\n")).not.toContain("--scale");
        expect(callAt("-T release")).toBe(-1);
        expect(paused()).toBe(false);
        expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
        expect(result.output).toContain(
          "OpsCrew restored the database from the snapshot taken 2026-11-05T09:30:00Z.",
        );
        // The marker that this run changed the database, for the workflow's rollback script.
        expect(read(".database.changed")).toBe(
          `target=${A}\nAPP_IMAGE=${image(B)}\nsaved=${B}\nchanged=1\n`,
        );
        if (!windows) expect(mode(".database.changed")).toBe("600");
        expect(result.output).not.toContain("row-value-from-the-database");
      });

      it("uses the approval once: the next rollback keeps the data", () => {
        runningB();
        approve(A, "snapshot");
        expect(rollback().status).toBe(0);
        write(at(".env"), `APP_IMAGE=${image(B)}\n`);
        setDb("rows of B again\n");
        rmSync(`${work}/docker.log`);
        const again = rollback();
        expect(again.status, again.output).toBe(0);
        expect(db()).toBe("rows of B again\n");
        expect(oneOffs()).toEqual([]);
      });

      it("keeps the data without an approval, as before", () => {
        runningB();
        const result = rollback();
        expect(result.status, result.output).toBe(0);
        expect(oneOffs()).toEqual([]);
        expect(callAt("kamal-proxy pause")).toBe(-1);
        expect(callAt("compose stop")).toBe(-1);
        expect(calls().join("\n")).toContain("--scale app=2 app");
        expect(db()).toBe("rows of B\n");
        expect(snapshots()).toEqual([A]);
        expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
        expect(result.output).not.toContain("::warning::");
      });

      it("removes an approval for another version with a note, and keeps the data", () => {
        runningB();
        approve(B, "snapshot");
        const result = rollback();
        expect(result.status, result.output).toBe(0);
        expect(result.output).toContain(
          "::warning::The approval to change the database on a rollback (.rollback-database on the server) is for another version, so OpsCrew removed it: this rollback keeps the database as it is.",
        );
        expect(existsSync(at(".rollback-database"))).toBe(false);
        expect(oneOffs()).toEqual([]);
        expect(db()).toBe("rows of B\n");
        expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
      });

      it("changes nothing, not even the image, with an approval for this version past its time or with another choice", () => {
        const expired =
          "::error::The one-time approval to restore or migrate the database on this rollback expired before the run started, so nothing was changed. Run opscrew rollback again.";
        const unusable =
          "::error::The one-time approval to change the database on this rollback (.rollback-database on the server) names a choice this server can't carry out, so nothing was changed. Run opscrew rollback again.";
        for (const [choice, seconds, said] of [
          ["snapshot", -1, expired],
          // An expiry of more than ten digits is none.
          ["snapshot", 100_000_000_000, expired],
          ["keep", 1800, unusable],
          // Down migrations only with app.migrations.
          ["migrations", 1800, unusable],
        ] as const) {
          rmSync(`${work}/docker.log`, { force: true });
          runningB();
          approve(A, choice, seconds);
          const result = rollback();
          expect(result.status).toBe(1);
          expect(result.output).toContain(said);
          expect(existsSync(at(".rollback-database"))).toBe(false);
          expect(
            calls().filter((call) => call.startsWith("docker compose") && !call.includes("logout")),
          ).toEqual([]);
          expect(db()).toBe("rows of B\n");
          expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
          expect(run(rollbackCommands(staging), A).stdout).toBe("unchanged");
        }
      });

      it("puts the current database back and starts the running version again when the restore fails", () => {
        runningB();
        approve(A, "snapshot");
        const result = rollback(staging, { RESTORE_FAIL: A });
        expect(result.status).toBe(1);
        expect(result.output).toContain(
          `::error::Restoring the snapshot of the database failed, so OpsCrew put the database back as it was before the rollback, and the running version starts again: the rollback changed nothing. The output of the dumps and restores stays on the server in ${appDir()}/.snapshots/snapshot.log (it can quote data from the database, so it is not printed here; opscrew/environments/staging/RUNBOOK.md has the SSH command).`,
        );
        expect(result.output).not.toContain("row-value-from-the-database");
        // The failed restore's lines survive the put-back's.
        expect(read(".snapshots/snapshot.log")).toContain(
          "restore failed at row-value-from-the-database",
        );
        expect(oneOffs()).toEqual([`db ${B}.partial rw`, `db ${A} ro`, `db ${B} ro`]);
        expect(db()).toBe("rows of B\n");
        expect(callAt(START)).toBeGreaterThan(callAt(`${B}:/snapshot:ro`));
        expect(callAt("compose up -d --no-deps --remove-orphans app")).toBe(-1);
        expect(paused()).toBe(false);
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        expect(existsSync(at(".database.changed"))).toBe(false);
        // The workflow's rollback step then finds .env unchanged.
        const back = run(rollbackCommands(staging), A);
        expect(back.stdout).toBe("unchanged");
      });

      it("starts no version on a database it could not put back, and the rollback step tries once more", () => {
        runningB();
        approve(A, "snapshot");
        const result = rollback(staging, { RESTORE_FAIL: `${A} ${B}` });
        expect(result.status).toBe(1);
        expect(result.output).toContain(
          `::error::Restoring the snapshot of the database failed, and putting the database back as it was before the rollback failed too, so it may be partly changed, and no version of the app starts on it. Its copy from before the rollback stays in ${appDir()}/.snapshots/${B}: the rollback step tries once more to restore it.`,
        );
        expect(callAt("compose start")).toBe(-1);
        expect(read(`.snapshots/${B}/db.dump`)).toBe("rows of B\n");
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        expect(read(".database.changed")).toContain("changed=1\n");
        // The trap still lets requests through.
        expect(paused()).toBe(false);

        // The rollback step's put-back fails too: it stops, starting nothing.
        write(at(".env.previous"), `APP_IMAGE=${image(B)}\n`);
        rmSync(`${work}/docker.log`);
        const again = run(rollbackCommands(staging), A, undefined, { RESTORE_FAIL: B });
        expect(again.status).toBe(1);
        expect(again.stdout).toBe("");
        expect(again.output).toContain(
          `::error::The earlier version failed after the rollback changed the database, and putting the database back as it was before the rollback failed, so it may be partly changed, and no version of the app starts on it. Its copy from before the rollback stays in ${appDir()}/.snapshots/${B}: restore it, then start the app.`,
        );
        expect(callAt("compose up")).toBe(-1);
        expect(paused()).toBe(false);

        // Once it can, the rollback step puts it back and starts the version that ran.
        const last = run(rollbackCommands(staging), A);
        expect(last.stdout).toBe("unchanged");
        expect(db()).toBe("rows of B\n");
        expect(existsSync(at(".database.changed"))).toBe(false);
      });

      it("changes nothing when saving the current database fails", () => {
        runningB();
        approve(A, "snapshot");
        const result = rollback(staging, { DUMP_FAIL: "db" });
        expect(result.status).toBe(1);
        expect(result.output).toContain(
          "::error::OpsCrew could not save the current database before changing it, so the rollback changed nothing and the running version starts again.",
        );
        expect(result.output).not.toContain("row-value-from-the-database");
        expect(oneOffs()).toEqual([`db ${B}.partial rw`]);
        expect(callAt(START)).toBeGreaterThan(callAt(STOP));
        expect(db()).toBe("rows of B\n");
        expect(snapshots()).toEqual([A]);
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        expect(existsSync(at(".database.changed"))).toBe(false);
        expect(paused()).toBe(false);
      });

      it("stops nothing when the disk is too full to save the current database first (#786)", () => {
        runningB();
        approve(A, "snapshot");
        const result = rollback(staging, { DISK_TOTAL_KB: "5000000", DISK_FREE_KB: "900000" });
        expect(result.status).toBe(1);
        expect(result.output).toContain(
          "::error::The server has too little free disk to save the current database before changing it, so the rollback changed nothing there. Free some space and run opscrew rollback again.",
        );
        expect(oneOffs()).toEqual([]);
        expect(callAt(STOP)).toBe(-1);
        expect(callAt("kamal-proxy pause")).toBe(-1);
        expect(db()).toBe("rows of B\n");
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        expect(existsSync(at(".database.changed"))).toBe(false);
        expect(run(rollbackCommands(staging), A).stdout).toBe("unchanged");
      });

      it("gives up, and starts the app again, when the copy of the current database fills the disk", () => {
        runningB();
        approve(A, "snapshot");
        const result = rollback(staging, { FILL_DISK: "1" });
        expect(result.status).toBe(1);
        expect(result.output).toContain(
          "::error::The server has too little free disk to save the current database before changing it, so the rollback changed nothing and the running version starts again. Free some space and run opscrew rollback again.",
        );
        expect(callAt(START)).toBeGreaterThan(callAt(STOP));
        expect(db()).toBe("rows of B\n");
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
      });

      it("counts the room without what an earlier copy left, which it removes (#786)", () => {
        runningB();
        approve(A, "snapshot");
        const left = at(`.snapshots/${C}.partial`);
        write(`${left}/db.dump`, "half");
        const result = rollback(staging, { FULL_WHILE: left });
        expect(result.status, result.output).toBe(0);
        expect(db()).toBe("rows of A\n");
        expect(existsSync(left)).toBe(false);
      });

      it.skipIf(windows)(
        "stops nothing when a full disk can't take the rollback's record (#786)",
        () => {
          runningB();
          approve(A, "snapshot");
          // The script removes an earlier run's record first; the next one meets a disk with no room.
          fakeBin(work, {
            rm: [
              "#!/bin/sh",
              '/bin/rm "$@" || exit 1',
              'if [ "$2" = .database.changed ] && [ ! -e "$WORK/full" ]; then touch "$WORK/full"; ln -s /dev/full .database.changed; fi',
            ].join("\n"),
          });
          const result = rollback(staging);
          expect(result.status).toBe(1);
          expect(result.output).toContain(
            "::error::OpsCrew could not write to the disk of the server, which may be full, so the rollback changed nothing there. Free some space and run opscrew rollback again.",
          );
          expect(callAt(STOP)).toBe(-1);
          expect(oneOffs()).toEqual([]);
          expect(db()).toBe("rows of B\n");
          expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
          expect(readdirSync(appDir())).not.toContain(".database.changed");
          expect(paused()).toBe(false);
        },
      );

      it("refuses before any change when the snapshot is not complete or .env names no other digest", () => {
        runningB();
        rmSync(at(`.snapshots/${A}/db.dump`));
        approve(A, "snapshot");
        const missing = rollback();
        expect(missing.status).toBe(1);
        expect(missing.output).toContain(
          "::error::The snapshot this rollback was approved to restore is no longer complete on the server (in .snapshots), so the rollback changed nothing.",
        );
        for (const env of [`APP_IMAGE=opscrew-local/shop:latest\n`, `APP_IMAGE=${image(A)}\n`]) {
          runningB();
          write(at(".env"), env);
          approve(A, "snapshot");
          const result = rollback();
          expect(result.status).toBe(1);
          expect(result.output).toContain(
            "::error::The server's .env names no other version by its image digest",
          );
        }
        expect(callAt("kamal-proxy pause")).toBe(-1);
        expect(callAt("compose stop")).toBe(-1);
        expect(oneOffs()).toEqual([]);
        expect(db()).toBe("rows of B\n");
      });

      it("runs the down migrations and puts the database back when they fail", () => {
        const knex = withMigrations(staging);
        runningB(knex);
        approve(A, "migrations");
        const result = rollback(knex);
        expect(result.status).toBe(1);
        expect(result.output).toContain(
          "::error::Migrating the database down failed, so OpsCrew put the database back as it was before the rollback",
        );
        expect(oneOffs()).toEqual([`db ${B}.partial rw`, `db ${B} ro`]);
        expect(db()).toBe("rows of B\n");
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
      });

      it("saves the current database first with snapshots off too, and puts it back when the step fails", () => {
        const off = withMigrations(withPlan(staging, { deploy: { snapshots: false } }));
        runningB(off);
        approve(A, "migrations");
        const result = rollback(off);
        expect(result.status).toBe(1);
        expect(oneOffs()).toEqual([`db ${B}.partial rw`, `db ${B} ro`]);
        expect(result.output).toContain(
          "::error::Migrating the database down failed, so OpsCrew put the database back as it was before the rollback",
        );
        expect(db()).toBe("rows of B\n");
      });

      it("says no copy was saved when the app has no database the step can dump", () => {
        const knex = withMigrations(
          inEnvironment(testPlan({ postgres: false }), { name: "staging" }),
        );
        upload(knex);
        write(at(".env"), `APP_IMAGE=${image(B)}\n`);
        write(`${work}/containers-${APP}`, `c90 ${APP}-app-90 ${image(B)}\n`);
        approve(A, "migrations");
        const result = rollback(knex);
        expect(result.status).toBe(1);
        expect(result.output).toContain(
          "::error::Migrating the database down failed, and no copy of the database from before the rollback was saved (OpsCrew saves only the PostgreSQL, MySQL, MariaDB, MongoDB and SQLite databases on the app's server), so the database may be partly changed; the running version starts again.",
        );
        expect(oneOffs()).toEqual([]);
        expect(callAt("docker compose start app")).toBeGreaterThan(-1);
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        expect(existsSync(at(".database.changed"))).toBe(false);
        // Restoring a snapshot is no choice there.
        approve(A, "snapshot");
        expect(rollback(knex).output).toContain("names a choice this server can't carry out");
      });
    });

    describe("when the earlier version fails after the database step", () => {
      const rollback = (env: Record<string, string> = {}) =>
        run(switchCommands(staging, []), A, "rollback", env);
      const back = () => run(rollbackCommands(staging), A);
      /** B runs; A's snapshot holds older rows; the rollback to A is approved. */
      const approved = () => {
        upload(staging);
        write(at(".env"), `APP_IMAGE=${image(B)}\n`);
        write(at(".env.previous"), `APP_IMAGE=${image(B)}\n`);
        write(`${work}/containers-${APP}`, `c90 ${APP}-app-90 ${image(B)}\n`);
        mkdirSync(`${work}/routes`, { recursive: true });
        writeFileSync(`${work}/routes/${APP}`, `${APP}-app-90:3000\n`);
        setDb("rows of B\n");
        snapshot(A, "2026-11-05T09:30:00Z", { db: "rows of A\n" });
        approve(A, "snapshot");
      };
      /** The marker of a database step that saved B's database, as the start script leaves it. */
      const MARKER = `target=${A}\nAPP_IMAGE=${image(B)}\nsaved=${B}\nchanged=1\n`;
      const routedImage = () => {
        const name = readFileSync(`${work}/routes/${APP}`, "utf8").trim().split(":")[0];
        return readFileSync(`${work}/containers-${APP}`, "utf8")
          .split("\n")
          .find((line) => line.split(" ")[1] === name)
          ?.split(" ")[2];
      };

      it("puts the database back before the version that ran starts again, when its health check fails", () => {
        approved();
        const start = rollback({ UNHEALTHY: image(A) });
        expect(start.status).toBe(1);
        expect(db()).toBe("rows of A\n");
        expect(read(".database.changed")).toBe(MARKER);
        rmSync(`${work}/docker.log`);
        const result = back();
        expect(result.status, result.output).toBe(0);
        expect(result.stdout).toBe("restored");
        expect(result.output).toContain(
          "The earlier version failed after the rollback changed the database, so OpsCrew put the database back as it was before the rollback.",
        );
        expect(db()).toBe("rows of B\n");
        const order = [
          "kamal-proxy pause",
          "compose stop app worker cron",
          `${B}:/snapshot:ro`,
          "compose up -d --no-deps --remove-orphans app",
          "kamal-proxy deploy",
          "kamal-proxy resume",
        ].map(callAt);
        expect(order).toEqual([...order].sort((x, y) => x - y));
        expect(order[0]).toBeGreaterThan(-1);
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        expect(routedImage()).toBe(image(B));
        expect(existsSync(at(".database.changed"))).toBe(false);
        expect(paused()).toBe(false);
      });

      it("puts it back when the check from outside fails after the start script finished", () => {
        approved();
        expect(rollback().status).toBe(0);
        expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
        const result = back();
        expect(result.stdout).toBe("restored");
        expect(db()).toBe("rows of B\n");
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
      });

      it("starts the version .env names again when the start script stopped before the switch", () => {
        approved();
        write(at(".database.changed"), MARKER);
        setDb("half restored\n");
        snapshot(B, "2026-11-06T10:00:00Z", { db: "rows of B\n" });
        const result = back();
        expect(result.status, result.output).toBe(0);
        expect(result.stdout).toBe("unchanged");
        expect(db()).toBe("rows of B\n");
        expect(callAt("compose up -d --no-deps --remove-orphans app")).toBeGreaterThan(
          callAt(`${B}:/snapshot:ro`),
        );
        expect(routedImage()).toBe(image(B));
        expect(existsSync(at(".database.changed"))).toBe(false);
      });

      it("starts the version that ran again, restoring nothing, when the run stopped before step 4", () => {
        approved();
        const killed = rollback({ KILL_AT_STOP: "1" });
        expect(killed.status).not.toBe(0);
        expect(read(".database.changed")).toBe(
          `target=${A}\nAPP_IMAGE=${image(B)}\nsaved=\nchanged=0\n`,
        );
        expect(paused()).toBe(true);
        rmSync(`${work}/docker.log`);
        const result = back();
        expect(result.status, result.output).toBe(0);
        expect(result.stdout).toBe("unchanged");
        expect(oneOffs()).toEqual([]);
        expect(db()).toBe("rows of B\n");
        expect(callAt("compose up -d --no-deps --remove-orphans app")).toBeGreaterThan(
          callAt("compose stop app worker cron"),
        );
        expect(routedImage()).toBe(image(B));
        expect(existsSync(at(".database.changed"))).toBe(false);
        expect(paused()).toBe(false);
      });

      it("ignores an earlier run's marker: for another version, or not this run's .env.previous", () => {
        approved();
        expect(rollback().status).toBe(0);
        expect(db()).toBe("rows of A\n");
        // A later run of another image that never reached its start script.
        rmSync(`${work}/docker.log`);
        const other = run(rollbackCommands(staging), C);
        expect(other.stdout).toBe("unchanged");
        expect(oneOffs()).toEqual([]);
        expect(db()).toBe("rows of A\n");
        expect(existsSync(at(".database.changed"))).toBe(false);
        // The same target, but .env.previous names a version the marker didn't record.
        write(at(".database.changed"), MARKER);
        write(at(".env.previous"), `APP_IMAGE=${image(C)}\n`);
        const stale = back();
        expect(stale.stdout).toBe("restored");
        expect(oneOffs()).toEqual([]);
        expect(db()).toBe("rows of A\n");
        expect(read(".env")).toBe(`APP_IMAGE=${image(C)}\n`);
      });

      it("says the database stays as the step left it when no copy was saved", () => {
        approved();
        write(at(".env"), `APP_IMAGE=${image(A)}\n`);
        write(at(".database.changed"), `target=${A}\nAPP_IMAGE=${image(B)}\nsaved=\nchanged=1\n`);
        setDb("rows of A\n");
        const result = back();
        expect(result.stdout).toBe("restored");
        expect(result.output).toContain(
          "::warning::The earlier version failed after the rollback changed the database, and no copy of the database from before the rollback was saved, so it stays as the rollback left it while the version that ran before starts again. The next deploy's release command migrates it up again.",
        );
        expect(oneOffs()).toEqual([]);
        expect(db()).toBe("rows of A\n");
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
      });

      it("removes an earlier run's marker at every start, so a later failure restores nothing", () => {
        approved();
        rmSync(at(".rollback-database"));
        write(at(".database.changed"), MARKER);
        const push = run(switchCommands(staging, []), A, "deploy", { UNHEALTHY: image(A) });
        expect(push.status).toBe(1);
        expect(existsSync(at(".database.changed"))).toBe(false);
        rmSync(`${work}/docker.log`);
        back();
        expect(oneOffs()).toEqual([]);
      });

      it("serialises the two scripts: the start script holds the app's lock from its first lines, the rollback script takes it before reading anything", () => {
        const start = switchCommands(staging, []);
        const cd = start.indexOf('cd "$APPS_DIR"/shop-staging');
        expect(start.slice(cd + 1, cd + 5)).toEqual([
          'if [ "${OPSCREW_CONTROLLER_ROLLBACK:-}" != 1 ] || [ "${2:-deploy}" != rollback ]; then',
          "  exec 7> .start.lock",
          "  flock 7",
          "fi",
        ]);
        const script = rollbackCommands(staging);
        const lock = script.indexOf("exec 7> .start.lock");
        expect(script[lock - 1]).toBe('cd "$APPS_DIR"/shop-staging');
        expect(script[lock + 1]).toMatch(/^flock -w 900 7 \|\| \{ echo '::error::/);
        const reads = script.findIndex((line) => /\.database\.changed|\.env\b/.test(line));
        expect(reads).toBeGreaterThan(lock + 1);

        approved();
        expect(rollback().status).toBe(0);
        expect(calls()[0]).toBe("flock 7");
        rmSync(`${work}/docker.log`);
        back();
        expect(calls()[0]).toBe("flock -w 900 7");
      });

      it("changes nothing when the start script still holds the lock after 15 minutes", () => {
        approved();
        write(at(".database.changed"), MARKER);
        const result = run(rollbackCommands(staging), A, undefined, { FLOCK_BUSY: "1" });
        expect(result.status).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.output).toContain(
          "::error::The start script of this run is still running on the server after 15 minutes, so the rollback step changed nothing. Check the app on the server (opscrew/environments/staging/RUNBOOK.md has the SSH command), then run the deploy or opscrew rollback again.",
        );
        expect(calls()).toEqual(["flock -w 900 7", ""]);
        expect(read(".database.changed")).toBe(MARKER);
        expect(db()).toBe("rows of B\n");
      });
    });

    describe("with every kind of data (US7)", () => {
      /**
       * `shop` in staging on SQLite with PostgreSQL `db`, a Valkey queue and the stop-only Kafka,
       * which the release snapshot copies (`deploy.snapshotStop`), and RabbitMQ (`mq`), which it
       * leaves out.
       */
      const base = withSqlite(
        withBuild(
          inEnvironment(
            withServices([
              { kind: "postgres", name: "db" },
              { kind: "valkey", name: "queue", options: { mode: "queue" } },
              { kind: "kafka", name: "kafka" },
              { kind: "rabbitmq", name: "mq" },
            ]),
            { name: "staging" },
          ),
          "generated-dockerfile",
        ),
      );
      const every = DeployPlanSchema.parse({
        ...base,
        deploy: { ...base.deploy, snapshotStop: ["kafka"] },
      });
      const PARTS = ["db", "queue", "kafka", "mq", "sqlite"];
      const FILES = ["db.dump", "queue.rdb", "kafka.tar", "sqlite.tar"];
      const each = (content: string) => {
        for (const part of PARTS) setDb(`${part} ${content}\n`, part);
      };
      /** A's release snapshot, taken by the deploy of B, then B's newer data. */
      const deployedB = () => {
        upload(every);
        write(at(".env"), `APP_IMAGE=${image(A)}\n`);
        each("rows of A");
        const deployed = run(switchCommands(every, []), B, "deploy");
        expect(deployed.status, deployed.output).toBe(0);
        each("rows of B");
        rmSync(`${work}/docker.log`);
        return deployed;
      };

      it("copies every kind before a release, stop-only ones only in deploy.snapshotStop", () => {
        const deployed = deployedB();
        for (const file of FILES) {
          expect(read(`.snapshots/${A}/${file}`)).toBe(`${file.split(".")[0]} rows of A\n`);
        }
        expect(existsSync(at(`.snapshots/${A}/mq.tar`))).toBe(false);
        const about = JSON.parse(read(`.snapshots/${A}/about.json`) ?? "");
        expect(about).toMatchObject({ id: A, kind: "release", version: `sha256:${A}` });
        expect(about.services.map((s: { name: string; skipped?: true }) => s)).toContainEqual({
          name: "mq",
          kind: "rabbitmq",
          skipped: true,
        });
        expect(deployed.output).toContain(
          "mq was left out of the snapshot before this release: it must stop for its copy.",
        );
        expect(deployed.output).toContain(
          "OpsCrew took a snapshot of the data before this release",
        );
      });

      it.each([
        ["", {}],
        [", which this release moves to another image", { MOVED: "kafka" }],
      ])(
        "stops the deploy, naming it, when a stopped service does not start again on a full disk%s (#786)",
        (_, moved) => {
          upload(every);
          write(at(".env"), `APP_IMAGE=${image(A)}\n`);
          each("rows of A");
          const result = run(switchCommands(every, []), B, "deploy", {
            ...moved,
            DUMP_FAIL: "kafka",
            FILL_DISK: "kafka",
            START_FAIL: "kafka",
          });
          expect(result.status, result.output).toBe(1);
          expect(result.output).toContain("kafka did not start again after its copy.");
          expect(result.output).toContain(
            "::error::The snapshot of the data before this release failed, so the new version was not started and the previous version keeps serving.",
          );
          expect(result.output).not.toContain("::warning::The disk that holds");
          expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
        },
      );

      it("refuses a rollback, naming it, when a stopped service does not start again on a full disk (#786)", () => {
        deployedB();
        approve(A, "snapshot");
        const result = run(switchCommands(every, []), A, "rollback", {
          DUMP_FAIL: "kafka",
          FILL_DISK: "kafka",
          START_FAIL: "kafka",
        });
        expect(result.status, result.output).toBe(1);
        expect(result.output).toContain("kafka did not start again after its copy.");
        expect(result.output).toContain(
          "::error::OpsCrew could not save the current database before changing it, so the rollback changed nothing and the running version starts again.",
        );
        expect(callAt("compose start app")).toBeGreaterThan(callAt("compose stop app"));
        for (const part of PARTS) expect(db(part)).toBe(`${part} rows of B\n`);
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
      });

      it("restores every kind on a rollback, after copying each under the running version", () => {
        deployedB();
        approve(A, "snapshot");
        const result = run(switchCommands(every, []), A, "rollback");
        expect(result.status, result.output).toBe(0);
        for (const part of ["db", "queue", "kafka", "sqlite"]) {
          expect(db(part)).toBe(`${part} rows of A\n`);
        }
        expect(db("mq")).toBe("mq rows of B\n");
        for (const file of FILES) {
          expect(read(`.snapshots/${B}/${file}`)).toBe(`${file.split(".")[0]} rows of B\n`);
        }
        const order = [
          "compose stop app",
          `${B}.partial:/snapshot:rw --entrypoint sh db `,
          "docker compose stop -t 120 kafka",
          `${A}:/snapshot:ro --entrypoint sh db `,
          "appendonly.aof.1.base.rdb",
          "kamal-proxy deploy shop-staging",
        ].map(callAt);
        expect(order).toEqual([...order].sort((x, y) => x - y));
        expect(order.every((index) => index > -1)).toBe(true);
      });

      it("keeps the queues the approval names as they are, and restores the rest", () => {
        deployedB();
        approve(A, "snapshot", 1800, ["queue", "kafka"]);
        const result = run(switchCommands(every, []), A, "rollback");
        expect(result.status, result.output).toBe(0);
        for (const part of ["db", "sqlite"]) expect(db(part)).toBe(`${part} rows of A\n`);
        for (const part of ["queue", "kafka", "mq"]) expect(db(part)).toBe(`${part} rows of B\n`);
        // The copy under the running version holds only what the restore changes.
        expect(snapshots()).toContain(B);
        expect(existsSync(at(`.snapshots/${B}/db.dump`))).toBe(true);
        expect(existsSync(at(`.snapshots/${B}/queue.rdb`))).toBe(false);
        expect(existsSync(at(`.snapshots/${B}/kafka.tar`))).toBe(false);
        expect(callAt("docker compose stop -t 120 kafka")).toBe(-1);
        expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
      });

      it("changes nothing with an approval that keeps a service that isn't one of the app's queues", () => {
        deployedB();
        for (const kept of [["db"], ["queue", "db"], ["queue;id"]]) {
          approve(A, "snapshot", 1800, kept);
          const result = run(switchCommands(every, []), A, "rollback");
          expect(result.status).toBe(1);
          expect(result.output).toContain(
            "::error::The one-time approval to change the database on this rollback (.rollback-database on the server) keeps a service that isn't one of the app's queues, so nothing was changed.",
          );
          for (const part of PARTS) expect(db(part)).toBe(`${part} rows of B\n`);
          expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
          expect(existsSync(at(ROLLBACK_APPROVAL_FILE))).toBe(false);
        }
        expect(callAt("compose stop app")).toBe(-1);
      });

      it("puts every kind back when the restore fails", () => {
        deployedB();
        approve(A, "snapshot");
        const result = run(switchCommands(every, []), A, "rollback", { RESTORE_FAIL: A });
        expect(result.status).toBe(1);
        for (const part of PARTS) expect(db(part)).toBe(`${part} rows of B\n`);
        expect(result.output).toContain(
          "failed, so OpsCrew put the database back as it was before the rollback",
        );
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
      });

      it.each([
        ["when the restore fails", { RESTORE_FAIL: A }],
        ["when the earlier version fails after it", { UNHEALTHY: image(A) }],
      ])("puts a SQLite volume that was empty before back to empty %s (#571)", (_when, env) => {
        deployedB();
        setDb("", "sqlite");
        write(at(".env.previous"), `APP_IMAGE=${image(B)}\n`);
        approve(A, "snapshot");
        const result = run(switchCommands(every, []), A, "rollback", env);
        // The workflow's next step puts back what the earlier version ran on.
        if ("UNHEALTHY" in env) {
          const back = run(rollbackCommands(every), A);
          expect(back.stdout, result.output + back.output).toBe("restored");
        } else expect(result.status).toBe(1);
        for (const part of ["db", "queue", "kafka"]) expect(db(part)).toBe(`${part} rows of B\n`);
        expect(db("sqlite")).toBe("");
        expect(result.output).not.toContain("failed too");
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
      });
    });

    describe("with snapshots off and no approval", () => {
      const base = withProcesses(withPlan(testPlan(), { releaseCommand: "npm run migrate" }), {
        workers: [{ name: "worker", command: "node worker.js" }],
      });
      const prod = withPlan(base, { deploy: { snapshots: false } });
      const off = withPlan(inEnvironment(base, { name: "staging" }), {
        deploy: { snapshots: false },
      });

      it("deploys and rolls back as before: no one-off but the release, no hold of a rolling app", () => {
        for (const plan of [prod, off]) {
          /** A server where version A runs, as the fakes have it before any call. */
          const fresh = () => {
            for (const name of readdirSync(work)) {
              if (name !== "bin") rmSync(join(work, name), { recursive: true, force: true });
            }
            upload(plan);
            write(`${appsDir()}/${plan.app.name}/.env`, `APP_IMAGE=${image(A)}\n`);
          };
          fresh();
          const deployed = run(switchCommands(plan, []), B, "deploy");
          expect(deployed.status, deployed.output).toBe(0);
          const deployCalls = calls();
          fresh();
          const rolledBack = run(switchCommands(plan, []), B, "rollback");
          expect(rolledBack.status, rolledBack.output).toBe(0);
          // A rollback makes a deploy's calls without the release command (and inspects the local
          // image instead of pulling when the target digest is already present on the server).
          expect(calls()).toEqual(
            deployCalls
              .filter((call) => !/-T release$|compose\.service=release /.test(call))
              .map((call) =>
                call === "docker compose pull" ? `docker image inspect ${image(B)}` : call,
              ),
          );
          for (const call of deployCalls) {
            expect(call).not.toMatch(
              / --entrypoint sh | compose stop | compose start |kamal-proxy pause/,
            );
          }
          expect(existsSync(`${appsDir()}/${plan.app.name}/.snapshots`)).toBe(false);
        }
      });
    });

    describe("with only one kind of data (US7)", () => {
      const sqliteOnly = withSqlite(
        withBuild(inEnvironment(withServices([]), { name: "staging" }), "generated-dockerfile"),
      );
      const valkeyOnly = inEnvironment(
        withServices([{ kind: "valkey", name: "queue", options: { mode: "queue" } }]),
        { name: "staging" },
      );
      const filesOnly = withFiles(plainPhp(inEnvironment(withServices([]), { name: "staging" })));
      for (const [label, plan, part, kind, file] of [
        ["SQLite", sqliteOnly, "sqlite", "sqlite", "sqlite.tar"],
        ["Valkey", valkeyOnly, "queue", "valkey", "queue.rdb"],
        ["a kept folder", filesOnly, "files", "files", "files.tar"],
      ] as const) {
        it(`snapshots an app with only ${label} before its release, and a rollback restores it`, () => {
          upload(plan);
          write(at(".env"), `APP_IMAGE=${image(A)}\n`);
          setDb(`${part} rows of A\n`, part);
          const deployed = run(switchCommands(plan, []), B, "deploy");
          expect(deployed.status, deployed.output).toBe(0);
          expect(deployed.output).toContain(
            "OpsCrew took a snapshot of the data before this release",
          );
          expect(read(`.snapshots/${A}/${file}`)).toBe(`${part} rows of A\n`);
          expect(JSON.parse(read(`.snapshots/${A}/about.json`) ?? "")).toMatchObject({
            id: A,
            kind: "release",
            version: `sha256:${A}`,
            services: [{ name: part, kind, file }],
          });

          setDb(`${part} rows of B\n`, part);
          approve(A, "snapshot");
          const back = run(switchCommands(plan, []), A, "rollback");
          expect(back.status, back.output).toBe(0);
          expect(db(part)).toBe(`${part} rows of A\n`);
          // The copy just before the restore, under the version that ran.
          expect(read(`.snapshots/${B}/${file}`)).toBe(`${part} rows of B\n`);
          expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
          expect(paused()).toBe(false);
        });
      }

      it("changes nothing when the approval keeps the only part, a queue, and switches", () => {
        upload(valkeyOnly);
        write(at(".env"), `APP_IMAGE=${image(A)}\n`);
        setDb("queue rows of A\n", "queue");
        expect(run(switchCommands(valkeyOnly, []), B, "deploy").status).toBe(0);
        setDb("queue rows of B\n", "queue");
        approve(A, "snapshot", 1800, ["queue"]);
        const back = run(switchCommands(valkeyOnly, []), A, "rollback");
        expect(back.status, back.output).toBe(0);
        expect(back.output).toContain(
          "OpsCrew kept the data on the server as it is: the rollback keeps the app's queues.",
        );
        expect(back.output).not.toContain("OpsCrew restored the database");
        expect(db("queue")).toBe("queue rows of B\n");
        expect(existsSync(at(`.snapshots/${B}/queue.rdb`))).toBe(false);
        expect(read(".database.changed")).toBe(
          `target=${A}\nAPP_IMAGE=${image(B)}\nsaved=\nchanged=0\n`,
        );
        expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
      });

      it.each([
        ["the kept folder", filesOnly, "files"],
        ["SQLite", sqliteOnly, "sqlite"],
      ] as const)(
        "skips %s while its volume does not exist yet: the deploy that adds it goes on",
        (_label, plan, part) => {
          upload(plan);
          write(at(".env"), `APP_IMAGE=${image(A)}\n`);
          const deployed = run(switchCommands(plan, []), B, "deploy", { NO_VOLUME: part });
          expect(deployed.status, deployed.output).toBe(0);
          expect(JSON.parse(read(`.snapshots/${A}/about.json`) ?? "").services).toEqual([
            { name: part, kind: part, skipped: true },
          ]);
          expect(existsSync(at(`.snapshots/${A}/${part}.tar`))).toBe(false);
        },
      );

      it("still refuses to restore the kept folder without its volume", () => {
        upload(filesOnly);
        write(at(".env"), `APP_IMAGE=${image(A)}\n`);
        setDb("files rows of A\n", "files");
        const deployed = run(switchCommands(filesOnly, []), B, "deploy");
        expect(deployed.status, deployed.output).toBe(0);
        expect(read(`.snapshots/${A}/files.tar`)).toBe("files rows of A\n");
        setDb("files rows of B\n", "files");
        const restore = [`cd "${appDir()}"`, SNAPSHOT_FUNCTIONS, `snapshot_restore ${A} files`];
        const missing = run(restore, B, undefined, { NO_VOLUME: "files" });
        expect(missing.status).toBe(1);
        expect(db("files")).toBe("files rows of B\n");
        expect(run(restore, B).status).toBe(0);
        expect(db("files")).toBe("files rows of A\n");
      });
    });
  },
);

/** Whether bash runs here, as on GitHub's machines, for the steps of the workflow itself. */
const BASH_WORKS = (() => {
  try {
    return spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8" }).stdout?.trim() === "ok";
  } catch {
    return false;
  }
})();

/*
 * The workflow's own steps for databases on extra servers (US7, plan.md D7, D13), in bash against
 * three fake servers. `ssh` joins its words with spaces and runs them with `sh` locally, as a real
 * server's shell reads them, with /srv mapped to the app's server's folders under $WORK and each
 * extra server's under $WORK/<name>-host, and its private address as PRIVATE_ADDRESS; `scp` only
 * logs. The servers share the fake `docker`, whose data are the files $WORK/db-<service>.
 */
describe.skipIf(!shWorks() || !BASH_WORKS)(
  "the release snapshot with databases on extra servers",
  { timeout: 300_000 },
  () => {
    const APP_HOST = "203.0.113.10";
    const HOSTS = { data: "203.0.113.20", more: "203.0.113.21" } as const;
    const base = splitPlan();
    const network = base.network as NonNullable<DeployPlan["network"]>;
    const data = (base.servers ?? []).find((server) => server.name === "data");
    /**
     * `shop` in staging with nothing on its own server, PostgreSQL `db` on the server `data` and
     * MongoDB `docs` on the server `more` (`app.migrations` with `migrations`).
     */
    const planOf = (o: { migrations?: boolean } = {}) =>
      inEnvironment(
        DeployPlanSchema.parse({
          ...base,
          app:
            o.migrations === true
              ? {
                  ...base.app,
                  releaseCommand: "npx knex migrate:latest",
                  migrations: {
                    tool: "knex",
                    status: "npx knex migrate:list",
                    down: "npx knex migrate:down",
                  },
                }
              : base.app,
          services: base.services
            .filter((service) => service.name === "db" || service.name === "docs")
            .map((service) =>
              service.name === "docs"
                ? { ...service, server: "more", options: { replicaSet: false } }
                : service,
            ),
          servers: [data, { ...data, name: "more" }],
          network: {
            ...network,
            members: network.members.map((member) =>
              member.name === "box-2" ? { ...member, name: "more" } : member,
            ),
            devices: [],
            grants: [],
          },
        }),
        { name: "staging" },
      );
    const plan = planOf();
    const hostDir = (server: "data" | "more") => `${work}/${server}-host/srv/apps/${APP}`;
    const on = (server: "data" | "more", name: string) => `${hostDir(server)}/${name}`;
    const readOn = (server: "data" | "more", name: string) =>
      existsSync(on(server, name)) ? readFileSync(on(server, name), "utf8") : undefined;

    type Step = { id?: string; name?: string; run?: string };
    const stepsOf = (p: DeployPlan) => {
      const steps: Step[] = parse(workflowWithScripts(p, testContext()).content).jobs.deploy.steps;
      const script = (find: (step: Step) => boolean) => {
        const found = steps.find(find)?.run;
        if (found === undefined) throw new Error("The workflow has no such step.");
        return found;
      };
      return {
        outgoing: script((step) => step.id === "outgoing"),
        data: script((step) => step.name === "Update the services on the server data"),
        more: script((step) => step.name === "Update the services on the server more"),
        others: script((step) => step.id === "others"),
        start: script((step) => step.id === "start"),
        rollback: script((step) => step.name?.startsWith("Roll back") === true),
        running: script(
          (step) => step.name === "Record the running version on the app's other servers",
        ),
        forget: script((step) => step.name === "Forget the app's hold for its other servers"),
      };
    };
    const STEPS = stepsOf(plan);

    const PRELUDE = [
      'export PATH="$(cd "$WORK/bin" && pwd):$PATH"',
      "export STEP_PID=$$",
      "ssh() {",
      '  while [[ "$1" != deploy@* ]]; do shift; done',
      '  local host="${1#deploy@}" root="$WORK" private=""',
      "  shift",
      `  if [[ "$host" == ${HOSTS.data} ]]; then root="$WORK/data-host"; private=10.200.4.2; fi`,
      `  if [[ "$host" == ${HOSTS.more} ]]; then root="$WORK/more-host"; private=10.200.4.3; fi`,
      '  echo "ssh $host $*" >> "$WORK/ssh.log"',
      // A server DOWN names doesn't answer.
      '  if [[ " ${DOWN:-} " == *" $host "* ]]; then echo "ssh: connect to host $host port 22: Connection refused" >&2; return 255; fi',
      // As a real server: the words joined with spaces, read again by its shell.
      '  PRIVATE_ADDRESS="$private" OPSCREW_APPS_DIR="$root/srv/apps" OPSCREW_EDGE_DIR="$root/srv/edge" sh -c "${*//\\/srv\\//$root/srv/}"',
      "}",
      'scp() { echo "scp $*" >> "$WORK/scp.log"; }',
    ].join("\n");

    /** Runs a step's script in bash from a file, as GitHub Actions does; its outputs, by name. */
    function step(text: string, env: Record<string, string>) {
      const file = join(work, "step.sh");
      const outputs = join(work, "outputs");
      writeFileSync(file, `${PRELUDE}\n${text}`);
      rmSync(outputs, { force: true });
      mkdirSync(join(work, "repo"), { recursive: true });
      mkdirSync(join(work, "tmp"), { recursive: true });
      const result = spawnSync("bash", [file], {
        cwd: join(work, "repo"),
        env: {
          ...process.env,
          WORK: work,
          HOST: APP_HOST,
          SERVER_HOST_DATA: HOSTS.data,
          SERVER_HOST_MORE: HOSTS.more,
          GITHUB_ACTOR: "octocat",
          GITHUB_OUTPUT: outputs,
          RUNNER_TEMP: join(work, "tmp"),
          REGISTRY_TOKEN: "registry-token-placeholder",
          SECRET_ROW: "row-value-from-the-database",
          GITHUB_RUN_ID: "4242",
          GITHUB_RUN_ATTEMPT: "1",
          // The start step's outcome, which the workflow gives the rollback step.
          STARTED: "failure",
          ...env,
        },
        encoding: "utf8",
        timeout: 60_000,
      });
      const said = existsSync(outputs) ? readFileSync(outputs, "utf8") : "";
      return {
        status: result.status,
        output: `${result.stdout}${result.stderr}`,
        outputs: Object.fromEntries(
          said
            .split("\n")
            .filter(Boolean)
            .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
        ),
      };
    }

    /** The one-time approval of `choice` for `hex` on the app's server and the extra `servers`. */
    const approve = (
      hex: string,
      o: {
        choice?: "snapshot" | "migrations";
        seconds?: number;
        servers?: ("data" | "more")[];
        kept?: string[];
      } = {},
    ) => {
      const expiry = Math.floor(Date.now() / 1000) + (o.seconds ?? 1800);
      const line = `${rollbackApprovalLine(hex, o.choice ?? "snapshot", expiry, o.kept)}\n`;
      write(at(ROLLBACK_APPROVAL_FILE), line);
      for (const server of o.servers ?? (["data", "more"] as const)) {
        write(on(server, ROLLBACK_APPROVAL_FILE), line);
      }
    };

    /**
     * The steps of a run that deploys `to` from the version that runs (`.env` on the app's server),
     * up to the upload: the version read there, then each extra server's update.
     */
    function deploy(
      to: string,
      mode: "deploy" | "rollback",
      env: Record<string, string> = {},
      steps = STEPS,
    ) {
      const outgoing = step(steps.outgoing, {});
      expect(outgoing.status, outgoing.output).toBe(0);
      const running = outgoing.outputs.image ?? "";
      const common = { IMAGE: image(to), RUNNING: running, MODE: mode, ...env };
      for (const [server, text] of [
        ["data", steps.data],
        ["more", steps.more],
      ] as const) {
        const updated = step(text, { ...common, HOST: HOSTS[server] });
        expect(updated.status, updated.output).toBe(0);
      }
      return { running, common };
    }

    /** What the extra servers' data hold: `db` on data, `docs` on more. */
    const both = () => [db("db"), db("docs")];

    /** The app's server stopped its web and did not start it again since. */
    const appStopped = () => callAt("compose stop app") > -1 && callAt("compose start app") === -1;

    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-extra-snapshots-")).replaceAll("\\", "/");
      fakeBin(work, { docker: FAKE_DOCKER, df: FAKE_DF, flock: FAKE_FLOCK, sleep: "#!/bin/sh" });
      upload(plan);
      write(at(".env"), `APP_IMAGE=${image(A)}\n`);
      setDb("rows while A ran\n", "db");
      setDb("docs while A ran\n", "docs");
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    it("snapshots each extra server under the running version before its services change, and records the new one there", () => {
      const { running, common } = deploy(B, "deploy");
      expect(running).toBe(image(A));
      expect(readOn("data", `.snapshots/${A}/db.dump`)).toBe("rows while A ran\n");
      expect(readOn("more", `.snapshots/${A}/docs.dump`)).toBe("docs while A ran\n");
      expect(JSON.parse(readOn("data", `.snapshots/${A}/about.json`) ?? "")).toMatchObject({
        id: A,
        kind: "release",
        version: `sha256:${A}`,
        services: [{ name: "db", kind: "postgres", file: "db.dump" }],
      });
      // The copy comes after the pull, and before the services start.
      const copy = callAt(`${A}.partial:/snapshot:rw --entrypoint sh db `);
      expect(copy).toBeGreaterThan(callAt("docker compose pull"));
      expect(copy).toBeLessThan(callAt("docker compose up -d --wait --remove-orphans"));

      const start = step(STEPS.start, { ...common, RESTORED: "" });
      expect(start.status, start.output).toBe(0);
      expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
      const recorded = step(STEPS.running, {});
      expect(recorded.status, recorded.output).toBe(0);
      expect(readOn("data", RUNNING_FILE)).toBe(`${image(B)}\n`);
      expect(readOn("more", RUNNING_FILE)).toBe(`${image(B)}\n`);
    });

    it("reads no version before the app's folder exists, and takes no snapshot of a first deploy, of the same version, or of a service with no container yet", () => {
      rmSync(appDir(), { recursive: true, force: true });
      const first = step(STEPS.outgoing, {});
      expect(first.status, first.output).toBe(0);
      expect(first.outputs.image).toBe("");
      // ssh drops the empty running version: the server's script still reads its mode.
      deploy(B, "deploy");
      write(at(".env"), `APP_IMAGE=${image(B)}\n`);
      deploy(B, "deploy");
      expect(existsSync(on("data", ".snapshots"))).toBe(false);
      // A database new on the server has nothing to copy yet.
      deploy(C, "deploy", { NO_CONTAINER: "db" });
      expect(JSON.parse(readOn("data", `.snapshots/${B}/about.json`) ?? "").services).toEqual([
        { name: "db", kind: "postgres", skipped: true },
      ]);
    });

    it("stops the deploy before anything changes when the copy fails, printing none of it", () => {
      const outgoing = step(STEPS.outgoing, {});
      const result = step(STEPS.data, {
        IMAGE: image(B),
        RUNNING: outgoing.outputs.image ?? "",
        MODE: "deploy",
        HOST: HOSTS.data,
        DUMP_FAIL: "db",
      });
      expect(result.status).toBe(1);
      expect(result.output).toContain(
        "::error::The snapshot of the data on the server data before this release failed, so the new version was not started and the previous version keeps serving.",
      );
      expect(result.output).not.toContain("row-value-from-the-database");
      expect(callAt("docker compose up -d --wait --remove-orphans")).toBe(-1);
    });

    it("deploys without a copy on an extra server whose disk takes nothing more (#786)", () => {
      const outgoing = step(STEPS.outgoing, {});
      fakeBin(work, { mkdir: FULL_MKDIR });
      const result = step(STEPS.data, {
        IMAGE: image(B),
        RUNNING: outgoing.outputs.image ?? "",
        MODE: "deploy",
        HOST: HOSTS.data,
      });
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain("so OpsCrew takes no snapshot of the data there this time");
      expect(existsSync(on("data", ".snapshots"))).toBe(false);
      expect(callAt("docker compose up -d --wait --remove-orphans")).toBeGreaterThan(-1);
    });

    it.each([
      ["before its services change", {}],
      ["once it runs again", { MOVED: "stream", UNWELL: "stream" }],
    ])(
      "stops the deploy, naming it, when a stopped service on a full extra server does not start again, copied %s (#786)",
      (_, env) => {
        const streaming = DeployPlanSchema.parse({
          ...plan,
          services: plan.services.map((service) =>
            service.name === "docs"
              ? { ...withServices([{ kind: "kafka", name: "stream" }]).services[0], server: "more" }
              : service,
          ),
          deploy: { ...plan.deploy, snapshotStop: ["stream"] },
        });
        upload(streaming);
        setDb("stream while A ran\n", "stream");
        const result = step(stepsOf(streaming).more, {
          IMAGE: image(B),
          RUNNING: image(A),
          MODE: "deploy",
          HOST: HOSTS.more,
          DUMP_FAIL: "stream",
          FILL_DISK: "stream",
          START_FAIL: "stream",
          ...env,
        });
        expect(result.status, result.output).toBe(1);
        expect(result.output).toContain("stream did not start again after its copy.");
        expect(result.output).toContain(
          "::error::The snapshot of the data on the server more before this release failed",
        );
        expect(result.output).not.toContain("so OpsCrew takes no snapshot of the data there");
      },
    );

    it("stops the job at its first contact with the app's server while a restore holds the app", () => {
      write(at(".snapshots/.held"), "");
      const outgoing = step(STEPS.outgoing, {});
      expect(outgoing.status).toBe(1);
      expect(outgoing.output).toContain(
        "::error::OpsCrew changed nothing on the server: a restore holds the app (.snapshots/.held in its folder)",
      );
      // The job ends there, before any extra server's step: none was reached, nothing was copied.
      const reached = readFileSync(`${work}/ssh.log`, "utf8");
      expect(reached).not.toContain(HOSTS.data);
      expect(reached).not.toContain(HOSTS.more);
      expect(existsSync(at(".env.previous"))).toBe(false);
      expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
      expect(callAt("docker")).toBe(-1);

      rmSync(at(".snapshots/.held"));
      const resumed = step(STEPS.outgoing, {});
      expect(resumed.status, resumed.output).toBe(0);
      expect(resumed.outputs.image).toBe(image(A));
    });

    it("refuses arguments it can't use before any change", () => {
      for (const env of [
        { IMAGE: "ghcr.io/acme/shop:latest" },
        { RUNNING: "x; rm -rf /" },
        { MODE: "other" },
      ]) {
        const result = step(STEPS.data, {
          IMAGE: image(B),
          RUNNING: image(A),
          MODE: "deploy",
          HOST: HOSTS.data,
          ...env,
        });
        expect(result.status).toBe(1);
        expect(result.output).toContain("::error::");
      }
      expect(existsSync(`${work}/ssh.log`)).toBe(false);
    });

    describe("on a rollback", () => {
      /** B runs, with its rows, after a deploy that snapshotted A's on the extra servers. */
      const runningB = (steps = STEPS) => {
        const { common } = deploy(B, "deploy", {}, steps);
        const start = step(steps.start, { ...common, RESTORED: "" });
        expect(start.status, start.output).toBe(0);
        setDb("rows of B\n", "db");
        setDb("docs of B\n", "docs");
        rmSync(`${work}/docker.log`);
      };

      /** {@link plan} with a Valkey queue on the server more instead of MongoDB. */
      const queued = DeployPlanSchema.parse({
        ...plan,
        services: plan.services.map((service) =>
          service.name === "docs"
            ? {
                ...service,
                name: "queue",
                kind: "valkey",
                version: "8",
                options: { mode: "queue" },
              }
            : service,
        ),
      });

      it("holds the app, copies each server's data under the running version, restores the snapshot, then switches", () => {
        runningB();
        approve(A);
        const { common } = deploy(A, "rollback");
        const others = step(STEPS.others, common);
        expect(others.status, others.output).toBe(0);
        expect(others.outputs.restored).toBe("data,more");
        expect(both()).toEqual(["rows while A ran\n", "docs while A ran\n"]);
        expect(readOn("data", `.snapshots/${B}/db.dump`)).toBe("rows of B\n");
        expect(readOn("more", `.snapshots/${B}/docs.dump`)).toBe("docs of B\n");
        // Each server's one-time approval is used once, by its check.
        expect(existsSync(on("data", ROLLBACK_APPROVAL_FILE))).toBe(false);
        expect(callAt("compose stop app")).toBeLessThan(callAt(`${B}.partial:/snapshot:rw`));

        // Over ssh, the names reach the start script as one word.
        const start = step(STEPS.start, { ...common, RESTORED: others.outputs.restored ?? "" });
        expect(start.status, start.output).toBe(0);
        expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
        expect(existsSync(at(ROLLBACK_APPROVAL_FILE))).toBe(false);
        expect(paused()).toBe(false);
        expect(step(STEPS.running, {}).status).toBe(0);
        expect(readOn("more", RUNNING_FILE)).toBe(`${image(A)}\n`);
      });

      it.skipIf(windows)(
        "changes nothing on a server whose full disk can't take its record (#786)",
        () => {
          runningB();
          approve(A);
          const { common } = deploy(A, "rollback");
          symlinkSync("/dev/full", on("data", ".database.changed"));
          const others = step(STEPS.others, common);
          expect(others.status).toBe(1);
          expect(others.output).toContain(
            "::error::OpsCrew could not save the data on the server data before changing it (a copy failed, or the disk is too full), so the rollback changed nothing there.",
          );
          expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
          expect(readdirSync(hostDir("data"))).not.toContain(".database.changed");
          expect(callAt(`${B}.partial:/snapshot:rw`)).toBe(-1);
        },
      );

      it("keeps the queue the approval names, and a server that holds only it changes nothing", () => {
        const steps = stepsOf(queued);
        upload(queued);
        setDb("queue while A ran\n", "queue");
        runningB(steps);
        setDb("queue of B\n", "queue");
        approve(A, { kept: ["queue"] });
        const { common } = deploy(A, "rollback", {}, steps);
        const others = step(steps.others, common);
        expect(others.status, others.output).toBe(0);
        expect(others.outputs.restored).toBe("data,more");
        expect(others.output).toContain(
          "OpsCrew kept the data on the server more as it is: the rollback keeps the app's queues there.",
        );
        expect([db("db"), db("queue")]).toEqual(["rows while A ran\n", "queue of B\n"]);
        expect(readOn("more", `.snapshots/${B}/queue.rdb`)).toBeUndefined();
        for (const server of ["data", "more"] as const) {
          expect(existsSync(on(server, ".rollback-kept"))).toBe(false);
        }
        const start = step(steps.start, { ...common, RESTORED: others.outputs.restored ?? "" });
        expect(start.status, start.output).toBe(0);
        expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);

        // A kept service that isn't a queue: nothing changes.
        runningB(steps);
        approve(A, { kept: ["db"] });
        const refused = step(steps.others, deploy(A, "rollback", {}, steps).common);
        expect(refused.status).toBe(1);
        expect(refused.output).toContain(
          "::error::The one-time approval on the server data (.rollback-database) keeps a service that isn't one of the app's queues, so nothing was changed.",
        );
        expect(callAt("compose stop app")).toBe(-1);
      });

      it.skipIf(windows)(
        "stops nothing when a full disk can't take the queues the approval keeps (#786)",
        () => {
          const steps = stepsOf(queued);
          upload(queued);
          setDb("queue while A ran\n", "queue");
          runningB(steps);
          setDb("queue of B\n", "queue");
          approve(A, { kept: ["queue"] });
          const { common } = deploy(A, "rollback", {}, steps);
          // The check removes an earlier run's file first; the next one meets a disk with no room.
          fakeBin(work, {
            rm: [
              "#!/bin/sh",
              '/bin/rm "$@" || exit 1',
              'if [ "$2" = .rollback-kept ] && [ ! -e "$WORK/full" ]; then touch "$WORK/full"; ln -s /dev/full .rollback-kept; fi',
            ].join("\n"),
          });
          const others = step(steps.others, common);
          expect(others.status).toBe(1);
          expect(others.output).toContain(
            "::error::OpsCrew could not write to the disk of the server more, which may be full, so the rollback changed nothing there. Free some space and run opscrew rollback again.",
          );
          expect(callAt("compose stop app")).toBe(-1);
          expect([db("db"), db("queue")]).toEqual(["rows of B\n", "queue of B\n"]);
        },
      );

      it("stops nothing when an extra server's disk is too full to save its data first (#786)", () => {
        runningB();
        approve(A);
        const { common } = deploy(A, "rollback");
        const full = { DISK_TOTAL_KB: "5000000", DISK_FREE_KB: "900000" };
        const others = step(STEPS.others, { ...common, ...full });
        expect(others.status).toBe(1);
        expect(others.output).toContain(
          "::error::The disk of the server data has too little free space to save its data before changing it, so the rollback changed nothing. Free some space and run opscrew rollback again.",
        );
        expect(callAt("compose stop app")).toBe(-1);
        expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
      });

      it("changes nothing unless every server the choice changes approved it", () => {
        runningB();
        approve(A, { servers: ["data"] });
        const { common } = deploy(A, "rollback");
        const others = step(STEPS.others, common);
        expect(others.status).toBe(1);
        expect(others.output).toContain(
          "::error::The one-time approvals on the app's other servers don't match the rollback's choice on every server it changes (data:snapshot), so nothing was changed.",
        );
        expect(callAt("compose stop app")).toBe(-1);
        expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
      });

      it("changes nothing without the extra servers' approvals, or with expired ones", () => {
        runningB();
        const { common } = deploy(A, "rollback");
        const none = step(STEPS.others, common);
        expect(none.status, none.output).toBe(0);
        expect(none.outputs.restored).toBeUndefined();
        expect(callAt("compose stop app")).toBe(-1);

        approve(A, { seconds: -60 });
        const expired = step(STEPS.others, common);
        expect(expired.status).toBe(1);
        expect(expired.output).toContain(
          "::error::The one-time approval to change the data on the server data on this rollback expired before the run started, so nothing was changed.",
        );
        expect(callAt("compose stop app")).toBe(-1);
        expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
      });

      it("puts every changed server's data back and starts the app when a restore there fails", () => {
        runningB();
        approve(A);
        const { common } = deploy(A, "rollback");
        // data is restored; more's restore fails, and it puts its own data back.
        const others = step(STEPS.others, { ...common, RESTORE_FAIL: `${A}:docs` });
        expect(others.status).toBe(1);
        expect(others.output).toContain("::error::Restoring the snapshot on the server");
        expect(others.output).not.toContain("row-value-from-the-database");
        // The rollback step runs after a failed step `others`.
        const back = step(STEPS.rollback, common);
        expect(back.status).toBe(1);
        expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
        expect(existsSync(on("data", ".database.changed"))).toBe(false);
        expect(callAt("compose start app")).toBeGreaterThan(callAt("compose stop app"));
        expect(paused()).toBe(false);
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
      });

      it("keeps the app stopped, and names each service's restore, when a server's data can't be put back before the switch", () => {
        runningB();
        approve(A);
        const { common } = deploy(A, "rollback");
        const stuck = { ...common, RESTORE_FAIL: `${A} ${B}` };
        const others = step(STEPS.others, stuck);
        expect(others.status).toBe(1);
        expect(others.output).toContain(
          `Its copy from before the rollback stays there in ${hostDir("data")}/.snapshots/${B}.`,
        );
        const back = step(STEPS.rollback, stuck);
        expect(back.status).toBe(1);
        expect(back.output).toContain(
          "::error::The rollback failed, and OpsCrew could not put the data back as it was before the rollback on the app's other servers data (the messages above say why",
        );
        // `.env` still names the version that ran: the copy goes back with a restore there.
        expect(back.output).toContain(
          `The app's server still runs the version that ran, on its own data as before. Once those servers are fixed, run \`opscrew restore --env staging ${B} --only db\`: each puts the copy this run saved before changing anything back on its server.`,
        );
        expect(back.output).not.toContain("opscrew rollback --env staging --to");
        expect(appStopped()).toBe(true);
        expect(paused()).toBe(false);
        expect(existsSync(on("data", ".database.changed"))).toBe(true);
      });

      it("puts the data back when the earlier version fails, before the app's own rollback, and keeps it stopped when that fails", () => {
        runningB();
        approve(A);
        const { common } = deploy(A, "rollback");
        const others = step(STEPS.others, common);
        const restored = others.outputs.restored ?? "";
        expect(step(STEPS.start, { ...common, RESTORED: restored }).status).toBe(0);
        rmSync(`${work}/docker.log`);
        // The check from outside failed: the rollback step takes over, and a put-back fails.
        const failing = step(STEPS.rollback, { ...common, RESTORE_FAIL: B });
        expect(failing.status).toBe(1);
        expect(failing.output).toContain("so the app stays stopped and no version runs");
        // `.env` names the version the rollback went to: the rollback back to the one that ran.
        expect(failing.output).toContain(
          `\`opscrew rollback --env staging --to sha256:${B} --database snapshot\`: it restores the copies this run saved before changing anything, on every server, and starts that version.`,
        );
        expect(appStopped()).toBe(true);
        expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);

        // Once fixed, the step's own rerun puts them back and the version that ran starts.
        const back = step(STEPS.rollback, common);
        expect(back.status).toBe(1);
        expect(back.output).toContain(
          "OpsCrew put the data on the server more back as it was before the rollback.",
        );
        expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        expect(paused()).toBe(false);
        expect(step(STEPS.running, {}).status).toBe(0);
        expect(readOn("data", RUNNING_FILE)).toBe(`${image(B)}\n`);
      });

      it("restores every server's copy and starts the version that ran with the stuck message's rollback", () => {
        runningB();
        approve(A);
        const first = deploy(A, "rollback");
        const others = step(STEPS.others, first.common);
        const restored = others.outputs.restored ?? "";
        expect(step(STEPS.start, { ...first.common, RESTORED: restored }).status).toBe(0);
        expect(step(STEPS.rollback, { ...first.common, RESTORE_FAIL: B }).status).toBe(1);
        expect(both()).toEqual(["partial\n", "partial\n"]);

        // `opscrew rollback --to <B> --database snapshot`: a rollback from A, the version .env names.
        approve(B);
        const again = deploy(B, "rollback");
        expect(again.running).toBe(image(A));
        const repaired = step(STEPS.others, again.common);
        expect(repaired.status, repaired.output).toBe(0);
        const start = step(STEPS.start, {
          ...again.common,
          RESTORED: repaired.outputs.restored ?? "",
        });
        expect(start.status, start.output).toBe(0);
        expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        expect(callAt("kamal-proxy deploy")).toBeGreaterThan(-1);
        expect(paused()).toBe(false);
      });

      it("leaves an untouched app running, with its own rollback, when a server doesn't answer and nothing changed (B)", () => {
        runningB();
        // The check failed (an expired approval), so nothing was held or changed.
        approve(A, { seconds: -60 });
        const { common } = deploy(A, "rollback");
        expect(step(STEPS.others, common).status).toBe(1);
        const back = step(STEPS.rollback, { ...common, DOWN: HOSTS.more });
        expect(back.status).toBe(1);
        expect(back.output).not.toContain("could not tell whether this rollback changed the data");
        expect(back.output).toContain(
          "::error::The rollback failed before the earlier version took traffic; the server still runs the version it had.",
        );
        expect(callAt("compose stop app")).toBe(-1);
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
      });

      it("rolls back as before after a rollback that kept the data, whatever a server answers (B)", () => {
        runningB();
        const { common } = deploy(A, "rollback");
        // No approval anywhere: the data stays, and the start step switches to A.
        expect(step(STEPS.others, common).status).toBe(0);
        expect(step(STEPS.start, { ...common, RESTORED: "" }).status).toBe(0);
        const back = step(STEPS.rollback, { ...common, DOWN: HOSTS.more });
        expect(back.status).toBe(1);
        expect(back.output).not.toContain("could not tell whether");
        expect(back.output).toContain(
          "::error::The rollback failed: the earlier version did not pass its checks, so OpsCrew put back the version that ran before the rollback.",
        );
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
      });

      it("puts back the servers that answer and keeps the app stopped, naming the one that doesn't (B)", () => {
        runningB();
        approve(A);
        const { common } = deploy(A, "rollback");
        const others = step(STEPS.others, common);
        expect(
          step(STEPS.start, { ...common, RESTORED: others.outputs.restored ?? "" }).status,
        ).toBe(0);
        rmSync(`${work}/docker.log`);
        const back = step(STEPS.rollback, { ...common, DOWN: HOSTS.more });
        expect(back.status).toBe(1);
        expect(back.output).toContain(
          "::error::OpsCrew could not tell whether this rollback changed the data on the server more: it did not answer.",
        );
        expect(back.output).toContain(
          "OpsCrew put the data on the server data back as it was before the rollback.",
        );
        expect(back.output).toContain(
          "on the app's other servers more (the messages above say why",
        );
        expect(db("db")).toBe("rows of B\n");
        expect(db("docs")).toBe("docs while A ran\n");
        expect(appStopped()).toBe(true);
        expect(paused()).toBe(false);
      });

      it("names the marked servers and both ways out when the app's server can't be reached to stop the app", () => {
        runningB();
        approve(A);
        const { common } = deploy(A, "rollback");
        expect(step(STEPS.others, common).status).toBe(0);
        // The start step was skipped, and now the app's server doesn't answer.
        const back = step(STEPS.rollback, { ...common, DOWN: APP_HOST });
        expect(back.status).toBe(1);
        expect(back.output).toContain(
          "on the app's other servers data more (the messages above say why",
        );
        expect(back.output).toContain(
          "OpsCrew could not reach the app's server either, to read which version its .env names.",
        );
        expect(back.output).toContain(
          `if it names the version the rollback went to, run \`opscrew rollback --env staging --to sha256:${B} --database snapshot\`; if it names the version that ran, run \`opscrew restore --env staging ${B} --only db\` \`opscrew restore --env staging ${B} --only docs\`:`,
        );
        expect(back.output).not.toContain("still runs the version that ran");
        // Nothing went back without the app stopped.
        expect(both()).toEqual(["rows while A ran\n", "docs while A ran\n"]);
      });

      it("warns, without failing a rollback that worked, when the app's server keeps the record of the hold", () => {
        runningB();
        approve(A);
        const { common } = deploy(A, "rollback");
        expect(step(STEPS.others, common).status).toBe(0);
        const kept = step(STEPS.forget, { DOWN: APP_HOST });
        expect(kept.status, kept.output).toBe(0);
        expect(kept.output).toContain(
          "::warning::The rollback worked, but OpsCrew could not remove the app's server's record that this run held the app (.others.held in its folder). It stays, and is harmless",
        );
        expect(existsSync(at(".others.held"))).toBe(true);
        expect(step(STEPS.forget, {}).status).toBe(0);
        expect(existsSync(at(".others.held"))).toBe(false);
      });

      it("puts the data back after a cancel between the change on the other servers and the start step (C)", () => {
        runningB();
        approve(A);
        const { common } = deploy(A, "rollback");
        expect(step(STEPS.others, common).status).toBe(0);
        // The start step was skipped: the rollback step runs next.
        const back = step(STEPS.rollback, { ...common, STARTED: "skipped", OTHERS: "success" });
        expect(back.status).toBe(1);
        expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
        expect(callAt("compose start app")).toBeGreaterThan(callAt("compose stop app"));
        expect(paused()).toBe(false);
        expect(existsSync(at(".others.held"))).toBe(false);
      });

      for (const [why, seconds, said] of [
        [
          "missing",
          undefined,
          "aren't those this server's one-time approval (.rollback-database) needs (none), so nothing was changed here",
        ],
        ["expired", -60, "expired before the run started, so nothing was changed"],
      ] as const) {
        it(`puts the data back and starts the app when the app's server's own approval is ${why}`, () => {
          runningB();
          approve(A);
          if (seconds === undefined) rmSync(at(ROLLBACK_APPROVAL_FILE));
          else approve(A, { seconds, servers: [] });
          const { common } = deploy(A, "rollback");
          const others = step(STEPS.others, common);
          expect(others.status, others.output).toBe(0);
          const start = step(STEPS.start, { ...common, RESTORED: others.outputs.restored ?? "" });
          expect(start.status).toBe(1);
          expect(start.output).toContain(said);
          const back = step(STEPS.rollback, common);
          expect(back.status).toBe(1);
          expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
          expect(callAt("compose start app")).toBeGreaterThan(callAt("compose stop app"));
          expect(paused()).toBe(false);
          expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        });
      }

      it("puts the data back after a cancel mid-restore", () => {
        runningB();
        approve(A);
        const { common } = deploy(A, "rollback");
        const cancelled = step(STEPS.others, { ...common, KILL_AT_RESTORE: "1" });
        expect(cancelled.status).not.toBe(0);
        expect(db("db")).toBe("partial\n");
        expect(readOn("data", ".database.changed")).toContain("changed=1");
        const back = step(STEPS.rollback, common);
        expect(back.status).toBe(1);
        expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
        expect(existsSync(on("data", ".database.changed"))).toBe(false);
        expect(callAt("compose start app")).toBeGreaterThan(callAt("compose stop app"));
        expect(paused()).toBe(false);
      });

      it("saves the extra servers' databases before the down migrations, and puts them back when those fail (D13)", () => {
        const knex = planOf({ migrations: true });
        const steps = stepsOf(knex);
        upload(knex);
        runningB(steps);
        approve(A, { choice: "migrations" });
        const { common } = deploy(A, "rollback", {}, steps);
        const others = step(steps.others, common);
        expect(others.status, others.output).toBe(0);
        expect(others.outputs.restored).toBe("data,more");
        expect(readOn("data", `.snapshots/${B}/db.dump`)).toBe("rows of B\n");
        expect(readOn("more", `.snapshots/${B}/docs.dump`)).toBe("docs of B\n");
        // The copies only: the snapshot is not restored.
        expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
        setDb("migrated down\n", "db");
        // The fakes' down migrations fail: the rollback step puts the copies back.
        const start = step(steps.start, { ...common, RESTORED: others.outputs.restored ?? "" });
        expect(start.status).toBe(1);
        expect(start.output).toContain(
          "the rollback step puts the data on the app's other servers back from the copies this run saved there",
        );
        const back = step(steps.rollback, common);
        expect(back.status).toBe(1);
        expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
        expect(paused()).toBe(false);
      });

      it("puts the extra servers' data back, with no warning of an unsaved copy, when the earlier version fails after the down migrations (D)", () => {
        const knex = planOf({ migrations: true });
        const steps = stepsOf(knex);
        upload(knex);
        runningB(steps);
        // Knex's records: B has one migration more than A.
        write(at(`.schema/${B}`), "count=3\n");
        write(at(`.schema/${A}`), "count=2\n");
        approve(A, { choice: "migrations" });
        const { common } = deploy(A, "rollback", {}, steps);
        const others = step(steps.others, common);
        expect(others.status, others.output).toBe(0);
        setDb("migrated down\n", "db");
        const start = step(steps.start, {
          ...common,
          RESTORED: others.outputs.restored ?? "",
          DOWN_OK: "1",
        });
        expect(start.status, start.output).toBe(0);
        expect(read(".env")).toBe(`APP_IMAGE=${image(A)}\n`);
        // Nothing on the app's server changed: its marker says so.
        expect(read(".database.changed")).toContain("changed=0");
        const back = step(steps.rollback, common);
        expect(back.status).toBe(1);
        expect(back.output).not.toContain("no copy of the database from before the rollback");
        expect(both()).toEqual(["rows of B\n", "docs of B\n"]);
        expect(read(".env")).toBe(`APP_IMAGE=${image(B)}\n`);
        expect(paused()).toBe(false);
      });
    });
  },
);

describe("the scripts' database commands", () => {
  const four = snapshotFunctions(fourDatabases, "app", '"$APPS_DIR"/shop-staging');
  const line = (service: string, access: "rw" | "ro") =>
    four.find((l) => l.includes(` ${access} ${service} '`)) ?? "";

  it("dump each database with R9's commands, the password set inside the container", () => {
    expect(line("db", "rw")).toContain(
      `'umask 077 && export PGPASSWORD="$POSTGRES_PASSWORD" && pg_dump -h db -U app -Fc -f /snapshot/db.dump app'`,
    );
    for (const [service, client, dump, password] of [
      ["orders", "mysql", "mysqldump", "MYSQL_ROOT_PASSWORD"],
      ["shopdb", "mariadb", "mariadb-dump", "MARIADB_ROOT_PASSWORD"],
    ] as const) {
      // The database's character set first, which the tools leave out.
      expect(line(service, "rw")).toContain(
        `'umask 077 && export MYSQL_PWD="$${password}" && { ${client} -h ${service} -u root -N -B -e "SELECT CONCAT('\\''ALTER DATABASE CHARACTER SET '\\'', DEFAULT_CHARACTER_SET_NAME, `,
      );
      expect(line(service, "rw")).toContain(
        ` && ${dump} -h ${service} -u root --max-allowed-packet=1G --single-transaction --routines --events --triggers --no-tablespaces app; } > /snapshot/${service}.dump'`,
      );
    }
    expect(line("docs", "rw")).toContain(
      `mongodump --host docs --username app --authenticationDatabase admin --config /tmp/opscrew-mongo.yaml --db app --archive=/snapshot/docs.dump --gzip`,
    );
    expect(line("docs", "rw")).toContain(
      `printf "password: '\\''%s'\\''\\n" "$MONGO_INITDB_ROOT_PASSWORD" > /tmp/opscrew-mongo.yaml`,
    );
  });

  it("restore each exactly: the database made anew, then loaded", () => {
    expect(line("db", "ro")).toContain(
      `-d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS app WITH (FORCE)" -c "CREATE DATABASE app OWNER app TEMPLATE template0" && pg_restore -h db -U app -d app --no-owner --single-transaction /snapshot/db.dump`,
    );
    for (const [service, client] of [
      ["orders", "mysql"],
      ["shopdb", "mariadb"],
    ] as const) {
      const run = `${client} -h ${service} -u root`;
      expect(line(service, "ro")).toContain(
        `{ tries=0; until ${run} -e "SELECT 1" > /dev/null 2>&1; do tries=$((tries + 1)); [ "$tries" -lt 60 ] || break; sleep 1; done; } && most="$(${run} -N -B -e "SELECT @@GLOBAL.max_allowed_packet")" && ${run} -e "SET GLOBAL max_allowed_packet = 1073741824; DROP DATABASE IF EXISTS app; CREATE DATABASE app" && { loaded=yes; ${run} --max-allowed-packet=1G app < /snapshot/${service}.dump || loaded=no; ${run} -e "SET GLOBAL max_allowed_packet = $most" && [ "$loaded" = yes ]; }`,
      );
    }
    expect(line("docs", "ro")).toContain(`c.getSiblingDB("app").dropDatabase()`);
    expect(line("docs", "ro")).toContain(
      `mongorestore --host docs --username app --authenticationDatabase admin --config /tmp/opscrew-mongo.yaml --nsInclude="app.*" --archive=/snapshot/docs.dump --gzip`,
    );
  });

  it("never put a password in an argument", () => {
    for (const l of four.filter((x) => x.includes("snapshot_run "))) {
      expect(l).not.toMatch(/\s(-p|--password)[\s=]|PASSWORD=[^"]/);
    }
  });

  it("are not in a plan without a database on the app's server", () => {
    expect(snapshotFunctions(testPlan({ postgres: false }), "app", '"$APPS_DIR"/shop')).toEqual([]);
  });
});

describe("the start script's database lines", () => {
  const script = (plan: DeployPlan) => switchCommands(plan, []).join("\n");

  it("take no snapshot and read no approval without data or down migrations", () => {
    const plain = testPlan({ postgres: false });
    for (const plan of [plain, inEnvironment(plain, { name: "staging" })]) {
      for (const text of [script(plan), rollbackCommands(plan).join("\n")]) {
        // Only an earlier schedule's crontab line goes, and the hold's check stays: a rotation can
        // hold any app (its marker lives in .snapshots).
        const lines = text
          .split("\n")
          .filter(
            (line) =>
              !line.startsWith("if crontab -l ") && !line.startsWith("if [ -f .snapshots/.held ]"),
          );
        expect(lines.join("\n")).not.toMatch(
          /snapshot|rollback-database|database\.changed|database=/,
        );
      }
    }
  });

  it("take the app's lock on this computer only where flock exists", () => {
    const site = { hostname: "shop.localhost" };
    const local = localhostPlan();
    expect(
      switchCommands(local, [], { originTls: false, additions: false, localhost: site }).join("\n"),
    ).toContain("if command -v flock > /dev/null 2>&1; then flock 7; fi");
    expect(rollbackCommands(local, site).join("\n")).toContain(
      "if command -v flock > /dev/null 2>&1; then flock -w 900 7 || { echo '::error::",
    );
  });

  it("switch once in a recreate app's database step, and twice otherwise", () => {
    const deploys = (plan: DeployPlan) =>
      switchCommands(plan, []).filter(
        (l) => l.includes("kamal-proxy deploy") && !l.includes("_old_name"),
      ).length;
    expect(deploys(withPlan(staging, { deploy: { strategy: "recreate" } }))).toBe(1);
    expect(deploys(staging)).toBe(2);
  });

  it("keep the release command's line in a rollback that keeps the data", () => {
    const text = script(withPlan(staging, { releaseCommand: "npm run migrate" }));
    expect(text).toContain(
      `if [ "$database" = keep ]; then echo 'A rollback runs no release command: the data and the schema stay as they are.'; else echo 'A rollback runs no release command.'; fi`,
    );
  });

  it("read the approval on prod too, and snapshot before each release there unless deploy.snapshots is false", () => {
    const prod = DeployPlanSchema.parse({
      ...staging,
      environment: undefined,
      app: { ...staging.app, name: "shop" },
    });
    const deployStep = 'if [ "$MODE" = deploy ] && { { [ -n "$running" ]';
    expect(script(prod)).toContain(".rollback-database");
    expect(script(prod)).toContain(deployStep);
    expect(script(staging)).toContain(deployStep);
    const off = withPlan(prod, { deploy: { snapshots: false } });
    expect(script(off)).toContain(".rollback-database");
    expect(script(off)).not.toContain(deployStep);
  });
});

describe("each part's exact restore, the same on servers and in Portainer", () => {
  const plan = withServices([
    { kind: "postgres", name: "db" },
    { kind: "valkey", name: "cache" },
    { kind: "valkey", name: "queue", options: { mode: "queue" } },
    { kind: "dragonfly", name: "dfc" },
    { kind: "kafka", name: "kafka" },
  ]);
  const restoreOf = (name: string) => {
    const part = snapshotParts(plan).find((each) => each.name === name);
    if (part === undefined) throw new Error(`no part ${name}`);
    return partRestore(part);
  };
  const FROM = "/snapshots/20261106T190000Z";

  it("loads a database into its running service from a file, its password from the environment", () => {
    const db = restoreOf("db");
    expect(db.stop).toBe(false);
    expect(db.put).toBeUndefined();
    expect(db.load?.(`${FROM}/db.dump`)).toBe(
      `umask 077 && export PGPASSWORD="$POSTGRES_PASSWORD" && psql -X -q -h db -U app -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS app WITH (FORCE)" -c "CREATE DATABASE app OWNER app TEMPLATE template0" && pg_restore -h db -U app -d app --no-owner --single-transaction ${FROM}/db.dump`,
    );
  });

  it("puts a copy back from a file or from stdin, stopping only what must stop", () => {
    const cache = restoreOf("cache");
    expect(cache.stop).toBe(true);
    expect(cache.put?.(`${FROM}/cache.rdb`)).toBe(
      `o="$(stat -c %u:%g /data)" && cat ${FROM}/cache.rdb > /data/dump.rdb && chown "$o" /data/dump.rdb`,
    );
    expect(cache.put?.("-")).toContain("&& cat > /data/dump.rdb &&");
    expect(cache.after).toBe("rm -f /data/dump.rdb");
    expect(restoreOf("queue").put?.(`${FROM}/queue.rdb`)).toContain(
      `cat ${FROM}/queue.rdb > /data/appendonlydir/appendonly.aof.1.base.rdb`,
    );
    const dragonfly = restoreOf("dfc");
    expect(dragonfly.stop).toBe(false);
    expect(dragonfly.load?.("")).toBe(
      `umask 077 && export REDISCLI_AUTH="$DFLY_requirepass" && [ "$(redis-cli -h dfc DFLY LOAD opscrew-snapshot.rdb)" = OK ]`,
    );
    const kafka = restoreOf("kafka");
    expect(kafka.stop).toBe(true);
    expect(kafka.put?.(`${FROM}/kafka.tar`)).toContain(
      `tar -C / -xpf ${FROM}/kafka.tar var/lib/kafka/data`,
    );
  });

  it("puts the kept folder's files back exactly, its volume at /data, as SQLite's", () => {
    const [files] = snapshotParts(withFiles(plainPhp(withServices([]))));
    if (files === undefined) throw new Error("no part files");
    expect(partRestore(files)).toEqual({ stop: false, put: expect.any(Function) });
    expect(partRestore(files).put?.(`${FROM}/files.tar`)).toBe(
      `find /data -mindepth 1 -delete && tar -C /data -xpf ${FROM}/files.tar`,
    );
  });
});

describe("the kept folder's part of a snapshot", () => {
  const sqlite = withSqlite(
    withBuild(withServices([{ kind: "postgres", name: "db" }]), "railpack"),
  );
  const kept = withFiles(sqlite, { dir: "uploads" });
  const functions = (plan: DeployPlan) =>
    snapshotFunctions(plan, "app", '"$APPS_DIR"/shop').join("\n");

  it("is the volume files, copied as files.tar while the app runs, after SQLite's", () => {
    expect(snapshotParts(kept).slice(1)).toEqual([
      { name: "sqlite", kind: "sqlite", file: "sqlite.tar", online: true },
      { name: "files", kind: "files", file: "files.tar", online: true },
    ]);
    // Only the app's server holds it.
    expect(snapshotParts(withFiles(splitPlan()), "data").map((part) => part.name)).toEqual([
      "db",
      "docs",
    ]);
  });

  it("is copied and restored with tar in a busybox one-off on its volume, never with sqlite3", () => {
    const text = functions(kept);
    expect(text).toContain(
      '  _volume="${COMPOSE_PROJECT_NAME:-$(basename "$PWD")}_files"\n  docker volume inspect "$_volume" > /dev/null 2>&1',
    );
    const lines = text.split("\n");
    expect(lines).toContain(
      `      docker run --rm --network none -v "$_volume":/data:ro ${IMAGES.busybox.ref} sh -c 'tar -C /data -cf - .' < /dev/null > .snapshots/"$2"/files.tar 2>> .snapshots/snapshot.log || return 1`,
    );
    expect(lines).toContain(
      `      docker run --rm -i --network none -v "$_volume":/data ${IMAGES.busybox.ref} sh -c 'find /data -mindepth 1 -delete && tar -C /data -xpf -' < .snapshots/"$2"/files.tar >> .snapshots/snapshot.log 2>&1`,
    );
    // A volume not made yet is nothing to copy (3), but a restore needs it (1).
    expect(lines.filter((line) => line.includes("snapshot_files_volume || return"))).toEqual([
      "      snapshot_files_volume || return 3",
      "      snapshot_files_volume || return 1",
    ]);
  });

  it("is this computer's Compose project's volume, which the app's folder isn't called (#617)", () => {
    const text = functions(onThisComputer(kept));
    expect(text).toContain(`_volume="\${COMPOSE_PROJECT_NAME:-opscrew-shop}_files"`);
    expect(text).toContain(`_volume="\${COMPOSE_PROJECT_NAME:-opscrew-shop}_sqlite"`);
    expect(text).not.toContain("basename");
  });

  it("leaves a plan without it as it was", () => {
    expect(snapshotParts(sqlite).map((part) => part.name)).toEqual(["db", "sqlite"]);
    expect(functions(sqlite)).not.toMatch(/_files|files\.tar/);
  });
});

/** {@link staging} as a game server whose agent is set to `agent` (`gameServer.agent`). */
const gameServer = (agent: Record<string, unknown>) =>
  DeployPlanSchema.parse({
    ...staging,
    deploy: { ...staging.deploy, strategy: "recreate" },
    gameServer: { agent },
  });
/** The game's shared data folder's part with the default `dataDir`. */
const GAME_DATA_PART = {
  name: "game-data",
  kind: "game-data",
  file: "game-data.tar",
  online: true,
  folder: "game-data/data",
};
/** A game server whose agent keeps its world backups in `game-backups/worlds`. */
const worlds = gameServer({
  enabled: true,
  worldDir: "world",
  allowedActions: ["game-update"],
  updateLimits: { requireBackupFirst: true },
  backupLimits: { dir: "worlds" },
});

describe("the game-server agent's world backups in a snapshot", () => {
  it("are the folder game-backups/<dir>, copied as game-backups.tar while the game runs, last", () => {
    expect(snapshotParts(worlds)).toEqual([
      ...snapshotParts(staging),
      GAME_DATA_PART,
      {
        name: "game-backups",
        kind: "game-backups",
        file: "game-backups.tar",
        online: true,
        folder: "game-backups/worlds",
      },
    ]);
    // Only while the agent keeps world backups.
    expect(snapshotParts(gameServer({ enabled: true, allowedActions: ["status"] }))).toEqual([
      ...snapshotParts(staging),
      GAME_DATA_PART,
    ]);
    const disabled = gameServer({
      enabled: false,
      worldDir: "world",
      allowedActions: ["world-backup"],
      backupLimits: { dir: "worlds" },
    });
    expect(snapshotParts(disabled)).toEqual(snapshotParts(staging));
  });

  it("are restored only with the server's own tools, never through partRestore's busybox", () => {
    const part = snapshotParts(worlds).find((each) => each.kind === "game-backups");
    expect(part).toBeDefined();
    if (part === undefined) return;
    expect(() => partRestore(part)).toThrow(/restored with the server's own tools/);
  });

  it("are copied and restored with tar in the app's folder, and a drill's into its own folder", () => {
    const own = snapshotFunctions(worlds, "app", '"$APPS_DIR"/shop-staging');
    expect(own).toContain("      [ -d game-backups/worlds ] || return 3");
    expect(own).toContain(
      `      tar -C game-backups/worlds -cf - . < /dev/null > .snapshots/"$2"/game-backups.tar 2>> .snapshots/snapshot.log || return 1`,
    );
    const restore = [
      "      _game_backups=game-backups/worlds",
      `      mkdir -p "$_game_backups" && find "$_game_backups" -mindepth 1 -delete && tar -C "$_game_backups" -xpf .snapshots/"$2"/game-backups.tar >> .snapshots/snapshot.log 2>&1`,
    ];
    expect(own.join("\n")).toContain(restore.join("\n"));
    const drill = restoreFunctions(worlds, "app", '"$APPS_DIR"/shop-staging', {
      name: "shop-staging-drill",
      file: `.drill/${A}/compose.yaml`,
      log: `.drill/${A}/restore.log`,
    });
    expect(drill.join("\n")).toContain(
      [
        `      _game_backups="$(dirname .drill/${A}/compose.yaml)"/game-backups/worlds`,
        `      mkdir -p "$_game_backups" && find "$_game_backups" -mindepth 1 -delete && tar -C "$_game_backups" -xpf .snapshots/"$2"/game-backups.tar >> .drill/${A}/restore.log 2>&1`,
      ].join("\n"),
    );
    expect(drill).not.toContain(restore[0]);
  });
});

describe("the game's shared data folder in a snapshot (#259)", () => {
  it("is the part game-data, game-data/<dataDir> copied as game-data.tar while the game runs, whenever the agent runs", () => {
    const mc = gameServer({ enabled: true, dataDir: "mc-data", allowedActions: ["status"] });
    expect(snapshotParts(mc).at(-1)).toEqual({ ...GAME_DATA_PART, folder: "game-data/mc-data" });
  });

  it("is copied and restored by busybox as root, the folder bind-mounted, and a drill's into its own folder", () => {
    const own = snapshotFunctions(worlds, "app", '"$APPS_DIR"/shop-staging');
    expect(own).toContain("      [ -d game-data/data ] || return 3");
    expect(own).toContain(
      `      docker run --rm --network none -v "$PWD"/game-data/data:/data:ro ${IMAGES.busybox.ref} sh -c 'tar -C /data -cf - .' < /dev/null > .snapshots/"$2"/game-data.tar 2>> .snapshots/snapshot.log || return 1`,
    );
    const restore = [
      '      _game_data="$PWD"/game-data/data',
      `      mkdir -p "$_game_data" && docker run --rm -i --network none -v "$_game_data":/data ${IMAGES.busybox.ref} sh -c 'find /data -mindepth 1 -delete && tar -C /data -xpf -' < .snapshots/"$2"/game-data.tar >> .snapshots/snapshot.log 2>&1`,
    ];
    expect(own.join("\n")).toContain(restore.join("\n"));
    const drill = restoreFunctions(worlds, "app", '"$APPS_DIR"/shop-staging', {
      name: "shop-staging-drill",
      file: `.drill/${A}/compose.yaml`,
      log: `.drill/${A}/restore.log`,
    });
    expect(drill).toContain(
      `      _game_data="$PWD"/"$(dirname .drill/${A}/compose.yaml)"/game-data/data`,
    );
    expect(drill.join("\n")).toContain(`>> .drill/${A}/restore.log 2>&1`);
    expect(drill).not.toContain(restore[0]);
    const part = snapshotParts(worlds).find((each) => each.kind === "game-data");
    expect(part === undefined ? undefined : partRestore(part).put?.("-")).toBe(
      "find /data -mindepth 1 -delete && tar -C /data -xpf -",
    );
  });
});

describe("the part restores in another project (a restore drill's copy)", () => {
  const ID = "20261118T120000Z";
  const project = {
    name: "shop-staging-drill",
    file: `.drill/${ID}/compose.yaml`,
    log: `.drill/${ID}/restore.log`,
  };
  const compose = `docker compose -p ${project.name} -f ${project.file}`;
  /** Every kind of part: the four databases, a cache, a queue, Dragonfly, a stop-only kind, SQLite and the kept folder. */
  const every = withFiles(
    withSqlite(
      inEnvironment(
        withServices([
          { kind: "postgres", name: "db" },
          { kind: "mysql", name: "orders" },
          { kind: "mariadb", name: "shopdb" },
          { kind: "mongodb", name: "docs" },
          { kind: "redis", name: "cache" },
          { kind: "valkey", name: "jobs", options: { mode: "queue" } },
          { kind: "dragonfly", name: "fly" },
          { kind: "rabbitmq", name: "mq" },
        ]),
        { name: "staging" },
      ),
      { dir: "db" },
    ),
    { dir: "uploads" },
  );
  const lines = restoreFunctions(every, "app", '"$APPS_DIR"/shop-staging', project);
  const text = lines.join("\n");

  it("aim every docker compose at the project, and the app's volumes at its own", () => {
    const uses = lines.filter((line) => line.includes("docker compose"));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toContain(compose);
    expect(text).not.toMatch(/docker compose (?!-p shop-staging-drill -f \.drill\/)/);
    expect(text).toContain('_volume="shop-staging-drill_sqlite"');
    expect(text).toContain('_volume="shop-staging-drill_files"');
    expect(text).not.toContain("COMPOSE_PROJECT_NAME");
    expect(text).not.toContain("basename");
  });

  it("read the snapshot only, and write their output to the project's log", () => {
    expect(text).not.toMatch(/snapshot_run "\$2" rw/);
    expect(text).toMatch(/snapshot_run "\$2" ro db /);
    expect(text).not.toMatch(/>\s*\.snapshots\//);
    expect(text).not.toContain(".snapshots/snapshot.log");
    expect(text).toContain(`>> ${project.log} 2>&1`);
    expect(text).not.toMatch(/rm -rf \.snapshots|mv .*\.snapshots/);
  });

  it("are only the restores and what they call: nothing that takes, lists or removes snapshots", () => {
    const defined = lines.flatMap((line) => /^([a-z_]+)\(\) \{$/.exec(line)?.[1] ?? []);
    expect(defined).toEqual([
      "part_file",
      "snapshot_run",
      "snapshot_box",
      "snapshot_start",
      "snapshot_untar",
      "snapshot_sqlite_volume",
      "snapshot_files_volume",
      "part_restore",
      "snapshot_complete",
      "snapshot_parts",
      "snapshot_restore",
    ]);
    expect(lines[0]).toBe("SNAPSHOT_PARTS='db orders shopdb docs cache jobs fly mq sqlite files'");
  });

  it("restore as the app's own do, but for the project", () => {
    const own = snapshotFunctions(every, "app", '"$APPS_DIR"/shop-staging')
      .join("\n")
      .replaceAll("docker compose", compose)
      .replaceAll(".snapshots/snapshot.log", project.log)
      .replaceAll('${COMPOSE_PROJECT_NAME:-$(basename "$PWD")}', project.name);
    const ownRestore = own.slice(
      own.indexOf("part_restore() {"),
      own.indexOf("snapshot_running() {"),
    );
    // Only the app's own puts back an empty SQLite volume (#571).
    const putBack = / {2}if \[ -n "\$\{SNAPSHOT_PUT_BACK:-\}" \][\s\S]*?\n {2}fi\n/;
    expect(ownRestore).toMatch(putBack);
    expect(text).toContain(ownRestore.replace(putBack, ""));
    expect(text).not.toContain("SNAPSHOT_PUT_BACK");
  });

  it("are none without a part on the server", () => {
    expect(
      restoreFunctions(testPlan({ postgres: false }), "app", '"$APPS_DIR"/shop', project),
    ).toEqual([]);
  });
});

describe.skipIf(!shWorks())("a drill's restore on the server", { timeout: 120_000 }, () => {
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-drill-")).replaceAll("\\", "/");
    fakeBin(work, { docker: FAKE_DOCKER, df: FAKE_DF, flock: FAKE_FLOCK, sleep: "#!/bin/sh" });
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it("loads the snapshot into the project's database, never the app's, and changes no snapshot", () => {
    upload(staging);
    snapshot(A, "2026-11-18T12:00:00Z", { db: "rows-at-A" });
    setDb("rows-now");
    const drill = {
      name: `${APP}-drill`,
      file: `.drill/${A}/compose.yaml`,
      log: `.drill/${A}/restore.log`,
    };
    write(at(drill.file), "");
    const before = readdirSync(at(`.snapshots/${A}`)).map((f) =>
      readFileSync(at(`.snapshots/${A}/${f}`), "utf8"),
    );
    const result = run(
      [
        'cd "$OPSCREW_APPS_DIR"/shop-staging',
        'APPS_DIR="$OPSCREW_APPS_DIR"',
        ...restoreFunctions(staging, "app", '"$APPS_DIR"/shop-staging', drill),
        `snapshot_complete ${A} || exit 9`,
        `snapshot_restore ${A}`,
      ],
      B,
    );
    expect(result.status, result.output).toBe(0);
    // The fake plays every project's database `db` as one file: the restore loaded the snapshot.
    expect(db()).toBe("rows-at-A");
    const composeCalls = calls().filter((call) => call.startsWith("docker compose"));
    expect(composeCalls.length).toBeGreaterThan(0);
    for (const call of composeCalls)
      expect(call).toContain(`compose -p ${APP}-drill -f ${drill.file} `);
    expect(oneOffs()).toEqual([`db ${A} ro`]);
    expect(read(drill.log)).toBeDefined();
    expect(snapshots()).toEqual([A]);
    expect(existsSync(at(".snapshots/snapshot.log"))).toBe(false);
    expect(
      readdirSync(at(`.snapshots/${A}`)).map((f) =>
        readFileSync(at(`.snapshots/${A}/${f}`), "utf8"),
      ),
    ).toEqual(before);
  });

  it("restores the game agent's world backups into the drill's folder, never the game's own", () => {
    upload(worlds);
    write(at("game-backups/worlds/world-1/level.dat"), "world at A");
    write(at(`.snapshots/${A}/taken`), "2026-11-18T12:00:00Z\n");
    const tar = spawnSync(
      "sh",
      ["-c", `tar -C game-backups/worlds -cf .snapshots/${A}/game-backups.tar .`],
      { cwd: appDir(), encoding: "utf8" },
    );
    expect(tar.status, tar.stderr).toBe(0);
    const size = statSync(at(`.snapshots/${A}/game-backups.tar`)).size;
    const services = [
      { name: "game-backups", kind: "game-backups", file: "game-backups.tar", size },
    ];
    const about = {
      id: A,
      kind: "release",
      taken: "2026-11-18T12:00:00Z",
      version: `sha256:${A}`,
      services,
    };
    write(at(`.snapshots/${A}/about.json`), `${JSON.stringify(about)}\n`);
    write(at("game-backups/worlds/world-1/level.dat"), "world now");
    write(at("game-backups/worlds/world-2/level.dat"), "a newer backup");
    const drill = {
      name: `${APP}-drill`,
      file: `.drill/${A}/compose.yaml`,
      log: `.drill/${A}/restore.log`,
    };
    write(at(drill.file), "");
    const result = run(
      [
        'cd "$OPSCREW_APPS_DIR"/shop-staging',
        'APPS_DIR="$OPSCREW_APPS_DIR"',
        ...restoreFunctions(worlds, "app", '"$APPS_DIR"/shop-staging', drill),
        `snapshot_complete ${A} || exit 9`,
        `snapshot_restore ${A}`,
      ],
      B,
    );
    expect(result.status, result.output).toBe(0);
    expect(readdirSync(at(`.drill/${A}/game-backups/worlds`))).toEqual(["world-1"]);
    expect(read(`.drill/${A}/game-backups/worlds/world-1/level.dat`)).toBe("world at A");
    expect(readdirSync(at("game-backups/worlds")).sort()).toEqual(["world-1", "world-2"]);
    expect(read("game-backups/worlds/world-1/level.dat")).toBe("world now");
    expect(calls().filter((call) => call.includes("compose"))).toEqual([]);
  });
});

describe("storage.volumes snapshots and restore functions (feature 069)", () => {
  it("lists each storage.volumes entry under volumes/<name>.tar.gz alongside unchanged files.tar", () => {
    const plan = DeployPlanSchema.parse({
      ...withFiles(withServices([]), { dir: "uploads" }),
      storage: {
        files: { dir: "uploads" },
        volumes: [
          { name: "media", dir: "storage/media" },
          { name: "app-cache", dir: "storage/cache" },
        ],
      },
    });
    const parts = snapshotParts(plan);
    expect(parts).toEqual([
      { name: "files", kind: "files", file: "files.tar", online: true },
      {
        name: "vol_media",
        kind: "volume",
        file: "volumes/media.tar.gz",
        online: true,
        volumeKey: "vol_media",
      },
      {
        name: "vol_app_cache",
        kind: "volume",
        file: "volumes/app-cache.tar.gz",
        online: true,
        volumeKey: "vol_app_cache",
      },
    ]);
    const mediaPart = parts[1];
    if (mediaPart === undefined) throw new Error("expected vol_media snapshot part");
    expect(partRestore(mediaPart)).toEqual({
      stop: false,
      put: expect.any(Function),
    });
    expect(partRestore(mediaPart).put?.("-")).toBe(
      "find /data -mindepth 1 -delete && tar -C /data -xzpf -",
    );

    const script = snapshotFunctions(plan, "app", '"$APPS_DIR"/shop').join("\n");
    expect(script).toContain("snapshot_app_volume() {");
    expect(script).toContain("snapshot_app_volume vol_media || return 3");
    expect(script).toContain('mkdir -p .snapshots/"$2"/volumes');
    expect(script).toContain("tar -C /data -czf - .");
    expect(script).toContain('.snapshots/"$2"/volumes/media.tar.gz');
    expect(script).toContain('.snapshots/"$2"/volumes/app-cache.tar.gz');
    expect(script).toContain("tar -C /data -xzpf -");

    const drill = {
      name: "shop-drill",
      file: ".drill/1/compose.yaml",
      log: ".drill/1/restore.log",
    };
    const restoreScript = restoreFunctions(plan, "app", '"$APPS_DIR"/shop', drill).join("\n");
    expect(restoreScript).toContain('_volume="shop-drill_$1"');
    expect(restoreScript).toContain("snapshot_app_volume vol_media || return 1");
    expect(restoreScript).toContain("snapshot_app_volume vol_app_cache || return 1");
  });
});

describe("storage server snapshots (feature 076, T7617)", () => {
  function sftpStoragePlan(options?: { ownDir?: string; offsite?: boolean }): DeployPlan {
    const base = garageStoragePlan(
      options?.ownDir === undefined ? undefined : { dir: options.ownDir },
    );
    return {
      ...base,
      services: [],
      storage: undefined,
      servers: base.servers?.map((server) => ({
        ...server,
        storage:
          server.storage === undefined
            ? undefined
            : { ...server.storage, kind: "sftp-links" as const },
      })),
      ...(options?.offsite === true
        ? {
            snapshots: {
              offsite: {
                provider: "r2" as const,
                bucket: "shop-backups",
                days: 14,
              },
            },
          }
        : {}),
    };
  }

  function s3StoragePlan(): DeployPlan {
    return garageStoragePlan();
  }

  it("places snapshots in <root>/.snapshots on a storage server and .snapshots elsewhere", () => {
    const created = sftpStoragePlan();
    expect(storageSnapshotsDir(created, "files")).toBe("/srv/storage/.snapshots");
    expect(storageSnapshotsDir(created, "app")).toBe(".snapshots");
    const own = sftpStoragePlan({ ownDir: "/mnt/media" });
    expect(storageSnapshotsDir(own, "files")).toBe("/mnt/media/.snapshots");
  });

  it("exposes storage-files part for sftp-links with storage-files.tar and never includes links.keys", () => {
    const plan = sftpStoragePlan();
    const parts = snapshotParts(plan, "files");
    expect(parts).toEqual([
      {
        name: "files",
        kind: "storage-files",
        file: "storage-files.tar",
        online: true,
        folder: `/srv/storage/${plan.app.name}/files`,
      },
    ]);
    const part = parts[0];
    if (part === undefined) throw new Error("expected storage-files part");
    expect(partRestore(part)).toEqual({
      stop: false,
      put: expect.any(Function),
    });
    expect(partRestore(part).put?.("-")).toBe(
      "find /data -mindepth 1 -delete && tar -C /data -xpf -",
    );

    const script = snapshotScript(plan, "files").join("\n");
    expect(script).toContain("/srv/storage/.snapshots");
    expect(script).toContain(`/srv/storage/${plan.app.name}/files:/data:ro`);
    // The restore drill creates its own temporary links.keys. The capture functions
    // must never read or archive a signing key, and no step may use the live key folder.
    const capture = snapshotFunctions(plan, "files", '"$APPS_DIR"/shop').join("\n");
    expect(capture).toContain("storage-files.tar");
    expect(capture).not.toContain("links.keys");
    // The embedded verifier names its container path. Only the drill creates a test key.
    const outsideDrill = script
      .replaceAll("`${VERIFIER_KEYS_DIR}/links.keys`", "")
      .replaceAll('"$_drill_dir"/keys/links.keys', "");
    expect(outsideDrill).not.toContain("links.keys");
    expect(script).not.toContain("/srv/storage-edge");
    // Volume space check: folder size + 1 GiB (1048576 KiB) before copying.
    expect(script).toContain("_sf_need=$(( _sf_used + 1048576 ))");
    expect(script).toContain("needs %s KiB free (its size plus 1 GiB) on the storage volume");
    // Metadata recorded into about.json: count, bytes, archive SHA-256.
    expect(script).toContain("sha256sum");
    expect(script).toContain(',"files":%s,"bytes":%s,"sha256":"%s"');
    expect(script).toContain("_about_meta");
  });

  it("includes storage-files.tar unchanged in the off-site upload list from <root>/.snapshots", () => {
    const plan = sftpStoragePlan({ offsite: true });
    const script = snapshotScript(plan, "files").join("\n");
    expect(script).toContain(
      `_offsite_files="$(grep -o '"file":"[^"]*"' /srv/storage/.snapshots/"$1"/about.json | cut -d '"' -f 4 || :)"`,
    );
    expect(script).toContain('-v /srv/storage/.snapshots/"$1":/snapshot:ro');
    expect(script).toContain('for f in "$@" about.json; do late put "$f" || exit 1; done');
  });

  it("captures Garage bucket info before stopping Garage on an s3 storage server", () => {
    const plan = s3StoragePlan();
    const parts = snapshotParts(plan, "files");
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      name: "bucket",
      kind: "garage",
      file: "bucket.tar",
      online: false,
    });
    const script = snapshotScript(plan, "files").join("\n");
    expect(script).toContain("/srv/storage/.snapshots");
    const infoAt = script.indexOf("/garage bucket info 'shop-uploads'");
    const tarAt = script.indexOf("snapshot_tar bucket");
    expect(infoAt).toBeGreaterThan(-1);
    expect(tarAt).toBeGreaterThan(infoAt);
    expect(script).toContain(',"objects":%s,"objectSize":"%s"');
  });

  it.skipIf(!shWorks())("starts a stop-only service again whatever signals come (#621)", () => {
    const script = snapshotScript(s3StoragePlan(), "files").join("\n");
    const [tar = ""] = /^snapshot_tar\(\) \{\n[\s\S]*?\n\}$/m.exec(script) ?? [];
    const root = mkdtempSync(join(tmpdir(), "opscrew-tar-"));
    try {
      const result = spawnSync("sh", ["-s"], {
        cwd: root,
        encoding: "utf8",
        input: [
          "docker() { echo c-bucket; }",
          "snapshot_stop_clean() { :; }",
          "snapshot_room() { :; }",
          // The run is cancelled during the copy, and again while the service starts, which also
          // ends Docker's own command.
          'snapshot_box() { kill -s TERM "$$"; }',
          "snapshot_start() {",
          '  if [ ! -e cut ]; then : > cut; kill -s INT "$$"; return 130; fi',
          "  echo started",
          "}",
          tar.replace(/_half=\S+/, "_half=copy.tar"),
          "snapshot_tar bucket version",
        ].join("\n"),
      });
      expect(result.stdout, result.stderr).toBe("started\n");
      expect(result.status).toBe(143);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
