/**
 * The app's folders in `opscrew snapshot` and `opscrew restore` on the user's own Docker Swarm: what
 * mounts a folder stops, as on a single server, for a copy with `snapshot: "stopped"` and for every
 * restore, the companion with the database included; and no copy off the server is promised there.
 */
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordOwnSwarmPin } from "../own/swarm";
import { recordOwnServer } from "../shared";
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

/** Each service's copies, the companion `search` without a folder too. */
const COUNTS = { app: 2, mail: 3, search: 1, pg: 1, companion_folders: 1 };

/** The Swarm's manager: it keeps each service's copies and notes them whenever a volume is read or written. */
function manager() {
  const live: Record<string, number> = { ...COUNTS };
  const scaled: string[] = [];
  /** Each copy or restore of a volume, with the snapshot and what ran then. */
  const volumes: { volume: string; how: string; id: string; ran: Record<string, number> }[] = [];
  const files: { scale?: string | undefined; hold?: string | undefined } = {};
  const abouts: string[] = [];
  const state: {
    /** True while the run that holds the app goes on, as its sign of life says. */
    alive: boolean;
    /** The next `times` commands that copy or restore this volume end with `status`, or never. */
    fail?: { volume: string; how: string; status: number | "cut off"; times: number };
    /** Swarm refuses to start this service. */
    stuck?: string;
    /** The status `acquireSwarmSnapshotHold` ends with. */
    refuses?: number;
    /** The connection is gone: no command reaches the manager. */
    cut: boolean;
    freeKb: number;
  } = { alive: false, cut: false, freeKb: 52_428_800 };
  const info = {
    LocalNodeState: "active",
    ControlAvailable: true,
    NodeID: NODE,
    Nodes: 1,
    Managers: 1,
    Cluster: { ID: CLUSTER },
  };
  const answer = (cmd: string, input: string): string | number => {
    if (cmd.includes("swarm-inspect")) {
      return [
        ...["---OPSCREW_SWARM_INFO---", JSON.stringify(info), "---OPSCREW_SWARM_STACKS---"],
        ...[JSON.stringify({ Name: STACK, Services: 4 }), "---OPSCREW_SWARM_SERVICES---"],
        "---OPSCREW_SWARM_COMPOSE---",
      ].join("\n");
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
      if (cmd.includes('rm -f "$_hold_dir/.held" ')) files.hold = undefined;
      state.alive = false;
      return "";
    }
    const volume = /opscrew-shop_([a-z_]+):\/data(:ro)?/.exec(cmd);
    if (volume?.[1] !== undefined) {
      const how = volume[2] === undefined ? "restore" : "backup";
      const id = /\.snapshots\/(\d+T\d+Z)/.exec(cmd)?.[1] ?? "";
      volumes.push({ volume: volume[1], how, id, ran: { ...live } });
      const { fail } = state;
      if (fail !== undefined && fail.volume === volume[1] && fail.how === how && fail.times > 0) {
        fail.times -= 1;
        if (fail.status !== "cut off") return fail.status;
        state.cut = true;
      }
      return "1024";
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
            stderr: said === 12 ? "__OPSCREW_IN_USE__=opscrew-shop_old.1.abc " : "failed",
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
  return { deps, handler, host, services: { remote: () => host.remote, github: null } };
}

/** What ran of the folder's side while `volume` was read or written. */
const ranAt = (host: ReturnType<typeof manager>, volume: string, how: string) =>
  host.volumes.filter((each) => each.volume === volume && each.how === how).map(({ ran }) => ran);

const STOPPED = { app: 0, mail: 0, search: 1, pg: 0, companion_folders: 0 };
/** For a folder only the app's side mounts. */
const APP_STOPPED = { ...STOPPED, pg: 1, companion_folders: 1 };
/** Stopped as on a single server: the app's side first, and started again the other way round. */
const STOP_AND_START = [
  ...["app=0", "mail=0", "pg=0", "companion_folders=0"],
  ...["companion_folders=1", "pg=1", "mail=3", "app=2"],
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
    expect(ranAt(host, "vol_pgdata", "restore")).toEqual([STOPPED]);
    expect(host.scaled).toEqual(STOP_AND_START);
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
    expect(ranAt(host, "vol_pgdata", "restore")).toEqual([STOPPED]);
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
    expect(host.live).toEqual(STOPPED);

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
    // The kept folder is mounted by the app and its worker, never by a companion.
    expect(ranAt(host, "files", "backup")).toEqual([APP_STOPPED]);
    host.state.fail = { volume: "files", how: "restore", status: 11, times: 2 };
    await expect(restoreSnapshot(deps, taken.id, { services, only: "files" })).rejects.toThrow(
      /after touching/,
    );
    expect(host.live).toEqual(APP_STOPPED);

    await restoreSnapshot(deps, taken.id, { services });
    expect(ranAt(host, "vol_pgdata", "restore")).toEqual([STOPPED]);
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
    expect(details).toContain("While it runs, app, mail and pg stop");
    expect(details).not.toContain("companion_folders");
    expect(details).toContain("first copies the data as it is now into a snapshot of its own");
    const saved = restored.saved.app ?? "";
    expect(saved).toMatch(/^\d{8}T\d{6}Z$/);
    expect(saved).not.toBe(taken.id);
    expect(host.volumes).toEqual([
      { volume: "vol_pgdata", how: "backup", id: saved, ran: STOPPED },
      { volume: "vol_pgdata", how: "restore", id: taken.id, ran: STOPPED },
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
    expect(host.live).toEqual(STOPPED);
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
    expect(host.live).toEqual(STOPPED);
    expect(host.files.scale).toContain("# partial-volumes=vol_pgdata");

    // The command on the server may still run: nobody takes over from it yet.
    host.state.cut = false;
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toThrow(/holding "shop"/);
    host.state.alive = false;
    await expect(takeSnapshot(deps, { services })).rejects.toThrow(/half-restored data/);
    expect(host.live).toEqual(STOPPED);
    await restoreSnapshot(deps, taken.id, { services });
    expect(host.live).toEqual(COUNTS);
    expect(host.files).toMatchObject({ scale: undefined, hold: undefined });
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
