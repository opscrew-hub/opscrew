import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { CommandResult, RemoteRunOptions } from "@opscrew/contracts";
import { NodeCommandRunner } from "@opscrew/core";
import {
  type DeployPlan,
  DeployPlanSchema,
  type PlanService,
  writeArtifact,
} from "@opscrew/plan-schema";
import { stringify } from "yaml";
import { copyServerAppEnv } from "../../shared";
import { generatedValuesFile } from "../../shared/app-secrets";
import { updateServerAddresses } from "../../shared/server-record";
import { FakeHold } from "../../shared/__fixtures__/app-hold";
import { FakeGitHub } from "../../testing";
import { FakeDatabaseServer, type ReplicaWorldOptions, replicaWorld } from "./world";

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });

/** What a promotion or a rebuild sees and changes on one server, beyond the copy's fake. */
export interface SwitchState {
  /** The database is a standby (`pg_is_in_recovery()`). */
  inRecovery: boolean;
  /** No command reaches the server (ssh exits 255). */
  unreachable: boolean;
  /** The database's container has its restart off (fenced). */
  restartOff: boolean;
  /** What holds the app there, and the autoscaler's lists on the app's server. */
  held: FakeHold;
  /** The app's folder's env files, by name. */
  files: Map<string, string>;
  /**
   * The standby the primary's readings name, and its slot (the copy's fake names `standby` and
   * `opscrew_standby`).
   */
  peer?: { server: string; slot: string };
  /** How the app's server ends bringing the copies on created servers along (100). */
  bring: CommandResult;
}

/**
 * `server` (named `name`) taught the commands of a promotion and a rebuild, each logged as
 * `<name>: <step>` in `log`: the promotion's hold and its end, the standby's readings, `fence`, `promote`, `proveWrite`,
 * `clearStandby`, the env files' reads and writes, the app's restart, the pooler's, the health
 * check, the agent's reload and what a promotion does for the copies on created servers (they are
 * brought along, or taken off the network). Everything else goes to the copy's fake.
 */
export function teach(server: FakeDatabaseServer, name: string, log: string[]): SwitchState {
  const state: SwitchState = {
    inRecovery: false,
    unreachable: false,
    restartOff: false,
    held: new FakeHold((step) => log.push(`${name}: ${step}`)),
    files: new Map(),
    bring: ok(),
  };
  state.held.services = () => server.running;
  const base = server.run.bind(server);
  server.run = async (command: string, options: RemoteRunOptions = {}) => {
    const input = options.input;
    const seen = (step: string) => log.push(`${name}: ${step}`);
    if (state.unreachable) {
      server.calls.push({ command, ...(input === undefined ? {} : { input }) });
      return { exitCode: 255, stdout: "", stderr: "ssh: connect to host: timed out" };
    }
    const own =
      input?.includes("pg_last_xact_replay_timestamp") ||
      input?.includes("pg_promote") ||
      input?.includes("txid_current") ||
      /the app's hold|app-control\.read/.test(`${input ?? ""}${command}`) ||
      /docker update --restart=no|RestartPolicy|-mindepth 1 -delete|^(if \[ -f \S+ \](?: && \[ ! -L \S+ \])?; then )?cat \/srv|cat > \/srv|--force-recreate (app|db-pooler|mailer)|service=app --format|opscrew-agent|created-copies\.sh|nsenter|sudo -n true/.test(
        command,
      );
    if (!own) {
      const result = await base(command, options);
      if (state.peer === undefined || !input?.includes("pg_stat_replication")) return result;
      // The readings of a primary whose standby is another server than the copy's fake names.
      return {
        ...result,
        stdout: result.stdout
          .replaceAll("opscrew_standby", state.peer.slot)
          .replace(/^standby\0/m, `${state.peer.server}\0`),
      };
    }
    server.calls.push({ command, ...(input === undefined ? {} : { input }) });
    if (server.fail?.test(command) || (input !== undefined && server.fail?.test(input))) {
      return { exitCode: 1, stdout: "", stderr: "something broke" };
    }
    const held = state.held.answer(command, input);
    if (held !== undefined) return held;
    if (input?.includes("pg_last_xact_replay_timestamp")) {
      return ok(`${state.inRecovery ? "t" : "f"}\0${1_791_720_000}\n==opscrew-replica:recovery\n`);
    }
    if (input?.includes("pg_promote")) {
      seen("promote");
      state.inRecovery = false;
      return ok();
    }
    if (input?.includes("txid_current")) {
      seen("proveWrite");
      return state.inRecovery ? { exitCode: 3, stdout: "", stderr: "read-only" } : ok("1\n");
    }
    if (command.includes("RestartPolicy")) return ok(state.restartOff ? "no\n" : "unless-stopped\n");
    if (command.includes("docker update --restart=no")) {
      seen("fence");
      state.restartOff = true;
      server.running.delete("db");
      server.running.delete("db-pooler");
      return ok();
    }
    if (command.includes("-mindepth 1 -delete")) {
      seen("clear");
      server.copied = false;
      server.partial = false;
      server.running.delete("db");
      return ok();
    }
    const read = /^cat \/srv\/apps\/shop\/(\S+)$/.exec(command)?.[1];
    const maybe =
      /^if \[ -f \S+ \](?: && \[ ! -L \S+ \])?; then cat \/srv\/apps\/shop\/(\S+); else exit (\d+); fi$/.exec(
        command,
      );
    if (read !== undefined || maybe !== null) {
      const text = state.files.get(read ?? maybe?.[1] ?? "");
      return text === undefined
        ? { exitCode: Number(maybe?.[2] ?? 1), stdout: "", stderr: "No such file" }
        : ok(text);
    }
    if (command.includes("created-copies.sh")) {
      seen("bring created copies");
      return state.bring;
    }
    if (command.includes("sudo -n true")) return ok("docker\n");
    if (command.includes("nsenter")) {
      seen("drop created servers");
      return ok();
    }
    const written = /cat > \/srv\/apps\/shop\/(\S+)\.opscrew/.exec(command)?.[1];
    if (written !== undefined) {
      seen(`write ${written}`);
      state.files.set(written, input ?? "");
      return ok();
    }
    const left = /--no-start --no-deps --force-recreate (.*)$/.exec(command)?.[1];
    if (left !== undefined) {
      seen(`recreate ${left}`);
      for (const each of left.split(" ")) server.running.delete(each);
      return ok();
    }
    const restarted = /--force-recreate ((?:app|mailer).*)$/.exec(command)?.[1];
    if (restarted !== undefined) {
      seen(`restart ${restarted}`);
      for (const each of restarted.split(" ")) server.running.add(each);
      return ok();
    }
    if (command.includes("--force-recreate db-pooler")) {
      seen("restart pooler");
      return ok();
    }
    if (command.includes("service=app --format")) {
      seen("health");
      return server.running.has("app") ? ok() : { exitCode: 1, stdout: "", stderr: "down" };
    }
    // OpsCrew's agent for the dashboard, created again where it runs: not here.
    return ok();
  };
  return state;
}

/** The app's settings as the deploy writes them from `plan`, with `values` and its own secret. */
export function appEnvOf(
  plan: DeployPlan,
  services: Record<string, Record<string, string>>,
  values: Record<string, string> = {},
) {
  return copyServerAppEnv(
    plan,
    { values: { app: { SESSION_SECRET: "kept-as-it-is", ...values }, build: {}, services } },
    "app",
  );
}

/**
 * {@link replicaWorld} with what a promotion and a rebuild reach: each server taught their
 * commands ({@link teach}, one log for all three), the standby `standby` copied and streaming
 * (recorded unless `record` says otherwise), the generated passwords on this computer, the app's
 * settings on its server naming `db` on `data`, git with the GitHub remote and a fake GitHub.
 */
export async function switchWorld(o: ReplicaWorldOptions = {}) {
  const w = await replicaWorld({ record: { server: "standby", major: 17 }, ...o });
  Object.assign(w.deps, { runner: new NodeCommandRunner() });
  const log: string[] = [];
  const state = {
    app: teach(w.servers.app, "app", log),
    data: teach(w.servers.data, "data", log),
    standby: teach(w.servers.standby, "standby", log),
  };
  w.servers.app.running.add("app");
  w.servers.data.ready = true;
  w.servers.data.slot = { active: true, walStatus: "reserved" };
  w.servers.data.seen = "streaming";
  w.servers.standby.copied = true;
  w.servers.standby.running.add("db");
  state.standby.inRecovery = true;
  const password = randomBytes(16).toString("hex");
  const secrets = { db: { password, "replicator-password": randomBytes(16).toString("hex") } };
  const file = generatedValuesFile(w.deps);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({ dbPassword: password, services: { db: secrets.db } }),
  );
  state.app.files.set("app.env", appEnvOf(w.plan, secrets));
  const github = new FakeGitHub();
  const setVariable = github.setRepoVariable.bind(github);
  github.setRepoVariable = async (...args: Parameters<typeof setVariable>) => {
    log.push("github: pause");
    return setVariable(...args);
  };
  // The deploys' branch holds the plan as it is on this computer now.
  Object.assign(github, { fileText: async () => stringify(w.plan) });
  const services = { ...w.services, github };
  const standbyAddress = w.plan.network?.members.find((m) => m.name === "standby")?.address ?? "";
  return { ...w, log, state, secrets, github, services, standbyAddress };
}

export type SwitchWorld = Awaited<ReturnType<typeof switchWorld>>;

/** The database `db` of `plan`. */
export function dbOf(plan: DeployPlan): PlanService {
  const service = plan.services.find((s) => s.name === "db");
  if (service === undefined) throw new Error("no db");
  return service;
}

/**
 * {@link switchWorld} with `db` on the app's server (the server `data` gone) and its standby on
 * `standby`; the app's server unreachable.
 */
export async function appPrimaryWorld(): Promise<SwitchWorld> {
  const w = await switchWorld();
  const { server: _data, ...db } = dbOf(w.plan);
  const network = w.plan.network;
  const onApp = DeployPlanSchema.parse({
    ...w.plan,
    servers: w.plan.servers?.filter((s) => s.name !== "data"),
    network: network && {
      ...network,
      members: network.members.filter((m) => m.name !== "data"),
    },
    services: w.plan.services.map((s) => (s.name === "db" ? db : s)),
    deployment: { ...w.plan.deployment, placement: {} },
  });
  await writeArtifact("plan", w.deps.paths.files.plan, onApp);
  w.state.app.unreachable = true;
  return { ...w, plan: onApp };
}

/** {@link switchWorld} with a copy of the web process on `web-2` and one of `mailer` on `w-2`, both scaled. */
export async function scaledWorld() {
  const w = await switchWorld();
  const { network, servers = [] } = w.plan;
  const target = servers[0]?.target;
  if (network === undefined || target === undefined) throw new Error("no network");
  const names = ["web-2", "w-2"];
  const hosts = ["192.0.2.71", "192.0.2.72"];
  const member = (name: string, at: number) => ({
    name,
    address: (network.range ?? "").replace(/\.0\/\d+$/, `.${200 + at}`),
    port: 51820,
    publicKey: `${"XY"[at]?.repeat(42)}A=`,
  });
  const share = { amount: 10, currency: "EUR" };
  const plan = DeployPlanSchema.parse({
    ...w.plan,
    app: { ...w.plan.app, servers: ["web-2"] },
    servers: [...servers, ...names.map((name) => ({ name, target }))],
    network: { ...network, members: [...network.members, ...names.map(member)] },
    processes: {
      ...w.plan.processes,
      workers: [
        {
          name: "mailer",
          command: "node worker.js",
          enabled: true,
          source: "user",
          servers: ["w-2"],
        },
      ],
    },
    scaling: {
      loadBalancer: { kind: "edge" },
      autoscale: {
        app: w.plan.app.name,
        environment: "prod",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 25 }],
        monthlyBudgetCap: share,
      },
      workerAutoscale: {
        monthlyBudgetCap: share,
        workers: [
          {
            worker: "mailer",
            copies: ["w-2"],
            minCopies: 0,
            maxCopies: 2,
            backlog: {
              command: "node queue.js",
              unit: "jobs",
              scaleOutAbove: 100,
              scaleInBelow: 5,
            },
            monthlyShare: share,
            allowScaleInRemoval: true,
          },
        ],
      },
    },
  });
  await writeArtifact("plan", w.deps.paths.files.plan, plan);
  await updateServerAddresses(w.deps.paths, (current) => ({
    ...current,
    servers: {
      ...current.servers,
      ...Object.fromEntries(names.map((name, i) => [name, { ipv4: hosts[i] ?? "" }])),
    },
  }));
  const copies = hosts.map((host) => new FakeDatabaseServer(host));
  const [web2, w2] = copies.map((server, i) => {
    const state = teach(server, names[i] ?? "", w.log);
    state.files.set("app.env", w.state.app.files.get("app.env") ?? "");
    return state;
  });
  if (web2 === undefined || w2 === undefined) throw new Error("no copies");
  const known = w.services.remote;
  if (known === undefined) throw new Error("no servers");
  const remote: typeof known = (host, ...rest) =>
    copies.find((server) => server.host === host) ?? known(host, ...rest);
  return { ...w, services: { ...w.services, remote }, web2, w2 };
}
