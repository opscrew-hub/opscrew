import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { CommandResult, RemoteRunOptions } from "@opscrew/contracts";
import { NodeCommandRunner } from "@opscrew/core";
import type { DeployPlan, PlanService } from "@opscrew/plan-schema";
import { copyServerAppEnv } from "../../shared";
import { generatedValuesFile } from "../../shared/app-secrets";
import { FakeGitHub } from "../../testing";
import { type FakeDatabaseServer, type ReplicaWorldOptions, replicaWorld } from "./world";

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });

/** What a promotion or a rebuild sees and changes on one server, beyond the copy's fake. */
export interface SwitchState {
  /** The database is a standby (`pg_is_in_recovery()`). */
  inRecovery: boolean;
  /** No command reaches the server (ssh exits 255). */
  unreachable: boolean;
  /** The database's container has its restart off (fenced). */
  restartOff: boolean;
  /** What holds the app there (`.snapshots/.held`), unless nothing does. */
  hold?: string;
  /** The autoscaler's lists on the app's server, as `app-control.read` prints them. */
  active: { copies?: string[]; workers?: Record<string, string[]> };
  /** The app's folder's env files, by name. */
  files: Map<string, string>;
  /**
   * The standby the primary's readings name, and its slot (the copy's fake names `standby` and
   * `opscrew_standby`).
   */
  peer?: { server: string; slot: string };
}

/**
 * `server` (named `name`) taught the commands of a promotion and a rebuild, each logged as
 * `<name>: <step>` in `log`: the promotion's hold and its end, the standby's readings, `fence`, `promote`, `proveWrite`,
 * `clearStandby`, the env files' reads and writes, the app's restart, the pooler's, the health
 * check and the agent's reload. Everything else goes to the copy's fake.
 */
export function teach(server: FakeDatabaseServer, name: string, log: string[]): SwitchState {
  const state: SwitchState = {
    inRecovery: false,
    unreachable: false,
    restartOff: false,
    active: {},
    files: new Map(),
  };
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
      input?.includes("the app's hold") ||
      input?.includes("app-control.read") ||
      command.includes("app-control.read") ||
      /docker update --restart=no|-mindepth 1 -delete|^cat \/srv|cat > \/srv|--force-recreate (app|db-pooler|mailer)|service=app --format|opscrew-agent/.test(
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
    if (input?.includes("the app's hold")) {
      if (input.includes("release the app's hold")) {
        const which = /in 'promotion ([^']+)'/.exec(input)?.[1] ?? "";
        if (state.hold?.startsWith(`promotion ${which}`)) state.hold = undefined;
        seen("release");
        return ok();
      }
      const line = /printf '%s\\n' '(promotion [^']+)'/.exec(input)?.[1] ?? "";
      if (state.hold?.startsWith(line.split(":")[0] ?? line)) return ok("ours\n");
      if (state.hold !== undefined) {
        return { exitCode: 76, stdout: `held ${state.hold}\n`, stderr: "" };
      }
      state.hold = line;
      seen("hold");
      return ok("new\n");
    }
    if (`${input ?? ""}${command}`.includes("app-control.read")) {
      const { copies, workers = {} } = state.active;
      return ok(
        [
          ...["===CONTAINERS===", "===MARKER===", "absent", "===LOCK===", "free"],
          ...["===HELD===", state.hold === undefined ? "none" : `held ${state.hold}`],
          ...["===ACTIVE_COPIES===", ...(copies === undefined ? ["absent"] : ["present", ...copies])],
          "===ACTIVE_WORKERS===",
          ...Object.entries(workers).map(([worker, on]) => `${worker} ${on.join(" ")}`),
          ...["===POOL_COPIES===", "===CONTROLLERS===", "===END===", ""],
        ].join("\n"),
      );
    }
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
    if (read !== undefined) {
      const text = state.files.get(read);
      return text === undefined ? { exitCode: 1, stdout: "", stderr: "No such file" } : ok(text);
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

/** The app's settings as the deploy writes them from `plan`, with one value of the user's. */
export function appEnvOf(plan: DeployPlan, services: Record<string, Record<string, string>>) {
  return copyServerAppEnv(
    plan,
    { values: { app: { SESSION_SECRET: "kept-as-it-is" }, build: {}, services } },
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
