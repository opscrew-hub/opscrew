import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CommandResult, RemoteExec, RemoteRunOptions } from "@opscrew/contracts";
import { closedTest, NodeCommandRunner } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, type Move } from "@opscrew/plan-schema";
import { selfHostedServices } from "../../design/sizing";
import { allocateNetwork, type NetworkHostFacts } from "../../network";
import { splitPlan } from "../../network/__fixtures__/plans";
import type { ProvisionServices } from "../../provision/types";
import { dotenvLine } from "../../shared";
import { generatedValuesFile } from "../../shared/app-secrets";
import { CLOSED_READ_PRESENT } from "../../shared/closed";
import { updateServerAddresses } from "../../shared/server-record";
import {
  createProject,
  createTestPhaseDeps,
  FakeGitHub,
  ScriptedApprovalHandler,
  ScriptedRunner,
  SERVER_IPV4,
  testKeyMaker,
} from "../../testing";

/** The app's server and the extra server `data`. */
export const APP_HOST = SERVER_IPV4;
export const DATA_HOST = "203.0.113.30";
/** Reads the names of the values the last deploy decrypted (116), right after `app.env`. */
export const READ_ENCRYPTED_NAMES =
  "if [ -f /srv/apps/shop/.encrypted-env-names ] && [ ! -L /srv/apps/shop/.encrypted-env-names ]; then cat /srv/apps/shop/.encrypted-env-names; else exit 44; fi";

/** How `agentReload` creates OpsCrew's agent and its proxy again. */
const AGENT_UP = "docker compose up -d --no-deps --force-recreate opscrew-agent-proxy opscrew-agent";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
const broken = (stderr: string): CommandResult => ({ exitCode: 1, stdout: "", stderr });

/** `.maintenance` of a closed app. */
const CLOSED_MARKER = { closedAt: "2026-12-24T08:00:00Z", runId: "1-1", services: ["app"] };

/** One server's Compose project of the app `shop`, as the move's commands see and change it. */
export class FakeServer implements RemoteExec {
  readonly calls: string[] = [];
  /** The project's running services. */
  readonly running = new Set<string>();
  /** The image of a running service, where a test needs it. */
  readonly images = new Map<string, string>();
  /** `app.env` (the app's server). */
  env: string | undefined;
  /** `release.db.env`, the release command's settings with two PostgreSQL logins (047). */
  release: string | undefined;
  /** `worker.db.env`, the workers' settings beside PostgreSQL's pooler (050). */
  workers: string | undefined;
  /** What each database service holds, by its name. */
  readonly data = new Map<string, string>();
  /** The move's dump file. */
  dump: string | undefined;
  /** The services whose old copy was deleted (container and data folder). */
  readonly deleted: string[] = [];
  /** The `app.env` each rewrite of Grafana Alloy's masking file was made from. */
  readonly masks: (string | undefined)[] = [];
  /** The app's folder's compose.yaml runs OpsCrew's agent for the dashboard. */
  agent = false;
  /** The names of the last deploy's decrypted values (116), where there are any. */
  encryptedNames: string | undefined;
  /** The `app.env` each time OpsCrew's agent was created again, where it runs. */
  readonly agentEnvs: (string | undefined)[] = [];
  /** `opscrew maintenance on` closed the app here (107). */
  closed = false;
  /** Commands that match it fail. */
  fail: RegExp | undefined;

  constructor(readonly host: string) {}

  async run(command: string, options: RemoteRunOptions = {}): Promise<CommandResult> {
    // The read before any change, whether a benchmark is at work there: none is.
    if (command.includes("opscrew-host: benchmark-running")) return ok();
    this.calls.push(command);
    if (this.fail?.test(command)) return broken("something broke");
    if (command.includes(CLOSED_READ_PRESENT)) {
      return ok(this.closed ? `\n${CLOSED_READ_PRESENT}\n${JSON.stringify(CLOSED_MARKER)}\n` : "");
    }
    const match = (re: RegExp) => re.exec(command)?.[1] ?? undefined;
    if (command.includes("docker compose ps --status running --services")) {
      // The look that also asks Docker by the project's label gets each image too.
      const image = (name: string) =>
        command.includes("{{.Image}}") ? `|${this.images.get(name) ?? ""}` : "";
      return ok([...this.running].map((name) => `${name}${image(name)}\n`).join(""));
    }
    if (command === "cat /srv/apps/shop/app.env") {
      return this.env === undefined ? broken("No such file or directory") : ok(this.env);
    }
    if (command === READ_ENCRYPTED_NAMES) {
      return this.encryptedNames === undefined
        ? { exitCode: 44, stdout: "", stderr: "" }
        : ok(this.encryptedNames);
    }
    if (command.includes("cat > /srv/apps/shop/app.env.opscrew")) {
      this.env = options.input;
      return ok();
    }
    if (command === "cat /srv/apps/shop/release.db.env") {
      return this.release === undefined ? broken("No such file or directory") : ok(this.release);
    }
    if (command.includes("cat > /srv/apps/shop/release.db.env.opscrew")) {
      this.release = options.input;
      return ok();
    }
    if (command === "cat /srv/apps/shop/worker.db.env") {
      return this.workers === undefined ? broken("No such file or directory") : ok(this.workers);
    }
    if (command.includes("cat > /srv/apps/shop/worker.db.env.opscrew")) {
      this.workers = options.input;
      return ok();
    }
    if (command === "bash -s" && options.input?.includes("/srv/apps/shop/mask.re")) {
      this.masks.push(this.env);
      return ok();
    }
    // OpsCrew's agent created again where compose.yaml runs it (`agentReload`).
    if (command.includes("compose.yaml 2> /dev/null; then") && command.includes(AGENT_UP)) {
      if (this.agent) this.agentEnvs.push(this.env);
      return ok();
    }
    const stopped = match(/docker compose stop (.+)$/);
    if (stopped !== undefined) {
      for (const name of stopped.split(" ")) this.running.delete(name);
      return ok();
    }
    const started = match(/docker compose up -d (.+)$/);
    if (started !== undefined) {
      if (this.closed && command.includes(closedTest())) {
        return { exitCode: 79, stdout: "", stderr: "" };
      }
      for (const name of started.split(" ")) this.running.add(name);
      return ok();
    }
    // The load of a database with two logins (047): the app's objects restored as app_owner.
    const loaded = match(/exec -T (\S+) sh -c .*pg_restore -h \S+ -U app_owner /s);
    if (loaded !== undefined) {
      if (this.dump === undefined) return broken("pg_restore: error: could not open input file");
      this.data.set(loaded, this.dump);
      return ok();
    }
    const measured = match(/exec -T (?:-e '[^']*' )?(\S+) psql .*pg_database_size/);
    if (measured !== undefined) return ok(`${(this.data.get(measured) ?? "").length}\n`);
    const dumped = match(/exec -T (\S+) pg_dump/);
    if (dumped !== undefined) {
      this.dump = this.data.get(dumped);
      return ok();
    }
    if (command.includes("pg_restore --list")) {
      if (this.dump === undefined) return broken("pg_restore: error: could not open input file");
      return ok(`${sha256(this.dump)}  /srv/apps/shop/opscrew-move.dump\n`);
    }
    const emptied = match(/exec -T (\S+) psql .*DROP DATABASE/);
    if (emptied !== undefined) {
      this.data.set(emptied, "");
      return ok();
    }
    const restored = match(/exec -T (\S+) pg_restore -U app/);
    if (restored !== undefined) {
      this.data.set(restored, this.dump ?? "");
      return ok();
    }
    if (/^rm -f \S+opscrew-move\.dump$/.test(command)) {
      this.dump = undefined;
      return ok();
    }
    if (command.includes("wget")) {
      return this.running.has("app") ? ok() : broken("wget: can't connect to remote host");
    }
    // The old copy's deletion: each container named in its lookups, then its data folder.
    const removed = match(/ -rf \/d\/(\S+)$/);
    if (removed !== undefined && command.includes(`com.docker.compose.service=${removed}`)) {
      const containers = [...command.matchAll(/com\.docker\.compose\.service=([\w-]+)/g)];
      for (const [, name = ""] of containers) {
        this.running.delete(name);
        this.deleted.push(name);
      }
      this.data.delete(removed);
      return ok();
    }
    throw new Error(`Unexpected command on ${this.host}: ${command}`);
  }
}

/** What {@link moveWorld} sets up. */
export interface MoveWorldOptions {
  /** The moving service: Postgres `db` (copied) or Valkey `cache` (starts empty). */
  service?: "db" | "cache";
  step?: Move["step"];
  /** `data` is the user's own server, answering SSH on this port. */
  dataPort?: number;
  /** Grafana Cloud is on (Grafana Alloy masks the app's settings in its logs). */
  grafana?: boolean;
  /** Postgres `db` has the app's two logins (`logins: separate`, 047). */
  logins?: boolean;
  /** Postgres `db` has its two logins and PgBouncer beside it (`pooler: pgbouncer`, 050). */
  pooler?: boolean;
  /** `service` moves back from `data` to the app's server instead. */
  back?: boolean;
}

/**
 * A deployed `shop` on its Hetzner server (`app`) and the extra server `data`, on their private
 * network with the scheduled check on, while `service` moves from `app` to `data` at `step`:
 * - the app's server runs the app and the old copy (Postgres's holds rows), with the app's
 *   settings pointing at it, as provision stored them in `OPSCREW_APP_ENV`;
 * - `data` runs the new copy, empty, as the deploy started it (none at `started`);
 * - the generated passwords on this computer, both addresses in its server record;
 * - fakes for both servers' shells, `scp` (git is real), GitHub and the clock of the health wait.
 */
export async function moveWorld(o: MoveWorldOptions = {}) {
  const service = o.service ?? "db";
  const back = o.back === true;
  const [from, to] = back ? (["data", "app"] as const) : (["app", "data"] as const);
  const logins = o.logins === true || o.pooler === true;
  const own = o.dataPort !== undefined;
  const split = splitPlan({ data: own ? "own" : "cloud" });
  const base = {
    ...split,
    services: selfHostedServices({ postgres: true, redis: service === "cache" })
      .map((s) => {
        if (s.name !== service) return s;
        const { server: _placed, ...onApp } = s;
        return back ? onApp : { ...s, server: "data" };
      })
      .map((s) =>
        s.kind !== "postgres"
          ? s
          : o.pooler === true
            ? { ...s, options: { logins: "separate" as const, pooler: "pgbouncer" as const } }
            : o.logins === true
              ? { ...s, options: { logins: "separate" as const } }
              : s,
      ),
  };
  const facts: Record<string, NetworkHostFacts> = own
    ? { data: { udpPortsInUse: [], wireguardInterfaces: [] } }
    : {};
  const { network } = allocateNetwork(base, facts, testKeyMaker());
  const step = o.step ?? "started";
  const plan: DeployPlan = DeployPlanSchema.parse({
    // Checked once, with the move: on a move back, `data` holds only the old copy.
    ...base,
    network,
    observability: {
      check: { enabled: true },
      ...(o.grafana === true
        ? {
            grafanaCloud: {
              enabled: true,
              version: "1.21.3",
              metrics: { url: "https://prometheus.example.grafana.net/api/prom/push", user: "1" },
              logs: { url: "https://logs.example.grafana.net/loki/api/v1/push", user: "2" },
            },
          }
        : {}),
    },
    deployment: {
      lastApplyAt: "2026-10-12T08:00:00.000Z",
      firstDeployAt: "2026-10-12T09:00:00.000Z",
      placement: { db: from, ...(service === "cache" ? { cache: from } : {}) },
    },
    move: { service, from, to, step, copy: service === "db" ? "dump" : "empty" },
  });
  const project = await createProject(plan);

  const servers = { app: new FakeServer(APP_HOST), data: new FakeServer(DATA_HOST) };
  const byHost = new Map<string, FakeServer>([
    [APP_HOST, servers.app],
    [DATA_HOST, servers.data],
  ]);
  const scp = { fail: false };
  const git = new NodeCommandRunner();
  const runner = new ScriptedRunner(async (command, args, options) => {
    if (command !== "scp") return git.run(command, args, options);
    const [source, target] = args.slice(-2).map((arg) => byHost.get(/^deploy@([^:]+):/.exec(arg)?.[1] ?? ""));
    if (scp.fail || source === undefined || target === undefined) {
      return broken("scp: Connection closed");
    }
    target.dump = source.dump;
    return ok();
  });
  /** What the user answers to every approval, and types when a name is asked (default: it). */
  const answers: { approve: boolean; typed?: string; onAsk?: () => void } = { approve: true };
  const handler = new ScriptedApprovalHandler(() => {
    answers.onAsk?.();
    return answers.typed === undefined
      ? answers.approve
      : { approved: answers.approve, confirmation: answers.typed };
  });
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
    runner,
    approvalHandler: handler,
  });
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    ...(own
      ? { ownServers: { data: { host: DATA_HOST, port: o.dataPort, user: "admin", agent: true } } }
      : { servers: { data: { ipv4: DATA_HOST } } }),
  }));
  const passwords = {
    db: randomBytes(16).toString("hex"),
    cache: randomBytes(16).toString("hex"),
    owner: randomBytes(16).toString("hex"),
    runtime: randomBytes(16).toString("hex"),
  };
  const file = generatedValuesFile(deps);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      dbPassword: passwords.db,
      services: {
        cache: { password: passwords.cache },
        ...(logins
          ? { db: { "owner-password": passwords.owner, "runtime-password": passwords.runtime } }
          : {}),
      },
    }),
  );

  const dataAddress = plan.network?.members.find((m) => m.name === "data")?.address ?? "";
  const dbHost = (host: string) => (service === "db" ? host : "db");
  const appLogin = logins ? `app_runtime:${passwords.runtime}` : `app:${passwords.db}`;
  // Beside the pooler, the app reaches it: `db-pooler` on the app's server, else the same address.
  const appHost = (host: string) =>
    o.pooler === true ? `${host === "db" ? "db-pooler" : host}:6432` : `${host}:5432`;
  const settings = (host: string) =>
    `${[
      dotenvLine("DATABASE_URL", `postgresql://${appLogin}@${appHost(dbHost(host))}/app`),
      ...(service === "cache"
        ? [dotenvLine("REDIS_URL", `redis://:${passwords.cache}@${host}:6379`)]
        : []),
      dotenvLine("SESSION_SECRET", "kept-as-it-is"),
    ].join("\n")}\n`;
  // The service's host from the app's server: its Compose name there, else the private address.
  const [was, will] = back ? [dataAddress, service] : [service, dataAddress];
  const env = { before: settings(was), after: settings(will) };
  /** The release command's settings with two logins: the owner's address. */
  const releaseSettings = (host: string) =>
    `${dotenvLine("DATABASE_URL", `postgresql://app_owner:${passwords.owner}@${dbHost(host)}:5432/app`)}\n`;
  const release = { before: releaseSettings(was), after: releaseSettings(will) };
  /** The workers' settings beside the pooler: PostgreSQL itself with the runtime login. */
  const workerSettings = (host: string) =>
    `${dotenvLine("DATABASE_URL", `postgresql://app_runtime:${passwords.runtime}@${dbHost(host)}:5432/app`)}\n`;
  const workers = { before: workerSettings(was), after: workerSettings(will) };

  const [old, fresh] = [servers[from], servers[to]];
  servers.app.running.add("app");
  if (service === "cache") servers.app.running.add("db");
  old.running.add(service);
  (service === "db" ? old : servers.app).data.set("db", "rows of the shop");
  // The deploy writes app.env from the secret with a final newline of its own.
  servers.app.env = `${env.before}\n`;
  if (logins) servers.app.release = release.before;
  if (o.pooler === true) servers.app.workers = workers.before;
  if (step !== "started") fresh.running.add(service);
  fresh.data.set(service, "");

  const github = new FakeGitHub();
  github.secrets.set("OPSCREW_APP_ENV", env.before);
  if (logins) github.secrets.set("OPSCREW_RELEASE_DB_ENV", release.before);
  if (o.pooler === true) github.secrets.set("OPSCREW_WORKER_DB_ENV", workers.before);
  let clock = 0;
  const services: ProvisionServices = {
    github,
    remote: (host) => {
      const server = byHost.get(host);
      if (server === undefined) throw new Error(`No fake server at ${host}`);
      return server;
    },
    sleep: async () => undefined,
    now: () => {
      clock += 10_000;
      return clock;
    },
  };
  return {
    ...project,
    deps,
    plan,
    servers,
    scp,
    github,
    handler,
    answers,
    services,
    env,
    release,
    workers,
    passwords,
    dataAddress,
  };
}
