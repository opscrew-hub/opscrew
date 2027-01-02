import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  applyShared,
  type CloudflareClient,
  inspectShared,
  OPSCREW_MANAGED_COMMENT,
  planShared,
  type SharedRecord,
} from "@opscrew/connector-cloudflare";
import { FAKE_ACCOUNT_ID, FAKE_ZONE_ID, FakeZone } from "@opscrew/connector-cloudflare/testing";
import type { AppRecord } from "@opscrew/connector-ssh-host";
import type {
  ApprovalDecision,
  ApprovalRequest,
  FetchLike,
  ResourceChange,
} from "@opscrew/contracts";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  CHECK_PAUSED_VARIABLE,
  cloudTarget,
  DEPLOY_SECRETS,
  RELEASE_DB_ENV,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { describe, expect, it } from "vitest";
import { fakeUptimeAccount, provisionedUptime, WEBHOOK_URL } from "../check/uptime.fakes";
import { recordDnssrvEdge, recordServedNames } from "../dnssrv/edge";
import { FakeDnssrv } from "../dnssrv/testing";
import { mailPlan, mailZone } from "../provision/__fixtures__/mail-server";
import { mailcowSecretsFile } from "../provision/mailcow-secrets";
import { backupsStateFile } from "../provision/storage";
import { applyMarkerFile } from "../provision/takeover";
import { ensureStatePassphrase, readServerAddresses, recordServerAddress } from "../shared";
import { readPoolRecord, writePoolRecord } from "../shared/pool-record";
import {
  createProject,
  createTestPhaseDeps,
  type DestroyScript,
  DROPLET_ADDRESS,
  deployedResources,
  FakeDestroyGitHub,
  FakeServers,
  fakeCloudflare,
  fakeSharedCloudflare,
  firstAppLook,
  HOST_KEY,
  projectRunner,
  ScriptedApprovalHandler,
  ScriptedDestroyEngine,
  SERVER_ADDRESS,
  SERVER_IPV4,
  secondAppRecord,
  testPlan,
  unprotectPlan,
} from "../testing";
import {
  appWithProgram,
  createdServer,
  FakeServerPool,
  NO_ANSWER,
  POOL_RECORD,
  recordedApp,
} from "../testing/created-servers";
import { scriptedConfirm } from "./__fixtures__/confirm";
import { runDestroy } from "./run";
import type { DestroyPreview, DestroyServices } from "./types";

const HCLOUD = fakeSecret("hcloud-token");
const DIGITALOCEAN = fakeSecret("digitalocean-token");
const CLOUDFLARE = fakeSecret("cloudflare-token");
const GITHUB = fakeSecret("github-token");
const OTHER_HOST = `198.51.100.7 ${HOST_KEY}`;
const SECRET_NAMES = Object.values(DEPLOY_SECRETS).sort();
const NOW = "2026-10-11T12:00:00.000Z";
const SNAPSHOT_NAME = "opscrew-shop-before-destroy-20261011T120000Z";
const SNAPSHOT_LABELS = {
  app: "shop",
  "created-by": "opscrew",
  reason: "destroy",
  "taken-at": "20261011T120000Z",
};
/** Only a DigitalOcean token, as for a user who never had a Hetzner account. */
const DO_ENV = { HCLOUD_TOKEN: undefined, DIGITALOCEAN_TOKEN: DIGITALOCEAN };
const DO_RESOURCES = deployedResources({ provider: "digitalocean" });

type Answer = (request: ApprovalRequest) => boolean | { approved: boolean; confirmation?: string };

/** Scripted approvals that also record each request in the shared event log. */
class RecordingHandler extends ScriptedApprovalHandler {
  constructor(
    answer: Answer,
    private readonly events: string[],
  ) {
    super(answer);
  }
  override async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    this.events.push(`approval:${request.kind}`);
    return super.request(request);
  }
}

/** What the CLI does without a terminal: approve only when `--confirm` equals the server name. */
function confirmHandler(confirm: string | undefined, serverName: string): Answer {
  return () =>
    confirm !== undefined && confirm === serverName
      ? { approved: true, confirmation: confirm }
      : { approved: false };
}

/** A plan for a deployed app (Postgres and backups on, so the snapshot defaults to on). */
function deployedPlan(options: Parameters<typeof testPlan>[0] = {}): DeployPlan {
  const plan = testPlan({ deployed: true, ...options });
  return {
    ...plan,
    deployment: {
      ...plan.deployment,
      ...(options.domain ? { url: `https://${options.domain}` } : {}),
      lastPlanHash: "a".repeat(64),
      lastApplyAt: "2026-10-10T09:00:00.000Z",
      provisionedPlanSha256: "b".repeat(64),
      provisionedBy: "0.2.15",
    },
  };
}

/** The same deployment on a DigitalOcean Droplet (prices in USD). */
function digitalOceanPlan(options: Parameters<typeof testPlan>[0] = {}): DeployPlan {
  const plan = deployedPlan(options);
  return {
    ...plan,
    target: {
      ...cloudTarget(plan.target),
      provider: "digitalocean",
      location: "fra1",
      serverType: "s-1vcpu-2gb",
      image: "ubuntu-24-04-x64",
    },
    cost: {
      ...plan.cost,
      monthly: { amount: 15.6, currency: "USD" },
      breakdown: [
        { item: "server", monthly: { amount: 12, currency: "USD" } },
        { item: "backups", monthly: { amount: 3.6, currency: "USD" } },
      ],
    },
  };
}

interface SetupOptions {
  plan?: DeployPlan;
  answer?: Answer;
  script?: DestroyScript;
  services?: Partial<DestroyServices>;
  env?: Record<string, string | undefined>;
  /** Write the local state file (default true). */
  state?: boolean;
  /** Write the OpenTofu state passphrase as provision does (default true). */
  passphrase?: boolean;
  /** The records of apps from other repositories on the server (default none). */
  records?: AppRecord[];
  /** The look for them fails, as when the server can't be reached. */
  lookFails?: Error;
}

async function setup(options: SetupOptions = {}) {
  const plan = options.plan ?? deployedPlan();
  const project = await createProject(plan);
  const events: string[] = [];
  const engine = new ScriptedDestroyEngine(options.script, events);
  const servers = new FakeServers(events, cloudTarget(plan.target).provider);
  const github = new FakeDestroyGitHub(events);
  for (const name of SECRET_NAMES) github.secrets.set(name, "stored");
  const handler = new RecordingHandler(options.answer ?? (() => true), events);
  const env: Record<string, string | undefined> = {
    ...process.env,
    OPSCREW_HOME: join(project.root, ".home-opscrew"),
    HCLOUD_TOKEN: HCLOUD,
    DIGITALOCEAN_TOKEN: undefined,
    DIGITALOCEAN_ACCESS_TOKEN: undefined,
    CLOUDFLARE_API_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    ...options.env,
  };
  const deps = await createTestPhaseDeps({
    root: project.root,
    env,
    runner: projectRunner(),
    approvalHandler: handler,
  });

  // No apply may ever happen before an approval for exactly that plan hash was recorded.
  engine.beforeApply = (planHash) => {
    const approved = deps.audit.entries.some(
      (e) =>
        e.kind === "approval" &&
        e.action === "iac-apply" &&
        e.target === planHash &&
        e.decision === "approved",
    );
    if (!approved) throw new Error(`apply of ${planHash} before its approval`);
  };

  // provision created the state passphrase; destroy only ever reads it
  if (options.passphrase !== false) await ensureStatePassphrase(deps.paths);
  const statePath = join(deps.paths.files.tfstateDir, "prod.tfstate");
  if (options.state !== false) {
    await mkdir(deps.paths.files.tfstateDir, { recursive: true });
    await writeFile(statePath, '{"version":4,"resources":[]}\n');
  }
  await mkdir(join(project.root, plan.infra.dir), { recursive: true });
  await mkdir(dirname(deps.paths.files.knownHosts), { recursive: true });
  await writeFile(deps.paths.files.knownHosts, `${OTHER_HOST}\n${SERVER_IPV4} ${HOST_KEY}\n`);
  const secretsRecord = join(deps.paths.projectHomeDir, "deploy_secrets.json");
  await writeFile(
    secretsRecord,
    `${JSON.stringify({ host: SERVER_IPV4, repo: "acme/shop", names: SECRET_NAMES })}\n`,
  );

  // The look for apps from other repositories on the server finds none, unless a test says so.
  const look = await firstAppLook(
    deps.paths,
    options.records ?? [],
    options.lookFails !== undefined ? { fails: options.lookFails } : {},
  );
  const services: DestroyServices = {
    otherApps: look,
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    servers,
    cloudflare: fakeCloudflare(),
    github,
    sleep: async () => undefined,
    ...options.services,
  };
  return {
    ...project,
    plan,
    deps,
    engine,
    servers,
    github,
    handler,
    services,
    events,
    statePath,
    secretsRecord,
    look,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const WAF = "http_request_firewall_custom";

/** Adds `host` to both shared rules in the fake zone, as a provision does; returns its record. */
async function addToSharedRules(client: CloudflareClient, host: string): Promise<SharedRecord> {
  const facts = await inspectShared(client, {
    zoneId: FAKE_ZONE_ID,
    accountId: FAKE_ACCOUNT_ID,
    access: false,
  });
  const hostnames = { "opscrew-block-probes": [host], "opscrew-strict-tls": [host] };
  const added = planShared(facts, { hostnames }, undefined);
  return (await applyShared(client, added, { approvedHash: added.hash })).record;
}

async function planFilesLeft(deps: Setup["deps"]): Promise<string[]> {
  return readdir(deps.paths.files.plansDir).catch(() => []);
}

/** The provider calls in the audit log (the snapshot) as `[action, target, detail]`. */
function providerCalls(deps: Setup["deps"]): unknown[][] {
  return deps.audit.entries
    .filter((e) => e.kind === "provider-call")
    .map((e) => [e.action, e.target, e.detail]);
}

/** Where a run remembers its snapshot so that a re-run reuses it. */
function snapshotRecord(deps: Setup["deps"]): string {
  return join(deps.paths.stateDir, "destroy-snapshot.json");
}

async function writeSnapshotRecord(deps: Setup["deps"], record: unknown): Promise<void> {
  await mkdir(deps.paths.stateDir, { recursive: true });
  await writeFile(
    snapshotRecord(deps),
    typeof record === "string" ? record : `${JSON.stringify(record)}\n`,
  );
}

/** The project is exactly as before the run: deployment recorded, secrets, host key, record. */
async function expectNothingCleanedUp(s: Setup) {
  const plan = await readArtifact("plan", s.deps.paths.files.plan);
  expect((await readServerAddresses(s.deps.paths)).deployment?.ipv4).toBe(SERVER_IPV4);
  expect(plan.deployment.destroyedAt).toBeUndefined();
  expect(s.github.deleted).toEqual([]);
  await expect(readFile(s.deps.paths.files.knownHosts, "utf8")).resolves.toContain(SERVER_IPV4);
  expect(existsSync(s.secretsRecord)).toBe(true);
  expect((await s.deps.state.read()).phases.provision).toBeUndefined();
  expect(await planFilesLeft(s.deps)).toEqual([]);
}

describe.skipIf(!findExecutable("git"))("runDestroy", () => {
  it("pauses the scheduled check once the server is deleted, before its secrets go", async () => {
    const plan = { ...deployedPlan(), observability: { check: { enabled: true } } };
    const s = await setup({ plan });
    // Said before the name is typed (the CLI shows the approvals' titles only).
    let shownBeforeName = "";
    await runDestroy(s.deps, {
      services: s.services,
      confirm: async () => {
        shownBeforeName = s.deps.reporter.text();
        return true;
      },
    });
    expect(shownBeforeName).toContain(
      "This also pauses the scheduled check for shop/prod (the repository variable OPSCREW_CHECK_PAUSED), so it opens no issue for the app that is gone and closes its open ones.",
    );
    // Under the destroy plan's typed confirmation, which says so: no question of its own.
    expect(s.events).not.toContain("approval:github-settings");
    const destroy = s.handler.requests.find(
      (request) => request.kind === "iac-apply" && request.title.startsWith("Delete shop"),
    );
    expect(destroy?.details).toContain(
      "This also pauses the scheduled check for shop/prod (the repository variable OPSCREW_CHECK_PAUSED)",
    );
    const pause = s.deps.audit.entries.findIndex(
      (e) => e.action === "pause the scheduled check for shop/prod",
    );
    expect(s.deps.audit.entries[pause]).toMatchObject({
      kind: "provider-call",
      target: "acme/shop",
      decision: "approved",
      detail: expect.stringContaining(`under the approval "${destroy?.title}"`),
    });
    expect(pause).toBeGreaterThan(s.deps.audit.entries.findIndex((e) => e.kind === "iac"));
    expect(pause).toBeLessThan(s.deps.audit.entries.findIndex((e) => e.kind === "secret-set"));
    expect(JSON.parse(s.github.variables.get(CHECK_PAUSED_VARIABLE) ?? "")).toEqual({
      "shop/prod": { reason: "destroyed", since: NOW },
    });
    // The check's secrets go with the deploy secrets: the server's (its address) and, as the
    // last environment with the check, the check key.
    expect(s.github.deleted).toEqual(
      expect.arrayContaining(["OPSCREW_CHECK_SERVER", "OPSCREW_CHECK_SSH_KEY"]),
    );
    const approval = s.handler.requests.find((request) => request.kind === "github-secrets");
    expect(approval?.details).toContain("  OPSCREW_CHECK_SERVER");
  });

  it("lists the load balancer's certificate, and deletes it once the infrastructure is gone", async () => {
    const base = deployedPlan();
    const loadBalancer = {
      ...{ id: "77", stage: "active" as const },
      ...{ certificateId: "4711", certificateName: "shop-lb-origin" },
    };
    const plan = { ...base, deployment: { ...base.deployment, loadBalancer } };
    const s = await setup({ plan, answer: scriptedConfirm("shop") });
    const loadBalancers = {
      health: async () => Promise.reject(new Error("the health is not read")),
      deleteCertificate: async (id: string) => s.events.push(`certificate ${id}`) > 0,
    };
    let shownBeforeName = "";
    await runDestroy(s.deps, {
      services: { ...s.services, loadBalancers },
      confirm: async () => {
        shownBeforeName = s.deps.reporter.text();
        return true;
      },
    });
    expect(shownBeforeName).toContain(`"shop-lb-origin" (id 4711)`);
    const at = (event: string) => s.events.lastIndexOf(event);
    expect(at("certificate 4711")).toBeGreaterThan(
      s.events.findLastIndex((event) => event.startsWith("apply")),
    );
    expect(s.events.filter((event) => event.startsWith("certificate"))).toHaveLength(1);
    const { deployment } = await readArtifact("plan", s.deps.paths.files.plan);
    expect(deployment.loadBalancer).toBeUndefined();
  });

  it("removes the Cloudflare uptime Worker's entry under the typed name, the Worker with the last entry", async () => {
    const base = deployedPlan({ domain: "shop.example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      observability: { check: { enabled: true, runner: "cloudflare", webhook: "slack" } },
    });
    const { uptime, client } = fakeUptimeAccount();
    // A scripted destroy: only what the typed name covers is approved, nothing else is asked.
    const s = await setup({
      plan,
      answer: scriptedConfirm("shop"),
      services: { sharedCloudflare: client },
    });
    await provisionedUptime(s.deps, plan, client);
    const provisioned = uptime.writes().length;
    let shownBeforeName = "";
    let writesBeforeName = 0;
    await runDestroy(s.deps, {
      services: s.services,
      confirm: async () => {
        shownBeforeName = s.deps.reporter.text();
        writesBeforeName = uptime.writes().length;
        return true;
      },
    });
    const removal =
      "This also removes the uptime check's entry for acme/shop (prod) from the Cloudflare Worker opscrew-uptime, and the Worker, its trigger and its KV namespace opscrew-uptime, which no other entry uses:";
    // Planned before the typed name, read-only, its words and hash shown and in the approval.
    expect(shownBeforeName).toContain(removal);
    const request = s.handler.requests.find(
      (r) => r.kind === "cloudflare-apply" && r.title.includes("uptime"),
    );
    expect(shownBeforeName).toContain(`Cloudflare uptime plan hash: ${request?.planHash}`);
    const destroy = s.handler.requests.find(
      (r) => r.kind === "iac-apply" && r.title.startsWith("Delete shop"),
    );
    expect(destroy?.details).toContain(removal);
    expect(destroy?.details).not.toContain("OPSCREW_CHECK_PAUSED");
    // Applied under the teardown's typed name (allowDestroy), with no other question.
    expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
    expect(s.events).not.toContain("approval:github-settings");
    expect(s.github.variables.get(CHECK_PAUSED_VARIABLE)).toBeUndefined();
    expect(writesBeforeName).toBe(provisioned);
    // The last entry: the Worker, its trigger and secrets, and the namespace go too.
    expect(uptime.scripts.has("opscrew-uptime")).toBe(false);
    expect(uptime.namespace("opscrew-uptime")).toBeUndefined();
    // After the infrastructure, before the secrets.
    const at = (action: string) => s.deps.audit.entries.findIndex((e) => e.action === action);
    expect(at("cloudflare uptime apply started")).toBeGreaterThan(
      s.deps.audit.entries.findIndex((e) => e.kind === "iac"),
    );
    expect(at("cloudflare uptime apply started")).toBeLessThan(
      s.deps.audit.entries.findIndex((e) => e.kind === "secret-set"),
    );
    // No GitHub check secrets to remove for it, and the webhook's address is nowhere.
    expect(s.github.deleted).not.toContain("OPSCREW_CHECK_SSH_KEY");
    const seen = JSON.stringify([s.deps.reporter.lines, s.deps.audit.entries, s.handler.requests]);
    expect(seen).not.toContain(WEBHOOK_URL);
  });

  it.each([
    {
      where: "an Azure DevOps project",
      url: "https://acme@dev.azure.com/acme/My%20Project/_git/web",
      cicd: {
        provider: "azure-pipelines",
        registry: "acr",
        registryHost: "acmeshop.azurecr.io",
        branch: "main",
      },
      owner: "acme/My Project",
      platform: "Azure DevOps",
      image: "acmeshop.azurecr.io/web",
    },
    {
      where: "a GitLab subgroup",
      url: "git@gitlab.com:group/sub/web.git",
      cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
      owner: "group/sub",
      platform: "GitLab",
      image: "registry.gitlab.com/group/sub/web",
    },
  ])(
    "removes the uptime Worker's entry of a repository in $where, and names what stays there",
    async ({ url, cicd, owner, platform, image }) => {
      const plan = DeployPlanSchema.parse({
        ...deployedPlan({ domain: "shop.example.com" }),
        cicd,
        observability: { check: { enabled: true, runner: "cloudflare", webhook: "slack" } },
      });
      const { uptime, client } = fakeUptimeAccount();
      const s = await setup({
        plan,
        answer: scriptedConfirm("shop"),
        services: { sharedCloudflare: client },
      });
      await s.git(s.root, "remote", "set-url", "origin", url);
      await provisionedUptime(s.deps, plan, client, { owner, repo: "web" });
      expect(uptime.scripts.has("opscrew-uptime")).toBe(true);
      await writeFile(
        s.secretsRecord,
        `${JSON.stringify({ repo: `${owner}/web`, names: ["OPSCREW_HOST", "OPSCREW_SSH_KEY"], environment: "production" })}\n`,
      );
      const result = await runDestroy(s.deps, { services: s.services, confirm: async () => true });
      const remaining = result.remaining.join("\n");
      expect(remaining).toContain(
        `The deploy secrets on ${platform} for ${owner}/web, in the environment production (OPSCREW_HOST, OPSCREW_SSH_KEY): OpsCrew removes nothing there. Delete them there by hand.`,
      );
      expect(remaining).toContain(`The app's container images in their registry (${image}).`);
      // Nothing of GitHub's: no lookup, no warning, no page or package there.
      expect(s.github.deleted).toEqual([]);
      expect(`${remaining}\n${s.deps.reporter.text()}`).not.toMatch(/github|ghcr\.io/i);
      const destroy = s.handler.requests.find((r) => r.title.startsWith("Delete shop"));
      expect(destroy?.details).toContain(
        `This also removes the uptime check's entry for ${owner}/web (shop, prod) from the Cloudflare Worker opscrew-uptime`,
      );
      expect(uptime.scripts.has("opscrew-uptime")).toBe(false);
      expect(uptime.namespace("opscrew-uptime")).toBeUndefined();
    },
  );

  it("names the plan's own deploy secrets off GitHub when this computer has no record of that repository", async () => {
    const plan = DeployPlanSchema.parse({
      ...deployedPlan(),
      cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
    });
    const s = await setup({ plan });
    await s.git(s.root, "remote", "set-url", "origin", "git@gitlab.com:group/sub/web.git");
    // The record is the earlier repository's, acme/shop.
    const result = await runDestroy(s.deps, { services: s.services });
    const secrets = result.remaining.find((line) => line.startsWith("The deploy secrets"));
    expect(secrets).toContain("on GitLab for group/sub/web (");
    expect(secrets).toContain("OPSCREW_HOST");
    expect(secrets).not.toContain("acme/shop");
  });

  it("keeps the check key while another environment still has the check", async () => {
    const plan = { ...deployedPlan(), observability: { check: { enabled: true } } };
    const s = await setup({ plan });
    const staging = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, name: "shop-staging" },
      environment: { name: "staging" },
    });
    await writeArtifact(
      "plan",
      join(s.root, "opscrew", "environments", "staging", "plan.yaml"),
      staging,
    );
    await runDestroy(s.deps, { services: s.services });
    expect(s.github.deleted).toContain("OPSCREW_CHECK_SERVER");
    expect(s.github.deleted).not.toContain("OPSCREW_CHECK_SSH_KEY");
  });

  it("leaves the check unpaused when the destroy plan is declined", async () => {
    const plan = { ...deployedPlan(), observability: { check: { enabled: true } } };
    const s = await setup({ plan, answer: (request) => request.kind !== "iac-apply" });
    await expect(runDestroy(s.deps, { services: s.services })).rejects.toThrow();
    expect(s.events).not.toContain("approval:github-settings");
    expect(s.github.variables.get(CHECK_PAUSED_VARIABLE)).toBeUndefined();
  });

  it("a scripted destroy (--confirm, no --yes) pauses the check under its typed confirmation", async () => {
    const plan = { ...deployedPlan(), observability: { check: { enabled: true } } };
    const s = await setup({ plan, answer: scriptedConfirm("shop") });
    await runDestroy(s.deps, { services: s.services });
    expect(s.events).not.toContain("approval:github-settings");
    expect(JSON.parse(s.github.variables.get(CHECK_PAUSED_VARIABLE) ?? "")).toEqual({
      "shop/prod": { reason: "destroyed", since: NOW },
    });
    expect(s.deps.reporter.text()).not.toContain("The scheduled check was not paused");
  });

  it("a rerun with nothing left to delete asks for the pause on its own; refused, it warns", async () => {
    const plan = { ...deployedPlan(), observability: { check: { enabled: true } } };
    let rerun = false;
    const s = await setup({
      plan,
      answer: (request) =>
        rerun ? request.kind !== "github-settings" : request.kind !== "github-secrets",
    });
    // The first run deletes the server, fails to pause the check and stops at the secrets.
    const setRepoVariable = s.github.setRepoVariable;
    s.github.setRepoVariable = async () => {
      throw new Error("GitHub answered 502");
    };
    await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    expect(s.events).not.toContain("approval:github-settings");

    // The rerun has no typed confirmation to pause under, so it asks; refused, nothing is paused.
    s.github.setRepoVariable = setRepoVariable;
    s.servers.servers = [];
    s.handler.requests.length = 0;
    rerun = true;
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.destroyed).toEqual([]);
    expect(s.deps.reporter.text()).toContain("Nothing is left to delete.");
    expect(s.handler.requests.map((r) => r.kind)).toEqual(["github-settings", "github-secrets"]);
    expect(s.github.variables.get(CHECK_PAUSED_VARIABLE)).toBeUndefined();
    expect(s.deps.reporter.text()).toContain("The scheduled check was not paused");
  });

  it("goes on with a warning when the check's pause fails", async () => {
    const plan = { ...deployedPlan(), observability: { check: { enabled: true } } };
    const s = await setup({ plan });
    s.github.setRepoVariable = async () => {
      throw new Error("GitHub answered 403");
    };
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.destroyed.length).toBeGreaterThan(0);
    expect(s.deps.reporter.text()).toContain(
      "OpsCrew could not pause the scheduled check (GitHub answered 403)",
    );
    expect(s.github.variables.size).toBe(0);
  });

  it("snapshots, lifts protection, destroys, removes the secrets and records the teardown", async () => {
    const base = deployedPlan();
    const s = await setup({
      plan: { ...base, deployment: { ...base.deployment, webPortsOpenTo: "cloudflare" } },
    });
    const { deps, engine, servers, github, handler, services, events } = s;
    const serverAddressWhenSecretsGo: (string | undefined)[] = [];
    github.onDelete = async () => {
      serverAddressWhenSecretsGo.push((await readServerAddresses(deps.paths)).deployment?.ipv4);
    };

    const result = await runDestroy(deps, { services });

    // Order: preview → snapshot → unprotect plan, approval, apply → destroy plan, approval, apply
    // → secrets → plan update (the plan still had its address while the secrets were removed).
    expect(events).toEqual([
      "plan:destroy",
      "snapshot:create",
      "snapshot:ready",
      "plan:unprotect",
      "approval:iac-apply",
      "apply:unprotect",
      "plan:destroy",
      "approval:iac-apply",
      "apply:destroy",
      "approval:github-secrets",
      ...SECRET_NAMES.map((name) => `secret:${name}`),
    ]);
    expect(serverAddressWhenSecretsGo).toEqual(SECRET_NAMES.map(() => SERVER_IPV4));

    expect(result).toEqual({
      snapshotId: "9001",
      destroyed: deployedResources(),
      secretsRemoved: SECRET_NAMES,
      remaining: expect.any(Array),
    });
    const remaining = result.remaining.join("\n");
    expect(remaining).toContain("Hetzner image 9001");
    expect(remaining).toContain(
      "Hetzner bills snapshots per GB per month at the rate listed on https://www.hetzner.com/cloud and OpsCrew never deletes them",
    );
    expect(remaining).toContain("ghcr.io/acme/shop");
    expect(remaining).toContain(".github/workflows/opscrew-deploy.yml");
    expect(remaining).toContain("opscrew provision");

    // Engine: same backend and encryption as provision; every plan lifts protection via the var
    expect(engine.initOptions?.backendConfig?.path).toBe(s.statePath);
    expect(engine.initOptions?.env?.TF_ENCRYPTION).toContain("pbkdf2");
    expect(engine.planOptions.map((o) => [o.destroy === true, o.vars])).toEqual([
      [true, { delete_protection: "false" }],
      [false, { delete_protection: "false" }],
      [true, { delete_protection: "false" }],
    ]);
    expect(engine.applied.map((a) => [a.kind, a.approval.allowDestroy])).toEqual([
      ["unprotect", false],
      ["destroy", true],
    ]);
    expect(engine.planFiles.filter((f) => existsSync(f))).toEqual([]);

    // Snapshot of the app's server, labelled with the app and time, waited for up to 15 minutes
    // (the label selector itself is checked against the real connector below)
    expect(servers.lookups).toEqual(["shop"]);
    expect(servers.snapshots).toEqual([
      {
        serverId: "4711",
        name: SNAPSHOT_NAME,
        description: `OpsCrew snapshot of shop before opscrew destroy (${NOW})`,
        labels: SNAPSHOT_LABELS,
        timeoutMs: 15 * 60_000,
      },
    ]);

    // Approvals: protection lift (no destroy), destroy (allowDestroy + typed name), secrets
    const [unprotect, destroy, secrets] = handler.requests;
    expect(handler.requests).toHaveLength(3);
    expect(unprotect).toMatchObject({ kind: "iac-apply", title: "Lift delete protection on shop" });
    expect(unprotect?.allowDestroy).toBeUndefined();
    expect(unprotect?.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(unprotect?.details).toContain(`~ update  ${SERVER_ADDRESS}`);
    expect(destroy).toMatchObject({
      kind: "iac-apply",
      allowDestroy: true,
      confirmPhrase: "shop",
      costDelta: { amount: -8.41, currency: "EUR" },
    });
    expect(destroy?.title).toBe("Delete shop on Hetzner Cloud (3 resources to delete)");
    expect(destroy?.details).toContain(`- delete  ${SERVER_ADDRESS}`);
    expect(destroy?.details).toContain("the PostgreSQL database");
    expect(destroy?.details).toContain("Hetzner's automatic backups");
    expect(destroy?.details).toContain("Snapshot: Hetzner image 9001");
    expect(destroy?.details).toContain(`Plan hash: ${destroy?.planHash}`);
    expect(secrets).toMatchObject({
      kind: "github-secrets",
      title: "Remove the deploy secrets from acme/shop",
    });
    for (const name of SECRET_NAMES) expect(secrets?.details).toContain(name);
    expect(github.secrets.size).toBe(0);

    // Host key of the server removed, the other host kept
    expect(await readFile(deps.paths.files.knownHosts, "utf8")).toBe(`${OTHER_HOST}\n`);
    expect(existsSync(s.secretsRecord)).toBe(false);

    // Plan: no addresses, destroyedAt, approvals recorded, the provisioned plan's record, its
    // version and the firewall's gone (`opscrew workflows update` then refuses); phase state
    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect(plan.deployment).toEqual({
      lastPlanHash: "a".repeat(64),
      lastApplyAt: "2026-10-10T09:00:00.000Z",
      destroyedAt: NOW,
    });
    expect(plan.updatedAt).toBe(NOW);
    expect(plan.approvals).toEqual([
      { planHash: unprotect?.planHash, approver: "test-user", at: NOW, kind: "iac-apply" },
      { planHash: destroy?.planHash, approver: "test-user", at: NOW, kind: "iac-apply" },
    ]);
    expect((await deps.state.read()).phases.provision).toMatchObject({
      status: "skipped",
      summary: "infrastructure destroyed",
    });

    // Audit: snapshot, both applies, every secret (names only) and the outcome
    const audit = deps.audit.entries;
    expect(providerCalls(deps)).toEqual([
      [
        "create snapshot",
        "hetzner server 4711",
        `snapshot ${SNAPSHOT_NAME} of shop before destroy`,
      ],
      ["snapshot ready", "hetzner server 4711", `snapshot 9001 of shop (${SNAPSHOT_NAME})`],
    ]);
    expect(audit.filter((e) => e.kind === "iac").map((e) => [e.target, e.detail])).toEqual([
      [unprotect?.planHash, "lifting delete protection: apply finished"],
      [destroy?.planHash, "deleting the infrastructure: apply finished"],
    ]);
    expect(audit.filter((e) => e.kind === "secret-set").map((e) => e.action)).toEqual(
      SECRET_NAMES.map((name) => `delete secret ${name}`),
    );
    expect(audit.filter((e) => e.kind === "approval").map((e) => [e.action, e.decision])).toEqual([
      ["iac-apply", "approved"],
      ["iac-apply", "approved"],
      ["github-secrets", "approved"],
    ]);
    expect(audit.find((e) => e.kind === "phase")?.detail).toContain("3 resources deleted");

    const text = deps.reporter.text();
    expect(text).toContain("The teardown deletes these resources:");
    expect(text).toContain("the PostgreSQL database");
    expect(text).toContain("What remains:");
  });

  describe("the servers autoscaling made (100, T10021)", () => {
    /** `app` never answers; the provider has web-9. */
    const withPool = async (options: SetupOptions = {}) => {
      const s = await setup(options);
      const pool = new FakeServerPool(createdServer("web-9", 1));
      const { remote } = await recordedApp(s.deps.paths, NO_ANSWER);
      await writePoolRecord(s.deps.paths, POOL_RECORD);
      return { ...s, pool, services: { ...s.services, remote, serverPool: pool.open } };
    };

    it("deletes nothing else while one of them is left", async () => {
      const s = await withPool();
      s.pool.keeps.add("1");
      await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
        message: expect.stringContaining("server web-9"),
        hint: expect.stringContaining("Then run `opscrew destroy` again"),
      });
      expect(s.engine.applied).toEqual([]);
      expect(await readPoolRecord(s.deps.paths)).toEqual(POOL_RECORD);
      await expectNothingCleanedUp(s);
    });

    it("deletes them from this computer when the server never answers, then goes on", async () => {
      const s = await withPool();
      const result = await runDestroy(s.deps, { services: s.services });
      expect(s.pool.deleted).toEqual(["web-9"]);
      expect(result.destroyed).toEqual(deployedResources());
      expect(s.deps.reporter.text()).toContain("Servers on demand at hetzner, deleted first");
      expect(await readPoolRecord(s.deps.paths)).toBeUndefined();
    });

    /** The program on a silent `app` makes job-9 while the rest is deleted. */
    const makesOneMore = (s: Awaited<ReturnType<typeof withPool>>) => {
      const check = s.engine.beforeApply;
      s.engine.beforeApply = (hash, kind) => {
        check?.(hash, kind);
        if (kind === "destroy") s.pool.resources = createdServer("job-9", 21);
      };
    };

    it("deletes one that app made after the list was empty, once app is gone", async () => {
      const s = await withPool();
      makesOneMore(s);
      await runDestroy(s.deps, { services: s.services });
      expect(s.pool.deleted).toEqual(["web-9", "job-9"]);
      expect(await readPoolRecord(s.deps.paths)).toBeUndefined();
      const last = s.handler.requests.findLast((r) => r.title.includes("servers on demand"));
      expect(last?.details).toContain("server job-9 (cx23, nbg1, id 21)");
      const plan = await readArtifact("plan", s.deps.paths.files.plan);
      expect(plan.approvals.map((approval) => approval.planHash)).toContain(last?.planHash);
    });

    it("finishes the rest and stops when that one isn't approved, and goes on in the next run", async () => {
      let approve = false;
      const s = await withPool({
        answer: (request) => approve || !request.details.includes("server job-9"),
      });
      makesOneMore(s);
      await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
        code: "APPROVAL_REFUSED",
        message: expect.stringMatching(/shop is torn down.*go on costing money/),
        hint: expect.stringMatching(/opscrew destroy .*--approve [0-9a-f]{64} --confirm shop-prod/),
      });
      expect(s.github.deleted).toHaveLength(SECRET_NAMES.length);
      const { deployment } = await readArtifact("plan", s.deps.paths.files.plan);
      expect(deployment.destroyedAt).toBeDefined();
      expect(await readPoolRecord(s.deps.paths)).toEqual(POOL_RECORD);
      expect(s.pool.deleted).toEqual(["web-9"]);

      approve = true;
      s.servers.servers = [];
      await runDestroy(s.deps, { services: s.services });
      expect(s.pool.deleted).toEqual(["web-9", "job-9"]);
      expect(await readPoolRecord(s.deps.paths)).toBeUndefined();
    });

    it("asks for the typed word after app is deleted, without the token", async () => {
      const s = await withPool();
      await writePoolRecord(s.deps.paths, { ...POOL_RECORD, emptied: true });
      const { serverPool: _pool, ...services } = s.services;
      await runDestroy(s.deps, { services });
      expect(s.pool.lists).toBe(0);
      const titles = s.handler.requests.map((request) => request.title);
      const word = titles.indexOf("Confirm that shop's servers on demand are gone");
      expect(word).toBeGreaterThan(titles.findIndex((title) => title.startsWith("Delete shop on")));
      expect(titles.filter((title) => title.includes("servers on demand"))).toHaveLength(1);
      expect(await readPoolRecord(s.deps.paths)).toBeUndefined();
    });

    /** `app` answers and has the program; the provider has web-9. */
    const withProgram = async () => {
      const s = await setup();
      const pool = new FakeServerPool(createdServer("web-9", 1));
      await recordedApp(s.deps.paths, {});
      await writePoolRecord(s.deps.paths, POOL_RECORD);
      const { app, remote } = appWithProgram(pool, s.events);
      return { ...s, pool, app, services: { ...s.services, remote, serverPool: pool.open } };
    };
    /** What changes something outside this computer. */
    const changes = (events: readonly string[]) =>
      events.filter((event) => /^(pool|apply|snapshot|secret|state-rm|cancel)/.test(event));

    it("has the program on app delete them before anything else goes", async () => {
      const s = await withProgram();
      const result = await runDestroy(s.deps, { services: s.services });
      expect(result.destroyed).toEqual(deployedResources());
      expect(changes(s.events)).toEqual([
        "pool: empty",
        "snapshot:create",
        "snapshot:ready",
        "apply:unprotect",
        "apply:destroy",
        ...s.github.deleted.map((name) => `secret:${name}`),
      ]);
      expect(s.github.deleted).toHaveLength(SECRET_NAMES.length);
      // The program did it: this computer asked the provider nothing.
      expect([s.pool.lists, s.pool.deleted]).toEqual([0, []]);
      expect(s.app).toMatchObject({ program: false, token: false });
      expect(await readPoolRecord(s.deps.paths)).toBeUndefined();
      const [first] = s.handler.requests;
      expect(first).toMatchObject({
        kind: "host-apply",
        title: "Delete shop's servers on demand",
        allowDestroy: true,
        confirmPhrase: "shop-prod",
      });
      const plan = await readArtifact("plan", s.deps.paths.files.plan);
      expect(plan.approvals[0]?.planHash).toBe(first?.planHash);
    });

    it("deletes nothing else while the program has one left, and goes on in the next run", async () => {
      const s = await withProgram();
      s.pool.keeps.add("2");
      await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
        code: "COMMAND_FAILED",
        message: expect.stringMatching(
          /aren't all gone: web-9\..* The provider said no\..*web-9 may still cost money, at most .*7\.\d+/,
        ),
        hint: expect.stringMatching(/^Run `opscrew destroy` again: it goes on with what is left\./),
      });
      expect(changes(s.events)).toEqual(["pool: something is left"]);
      expect(s.handler.requests.map((request) => request.kind)).toEqual(["host-apply"]);
      // No script ran on app after the failed one: the token stays there.
      expect(s.app.scripts.at(-1)).toBe("pool.remove.apply");
      expect(s.app).toMatchObject({ program: true, token: true });
      expect(await readPoolRecord(s.deps.paths)).toEqual(POOL_RECORD);
      const plan = await readArtifact("plan", s.deps.paths.files.plan);
      expect(plan.deployment).toEqual(s.plan.deployment);
      expect(existsSync(s.secretsRecord)).toBe(true);

      s.pool.keeps.clear();
      await runDestroy(s.deps, { services: s.services });
      expect(changes(s.events).slice(0, 3)).toEqual([
        "pool: something is left",
        "pool: empty",
        "snapshot:create",
      ]);
      expect(await readPoolRecord(s.deps.paths)).toBeUndefined();
    });

    it("deletes them when nothing is deployed any more", async () => {
      const s = await withPool({ plan: testPlan(), state: false });
      await runDestroy(s.deps, { services: s.services });
      expect(s.pool.deleted).toEqual(["web-9"]);
      expect(s.engine.applied).toEqual([]);
      // No state says that OpsCrew deleted app, so the user's word ends it.
      expect(await readPoolRecord(s.deps.paths)).toMatchObject({ emptied: true });
      await runDestroy(s.deps, { services: s.services });
      expect(await readPoolRecord(s.deps.paths)).toBeUndefined();
      await expect(runDestroy(s.deps, { services: s.services })).rejects.toThrow(
        "Nothing is deployed",
      );
    });

    it("doesn't wait for an app that an earlier run deleted", async () => {
      const plan = testPlan();
      const s = await withPool({
        plan: {
          ...plan,
          deployment: { ...plan.deployment, destroyedAt: "2026-12-23T12:00:00.000Z" },
        },
        state: false,
      });
      const services = {
        ...s.services,
        remote: () => {
          throw new Error("asked app");
        },
      };
      await runDestroy(s.deps, { services });
      expect(s.pool.deleted).toEqual(["web-9"]);
      expect(await readPoolRecord(s.deps.paths)).toBeUndefined();
    });

    it("shows with --plan-only what a script gives for them, and deletes nothing", async () => {
      for (const s of [await withPool(), await withProgram()]) {
        let script = "";
        const planOnly = runDestroy(s.deps, {
          services: s.services,
          planOnly: true,
          snapshot: false,
          confirm: async (preview) => {
            script = preview.pool?.script ?? "";
            return false;
          },
        });
        await expect(planOnly).rejects.toBeInstanceOf(OpsCrewError);
        const [, hash] =
          /`opscrew destroy --no-snapshot --confirm shop --approve ([0-9a-f]{64}) --confirm shop-prod`/.exec(
            script,
          ) ?? [];
        expect(changes(s.events)).toEqual([]);
        expect([s.pool.deleted, s.handler.requests]).toEqual([[], []]);
        expect(await readPoolRecord(s.deps.paths)).toEqual(POOL_RECORD);

        await runDestroy(s.deps, { services: s.services, snapshot: false });
        expect(s.handler.requests[0]?.planHash).toBe(hash);
      }
    });
  });

  it("removes the marker of a provision that stopped mid-apply once the teardown is done", async () => {
    const { deps, services } = await setup();
    const marker = applyMarkerFile(deps.paths);
    await mkdir(dirname(marker), { recursive: true });
    await writeFile(
      marker,
      '{"planHash":"x","startedAt":"2026-10-11T12:00:00.000Z","servers":[]}\n',
    );
    await runDestroy(deps, { services });
    expect(existsSync(marker)).toBe(false);
  });

  it("stops when the typed name is wrong: nothing deleted, and says protection is already lifted", async () => {
    const s = await setup({
      answer: (request) =>
        request.confirmPhrase === undefined ? true : { approved: true, confirmation: "shpo" },
    });
    const error = await runDestroy(s.deps, { services: s.services }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error).toMatchObject({ code: "APPROVAL_REFUSED" });
    const { message, hint } = error as OpsCrewError;
    expect(message).toContain("confirmation phrase did not match");
    expect(message).toContain("Nothing was deleted.");
    expect(message).toContain("Delete protection on shop is already lifted");
    expect(message).toContain("Hetzner image 9001) was kept");
    expect(hint).toContain("`opscrew provision` to turn delete protection back on");
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["unprotect"]);
    expect(s.handler.requests.map((r) => r.kind)).toEqual(["iac-apply", "iac-apply"]);
    await expectNothingCleanedUp(s);
  });

  it("an up-front confirmation that fails stops before the snapshot: nothing at all changes", async () => {
    const s = await setup();
    const seen: string[] = [];
    const previews: DestroyPreview[] = [];
    await expect(
      runDestroy(s.deps, {
        services: s.services,
        confirm: async (preview) => {
          seen.push(preview.name, ...preview.resources.map((r) => r.address));
          previews.push(preview);
          expect(preview.dataWarning).toBeDefined();
          return false;
        },
      }),
    ).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringContaining("nothing was deleted and nothing was changed"),
    });
    expect(seen[0]).toBe("shop");
    expect(seen).toContain("module.server.hcloud_server.this");
    expect(previews[0]).toMatchObject({
      provider: "hetzner",
      deleteProtection: true,
      snapshot: true,
    });
    expect(s.deps.reporter.text()).not.toContain("no delete protection");
    expect(s.servers.lookups).toEqual([]);
    expect(s.servers.snapshots).toEqual([]);
    expect(s.engine.applied).toEqual([]);
    expect(s.handler.requests).toEqual([]);
    expect(s.deps.audit.entries.find((e) => e.action === "destroy-confirm")?.decision).toBe(
      "refused",
    );
    await expectNothingCleanedUp(s);
  });

  it("an up-front confirmation that passes runs the usual approvals", async () => {
    const s = await setup();
    const result = await runDestroy(s.deps, { services: s.services, confirm: async () => true });
    expect(result.destroyed).toEqual(deployedResources());
    expect(s.deps.audit.entries.find((e) => e.action === "destroy-confirm")?.decision).toBe(
      "approved",
    );
  });

  it("stops before planning when the state passphrase is not on this computer, and never creates one", async () => {
    const s = await setup({ passphrase: false });
    await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("does not have its passphrase"),
      hint: expect.stringContaining("then run `opscrew destroy` again."),
    });
    expect(existsSync(s.deps.paths.files.statePassphrase)).toBe(false);
    expect(s.engine.calls.filter((c) => c.startsWith("plan"))).toEqual([]);
    await expectNothingCleanedUp(s);
  });

  it("stops when the destroy plan would delete something that was not in the confirmed list", async () => {
    const s = await setup();
    const error = await runDestroy(s.deps, {
      services: s.services,
      confirm: async () => {
        // someone adds a volume between the preview and the destroy plan
        (s.engine.script as DestroyScript).resources = [
          ...deployedResources(),
          {
            address: "module.server.hcloud_volume.data",
            type: "hcloud_volume",
            name: "data",
            provider: "registry.opentofu.org/hetznercloud/hcloud",
            action: "delete",
          },
        ];
        return true;
      },
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("module.server.hcloud_volume.data"),
    });
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["unprotect"]);
    // protection was lifted before this stop, so the error says so and how to turn it back on
    expect((error as OpsCrewError).message).toContain(
      "Nothing was deleted. Delete protection on shop is already lifted, so the server is not protected against deletion now.",
    );
    expect((error as OpsCrewError).hint).toBe(
      "Run `opscrew provision` to turn delete protection back on, or run `opscrew destroy` again to see the current list and confirm it.",
    );
  });

  it("stops when the destroy plan would do more than delete, and says protection is already lifted", async () => {
    const s = await setup();
    const error = await runDestroy(s.deps, {
      services: s.services,
      confirm: async () => {
        // someone changes the firewall between the preview and the destroy plan
        (s.engine.script as DestroyScript).resources = [
          ...deployedResources(),
          {
            address: "module.server.hcloud_firewall.extra",
            type: "hcloud_firewall",
            name: "extra",
            provider: "registry.opentofu.org/hetznercloud/hcloud",
            action: "create",
          },
        ];
        return true;
      },
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect((error as OpsCrewError).message).toBe(
      [
        "The teardown plan would do more than delete, so OpsCrew stopped. Nothing was deleted. Delete protection on shop is already lifted, so the server is not protected against deletion now.",
        "  create module.server.hcloud_firewall.extra",
      ].join("\n"),
    );
    expect((error as OpsCrewError).hint).toBe(
      "Run `opscrew provision` to turn delete protection back on, or run `opscrew drift` to see what changed, then run `opscrew destroy` again.",
    );
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["unprotect"]);
  });

  it("stops when the destroy plan deletes another server than the confirmed one, and says protection is already lifted", async () => {
    const s = await setup();
    // the server is recreated between the preview and the destroy plan
    s.engine.beforeApply = (() => {
      const check = s.engine.beforeApply;
      return (planHash, kind) => {
        check?.(planHash, kind);
        if (kind === "unprotect") (s.engine.script as DestroyScript).serverId = "4712";
      };
    })();
    const error = await runDestroy(s.deps, { services: s.services }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    const { message, hint } = error as OpsCrewError;
    expect(message).toContain(
      "The teardown plan now deletes a server other than the one you confirmed (id 4711), so OpsCrew stopped. Nothing was deleted.",
    );
    expect(message).toContain(
      "Delete protection on shop is already lifted, so the server is not protected against deletion now.",
    );
    expect(message).toContain("The snapshot (Hetzner image 9001) was kept");
    expect(hint).toBe(
      "Run `opscrew provision` to turn delete protection back on, or run `opscrew drift` to see what changed, then run `opscrew destroy` again to see the current list and confirm it.",
    );
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["unprotect"]);
    expect(s.handler.requests.map((r) => r.title)).toEqual(["Lift delete protection on shop"]);
    await expectNothingCleanedUp(s);
  });

  it("reuses the snapshot of an earlier run instead of taking another", async () => {
    let refuseDestroy = true;
    const s = await setup({
      answer: (request) => !(refuseDestroy && request.allowDestroy === true),
    });
    await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    expect(s.servers.snapshots).toHaveLength(1);
    expect(JSON.parse(await readFile(snapshotRecord(s.deps), "utf8"))).toEqual({
      provider: "hetzner",
      serverId: "4711",
      snapshotId: "9001",
      takenAt: NOW,
    });

    refuseDestroy = false;
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.snapshotId).toBe("9001");
    expect(s.servers.snapshots).toHaveLength(1);
    expect(s.deps.reporter.text()).toContain(
      "Reusing the snapshot taken by the earlier run (Hetzner image 9001).",
    );
    expect(existsSync(snapshotRecord(s.deps))).toBe(false);
  });

  it("takes a new snapshot when the record is not one OpsCrew writes", async () => {
    const s = await setup();
    await writeSnapshotRecord(s.deps, {
      serverId: 4711,
      imageId: 1234,
      takenAt: "2026-10-10T09:00:00.000Z",
    });
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.snapshotId).toBe("9001");
    expect(s.servers.snapshots).toHaveLength(1);
    expect(s.deps.reporter.text()).not.toContain("Reusing the snapshot");
  });

  it("refusing the protection lift changes nothing", async () => {
    const s = await setup({ answer: () => false });
    await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringContaining("Delete protection on shop was not lifted"),
    });
    expect(s.engine.applied).toEqual([]);
    await expectNothingCleanedUp(s);
  });

  it("takes no snapshot with snapshot: false", async () => {
    const s = await setup();
    const result = await runDestroy(s.deps, { services: s.services, snapshot: false });
    expect(result.snapshotId).toBeUndefined();
    expect(s.servers.lookups).toEqual([]);
    expect(s.servers.snapshots).toEqual([]);
    expect(s.deps.reporter.text()).toContain("Skipping the snapshot, as requested.");
    expect(s.handler.requests[1]?.details).toContain(
      "Snapshot: none. What is stored on the server cannot be recovered after this.",
    );
    expect(result.remaining.join("\n")).not.toContain("snapshot");
    expect(result.destroyed).toEqual(deployedResources());
  });

  it("says the off-server copies stay in the user's own bucket, which it never deletes (T2756)", async () => {
    const plan = DeployPlanSchema.parse({
      ...deployedPlan(),
      snapshots: {
        offsite: {
          provider: "s3",
          endpoint: "https://s3.eu-central-1.wasabisys.com",
          bucket: "shop-backups",
          region: "eu-central-1",
        },
      },
    });
    const s = await setup({ plan });
    await runDestroy(s.deps, { services: s.services, snapshot: false });
    const stay =
      "The off-server copies of the snapshots stay in your bucket shop-backups at https://s3.eu-central-1.wasabisys.com (eu-central-1): OpsCrew never deletes them, and with no more uploads nothing deletes the old ones.";
    expect(s.handler.requests[1]?.details).toContain(stay);
    // A script sees no approval's details: the preview says it too.
    expect(s.deps.reporter.text()).toContain(stay);
  });

  it("names no bucket of off-server copies that provision never made", async () => {
    const plan = DeployPlanSchema.parse({
      ...deployedPlan(),
      snapshots: { offsite: { provider: "hetzner", bucket: "shop-prod-backups", region: "fsn1" } },
    });
    const s = await setup({ plan });
    const { remaining } = await runDestroy(s.deps, { services: s.services, snapshot: false });
    expect(remaining.join("\n")).not.toContain("off-server copies");
  });

  it("deletes a mail server with all its mail, and says its copies stay in OpsCrew's bucket (103)", async () => {
    const close = setMailServerEnabledForTests(true);
    try {
      const base = mailPlan({ cloud: true, dns: "none" });
      const plan = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, name: "shop" },
        deployment: { ...deployedPlan().deployment, url: undefined },
        snapshots: {
          offsite: { provider: "hetzner", bucket: "shop-prod-backups", region: "fsn1" },
        },
      });
      const s = await setup({ plan });
      await writeFile(mailcowSecretsFile(s.deps.paths), "{}\n");
      await writeBackupsState(s.deps.paths, "shop-prod-backups");
      let warned: string | undefined;
      const result = await runDestroy(s.deps, {
        services: s.services,
        snapshot: false,
        deleteData: true,
        confirm: async (preview) => {
          warned = preview.dataWarning;
          return true;
        },
      });
      expect(warned).toContain("all the mail, mailboxes and settings of the mail server");
      const stay =
        "The off-server copies of the snapshots in the bucket shop-prod-backups stay until its lifecycle rule expires them.";
      const request = s.handler.requests.find((r) => r.title.startsWith("Delete shop"));
      expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
      expect(request?.details).toContain(stay);
      expect(s.deps.reporter.text()).toContain(stay);
      expect(result.remaining.join("\n")).toMatch(
        /The bucket shop-prod-backups on Hetzner Object Storage \(fsn1\) with the off-server copies .*delete the bucket in the Hetzner Cloud Console/,
      );
      // Only the server goes: no plan of the bucket's own, and its passwords open nothing any more.
      expect(result.destroyed).toEqual(deployedResources());
      expect(s.engine.applied.map(({ kind }) => kind)).toEqual(["unprotect", "destroy"]);
      expect(existsSync(mailcowSecretsFile(s.deps.paths))).toBe(false);
    } finally {
      close();
    }
  });

  it("says that a mail server's DNS records are gone when its deletion is refused (103)", async () => {
    const close = setMailServerEnabledForTests(true);
    try {
      const base = mailPlan({ cloud: true });
      const plan = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, name: "shop" },
        deployment: { ...deployedPlan().deployment, url: undefined },
      });
      const s = await setup({
        plan,
        answer: (request) => !request.title.startsWith("Delete shop"),
      });
      const zone = mailZone([
        {
          type: "MX",
          name: "example.com",
          content: "mail.example.com",
          priority: 10,
          comment: OPSCREW_MANAGED_COMMENT,
        },
      ]);
      const error = await runDestroy(s.deps, {
        services: { ...s.services, sharedCloudflare: zone.client },
        snapshot: false,
      }).catch((e: unknown) => e);
      expect(zone.all).toEqual([]);
      expect(error).toMatchObject({ code: "APPROVAL_REFUSED" });
      expect((error as OpsCrewError).message).toContain("Nothing else was deleted.");
      expect((error as OpsCrewError).message).toContain("DNS records are deleted already");
      expect((error as OpsCrewError).hint).toContain("`opscrew provision`");
    } finally {
      close();
    }
  });

  it("auto takes no snapshot when no data lives only on the server", async () => {
    const base = deployedPlan({ postgres: false });
    const s = await setup({
      plan: { ...base, target: { ...cloudTarget(base.target), backups: false } },
    });
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.snapshotId).toBeUndefined();
    expect(s.servers.lookups).toEqual([]);
    expect(s.deps.reporter.text()).toContain(
      "No snapshot: no service keeps data on the server and Hetzner backups are off.",
    );
  });

  it.each([
    ["creating", "createError"],
    ["waiting for", "waitError"],
  ] as const)(
    "a snapshot error while %s it stops before anything changes",
    async (_what, field) => {
      const s = await setup();
      s.servers[field] = new OpsCrewError(
        "PROVIDER_ERROR",
        "Hetzner action 77 (create_image) failed: disk unavailable",
      );
      const error = await runDestroy(s.deps, { services: s.services }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "PROVIDER_ERROR" });
      expect((error as OpsCrewError).message).toBe(
        "The snapshot of shop failed: Hetzner action 77 (create_image) failed: disk unavailable. Nothing was deleted.",
      );
      // Whether the snapshot was started is unknown here, so the hint covers both cases
      expect((error as OpsCrewError).hint).toContain("its snapshots in the Hetzner Cloud Console");
      expect((error as OpsCrewError).hint).toContain("`opscrew destroy --no-snapshot`");
      expect(s.engine.calls.filter((c) => c.startsWith("apply"))).toEqual([]);
      expect(s.engine.calls).not.toContain("plan:unprotect");
      expect(s.handler.requests).toEqual([]);
      expect(providerCalls(s.deps)).toEqual([
        [
          "create snapshot",
          "hetzner server 4711",
          `snapshot ${SNAPSHOT_NAME} of shop before destroy`,
        ],
        [
          "snapshot failed",
          "hetzner server 4711",
          `snapshot ${SNAPSHOT_NAME} of shop: Hetzner action 77 (create_image) failed: disk unavailable`,
        ],
      ]);
      expect(existsSync(snapshotRecord(s.deps))).toBe(false);
      await expectNothingCleanedUp(s);
    },
  );

  it.each([
    [
      "another resource",
      {
        changes: [
          ...unprotectPlan().changes,
          {
            address: "module.server.hcloud_firewall.this",
            type: "hcloud_firewall",
            name: "this",
            provider: "registry.opentofu.org/hetznercloud/hcloud",
            action: "create" as const,
          },
        ],
        planJson: unprotectPlan().planJson,
      },
      "create module.server.hcloud_firewall.this",
    ],
    [
      "another server setting",
      unprotectPlan({ server_type: "cx53" }),
      `update ${SERVER_ADDRESS} (server_type)`,
    ],
  ])(
    "an unprotect plan that also changes %s stops, even when every approval is given",
    async (_what, unprotect, listed) => {
      const s = await setup({ answer: confirmHandler("shop", "shop"), script: { unprotect } });
      const error = await runDestroy(s.deps, { services: s.services }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
      expect((error as OpsCrewError).message).toContain(listed);
      expect((error as OpsCrewError).message).toContain("Nothing was changed.");
      expect((error as OpsCrewError).message).not.toContain("cx53");
      expect((error as OpsCrewError).hint).toContain("opscrew drift");
      expect(s.handler.requests).toEqual([]);
      expect(s.engine.applied).toEqual([]);
      await expectNothingCleanedUp(s);
    },
  );

  it("non-interactive: proceeds without prompts only when --confirm matches the server name", async () => {
    const matching = await setup({ answer: confirmHandler("shop", "shop") });
    const result = await runDestroy(matching.deps, { services: matching.services });
    expect(result.destroyed).toEqual(deployedResources());
    expect(matching.handler.requests.map((r) => r.kind)).toEqual([
      "iac-apply",
      "iac-apply",
      "github-secrets",
    ]);

    for (const confirm of ["shop2", undefined]) {
      const other = await setup({ answer: confirmHandler(confirm, "shop") });
      await expect(runDestroy(other.deps, { services: other.services })).rejects.toMatchObject({
        code: "APPROVAL_REFUSED",
        message: expect.stringContaining("Delete protection on shop was not lifted"),
      });
      expect(other.engine.applied).toEqual([]);
      expect(other.handler.requests).toHaveLength(1);
      await expectNothingCleanedUp(other);
    }
  });

  it("handles a server that is already gone: no snapshot, no protection lift, deletes the rest", async () => {
    const s = await setup({ script: { resources: deployedResources({ server: false }) } });
    s.servers.servers = [];
    const result = await runDestroy(s.deps, { services: s.services });

    expect(result.snapshotId).toBeUndefined();
    expect(result.destroyed).toEqual(deployedResources({ server: false }));
    expect(s.servers.snapshots).toEqual([]);
    expect(s.engine.calls).not.toContain("plan:unprotect");
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["destroy"]);
    const text = s.deps.reporter.text();
    expect(text).toContain("No snapshot: the server shop no longer exists in Hetzner Cloud");
    expect(text).toContain("no delete protection to lift");
    expect(text).not.toContain("PostgreSQL");
    expect(s.handler.requests[0]?.details).toContain("Snapshot: none.");
    const plan = await readArtifact("plan", s.deps.paths.files.plan);
    expect(plan.deployment.destroyedAt).toBe(NOW);
  });

  it("ends the deployment's billed cost items at the teardown, keeping the estimate (031 US4)", async () => {
    const base = deployedPlan();
    const since = "2026-10-10T09:00:00.000Z";
    const eur = (amount: number) => ({ amount, currency: "EUR" as const });
    const server = {
      item: "Server cx23 (nbg1)",
      provider: "hetzner",
      monthly: eur(5.49),
      billing: "hourly" as const,
      hourly: eur(0.0088),
    };
    const ipv4 = { item: "Primary IPv4 address", provider: "hetzner", monthly: eur(0.5) };
    const cost = { ...base.cost, monthly: eur(5.99), breakdown: [{ ...server, since }, ipv4] };
    const s = await setup({ plan: { ...base, cost } });
    await runDestroy(s.deps, { services: s.services });

    const plan = await readArtifact("plan", s.deps.paths.files.plan);
    expect(plan.cost.breakdown).toEqual([server, ipv4]);
    expect(plan.cost.ended).toEqual([{ ...server, since, until: NOW }]);
  });

  it("deletes the Cloudflare records too, and stops before planning without a Cloudflare token", async () => {
    const plan = deployedPlan({ domain: "shop.example.com" });
    const withToken = await setup({
      plan,
      script: { resources: deployedResources({ dns: true }) },
    });
    const result = await runDestroy(withToken.deps, { services: withToken.services });
    expect(result.destroyed).toHaveLength(5);
    expect(withToken.handler.requests[1]?.title).toBe(
      "Delete shop on Hetzner Cloud and Cloudflare (5 resources to delete)",
    );

    const without = await setup({ plan, services: { cloudflare: null } });
    const error = await runDestroy(without.deps, { services: without.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: "CREDENTIALS_MISSING" });
    expect((error as OpsCrewError).message).toContain("CLOUDFLARE_API_TOKEN");
    expect((error as OpsCrewError).hint).toContain("dead address");
    expect(without.engine.calls).toEqual([]);
    expect(without.servers.lookups).toEqual([]);
    await expectNothingCleanedUp(without);

    const rejected = await setup({
      plan,
      services: {
        cloudflare: {
          verifyToken: async () => ({ ok: false, message: "The token was rejected." }),
        },
      },
    });
    await expect(runDestroy(rejected.deps, { services: rejected.services })).rejects.toMatchObject({
      code: "CREDENTIALS_INVALID",
    });
    expect(rejected.engine.calls).toEqual([]);
  });

  it("removes this app's hostnames from OpsCrew's shared Cloudflare rules after the infrastructure", async () => {
    const zone = new FakeZone();
    const client = fakeSharedCloudflare(zone);
    // An earlier provision added the app's hostname to both shared rules.
    const record = await addToSharedRules(client, "shop.example.com");
    const s = await setup({
      plan: deployedPlan({ domain: "shop.example.com" }),
      script: { resources: deployedResources({ dns: true }) },
      services: { sharedCloudflare: client },
    });
    await mkdir(dirname(s.deps.paths.files.cloudflareRecord), { recursive: true });
    await writeFile(s.deps.paths.files.cloudflareRecord, JSON.stringify(record));
    const previews: DestroyPreview[] = [];

    const result = await runDestroy(s.deps, {
      services: s.services,
      confirm: async (preview) => {
        previews.push(preview);
        return true;
      },
    });

    expect(previews[0]?.cloudflarePlan).toContain("remove shop.example.com");
    expect(s.events.slice(s.events.indexOf("apply:destroy"), -SECRET_NAMES.length)).toEqual([
      "apply:destroy",
      "approval:cloudflare-apply",
      "approval:github-secrets",
    ]);
    expect(s.handler.requests.find((r) => r.kind === "cloudflare-apply")).toMatchObject({
      allowDestroy: true,
      confirmPhrase: "shop",
    });
    expect(zone.entrypoints.size).toBe(0);
    const after = JSON.parse(await readFile(s.deps.paths.files.cloudflareRecord, "utf8"));
    expect(after).toMatchObject({ hostnames: {}, createdEntrypoints: [] });
    expect(result.remaining.join("\n")).not.toContain("Zero Trust");
  });

  describe("after a first provision that stopped before the infrastructure (no state, no deployment)", () => {
    /** The app's hostname in the shared rules (another app's beside it with `other`), no state. */
    async function stopped(other: boolean, answer?: Answer) {
      const zone = new FakeZone();
      const client = fakeSharedCloudflare(zone);
      const record = await addToSharedRules(client, "shop.example.com");
      if (other) await addToSharedRules(client, "api.example.com");
      const s = await setup({
        plan: testPlan({ domain: "shop.example.com" }),
        state: false,
        services: { sharedCloudflare: client },
        ...(answer === undefined ? {} : { answer }),
      });
      await mkdir(dirname(s.deps.paths.files.cloudflareRecord), { recursive: true });
      await writeFile(s.deps.paths.files.cloudflareRecord, JSON.stringify(record));
      return { s, zone };
    }

    it("removes only the app's entries from OpsCrew's shared rules, after their approval, and keeps another app's hostnames", async () => {
      const { s, zone } = await stopped(true);

      const result = await runDestroy(s.deps, { services: s.services });

      expect(result).toEqual({ destroyed: [], secretsRemoved: [], remaining: [] });
      expect(s.events).toEqual(["approval:cloudflare-apply"]);
      expect(s.engine.calls).toEqual([]);
      const rule = String(zone.opscrewRule(WAF)?.expression);
      expect(rule).toContain("api.example.com");
      expect(rule).not.toContain("shop.example.com");
      const after = JSON.parse(await readFile(s.deps.paths.files.cloudflareRecord, "utf8"));
      expect(after).toMatchObject({ hostnames: {} });
      expect(s.deps.reporter.text()).toContain(
        "Removed shop's entries from OpsCrew's shared Cloudflare rules. That was all there was to remove: nothing else of it was deployed.",
      );
      expect(s.github.deleted).toEqual([]);
      const plan = await readArtifact("plan", s.deps.paths.files.plan);
      expect(plan.deployment.destroyedAt).toBeUndefined();

      // The record lists nothing now: a second run refuses as before.
      await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: "Nothing is deployed for this project, so there is nothing to destroy.",
      });
    });

    it("deletes OpsCrew's rules that list only this app, with the typed name", async () => {
      const { s, zone } = await stopped(false);

      await runDestroy(s.deps, { services: s.services });

      expect(s.handler.requests.find((r) => r.kind === "cloudflare-apply")).toMatchObject({
        allowDestroy: true,
        confirmPhrase: "shop",
      });
      expect(zone.entrypoints.size).toBe(0);
    });

    it("changes nothing when the removal is not approved", async () => {
      const { s, zone } = await stopped(true, () => false);

      await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
        code: "APPROVAL_REFUSED",
      });
      expect(String(zone.opscrewRule(WAF)?.expression)).toContain("shop.example.com");
      const after = JSON.parse(await readFile(s.deps.paths.files.cloudflareRecord, "utf8"));
      expect(after.hostnames["opscrew-block-probes"]).toEqual(["shop.example.com"]);
    });
  });

  it("a rerun after a failed removal from OpsCrew's shared rules asks for the name and finishes it", async () => {
    const zone = new FakeZone();
    const client = fakeSharedCloudflare(zone);
    const record = await addToSharedRules(client, "shop.example.com");
    // Another OpsCrew app in the zone: this app's destroy only changes the rules' hostnames.
    await addToSharedRules(client, "api.example.com");
    const s = await setup({
      plan: deployedPlan({ domain: "shop.example.com" }),
      script: { resources: deployedResources({ dns: true }) },
      services: { sharedCloudflare: client },
    });
    await mkdir(dirname(s.deps.paths.files.cloudflareRecord), { recursive: true });
    await writeFile(s.deps.paths.files.cloudflareRecord, JSON.stringify(record));
    zone.faults.push({
      match: `PATCH /zones/${FAKE_ZONE_ID}/rulesets/`,
      reply: { status: 502, body: "Bad Gateway" },
    });

    await expect(
      runDestroy(s.deps, { services: s.services, confirm: async () => true }),
    ).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(s.events).toContain("apply:destroy");
    expect(s.events).not.toContain("approval:github-secrets");
    expect(String(zone.opscrewRule(WAF)?.expression)).toContain("shop.example.com");
    let plan = await readArtifact("plan", s.deps.paths.files.plan);
    expect(plan.deployment.destroyedAt).toBeUndefined();

    // The rerun: the infrastructure is gone and its address is no longer known, so only the
    // Cloudflare plan is left, and it still needs the typed name.
    s.servers.servers = [];
    await recordServerAddress(s.deps.paths, undefined);
    s.handler.requests.length = 0;
    const previews: DestroyPreview[] = [];
    await runDestroy(s.deps, {
      services: s.services,
      confirm: async (preview) => {
        previews.push(preview);
        return true;
      },
    });

    expect(s.deps.reporter.text()).toContain(
      "The infrastructure is already deleted; OpsCrew finishes the cleanup.",
    );
    expect(previews).toHaveLength(1);
    expect(previews[0]?.resources).toEqual([]);
    expect(previews[0]?.cloudflarePlan).toContain("remove shop.example.com");
    expect(s.handler.requests.find((r) => r.kind === "cloudflare-apply")).toMatchObject({
      allowDestroy: true,
      confirmPhrase: "shop",
    });
    for (const phase of [WAF, "http_config_settings"]) {
      const expression = String(zone.opscrewRule(phase)?.expression);
      expect(expression).toContain("api.example.com");
      expect(expression).not.toContain("shop.example.com");
    }
    plan = await readArtifact("plan", s.deps.paths.files.plan);
    expect(plan.deployment.destroyedAt).toBe(NOW);
  });

  it("deletes the release's env file with PostgreSQL's two logins (047), and names it by hand without a token", async () => {
    const base = deployedPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      services: base.services.map((s) => ({ ...s, options: { logins: "separate" } })),
    });
    const s = await setup({ plan });
    s.github.secrets.set(RELEASE_DB_ENV.secret, "stored");
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.secretsRemoved).toContain(RELEASE_DB_ENV.secret);
    expect(s.github.secrets.has(RELEASE_DB_ENV.secret)).toBe(false);

    const without = await setup({ plan, services: { github: null } });
    const left = await runDestroy(without.deps, { services: without.services });
    expect(left.remaining.join("\n")).toContain(RELEASE_DB_ENV.secret);
  });

  it("without a GitHub token: warns, skips the secret cleanup and lists the secrets as remaining", async () => {
    const s = await setup({ services: { github: null } });
    const result = await runDestroy(s.deps, { services: s.services });

    expect(result.secretsRemoved).toEqual([]);
    expect(result.destroyed).toEqual(deployedResources());
    expect(s.handler.requests.map((r) => r.kind)).toEqual(["iac-apply", "iac-apply"]);
    const warning = s.deps.reporter.lines.find(
      (l) => l.level === "warn" && l.message.includes("GitHub"),
    );
    expect(warning?.message).toContain("no GitHub token was found");
    expect(warning?.message).toContain("https://github.com/acme/shop/settings/secrets/actions");
    const remaining = result.remaining.join("\n");
    expect(remaining).toContain("OPSCREW_SSH_PRIVATE_KEY");
    expect(remaining).toContain("https://github.com/acme/shop/settings/secrets/actions");
    expect(s.deps.audit.entries.filter((e) => e.kind === "secret-set")).toEqual([]);
    // the rest of the cleanup still happens
    const plan = await readArtifact("plan", s.deps.paths.files.plan);
    expect((await readServerAddresses(s.deps.paths)).deployment).toBeUndefined();
    expect(plan.deployment.destroyedAt).toBe(NOW);
    expect(await readFile(s.deps.paths.files.knownHosts, "utf8")).toBe(`${OTHER_HOST}\n`);
    expect(existsSync(s.secretsRecord)).toBe(false);
  });

  it("a failed destroy apply reports the log tail; running again continues where it stopped", async () => {
    const s = await setup({ script: { applyOk: { destroy: false } } });
    const error = await runDestroy(s.deps, { services: s.services, snapshot: false }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: "ENGINE_FAILED" });
    expect((error as OpsCrewError).message).toContain("Deleting the infrastructure failed:");
    expect((error as OpsCrewError).message).toContain("server is locked");
    expect((error as OpsCrewError).hint).toContain("run `opscrew destroy` again");
    expect(
      s.deps.audit.entries.filter((e) => e.kind === "iac").map((e) => [e.decision, e.detail]),
    ).toEqual([
      ["approved", "lifting delete protection: apply finished"],
      ["refused", "deleting the infrastructure: apply failed"],
    ]);
    await expectNothingCleanedUp(s);

    // Second run: protection is already off (empty unprotect plan, no approval for it)
    s.engine.script.applyOk = {};
    s.handler.requests.length = 0;
    const result = await runDestroy(s.deps, { services: s.services, snapshot: false });
    expect(result.destroyed).toEqual(deployedResources());
    expect(s.handler.requests.map((r) => r.kind)).toEqual(["iac-apply", "github-secrets"]);
    expect(s.handler.requests[0]?.allowDestroy).toBe(true);
    expect(s.deps.reporter.text()).toContain("Delete protection on shop is already off.");
  });

  it("a failed protection lift stops before the destroy plan", async () => {
    const s = await setup({ script: { applyOk: { unprotect: false } } });
    const error = await runDestroy(s.deps, { services: s.services }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "ENGINE_FAILED" });
    expect((error as OpsCrewError).message).toContain("Lifting delete protection failed:");
    expect((error as OpsCrewError).hint).toContain("Nothing was deleted.");
    expect(s.engine.calls.filter((c) => c === "plan:destroy")).toHaveLength(1);
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["unprotect"]);
    await expectNothingCleanedUp(s);
  });

  it("a GitHub error while removing a secret says the infrastructure is gone and how to finish", async () => {
    const s = await setup();
    s.github.deleteError = new OpsCrewError(
      "CREDENTIALS_INVALID",
      "GitHub refused to delete the secret OPSCREW_APP_ENV (Resource not accessible by integration).",
      { hint: "The token needs access to this repository with: Secrets (read and write)." },
    );
    const error = await runDestroy(s.deps, { services: s.services }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "CREDENTIALS_INVALID" });
    expect((error as OpsCrewError).message).toContain(
      "The infrastructure is deleted, but removing the GitHub secret OPSCREW_APP_ENV failed",
    );
    expect((error as OpsCrewError).hint).toContain("Secrets (read and write).");
    expect((error as OpsCrewError).hint).toContain("run `opscrew destroy` again");
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["unprotect", "destroy"]);
    expect((await readServerAddresses(s.deps.paths)).deployment?.ipv4).toBe(SERVER_IPV4);
    expect((await readArtifact("plan", s.deps.paths.files.plan)).deployment.destroyedAt).toBe(
      undefined,
    );
  });

  it("a refused secret cleanup leaves the plan as it was; running again finishes the cleanup", async () => {
    let removeSecrets = false;
    const s = await setup({
      answer: (request) => request.kind !== "github-secrets" || removeSecrets,
    });
    await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringContaining("The infrastructure is deleted."),
    });
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["unprotect", "destroy"]);
    let plan = await readArtifact("plan", s.deps.paths.files.plan);
    expect((await readServerAddresses(s.deps.paths)).deployment?.ipv4).toBe(SERVER_IPV4);
    expect(plan.deployment.destroyedAt).toBeUndefined();

    s.servers.servers = [];
    s.handler.requests.length = 0;
    removeSecrets = true;
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.destroyed).toEqual([]);
    expect(result.secretsRemoved).toEqual(SECRET_NAMES);
    expect(s.handler.requests.map((r) => r.kind)).toEqual(["github-secrets"]);
    expect(s.deps.reporter.text()).toContain("Nothing is left to delete.");
    plan = await readArtifact("plan", s.deps.paths.files.plan);
    expect(plan.deployment.destroyedAt).toBe(NOW);

    // A third run finds nothing deployed
    await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: "Nothing is deployed for this project, so there is nothing to destroy.",
      hint: expect.stringContaining(`already tore this deployment down (${NOW})`),
    });
  });

  it("refuses while a move to another provider is in progress, before any check or change", async () => {
    const from = deployedPlan();
    const plan: DeployPlan = {
      ...digitalOceanPlan(),
      retarget: {
        from: { target: cloudTarget(from.target), deploy: from.deploy },
        step: "deployed",
        empty: [],
        startedAt: NOW,
      },
    };
    const s = await setup({ plan });
    let asked = false;
    const error = await runDestroy(s.deps, {
      services: s.services,
      confirm: async () => {
        asked = true;
        return true;
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    const { code, message, hint } = error as OpsCrewError;
    expect(code).toBe("PHASE_PRECONDITION");
    expect(message).toBe(
      "A move to DigitalOcean is in progress, so OpsCrew will not delete this deployment.",
    );
    expect(hint).toContain("`opscrew retarget` to continue the move");
    expect(hint).toContain("`opscrew retarget --finish`");
    expect(hint).toContain("`opscrew retarget --abort`");
    expect(asked).toBe(false);
    expect(s.engine.calls).toEqual([]);
    expect(s.servers.lookups).toEqual([]);
    expect(s.handler.requests).toEqual([]);
    expect(s.deps.audit.entries).toEqual([]);
    await expectNothingCleanedUp(s);
    expect((await readArtifact("plan", s.deps.paths.files.plan)).retarget?.step).toBe("deployed");
  });

  it.each([
    [
      { provider: "own", mode: "vps-compose", arch: "amd64", access: "public", edge: "caddy" },
      "your own server",
    ],
    [
      {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 3,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "proxy", port: 8080 },
      },
      "your Portainer",
    ],
  ] as const)("names a move to %j in words", async (target, words) => {
    const from = deployedPlan();
    const s = await setup();
    await writeArtifact("plan", s.deps.paths.files.plan, {
      ...from,
      target: target as DeployPlan["target"],
      retarget: {
        from: { target: cloudTarget(from.target), deploy: from.deploy },
        step: "deployed",
        empty: [],
        startedAt: NOW,
      },
    });
    await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: `A move to ${words} is in progress, so OpsCrew will not delete this deployment.`,
    });
    expect(s.engine.calls).toEqual([]);
  });

  it("stops before any credential check without local state or with old infrastructure code", async () => {
    const elsewhere = await setup({ state: false });
    await expect(
      runDestroy(elsewhere.deps, { services: elsewhere.services }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("is not on this computer"),
    });
    expect(elsewhere.engine.calls).toEqual([]);

    const fresh = await setup({ plan: testPlan(), state: false });
    await expect(runDestroy(fresh.deps, { services: fresh.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: "Nothing is deployed for this project, so there is nothing to destroy.",
    });

    const noInfra = await setup();
    await rm(join(noInfra.root, noInfra.plan.infra.dir), { recursive: true });
    await expect(runDestroy(noInfra.deps, { services: noInfra.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("opscrew/infra/prod) is missing"),
    });
  });

  it("never prints a token or the state passphrase (real connectors over a fake network)", async () => {
    const requests: { method: string; url: string; auth: string | null }[] = [];
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    const fetch: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      requests.push({
        method,
        url: url.toString(),
        auth: new Headers(init?.headers).get("authorization"),
      });
      const page = { pagination: { page: 1, next_page: null } };
      if (url.hostname === "api.hetzner.cloud") {
        if (url.pathname === "/v1/locations") {
          return json({ locations: [{ id: 1, name: "nbg1", country: "DE" }], meta: page });
        }
        if (url.pathname === "/v1/servers") {
          return json({
            servers: [
              {
                id: 4711,
                name: "shop",
                status: "running",
                labels: { "managed-by": "opscrew", app: "shop" },
                public_net: { ipv4: { ip: SERVER_IPV4 }, ipv6: null },
              },
            ],
            meta: page,
          });
        }
        if (url.pathname === "/v1/servers/4711/actions/create_image" && method === "POST") {
          return json(
            {
              image: { id: 9001, type: "snapshot" },
              action: { id: 77, command: "create_image", status: "running" },
            },
            201,
          );
        }
        if (url.pathname === "/v1/actions/77") {
          return json({ action: { id: 77, command: "create_image", status: "success" } });
        }
      }
      if (url.hostname === "api.cloudflare.com" && url.pathname.endsWith("/user/tokens/verify")) {
        return json({ success: true, errors: [], result: { status: "active" } });
      }
      if (url.hostname === "api.github.com" && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request in a test: ${method} ${url}`);
    };

    const plan = deployedPlan({ domain: "shop.example.com" });
    const s = await setup({
      plan,
      script: { resources: deployedResources({ dns: true }) },
      env: { HCLOUD_TOKEN: HCLOUD, CLOUDFLARE_API_TOKEN: CLOUDFLARE, GITHUB_TOKEN: GITHUB },
    });
    s.deps.fetch = fetch;
    const services: DestroyServices = {
      otherApps: s.services.otherApps,
      engine: s.services.engine as NonNullable<DestroyServices["engine"]>,
    };
    const result = await runDestroy(s.deps, { services });

    expect(result.snapshotId).toBe("9001");
    expect(result.secretsRemoved).toEqual(SECRET_NAMES);
    // The tokens were used, but only in Authorization headers
    expect(requests.some((r) => r.auth === `Bearer ${HCLOUD}`)).toBe(true);
    expect(requests.some((r) => r.auth === `Bearer ${CLOUDFLARE}`)).toBe(true);
    expect(requests.some((r) => r.auth === `Bearer ${GITHUB}`)).toBe(true);
    expect(requests.find((r) => r.url.includes("/v1/servers?"))?.url).toContain(
      "label_selector=managed-by%3Dopscrew%2Capp%3Dshop",
    );
    expect(requests.filter((r) => r.method === "DELETE").map((r) => r.url)).toEqual(
      SECRET_NAMES.map((n) => `https://api.github.com/repos/acme/shop/actions/secrets/${n}`),
    );
    expect(requests.every((r) => !r.url.includes(HCLOUD) && !r.url.includes(GITHUB))).toBe(true);

    const passphrase = (await readFile(s.deps.paths.files.statePassphrase, "utf8")).trim();
    expect(s.engine.initOptions?.env?.TF_ENCRYPTION).toContain(passphrase);
    const printed = [
      s.deps.reporter.text(),
      JSON.stringify(s.deps.audit.entries),
      JSON.stringify(s.handler.requests),
      result.remaining.join("\n"),
    ].join("\n");
    for (const secret of [HCLOUD, CLOUDFLARE, GITHUB, passphrase]) {
      expect(printed).not.toContain(secret);
    }
  });

  it("stops before deleting a server that is in the teardown but cannot be found for its snapshot", async () => {
    const s = await setup();
    s.servers.servers = [];
    const error = await runDestroy(s.deps, { services: s.services }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect((error as OpsCrewError).message).toContain(
      "OpsCrew could not find the server shop in Hetzner Cloud",
    );
    expect((error as OpsCrewError).message).toContain("Nothing was changed.");
    expect((error as OpsCrewError).hint).toContain("`opscrew destroy --no-snapshot`");
    expect(s.servers.snapshots).toEqual([]);
    expect(s.engine.applied).toEqual([]);
    expect(s.handler.requests).toEqual([]);
    await expectNothingCleanedUp(s);
  });

  it("snapshots the server with the state's id when another one has the same name", async () => {
    const s = await setup();
    s.servers.servers = [
      { id: "999", name: "shop", status: "running" },
      { id: "4711", name: "shop", status: "running" },
    ];
    const result = await runDestroy(s.deps, { services: s.services });
    expect(s.servers.snapshots.map((snapshot) => snapshot.serverId)).toEqual(["4711"]);
    expect(result.snapshotId).toBe("9001");
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["unprotect", "destroy"]);
  });

  it("takes no snapshot of a server the teardown does not delete", async () => {
    const s = await setup({ script: { resources: deployedResources({ server: false }) } });
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.snapshotId).toBeUndefined();
    expect(s.servers.snapshots).toEqual([]);
    expect(providerCalls(s.deps)).toEqual([]);
    expect(s.deps.reporter.text()).toContain(
      "No snapshot: the teardown does not delete the server shop",
    );
    expect(result.destroyed).toEqual(deployedResources({ server: false }));
  });
});

describe.skipIf(!findExecutable("git"))("runDestroy on DigitalOcean", () => {
  it("says there is no delete protection, snapshots after the typed name and destroys without a protection step", async () => {
    const s = await setup({
      plan: digitalOceanPlan(),
      script: { resources: DO_RESOURCES },
      env: DO_ENV,
    });
    const { deps, engine, servers, github, handler, events } = s;
    const previews: DestroyPreview[] = [];
    let printedBeforeConfirm = "";
    const result = await runDestroy(deps, {
      services: s.services,
      confirm: async (preview) => {
        previews.push(preview);
        printedBeforeConfirm = deps.reporter.text();
        events.push("confirm");
        return true;
      },
    });

    // Order: preview → typed name → snapshot → destroy plan, approval, apply → secrets
    expect(events).toEqual([
      "plan:destroy",
      "confirm",
      "snapshot:create",
      "snapshot:ready",
      "plan:destroy",
      "approval:iac-apply",
      "apply:destroy",
      "approval:github-secrets",
      ...SECRET_NAMES.map((name) => `secret:${name}`),
    ]);

    // The preview: resources, the data warning, the snapshot and the missing delete protection
    expect(previews).toHaveLength(1);
    expect(previews[0]).toMatchObject({
      name: "shop",
      provider: "digitalocean",
      deleteProtection: false,
      snapshot: true,
      resources: DO_RESOURCES,
    });
    expect(previews[0]?.dataWarning).toContain(
      "Deleting the Droplet also deletes the PostgreSQL database",
    );
    expect(printedBeforeConfirm).toContain(`- delete  ${DROPLET_ADDRESS}`);
    expect(printedBeforeConfirm).toContain(
      "DigitalOcean has no delete protection for Droplets, so the only safeguard is OpsCrew's own confirmation",
    );
    expect(printedBeforeConfirm).toContain("A snapshot of the Droplet is taken first");
    expect(printedBeforeConfirm).toContain(
      "DigitalOcean bills snapshots per GB per month at the rate listed on https://www.digitalocean.com/pricing;",
    );
    expect(printedBeforeConfirm).not.toContain("$0.06");

    // No protection step: no unprotect plan and no delete_protection variable on any plan
    expect(engine.calls).not.toContain("plan:unprotect");
    expect(engine.planOptions.map((o) => [o.destroy === true, o.vars])).toEqual([
      [true, undefined],
      [true, undefined],
    ]);
    expect(engine.applied.map((a) => [a.kind, a.approval.allowDestroy])).toEqual([
      ["destroy", true],
    ]);
    expect(engine.planFiles.filter((f) => existsSync(f))).toEqual([]);

    // The snapshot goes through the provider-neutral API with a findable name
    expect(servers.lookups).toEqual(["shop"]);
    expect(servers.snapshots).toEqual([
      {
        serverId: "3164444",
        name: SNAPSHOT_NAME,
        description: `OpsCrew snapshot of shop before opscrew destroy (${NOW})`,
        labels: SNAPSHOT_LABELS,
        timeoutMs: 15 * 60_000,
      },
    ]);

    // Approvals: the destroy plan (allowDestroy + typed name), then the secrets
    expect(handler.requests.map((r) => r.kind)).toEqual(["iac-apply", "github-secrets"]);
    const destroy = handler.requests[0];
    expect(destroy).toMatchObject({
      title: "Delete shop on DigitalOcean (4 resources to delete)",
      allowDestroy: true,
      confirmPhrase: "shop",
      costDelta: { amount: -15.6, currency: "USD" },
    });
    expect(destroy?.details).toContain(`- delete  ${DROPLET_ADDRESS}`);
    expect(destroy?.details).toContain("the PostgreSQL database");
    expect(destroy?.details).toContain(
      "Snapshot: DigitalOcean snapshot 6372321 keeps a copy of the Droplet (billed per GB per month at the rate listed on https://www.digitalocean.com/pricing; OpsCrew never deletes it).",
    );

    // Result and what remains: the snapshot and its price, the retained backups, images, files
    expect(result).toEqual({
      snapshotId: "6372321",
      destroyed: DO_RESOURCES,
      secretsRemoved: SECRET_NAMES,
      remaining: expect.any(Array),
    });
    const remaining = result.remaining.join("\n");
    expect(remaining).toContain("DigitalOcean snapshot 6372321");
    expect(remaining).toContain(
      "DigitalOcean bills snapshots per GB per month at the rate listed on https://www.digitalocean.com/pricing and OpsCrew never deletes them",
    );
    expect(remaining).not.toContain("$0.06");
    expect(remaining).toContain("OpsCrew never deletes them");
    expect(remaining).toContain(
      "The Droplet's automatic backups. DigitalOcean keeps them until they expire, four weeks after they were taken",
    );
    expect(remaining).not.toContain("bills them");
    expect(remaining).toContain("ghcr.io/acme/shop");
    expect(remaining).toContain(".github/workflows/opscrew-deploy.yml");

    // Secrets and the pinned host key are gone; the plan records the teardown
    expect(github.secrets.size).toBe(0);
    expect(await readFile(deps.paths.files.knownHosts, "utf8")).toBe(`${OTHER_HOST}\n`);
    expect(existsSync(s.secretsRecord)).toBe(false);
    expect(existsSync(snapshotRecord(deps))).toBe(false);
    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect((await readServerAddresses(deps.paths)).deployment).toBeUndefined();
    expect(plan.deployment.destroyedAt).toBe(NOW);
    expect(plan.approvals).toEqual([
      { planHash: destroy?.planHash, approver: "test-user", at: NOW, kind: "iac-apply" },
    ]);

    // Audit: the typed confirmation, the snapshot (provider, Droplet, snapshot id), the apply
    const audit = deps.audit.entries;
    expect(audit.find((e) => e.action === "destroy-confirm")?.decision).toBe("approved");
    expect(providerCalls(deps)).toEqual([
      [
        "create snapshot",
        "digitalocean server 3164444",
        `snapshot ${SNAPSHOT_NAME} of shop before destroy`,
      ],
      [
        "snapshot ready",
        "digitalocean server 3164444",
        `snapshot 6372321 of shop (${SNAPSHOT_NAME})`,
      ],
    ]);
    expect(audit.filter((e) => e.kind === "iac").map((e) => [e.target, e.detail])).toEqual([
      [destroy?.planHash, "deleting the infrastructure: apply finished"],
    ]);
    expect(audit.find((e) => e.kind === "phase")?.detail).toContain(
      "DigitalOcean snapshot 6372321 kept",
    );

    // Nothing about Hetzner or lifting protection anywhere
    const text = [deps.reporter.text(), JSON.stringify(handler.requests), remaining].join("\n");
    expect(text).not.toContain("Hetzner");
    expect(text).not.toContain("Lift delete protection");
    expect(text).not.toContain("delete_protection");
  });

  it("runs without a typed confirmation hook too: the destroy approval is the only gate", async () => {
    const s = await setup({
      plan: digitalOceanPlan(),
      script: { resources: DO_RESOURCES },
      env: DO_ENV,
      answer: confirmHandler("shop", "shop"),
    });
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.destroyed).toEqual(DO_RESOURCES);
    expect(s.handler.requests.map((r) => [r.kind, r.allowDestroy])).toEqual([
      ["iac-apply", true],
      ["github-secrets", undefined],
    ]);

    for (const confirm of ["shpo", undefined]) {
      const other = await setup({
        plan: digitalOceanPlan(),
        script: { resources: DO_RESOURCES },
        env: DO_ENV,
        answer: confirmHandler(confirm, "shop"),
      });
      const error = await runDestroy(other.deps, { services: other.services }).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ code: "APPROVAL_REFUSED" });
      expect((error as OpsCrewError).message).toContain("Nothing was deleted.");
      expect((error as OpsCrewError).message).toContain("DigitalOcean snapshot 6372321) was kept");
      expect((error as OpsCrewError).message).not.toContain("protection");
      expect(other.engine.applied).toEqual([]);
      await expectNothingCleanedUp(other);
    }
  });

  it("an up-front confirmation that fails changes nothing, not even a snapshot", async () => {
    const s = await setup({
      plan: digitalOceanPlan(),
      script: { resources: DO_RESOURCES },
      env: DO_ENV,
    });
    await expect(
      runDestroy(s.deps, { services: s.services, confirm: async () => false }),
    ).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringContaining("nothing was deleted and nothing was changed"),
    });
    expect(s.servers.lookups).toEqual([]);
    expect(s.servers.snapshots).toEqual([]);
    expect(s.engine.applied).toEqual([]);
    expect(s.handler.requests).toEqual([]);
    await expectNothingCleanedUp(s);
  });

  it("a Droplet deleted in the console: the snapshot is skipped with a note and the rest is deleted", async () => {
    const left = deployedResources({ provider: "digitalocean", server: false });
    const s = await setup({ plan: digitalOceanPlan(), script: { resources: left }, env: DO_ENV });
    s.servers.servers = [];
    const result = await runDestroy(s.deps, { services: s.services });

    expect(result.snapshotId).toBeUndefined();
    expect(result.destroyed).toEqual(left);
    expect(s.servers.lookups).toEqual(["shop"]);
    expect(s.servers.snapshots).toEqual([]);
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["destroy"]);
    const text = s.deps.reporter.text();
    expect(text).toContain(
      "No snapshot: the Droplet shop no longer exists in DigitalOcean, so there is nothing to keep.",
    );
    expect(text).not.toContain("PostgreSQL");
    expect(s.handler.requests[0]?.details).toContain("Snapshot: none.");
    const plan = await readArtifact("plan", s.deps.paths.files.plan);
    expect(plan.deployment.destroyedAt).toBe(NOW);
  });

  it.each([
    [
      "cannot start",
      "createError",
      "DigitalOcean could not start the snapshot: Droplet is currently busy.",
    ],
    ["errors", "waitError", "DigitalOcean action 36805022 (snapshot) failed."],
    [
      "times out",
      "waitError",
      "DigitalOcean action 36805022 (snapshot) did not finish within 15 minutes.",
    ],
  ] as const)(
    "a snapshot that %s stops before anything is deleted",
    async (_what, field, cause) => {
      const s = await setup({
        plan: digitalOceanPlan(),
        script: { resources: DO_RESOURCES },
        env: DO_ENV,
      });
      s.servers[field] = new OpsCrewError("PROVIDER_ERROR", cause);
      const error = await runDestroy(s.deps, {
        services: s.services,
        confirm: async () => true,
      }).catch((e: unknown) => e);

      expect(error).toMatchObject({ code: "PROVIDER_ERROR" });
      expect((error as OpsCrewError).message).toBe(
        `The snapshot of shop failed: ${cause.replace(/\.$/, "")}. Nothing was deleted.`,
      );
      expect((error as OpsCrewError).hint).toContain(
        "the Droplet and its snapshots in the DigitalOcean control panel",
      );
      expect(s.engine.calls.filter((c) => c.startsWith("plan"))).toEqual(["plan:destroy"]);
      expect(s.engine.applied).toEqual([]);
      expect(s.handler.requests).toEqual([]);
      expect(providerCalls(s.deps)).toEqual([
        [
          "create snapshot",
          "digitalocean server 3164444",
          `snapshot ${SNAPSHOT_NAME} of shop before destroy`,
        ],
        [
          "snapshot failed",
          "digitalocean server 3164444",
          `snapshot ${SNAPSHOT_NAME} of shop: ${cause.replace(/\.$/, "")}`,
        ],
      ]);
      expect(existsSync(snapshotRecord(s.deps))).toBe(false);
      await expectNothingCleanedUp(s);
    },
  );

  it("reuses a snapshot recorded with string ids for the same provider and Droplet", async () => {
    const s = await setup({
      plan: digitalOceanPlan(),
      script: { resources: DO_RESOURCES },
      env: DO_ENV,
    });
    await writeSnapshotRecord(s.deps, {
      provider: "digitalocean",
      serverId: "3164444",
      snapshotId: "6372399",
      takenAt: "2026-10-10T09:00:00.000Z",
    });
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.snapshotId).toBe("6372399");
    expect(s.servers.snapshots).toEqual([]);
    expect(providerCalls(s.deps)).toEqual([]);
    expect(s.deps.reporter.text()).toContain(
      "Reusing the snapshot taken by the earlier run (DigitalOcean snapshot 6372399).",
    );
    expect(s.handler.requests[0]?.details).toContain("Snapshot: DigitalOcean snapshot 6372399");
    expect(existsSync(snapshotRecord(s.deps))).toBe(false);
  });

  it.each([
    ["from another provider", { provider: "hetzner", serverId: "3164444", snapshotId: "1" }],
    ["without a provider, with numeric ids", { serverId: 3164444, imageId: 1 }],
    ["for another Droplet", { provider: "digitalocean", serverId: "999", snapshotId: "1" }],
    ["missing the snapshot id", { provider: "digitalocean", serverId: "3164444" }],
    ["unreadable", "{not json"],
  ])("takes a new snapshot when the record is %s", async (_what, record) => {
    const s = await setup({
      plan: digitalOceanPlan(),
      script: { resources: DO_RESOURCES },
      env: DO_ENV,
      // stop after the snapshot so the new record can be read
      answer: (request) => request.allowDestroy !== true,
    });
    await writeSnapshotRecord(s.deps, record);
    await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringContaining("DigitalOcean snapshot 6372321) was kept"),
    });
    expect(s.servers.snapshots.map((snapshot) => snapshot.serverId)).toEqual(["3164444"]);
    expect(JSON.parse(await readFile(snapshotRecord(s.deps), "utf8"))).toEqual({
      provider: "digitalocean",
      serverId: "3164444",
      snapshotId: "6372321",
      takenAt: NOW,
    });
    expect(s.engine.applied).toEqual([]);
  });

  it("snapshots the Droplet the state names, not another one with the same name", async () => {
    const s = await setup({
      plan: digitalOceanPlan(),
      script: { resources: DO_RESOURCES },
      env: DO_ENV,
    });
    // an orphan from lost state, listed first, with the same name and tags
    s.servers.servers = [
      { id: "1111111", name: "shop", status: "active" },
      { id: "3164444", name: "shop", status: "active" },
    ];
    // a record from an earlier run for the orphan is not reused either
    await writeSnapshotRecord(s.deps, {
      provider: "digitalocean",
      serverId: "1111111",
      snapshotId: "5555",
    });
    const result = await runDestroy(s.deps, { services: s.services });
    expect(s.servers.snapshots.map((snapshot) => snapshot.serverId)).toEqual(["3164444"]);
    expect(result.snapshotId).toBe("6372321");
    expect(providerCalls(s.deps).map(([action, target]) => [action, target])).toEqual([
      ["create snapshot", "digitalocean server 3164444"],
      ["snapshot ready", "digitalocean server 3164444"],
    ]);
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["destroy"]);
  });

  it.each([
    [
      "no Droplet has the id the state records",
      { serverId: "3164444" },
      [
        { id: "1111111", name: "shop", status: "active" },
        { id: "2222222", name: "shop", status: "active" },
      ],
      "no Droplet tagged opscrew-app:shop and managed-by:opscrew has the id 3164444 that the infrastructure state records",
    ],
    [
      "the plan does not say the id and two Droplets have the name",
      { serverId: null },
      [
        { id: "1111111", name: "shop", status: "active" },
        { id: "3164444", name: "shop", status: "active" },
      ],
      "Several Droplets tagged opscrew-app:shop and managed-by:opscrew are named shop, and the infrastructure state does not say which one the teardown deletes",
    ],
  ] as const)("stops with nothing changed when %s", async (_what, script, droplets, message) => {
    const s = await setup({
      plan: digitalOceanPlan(),
      script: { resources: DO_RESOURCES, ...script },
      env: DO_ENV,
    });
    s.servers.servers = droplets.map((droplet) => ({ ...droplet }));
    const error = await runDestroy(s.deps, {
      services: s.services,
      confirm: async () => true,
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect((error as OpsCrewError).message).toContain(message);
    expect((error as OpsCrewError).message).toContain("Nothing was changed.");
    expect((error as OpsCrewError).hint).toContain("`opscrew destroy --no-snapshot`");
    expect(s.servers.snapshots).toEqual([]);
    expect(providerCalls(s.deps)).toEqual([]);
    expect(s.engine.calls.filter((c) => c.startsWith("plan"))).toEqual(["plan:destroy"]);
    expect(s.engine.applied).toEqual([]);
    expect(s.handler.requests).toEqual([]);
    await expectNothingCleanedUp(s);
  });

  it("falls back to the name when the plan does not say the id and exactly one Droplet has it", async () => {
    const s = await setup({
      plan: digitalOceanPlan(),
      script: { resources: DO_RESOURCES, serverId: null },
      env: DO_ENV,
    });
    s.servers.servers = [
      { id: "1111111", name: "shop-old", status: "active" },
      { id: "3164444", name: "shop", status: "active" },
    ];
    const result = await runDestroy(s.deps, { services: s.services });
    expect(s.servers.snapshots.map((snapshot) => snapshot.serverId)).toEqual(["3164444"]);
    expect(result.destroyed).toEqual(DO_RESOURCES);
  });

  it("stops when the destroy plan deletes another Droplet than the confirmed one", async () => {
    const s = await setup({
      plan: digitalOceanPlan(),
      script: { resources: DO_RESOURCES },
      env: DO_ENV,
    });
    const error = await runDestroy(s.deps, {
      services: s.services,
      confirm: async () => {
        // the Droplet is recreated between the preview and the destroy plan
        (s.engine.script as DestroyScript).serverId = "9999999";
        return true;
      },
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect((error as OpsCrewError).message).toContain(
      "The teardown plan now deletes a Droplet other than the one you confirmed (id 3164444)",
    );
    expect((error as OpsCrewError).message).toContain("Nothing was deleted.");
    expect((error as OpsCrewError).message).not.toContain("protection");
    expect((error as OpsCrewError).hint).not.toContain("protection");
    expect(s.servers.snapshots.map((snapshot) => snapshot.serverId)).toEqual(["3164444"]);
    expect(s.engine.applied).toEqual([]);
    expect(s.handler.requests).toEqual([]);
    await expectNothingCleanedUp(s);
  });

  it("keeps reporting the snapshot when an earlier run already deleted the Droplet", async () => {
    let removeSecrets = false;
    const s = await setup({
      plan: digitalOceanPlan(),
      script: { resources: DO_RESOURCES },
      env: DO_ENV,
      answer: (request) => request.kind !== "github-secrets" || removeSecrets,
    });
    // First run: snapshot, Droplet deleted, then the secret cleanup is refused
    await expect(runDestroy(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringContaining("The infrastructure is deleted."),
    });
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["destroy"]);

    // Second run: the Droplet is gone, the snapshot it left is still reported
    s.servers.servers = [];
    removeSecrets = true;
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.snapshotId).toBe("6372321");
    expect(result.destroyed).toEqual([]);
    expect(s.servers.snapshots).toHaveLength(1);
    expect(s.deps.reporter.text()).toContain(
      "The snapshot taken by the earlier run is kept (DigitalOcean snapshot 6372321).",
    );
    expect(result.remaining.join("\n")).toContain(
      "The snapshot of shop (DigitalOcean snapshot 6372321)",
    );
    expect(s.deps.audit.entries.filter((e) => e.kind === "phase").at(-1)?.detail).toContain(
      "DigitalOcean snapshot 6372321 kept",
    );
    expect(existsSync(snapshotRecord(s.deps))).toBe(false);
  });

  it("a failed lookup does not block deleting what is left when the teardown keeps no Droplet", async () => {
    const left = deployedResources({ provider: "digitalocean", server: false });
    const s = await setup({ plan: digitalOceanPlan(), script: { resources: left }, env: DO_ENV });
    s.servers.lookupError = new OpsCrewError(
      "PROVIDER_ERROR",
      "Could not reach the DigitalOcean API (GET /v2/droplets).",
    );
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.snapshotId).toBeUndefined();
    expect(result.destroyed).toEqual(left);
    expect(s.servers.lookups).toEqual(["shop"]);
    expect(s.servers.snapshots).toEqual([]);
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["destroy"]);
    const text = s.deps.reporter.text();
    expect(text).toContain(
      "No snapshot: the teardown does not delete the Droplet shop, so no snapshot is taken.",
    );
    expect(text).not.toContain("Could not reach");
    const plan = await readArtifact("plan", s.deps.paths.files.plan);
    expect(plan.deployment.destroyedAt).toBe(NOW);
  });

  it("a failed lookup still stops the run when the teardown deletes the Droplet", async () => {
    const s = await setup({
      plan: digitalOceanPlan(),
      script: { resources: DO_RESOURCES },
      env: DO_ENV,
    });
    s.servers.lookupError = new OpsCrewError(
      "PROVIDER_ERROR",
      "Could not reach the DigitalOcean API (GET /v2/droplets).",
    );
    const error = await runDestroy(s.deps, { services: s.services }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PROVIDER_ERROR",
      message:
        "The snapshot of shop failed: Could not reach the DigitalOcean API (GET /v2/droplets). Nothing was deleted.",
    });
    expect(s.engine.applied).toEqual([]);
    await expectNothingCleanedUp(s);
  });

  it("does not report another provider's recorded snapshot after the Droplet is gone", async () => {
    const left = deployedResources({ provider: "digitalocean", server: false });
    const s = await setup({ plan: digitalOceanPlan(), script: { resources: left }, env: DO_ENV });
    s.servers.servers = [];
    await writeSnapshotRecord(s.deps, {
      provider: "hetzner",
      serverId: "4711",
      snapshotId: "9001",
    });
    const result = await runDestroy(s.deps, { services: s.services, snapshot: false });
    expect(result.snapshotId).toBeUndefined();
    expect(result.remaining.join("\n")).not.toContain("snapshot");
  });

  it("never prints the DigitalOcean token (real connectors over a fake network)", async () => {
    const requests: { method: string; url: string; auth: string | null; body?: string }[] = [];
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    let snapshotName: string | undefined;
    const fetch: FetchLike = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      requests.push({
        method,
        url: url.toString(),
        auth: new Headers(init?.headers).get("authorization"),
        ...(body === undefined ? {} : { body }),
      });
      if (url.hostname === "api.digitalocean.com") {
        if (url.pathname === "/v2/account") {
          return json({
            account: { status: "active", email_verified: true, team: { name: "Acme" } },
          });
        }
        if (url.pathname === "/v2/droplets" && method === "GET") {
          return json({
            droplets: [
              {
                id: 3164444,
                name: "shop",
                status: "active",
                tags: ["opscrew-app:shop", "managed-by:opscrew"],
              },
            ],
            links: {},
            meta: { total: 1 },
          });
        }
        if (url.pathname === "/v2/droplets/3164444/actions" && method === "POST") {
          snapshotName = (JSON.parse(body ?? "{}") as { name?: string }).name;
          return json(
            {
              action: {
                id: 36805022,
                status: "in-progress",
                type: "snapshot",
                started_at: "2026-10-11T12:00:00Z",
              },
            },
            201,
          );
        }
        if (url.pathname === "/v2/actions/36805022") {
          return json({
            action: {
              id: 36805022,
              status: "completed",
              type: "snapshot",
              started_at: "2026-10-11T12:00:00Z",
              completed_at: "2026-10-11T12:04:00Z",
            },
          });
        }
        if (url.pathname === "/v2/droplets/3164444/snapshots") {
          return json({
            snapshots: [{ id: 6372321, name: snapshotName, created_at: "2026-10-11T12:00:05Z" }],
            links: {},
            meta: { total: 1 },
          });
        }
      }
      if (url.hostname === "api.cloudflare.com" && url.pathname.endsWith("/user/tokens/verify")) {
        return json({ success: true, errors: [], result: { status: "active" } });
      }
      if (url.hostname === "api.github.com" && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request in a test: ${method} ${url}`);
    };

    const s = await setup({
      plan: digitalOceanPlan({ domain: "shop.example.com" }),
      script: { resources: deployedResources({ provider: "digitalocean", dns: true }) },
      env: { ...DO_ENV, CLOUDFLARE_API_TOKEN: CLOUDFLARE, GITHUB_TOKEN: GITHUB },
    });
    s.deps.fetch = fetch;
    const services: DestroyServices = {
      otherApps: s.services.otherApps,
      engine: s.services.engine as NonNullable<DestroyServices["engine"]>,
      sleep: async () => undefined,
    };
    const result = await runDestroy(s.deps, { services });

    expect(result.snapshotId).toBe("6372321");
    expect(result.secretsRemoved).toEqual(SECRET_NAMES);
    expect(snapshotName).toBe(SNAPSHOT_NAME);
    // Only DigitalOcean was asked about the server; the token only went into Authorization headers
    expect(requests.some((r) => r.url.includes("hetzner"))).toBe(false);
    expect(requests.some((r) => r.auth === `Bearer ${DIGITALOCEAN}`)).toBe(true);
    expect(requests.find((r) => r.url.includes("/v2/droplets?"))?.url).toContain(
      "tag_name=opscrew-app%3Ashop",
    );
    expect(
      requests.every((r) => !r.url.includes(DIGITALOCEAN) && !r.body?.includes(DIGITALOCEAN)),
    ).toBe(true);

    const printed = [
      s.deps.reporter.text(),
      JSON.stringify(s.deps.audit.entries),
      JSON.stringify(s.handler.requests),
      result.remaining.join("\n"),
      await readFile(s.deps.paths.files.plan, "utf8"),
    ].join("\n");
    for (const secret of [DIGITALOCEAN, CLOUDFLARE, GITHUB]) {
      expect(printed).not.toContain(secret);
    }
    // No "NAME_TOKEN:" anywhere, which a reader (or a redactor) could take for an assignment
    expect(printed).not.toMatch(/[A-Z][A-Z0-9_]*_TOKEN\s*:/);
  });
});

describe.skipIf(!findExecutable("git"))(
  "runDestroy beside apps from other repositories (FR-3012)",
  () => {
    it("refuses while another app runs on the server, before any change", async () => {
      const s = await setup({ records: [secondAppRecord()] });
      const error = await expectError(runDestroy(s.deps, { services: s.services }));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toBe(
        'The server also runs "inventory" (from github.com/example/inventory), and destroying the server would break it. Nothing was changed.',
      );
      expect(error.hint).toBe(
        "Run `opscrew destroy` in its repository first, or `opscrew retarget` there to move it to a server of its own; then run `opscrew destroy` again.",
      );
      // Only the preview plan, which is never applied: no snapshot, approval or apply.
      expect(s.events).toEqual(["plan:destroy"]);
      expect(s.handler.requests).toEqual([]);
      const printed = `${s.deps.reporter.text()}\n${JSON.stringify(s.deps.audit.entries)}`;
      expect(printed).not.toContain(SERVER_IPV4);
      expect(printed).not.toContain(HCLOUD);
    });

    it("deletes as before without one", async () => {
      const s = await setup();
      await runDestroy(s.deps, { services: s.services });
      expect(s.look.inspections).toHaveLength(1);
      expect(s.events).toContain("apply:destroy");
    });

    it("stops when the server can't be reached; --skip-other-apps-check goes on, and the typed name stays", async () => {
      const down = await setup({ lookFails: new Error("unreachable") });
      const error = await expectError(runDestroy(down.deps, { services: down.services }));
      expect(error.message).toContain("OpsCrew couldn't look at the server for other apps");
      expect(error.hint).toContain("`opscrew destroy --skip-other-apps-check`");
      expect(down.events).toEqual(["plan:destroy"]);

      const skipped = await setup({ lookFails: new Error("unreachable") });
      await runDestroy(skipped.deps, { skipOtherAppsCheck: true, services: skipped.services });
      expect(skipped.deps.reporter.text()).toContain("going on as you asked");
      const destroy = skipped.handler.requests.find(
        (request) => request.kind === "iac-apply" && request.title.startsWith("Delete shop"),
      );
      expect(destroy).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
    });

    it("with --skip-other-apps-check, still refuses an app that runs there", async () => {
      const s = await setup({ records: [secondAppRecord()] });
      const error = await expectError(
        runDestroy(s.deps, { skipOtherAppsCheck: true, services: s.services }),
      );
      expect(error.message).toContain(
        "--skip-other-apps-check doesn't cover an app that runs there",
      );
      expect(s.events).toEqual(["plan:destroy"]);
    });

    it("doesn't look when the app's server is gone already: a rerun finishes the cleanup", async () => {
      const s = await setup({
        records: [secondAppRecord()],
        script: { resources: deployedResources({ server: false }) },
      });
      await runDestroy(s.deps, { services: s.services });
      expect(s.look.inspections).toEqual([]);
    });
  },
);

/** How often `text` occurs in `within`. */
function occurrences(within: string | undefined, text: string): number {
  return (within ?? "").split(text).length - 1;
}

/** The teardown's approval (`Delete shop …`). */
function destroyRequest(s: Setup): ApprovalRequest | undefined {
  return s.handler.requests.find(
    (r) => r.kind === "iac-apply" && r.title.startsWith("Delete shop"),
  );
}

/** OVHcloud's four values, none of which may appear in any output. */
const OVH_ENV = {
  HCLOUD_TOKEN: undefined,
  OVH_ENDPOINT: "ovh-eu",
  OVH_CLIENT_ID: "opscrew-test-client",
  OVH_CLIENT_SECRET: fakeSecret("hcloud-token", "ovh-client-secret"),
  OVH_CLOUD_PROJECT_SERVICE: fakeSecret("generic-password", "ovh-project-id"),
};
const OVH_RESOURCES: ResourceChange[] = [
  ["ovh_cloud_ssh_key", "deploy"],
  ["ovh_cloud_security_group", "this"],
  ["ovh_cloud_instance", "this"],
].map(([type, name]) => ({
  address: `module.server.${type}.${name}`,
  type: type as string,
  name: name as string,
  provider: "registry.opentofu.org/ovh/ovh",
  action: "delete",
}));

describe.skipIf(!findExecutable("git"))("runDestroy names the snapshots taken earlier", () => {
  const HETZNER_LINE =
    "The 2 snapshots of shop taken earlier stay: Hetzner image 101 and Hetzner image 102 (Hetzner bills snapshots per GB per month at the rate listed on https://www.hetzner.com/cloud; OpsCrew never deletes them).";

  it("reads them once before any approval and names each in the summary, the approval and What remains", async () => {
    const s = await setup();
    s.servers.snapshotsOf = { "4711": ["101", "102"] };
    let summary = "";
    let listedAtName: string[] = [];
    let eventsAtName: string[] = [];
    const result = await runDestroy(s.deps, {
      services: s.services,
      confirm: async () => {
        summary = s.deps.reporter.text();
        listedAtName = [...s.servers.listed];
        eventsAtName = [...s.events];
        return true;
      },
    });
    // Once, before the typed name, the snapshot and every approval; never after the deletion.
    expect(listedAtName).toEqual(["4711"]);
    expect(eventsAtName).toEqual(["plan:destroy"]);
    expect(s.servers.listed).toEqual(["4711"]);
    expect(summary).toContain(`info: ${HETZNER_LINE}`);
    const destroy = destroyRequest(s);
    expect(destroy?.details).toContain(HETZNER_LINE);
    const remaining = result.remaining.join("\n");
    expect(remaining).toContain(
      "The 2 snapshots of shop taken earlier (Hetzner image 101 and Hetzner image 102). Hetzner bills snapshots per GB per month at the rate listed on https://www.hetzner.com/cloud and OpsCrew never deletes them; delete them in the Hetzner Cloud Console when you no longer need them.",
    );
    for (const ref of ["Hetzner image 101", "Hetzner image 102"]) {
      expect(occurrences(summary, ref)).toBe(1);
      expect(occurrences(destroy?.details, ref)).toBe(1);
      expect(occurrences(remaining, ref)).toBe(1);
    }
    // The snapshot this run took is named on its own, once.
    expect(occurrences(destroy?.details, "Hetzner image 9001")).toBe(1);
    expect(occurrences(remaining, "Hetzner image 9001")).toBe(1);
    // The approval is bound to the engine plan's hash, whatever its details say.
    const applied = s.engine.applied.find((a) => a.kind === "destroy");
    expect(applied?.approval.approvedPlanHash).toBe(destroy?.planHash);
    // Nothing deletes a snapshot.
    expect(providerCalls(s.deps).map((call) => call[0])).toEqual([
      "create snapshot",
      "snapshot ready",
    ]);
  });

  it("leaves out the snapshot an earlier run took and this one reuses", async () => {
    const s = await setup();
    await writeSnapshotRecord(s.deps, {
      provider: "hetzner",
      serverId: "4711",
      snapshotId: "9001",
      takenAt: "2026-10-11T11:00:00.000Z",
    });
    s.servers.snapshotsOf = { "4711": ["101", "9001"] };
    const result = await runDestroy(s.deps, { services: s.services });
    expect(s.servers.snapshots).toEqual([]);
    const destroy = destroyRequest(s);
    expect(destroy?.details).toContain("Snapshot: Hetzner image 9001 keeps a copy of the server");
    expect(destroy?.details).toContain(
      "The snapshot of shop taken earlier stays: Hetzner image 101 (Hetzner bills snapshots per GB per month at the rate listed on https://www.hetzner.com/cloud; OpsCrew never deletes it).",
    );
    const remaining = result.remaining.join("\n");
    for (const ref of ["Hetzner image 101", "Hetzner image 9001"]) {
      expect(occurrences(destroy?.details, ref)).toBe(1);
      expect(occurrences(remaining, ref)).toBe(1);
    }
  });

  it("on DigitalOcean, names the Droplet's snapshots taken earlier", async () => {
    const s = await setup({
      plan: digitalOceanPlan(),
      script: { resources: DO_RESOURCES },
      env: DO_ENV,
    });
    s.servers.snapshotsOf = { "3164444": ["7001"] };
    const result = await runDestroy(s.deps, { services: s.services });
    expect(s.servers.listed).toEqual(["3164444"]);
    const line =
      "The snapshot of shop taken earlier stays: DigitalOcean snapshot 7001 (DigitalOcean bills snapshots per GB per month at the rate listed on https://www.digitalocean.com/pricing; OpsCrew never deletes it).";
    expect(s.deps.reporter.text()).toContain(`info: ${line}`);
    expect(destroyRequest(s)?.details).toContain(line);
    expect(result.remaining).toContain(
      "The snapshot of shop taken earlier (DigitalOcean snapshot 7001). DigitalOcean bills snapshots per GB per month at the rate listed on https://www.digitalocean.com/pricing and OpsCrew never deletes them; delete it in the DigitalOcean control panel when you no longer need it.",
    );
    expect(occurrences(result.remaining.join("\n"), "DigitalOcean snapshot 7001")).toBe(1);
  });

  it("on OVHcloud, names them without a snapshot of its own, and leaks none of its values", async () => {
    const s = await setup({
      plan: deployedPlan({ provider: "ovhcloud" }),
      script: { resources: OVH_RESOURCES },
      env: OVH_ENV,
    });
    // The fake engine's state id of an OVHcloud instance.
    s.servers.snapshotsOf = { "this-1": ["cccccccc-dddd-4eee-8fff-000000000001"] };
    const result = await runDestroy(s.deps, { services: s.services, snapshot: false });
    expect(s.servers.listed).toEqual(["this-1"]);
    const ref = "OVHcloud snapshot cccccccc-dddd-4eee-8fff-000000000001";
    const text = s.deps.reporter.text();
    const details = destroyRequest(s)?.details;
    const remaining = result.remaining.join("\n");
    expect(text).toContain(`info: The snapshot of shop taken earlier stays: ${ref} (OVHcloud`);
    expect(details).toContain(`The snapshot of shop taken earlier stays: ${ref} (OVHcloud`);
    expect(remaining).toContain(`The snapshot of shop taken earlier (${ref}).`);
    expect(remaining).toContain("delete it in the OVHcloud control panel");
    expect(occurrences(details, ref)).toBe(1);
    expect(occurrences(remaining, ref)).toBe(1);
    // Leak check: none of OVHcloud's four values in output, approvals or audit entries.
    const said = [
      text,
      ...s.handler.requests.map((r) => `${r.title}\n${r.details}`),
      JSON.stringify(s.deps.audit.entries),
      remaining,
    ].join("\n");
    for (const value of Object.values(OVH_ENV)) {
      if (value !== undefined && value !== "ovh-eu") expect(said).not.toContain(value);
    }
  });

  it("says in one line when the list cannot be read, and the teardown goes on", async () => {
    const s = await setup();
    s.servers.listError = new OpsCrewError("PROVIDER_ERROR", "Hetzner answered 503.");
    const result = await runDestroy(s.deps, { services: s.services });
    expect(result.destroyed).toEqual(deployedResources());
    expect(s.deps.reporter.lines.filter((l) => l.message.includes("taken earlier"))).toEqual([
      {
        level: "warn",
        message:
          "OpsCrew could not list the snapshots of shop taken earlier (Hetzner answered 503); any there stay and keep billing, so check them in the Hetzner Cloud Console.",
      },
    ]);
    expect(destroyRequest(s)?.details).not.toContain("taken earlier");
  });

  it("without snapshots taken earlier, says exactly what it said before", async () => {
    /** The run's output, approvals and remains with its root and plan hashes made neutral. */
    const said = async (byServer: Record<string, string[]>) => {
      const s = await setup();
      s.servers.snapshotsOf = byServer;
      const result = await runDestroy(s.deps, { services: s.services });
      const neutral = (text: string) =>
        s.handler.requests
          .reduce((t, r) => t.split(r.planHash ?? "\0").join("<hash>"), text)
          .split(s.root)
          .join("<root>");
      return {
        text: neutral(s.deps.reporter.text()),
        approvals: s.handler.requests.map((r) => neutral(`${r.title}\n${r.details}`)),
        remaining: result.remaining.map(neutral),
      };
    };
    const without = await said({});
    const named = await said({ "4711": ["101"] });
    expect(without.text).not.toContain("taken earlier");
    const drop = (text: string) =>
      text
        .split("\n")
        .filter((line) => !line.includes("Hetzner image 101"))
        .join("\n");
    expect(drop(named.text)).toBe(without.text);
    expect(named.approvals.map(drop)).toEqual(without.approvals);
    expect(named.remaining.filter((item) => !item.includes("Hetzner image 101"))).toEqual(
      without.remaining,
    );
  });
});

/** The error `promise` rejects with. */
async function expectError(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

/** The state of the bucket of the off-server copies, as provision leaves it. */
async function writeBackupsState(paths: Parameters<typeof backupsStateFile>[0], bucket: string) {
  const file = backupsStateFile(paths);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      resources: [{ type: "aws_s3_bucket", instances: [{ attributes: { bucket } }] }],
    }),
  );
}

describe("opscrew destroy with the domain in OpsCrew Managed DNS (#187)", () => {
  /** A deployed plan whose domain OpsCrew wrote in OpsCrew Managed DNS. */
  function dnssrvDeployed(): DeployPlan {
    const plan = deployedPlan();
    return {
      ...plan,
      dns: {
        ...plan.dns,
        provider: "dnssrv",
        domain: "app.example.com",
        zone: "example.com",
        proxied: false,
      },
    };
  }
  /** Types every name asked for, as a person confirming each step would. */
  const typesEveryName: Answer = (request) =>
    request.confirmPhrase === undefined
      ? true
      : { approved: true, confirmation: request.confirmPhrase };

  it("deletes the records OpsCrew wrote once the server is gone, with their own approval", async () => {
    const dns = new FakeDnssrv(["example.com"]);
    dns.add("app.example.com", "A", SERVER_IPV4);
    dns.add("app.example.com", "TXT", "v=spf1 -all", "user");
    const { deps, services } = await setup({
      plan: dnssrvDeployed(),
      answer: typesEveryName,
      services: { dnssrv: dns },
    });
    await runDestroy(deps, { services });
    expect(dns.writes).toEqual(["DELETE app.example.com A"]);
    expect(dns.stored.map((r) => r.type)).toEqual(["TXT"]);
  });

  it("deletes the names at an edge it recorded, and names the ACME token to revoke (#599)", async () => {
    const dns = new FakeDnssrv(["example.com"]);
    dns.add("app.example.com", "CNAME", "opscrew-shop.b-cdn.net");
    const base = dnssrvDeployed();
    const plan: DeployPlan = {
      ...base,
      dns: { ...base.dns, proxied: true, edge: "bunny" },
      security: { ...base.security, httpAllowedFrom: "edge" },
    };
    const { deps, services } = await setup({
      plan,
      answer: typesEveryName,
      services: { dnssrv: dns },
      env: { BUNNYNET_API_KEY: fakeSecret("generic-password", "bunny-key") },
    });
    await recordDnssrvEdge(deps.paths, plan, {
      displayName: "Bunny.net",
      cname: "opscrew-shop.b-cdn.net",
      ipv4: [],
      ipv6: [],
      validation: [],
    });
    const result = await runDestroy(deps, { services });
    expect(dns.stored).toEqual([]);
    expect(result.remaining.join(" ")).toContain(
      "the ACME token of _acme-challenge.app.example.com",
    );
  });

  it("removes the names before the edge, and deletes nothing when that is refused (#599)", async () => {
    const base = dnssrvDeployed();
    const plan: DeployPlan = {
      ...base,
      dns: { ...base.dns, proxied: true, edge: "bunny" },
      security: { ...base.security, httpAllowedFrom: "edge" },
    };
    for (const refused of [true, false]) {
      const dns = new FakeDnssrv(["example.com"]);
      dns.add("app.example.com", "CNAME", "opscrew-shop.b-cdn.net");
      const { deps, services, engine } = await setup({
        plan,
        answer: (request) =>
          refused && request.title.startsWith("Delete the OpsCrew Managed DNS records")
            ? false
            : typesEveryName(request),
        services: { dnssrv: dns },
        // Known from the infrastructure's outputs, also on a computer that never provisioned it.
        script: { outputs: { edge_cname_target: "opscrew-shop.b-cdn.net" } },
        env: { BUNNYNET_API_KEY: fakeSecret("generic-password", "bunny-key") },
      });
      let atDestroy: string[] | undefined;
      const check = engine.beforeApply;
      engine.beforeApply = (hash, kind) => {
        check?.(hash, kind);
        atDestroy ??= dns.stored.map(({ type }) => type);
      };
      if (refused) {
        await expect(runDestroy(deps, { services })).rejects.toThrow(
          /Bunny\.net and the server are still there, and the app keeps working/,
        );
        expect(engine.applied).toEqual([]);
        expect(dns.stored).toHaveLength(1);
      } else {
        await runDestroy(deps, { services });
        expect(atDestroy).toEqual([]);
      }
    }
  });

  it("removes the name an edit of the plan left at the edge, before the edge goes (#599)", async () => {
    const base = dnssrvDeployed();
    const at = (domain: string, provider: "dnssrv" | "none"): DeployPlan => ({
      ...base,
      dns: { ...base.dns, domain, provider, proxied: true, edge: "bunny" },
      security: { ...base.security, httpAllowedFrom: "edge" },
    });
    for (const provider of ["dnssrv", "none"] as const) {
      const dns = new FakeDnssrv(["example.com"]);
      dns.add("app.example.com", "CNAME", "opscrew-shop.b-cdn.net");
      const { deps, services, engine } = await setup({
        plan: at("new.example.com", provider),
        answer: typesEveryName,
        services: { dnssrv: dns },
        env: { BUNNYNET_API_KEY: fakeSecret("generic-password", "bunny-key") },
      });
      await recordDnssrvEdge(deps.paths, at("app.example.com", "dnssrv"), {
        displayName: "Bunny.net",
        cname: "opscrew-shop.b-cdn.net",
        ipv4: [],
        ipv6: [],
        validation: [],
      });
      let atDestroy: string[] | undefined;
      const check = engine.beforeApply;
      engine.beforeApply = (hash, kind) => {
        check?.(hash, kind);
        atDestroy ??= dns.stored.map(({ fqdn }) => fqdn);
      };
      await runDestroy(deps, { services });
      expect(atDestroy).toEqual([]);
    }
  });

  it("finds that name by the edge's address in the state without this computer's record (#599)", async () => {
    const base = dnssrvDeployed();
    for (const provider of ["dnssrv", "none"] as const) {
      const dns = new FakeDnssrv(["example.com"]);
      dns.add("app.example.com", "CNAME", "opscrew-shop.b-cdn.net");
      dns.add("shop.example.com", "CNAME", "opscrew-other.b-cdn.net");
      const { deps, services, engine } = await setup({
        plan: {
          ...base,
          dns: { ...base.dns, domain: "new.example.com", provider, proxied: true, edge: "bunny" },
          security: { ...base.security, httpAllowedFrom: "edge" },
        },
        answer: typesEveryName,
        services: { dnssrv: dns },
        script: {
          outputs: {
            url: "https://app.example.com",
            edge_cname_target: "opscrew-shop.b-cdn.net",
          },
        },
        env: { BUNNYNET_API_KEY: fakeSecret("generic-password", "bunny-key") },
      });
      let atDestroy: string[] | undefined;
      const check = engine.beforeApply;
      engine.beforeApply = (hash, kind) => {
        check?.(hash, kind);
        atDestroy ??= dns.stored.map(({ fqdn }) => fqdn);
      };
      await runDestroy(deps, { services });
      expect(atDestroy).toEqual(["shop.example.com"]);
    }
  });

  it("leaves another app's name at the edge address they share, by record and by state (#599)", async () => {
    const base = dnssrvDeployed();
    const SHARED = "cl-ab12cd34.gcdn.co";
    const at = (domain: string, deployed: string): DeployPlan => ({
      ...base,
      dns: { ...base.dns, domain, www: false, proxied: true, edge: "gcore" },
      security: { ...base.security, httpAllowedFrom: "edge" },
      deployment: { ...base.deployment, url: `https://${deployed}` },
    });
    // The app moved to new.example.com elsewhere; the plan names that, or was edited back since.
    for (const domain of ["new.example.com", "app.example.com"]) {
      for (const stateUrl of ["new.example.com", "app.example.com"]) {
        const dns = new FakeDnssrv(["example.com"]);
        dns.add("new.example.com", "CNAME", SHARED);
        dns.add("app.example.com", "CNAME", SHARED);
        dns.add("www.new.example.com", "CNAME", SHARED);
        const { deps, services } = await setup({
          plan: at(domain, "new.example.com"),
          answer: typesEveryName,
          services: { dnssrv: dns },
          script: { outputs: { url: `https://${stateUrl}`, edge_cname_target: SHARED } },
          env: { GCORE_PERMANENT_API_TOKEN: fakeSecret("generic-password", "gcore-key") },
        });
        const record = { displayName: "Gcore", cname: SHARED, ipv4: [], ipv6: [], validation: [] };
        await recordDnssrvEdge(deps.paths, at("app.example.com", "app.example.com"), record);
        await runDestroy(deps, { services });
        const there = dns.stored.map(({ fqdn }) => fqdn);
        expect(there).toContain("app.example.com");
        expect(there).toContain("www.new.example.com");
        // Its own goes, whichever of the three is outdated.
        expect(there).not.toContain("new.example.com");
        expect(deps.reporter.text()).toContain("deleted nothing");
      }
    }
  });

  it("leaves the names of another app on its server, by the plan and by the record (#607)", async () => {
    const base = dnssrvDeployed();
    const at = (domain: string, deployed: string): DeployPlan => ({
      ...base,
      dns: { ...base.dns, domain, www: false },
      deployment: { ...base.deployment, url: `https://${deployed}` },
    });
    // The app moved to new.example.com elsewhere; the plan names that, or was edited back since.
    for (const domain of ["new.example.com", "app.example.com"]) {
      const dns = new FakeDnssrv(["example.com"]);
      for (const name of ["new.example.com", "www.new.example.com", "app.example.com"]) {
        dns.add(name, "A", SERVER_IPV4);
      }
      const { deps, services } = await setup({
        plan: at(domain, "new.example.com"),
        answer: typesEveryName,
        services: { dnssrv: dns },
      });
      const outdated = at("app.example.com", "app.example.com");
      await recordServedNames(deps.paths, outdated, { ipv4: SERVER_IPV4 });
      await runDestroy(deps, { services });
      expect(dns.stored.map(({ fqdn }) => fqdn).sort()).toEqual([
        "app.example.com",
        "www.new.example.com",
      ]);
      expect(deps.reporter.text()).toContain("deleted nothing");
    }
  });

  it("never says names are deleted that it left because they point elsewhere (#599)", async () => {
    const base = dnssrvDeployed();
    const dns = new FakeDnssrv(["example.com"]);
    dns.add("app.example.com", "CNAME", "another-app.b-cdn.net");
    const { deps, services, engine } = await setup({
      plan: {
        ...base,
        dns: { ...base.dns, proxied: true, edge: "bunny" },
        security: { ...base.security, httpAllowedFrom: "edge" },
      },
      answer: typesEveryName,
      services: { dnssrv: dns },
      script: { outputs: { edge_cname_target: "opscrew-shop.b-cdn.net" } },
      env: { BUNNYNET_API_KEY: fakeSecret("generic-password", "bunny-key") },
    });
    engine.beforeApply = () => {
      throw new OpsCrewError("ENGINE_FAILED", "The apply failed.");
    };
    const error = await runDestroy(deps, { services }).catch((e: unknown) => e as Error);
    expect((error as Error).message).toContain("The apply failed");
    expect((error as Error).message).not.toContain("already deleted");
    expect(dns.stored).toHaveLength(1);
  });

  it("covers the names of an earlier domain, and of DNS that moved elsewhere (#607)", async () => {
    const base = dnssrvDeployed();
    const at = (domain: string, provider: "dnssrv" | "none"): DeployPlan => ({
      ...base,
      dns: { ...base.dns, domain, provider },
      // As the last provision recorded it, before the plan was edited.
      deployment: { ...base.deployment, url: "https://app.example.com" },
    });
    for (const refused of [false, true]) {
      for (const provider of ["dnssrv", "none"] as const) {
        const dns = new FakeDnssrv(["example.com"]);
        dns.add("app.example.com", "A", SERVER_IPV4);
        const { deps, services } = await setup({
          plan: at("new.example.com", provider),
          answer: (request) =>
            refused && request.title.startsWith("Delete the OpsCrew Managed DNS records")
              ? false
              : typesEveryName(request),
          services: { dnssrv: dns },
        });
        await recordServedNames(deps.paths, at("app.example.com", "dnssrv"), {
          ipv4: SERVER_IPV4,
        });
        const { remaining } = await runDestroy(deps, { services });
        expect(dns.stored).toHaveLength(refused ? 1 : 0);
        expect(remaining.join(" ").includes("app.example.com in OpsCrew Managed DNS")).toBe(
          refused,
        );
      }
    }
  });

  it("names the record in the user's own DNS before anything is deleted (#607)", async () => {
    const base = dnssrvDeployed();
    const { deps, services } = await setup({
      plan: {
        ...base,
        dns: { ...base.dns, provider: "none" },
        deployment: { ...base.deployment, url: "https://app.example.com" },
      },
      answer: typesEveryName,
    });
    let asked = "";
    await runDestroy(deps, {
      services,
      confirm: async (preview) => {
        asked = JSON.stringify(preview);
        return true;
      },
    });
    expect(asked).toMatch(/app\.example\.com.*at your DNS provider.*before you confirm/);
  });

  it("lists the records as left when their removal is refused, and the teardown stands", async () => {
    const dns = new FakeDnssrv(["example.com"]);
    dns.add("app.example.com", "A", SERVER_IPV4);
    const { deps, services } = await setup({
      plan: dnssrvDeployed(),
      answer: (request) =>
        request.title.startsWith("Delete the OpsCrew Managed DNS records")
          ? false
          : typesEveryName(request),
      services: { dnssrv: dns },
    });
    const result = await runDestroy(deps, { services });
    expect(dns.writes).toEqual([]);
    expect(result.remaining).toContain(
      "the records OpsCrew wrote for app.example.com in OpsCrew Managed DNS: delete them in the OpsCrew dashboard",
    );
  });
});
