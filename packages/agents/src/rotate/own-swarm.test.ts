// Feature 113, T11305 (#631): the services' and the app's own secrets rotated on the user's own
// Docker Swarm over SSH, against a manager that runs the stack the last deploy sent it.
import { readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { exists, OpsCrewError, sha256Hex } from "@opscrew/core";
import { IMAGES, serviceSpec, swarmAppVariable } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  type PlanService,
  readArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordOwnSwarmPin } from "../own/swarm";
import { provisionOwnSwarm } from "../provision/own-swarm";
import type { OwnSwarmRepository } from "../provision/own-swarm-repository";
import { recordOwnServer } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import {
  createProject,
  createTestPhaseDeps,
  ED25519,
  ED25519_FINGERPRINT,
  FakeSwarmManager,
  OWN_IPV4,
  ownSwarmPlan,
  projectRunner,
  ScriptedApprovalHandler,
  type TestPhaseDeps,
} from "../testing";
import { FakeSwarmStack } from "./__fixtures__/swarm-stack";
import { type RotateServicesOptions, rotateServices } from "./server";
import { pendingRotationFile } from "./values-pending";

/** The manager the data is on, as {@link FakeSwarmManager} names itself, and another node. */
const NODE = "a".repeat(25);
const OTHER = "b".repeat(25);
const IMAGE = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
/** The connector's exit codes of a stack another deploy or rotation has. */
const [ANOTHER_DEPLOY, HELD] = [4, 7];
const HOLD = /^rotation [0-9a-f]{64}$/;

function service(name: string, kind: PlanService["kind"]) {
  const spec = serviceSpec(kind);
  return {
    name,
    kind,
    version: spec.defaultVersion,
    memoryMb: spec.memory.defaultMb,
    enabled: true,
    options: kind === "valkey" ? { mode: "cache" } : {},
    reason: "The app uses it.",
    licence: spec.licence.id,
  };
}

/**
 * The app on the user's own Swarm with three copies, which may take two minutes to start, and a
 * worker with two; PostgreSQL (a swap, with a one-time setup, so every deploy has a run number),
 * Valkey (both values for a while) and Meilisearch (a restart). Without `extensions` it has no such
 * setup, and no run number.
 */
function plan(env: DeployPlan["app"]["env"] = [], extensions = ["pg_trgm"]): DeployPlan {
  const base = ownSwarmPlan();
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, replicas: 3, env: [...base.app.env, ...env] },
    deploy: { ...base.deploy, strategy: "rolling", healthTimeoutSeconds: 120 },
    services: [
      ...base.services.map((each) =>
        each.kind === "postgres" ? { ...each, options: { extensions } } : each,
      ),
      service("cache", "valkey"),
      service("search", "meilisearch"),
    ],
    processes: {
      ...base.processes,
      workers: [{ name: "jobs", command: "node dist/worker.js", source: "library", count: 2 }],
    },
  });
}

/** The words of a command line whose every word is quoted for the shell. */
function wordsOf(line: string): string[] {
  return [...line.matchAll(/(?:'[^']*'|\\')+/g)].map(([word]) =>
    word.replace(/'([^']*)'|\\'/g, (_, inner?: string) => inner ?? "'"),
  );
}

interface FakeService {
  ID: string;
  Spec: { Name: string; TaskTemplate: unknown; Mode: { Replicated: { Replicas: number } } };
  UpdateStatus?: { State: string };
}

interface FakeTask {
  ID: string;
  ServiceID: string;
  Spec: unknown;
  Status: { State: string; ContainerStatus?: { ExitCode: number } };
}

/** The Swarm's manager: {@link FakeSwarmManager}, whose services run as a {@link FakeSwarmStack}. */
class Manager {
  readonly base = new FakeSwarmManager();
  /** What the hold on the app says; undefined without one. */
  held: string | undefined;
  /** The last rotation that ended, as its release wrote it down. */
  rotated = "";
  /** Each command run in a container, and the hold then. */
  readonly execs: { service: string; id: string; held: string | undefined }[] = [];
  /** Each stack file sent, with its values and the hold then. */
  readonly deploys: {
    file: string;
    content: string;
    values: Record<string, string>;
    held: string | undefined;
  }[] = [];
  /** The generation of each service's values, as the app's snapshots name it. */
  readonly generations = new Map<string, number>();
  /** Every command line SSH got. */
  readonly commands: string[] = [];
  /** Whether the services' images can't be read. */
  unreadable = false;
  #stack: FakeSwarmStack | undefined;

  constructor(private readonly plan: DeployPlan) {}

  /** The app's stack, once it was deployed. */
  get stack(): FakeSwarmStack {
    if (this.#stack === undefined) throw new Error("Nothing was deployed yet.");
    return this.#stack;
  }

  readonly remote: RemoteExec = {
    host: OWN_IPV4,
    run: async (command, options) => {
      this.commands.push(command);
      const script = /^sh -c '([\s\S]*)'$/.exec(command)?.[1]?.replaceAll("'\\''", "'") ?? "";
      const own = this.#own(script, String(options?.input ?? ""));
      if (own !== undefined) return own;
      const answer = await this.base.remote.run(command, options);
      if (answer.exitCode === 0) this.#follow(script, String(options?.input ?? ""));
      return answer;
    },
  };

  /** The answer to a script about the stack's services or the hold; undefined for any other. */
  #own(script: string, input: string): CommandResult | undefined {
    const param = (name: string) => new RegExp(`^${name}='([^']*)'$`, "m").exec(script)?.[1];
    const said = (stdout: string, exitCode = 0): CommandResult => ({
      exitCode,
      stdout,
      stderr: "",
      timedOut: false,
    });
    const holder = param("HOLDER");
    // The guard of everything that changes the stack.
    if (param("LAST_RUN") !== undefined && this.held !== undefined && this.held !== holder) {
      return said("", HELD);
    }
    if ((param("ROTATED") ?? this.rotated) !== this.rotated) return said("", ANOTHER_DEPLOY);
    const file = (path: string) => this.base.files.get(path);
    const stack = this.#stack;
    switch (/^# opscrew-host: (\S+)$/m.exec(script)?.[1]) {
      case "swarm-files":
        return said(
          (param("FILES") ?? "")
            .split(" ")
            .filter((path) => file(path) !== undefined)
            .map((path) => `${sha256Hex(file(path) ?? "")} ${path}\n`)
            .join(""),
        );
      case "swarm-hold": {
        const digests = (param("FILES") ?? "").split(" ").filter((word) => word !== "");
        const same = digests.every(
          (sha256, i) => i % 2 === 1 || sha256 === sha256Hex(file(digests[i + 1] ?? "") ?? ""),
        );
        return same ? undefined : said("", ANOTHER_DEPLOY);
      }
      case "swarm-unhold":
        if (this.held !== undefined && this.held === holder) {
          this.rotated = `${holder} ${this.deploys.length}`;
          this.held = undefined;
        }
        return said("");
      case "swarm-versions":
        return this.unreadable ? said("", 1) : undefined;
      case "swarm-generation":
        if (this.held !== holder) return said("", HELD);
        this.generations.set(param("SERVICE") ?? "", Number(param("GENERATION")));
        return said("");
      case "swarm-rotated":
        return said(this.rotated === "" ? "" : `${this.rotated}\n`);
      case "swarm-state":
        return stack && said(this.#state(stack));
      case "swarm-service-env":
        return stack && said(this.#environments(stack));
      case "swarm-start-command": {
        const start = this.#container(param)?.start;
        return said(start === undefined ? "" : JSON.stringify(start));
      }
      case "swarm-exec": {
        if (this.held !== holder) return said("", HELD);
        const container = this.#container(param);
        if (container === undefined) return said("none\n");
        const [from = "", to = ""] = input
          .split("\n")
          .map((line) => Buffer.from(line, "base64").toString("utf8"));
        const line = /^docker exec .*?"\$_id" ([\s\S]*) < \/dev\/null /m.exec(script)?.[1] ?? "";
        this.execs.push({ service: container.name, id: container.id, held: this.held });
        const env = { OPSCREW_OLD: from, OPSCREW_NEW: to };
        return said(`exit ${this.stack.exec(container.id, wordsOf(line), env)}\n`);
      }
      default:
        return undefined;
    }
  }

  /** What a script the base accepted changes of the stack or the hold. */
  #follow(script: string, input: string): void {
    const param = (name: string) => new RegExp(`^${name}='([^']*)'$`, "m").exec(script)?.[1] ?? "";
    if (script.includes("# opscrew-host: swarm-hold\n")) this.held = param("HOLDER");
    if (!script.includes("# opscrew-host: swarm-deploy\n")) return;
    const values = Object.fromEntries(
      input
        .split("\n")
        .filter((line) => line.includes("\t"))
        .map((line) => line.split("\t"))
        .map(([name = "", value = ""]) => [name, Buffer.from(value, "base64").toString("utf8")]),
    );
    const path = param("STACK_FILE");
    const content = this.base.files.get(path) ?? "";
    this.deploys.push({ file: basename(path), content, values, held: this.held });
    this.#stack ??= new FakeSwarmStack(this.plan, content, [NODE, OTHER]);
    this.#stack.deploy(values, content);
  }

  /** The running container the script's labels name, and how the catalog starts it. */
  #container(param: (name: string) => string | undefined) {
    const found = this.stack
      .containers()
      .find(
        ({ running, swarm }) =>
          running &&
          swarm.stack === param("STACK_NAME") &&
          swarm.service === param("SERVICE") &&
          swarm.node === param("NODE_ID"),
      );
    if (found === undefined) return undefined;
    const name = this.stack.serviceOf(found.id);
    const each = this.plan.services.find((one) => one.name === name) as PlanService;
    const spec = serviceSpec(each.kind);
    const ctx = { plan: this.plan, service: each, secretRef: () => "" };
    const start = [spec.command?.(ctx) ?? null, spec.entrypoint?.(ctx) ?? null];
    return { id: found.id, name, start };
  }

  #environments(stack: FakeSwarmStack): string {
    return [...stack.services]
      .map(([name, { env }]) =>
        JSON.stringify({
          name: `${stack.name}_${name}`,
          env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
        }),
      )
      .join("\n");
  }

  #state(stack: FakeSwarmStack): string {
    const services = stack.answer("services") as FakeService[];
    const tasks = stack.answer("tasks") as FakeTask[];
    const digest = (settings: unknown) => sha256Hex(JSON.stringify(settings));
    const lines = services.flatMap(({ ID, Spec, UpdateStatus }) => {
      const env = stack.services.get(Spec.Name.slice(stack.name.length + 1))?.env ?? {};
      return [
        `service ${JSON.stringify({
          name: Spec.Name,
          replicas: Spec.Mode.Replicated.Replicas,
          update: UpdateStatus?.State ?? "",
          run: env.OPSCREW_RUN ?? "",
          release: env.OPSCREW_RELEASE ?? "",
        })}`,
        `spec ${digest(Spec.TaskTemplate)}`,
        ...tasks
          .filter(({ ServiceID }) => ServiceID === ID)
          .flatMap((task) => [
            `task ${JSON.stringify({
              id: task.ID.slice("task".length).padStart(25, "0"),
              state: task.Status.State,
              exit: task.Status.ContainerStatus?.ExitCode ?? null,
              error: "",
            })}`,
            `made ${digest(task.Spec)}`,
          ]),
      ];
    });
    return [...lines, "end"].join("\n");
  }
}

interface World {
  deps: TestPhaseDeps;
  handler: ScriptedApprovalHandler;
  plan: DeployPlan;
  manager: Manager;
  /** The approvals the deploy asked before the rotation. */
  provisioned: number;
  sleep: (ms: number) => Promise<void>;
  /** The values each service had before, by `<service>/<secret>`. */
  old: Map<string, string>;
  provision(): Promise<unknown>;
  rotate(names: readonly string[], options?: { undo?: boolean }): ReturnType<typeof rotateServices>;
}

/** The app deployed to the user's own Swarm, then rotations over the same SSH. */
async function world(p = plan()): Promise<World> {
  const { root } = await createProject(p);
  const handler = new ScriptedApprovalHandler();
  const deps = await createTestPhaseDeps({
    root,
    env: { ...process.env, OPSCREW_HOME: join(root, ".home-opscrew") },
    runner: projectRunner(`ssh-ed25519 ${ED25519}`),
    approvalHandler: handler,
  });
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
  const manager = new Manager(p);
  const own = { remote: () => manager.remote };
  const repository: OwnSwarmRepository = {
    image: IMAGE,
    build: undefined,
    private: false,
    write: async () => undefined,
    publish: async () => ({
      branch: "opscrew/deploy-setup",
      base: "main",
      published: true,
      pushed: true,
      storedNow: false,
    }),
  };
  const w: World = {
    deps,
    handler,
    plan: p,
    manager,
    provisioned: 0,
    sleep: async () => undefined,
    old: new Map(),
    async provision() {
      const now = await readArtifact("plan", deps.paths.files.plan);
      const services = { own, sleep: async () => undefined };
      return provisionOwnSwarm(deps, now, { services }, repository);
    },
    rotate: (names, { undo = false } = {}) =>
      rotateServices(deps, p, names, {
        // GitHub has no part in it: any use of it would fail here.
        github: {} as RotateServicesOptions["github"],
        own,
        sleep: w.sleep,
        undo,
      }),
  };
  await w.provision();
  w.provisioned = handler.requests.length;
  w.old = await current(w);
  return w;
}

/** The services' kept values, by `<service>/<secret>`. */
async function current(w: World): Promise<Map<string, string>> {
  const kept = JSON.parse(await readFile(generatedValuesFile(w.deps), "utf8")) as {
    dbPassword: string;
    services: Record<string, Record<string, string>>;
  };
  return new Map([
    ["db/password", kept.dbPassword],
    ["cache/password", kept.services.cache?.password as string],
    ["search/master-key", kept.services.search?.["master-key"] as string],
  ]);
}

/** The new values of the unfinished rotation, by `<service>/<secret>`. */
async function pendingNew(w: World): Promise<Map<string, string>> {
  const pending = JSON.parse(await readFile(pendingRotationFile(w.deps), "utf8")) as {
    services: Record<string, Record<string, { new: string }>>;
  };
  return new Map(
    Object.entries(pending.services).flatMap(([name, secrets]) =>
      Object.entries(secrets).map(([secret, pair]) => [`${name}/${secret}`, pair.new]),
    ),
  );
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

/** The approvals the rotations asked (after the deploy's). */
const rotationRequests = (w: World) => w.handler.requests.slice(w.provisioned);

/** Everything runs on `values` alone, each copy and each data service, and no hold is left. */
function expectOn(w: World, values: Map<string, string>, gone: Map<string, string>) {
  const { stack } = w.manager;
  expect(stack.running("app")).toHaveLength(3);
  expect(stack.running("jobs")).toHaveLength(2);
  const settings = [...stack.services.values()].map(({ env }) => env);
  const held = JSON.stringify([stack.running(), settings]);
  for (const [key, value] of values) {
    expect(held).toContain(value);
    const lost = gone.get(key);
    if (lost !== undefined) expect(held).not.toContain(lost);
    expect([...(stack.accepts.get(key.split("/")[0] as string) ?? [])]).toEqual([value]);
  }
  expect(stack.dropped).toEqual([]);
  expect(w.manager.held).toBeUndefined();
}

/** No value on a command line, in a file on the manager, an output, an audit entry or an approval. */
function expectNoValue(w: World, values: Iterable<string>) {
  const seen = [
    ...w.manager.commands,
    ...w.manager.base.files.values(),
    w.deps.reporter.text(),
    JSON.stringify(w.deps.audit.entries),
    JSON.stringify(w.handler.requests),
  ].join("\n");
  for (const value of values) {
    expect(seen).not.toContain(value);
    expect(seen).not.toContain(Buffer.from(value, "utf8").toString("base64"));
  }
}

/**
 * Ends the next run as a killed process: before its unit number `units` (from 0), or with `inside`,
 * at its first wait in it. Returns what the unit is once it was reached.
 */
function kill(w: World, units: number, inside = false): { at?: string } {
  const killed: { at?: string } = {};
  const { reporter } = w.deps;
  const { sleep } = w;
  const step = reporter.step.bind(reporter);
  let seen = 0;
  reporter.step = (message) => {
    if (message.endsWith(" on your Docker Swarm")) {
      if (seen === units) {
        killed.at = message;
        reporter.step = step;
        if (!inside) throw new Error("killed");
      }
      seen += 1;
    }
    step(message);
  };
  w.sleep = async () => {
    if (!inside || killed.at === undefined) return;
    w.sleep = sleep;
    throw new Error("killed");
  };
  return killed;
}

/** The values the stack was last sent with, by its variables. */
const lastSent = (w: World) => w.manager.deploys.at(-1)?.values ?? {};

/** Someone sends the stack by hand with `values`, and Swarm replaces what that changes. */
function sendByHand(w: World, values: Record<string, string>) {
  const { stack } = w.manager;
  stack.deploy(values);
  for (let i = 0; i < 5; i += 1) stack.tick();
  // What that cost the app's copies is not the rotation's doing.
  stack.dropped.length = 0;
}

describe("rotateServices on the user's own Docker Swarm (#631)", () => {
  const NAMES = ["db", "cache", "search"];
  /** The rounds, as the reporter names them. */
  const ROUNDS = [
    "Starting search again with the new value on your Docker Swarm",
    "Switching the app to the new values on your Docker Swarm",
    "Starting db and cache again with the new value on your Docker Swarm",
  ];

  it("one approval covers every round, and the old value is dropped once no copy has it", async () => {
    const w = await world();
    const { manager } = w;
    const before = manager.deploys.length;
    const result = await w.rotate(NAMES);

    const requests = rotationRequests(w);
    expect(requests.map(({ kind }) => kind)).toEqual(["remote-exec"]);
    expect(requests[0]?.planHash).toBe(result.hash);
    const details = requests[0]?.details ?? "";
    expect(details).toMatch(/The Swarm plan's hash: [0-9a-f]{64}\./);
    expect(details).toContain(
      "3 times: starting search again with the new value, switching the app to the new values and starting db and cache again with the new value.",
    );
    expect(details).toContain(
      "cache (Valkey, password): it accepts the old and the new value while the app's copies switch, and is started again with its new value once every copy of the app runs on it",
    );

    // Three copies, replaced one after another, a minute each and the two it may take to start.
    expect(details).toContain(
      "db (PostgreSQL, password): a short swap; from its change on, a copy of the app not yet replaced can't open a new connection to it; replacing every copy takes up to about 9 minutes.",
    );
    expect(details).toContain(
      "its open connections close. From then on, a copy of the app not yet replaced can't open a new connection to it; replacing every copy takes up to about 9 minutes.",
    );

    // Each round's values: the services that start anew, then the app, then the rest.
    const now = await current(w);
    const side = (text: string | undefined, key: string) =>
      text?.includes(now.get(key) as string)
        ? "new"
        : text?.includes(w.old.get(key) as string)
          ? "old"
          : "neither";
    expect(
      manager.deploys.slice(before).map(({ file, values }) => ({
        file,
        search: side(values.OPSCREW_SVC_SEARCH_MASTER_KEY, "search/master-key"),
        app: side(values[swarmAppVariable("DATABASE_URL")], "db/password"),
        db: side(values.OPSCREW_DB_PASSWORD, "db/password"),
        cache: side(values.OPSCREW_SVC_CACHE_PASSWORD, "cache/password"),
      })),
    ).toEqual([
      { file: "swarm-stack.yaml", search: "new", app: "old", db: "old", cache: "old" },
      { file: "swarm-stack.yaml", search: "new", app: "new", db: "old", cache: "old" },
      { file: "swarm-stack.yaml", search: "new", app: "new", db: "new", cache: "new" },
    ]);
    expectOn(w, now, w.old);

    // The last command ran in the container Swarm had started meanwhile, not the one of the first.
    expect(manager.execs.map(({ service }) => service)).toEqual(["db", "cache", "cache"]);
    expect(manager.execs[2]?.id).not.toBe(manager.execs[1]?.id);
    // One hold from the first change to the last.
    const holds = [...manager.execs, ...manager.deploys.slice(before)].map(({ held }) => held);
    expect(new Set(holds).size).toBe(1);
    expect(holds[0]).toMatch(HOLD);
    expect(await exists(pendingRotationFile(w.deps))).toBe(false);
    expectNoValue(w, [...w.old.values(), ...now.values()]);

    // The next deploy goes on with the new values.
    await w.provision();
    expectOn(w, now, w.old);
  });

  it("leaves a database on the newer image that provision kept (124)", async () => {
    const w = await world();
    const { services } = w.manager.base;
    const newer = `postgres:17.13-alpine@sha256:${"c".repeat(64)}`;
    const image = () => services.get("db")?.image;
    expect(image()).toBe(IMAGES.postgres.ref);
    Object.assign(services.get("db") ?? {}, { image: newer });
    await w.provision();
    expect(image()).toBe(newer);

    await w.rotate(NAMES);
    expect(image()).toBe(newer);
    expectOn(w, await current(w), w.old);
  });

  it("moves no service that runs an earlier release's image (#773)", async () => {
    const w = await world();
    const { files, services } = w.manager.base;
    const file = "/srv/apps/shop/swarm-stack.yaml";
    const digest = `sha256:${"c".repeat(64)}`;
    // The images 0.2.17 pinned, and an older one of the web server.
    const older: Record<string, string> = {
      db: "postgres:17-alpine@sha256:eee6c6e1b0894fa4fe0075eb054af9fd1cf39a35321c2d4110626cfe506411fb",
      cache:
        "valkey/valkey:8-alpine@sha256:081c2f5cb575efc901aa80ff9cdbd1ec6a301682fd35e1ebb4b0990a4a4a8507",
      caddy: `caddy:2.10.0-alpine@${digest}`,
    };
    const images = () =>
      Object.fromEntries(Object.keys(older).map((name) => [name, services.get(name)?.image]));
    for (const [name, image] of Object.entries(older)) {
      const was = services.get(name)?.image;
      if (was === undefined) throw new Error(`The stack has no service ${name}.`);
      // Its setup job and the stack's file too, as that release's provision left them.
      for (const each of services.values()) if (each.image === was) each.image = image;
      files.set(file, (files.get(file) ?? "").replaceAll(was, image));
    }
    const deploys = w.manager.deploys.length;
    await w.rotate(NAMES);
    expect(images()).toEqual(older);
    const sent = w.manager.deploys.slice(deploys);
    expect(sent.length).toBeGreaterThan(1);
    for (const { content } of sent) {
      expect(content).not.toContain(IMAGES.postgres.ref);
      expect(content).not.toContain(IMAGES.valkey.ref);
    }
    // Provision is what moves them.
    await w.provision();
    expect(images()).toMatchObject({ db: IMAGES.postgres.ref, cache: IMAGES.valkey.ref });
  });

  it("stops before anything when it can't read the running images (124)", async () => {
    const w = await world();
    await w.provision();
    const [asked, deploys, before] = [
      w.handler.requests.length,
      w.manager.deploys.length,
      await current(w),
    ];
    w.manager.unreadable = true;
    await expect(w.rotate(NAMES)).rejects.toMatchObject({
      message: expect.stringMatching(/could not read which images .* Nothing was changed\.$/),
      hint: expect.stringContaining("`docker service inspect`"),
    });
    expect(w.handler.requests).toHaveLength(asked);
    expect(w.manager.deploys).toHaveLength(deploys);
    expect(w.manager.execs).toEqual([]);
    expect(w.manager.held).toBeUndefined();
    expectOn(w, before, new Map());
    expect(await current(w)).toEqual(before);
  });

  it("records each service's generation for its snapshots, and the one before after an undo", async () => {
    const w = await world();
    kill(w, 6);
    await expect(w.rotate(NAMES)).rejects.toThrow("killed");
    const all = (generation: number) => new Map(NAMES.map((name) => [name, generation]));
    expect(w.manager.generations).toEqual(all(2));
    await w.rotate(NAMES, { undo: true });
    expect(w.manager.generations).toEqual(all(1));
    await w.rotate(NAMES);
    expect(w.manager.generations).toEqual(all(2));
  });

  it("goes on or goes back after a stop before any of its steps", async () => {
    const w = await world();
    const steps: string[] = [];
    for (let units = 0; !steps.at(-1)?.startsWith("Dropping the old value"); units += 1) {
      const before = await current(w);
      const first = kill(w, units);
      await expect(w.rotate(NAMES)).rejects.toThrow("killed");
      steps.push(first.at ?? "");
      // The hold stays, so no deploy runs on a change made half way.
      expect(w.manager.held).toMatch(HOLD);
      expect(await current(w)).toEqual(before);
      const next = await pendingNew(w);

      const undone = await w.rotate(NAMES, { undo: true }).then(
        () => true,
        (error: OpsCrewError) => {
          expect(error.message).toContain("can no longer be undone");
          return false;
        },
      );
      if (undone) {
        expect(await exists(pendingRotationFile(w.deps))).toBe(false);
        expectOn(w, before, next);
        kill(w, units);
        await expect(w.rotate(NAMES)).rejects.toThrow("killed");
      }
      const going = await pendingNew(w);
      await w.rotate(NAMES);
      expect(await current(w)).toEqual(going);
      expectOn(w, going, before);
    }
    expect(steps).toEqual([
      "Changing db to its new value on your Docker Swarm",
      "Changing cache to its new value on your Docker Swarm",
      "Writing the new values on your Docker Swarm",
      ...ROUNDS,
      "Starting to drop the old values on your Docker Swarm",
      "Dropping the old value of cache on your Docker Swarm",
    ]);
  });

  it("goes on or goes back after a stop while Swarm still replaces the copies", async () => {
    const w = await world();
    for (const units of [3, 4, 5]) {
      const before = await current(w);
      const first = kill(w, units, true);
      await expect(w.rotate(NAMES)).rejects.toThrow("killed");
      expect(first.at).toBe(ROUNDS[units - 3]);
      const next = await pendingNew(w);
      await w.rotate(NAMES, { undo: true });
      expectOn(w, before, next);

      kill(w, units, true);
      await expect(w.rotate(NAMES)).rejects.toThrow("killed");
      const going = await pendingNew(w);
      await w.rotate(NAMES);
      expectOn(w, going, before);
    }
  });

  it("goes on with an undo stopped before any of its steps, under one approval each", async () => {
    const w = await world();
    const before = await current(w);
    const steps: string[] = [];
    for (let units = 0, stopped = true; stopped; units += 1) {
      // Every round is done, and no old value dropped yet: the most an undo has to take back.
      kill(w, 6);
      await expect(w.rotate(NAMES)).rejects.toThrow("killed");
      const next = await pendingNew(w);
      const undo = kill(w, units);
      const asked = w.handler.requests.length;
      stopped = await w.rotate(NAMES, { undo: true }).then(
        () => false,
        (error: Error) => error.message === "killed",
      );
      expect(w.handler.requests.slice(asked).map(({ kind }) => kind)).toEqual(["remote-exec"]);
      if (stopped) {
        steps.push(undo.at ?? "");
        expect(w.manager.held).toMatch(HOLD);
        await w.rotate(NAMES, { undo: true });
      }
      expectOn(w, before, next);
      expect(await current(w)).toEqual(before);
    }
    expect(steps).toEqual([
      "Putting the old values back on your Docker Swarm",
      "Changing cache back to its old value on your Docker Swarm",
      "Changing db back to its old value on your Docker Swarm",
      "Starting search again with the old value on your Docker Swarm",
      "Switching the app back to the old values on your Docker Swarm",
      "Starting db and cache again with the old value on your Docker Swarm",
      "Dropping the new value of cache on your Docker Swarm",
    ]);
  });

  it("goes on though a service has started again since it was changed (113)", async () => {
    const w = await world();
    const { stack } = w.manager;
    const { reporter } = w.deps;
    const accepted = () => [...(stack.accepts.get("cache") ?? [])];
    for (const units of [3, 4]) {
      const before = await current(w);
      const first = kill(w, units);
      await expect(w.rotate(NAMES)).rejects.toThrow("killed");
      expect(first.at).toBe(ROUNDS[units - 3]);
      const next = await pendingNew(w);
      // The settings of cache have the old value alone until the last round.
      stack.restart("cache");
      expect(accepted()).toEqual([before.get("cache/password")]);

      const seen: string[][] = [];
      const step = reporter.step.bind(reporter);
      reporter.step = (message) => {
        if (ROUNDS.includes(message)) seen.push(accepted());
        step(message);
      };
      await w.rotate(NAMES);
      reporter.step = step;
      // It takes both from before the next round until the last one, which starts it with the new.
      const both = [before.get("cache/password"), next.get("cache/password")];
      expect(seen).toEqual(ROUNDS.slice(units - 3).map(() => both));
      expectOn(w, next, before);
    }
  });

  it("goes on with an undo though a service has started again since it was changed back", async () => {
    const w = await world();
    const { stack } = w.manager;
    const before = await current(w);
    for (const units of [3, 4]) {
      // Every round is done, so the settings of cache have the new value alone.
      kill(w, 6);
      await expect(w.rotate(NAMES)).rejects.toThrow("killed");
      const next = await pendingNew(w);
      const undo = kill(w, units);
      await expect(w.rotate(NAMES, { undo: true })).rejects.toThrow("killed");
      expect(undo.at).toBe(
        units === 3
          ? "Starting search again with the old value on your Docker Swarm"
          : "Switching the app back to the old values on your Docker Swarm",
      );
      expect(stack.accepts.get("cache")).toContain(before.get("cache/password"));
      stack.restart("cache");
      expect([...(stack.accepts.get("cache") ?? [])]).toEqual([next.get("cache/password")]);

      await w.rotate(NAMES, { undo: true });
      expectOn(w, before, next);
      expect(await current(w)).toEqual(before);
    }
  });

  it("goes on or goes back though a service that logs in to check its health has started again (113)", async () => {
    const base = plan();
    const events = { ...service("events", "redpanda"), options: { login: true } };
    const w = await world(
      DeployPlanSchema.parse({ ...base, services: [...base.services, events] }),
    );
    const { stack } = w.manager;
    const settings = () =>
      new Map([["events/password", stack.services.get("events")?.env.RPK_PASS ?? ""]]);
    for (const undo of [true, false]) {
      // Before the app's round, and before its own.
      for (const units of [2, 3]) {
        const before = settings();
        kill(w, units);
        await expect(w.rotate(["events"])).rejects.toThrow("killed");
        const next = await pendingNew(w);
        // Its data has the new password, and its settings the old one: it doesn't get healthy.
        stack.restart("events");
        stack.tick();
        expect(stack.running("events")).toEqual([]);
        await w.rotate(["events"], { undo });
        if (undo) expectOn(w, before, next);
        else expectOn(w, next, before);
      }
    }
  });

  it("after the app's last switch, ends only with the new values on the Swarm, sent again when it has the old ones (113)", async () => {
    // Without a service that runs once, the stack file has no run number.
    for (const numbered of [true, false]) {
      const w = await world(numbered ? plan() : plan([], []));
      const { manager } = w;
      for (const { done, back } of [
        { done: 5, back: true },
        { done: 5, back: false },
        // The old value of cache is dropped already.
        { done: 7, back: true },
        { done: 7, back: false },
      ]) {
        const old = await current(w);
        const before = lastSent(w);
        const killed = kill(w, done);
        await expect(w.rotate(["db", "cache"])).rejects.toThrow("killed");
        expect(killed.at).toBe(
          `${done === 5 ? "Starting to drop the old values" : "Checking that the app has the new values"} on your Docker Swarm`,
        );
        const next = await pendingNew(w);
        if (back) sendByHand(w, before);
        const deploys = manager.deploys.length;
        const execs = manager.execs.length;
        const asked = w.handler.requests.length;
        await w.rotate(["db", "cache"]);
        expectOn(w, next, old);
        expect(await current(w)).toEqual(new Map([...old, ...next]));
        // The app's round and then the services', or the other way round once an old value was
        // dropped.
        expect(manager.deploys.length - deploys).toBe(back ? 2 : 0);
        expect(manager.execs.slice(execs).map(({ service }) => service)).toEqual([
          ...(back && done === 5 ? ["db", "cache"] : []),
          ...(back || done === 5 ? ["cache"] : []),
        ]);
        // One approval, whose hash is the first one's when it sends the same again.
        const [first, second, ...more] = w.handler.requests.slice(asked - 1);
        expect(more).toEqual([]);
        expect(second?.details?.includes("The Swarm plan's hash:")).toBe(back);
        expect(second?.planHash === first?.planHash).toBe(!back || (done === 5 && !numbered));
      }
    }
  });

  it("keeps an app that has the new values on them when only its worker and a service got the old ones back (113)", async () => {
    const w = await world();
    const { manager } = w;
    const { stack } = manager;
    const old = new Map([["cache/password", w.old.get("cache/password") ?? ""]]);
    const killed = kill(w, 6);
    await expect(w.rotate(["cache"])).rejects.toThrow("killed");
    expect(killed.at).toBe("Checking that the app has the new values on your Docker Swarm");
    const next = await pendingNew(w);
    stack.rollBack("cache");
    stack.rollBack("jobs");
    expect(stack.dropped.length).toBeGreaterThan(0);
    stack.dropped.length = 0;
    const deploys = manager.deploys.length;

    await w.rotate(["cache"]);
    const sent = manager.deploys.slice(deploys).map(({ values }) => values);
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent)).not.toContain(old.get("cache/password"));
    // The worker had lost its login to cache before; the app's round gives it the new one.
    expect(stack.dropped.filter((copy) => !copy.startsWith("jobs "))).toEqual([]);
    stack.dropped.length = 0;
    expectOn(w, next, old);
  });

  it("reports no success when the stack got other values while the old ones were dropped (113)", async () => {
    for (const other of [false, true]) {
      const w = await world();
      const { manager } = w;
      const { stack } = manager;
      const before = lastSent(w);
      const exec = stack.exec.bind(stack);
      stack.exec = (...input) => {
        const code = exec(...input);
        // The changes of db and cache, then the drop of cache's old value.
        if (manager.execs.length === 3) {
          const changed = { OPSCREW_SVC_CACHE_PASSWORD: "changed-by-hand" };
          sendByHand(w, { ...before, ...(other ? changed : {}) });
        }
        return code;
      };
      const error = await failure(w.rotate(["db", "cache"]));
      expect(error.message).toBe(
        `The app's stack on your Docker Swarm ${other ? "has changes besides the rotation's" : "got the old values back after its switch to the new ones"}. The rotation stopped while checking that the app has the new values; the old and new values stay on this computer.`,
      );
      expect(error.hint).toContain("so it can no longer be undone");
      expect(w.deps.reporter.text()).not.toContain("Rotated the generated secrets");
      expect(await current(w)).toEqual(w.old);
      expect(manager.held).toMatch(HOLD);

      if (other) {
        const refused = await failure(w.rotate(["db", "cache"]));
        expect(refused.message).toBe(
          "cache runs on your Docker Swarm with another password than this computer keeps, so OpsCrew does not go on with the rotation. Nothing was changed.",
        );
        // It can no longer be undone.
        expect(refused.hint).toBe(
          "Put the plan back as it was when the rotation began and use the same version of OpsCrew, then run `opscrew rotate db cache` to finish it.",
        );
        sendByHand(w, before);
      }
      const next = await pendingNew(w);
      await w.rotate(["db", "cache"]);
      expectOn(w, next, w.old);
    }
  });

  it("after the app's switch, ends only with the app's own new secret on the Swarm (113)", async () => {
    const w = await world(plan([{ name: "APP_KEY", secret: true, source: "generated" }]));
    const { manager } = w;
    const { stack } = manager;
    const of = (name: string) => new Set(stack.running("app").map((env) => env[name]));
    for (const done of [2, 3]) {
      const before = lastSent(w);
      const [key] = of("APP_KEY");
      kill(w, done);
      await expect(w.rotate(["app:APP_KEY"])).rejects.toThrow("killed");
      const next = of("APP_KEY");
      expect(next).not.toEqual(new Set([key]));

      sendByHand(w, { ...before, [swarmAppVariable("APP_KEY")]: "changed-by-hand" });
      const deploys = manager.deploys.length;
      const error = await failure(w.rotate(["app:APP_KEY"]));
      expect(error.message).toBe(
        "The app's stack on your Docker Swarm has changes besides the rotation's. OpsCrew doesn't end the rotation yet. Nothing was changed.",
      );
      expect(error.hint?.includes("`opscrew rotate app:APP_KEY --undo`")).toBe(done === 2);
      expect(manager.deploys).toHaveLength(deploys);
      expect(manager.held).toMatch(HOLD);

      sendByHand(w, before);
      expect(of("APP_KEY")).toEqual(new Set([key]));
      await w.rotate(["app:APP_KEY"]);
      expect(manager.deploys).toHaveLength(deploys + 1);
      expect(of("APP_KEY")).toEqual(next);
      expect([...of("APP_PREVIOUS_KEYS")]).toEqual([expect.stringContaining(key as string)]);
      expect(manager.held).toBeUndefined();
    }
  });

  it("asks again, by another hash, to send the stack another number of times (113)", async () => {
    // No service says which deploy sent it, so the stack file is the same one each time.
    const w = await world(plan([], []));
    kill(w, 4);
    await expect(w.rotate(["db", "cache"])).rejects.toThrow("killed");
    await w.rotate(["db", "cache"]);
    const [first, second] = rotationRequests(w);
    const planned = (details = "") => /The Swarm plan's hash: ([0-9a-f]{64})\./.exec(details)?.[1];
    expect(planned(first?.details)).toMatch(/^[0-9a-f]{64}$/);
    expect(planned(second?.details)).toBe(planned(first?.details));
    expect(first?.details).toContain(
      "2 times: switching the app to the new values and starting db and cache again with the new value.",
    );
    expect(second?.details).toContain("once: starting db and cache again with the new value.");
    expect(second?.planHash).not.toBe(first?.planHash);
  });

  it("goes back when the undo comes before Swarm began to replace a service", async () => {
    const w = await world();
    const { stack } = w.manager;
    const { reporter } = w.deps;
    const step = reporter.step.bind(reporter);
    reporter.step = (message) => {
      if (message === ROUNDS[2]) stack.waiting = true;
      step(message);
    };
    kill(w, 5, true);
    await expect(w.rotate(NAMES)).rejects.toThrow("killed");
    expect(stack.waiting).toBe(true);
    const next = await pendingNew(w);
    w.sleep = async () => {
      stack.waiting = false;
    };
    await w.rotate(NAMES, { undo: true });
    expectOn(w, w.old, next);
  });

  it("keeps the old value while a copy that has it still runs on a node Swarm can't reach", async () => {
    const w = await world();
    const { stack } = w.manager;
    stack.unreachable = OTHER;
    const error = await failure(w.rotate(["cache"]));
    expect(error.message).toContain("Copies of ");
    expect(error.message).toContain("The rotation stopped while switching the app");
    expect(error.hint).toContain("docker stack ps opscrew-shop");
    const next = await pendingNew(w);
    expect([...(stack.accepts.get("cache") ?? [])].sort()).toEqual(
      [w.old.get("cache/password") as string, next.get("cache/password") as string].sort(),
    );
    expect(stack.dropped).toEqual([]);
    expect(w.manager.held).toMatch(HOLD);

    stack.unreachable = undefined;
    await w.rotate(["cache"]);
    expectOn(w, next, w.old);
  });

  it("sends the stack again, or goes back, once Swarm went back to the old settings", async () => {
    const w = await world();
    const { stack } = w.manager;
    for (const undo of [true, false]) {
      stack.broken = "app";
      const error = await failure(w.rotate(["cache"]));
      expect(error.message).toContain("Swarm went back to the version before");
      expect(error.hint).toContain("OpsCrew sends the stack again when the command runs again.");
      expect(error.hint).toContain("`opscrew rotate cache --undo`");
      expect(stack.dropped).toEqual([]);

      stack.broken = undefined;
      const next = await pendingNew(w);
      await w.rotate(["cache"], { undo });
      if (undo) expectOn(w, w.old, next);
      else expectOn(w, next, w.old);
    }
  });

  it("refuses before anything changes when the app doesn't run as this computer left it", async () => {
    const w = await world();
    const { manager } = w;
    const { stack } = manager;
    const deploys = manager.deploys.length;
    const refused = async (names: readonly string[] = ["db"]) => {
      const error = await failure(w.rotate(names));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("Nothing was changed.");
      return error.message;
    };

    const app = stack.services.get("app");
    if (app === undefined) throw new Error("The stack has no app.");
    app.update = "rollback_completed";
    expect(await refused()).toContain("Swarm went back to the version before");
    app.update = "completed";

    const version = manager.base.services.get("app");
    if (version === undefined) throw new Error("The manager has no app.");
    version.image = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
    expect(await refused()).toContain("runs another version on your Docker Swarm");
    version.image = IMAGE;

    const file = "/srv/apps/shop/swarm-stack.yaml";
    const content = manager.base.files.get(file) ?? "";
    manager.base.files.set(file, `${content}\n# edited by hand\n`);
    expect(await refused()).toContain("stack files on your Docker Swarm differ");
    manager.base.files.set(file, content);

    const cache = stack.services.get("cache");
    const password = w.old.get("cache/password") as string;
    for (const [name, value] of Object.entries(cache?.env ?? {})) {
      if (cache !== undefined) cache.env[name] = value.replaceAll(password, "changed-by-hand");
    }
    expect(await refused(["cache"])).toContain(
      "cache runs on your Docker Swarm with another password than this computer keeps",
    );

    await recordOwnSwarmPin(w.deps.paths, {
      clusterId: "cluster-11111111111111111",
      dataNodeId: OTHER,
      image: IMAGE,
    });
    expect(await refused()).toContain(`pinned to Swarm node ${OTHER}`);

    expect(rotationRequests(w)).toEqual([]);
    expect(manager.execs).toEqual([]);
    expect(manager.deploys).toHaveLength(deploys);
    expect(manager.held).toBeUndefined();
    expect(await exists(pendingRotationFile(w.deps))).toBe(false);
  });

  it("changes nothing while a rotation from another computer holds the app", async () => {
    const w = await world();
    const { manager } = w;
    const deploys = manager.deploys.length;
    const theirs = `rotation ${"c".repeat(64)}`;
    manager.held = theirs;
    const error = await failure(w.rotate(["db"]));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("Another credential rotation of this app is unfinished");
    expect(error.hint).toContain("`opscrew rotate db`");
    expect(rotationRequests(w)).toEqual([]);
    expect(await exists(pendingRotationFile(w.deps))).toBe(false);
    expect(manager.execs).toEqual([]);
    expect(manager.deploys).toHaveLength(deploys);
    expect(manager.held).toBe(theirs);
  });

  it("lets no deploy in between its steps, from this computer or another", async () => {
    const w = await world();
    const { manager } = w;
    const deploys = manager.deploys.length;
    kill(w, 0);
    await expect(w.rotate(["db"])).rejects.toThrow("killed");
    const here = await failure(w.provision());
    expect(here.code).toBe("PHASE_PRECONDITION");
    expect(here.message).toContain("The rotation of db in prod is unfinished");
    expect(here.hint).toContain("`opscrew rotate db --undo`");
    // Another computer knows nothing of it: the hold on the manager stops its deploy.
    await rm(pendingRotationFile(w.deps));
    const there = await failure(w.provision());
    expect(there.code).toBe("PHASE_PRECONDITION");
    expect(there.message).toContain("Another credential rotation of this app is unfinished");
    expect(there.hint).toContain("`opscrew provision`");
    expect(manager.deploys).toHaveLength(deploys);
  });

  it("stops a deploy whose approval waited through a whole rotation (113)", async () => {
    for (const elsewhere of [false, true]) {
      // No service says which deploy sent it, so the runs on the Swarm tell nothing.
      const w = await world(plan([], []));
      const { handler, manager } = w;
      const settings = [...manager.stack.services.values()].flatMap(({ env }) => Object.keys(env));
      expect(settings).not.toContain("OPSCREW_RUN");
      const file = generatedValuesFile(w.deps);
      const before = await readFile(file, "utf8");
      const ask = handler.request.bind(handler);
      let deploys = 0;
      let next = new Map<string, string>();
      handler.request = async (request) => {
        handler.request = ask;
        await w.rotate(NAMES);
        next = await current(w);
        deploys = manager.deploys.length;
        // Another computer's rotation leaves the values from before on this one.
        if (elsewhere) await writeFile(file, before);
        return ask(request);
      };
      const error = await failure(w.provision());
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(
        elsewhere
          ? "a rotation of its credentials ended"
          : "keeps on this computer for the app changed since this deploy was planned",
      );
      expect(error.hint).toContain("`opscrew provision`");
      expect(manager.deploys).toHaveLength(deploys);
      expect(await current(w)).toEqual(elsewhere ? w.old : next);
      expectOn(w, next, w.old);
    }
  });

  it("stops a deploy whose approval waited while a rotation here began (113)", async () => {
    const w = await world(plan([], []));
    const { handler, manager } = w;
    const ask = handler.request.bind(handler);
    handler.request = async (request) => {
      handler.request = ask;
      kill(w, 2);
      await expect(w.rotate(["db"])).rejects.toThrow("killed");
      return ask(request);
    };
    const before = await current(w);
    const deploys = manager.deploys.length;
    const error = await failure(w.provision());
    expect(error.message).toContain("The rotation of db in prod is unfinished");
    expect(error.hint).toContain("`opscrew rotate db --undo`");
    expect(manager.deploys).toHaveLength(deploys);
    expect(await current(w)).toEqual(before);
  });

  it("switches the app alone for its own secrets, and keeps a signing key's old value", async () => {
    const w = await world(plan([{ name: "APP_KEY", secret: true, source: "generated" }]));
    const { stack } = w.manager;
    const of = (name: string) => new Set(stack.running("app").map((env) => env[name]));
    const [session] = of("SESSION_SECRET");
    const [key] = of("APP_KEY");
    expect(of("APP_PREVIOUS_KEYS")).toEqual(new Set([undefined]));

    await w.rotate(["app"]);
    const [newSession, ...sessions] = of("SESSION_SECRET");
    const [newKey, ...keys] = of("APP_KEY");
    expect([...sessions, ...keys]).toEqual([]);
    expect(newSession).not.toBe(session);
    expect(newKey).not.toBe(key);
    expect(of("APP_PREVIOUS_KEYS")).toEqual(new Set([key]));
    expect(rotationRequests(w)[0]?.details).toContain("once: switching the app to the new values.");
    expect(w.manager.execs).toEqual([]);
    expect(w.manager.held).toBeUndefined();
    expectNoValue(w, [session, key, newSession, newKey] as string[]);

    // The next deploy keeps all of them.
    await w.provision();
    expect(of("SESSION_SECRET")).toEqual(new Set([newSession]));
    expect(of("APP_KEY")).toEqual(new Set([newKey]));
    expect(of("APP_PREVIOUS_KEYS")).toEqual(new Set([key]));

    kill(w, 1, true);
    await expect(w.rotate(["app:APP_KEY"])).rejects.toThrow("killed");
    await w.rotate(["app:APP_KEY"], { undo: true });
    expect(of("APP_KEY")).toEqual(new Set([newKey]));
    expect(of("APP_PREVIOUS_KEYS")).toEqual(new Set([key]));
    expect(w.manager.held).toBeUndefined();
  });
});
