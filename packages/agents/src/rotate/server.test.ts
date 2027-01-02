// Feature 025 (T2506): rotating services' credentials on servers (US1, FR-2501–2505, FR-2512).
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { exists, OpsCrewError } from "@opscrew/core";
import { fakeSecret, sopsDotenv, sopsValue } from "@opscrew/core/testing";
import {
  CREATED_ENV_SECRETS,
  DEPLOY_PAUSED_VARIABLE,
  PIPELINES,
  RELEASE_DB_ENV,
  releaseBusyScript,
  runtimeDir,
  serviceSecrets,
  serviceSpec,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  DeployPlanSchema,
  type PlanService,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { allocateNetwork } from "../network";
import { inEnvironment } from "../promote/__fixtures__/world";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { copyEnvSecrets, serviceEnvFiles } from "../provision/secrets";
import type { GitHubApi } from "../provision/types";
import { copyPath } from "../secrets/files";
import { updateServerAddresses } from "../shared";
import { FakeHold } from "../shared/__fixtures__/app-hold";
import { appEnvText, assembleAppEnv } from "../shared/app-env";
import { generatedValuesFile, recordGeneratedEntries } from "../shared/app-secrets";
import { writePoolRecord } from "../shared/pool-record";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import { readSecretDates } from "../shared/secret-dates";
import {
  DATA_IPV4,
  everythingShown,
  gitRemote,
  splitStagingPlan,
  stagingPlan,
} from "../snapshot/__fixtures__/world";
import {
  createTestPhaseDeps,
  FakeSecretStore,
  ScriptedApprovalHandler,
  ScriptedRunner,
  SERVER_IPV4,
  type TestPhaseDeps,
  testKeyMaker,
  testKeyPair,
  withServerSecrets,
} from "../testing";
import { poolRecordFor } from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import { readAppValues, writeAppValues } from "../values/record";
import { FakePipelines } from "./__fixtures__/pipelines";
import { rotatesNativeRcon } from "./app-site";
import { rotateGrant } from "./network-grant";
import { rotationContext, serviceSteps } from "./plan";
import { credentialsRecordFile, recordRotation } from "./record";
import {
  type RotateServicesOptions,
  rotateDeviceLogin,
  rotateOnServer,
  rotateServices,
} from "./server";
import { type PendingRotation, pendingRotationFile } from "./values-pending";

const NOW = new Date("2026-11-08T10:00:00.000Z");
const RUN_URL = "https://github.com/acme/shop/actions/runs/7";

/** A value made at run time, as OpsCrew makes one: 32 random bytes as hex. */
const hex = () => randomBytes(32).toString("hex");

/** The wrapper `server.ts` puts around each command: the app's folder, then the deploy user. */
const WRAPPED =
  /^cd '[^']*' \|\| exit 3; if \[ "\$\(id -u\)" = 0 \]; then runuser -u deploy -- sh -c ('(?:[^']|'\\'')*'); else sh -c \1; fi$/s;

/** `'…'` as `shellQuote` writes it, unquoted. */
const unquote = (quoted: string) => quoted.slice(1, -1).replaceAll("'\\''", "'");

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });

/** How a rotation asks the app's server for its created copies: it holds the app meanwhile. */
const BRING =
  "if [ ! -f /usr/local/lib/opscrew/created-copies.sh ]; then exit 0; fi; OPSCREW_CREATED_HELD=1 sh /usr/local/lib/opscrew/created-copies.sh shop-staging bring-all 900 out-first";

/** One run of `rotate.sh` a fake server got. */
interface ScriptRun {
  action: string;
  hash: string;
  /** Its stdin: the env files in base64, then the values. */
  input: string;
  /** The script it ran. */
  script: string;
}

/**
 * A server that runs the app's services, answering the reads of a rotation and playing
 * `rotate.sh`: each run needs its one-time approval of exactly its action and hash; `fail` makes
 * the next run of an action fail (with what the script says); a finished rotation can't be undone.
 */
class FakeServer {
  /** Each command as it ran there, unwrapped. */
  readonly commands: string[] = [];
  readonly runs: ScriptRun[] = [];
  /** The start command of each running service, as Docker holds it. */
  readonly starts = new Map<string, { entrypoint: unknown; cmd: unknown }>();
  /** The app's settings, on the app's server. */
  appEnv: string | undefined;
  /** Deployed encrypted variable names file (`.encrypted-env-names`) on the app's server (116, M1). */
  encryptedNames: string | undefined;
  /** On the app's server, the settings of the copies on created servers, by file name (100). */
  readonly createdEnv = new Map<string, string>();
  /** The same settings elsewhere in the app's folder: what a rotation kept, the last upload (path). */
  readonly otherCreatedEnv = new Map<string, string>();
  /** What the program that brings those copies to them says. */
  brings: CommandResult | Error = ok("The copy on web-9 runs this release now.\n");
  /** The next run of an action fails this way. */
  readonly fail = new Map<string, { exitCode: number; stderr: string; drops?: true }>();
  /** What the read-only look at what a rotation needs there finds: nothing missing by default. */
  needs: CommandResult = ok();
  private script = "";
  private approval: string | undefined;
  /** The rotation's state on this server. */
  state: "none" | "begun" | "dropping" | "finished" = "none";
  /** The app's hold there, which `rotate.sh` takes, goes on under and ends too. */
  readonly hold: FakeHold;
  /** It doesn't answer over SSH when asked for the hold. */
  silent = false;
  /** A benchmark has the app's start lock. */
  benchmark = false;

  constructor(
    readonly name: string,
    private readonly log: string[],
  ) {
    this.hold = new FakeHold((step) => log.push(`${name} ${step}`));
    this.hold.refusesNew = (script) => {
      const test = /if (.*); then echo refused/.exec(script)?.[1] ?? "";
      const forward = this.state === "dropping" || this.state === "finished";
      if (test.startsWith("grep -qsx")) return forward;
      const began = this.state === "begun" || this.state === "dropping";
      return test !== "" && began && !(test.includes("&& ! grep -qsx") && forward);
    };
  }

  remote = (host: string): RemoteExec => ({
    host,
    run: async (wrapped, options) => this.handle(wrapped, options?.input ?? ""),
  });

  private handle(wrapped: string, input: string): CommandResult {
    const match = WRAPPED.exec(wrapped);
    if (match?.[1] === undefined) throw new Error(`unexpected command: ${wrapped}`);
    const command = unquote(match[1]);
    this.commands.push(command);
    if (command.includes("benchmark-running")) return ok("running 0123456789ab\n");
    if (command === "sh -s") {
      if (this.benchmark) return { exitCode: 75, stdout: "", stderr: "" };
      if (this.silent) return { exitCode: 255, stdout: "", stderr: "timed out" };
      const answer = this.hold.answer(command, input);
      if (answer !== undefined) return answer;
      if (input.includes("read how far the rotation got")) {
        return ok(this.state === "dropping" || this.state === "finished" ? "forward\n" : "");
      }
    }
    const starts = /^for s in ([^;\n]*); do/.exec(command);
    if (starts?.[1] !== undefined) {
      const lines = starts[1].split(" ").flatMap((service) => {
        const start = this.starts.get(service);
        if (start === undefined) return [];
        return [
          `entrypoint ${service} ${JSON.stringify(start.entrypoint)}`,
          `cmd ${service} ${JSON.stringify(start.cmd)}`,
        ];
      });
      return ok(`${lines.join("\n")}\n`);
    }
    const sets = /^for d in ([^;]+); do if \[ -f "\$d\/image" \]; then cat "\$d\/app\.env"/.exec(
      command,
    );
    if (sets?.[1] !== undefined) {
      return ok(this.firstCreated(sets[1].split(" ").map((dir) => `${dir}/app.env`)));
    }
    const several =
      /^for f in ([^;]+); do if \[ -f "\$f" \]; then cat "\$f"; exit 0; fi; done; exit 4$/.exec(
        command,
      );
    if (several?.[1] !== undefined) {
      const text = this.firstCreated(several[1].split(" "));
      return text === undefined ? { exitCode: 4, stdout: "", stderr: "" } : ok(text);
    }
    const created = /cat \.controllers\/created\/(\S+)$/.exec(command)?.[1];
    if (created !== undefined) {
      const text = this.createdEnv.get(created);
      return text === undefined ? { exitCode: 4, stdout: "", stderr: "" } : ok(text);
    }
    if (command === BRING) {
      this.log.push(`${this.name} brings the created copies`);
      if (this.brings instanceof Error) throw this.brings;
      return this.brings;
    }
    if (command.startsWith("# OpsCrew: what a rotation needs here")) return this.needs;
    if (command.includes(".encrypted-env-names")) {
      return this.encryptedNames === undefined
        ? { exitCode: 44, stdout: "", stderr: "" }
        : ok(this.encryptedNames);
    }
    if (command.includes("cat app.env")) {
      return this.appEnv === undefined ? { exitCode: 4, stdout: "", stderr: "" } : ok(this.appEnv);
    }
    if (command.includes("cat > .rotate/rotate.sh")) {
      this.script = input;
      this.approval = /printf '%s\\n' '([^']*)'/.exec(command)?.[1];
      return ok();
    }
    if (command === "rm -f .rotate/approval") {
      this.approval = undefined;
      return ok();
    }
    const run = /^sh \.rotate\/rotate\.sh (.+)$/.exec(command);
    if (run?.[1] !== undefined) return this.rotate(run[1].split(" "), input);
    throw new Error(`unexpected command: ${command}`);
  }

  /** The first of `paths` that is there. */
  private firstCreated(paths: readonly string[]): string | undefined {
    return paths
      .map((path) =>
        path.startsWith(".controllers/created/")
          ? this.createdEnv.get(path.slice(".controllers/created/".length))
          : this.otherCreatedEnv.get(path),
      )
      .find((text) => text !== undefined);
  }

  private rotate(args: string[], input: string): CommandResult {
    const [first = "", second] = args;
    const action = second === undefined ? "rotate" : first === "--undo" ? "undo" : first;
    const hash = second ?? first;
    const [approved, choice] = (this.approval ?? "").split(" ");
    this.approval = undefined;
    this.runs.push({ action, hash, input, script: this.script });
    this.log.push(`${this.name} ${action}`);
    if (approved !== hash || choice !== action) {
      return { exitCode: 1, stdout: "", stderr: "The one-time approval is for another rotation." };
    }
    const mine = `rotation ${hash}`;
    if (this.hold.line !== undefined && this.hold.line !== mine) {
      return { exitCode: 1, stdout: "", stderr: "Something else holds the app." };
    }
    const failure = this.fail.get(action);
    if (failure !== undefined) {
      this.fail.delete(action);
      if (action !== "undo") {
        this.state = failure.drops === true ? "dropping" : "begun";
        this.hold.line = mine;
      }
      return { exitCode: failure.exitCode, stdout: "", stderr: failure.stderr };
    }
    if (action === "undo") {
      if (this.state === "finished" || this.state === "dropping") {
        return {
          exitCode: 1,
          stdout: "",
          stderr:
            "This rotation finished, and its old values no longer work, so it can't be undone; nothing was changed.",
        };
      }
      this.state = "none";
      this.hold.line = undefined;
      if (this.previousAppEnv !== undefined) this.appEnv = this.previousAppEnv;
      return ok();
    }
    // The app's server writes the app's settings from the first line of its input, as the real
    // script's step 4 does, keeping the old ones until the end.
    if (this.name === APP_SERVER && this.state !== "finished") {
      this.previousAppEnv = this.appEnv;
      this.appEnv = Buffer.from(input.split("\n")[0] ?? "", "base64").toString("utf8");
    }
    this.state = action === "begin" && this.state !== "finished" ? "begun" : "finished";
    this.hold.line = this.state === "finished" ? undefined : mine;
    return ok();
  }

  private previousAppEnv: string | undefined;
}

/** GitHub's deploy pause, deploy runs and secrets. */
class FakeGitHub {
  /** By `<environment>/<name>` (`/<name>` for a repository secret). */
  readonly secrets = new Map<string, string>();
  variable: string | undefined;
  readonly runs: { status: string; htmlUrl: string }[] = [];
  /** The next set of this secret fails. */
  failSecret: string | undefined;

  constructor(private readonly log: string[]) {}

  async getRepoVariable(_owner: string, _repo: string, name: string) {
    return name === DEPLOY_PAUSED_VARIABLE ? this.variable : undefined;
  }
  async setRepoVariable(_owner: string, _repo: string, _name: string, value: string) {
    this.variable = value;
    this.log.push("github pause");
  }
  async deleteRepoVariable() {
    this.variable = undefined;
    this.log.push("github resume");
  }
  async listWorkflowRuns() {
    return this.runs.map((run, i) => ({
      id: i + 1,
      status: run.status,
      conclusion: null,
      htmlUrl: run.htmlUrl,
      headSha: "0".repeat(40),
      createdAt: "2026-11-08T09:00:00Z",
    }));
  }
  async setActionsSecret(_owner: string, _repo: string, name: string, value: string) {
    this.put("", name, value);
  }
  /** When GitHub last got a repository secret, by its name. */
  readonly dates = new Map<string, string>();
  async actionsSecretUpdatedAt(_owner: string, _repo: string, name: string) {
    return this.dates.get(name);
  }
  async setEnvironmentSecret(
    _owner: string,
    _repo: string,
    environment: string,
    name: string,
    value: string,
  ) {
    this.put(environment, name, value);
  }
  private put(environment: string, name: string, value: string) {
    if (this.failSecret === name) {
      this.failSecret = undefined;
      throw new OpsCrewError("PROVIDER_ERROR", "GitHub answered 502.");
    }
    this.secrets.set(`${environment}/${name}`, value);
    this.log.push(`github secret ${name}`);
  }
}

/** The generated values OpsCrew keeps for an environment (the part a rotation reads). */
interface Generated {
  dbPassword?: string;
  env: Record<string, string>;
  services: Record<string, Record<string, string>>;
}

/** What a rotation's test works with. */
interface World {
  deps: TestPhaseDeps;
  plan: DeployPlan;
  handler: ScriptedApprovalHandler;
  servers: { app: FakeServer; data: FakeServer };
  github: FakeGitHub;
  /** Everything the servers and GitHub did, in order. */
  log: string[];
  /** The values before the rotation. */
  old: Generated;
  /** The user's own value in the app's settings. */
  dotenv: string;
  run: (
    names: readonly string[],
    o?: Partial<RotateServicesOptions>,
  ) => ReturnType<typeof rotateServices>;
}

/** The start command the catalog gives `service`, as Docker holds it once the deploy started it. */
function startOf(plan: DeployPlan, service: PlanService) {
  const spec = serviceSpec(service.kind);
  const ctx = rotationContext(plan, service);
  return {
    entrypoint: spec.entrypoint?.(ctx) ?? ["docker-entrypoint.sh"],
    cmd: spec.command?.(ctx) ?? [service.kind],
  };
}

/** The app's settings with `values`, as provision renders them and the deploy writes them. */
async function appEnvWith(plan: DeployPlan, values: Generated, dotenv: string): Promise<string> {
  return (await assembleAppEnv({ plan, previous: values, dotenvText: dotenv })).appEnv;
}

/**
 * `plan`'s environment, deployed: its servers (the app's, and `data`) running each
 * service on the catalog's start command, the app's settings with the values this computer keeps,
 * and GitHub. Approvals answer `answer` (all approved by default).
 */
async function world(
  plan: DeployPlan,
  answer?: ConstructorParameters<typeof ScriptedApprovalHandler>[0],
): Promise<World> {
  const handler = new ScriptedApprovalHandler(answer ?? (() => true));
  const deps = await createTestPhaseDeps({
    ...(plan.environment === undefined ? {} : { environment: plan.environment.name }),
    approvalHandler: handler,
    runner: gitRemote(),
    clock: { now: () => NOW },
  });
  await writeArtifact("plan", deps.paths.files.plan, plan);
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    deployment: { ipv4: SERVER_IPV4 },
    servers: { data: { ipv4: DATA_IPV4 } },
  }));
  const old: Generated = { env: { SESSION_SECRET: hex() }, services: {} };
  for (const service of plan.services) {
    // Postgres's password is kept apart (`dbPassword`); its two logins' (047) with the others.
    const kept = serviceSecrets(service).filter(
      (secret) => !(service.kind === "postgres" && secret.name === "password"),
    );
    if (service.kind === "postgres") old.dbPassword = hex();
    if (kept.length > 0) {
      old.services[service.name] = Object.fromEntries(kept.map((secret) => [secret.name, hex()]));
    }
  }
  await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
  await writeFile(generatedValuesFile(deps), `${JSON.stringify(old)}\n`);
  const log: string[] = [];
  const servers = { app: new FakeServer("app", log), data: new FakeServer("data", log) };
  for (const service of plan.services) {
    servers[(service.server ?? APP_SERVER) as "app" | "data"].starts.set(
      service.name,
      startOf(plan, service),
    );
  }
  const dotenv = `STRIPE_SECRET_KEY=${hex()}\n`;
  servers.app.appEnv = await appEnvWith(plan, old, dotenv);
  const github = new FakeGitHub(log);
  const byHost: Record<string, FakeServer> = {
    [SERVER_IPV4]: servers.app,
    [DATA_IPV4]: servers.data,
  };
  return {
    deps,
    plan,
    handler,
    servers,
    github,
    log,
    old,
    dotenv,
    run: (names, o = {}) =>
      rotateServices(deps, plan, names, {
        github: { api: github as unknown as GitHubApi, owner: "acme", repo: "shop" },
        remote: (host) => {
          const server = byHost[host];
          if (server === undefined) throw new Error(`no fake server at ${host}`);
          return server.remote(host);
        },
        sleep: async () => {},
        now: () => 0,
        ...o,
      }),
  };
}

/** The generated values on this computer now. */
async function generated(
  w: World,
): Promise<Generated & { history?: unknown; generations?: unknown }> {
  return JSON.parse(await readFile(generatedValuesFile(w.deps), "utf8"));
}

/** The environment's unfinished rotation on this computer, if any. */
async function pending(w: World): Promise<PendingRotation | undefined> {
  const text = await readFile(pendingRotationFile(w.deps), "utf8").catch(() => undefined);
  return text === undefined ? undefined : JSON.parse(text);
}

/** Every old and new value of the pending rotation. */
async function pendingValues(w: World): Promise<string[]> {
  return Object.values((await pending(w))?.services ?? {}).flatMap((secrets) =>
    Object.values(secrets).flatMap((pair) => [pair.old, pair.new]),
  );
}

/** A run's stdin read back: the env files by name (`files`, in order), then the values' lines. */
function readInput(run: ScriptRun, files: readonly string[]) {
  const lines = run.input.replace(/\n$/, "").split("\n");
  return {
    files: Object.fromEntries(
      files.map((file, i) => [file, Buffer.from(lines[i] ?? "", "base64").toString("utf8")]),
    ),
    values: lines.slice(files.length),
  };
}

/** Nothing any output, audit entry, approval, error or server command holds any of `values`. */
function expectNoValue(w: World, values: readonly string[], error?: unknown): void {
  const said = [
    everythingShown(w, error),
    ...Object.values(w.servers).flatMap((server) => server.commands),
    ...Object.values(w.servers).flatMap((server) => server.runs.map((run) => run.script)),
  ].join("\n");
  for (const value of values) expect(said).not.toContain(value);
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

/** The secret `name` of staging as GitHub holds it now (a repository secret). */
const secret = (w: World, name: string) => w.github.secrets.get(`/OPSCREW_STAGING_${name}`);

describe("rotateServices on one server", () => {
  it("keeps OpsCrew's record of the app's values with the settings it stores (048)", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    await writeAppValues(
      w.deps,
      { app: { env: [] } },
      { app: { STALE: "x" }, build: { VITE_A: "a" } },
    );
    await w.run(["db"]);
    const record = await readAppValues(w.deps);
    expect(appEnvText(record?.app ?? {})).toBe(secret(w, "APP_ENV"));
    expect(record?.build).toEqual({ VITE_A: "a" });
  });

  it("rotates the database: the plan approved by its hash, GitHub's secrets and rotate.sh with the new values, then the record", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    const result = await w.run(["db"]);

    const fresh = await (async () => {
      const values = await generated(w);
      return { ...w.old, dbPassword: values.dbPassword as string };
    })();
    expect(fresh.dbPassword).toMatch(/^[0-9a-f]{64}$/);
    expect(fresh.dbPassword).not.toBe(w.old.dbPassword);
    // GitHub holds the app's settings and the database's env file with the new password, as
    // provision renders them; the deploys were paused around it.
    const appEnv = await appEnvWith(w.plan, fresh, w.dotenv);
    expect(secret(w, "APP_ENV")).toBe(appEnv);
    const dbEnv = serviceEnvFiles(w.plan, {
      values: { app: {}, build: {}, services: { db: { password: fresh.dbPassword } } },
    }).db;
    expect(secret(w, "SERVICE_DB_ENV")).toBe(dbEnv);
    expect(w.log).toEqual([
      "github pause",
      "app hold",
      "github secret OPSCREW_STAGING_APP_ENV",
      "github secret OPSCREW_STAGING_SERVICE_DB_ENV",
      "app rotate",
      "github resume",
    ]);
    expect(w.github.variable).toBeUndefined();
    // rotate.sh got the same files and the old and new values on stdin, never on a command line.
    const [run] = w.servers.app.runs;
    expect(run?.hash).toBe(result.hash);
    const input = readInput(run as ScriptRun, ["app.env", "db.env"]);
    expect(input.files).toEqual({ "app.env": appEnv, "db.env": dbEnv });
    expect(input.values).toEqual([w.old.dbPassword, fresh.dbPassword]);
    expect(run?.script).toContain("rotate.sh");

    // The approval: remote-exec, by the hash, naming the swap's window and each step.
    const requests = w.handler.requests.filter((r) => r.kind === "remote-exec");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.planHash).toBe(result.hash);
    expect(requests[0]?.details).toContain("db (PostgreSQL), its password: a short swap");
    expect(requests[0]?.details).toContain(
      "OPSCREW_STAGING_APP_ENV and OPSCREW_STAGING_SERVICE_DB_ENV",
    );
    expect(requests[0]?.details).toContain(`Rotation hash: ${result.hash}`);

    // The record, the values kept and the old one by its generation.
    const record = await readArtifact("credentials", credentialsRecordFile(w.deps.paths));
    expect(record.environments.staging?.db).toEqual({
      rotatedAt: NOW.toISOString(),
      generation: 2,
    });
    const after = await generated(w);
    expect(await pending(w)).toBeUndefined();
    expect(after.history).toEqual({ db: { "1": { password: w.old.dbPassword } } });
    expect(after.generations).toEqual({ db: 2 });
    expect(after.env).toEqual(w.old.env);
    expect(result.copy.changed).toBe(false);
    expectNoValue(w, [w.old.dbPassword as string, fresh.dbPassword]);
  });

  describe("with the deploy secrets on the app's own server (122)", () => {
    async function onServer(
      answer?: Parameters<typeof world>[1],
      plan = withServerSecrets(stagingPlan([{ kind: "postgres", name: "db" }])),
    ) {
      const w = await world(plan, answer);
      const dbEnv = serviceEnvFiles(w.plan, {
        values: { app: {}, build: {}, services: { db: { password: w.old.dbPassword as string } } },
      }).db as string;
      const appEnv = w.servers.app.appEnv as string;
      const store = new FakeSecretStore(
        { OPSCREW_APP_ENV: appEnv, OPSCREW_SERVICE_DB_ENV: dbEnv },
        w.servers.app.remote(SERVER_IPV4),
      );
      await store.reach(w.deps);
      store.onApply = () => w.log.push("store");
      const run = (o: { undo?: boolean } = {}) =>
        w.run(["db"], { remote: store.remote, host: store.services.host, ...o });
      return { w, store, run, appEnv, dbEnv };
    }

    it("writes the new values there before rotate.sh, and none at the Git host", async () => {
      const { w, store, run } = await onServer();
      await run();
      const fresh = (await generated(w)).dbPassword as string;
      expect(fresh).not.toBe(w.old.dbPassword);
      expect(w.log).toEqual(["github pause", "app hold", "store", "app rotate", "github resume"]);
      expect(w.github.secrets.size).toBe(0);
      expect(store.secrets?.OPSCREW_APP_ENV).toBe(
        await appEnvWith(w.plan, { ...w.old, dbPassword: fresh }, w.dotenv),
      );
      expect(store.secrets?.OPSCREW_SERVICE_DB_ENV).toContain(fresh);
      expectNoValue(w, [w.old.dbPassword as string, fresh]);
      expect(JSON.stringify(store.applied.map(({ plan }) => plan))).not.toContain(fresh);
    });

    it("holds the app and asks no Git host where the user releases it (123)", async () => {
      const postgres = withServerSecrets(stagingPlan([{ kind: "postgres", name: "db" }]));
      const released = DeployPlanSchema.parse({
        ...postgres,
        environment: { ...postgres.environment, runner: "none" },
      });
      const { w, store } = await onServer(undefined, released);
      // A release that started after the first look is waited for, under the hold.
      let busy = 2;
      const remote = (): RemoteExec => {
        const shell = store.remote();
        return {
          ...shell,
          run: async (command, options) => {
            // The rotation's own shell wraps it: it goes to the app's folder, as the deploy user.
            if (!command.includes(releaseBusyScript(w.plan))) return shell.run(command, options);
            w.log.push("look");
            const runs = w.log.includes("app hold") && busy-- > 0;
            return ok(`release=${runs ? "c".repeat(40) : "none"}\n`);
          },
        };
      };
      await rotateServices(w.deps, w.plan, ["db"], {
        remote,
        host: store.services.host,
        sleep: async () => {},
        now: () => 0,
      });
      const fresh = (await generated(w)).dbPassword as string;
      expect(fresh).not.toBe(w.old.dbPassword);
      expect(w.log.filter((line) => line !== "look")).toEqual(["app hold", "store", "app rotate"]);
      const held = w.log.indexOf("app hold");
      expect(w.log.slice(held + 1, w.log.indexOf("store"))).toEqual(["look", "look", "look"]);
      expect(store.secrets?.OPSCREW_APP_ENV).toContain(fresh);
      const [request] = w.handler.requests;
      expect(w.handler.requests).toHaveLength(1);
      expect(request?.details).toContain("a release that starts meanwhile stops there");
      expect(everythingShown(w)).not.toMatch(/GitHub|workflow|push/);
      expectNoValue(w, [w.old.dbPassword as string, fresh]);
    });

    it("puts the old values back there with --undo after the server failed", async () => {
      const { w, store, run, appEnv, dbEnv } = await onServer();
      w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "the database didn't answer" });
      await failure(run());
      expect(store.secrets?.OPSCREW_APP_ENV).not.toBe(appEnv);
      await run({ undo: true });
      expect(store.secrets).toEqual({ OPSCREW_APP_ENV: appEnv, OPSCREW_SERVICE_DB_ENV: dbEnv });
      expect(w.github.secrets.size).toBe(0);
      expect(w.github.variable).toBeUndefined();
    });

    it("changes nothing while the deploy branch reads GitHub's copies, whatever the old mark says", async () => {
      const { w, store, run } = await onServer();
      const { workflowPath } = w.plan.cicd;
      await writeFile(
        w.deps.paths.files.deploySecrets,
        JSON.stringify({ repo: "acme/shop", names: ["OPSCREW_STAGING_APP_ENV"] }),
      );
      const branch = { pipeline: "secrets.OPSCREW_STAGING_APP_ENV" };
      const git = new ScriptedRunner((_command, args) => {
        const stdout = args.includes("rev-parse")
          ? "c".repeat(40)
          : args.at(-1)?.endsWith(`:${workflowPath}`)
            ? branch.pipeline
            : "";
        return ok(args.includes("get-url") ? "https://github.com/acme/shop.git\n" : stdout);
      });
      w.deps.runner = git;
      expect(store.used).toBe(store.version);
      const error = await failure(run());
      expect(error.message).toContain("still reads the Git host's");
      expect(w.log).toEqual([]);
      expect(store.applied).toEqual([]);
      expect((await generated(w)).dbPassword).toBe(w.old.dbPassword);

      branch.pipeline = "cd .deploy-secrets";
      await run();
      expect(w.log).toContain("app rotate");
      expect((await generated(w)).dbPassword).not.toBe(w.old.dbPassword);
    });

    it("changes nothing when its write is refused", async () => {
      const { w, store, run } = await onServer(
        (request) => !request.title.includes("deploy secrets on its own server"),
      );
      expect((await failure(run())).code).toBe("APPROVAL_REFUSED");
      expect(w.log).toEqual([]);
      expect(store.applied).toEqual([]);
      expect((await generated(w)).dbPassword).toBe(w.old.dbPassword);
    });
  });

  it("keeps the earlier generation of each rotation and makes new values every time", async () => {
    const w = await world(
      stagingPlan([
        { kind: "postgres", name: "db" },
        { kind: "valkey", name: "cache" },
      ]),
    );
    const first = await w.run(["cache"]);
    const one = ((await generated(w)).services.cache as Record<string, string>).password;
    w.servers.app.state = "none";
    const second = await w.run(["cache"]);
    expect(second.hash).not.toBe(first.hash);
    const values = await generated(w);
    expect(values.history).toEqual({
      cache: { "1": { password: w.old.services.cache?.password }, "2": { password: one } },
    });
    expect(values.generations).toEqual({ cache: 3 });
    // Each run's rotate.sh records the generation the record gives the service next (T2514).
    const scripts = w.servers.app.runs.map((run) => run.script);
    expect(scripts[0]).toContain("rot_generation cache 2");
    expect(scripts.at(-1)).toContain("rot_generation cache 3");
    const approval = w.handler.requests.find((r) => r.kind === "remote-exec");
    expect(approval?.details).toContain("cache (Valkey), its password: seamless");
  });

  it("changes only this computer's values of a service that is off", async () => {
    const plan = stagingPlan([
      { kind: "postgres", name: "db" },
      { kind: "valkey", name: "cache" },
    ]);
    const off = {
      ...plan,
      services: plan.services.map((s) => (s.name === "cache" ? { ...s, enabled: false } : s)),
    };
    const w = await world(off);
    await w.run(["cache"]);
    expect(w.log).toEqual([]);
    expect(w.servers.app.commands).toEqual([]);
    const values = await generated(w);
    expect(values.services.cache?.password).not.toBe(w.old.services.cache?.password);
    expect(w.handler.requests[0]?.details).toContain("cache (Valkey) is off");
  });
});

describe("rotateServices with PostgreSQL's two logins (047)", () => {
  it("rotates the owner's and the runtime's passwords as swaps with no restart, and the release's env file with them", async () => {
    const base = stagingPlan([{ kind: "postgres", name: "db" }]);
    const plan = stagingPlan([{ kind: "postgres", name: "db" }], {
      fields: {
        services: base.services.map((s) => ({ ...s, options: { logins: "separate" } })),
      },
    });
    const w = await world(plan);
    await w.run(["db"]);

    const kept = (await generated(w)).services.db ?? {};
    const owner = kept["owner-password"] as string;
    const runtime = kept["runtime-password"] as string;
    const old = w.old.services.db ?? {};
    expect(owner).not.toBe(old["owner-password"]);
    expect(runtime).not.toBe(old["runtime-password"]);
    const [request] = w.handler.requests.filter((r) => r.kind === "remote-exec");
    for (const secret of ["owner-password", "runtime-password"]) {
      expect(request?.details).toContain(`db (PostgreSQL), its ${secret}: a short swap`);
    }
    expect(request?.details).not.toContain("restarts");
    // GitHub's and rotate.sh's release.db.env name the owner with the new password.
    const release = `DATABASE_URL=postgresql://app_owner:${owner}@db:5432/app\n`;
    expect(secret(w, "RELEASE_DB_ENV")).toBe(release);
    const [run] = w.servers.app.runs;
    const input = readInput(run as ScriptRun, ["app.env", RELEASE_DB_ENV.file, "db.env"]);
    expect(input.files[RELEASE_DB_ENV.file]).toBe(release);
    expect(input.files["app.env"]).toContain(`app_runtime:${runtime}@db:5432/app`);
    expectNoValue(w, [owner, runtime, ...Object.values(old)]);
  });
});

describe("rotateServices with PostgreSQL's pooler (050)", () => {
  /** `plan` with db's two logins and its pooler. */
  const pooled = (plan: DeployPlan) =>
    DeployPlanSchema.parse({
      ...plan,
      services: plan.services.map((s) =>
        s.name === "db" ? { ...s, options: { logins: "separate", pooler: "pgbouncer" } } : s,
      ),
    });

  it("rewrites the workers' env file, on the server and in GitHub, with the runtime login's new password on PostgreSQL itself", async () => {
    const w = await world(pooled(stagingPlan([{ kind: "postgres", name: "db" }])));
    await w.run(["db"]);
    const runtime = (await generated(w)).services.db?.["runtime-password"] as string;
    const workers = `DATABASE_URL=postgresql://app_runtime:${runtime}@db:5432/app\n`;
    expect(secret(w, "WORKER_DB_ENV")).toBe(workers);
    const files = ["app.env", RELEASE_DB_ENV.file, "worker.db.env", "db.env"];
    const input = readInput(w.servers.app.runs[0] as ScriptRun, files);
    expect(input.files["worker.db.env"]).toBe(workers);
    expect(input.files["app.env"]).toContain(`app_runtime:${runtime}@db-pooler:6432/app`);
    expectNoValue(w, [runtime, ...Object.values(w.old.services.db ?? {})]);
  });

  it("rewrites it on the app's server when the database runs on an extra server", async () => {
    const w = await world(pooled(splitStagingPlan()));
    await w.run(["db"]);
    const runtime = (await generated(w)).services.db?.["runtime-password"] as string;
    const data = w.plan.network?.members.find((member) => member.name === "data")?.address;
    expect(data).toMatch(/^10\./);
    const workers = `DATABASE_URL=postgresql://app_runtime:${runtime}@${data}:5432/app\n`;
    expect(secret(w, "WORKER_DB_ENV")).toBe(workers);
    const app = readInput(w.servers.app.runs[0] as ScriptRun, ["app.env", "worker.db.env"]);
    expect(app.files["worker.db.env"]).toBe(workers);
    expect(app.values).toEqual([]);
  });

  it("leaves the workers' env file alone without the pooler", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    await w.run(["db"]);
    expect(secret(w, "WORKER_DB_ENV")).toBeUndefined();
    expect(w.servers.app.runs[0]?.script).not.toContain("worker.db.env");
  });
});

describe("rotateServices with split placement", () => {
  it("runs each extra server's begin before the app's server's run and its finish after, each with its own approval", async () => {
    const w = await world(splitStagingPlan());
    const result = await w.run(["db", "cache"]);
    expect(w.log).toEqual([
      "github pause",
      "app hold",
      "data hold",
      "github secret OPSCREW_STAGING_APP_ENV",
      "github secret OPSCREW_STAGING_SERVICE_DB_ENV",
      "github secret OPSCREW_STAGING_SERVICE_CACHE_ENV",
      "data begin",
      "app rotate",
      "data finish",
      "github resume",
    ]);
    const fresh = await generated(w);
    const next: Generated = { ...w.old, dbPassword: fresh.dbPassword, services: fresh.services };
    // The extra server's run has no app.env: only the database's env file and its values.
    const [begin, finish] = w.servers.data.runs;
    expect(begin?.hash).toBe(result.hash);
    expect(finish?.hash).toBe(result.hash);
    const services = {
      db: { password: next.dbPassword as string },
      cache: next.services.cache as Record<string, string>,
    };
    const dbEnv = serviceEnvFiles(w.plan, { values: { app: {}, build: {}, services } }).db;
    expect(readInput(begin as ScriptRun, ["db.env"])).toEqual({
      files: { "db.env": dbEnv },
      values: [w.old.dbPassword, next.dbPassword],
    });
    expect(begin?.script).toContain("begin <hash>");
    const app = readInput(w.servers.app.runs[0] as ScriptRun, ["app.env", "cache.env"]);
    expect(app.files["app.env"]).toBe(await appEnvWith(w.plan, next, w.dotenv));
    expect(app.values).toEqual([w.old.services.cache?.password, next.services.cache?.password]);
    const details = w.handler.requests.find((r) => r.kind === "remote-exec")?.details ?? "";
    expect(details).toContain("db (PostgreSQL) on server data, its password: a short swap");
    expect(details).toContain("cache (Valkey) on the app's server, its password: seamless");
    expect(details).toContain("On server data (rotate.sh begin)");
    expect(details).toContain("On server data (rotate.sh finish)");
    const record = await readArtifact("credentials", credentialsRecordFile(w.deps.paths));
    expect(Object.keys(record.environments.staging ?? {}).sort()).toEqual(["cache", "db"]);
    expectNoValue(w, [
      w.old.dbPassword as string,
      w.old.services.cache?.password as string,
      fresh.dbPassword as string,
      fresh.services.cache?.password as string,
    ]);
  });
});

/** Every Git host whose deploys the app's hold keeps away (#775), with its provider in the plan. */
const HOSTS = [
  ["gitlab", "gitlab-ci", ".gitlab-ci.yml"],
  ["forgejo", "forgejo-actions", ".forgejo/workflows/opscrew-deploy.yml"],
  ["gitea", "gitea-actions", ".gitea/workflows/opscrew-deploy.yml"],
  ["azure-devops", "azure-pipelines", ".azure-pipelines/opscrew-deploy.yml"],
  ["bitbucket", "bitbucket-pipelines", "bitbucket-pipelines.yml"],
] as const;
type HostRow = readonly [
  (typeof HOSTS)[number][0],
  (typeof HOSTS)[number][1],
  (typeof HOSTS)[number][2],
];

const markerOf = (template: string, revision: number) =>
  `# opscrew: generator=0.2.18 template=${template}@${revision} digest=sha256:${"0".repeat(64)}`;

/** The repository's pipeline on the branch that deploys: as this version writes it, until changed. */
function withPipeline(w: World, provider: HostRow[1]) {
  const since = PIPELINES[provider].checksHoldSince;
  const repo: { pipeline: string | undefined; fetchFails?: boolean } = {
    pipeline: since === undefined ? undefined : markerOf(since.template, since.revision),
  };
  const git = w.deps.runner;
  w.deps.runner = new ScriptedRunner((command, args) => {
    if (args.includes("fetch")) {
      return repo.fetchFails === true ? { exitCode: 128, stdout: "", stderr: "denied" } : ok();
    }
    if (!args.includes("show")) return git.run(command, args);
    return repo.pipeline === undefined
      ? { exitCode: 128, stdout: "", stderr: "fatal: path does not exist" }
      : ok(`${repo.pipeline}\n`);
  });
  return repo;
}

describe("rotateServices at a Git host without a pause of its own (#775)", () => {
  async function hosted(
    [id, provider, workflowPath]: HostRow = HOSTS[0],
    o: { split?: true; onServer?: true; answer?: Parameters<typeof world>[1] } = {},
  ) {
    const base = o.split ? splitStagingPlan() : stagingPlan([{ kind: "postgres", name: "db" }]);
    const registries = {
      "gitlab-ci": { registry: "gitlab-registry" },
      "forgejo-actions": { registry: "forgejo-registry" },
      "gitea-actions": { registry: "gitea-registry" },
      "azure-pipelines": { registry: "acr", registryHost: "acmeshop.azurecr.io" },
      "bitbucket-pipelines": { registry: "docker-hub", registryHost: "docker.io/acme" },
    };
    // Bitbucket's one pipeline file deploys production alone, whose secrets have no prefix.
    const { environment, ...production } = base;
    const prefix = id === "bitbucket" ? "OPSCREW_" : "OPSCREW_STAGING_";
    const plan = DeployPlanSchema.parse({
      ...production,
      ...(id === "bitbucket" ? {} : { environment }),
      cicd: {
        ...base.cicd,
        provider,
        workflowPath,
        deployTags: { enabled: false },
        ...registries[provider],
      },
      supplyChain: { ...base.supplyChain, sign: false },
    });
    const w = await world(o.onServer ? withServerSecrets(plan) : plan, o.answer);
    const host = new FakePipelines(id, w.log);
    const repo = withPipeline(w, provider);
    const store = new FakeSecretStore(
      o.onServer ? { OPSCREW_APP_ENV: w.servers.app.appEnv as string } : undefined,
      w.servers.app.remote(SERVER_IPV4),
    );
    if (o.onServer) {
      await store.reach(w.deps);
      store.onApply = () => w.log.push("store");
    } else {
      // This computer stored the app's values there before.
      const names = ["APP_ENV", "SERVICE_DB_ENV", "SERVICE_CACHE_ENV"];
      await writeFile(
        w.deps.paths.files.deploySecrets,
        JSON.stringify({ repo: "acme/shop", names: names.map((n) => `${prefix}${n}`) }),
      );
    }
    const run = (more: Partial<RotateServicesOptions> = {}) =>
      rotateServices(w.deps, w.plan, o.split ? ["db", "cache"] : ["db"], {
        platform: host.setup(),
        remote: o.onServer
          ? store.remote
          : (address) => (address === SERVER_IPV4 ? w.servers.app : w.servers.data).remote(address),
        ...(o.onServer ? { host: store.services.host } : {}),
        sleep: async () => {},
        ...more,
      });
    const stored = (name: string) => host.secrets.get(`${prefix}${name}`);
    return { w, prefix, host, store, repo, run, stored, name: host.setup().platform.displayName };
  }
  /** The changes in the log, without what each host does besides and where it keeps a secret. */
  const changes = (w: World) =>
    w.log
      .filter((line) => line !== "restrict" && !line.startsWith("pipeline "))
      .map((line) => line.replace(/^secret .*OPSCREW_(STAGING_)?/, "secret "));
  const run1 = (status: string) => [
    { id: 1, status: status as "success", url: "https://git.example.com/1", ref: "main" },
  ];

  it.each(HOSTS)(
    "holds the app from before %s's secrets change until the server is done",
    async (...at) => {
      const { w, prefix, run, stored, name } = await hosted(at);
      const result = await run();
      expect(changes(w)).toEqual([
        "app hold",
        "secret APP_ENV",
        "secret SERVICE_DB_ENV",
        "app rotate",
      ]);
      const fresh = (await generated(w)).dbPassword as string;
      expect(fresh).not.toBe(w.old.dbPassword);
      expect(stored("APP_ENV")).toBe(
        await appEnvWith(w.plan, { ...w.old, dbPassword: fresh }, w.dotenv),
      );
      expect(stored("SERVICE_DB_ENV")).toContain(fresh);
      expect(w.servers.app.hold.line).toBeUndefined();
      expect(await pending(w)).toBeUndefined();
      const [request] = w.handler.requests;
      expect(request?.planHash).toBe(result.hash);
      expect(request?.details).toContain("The app is held on each server this changes");
      expect(request?.details).toContain(`${name}'s secrets ${prefix}APP_ENV and`);
      expect(request?.details).not.toContain("GitHub");
      expectNoValue(w, [w.old.dbPassword as string, fresh]);
    },
  );

  // Azure DevOps and Bitbucket can't keep them there.
  it.each(HOSTS.slice(0, 3))(
    "does so with %s's deploy secrets on the app's own server",
    async (...at) => {
      const { w, host, store, run } = await hosted(at, { onServer: true });
      await run();
      expect(w.log).toEqual(["app hold", "store", "app rotate"]);
      expect(host.secrets.size).toBe(0);
      expect(store.secrets?.OPSCREW_SERVICE_DB_ENV).toContain((await generated(w)).dbPassword);
    },
  );

  it("holds every server it changes, and ends each hold with that server's last step", async () => {
    const { w, run } = await hosted(HOSTS[1], { split: true });
    await run();
    expect(changes(w)).toEqual([
      "app hold",
      "data hold",
      "secret APP_ENV",
      "secret SERVICE_DB_ENV",
      "secret SERVICE_CACHE_ENV",
      "data begin",
      "app rotate",
      "data finish",
    ]);
    for (const { hold } of Object.values(w.servers)) expect(hold.line).toBeUndefined();
  });

  it("stops before any change while a deploy runs, and waits for one that started since", async () => {
    const { w, host, run } = await hosted();
    host.listed = ["running"];
    const error = await failure(run());
    expect(error.message).toContain("on GitLab is queued or in progress");
    expect(w.log).toEqual([]);
    expect(await pending(w)).toBeUndefined();

    const looks = ["success", "success", "running", "success", "running", "success"];
    host.listPipelineRuns = async () => {
      const status = looks.shift() ?? "success";
      w.log.push(`look ${status}`);
      return run1(status);
    };
    await run();
    expect(changes(w)).toEqual([
      // Before the approval, and before the hold.
      "look success",
      "look success",
      "app hold",
      "look running",
      "look success",
      "secret APP_ENV",
      "secret SERVICE_DB_ENV",
      // One that read the old secrets ends at the hold first.
      "look running",
      "look success",
      "app rotate",
    ]);
  });

  it.each(["GitHub", "Forgejo"] as const)(
    "changes nothing on %s when a deploy changed the app's settings during the approval",
    async (at) => {
      let deploy = () => {};
      const answer = () => {
        deploy();
        return true;
      };
      const there =
        at === "GitHub"
          ? await world(stagingPlan([{ kind: "postgres", name: "db" }]), answer).then((w) => ({
              w,
              run: () => w.run(["db"]),
              stored: () => w.github.secrets.get("/OPSCREW_STAGING_APP_ENV"),
            }))
          : await hosted(HOSTS[1], { answer }).then(({ w, run, stored }) => ({
              w,
              run: () => run(),
              stored: () => stored("APP_ENV"),
            }));
      const { w, run, stored } = there;
      const newer = `${w.servers.app.appEnv}FEATURE=on\n`;
      deploy = () => {
        w.servers.app.appEnv = newer;
      };
      const error = await failure(run());
      expect(error.message).toContain("A deploy changed the app's settings on the app's server");
      expect(error.message).toContain("This run changed nothing.");
      expect(error.hint).toContain("Run `opscrew rotate db` again");
      expect(stored()).toBeUndefined();
      expect(w.servers.app.runs).toEqual([]);
      expect(w.servers.app.appEnv).toBe(newer);
      // Deploys go on, and the next run is a new plan, with the checks of one.
      expect(w.log).toEqual(
        at === "GitHub"
          ? ["github pause", "app hold", "app release", "github resume"]
          : ["app hold", "app release"],
      );
      expect((await pending(w))?.step).toBe("planned");
      expectNoValue(w, [w.old.dbPassword as string, ...(await pendingValues(w))], error);

      await run();
      expect(stored()).toContain("FEATURE=on");
      expect(stored()).toContain((await generated(w)).dbPassword);
      expect(w.servers.app.appEnv).toBe(stored());
    },
  );

  it("gives up its hold when a deploy doesn't end, and is only planned again", async () => {
    const { w, host, run } = await hosted();
    let held = false;
    host.listPipelineRuns = async () => {
      held ||= w.servers.app.hold.line !== undefined;
      return run1(held ? "running" : "success");
    };
    let now = 0;
    const waits = {
      sleep: async (ms: number) => {
        now += ms;
      },
      now: () => now,
    };
    const error = await failure(run(waits));
    expect(error.message).toContain("one may still run (https://git.example.com/1)");
    expect(error.message).toContain("Nothing was changed.");
    expect(w.log).toEqual(["app hold", "app release"]);
    expect(host.secrets.size).toBe(0);
    expect((await pending(w))?.step).toBe("planned");
  });

  it("says which commands end a hold it may have left on a server that doesn't answer", async () => {
    const { w, host, run } = await hosted(HOSTS[2], { split: true });
    w.servers.data.silent = true;
    const error = await failure(run());
    expect(error.message).toContain("OpsCrew could not end its hold of the app on server data");
    expect(error.hint).toContain("`opscrew rotate db cache --undo`");
    expect(w.log).toEqual(["app hold", "app release"]);
    expect(host.secrets.size).toBe(0);
    expect((await pending(w))?.step).toBe("started");

    w.servers.data.silent = false;
    await run({ undo: true });
    for (const { hold } of Object.values(w.servers)) expect(hold.line).toBeUndefined();
    expect(await pending(w)).toBeUndefined();
    expect((await generated(w)).dbPassword).toBe(w.old.dbPassword);
  });

  it.each([false, true])(
    "goes on, or back (undo: %s), after the host refused a secret",
    async (undo) => {
      const { w, host, run, stored, name } = await hosted(HOSTS[1]);
      host.failing = ["OPSCREW_STAGING_SERVICE_DB_ENV"];
      const error = await failure(run());
      expect(error.message).toContain(
        `OpsCrew could not replace the deploy secrets in ${name}: ${name} answered 503.`,
      );
      expect(error.message).toContain("deploys stop at the app's hold on its servers");
      expect(w.servers.app.hold.line).toBe(`rotation ${(await pending(w))?.hash}`);
      w.log.length = 0;
      await run({ undo });
      // The undo's last step on the server ends the hold, so the old secrets are back before it.
      expect(changes(w)).toEqual([
        "secret APP_ENV",
        "secret SERVICE_DB_ENV",
        undo ? "app undo" : "app rotate",
      ]);
      expect(w.servers.app.hold.line).toBeUndefined();
      expect(await pending(w)).toBeUndefined();
      const values = (await generated(w)).dbPassword;
      expect(values === w.old.dbPassword).toBe(undo);
      expect(stored("SERVICE_DB_ENV")).toContain(values);
    },
  );

  it.each([false, true])(
    "goes on, or back (undo: %s), after the server's run stopped",
    async (undo) => {
      const { w, run } = await hosted();
      w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "stopped at step 3 of 6" });
      await failure(run());
      expect(w.servers.app.hold.line).toBeDefined();
      await run({ undo });
      expect(w.servers.app.hold.line).toBeUndefined();
      expect((await generated(w)).dbPassword === w.old.dbPassword).toBe(undo);
    },
  );

  it("changes no secret once its hold is gone, nor for an undo once the server finished", async () => {
    const { w, run, stored } = await hosted();
    w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "stopped at step 3 of 6" });
    await failure(run());
    w.servers.app.hold.line = undefined;
    w.log.length = 0;
    const gone = await failure(run());
    expect(gone.message).toContain("is gone, so a deploy may have changed the app");
    expect(gone.hint).toContain("--undo");
    expect(w.log).toEqual([]);

    // The process died after the server finished, before this computer noted it.
    w.servers.app.state = "finished";
    const done = await failure(run({ undo: true }));
    expect(done.message).toContain("can't be undone");
    expect(w.log).toEqual([]);
    await run();
    expect(w.servers.app.hold.line).toBeUndefined();
    expect(stored("SERVICE_DB_ENV")).toContain((await generated(w)).dbPassword);
  });

  it("takes a switched rotation's hold again when someone removed it", async () => {
    const { w, run } = await hosted(HOSTS[1], { split: true });
    w.servers.data.fail.set("finish", { exitCode: 1, stderr: "server data is out of disk space." });
    await failure(run());
    expect((await pending(w))?.step).toBe("switched");
    w.servers.data.hold.line = undefined;
    w.log.length = 0;
    await run();
    expect(changes(w)).toContain("data hold");
    expect(w.servers.data.hold.line).toBeUndefined();
    expect(await pending(w)).toBeUndefined();
  });

  it("is only planned again while a benchmark has the server's lock", async () => {
    const { w, host, run } = await hosted();
    w.servers.app.benchmark = true;
    const error = await failure(run());
    expect(error.message).toContain("a benchmark is at work there");
    expect(error.message).not.toContain("could not end its hold");
    expect(w.log).toEqual([]);
    expect(host.secrets.size).toBe(0);
    expect((await pending(w))?.step).toBe("planned");
  });

  it.each(
    HOSTS.flatMap(([id, provider]) => {
      const since = PIPELINES[provider].checksHoldSince;
      return since === undefined ? [] : [[id, provider, since] as const];
    }),
  )(
    "changes nothing while %s's pipeline is from before it checked the hold",
    async (id, _p, since) => {
      const row = HOSTS.find(([one]) => one === id) ?? HOSTS[0];
      const { w, repo, run } = await hosted(row);
      for (const [pipeline, says] of [
        [markerOf(since.template, since.revision - 1), "is from OpsCrew 0.2.18"],
        ["stages: [deploy]", "doesn't say which version of OpsCrew wrote it"],
        [undefined, "OpsCrew could not read"],
      ] as const) {
        repo.pipeline = pipeline;
        const error = await failure(run());
        expect(error.message).toContain(says);
        expect(error.message).toContain("Nothing was changed.");
        expect(error.hint).toMatch(/^Run `opscrew provision/);
        expect(error.hint).toContain("run `opscrew rotate db` again");
      }
      // Whatever it read then may not be what is there now.
      repo.fetchFails = true;
      for (const pipeline of [markerOf(since.template, since.revision - 1), undefined]) {
        repo.pipeline = pipeline;
        expect((await failure(run())).hint).toMatch(/^`git fetch origin \S+` failed/);
      }
      expect(w.log).toEqual([]);
      expect(w.handler.requests).toEqual([]);
      expect(await pending(w)).toBeUndefined();
    },
  );

  it("changes nothing when something else took the hold since it looked", async () => {
    let take = () => {};
    const { w, host, run } = await hosted(HOSTS[0], {
      answer: () => {
        take();
        return true;
      },
    });
    take = () => {
      w.servers.app.hold.line = "promotion db:2026-11-08T10:00:00.000Z";
    };
    const error = await failure(run());
    expect(error.message).toContain("A database promotion holds the app");
    expect(w.log).toEqual([]);
    expect(host.secrets.size).toBe(0);
    expect((await pending(w))?.step).toBe("planned");
  });

  it("stops where this computer may have older values than the host (#580)", async () => {
    const { w, run } = await hosted();
    await rm(w.deps.paths.files.deploySecrets);
    const error = await failure(run());
    expect(error.message).toContain("no record that it ever stored its values in GitLab");
    expect(w.log).toEqual([]);
  });
});

describe("a deploy that tries to write while the app is held (#775)", () => {
  /** The rotation of the database, the deploys' secrets and the time, at one host. */
  async function at(host: "GitLab" | "GitHub") {
    const base = stagingPlan([{ kind: "postgres", name: "db" }]);
    const [, provider, workflowPath] = HOSTS[0];
    const w = await world(
      host === "GitHub"
        ? base
        : DeployPlanSchema.parse({
            ...base,
            cicd: {
              ...base.cicd,
              provider,
              workflowPath,
              deployTags: { enabled: false },
              registry: "gitlab-registry",
            },
            supplyChain: { ...base.supplyChain, sign: false },
          }),
    );
    const pipelines = new FakePipelines("gitlab", w.log);
    if (host === "GitLab") {
      withPipeline(w, provider);
      const names = ["APP_ENV", "SERVICE_DB_ENV"].map((name) => `OPSCREW_STAGING_${name}`);
      await writeFile(
        w.deps.paths.files.deploySecrets,
        JSON.stringify({ repo: "acme/shop", names }),
      );
    }
    const secrets = () => (host === "GitHub" ? w.github.secrets : pipelines.secrets);
    const stored = () =>
      [...secrets()].find(([name]) => name.endsWith("OPSCREW_STAGING_APP_ENV"))?.[1];
    let now = 0;
    let busy = false;
    const gitlab = pipelines.listPipelineRuns.bind(pipelines);
    pipelines.listPipelineRuns = async () => {
      pipelines.listed = [busy ? "running" : "success"];
      return gitlab();
    };
    return {
      w,
      stored,
      /** From now on a deploy runs, or none does. */
      setBusy: (is: boolean) => {
        busy = is;
        w.github.runs.splice(0, 1, {
          status: is ? "in_progress" : "completed",
          htmlUrl: "https://example.com/1",
        });
      },
      secrets,
      run: (more: Partial<RotateServicesOptions> = {}) =>
        w.run(["db"], {
          ...(host === "GitHub" ? {} : { github: undefined, platform: pipelines.setup() }),
          sleep: async (ms) => {
            now += ms;
          },
          now: () => now,
          ...more,
        } as Partial<RotateServicesOptions>),
      /**
       * A deploy that nothing but the hold stops: one with a named image on GitHub, a push
       * elsewhere. As the pipelines do, it looks at the hold before it writes the app's settings.
       */
      deploy: () => {
        if (w.servers.app.hold.line !== undefined) return "held";
        w.servers.app.appEnv = stored() ?? w.servers.app.appEnv;
        return "live";
      },
    };
  }
  /** The database's password in the app's settings is the one the database has. */
  async function expectWorks(w: World) {
    const { dbPassword } = await generated(w);
    expect(w.servers.app.appEnv).toBe(await appEnvWith(w.plan, { ...w.old, dbPassword }, w.dotenv));
    expect(w.servers.app.hold.line).toBeUndefined();
  }
  /** Stops a rotation after its secrets are stored and before its server's part. */
  async function stopAfterSecrets(a: Awaited<ReturnType<typeof at>>) {
    const set = a.secrets().set.bind(a.secrets());
    a.secrets().set = (name, value) => {
      a.setBusy(true);
      return set(name, value);
    };
    const error = await failure(a.run());
    a.secrets().set = set;
    a.setBusy(false);
    expect(error.message).toContain("this run changed no server");
    expect(a.w.servers.app.runs).toEqual([]);
  }

  describe.each(["GitLab", "GitHub"] as const)("on %s", (host) => {
    it("leaves the old values after a rotation that never reached the server is undone", async () => {
      const a = await at(host);
      await stopAfterSecrets(a);
      expect(a.stored()).not.toBe(a.w.servers.app.appEnv);
      expect(a.deploy()).toBe("held");
      await a.run({ undo: true });
      await expectWorks(a.w);
      expect((await generated(a.w)).dbPassword).toBe(a.w.old.dbPassword);
      expect(a.deploy()).toBe("live");
      await expectWorks(a.w);
    });

    it("keeps the old values to go back to when the rotation goes on and is undone", async () => {
      const a = await at(host);
      await stopAfterSecrets(a);
      a.deploy();
      a.w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "stopped at step 3 of 6" });
      await failure(a.run());
      expect(a.deploy()).toBe("held");
      await a.run({ undo: true });
      await expectWorks(a.w);
      expect((await generated(a.w)).dbPassword).toBe(a.w.old.dbPassword);
    });

    it("refuses an undo before a secret changes once the old values are being dropped", async () => {
      const a = await at(host);
      a.w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "stopped at step 6", drops: true });
      await failure(a.run());
      const stored = new Map(a.secrets());
      // With the hold of the run before, and after someone removed it.
      for (const line of [a.w.servers.app.hold.line, undefined]) {
        a.w.servers.app.hold.line = line;
        const error = await failure(a.run({ undo: true }));
        expect(error.message).toContain("can't be undone. Nothing was changed.");
        expect(error.hint).toBe("It only goes forward: run `opscrew rotate db` to finish it.");
        expect(new Map(a.secrets())).toEqual(stored);
      }
      await a.run();
      await expectWorks(a.w);
      expect((await generated(a.w)).dbPassword).not.toBe(a.w.old.dbPassword);
      expect(a.stored()).toBe(a.w.servers.app.appEnv);
    });

    it("goes forward on the new values after an undo that didn't reach the server", async () => {
      const a = await at(host);
      a.w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "stopped at step 3 of 6" });
      await failure(a.run());
      a.w.servers.app.fail.set("undo", { exitCode: 255, stderr: "timed out" });
      await failure(a.run({ undo: true }));
      expect(a.deploy()).toBe("held");
      await a.run();
      await expectWorks(a.w);
      expect((await generated(a.w)).dbPassword).not.toBe(a.w.old.dbPassword);
      expect(a.stored()).toBe(a.w.servers.app.appEnv);
    });
  });
});

describe("rotateServices when a step fails", () => {
  it("goes forward when the app's server finished unnoted and another server's hold is gone", async () => {
    const w = await world(splitStagingPlan());
    w.servers.data.fail.set("finish", { exitCode: 1, stderr: "out of disk space", drops: true });
    await failure(w.run(["db", "cache"]));
    // As if the process had died before it noted that the app's server finished.
    const file = pendingRotationFile(w.deps);
    await writeFile(
      file,
      JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), step: "started" }),
    );
    w.servers.data.hold.line = undefined;
    const error = await failure(w.run(["db", "cache"], { undo: true }));
    expect(error.hint).toContain("only goes forward");
    await w.run(["db", "cache"]);
    expect(await pending(w)).toBeUndefined();
    expect(w.servers.app.hold.line).toBeUndefined();
    expect(w.servers.data.hold.line).toBeUndefined();
  });

  it("keeps the values when GitHub refuses a secret, changes no server, and goes on when run again", async () => {
    const w = await world(splitStagingPlan());
    w.github.failSecret = "OPSCREW_STAGING_SERVICE_DB_ENV";
    const error = await failure(w.run(["db", "cache"]));
    expect(error.message).toMatch(
      /^OpsCrew could not replace the deploy secrets in GitHub: GitHub answered 502\. No server was changed yet\. The old and the new values stay/,
    );
    expect(error.hint).toContain("`opscrew rotate db cache` again");
    expect(error.hint).toContain("`opscrew rotate db cache --undo`");
    expect(w.log.filter((line) => !line.startsWith("github"))).toEqual(["app hold", "data hold"]);
    // GitHub may hold some new values: the deploys stay paused until the rotation goes on or is undone.
    expect(error.message).toContain(
      "the app's deploys stay paused (OPSCREW_DEPLOY_PAUSED) until `opscrew rotate db cache` or `opscrew rotate db cache --undo` finishes",
    );
    expect(w.log).not.toContain("github resume");
    // The rotation's own entry, by its hash: no move or rollback reads it as theirs.
    expect(JSON.parse(w.github.variable ?? "{}")).toMatchObject({
      "shop/staging": { reason: "rotation", hash: (await pending(w))?.hash },
    });
    const values = await pendingValues(w);
    expect(values).toHaveLength(4);
    expectNoValue(w, values, error);

    // The rotation's own pause doesn't stop it from going on, and its end resumes the deploys.
    const first = w.handler.requests[0]?.planHash;
    const result = await w.run(["db", "cache"]);
    expect(result.hash).toBe(first);
    expect(await pending(w)).toBeUndefined();
    expect(w.github.variable).toBeUndefined();
  });

  it("stops at an extra server's begin, says how to go on or undo, and goes on with the same values", async () => {
    const w = await world(splitStagingPlan());
    w.servers.data.fail.set("begin", {
      exitCode: 1,
      stderr:
        "The rotation stopped at step 3 of 6 (changing db to its new value), so deploys stay held.",
    });
    const error = await failure(w.run(["db", "cache"]));
    expect(error.message).toContain("stopped on server data");
    expect(error.message).toContain("step 3 of 6 (changing db to its new value)");
    expect(error.message).toContain("The old and the new values stay on this computer");
    expect(error.hint).toContain("`opscrew rotate db cache --undo`");
    expect(w.servers.app.runs).toEqual([]);
    expect(w.log).not.toContain("github resume");
    expect(w.github.variable).toBeDefined();
    const values = await pendingValues(w);
    expectNoValue(w, values, error);

    // Another version of OpsCrew starts cache otherwise. Provision refuses an unfinished rotation, so
    // the hint names the version it began with.
    const start = w.servers.app.starts.get("cache");
    if (start === undefined) throw new Error("no start of cache");
    w.servers.app.starts.set("cache", { ...start, cmd: ["valkey-server"] });
    const otherVersion = await failure(w.run(["db", "cache"]));
    expect(otherVersion.message).toContain("still runs on a start command from before");
    expect(otherVersion.hint).toBe(
      "Put opscrew/ back as it was when the rotation began, then run `opscrew rotate db cache` to finish it or `opscrew rotate db cache --undo` to put the old values back.",
    );
    // OpsCrew notes the version a rotation begins with; 0.2.18 and older did not.
    const file = pendingRotationFile(w.deps);
    const noted = await readFile(file, "utf8");
    for (const version of ["0.3.1", undefined]) {
      await writeFile(file, JSON.stringify({ ...JSON.parse(noted), version }));
      const command = `npx opscrew@${version ?? "0.2.18"} rotate db cache`;
      expect((await failure(w.run(["db", "cache"]))).hint).toContain(
        `then run \`${command}\` to finish it or \`${command} --undo\` to put the old values back. It began with OpsCrew ${version ?? "0.2.18 or an older version"}`,
      );
    }
    await writeFile(file, noted);
    w.servers.app.starts.set("cache", start);

    await w.run(["db", "cache"]);
    const [failed, again] = w.servers.data.runs;
    expect(again?.hash).toBe(failed?.hash);
    expect(again?.input).toBe(failed?.input);
    expect(w.log.slice(-4)).toEqual(["data begin", "app rotate", "data finish", "github resume"]);
  });

  it("puts the old values back after the app's server's run failed: in GitHub first, as each server's undo ends its hold", async () => {
    const w = await world(splitStagingPlan());
    w.servers.app.fail.set("rotate", {
      exitCode: 1,
      stderr: "The rotation stopped at step 5 of 6 (switching the app to the new values).",
    });
    const error = await failure(w.run(["db", "cache"]));
    expect(error.hint).toContain("--undo");
    const rotationHash = w.servers.app.runs[0]?.hash as string;
    const values = await pendingValues(w);

    w.log.length = 0;
    const undone = await w.run(["db", "cache"], { undo: true });
    expect(w.log).toEqual([
      "github pause",
      "github secret OPSCREW_STAGING_APP_ENV",
      "github secret OPSCREW_STAGING_SERVICE_DB_ENV",
      "github secret OPSCREW_STAGING_SERVICE_CACHE_ENV",
      "app undo",
      "data undo",
      "github resume",
    ]);
    expect(w.servers.app.runs.at(-1)?.hash).toBe(rotationHash);
    expect(undone.hash).not.toBe(rotationHash);
    const undo = w.handler.requests.at(-1);
    expect(undo?.planHash).toBe(undone.hash);
    expect(undo?.details).toContain(`Undo hash: ${undone.hash}`);
    // GitHub holds the old values again, and this computer only the old ones.
    expect(secret(w, "APP_ENV")).toBe(await appEnvWith(w.plan, w.old, w.dotenv));
    const after = await generated(w);
    expect(await pending(w)).toBeUndefined();
    expect(after.dbPassword).toBe(w.old.dbPassword);
    expect(after.services).toEqual(w.old.services);
    expect(after.history).toBeUndefined();
    await expect(readFile(credentialsRecordFile(w.deps.paths), "utf8")).rejects.toThrow();
    expectNoValue(w, values);
  });

  it("goes on with a rotation that began although a service stopped since: its run starts it again", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "stopped" });
    await failure(w.run(["db"]));
    expect((await pending(w))?.step).toBe("started");
    w.servers.app.starts.delete("db");
    await w.run(["db"]);
    expect(await pending(w)).toBeUndefined();
    expect(w.servers.app.runs.map((run) => run.action)).toEqual(["rotate", "rotate"]);
  });

  it("only goes forward once the app's server finished: no undo after an extra server's finish failed", async () => {
    const w = await world(splitStagingPlan());
    w.servers.data.fail.set("finish", { exitCode: 1, stderr: "server data is out of disk space." });
    const error = await failure(w.run(["db", "cache"]));
    expect(error.hint).toContain("only goes forward");
    expect(error.hint).not.toContain("--undo");
    expect(error.message).toContain(
      "stay paused (OPSCREW_DEPLOY_PAUSED) until `opscrew rotate db cache` finishes",
    );
    expect(w.github.variable).toBeDefined();
    const before = secret(w, "APP_ENV");

    const refused = await failure(w.run(["db", "cache"], { undo: true }));
    expect(refused.message).toContain("can't be undone");
    expect(refused.hint).toContain("run `opscrew rotate db cache` to finish it");
    expect(w.servers.data.runs.filter((run) => run.action === "undo")).toEqual([]);
    expect(secret(w, "APP_ENV")).toBe(before);
    expect((await pending(w))?.step).toBe("switched");

    await w.run(["db", "cache"]);
    expect(await pending(w)).toBeUndefined();
    expect(w.servers.data.runs.at(-1)?.action).toBe("finish");
    expect(w.github.variable).toBeUndefined();
  });
});

describe("rotateServices refuses before any change", () => {
  /** Nothing in GitHub or on the servers changed, and no value was made. */
  async function expectUntouched(w: World) {
    expect(w.log).toEqual([]);
    expect(Object.values(w.servers).flatMap((server) => server.runs)).toEqual([]);
    expect(await pending(w)).toBeUndefined();
  }

  it("while a service runs on its start command from before 025, saying a deploy puts it on the new one", async () => {
    const w = await world(
      stagingPlan([
        { kind: "postgres", name: "db" },
        { kind: "valkey", name: "cache" },
      ]),
    );
    w.servers.app.starts.set("cache", {
      entrypoint: ["docker-entrypoint.sh"],
      cmd: ["valkey-server"],
    });
    const error = await failure(w.run(["cache"]));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(
      "cache (Valkey) on the app's server still runs on a start command from before",
    );
    expect(error.hint).toContain("`opscrew provision`");
    await expectUntouched(w);
  });

  it("while a service does not run", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    w.servers.app.starts.delete("db");
    const error = await failure(w.run(["db"]));
    expect(error.message).toContain("db (PostgreSQL) is not running on the app's server");
    await expectUntouched(w);
  });

  it("while a move, a rotation not begun here or a rollback pauses the deploys", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]), [false]);
    // A rotation of db only planned here (its approval refused) accepts no pause, even its hash's.
    await failure(w.run(["db"]));
    const planned = (await pending(w)) as PendingRotation;
    expect(planned.step).toBe("planned");
    const asked = w.handler.requests.length;
    w.github.variable = JSON.stringify({
      "shop/staging": { reason: "rotation", since: "2026-11-08T09:00:00Z", hash: planned.hash },
    });
    // Only planned here, it can't be the one that paused: that one began on another computer.
    const rotating = await failure(w.run(["db"]));
    expect(rotating.message).toContain(
      "paused since 2026-11-08T09:00:00Z for a credential rotation's window, begun on another computer",
    );
    expect(w.handler.requests).toHaveLength(asked);
    await w.run(["db"], { undo: true });
    // Without the file here, likewise.
    const elsewhere = await failure(w.run(["db"]));
    expect(elsewhere.message).toContain(
      "a credential rotation's window, begun on another computer",
    );
    w.github.variable = JSON.stringify({
      "shop/staging": { reason: "move", since: "2026-11-08T09:00:00Z" },
    });
    const moving = await failure(w.run(["db"]));
    expect(moving.message).toContain("paused for a move");
    w.github.variable = JSON.stringify({
      "shop/staging": {
        reason: "rollback",
        since: "2026-11-08T09:00:00Z",
        image: `sha256:${"b".repeat(64)}`,
        commit: "abc1234def",
      },
    });
    const pinned = await failure(w.run(["db"]));
    expect(pinned.message).toContain("which would end that pin");
    expect(pinned.hint).toContain("`opscrew rollback --resume`");
    await expectUntouched(w);
  });

  it("while a deploy runs", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    w.github.runs.push({ status: "in_progress", htmlUrl: RUN_URL });
    const error = await failure(w.run(["db"]));
    expect(error.message).toContain(RUN_URL);
    await expectUntouched(w);
  });

  it("when another computer rotated a value since (the two-computer guard)", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    await recordRotation(w.deps, ["db"]);
    const values = await generated(w);
    await writeFile(
      generatedValuesFile(w.deps),
      `${JSON.stringify({ ...values, generations: {} })}\n`,
    );
    const error = await failure(w.run(["db"]));
    expect(error.hint).toContain("opscrew secrets restore");
    await expectUntouched(w);
  });

  it("keeps no date of settings from the server while it isn't known who stored them last (#580)", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    const names = ["OPSCREW_STAGING_APP_ENV", "OPSCREW_STAGING_SERVICE_DB_ENV"];
    for (const name of names) w.github.dates.set(name, "2026-10-11T13:00:01Z");
    const store = w.github.setActionsSecret.bind(w.github);
    w.github.setActionsSecret = async (owner, repo, name, value) => {
      await store(owner, repo, name, value);
      w.github.dates.set(name, "2026-10-11T13:00:02Z");
    };
    // This computer stored them here before, so it asks nothing.
    await writeFile(w.deps.paths.files.deploySecrets, JSON.stringify({ repo: "acme/shop", names }));
    await w.run(["db"]);
    const dates = await readSecretDates(w.deps.paths);
    expect(dates?.["acme/shop"] ?? {}).toEqual({});
    expect(w.deps.reporter.text()).toMatch(/can't tell whether.*OPSCREW_STAGING_APP_ENV/);
  });

  it("when another computer stored the app's values since (#580)", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    const [mine, theirs] = ["2026-10-11T13:00:01Z", "2026-10-11T13:00:02Z"];
    await writeFile(
      join(w.deps.paths.projectHomeDir, "secret_dates.json"),
      JSON.stringify({
        "acme/shop": { OPSCREW_STAGING_APP_ENV: { updatedAt: mine, sha256: "a".repeat(64) } },
      }),
    );
    w.github.dates.set("OPSCREW_STAGING_APP_ENV", theirs);
    const error = await failure(w.run(["db"]));
    expect(error.message).toContain("OPSCREW_STAGING_APP_ENV");
    expect(error.message).toContain("SESSION_SECRET");
    await expectUntouched(w);
  });

  it("while another rotation is unfinished, for a name of no service, and for nothing to undo", async () => {
    const w = await world(splitStagingPlan());
    w.servers.data.fail.set("begin", { exitCode: 1, stderr: "stopped" });
    await failure(w.run(["db"]));
    const other = await failure(w.run(["cache"]));
    expect(other.message).toContain("The rotation of db in staging is unfinished");
    expect(other.hint).toContain("`opscrew rotate db --undo`");
    const unknown = await failure(w.run(["queue"]));
    expect(unknown.code).toBe("INVALID_INPUT");
    await w.run(["db"], { undo: true });
    const none = await failure(w.run(["db"], { undo: true }));
    expect(none.message).toContain("nothing to undo");
  });

  it("when the plan is not approved: the next run asks the same hash, and one of other services replaces it", async () => {
    const w = await world(
      stagingPlan([
        { kind: "postgres", name: "db" },
        { kind: "valkey", name: "cache" },
      ]),
      [false, true, false],
    );
    const error = await failure(w.run(["db"]));
    expect(error.code).toBe("APPROVAL_REFUSED");
    const refused = w.handler.requests[0]?.planHash as string;
    expect(error.hint).toContain(`--approve ${refused}`);
    expect(w.log).toEqual([]);
    expect(await pending(w)).toMatchObject({ names: ["db"], hash: refused, step: "planned" });
    const result = await w.run(["db"]);
    expect(result.hash).toBe(refused);

    // Planned only, nothing changed: a rotation of another service replaces it.
    await failure(w.run(["cache"]));
    expect(await pending(w)).toMatchObject({ names: ["cache"], step: "planned" });
    await failure(w.run(["db"]));
    expect((await pending(w))?.names).toEqual(["db"]);

    // Its undo only forgets it: no approval, no server, no GitHub, no recovery copy.
    const asked = w.handler.requests.length;
    const copy = join(w.deps.paths.root, copyPath(w.deps.paths));
    const copied = await exists(copy);
    w.log.length = 0;
    const forgotten = await w.run(["db"], { undo: true });
    expect(forgotten.copy).toEqual({ changed: false });
    expect(await exists(copy)).toBe(copied);
    expect(await pending(w)).toBeUndefined();
    expect(w.handler.requests).toHaveLength(asked);
    expect(w.log).toEqual([]);
  });

  it("when a rotation that began finds a move's pause, or another rotation's, in place of its own", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "stopped" });
    await failure(w.run(["db"]));
    expect((await pending(w))?.step).toBe("started");
    w.github.variable = JSON.stringify({
      "shop/staging": { reason: "move", since: "2026-11-08T09:00:00Z" },
    });
    w.log.length = 0;
    expect((await failure(w.run(["db"]))).message).toContain("paused for a move");
    w.github.variable = JSON.stringify({
      "shop/staging": { reason: "rotation", since: "2026-11-08T09:00:00Z", hash: "c".repeat(64) },
    });
    expect((await failure(w.run(["db"]))).message).toContain("so this rotation can't begin");
    expect(w.log).toEqual([]);
  });

  it("when an unfinished rotation began under another plan, whose hash its servers hold", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "stopped" });
    await failure(w.run(["db"]));
    const started = (await pending(w)) as PendingRotation;
    expect(started.step).toBe("started");
    await writeFile(
      pendingRotationFile(w.deps),
      `${JSON.stringify({ ...started, hash: "c".repeat(64) })}\n`,
    );
    // Its pause, kept since it stopped, names the hash it began with.
    w.github.variable = JSON.stringify({
      "shop/staging": { reason: "rotation", since: "2026-11-08T09:00:00Z", hash: "c".repeat(64) },
    });
    w.log.length = 0;
    const error = await failure(w.run(["db"]));
    expect(error.message).toContain("began under another plan");
    expect(w.log).toEqual([]);
  });

  it("when the unfinished rotation began in the user's Portainer or on this computer", async () => {
    for (const [target, where] of [
      ["portainer", "in your Portainer"],
      ["localhost", "on this computer"],
    ] as const) {
      const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
      w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "stopped" });
      await failure(w.run(["db"]));
      const started = (await pending(w)) as PendingRotation;
      await writeFile(pendingRotationFile(w.deps), `${JSON.stringify({ ...started, target })}\n`);
      w.log.length = 0;
      const error = await failure(w.run(["db"]));
      expect(error.message).toContain(`The rotation of db began ${where}`);
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain("Finish it with `opscrew rotate db`");
      expect(error.hint).toContain("`opscrew rotate db --undo`");
      // Refused before any server or GitHub call.
      expect(w.log).toEqual([]);
    }
  });

  it("reuses only the values of a Portainer rotation planned here, so its own failed run goes on", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]), [false, true, true]);
    await failure(w.run(["db"]));
    const planned = (await pending(w)) as PendingRotation;
    // As a planned rotation of Portainer or this computer leaves it: its progress beside the values.
    await writeFile(
      pendingRotationFile(w.deps),
      `${JSON.stringify({ ...planned, target: "portainer", stackPlanHash: "d".repeat(64), done: 0 })}\n`,
    );
    w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "stopped" });
    await failure(w.run(["db"]));
    const started = (await pending(w)) as PendingRotation;
    expect(started.step).toBe("started");
    expect(started).not.toHaveProperty("target");
    expect(started).not.toHaveProperty("stackPlanHash");
    expect(started).not.toHaveProperty("done");
    expect(started.services).toEqual(planned.services);
    w.servers.app.fail.delete("rotate");
    await w.run(["db"]);
    expect(await pending(w)).toBeUndefined();
  });

  it("when the app's settings hold the old password in a value of the user's own", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    w.servers.app.appEnv = `${w.servers.app.appEnv}MY_DB=user=app password=${w.old.dbPassword}\n`;
    const error = await failure(w.run(["db"]));
    expect(error.message).toContain("in a way OpsCrew doesn't write it");
    expect(w.log).toEqual([]);
    expectNoValue(w, [w.old.dbPassword as string], error);
  });
});

/** Staging with `db` and the Valkey `cache` on its network, and device laptop's login to cache. */
function grantedPlan(): DeployPlan {
  const services = [
    { kind: "postgres", name: "db" },
    { kind: "valkey", name: "cache" },
  ] as const;
  const { network } = allocateNetwork(stagingPlan(services), {}, testKeyMaker("server"));
  const prefix = network.range.split(".").slice(0, 3).join(".");
  return stagingPlan(services, {
    fields: {
      network: {
        ...network,
        devices: [
          {
            name: "laptop",
            address: `${prefix}.100`,
            publicKey: testKeyPair("laptop").publicKey,
            addedAt: "2026-10-30T10:00:00.000Z",
          },
        ],
        grants: [{ device: "laptop", service: "cache", access: "read-only" }],
      },
    },
  });
}

/** The options `w.run` passes, for the other entries. */
function serversOf(w: World): RotateServicesOptions {
  const byHost: Record<string, FakeServer> = {
    [SERVER_IPV4]: w.servers.app,
    [DATA_IPV4]: w.servers.data,
  };
  return {
    github: { api: w.github as unknown as GitHubApi, owner: "acme", repo: "shop" },
    remote: (host) => (byHost[host] as FakeServer).remote(host),
    sleep: async () => {},
    now: () => 0,
  };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

describe("rotateServices looks at every server before the first change", () => {
  /** The rotation of db (on server data) with what `server` says is missing there. */
  async function refused(server: "app" | "data", line: string): Promise<OpsCrewError> {
    const w = await world(splitStagingPlan());
    w.servers[server].needs = ok(`${line}\n`);
    const error = await failure(w.run(["db"]));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(`${error.message}`).toContain("Nothing was changed.");
    // No secret, no pause, no script and no approval: the values stay as they are.
    expect(w.log).toEqual([]);
    expect(w.handler.requests).toEqual([]);
    expect(await pending(w)).toBeUndefined();
    expect(await generated(w)).toEqual(w.old);
    return error;
  }

  it.each([
    ["app", "no-image", "The app's server runs no version of the app yet"],
    ["app", "held", "On the app's server, a restore holds the app"],
    ["data", `held rotation ${"b".repeat(64)}`, "On server data, a credential rotation holds"],
    ["data", "unfinished", "An earlier rotation stopped on server data before it finished"],
    ["data", "busy", "A deploy, a rollback, a restore or a snapshot is running on server data"],
    ["data", "missing db.env", "Server data has no db.env in the app's folder"],
    ["data", "readonly .", "can't write in the app's folder on server data"],
  ] as const)("refuses with %s's answer %j", async (server, line, said) => {
    expect((await refused(server, line)).message).toContain(said);
  });

  it("names both companions and the way out when an old one still writes to a folder (#621)", async () => {
    const error = await refused("app", "companion db pg pgdata");
    expect(error.message).toContain(
      "On the app's server, the container of the companion db still writes to the folder pgdata",
    );
    expect(error.message).toContain(
      "now gives to the companion pg. Two at once can damage the data",
    );
    expect(error.hint).toContain("Deploy a version that starts, or give pg its old name db again");
  });

  it("refuses when a server doesn't answer, and looks again at nothing once a rotation began", async () => {
    const w = await world(splitStagingPlan());
    w.servers.data.needs = { exitCode: 255, stdout: "", stderr: "" };
    const error = await failure(w.run(["db"]));
    expect(error.message).toContain("Server data did not answer over SSH");
    expect(w.log).toEqual([]);

    // One that began finds its own hold and state there: rotate.sh knows how far it got.
    w.servers.data.needs = ok();
    w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "stopped" });
    await failure(w.run(["db"]));
    w.servers.data.needs = ok(`unfinished\nheld rotation ${"b".repeat(64)}\n`);
    await w.run(["db"]);
    expect(await pending(w)).toBeUndefined();
  });
});

describe("rotateServices of a native LinuxGSM game (093)", () => {
  /** Arma Reforger in staging with PostgreSQL `db` on server data, or on the game host. */
  function nativeGame(where: "data" | "game host"): DeployPlan {
    const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
    const raw =
      where === "data"
        ? inEnvironment(plan, "staging")
        : inEnvironment(
            DeployPlanSchema.parse({
              ...(() => {
                const { servers: _servers, network: _network, ...rest } = plan;
                return rest;
              })(),
              services: plan.services.map(({ server: _server, ...service }) => service),
            }),
            "staging",
          );
    return DeployPlanSchema.parse({
      ...raw,
      deployment: {
        ...raw.deployment,
        provisionedPlanSha256: provisionedPlanSha256(raw, "0.2.18"),
        provisionedBy: "0.2.18",
      },
    });
  }

  it.each([
    ["data", ["app hold", "data hold", "data begin", "app rotate", "data finish"]],
    ["game host", ["app hold", "app rotate"]],
  ] as const)("rotates the database on the %s, without an app to switch", async (where, runs) => {
    const w = await world(nativeGame(where));
    await w.run(["db"]);

    expect(w.log.filter((line) => !line.startsWith("github"))).toEqual(runs);
    const [game] = w.servers.app.runs as [ScriptRun];
    expect(game.script).not.toContain("APP_IMAGE");
    expect(game.script).not.toContain("kamal-proxy");
    const fresh = (await generated(w)).dbPassword as string;
    expect(fresh).not.toBe(w.old.dbPassword);
    expect(w.servers.app.appEnv).toContain(fresh);
    expect(secret(w, "APP_ENV")).toBe(w.servers.app.appEnv);

    const details = w.handler.requests[0]?.details ?? "";
    expect(details).toContain(
      "OpsCrew doesn't write a login into the game's or a plugin's config, and doesn't restart the game.",
    );
    expect(details).toContain("the new app.env for the game, then the old values dropped there.");
    expect(details).not.toMatch(/image that runs|the app's switch|the app runs on/);
    const said = w.deps.reporter.text();
    expect(said).toContain(
      "Rotated the credentials of db in staging: app.env on the game's server has the new values, and the old ones no longer work. Copy the new values into the game's or the plugin's config, then restart the game: it can't log in with the old ones.",
    );
    expect(said).not.toMatch(/the app's switch|the app runs on/);
    expectNoValue(w, [fresh, w.old.dbPassword as string]);
  });

  it("puts the old password back after a failed run, saying so of app.env", async () => {
    const w = await world(nativeGame("data"));
    w.servers.app.fail.set("rotate", { exitCode: 1, stderr: "The rotation stopped at step 4." });
    await failure(w.run(["db"]));
    await w.run(["db"], { undo: true });
    expect(w.log.slice(-5)).toEqual([
      "github secret OPSCREW_STAGING_APP_ENV",
      "github secret OPSCREW_STAGING_SERVICE_DB_ENV",
      "app undo",
      "data undo",
      "github resume",
    ]);
    expect(await generated(w)).toEqual(w.old);
    expect(w.handler.requests.at(-1)?.details).not.toContain("the app switched back");
    expect(w.deps.reporter.text()).toContain(
      "Put the old values of db back in staging: app.env on the game's server has them again, and the new ones are forgotten.",
    );
  });

  it("refuses an app secret of a game without services, whose server has no app.env", async () => {
    const { services: _services, ...rest } = nativeGame("game host");
    const plan = DeployPlanSchema.parse({
      ...rest,
      services: [],
      app: { ...rest.app, env: [{ name: "SESSION_SECRET", secret: true, source: "generated" }] },
    });
    const w = await world(plan);
    w.servers.app.appEnv = undefined;
    const error = await failure(w.run(["app:SESSION_SECRET"]));
    expect(error.message).toContain("has no app.env");
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint ?? "").not.toContain("Deploy the app");
    expect(w.log).toEqual([]);
  });

  it("says how to replace a token the game makes for its own console (#601)", async () => {
    const plan = {
      ...grantedPlan(),
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "sfserver" },
        agent: {
          enabled: true,
          console: "rcon",
          rcon: { port: 7777, passwordVar: "RCON_PASSWORD", protocol: "satisfactory" },
        },
      },
    } as unknown as DeployPlan;
    const w = await world(grantedPlan());
    const compose = join(w.deps.paths.root, runtimeDir(plan), "compose.yaml");
    await mkdir(dirname(compose), { recursive: true });
    await writeFile(compose, "# LinuxGSM runs under systemd.\nservices: {}\n");
    expect(rotatesNativeRcon(plan, ["app:RCON_PASSWORD"])).toBe(false);
    const error = await failure(rotateServices(w.deps, plan, ["app:RCON_PASSWORD"], serversOf(w)));
    expect(error.message).toContain("OpsCrew can't make a new one. Nothing was changed.");
    expect(error.hint).toContain("server.InvalidateAPITokens");
    expect(error.hint).toContain("opscrew values set RCON_PASSWORD");
    expect(w.log).toEqual([]);
  });
});

describe("rotateDeviceLogin: a device's own login to Valkey", () => {
  async function granted() {
    const w = await world(grantedPlan());
    const old = randomBytes(16).toString("hex");
    await recordGeneratedEntries(w.deps, "grants", { "laptop/cache": old });
    return { w, old, cache: w.plan.services.find((s) => s.name === "cache") as PlanService };
  }

  it("adds the new password beside the old under the deploys' pause, then drops the old, and shows it once", async () => {
    const { w, old } = await granted();

    const result = await rotateGrant(w.deps, w.plan, "laptop", "cache", { servers: serversOf(w) });

    const password = result.connection?.password as string;
    expect(password).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(password).not.toBe(old);
    expect(result.connection?.client).toContain("redis-cli");
    // The deploys paused around GitHub's secrets and the server's run: the cache's env file holds
    // only the new password's SHA-256.
    expect(w.log).toEqual([
      "github pause",
      "app hold",
      "github secret OPSCREW_STAGING_APP_ENV",
      "github secret OPSCREW_STAGING_SERVICE_CACHE_ENV",
      "app rotate",
      "github resume",
    ]);
    const cacheEnv = secret(w, "SERVICE_CACHE_ENV") as string;
    expect(cacheEnv).toContain(sha256(password));
    expect(cacheEnv).not.toContain(sha256(old));
    // rotate.sh's one step: the grant's begin (the new password beside the old) and finish (the old
    // one dropped), the passwords only on its stdin; the app's settings as they were.
    const [run] = w.servers.app.runs;
    expect(run?.hash).toBe(result.hash);
    expect(run?.script).toContain("ACL SETUSER laptop >%s");
    expect(run?.script).toContain("ACL SETUSER laptop <%s");
    const input = readInput(run as ScriptRun, ["app.env", "cache.env"]);
    expect(input.files["cache.env"]).toBe(cacheEnv);
    expect(input.files["app.env"]).toBe(await appEnvWith(w.plan, w.old, w.dotenv));
    expect(input.values).toEqual([old, password]);

    const request = w.handler.requests.find((r) => r.kind === "remote-exec");
    expect(request?.title).toBe("Rotate the credentials of grant:laptop/cache in staging");
    expect(request?.details).toContain("laptop's login to cache (Valkey): seamless for the app");
    expect(request?.planHash).toBe(result.hash);

    const after = JSON.parse(await readFile(generatedValuesFile(w.deps), "utf8"));
    expect(after.grants).toEqual({ "laptop/cache": password });
    expect(after.services).toEqual(w.old.services);
    expect(await pending(w)).toBeUndefined();
    const record = await readArtifact("credentials", credentialsRecordFile(w.deps.paths));
    expect(record.environments.staging?.["grant:laptop/cache"]).toEqual({
      rotatedAt: NOW.toISOString(),
      generation: 2,
    });
    // Shown once: only in the result, never in any output, audit entry, approval or command.
    expect(w.deps.reporter.text()).toContain("The connection details are shown only now.");
    expectNoValue(w, [old, password]);
  });

  it("keeps both passwords after a failed run, then puts the old one back with --undo", async () => {
    const { w, old, cache } = await granted();
    w.servers.app.fail.set("rotate", {
      exitCode: 1,
      stderr: "The rotation stopped at step 3 of 6.",
    });

    const error = await failure(
      rotateDeviceLogin(w.deps, w.plan, { device: "laptop", service: cache }, serversOf(w)),
    );
    expect(error.hint).toContain("`opscrew rotate grant:laptop/cache --undo`");
    const kept = await pending(w);
    expect(kept?.names).toEqual(["grant:laptop/cache"]);
    expect(kept?.grants?.["laptop/cache"]?.old).toBe(old);
    expect(w.github.variable).toBeDefined();

    const undone = await rotateDeviceLogin(
      w.deps,
      w.plan,
      { device: "laptop", service: cache },
      { ...serversOf(w), undo: true },
    );

    expect(undone.password).toBeUndefined();
    expect(w.log.slice(-4)).toEqual([
      "github secret OPSCREW_STAGING_APP_ENV",
      "github secret OPSCREW_STAGING_SERVICE_CACHE_ENV",
      "app undo",
      "github resume",
    ]);
    expect(secret(w, "SERVICE_CACHE_ENV")).toContain(sha256(old));
    const after = JSON.parse(await readFile(generatedValuesFile(w.deps), "utf8"));
    expect(after.grants).toEqual({ "laptop/cache": old });
    expect(await pending(w)).toBeUndefined();
    expect(w.github.variable).toBeUndefined();
    expectNoValue(w, [old, kept?.grants?.["laptop/cache"]?.new as string], error);
  });
});

// Only the app's server reaches those copies (100, T10020): its `rotate.sh` gives them the new
// settings there, and its program brings each to them.
describe("with copies on servers created on demand (100, T10020)", () => {
  const { appEnv, workerDbEnv } = CREATED_ENV_SECRETS;
  const SET = ".controllers/created";

  /** `plan` deployed with those copies, and their settings with some values. */
  async function onDemand(base: DeployPlan, options?: Parameters<typeof withCreatedCopies>[1]) {
    const w = await world(base);
    const plan = withCreatedCopies(w.plan, options);
    const settings = async (values: Generated) =>
      copyEnvSecrets(plan, await assembleAppEnv({ plan, previous: values, dotenvText: w.dotenv }));
    const old = await settings(w.old);
    w.servers.app.createdEnv.set("app.env", old[appEnv] as string);
    const run = (names: readonly string[], o: { undo?: boolean } = {}) =>
      rotateServices(w.deps, plan, names, { ...serversOf(w), ...o });
    return { w, plan, old, settings, run };
  }

  it("gives them the new values once app has them, and drops the old ones after that", async () => {
    const { w, settings, old, run } = await onDemand(splitStagingPlan());
    const result = await run(["db"]);

    expect(w.log.filter((line) => !line.startsWith("github secret"))).toEqual([
      "github pause",
      "app hold",
      "data hold",
      "data begin",
      "app begin",
      "app brings the created copies",
      "app finish",
      "data finish",
      "github resume",
    ]);
    const fresh = await settings(await generated(w));
    expect(fresh[appEnv]).not.toBe(old[appEnv]);
    expect(secret(w, "POOL_APP_ENV")).toBe(fresh[appEnv]);
    expect(w.github.secrets.has("/OPSCREW_STAGING_POOL_WORKER_DB_ENV")).toBe(false);
    const input = readInput(w.servers.app.runs[0] as ScriptRun, ["app.env", `${SET}/app.env`]);
    expect(input.files[`${SET}/app.env`]).toBe(fresh[appEnv]);

    const [request] = w.handler.requests.filter((r) => r.kind === "remote-exec");
    expect(request?.planHash).toBe(result.hash);
    expect(request?.details).toContain("OPSCREW_STAGING_POOL_APP_ENV");
    expect(request?.details).toContain(
      "On the servers created on demand (web-9 and job-9), through the app's server: each copy there started again with the new env files, one after the other. One that can't be reached doesn't stop the rotation: it gets no requests, and the app's server deletes it once it was silent for 3 minutes, or for 30 when there are others made on demand and none of them answers either.",
    );
    expectNoValue(w, [w.old.dbPassword as string, (await generated(w)).dbPassword as string]);
  });

  it("gives their workers PostgreSQL's own new password beside its pooler", async () => {
    const base = splitStagingPlan();
    const pooled = DeployPlanSchema.parse({
      ...base,
      services: base.services.map((s) =>
        s.name === "db" ? { ...s, options: { logins: "separate", pooler: "pgbouncer" } } : s,
      ),
    });
    const { w, settings, old, run } = await onDemand(pooled);
    w.servers.app.createdEnv.set("worker.db.env", old[workerDbEnv] as string);
    await run(["db"]);
    const fresh = await settings(await generated(w));
    expect(fresh[workerDbEnv]).not.toBe(old[workerDbEnv]);
    expect(secret(w, "POOL_WORKER_DB_ENV")).toBe(fresh[workerDbEnv]);
    const files = ["app.env", "worker.db.env", `${SET}/app.env`, `${SET}/worker.db.env`];
    const input = readInput(w.servers.app.runs[0] as ScriptRun, files);
    expect(input.files[`${SET}/app.env`]).toBe(fresh[appEnv]);
    expect(input.files[`${SET}/worker.db.env`]).toBe(fresh[workerDbEnv]);
  });

  it("finishes without a server that doesn't answer, and says which one and what it may still hold", async () => {
    const { w, run } = await onDemand(splitStagingPlan());
    w.servers.app.brings = {
      exitCode: 1,
      stdout:
        "warning: The server web-9 doesn't answer, and it isn't on this release. app deletes it once it was silent for 3 minutes, or for 30 when there are others made on demand and none of them answers either. It gets no requests.\nThe worker mailer on job-9 runs this release now.\n",
      stderr: "",
    };
    await run(["db"]);
    expect(await pending(w)).toBeUndefined();
    expect(w.log.slice(-3)).toEqual(["app finish", "data finish", "github resume"]);
    const said = w.deps.reporter.text();
    expect(said).toContain("The server web-9 doesn't answer, and it isn't on this release.");
    expect(said).toContain(
      "Until the app's server updates or deletes it, such a server may hold the old values, which no longer work.",
    );
  });

  it("goes on when the app's server doesn't say what became of them", async () => {
    for (const brings of [
      { exitCode: 255, stdout: "", stderr: "" },
      new Error("connection reset"),
    ]) {
      const { w, run } = await onDemand(splitStagingPlan());
      w.servers.app.brings = brings;
      await run(["db"]);
      expect(await pending(w)).toBeUndefined();
      expect(w.deps.reporter.text()).toContain(
        "OpsCrew doesn't know whether each copy on a created server runs on the new settings: the app's server didn't say. It looks at them again every minute, and a copy it can't update gets no requests or new jobs.",
      );
    }
  });

  it("puts their old values back with --undo, once every service has them again", async () => {
    const { w, old, run } = await onDemand(splitStagingPlan());
    w.servers.app.fail.set("begin", { exitCode: 1, stderr: "The rotation stopped at step 5." });
    await failure(run(["db"]));
    expect(w.log).not.toContain("app brings the created copies");
    w.log.length = 0;
    await run(["db"], { undo: true });
    expect(w.log.filter((line) => !line.startsWith("github secret"))).toEqual([
      "github pause",
      "app undo",
      "data undo",
      "app brings the created copies",
      "github resume",
    ]);
    expect(secret(w, "POOL_APP_ENV")).toBe(old[appEnv]);
  });

  it("changes nothing while a pool that left the plan is half way through its removal", async () => {
    const w = await world(splitStagingPlan());
    await writePoolRecord(w.deps.paths, poolRecordFor(w.plan));
    expect(await failure(rotateServices(w.deps, w.plan, ["db"], serversOf(w)))).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("copies there would keep the old values. Nothing was"),
      hint: expect.stringMatching(/^Run `opscrew provision.*it deletes them.*rotate.* again\.$/),
    });
    expect(w.log).toEqual([]);
    expect(w.handler.requests).toEqual([]);
    expect(await pending(w)).toBeUndefined();
  });

  // `rotate.sh` moves the set in two steps, and copes with a cut between them: so must this computer.
  it.each([
    ["the one rotate.sh kept, after a cut while it moved the new one in", ".rotate/created"],
    ["the last upload's, after a removal elsewhere before rotate.sh kept one", "created"],
  ])("goes on without the set that goes to the copies, by %s", async (_what, dir) => {
    for (const undo of [false, true]) {
      const { w, old, settings, run } = await onDemand(splitStagingPlan());
      w.servers.app.fail.set("begin", { exitCode: 1, stderr: "The rotation stopped at step 4." });
      await failure(run(["db"]));
      const began = (await pending(w)) as PendingRotation;
      w.servers.app.createdEnv.clear();
      w.servers.app.otherCreatedEnv.set(`${dir}/app.env`, old[appEnv] as string);
      await run(["db"], { undo });
      expect(await pending(w)).toBeUndefined();
      expect(w.log.at(-1)).toBe("github resume");
      const now = undo ? old : await settings(await generated(w));
      expect(now[appEnv]?.includes(began.services.db?.password?.new as string)).toBe(!undo);
      expect(secret(w, "POOL_APP_ENV")).toBe(now[appEnv]);
    }
  });

  it("does so for a device's own login and the app's own secrets too", async () => {
    const w = await world(grantedPlan());
    const login = randomBytes(16).toString("hex");
    await recordGeneratedEntries(w.deps, "grants", { "laptop/cache": login });
    const plan = withCreatedCopies(w.plan, { worker: false });
    const env = await assembleAppEnv({ plan, previous: w.old, dotenvText: w.dotenv });
    const settings = copyEnvSecrets(plan, env)[appEnv] as string;
    const cut = () => {
      w.servers.app.createdEnv.clear();
      w.servers.app.otherCreatedEnv.set(".rotate/created/app.env", settings);
    };
    const both = [
      (undo: boolean) =>
        rotateGrant(w.deps, plan, "laptop", "cache", { servers: { ...serversOf(w), undo } }),
      (undo: boolean) =>
        rotateServices(w.deps, plan, ["app:SESSION_SECRET"], { ...serversOf(w), undo }),
    ];
    for (const rotate of both) {
      for (const undo of [true, false]) {
        w.servers.app.state = "none";
        w.servers.app.createdEnv.set("app.env", settings);
        for (const action of ["rotate", "begin"]) {
          w.servers.app.fail.set(action, { exitCode: 1, stderr: "It stopped at step 4." });
        }
        await failure(rotate(false));
        w.servers.app.fail.clear();
        expect(await pending(w)).toMatchObject({ step: "started" });
        cut();
        await rotate(undo);
        expect(await pending(w)).toBeUndefined();
        if (undo) expect(secret(w, "POOL_APP_ENV")).toBe(settings);
      }
    }
  });

  it("changes nothing before a deploy gave them their settings", async () => {
    const { w, run } = await onDemand(splitStagingPlan());
    w.servers.app.createdEnv.clear();
    // What an earlier rotation or an upload left says nothing of what the copies run with now.
    for (const dir of [".rotate/created", "created"]) {
      w.servers.app.otherCreatedEnv.set(`${dir}/app.env`, "OLD=1\n");
    }
    const error = await failure(run(["db"]));
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "The app's server has no .controllers/created/app.env in the app's folder (each deploy writes it), so OpsCrew can't give the app its new values. Nothing was changed.",
    });
    expect(w.handler.requests).toEqual([]);
    expect(await pending(w)).toBeUndefined();
  });

  it("follows a whole-server restore of app, whose snapshot may be from before those copies", async () => {
    for (const [had, moved] of [
      [true, false],
      [true, true],
      [false, false],
    ]) {
      const { w, plan, old } = await onDemand(splitStagingPlan());
      if (!had || moved) w.servers.app.createdEnv.clear();
      // Its own rotation was cut off while it moved the set.
      if (moved)
        w.servers.app.otherCreatedEnv.set(".rotate/created/app.env", old[appEnv] as string);
      const cache = plan.services.filter((s) => s.name === "cache");
      const pair = { old: w.old.services.cache?.password as string, new: hex() };
      await rotateOnServer(
        w.deps,
        plan,
        {
          server: APP_SERVER,
          steps: serviceSteps(plan, cache),
          values: { names: ["cache"], services: { cache: { password: pair } } },
          hash: sha256("restore"),
          again: "opscrew restore",
          appEnv: w.servers.app.appEnv,
        },
        { remote: serversOf(w).remote },
      );
      const [run] = w.servers.app.runs as [ScriptRun];
      if (had) {
        expect(w.log).toEqual(["app begin", "app brings the created copies", "app finish"]);
        const files = ["app.env", "cache.env", `${SET}/app.env`];
        expect(readInput(run, files).files[`${SET}/app.env`]).toBe(
          (old[appEnv] as string).replaceAll(pair.old, pair.new),
        );
      } else {
        expect(w.log).toEqual(["app begin", "app finish"]);
        expect(run.script).not.toContain(SET);
      }
    }
  });

  it("rotates a device's own login, which no created copy has", async () => {
    const w = await world(grantedPlan());
    const old = randomBytes(16).toString("hex");
    await recordGeneratedEntries(w.deps, "grants", { "laptop/cache": old });
    const plan = withCreatedCopies(w.plan, { worker: false });
    const env = await assembleAppEnv({ plan, previous: w.old, dotenvText: w.dotenv });
    const settings = copyEnvSecrets(plan, env)[appEnv] as string;
    w.servers.app.createdEnv.set("app.env", settings);
    const result = await rotateGrant(w.deps, plan, "laptop", "cache", { servers: serversOf(w) });
    expect(result.connection?.password).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(secret(w, "POOL_APP_ENV")).toBe(settings);
    expect(await pending(w)).toBeUndefined();
  });

  it("strips environment.encryptedEnvFile keys from GitHub and local app_values.json during rotation while keeping them on the server, and aborts if unreadable (116, B1)", async () => {
    const base = stagingPlan([{ kind: "postgres", name: "db" }]);
    const encryptedPlan = DeployPlanSchema.parse({
      ...base,
      environment: {
        ...base.environment,
        runner: "server",
        encryptedEnvFile: ".env.production",
      },
    });
    const decryptedSecret = fakeSecret("stripe-live-key", "rotate-b1");
    const deployedOnlySecret = fakeSecret("stripe-live-key", "rotate-m1-sendgrid");
    const w = await world(encryptedPlan);
    await writeAppValues(w.deps, encryptedPlan, { app: { EXTRA_OPT: "kept" }, build: {} });
    // Live server app.env holds OpsCrew's rotated DB URL, STRIPE_SECRET_KEY (in local checkout),
    // and SENDGRID_KEY (added by a teammate and deployed, missing from this checkout's .env.production).
    w.servers.app.appEnv = `${w.servers.app.appEnv}STRIPE_SECRET_KEY=${decryptedSecret}\nSENDGRID_KEY=${deployedOnlySecret}\n`;

    // 1. Missing .encrypted-env-names on the server stops BEFORE pausing deploys, recording pending
    //    state, changing GitHub secrets, or running on the server (M1).
    const beforeSecrets = new Map(w.github.secrets);
    await writeFile(
      join(w.deps.paths.root, ".env.production"),
      sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("rot-stripe") }),
    );
    await expect(w.run(["db"])).rejects.toThrow(/\.encrypted-env-names.*Deploy the app first/s);
    expect(w.github.secrets).toEqual(beforeSecrets);
    expect(w.github.variable).toBeUndefined();
    expect(await pending(w)).toBeUndefined();
    expect(w.servers.app.runs).toHaveLength(0);

    // 2. Missing local encryptedEnvFile also aborts BEFORE pausing deploys, recording pending state,
    //    or storing ANY secret in GitHub (B1, M1).
    w.servers.app.encryptedNames = "SENDGRID_KEY\nSTRIPE_SECRET_KEY\n";
    await rm(join(w.deps.paths.root, ".env.production"));
    await expect(w.run(["db"])).rejects.toThrow(".env.production does not exist");
    expect(w.github.secrets).toEqual(beforeSecrets);
    expect(w.github.variable).toBeUndefined();
    expect(await pending(w)).toBeUndefined();
    expect(w.servers.app.runs).toHaveLength(0);

    // 3. A checkout whose .env.production lacks SENDGRID_KEY that the last deploy decrypted: it is
    //    stale, or the value moved into OpsCrew's own since. The rotation can't tell, so it stops.
    await writeFile(
      join(w.deps.paths.root, ".env.production"),
      sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("rot-stripe") }),
    );
    await expect(w.run(["db"])).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/SENDGRID_KEY is gone.*Git host's deploy secrets/s),
      hint: expect.stringContaining("Push .env.production and let its deploy finish"),
    });
    expect(w.github.secrets).toEqual(beforeSecrets);
    expect(w.github.variable).toBeUndefined();
    expect(await pending(w)).toBeUndefined();
    expect(w.servers.app.runs).toHaveLength(0);

    // 4. With the deployed file, the rotation drops both names from GitHub OPSCREW_STAGING_APP_ENV and
    //    the local app_values.json, and keeps both secrets in the server's app.env (B1, M1). A name
    //    no deploy brought to the server yet doesn't stop it: there is no value to lose.
    await writeFile(
      join(w.deps.paths.root, ".env.production"),
      sopsDotenv({
        STRIPE_SECRET_KEY: sopsValue("rot-stripe"),
        SENDGRID_KEY: sopsValue("rot-sendgrid"),
        NOT_DEPLOYED_KEY: sopsValue("rot-new"),
      }),
    );
    await w.run(["db"]);
    const storedAppEnv = secret(w, "APP_ENV") ?? "";
    expect(storedAppEnv).toContain("DATABASE_URL=");
    expect(storedAppEnv).not.toContain("STRIPE_SECRET_KEY");
    expect(storedAppEnv).not.toContain(decryptedSecret);
    expect(storedAppEnv).not.toContain("SENDGRID_KEY");
    expect(storedAppEnv).not.toContain(deployedOnlySecret);
    const recorded = await readAppValues(w.deps);
    expect(recorded?.app.DATABASE_URL).toBeDefined();
    expect(recorded?.app.STRIPE_SECRET_KEY).toBeUndefined();
    expect(recorded?.app.SENDGRID_KEY).toBeUndefined();
    expect(JSON.stringify(recorded ?? {})).not.toContain(decryptedSecret);
    expect(JSON.stringify(recorded ?? {})).not.toContain(deployedOnlySecret);
    // Server's own app.env kept both decrypted secrets intact across the rotation!
    const [run] = w.servers.app.runs as [ScriptRun];
    const serverAppEnv = readInput(run, ["app.env", "db.env"]).files["app.env"];
    expect(serverAppEnv).toContain(`STRIPE_SECRET_KEY=${decryptedSecret}`);
    expect(serverAppEnv).toContain(`SENDGRID_KEY=${deployedOnlySecret}`);
  });

  it("stops from a checkout whose plan has no environment.encryptedEnvFile while the server has names (116, review of #712)", async () => {
    const w = await world(stagingPlan([{ kind: "postgres", name: "db" }]));
    const decrypted = fakeSecret("stripe-live-key", "rotate-no-setting");
    const own = w.servers.app.appEnv;
    w.servers.app.appEnv = `${own}SENDGRID_KEY=${decrypted}\n`;
    w.servers.app.encryptedNames = "SENDGRID_KEY\n";
    const before = new Map(w.github.secrets);
    await expect(w.run(["db"])).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("has no environment.encryptedEnvFile"),
      hint: expect.stringMatching(/Pull the latest version.*deploy the app first/s),
    });
    expect(w.github.secrets).toEqual(before);
    expect(w.github.variable).toBeUndefined();
    expect(await pending(w)).toBeUndefined();
    expect(w.servers.app.runs).toHaveLength(0);

    // Once a deploy without the setting took the names away, it rotates.
    w.servers.app.encryptedNames = undefined;
    w.servers.app.appEnv = own;
    await w.run(["db"]);
    expect(secret(w, "APP_ENV")).not.toContain(decrypted);
    expect(w.servers.app.runs).toHaveLength(1);
  });
});
