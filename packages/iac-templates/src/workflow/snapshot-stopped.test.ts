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
import type { DeployPlan } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testPlan } from "../__fixtures__/plans";
import { withOwnDatabase } from "./__fixtures__/own-database";
import { withBuild, withProcesses } from "./__fixtures__/plans";
import { FAKE_DF, FAKE_FLOCK, fakeBin, shWorks, write } from "./__fixtures__/sh";
import { snapshotScript } from "./snapshot-script";
import { STOPPED_CONTAINERS, snapshotParts } from "./snapshots";

const BASE = withProcesses(withBuild(testPlan(), "railpack", { language: "node", version: "22" }), {
  workers: [{ name: "worker", command: "node worker.js" }],
});
const PLAN = withOwnDatabase(BASE);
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
 * meanwhile; it fails for COPY_FAIL's folder and first sends the script SIGNAL for SIGNAL_AT's.
 */
const FAKE_DOCKER = [
  "#!/bin/sh",
  'echo "$*" >> "$WORK/docker.log"',
  'c="$WORK/c"; for last in "$@"; do :; done',
  'runs() { [ "$(cat "$1/state")" = running ]; }',
  'case "$1 $2" in',
  '  "ps -q")',
  '    for arg in "$@"; do case "$arg" in volume=*) v="${arg#volume=}" ;; esac; done',
  '    for d in "$c"/*; do if runs "$d" && grep -qx "${v#shop_}" "$d/mounts"; then basename "$d"; fi; done ;;',
  '  "inspect --format")',
  '    case "$3" in',
  '      *compose.service*) cat "$c/$last/service" ;;',
  '      *RestartPolicy*) cat "$c/$last/policy" ;;',
  '      *ExitCode*) cat "$c/$last/exit" ;;',
  '      *) echo "$(cat "$c/$last/state"):" ;;',
  "    esac ;;",
  '  "inspect "*) [ -d "$c/$last" ] ;;',
  '  "update --restart") p="$3"; shift 3; for id in "$@"; do echo "$p" > "$c/$id/policy"; done ;;',
  '  "stop -t")',
  "    shift 3",
  '    for id in "$@"; do',
  '      runs "$c/$id" || continue',
  '      echo exited > "$c/$id/state"',
  '      case " ${KILLED:-} " in *" $id "*) echo 137 ;; *) echo 0 ;; esac > "$c/$id/exit"',
  "    done ;;",
  '  "start "*) echo running > "$c/$last/state" ;;',
  '  "run --rm")',
  '    for arg in "$@"; do case "$arg" in shop_vol_*:/data*) v="${arg%%:*}"; v="${v#shop_}" ;; esac; done',
  '    if [ "$v" = "${SIGNAL_AT:-}" ]; then kill -s "$SIGNAL" "$PPID" "$SNAP_PID"; fi',
  '    if [ "$v" = "${COPY_FAIL:-}" ]; then echo "tar: no space" >&2; exit 1; fi',
  '    echo "$v with$(for d in "$c"/*; do if runs "$d"; then printf " %s" "$(cat "$d/service")"; fi; done)" ;;',
  "esac",
].join("\n");

let work = "";
const dir = () => `${work}/srv/apps/shop`;
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : undefined);
const calls = () => (read(`${work}/docker.log`) ?? "").split("\n").filter(Boolean);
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

  it("copies nothing of a companion Docker had to kill, and starts it again", () => {
    server();
    const taken = take({ KILLED: "c-pg" });
    expect(taken.status).not.toBe(0);
    expect(taken.output).toContain("pg did not stop cleanly within 120 seconds");
    expect(calls().some((call) => call.includes("shop_vol_pgdata:/data"))).toBe(false);
    expect(running()).toEqual(ALL);
    expect(snapshots()).toEqual([]);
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

  /** What a run that was killed (SIGKILL, a power cut) leaves: stopped, under `always`. */
  function killed(): void {
    server();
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

  it("stops nothing when --skip leaves the folder out", () => {
    server();
    const taken = take({}, ["manual", "--skip", PG]);
    expect(taken.status, taken.output).toBe(0);
    expect(calls().some((call) => call.startsWith("stop "))).toBe(false);
  });
});
