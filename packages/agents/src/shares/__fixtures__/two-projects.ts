/**
 * The two project folders of feature 095's whole flow (`from-ci.test.ts`): the first app `shop`,
 * provisioned on a server OpsCrew created, and the second app `landing` (a static site from
 * {@link REPOSITORY}), each in a repository folder with an OpsCrew home of its own, as two GitHub
 * Actions runs have them. Both reach one fake server ({@link SharedServer}); nothing here reaches
 * the network, a model or a real server.
 */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import type { RemoteExec } from "@opscrew/contracts";
import { NodeCommandRunner } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type Architecture,
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../../context";
import { runDesign } from "../../design/run";
import type { DestroyServices } from "../../destroy/types";
import type { InterviewAnswers } from "../../interview/questions";
import type { SharedServer } from "../../provision/__fixtures__/second-app";
import { runProvision } from "../../provision/run";
import { deploymentRecord } from "../../provision/steps";
import type { ProvisionServices } from "../../provision/types";
import {
  generateEd25519KeyPair,
  knownHostsName,
  type OwnServerConnection,
  updateServerAddresses,
} from "../../shared";
import { inspectOwnServerForDesign } from "../../shared/own-server-design";
import {
  asProvisioned,
  createTestPhaseDeps,
  ED25519,
  euCatalog,
  FakeDestroyGitHub,
  type FakeGitPlatform,
  fakeSharedCloudflare,
  makeFacts,
  makeRequirements,
  OwnEngine,
  ownCloudflare,
  ownRunner,
  PUBLIC_CHANGES,
  provisioned,
  ScriptedApprovalHandler,
  ScriptedRunner,
  SERVER_IPV4,
  staticSpaFacts,
  type TestPhaseDeps,
  testPlan,
} from "../../testing";
import type { JoinServices } from "../join";
import { firstAppPaths } from "../reference";

/** The second app's domain, on Cloudflare. */
export const DOMAIN = "landing.example.com";
/** The second app's repository on GitHub (`owner/repo`), as its join request names it. */
export const REPOSITORY = "example/landing";
/**
 * The second app's public ports, beside its site: a game's, as its `opscrew/declared.yaml` sets
 * them and the first app's `target.sharedPorts` lists them.
 */
export const PUBLIC_PORTS = [
  { port: 2466, protocol: "udp" },
  { port: 2467, protocol: "udp" },
] as const;
/** The second project's clock, as design's tests of a second app set it. */
const NOW = new Date("2026-11-19T12:00:00.000Z");

/** The second app's interview answers, its server's aside: a server the user already has. */
export const ANSWERS: InterviewAnswers = {
  expectedMonthlyUsers: "<1k",
  budgetMonthly: { amount: 10, currency: "EUR" },
  uptime: "standard",
  domain: DOMAIN,
  dnsProvider: "cloudflare",
  provider: "own",
};

/** Cloudflare's IP ranges, as its public endpoint answers them; any other request fails. */
const cloudflareRanges: PhaseDeps["fetch"] = async (input) => {
  if (String(input) !== "https://api.cloudflare.com/client/v4/ips") {
    throw new Error(`Unexpected network call in a test: ${String(input)}`);
  }
  return new Response(
    JSON.stringify({
      success: true,
      errors: [],
      result: { ipv4_cidrs: ["173.245.48.0/20"], ipv6_cidrs: ["2400:cb00::/32"] },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

/** The first app's project ({@link firstProject}). */
export interface FirstProject {
  /** Its deps, in its own repository folder and OpsCrew home. */
  deps: TestPhaseDeps;
  runner: ScriptedRunner;
  handler: ScriptedApprovalHandler;
  /** The content of its deploy key file (synthetic): only this project may read it. */
  key: string;
  /**
   * The join plan's hash a person typed in when starting the apply run: an approval passes for
   * that hash only, as with `opscrew shares join --approve <hash>`.
   */
  typed: { hash?: string };
}

/**
 * The first app `shop` (a site behind Cloudflare's proxy, or `plan`) provisioned on the server
 * OpsCrew created for it at {@link SERVER_IPV4}, in a repository folder and an OpsCrew home of its
 * own: its plan, the server's address, its deploy key (synthetic content, its public half a real one
 * made now) and the server's pinned host key ({@link ED25519}).
 */
export async function firstProject(
  plan: DeployPlan = testPlan({ deployed: true, domain: "shop.example.com" }),
): Promise<FirstProject> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-shop-"));
  const home = await mkdtemp(join(tmpdir(), "opscrew-shop-home-"));
  const typed: FirstProject["typed"] = {};
  const handler = new ScriptedApprovalHandler(
    (request) => request.planHash !== undefined && request.planHash === typed.hash,
  );
  const runner = ownRunner();
  const base = await createTestPhaseDeps({
    root,
    env: { OPSCREW_HOME: home },
    runner,
    approvalHandler: handler,
  });
  // Its paths as `firstApp` lays them out for the project a command runs in.
  const paths = firstAppPaths(base.paths, { root, environment: "prod" });
  await writeArtifact("plan", paths.files.plan, asProvisioned(plan));
  await updateServerAddresses(paths, (current) => ({
    ...current,
    deployment: { ipv4: SERVER_IPV4 },
  }));
  const key = fakeSecret("private-key-pem", "first-app-deploy-key");
  await mkdir(dirname(paths.files.deployKey), { recursive: true });
  await writeFile(paths.files.deployKey, key, { mode: 0o600 });
  const publicKey = generateEd25519KeyPair("opscrew-deploy@shop").publicKeyOpenSsh;
  await writeFile(paths.files.deployKeyPub, `${publicKey}\n`);
  await writeFile(
    paths.files.knownHosts,
    `${knownHostsName(SERVER_IPV4)} ssh-ed25519 ${ED25519}\n`,
  );
  return { deps: { ...base, paths }, runner, handler, key, typed };
}

/** A project whose repository isn't on GitHub. */
export interface ElsewhereProject {
  /** Its `origin` remote. */
  origin?: string;
  /** The variables that name its Git host. */
  env?: Record<string, string>;
  /** `plan.yaml`'s `cicd`, which the user sets after design. */
  cicd?: Record<string, unknown>;
  gitPlatform?: FakeGitPlatform;
  /** `false`: a website alone, without {@link PUBLIC_PORTS}. */
  publicPorts?: false;
}

/** The second app's project ({@link secondProject}). */
export interface SecondProject {
  root: string;
  deps: TestPhaseDeps;
  runner: ScriptedRunner;
  handler: ScriptedApprovalHandler;
  /** Runs git in the project's folder and returns its output. */
  git: (...args: string[]) => Promise<string>;
  engine: OwnEngine;
  github: FakeDestroyGitHub;
  /** What its provision reaches: `server` among them. */
  services: ProvisionServices;
  /** {@link ElsewhereProject.cicd}. */
  cicd?: Record<string, unknown>;
}

/**
 * The second app `landing` before its interview: a git project whose `origin` is
 * {@link REPOSITORY} on GitHub (pushes go to a bare repository), with a committed Dockerfile, what
 * detection found (a static site) and {@link PUBLIC_PORTS} in its `opscrew/declared.yaml`; its OpsCrew home `home`; every approval granted; and fakes
 * for the engine (its records point at {@link SERVER_IPV4}), GitHub, Cloudflare and `server`.
 */
export async function secondProject(
  server: SharedServer,
  home: string,
  on: ElsewhereProject = {},
): Promise<SecondProject> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-landing-"));
  const bare = await mkdtemp(join(tmpdir(), "opscrew-landing-remote-"));
  const real = new NodeCommandRunner();
  const git = async (cwd: string, ...args: string[]) => {
    const result = await real.run("git", ["-C", cwd, ...args]);
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  await git(bare, "init", "--bare", "-b", "main");
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.name", "OpsCrew Test");
  await git(root, "config", "user.email", "test@example.invalid");
  await git(root, "config", "commit.gpgsign", "false");
  const origin = on.origin ?? `https://github.com/${REPOSITORY}.git`;
  await git(root, "remote", "add", "origin", origin);
  await git(root, "remote", "set-url", "--push", "origin", bare);
  await writeFile(join(root, "Dockerfile"), "FROM node:22-alpine\nUSER node\n");
  await writeFile(join(root, ".gitignore"), ".opscrew/\n.env\n");
  await git(root, "add", "Dockerfile", ".gitignore");
  await git(root, "commit", "-m", "init");
  // Git runs with this computer's environment, as in the provision tests, and this project's own
  // OpsCrew home.
  const { TF_VAR_server_ipv4: _ipv4, TF_VAR_server_ipv6: _ipv6, ...inherited } = process.env;
  const handler = new ScriptedApprovalHandler(() => true);
  const runner = ownRunner();
  const deps = await createTestPhaseDeps({
    root,
    env: { ...inherited, ...on.env, OPSCREW_HOME: home },
    runner,
    approvalHandler: handler,
    interactive: false,
    fetch: cloudflareRanges,
    clock: { now: () => NOW },
  });
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-11-19T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: staticSpaFacts(),
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  const ports = PUBLIC_PORTS.map((p) => `    - { port: ${p.port}, protocol: ${p.protocol} }`);
  const declared = ["schemaVersion: 1", "app:", "  publicPorts:", ...ports, ""].join("\n");
  if (on.publicPorts !== false) await writeFile(deps.paths.files.declared, declared);
  const engine = new OwnEngine(PUBLIC_CHANGES, {
    server_ipv4: SERVER_IPV4,
    server_ipv6: null,
    url: `https://${DOMAIN}`,
    servers: { own: { ipv4: SERVER_IPV4, ipv6: null } },
  });
  const github = new FakeDestroyGitHub();
  const services: ProvisionServices = {
    engine: async () => engine,
    ...(on.gitPlatform === undefined
      ? { github }
      : { github: null, gitPlatform: on.gitPlatform.client }),
    cloudflare: ownCloudflare(),
    tcpConnect: async () => true,
    sleep: async () => undefined,
    own: { host: server, homeDir: await mkdtemp(join(tmpdir(), "opscrew-landing-ssh-")) },
    sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
  };
  return {
    root,
    deps,
    runner,
    handler,
    git: (...args) => git(root, ...args),
    engine,
    github,
    services,
    ...(on.cicd === undefined ? {} : { cicd: on.cicd }),
  };
}

/**
 * What the join reaches in the first project: `server`, whose inspection runs one command through
 * the shell it gets, so the first app's login shows in the project's ssh calls.
 */
export function joinServices(server: SharedServer): JoinServices {
  return {
    host: {
      inspect: async (remote: RemoteExec) => {
        await remote.run("true");
        return server.inspect(remote);
      },
      apply: (remote, plan, options) => server.apply(remote, plan, options),
    },
  };
}

/**
 * `opscrew design` in the first project, provisioned before: it looks at `server` for the other
 * apps' public ports with the first app's deploy login, and returns the plan it wrote. An app
 * without a website stays one (its plan's `app.healthCheck`).
 */
export async function designFirst(first: FirstProject, server: SharedServer): Promise<DeployPlan> {
  const { deps } = first;
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: makeFacts({ name: "shop", port: 3000 }),
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact(
    "requirements",
    deps.paths.files.requirements,
    makeRequirements({
      budgetMonthly: { amount: 40, currency: "EUR" },
      domain: "shop.example.com",
      dnsProvider: "cloudflare",
    }),
  );
  const { plan } = await runDesign(
    { ...deps, runner: new ScriptedRunner(), fetch: cloudflareRanges },
    {
      catalog: euCatalog(),
      github: null,
      agentGitHub: null,
      otherApps: {
        remote: (host) => ({
          host,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
        inspect: (remote) => server.inspect(remote),
      },
    },
  );
  return plan;
}

/** What a successful infrastructure apply in the first project records in its plan. */
export async function applyFirst(first: FirstProject): Promise<void> {
  const { deps } = first;
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const iac = { planHash: "a".repeat(64), applied: true };
  const applied = provisioned(plan);
  const record = deploymentRecord(deps, { plan: applied, url: undefined, iac, approvals: [] });
  await writeArtifact("plan", deps.paths.files.plan, record(false));
}

/**
 * `opscrew design` in the second project: the server read through `server` with the login the
 * app's record gives (each kept in `logins`; its shell answers every command), then design.
 */
export async function designSecond(second: SecondProject, server: SharedServer) {
  const logins: OwnServerConnection[] = [];
  const remote = (connection: OwnServerConnection): RemoteExec => {
    logins.push(connection);
    return { host: connection.host, run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
  };
  const ownServer = await inspectOwnServerForDesign(second.deps, {
    services: { remote, host: server },
  });
  const registryHost = second.cicd?.registryHost;
  const { plan } = await runDesign(second.deps, {
    ownServer,
    github: null,
    agentGitHub: null,
    // Only the user knows the registry Azure Pipelines pushes to.
    ...(registryHost === undefined ? {} : { setFlags: [`cicd.registryHost=${registryHost}`] }),
  });
  if (second.cicd === undefined) return { plan, logins };
  const elsewhere = DeployPlanSchema.parse({
    ...plan,
    cicd: { branch: plan.cicd.branch, ...second.cicd },
  });
  await writeArtifact("plan", second.deps.paths.files.plan, elsewhere);
  return { plan: elsewhere, logins };
}

/** `opscrew provision` in the second project, every plan approved, then its pull request merged. */
export async function provisionSecond(second: SecondProject) {
  const result = await runProvision(second.deps, { services: second.services });
  await second.git("checkout", "-q", "main");
  await second.git("merge", "-q", "opscrew/deploy-setup");
  return result;
}

/** What `opscrew destroy` reaches in the second project: the fakes its provision reached. */
export function destroyServices(second: SecondProject): DestroyServices {
  return {
    engine: second.services.engine,
    github: second.github,
    ...(second.services.gitPlatform === undefined
      ? {}
      : { gitPlatform: second.services.gitPlatform }),
    cloudflare: { verifyToken: async () => ({ ok: true, message: "ok" }) },
    sharedCloudflare: second.services.sharedCloudflare,
    own: second.services.own,
  };
}
