/**
 * The app's folders in `opscrew snapshot` and `opscrew restore` on the user's own Docker Swarm: what
 * mounts a folder stops, as on a single server, for a copy with `snapshot: "stopped"` and for every
 * restore, the companion with the database included; and no copy off the server is promised there.
 */
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { serviceSpec } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordOwnSwarmPin } from "../own/swarm";
import { credentialsRecordFile } from "../rotate/record";
import { recordOwnServer } from "../shared";
import { snapshotStatusReport } from "../status/snapshots";
import {
  createTestPhaseDeps,
  ED25519,
  ED25519_FINGERPRINT,
  OWN_IPV4,
  ownPlan,
  projectRunner,
  ScriptedApprovalHandler,
} from "../testing";
import { withOwnDatabase } from "./__fixtures__/own-database";
import { deleteSnapshot } from "./delete";
import { listSnapshots } from "./list";
import { snapshotOffsiteOn } from "./offsite";
import { restoreSnapshot } from "./restore";
import { takeSnapshot } from "./take";

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const CLUSTER = "cluster111111111111111111";
const STACK = "opscrew-shop";

const own = ownPlan({ postgres: false });
const BASE = DeployPlanSchema.parse({
  ...own,
  target: { ...own.target, swarm: true },
  processes: { workers: [{ name: "mail", command: "node mail.js", source: "user" }], cron: [] },
});

/** The image the service `name` runs, in the version `letter`. */
const imageOf = (name: string, letter: string) =>
  `ghcr.io/acme/${name}:1@sha256:${letter.repeat(64)}`;

/** Each service's copies, the companion `search` without a folder too. */
const COUNTS = { app: 2, mail: 3, search: 1, pg: 1, companion_folders: 1 };

/** The Swarm's manager: it keeps each service's copies and notes them whenever a volume is read or written. */
function manager() {
  const live: Record<string, number> = { ...COUNTS };
  const scaled: string[] = [];
  /** Each copy or restore of a volume or of a database, with the snapshot and what ran then. */
  const volumes: { volume: string; how: string; id: string; ran: Record<string, number> }[] = [];
  const files: { scale?: string | undefined; hold?: string | undefined } = {};
  const abouts: string[] = [];
  const state: {
    /** True while the run that holds the app goes on, as its sign of life says. */
    alive: boolean;
    /** The next `times` commands that copy or restore this volume end with `status`, or never. */
    fail?: { volume: string; how: string; status: number | "cut off"; times: number };
    /** What a restore started still runs, though its connection was lost. */
    loading?: boolean;
    /** Swarm refuses to start this service. */
    stuck?: string;
    /** The status `acquireSwarmSnapshotHold` ends with. */
    refuses?: number;
    /** The connection is gone: no command reaches the manager. */
    cut: boolean;
    freeKb: number;
    /** The manager's own time, which isn't this computer's. */
    time: string;
    /** The generation of each service's values, as a rotation wrote it: `mq 2`. */
    generations: string[];
    /** Nobody's hold can be let go. */
    keepsHold?: boolean;
    /** The version each service runs, by the letter its digest is made of. */
    version: Record<string, string>;
    /** What `docker service ls` lists beside the plan's services, before and once the app is held. */
    others: string[];
    late: string[];
  } = {
    alive: false,
    cut: false,
    freeKb: 52_428_800,
    time: "2026-12-28T12:00:00Z",
    generations: [],
    version: {},
    others: [],
    late: [],
  };
  const info = {
    LocalNodeState: "active",
    ControlAvailable: true,
    NodeID: NODE,
    Nodes: 1,
    Managers: 1,
    Cluster: { ID: CLUSTER },
  };
  const failing = (name: string, how: string) => {
    const { fail } = state;
    if (fail === undefined || fail.volume !== name || fail.how !== how || fail.times === 0) return;
    fail.times -= 1;
    return fail.status;
  };
  const answer = (cmd: string, input: string): string | number => {
    // A command of the run that holds the app, or the next run that asks for it.
    if (state.loading === true && / 7 \|\|/.test(cmd)) {
      return cmd.includes("__OPSCREW_COMMAND_BUSY__") ? 98 : 9;
    }
    if (cmd.includes("swarm-inspect")) {
      return [
        ...["---OPSCREW_SWARM_INFO---", JSON.stringify(info), "---OPSCREW_SWARM_STACKS---"],
        ...[JSON.stringify({ Name: STACK, Services: 4 }), "---OPSCREW_SWARM_SERVICES---"],
        "---OPSCREW_SWARM_COMPOSE---",
      ].join("\n");
    }
    if (cmd.includes("_free()")) {
      const goesOn = state.loading === true || (files.hold !== undefined && state.alive);
      return goesOn ? "running" : "";
    }
    if (cmd.includes("date -u +'time ")) {
      return [`time ${state.time}`, ...state.generations.map((each) => `generation ${each}`)].join(
        "\n",
      );
    }
    if (cmd.includes("---SNAPSHOTS---")) return `---SNAPSHOTS---\n${abouts.join("\n")}`;
    if (cmd.includes("ContainerSpec.Image")) {
      return [...cmd.matchAll(/'opscrew-shop_([a-z_]+)'/g)]
        .map(([, name = ""]) => `image ${name} ${imageOf(name, state.version[name] ?? "a")}`)
        .join("\n");
    }
    if (
      cmd.includes("--filter 'label=com.docker.stack.namespace") &&
      cmd.includes("{{.Replicas}}")
    ) {
      const names = Object.entries(live).map(
        ([name, count]) => `${STACK}_${name} ${count}/${count}`,
      );
      return [...names, ...state.others, ...(files.hold === undefined ? [] : state.late)].join(
        "\n",
      );
    }
    const database = /swarm\.service\.name=opscrew-shop_([a-z_]+)/.exec(cmd)?.[1];
    if (database !== undefined && cmd.includes("docker exec")) {
      const how = cmd.includes("docker exec -i") ? "restore" : "backup";
      const id = /\.snapshots\/(\d+T\d+Z)/.exec(cmd)?.[1] ?? "";
      volumes.push({ volume: database, how, id, ran: { ...live } });
      const failed = failing(database, how);
      // The SSH client's own status once its connection is lost.
      if (failed === 255) state.loading = true;
      return typeof failed === "number" ? failed : "1024";
    }
    if (cmd.includes(".swarm-scale")) {
      if (cmd.includes("cat >")) files.scale = input;
      else if (cmd.includes("rm -f")) files.scale = undefined;
      else if (cmd.includes("if [ -f")) return files.scale ?? "";
      return "";
    }
    if (cmd.includes("df -Pk")) return `disk 104857600 ${state.freeKb}\ndata 1024`;
    if (cmd.includes(".snapshots/.held")) {
      if (state.refuses !== undefined) return state.refuses;
      if (files.hold !== undefined && state.alive) return 7;
      files.hold = /printf '%s\\n' '([^']+)'/.exec(cmd)?.[1];
      state.alive = true;
      return "";
    }
    if (cmd.includes('rm -f "$_hold_dir/.held')) {
      if (state.keepsHold === true) return 1;
      if (cmd.includes('rm -f "$_hold_dir/.held" ')) files.hold = undefined;
      state.alive = false;
      return "";
    }
    const volume = /opscrew-shop_([a-z_]+):\/data(:ro)?/.exec(cmd);
    if (volume?.[1] !== undefined) {
      const how = volume[2] === undefined ? "restore" : "backup";
      const id = /\.snapshots\/(\d+T\d+Z)/.exec(cmd)?.[1] ?? "";
      volumes.push({ volume: volume[1], how, id, ran: { ...live } });
      const failed = failing(volume[1], how);
      if (failed !== "cut off") return failed ?? "1024";
      state.cut = true;
      return "";
    }
    if (cmd.includes("about.json.tmp")) {
      abouts.push(input.trim());
      return "";
    }
    if (cmd.includes("about.json")) return abouts.join("\n");
    const service = new RegExp(`${STACK}_([a-z_]+)`).exec(cmd)?.[1] ?? "";
    if (cmd.includes("docker service inspect")) return `${live[service] ?? ""}`;
    const count = new RegExp(`${STACK}_[a-z_]+=(\\d+)`).exec(cmd)?.[1];
    if (count !== undefined) {
      if (service === state.stuck && count !== "0") return 1;
      live[service] = Number(count);
      scaled.push(`${service}=${count}`);
      return "";
    }
    if (cmd.includes("docker service ps")) {
      return live[service] === 0 ? "Shutdown 1 second ago" : "Running 2 hours ago";
    }
    return "";
  };
  const remote: RemoteExec = {
    host: OWN_IPV4,
    async run(cmd, options): Promise<CommandResult> {
      if (state.cut) throw new Error("read ECONNRESET");
      const said = answer(cmd, String(options?.input ?? ""));
      if (state.cut) throw new Error("read ECONNRESET");
      return typeof said === "number"
        ? {
            exitCode: said,
            stdout: "",
            stderr:
              said === 12
                ? "__OPSCREW_IN_USE__=opscrew-shop_old.1.abc "
                : said === 98
                  ? "__OPSCREW_COMMAND_BUSY__"
                  : "failed",
          }
        : { exitCode: 0, stdout: `${said}\n`, stderr: "" };
    },
  };
  return { live, scaled, volumes, files, abouts, state, remote };
}

async function world(plan: DeployPlan) {
  const handler = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({
    runner: projectRunner(`ssh-ed25519 ${ED25519}`),
    approvalHandler: handler,
  });
  await writeArtifact("plan", deps.paths.files.plan, plan);
  await recordOwnServer(deps.paths, {
    host: OWN_IPV4,
    port: 22,
    user: "root",
    agent: true,
    reachable: true,
    serve: "dns-only",
    hostKey: ED25519_FINGERPRINT,
    swarm: true,
  });
  await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER, dataNodeId: NODE });
  const host = manager();
  return { deps, plan, handler, host, services: { remote: () => host.remote, github: null } };
}

/** What ran of the folder's side while `volume` was read or written. */
const ranAt = (host: ReturnType<typeof manager>, volume: string, how: string) =>
  host.volumes.filter((each) => each.volume === volume && each.how === how).map(({ ran }) => ran);

const STOPPED = { app: 0, mail: 0, search: 1, pg: 0, companion_folders: 0 };
/** For a folder only the app's side mounts. */
const APP_STOPPED = { ...STOPPED, pg: 1, companion_folders: 1 };
/** While any data goes back: every companion too, also one that mounts no folder. */
const RESTORING = { ...STOPPED, search: 0 };
/** Stopped as on a single server: the app's side first, and started again the other way round. */
const STOP_AND_START = [
  ...["app=0", "mail=0", "pg=0", "companion_folders=0"],
  ...["companion_folders=1", "pg=1", "mail=3", "app=2"],
];
/** `search` needs `pg`, so it stops before it and starts after it. */
const RESTORE_STOP_AND_START = [
  ...["app=0", "mail=0", "search=0", "pg=0", "companion_folders=0"],
  ...["companion_folders=1", "pg=1", "search=1", "mail=3", "app=2"],
];

describe("a storage.volumes folder on the user's own Swarm", () => {
  it("stops the database that writes to it for its copy, then for its restore", async () => {
    const { deps, handler, host, services } = await world(withOwnDatabase(BASE));
    const taken = await takeSnapshot(deps, { services });

    expect(ranAt(host, "vol_pgdata", "backup")).toEqual([STOPPED]);
    expect(host.scaled).toEqual(STOP_AND_START);
    expect(host.live).toEqual(COUNTS);
    expect(handler.requests[0]?.details).toContain("companion pg");
    // `none`: in no snapshot, and so in no restore.
    expect(taken.services.map(({ name }) => name)).toEqual(["vol_pgdata"]);

    host.scaled.length = 0;
    await restoreSnapshot(deps, taken.id, { services });
    expect(ranAt(host, "vol_pgdata", "restore")).toEqual([RESTORING]);
    expect(host.scaled).toEqual(RESTORE_STOP_AND_START);
    expect(host.live).toEqual(COUNTS);
    expect(host.volumes.some(({ volume }) => volume === "vol_scratch")).toBe(false);
    expect(host.files).toMatchObject({ scale: undefined, hold: undefined });
  });

  it("copies a live one while everything runs, without asking, and still stops them to restore it", async () => {
    const { deps, handler, host, services } = await world(
      withOwnDatabase(BASE, { pgdata: "live" }),
    );
    const taken = await takeSnapshot(deps, { services });
    expect(ranAt(host, "vol_pgdata", "backup")).toEqual([COUNTS]);
    expect(host.scaled).toEqual([]);
    expect(handler.requests).toEqual([]);

    await restoreSnapshot(deps, taken.id, { services });
    expect(ranAt(host, "vol_pgdata", "restore")).toEqual([RESTORING]);
    expect(host.live).toEqual(COUNTS);
  });

  it("copies a live folder before anything stops", async () => {
    const plan = withOwnDatabase(BASE, {
      fields: {
        storage: {
          volumes: [
            { name: "pgdata", dir: "pgdata", snapshot: "stopped" },
            { name: "uploads", dir: "uploads" },
          ],
        },
      },
    });
    const { deps, host, services } = await world(plan);
    await takeSnapshot(deps, { services });
    expect(host.volumes.map(({ volume, ran }) => [volume, ran])).toEqual([
      ["vol_uploads", COUNTS],
      ["vol_pgdata", STOPPED],
    ]);
  });

  it("stops everything once for several stopped folders", async () => {
    const plan = withOwnDatabase(BASE, {
      fields: {
        storage: {
          files: { dir: "data" },
          volumes: [
            { name: "pgdata", dir: "pgdata", snapshot: "stopped" },
            { name: "uploads", dir: "uploads" },
          ],
        },
      },
    });
    const { deps, host, services } = await world(plan);
    const taken = await takeSnapshot(deps, { services });
    expect(host.scaled).toEqual(STOP_AND_START);
    expect(host.volumes.map(({ volume, ran }) => [volume, ran])).toEqual([
      ["vol_uploads", COUNTS],
      ["files", STOPPED],
      ["vol_pgdata", STOPPED],
    ]);
    expect(taken.services.map(({ name }) => name)).toEqual(["vol_uploads", "files", "vol_pgdata"]);
    // When the second one fails, nothing of the first one stays either.
    host.scaled.length = 0;
    host.state.fail = { volume: "vol_pgdata", how: "backup", status: 1, times: 1 };
    await expect(takeSnapshot(deps, { services })).rejects.toThrow(/backup .* failed/);
    expect(host.scaled).toEqual(STOP_AND_START);
    expect(host.abouts).toHaveLength(1);
  });

  it("names a snapshot by the manager's time, as the schedule does", async () => {
    const { deps, host, services } = await world(withOwnDatabase(BASE));
    host.state.time = "2027-02-03T04:05:06Z";
    const taken = await takeSnapshot(deps, { services });
    expect(taken.id).toBe("20270203T040506Z");
    expect(JSON.parse(host.abouts[0] ?? "").taken).toMatch(/^2027-02-03T04:0/);
    // Never the same one twice.
    expect((await takeSnapshot(deps, { services })).id).toBe("20270203T040507Z");
  });

  it("starts them all again after a copy that failed", async () => {
    const { deps, host, services } = await world(withOwnDatabase(BASE));
    host.state.fail = { volume: "vol_pgdata", how: "backup", status: 1, times: 1 };
    await expect(takeSnapshot(deps, { services })).rejects.toThrow(/backup .* failed/);
    expect(host.live).toEqual(COUNTS);
    expect(host.files).toMatchObject({ scale: undefined, hold: undefined });
  });

  it("keeps them stopped on half-restored files, refuses a live copy of those, and the next restore starts them", async () => {
    const plan = withOwnDatabase(BASE, { pgdata: "live" });
    const { deps, host, services } = await world(plan);
    const taken = await takeSnapshot(deps, { services });
    host.state.fail = { volume: "vol_pgdata", how: "restore", status: 11, times: 2 };
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toThrow(/after touching/);
    expect(host.live).toEqual(RESTORING);

    await expect(takeSnapshot(deps, { services })).rejects.toThrow(/half-restored data/);
    // The snapshot, and the copy the restore took before it: none of the half-restored files.
    expect(ranAt(host, "vol_pgdata", "backup")).toHaveLength(2);

    await restoreSnapshot(deps, taken.id, { services });
    expect(ranAt(host, "vol_pgdata", "backup")).toHaveLength(2);
    expect(host.live).toEqual(COUNTS);
    expect(host.files.scale).toBeUndefined();
  });

  it("starts what only the second folder's restore stopped, after the first one's failed", async () => {
    const plan = withOwnDatabase(BASE, {
      fields: {
        storage: {
          files: { dir: "uploads" },
          volumes: [{ name: "pgdata", dir: "pgdata", snapshot: "stopped" }],
        },
      },
    });
    const { deps, host, services } = await world(plan);
    const taken = await takeSnapshot(deps, { services });
    // One stop for both folders, though no companion mounts the kept one.
    expect(ranAt(host, "files", "backup")).toEqual([STOPPED]);
    host.state.fail = { volume: "files", how: "restore", status: 11, times: 2 };
    await expect(restoreSnapshot(deps, taken.id, { services, only: "files" })).rejects.toThrow(
      /after touching/,
    );
    expect(host.live).toEqual({ ...RESTORING, companion_folders: 1 });

    await restoreSnapshot(deps, taken.id, { services });
    expect(ranAt(host, "vol_pgdata", "restore")).toEqual([RESTORING]);
    expect(host.live).toEqual(COUNTS);
  });

  it("stops nothing for a folder that --skip leaves out", async () => {
    const { deps, host, services } = await world(
      withOwnDatabase(BASE, {
        fields: {
          storage: {
            files: { dir: "uploads", snapshot: "live" },
            volumes: [{ name: "pgdata", dir: "pgdata", snapshot: "stopped" }],
          },
        },
      }),
    );
    await takeSnapshot(deps, { services, skip: ["vol_pgdata"] });
    expect(host.volumes).toMatchObject([{ volume: "files", how: "backup", ran: COUNTS }]);
    expect(host.scaled).toEqual([]);
  });
});

describe("a restore on the user's own Swarm", () => {
  const failing = (times: number) => ({
    volume: "vol_pgdata",
    how: "restore",
    status: 11,
    times,
  });

  it("says what stops, copies the data as it is now with all of it stopped, and names that copy", async () => {
    const { deps, handler, host, services } = await world(withOwnDatabase(BASE));
    const taken = await takeSnapshot(deps, { services });
    host.volumes.length = 0;
    const restored = await restoreSnapshot(deps, taken.id, { services });

    const details = handler.requests.at(-1)?.details ?? "";
    expect(details).toContain("While it runs, app, mail, search and pg stop");
    expect(details).not.toContain("companion_folders");
    expect(details).toContain("first copies the data as it is now into a snapshot of its own");
    const saved = restored.saved.app ?? "";
    expect(saved).toMatch(/^\d{8}T\d{6}Z$/);
    expect(saved).not.toBe(taken.id);
    expect(host.volumes).toEqual([
      { volume: "vol_pgdata", how: "backup", id: saved, ran: RESTORING },
      { volume: "vol_pgdata", how: "restore", id: taken.id, ran: RESTORING },
    ]);
    // A snapshot by hand, which the schedule never deletes.
    expect(JSON.parse(host.abouts.at(-1) ?? "")).toMatchObject({ id: saved, kind: "manual" });
    expect(deps.reporter.text()).toContain(`just before the restore is the snapshot ${saved}`);
  });

  it("puts that copy back when it fails, and everything starts again", async () => {
    const { deps, host, services } = await world(withOwnDatabase(BASE));
    const taken = await takeSnapshot(deps, { services });
    host.volumes.length = 0;
    host.state.fail = failing(1);
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toThrow(
      /put the data back as it was before the restore/,
    );
    const saved = host.volumes[0]?.id;
    expect(host.volumes.map(({ how, id }) => [how, id])).toEqual([
      ["backup", saved],
      ["restore", taken.id],
      ["restore", saved],
    ]);
    expect(host.live).toEqual(COUNTS);
    expect(host.files).toMatchObject({ scale: undefined, hold: undefined });
  });

  it("says which snapshot holds the data when it can't be put back", async () => {
    const { deps, host, services } = await world(withOwnDatabase(BASE));
    const taken = await takeSnapshot(deps, { services });
    host.volumes.length = 0;
    host.state.fail = failing(2);
    const failed = restoreSnapshot(deps, taken.id, { services });
    await expect(failed).rejects.toMatchObject({
      message: expect.stringContaining("vol_pgdata may be half changed"),
    });
    await expect(failed).rejects.toMatchObject({
      hint: expect.stringContaining(`opscrew restore ${host.volumes[0]?.id}`),
    });
    expect(host.live).toEqual(RESTORING);
  });

  it("changes nothing when that copy fails", async () => {
    const { deps, host, services } = await world(withOwnDatabase(BASE));
    const taken = await takeSnapshot(deps, { services });
    host.state.fail = { ...failing(1), how: "backup", status: 1 };
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toThrow(/backup .* failed/);
    expect(ranAt(host, "vol_pgdata", "restore")).toEqual([]);
    expect(host.abouts).toHaveLength(1);
    expect(host.live).toEqual(COUNTS);
    expect(host.files.scale).toBeUndefined();
  });

  it("leaves everything stopped when its connection is lost, until a restore has finished", async () => {
    const { deps, host, services } = await world(withOwnDatabase(BASE));
    const taken = await takeSnapshot(deps, { services });
    host.state.fail = { ...failing(1), status: "cut off" };
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toThrow(
      /the connection to the server was lost/,
    );
    expect(host.live).toEqual(RESTORING);
    expect(host.files.scale).toContain("# partial-volumes=vol_pgdata");

    // The command on the server may still run: nobody takes over from it yet.
    host.state.cut = false;
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toThrow(/holding "shop"/);
    host.state.alive = false;
    await expect(takeSnapshot(deps, { services })).rejects.toThrow(/half-restored data/);
    expect(host.live).toEqual(RESTORING);
    await restoreSnapshot(deps, taken.id, { services });
    expect(host.live).toEqual(COUNTS);
    expect(host.files).toMatchObject({ scale: undefined, hold: undefined });
  });
});

describe("a restore on the user's own Swarm beside services that OpsCrew runs", () => {
  /** A service of the catalog as a plan has it. */
  const service = (
    name: string,
    kind: "postgres" | "valkey" | "meilisearch" | "rabbitmq",
    options = {},
  ) => {
    const { defaultVersion: version, memory, licence } = serviceSpec(kind);
    return {
      ...{ name, kind, version, memoryMb: memory.defaultMb, licence: licence.id, options },
      ...{ enabled: true, reason: "test" },
    };
  };
  const withServices = (...services: ReturnType<typeof service>[]) =>
    withOwnDatabase(BASE, { pgdata: "live", fields: { services } });

  it("stops every companion while a database goes back, also one without a folder", async () => {
    const { deps, handler, host, services } = await world(withServices(service("db", "postgres")));
    const taken = await takeSnapshot(deps, { services });
    host.volumes.length = 0;
    host.scaled.length = 0;
    const restored = await restoreSnapshot(deps, taken.id, { services, only: "db" });
    // The database itself runs: its restore is SQL.
    const ran = { ...RESTORING, companion_folders: 1 };
    expect(host.volumes).toEqual([
      { volume: "db", how: "backup", id: restored.saved.app, ran },
      { volume: "db", how: "restore", id: taken.id, ran },
    ]);
    expect(host.scaled).toEqual(
      RESTORE_STOP_AND_START.filter((each) => !each.startsWith("companion_folders")),
    );
    expect(handler.requests.at(-1)?.details).toContain("app, mail, search and pg stop");
    expect(host.live).toEqual(COUNTS);
  });

  it("puts nothing over a load that may still run after its connection was lost or its client ended", async () => {
    for (const status of [255, 14]) {
      const { deps, host, services } = await world(withServices(service("db", "postgres")));
      const taken = await takeSnapshot(deps, { services });
      host.volumes.length = 0;
      host.state.fail = { volume: "db", how: "restore", status, times: 1 };
      const failed = await restoreSnapshot(deps, taken.id, { services, only: "db" }).then(
        () => undefined,
        (error: unknown) => error,
      );
      const [saved, ...loads] = host.volumes;
      expect(saved).toMatchObject({ volume: "db", how: "backup" });
      // The copy of before the restore is not loaded beside it.
      expect(loads.map(({ how, id }) => [how, id])).toEqual([["restore", taken.id]]);
      expect(failed, String(status)).toMatchObject({
        message: expect.stringMatching(
          new RegExp(
            `may still run .*\\(the snapshot ${saved?.id}\\) back over it.* db may be half`,
          ),
        ),
        hint: expect.stringMatching(
          new RegExp(
            `^Wait until that command has ended\\. If it hangs, .docker service update --force opscrew-shop_db. on the manager ends it.* Then finish the restore: .opscrew restore ${saved?.id}`,
          ),
        ),
      });
      expect(host.live).toEqual({ ...RESTORING, companion_folders: 1 });
      expect(host.files.scale).toContain("# partial-volumes=db");

      host.state.alive = false;
      if (status === 255) {
        await expect(restoreSnapshot(deps, saved?.id ?? "", { services })).rejects.toThrow(
          /command of an earlier snapshot or restore of "shop" still runs/,
        );
        expect(host.volumes).toHaveLength(2);
      }
      host.state.loading = false;
      await restoreSnapshot(deps, saved?.id ?? "", { services });
      expect(host.volumes.at(-1)).toMatchObject({ how: "restore", id: saved?.id });
      expect(host.live).toEqual(COUNTS);
      expect(host.files.scale).toBeUndefined();
    }
  });

  it("puts nothing over a database whose container it stopped to end the load, and says when to go on", async () => {
    const { deps, plan, host, services } = await world(withServices(service("db", "postgres")));
    const taken = await takeSnapshot(deps, { services });
    host.volumes.length = 0;
    host.state.fail = { volume: "db", how: "restore", status: 15, times: 1 };
    const failed = await restoreSnapshot(deps, taken.id, { services, only: "db" }).then(
      () => undefined,
      (error: unknown) => error as Error & { hint?: string },
    );
    const saved = host.volumes[0]?.id;
    expect(host.volumes.map(({ how }) => how)).toEqual(["backup", "restore"]);
    expect(failed?.message).toMatch(/ended it by stopping the database's container/);
    expect(failed?.message).toMatch(/While that database starts, OpsCrew did not put the copy/);
    expect(failed?.message).not.toContain("may still run");
    expect(failed?.hint).toMatch(
      new RegExp(`^Wait until .docker stack ps opscrew-shop. .* running, .*restore ${saved}`),
    );
    expect(host.live).toEqual({ ...RESTORING, companion_folders: 1 });
    const { lines } = await snapshotStatusReport(deps, plan, services);
    expect(lines.join("\n")).toContain("No restore runs now, so run `opscrew restore");
    await restoreSnapshot(deps, saved ?? "", { services });
    expect(host.live).toEqual(COUNTS);
  });

  it("says in opscrew status that a command of a restore still runs, and how to end it", async () => {
    const { deps, plan, host, services } = await world(withServices(service("db", "postgres")));
    const lines = async () => (await snapshotStatusReport(deps, plan, services)).lines.join("\n");
    const taken = await takeSnapshot(deps, { services });
    host.state.fail = { volume: "db", how: "restore", status: 255, times: 1 };
    await expect(restoreSnapshot(deps, taken.id, { services, only: "db" })).rejects.toThrow(
      /may still run/,
    );
    const running = await lines();
    expect(running).toMatch(
      /A restore of db hasn't finished.* still runs, so wait until it has ended\. If it hangs, `docker service update --force opscrew-shop_db` on the manager ends it.* If `opscrew status` then still says/,
    );
    expect(running).not.toContain("No restore runs now");
    // Its hold counts as alive for two more minutes, so that is what the status says until then.
    host.state.loading = false;
    expect(await lines()).toContain("still runs, so wait until it has ended");
    host.state.alive = false;
    expect(await lines()).toContain("No restore runs now, so run `opscrew restore");
  });

  it("refuses while the stack runs a service the plan no longer has, also one that comes later", async () => {
    const { deps, handler, host, services } = await world(withServices(service("db", "postgres")));
    const taken = await takeSnapshot(deps, { services });
    host.volumes.length = 0;
    handler.requests.length = 0;
    host.state.others = [`${STACK}_old 1/1`, `${STACK}_older 0/0`];
    const refused = {
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/^old still runs in the app's stack.*Nothing was changed\./),
      hint: expect.stringContaining("`opscrew provision` first, which removes it"),
    };
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toMatchObject(refused);
    expect([...handler.requests, ...host.scaled]).toEqual([]);

    Object.assign(host.state, { late: host.state.others, others: [] });
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toMatchObject(refused);
    expect(host.volumes).toEqual([]);
    expect(host.live).toEqual(COUNTS);
    expect(host.files).toMatchObject({ scale: undefined, hold: undefined });
  });

  it("refuses a snapshot of another version, or of none, before anything changes", async () => {
    const { deps, handler, host, services } = await world(withServices(service("db", "postgres")));
    const taken = await takeSnapshot(deps, { services });
    expect(JSON.parse(host.abouts[0] ?? "")).toMatchObject({
      version: `sha256:${"a".repeat(64)}`,
      services: expect.arrayContaining([
        expect.objectContaining({ name: "db", image: imageOf("db", "a") }),
      ]),
    });
    host.state.version.app = "b";
    handler.requests.length = 0;
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toMatchObject({
      message: expect.stringContaining("was taken while another version ran"),
      // `opscrew rollback` puts no version live on a Swarm.
      hint: expect.stringMatching(
        /--allow-other-version`\. If not, .*commits on main, push, and run `opscrew provision`/,
      ),
    });
    expect([...handler.requests, ...host.scaled]).toEqual([]);
    await restoreSnapshot(deps, taken.id, { services, allowOtherVersion: true });
    expect(handler.requests[0]?.details).toContain("the version that runs now stays");

    host.abouts[0] = JSON.stringify({ ...JSON.parse(host.abouts[0] ?? ""), version: "" });
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toThrow(
      /records no version/,
    );
  });

  it("refuses the files of a service that runs another image now", async () => {
    const { deps, host, services } = await world(withServices(service("find", "meilisearch")));
    host.live.find = 1;
    const taken = await takeSnapshot(deps, { services });
    host.scaled.length = 0;
    host.state.version.find = "b";
    await expect(
      restoreSnapshot(deps, taken.id, { services, allowOtherVersion: true }),
    ).rejects.toThrow(/its files may not open in another version/);
    expect(host.scaled).toEqual([]);

    delete host.state.version.find;
    await restoreSnapshot(deps, taken.id, { services, only: "find" });
    expect(ranAt(host, "find_data", "restore")).toEqual([
      { ...RESTORING, companion_folders: 1, find: 0 },
    ]);
    // Its own service stops last and starts first.
    expect(host.scaled.slice(4, 6)).toEqual(["find=0", "find=1"]);
    expect(host.live).toEqual({ ...COUNTS, find: 1 });
  });

  it("refuses the files of a service rotated since, whose password OpsCrew can't set again there", async () => {
    const { deps, handler, host, services } = await world(
      withServices(service("mq", "rabbitmq"), service("find", "meilisearch")),
    );
    Object.assign(host.live, { mq: 1, find: 1 });
    host.state.generations = ["find 2", "mq 2", "vol_pgdata 2"];
    const taken = await takeSnapshot(deps, { services });
    const copies = JSON.parse(host.abouts[0] ?? "").services as { name: string }[];
    expect(copies.find(({ name }) => name === "mq")).toMatchObject({ generation: 2 });
    expect(copies.find(({ name }) => name === "vol_pgdata")).not.toHaveProperty("generation");
    host.scaled.length = 0;
    handler.requests.length = 0;
    const rotated = async (generation: number) => {
      const entry = { rotatedAt: "2026-12-29T10:00:00.000Z", generation };
      await writeArtifact("credentials", credentialsRecordFile(deps.paths), {
        schemaVersion: 1,
        environments: { [deps.paths.environment]: { mq: entry, find: entry } },
      });
    };
    await rotated(3);
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/^mq was rotated after the snapshot .*Nothing was changed\.$/),
      hint: expect.stringMatching(/taken after that rotation, or the other parts .*--only <part>/),
    });
    await rotated(1);
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toThrow(
      /at a later generation of its values \(2\)/,
    );
    expect([...handler.requests, ...host.scaled]).toEqual([]);

    // Meilisearch reads its key at its start, so the current one works on any copy.
    await rotated(3);
    await restoreSnapshot(deps, taken.id, { services, only: "find" });
    await rotated(2);
    await restoreSnapshot(deps, taken.id, { services });
    expect(ranAt(host, "mq_data", "restore")).toHaveLength(1);
    expect(host.live).toEqual({ ...COUNTS, mq: 1, find: 1 });
  });

  it("stops nothing for --only with a part the snapshot doesn't hold, and names those it does", async () => {
    const { deps, handler, host, services } = await world(withServices(service("db", "postgres")));
    const taken = await takeSnapshot(deps, { services, skip: ["vol_pgdata"] });
    handler.requests.length = 0;
    await expect(
      restoreSnapshot(deps, taken.id, { services, only: "vol_pgdata" }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('holds no copy of a part named "vol_pgdata"'),
      hint: "It holds a copy of db.",
    });
    expect([...handler.requests, ...host.scaled]).toEqual([]);
  });

  it("says which caches and queues stay as they are, and asks nothing for those alone", async () => {
    const { deps, handler, host, services } = await world(
      withServices(
        ...[service("db", "postgres"), service("cache", "valkey", { mode: "cache" })],
        service("jobs", "valkey", { mode: "queue" }),
      ),
    );
    const taken = await takeSnapshot(deps, { services });
    handler.requests.length = 0;
    await expect(restoreSnapshot(deps, taken.id, { services, only: "cache" })).rejects.toThrow(
      /nothing to put back .* cache stays as now/,
    );
    expect(handler.requests).toEqual([]);

    await restoreSnapshot(deps, taken.id, { services });
    const lines = (handler.requests[0]?.details ?? "").split("\n");
    const line = (start: string) => lines.find((each) => each.startsWith(start));
    expect(line("It puts back exactly")).toMatch(/db .*vol_pgdata/);
    expect(line("It puts back exactly")).not.toMatch(/cache|jobs/);
    expect(line("What is lost")).not.toMatch(/cache|jobs/);
    expect(line("cache stays as now: a cache fills again")).toBeDefined();
    expect(line("jobs stays as now: OpsCrew can't put a queue back")).toBeDefined();
    expect(host.live).toEqual(COUNTS);
  });

  it("binds the approval to what it says stops", async () => {
    const { deps, plan, handler, services } = await world(withServices(service("db", "postgres")));
    const taken = await takeSnapshot(deps, { services });
    handler.requests.length = 0;
    await restoreSnapshot(deps, taken.id, { services });
    await restoreSnapshot(deps, taken.id, { services });
    const more = DeployPlanSchema.parse({
      ...plan,
      processes: {
        workers: [
          ...BASE.processes.workers,
          { name: "more", command: "node m.js", source: "user" },
        ],
        cron: [],
      },
    });
    await writeArtifact("plan", deps.paths.files.plan, more);
    // Not deployed yet, so nothing can stop it: that comes after the approval.
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toThrow(/replica/i);
    const hashes = handler.requests.map(({ planHash }) => planHash);
    expect(hashes).toHaveLength(3);
    expect(hashes[1]).toBe(hashes[0]);
    expect(hashes[2]).not.toBe(hashes[0]);
  });

  it("says in opscrew status that a restore hasn't finished, and how to finish it", async () => {
    const { deps, plan, host, services } = await world(withServices(service("db", "postgres")));
    const taken = await takeSnapshot(deps, { services });
    const lines = async () => (await snapshotStatusReport(deps, plan, services)).lines.join("\n");
    expect(await lines()).not.toContain("hasn't finished");
    host.state.fail = { volume: "vol_pgdata", how: "restore", status: 11, times: 2 };
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toThrow(/after touching/);
    // Both snapshots, also the restore's own copy, hold all of it; the clock here stands still.
    expect(await lines()).toContain(
      `A restore of vol_pgdata hasn't finished, so that data may be half changed: the app stays stopped, and no deploy or snapshot starts it. No restore runs now, so run \`opscrew restore ${taken.id}\``,
    );
  });
});

describe("one snapshot or restore at a time on the user's own Swarm", () => {
  const live = () => withOwnDatabase(BASE, { pgdata: "live" });

  it("starts what a run that was cut off left stopped, also for a snapshot that stops nothing", async () => {
    const { deps, host, services } = await world(withOwnDatabase(BASE));
    host.state.fail = { volume: "vol_pgdata", how: "backup", status: "cut off", times: 1 };
    await expect(takeSnapshot(deps, { services })).rejects.toThrow(/ECONNRESET/);
    expect(host.live).toEqual(STOPPED);
    Object.assign(host.state, { cut: false, alive: false });

    await writeArtifact("plan", deps.paths.files.plan, live());
    host.volumes.length = 0;
    await takeSnapshot(deps, { services });
    expect(ranAt(host, "vol_pgdata", "backup")).toEqual([COUNTS]);
    expect(host.files).toMatchObject({ scale: undefined, hold: undefined });
  });

  it("says in opscrew status that a snapshot was cut off, once it no longer runs, and what starts the app", async () => {
    const { deps, plan, host, services } = await world(withOwnDatabase(BASE));
    const lines = async () => (await snapshotStatusReport(deps, plan, services)).lines.join("\n");
    host.state.fail = { volume: "vol_pgdata", how: "backup", status: "cut off", times: 1 };
    await expect(takeSnapshot(deps, { services })).rejects.toThrow(/ECONNRESET/);
    host.state.cut = false;
    expect(await lines()).not.toContain("cut off");
    host.state.alive = false;
    expect(await lines()).toContain(
      "A snapshot or a restore was cut off, so app, mail and pg are still stopped, with their data whole. Run `opscrew snapshot`: it starts them again first, then takes a snapshot.",
    );
    await takeSnapshot(deps, { services });
    expect(await lines()).not.toContain("cut off");
  });

  it("keeps a finished snapshot or restore when only its hold can't be let go, and says so", async () => {
    const { deps, host, services } = await world(withOwnDatabase(BASE));
    host.state.keepsHold = true;
    const taken = await takeSnapshot(deps, { services });
    expect(host.abouts).toHaveLength(1);
    expect(host.live).toEqual(COUNTS);
    expect(deps.reporter.text()).toMatch(
      /could not end its hold .* gives way by itself, 2 minutes/,
    );
    host.state.alive = false;
    expect((await restoreSnapshot(deps, taken.id, { services })).id).toBe(taken.id);
  });

  it("takes none while another one goes on, whatever it stops, nor while a release command runs", async () => {
    for (const plan of [withOwnDatabase(BASE), live()]) {
      const { deps, host, services } = await world(plan);
      host.files.hold = "opscrew-swarm-scale-shop-0123456789ab";
      host.state.alive = true;
      await expect(takeSnapshot(deps, { services })).rejects.toThrow(/holding "shop"/);
      host.state.refuses = 5;
      await expect(takeSnapshot(deps, { services })).rejects.toThrow(/release command/);
      expect(host.files.hold).toBe("opscrew-swarm-scale-shop-0123456789ab");
      expect([...host.scaled, ...host.volumes]).toEqual([]);
    }
  });

  it("copies nothing, and starts everything again, while another container mounts the folder", async () => {
    const { deps, host, services } = await world(withOwnDatabase(BASE));
    host.state.fail = { volume: "vol_pgdata", how: "backup", status: 12, times: 1 };
    await expect(takeSnapshot(deps, { services })).rejects.toThrow(
      /^opscrew-shop_old still uses the volume opscrew-shop_vol_pgdata/,
    );
    expect(host.live).toEqual(COUNTS);
    expect(host.abouts).toEqual([]);
  });

  it("starts the others when one doesn't, says which, and starts that one on the next run", async () => {
    const { deps, host, services } = await world(withOwnDatabase(BASE));
    host.state.stuck = "pg";
    await expect(takeSnapshot(deps, { services })).rejects.toMatchObject({
      message: expect.stringContaining("OpsCrew could not start pg again"),
      hint: expect.stringContaining("docker service scale opscrew-shop_pg=1"),
    });
    expect(host.live).toEqual({ ...COUNTS, pg: 0 });
    delete host.state.stuck;
    await takeSnapshot(deps, { services });
    expect(host.live).toEqual(COUNTS);
  });

  it("stops nothing when the copy wouldn't leave 1 GiB and 10% of the disk", async () => {
    const { deps, handler, host, services } = await world(withOwnDatabase(BASE));
    host.state.freeKb = 10_486_000;
    await expect(takeSnapshot(deps, { services })).rejects.toThrow(/must stay free/);
    expect(handler.requests).toEqual([]);
    expect(host.scaled).toEqual([]);
  });
});

describe("storage.files.snapshot on the user's own Swarm", () => {
  const files = (snapshot?: "live" | "stopped" | "none") =>
    withOwnDatabase(BASE, {
      fields: {
        storage: {
          files: { dir: "data", ...(snapshot === undefined ? {} : { snapshot }) },
          volumes: [{ name: "pgdata", dir: "pgdata", snapshot: "live" }],
        },
      },
    });

  it("stops the app and its workers by default and with stopped, and nothing with live", async () => {
    for (const how of [undefined, "stopped", "live"] as const) {
      const { deps, handler, host, services } = await world(files(how));
      await takeSnapshot(deps, { services });
      const ran = how === "live" ? COUNTS : APP_STOPPED;
      expect(ranAt(host, "files", "backup"), how).toEqual([ran]);
      expect(handler.requests, how).toHaveLength(how === "live" ? 0 : 1);
      expect(host.live, how).toEqual(COUNTS);
    }
  });

  it("leaves the folder out with none, and says so", async () => {
    const { deps, host, services } = await world(files("none"));
    const taken = await takeSnapshot(deps, { services });
    expect(taken.services.map(({ name }) => name)).toEqual(["vol_pgdata"]);
    expect(host.volumes.some(({ volume }) => volume === "files")).toBe(false);
    expect(deps.reporter.text()).toContain(
      'Not in any snapshot, as the plan says (storage.files.snapshot: "none"): files.',
    );
  });
});

describe("snapshot list and delete, which don't reach a Swarm yet", () => {
  it("are refused before anything is read, and say where the snapshots are", async () => {
    const { deps, handler } = await world(withOwnDatabase(BASE));
    const services = {
      remote: () => {
        throw new Error("The server was reached.");
      },
      github: null,
    };
    const refused = (command: string) => ({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        new RegExp(`snapshot ${command}\` doesn't reach .*/srv/apps/shop/\\.snapshots\\.`),
      ),
      hint: expect.stringContaining("`opscrew status` shows the last one"),
    });
    await expect(listSnapshots(deps, { services, forgetUnneeded: true })).rejects.toMatchObject(
      refused("list"),
    );
    await expect(deleteSnapshot(deps, "20261228T120000Z", { services })).rejects.toMatchObject(
      refused("delete"),
    );
    expect(handler.requests).toEqual([]);
  });
});

describe("a copy off the server, which OpsCrew makes on no Swarm", () => {
  it("is refused by restore --from offsite and snapshot offsite on before anything changes", async () => {
    const { deps, handler, host, services } = await world(withOwnDatabase(BASE));
    await expect(
      restoreSnapshot(deps, "20261228T120000Z", { services, from: "offsite" }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Nothing was changed"),
      hint: expect.stringContaining("/srv/apps/shop/.snapshots"),
    });
    await expect(snapshotOffsiteOn(deps, { to: "hetzner" })).rejects.toMatchObject({
      hint: expect.stringContaining("Copy the folder /srv/apps/shop/.snapshots"),
    });
    expect(host.scaled).toEqual([]);
    expect(host.volumes).toEqual([]);
    expect(handler.requests).toEqual([]);
    expect(host.live).toEqual(COUNTS);
  });
});
