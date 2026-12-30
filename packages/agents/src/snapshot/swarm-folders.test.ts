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
const COUNTS = { app: 2, mail: 3, search: 1, pg: 1 };

/** The Swarm's manager: it keeps each service's copies and notes them whenever a volume is read or written. */
function manager() {
  const live: Record<string, number> = { ...COUNTS };
  const scaled: string[] = [];
  /** `<volume> <backup|restore>` with what ran then. */
  const volumes: { volume: string; how: string; ran: Record<string, number> }[] = [];
  const files: { scale?: string | undefined; hold?: string | undefined; about?: string } = {};
  /** The next command that touches this volume ends with that status. */
  const fail: { volume?: string; status?: number } = {};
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
    if (cmd.includes(".snapshots/.held")) {
      files.hold = cmd.includes("mv -f") ? "held" : undefined;
      return "";
    }
    const volume = /opscrew-shop_([a-z_]+):\/data(:ro)?/.exec(cmd);
    if (volume?.[1] !== undefined) {
      const how = volume[2] === undefined ? "restore" : "backup";
      volumes.push({ volume: volume[1], how, ran: { ...live } });
      if (fail.volume === volume[1]) {
        fail.volume = undefined as never;
        return fail.status ?? 1;
      }
      return "1024";
    }
    if (cmd.includes("about.json.tmp")) {
      files.about = input.trim();
      return "";
    }
    if (cmd.includes("about.json")) return files.about ?? "";
    const service = new RegExp(`${STACK}_([a-z]+)`).exec(cmd)?.[1] ?? "";
    if (cmd.includes("docker service inspect")) return `${live[service] ?? ""}`;
    const count = new RegExp(`${STACK}_[a-z]+=(\\d+)`).exec(cmd)?.[1];
    if (count !== undefined) {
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
      const said = answer(cmd, String(options?.input ?? ""));
      return typeof said === "number"
        ? { exitCode: said, stdout: "", stderr: "failed" }
        : { exitCode: 0, stdout: `${said}\n`, stderr: "" };
    },
  };
  return { live, scaled, volumes, files, fail, remote };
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

const STOPPED = { app: 0, mail: 0, search: 1, pg: 0 };
/** Stopped as on a single server: the app's side first, and started again the other way round. */
const STOP_AND_START = ["app=0", "mail=0", "pg=0", "pg=1", "mail=3", "app=2"];

describe("a storage.volumes folder on the user's own Swarm", () => {
  it("stops the database that writes to it for its copy, then for its restore", async () => {
    const { deps, handler, host, services } = await world(withOwnDatabase(BASE));
    const taken = await takeSnapshot(deps, { services });

    expect(ranAt(host, "vol_pgdata", "backup")).toEqual([STOPPED]);
    expect(host.scaled).toEqual(STOP_AND_START);
    expect(host.live).toEqual(COUNTS);
    expect(handler.requests[0]?.details).toContain("the worker mail");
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

  it("starts them all again after a copy that failed", async () => {
    const { deps, host, services } = await world(withOwnDatabase(BASE));
    host.fail.volume = "vol_pgdata";
    await expect(takeSnapshot(deps, { services })).rejects.toThrow(/backup .* failed/);
    expect(host.live).toEqual(COUNTS);
    expect(host.files).toMatchObject({ scale: undefined, hold: undefined });
  });

  it("keeps them stopped on half-restored files, refuses a live copy of those, and the next restore starts them", async () => {
    const plan = withOwnDatabase(BASE, { pgdata: "live" });
    const { deps, host, services } = await world(plan);
    const taken = await takeSnapshot(deps, { services });
    Object.assign(host.fail, { volume: "vol_pgdata", status: 11 });
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toThrow(/after touching/);
    expect(host.live).toEqual(STOPPED);

    await expect(takeSnapshot(deps, { services })).rejects.toThrow(/half-restored data/);
    expect(ranAt(host, "vol_pgdata", "backup")).toHaveLength(1);

    await restoreSnapshot(deps, taken.id, { services });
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
    expect(ranAt(host, "files", "backup")).toEqual([{ ...STOPPED, pg: 1 }]);
    Object.assign(host.fail, { volume: "files", status: 11 });
    await expect(restoreSnapshot(deps, taken.id, { services, only: "files" })).rejects.toThrow(
      /after touching/,
    );
    expect(host.live).toEqual({ ...STOPPED, pg: 1 });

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
    expect(host.volumes).toEqual([{ volume: "files", how: "backup", ran: COUNTS }]);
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
      const ran = how === "live" ? COUNTS : { ...STOPPED, pg: 1 };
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
