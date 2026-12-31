// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema, ONLINE_SNAPSHOT_KINDS } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { serviceSpec } from "../catalog";
import { withLogins, withServices } from "../catalog/__fixtures__/plans";
import { DRILL_NO_DATABASE, drillRecord } from "../drill/record";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { withOwnDatabase } from "../workflow/__fixtures__/own-database";
import { withBuild } from "../workflow/__fixtures__/plans";
import { snapshotParts } from "../workflow/snapshots";
import {
  formatSwarmScaleRecord,
  parseSwarmScaleRecord,
  portainerSwarmScheduleRefusal,
  renderOwnSwarmSnapshotUnits,
  renderPortainerSwarmScheduleStack,
  renderSwarmStack,
  requireSwarmStackSupport,
  SWARM_SCALE_RECORD_FILE,
  SWARM_SCHEDULE_MANAGED_MARKER,
  swarmFolderServices,
  swarmOnlineExecCountCommand,
  swarmOnlineExecDumpCommand,
  swarmOnlineExecRestoreCommand,
  swarmRestoreServices,
  swarmStackServices,
} from "./index";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function posixSh(): string {
  if (process.platform === "win32") {
    for (const candidate of [
      "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
      "C:\\Program Files\\Git\\bin\\sh.exe",
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return "sh";
}

function toPosixPath(p: string): string {
  if (process.platform !== "win32") return p;
  return p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replaceAll("\\", "/");
}

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const CLUSTER = "cluster111111111111111111";

function portainerSwarmPostgres(overrides: Record<string, unknown> = {}) {
  const base = portainerTestPlan({ postgres: true, web: { mode: "caddy" } });
  return DeployPlanSchema.parse({
    ...base,
    target: { ...base.target, swarm: true },
    ...overrides,
  });
}

function ownSwarmPostgres(overrides: Record<string, unknown> = {}) {
  const base = portainerTestPlan({ postgres: true, web: { mode: "caddy" }, proxied: false });
  return DeployPlanSchema.parse({
    ...base,
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    },
    ...overrides,
  });
}

/**
 * Runs the scheduled snapshot of `plan` against a stand-in Docker that keeps each service's copies:
 * `log` has each scale and each copy with the services that ran meanwhile.
 */
function runScheduled(
  plan: DeployPlan,
  o: {
    /** The volume whose copy fails. */
    fail?: string;
    /** The service whose tasks Docker can't tell. */
    unknown?: string;
    /** A volume that isn't there. */
    missing?: string;
    /** A container outside the plan's list that mounts the volumes. */
    user?: string;
    /** The task of the release command, as `docker service ps` prints it. */
    release?: string;
    /** The disk's free KiB, of 100 GiB. */
    freeKb?: number;
    /** The copies that a run which was cut off left running. */
    live?: Record<string, number>;
    /** A command of a run by hand still runs, though its connection was lost. */
    command?: true;
    /** Fills the app's `.snapshots` before the run. */
    before?: (snapshots: string) => void;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-swarm-folders-"));
  tempDirs.push(dir);
  const at = toPosixPath(dir);
  const units = renderOwnSwarmSnapshotUnits(plan, { clusterId: CLUSTER, dataNodeId: NODE });
  const names = [
    "app",
    ...plan.processes.workers.map(({ name }) => name),
    ...(plan.companions ?? []).map(({ name }) => name),
    ...(plan.companions?.some(({ user }) => user !== undefined) ? ["companion_folders"] : []),
    ...(plan.snapshots?.schedule?.stop ?? []),
  ];
  mkdirSync(join(dir, "live"));
  mkdirSync(join(dir, "bin"));
  for (const name of names) writeFileSync(join(dir, "live", name), `${o.live?.[name] ?? 1}\n`);
  const snapshots = join(dir, "app", ".snapshots");
  mkdirSync(snapshots, { recursive: true });
  o.before?.(snapshots);
  const docker = [
    "#!/bin/sh",
    `cd "${at}"`,
    'for last in "$@"; do :; done',
    'service="${last#opscrew-shop_}"',
    'case "$1 $2" in',
    `  "info "*) echo "active true ${CLUSTER} ${NODE}" ;;`,
    '  "service inspect")',
    `    case "$*" in *ContainerSpec.Image*) echo "ghcr.io/acme/$service:1@sha256:${"a".repeat(64)}"; exit 0 ;; esac`,
    '    cat "live/$service" ;;',
    `  "volume inspect") [ "$last" != "opscrew-shop_${o.missing ?? ""}" ] ;;`,
    '  "service scale") echo "scale $service" >> log; echo "${service#*=}" > "live/${service%%=*}" ;;',
    `  "service ls") ${o.release === undefined ? ":" : "echo opscrew-shop_release"} ;;`,
    `  "ps --filter") ${o.user === undefined ? ":" : `echo ${o.user}`} ;;`,
    '  "service ps")',
    `    [ "$service" != release ] || { echo "${o.release ?? ""}"; exit 0; }`,
    `    [ "$service" != "${o.unknown ?? ""}" ] || exit 1`,
    '    [ "$(cat "live/$service")" = 0 ] && echo "Shutdown 1s ago" || echo "Running 1h ago" ;;',
    '  "run --rm")',
    '    case "$*" in *" du -sk /size") echo "2048 /size"; exit 0 ;; esac',
    '    for arg in "$@"; do case "$arg" in',
    '      opscrew-shop_*:/data:ro) v="${arg#opscrew-shop_}"; v="${v%%:*}" ;;',
    '      *:/out) out="${arg%:/out}" ;;',
    "    esac; done",
    '    ran=""; for one in live/*; do [ "$(cat "$one")" = 0 ] || ran="$ran ${one#live/}"; done',
    '    echo "copy $v with$ran" >> log',
    `    [ "$v" != "${o.fail ?? ""}" ] || exit 1`,
    '    case "$v" in vol_*) file="volumes/${v#vol_}.tar.gz" ;; *_data) file="${v%_data}.tar" ;; *) file="$v.tar" ;; esac',
    '    echo files > "$out/$file" ;;',
    '  *) echo "7" ;;',
    "esac",
    "",
  ].join("\n");
  const flock = `#!/bin/sh\ncase "$*" in *" 7") exit ${o.command === true ? 1 : 0} ;; esac\nexit 0\n`;
  const df = `#!/bin/sh\necho head\necho "disk 104857600 1 ${o.freeKb ?? 52_428_800} 1% /"\n`;
  for (const [name, text] of Object.entries({ docker, flock, df })) {
    writeFileSync(join(dir, "bin", name), text);
    chmodSync(join(dir, "bin", name), 0o755);
  }
  const script = join(dir, "swarm-snapshot.sh");
  writeFileSync(script, units.script.replaceAll("/srv/apps/shop", `${at}/app`));
  const git = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin;" : "";
  const separator = process.platform === "win32" ? ";" : ":";
  const { status, stderr } = spawnSync(posixSh(), [toPosixPath(script)], {
    env: { ...process.env, PATH: `${join(dir, "bin")}${separator}${git}${process.env.PATH ?? ""}` },
    timeout: 60_000,
    encoding: "utf8",
  });
  const ids = readdirSync(snapshots).filter((name) => /^\d{8}T/.test(name));
  const id = ids.at(-1);
  const volumes = id === undefined ? "" : join(snapshots, id, "volumes");
  return {
    status,
    stderr,
    ids,
    /** The hold, the record and the sign of life still there after the run. */
    left: readdirSync(snapshots).filter((name) => name.startsWith(".")),
    log: existsSync(join(dir, "log"))
      ? readFileSync(join(dir, "log"), "utf8").trimEnd().split("\n")
      : [],
    replicas: () =>
      Object.fromEntries(
        [...names]
          .sort()
          .map((name) => [name, readFileSync(join(dir, "live", name), "utf8").trim()]),
      ),
    about: (id === undefined || id.endsWith(".partial")
      ? { services: [] }
      : JSON.parse(readFileSync(join(snapshots, id, "about.json"), "utf8"))) as {
      version?: string;
      services: { name: string; image?: string; generation?: number }[];
    },
    snapshots,
    archived: volumes !== "" && existsSync(volumes) ? readdirSync(volumes).sort() : [],
  };
}

describe("Swarm snapshots, schedules, and drills templates (T11309, FR-11309..11311)", () => {
  it("enables snapshots in renderSwarmStack without setting attachable: true on internal", () => {
    const plan = portainerSwarmPostgres({
      deploy: { strategy: "rolling", snapshots: true },
      snapshots: { schedule: { every: "daily", keep: 4 } },
    });
    expect(() => requireSwarmStackSupport(plan, {})).not.toThrow();
    const rendered = renderSwarmStack(plan, testContext(), {
      configs: "external",
      dataNodeId: NODE,
    });
    const doc = parse(rendered.stack.content) as {
      networks: Record<string, Record<string, unknown>>;
      volumes: Record<string, unknown>;
    };
    expect(doc.networks.internal).toEqual({ driver: "overlay", internal: true });
    expect(doc.networks.internal).not.toHaveProperty("attachable");
    expect(doc.volumes).toHaveProperty("snapshots");
  });

  it("renders Portainer Swarm static schedule & drill stack with NO Docker socket, NO PORTAINER_API_KEY, and external internal network", () => {
    const plan = portainerSwarmPostgres({
      snapshots: {
        schedule: { every: "daily", keep: 7 },
        drills: { schedule: "weekly" },
      },
    });
    const rendered = renderPortainerSwarmScheduleStack(plan, { dataNodeId: NODE });
    expect(rendered.stackName).toBe("opscrew-shop-snapshots");
    expect(rendered.parts).toEqual(["db"]);
    expect(rendered.drillParts).toEqual(["db"]);
    // Not the drill's own scratch volume, which is this stack's.
    expect(rendered.appVolumes).toEqual(["opscrew-shop_snapshots"]);
    expect(rendered.compose).toContain(SWARM_SCHEDULE_MANAGED_MARKER);
    expect(rendered.compose).not.toContain("docker.sock");
    expect(rendered.compose).not.toContain("PORTAINER_API_KEY");
    expect(rendered.compose).not.toMatch(/^\s*ports\s*:/m);
    // Scheduled drill starts an ephemeral local Postgres on /scratch and verifies table count (B2).
    expect(rendered.compose).toContain("initdb -D /scratch/pgdata");
    expect(rendered.compose).toContain("information_schema.tables");

    const doc = parse(rendered.compose) as {
      services: Record<string, Record<string, unknown>>;
      networks: Record<string, Record<string, unknown>>;
      volumes: Record<string, Record<string, unknown>>;
    };
    expect(doc.networks.app_internal).toEqual({ name: "opscrew-shop_internal", external: true });
    expect(doc.networks.drill_isolated).toEqual({ driver: "overlay", internal: true });
    expect(doc.volumes.snapshots).toEqual({ name: "opscrew-shop_snapshots", external: true });
    expect(doc.services["snapshot-db"]?.deploy).toMatchObject({
      replicas: 1,
      placement: { constraints: [`node.id == ${NODE}`] },
    });
    // Drill service stays completely isolated from app_internal, mounts snapshots read-only,
    // and keeps cap_drop: ALL with only CHOWN, SETUID, SETGID added back for chown/su (R2), and
    // KILL and DAC_OVERRIDE to stop the database user's server and remove its folder again.
    expect(doc.services["drill-db"]?.networks).toEqual(["drill_isolated"]);
    expect(doc.services["drill-db"]?.volumes).toContain("snapshots:/snapshots:ro");
    expect(doc.services["drill-db"]?.cap_drop).toEqual(["ALL"]);
    expect(doc.services["drill-db"]?.cap_add).toEqual([
      "CHOWN",
      "SETUID",
      "SETGID",
      "KILL",
      "DAC_OVERRIDE",
    ]);
  });

  describe("the services a Portainer Swarm's schedule copies", () => {
    type Kind = (typeof ONLINE_SNAPSHOT_KINDS)[number];
    const scheduled = (...kinds: Kind[]) => {
      const { services: _, ...fields } = portainerSwarmPostgres({
        snapshots: { schedule: { every: "daily", keep: 1 }, drills: { schedule: "weekly" } },
      });
      return withServices(
        kinds.map((kind) => ({ kind, name: `my-${kind}` })),
        fields,
      );
    };
    type Service = { entrypoint: string[]; volumes: string[]; cap_add?: string[] };
    const render = (plan: DeployPlan) => {
      const { parts, compose } = renderPortainerSwarmScheduleStack(plan, { dataNodeId: NODE });
      const { services, volumes } = parse(compose) as {
        services: Record<string, Service>;
        volumes: Record<string, unknown>;
      };
      return { parts, services, volumes };
    };

    it.each(ONLINE_SNAPSHOT_KINDS)("copies %s, alone too, and on the user's own Swarm", (kind) => {
      const plan = scheduled(kind);
      const { parts, services } = render(plan);
      expect(parts).toEqual([`my-${kind}`]);
      expect(Object.keys(services)).toContain(`snapshot-my-${kind}`);
      const [part] = snapshotParts(plan);
      expect(part && swarmOnlineExecDumpCommand(part)).toBeDefined();
    });

    it("reads Dragonfly's save from its volume, and mounts no other service's", () => {
      const { services, volumes } = render(scheduled("postgres", "dragonfly"));
      const dragonfly = services["snapshot-my-dragonfly"] as Service;
      const { entrypoint, volumes: mounts } = dragonfly;
      expect(entrypoint[2]).toContain(
        'redis-cli -h my-dragonfly SAVE RDB opscrew-snapshot | grep -qx OK && cat /data/opscrew-snapshot.rdb > "$$t"',
      );
      expect(mounts).toEqual(["snapshots:/snapshots", "my-dragonfly_data:/data:ro"]);
      expect(volumes["my-dragonfly_data"]).toEqual({
        name: "opscrew-shop_my-dragonfly_data",
        external: true,
      });
      expect(services["snapshot-my-postgres"]?.volumes).toEqual(["snapshots:/snapshots"]);
      expect(volumes).not.toHaveProperty("my-postgres_data");
      // The save is its user's alone, and the volume is mounted read-only.
      expect(dragonfly).toMatchObject({
        cap_drop: ["ALL"],
        // Not DAC_READ_SEARCH, which also opens files outside the mounted volumes.
        cap_add: ["DAC_OVERRIDE"],
        environment: { DFLY_requirepass: expect.any(String) },
        // Its image checks a Dragonfly server, which this container doesn't run.
        healthcheck: { disable: true },
      });
      expect(services["snapshot-my-postgres"]).not.toHaveProperty("cap_add");
      expect(JSON.stringify(services)).not.toContain("DAC_READ_SEARCH");
    });

    /**
     * Runs one turn of Dragonfly's loop, whose client answers `reply`, beside what `before` left:
     * the snapshots then there, what it said and how long it waits for the next.
     */
    const turn = (
      reply: string,
      before: Record<string, string>,
      taken?: string,
      edit = (script: string) => script,
    ) => {
      const dir = mkdtempSync(join(tmpdir(), "opscrew-swarm-loop-"));
      tempDirs.push(dir);
      const at = toPosixPath(dir);
      for (const name of ["bin", "data", "snapshots"]) mkdirSync(join(dir, name));
      for (const [id, name] of Object.entries(before)) {
        mkdirSync(join(dir, "snapshots", id));
        writeFileSync(
          join(dir, "snapshots", id, "about.json"),
          `${JSON.stringify({ id, ...(taken === undefined ? {} : { taken }), services: [{ name }] })}\n`,
        );
      }
      writeFileSync(join(dir, "data", "opscrew-snapshot.rdb"), "REDIS");
      const tools = {
        "redis-cli": `#!/bin/sh\necho "${reply}"\n`,
        // The wait for the next turn ends the loop.
        sleep: `#!/bin/sh\n[ "$1" != 1 ] || exec /bin/sleep 1\necho "$1" > "${at}/waits"\nkill -9 "$PPID"\n`,
      };
      for (const [name, text] of Object.entries(tools)) {
        writeFileSync(join(dir, "bin", name), text);
        chmodSync(join(dir, "bin", name), 0o755);
      }
      const loop = render(scheduled("postgres", "dragonfly")).services["snapshot-my-dragonfly"];
      const script = edit((loop?.entrypoint[2] ?? "").replaceAll("$$", "$"))
        .replaceAll("/snapshots", `${at}/snapshots`)
        .replaceAll("/data/", `${at}/data/`);
      const windows = process.platform === "win32";
      const path = [
        join(dir, "bin"),
        ...(windows ? ["C:\\Program Files\\Git\\usr\\bin"] : []),
        process.env.PATH ?? "",
      ].join(windows ? ";" : ":");
      const { stderr, status, signal, error } = spawnSync(posixSh(), ["-c", script], {
        env: { ...process.env, PATH: path, DFLY_requirepass: "stand-in" },
        timeout: 30_000,
        encoding: "utf8",
      });
      if (!existsSync(join(dir, "waits"))) {
        throw new Error(`The loop ended before its wait: ${status} ${signal} ${error} ${stderr}`);
      }
      const waits = readFileSync(join(dir, "waits"), "utf8").trim();
      return { dir, stderr, waits, ids: readdirSync(join(dir, "snapshots")).sort() };
    };
    const BEFORE = {
      "20260101T000000Z": "my-dragonfly",
      "20260102T000000Z": "my-postgres",
      "20260103T000000Z-my-dragonfly.partial": "my-dragonfly",
      "20260104T000000Z-my-postgres.partial": "my-postgres",
    };

    it("deletes only its own service's older copies and unfinished ones", () => {
      const { dir, ids, waits, stderr } = turn("OK", BEFORE);
      expect(stderr).not.toContain("failed");
      expect(waits).toBe("86400");
      const [database, unfinished, id = "", ...others] = ids;
      expect([database, unfinished, others]).toEqual([
        "20260102T000000Z",
        "20260104T000000Z-my-postgres.partial",
        [],
      ]);
      expect(id).toMatch(/^\d{8}T\d{6}Z$/);
      // The second of the two services writes in the odd seconds, so no two folders share a name.
      expect(Number(id.slice(13, 15)) % 2).toBe(1);
      expect(readFileSync(join(dir, "snapshots", id, "my-dragonfly.rdb"), "utf8")).toBe("REDIS");
      expect(
        JSON.parse(readFileSync(join(dir, "snapshots", id, "about.json"), "utf8")),
      ).toMatchObject({
        id,
        kind: "scheduled",
        services: [{ name: "my-dragonfly", kind: "dragonfly", size: 5 }],
      });
    }, 30_000);

    /** `seconds` from now, as a copy's `about.json` has it. */
    const at = (seconds: number) =>
      `${new Date(Date.now() + seconds * 1000).toISOString().slice(0, 19)}Z`;

    it("waits for the rest of the slot when it starts again after a copy", () => {
      const { ids, waits } = turn("OK", BEFORE, at(-3600));
      expect(ids).toEqual([
        "20260101T000000Z",
        "20260102T000000Z",
        "20260104T000000Z-my-postgres.partial",
      ]);
      expect(Number(waits)).toBeGreaterThan(82_000);
      expect(Number(waits)).toBeLessThanOrEqual(82_800);
    }, 30_000);

    it("waits one slot at most for a copy dated in the future", () => {
      const { ids, waits } = turn("OK", BEFORE, at(30 * 86_400));
      expect(ids).toContain("20260101T000000Z");
      expect(waits).toBe("86400");
    }, 30_000);

    it.each([
      ["older than a slot", at(-86_500)],
      ["without a time", undefined],
      ["with a time that can't be read", "yesterday"],
      ["with a time that isn't one", "2026-13-45T99:00:00Z"],
    ])(
      "copies at once when the newest copy is %s",
      (_, taken) => {
        const { ids, stderr } = turn("OK", BEFORE, taken);
        expect(stderr).not.toContain("failed");
        expect(ids).not.toContain("20260101T000000Z");
        expect(ids.at(-1)).toMatch(/^\d{8}T\d{6}Z$/);
      },
      30_000,
    );

    it("keeps the copy it just made beside one whose name is in the future", () => {
      const { ids } = turn("OK", { "20990101T000000Z": "my-dragonfly" }, at(-86_500));
      expect(ids).toHaveLength(1);
      expect(ids).not.toContain("20990101T000000Z");
    }, 30_000);

    it("says that a copy whose description can't be written failed, and goes on", () => {
      const { ids, waits, stderr } = turn("OK", BEFORE, undefined, (script) =>
        script.replaceAll('> "$dir/about.json"', '> "$dir/nowhere/about.json"'),
      );
      expect(stderr).toContain("OpsCrew: the snapshot of my-dragonfly failed");
      expect(waits).toBe("900");
      expect(ids).toEqual([
        "20260101T000000Z",
        "20260102T000000Z",
        "20260104T000000Z-my-postgres.partial",
      ]);
    }, 30_000);

    it("says that a copy failed, keeps the ones before, and tries again within the hour", () => {
      const { ids, waits, stderr } = turn("ERR SAVING - can not save database", BEFORE);
      expect(stderr).toContain("OpsCrew: the snapshot of my-dragonfly failed");
      expect(waits).toBe("900");
      expect(ids).toEqual([
        "20260101T000000Z",
        "20260102T000000Z",
        "20260104T000000Z-my-postgres.partial",
      ]);
    }, 30_000);
  });

  it("refuses scheduled snapshots on Portainer Swarm that would copy nothing", () => {
    const { services: _, ...fields } = portainerSwarmPostgres({
      snapshots: { schedule: { every: "daily" } },
    });
    const plan = withServices([{ kind: "meilisearch", name: "search" }], fields);
    const refusal = portainerSwarmScheduleRefusal(plan);
    expect(refusal?.problem).toContain("they would copy nothing");
    /** What `run` throws. */
    const refused = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return error;
      }
      throw new Error("not refused");
    };
    // Design's and provision's first check, before anything is changed. Its hint is one sentence.
    expect(refused(() => requireSwarmStackSupport(plan, {}))).toMatchObject({
      message: expect.stringContaining("they would copy nothing"),
      hint: expect.stringMatching(
        /^To deploy it to the Swarm, remove snapshots\.schedule and [^.]*, then run the command again; [^.]*\.$/,
      ),
    });
    expect(
      refused(() => renderPortainerSwarmScheduleStack(plan, { dataNodeId: NODE })),
    ).toMatchObject({
      message: expect.stringContaining("they would copy nothing"),
      hint: expect.stringMatching(/^Remove snapshots\.schedule and [^.]*\.$/),
    });
    const { snapshots: _off, ...off } = plan;
    expect(portainerSwarmScheduleRefusal(off)).toBeUndefined();
    const cached = withServices([{ kind: "valkey", name: "cache" }], fields);
    expect(portainerSwarmScheduleRefusal(cached)).toBeUndefined();
  });

  it("refuses scheduled snapshots on Portainer Swarm when SQLite, files, snapshotStop, or stopped volumes require stopping a service", () => {
    const withSqlite = portainerSwarmPostgres({
      deploy: { strategy: "recreate", snapshots: true },
      storage: { sqlite: { dir: "data" } },
      snapshots: { schedule: { every: "daily" } },
    });
    expect(portainerSwarmScheduleRefusal(withSqlite)?.problem).toContain("SQLite");
    expect(() => renderPortainerSwarmScheduleStack(withSqlite, { dataNodeId: NODE })).toThrow(
      /Docker socket/,
    );
    expect(() => requireSwarmStackSupport(withSqlite, {})).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("Docker socket"),
        hint: expect.stringContaining("remove snapshots.schedule"),
      }),
    );

    const withFiles = portainerSwarmPostgres({
      storage: { files: { dir: "uploads" } },
      snapshots: { schedule: { every: "daily" } },
    });
    expect(portainerSwarmScheduleRefusal(withFiles)?.problem).toContain("storage.files");
    // `none` and `live` stop nothing: the schedule copies the databases and no folder.
    for (const snapshot of ["none", "live"] as const) {
      const running = { ...withFiles, storage: { files: { dir: "uploads", snapshot } } };
      expect(portainerSwarmScheduleRefusal(running), snapshot).toBeUndefined();
      expect(renderPortainerSwarmScheduleStack(running, { dataNodeId: NODE }).parts).toEqual([
        "db",
      ]);
    }

    const withStoppedVol = {
      ...portainerSwarmPostgres(),
      storage: { volumes: [{ name: "media", dir: "media", snapshot: "stopped" as const }] },
      snapshots: { schedule: { every: "daily" as const } },
    };
    expect(portainerSwarmScheduleRefusal(withStoppedVol)?.problem).toContain("media");

    const basePortainer = portainerSwarmPostgres();
    const withSnapshotStop = {
      ...basePortainer,
      services: [
        ...basePortainer.services,
        {
          name: "mq",
          kind: "rabbitmq" as const,
          version: "4",
          memoryMb: 256,
          enabled: true,
          reason: "Queue",
          licence: "MPL-2.0",
          options: {},
        },
      ],
      deploy: { ...basePortainer.deploy, snapshotStop: ["mq"] },
      snapshots: { schedule: { every: "daily" as const } },
    };
    expect(portainerSwarmScheduleRefusal(withSnapshotStop)?.problem).toContain(
      "deploy.snapshotStop",
    );
  });

  it("renders Own Swarm systemd timer, SWARM_GUARD, crash-safe scale-to-0 record + trap, and drill units", () => {
    const plan = ownSwarmPostgres({
      storage: { files: { dir: "uploads" } },
      snapshots: {
        schedule: { every: "daily", keep: 5 },
        drills: { schedule: "weekly" },
      },
    });
    const units = renderOwnSwarmSnapshotUnits(plan, { clusterId: CLUSTER, dataNodeId: NODE });
    expect(units.serviceName).toBe("opscrew-swarm-snapshot-shop.service");
    expect(units.timerName).toBe("opscrew-swarm-snapshot-shop.timer");
    expect(units.script).toContain(`CLUSTER_ID="${CLUSTER}"`);
    expect(units.script).toContain(`DATA_NODE_ID="${NODE}"`);
    expect(units.script).toContain(
      `SCALE_RECORD="/srv/apps/shop/.snapshots/${SWARM_SCALE_RECORD_FILE}"`,
    );
    expect(units.script).toContain("trap on_exit EXIT INT TERM");
    expect(units.script).toContain("docker service scale --detach=true");
    expect(units.script).not.toContain("docker stop");
    // B2: never default unreadable replica count to 1, fail on wait timeout, archive stopped volumes, record real services.
    expect(units.script).not.toContain("|| echo 1");
    expect(units.script).toContain("Could not read integer replica count");
    expect(units.script).toContain("Timed out waiting for");
    expect(units.script).toContain("Expected running container for opscrew-shop_db was not found");
    expect(units.script).toContain("opscrew-shop_files:/data:ro");
    expect(units.script).toContain(
      "Keeping $SCALE_RECORD because one or more services did not scale back",
    );
    expect(units.script).not.toContain('"services":[]');
    // B4: acquires .swarm.lock and .snapshots/.held before scaling down.
    expect(units.script).toContain('HOLD_FILE="/srv/apps/shop/.snapshots/.held"');
    expect(units.script).toContain('mv -f "$HOLD_FILE.tmp.$$" "$HOLD_FILE"');
    expect(units.script).toContain("com.docker.swarm.service.name=opscrew-shop_db");
    // R1: scheduled script refuses to start services if .swarm-scale is marked partial-restore.
    expect(units.script).toContain("^# status=partial-restore$");
    expect(units.script).toContain("return 12");
    expect(units.timerUnit).toContain("OnCalendar=daily");
    expect(units.drill?.serviceName).toBe("opscrew-swarm-drill-shop.service");
    expect(units.drill?.script).toContain('DRILL_STACK="opscrew-shop-drill"');
    // B2: Own Swarm drill restores into an isolated --network none container and counts tables before logging healthy.
    expect(units.drill?.script).toContain("if docker run -d --network none --label");
    expect(units.drill?.script).toContain("pg_restore");
    expect(units.drill?.script).toContain("information_schema.tables");
    expect(units.drill?.script).toContain(' scheduled $*"');
    expect(units.drill?.script).toContain('record "failed removal=failed');
  });

  it("stops for a scheduled copy what a single server stops, and starts it the other way round", () => {
    const plan = withOwnDatabase(
      ownSwarmPostgres({
        processes: { workers: [{ name: "mail", command: "node w.js", source: "user" }], cron: [] },
        snapshots: { schedule: { every: "daily", keep: 3 } },
      }),
    );
    const parts = snapshotParts(plan);
    // indexer needs pg, so it stops before it; idle mounts nothing.
    const stops = ["app", "mail", "indexer", "pg", "companion_folders"];
    const one = (name: string) => parts.filter((part) => part.name === name);
    expect(swarmFolderServices(plan, one("vol_pgdata"))).toEqual(stops);
    expect(swarmFolderServices(plan, one("vol_uploads"))).toEqual(["app", "mail"]);
    expect(swarmFolderServices(plan, [])).toEqual([]);

    const { status, log, replicas, about, archived } = runScheduled(plan);
    expect(status).toBe(0);
    expect(log).toEqual([
      // The live folder first, while everything runs; `scratch` (none) never.
      "copy vol_uploads with app companion_folders idle indexer mail pg",
      ...stops.map((name) => `scale ${name}=0`),
      "copy vol_pgdata with idle",
      ...[...stops].reverse().map((name) => `scale ${name}=1`),
    ]);
    expect(replicas()).toEqual({
      ...{ app: "1", companion_folders: "1", idle: "1", indexer: "1", mail: "1", pg: "1" },
    });
    expect(about.services.map(({ name }) => name)).toEqual(["vol_uploads", "vol_pgdata"]);
    expect(archived).toEqual(["pgdata.tar.gz", "uploads.tar.gz"]);
  });

  it("stops every companion for a restore, also one that mounts no folder", () => {
    const plan = withOwnDatabase(ownSwarmPostgres({ processes: { workers: [], cron: [] } }));
    const one = (name: string) => snapshotParts(plan).filter((part) => part.name === name);
    const database = snapshotParts(ownSwarmPostgres()).filter((part) => part.name === "db");
    expect(database).toHaveLength(1);
    const companions = ["idle", "indexer", "pg"];
    const [app, ...others] = swarmRestoreServices(plan, database);
    expect(app).toBe("app");
    expect([...others].sort()).toEqual(companions);
    // indexer needs pg, so it stops before it.
    expect(others.indexOf("indexer")).toBeLessThan(others.indexOf("pg"));
    expect(swarmRestoreServices(plan, one("vol_pgdata"))).toEqual([
      "app",
      ...others,
      "companion_folders",
    ]);
    expect(swarmRestoreServices(plan, [])).toEqual([]);
  });

  it("knows every service of a stack by its name", () => {
    const plans = [
      ownSwarmPostgres({
        processes: {
          workers: [{ name: "mail", command: "node w.js", source: "user" }],
          cron: [{ name: "tidy", schedule: "0 3 * * *", command: "node t.js" }],
        },
      }),
      withOwnDatabase(withBuild(ownSwarmPostgres(), "railpack")),
      portainerSwarmPostgres(),
    ];
    for (const plan of plans) {
      const { stack } = renderSwarmStack(plan, testContext(), {
        configs: "file",
        dataNodeId: NODE,
      });
      const { services } = parse(stack.content) as { services: Record<string, unknown> };
      const known = swarmStackServices(plan);
      expect(Object.keys(services).filter((name) => !known.has(name))).toEqual([]);
      expect(known.has("removed")).toBe(false);
    }
  });

  it("records the app's version and each service's image, and keeps every dump to root", () => {
    const plan = ownSwarmPostgres({
      storage: { files: { dir: "data" } },
      snapshots: { schedule: { every: "daily", keep: 3 } },
    });
    const old = "20260101T000000Z";
    const { status, stderr, about, ids, snapshots } = runScheduled(plan, {
      before: (dir) => {
        mkdirSync(join(dir, old));
        writeFileSync(join(dir, old, "db.dump"), "old", { mode: 0o644 });
      },
    });
    expect(status, stderr).toBe(0);
    expect(about.version).toBe(`sha256:${"a".repeat(64)}`);
    expect(about.services).toMatchObject([
      { name: "db", image: `ghcr.io/acme/db:1@sha256:${"a".repeat(64)}` },
      { name: "files" },
    ]);
    // A folder runs no image of its own.
    expect(about.services[1]).not.toHaveProperty("image");
    if (process.platform === "win32") return;
    expect(ids).toHaveLength(2);
    for (const id of ids) {
      expect(statSync(join(snapshots, id)).mode & 0o077, id).toBe(0);
      expect(statSync(join(snapshots, id, "db.dump")).mode & 0o077, id).toBe(0);
    }
  });

  it("records the generation of the values that a service's own files hold, and of no others", () => {
    const service = (name: string, kind: "rabbitmq" | "postgres") => {
      const { defaultVersion: version, memory, licence } = serviceSpec(kind);
      const rest = { enabled: true, reason: "test", options: {} };
      return { name, kind, version, memoryMb: memory.defaultMb, licence: licence.id, ...rest };
    };
    const plan = ownSwarmPostgres({
      services: [service("db", "postgres"), service("mq", "rabbitmq"), service("mq2", "rabbitmq")],
      snapshots: { schedule: { every: "daily", keep: 3, stop: ["mq", "mq2"] } },
    });
    const { status, stderr, about } = runScheduled(plan, {
      before: (dir) => writeFileSync(join(dir, "generations"), "db 5\nmq 2\nmq 3\nmq2 x\n"),
    });
    expect(status, stderr).toBe(0);
    expect(about.services.map(({ name, generation }) => [name, generation])).toEqual([
      ["db", undefined],
      ["mq", 3],
      ["mq2", undefined],
    ]);
  });

  const DRILLED = {
    snapshots: { schedule: { every: "daily", keep: 3 }, drills: { schedule: "weekly" } },
  };

  /** Runs the scheduled drill of `plan`, whose scheduled snapshots hold `files`. */
  const runDrill = (plan: DeployPlan, files: string[], tar = 0) => {
    const { drill } = renderOwnSwarmSnapshotUnits(plan, { clusterId: CLUSTER, dataNodeId: NODE });
    const dir = mkdtempSync(join(tmpdir(), "opscrew-swarm-drill-"));
    tempDirs.push(dir);
    const snapshots = join(dir, "app", ".snapshots");
    for (const [id, kind] of [
      ["20261227T120000Z", "scheduled"],
      ["20261228T120000Z", "scheduled"],
      // Taken with `--skip db`: it has no database.
      ["20261229T120000Z", "manual"],
    ] as const) {
      mkdirSync(join(snapshots, id), { recursive: true });
      writeFileSync(join(snapshots, id, "about.json"), `${JSON.stringify({ id, kind })}\n`);
      for (const file of kind === "scheduled" ? files : []) {
        writeFileSync(join(snapshots, id, file), "rows\n");
      }
    }
    mkdirSync(join(dir, "bin"));
    const docker = `#!/bin/sh\ncase "$1 $*" in info*) echo "active true ${CLUSTER} ${NODE}" ;; exec*) echo 7 ;; run*" tar "*) exit ${tar} ;; esac\n`;
    writeFileSync(join(dir, "bin", "docker"), docker);
    chmodSync(join(dir, "bin", "docker"), 0o755);
    // Git's sh on Windows has no util-linux.
    writeFileSync(join(dir, "bin", "flock"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, "bin", "flock"), 0o755);
    const script = join(dir, "swarm-drill.sh");
    writeFileSync(
      script,
      (drill?.script ?? "").replaceAll("/srv/apps/shop", toPosixPath(join(dir, "app"))),
    );
    const windows = process.platform === "win32";
    const path = [
      join(dir, "bin"),
      ...(windows ? ["C:\\Program Files\\Git\\usr\\bin"] : []),
      process.env.PATH ?? "",
    ].join(windows ? ";" : ":");
    const { status, stderr } = spawnSync(posixSh(), [toPosixPath(script)], {
      env: { ...process.env, PATH: path },
      timeout: 30_000,
      encoding: "utf8",
    });
    return { status, stderr, log: readFileSync(join(snapshots, "drills.log"), "utf8") };
  };
  /** The records in `log`, as `status` reads each line. */
  const recordsIn = (log: string) => log.trimEnd().split("\n").map(drillRecord);

  it("drills the schedule's own latest snapshot, not a newer one by hand", () => {
    const { status, stderr, log } = runDrill(ownSwarmPostgres(DRILLED), ["db.dump"]);
    expect(status, stderr).toBe(0);
    expect(log).toMatch(/scheduled healthy id=20261228T120000Z /);
  });

  it("says that a drill without a database restored nothing, never that it is healthy", () => {
    const plan = ownSwarmPostgres({
      ...DRILLED,
      services: [],
      storage: { files: { dir: "uploads" } },
    });
    const { status, stderr, log } = runDrill(plan, ["files.tar"]);
    expect(status, stderr).toBe(0);
    expect(recordsIn(log)).toMatchObject([
      { result: "skipped", id: "20261228T120000Z", reason: DRILL_NO_DATABASE },
    ]);
    // A folder's copy that is no whole archive still fails it.
    const broken = runDrill(plan, ["files.tar"], 1);
    expect(broken.status).toBe(1);
    expect(recordsIn(broken.log)).toMatchObject([{ result: "not-restored", reason: "files" }]);
  });

  it("stops and copies nothing when a folder's volume isn't there", () => {
    const { status, stderr, log, ids, left } = runScheduled(
      withOwnDatabase(ownSwarmPostgres({ snapshots: { schedule: { every: "daily", keep: 3 } } })),
      { missing: "vol_uploads" },
    );
    expect(status).toBe(15);
    expect(stderr).toContain("The volume opscrew-shop_vol_uploads isn't on this node");
    expect(log).toEqual([]);
    expect([...ids, ...left]).toEqual([]);
  });

  it("starts them all again when the scheduled copy fails, and keeps no snapshot", () => {
    const plan = withOwnDatabase(
      ownSwarmPostgres({ snapshots: { schedule: { every: "daily", keep: 3 } } }),
    );
    const { status, log, replicas, archived } = runScheduled(plan, { fail: "vol_pgdata" });
    expect(status).not.toBe(0);
    expect(log).toContain("scale pg=0");
    expect(replicas()).toEqual({
      ...{ app: "1", companion_folders: "1", idle: "1", indexer: "1", pg: "1" },
    });
    expect(archived).toEqual([]);
  });

  it("copies storage.files as its snapshot says, and gives a stopped database time to stop", () => {
    const files = (snapshot?: string) =>
      ownSwarmPostgres({
        services: [],
        storage: { files: { dir: "data", ...(snapshot === undefined ? {} : { snapshot }) } },
        snapshots: { schedule: { every: "daily", keep: 3 } },
      });
    expect(runScheduled(files("live")).log).toEqual(["copy files with app"]);
    for (const how of [undefined, "stopped"]) {
      expect(runScheduled(files(how)).log, how).toEqual([
        "scale app=0",
        "copy files with",
        "scale app=1",
      ]);
    }
    const stack = renderSwarmStack(
      withOwnDatabase(withBuild(ownSwarmPostgres(), "railpack")),
      testContext(),
      { configs: "file", dataNodeId: NODE },
    );
    const { services } = parse(stack.stack.content) as {
      services: Record<string, { stop_grace_period?: string }>;
    };
    expect(services.pg?.stop_grace_period).toBe("120s");
    // It only reads the folder.
    expect(services.indexer?.stop_grace_period).toBeUndefined();
  });

  describe("beside other runs", () => {
    const files = (keep = 3) =>
      ownSwarmPostgres({
        services: [],
        storage: { files: { dir: "data" } },
        snapshots: { schedule: { every: "daily", keep } },
      });
    const HAND = "opscrew-swarm-scale-shop-0123456789ab";
    const record = (lines: string[]) =>
      [
        "# version=1",
        "# stack=opscrew-shop",
        `# cluster=${CLUSTER}`,
        `# node=${NODE}`,
        "# reason=snapshot",
        ...lines,
        "# recorded=2026-12-28T12:00:00Z",
        "app=2",
        "",
      ].join("\n");
    /** The hold of `holder`, heard of `seconds` ago (or never), and what its run left. */
    const heldBy = (holder: string, seconds?: number, lines: string[] = []) => ({
      live: { app: 0 },
      before: (snapshots: string) => {
        writeFileSync(join(snapshots, ".held"), `${holder}\n`);
        writeFileSync(join(snapshots, ".swarm-scale"), record(lines));
        mkdirSync(join(snapshots, "20260101T000000Z.partial"));
        if (seconds === undefined) return;
        const at = new Date(Date.now() - seconds * 1000);
        writeFileSync(join(snapshots, ".held-alive"), "");
        utimesSync(join(snapshots, ".held-alive"), at, at);
      },
    });

    it("takes over from a run that was cut off, by hand or on the schedule, and starts its services", () => {
      for (const [holder, seconds] of [
        ["scheduled-snapshot-1-2", undefined],
        [HAND, undefined],
        [HAND, 180],
      ] as const) {
        const { status, log, replicas, ids, left } = runScheduled(files(), heldBy(holder, seconds));
        expect(status, holder).toBe(0);
        expect(log).toEqual(["scale app=2", "scale app=0", "copy files with", "scale app=2"]);
        expect(replicas()).toEqual({ app: "2" });
        // Its unfinished copy, its hold and its record are gone.
        expect(ids).toHaveLength(1);
        expect(ids[0]).not.toContain("partial");
        expect(left).toEqual([]);
      }
    });

    it("leaves a run that goes on, and any other operation, alone", () => {
      for (const [holder, seconds] of [
        [HAND, 30],
        ["rotate-db", undefined],
      ] as const) {
        const { status, log, ids, left } = runScheduled(files(), heldBy(holder, seconds));
        expect(status, holder).toBe(7);
        expect(log).toEqual([]);
        expect(ids).toEqual(["20260101T000000Z.partial"]);
        expect(left).toContain(".held");
        expect(left).toContain(".swarm-scale");
      }
    });

    it("waits for a command of a run by hand that outlived its connection", () => {
      const cut = runScheduled(files(), { ...heldBy(HAND, 180), command: true });
      expect(cut.status).toBe(7);
      expect(cut.stderr).toContain("still runs; skipping");
      expect(cut.log).toEqual([]);
      expect(cut.left).toEqual(expect.arrayContaining([".held", ".swarm-scale"]));
    });

    it("starts nothing on data a restore left half changed, however long ago", () => {
      const cut = heldBy(HAND, 100_000, ["# status=partial-restore", "# partial-volumes=files"]);
      const { status, log, replicas, left } = runScheduled(files(), cut);
      expect(status).toBe(12);
      expect(log).toEqual([]);
      expect(replicas()).toEqual({ app: "0" });
      expect(left).toContain(".swarm-scale");
    });

    it("waits for a release command that still runs, and not for one that has ended", () => {
      const running = runScheduled(files(), { release: "Running Running 5 seconds ago" });
      expect(running.status).toBe(7);
      expect(running.log).toEqual([]);
      const over = runScheduled(files(), { release: "Shutdown Complete 5 seconds ago" });
      expect(over.status).toBe(0);
    });

    it("copies nothing while a container outside the plan's list mounts the folder", () => {
      const { status, stderr, log, ids } = runScheduled(files(), { user: "old_worker.1.x" });
      expect(status).toBe(14);
      expect(stderr).toContain("Still using opscrew-shop_files");
      expect(stderr).toContain("old_worker.1.x");
      expect(log).toEqual(["scale app=0", "scale app=1"]);
      expect(ids).toEqual([]);
    }, 30_000);

    it("copies nothing when Docker can't say whether a service has stopped", () => {
      const { status, log, ids } = runScheduled(files(), { unknown: "app" });
      expect(status).not.toBe(0);
      expect(log).toEqual(["scale app=0", "scale app=1"]);
      expect(ids).toEqual([]);
    });

    it("stops nothing when the copy wouldn't leave 1 GiB and 10% of the disk", () => {
      const { status, stderr, log, ids, left } = runScheduled(files(), { freeKb: 10_487_000 });
      expect(status).toBe(13);
      expect(stderr).toContain("Too little free disk space");
      expect(log).toEqual([]);
      expect([...ids, ...left]).toEqual([]);
    });

    it("deletes the oldest of its own snapshots, and never one taken by hand", () => {
      const { status, ids } = runScheduled(files(2), {
        before: (snapshots) => {
          for (const [id, kind] of [
            ["20260101T000000Z", "manual"],
            ["20260102T000000Z", "scheduled"],
            ["20260103T000000Z", "scheduled"],
            ["20260104T000000Z", "manual"],
          ] as const) {
            mkdirSync(join(snapshots, id));
            writeFileSync(join(snapshots, id, "about.json"), `${JSON.stringify({ id, kind })}\n`);
          }
        },
      });
      expect(status).toBe(0);
      expect(ids.slice(0, -1)).toEqual([
        "20260101T000000Z",
        "20260103T000000Z",
        "20260104T000000Z",
      ]);
      expect(ids).toHaveLength(4);
    });
  });

  it("passes sh -n and executes scheduled snapshot & drill scripts cleanly against a stand-in docker for EVERY engine (R2)", () => {
    const engines: {
      kind: "postgres" | "mysql" | "mariadb" | "mongodb" | "valkey";
      version: string;
      file: string;
      expectedDumpToken: string;
      expectedRestoreToken?: string;
      expectedCountToken?: string;
    }[] = [
      {
        kind: "postgres",
        version: "17",
        file: "db.dump",
        expectedDumpToken: "pg_dump",
        expectedRestoreToken: "pg_restore",
        expectedCountToken: "WHERE table_schema NOT IN ('pg_catalog', 'information_schema')",
      },
      {
        kind: "mysql",
        version: "8.4",
        file: "db.dump",
        expectedDumpToken: "ALTER DATABASE CHARACTER SET",
        expectedRestoreToken: "max_allowed_packet",
        expectedCountToken: "WHERE table_schema = 'app'",
      },
      {
        kind: "mariadb",
        version: "11.4",
        file: "db.dump",
        expectedDumpToken: "ALTER DATABASE CHARACTER SET",
        expectedRestoreToken: "max_allowed_packet",
        expectedCountToken: "WHERE table_schema = 'app'",
      },
      {
        kind: "mongodb",
        version: "8",
        file: "db.dump",
        expectedDumpToken: "mongodump",
        expectedRestoreToken: 'connect("mongodb://127.0.0.1:27017/admin")',
        expectedCountToken: 'connect("mongodb://127.0.0.1:27017/admin")',
      },
      {
        kind: "valkey",
        version: "8",
        file: "db.rdb",
        expectedDumpToken: "valkey-cli -h 127.0.0.1 --rdb -",
      },
    ];

    const sh = posixSh();
    for (const eng of engines) {
      const base = ownSwarmPostgres();
      const plan = DeployPlanSchema.parse({
        ...base,
        services: [
          {
            name: "db",
            kind: eng.kind,
            version: eng.version,
            memoryMb: 256,
            enabled: true,
            reason: "Primary data",
            licence: "MIT",
            options: eng.kind === "valkey" ? { mode: "cache" } : {},
          },
        ],
        snapshots: {
          schedule: { every: "daily", keep: 3 },
          drills: { schedule: "weekly" },
        },
      });
      const units = renderOwnSwarmSnapshotUnits(plan, { clusterId: CLUSTER, dataNodeId: NODE });
      const dir = mkdtempSync(join(tmpdir(), `opscrew-r2-${eng.kind}-`));
      tempDirs.push(dir);
      const appDir = join(dir, "app");
      const snapDir = join(appDir, ".snapshots", "20261228T120000Z");
      const binDir = join(dir, "bin");
      mkdirSync(snapDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(snapDir, "about.json"), '{"id":"20261228T120000Z","kind":"scheduled"}\n');
      writeFileSync(join(snapDir, eng.file), "dummy-backup-bytes\n");

      const argsLog = join(dir, "docker-args.log");
      const stubDocker = [
        "#!/bin/sh",
        `LOG=${JSON.stringify(toPosixPath(argsLog))}`,
        'printf "CALL:" >> "$LOG"',
        'for a in "$@"; do printf " [%s]" "$a" >> "$LOG"; done',
        'printf "\\n" >> "$LOG"',
        'case "$1" in',
        `  info) echo "active true ${CLUSTER} ${NODE}" ;;`,
        '  ps) [ "${2:-}" = "-a" ] || echo "cid-123" ;;',
        "  exec)",
        "    shift",
        '    [ "${1:-}" = "-i" ] && shift',
        "    shift", // container
        "    shift", // sh
        "    shift", // -c
        '    printf "EXEC_SH_C:%s\\n" "$1" >> "$LOG"',
        '    echo "7"',
        "    ;;",
        "  run) echo 'cid-run' ;;",
        "  rm) exit 0 ;;",
        "  stack) exit 0 ;;",
        "esac",
        "exit 0",
        "",
      ].join("\n");
      const dockerPath = join(binDir, "docker");
      writeFileSync(dockerPath, stubDocker);
      chmodSync(dockerPath, 0o755);
      // Git Bash on Windows does not bundle util-linux `flock`; provide a POSIX no-op stub on PATH.
      const flockPath = join(binDir, "flock");
      writeFileSync(flockPath, "#!/bin/sh\nexit 0\n");
      chmodSync(flockPath, 0o755);

      const snapScript = units.script.replaceAll("/srv/apps/shop", toPosixPath(appDir));
      const snapScriptPath = join(dir, "swarm-snapshot.sh");
      writeFileSync(snapScriptPath, snapScript);
      // 1. sh -n syntax check on rendered snapshot script
      execFileSync(sh, ["-n", toPosixPath(snapScriptPath)], { stdio: "pipe", timeout: 15_000 });

      const drillScript = (units.drill?.script ?? "").replaceAll(
        "/srv/apps/shop",
        toPosixPath(appDir),
      );
      const drillScriptPath = join(dir, "swarm-drill.sh");
      writeFileSync(drillScriptPath, drillScript);
      // 2. sh -n syntax check on rendered drill script
      execFileSync(sh, ["-n", toPosixPath(drillScriptPath)], { stdio: "pipe", timeout: 15_000 });

      const pathSep = process.platform === "win32" ? ";" : ":";
      const env = {
        ...process.env,
        PATH: `${binDir}${pathSep}${process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin;" : ""}${process.env.PATH ?? ""}`,
      };

      // 3. Execute rendered snapshot script (for dump quoting check) & drill script against stand-in docker
      execFileSync(sh, [toPosixPath(snapScriptPath)], { env, stdio: "pipe", timeout: 15_000 });
      execFileSync(sh, [toPosixPath(drillScriptPath)], { env, stdio: "pipe", timeout: 15_000 });

      const logged = readFileSync(argsLog, "utf8");
      expect(logged, `${eng.kind} dump token`).toContain(eng.expectedDumpToken);
      if (eng.expectedRestoreToken !== undefined) {
        expect(logged, `${eng.kind} restore token`).toContain(eng.expectedRestoreToken);
      }
      if (eng.expectedCountToken !== undefined) {
        expect(logged, `${eng.kind} count token`).toContain(eng.expectedCountToken);
      }
      // Every inner `sh -c <cmd>` delivered to `docker exec` must itself pass `sh -n`!
      const execCommands = logged
        .split(/\r?\n/)
        .filter((l) => l.startsWith("EXEC_SH_C:"))
        .map((l) => l.slice("EXEC_SH_C:".length));
      expect(execCommands.length, `${eng.kind} exec commands`).toBeGreaterThan(0);
      for (const innerCmd of execCommands) {
        execFileSync(sh, ["-n", "-c", innerCmd], { env, stdio: "pipe" });
      }
      // Only a database that was restored is healthy: Valkey's copy is not drilled.
      const drillsLog = readFileSync(join(appDir, ".snapshots", "drills.log"), "utf8");
      expect(drillsLog, `${eng.kind} drills.log`).toContain(
        eng.kind === "valkey" ? "scheduled skipped" : "scheduled healthy",
      );
    }
  });

  it("reuses shared DATABASES commands (MySQL CHARACTER_SET + --max-allowed-packet and Postgres feature 047 separate logins) with ZERO passwords on argv (B6, R8)", () => {
    for (const kind of ["postgres", "mysql", "mariadb", "mongodb", "valkey", "redis"] as const) {
      const dump = swarmOnlineExecDumpCommand({
        name: "db",
        kind,
        file: "db.dump",
        online: true,
      });
      expect(dump, `dump ${kind}`).toBeDefined();
      expect(dump, `dump ${kind}`).not.toMatch(/--password(?:=|\s)|-p["'$]/);
      const restore = swarmOnlineExecRestoreCommand({
        name: "db",
        kind,
        file: "db.dump",
        online: true,
      });
      if (restore !== undefined) {
        expect(restore, `restore ${kind}`).not.toMatch(/--password(?:=|\s)|-p["'$]/);
      }
    }
    // R8: MySQL & MariaDB preserve CHARACTER_SET + --max-allowed-packet=1G from shared DATABASES.
    const mysqlDump = swarmOnlineExecDumpCommand({
      name: "db",
      kind: "mysql",
      file: "db.dump",
      online: true,
    });
    expect(mysqlDump).toContain("ALTER DATABASE CHARACTER SET");
    expect(mysqlDump).toContain("--max-allowed-packet=1G");
    // R8: PostgreSQL with feature 047 separate logins (`logins: true`) reuses loginsDump/loginsLoad/loginsCheck.
    const pgSeparatePart = {
      name: "db",
      kind: "postgres" as const,
      file: "db.dump",
      online: true,
      logins: true as const,
    };
    expect(swarmOnlineExecDumpCommand(pgSeparatePart)).toContain("--role=app");
    const pgSeparateRestore = swarmOnlineExecRestoreCommand(pgSeparatePart);
    expect(pgSeparateRestore).toContain('cat > "$d/dump"');
    expect(pgSeparateRestore).toContain("app_owner");
    expect(swarmOnlineExecCountCommand(pgSeparatePart)).toContain("search_path=pg_catalog");
  });

  it("fails scheduled drills on 0, empty, or non-numeric table/collection count on both Own Swarm and Portainer Swarm (S2)", () => {
    const sh = posixSh();
    const pathSep = process.platform === "win32" ? ";" : ":";
    const baseEnv = {
      ...process.env,
      PATH: `${process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin;" : ""}${process.env.PATH ?? ""}`,
    };

    // 1. Own Swarm swarm-drill.sh: count outputs "0", "", and "ERR" MUST ALL exit non-zero and log `scheduled failed`.
    const ownPlan = ownSwarmPostgres({
      snapshots: { schedule: { every: "daily", keep: 3 }, drills: { schedule: "weekly" } },
    });
    const units = renderOwnSwarmSnapshotUnits(ownPlan, { clusterId: CLUSTER, dataNodeId: NODE });
    for (const badCount of ["0", "", "ERR"]) {
      const dir = mkdtempSync(join(tmpdir(), "opscrew-s2-own-"));
      tempDirs.push(dir);
      const appDir = join(dir, "app");
      const snapDir = join(appDir, ".snapshots", "20261228T120000Z");
      const binDir = join(dir, "bin");
      mkdirSync(snapDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(snapDir, "about.json"), '{"id":"20261228T120000Z","kind":"scheduled"}\n');
      writeFileSync(join(snapDir, "db.dump"), "dummy\n");
      const stubDocker = [
        "#!/bin/sh",
        'case "$1" in',
        `  info) echo "active true ${CLUSTER} ${NODE}" ;;`,
        "  exec)",
        '    case "$*" in',
        `      *information_schema.tables*) printf '%s\\n' ${JSON.stringify(badCount)} ;;`,
        "      *) exit 0 ;;",
        "    esac",
        "    ;;",
        "  *) exit 0 ;;",
        "esac",
        "",
      ].join("\n");
      const dockerPath = join(binDir, "docker");
      writeFileSync(dockerPath, stubDocker);
      chmodSync(dockerPath, 0o755);
      const flockPath = join(binDir, "flock");
      writeFileSync(flockPath, "#!/bin/sh\nexit 0\n");
      chmodSync(flockPath, 0o755);
      const drillPath = join(dir, "swarm-drill.sh");
      writeFileSync(
        drillPath,
        (units.drill?.script ?? "").replaceAll("/srv/apps/shop", toPosixPath(appDir)),
      );
      let failed = false;
      try {
        execFileSync(sh, [toPosixPath(drillPath)], {
          env: { ...baseEnv, PATH: `${binDir}${pathSep}${baseEnv.PATH}` },
          stdio: "pipe",
          timeout: 15_000,
        });
      } catch {
        failed = true;
      }
      expect(failed, `Own Swarm drill with count=${JSON.stringify(badCount)}`).toBe(true);
      const log = readFileSync(join(appDir, ".snapshots", "drills.log"), "utf8");
      expect(log, `Own Swarm drills.log with count=${JSON.stringify(badCount)}`).toContain(
        "scheduled not-restored",
      );
      expect(log).not.toContain("scheduled healthy");
    }

    // 2. Portainer Swarm drill-<part> count check: verify the exact rendered guard rejects "0", "", "ERR" and accepts "5".
    const portainerRendered = renderPortainerSwarmScheduleStack(
      portainerSwarmPostgres({
        snapshots: { schedule: { every: "daily", keep: 3 }, drills: { schedule: "weekly" } },
      }),
      { dataNodeId: NODE },
    );
    const guardSnippet = 'case "$count" in ""|*[!0-9]*) false ;; *) [ "$count" -gt 0 ] ;; esac';
    expect(portainerRendered.compose).toContain(guardSnippet.replaceAll("$", () => "$$"));
    for (const badCount of ["0", "", "ERR"]) {
      let failed = false;
      try {
        execFileSync(sh, ["-c", `count=${JSON.stringify(badCount)}; ${guardSnippet}`], {
          env: baseEnv,
          stdio: "pipe",
          timeout: 10_000,
        });
      } catch {
        failed = true;
      }
      expect(failed, `Portainer drill guard with count=${JSON.stringify(badCount)}`).toBe(true);
    }
    execFileSync(sh, ["-c", `count="5"; ${guardSnippet}`], {
      env: baseEnv,
      stdio: "pipe",
      timeout: 10_000,
    });
  });

  it("drills a PostgreSQL with the app's two logins through the servers' own load, on both Swarms", () => {
    const snapshots = { schedule: { every: "daily", keep: 3 }, drills: { schedule: "weekly" } };
    const portainer = renderPortainerSwarmScheduleStack(
      withLogins(portainerSwarmPostgres({ snapshots })),
      { dataNodeId: NODE },
    );
    const doc = parse(portainer.compose) as { services: Record<string, { entrypoint: string[] }> };
    const script = (doc.services["drill-db"]?.entrypoint[2] ?? "").replaceAll("$$", () => "$");
    expect(script).toContain("initdb -U app ");
    expect(script).toContain("export OPSCREW_OWNER_PASSWORD=");
    // Emptied before and after; `removal` is what that check found.
    expect(script).toContain("if empty_scratch; then removal=removed; else removal=failed; fi");
    expect(script).toContain("removal=$removal cleaned=$cleaned reason=$reason");
    // The shared load and the server drill's read, logins check included.
    expect(script).toContain('pg_restore -l "$dump"');
    expect(script).toContain("-U app_owner -d app --no-owner");
    expect(script).toContain(
      '= t ] && psql -X -q -At -h 127.0.0.1 -U app -d app -c "SELECT COUNT(*)',
    );
    expect(script).not.toContain(
      'pg_restore -h 127.0.0.1 -U app -d app --no-owner --single-transaction "$dump"',
    );
    execFileSync(posixSh(), ["-n"], { input: script, stdio: "pipe", timeout: 15_000 });

    const own = renderOwnSwarmSnapshotUnits(withLogins(ownSwarmPostgres({ snapshots })), {
      clusterId: CLUSTER,
      dataNodeId: NODE,
    });
    expect(own.drill?.script).toContain(
      '-e "OPSCREW_OWNER_PASSWORD=$_drill_pw" -e "OPSCREW_RUNTIME_PASSWORD=$_drill_pw"',
    );
  });

  it("drills a PostgreSQL with one login as before", () => {
    const snapshots = { schedule: { every: "daily", keep: 3 }, drills: { schedule: "weekly" } };
    const portainer = renderPortainerSwarmScheduleStack(portainerSwarmPostgres({ snapshots }), {
      dataNodeId: NODE,
    });
    expect(portainer.compose).toContain("createuser -h 127.0.0.1 -s app");
    expect(portainer.compose).not.toContain("OPSCREW_OWNER_PASSWORD");
    const own = renderOwnSwarmSnapshotUnits(ownSwarmPostgres({ snapshots }), {
      clusterId: CLUSTER,
      dataNodeId: NODE,
    });
    expect(own.drill?.script).not.toContain("OPSCREW_OWNER_PASSWORD");
  });

  it("drills MySQL with a restore's packet limit, on the server and the client", () => {
    const base = portainerTestPlan({ web: { mode: "caddy" } });
    const plan = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, swarm: true },
      services: withServices([{ name: "db", kind: "mysql" }]).services,
      snapshots: { schedule: { every: "daily", keep: 3 }, drills: { schedule: "weekly" } },
    });
    const { compose } = renderPortainerSwarmScheduleStack(plan, { dataNodeId: NODE });
    expect(compose).toContain("--skip-networking=0 --max-allowed-packet=1G");
    expect(compose).toContain("-u root --max-allowed-packet=1G app");
    expect(compose).toContain("trap '");
  });

  it("round-trips the single canonical .swarm-scale format including # status=partial-restore and # partial-volumes (B3, R1, S1)", () => {
    const formatted = formatSwarmScaleRecord({
      version: 1,
      stack: "opscrew-shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      recordedAt: "2026-12-28T12:00:00.000Z",
      reason: "restore",
      status: "partial-restore",
      partialVolumes: ["sqlite", "files"],
      services: { worker: 2, app: 3 },
    });
    expect(formatted).toContain("# version=1\n# stack=opscrew-shop\n");
    expect(formatted).toContain("# status=partial-restore\n");
    expect(formatted).toContain("# partial-volumes=files,sqlite\n");
    // In the order they start again, not by name.
    expect(formatted).toContain("worker=2\napp=3\n");
    expect(parseSwarmScaleRecord(formatted)).toEqual({
      version: 1,
      stack: "opscrew-shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      recordedAt: "2026-12-28T12:00:00.000Z",
      reason: "restore",
      status: "partial-restore",
      partialVolumes: ["files", "sqlite"],
      services: { app: 3, worker: 2 },
    });
    expect(() => parseSwarmScaleRecord("# only comments\n")).toThrow(/lists no services/i);
    expect(() => parseSwarmScaleRecord("app=notanumber\n")).toThrow(/invalid entry/i);
  });
});
