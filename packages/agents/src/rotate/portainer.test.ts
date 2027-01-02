// Feature 025 (T2507): services' secrets rotated in the user's Portainer, through Docker's exec on
// its proxy and the app's stack plan, which the rotation's one approval covers.
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ContainerSummary,
  type PinnedRequest,
  portainerClient,
} from "@opscrew/connector-portainer";
import { exists, findExecutable, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DEPLOY_PAUSED_VARIABLE, portainerStackName, serviceSpec } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  type PlanService,
  readArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  NODE_ID,
  OTHER_NODE_ID,
  type SwarmPortainer,
  type SwarmPortainerOptions,
  swarmPlan,
  swarmPortainer,
} from "../portainer/__fixtures__/swarm";
import { portainerSwarmStack } from "../portainer/swarm";
import { REGISTRY_TOKEN_VAR, REPOSITORY_TOKEN_VAR } from "../provision/portainer";
import { portainerStacksFor } from "../provision/portainer-flow";
import { runProvision } from "../provision/run";
import type { ProvisionServices } from "../provision/types";
import { generatedValuesFile } from "../shared/app-secrets";
import { namedPauseHash } from "../shared/deploy-pause";
import { recordPortainerConnection } from "../shared/server-record";
import { markedDocker, STOPPED } from "../snapshot/__fixtures__/portainer";
import { SH_AVAILABLE } from "../snapshot/__fixtures__/server";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  fakeCertificate,
  fakePortainer,
  fakeSharedCloudflare,
  ownCloudflare,
  PORTAINER_URL,
  portainerPlan,
  portainerPlanJson,
  projectRunner,
  ScriptedApprovalHandler,
  type TestPhaseDeps,
} from "../testing";
import { FakeSwarmStack } from "./__fixtures__/swarm-stack";
import { rotatePortainerServices } from "./portainer";
import { credentialsRecordFile } from "./record";
import { pendingRotationFile } from "./values-pending";

const PORTAINER_TOKEN = fakeSecret("generic-password", "rotation portainer token");
const REPO_TOKEN = fakeSecret("github-pat", "rotation repository read token");
const GHCR_TOKEN = fakeSecret("github-token", "rotation ghcr read token");
const STRIPE = fakeSecret("stripe-live-key", "rotation");
const CERT = fakeCertificate("rotation portainer");
const UUIDS = ["6f1c2d3e-4a5b-4c6d-8e7f-901a2b3c4d5e"];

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
 * The app in Portainer behind the user's own proxy, with PostgreSQL (a swap), Valkey (seamless)
 * and Meilisearch (a restart).
 */
function plan(base = portainerPlan({ web: { mode: "proxy", port: 8080 } })): DeployPlan {
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      env: [
        ...base.app.env,
        // The user's own values a dotenv line does not carry as they are.
        { name: "GREETING", secret: false, source: "user" },
        { name: "NOTE", secret: false, source: "user", optional: true },
      ],
    },
    services: [...base.services, service("cache", "valkey"), service("search", "meilisearch")],
  });
}

/** The user's own values, as `production.env` holds them and the app must get them. */
const GREETING = "it's $5 and `$HOME`";
const NOTE = "two lines\nwith $PATH in them";
const PRODUCTION_ENV = [
  `STRIPE_SECRET_KEY=${STRIPE}`,
  `GREETING="it's $5 and \`$HOME\`"`,
  'NOTE="two lines\\nwith $PATH in them"',
].join("\n");

/** Docker on the environment through Portainer's proxy: the app's containers and its exec. */
class FakeDocker {
  readonly execs: { service: string; command: readonly string[]; env: Record<string, string> }[] =
    [];
  readonly running = new Set(["app", "db", "cache", "search"]);
  /** Services still on a start command from before 025. */
  readonly stale = new Set<string>();
  /** The deploy pause when each exec ran. */
  readonly pauses: (string | undefined)[] = [];
  /** The exit code of a command (default 0). */
  answer: (service: string, command: readonly string[]) => number = () => 0;

  constructor(
    private readonly plan: DeployPlan,
    private readonly github: FakeGitHub,
  ) {}

  /** The service the container `id` runs. */
  protected serviceOf(id: string): string {
    return id.slice(1);
  }

  async listContainers(): Promise<ContainerSummary[]> {
    return [...this.running].map((name) => ({
      id: `c${name}`,
      project: portainerStackName(this.plan),
      service: name,
      running: true,
      publishedPorts: [],
    }));
  }

  async containerInspect(_environment: number, id: string) {
    const name = this.serviceOf(id);
    const s = this.plan.services.find((each) => each.name === name);
    const spec = s === undefined ? undefined : serviceSpec(s.kind);
    const ctx = { plan: this.plan, service: s as PlanService, secretRef: () => "" };
    const command = this.stale.has(name) ? ["old-start"] : spec?.command?.(ctx);
    const entrypoint = spec?.entrypoint?.(ctx);
    return {
      restartCount: 0,
      startedAt: "2026-11-08T09:00:00Z",
      ...(command === undefined ? {} : { command }),
      ...(entrypoint === undefined ? {} : { entrypoint }),
    };
  }

  async containerExec(
    _environment: number,
    id: string,
    input: { command: readonly string[]; env: Readonly<Record<string, string>> },
  ) {
    const service = this.serviceOf(id);
    this.execs.push({ service, command: input.command, env: { ...input.env } });
    this.pauses.push(this.github.variables.get(DEPLOY_PAUSED_VARIABLE));
    return this.answer(service, input.command);
  }
}

/** The app of {@link plan} on a Docker Swarm, with three copies and a worker with two. */
function planOnSwarm(): DeployPlan {
  const base = plan(swarmPlan({ web: { mode: "proxy", port: 8080 } }));
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, replicas: 3 },
    deploy: { ...base.deploy, strategy: "rolling" },
    processes: {
      ...base.processes,
      workers: [{ name: "jobs", command: "node dist/worker.js", source: "library", count: 2 }],
    },
  });
}

/** Docker on the Swarm's nodes: its containers have Swarm's labels, never Compose's. */
class SwarmDocker extends FakeDocker {
  /** The container each exec ran in. */
  readonly containers: string[] = [];

  constructor(
    plan: DeployPlan,
    github: FakeGitHub,
    private readonly stack: FakeSwarmStack,
  ) {
    super(plan, github);
  }

  protected override serviceOf(id: string): string {
    return this.stack.serviceOf(id);
  }

  override async listContainers(): Promise<ContainerSummary[]> {
    const { name } = this.stack;
    const stray = (id: string, stack: string, service: string, node: string) => ({
      id,
      running: true,
      publishedPorts: [],
      swarm: { stack, service: `${stack}_${service}`, node },
    });
    return [
      // Never the app's own: another app's service, and one of its own names on another node.
      stray("another-app", "opscrew-blog", "db", NODE_ID),
      ...["db", "cache", "search"].map((each) => stray(`stray-${each}`, name, each, OTHER_NODE_ID)),
      ...this.stack.containers(),
    ];
  }

  override async containerExec(...exec: Parameters<FakeDocker["containerExec"]>) {
    const [, id, input] = exec;
    const code = await super.containerExec(...exec);
    this.containers.push(id);
    return code === 0 ? this.stack.exec(id, input.command, input.env) : code;
  }
}

/** `portainer` deploying its app stack to `stack`, whose services and tasks it answers for. */
function deployingTo(portainer: SwarmPortainer, stack: FakeSwarmStack): SwarmPortainer {
  const request: PinnedRequest = async (init) => {
    const state = /\/docker\/(services|tasks)\?filters=/.exec(init.path)?.[1];
    if (state === "services" || state === "tasks") {
      return { status: 200, body: JSON.stringify(stack.answer(state)) };
    }
    const response = await portainer.request(init);
    const deploys = /^\/api\/stacks\/(create\/swarm\/repository|\d+\/git\/redeploy)/;
    if (response.status === 200 && deploys.test(init.path)) {
      const app = portainer.stacks.find(({ Name }) => Name === stack.name);
      stack.deploy(Object.fromEntries((app?.Env ?? []).map(({ name, value }) => [name, value])));
    }
    return response;
  };
  return { ...portainer, request };
}

/** A GitHub fake that also creates the deploy branch where pushes go. */
class PortainerGitHub extends FakeGitHub {
  constructor(private readonly createRef: (branch: string) => Promise<void>) {
    super();
  }
  override async createOrphanBranch(input: { branch: string; path: string; content: string }) {
    const created = await super.createOrphanBranch(input);
    await this.createRef(input.branch);
    return created;
  }
}

interface World {
  deps: TestPhaseDeps;
  handler: ScriptedApprovalHandler;
  plan: DeployPlan;
  portainer: ReturnType<typeof fakePortainer>;
  /** The fake's options: a test adds failures to it. */
  portainerOptions: SwarmPortainerOptions;
  docker: FakeDocker;
  github: FakeGitHub;
  /** The approvals provision asked before the rotation. */
  provisioned: number;
  services: ProvisionServices;
  /** The project, with its `production.env`. */
  root: string;
  /** The values each service had before, by `<service>/<secret>`. */
  old: Map<string, string>;
  rotate(
    names: readonly string[],
    options?: { undo?: boolean },
  ): ReturnType<typeof rotatePortainerServices>;
}

/** {@link World} on a Docker Swarm in Portainer. */
interface SwarmWorld extends World {
  portainer: SwarmPortainer;
  docker: SwarmDocker;
  stack: FakeSwarmStack;
}

type Answer = (request: { kind: string; planHash?: string }) => boolean;

/** {@link world} on a Docker Swarm. */
async function swarmWorld(answer?: Answer, p = planOnSwarm()): Promise<SwarmWorld> {
  const file = portainerSwarmStack(p, {}, NODE_ID).stack.content;
  const stack = new FakeSwarmStack(p, file, [NODE_ID, OTHER_NODE_ID]);
  const options: SwarmPortainerOptions = { token: PORTAINER_TOKEN, failures: {} };
  const portainer = deployingTo(swarmPortainer(options), stack);
  const w = await world(answer, { plan: p, portainer, options });
  const docker = new SwarmDocker(p, w.github, stack);
  return {
    ...w,
    portainer,
    docker,
    stack,
    rotate: (names, more = {}) =>
      rotatePortainerServices(w.deps, p, names, {
        ...more,
        services: { provision: w.services, docker },
      }),
  };
}

/** The app set up in Portainer by provision, then rotations through the same services. */
async function world(
  answer?: Answer,
  onSwarm?: { plan: DeployPlan; portainer: SwarmPortainer; options: SwarmPortainerOptions },
): Promise<World> {
  const p = onSwarm?.plan ?? plan();
  const project = await createProject(p);
  await writeFile(join(project.root, "production.env"), `${PRODUCTION_ENV}\n`);
  const portainerOptions = onSwarm?.options ?? { token: PORTAINER_TOKEN, failures: {} };
  const portainer = onSwarm?.portainer ?? fakePortainer(portainerOptions);
  const github = new PortainerGitHub(async (branch) => {
    const head = await project.git(project.root, "rev-parse", "HEAD");
    await project.git(project.root, "push", "-q", "origin", `${head}:refs/heads/${branch}`);
  });
  const handler = new ScriptedApprovalHandler(answer ?? (() => true));
  const inherited = { ...process.env };
  for (const name of ["PORTAINER_API_KEY", REPOSITORY_TOKEN_VAR, REGISTRY_TOKEN_VAR]) {
    delete inherited[name];
  }
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: {
      ...inherited,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      OPSCREW_APP_ENV_FILE: "production.env",
      PORTAINER_API_KEY: PORTAINER_TOKEN,
      [REPOSITORY_TOKEN_VAR]: REPO_TOKEN,
      [REGISTRY_TOKEN_VAR]: GHCR_TOKEN,
    },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  await recordPortainerConnection(deps.paths, {
    url: PORTAINER_URL,
    certFingerprint: CERT.fingerprint,
    environmentId: 3,
    environmentName: "local",
    arch: "amd64",
    redeploy: "updater",
    web: { mode: "proxy", port: 8080 },
  });
  const engine = new FakeEngine({ changes: [], planJson: portainerPlanJson(p), outputs: {} });
  const services: ProvisionServices = {
    engine: async () => engine,
    github,
    cloudflare: { ...ownCloudflare(), listAccounts: async () => [{ id: "acc-1", name: "acc" }] },
    sleep: async () => undefined,
    // Provision here asks nothing (it is not interactive), and a rotation never asks.
    askEnv: async () => {
      throw new Error("The rotation asked for an app value.");
    },
    now: () => 0,
    portainer: {
      client: (endpoint, token, clientDeps) =>
        portainerClient(endpoint, token, { ...clientDeps, request: portainer.request }),
      inspectCertificate: async () => CERT,
      randomUUID: () => UUIDS[0] as string,
      wait: { now: () => 0, sleep: async () => undefined },
    },
    sharedCloudflare: fakeSharedCloudflare(),
  };
  const set = await runProvision(deps, { services });
  expect(set.stackApplied).toBe(true);
  const kept = JSON.parse(await readFile(generatedValuesFile(deps), "utf8")) as Generated;
  const old = valuesOf(p, kept);
  const docker = new FakeDocker(p, github);
  return {
    deps,
    root: project.root,
    handler,
    plan: p,
    portainer,
    portainerOptions,
    docker,
    github,
    provisioned: handler.requests.length,
    services,
    old,
    rotate: (names, options = {}) =>
      rotatePortainerServices(deps, p, names, {
        ...options,
        services: { provision: services, docker },
      }),
  };
}

interface Generated {
  dbPassword: string;
  services: Record<string, Record<string, string>>;
}

/** The services' kept values, by `<service>/<secret>`. */
function valuesOf(p: DeployPlan, kept: Generated): Map<string, string> {
  const values = new Map<string, string>();
  for (const s of p.services) {
    for (const secret of serviceSpec(s.kind).secrets) {
      values.set(
        `${s.name}/${secret.name}`,
        s.kind === "postgres" ? kept.dbPassword : (kept.services[s.name]?.[secret.name] as string),
      );
    }
  }
  return values;
}

/** The new values of the unfinished rotation, by `<service>/<secret>`. */
async function pendingNew(w: World): Promise<Map<string, string>> {
  const pending = JSON.parse(await readFile(pendingRotationFile(w.deps), "utf8")) as {
    services: Record<string, Record<string, { new: string }>>;
  };
  return new Map(
    Object.entries(pending.services).flatMap(([service, secrets]) =>
      Object.entries(secrets).map(([secret, pair]) => [`${service}/${secret}`, pair.new]),
    ),
  );
}

async function current(w: World): Promise<Map<string, string>> {
  return valuesOf(w.plan, JSON.parse(await readFile(generatedValuesFile(w.deps), "utf8")));
}

/** Every value the app's stack holds in Portainer. */
function stackValues(w: World): string {
  return JSON.stringify(w.portainer.stacks.map((stack) => stack.Env));
}

/** The value the app's stack holds for `name`. */
function stackValue(w: World, name: string): string | undefined {
  const app = w.portainer.stacks.find((stack) => stack.Name === portainerStackName(w.plan));
  return app?.Env.find((pair) => pair.name === name)?.value;
}

/** The app's stack in Portainer. */
function appStack(w: World) {
  const app = w.portainer.stacks.find((stack) => stack.Name === portainerStackName(w.plan));
  if (app === undefined) throw new Error("The app has no stack in Portainer.");
  return app;
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

/** `run` as on another computer: it has no unfinished rotation, and a `production.env` of its own. */
async function elsewhere<T>(w: World, run: () => Promise<T>): Promise<T> {
  const rotation = pendingRotationFile(w.deps);
  const own = join(w.root, "production.env");
  const env = await readFile(own, "utf8");
  await rename(rotation, `${rotation}.there`);
  try {
    return await run();
  } finally {
    await rename(`${rotation}.there`, rotation);
    await writeFile(own, env);
  }
}

/** `opscrew provision` with `stripe` as the user's new value of the app's `STRIPE_SECRET_KEY`. */
async function provisionWith(w: World, stripe: string) {
  await writeFile(join(w.root, "production.env"), `${PRODUCTION_ENV.replace(STRIPE, stripe)}\n`);
  w.github.openPull = { number: 7, url: "https://github.com/acme/shop/pull/7" };
  return runProvision(w.deps, { services: w.services });
}

/** `error` is provision's refusal for the rotation another computer began, saying `unchanged`. */
function expectHeld(w: World, error: OpsCrewError, unchanged: string) {
  const pauses = JSON.parse(w.github.variables.get(DEPLOY_PAUSED_VARIABLE) ?? "{}");
  const { since, hash } = pauses["shop/prod"] as { since: string; hash: string };
  expect(error.code).toBe("PHASE_PRECONDITION");
  expect(error.message).toBe(
    `The deploys of shop/prod are paused since ${since} for a credential rotation's window, begun on another computer: \`opscrew rotate\` with its services, or with \`--undo\`, ends it there, and provision would give the app values that rotation (${hash.slice(0, 12)}) is replacing. ${unchanged}`,
  );
  expect(error.hint).toBe(
    "Finish or undo the rotation first, then run `opscrew provision` again. If that computer is gone, end the rotation by hand: https://docs.opscrew.dev/docker-swarm/#when-the-computer-that-began-it-is-gone",
  );
}

/** The approvals the rotations asked (after provision's). */
const rotationRequests = (w: World) => w.handler.requests.slice(w.provisioned);

/** No value, old or new, in any output, audit entry, approval or command line. */
function expectNoValue(w: World, values: Iterable<string>, ...texts: string[]) {
  const seen = [
    w.deps.reporter.text(),
    JSON.stringify(w.deps.audit.entries),
    JSON.stringify(w.handler.requests),
    JSON.stringify(w.docker.execs.map((e) => e.command)),
    ...texts,
  ].join("\n");
  for (const value of values) expect(seen).not.toContain(value);
}

/** The catalog's commands of `name`'s rotation in `p`: its begins, or its finishes. */
function commandsOf(p: DeployPlan, name: string, which: "begin" | "finish"): number {
  const s = p.services.find((each) => each.name === name) as PlanService;
  const ctx = { plan: p, service: s, secretRef: () => "" };
  return serviceSpec(s.kind).rotation.secrets.flatMap((r) =>
    r.mode === "restart" ? [] : r[which](ctx),
  ).length;
}

describe.skipIf(!findExecutable("git"))("rotatePortainerServices", () => {
  it("one approval covers the begins, the stack plan with the new values and the finishes", async () => {
    const w = await world();
    const result = await w.rotate(["db", "cache", "search"]);
    expect(result).toMatchObject({ hash: expect.stringMatching(/^[0-9a-f]{64}$/) });

    // One approval: the rotation's, its text with the stack plan's hash, which is bound into it.
    const requests = rotationRequests(w);
    expect(requests.map((r) => r.kind)).toEqual(["remote-exec"]);
    const [request] = requests;
    expect(request?.planHash).toBe(result.hash);
    const stackHash = /Its stack plan's hash: ([0-9a-f]{64})/.exec(request?.details ?? "")?.[1];
    expect(stackHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stackHash).not.toBe(result.hash);
    // The stack's apply creates every running service again: none is said to be seamless, and
    // each one's open connections close.
    const recreated = "created again with its new value when the stack plan applies, about";
    const lines = (request?.details ?? "").split("\n");
    for (const name of ["db (PostgreSQL", "cache (Valkey", "search (Meilisearch"]) {
      const line = lines.find((each) => each.includes(name)) ?? "";
      expect(line).toContain(recreated);
      expect(line).toContain("its open connections close");
    }
    expect(request?.details).toContain("db (PostgreSQL, password): a short swap");
    expect(request?.details).toContain(
      "cache (Valkey, password): it accepts the old and the new value until then",
    );
    expect(request?.details).not.toContain("seamless");
    expect(request?.details).not.toContain("open connections stay");
    expect(request?.details).toContain(`Rotation hash: ${result.hash}`);
    // The stack plan was shown before the approval, by the same hash.
    expect(w.deps.reporter.text()).toContain(stackHash);

    // The begins first (none for Meilisearch's restart), then Valkey's finish.
    const beginCount = commandsOf(w.plan, "db", "begin") + commandsOf(w.plan, "cache", "begin");
    const services = w.docker.execs.map((e) => e.service);
    expect(services.slice(0, beginCount)).toEqual([
      ...Array(commandsOf(w.plan, "db", "begin")).fill("db"),
      ...Array(commandsOf(w.plan, "cache", "begin")).fill("cache"),
    ]);
    expect(services.slice(beginCount)).toEqual(
      Array(commandsOf(w.plan, "cache", "finish")).fill("cache"),
    );

    // Portainer's stack holds the new values, none of the old.
    const now = await current(w);
    for (const [key, value] of now) expect(value).not.toBe(w.old.get(key));
    const held = stackValues(w);
    for (const value of now.values()) expect(held).toContain(value);
    for (const value of w.old.values()) expect(held).not.toContain(value);
    // The user's own values come through byte for byte: quotes, `$`, a real newline.
    expect(stackValue(w, "GREETING")).toBe(GREETING);
    expect(stackValue(w, "NOTE")).toBe(NOTE);
    expect(stackValue(w, "STRIPE_SECRET_KEY")).toBe(STRIPE);
    const db = w.docker.execs.find((e) => e.service === "db");
    expect(db?.env).toEqual({
      OPSCREW_OLD: w.old.get("db/password"),
      OPSCREW_NEW: now.get("db/password"),
    });

    // Deploys paused while every command ran, resumed after.
    expect(w.docker.pauses.length).toBeGreaterThan(0);
    for (const pause of w.docker.pauses) expect(pause).toContain("prod");
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();

    const record = await readArtifact("credentials", credentialsRecordFile(w.deps.paths));
    expect(Object.keys(record.environments.prod ?? {}).sort()).toEqual(["cache", "db", "search"]);
    expect(await exists(pendingRotationFile(w.deps))).toBe(false);
    expectNoValue(w, [...w.old.values(), ...now.values()]);
  });

  it("stops at a failed command with both ways on, and goes on with the same values and hash", async () => {
    const w = await world();
    w.docker.answer = (service) => (service === "cache" ? 1 : 0);
    const error = await failure(w.rotate(["db", "cache"]));
    expect(error.message).toContain("exited with code 1 in its container in your Portainer");
    expect(error.message).toContain("The rotation stopped while changing cache to its new value");
    expect(error.hint).toContain("`opscrew rotate db cache` again to go on from this step");
    expect(error.hint).toContain("`opscrew rotate db cache --undo` to put the old values back");
    expect(await current(w)).toEqual(w.old);
    expect(stackValues(w)).toContain(w.old.get("db/password"));
    // The deploys stay paused, by the rotation, until it or its undo is run to its end.
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toContain("rotation");

    w.docker.answer = () => 0;
    const dbBegins = w.docker.execs.filter((e) => e.service === "db").length;
    const result = await w.rotate(["db", "cache"]);
    expect(w.docker.execs.filter((e) => e.service === "db")).toHaveLength(dbBegins);
    expect(rotationRequests(w).map((r) => r.planHash)).toEqual([result.hash, result.hash]);
    expect(rotationRequests(w)[1]?.details).toContain("this rotation began earlier");
    const now = await current(w);
    expect(stackValues(w)).toContain(now.get("db/password"));
    expectNoValue(w, [...w.old.values(), ...now.values()], error.message, error.hint ?? "");
  });

  it("undoes the other services before the one that stopped it, which does not run", async () => {
    const w = await world();
    w.docker.answer = (service) => (service === "cache" ? 1 : 0);
    await failure(w.rotate(["db", "cache"]));
    const next = await pendingNew(w);
    w.docker.answer = () => 0;
    w.docker.running.delete("cache");
    w.docker.execs.length = 0;
    const down = await failure(w.rotate(["db", "cache"], { undo: true }));
    expect(down.message).toContain("cache does not run in the app's stack");
    expect(down.hint).toContain("Start the stack in Portainer");
    // The app runs on the old values, and so does db again.
    expect(w.docker.execs.map((e) => [e.service, e.env])).toEqual([
      ["db", { OPSCREW_OLD: next.get("db/password"), OPSCREW_NEW: w.old.get("db/password") }],
    ]);
    w.docker.running.add("cache");
    expect(await w.rotate(["db", "cache"], { undo: true })).toMatchObject({ undone: true });
    expect(w.docker.execs.filter((e) => e.service === "db")).toHaveLength(1);
    expect(w.docker.execs.filter((e) => e.service === "cache").at(0)?.env).toEqual({
      OPSCREW_OLD: next.get("cache/password"),
      OPSCREW_NEW: w.old.get("cache/password"),
    });
    expect(await exists(pendingRotationFile(w.deps))).toBe(false);
  });

  it.skipIf(!SH_AVAILABLE)(
    "refuses before anything changes while a restore's data is partly changed: the app would not start (#571)",
    async () => {
      const w = await world();
      const name = `${portainerStackName(w.plan)}_snapshots`;
      w.portainer.volumes.push({
        Name: name,
        Labels: { "com.docker.compose.project": portainerStackName(w.plan) },
      });
      const { docker, files } = markedDocker(
        w.plan,
        { [STOPPED]: "part db 20261011T120000Z\n" },
        { state: "exited", startedAt: "0001-01-01T00:00:00Z" },
      );
      w.services.docker = () => docker;
      const mutations = w.portainer.mutations().length;
      const error = await failure(w.rotate(["db"]));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toBe(
        "An earlier restore left db partly changed in your Portainer, and no version may start on it, so OpsCrew does not rotate or undo a rotation: the app would not start. Nothing was changed.",
      );
      expect(error.hint).toContain("opscrew restore 20261011T120000Z");
      expect(error.hint).toContain("then run the same command again");
      expect(w.docker.execs).toEqual([]);
      expect(w.portainer.mutations()).toHaveLength(mutations);
      expect(rotationRequests(w)).toEqual([]);

      // An undo sets the stack up again too.
      files.delete(STOPPED);
      w.docker.answer = () => 7;
      await failure(w.rotate(["db"]));
      files.set(STOPPED, {
        type: "file",
        mode: 0o600,
        uid: 0,
        gid: 0,
        data: Buffer.from("part db 20261011T120000Z\n"),
      });
      const undo = await failure(w.rotate(["db"], { undo: true }));
      expect(undo.message).toContain("so OpsCrew does not rotate or undo a rotation");
      expect(undo.hint).toContain("then run the same command again");
      expect(undo.hint).not.toContain("rotate again");
      files.delete(STOPPED);
      w.docker.answer = () => 0;
      expect(await w.rotate(["db"])).toMatchObject({ hash: expect.any(String) });
    },
  );

  it("refuses an undo once it began to drop the old values, and finishes when run again", async () => {
    const w = await world();
    let execs = 0;
    const beginCount = commandsOf(w.plan, "cache", "begin");
    w.docker.answer = () => (++execs === beginCount + 1 ? 7 : 0);
    const error = await failure(w.rotate(["cache"]));
    expect(error.message).toContain("while dropping the old value of cache");
    expect(error.hint).toContain("it can no longer be undone");
    const undo = await failure(w.rotate(["cache"], { undo: true }));
    expect(undo.message).toContain("can no longer be undone");
    const result = await w.rotate(["cache"]);
    // The switch was done, and the stack still has its values: the same hash.
    expect(rotationRequests(w).map((r) => r.planHash)).toEqual([result.hash, result.hash]);
    expect(await exists(pendingRotationFile(w.deps))).toBe(false);
  });

  it("switches once more when the stack got the old values back after the switch (113)", async () => {
    const w = await world();
    const before = appStack(w).Env;
    let execs = 0;
    const begins = commandsOf(w.plan, "db", "begin") + commandsOf(w.plan, "cache", "begin");
    w.docker.answer = () => (++execs === begins + 1 ? 7 : 0);
    const error = await failure(w.rotate(["db", "cache"]));
    expect(error.message).toContain("while dropping the old value of cache");
    const next = await pendingNew(w);
    appStack(w).Env = before;
    const sent = w.portainer.mutations().length;
    await w.rotate(["db", "cache"]);
    expect(w.portainer.mutations().length).toBeGreaterThan(sent);
    // One stack plan switches everything here.
    expect(w.deps.reporter.text()).toContain(
      "has the old values again, so the rotation sends the new ones once more.",
    );
    for (const [key, value] of next) {
      expect(stackValues(w)).toContain(value);
      expect(stackValues(w)).not.toContain(w.old.get(key));
    }
    expect(await current(w)).toEqual(new Map([...w.old, ...next]));
  });

  it("undoes a rotation whose stack apply failed: the stack plan with the old values, by its own approval", async () => {
    const w = await world();
    w.portainerOptions.failures = { "PUT /api/stacks/": "the stack could not be redeployed" };
    const error = await failure(w.rotate(["db", "cache"]));
    expect(error.message).toContain("while switching the app to the new values");
    // The values this computer keeps stay the old ones until the rotation is done.
    expect(await current(w)).toEqual(w.old);
    const next = await pendingNew(w);
    expect(next.get("db/password")).not.toBe(w.old.get("db/password"));
    w.portainerOptions.failures = {};
    w.docker.execs.length = 0;

    const undone = await w.rotate(["db", "cache"], { undo: true });
    expect(undone).toMatchObject({ undone: true });
    expect(await current(w)).toEqual(w.old);
    expect(rotationRequests(w).map((r) => r.kind)).toEqual([
      "remote-exec",
      "remote-exec",
      "stack-apply",
    ]);
    expect(rotationRequests(w)[1]?.title).toBe("Put back the old values of db and cache in prod");
    const db = w.docker.execs.find((e) => e.service === "db");
    expect(db?.env).toEqual({
      OPSCREW_OLD: next.get("db/password"),
      OPSCREW_NEW: w.old.get("db/password"),
    });
    expect(stackValues(w)).toContain(w.old.get("db/password"));
    expect(stackValues(w)).not.toContain(next.get("db/password"));
    expect(await exists(pendingRotationFile(w.deps))).toBe(false);
    expect(await exists(credentialsRecordFile(w.deps.paths))).toBe(false);
    expectNoValue(w, [...w.old.values(), ...next.values()], error.message);
  });

  it("goes on with a rotation that began although a service stopped since: its switch starts it again", async () => {
    const w = await world();
    // The rotation stops at cache's change, after db's.
    w.docker.answer = (service) => (service === "cache" ? 1 : 0);
    const error = await failure(w.rotate(["db", "cache"]));
    expect(error.message).toContain("while changing cache to its new value");
    w.docker.answer = () => 0;
    // Another version of OpsCrew starts cache otherwise. Provision refuses an unfinished rotation,
    // so the hint names the version it began with.
    w.docker.stale.add("cache");
    const otherVersion = await failure(w.rotate(["db", "cache"]));
    expect(otherVersion.message).toContain("still runs on a start command from before");
    expect(otherVersion.hint).toBe(
      "Put the plan back as it was when the rotation began, then run `opscrew rotate db cache` to finish it or `opscrew rotate db cache --undo` to put the old values back.",
    );
    w.docker.stale.clear();
    w.docker.running.delete("db");
    // The stack plan's apply creates the app's containers again, db among them.
    const before = w.portainer.calls.length;
    const list = w.docker.listContainers.bind(w.docker);
    w.docker.listContainers = async () => {
      const calls = w.portainer.calls.slice(before);
      if (calls.some((call) => call.startsWith("PUT /api/stacks/"))) w.docker.running.add("db");
      return list();
    };
    const result = await w.rotate(["db", "cache"]);
    expect(result).toMatchObject({ hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await exists(pendingRotationFile(w.deps))).toBe(false);
    expect(w.docker.running.has("db")).toBe(true);
  });

  it("never applies a stack plan with changes without an approval its caller holds", async () => {
    const w = await world();
    const old = w.old.get("db/password") as string;
    const setup = await portainerStacksFor(w.deps, w.plan, w.services, {
      phase: "provision",
      command: "opscrew rotate db",
      rewrite: (environment) => ({
        ...environment,
        values: {
          ...environment.values,
          app: Object.fromEntries(
            Object.entries(environment.values.app).map(([k, v]) => [k, v.replaceAll(old, "x")]),
          ),
        },
      }),
    });
    const planned = await setup.stacks.plan(setup.outputs);
    expect(planned.changes).toBeGreaterThan(0);
    const mutations = w.portainer.mutations().length;
    const error = await failure(setup.stacks.apply(planned));
    expect(error.code).toBe("INTERNAL");
    expect(w.portainer.mutations()).toHaveLength(mutations);
  });

  it("refuses a stack with changes besides the rotation's, and never asks for a value", async () => {
    const without = (name: string) =>
      PRODUCTION_ENV.split("\n")
        .filter((line) => !line.startsWith(`${name}=`))
        .join("\n");
    for (const [env, said] of [
      // A value edited on this computer, an optional one missing from the env file: changes.
      [
        PRODUCTION_ENV.replace(STRIPE, "sk_edited_on_this_computer"),
        "have changes besides the rotation's",
      ],
      [without("NOTE"), "have changes besides the rotation's"],
      // A required one missing: provision's own stop, as the rotation asks for none.
      [without("GREETING"), "Production values are missing for: GREETING"],
    ] as const) {
      const w = await world();
      w.deps.interactive = true;
      await writeFile(join(w.root, "production.env"), `${env}\n`);
      const mutations = w.portainer.mutations().length;
      const error = await failure(w.rotate(["db"]));
      expect(error.message).toContain(said);
      expect(rotationRequests(w)).toEqual([]);
      expect(w.docker.execs).toEqual([]);
      expect(w.portainer.mutations()).toHaveLength(mutations);
      expect(await exists(pendingRotationFile(w.deps))).toBe(false);
    }
  });

  it("plans the stack again after a failed apply: a new hash, which the old one does not approve", async () => {
    const gate: { only?: string } = {};
    const w = await world((request) => gate.only === undefined || request.planHash === gate.only);
    w.portainerOptions.failures = { "PUT /api/stacks/": "the stack could not be redeployed" };
    const error = await failure(w.rotate(["db"]));
    expect(error.message).toContain("while switching the app to the new values");
    const first = rotationRequests(w)[0]?.planHash as string;
    w.portainerOptions.failures = {};
    // Someone changes the app's stack in Portainer meanwhile.
    const app = w.portainer.stacks.find((stack) => stack.Name === portainerStackName(w.plan));
    const stripe = app?.Env.find((pair) => pair.name === "STRIPE_SECRET_KEY");
    if (stripe !== undefined) stripe.value = "edited in Portainer";

    // A script approving the old hash: the new plan is not approved, and nothing goes on.
    gate.only = first;
    const refused = await failure(w.rotate(["db"]));
    expect(refused.code).toBe("APPROVAL_REFUSED");
    const second = rotationRequests(w)[1]?.planHash as string;
    expect(second).not.toBe(first);
    const kept = JSON.parse(await readFile(pendingRotationFile(w.deps), "utf8"));
    // The file keeps the hash it began with: the deploy pause and it agree.
    expect(kept.hash).toBe(first);
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toContain(first);

    gate.only = second;
    const result = await w.rotate(["db"]);
    expect(result.hash).toBe(second);
    expect(stackValue(w, "STRIPE_SECRET_KEY")).toBe(STRIPE);
  });

  it("stops when a deploy changed the stack while the approval was open, then asks for the new plan (#775)", async () => {
    const deployed: { value?: string } = {};
    const w = await world((request) => {
      if (request.kind === "remote-exec" && deployed.value !== undefined) {
        const app = appStack(w);
        const pair = app?.Env.find(({ name }) => name === "STRIPE_SECRET_KEY");
        if (pair !== undefined) pair.value = deployed.value;
        deployed.value = undefined;
      }
      return true;
    });
    const stripe = fakeSecret("stripe-live-key", "given elsewhere");
    deployed.value = stripe;
    const mutations = w.portainer.mutations().length;
    const error = await failure(w.rotate(["db"]));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("changed since the stack plan you approved");
    expect(error.hint).toContain("`opscrew rotate db` again");
    expect(w.docker.execs).toEqual([]);
    expect(w.portainer.mutations()).toHaveLength(mutations);
    // Nothing began: the deploys go on, and the rotation is only planned.
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
    const kept = JSON.parse(await readFile(pendingRotationFile(w.deps), "utf8"));
    expect(kept.step).toBe("planned");

    // This computer gets the value the app got elsewhere.
    const env = join(w.root, "production.env");
    await writeFile(env, (await readFile(env, "utf8")).replace(STRIPE, stripe));
    const result = await w.rotate(["db"]);
    const [first, second] = rotationRequests(w).map(({ planHash }) => planHash);
    expect(second).toBe(result.hash);
    expect(second).not.toBe(first);
    expect(stackValue(w, "STRIPE_SECRET_KEY")).toBe(stripe);
  });

  it("applies the stack plan only under the approval bound to its hash", async () => {
    const w = await world();
    const request = w.deps.approvals.request.bind(w.deps.approvals);
    // An approval record that names another hash than the one the rotation bound.
    w.deps.approvals.request = async (input) => {
      const record = await request(input);
      return input.kind === "remote-exec" ? { ...record, planHash: "0".repeat(64) } : record;
    };
    const mutations = w.portainer.mutations().length;
    const error = await failure(w.rotate(["db"]));
    expect(error.code).toBe("INTERNAL");
    expect(error.message).toContain("only under the approval bound to its hash");
    expect(w.portainer.mutations()).toHaveLength(mutations);
  });

  it("applies the stack plan only when the approval store records the bound approval", async () => {
    const w = await world();
    const request = w.deps.approvals.request.bind(w.deps.approvals);
    // An approval of the bound hash that the approval store never recorded.
    w.deps.approvals.request = async (input) =>
      input.kind === "remote-exec"
        ? {
            id: "unrecorded",
            kind: input.kind,
            title: input.title,
            planHash: input.planHash as string,
            approved: true,
            approver: "test-user",
            decidedAt: "2026-11-08T10:00:00.000Z",
          }
        : request(input);
    const mutations = w.portainer.mutations().length;
    const error = await failure(w.rotate(["db"]));
    expect(error.code).toBe("PLAN_NOT_APPROVED");
    expect(error.message).toContain("This change has not been approved");
    expect(w.portainer.mutations()).toHaveLength(mutations);
  });

  it("refuses before anything changes: a refused approval, a start command from before 025, other names", async () => {
    const refused = await world((request) => request.kind !== "remote-exec");
    const mutations = refused.portainer.mutations().length;
    const error = await failure(refused.rotate(["db"]));
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(refused.docker.execs).toEqual([]);
    expect(refused.portainer.mutations()).toHaveLength(mutations);
    // Kept as planned (a run approved by the hash shown reuses its values); an undo forgets it.
    const planned = JSON.parse(await readFile(pendingRotationFile(refused.deps), "utf8"));
    expect(planned).toMatchObject({ step: "planned", target: "portainer", names: ["db"] });
    expect(await refused.rotate(["db"], { undo: true })).toMatchObject({ undone: true });
    expect(await exists(pendingRotationFile(refused.deps))).toBe(false);
    expect(refused.docker.execs).toEqual([]);

    const stale = await world();
    stale.docker.stale.add("cache");
    const old = await failure(stale.rotate(["db", "cache"]));
    expect(old.message).toContain(
      "cache in your Portainer still runs on a start command from before this version of OpsCrew",
    );
    expect(old.hint).toContain("Run `opscrew provision` first");
    expect(rotationRequests(stale)).toEqual([]);
    expect(stale.docker.execs).toEqual([]);

    // A service that does not run is refused before the approval, not at its first exec.
    stale.docker.stale.clear();
    stale.docker.running.delete("cache");
    const stopped = await failure(stale.rotate(["db", "cache"]));
    expect(stopped.code).toBe("PHASE_PRECONDITION");
    expect(stopped.message).toBe(
      "cache (Valkey) is not running in your Portainer, so OpsCrew can't change its value. Nothing was changed.",
    );
    expect(stopped.hint).toContain("`opscrew provision`");
    expect(rotationRequests(stale)).toEqual([]);
    expect(stale.docker.execs).toEqual([]);
    stale.docker.running.add("cache");

    stale.docker.answer = () => 1;
    await failure(stale.rotate(["db"]));
    const other = await failure(stale.rotate(["cache"]));
    expect(other.message).toContain("The rotation of db in prod is unfinished");
    expect(other.hint).toContain("`opscrew rotate db --undo`");
  });

  it("stops another computer's provision until the rotation has ended (113)", async () => {
    const w = await world();
    w.docker.answer = () => 1;
    await failure(w.rotate(["db"]));
    const stripe = fakeSecret("stripe-live-key", "rotation elsewhere");
    const sent = w.portainer.mutations().length;
    const asked = w.handler.requests.length;
    const error = await elsewhere(w, () => failure(provisionWith(w, stripe)));
    expectHeld(w, error, "Nothing was changed.");
    expect(w.portainer.mutations()).toHaveLength(sent);
    expect(w.handler.requests).toHaveLength(asked);

    w.docker.answer = () => 0;
    await w.rotate(["db"]);
    // The Access token's rotation gives the app no value, so its pause stops no provision.
    const pause = {
      reason: "rotation",
      since: "2026-11-08T09:00:00Z",
      hash: namedPauseHash("access-token", "prod", "shop"),
    };
    w.github.variables.set(DEPLOY_PAUSED_VARIABLE, JSON.stringify({ "shop/prod": pause }));
    expect(await provisionWith(w, stripe)).toMatchObject({ stackApplied: true });
    expect(stackValue(w, "STRIPE_SECRET_KEY")).toBe(stripe);
    expect(stackValue(w, "OPSCREW_DB_PASSWORD")).toBe((await current(w)).get("db/password"));
  });
});

describe.skipIf(!findExecutable("git"))("rotatePortainerServices on a Docker Swarm (#631)", () => {
  const NAMES = ["db", "cache", "search"];
  /** The new values' rounds, as the reporter names them. */
  const ROUNDS = [
    "starting search again with the new value",
    "switching the app to the new values",
    "starting db and cache again with the new value",
  ];

  /** Everything runs on `values` alone: each copy, each data service and Portainer's stack. */
  function expectOn(w: SwarmWorld, values: Map<string, string>, gone: Map<string, string>) {
    const live = w.stack.running();
    expect(w.stack.running("app")).toHaveLength(3);
    expect(w.stack.running("jobs")).toHaveLength(2);
    const held = `${stackValues(w)}${JSON.stringify(live)}`;
    for (const [key, value] of values) {
      expect(held).toContain(value);
      const lost = gone.get(key);
      if (lost !== undefined) expect(held).not.toContain(lost);
      expect([...(w.stack.accepts.get(key.split("/")[0] as string) ?? [])]).toEqual([value]);
    }
    expect(w.stack.dropped).toEqual([]);
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
  }

  /**
   * Ends the next run as a killed process: before its unit number `units` (from 0), or with
   * `inside`, at its first wait in it. Returns what the unit is once it was reached.
   */
  function kill(w: SwarmWorld, units: number, inside = false): { at?: string } {
    const killed: { at?: string } = {};
    const { reporter } = w.deps;
    const { sleep } = w.services;
    const step = reporter.step.bind(reporter);
    let seen = 0;
    reporter.step = (message) => {
      if (message.endsWith(" in your Portainer")) {
        if (seen === units) {
          killed.at = message;
          reporter.step = step;
          if (!inside) throw new Error("killed");
        }
        seen += 1;
      }
      step(message);
    };
    w.services.sleep = async () => {
      if (!inside || killed.at === undefined) return;
      if (sleep !== undefined) w.services.sleep = sleep;
      throw new Error("killed");
    };
    return killed;
  }

  it("one approval covers every round, and the old value is dropped once no copy has it", async () => {
    const w = await swarmWorld();
    const before = w.portainer.bodies.length;
    const result = await w.rotate(NAMES);

    const requests = rotationRequests(w);
    expect(requests.map((r) => r.kind)).toEqual(["remote-exec"]);
    const details = requests[0]?.details ?? "";
    expect(requests[0]?.planHash).toBe(result.hash);
    const hashes = /The stack plans' hashes, in that order: (.+)\./.exec(details)?.[1]?.split(", ");
    expect(hashes).toHaveLength(3);
    for (const said of hashes ?? []) {
      const hash = /^[0-9a-f]{64}/.exec(said)?.[0];
      expect(w.deps.reporter.text()).toContain(hash);
    }
    expect(details).toContain(
      "cache (Valkey, password): it accepts the old and the new value while the app's copies switch, and is started again with its new value once every copy of the app runs on it",
    );
    expect(details).toContain(
      "db (PostgreSQL, password): a short swap; from its change on, a copy of the app not yet replaced can't open a new connection to it; replacing every copy takes up to about 3 minutes.",
    );
    expect(details).toContain(
      "search (Meilisearch, master-key): started again with its new value before the app's copies switch to it",
    );
    expect(details).toContain(
      "its open connections close. From then on, a copy of the app not yet replaced can't open a new connection to it; replacing every copy takes up to about 3 minutes.",
    );

    // Each round's variables: the services that start anew, then the app, then the rest.
    const now = await current(w);
    const sent = w.portainer.bodies
      .slice(before)
      .filter(({ call }) => call.includes("/git/redeploy"))
      .map(({ body }) => {
        const { Env } = body as { Env: { name: string; value: string }[] };
        const of = (name: string) => Env.find((pair) => pair.name === name)?.value ?? "";
        const side = (text: string, key: string) =>
          text.includes(now.get(key) as string)
            ? "new"
            : text.includes(w.old.get(key) as string)
              ? "old"
              : "neither";
        return {
          search: side(of("OPSCREW_SVC_SEARCH_MASTER_KEY"), "search/master-key"),
          app: side(of("DATABASE_URL"), "db/password"),
          db: side(of("OPSCREW_DB_PASSWORD"), "db/password"),
          cache: side(of("OPSCREW_SVC_CACHE_PASSWORD"), "cache/password"),
        };
      });
    expect(sent).toEqual([
      { search: "new", app: "old", db: "old", cache: "old" },
      { search: "new", app: "new", db: "old", cache: "old" },
      { search: "new", app: "new", db: "new", cache: "new" },
    ]);
    expectOn(w, now, w.old);

    // Every command ran on the node that keeps the data, and the last one in the container that
    // Swarm had started meanwhile: not the one the rotation began in.
    const cache = w.docker.containers.filter((_, i) => w.docker.execs[i]?.service === "cache");
    expect(new Set(cache).size).toBe(2);
    expect(w.docker.execs.map((e) => e.service)).toEqual(["db", "cache", "cache"]);
    for (const pause of w.docker.pauses) expect(pause).toContain("prod");
    expect(await exists(pendingRotationFile(w.deps))).toBe(false);
    expectNoValue(w, [...w.old.values(), ...now.values()], ...w.portainer.configs.values());
  });

  it("goes on or goes back after a stop before any of its steps", async () => {
    const w = await swarmWorld();
    const steps: string[] = [];
    for (let units = 0; !steps.at(-1)?.startsWith("Dropping the old value"); units += 1) {
      const before = await current(w);
      const first = kill(w, units);
      await expect(w.rotate(NAMES)).rejects.toThrow("killed");
      steps.push(first.at ?? "");
      // The hold stays, so no deploy runs on a change made half way.
      expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toContain("rotation");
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
      "Changing db to its new value in your Portainer",
      "Changing cache to its new value in your Portainer",
      "Writing the new values in your Portainer",
      ...ROUNDS.map((what) => `${what[0]?.toUpperCase()}${what.slice(1)} in your Portainer`),
      "Starting to drop the old values in your Portainer",
      "Dropping the old value of cache in your Portainer",
    ]);
  });

  it("goes on or goes back after a stop while Swarm still replaces the copies", async () => {
    const w = await swarmWorld();
    for (const units of [3, 4, 5]) {
      const before = await current(w);
      const first = kill(w, units, true);
      await expect(w.rotate(NAMES)).rejects.toThrow("killed");
      expect(first.at?.toLowerCase()).toContain(ROUNDS[units - 3]);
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

  it("stops another computer's provision until the rotation or its undo has ended (113)", async () => {
    for (const undo of [false, true]) {
      const w = await swarmWorld();
      kill(w, 1);
      await expect(w.rotate(["db"])).rejects.toThrow("killed");
      const next = await pendingNew(w);
      // The database takes the new password alone: the old one would lock the app out.
      expect([...(w.stack.accepts.get("db") ?? [])]).toEqual([next.get("db/password")]);
      const stripe = fakeSecret("stripe-live-key", "rotation elsewhere");
      const sent = w.portainer.mutations().length;
      const asked = w.handler.requests.length;
      const error = await elsewhere(w, () => failure(provisionWith(w, stripe)));
      expectHeld(w, error, "Nothing was changed.");
      expect(w.portainer.mutations()).toHaveLength(sent);
      expect(w.handler.requests).toHaveLength(asked);

      await w.rotate(["db"], { undo });
      const values = undo ? w.old : next;
      expectOn(w, values, undo ? next : w.old);
      expect(await provisionWith(w, stripe)).toMatchObject({ stackApplied: true });
      expect(stackValue(w, "STRIPE_SECRET_KEY")).toBe(stripe);
      expect(stackValue(w, "OPSCREW_DB_PASSWORD")).toBe(values.get("db/password"));
    }
  });

  it("stops a provision whose approval waited while another computer's rotation began (113)", async () => {
    const w = await swarmWorld();
    const file = pendingRotationFile(w.deps);
    const sent = w.portainer.mutations().length;
    const ask = w.handler.request.bind(w.handler);
    w.handler.request = async (request) => {
      if (request.kind === "stack-apply") {
        w.handler.request = ask;
        await writeFile(join(w.root, "production.env"), `${PRODUCTION_ENV}\n`);
        kill(w, 1);
        await expect(w.rotate(["db"])).rejects.toThrow("killed");
        await rename(file, `${file}.there`);
      }
      return ask(request);
    };
    const stripe = fakeSecret("stripe-live-key", "rotation elsewhere");
    const error = await failure(provisionWith(w, stripe));
    expectHeld(w, error, "OpsCrew did not apply the stack plan.");
    expect(w.portainer.mutations()).toHaveLength(sent);

    await rename(`${file}.there`, file);
    const next = await pendingNew(w);
    await w.rotate(["db"]);
    expectOn(w, next, w.old);
  });

  it("says before a provision's approval that GitHub didn't tell of a rotation, which then ends by --undo or with the values it gave (113)", async () => {
    const refused = new OpsCrewError(
      "CREDENTIALS_INVALID",
      "GitHub refused to read the repository variable.",
    );
    const silent = new OpsCrewError("PROVIDER_ERROR", "GitHub did not answer within 30 seconds.");
    for (const { unread, done, way } of [
      { unread: refused, done: 1, way: "undo" },
      { unread: silent, done: 1, way: "with the app's values" },
      // Stopped at the app's switch: it goes on, and sends the values of its own computer.
      { unread: silent, done: 2, way: "with its own values" },
    ]) {
      const w = await swarmWorld();
      kill(w, done);
      await expect(w.rotate(["db"])).rejects.toThrow("killed");
      const next = await pendingNew(w);
      const stripe = fakeSecret("stripe-live-key", "rotation elsewhere");
      const read = w.github.getRepoVariable.bind(w.github);
      w.github.getRepoVariable = async (owner, repo, name) => {
        // GitHub answers again once the stack plan was applied; the token's rights stay.
        const again = unread === silent && stackValue(w, "STRIPE_SECRET_KEY") === stripe;
        if (name === DEPLOY_PAUSED_VARIABLE && !again) throw unread;
        return read(owner, repo, name);
      };
      const ask = w.handler.request.bind(w.handler);
      let said = "";
      w.handler.request = async (request) => {
        if (request.kind === "stack-apply") said = w.deps.reporter.text();
        return ask(request);
      };
      const provisioned = await elsewhere(w, () => provisionWith(w, stripe));
      expect(said).toContain(
        `warn: OpsCrew couldn't tell whether \`opscrew rotate\` is changing one of the app's passwords on another computer, or stopped partway there: ${unread.message} If so, this stack plan gives the app the old password again, which can lock the app out until that rotation ends on its own computer: with \`--undo\`, or by going on there with the values this plan gives the app.`,
      );
      // Its approved stack plan sent the old password, which db takes no more.
      expect(provisioned.stackApplied).toBe(true);
      expect(stackValue(w, "STRIPE_SECRET_KEY")).toBe(stripe);
      expect(stackValue(w, "OPSCREW_DB_PASSWORD")).toBe(w.old.get("db/password"));
      w.github.getRepoVariable = read;
      w.handler.request = ask;

      if (done === 1) {
        // The other computer's value is no part of the rotation, whose approval can't carry it.
        const shown = w.deps.reporter.text().length;
        const sent = w.portainer.mutations().length;
        const asked = w.handler.requests.length;
        const error = await failure(w.rotate(["db"]));
        expect(error.code).toBe("PHASE_PRECONDITION");
        expect(error.message).toBe(
          "The app's stacks in your Portainer have changes besides the rotation's (1 change with the values this computer keeps; the stack plan is shown above), so OpsCrew doesn't go on with the rotation yet. Nothing was changed.",
        );
        expect(w.deps.reporter.text().slice(shown)).toContain("the value of STRIPE_SECRET_KEY");
        expect(error.hint).toBe(
          "Run `opscrew rotate db --undo` to put the old values back, which leaves the stacks as they are. Or give this computer what the app got elsewhere since the rotation began (the values the stack plan names, a newer plan), then run `opscrew rotate db` again to go on.",
        );
        expect(w.portainer.mutations()).toHaveLength(sent);
        expect(w.handler.requests).toHaveLength(asked);
        expect([...(w.stack.accepts.get("db") ?? [])]).toEqual([next.get("db/password")]);
      }
      if (way === "undo") {
        const sent = w.portainer.mutations().length;
        await w.rotate(["db"], { undo: true });
        expectOn(w, w.old, next);
        expect(w.portainer.mutations()).toHaveLength(sent);
      } else {
        if (way === "with the app's values") {
          const env = PRODUCTION_ENV.replace(STRIPE, stripe);
          await writeFile(join(w.root, "production.env"), `${env}\n`);
        }
        await w.rotate(["db"]);
        expectOn(w, next, w.old);
      }
      expect(stackValue(w, "STRIPE_SECRET_KEY")).toBe(
        way === "with its own values" ? STRIPE : stripe,
      );
    }
  });

  /**
   * Someone gives the app's stack the values of `env` after the switch, on another computer or in
   * Portainer, and Swarm replaces what that changes.
   */
  function sendBack(w: SwarmWorld, env: { name: string; value: string }[]) {
    appStack(w).Env = env;
    w.stack.deploy(Object.fromEntries(env.map(({ name, value }) => [name, value])));
    for (let i = 0; i < 5; i += 1) w.stack.tick();
    // What that cost the app's copies is not the rotation's doing.
    w.stack.dropped.length = 0;
  }
  const redeploys = (w: SwarmWorld) =>
    w.portainer.mutations().filter((call) => call.includes("/git/redeploy")).length;

  it("after the app's last switch, ends only with the new values in the stack, sent again when it has the old ones (113)", async () => {
    for (const { done, at } of [
      { done: 5, at: "Starting to drop the old values in your Portainer" },
      // The old value of cache is dropped already.
      { done: 7, at: "Checking that the app has the new values in your Portainer" },
    ]) {
      for (const back of [true, false]) {
        const w = await swarmWorld();
        const before = appStack(w).Env;
        const killed = kill(w, done);
        await expect(w.rotate(["db", "cache"])).rejects.toThrow("killed");
        expect(killed.at).toBe(at);
        const next = await pendingNew(w);
        if (back) sendBack(w, before);
        const sent = redeploys(w);
        const execs = w.docker.execs.length;
        await w.rotate(["db", "cache"]);
        expectOn(w, next, w.old);
        expect(await current(w)).toEqual(new Map([...w.old, ...next]));
        // One approval, which names the stack plans it sends again: the app's round and then the
        // services', or the other way round once an old value was dropped.
        expect(redeploys(w) - sent).toBe(back ? 2 : 0);
        expect(
          w.deps.reporter.text().includes("once more, to its services first and then to the app"),
        ).toBe(back && done === 7);
        // A drop leaves nothing to change again: Garage's change would rename the key in use.
        expect(w.docker.execs.slice(execs).map(({ service }) => service)).toEqual([
          ...(back && done === 5 ? ["db", "cache"] : []),
          ...(back || done === 5 ? ["cache"] : []),
        ]);
        const requests = rotationRequests(w);
        expect(requests.map(({ kind }) => kind)).toEqual(["remote-exec", "remote-exec"]);
        // The hashes of the stack plans each approval shows: the same change has the same ones.
        const [first = [], second] = requests.map(({ details = "" }) => {
          const shown =
            /The stack plans' hashes, in that order: ([^.]*)\./.exec(details)?.[1] ?? "";
          return shown.match(/[0-9a-f]{64}/g) ?? [];
        });
        expect(first).toHaveLength(2);
        expect(second).toEqual(!back ? [] : done === 5 ? first : [expect.any(String), first[1]]);
        expect(requests[1]?.planHash === requests[0]?.planHash).toBe(!back || done === 5);
      }
    }
  });

  it("sent the old values back, offers and takes an undo only while no old value was dropped (113)", async () => {
    for (const { done, dropped } of [
      { done: 5, dropped: false },
      { done: 7, dropped: true },
    ]) {
      const w = await swarmWorld();
      const before = appStack(w).Env;
      kill(w, done);
      await expect(w.rotate(["db", "cache"])).rejects.toThrow("killed");
      const next = await pendingNew(w);
      sendBack(w, before);
      // The new values go out again, and Portainer refuses the last of it, before it saves any.
      const refused = "the stack could not be saved";
      const { reporter } = w.deps;
      const step = reporter.step.bind(reporter);
      reporter.step = (message) => {
        if (message.startsWith("Starting db and cache again with the new")) {
          w.portainerOptions.failures = {
            "POST /api/stacks/": refused,
            "PUT /api/stacks/": refused,
          };
        }
        step(message);
      };
      const error = await failure(w.rotate(["db", "cache"]));
      reporter.step = step;
      w.portainerOptions.failures = {};
      expect(error.message).toContain("The rotation stopped while starting db and cache again");
      const ways = [error.hint, rotationRequests(w).at(-1)?.details].join("\n");
      expect(ways.includes("--undo")).toBe(!dropped);
      expect(ways.includes("it can no longer be undone")).toBe(dropped);
      if (dropped) {
        const undo = await failure(w.rotate(["db", "cache"], { undo: true }));
        expect(undo.message).toContain("can no longer be undone");
        expect(undo.hint).toBe("Run `opscrew rotate db cache` to finish it.");
        await w.rotate(["db", "cache"]);
        expectOn(w, next, w.old);
      } else {
        await w.rotate(["db", "cache"], { undo: true });
        expectOn(w, w.old, next);
      }
    }
  });

  it("goes on or goes back though a service that logs in to check its health has started again (113)", async () => {
    const base = planOnSwarm();
    const events = { ...service("events", "redpanda"), options: { login: true } };
    const w = await swarmWorld(
      undefined,
      DeployPlanSchema.parse({ ...base, services: [...base.services, events] }),
    );
    for (const undo of [true, false]) {
      // Before the app's round, and before its own.
      for (const units of [2, 3]) {
        const old = await current(w);
        kill(w, units);
        await expect(w.rotate(["events"])).rejects.toThrow("killed");
        const next = await pendingNew(w);
        // Its data has the new password, and its settings the old one: it doesn't get healthy.
        w.stack.restart("events");
        w.stack.tick();
        expect(w.stack.running("events")).toEqual([]);
        await w.rotate(["events"], { undo });
        if (undo) expectOn(w, old, next);
        else expectOn(w, next, old);
      }
    }
  });

  it("goes only forward once an old value was dropped, wherever sending the new ones again stops (113)", async () => {
    const w = await swarmWorld();
    const steps: string[] = [];
    for (let units = 0, stopped = true; stopped; units += 1) {
      const old = await current(w);
      const before = appStack(w).Env;
      kill(w, 7);
      await expect(w.rotate(["db", "cache"])).rejects.toThrow("killed");
      const next = await pendingNew(w);
      sendBack(w, before);
      const again = kill(w, units);
      stopped = await w.rotate(["db", "cache"]).then(
        () => false,
        (error: Error) => error.message === "killed",
      );
      if (stopped) {
        steps.push(again.at ?? "");
        const undo = await failure(w.rotate(["db", "cache"], { undo: true }));
        expect(undo.message).toContain("can no longer be undone");
        // Nor does the hint for another version of OpsCrew offer it.
        w.docker.stale.add("cache");
        expect((await failure(w.rotate(["db", "cache"]))).hint).toBe(
          "Put the plan back as it was when the rotation began, then run `opscrew rotate db cache` to finish it.",
        );
        w.docker.stale.clear();
        await w.rotate(["db", "cache"]);
      }
      expectOn(w, next, old);
    }
    expect(steps).toEqual([
      "Starting db and cache again with the new value in your Portainer",
      "Switching the app to the new values in your Portainer",
      "Starting to drop the old values in your Portainer",
      "Dropping the old value of cache in your Portainer",
      "Checking that the app has the new values in your Portainer",
    ]);
  });

  it("after the app's last switch, refuses to end while the stack has other changes (113)", async () => {
    for (const { done, undo } of [
      { done: 5, undo: false },
      { done: 5, undo: true },
      { done: 7, undo: false },
    ]) {
      const w = await swarmWorld();
      const stripe = fakeSecret("stripe-live-key", "rotation elsewhere");
      const before = appStack(w).Env.map((pair) =>
        pair.name === "STRIPE_SECRET_KEY" ? { ...pair, value: stripe } : pair,
      );
      kill(w, done);
      await expect(w.rotate(["db", "cache"])).rejects.toThrow("killed");
      const next = await pendingNew(w);
      sendBack(w, before);
      const kept = await readFile(pendingRotationFile(w.deps), "utf8");
      const sent = w.portainer.mutations().length;
      const execs = w.docker.execs.length;
      const error = await failure(w.rotate(["db", "cache"]));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toBe(
        "The app's stack in your Portainer has changes besides the rotation's (the stack plan is shown above). OpsCrew doesn't end the rotation yet. Nothing was changed.",
      );
      expect(error.hint).toBe(
        `Give this computer the values and the plan that the app runs with, or change them back there. Then run \`opscrew rotate db cache\` again to finish it${done === 5 ? ", or `opscrew rotate db cache --undo` to put the old values back" : ""}.`,
      );
      expect(rotationRequests(w)).toHaveLength(1);
      expect(w.portainer.mutations()).toHaveLength(sent);
      expect(w.docker.execs).toHaveLength(execs);
      expect(await readFile(pendingRotationFile(w.deps), "utf8")).toBe(kept);
      expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toContain("rotation");

      if (undo) {
        // Its stack plan, which has its own approval, sends all that this computer keeps.
        await w.rotate(["db", "cache"], { undo });
        expectOn(w, w.old, next);
        expect(rotationRequests(w).map(({ kind }) => kind)).toContain("stack-apply");
        expect(stackValue(w, "STRIPE_SECRET_KEY")).toBe(STRIPE);
        continue;
      }
      const env = PRODUCTION_ENV.replace(STRIPE, stripe);
      await writeFile(join(w.root, "production.env"), `${env}\n`);
      await w.rotate(["db", "cache"]);
      expectOn(w, next, w.old);
      expect(stackValue(w, "STRIPE_SECRET_KEY")).toBe(stripe);
    }
  });

  it("reports no success when the stack got the old values back while the old ones were dropped (113)", async () => {
    const w = await swarmWorld();
    const before = appStack(w).Env;
    const exec = w.docker.containerExec.bind(w.docker);
    w.docker.containerExec = async (...input) => {
      const code = await exec(...input);
      // The changes of db and cache, then the drop of cache's old value.
      if (w.docker.execs.length === 3) sendBack(w, before);
      return code;
    };
    const error = await failure(w.rotate(["db", "cache"]));
    expect(error.message).toBe(
      "The app's stack in your Portainer got the old values back after its switch to the new ones. The rotation stopped while checking that the app has the new values; the old and new values stay on this computer.",
    );
    expect(error.hint).toBe(
      "Make sure that nobody else changes the stack. Then run `opscrew rotate db cache` again to finish it: it has begun to drop the old values, so it can no longer be undone.",
    );
    expect(w.deps.reporter.text()).not.toContain("Rotated the generated secrets");
    expect(await current(w)).toEqual(w.old);
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toContain("rotation");

    const next = await pendingNew(w);
    await w.rotate(["db", "cache"]);
    expectOn(w, next, w.old);
  });

  it("goes back when the undo comes before Swarm began to replace a service", async () => {
    const w = await swarmWorld();
    const { reporter } = w.deps;
    const step = reporter.step.bind(reporter);
    reporter.step = (message) => {
      if (message.startsWith("Starting db and cache again with the new")) w.stack.waiting = true;
      step(message);
    };
    kill(w, 5, true);
    await expect(w.rotate(NAMES)).rejects.toThrow("killed");
    expect(w.stack.waiting).toBe(true);
    const next = await pendingNew(w);
    // The old login has to be added in the container that comes, which starts with the new alone.
    w.services.sleep = async () => {
      w.stack.waiting = false;
    };
    await w.rotate(NAMES, { undo: true });
    expectOn(w, w.old, next);
  });

  it("goes on with an undo stopped before any of its steps", async () => {
    const w = await swarmWorld();
    const before = await current(w);
    const steps: string[] = [];
    for (let units = 0, stopped = true; stopped; units += 1) {
      // Every round is done, and no old value dropped yet: the most an undo has to take back.
      kill(w, 6);
      await expect(w.rotate(NAMES)).rejects.toThrow("killed");
      const next = await pendingNew(w);
      const undo = kill(w, units);
      stopped = await w.rotate(NAMES, { undo: true }).then(
        () => false,
        (error: Error) => error.message === "killed",
      );
      if (stopped) {
        steps.push(undo.at ?? "");
        await w.rotate(NAMES, { undo: true });
      }
      expectOn(w, before, next);
      expect(await current(w)).toEqual(before);
    }
    expect(steps).toEqual([
      "Putting the old values back in your Portainer",
      "Changing cache back to its old value in your Portainer",
      "Changing db back to its old value in your Portainer",
      "Starting search again with the old value in your Portainer",
      "Switching the app back to the old values in your Portainer",
      "Starting db and cache again with the old value in your Portainer",
      "Dropping the new value of cache in your Portainer",
    ]);
    expect(rotationRequests(w).filter((r) => r.kind === "stack-apply").length).toBeGreaterThan(0);
  });

  it("keeps the old value while a copy that has it still runs on a node Swarm can't reach", async () => {
    const w = await swarmWorld();
    w.stack.unreachable = OTHER_NODE_ID;
    const error = await failure(w.rotate(["cache"]));
    expect(error.message).toContain("Copies of ");
    expect(error.message).toContain("app");
    expect(error.message).toContain("The rotation stopped while switching the app");
    expect(error.hint).toContain(`docker stack ps ${w.stack.name}`);
    const next = await pendingNew(w);
    expect([...(w.stack.accepts.get("cache") ?? [])].sort()).toEqual(
      [w.old.get("cache/password") as string, next.get("cache/password") as string].sort(),
    );
    expect(w.stack.dropped).toEqual([]);
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toContain("rotation");

    w.stack.unreachable = undefined;
    await w.rotate(["cache"]);
    expectOn(w, next, w.old);
  });

  it("stops when Swarm goes back to the old settings, until the stack is sent again or undone", async () => {
    const w = await swarmWorld();
    w.stack.broken = "app";
    const error = await failure(w.rotate(["cache"]));
    expect(error.message).toContain("Swarm went back to the version before");
    expect(error.hint).toContain(`Stacks → ${w.stack.name} and choose "Pull and redeploy"`);
    expect(error.hint).toContain("`opscrew rotate cache --undo`");
    // Portainer has the new values already, so going on alone sends nothing.
    const again = await failure(w.rotate(["cache"]));
    expect(again.message).toContain("Swarm went back to the version before");
    expect(w.stack.dropped).toEqual([]);

    w.stack.broken = undefined;
    const next = await pendingNew(w);
    await w.rotate(["cache"], { undo: true });
    expectOn(w, w.old, next);
  });

  it("refuses before anything changes when the app doesn't run as its last deploy meant", async () => {
    const w = await swarmWorld();
    const mutations = w.portainer.mutations().length;
    const app = w.stack.services.get("app");
    if (app === undefined) throw new Error("The stack has no app.");
    app.update = "rollback_completed";
    const back = await failure(w.rotate(["db"]));
    expect(back.code).toBe("PHASE_PRECONDITION");
    expect(back.message).toContain("Swarm went back to the version before");
    expect(back.message).toContain("Nothing was changed.");

    app.update = "completed";
    w.portainerOptions.nodeId = OTHER_NODE_ID;
    const moved = await failure(w.rotate(["db"]));
    expect(moved.code).toBe("PHASE_PRECONDITION");
    expect(moved.message).toContain(`Your app's data is on the Swarm node ${NODE_ID}`);

    expect(rotationRequests(w)).toEqual([]);
    expect(w.docker.execs).toEqual([]);
    expect(w.portainer.mutations()).toHaveLength(mutations);
    expect(await exists(pendingRotationFile(w.deps))).toBe(false);
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
  });

  it("releases the deploys when one left its release command there before the rotation began", async () => {
    let stack: FakeSwarmStack | undefined;
    const w = await swarmWorld((request) => {
      // A deploy that stopped at its release command while the approval was open.
      if (request.kind === "remote-exec") {
        stack?.services.set("release", {
          template: {},
          env: { OPSCREW_RELEASE: "run" },
          replicas: 1,
          copies: [],
        });
      }
      return true;
    });
    stack = w.stack;
    const mutations = w.portainer.mutations().length;
    const error = await failure(w.rotate(["db"]));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("stopped at its release command");
    expect(w.docker.execs).toEqual([]);
    expect(w.portainer.mutations()).toHaveLength(mutations);
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
  });

  it("switches the app alone for a secret of its own", async () => {
    const w = await swarmWorld();
    const before = w.stack.running("app")[0]?.SESSION_SECRET;
    await w.rotate(["app:SESSION_SECRET"]);
    const now = new Set(w.stack.running("app").map((env) => env.SESSION_SECRET));
    expect(now.size).toBe(1);
    expect(now.has(before)).toBe(false);
    expect(rotationRequests(w)[0]?.details).toContain("The stack plans' hashes, in that order:");
    expect(w.docker.execs).toEqual([]);
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
  });
});
