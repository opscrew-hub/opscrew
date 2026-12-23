/**
 * Feature 095's whole flow (plan D1, quickstart "Automated"): a second app joins the server OpsCrew
 * created for a first app with nothing of the first app's project on its side. Two project
 * folders, each with an OpsCrew home of its own as in two GitHub Actions runs, reach one fake
 * server: the first app exports the server's facts; the second app's interview takes them from
 * $OPSCREW_SHARED_SERVER and it makes its join request; the first app plans the join and applies it
 * with the hash a person typed in; the second app is designed and provisioned with its own key,
 * and removed again. A fenced file system fails every read of the first project's files while the
 * second project runs.
 */
import { realpathSync } from "node:fs";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appDirs, type HostFacts } from "@opscrew/connector-ssh-host";
import type { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import type { DeployPlan } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runDestroy } from "../destroy/run";
import { runInterview } from "../interview/run";
import { BEFORE, firstServer, SharedServer } from "../provision/__fixtures__/second-app";
import { type OwnServerConnection, readOwnServer } from "../shared";
import { ensureDeployKey, generateEd25519KeyPair } from "../shared/ssh-keys";
import { ED25519_FINGERPRINT, FakeGitPlatform, type ScriptedRunner, SERVER_IPV4 } from "../testing";
import {
  ANSWERS,
  designFirst,
  designSecond,
  destroyServices,
  type ElsewhereProject,
  type FirstProject,
  firstProject,
  joinServices,
  PUBLIC_PORTS,
  provisionSecond,
  REPOSITORY,
  type SecondProject,
  secondProject,
} from "./__fixtures__/two-projects";
import { exportFacts, type SharedServerFacts, writeFactsFile } from "./facts";
import { joinPhase, readJoinRequest } from "./join";
import { type JoinRequest, joinRequest } from "./request";

/**
 * The test's file system: a read under a path of `forbidden` is recorded in `tried` and fails;
 * every other read goes to the real one. Paths compare without case and with `/` for `\`.
 */
const fence = vi.hoisted(() => {
  const forbidden: string[] = [];
  const tried: string[] = [];
  const norm = (file: string) => file.replace(/\\/g, "/").toLowerCase();
  const under = (file: string) =>
    forbidden.some((folder) => {
      const at = norm(folder);
      const path = norm(file);
      return path === at || path.startsWith(`${at}/`);
    });
  const wrap =
    (read: (...args: never[]) => unknown) =>
    (...args: unknown[]): unknown => {
      const [file] = args;
      const path = file instanceof URL ? file.pathname : String(file);
      if (under(path)) {
        tried.push(path);
        throw new Error(`The test's file system refuses to read ${path}.`);
      }
      return (read as (...args: unknown[]) => unknown)(...args);
    };
  return { forbidden, tried, wrap };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    access: fence.wrap(real.access),
    lstat: fence.wrap(real.lstat),
    open: fence.wrap(real.open),
    opendir: fence.wrap(real.opendir),
    readdir: fence.wrap(real.readdir),
    readFile: fence.wrap(real.readFile),
    stat: fence.wrap(real.stat),
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    accessSync: fence.wrap(real.accessSync),
    existsSync: fence.wrap(real.existsSync),
    lstatSync: fence.wrap(real.lstatSync),
    openSync: fence.wrap(real.openSync),
    readdirSync: fence.wrap(real.readdirSync),
    readFileSync: fence.wrap(real.readFileSync),
    statSync: fence.wrap(real.statSync),
  };
});

afterEach(() => {
  fence.forbidden.length = 0;
  fence.tried.length = 0;
});

/**
 * Runs `step` as the second project's run: the fence fails every read of the first project's
 * deploy key, repository folder and OpsCrew home, also by their real paths.
 */
async function inSecondProject<T>(first: FirstProject, step: () => Promise<T>): Promise<T> {
  const { paths } = first.deps;
  for (const path of [paths.files.deployKey, paths.root, paths.homeDir]) {
    fence.forbidden.push(path, realpathSync.native(path));
  }
  try {
    return await step();
  } finally {
    fence.forbidden.length = 0;
  }
}

/** Plan D1's steps 1 to 3: the facts exported and taken, the join request made. */
interface Requested {
  server: SharedServer;
  first: FirstProject;
  second: SecondProject;
  facts: SharedServerFacts;
  /** The facts as the second app's run got them ($OPSCREW_SHARED_SERVER). */
  factsText: string;
  /** The join request as the first app's run got it (`--request '<its JSON>'`). */
  request: JoinRequest;
}

async function requested(on: ElsewhereProject = {}): Promise<Requested> {
  const server = new SharedServer(firstServer());
  const first = await firstProject();
  const home = await mkdtemp(join(tmpdir(), "opscrew-landing-home-"));
  const second = await secondProject(server, home, on);
  // 1. The first app's project exports the facts, to a file outside both repositories.
  const facts = await exportFacts(first.deps);
  const carried = await mkdtemp(join(tmpdir(), "opscrew-carried-"));
  const file = await writeFactsFile(first.deps.paths, join(carried, "shop.json"), facts);
  const factsText = await readFile(file, "utf8");
  // 2 and 3. The second app's run gets them as $OPSCREW_SHARED_SERVER, then makes its request.
  const sent = await inSecondProject(first, async () => {
    const env = { ...second.deps.env, OPSCREW_SHARED_SERVER: factsText };
    await runInterview(
      { ...second.deps, env },
      { answers: { ...ANSWERS, "server.shares": "$OPSCREW_SHARED_SERVER" } },
    );
    return joinRequest(second.deps);
  });
  const request = readJoinRequest(JSON.stringify(sent), "--request");
  return { server, first, second, facts, factsText, request };
}

/** Plan D1's steps 1 to 5, and what each left. */
interface FactsFlow extends Requested {
  /** The join plan's hash the plan run showed, and the person typed in for the apply run. */
  hash: string;
  /** The deploy user's keys right after the join. */
  joined: string[];
  /** The second app's plan, as its design wrote it. */
  plan: DeployPlan;
  /** The logins the second app's design read the server with. */
  logins: OwnServerConnection[];
  /** The hash of the host plan the second app's provision applied. */
  hostPlanHash: string | undefined;
  /** The reads of the first project's files the second project tried. */
  tried: string[];
}

async function factsFlow(on: ElsewhereProject = {}): Promise<FactsFlow> {
  const done = await requested(on);
  const { server, first, second, request } = done;
  // 4. The first app's runs: the plan run shows the hash, a person types it in for the apply run.
  const services = joinServices(server);
  const planned = await joinPhase(first.deps, request, { planOnly: true, services });
  first.typed.hash = planned.hash;
  await joinPhase(first.deps, request, { services });
  const joined = [...(server.facts.deployUser?.keys ?? [])];
  // 5. The second app's design and provision, with its own key.
  const { plan, logins, hostPlanHash } = await inSecondProject(first, async () => {
    const designed = await designSecond(second, server);
    const provisioned = await provisionSecond(second);
    return { ...designed, hostPlanHash: provisioned.hostPlanHash };
  });
  return {
    ...done,
    hash: planned.hash,
    joined,
    plan,
    logins,
    hostPlanHash,
    tried: [...fence.tried],
  };
}

let ran: Promise<FactsFlow> | undefined;

/** {@link factsFlow}, run once for the tests that only read what it left. */
function fromCi(): Promise<FactsFlow> {
  ran ??= factsFlow();
  return ran;
}

/**
 * Today's route, on one computer: the second app's interview names the first app's folder, in the
 * OpsCrew home both projects share, then the second app's design and provision.
 */
async function folderFlow() {
  const server = new SharedServer(firstServer());
  const first = await firstProject();
  const second = await secondProject(server, first.deps.paths.homeDir);
  await runInterview(second.deps, {
    answers: { ...ANSWERS, "server.shares": first.deps.paths.root },
  });
  await designSecond(second, server);
  await provisionSecond(second);
  return { first, second, server };
}

/** The `-i` key files of `runner`'s ssh calls since call `from`. */
function keyFiles(runner: ScriptedRunner, from = 0): string[] {
  return runner.calls
    .slice(from)
    .filter((call) => call.command === "ssh")
    .flatMap((call) => {
      const at = call.args.indexOf("-i");
      return at < 0 ? [] : [call.args[at + 1] as string];
    });
}

/** The error `promise` rejects with. */
function refusal(promise: Promise<unknown>): Promise<OpsCrewError> {
  return promise.then(
    () => {
      throw new Error("expected a refusal");
    },
    (error: unknown) => error as OpsCrewError,
  );
}

/** The second app's own deploy key line, as its project keeps it. */
async function ownKey(second: SecondProject): Promise<string> {
  return (await ensureDeployKey(second.deps.paths, second.deps.redactor)).publicKeyOpenSsh;
}

/** The lines of `secrets` a leak would show (a PEM's header and footer aside): JSON shows `\n`. */
function secretLines(...secrets: string[]): string[] {
  return secrets
    .flatMap((secret) => secret.split(/\r?\n/))
    .map((line) => line.trim())
    .filter((line) => line.length >= 16 && !line.startsWith("-----"));
}

/**
 * Every secret the two projects hold: the first app's deploy key, the second app's and the
 * Cloudflare token of the fixture's shared Cloudflare client.
 */
async function fixtureSecrets(flow: FactsFlow): Promise<string[]> {
  const { paths, redactor } = flow.second.deps;
  const { privateKeyOpenSsh } = await ensureDeployKey(paths, redactor);
  return secretLines(flow.first.key, privateKeyOpenSsh, fakeSecret("cloudflare-token", "shared"));
}

/** What each project printed, asked to approve, recorded as its phases' summaries and audited. */
async function told(flow: FactsFlow): Promise<Record<string, string>> {
  const { first, second } = flow;
  return {
    "the first project's output": first.deps.reporter.text(),
    "the first project's approvals": JSON.stringify(first.handler.requests),
    "the first project's summaries": JSON.stringify(await first.deps.state.read()),
    "the first project's audit": JSON.stringify(first.deps.audit.entries),
    "the second project's output": second.deps.reporter.text(),
    "the second project's approvals": JSON.stringify(second.handler.requests),
    "the second project's summaries": JSON.stringify(await second.deps.state.read()),
    "the second project's audit": JSON.stringify(second.deps.audit.entries),
  };
}

/** Every file the second app's repository committed, and its commit messages. */
async function committed(second: SecondProject): Promise<string> {
  const files = (await second.git("ls-tree", "-r", "--name-only", "HEAD")).split("\n");
  const texts = await Promise.all(
    files.filter(Boolean).map((file) => readFile(join(second.root, file), "utf8").catch(() => "")),
  );
  return [...texts, await second.git("log", "--format=%B")].join("\n");
}

/** The text of every file under `folder`, `.git` aside. */
async function filesUnder(folder: string): Promise<string> {
  const names = await readdir(folder, { recursive: true });
  const texts = await Promise.all(
    names
      .filter((name) => !name.split(/[\\/]/).includes(".git"))
      .map((name) => readFile(join(folder, name), "utf8").catch(() => "")),
  );
  return texts.join("\n");
}

/**
 * The server's facts with the second app's own deploy key (made in its project, so another one in
 * each run) named instead of spelled.
 */
async function serverState(second: SecondProject, server: SharedServer): Promise<HostFacts> {
  const key = (await ownKey(second)).split(" ")[1] as string;
  return JSON.parse(JSON.stringify(server.facts).replaceAll(key, "<the second app's key>"));
}

describe("a second app set up from CI, in two project folders that share no OpsCrew home", () => {
  it("runs plan D1's steps against one fake server, and both apps end on it, recorded (SC-1)", async () => {
    const { first, second, server, facts, request, hash, joined, plan, hostPlanHash } =
      await fromCi();
    expect(second.deps.paths.homeDir).not.toBe(first.deps.paths.homeDir);
    // 2 and 3. The second app took the facts' server, and asks with its own key to join "shop".
    const own = await ownKey(second);
    expect(request).toEqual({
      schemaVersion: 1,
      kind: "opscrew-join-request",
      app: "landing",
      environment: "prod",
      repository: REPOSITORY,
      publicKey: own.split(" ").slice(0, 2).join(" "),
      first: { environment: "prod", name: "shop" },
    });
    // 4. The join added that one line, applied with the hash the person typed in.
    expect(joined).toEqual([...BEFORE, `${request.publicKey} opscrew-join landing`]);
    const joins = server.applies.filter((apply) => apply.plan.purpose === "join");
    expect(joins.map((apply) => apply.options.approvedHash)).toEqual([hash]);
    // 5. Designed beside "shop", then set up as today's second apps are, with its own key.
    expect(plan.target).toMatchObject({
      provider: "own",
      shares: { app: "shop", provider: "hetzner" },
    });
    const setup = server.applies.find((apply) => apply.plan.purpose === "setup");
    expect(setup?.options.approvedHash).toBe(hostPlanHash);
    expect(await readOwnServer(second.deps.paths)).toMatchObject({
      user: "deploy",
      keyPath: second.deps.paths.files.deployKey,
      hostKey: ED25519_FINGERPRINT,
      shares: { facts },
      joined: true,
    });

    // Both apps on the one server: the first app's container and its key line stay; the second
    // app's key line, folders and record, which names the first app and its repository, are there.
    expect(server.facts.containers).toContainEqual(
      expect.objectContaining({ project: "shop", running: true }),
    );
    expect(server.facts.deployUser?.keys).toEqual([...BEFORE, own]);
    expect(server.facts.apps.map((app) => app.record)).toEqual([
      expect.objectContaining({
        app: "landing",
        state: "active",
        shares: { app: "shop" },
        repository: expect.stringContaining(REPOSITORY),
      }),
    ]);
    const dirs = appDirs("landing");
    for (const path of [dirs.app, dirs.data]) {
      expect(server.facts.dirs).toContainEqual(expect.objectContaining({ path, kind: "dir" }));
    }
  });

  it("holds no fixture secret in the facts, the request, any output, summary, approval or audit entry, or a commit (SC-2)", async () => {
    const flow = await fromCi();
    const secrets = await fixtureSecrets(flow);
    expect(secrets.length).toBeGreaterThan(0);
    const commits = await committed(flow.second);
    const texts: Record<string, string> = {
      "the facts": flow.factsText,
      "the join request": JSON.stringify(flow.request),
      ...(await told(flow)),
      "the second app's commits": commits,
    };
    for (const [where, text] of Object.entries(texts)) {
      for (const secret of secrets) expect(text, where).not.toContain(secret);
    }
    // The facts hold the server's address; the join request and the committed files don't
    // (FR-9502).
    expect(flow.factsText).toContain(SERVER_IPV4);
    expect(JSON.stringify(flow.request)).not.toContain(SERVER_IPV4);
    expect(commits).not.toContain(SERVER_IPV4);
  });

  it("logs the second app in with its own key only: the fence on the first project's files never throws (SC-3)", async () => {
    const { first, second, logins, tried } = await fromCi();
    expect(tried).toEqual([]);
    const own = second.deps.paths.files.deployKey;
    expect(logins.length).toBeGreaterThan(0);
    for (const login of logins) {
      expect(login).toMatchObject({
        host: SERVER_IPV4,
        user: "deploy",
        keyPath: own,
        hostKey: ED25519_FINGERPRINT,
      });
    }
    const used = keyFiles(second.runner);
    expect(used.length).toBeGreaterThan(0);
    expect(used.every((file) => file === own)).toBe(true);
    // The first app's key logged in only in its own project, for the join; nothing of the second
    // project holds it.
    expect(keyFiles(first.runner)).toContain(first.deps.paths.files.deployKey);
    const held = `${await filesUnder(second.deps.paths.homeDir)}\n${await filesUnder(second.root)}`;
    for (const line of secretLines(first.key)) expect(held).not.toContain(line);
  });

  it("applies nothing without the planned hash typed in: the fake server stays as it was (SC-4)", async () => {
    const { first, server, request } = await requested();
    const before = structuredClone(server.facts);
    const services = joinServices(server);
    const planned = await joinPhase(first.deps, request, { planOnly: true, services });
    // Nobody typed a hash, then someone typed another one.
    for (const typed of [undefined, "0".repeat(64)]) {
      first.typed.hash = typed;
      const error = await refusal(joinPhase(first.deps, request, { services }));
      expect(error.code).toBe("APPROVAL_REFUSED");
    }
    expect(first.handler.requests.map((asked) => asked.planHash)).toEqual([
      planned.hash,
      planned.hash,
    ]);
    expect(server.applies).toEqual([]);
    expect(server.facts).toEqual(before);
    expect(first.deps.audit.entries.some((entry) => entry.action === "host join")).toBe(false);
  });

  it("applies nothing for a request changed since its plan, and the request as planned applies with its hash (SC-4)", async () => {
    const { first, server, request } = await requested();
    const before = structuredClone(server.facts);
    const services = joinServices(server);
    const planned = await joinPhase(first.deps, request, { planOnly: true, services });
    first.typed.hash = planned.hash;
    const [type, key] = generateEd25519KeyPair("someone-else").publicKeyOpenSsh.split(" ");
    for (const changed of [
      { ...request, publicKey: `${type} ${key}` },
      { ...request, repository: "example/someone-else" },
    ]) {
      const error = await refusal(joinPhase(first.deps, changed, { services }));
      expect(error.code).toBe("APPROVAL_REFUSED");
      expect(server.applies).toEqual([]);
      expect(server.facts).toEqual(before);
    }
    const applied = await joinPhase(first.deps, request, { services });
    expect(applied).toMatchObject({ applied: true, hash: planned.hash });
    expect(server.facts.deployUser?.keys).toEqual([
      ...BEFORE,
      `${request.publicKey} opscrew-join landing`,
    ]);
  });

  it("removes the second app with its own key: its key line, folder and record go, and the first app stays (User Story 3)", async () => {
    const { first, second, server } = await factsFlow();
    second.engine.changes = [];
    const calls = second.runner.calls.length;
    await inSecondProject(first, () =>
      runDestroy(second.deps, { services: destroyServices(second), confirm: async () => true }),
    );
    expect(fence.tried).toEqual([]);
    const used = keyFiles(second.runner, calls);
    expect(used.length).toBeGreaterThan(0);
    expect(used.every((file) => file === second.deps.paths.files.deployKey)).toBe(true);
    expect(server.facts.deployUser?.keys).toEqual(BEFORE);
    expect(server.facts.apps.find((app) => app.name === "landing")).toBeUndefined();
    expect(server.facts.dirs.find((dir) => dir.path === appDirs("landing").app)).toBeUndefined();
    expect(server.facts.containers).toContainEqual(
      expect.objectContaining({ project: "shop", running: true }),
    );
    expect(await readOwnServer(second.deps.paths)).toBeUndefined();
  });

  it("leaves the server as today's route does with the first app's folder on the same computer (FR-9510)", async () => {
    const ci = await fromCi();
    const today = await folderFlow();
    // Today's route logged in with the first app's key until the second app's own was there.
    expect(keyFiles(today.second.runner)).toContain(today.first.deps.paths.files.deployKey);
    expect(await serverState(ci.second, ci.server)).toEqual(
      await serverState(today.second, today.server),
    );
  });

  it("lists the second app's ports in target.sharedPorts on the first app's next design (SC-1, FR-9509)", async () => {
    const { first, second, server, plan } = await factsFlow();
    expect(plan.app.publicPorts).toEqual(PUBLIC_PORTS);
    expect(server.facts.apps.map((app) => app.record?.publicPorts)).toEqual([
      ["2466/udp", "2467/udp"],
    ]);
    // The second app's project knows no folder of the first app: its last line names the project.
    expect(second.deps.reporter.text()).toContain(
      'in the project of "shop", run `opscrew design`, then `opscrew provision`: its plan then lists 2466/udp and 2467/udp in target.sharedPorts',
    );
    const { target } = await designFirst(first, server);
    expect(target).toMatchObject({
      provider: "hetzner",
      sharedPorts: PUBLIC_PORTS.map((entry) => ({ app: "landing", ...entry })),
    });
  });

  it("drops the removed second app's ports from the first app's next design (User Story 3)", async () => {
    const { first, second, server } = await factsFlow();
    expect((await designFirst(first, server)).target).toHaveProperty("sharedPorts");
    second.engine.changes = [];
    const { remaining } = await inSecondProject(first, () =>
      runDestroy(second.deps, { services: destroyServices(second), confirm: async () => true }),
    );
    expect(remaining.join("\n")).toContain(
      'The firewall of "shop"\'s server may still let 2466/udp and 2467/udp in.',
    );
    expect((await designFirst(first, server)).target).not.toHaveProperty("sharedPorts");
  });
});

describe("a second app whose Azure DevOps project and repository have a space in their names (102)", () => {
  it("joins, provisions, and joins again from a clone over SSH, its address the same throughout", async () => {
    const token = fakeSecret("generic-password", "azure-origin");
    const registryToken = fakeSecret("generic-password", "registry");
    const flow = await factsFlow({
      origin: `https://ana:${token}@dev.azure.com/example/My%20Project/_git/My%20Repo`,
      env: { OPSCREW_REGISTRY_USER: "landing", OPSCREW_REGISTRY_TOKEN: registryToken },
      cicd: { provider: "azure-pipelines", registry: "acr", registryHost: "landing.azurecr.io" },
      gitPlatform: azurePlatform(),
    });
    const { first, second, server, request } = flow;
    const repository = "https://dev.azure.com/example/My%20Project/My%20Repo";
    expect(request.repository).toBe(repository);
    expect(flow.joined).toEqual([...BEFORE, `${request.publicKey} opscrew-join landing`]);
    const recorded = () => server.facts.apps.map((app) => app.record?.repository);
    expect(recorded()).toEqual([repository]);

    const ssh = "git@ssh.dev.azure.com:v3/example/My%20Project/My%20Repo";
    await second.git("remote", "set-url", "origin", ssh);
    const again = await inSecondProject(first, () => joinRequest(second.deps));
    expect(again.repository).toBe(repository);
    const services = joinServices(server);
    const planned = await joinPhase(first.deps, again, { planOnly: true, services });
    first.typed.hash = planned.hash;
    await joinPhase(first.deps, again, { services });
    expect(recorded()).toEqual([repository]);

    for (const text of [
      JSON.stringify([request, again]),
      JSON.stringify(server.applies.map((apply) => apply.plan)),
      JSON.stringify(server.facts),
      ...Object.values(await told(flow)),
      await committed(second),
    ]) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(registryToken);
    }
  });
});

/** Azure DevOps, with what a provision asks of it alone. */
function azurePlatform(): FakeGitPlatform {
  return Object.assign(new FakeGitPlatform(), {
    ensurePipeline: async () => undefined,
    restrictPipelineVariables: async () => undefined,
  });
}

describe("a second app whose repository is on the user's own Git host, on a port (102)", () => {
  const HOST = "git.example.com:8443";
  const token = fakeSecret("forgejo-token");

  it("joins, provisions, joins again with another key and leaves, its record the same repository throughout", async () => {
    const flow = await factsFlow({
      origin: `https://ana:${token}@${HOST}/Example/Landing.git`,
      env: { FORGEJO_HOST: HOST },
      cicd: { provider: "forgejo-actions", registry: "forgejo-registry", host: HOST },
      gitPlatform: new FakeGitPlatform(),
    });
    const { first, second, server, request } = flow;
    const repository = `https://${HOST}/Example/Landing`;
    expect(request.repository).toBe(repository);
    expect(flow.joined).toEqual([...BEFORE, `${request.publicKey} opscrew-join landing`]);
    const recorded = () => server.facts.apps.map((app) => app.record?.repository);
    expect(recorded()).toEqual([repository]);

    // Asked for again after its own provision, from a clone that spells origin otherwise.
    await second.git("remote", "set-url", "origin", `ssh://git@git.example.com:22/example/landing`);
    const again = await inSecondProject(first, () => joinRequest(second.deps));
    expect(again.repository).toBe(`https://${HOST}/example/landing`);
    const [type, key] = generateEd25519KeyPair("another-computer").publicKeyOpenSsh.split(" ");
    const moved = { ...again, publicKey: `${type} ${key}` };
    const services = joinServices(server);
    const planned = await joinPhase(first.deps, moved, { planOnly: true, services });
    first.typed.hash = planned.hash;
    expect((await joinPhase(first.deps, moved, { services })).applied).toBe(true);
    expect(server.facts.deployUser?.keys).toEqual([
      ...BEFORE,
      `${moved.publicKey} opscrew-join landing`,
    ]);
    expect(recorded()).toEqual([repository]);

    // The token in origin is nowhere: not in the request, a plan, an approval or an audit entry.
    const texts: Record<string, string> = {
      "the join requests": JSON.stringify([request, again]),
      "the host plans": JSON.stringify(server.applies.map((apply) => apply.plan)),
      "the server": JSON.stringify(server.facts),
      ...(await told(flow)),
      "the second app's commits": await committed(second),
    };
    for (const [where, text] of Object.entries(texts)) expect(text, where).not.toContain(token);
  });
});
