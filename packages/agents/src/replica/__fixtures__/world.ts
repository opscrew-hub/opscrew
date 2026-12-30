import { join } from "node:path";
import type { CommandResult, RemoteExec, RemoteRunOptions } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema, type ReplicaRecord } from "@opscrew/plan-schema";
import { allocateNetwork, type NetworkHostFacts } from "../../network";
import { splitPlan, withNetwork } from "../../network/__fixtures__/plans";
import type { ProvisionServices } from "../../provision/types";
import { updateServerAddresses } from "../../shared/server-record";
import {
  createProject,
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testKeyMaker,
} from "../../testing";
import type { WalStatus } from "../readings";
import { READING_MARK } from "../readings";

export const DATA_HOST = "203.0.113.30";
export const STANDBY_HOST = "203.0.113.31";

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });

/** The state the primary sees its standby in. */
type Seen = "notConnected" | "catchup" | "streaming";

/**
 * One server of the app `shop`, as the replica's commands see it: as the primary, whether the
 * deploy turned replication on (`ready`), its slot, the standby it sees and its size; as the
 * standby, whether its data folder holds a copy (`copied`).
 */
export class FakeDatabaseServer implements RemoteExec {
  readonly calls: { command: string; input?: string }[] = [];
  readonly running = new Set<string>();
  /** The deploy turned replication on: OpsCrew's hba file and the replicator login. */
  ready = false;
  slot: { active: boolean; walStatus: WalStatus } | undefined;
  /** The standby as the primary sees it. */
  seen: Seen = "notConnected";
  /** Readings after the copy until the standby streams. */
  catchupReadings = 1;
  sizeBytes = 52_428_800;
  /** `pg_stat_wal.wal_bytes`, and its reset (seconds since 1970). */
  walBytes = 2_147_483_648;
  walSince: number | undefined;
  /** The standby's data folder holds a copy. */
  copied = false;
  /** The standby's data folder holds what a copy that failed part way left. */
  partial = false;
  /** The primary a copy on this server reads from. */
  primary: FakeDatabaseServer | undefined;
  /** `df -Pk /srv/data`'s answer, or none (the command fails). */
  df: string | undefined;
  /** Commands that match it fail. */
  fail: RegExp | undefined;

  constructor(readonly host: string) {}

  async run(command: string, options: RemoteRunOptions = {}): Promise<CommandResult> {
    const input = options.input;
    this.calls.push({ command, ...(input !== undefined ? { input } : {}) });
    if (this.fail?.test(command) || (input !== undefined && this.fail?.test(input))) {
      return { exitCode: 1, stdout: "", stderr: "something broke" };
    }
    if (command.includes("docker compose ps --status running --services")) {
      return ok([...this.running].map((name) => `${name}\n`).join(""));
    }
    if (command.startsWith("df ")) {
      return this.df === undefined
        ? { exitCode: 1, stdout: "", stderr: "df: /srv/data: No such file or directory" }
        : ok(this.df);
    }
    if (input?.includes("current_setting('hba_file')")) return ok(this.ready ? "t\n" : "f\n");
    if (input?.includes("pg_drop_replication_slot")) {
      if (this.slot !== undefined && !this.slot.active) this.slot = undefined;
      return ok();
    }
    if (input?.includes("pg_stat_replication")) return ok(this.reading());
    if (command.includes("standby.signal")) {
      return ok(`${this.copied ? "copy" : this.partial ? "other" : "empty"}\n`);
    }
    if (command.includes("pg_basebackup")) {
      if (this.copied || this.partial) {
        return { exitCode: 3, stdout: "", stderr: "The data folder of db is not empty." };
      }
      this.copied = true;
      this.running.add("db");
      if (this.primary !== undefined) {
        this.primary.slot = { active: true, walStatus: "reserved" };
        this.primary.seen = "catchup";
      }
      return ok();
    }
    // No value of the app's was decrypted by its last deploy (116).
    if (command.includes(".encrypted-env-names")) return { exitCode: 44, stdout: "", stderr: "" };
    throw new Error(`Unexpected command on ${this.host}: ${command}`);
  }

  /** The primary's answer to the readings' script; a copied standby streams after a while. */
  private reading(): string {
    if (this.seen === "catchup") {
      if (this.catchupReadings <= 0) this.seen = "streaming";
      this.catchupReadings--;
    }
    const rows = (mark: string, lines: string[][]) => [
      ...lines.map((line) => line.join("\0")),
      `${READING_MARK}${mark}`,
    ];
    return `${[
      ...rows(
        "replication",
        this.seen === "notConnected" ? [] : [["standby", this.seen, "0.3", "1024"]],
      ),
      ...rows(
        "slots",
        this.slot === undefined
          ? []
          : [["opscrew_standby", this.slot.active ? "t" : "f", this.slot.walStatus, "", "4096"]],
      ),
      ...rows("size", [[String(this.sizeBytes)]]),
      ...rows("wal", [[String(this.walBytes), this.walSince === undefined ? "" : String(this.walSince)]]),
    ].join("\n")}\n`;
  }
}

/** What {@link replicaWorld} sets up. */
export interface ReplicaWorldOptions {
  /** `deployment.replicas.db`. */
  record?: ReplicaRecord;
  /** Without `replica` on `db` nor the server `standby` (a removal, with `record`). */
  removed?: boolean;
  /** The standby's server at another provider (the user's own). */
  ownStandby?: boolean;
  /** `replica.maxSlotWalKeepGb`. */
  cap?: number;
}

/**
 * A deployed `shop`: PostgreSQL `db` on its Hetzner server `data` (primary, running), its standby
 * on the Hetzner server `standby` (unless `removed`), all three on the private network; both
 * servers' addresses on this computer, and fakes for their shells, the approvals and the waits'
 * clock.
 */
export async function replicaWorld(o: ReplicaWorldOptions = {}) {
  const split = splitPlan();
  const standby: NonNullable<DeployPlan["servers"]>[number] = {
    name: "standby",
    target: o.ownStandby
      ? { provider: "own", mode: "vps-compose", arch: "amd64" }
      : { provider: "hetzner", mode: "vps-compose", location: "nbg1", serverType: "cx23", backups: false },
  };
  const base: Omit<DeployPlan, "network"> = {
    ...split,
    // A removed standby's server left the plan with it.
    servers: [...(split.servers ?? []), ...(o.removed === true ? [] : [standby])],
    services: split.services.map((s) =>
      s.name === "db" && o.removed !== true
        ? {
            ...s,
            replica: {
              server: "standby",
              ...(o.cap !== undefined ? { maxSlotWalKeepGb: o.cap } : {}),
            },
          }
        : s,
    ),
  };
  const facts: Record<string, NetworkHostFacts> = o.ownStandby
    ? { standby: { udpPortsInUse: [], wireguardInterfaces: [] } }
    : {};
  const { network } = allocateNetwork(base, facts, testKeyMaker());
  const plan: DeployPlan = DeployPlanSchema.parse({
    ...withNetwork(base, network),
    deployment: {
      lastApplyAt: "2026-11-30T08:00:00.000Z",
      firstDeployAt: "2026-11-30T09:00:00.000Z",
      placement: { db: "data" },
      ...(o.record !== undefined ? { replicas: { db: o.record } } : {}),
    },
  });
  const project = await createProject(plan);
  const servers = {
    app: new FakeDatabaseServer(SERVER_IPV4),
    data: new FakeDatabaseServer(DATA_HOST),
    standby: new FakeDatabaseServer(STANDBY_HOST),
  };
  servers.standby.primary = servers.data;
  servers.data.running.add("db");
  const byHost = new Map<string, FakeDatabaseServer>(
    Object.values(servers).map((server) => [server.host, server]),
  );
  const answers: { approve: boolean } = { approve: true };
  const handler = new ScriptedApprovalHandler(() => answers.approve);
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
    approvalHandler: handler,
  });
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    servers: { data: { ipv4: DATA_HOST }, standby: { ipv4: STANDBY_HOST } },
    ...(o.ownStandby
      ? { ownServers: { standby: { host: STANDBY_HOST, port: 22, user: "admin", agent: true } } }
      : {}),
  }));
  // The WAL statistics were reset two days before the run.
  servers.data.walSince = (deps.clock.now().getTime() - 2 * 86_400_000) / 1000;
  let clock = 0;
  const slept: number[] = [];
  const services: ProvisionServices = {
    remote: (host) => {
      const server = byHost.get(host);
      if (server === undefined) throw new Error(`No fake server at ${host}`);
      return server;
    },
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    now: () => clock,
  };
  const primaryAddress = plan.network?.members.find((m) => m.name === "data")?.address ?? "";
  return { ...project, deps, plan, servers, handler, answers, services, slept, primaryAddress };
}

export type ReplicaWorld = Awaited<ReturnType<typeof replicaWorld>>;
