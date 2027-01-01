// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * `storage.volumes[].snapshot` (#617, T7012) in the real `snapshot.sh take` against a fake Docker:
 * a `stopped` folder's containers stop in their order for its copy and start again, also after a
 * failed copy, a signal and a run that was killed; a `none` folder is in no snapshot.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testPlan } from "../__fixtures__/plans";
import { withOwnDatabase } from "./__fixtures__/own-database";
import { withBuild, withProcesses } from "./__fixtures__/plans";
import { FAKE_DF, FAKE_FLOCK, fakeBin, shWorks, write } from "./__fixtures__/sh";
import { snapshotScript } from "./snapshot-script";
import { STOPPED_CONTAINERS, snapshotParts } from "./snapshots";
import { switchCommands } from "./switch";

const BASE = withProcesses(withBuild(testPlan(), "railpack", { language: "node", version: "22" }), {
  workers: [{ name: "worker", command: "node worker.js" }],
});
const PLAN = withOwnDatabase(BASE);
const ENCRYPTED = DeployPlanSchema.parse({
  ...PLAN,
  dataEncryption: { backing: "file", sizeGb: 20 },
});
const PG = "vol_pgdata";

/** Every container of the app and the folders it mounts. */
const CONTAINERS: Record<string, readonly string[]> = {
  app: [PG, "vol_uploads", "vol_scratch"],
  worker: [PG, "vol_uploads", "vol_scratch"],
  pg: [PG, "vol_scratch"],
  indexer: [PG],
  idle: [],
};

/**
 * The fake `docker`: a container `c-<service>` is the folder $WORK/c/c-<service>, with its `state`
 * (`running` or `exited`), `policy` and `exit`. A folder's copy prints which containers ran
 * meanwhile; it fails for COPY_FAIL's folder (and fills the disk with FILL_DISK), first sends the script SIGNAL for SIGNAL_AT's, and
 * locks the encrypted data for LOCK_AT's. A folder has FOLDER_KB. `ps` fails with PS_FAILS. Each
 * start notes the unfinished copy that is still on the disk then. The first time the script asks
 * whether WAIT_SIGNAL_AT is healthy, it starts still, and the script and its copy get SIGNAL. The
 * first start of START_CUT's ends with nothing done, as a docker command that got a signal, and
 * START_FAIL's never starts.
 */
const FAKE_DOCKER = [
  "#!/bin/sh",
  'echo "$*" >> "$WORK/docker.log"',
  'c="$WORK/c"; for last in "$@"; do :; done',
  'runs() { [ "$(cat "$1/state")" = running ]; }',
  // `vol_<name>` or `files`, of the volume with or without its project before it.
  'part() { case "$1" in *vol_*) echo "vol_${1##*vol_}" ;; *) echo "${1##*_}" ;; esac; }',
  'case "$1 $2" in',
  '  "ps -q")',
  '    if [ -n "${PS_FAILS:-}" ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi',
  '    for arg in "$@"; do case "$arg" in volume=*) v="${arg#volume=}" ;; esac; done',
  '    for d in "$c"/*; do if runs "$d" && cut -d " " -f 1 "$d/mounts" | grep -qx "$(part "$v")"; then basename "$d"; fi; done ;;',
  '  "inspect --format")',
  '    case "$3" in',
  '      *compose.service*) cat "$c/$last/service" ;;',
  '      *RestartPolicy*) cat "$c/$last/policy" ;;',
  '      *ExitCode*) cat "$c/$last/exit" ;;',
  '      *Mounts*) sed -n "s/^\\([^ ]*\\)$/shop_\\1/p" "$c/$last/mounts" | tr "\\n" " " ;;',
  '      *) if [ "$last" = "${WAIT_SIGNAL_AT:-}" ] && [ ! -f "$WORK/signalled" ]; then',
  '          : > "$WORK/signalled"',
  '          kill -s "$SIGNAL" "$(cat "$WORK/copy-pid")" "$SNAP_PID" 2> /dev/null',
  "          echo running:starting",
  "        else",
  '          echo "$(cat "$c/$last/state"):"',
  "        fi ;;",
  "    esac ;;",
  '  "inspect "*) [ -d "$c/$last" ] ;;',
  '  "update --restart") if [ "$3" = always ]; then echo "$PPID" > "$WORK/copy-pid"; fi; p="$3"; shift 3; for id in "$@"; do echo "$p" > "$c/$id/policy"; done ;;',
  '  "stop -t")',
  "    shift 3",
  '    for id in "$@"; do',
  '      runs "$c/$id" || continue',
  '      echo exited > "$c/$id/state"',
  '      case " ${KILLED:-} " in *" $id "*) echo 137 ;; *) echo 0 ;; esac > "$c/$id/exit"',
  "    done ;;",
  '  "start "*)',
  '    if [ "$last" = "${START_FAIL:-}" ]; then echo "cannot start" >&2; exit 1; fi',
  '    if [ "$last" = "${START_CUT:-}" ] && [ ! -f "$WORK/start-cut" ]; then : > "$WORK/start-cut"; exit 130; fi',
  '    ls -d "$OPSCREW_APPS_DIR"/shop/.snapshots/*.taking >> "$WORK/partial-at-start" 2> /dev/null',
  '    echo running > "$c/$last/state" ;;',
  '  "run --rm")',
  '    for arg in "$@"; do case "$arg" in shop_*:/data*) v="$(part "${arg%%:*}")" ;; esac; done',
  '    case "$*" in *"du -sk"*) printf "%s\\t/data\\n" "${FOLDER_KB:-1000}"; exit 0 ;; esac',
  '    if [ "$v" = "${LOCK_AT:-}" ]; then rm -f "$OPSCREW_UNLOCKED_DIR/shop"; fi',
  '    if [ "$v" = "${SIGNAL_AT:-}" ]; then kill -s "$SIGNAL" "$PPID" "$SNAP_PID"; fi',
  '    if [ "$v" = "${COPY_FAIL:-}" ]; then echo "tar: no space" >&2; if [ -n "${FILL_DISK:-}" ]; then touch "$WORK/disk-full"; fi; exit 1; fi',
  '    echo "$v with$(for d in "$c"/*; do if runs "$d"; then printf " %s" "$(cat "$d/service")"; fi; done)" ;;',
  "esac",
].join("\n");

/** `sudo` prints the encrypted volume's header, a part of an encrypted app's snapshots. */
const FAKE_SUDO = "#!/bin/sh\necho header";

let work = "";
const dir = () => `${work}/srv/apps/shop`;
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
const calls = () => (read(`${work}/docker.log`) ?? "").split("\n").filter(Boolean);
/** Whether the folder's files were read, not only its size. */
const copied = () =>
  calls().some((call) => call.includes("shop_vol_pgdata:/data") && !call.includes("du -sk"));
const field = (service: string, name: string) => read(`${work}/c/c-${service}/${name}`)?.trim();
const ALL = Object.keys(CONTAINERS);
const running = () => ALL.filter((service) => field(service, "state") === "running");
const policies = () => ALL.map((service) => field(service, "policy"));
const POLICIES = ALL.map(() => "unless-stopped");
const snapshots = () =>
  existsSync(`${dir()}/.snapshots`)
    ? readdirSync(`${dir()}/.snapshots`).filter((name) => /^\d{8}T/.test(name))
    : [];

/** The app's folder with `plan`'s script, every container running. */
function server(plan: DeployPlan = PLAN): void {
  write(`${dir()}/snapshot.sh`, `${snapshotScript(plan).join("\n")}\n`);
  write(`${dir()}/.env`, `APP_IMAGE=ghcr.io/acme/shop@sha256:${"a".repeat(64)}\n`);
  for (const [service, mounts] of Object.entries(CONTAINERS)) {
    const container = `${work}/c/c-${service}`;
    write(`${container}/service`, `${service}\n`);
    write(`${container}/policy`, "unless-stopped\n");
    write(`${container}/exit`, "0\n");
    write(`${container}/mounts`, `${mounts.join("\n")}\n`);
    write(`${container}/state`, "running\n");
  }
}

function take(env: Record<string, string> = {}, args: string[] = ["manual"]) {
  const result = spawnSync(
    "sh",
    [
      "-c",
      'PATH="$(cd "$WORK/bin" && pwd):$PATH"; SNAP_PID=$$; export PATH SNAP_PID; exec sh "$0" take "$@"',
      `${dir()}/snapshot.sh`,
      ...args,
    ],
    {
      env: {
        ...process.env,
        WORK: work,
        OPSCREW_APPS_DIR: `${work}/srv/apps`,
        OPSCREW_EDGE_DIR: `${work}/srv/edge`,
        OPSCREW_UNLOCKED_DIR: `${work}/unlocked`,
        ...env,
      },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  return {
    status: result.status,
    id: result.stdout.trim(),
    output: `${result.stdout}${result.stderr}`,
  };
}

describe("the plan's parts", () => {
  it("copies a stopped folder with its containers stopped, a none folder never", () => {
    expect(
      snapshotParts(PLAN).map(({ name, online, stopsApp }) => ({ name, online, stopsApp })),
    ).toEqual([
      { name: PG, online: false, stopsApp: true },
      { name: "vol_uploads", online: true, stopsApp: undefined },
    ]);
  });

  it("renders the same script for live as without the field", () => {
    const volumes = (snapshot?: string) => [
      { name: "pgdata", dir: "pgdata", ...(snapshot === undefined ? {} : { snapshot }) },
      { name: "scratch", dir: "scratch" },
    ];
    const script = snapshotScript(withOwnDatabase(BASE, { volumes: volumes() })).join("\n");
    expect(snapshotScript(withOwnDatabase(BASE, { volumes: volumes("live") })).join("\n")).toBe(
      script,
    );
    expect(script).not.toContain("snapshot_stopped");
  });
});

describe("the kept folder's own choice (storage.files.snapshot)", () => {
  const withFiles = (snapshot?: string) =>
    DeployPlanSchema.parse({
      ...BASE,
      storage: { files: { dir: "data", ...(snapshot === undefined ? {} : { snapshot }) } },
    });
  const kept = (plan: DeployPlan) => snapshotParts(plan).find(({ name }) => name === "files");

  it("is live by default on a server, whose script stays as it was, and keeps its part's name", () => {
    expect(kept(withFiles())).toEqual({
      name: "files",
      kind: "files",
      file: "files.tar",
      online: true,
    });
    const script = snapshotScript(withFiles()).join("\n");
    expect(snapshotScript(withFiles("live")).join("\n")).toBe(script);
    expect(script).not.toContain("snapshot_stopped");
    expect(kept(withFiles("stopped"))).toEqual({
      name: "files",
      kind: "files",
      file: "files.tar",
      online: false,
      stopsApp: true,
    });
    expect(kept(withFiles("none"))).toBeUndefined();
  });

  it("stops the app by default on the user's own Swarm, SQLite's folder too", () => {
    const own = (storage: object) =>
      snapshotParts({
        ...BASE,
        target: {
          provider: "own",
          mode: "vps-compose",
          arch: "amd64",
          access: "public",
          swarm: true,
        },
        storage,
      } as DeployPlan).filter(({ name }) => name === "files" || name === "sqlite");
    expect(own({ files: { dir: "data" }, sqlite: { dir: "db" } })).toMatchObject([
      { name: "sqlite", online: false, stopsApp: true },
      { name: "files", online: false, stopsApp: true },
    ]);
    expect(own({ files: { dir: "data", snapshot: "live" } })).toMatchObject([{ online: true }]);
  });
});

describe.skipIf(!shWorks())("snapshot.sh take with a stopped folder", { timeout: 120_000 }, () => {
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-snapshot-stopped-")).replaceAll("\\", "/");
    fakeBin(work, { docker: FAKE_DOCKER, df: FAKE_DF, flock: FAKE_FLOCK });
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  it("stops who mounts it, the app first and each companion after those that need it, and starts them again", () => {
    server();
    const taken = take();
    expect(taken.status, taken.output).toBe(0);
    const at = `${dir()}/.snapshots/${taken.id}`;
    // Copied while only the container that doesn't mount it ran; the live folder before that.
    expect(read(`${at}/volumes/pgdata.tar.gz`)).toBe("vol_pgdata with idle\n");
    expect(read(`${at}/volumes/uploads.tar.gz`)).toBe(
      "vol_uploads with app idle indexer pg worker\n",
    );
    const about = JSON.parse(read(`${at}/about.json`) ?? "null");
    expect(about.services.map((each: { name: string }) => each.name).sort()).toEqual([
      PG,
      "vol_uploads",
    ]);
    const steps = calls().filter((call) => /^(stop|start|update) /.test(call));
    expect(steps).toEqual([
      expect.stringMatching(/^update --restart always c-/),
      "stop -t 120 c-app c-worker",
      "stop -t 120 c-indexer",
      "stop -t 120 c-pg",
      "start c-pg",
      "update --restart unless-stopped c-pg",
      "start c-indexer",
      "update --restart unless-stopped c-indexer",
      "start c-app",
      "update --restart unless-stopped c-app",
      "start c-worker",
      "update --restart unless-stopped c-worker",
    ]);
    expect(running()).toEqual(ALL);
    expect(policies()).toEqual(POLICIES);
    expect(existsSync(`${dir()}/${STOPPED_CONTAINERS}`)).toBe(false);
  });

  it("stops the app and its worker for the kept folder, in its own volume and archive", () => {
    const plan = DeployPlanSchema.parse({
      ...BASE,
      services: [],
      externalServices: [],
      storage: { files: { dir: "data", snapshot: "stopped" } },
    });
    write(`${dir()}/snapshot.sh`, `${snapshotScript(plan).join("\n")}\n`);
    write(`${dir()}/.env`, `APP_IMAGE=ghcr.io/acme/shop@sha256:${"a".repeat(64)}\n`);
    for (const service of ["app", "worker", "idle"]) {
      const container = `${work}/c/c-${service}`;
      write(`${container}/service`, `${service}\n`);
      write(`${container}/policy`, "unless-stopped\n");
      write(`${container}/exit`, "0\n");
      write(`${container}/mounts`, service === "idle" ? "other\n" : "files\n");
      write(`${container}/state`, "running\n");
    }
    const taken = take();
    expect(taken.status, taken.output).toBe(0);
    // Copied while only the container that doesn't mount it ran.
    expect(read(`${dir()}/.snapshots/${taken.id}/files.tar`)).toBe("files with idle\n");
    expect(calls().filter((call) => /^(stop|start) /.test(call))).toEqual([
      "stop -t 120 c-app c-worker",
      "start c-app",
      "start c-worker",
    ]);
  });

  it("starts them again after a copy that failed, and leaves no snapshot", () => {
    server();
    const taken = take({ COPY_FAIL: PG });
    expect(taken.status).not.toBe(0);
    expect(taken.output).toContain(`The copy of ${PG} failed.`);
    expect(running()).toEqual(ALL);
    expect(policies()).toEqual(POLICIES);
    expect(snapshots()).toEqual([]);
    expect(existsSync(`${dir()}/${STOPPED_CONTAINERS}`)).toBe(false);
  });

  it("says the disk is too full when a copy failed for want of room (#786)", () => {
    server();
    const taken = take({ COPY_FAIL: PG, FILL_DISK: "1" });
    expect(taken.status).toBe(2);
    expect(taken.output).toContain(`The copy of ${PG} failed.`);
    expect(taken.output).toContain("so OpsCrew took no snapshot. Free some space");
    expect(running()).toEqual(ALL);
    expect(snapshots()).toEqual([]);
  });

  it.each([
    ["the app", "app"],
    ["a companion", "pg"],
  ])("fails, naming %s, when it does not start again on a full disk (#786)", (_, service) => {
    const fails = { COPY_FAIL: PG, START_FAIL: `c-${service}` };
    for (const env of [{ ...fails, FILL_DISK: "1" }, fails]) {
      server();
      rmSync(`${work}/disk-full`, { force: true });
      const taken = take(env);
      expect(taken.status, taken.output).toBe(1);
      expect(taken.output).toContain(
        `${service} did not start again after the copy of its folder.`,
      );
      expect(taken.output).not.toContain("Free some space");
      expect(running()).toEqual(ALL.filter((each) => each !== service));
      expect(snapshots()).toEqual([]);
      // The next snapshot tries again.
      expect(read(`${dir()}/${STOPPED_CONTAINERS}`)).toContain(`c-${service} ${service} `);
    }
  });

  it.each(["app", "worker", "pg"])(
    "copies nothing when Docker had to kill %s, which writes there, and starts all again",
    (service) => {
      server();
      const taken = take({ KILLED: `c-${service}` });
      expect(taken.status).not.toBe(0);
      expect(taken.output).toContain(
        `${service} did not stop cleanly within 120 seconds: Docker killed it. Its program may ignore the stop signal, or need more time or memory. OpsCrew did not copy its files.`,
      );
      expect(copied()).toBe(false);
      expect(running()).toEqual(ALL);
      expect(policies()).toEqual(POLICIES);
      expect(snapshots()).toEqual([]);
    },
  );

  it("copies nothing of an app with its database in its kept folder when Docker had to kill it", () => {
    server();
    const kept = (snapshot: string) =>
      DeployPlanSchema.parse({
        ...BASE,
        ...{ services: [], externalServices: [], storage: { files: { dir: "data", snapshot } } },
      });
    write(`${dir()}/snapshot.sh`, `${snapshotScript(kept("stopped")).join("\n")}\n`);
    for (const service of ["app", "worker"]) write(`${work}/c/c-${service}/mounts`, "files\n");
    const taken = take({ KILLED: "c-app" });
    expect(taken.status).not.toBe(0);
    expect(taken.output).toContain("app did not stop cleanly within 120 seconds");
    expect(running()).toEqual(ALL);
    expect(snapshots()).toEqual([]);

    // Copied while it runs, nothing stops, so nothing is killed.
    write(`${dir()}/snapshot.sh`, `${snapshotScript(kept("live")).join("\n")}\n`);
    write(`${work}/docker.log`, "");
    const live = take({ KILLED: "c-app" });
    expect(live.status, live.output).toBe(0);
    expect(calls().some((call) => call.startsWith("stop "))).toBe(false);
  });

  it("copies all the same when Docker had to kill what can't write to the stopped folder", () => {
    server();
    // The script asks which mounts are writable: this app's own `stopped` one isn't.
    write(`${work}/c/c-app/mounts`, `${PG} ro\nvol_uploads\nvol_scratch\n`);
    const taken = take({ KILLED: "c-app" });
    expect(taken.status, taken.output).toBe(0);
    expect(copied()).toBe(true);
    expect(running()).toEqual(ALL);
  });

  it.each(["HUP", "INT", "TERM"])(
    "starts them again when SIG%s ends it during the copy",
    (name) => {
      server();
      const taken = take({ SIGNAL_AT: PG, SIGNAL: name });
      expect(taken.status).not.toBe(0);
      // The script's own shell may end at once; the copy's starts the containers before it ends.
      const until = Date.now() + 20_000;
      while (Date.now() < until && existsSync(`${dir()}/${STOPPED_CONTAINERS}`)) {
        spawnSync("sh", ["-c", "sleep 0.2"]);
      }
      expect(running()).toEqual(ALL);
      expect(policies()).toEqual(POLICIES);
      expect(existsSync(`${dir()}/${STOPPED_CONTAINERS}`)).toBe(false);
      // The unfinished folder is no snapshot; the next one clears it.
      expect(snapshots().filter((name) => !name.endsWith(".taking"))).toEqual([]);
      const next = take();
      expect(next.status, next.output).toBe(0);
      expect(snapshots()).toEqual([next.id]);
    },
  );

  it.each([
    ["in the normal course", {}],
    ["after a first signal cut the copy", { SIGNAL_AT: PG }],
    ["and cuts Docker's own command short", { START_CUT: "c-app" }],
  ])("goes on when a signal comes while a companion gets healthy again, %s (#621)", (_, env) => {
    for (const SIGNAL of ["INT", "TERM", "HUP"]) {
      for (const file of ["signalled", "start-cut"]) rmSync(`${work}/${file}`, { force: true });
      server();
      take({ ...env, WAIT_SIGNAL_AT: "c-pg", SIGNAL });
      const until = Date.now() + 20_000;
      while (Date.now() < until && existsSync(`${dir()}/${STOPPED_CONTAINERS}`)) {
        spawnSync("sh", ["-c", "sleep 0.2"]);
      }
      expect(existsSync(`${work}/signalled`)).toBe(true);
      expect(running()).toEqual(ALL);
      expect(policies()).toEqual(POLICIES);
      expect(existsSync(`${dir()}/${STOPPED_CONTAINERS}`)).toBe(false);
    }
  });

  /** What a run that was killed (SIGKILL, a power cut) leaves: stopped, under `always`. */
  function killed(plan: DeployPlan = PLAN): void {
    server(plan);
    const stopped = ["app", "worker", "pg", "indexer"];
    for (const service of stopped) {
      write(`${work}/c/c-${service}/state`, "exited\n");
      write(`${work}/c/c-${service}/policy`, "always\n");
    }
    write(
      `${dir()}/${STOPPED_CONTAINERS}`,
      stopped.map((service) => `c-${service} ${service} unless-stopped\n`).join(""),
    );
  }

  it("first starts what a killed run left stopped, then takes the snapshot", () => {
    killed();
    const taken = take();
    expect(taken.status, taken.output).toBe(0);
    const steps = calls();
    expect(steps.indexOf("start c-pg")).toBeGreaterThan(-1);
    expect(steps.indexOf("start c-pg")).toBeLessThan(steps.indexOf("stop -t 120 c-app c-worker"));
    expect(read(`${dir()}/.snapshots/${taken.id}/volumes/uploads.tar.gz`)).toContain(" app");
    expect(running()).toEqual(ALL);
    expect(policies()).toEqual(POLICIES);
  });

  it("only gives the policy back, and starts nothing, in an app somebody stopped since", () => {
    killed();
    write(`${dir()}/.stopped`, "");
    take();
    expect(calls().some((call) => call.startsWith("start "))).toBe(false);
    expect(policies()).toEqual(POLICIES);
  });

  /** The encrypted app, its data open. */
  function encrypted(): void {
    server(ENCRYPTED);
    write(`${work}/unlocked/shop`, "");
    fakeBin(work, { docker: FAKE_DOCKER, df: FAKE_DF, flock: FAKE_FLOCK, sudo: FAKE_SUDO });
  }

  it("starts what it stopped itself, whatever holds the app by then (#621)", () => {
    // `encryption …`: the data moved into its encrypted volume, and the first deploy takes a copy.
    for (const [plan, held] of [
      [ENCRYPTED, "encryption 2026-12-26T10:00:00Z\n"],
      [PLAN, ""],
    ] as const) {
      if (plan === ENCRYPTED) encrypted();
      else server(plan);
      write(`${dir()}/.snapshots/.held`, held);
      const taken = take({}, ["release"]);
      expect(calls().some((call) => call.startsWith("stop "))).toBe(true);
      expect(running(), taken.output).toEqual(ALL);
      expect(policies()).toEqual(POLICIES);
      expect(existsSync(`${dir()}/${STOPPED_CONTAINERS}`)).toBe(false);
    }
  });

  it("starts nothing on the plain disk when the encrypted data is locked by then, and says how to go on (#621)", () => {
    encrypted();
    const taken = take({ LOCK_AT: PG });
    expect(taken.status).not.toBe(0);
    expect(calls().some((call) => call.startsWith("start "))).toBe(false);
    expect(running()).toEqual(["idle"]);
    expect(taken.output).toContain("opscrew unlock");
    // The list stays, so the next snapshot after the unlock starts them.
    expect(existsSync(`${dir()}/${STOPPED_CONTAINERS}`)).toBe(true);
    write(`${work}/unlocked/shop`, "");
    take();
    expect(running()).toEqual(ALL);
    expect(policies()).toEqual(POLICIES);
  });

  it("starts after a killed run what only the app's own encryption holds, nothing a restore holds (#621)", () => {
    for (const [held, starts] of [
      ["encryption 2026-12-26T10:00:00Z\n", true],
      ["", false],
    ] as const) {
      killed(ENCRYPTED);
      write(`${work}/unlocked/shop`, "");
      write(`${work}/docker.log`, "");
      write(`${dir()}/.snapshots/.held`, held);
      take({ PS_FAILS: "1" }, ["release"]);
      expect(calls().includes("start c-pg")).toBe(starts);
      expect(policies()).toEqual(POLICIES);
    }
  });

  it("starts only the companions after a killed run of an app that is closed for maintenance (#621)", () => {
    killed();
    write(`${dir()}/.maintenance`, "{}");
    const taken = take();
    expect(taken.status, taken.output).toBe(0);
    expect(running()).toEqual(["pg", "indexer", "idle"]);
    expect(policies()).toEqual(POLICIES);
    expect(existsSync(`${dir()}/${STOPPED_CONTAINERS}`)).toBe(false);
  });

  it("removes the unfinished copy before it starts anything (#621)", () => {
    const faults: Record<string, string>[] = [{ COPY_FAIL: PG }, { SIGNAL_AT: PG, SIGNAL: "TERM" }];
    for (const env of faults) {
      server();
      expect(take(env).status).not.toBe(0);
      const until = Date.now() + 20_000;
      while (Date.now() < until && existsSync(`${dir()}/${STOPPED_CONTAINERS}`)) {
        spawnSync("sh", ["-c", "sleep 0.2"]);
      }
      expect(running()).toEqual(ALL);
      expect(read(`${work}/partial-at-start`)).toBe("");
    }
  });

  it("stops nothing when the folder may not fit on the disk (#621)", () => {
    server();
    // 100 GiB with 20 GiB free, of which 10 % must stay free: 10 GiB of room.
    const disk = { DISK_TOTAL_KB: "104857600", DISK_FREE_KB: "20971520" };
    const taken = take({ ...disk, FOLDER_KB: "10485761" });
    expect(taken.status).toBe(2);
    expect(taken.output).toContain("needs up to 10241 MB");
    expect(calls().some((call) => call.startsWith("stop "))).toBe(false);
    expect(running()).toEqual(ALL);
    expect(snapshots()).toEqual([]);
    const fits = take({ ...disk, FOLDER_KB: "10485760" });
    expect(fits.status, fits.output).toBe(0);
  });

  it("takes no snapshot when Docker doesn't say what uses the folder (#621)", () => {
    server();
    const taken = take({ PS_FAILS: "1" });
    expect(taken.status).not.toBe(0);
    expect(copied()).toBe(false);
    expect(running()).toEqual(ALL);
    expect(snapshots()).toEqual([]);
  });

  it("copies the folder although a companion that only reads it had to be killed (#621)", () => {
    server();
    write(`${work}/c/c-indexer/mounts`, `${PG} ro\n`);
    const taken = take({ KILLED: "c-indexer" });
    expect(taken.status, taken.output).toBe(0);
    expect(running()).toEqual(ALL);
  });

  it("looks for a container of another name on a folder before a restore or rollback stops the app (#621)", () => {
    const restore = snapshotScript(PLAN).join("\n");
    const alone = restore.indexOf("if ! snapshot_alone $_parts; then return 1; fi");
    expect(alone).toBeGreaterThan(restore.indexOf('_parts="$(snapshot_parts "$_id")"'));
    expect(alone).toBeLessThan(restore.indexOf("OpsCrew restores the snapshot %s:"));
    const rollback = switchCommands(
      DeployPlanSchema.parse({ ...PLAN, deploy: { ...PLAN.deploy, snapshots: true } }),
      [],
    ).join("\n");
    const before = rollback.indexOf("if ! snapshot_alone ");
    expect(before).toBeGreaterThan(rollback.indexOf('! snapshot_complete "$target"'));
    expect(before).toBeLessThan(rollback.indexOf("The rollback changes the database:"));
    const none = { ...PLAN, companions: [] };
    expect(snapshotScript(none).join("\n")).not.toContain("snapshot_alone");
    expect(switchCommands(none, []).join("\n")).not.toContain("snapshot_alone");
  });

  it("stops nothing when --skip leaves the folder out", () => {
    server();
    const taken = take({}, ["manual", "--skip", PG]);
    expect(taken.status, taken.output).toBe(0);
    expect(calls().some((call) => call.startsWith("stop "))).toBe(false);
  });
});
