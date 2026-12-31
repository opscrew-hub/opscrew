import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { type FakeContainer, FakeDocker } from "@opscrew/connector-docker/testing";
import {
  PortainerCertificateError,
  type PortainerClientDeps,
  type PortainerEndpoint,
  portainerClient,
  SWARM_ADDON_MANAGED_MARKER,
  SWARM_SCALER_MANAGED_MARKER,
  SWARM_SCHEDULE_MANAGED_MARKER,
} from "@opscrew/connector-portainer";
import type { ApprovalRequest, ResourceChange } from "@opscrew/contracts";
import {
  findExecutable,
  fingerprintSha256,
  generateAgeIdentity,
  OpsCrewError,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  DEPLOY_PAUSED_VARIABLE,
  IMAGES,
  NO_VERSION_MARK,
  renderPortainerStack,
  serviceSpec,
  swarmAutoscaleDisclosure,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  type PortainerDeployTarget,
  type PortainerWeb,
  readArtifact,
  type SelfHostedServiceKind,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDns } from "../dns";
import { swarmPlan, swarmPortainer } from "../portainer/__fixtures__/swarm";
import { keepPendingRotation } from "../rotate/values-pending";
import { planAndCopyFiles } from "../secrets/__fixtures__/world";
import { knownRecipients, sopsConfigFile, writeRecord } from "../secrets/store";
import {
  type PortainerConnection,
  type PortainerConnectionInput,
  readPortainerConnection,
  recordPortainerConnection,
} from "../shared";
import {
  deleteTunnelIn,
  fakeTunnelApi,
  tunnelDeletePlanJson,
  tunnelDeletes,
} from "../shared/__fixtures__/tunnel";
import { stackFollowsReason } from "../shared/apply-command";
import { markedDocker, RESTORED, STOPPED } from "../snapshot/__fixtures__/portainer";
import { SH_AVAILABLE } from "../snapshot/__fixtures__/server";
import {
  createProject,
  createTestPhaseDeps,
  encryptedState,
  FakeEngine,
  FakeGitHub,
  type FakePortainer,
  type FakePortainerOptions,
  fakeCertificate,
  fakePortainer,
  fakeSharedCloudflare,
  MANAGED_TUNNEL,
  ownCloudflare,
  PORTAINER_HOST,
  PORTAINER_URL,
  plainState,
  portainerPlan,
  portainerPlanJson,
  projectRunner,
  ScriptedApprovalHandler,
  withStateList,
  writeArchitecture,
  writeFakeState,
} from "../testing";
import { bucketEngine, RootEngine, withBucket } from "../testing/storage";
import { followingPlans } from "./more-plans";
import { readOriginTlsValues, stackServed } from "./origin-tls";
import { pendingPlans } from "./pending-plans";
import {
  portainerContainerUrl,
  portainerValueKeyFile,
  portainerWebhookFile,
  REGISTRY_TOKEN_VAR,
  REPOSITORY_TOKEN_VAR,
  stackPlanFile,
} from "./portainer";
import { portainerInspect, portainerStacksFor } from "./portainer-flow";
import { DEPLOY_SETUP_BRANCH } from "./publish";
import { runProvision } from "./run";
import { readCloudflareRecord } from "./shared-cloudflare";
import { ROUTE_CHANGE_NOTE, switchesWebRoute } from "./stack-plan";
import { OFFSITE_KEY_VARS, STORAGE_KEY_VARS } from "./storage";
import type { ProvisionOptions, ProvisionServices } from "./types";
import { tunnelTokenPermissions } from "./zero-trust";

/** Prod's committed stack template (iac-templates' `portainerStackTemplatePath`). */
const STACK_TEMPLATE = "opscrew/runtime/compose.yaml";
const STRIPE = fakeSecret("stripe-live-key");
const PORTAINER_TOKEN = fakeSecret("generic-password", "portainer-token");
const REPO_TOKEN = fakeSecret("github-pat", "repository read token");
const GHCR_TOKEN = fakeSecret("github-token", "ghcr read token");
const TUNNEL_TOKEN = fakeSecret("generic-password", "app tunnel token");
const WEBHOOK_TUNNEL_TOKEN = fakeSecret("generic-password", "webhook tunnel token");
const ACCESS_ID = fakeSecret("generic-password", "access client id");
const ACCESS_SECRET = fakeSecret("generic-password", "access client secret");
const CERT = fakeCertificate();
const UUIDS = ["6f1c2d3e-4a5b-4c6d-8e7f-901a2b3c4d5e", "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"];

const tunnelChange = (
  module: string,
  type: string,
  name: string,
  action: ResourceChange["action"] = "create",
): ResourceChange => ({
  address: `module.${module}.${type}.${name}`,
  type,
  name,
  provider: "registry.opentofu.org/cloudflare/cloudflare",
  action,
});

const APP_TUNNEL: ResourceChange[] = [
  tunnelChange("tunnel", "cloudflare_zero_trust_tunnel_cloudflared", "this"),
  tunnelChange("tunnel", "cloudflare_dns_record", "route"),
];
const WEBHOOK_TUNNEL: ResourceChange[] = [
  tunnelChange("portainer_tunnel", "cloudflare_zero_trust_tunnel_cloudflared", "this"),
  tunnelChange("access", "cloudflare_zero_trust_access_application", "ssh"),
];

interface SetupOptions {
  plan?: DeployPlan;
  portainer?: Partial<FakePortainerOptions>;
  /** A Portainer another app's setup already uses (instead of a new one from `portainer`). */
  fake?: FakePortainer;
  answer?: (request: ApprovalRequest) => boolean;
  env?: Record<string, string | undefined>;
  connection?: Partial<PortainerConnectionInput>;
  /** Portainer's address in the engine's plan, as the connection gives it (its default URL). */
  origin?: string;
  changes?: ResourceChange[];
  /** What the public resolver answers, by host name (default: the app's domain has an A record). */
  dns?: Map<string, FakeDnsRecords>;
  /** The `storage` root's engine, for a plan with a bucket at a provider. */
  storage?: FakeEngine;
}

/** The address records a host name has in the fake public resolver. */
interface FakeDnsRecords {
  A?: string;
  AAAA?: string;
  CNAME?: string;
}

/** Documentation addresses (RFC 5737 and RFC 3849) for the user's Portainer host. */
const HOST_IPV4 = "203.0.113.10";
const HOST_IPV6 = "2001:db8::10";

const DOH_URL = "https://cloudflare-dns.com/dns-query";
const DNS_TYPES: Record<string, number> = { A: 1, AAAA: 28, CNAME: 5 };

/**
 * Cloudflare's public DNS over HTTPS (`application/dns-json`) as a fake: NXDOMAIN for a host
 * without records, else the records of the asked type (a CNAME answers every type). Each query is
 * logged in `queries` as `<name> <type>`; any other request goes to `other`. `failure` makes every
 * query fail with that HTTP status.
 */
function fakeDoh(
  records: Map<string, FakeDnsRecords>,
  queries: string[],
  other: (url: string | URL, init?: RequestInit) => Promise<Response>,
  failure?: { status?: number },
) {
  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const parsed = new URL(String(url));
    if (`${parsed.origin}${parsed.pathname}` !== DOH_URL) return other(url, init);
    const accept = new Headers(init?.headers).get("accept");
    if (accept !== "application/dns-json") throw new Error(`unexpected accept header ${accept}`);
    if ((init?.method ?? "GET") !== "GET") throw new Error("DNS lookups are read-only");
    const name = parsed.searchParams.get("name") ?? "";
    const type = parsed.searchParams.get("type") ?? "";
    queries.push(`${name} ${type}`);
    if (failure !== undefined)
      return new Response("unavailable", { status: failure.status ?? 503 });
    const held = records.get(name);
    const answer = (status: number, list?: unknown[]) =>
      new Response(JSON.stringify({ Status: status, ...(list ? { Answer: list } : {}) }), {
        headers: { "content-type": "application/dns-json" },
      });
    if (held === undefined) return answer(3);
    if (held.CNAME !== undefined) {
      return answer(0, [
        { name: `${name}.`, type: DNS_TYPES.CNAME, TTL: 300, data: `${held.CNAME}.` },
      ]);
    }
    const data = held[type as "A" | "AAAA"];
    return answer(
      0,
      data ? [{ name: `${name}.`, type: DNS_TYPES[type], TTL: 300, data }] : undefined,
    );
  };
}

/** The app's domain resolves to the user's Portainer host. */
const resolving = () =>
  new Map<string, FakeDnsRecords>([
    ["shop.example.com", { A: HOST_IPV4 }],
    ["www.shop.example.com", { A: HOST_IPV4 }],
  ]);

/** A GitHub fake that also creates the deploy branch (in the bare repository pushes go to). */
class PortainerGitHub extends FakeGitHub {
  readonly branches: { branch: string; path: string; content: string }[] = [];
  constructor(private readonly createRef: (branch: string) => Promise<void>) {
    super();
  }
  override async createOrphanBranch(input: { branch: string; path: string; content: string }) {
    this.branches.push({ branch: input.branch, path: input.path, content: input.content });
    const created = await super.createOrphanBranch(input);
    await this.createRef(input.branch);
    return created;
  }
  /** Branches pointed at a new placeholder commit (`replaceOrphanBranch`). */
  readonly replaced: { branch: string; path: string; content: string }[] = [];
  override async replaceOrphanBranch(input: { branch: string; path: string; content: string }) {
    this.replaced.push({ branch: input.branch, path: input.path, content: input.content });
    return super.replaceOrphanBranch(input);
  }
}

async function setup(options: SetupOptions = {}) {
  const plan = options.plan ?? portainerPlan();
  const project = await createProject(plan);
  await writeFile(join(project.root, "production.env"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
  const fake = options.fake ?? fakePortainer({ token: PORTAINER_TOKEN, ...options.portainer });
  const github = new PortainerGitHub(async (branch) => {
    // The deploy branch now exists where pushes go (its content does not matter here).
    const head = await project.git(project.root, "rev-parse", "HEAD");
    await project.git(project.root, "push", "-q", "origin", `${head}:refs/heads/${branch}`);
  });
  const handler = new ScriptedApprovalHandler(options.answer ?? (() => true));
  const inherited = { ...process.env };
  for (const name of [
    "PORTAINER_API_KEY",
    REPOSITORY_TOKEN_VAR,
    REGISTRY_TOKEN_VAR,
    ...Object.values(STORAGE_KEY_VARS),
  ]) {
    delete inherited[name];
  }
  const env: Record<string, string | undefined> = {
    ...inherited,
    OPSCREW_HOME: join(project.root, ".home-opscrew"),
    OPSCREW_APP_ENV_FILE: "production.env",
    PORTAINER_API_KEY: PORTAINER_TOKEN,
    [REPOSITORY_TOKEN_VAR]: REPO_TOKEN,
    [REGISTRY_TOKEN_VAR]: GHCR_TOKEN,
    ...options.env,
  };
  const deps = await createTestPhaseDeps({
    root: project.root,
    env,
    runner: projectRunner(),
    approvalHandler: handler,
  });
  const dns = options.dns ?? resolving();
  const dnsQueries: string[] = [];
  /** `fetch` answering the public resolver from `dns`, every other request with `other`. */
  const withDns = (other: (url: string | URL, init?: RequestInit) => Promise<Response>) =>
    fakeDoh(dns, dnsQueries, other);
  deps.fetch = withDns(deps.fetch);
  const target = plan.target.provider === "portainer" ? plan.target : undefined;
  await recordPortainerConnection(deps.paths, {
    url: PORTAINER_URL,
    certFingerprint: CERT.fingerprint,
    environmentId: 3,
    environmentName: "local",
    arch: "amd64",
    ...(target !== undefined ? { redeploy: target.redeploy, web: target.web } : {}),
    ...options.connection,
  });
  const engine = new FakeEngine({
    changes: options.changes ?? [],
    planJson: portainerPlanJson(plan, options.origin),
    outputs: {
      url: "https://shop.example.com",
      tunnel_id: "tunnel-app",
      tunnel_token: TUNNEL_TOKEN,
      portainer_hostname: "portainer-shop.example.com",
      portainer_tunnel_id: "tunnel-webhook",
      portainer_tunnel_token: WEBHOOK_TUNNEL_TOKEN,
      deploy_service_token_client_id: ACCESS_ID,
      deploy_service_token_client_secret: ACCESS_SECRET,
    },
  });
  let uuid = 0;
  const clients: { endpoint: PortainerEndpoint; deps: PortainerClientDeps }[] = [];
  const zone = new FakeZone();
  const services: ProvisionServices = {
    engine: async () =>
      options.storage === undefined ? engine : new RootEngine(engine, options.storage),
    github,
    cloudflare: { ...ownCloudflare(), listAccounts: async () => [{ id: "acc-1", name: "acc" }] },
    sleep: async () => undefined,
    portainer: {
      client: (endpoint, token, clientDeps) => {
        clients.push({ endpoint, deps: clientDeps });
        return portainerClient(endpoint, token, { ...clientDeps, request: fake.request });
      },
      inspectCertificate: async () => CERT,
      randomUUID: () => UUIDS[uuid++ % UUIDS.length] as string,
      wait: { now: () => 0, sleep: async () => undefined },
    },
    sharedCloudflare: fakeSharedCloudflare(zone),
  };
  const run = (extra: ProvisionOptions = {}) => runProvision(deps, { services, ...extra });
  return {
    ...project,
    deps,
    zone,
    fake,
    github,
    handler,
    engine,
    services,
    run,
    clients,
    dns,
    dnsQueries,
    withDns,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Every text a run produced or published: output, audit, pull requests, commits, files. */
async function everythingPublished(s: Setup): Promise<string> {
  const log = await s.git(s.root, "log", "-p", "--all", "--format=%B");
  return [
    s.deps.reporter.text(),
    JSON.stringify(s.deps.audit.entries),
    JSON.stringify(s.handler.requests),
    ...s.github.pulls.map((pull) => pull.body),
    log,
    await readFile(s.deps.paths.files.plan, "utf8"),
  ].join("\n");
}

function expectNoSecrets(text: string, webhookId?: string) {
  for (const secret of [
    PORTAINER_TOKEN,
    REPO_TOKEN,
    GHCR_TOKEN,
    TUNNEL_TOKEN,
    WEBHOOK_TUNNEL_TOKEN,
    ACCESS_ID,
    ACCESS_SECRET,
    STRIPE,
    ...(webhookId !== undefined ? [webhookId] : []),
  ]) {
    expect(text).not.toContain(secret);
  }
  expect(text).not.toContain(PORTAINER_HOST);
}

const kinds = (s: Setup) => s.handler.requests.map((request) => request.kind);

/** The pull request the first run opened, while it is still open (a re-run adds to it). */
const OPEN_PULL = { number: 7, url: "https://github.com/acme/shop/pull/7" };

describe.skipIf(!findExecutable("git"))("opscrew provision for the user's Portainer", () => {
  it("stops a game on a host with Docker 29.4.2 before any change, and only warns another app (#653)", async () => {
    const base = portainerPlan();
    const game = DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: { runtime: "docker" },
    });
    const stopped = await setup({ plan: game, portainer: { dockerVersion: "29.4.2" } });
    await expect(stopped.run()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Your Portainer's host runs Docker 29.4.2"),
      hint: expect.stringContaining("29.4.3 or newer yourself"),
    });
    expect(stopped.fake.mutations()).toEqual([]);
    expect(stopped.handler.requests).toEqual([]);

    const warned = await setup({ changes: APP_TUNNEL, portainer: { dockerVersion: "29.4.2" } });
    expect((await warned.run()).stackApplied).toBe(true);
    expect(warned.deps.reporter.text()).toContain("Your Portainer's host runs Docker 29.4.2");
  });

  it("tunnel and updater: Cloudflare plan, placeholder branch, stack plan by hash, record, secrets, pull request", async () => {
    const s = await setup({ changes: APP_TUNNEL });
    const result = await s.run();

    expect(kinds(s)).toEqual([
      "cloudflare-apply",
      "repo-write",
      "iac-apply",
      "git-push",
      "stack-apply",
      "github-secrets",
      "git-push",
      "pull-request",
    ]);
    // The app is served through the tunnel: its hostname is in OpsCrew's probe block only.
    expect(s.zone.opscrewRule("http_request_firewall_custom")?.expression).toContain(
      '(http.host in {"shop.example.com"})',
    );
    expect(s.zone.opscrewRule("http_config_settings")).toBeUndefined();
    expect(result.cloudflarePlanHash).toBe(s.handler.requests[0]?.planHash);
    const stackApproval = s.handler.requests.find((r) => r.kind === "stack-apply");
    expect(stackApproval?.planHash).toBe(result.stackPlanHash);
    expect(stackApproval?.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result).toMatchObject({ applied: true, stackApplied: true });
    // The client is pinned to the confirmed certificate and fingerprints values with the local key.
    expect(s.clients[0]?.endpoint).toEqual({
      url: PORTAINER_URL,
      certFingerprint: CERT.fingerprint,
    });
    expect(s.clients[0]?.deps.valueKey).toHaveLength(32);

    // The placeholder went to the deploy branch, through its own approval.
    expect(s.github.branches).toEqual([
      expect.objectContaining({ branch: "opscrew-deploy", path: "compose.yaml" }),
    ]);
    expect(s.github.branches[0]?.content).toContain("sleep");

    // Portainer: the app's registry entry, its Git stack, the updater.
    const webhookId = (await readFile(portainerWebhookFile(s.deps.paths), "utf8")).trim();
    expect(webhookId).toBe(UUIDS[0]);
    expect(s.fake.registries).toEqual([
      expect.objectContaining({ Name: "opscrew-shop", URL: "ghcr.io", Username: "opscrew-shop" }),
    ]);
    const registryBody = s.fake.bodies.find((b) => b.call === "POST /api/registries")?.body;
    expect(registryBody).toMatchObject({ Password: GHCR_TOKEN });
    const app = s.fake.stacks.find((stack) => stack.Name === "opscrew-shop");
    expect(app?.GitConfig).toMatchObject({
      URL: "https://github.com/acme/shop",
      ReferenceName: "refs/heads/opscrew-deploy",
      ConfigFilePath: "compose.yaml",
      Authentication: { Username: "x-access-token" },
    });
    expect(app?.AutoUpdate?.Webhook).toBe(webhookId);
    const env = Object.fromEntries((app?.Env ?? []).map((pair) => [pair.name, pair.value]));
    expect(Object.keys(env).sort()).toEqual([
      "DATABASE_URL",
      "OPSCREW_DB_NAME",
      "OPSCREW_DB_PASSWORD",
      "OPSCREW_DB_USER",
      "OPSCREW_TUNNEL_TOKEN",
      "SESSION_SECRET",
      "STRIPE_SECRET_KEY",
    ]);
    expect(env.STRIPE_SECRET_KEY).toBe(STRIPE);
    expect(env.OPSCREW_TUNNEL_TOKEN).toBe(TUNNEL_TOKEN);
    expect(env.OPSCREW_DB_USER).toBe("app");
    expect(env.DATABASE_URL).toBe(`postgresql://app:${env.OPSCREW_DB_PASSWORD}@db:5432/app`);
    const repositoryBody = s.fake.bodies.find((b) =>
      b.call.startsWith("POST /api/stacks/create/standalone/repository"),
    )?.body;
    expect(repositoryBody).toMatchObject({ RepositoryPassword: REPO_TOKEN });
    const updater = s.fake.stacks.find((stack) => stack.Name === "opscrew-shop-updater");
    expect(Object.fromEntries((updater?.Env ?? []).map((pair) => [pair.name, pair.value]))).toEqual(
      {
        PORTAINER_WEBHOOK_URL: `${PORTAINER_URL}/api/stacks/webhooks/${webhookId}`,
        PORTAINER_PINNED_KEY: CERT.publicKeyPin,
      },
    );

    // What OpsCrew created is recorded, so destroy removes exactly that.
    const connection = await readPortainerConnection(s.deps.paths);
    expect(connection?.created).toEqual({
      stacks: [
        { id: app?.Id, name: "opscrew-shop", role: "app" },
        { id: updater?.Id, name: "opscrew-shop-updater", role: "updater" },
      ],
      registryId: s.fake.registries[0]?.Id,
      volumes: ["opscrew-shop_db_data", "opscrew-shop_snapshots", "opscrew-shop_version"],
    });

    // The value key: 32 random bytes, created once, readable only by the user.
    const keyFile = portainerValueKeyFile(s.deps.paths);
    expect(Buffer.from((await readFile(keyFile, "utf8")).trim(), "base64")).toHaveLength(32);
    if (process.platform !== "win32") {
      expect((await stat(keyFile)).mode & 0o777).toBe(0o600);
      expect((await stat(portainerWebhookFile(s.deps.paths))).mode & 0o777).toBe(0o600);
    }

    // Only the build's values go to GitHub; the app's values live in Portainer.
    expect([...s.github.secrets.keys()]).toEqual(["OPSCREW_BUILD_ENV", "OPSCREW_BUILD_SECRETS"]);
    // The engine never sees Portainer's address in updater mode.
    expect(s.engine.initOptions?.env?.TF_VAR_portainer_origin).toBeUndefined();

    const plan = await readArtifact("plan", s.deps.paths.files.plan);
    expect(plan.deployment).toMatchObject({
      url: "https://shop.example.com",
      lastPlanHash: result.planHash,
    });
    expect(plan.approvals.map((approval) => approval.kind)).toEqual([
      "cloudflare-apply",
      "iac-apply",
      "stack-apply",
    ]);
    expect(s.github.pulls[0]?.body).toContain("runs as stacks in your Portainer");
    expect(s.deps.reporter.text()).not.toContain(ROUTE_CHANGE_NOTE);
    expect(s.deps.audit.entries).toContainEqual(
      expect.objectContaining({ kind: "provider-call", action: "stack change app-stack" }),
    );
    expect(s.deps.audit.entries).toContainEqual(
      expect.objectContaining({
        kind: "provider-call",
        action: "cloudflare change create-entrypoint http_request_firewall_custom",
        target: result.cloudflarePlanHash,
      }),
    );
    expectNoSecrets(await everythingPublished(s), webhookId);
    expectNoSecrets(
      await readFile(stackPlanFile(s.deps.paths, result.stackPlanHash as string), "utf8"),
      webhookId,
    );
  });

  it("says the merged files deploy only after resuming, while a rollback pins the environment", async () => {
    const s = await setup({ changes: APP_TUNNEL });
    const pinned = JSON.stringify({
      "shop/prod": {
        reason: "rollback",
        since: "2026-10-11T11:00:00.000Z",
        image: `sha256:${"ab".repeat(32)}`,
        commit: "c".repeat(40),
      },
    });
    s.github.variables.set(DEPLOY_PAUSED_VARIABLE, pinned);
    await s.run();
    expect(s.deps.reporter.text()).toContain(
      "The deploys of shop/prod are paused since 2026-10-11T11:00:00.000Z: `opscrew rollback` pinned it to ccccccc (sha256:abababababab). The merged files deploy only after `opscrew rollback --resume --deploy`.",
    );
    expect(s.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(pinned);
  });

  it("says why OpsCrew's agent isn't installed when the environment has its token", async () => {
    const s = await setup({ changes: APP_TUNNEL });
    const token = fakeSecret("github-token", "agent");
    s.github.secrets.set("OPSCREW_AGENT_TOKEN", token);
    s.github.variables.set("OPSCREW_AGENT_URL", "wss://app.example.com/agent");
    await s.run();
    const warnings = s.deps.reporter.lines.filter(
      (line) =>
        line.level === "warn" &&
        line.message.includes(
          "so OpsCrew installs none in your existing Portainer. The dashboard keeps reading the app's logs through GitHub Actions.",
        ),
    );
    expect(warnings).toHaveLength(1);
    const published = await everythingPublished(s);
    expect(published).not.toContain("opscrew-agent");
    expect(published).not.toContain(token);
  });

  it("builds with the plan's builder and stores the secret build values apart", async () => {
    const mapsKey = fakeSecret("google-api-key", "portainer");
    const base = portainerPlan();
    const plan: DeployPlan = {
      ...base,
      app: {
        ...base.app,
        env: [
          ...base.app.env,
          { name: "NEXT_PUBLIC_SITE", secret: false, source: "user" },
          { name: "NEXT_PUBLIC_MAPS_KEY", secret: true, source: "user" },
        ],
        build: {
          builder: "railpack",
          chosen: "user",
          reason: "You chose Railpack.",
          runtime: { language: "node", version: "24" },
          probe: "bash",
        },
      },
    };
    const s = await setup({ plan, changes: APP_TUNNEL });
    await writeFile(
      join(s.root, "production.env"),
      `STRIPE_SECRET_KEY=${STRIPE}\nNEXT_PUBLIC_SITE=https://shop.example.com\nNEXT_PUBLIC_MAPS_KEY=${mapsKey}\n`,
    );
    await s.run();

    const workflow = await readFile(join(s.root, ".github/workflows/opscrew-deploy.yml"), "utf8");
    expect(workflow).toContain("railpack prepare");
    expect(s.github.secrets.get("OPSCREW_BUILD_ENV")).toBe(
      "NEXT_PUBLIC_SITE=https://shop.example.com\n",
    );
    expect(s.github.secrets.get("OPSCREW_BUILD_SECRETS")).toBe(`NEXT_PUBLIC_MAPS_KEY=${mapsKey}\n`);
    expect(`${s.deps.reporter.text()}\n${JSON.stringify(s.deps.audit.entries)}`).not.toContain(
      mapsKey,
    );
  });

  it("the connector stack keeps a pin Dependabot updated in the committed stack template", async () => {
    const plan = portainerPlan({ redeploy: "cloudflare" });
    const s = await setup({ plan, changes: [...APP_TUNNEL, ...WEBHOOK_TUNNEL] });
    // The committed template (tunnel web mode: it runs cloudflared too), with Dependabot's newer
    // digest of cloudflared's tag.
    const template = renderPortainerStack(plan, {
      opscrewVersion: s.deps.version,
      github: { owner: "acme", repo: "shop" },
      deploySshPublicKey: "",
    });
    expect(template.content).toContain(IMAGES.cloudflared.ref);
    const newer = IMAGES.cloudflared.ref.replace(/sha256:[0-9a-f]{64}/, `sha256:${"e".repeat(64)}`);
    await mkdir(join(s.root, "opscrew/runtime"), { recursive: true });
    await writeFile(
      join(s.root, STACK_TEMPLATE),
      template.content.replace(IMAGES.cloudflared.ref, newer),
    );
    await s.git(s.root, "add", "-A");
    await s.git(s.root, "commit", "-qm", "Dependabot: cloudflared");

    await s.run();
    const connector = s.fake.stacks.find((stack) => stack.Name === "opscrew-shop-portainer-tunnel");
    expect(connector?.file).toContain(newer);
    expect(connector?.file).not.toContain(IMAGES.cloudflared.ref);
  });

  it("adds Dependabot's configuration to the pull request, watching the stack template on the default branch", async () => {
    const s = await setup({ changes: APP_TUNNEL });
    await writeArchitecture(s.deps.paths.files.architecture, "shop");
    await s.run();

    // Dependabot reads only the default branch: the deploy-setup pull request brings the stack
    // template there (the `opscrew-deploy` branch only gets the copy with each new image).
    const committed = await s.git(s.root, "show", "--name-only", "--format=", "HEAD");
    expect(committed.split("\n")).toEqual(
      expect.arrayContaining([".github/dependabot.yml", STACK_TEMPLATE]),
    );
    const writes = s.handler.requests.filter((request) => request.kind === "repo-write");
    expect(writes.map((request) => request.details).join("\n")).toContain(
      "new      .github/dependabot.yml",
    );
    const config = await readFile(join(s.root, ".github/dependabot.yml"), "utf8");
    expect(config).toContain("package-ecosystem: docker-compose");
    expect(config).toContain("/opscrew/runtime\n");
    expect(s.github.pulls[0]?.body).toContain("- `.github/dependabot.yml`: weekly");
  });

  it("shows no changes and changes nothing in Portainer when run again", async () => {
    const s = await setup({ changes: APP_TUNNEL });
    const first = await s.run();
    s.github.openPull = OPEN_PULL;
    const mutations = s.fake.mutations().length;
    s.engine.scenario.changes = [];
    s.handler.requests.length = 0;
    s.deps.reporter.lines.length = 0;
    const before = await planAndCopyFiles(s.deps);
    s.deps.clock = { now: () => new Date("2026-10-12T12:00:00.000Z") };

    const second = await s.run();
    expect(s.fake.mutations()).toHaveLength(mutations);
    expect(kinds(s)).not.toContain("stack-apply");
    expect(kinds(s)).not.toContain("iac-apply");
    expect(s.github.branches).toHaveLength(1);
    // Nothing changed on this computer or in the repository, so nothing is pushed.
    expect(await planAndCopyFiles(s.deps)).toEqual(before);
    expect(kinds(s)).not.toContain("git-push");
    expect(second).toMatchObject({ applied: false, stackApplied: false, prUrl: OPEN_PULL.url });
    expect(first.stackApplied).toBe(true);
    expect(s.deps.reporter.text()).toContain(
      "Your Portainer is already set up as planned; nothing in it changes.",
    );
  });

  it.skipIf(!SH_AVAILABLE).each([
    ["ran", "running", "2026-10-13T00:00:00Z"],
    ["didn't run", "exited", "2026-10-01T00:00:00Z"],
  ] as const)(
    "notes before the stack changes whether the app %s on data a restore left partly changed (#571)",
    async (how, state, startedAt) => {
      const s = await setup({ changes: APP_TUNNEL });
      await s.run();
      s.github.openPull = OPEN_PULL;
      s.engine.scenario.changes = [];
      s.fake.volumes.push({
        Name: "opscrew-shop_snapshots",
        Labels: { "com.docker.compose.project": "opscrew-shop" },
      });
      const id = "opscrew-shop-app".padEnd(64, "0");
      const { docker, files } = markedDocker(
        portainerPlan(),
        {
          [STOPPED]: `part db 20261011T120000Z\napp ${id} 2026-10-01T00:00:00Z\n`,
          [RESTORED]: `${NO_VERSION_MARK}\nopscrew status\npartly\n`,
        },
        { state, startedAt },
      );
      s.services.docker = () => docker;
      const seen: boolean[] = [];
      const request = s.fake.request;
      s.fake.request = async (init) => {
        if (init.method !== "GET" && init.path.startsWith("/api/stacks/")) {
          seen.push(files.has(STOPPED), files.has(RESTORED));
        }
        return request(init);
      };
      await writeFile(
        join(s.root, "production.env"),
        `STRIPE_SECRET_KEY=${fakeSecret("stripe-live-key", "another")}\n`,
      );
      expect(await s.run()).toMatchObject({ stackApplied: true });
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen)).toEqual(new Set([how !== "ran"]));
    },
  );

  it.skipIf(!SH_AVAILABLE)(
    "goes on with a warning when it can't read what an earlier restore left (#571)",
    async () => {
      const s = await setup({ changes: APP_TUNNEL });
      await s.run();
      s.github.openPull = OPEN_PULL;
      s.engine.scenario.changes = [];
      s.fake.volumes.push({
        Name: "opscrew-shop_snapshots",
        Labels: { "com.docker.compose.project": "opscrew-shop" },
      });
      const { docker } = markedDocker(portainerPlan(), {}, {});
      docker.onStart = () => ({ exitCode: 1 });
      s.services.docker = () => docker;
      await writeFile(
        join(s.root, "production.env"),
        `STRIPE_SECRET_KEY=${fakeSecret("stripe-live-key", "another")}\n`,
      );
      expect(await s.run()).toMatchObject({ stackApplied: true });
      expect(s.deps.reporter.text()).toContain(
        "OpsCrew could not check whether the app ran on data that an earlier restore left partly changed",
      );
    },
  );

  it("after the merge, a run with nothing to change publishes nothing and says how stored values reach the app", async () => {
    const s = await setup({ changes: APP_TUNNEL });
    await s.run();
    // GitHub merged the pull request and deleted its branch; this clone pulled main.
    const merged = await s.git(s.root, "rev-parse", DEPLOY_SETUP_BRANCH);
    await s.git(s.bare, "update-ref", "refs/heads/main", merged);
    await s.git(s.bare, "update-ref", "-d", `refs/heads/${DEPLOY_SETUP_BRANCH}`);
    await s.git(s.root, "checkout", "-q", "main");
    await s.git(s.root, "merge", "-q", "--ff-only", DEPLOY_SETUP_BRANCH);
    s.engine.scenario.changes = [];
    s.handler.requests.length = 0;
    const pulls = s.github.pulls.length;

    const second = await s.run();
    expect(kinds(s)).toContain("github-secrets");
    expect(kinds(s)).not.toContain("git-push");
    expect(s.github.pulls).toHaveLength(pulls);
    expect(second).not.toHaveProperty("prUrl");
    expect(await s.git(s.root, "branch", "--show-current")).toBe("main");
    expect(s.deps.reporter.text()).toContain(
      "OpsCrew stored the deploy secrets in GitHub Actions again. If you changed a value, the running app gets it on its next deploy: run opscrew-deploy.yml on main in GitHub Actions, or push a commit.",
    );
  });

  it("names an unfinished rotation, not other values, while the stack has its old ones (#580)", async () => {
    const s = await setup({ changes: APP_TUNNEL });
    await s.run();
    s.github.openPull = OPEN_PULL;
    s.engine.scenario.changes = [];
    const file = join(s.deps.paths.projectHomeDir, "generated_values.json");
    const values = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...values, dbPassword: "the-new-one" }));
    await keepPendingRotation(s.deps, {
      names: ["db"],
      services: {},
      hash: "b".repeat(64),
      step: "started",
    });
    s.handler.requests.length = 0;
    const error = await s.run().catch((e: unknown) => e as OpsCrewError);
    expect(error).toMatchObject({
      message: expect.stringMatching(
        /The rotation of db in prod is unfinished.*Nothing was changed/s,
      ),
      hint: expect.stringContaining("`opscrew rotate db`"),
    });
    expect(s.handler.requests).toEqual([]);
  });

  it("stops a stack plan whose approval waited through a rotation (113)", async () => {
    const onSwarm = () => ({
      plan: swarmPlan(),
      fake: swarmPortainer({ token: PORTAINER_TOKEN }),
    });
    for (const [where, elsewhere] of [
      [onSwarm, true],
      [onSwarm, false],
      [() => ({}), true],
    ] as const) {
      const s = await setup({ ...where(), changes: APP_TUNNEL });
      await s.run();
      s.github.openPull = OPEN_PULL;
      s.engine.scenario.changes = [];
      // Another change of the user's, so that there is a stack plan to approve.
      const stripe = fakeSecret("stripe-live-key", "another");
      await writeFile(join(s.root, "production.env"), `STRIPE_SECRET_KEY=${stripe}\n`);
      const env = () => s.fake.stacks.find((stack) => stack.Name === "opscrew-shop")?.Env ?? [];
      const password = env().find((pair) => pair.name === "OPSCREW_DB_PASSWORD");
      if (password === undefined) throw new Error("The stack has no database password.");
      const mutations = s.fake.mutations().length;
      const ask = s.handler.request.bind(s.handler);
      s.handler.request = async (request) => {
        if (request.kind === "stack-apply") {
          // Another computer's rotation shows only in the stack; this computer's is unfinished.
          if (elsewhere) password.value = fakeSecret("generic-password", "rotated");
          else {
            await keepPendingRotation(s.deps, {
              names: ["db"],
              services: {},
              hash: "b".repeat(64),
              step: "started",
            });
          }
        }
        return ask(request);
      };
      const error = await s.run().then(
        () => undefined,
        (e: unknown) => e as OpsCrewError,
      );
      expect(kinds(s).filter((kind) => kind === "stack-apply")).toHaveLength(2);
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(
          elsewhere
            ? "changed since OpsCrew read them, for example in a rotation of its credentials"
            : "The rotation of db in prod is unfinished",
        ),
        hint: expect.stringContaining(elsewhere ? "`opscrew provision`" : "`opscrew rotate db`"),
      });
      expect(s.fake.mutations()).toHaveLength(mutations);
      expect(env().find((pair) => pair.value === stripe)).toBeUndefined();
    }
  });

  it("stops when GitHub got the build's values from elsewhere since (#580)", async () => {
    const base = portainerPlan();
    const env = [...base.app.env, { name: "VITE_SITE", secret: false, source: "user" as const }];
    const s = await setup({ plan: { ...base, app: { ...base.app, env } }, changes: APP_TUNNEL });
    await writeFile(join(s.root, "production.env"), `STRIPE_SECRET_KEY=${STRIPE}\nVITE_SITE=a\n`);
    await s.run();
    s.github.openPull = OPEN_PULL;
    s.engine.scenario.changes = [];
    await s.github.setActionsSecret("acme", "shop", "OPSCREW_BUILD_ENV", "VITE_SITE=b\n");
    await writeFile(join(s.root, "production.env"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
    s.handler.requests.length = 0;
    const error = await s.run().catch((e: unknown) => e as OpsCrewError);
    expect((error as OpsCrewError).message).toMatch(/OPSCREW_BUILD_ENV.*Nothing was changed/s);
    expect(s.handler.requests).toEqual([]);
    expect(s.github.secrets.get("OPSCREW_BUILD_ENV")).toBe("VITE_SITE=b\n");
  });

  it.each(["no record", "an older one", "neither record nor connection"])(
    "stops before any change when the stack has other values than this computer (%s, #580)",
    async (kept) => {
      const s = await setup({ changes: APP_TUNNEL });
      await s.run();
      s.github.openPull = OPEN_PULL;
      s.engine.scenario.changes = [];
      const env = () =>
        s.fake.stacks
          .find((stack) => stack.Name === "opscrew-shop")
          ?.Env.map(({ name, value }) => [name, value]);
      const before = env();
      const file = join(s.deps.paths.projectHomeDir, "generated_values.json");
      if (kept === "an older one") {
        const values = JSON.parse(await readFile(file, "utf8"));
        values.env.SESSION_SECRET = "an-older-one";
        await writeFile(file, JSON.stringify(values));
      } else {
        await rm(file);
        await rm(join(s.deps.paths.projectHomeDir, "app_values.json"), { force: true });
      }
      if (kept === "neither record nor connection") {
        await rm(s.deps.paths.projectHomeDir, { recursive: true });
        await rm(s.deps.paths.stateDir, { recursive: true });
        const { target } = await readArtifact("plan", s.deps.paths.files.plan);
        if (target.provider !== "portainer") throw new Error("not Portainer's plan");
        await recordPortainerConnection(s.deps.paths, {
          url: PORTAINER_URL,
          certFingerprint: CERT.fingerprint,
          environmentId: 3,
          environmentName: "local",
          arch: "amd64",
          redeploy: target.redeploy,
          web: target.web,
        });
      }
      const mutations = s.fake.mutations().length;
      s.handler.requests.length = 0;
      for (const planOnly of [false, true]) {
        const error = await s.run({ planOnly }).catch((e: unknown) => e as OpsCrewError);
        expect(error).toBeInstanceOf(OpsCrewError);
        const { message } = error as OpsCrewError;
        expect(message).toContain("Nothing was changed");
        if (kept !== "neither record nor connection") expect(message).toContain("SESSION_SECRET");
      }
      expect(s.fake.mutations()).toHaveLength(mutations);
      expect(s.handler.requests).toEqual([]);
      expect(env()).toEqual(before);
    },
  );

  it("plans an update naming only the key of a rotated secret", async () => {
    const s = await setup({ changes: APP_TUNNEL });
    await s.run();
    s.github.openPull = OPEN_PULL;
    s.engine.scenario.changes = [];
    const rotated = fakeSecret("stripe-live-key", "rotated");
    await writeFile(join(s.root, "production.env"), `STRIPE_SECRET_KEY=${rotated}\n`);
    s.handler.requests.length = 0;

    await s.run();
    const request = s.handler.requests.find((r) => r.kind === "stack-apply");
    expect(request?.details).toContain("the value of STRIPE_SECRET_KEY");
    expect(request?.details).not.toContain(rotated);
    const app = s.fake.stacks.find((stack) => stack.Name === "opscrew-shop");
    expect(app?.Env.find((pair) => pair.name === "STRIPE_SECRET_KEY")?.value).toBe(rotated);
    expect(s.deps.reporter.text()).not.toContain(rotated);
  });

  it("--plan-only shows the stack plan and its hash and changes nothing; --approve applies that plan", async () => {
    const plan = portainerPlan({ web: { mode: "proxy", port: 8080 } });
    const s = await setup({ plan });
    const planned = await s.run({ planOnly: true });

    expect(planned.stackPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(followingPlans(planned)).toEqual([]);
    expect(planned.planHash).toBeUndefined();
    expect(s.fake.mutations()).toEqual([]);
    expect(s.github.branches).toEqual([]);
    // Like every --plan-only run, it writes the files it plans with (after their approval).
    expect(kinds(s)).toEqual(["repo-write"]);
    expect(s.engine.calls).toEqual([]);
    expect(s.deps.reporter.text()).toContain(`Stack plan hash: ${planned.stackPlanHash}`);
    expect(s.deps.reporter.text()).toContain("Applying creates the branch opscrew-deploy");
    expect((await readPortainerConnection(s.deps.paths))?.created).toEqual({
      stacks: [],
      volumes: [],
    });
  });

  it("stops when the stack plan's approval is refused, naming the hash to approve; nothing changes in Portainer", async () => {
    const s = await setup({
      plan: portainerPlan({ web: { mode: "proxy", port: 8080 } }),
      answer: (request) => request.kind !== "stack-apply",
    });
    const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.hint).toMatch(
      /^To apply it later without prompts, run: opscrew provision --approve [0-9a-f]{64}$/,
    );
    expect(s.fake.mutations()).toEqual([]);
    expect((await readPortainerConnection(s.deps.paths))?.created).toEqual({
      stacks: [],
      volumes: [],
    });
  });

  it("applies the same stack plan when a later run approves its hash", async () => {
    const s = await setup({ plan: portainerPlan({ web: { mode: "proxy", port: 8080 } }) });
    const planned = await s.run({ planOnly: true });
    const listed = planned.stackPlanHash as string;
    // A script approves the stack plan by its hash only (`--yes` never grants a stack-apply).
    const approving = new ScriptedApprovalHandler(
      (request) => request.kind !== "stack-apply" || request.planHash === listed,
    );
    const deps = await createTestPhaseDeps({
      root: s.root,
      env: s.deps.env,
      runner: projectRunner(),
      approvalHandler: approving,
    });
    const result = await runProvision(deps, { services: s.services, approveHashes: [listed] });
    expect(result.stackPlanHash).toBe(listed);
    expect(result.stackApplied).toBe(true);
    expect(s.fake.stacks.map((stack) => stack.Name).sort()).toEqual([
      "opscrew-shop",
      "opscrew-shop-updater",
    ]);
    // Behind the user's own proxy: the record to create and the port to route to.
    expect(deps.reporter.text()).toContain(
      "let your reverse proxy forward shop.example.com to port 8080 of that host",
    );
  });

  it("a limited token without a usable registry entry stops before any change with the steps", async () => {
    const s = await setup({ portainer: { admin: false } });
    const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("no ghcr.io registry entry that deployer may use");
    expect(error.hint).toContain("read:packages");
    expect(error.hint).toContain("Change visibility");
    expect(error.hint).toContain("--public-image");
    expect(kinds(s)).toEqual([]);
    expect(s.fake.mutations()).toEqual([]);
    expect(s.engine.calls).toEqual([]);
  });

  it("a limited token uses the registry entry an administrator granted, and a public image needs none", async () => {
    const granted = await setup({
      plan: portainerPlan({ web: { mode: "proxy", port: 8080 } }),
      portainer: {
        admin: false,
        registries: [
          {
            Id: 5,
            Name: "ghcr",
            URL: "ghcr.io",
            Type: 3,
            RegistryAccesses: { "3": { UserAccessPolicies: { "7": { RoleId: 0 } } } },
          },
        ],
      },
    });
    await granted.run();
    expect(granted.fake.mutations().some((call) => call.includes("/api/registries"))).toBe(false);
    expect((await readPortainerConnection(granted.deps.paths))?.created.registryId).toBeUndefined();

    const publicImage = await setup({
      plan: portainerPlan({ web: { mode: "proxy", port: 8080 } }),
      env: { [REGISTRY_TOKEN_VAR]: undefined },
    });
    await publicImage.run({ publicImage: true });
    expect(publicImage.fake.registries).toEqual([]);
  });

  it("stops before any change when a token the setup needs is not set", async () => {
    const s = await setup({ env: { [REPOSITORY_TOKEN_VAR]: undefined } });
    const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
    expect(error.code).toBe("CREDENTIALS_MISSING");
    expect(error.message).toContain(REPOSITORY_TOKEN_VAR);
    expect(error.hint).toBe(
      "Create a fine-grained token at https://github.com/settings/personal-access-tokens/new for only this repository with Contents: Read-only, set OPSCREW_REPO_READ_TOKEN to it and run the command again. OpsCrew sends it only to your Portainer (for this stack) and never saves it.",
    );
    expect(kinds(s)).toEqual([]);
    expect(s.fake.mutations()).toEqual([]);

    const registry = await setup({ env: { [REGISTRY_TOKEN_VAR]: undefined } });
    const missing = (await registry.run().catch((e: unknown) => e)) as OpsCrewError;
    expect(missing.code).toBe("CREDENTIALS_MISSING");
    expect(missing.hint).toBe(
      "Create a classic token with only the read:packages scope at https://github.com/settings/tokens/new?scopes=read:packages, set OPSCREW_GHCR_READ_TOKEN to it and run the command again (OpsCrew sends it only to your Portainer's registry entry and never saves it). If you made the image public on GitHub, run `opscrew provision --public-image` instead.",
    );
  });

  it("stops with a plain message when PORTAINER_API_KEY is not set or the certificate changed", async () => {
    const s = await setup({ env: { PORTAINER_API_KEY: undefined } });
    const missing = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
    expect(missing.code).toBe("CREDENTIALS_MISSING");
    expect(missing.message).toContain("PORTAINER_API_KEY");

    const other = fakeCertificate("another certificate");
    const changed = await setup();
    const request = changed.fake.request;
    changed.services.portainer = {
      ...changed.services.portainer,
      client: (endpoint, token, clientDeps) =>
        portainerClient(endpoint, token, {
          ...clientDeps,
          request: async (init) => {
            if (init.method === "GET") {
              throw new PortainerCertificateError(CERT.fingerprint, other.fingerprint);
            }
            return request(init);
          },
        }),
    };
    const error = (await changed.run().catch((e: unknown) => e)) as OpsCrewError;
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(CERT.fingerprint);
    expect(error.message).toContain(other.fingerprint);
    expect(changed.fake.mutations()).toEqual([]);
    expect(kinds(changed)).toEqual([]);
    expectNoSecrets(error.message);
  });

  it("records what was created before a failed apply, then shows the failure", async () => {
    const s = await setup({
      plan: portainerPlan({ web: { mode: "proxy", port: 8080 } }),
      portainer: { failures: { "POST /api/stacks/create/standalone/string": "boom" } },
    });
    const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error.message).toContain("Done before it");
    const connection = await readPortainerConnection(s.deps.paths);
    const app = s.fake.stacks.find((stack) => stack.Name === "opscrew-shop");
    expect(connection?.created.stacks).toEqual([
      { id: app?.Id, name: "opscrew-shop", role: "app" },
    ]);
    expect(connection?.created.registryId).toBe(s.fake.registries[0]?.Id);
    // The app's stack exists with this route now, so a later switch is noticed.
    expect(connection?.appliedWeb).toEqual({ mode: "proxy", port: 8080 });
    expect(s.deps.audit.entries).toContainEqual(
      expect.objectContaining({ action: "stack apply failed", decision: "refused" }),
    );
    expectNoSecrets(`${error.message} ${error.hint}`);
  });

  it("Caddy with Cloudflare redeploys: the connector stack, the webhook secrets, the DNS record to create", async () => {
    const s = await setup({
      plan: portainerPlan({ web: { mode: "caddy" }, redeploy: "cloudflare" }),
      changes: WEBHOOK_TUNNEL,
    });
    await s.run();
    const webhookId = (await readFile(portainerWebhookFile(s.deps.paths), "utf8")).trim();
    // Portainer's address reaches the engine only as the sensitive TF_VAR_portainer_origin.
    expect(s.engine.initOptions?.env?.TF_VAR_portainer_origin).toBe(PORTAINER_URL);
    const connector = s.fake.stacks.find((stack) => stack.Name === "opscrew-shop-portainer-tunnel");
    expect(connector?.Env).toEqual([{ name: "TUNNEL_TOKEN", value: WEBHOOK_TUNNEL_TOKEN }]);
    expect(s.fake.stacks.some((stack) => stack.Name === "opscrew-shop-updater")).toBe(false);
    expect(Object.fromEntries(s.github.secrets)).toEqual({
      OPSCREW_BUILD_ENV: expect.any(String),
      OPSCREW_BUILD_SECRETS: expect.any(String),
      OPSCREW_PORTAINER_WEBHOOK_URL: `https://portainer-shop.example.com/api/stacks/webhooks/${webhookId}`,
      OPSCREW_PORTAINER_ACCESS_CLIENT_ID: ACCESS_ID,
      OPSCREW_PORTAINER_ACCESS_CLIENT_SECRET: ACCESS_SECRET,
    });
    const app = s.fake.stacks.find((stack) => stack.Name === "opscrew-shop");
    expect(app?.Env.map((pair) => pair.name)).not.toContain("OPSCREW_TUNNEL_TOKEN");
    expect(s.deps.reporter.text()).toContain(
      "OpsCrew creates no DNS record for shop.example.com: create one yourself",
    );
    expectNoSecrets(await everythingPublished(s), webhookId);
  });

  it("replaces the registry token only when asked, bound to the new token", async () => {
    const s = await setup({ plan: portainerPlan({ web: { mode: "proxy", port: 8080 } }) });
    await s.run();
    s.github.openPull = OPEN_PULL;
    const rotated = fakeSecret("github-token", "rotated ghcr token");
    s.deps.env[REGISTRY_TOKEN_VAR] = rotated;
    s.handler.requests.length = 0;

    const unchanged = await s.run();
    expect(unchanged.stackApplied).toBe(false);

    await s.run({ replaceTokens: { registry: true } });
    const update = s.fake.bodies.filter((b) => /^PUT \/api\/registries\/\d+$/.test(b.call));
    expect(update).toHaveLength(1);
    expect(update[0]?.body).toMatchObject({ Password: rotated, Name: "opscrew-shop" });
    const request = s.handler.requests.filter((r) => r.kind === "stack-apply").at(-1);
    expect(request?.details).not.toContain(rotated);
  });

  it("switching to the updater removes the Cloudflare connector stack before its tunnel is deleted", async () => {
    const s = await setup({
      plan: portainerPlan({ web: { mode: "caddy" }, redeploy: "cloudflare" }),
      changes: WEBHOOK_TUNNEL,
      env: { CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token") },
    });
    await s.run();
    // A real apply leaves the infrastructure state (the fake engine keeps it in memory).
    await writeFakeState(s.deps.paths);
    s.github.openPull = OPEN_PULL;
    expect(s.fake.stacks.map((stack) => stack.Name)).toContain("opscrew-shop-portainer-tunnel");

    const events: string[] = [];
    const current = await readArtifact("plan", s.deps.paths.files.plan);
    if (current.target.provider !== "portainer") throw new Error("expected a Portainer plan");
    await writeArtifact("plan", s.deps.paths.files.plan, {
      ...current,
      target: { ...current.target, redeploy: "updater" },
    });
    s.engine.scenario.changes = [];
    deleteTunnelIn(s.engine, events, () => true);
    const connectorRunning = () =>
      s.fake.stacks.some((stack) => stack.Name === "opscrew-shop-portainer-tunnel");
    s.deps.fetch = s.withDns(fakeTunnelApi({ events, connectorRunning }).fetch);
    const answered: string[] = [];
    s.handler.requests.length = 0;
    const handler = s.handler as unknown as { request: (r: ApprovalRequest) => Promise<unknown> };
    const request = handler.request.bind(s.handler);
    handler.request = async (r) => {
      answered.push(r.kind);
      if (r.kind === "stack-apply") events.push("stack-apply");
      return request(r);
    };

    await s.run();
    // The infrastructure plan is approved first, then the stack change goes first, then the apply.
    expect(answered.slice(0, 3)).toEqual(["repo-write", "iac-apply", "stack-apply"]);
    expect(events.indexOf("stack-apply")).toBeLessThan(events.indexOf("iac-apply"));
    expect(s.fake.stacks.map((stack) => stack.Name).sort()).toEqual([
      "opscrew-shop",
      "opscrew-shop-updater",
    ]);
    const created = (await readPortainerConnection(s.deps.paths))?.created;
    expect(created?.stacks.map((stack) => stack.role)).toEqual(["app", "updater"]);
    expect(answered.filter((kind) => kind === "stack-apply")).toHaveLength(1);
    // The removal was a `plan -destroy` of the committed configuration, approved with the app's
    // name; its files then left the repository (in the deploy pull request's commit).
    const removal = s.handler.requests.find((r) => r.kind === "iac-apply");
    expect(removal?.title).toContain(
      "Remove what an earlier setup of this app created in Cloudflare",
    );
    expect(removal?.confirmPhrase).toBe("shop");
    expect(s.engine.applied.at(-1)?.approval.allowDestroy).toBe(true);
    expect(answered).toContain("repo-write");
    await expect(stat(join(s.root, "opscrew/infra/prod/main.tf"))).rejects.toThrow();
    expect(s.deps.reporter.text()).toContain(ROUTE_CHANGE_NOTE);
    const tracked = await s.git(s.root, "ls-files", "--", "opscrew/infra");
    expect(tracked).toBe("");
    expect(tunnelDeletePlanJson(tunnelDeletes()).resource_changes).toHaveLength(4);
  });

  it("a refused stack change that goes first says nothing in Portainer or Cloudflare changed", async () => {
    const s = await setup({
      plan: portainerPlan({ web: { mode: "caddy" }, redeploy: "cloudflare" }),
      changes: WEBHOOK_TUNNEL,
      env: { CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token") },
    });
    await s.run();
    await writeFakeState(s.deps.paths);
    s.github.openPull = OPEN_PULL;
    const current = await readArtifact("plan", s.deps.paths.files.plan);
    if (current.target.provider !== "portainer") throw new Error("expected a Portainer plan");
    await writeArtifact("plan", s.deps.paths.files.plan, {
      ...current,
      target: { ...current.target, redeploy: "updater" },
    });
    s.engine.scenario.changes = [];
    const events: string[] = [];
    deleteTunnelIn(s.engine, events, () => true);
    s.deps.fetch = s.withDns(fakeTunnelApi({ events, connectorRunning: () => true }).fetch);
    const handler = s.handler as unknown as { request: (r: ApprovalRequest) => Promise<unknown> };
    const request = handler.request.bind(s.handler);
    handler.request = async (r) =>
      r.kind === "stack-apply"
        ? { approved: false, approver: "test-user", decidedAt: "2026-10-11T12:00:00.000Z" }
        : request(r);
    const applies = s.engine.applied.length;

    const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.message).toBe(
      "The stack plan was not approved. Nothing in your Portainer was changed and nothing in Cloudflare was deleted.",
    );
    expect(error.hint).toMatch(
      /^Run `opscrew provision --approve [0-9a-f]{64} --approve [0-9a-f]{64}` when you are ready, typing shop to confirm: the change in your Portainer goes first/,
    );
    expect(s.engine.applied).toHaveLength(applies);
    expect(s.fake.stacks.map((stack) => stack.Name)).toContain("opscrew-shop-portainer-tunnel");
  });

  it("replaces the repository token only when asked, sending the new one with a Git update", async () => {
    const s = await setup({ plan: portainerPlan({ web: { mode: "proxy", port: 8080 } }) });
    await s.run();
    s.github.openPull = OPEN_PULL;
    const rotated = fakeSecret("github-pat", "rotated repository token");
    s.deps.env[REPOSITORY_TOKEN_VAR] = rotated;

    await s.run({ replaceTokens: { repository: true } });
    const updates = s.fake.bodies.filter((b) => /^POST \/api\/stacks\/\d+\/git\?/.test(b.call));
    expect(updates).toHaveLength(1);
    expect(updates[0]?.body).toMatchObject({ RepositoryPassword: rotated });
    expect(s.deps.reporter.text()).toContain("the repository token (replaced)");
    expect(s.deps.reporter.text()).not.toContain(rotated);
  });

  it("refuses to replace a token there is none of, before anything changes", async () => {
    const s = await setup({ plan: portainerPlan({ web: { mode: "proxy", port: 8080 } }) });
    const error = (await s
      .run({ publicImage: true, replaceTokens: { registry: true } })
      .catch((e: unknown) => e)) as OpsCrewError;
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toContain("no registry token to replace");
    expect(s.fake.mutations()).toEqual([]);
    expect(kinds(s)).toEqual([]);
  });

  it("a public repository needs no repository token", async () => {
    const s = await setup({
      plan: portainerPlan({ web: { mode: "proxy", port: 8080 } }),
      env: { [REPOSITORY_TOKEN_VAR]: undefined },
    });
    s.github.getRepo = async () => ({ defaultBranch: "main", private: false, canPush: true });
    await s.run();
    const app = s.fake.stacks.find((stack) => stack.Name === "opscrew-shop");
    expect(app?.GitConfig?.Authentication).toBeUndefined();
    const body = s.fake.bodies.find((b) =>
      b.call.startsWith("POST /api/stacks/create/standalone/repository"),
    )?.body;
    expect(body).toMatchObject({ RepositoryAuthentication: false });
  });

  it("--plan-only in tunnel mode: the Cloudflare plan's hash now, the stack plan after its apply", async () => {
    const s = await setup({ changes: APP_TUNNEL });
    const planned = await s.run({ planOnly: true });
    expect(planned.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(planned.stackPlanHash).toBeUndefined();
    expect(followingPlans(planned)).toEqual([
      { plan: "the stack plan for your Portainer", certain: true },
    ]);
    expect(s.engine.calls).not.toContain("apply");
    expect(s.fake.mutations()).toEqual([]);
    expect(s.deps.reporter.text()).toContain(
      "The stack plan for your Portainer follows once this infrastructure plan is applied",
    );

    // The script approves the Cloudflare plan; the stack plan is then shown and needs its own hash.
    const refusing = await createTestPhaseDeps({
      root: s.root,
      env: s.deps.env,
      runner: projectRunner(),
      approvalHandler: new ScriptedApprovalHandler((request) => request.kind !== "stack-apply"),
    });
    const error = (await runProvision(refusing, {
      services: s.services,
      approveHashes: [planned.planHash as string],
    }).catch((e: unknown) => e)) as OpsCrewError;
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(s.engine.applied).toHaveLength(1);
    expect(s.fake.mutations()).toEqual([]);
    expect(error.hint).toMatch(/--approve [0-9a-f]{64}$/);
  });
});

/** `plan` with a service of `kind` at the catalog's defaults besides its own. */
function withService(plan: DeployPlan, kind: SelfHostedServiceKind, fields = {}): DeployPlan {
  const spec = serviceSpec(kind);
  return DeployPlanSchema.parse({
    ...plan,
    services: [
      ...plan.services,
      {
        kind,
        version: spec.defaultVersion,
        memoryMb: spec.memory.defaultMb,
        options: {},
        reason: "The app uses it.",
        licence: spec.licence.id,
        ...fields,
      },
    ],
  });
}

const BUCKET_KEY = {
  accessKeyId: fakeSecret("aws-access-key-id", "bucket"),
  secretAccessKey: fakeSecret("aws-secret-access-key", "bucket"),
};
const BUCKET_KEY_ENV = {
  [STORAGE_KEY_VARS.accessKeyId]: BUCKET_KEY.accessKeyId,
  [STORAGE_KEY_VARS.secretAccessKey]: BUCKET_KEY.secretAccessKey,
};

describe.skipIf(!findExecutable("git"))("the components in the user's Portainer", () => {
  const proxied = () => portainerPlan({ web: { mode: "proxy", port: 8080 } });
  const env = (s: Setup) =>
    Object.fromEntries(
      (s.fake.stacks.find((stack) => stack.Name === "opscrew-shop")?.Env ?? []).map((pair) => [
        pair.name,
        pair.value,
      ]),
    );

  it("fills each service's secrets into the stack's variables and keeps them out of everything shown", async () => {
    const plan = withService(withService(proxied(), "mysql"), "mongodb", {
      options: { replicaSet: true },
    });
    const s = await setup({ plan });
    await s.run();
    const values = env(s);
    for (const name of [
      "OPSCREW_SVC_MYSQL_PASSWORD",
      "OPSCREW_SVC_MYSQL_ROOT_PASSWORD",
      "OPSCREW_SVC_MONGODB_PASSWORD",
    ]) {
      expect(values[name], name).toMatch(/^[0-9a-f]{64}$/);
    }
    // The values provision keeps between runs.
    const generated = JSON.parse(
      await readFile(join(s.deps.paths.projectHomeDir, "generated_values.json"), "utf8"),
    );
    expect(generated.services.mysql.password).toBe(values.OPSCREW_SVC_MYSQL_PASSWORD);
    expect(generated.services.mongodb.password).toBe(values.OPSCREW_SVC_MONGODB_PASSWORD);
    expect(values.OPSCREW_DB_PASSWORD).toBe(generated.dbPassword);
    const published = await everythingPublished(s);
    for (const name of ["OPSCREW_SVC_MYSQL_PASSWORD", "OPSCREW_SVC_MONGODB_PASSWORD"]) {
      expect(published).not.toContain(values[name]);
    }
    // The stack's template holds the replica set's one-shot setup, never a value.
    const template = await readFile(join(s.root, STACK_TEMPLATE), "utf8");
    expect(template).toContain("mongodb-init:");
    expect(template).not.toContain(values.OPSCREW_SVC_MONGODB_PASSWORD);
  });

  it("stops before any change for a service that needs a setting of the Docker host", async () => {
    const plan = withService(proxied(), "opensearch", { name: "search" });
    const s = await setup({ plan });
    await expect(s.run()).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining(
        "OpenSearch needs the Docker host's kernel setting vm.max_map_count = 262144",
      ),
      hint: expect.stringContaining("sysctl -w vm.max_map_count=262144"),
    });
    expect(s.handler.requests).toEqual([]);
    expect(s.fake.mutations()).toEqual([]);
    expect(s.engine.calls).toEqual([]);
    await expect(readFile(join(s.root, STACK_TEMPLATE), "utf8")).rejects.toThrow();
  });

  it("stops before any change when the inspected Portainer host is arm64 and PostgreSQL requests PostGIS (045)", async () => {
    const withPgExt = (arch: "amd64" | "arm64", extensions: readonly ("postgis" | "vector")[]) => {
      const base = portainerPlan({ arch });
      return DeployPlanSchema.parse({
        ...base,
        services: base.services.map((service) =>
          service.kind === "postgres"
            ? { ...service, options: { extensions: [...extensions] } }
            : service,
        ),
      });
    };

    const armPlan = withPgExt("arm64", ["postgis"]);
    const s = await setup({
      plan: armPlan,
      portainer: { architecture: "aarch64" },
      connection: { arch: "arm64" },
    });
    const armClient = portainerClient(
      { url: PORTAINER_URL, certFingerprint: CERT.fingerprint },
      PORTAINER_TOKEN,
      { request: s.fake.request },
    );
    await expect(
      portainerInspect(s.deps, armClient, { plan: armPlan, phase: "provision" })(),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(/postgis\/postgis.*Portainer host is arm64/i),
    });
    expect(s.fake.mutations()).toEqual([]);

    // Full runProvision also stops before any approval, Portainer mutation, or Terraform call.
    await expect(s.run()).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(/postgis\/postgis.*Portainer host is arm64/i),
    });
    expect(s.handler.requests).toEqual([]);
    expect(s.fake.mutations()).toEqual([]);
    expect(s.engine.calls).toEqual([]);
    await expect(readFile(join(s.root, STACK_TEMPLATE), "utf8")).rejects.toThrow();

    // amd64 with PostGIS and arm64 with vector both pass portainerInspect.
    for (const [arch, dockerArch, extensions] of [
      ["amd64", "x86_64", ["postgis"]],
      ["arm64", "aarch64", ["vector"]],
    ] as const) {
      const okPlan = withPgExt(arch, extensions);
      const ok = await setup({
        plan: okPlan,
        portainer: { architecture: dockerArch },
        connection: { arch },
      });
      const okClient = portainerClient(
        { url: PORTAINER_URL, certFingerprint: CERT.fingerprint },
        PORTAINER_TOKEN,
        { request: ok.fake.request },
      );
      const facts = await portainerInspect(ok.deps, okClient, {
        plan: okPlan,
        phase: "provision",
      })();
      expect(facts.environment?.arch).toBe(arch);
    }
  });

  it("creates an R2 bucket through its own approved plan, then gives the app its key in the stack", async () => {
    const storage = bucketEngine("r2");
    const s = await setup({ plan: withBucket(proxied(), "r2"), storage, env: BUCKET_KEY_ENV });
    const result = await s.run();
    const applies = s.handler.requests.filter((r) => r.kind === "iac-apply");
    expect(applies.map((r) => r.title)).toEqual([
      "Apply the plan of the app's bucket shop-uploads on Cloudflare R2",
    ]);
    expect(result.storagePlanHash).toBe(applies[0]?.planHash);
    expect(storage.applied).toHaveLength(1);
    // The bucket comes before the stack, which sends the app its key and R2's endpoint.
    expect(kinds(s).indexOf("iac-apply")).toBeLessThan(kinds(s).indexOf("stack-apply"));
    const values = env(s);
    expect(values.AWS_ACCESS_KEY_ID).toBe(BUCKET_KEY.accessKeyId);
    expect(values.AWS_SECRET_ACCESS_KEY).toBe(BUCKET_KEY.secretAccessKey);
    expect(values.AWS_ENDPOINT_URL_S3).toMatch(/^https:\/\/[0-9a-f]+\.r2\.cloudflarestorage\.com$/);
    // The bucket's root is committed with the deployment files.
    await expect(
      readFile(join(s.root, "opscrew/infra/storage/main.tf"), "utf8"),
    ).resolves.toContain("cloudflare_r2_bucket");
    expect(await everythingPublished(s)).not.toContain(BUCKET_KEY.secretAccessKey);
  });

  it("with R2 and nobody to give the key, stops after the bucket and before the stack", async () => {
    const storage = bucketEngine("r2");
    const s = await setup({ plan: withBucket(proxied(), "r2"), storage });
    await expect(s.run()).rejects.toMatchObject({
      code: "CREDENTIALS_MISSING",
      message: expect.stringContaining(
        "The bucket shop-uploads exists; nothing in your Portainer was changed.",
      ),
    });
    expect(storage.applied).toHaveLength(1);
    expect(s.fake.mutations()).toEqual([]);
  });

  it("--plan-only shows the bucket's plan hash, and the stack plan once the bucket exists", async () => {
    const storage = bucketEngine("r2");
    const s = await setup({ plan: withBucket(proxied(), "r2"), storage, env: BUCKET_KEY_ENV });
    const planned = await s.run({ planOnly: true });
    expect(planned.storagePlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(planned.stackPlanHash).toBeUndefined();
    expect(followingPlans(planned)).toEqual([
      { plan: "the stack plan for your Portainer", certain: true },
    ]);
    expect(storage.applied).toEqual([]);
    expect(s.fake.mutations()).toEqual([]);
    expect(s.deps.reporter.text()).toContain(
      "The stack plan for your Portainer follows once the app's bucket exists",
    );
  });
});

const OFFSITE_KEY = {
  accessKeyId: fakeSecret("aws-access-key-id", "offsite"),
  secretAccessKey: fakeSecret("aws-secret-access-key", "offsite"),
};
const OFFSITE_KEY_ENV = {
  [OFFSITE_KEY_VARS.accessKeyId]: OFFSITE_KEY.accessKeyId,
  [OFFSITE_KEY_VARS.secretAccessKey]: OFFSITE_KEY.secretAccessKey,
};

describe.skipIf(!findExecutable("git"))("the off-server copy in the user's Portainer", () => {
  const offsite = () =>
    DeployPlanSchema.parse({
      ...portainerPlan({ web: { mode: "proxy", port: 8080 } }),
      snapshots: { offsite: { provider: "hetzner", bucket: "shop-backups", region: "fsn1" } },
    });
  const env = (s: Setup) =>
    Object.fromEntries(
      (s.fake.stacks.find((stack) => stack.Name === "opscrew-shop")?.Env ?? []).map((pair) => [
        pair.name,
        pair.value,
      ]),
    );
  /** The recovery copy's `.sops.yaml` of an earlier provision, naming `recipient` first. */
  const sopsYaml = async (s: Setup, recipient: string) => {
    const file = sopsConfigFile([recipient]);
    await mkdir(join(s.root, "opscrew"), { recursive: true });
    await writeFile(join(s.root, file.path), file.content);
    await writeRecord(s.deps.paths, { recipients: [recipient] });
  };

  it("fills the offsite service's variables: the bucket's endpoint, region and key, and the recovery copy's recipient", async () => {
    const s = await setup({ plan: offsite(), env: OFFSITE_KEY_ENV });
    const { recipient } = generateAgeIdentity();
    await sopsYaml(s, recipient);
    await s.run();
    expect(env(s)).toMatchObject({
      OPSCREW_OFFSITE_ENDPOINT: "https://fsn1.your-objectstorage.com",
      OPSCREW_OFFSITE_ACCESS_KEY_ID: OFFSITE_KEY.accessKeyId,
      OPSCREW_OFFSITE_SECRET_ACCESS_KEY: OFFSITE_KEY.secretAccessKey,
      OPSCREW_OFFSITE_RECIPIENT: recipient,
    });
    const published = await everythingPublished(s);
    expect(published).not.toContain(OFFSITE_KEY.secretAccessKey);
    expect(published).not.toContain(OFFSITE_KEY.accessKeyId);
  });

  it("in --plan-only before the recovery copy's key exists, plans the stack in a later run", async () => {
    const s = await setup({ plan: offsite(), env: OFFSITE_KEY_ENV });
    const result = await s.run({ planOnly: true });
    expect(result.stackPlanHash).toBeUndefined();
    expect(result.stackFollowsRecoveryKey).toBe(true);
    expect(stackFollowsReason(result, false)).toBe(
      "these plans are applied, which first makes the recovery copy's age key the off-server copies are encrypted to",
    );
    expect(s.deps.reporter.text()).toContain(
      "The stack plan for your Portainer follows once the recovery copy's age key exists",
    );
    expect(result.later?.map(({ why }) => why).join("\n")).toContain(
      "The stack plan for your Portainer follows once the recovery copy's age key exists",
    );
    expect(s.fake.mutations()).toEqual([]);
  });

  it("in a rotation before the recovery copy's key exists, stops and makes no key or copy", async () => {
    const s = await setup({
      plan: portainerPlan({ web: { mode: "proxy", port: 8080 } }),
      env: OFFSITE_KEY_ENV,
    });
    await s.run();
    const said = s.deps.reporter.text().length;
    const rotation = await portainerStacksFor(s.deps, offsite(), s.services, {
      phase: "provision",
      command: "opscrew rotate db",
    });
    const error = await rotation.stacks.plan(rotation.outputs).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((error as OpsCrewError).message).toContain(
      "encrypted to the age key of its recovery copy, and there is none yet",
    );
    expect((error as OpsCrewError).hint).toContain("opscrew rotate db");
    expect(await knownRecipients(s.deps.paths)).toBeUndefined();
    expect(s.deps.reporter.text().slice(said)).not.toContain("recovery copy");
    await expect(stat(join(s.root, "opscrew/.sops.yaml"))).rejects.toThrow();
  });

  it("sets none of those variables, and asks for no key, without the off-server copy", async () => {
    const s = await setup({ plan: portainerPlan({ web: { mode: "proxy", port: 8080 } }) });
    const result = await s.run();
    expect(Object.keys(env(s)).filter((name) => name.startsWith("OPSCREW_OFFSITE_"))).toEqual([]);
    expect(result.backupsPlanHash).toBeUndefined();
    expect(result.stackFollowsRecoveryKey).toBeUndefined();
    await expect(readFile(join(s.root, "opscrew/infra/backups/main.tf"), "utf8")).rejects.toThrow();
  });

  /** The Portainer host's Docker, its rclone one-offs ending as `run` says, each kept as it started. */
  const hostDocker = (s: Setup, run: () => { exitCode: number; stderr?: string }) => {
    const docker = Object.assign(new FakeDocker(), { ran: [] as FakeContainer[] });
    docker.onStart = (container) => {
      docker.ran.push(container);
      return run();
    };
    s.services.docker = () => docker;
    return docker;
  };
  const ownStorage = (offsite: object) =>
    DeployPlanSchema.parse({
      ...portainerPlan({ web: { mode: "proxy", port: 8080 } }),
      snapshots: { offsite },
    });

  it("fills the user's own bucket's variables once a one-off in the Portainer host wrote and deleted a test file there, with no bucket to plan", async () => {
    const endpoint = "https://s3.eu-central-1.wasabisys.com";
    const s = await setup({
      plan: ownStorage({ provider: "s3", endpoint, bucket: "shop-own-backups" }),
      env: OFFSITE_KEY_ENV,
    });
    const docker = hostDocker(s, () => ({ exitCode: 0 }));
    const { recipient } = generateAgeIdentity();
    await sopsYaml(s, recipient);
    const result = await s.run();
    expect(docker.ran.map((container) => container.cmd)).toEqual([
      ["touch", "offsite:shop-own-backups/shop-prod/backups/.opscrew-write-check"],
      ["deletefile", "offsite:shop-own-backups/shop-prod/backups/.opscrew-write-check"],
    ]);
    expect(env(s)).toMatchObject({
      OPSCREW_OFFSITE_ENDPOINT: endpoint,
      OPSCREW_OFFSITE_ACCESS_KEY_ID: OFFSITE_KEY.accessKeyId,
      OPSCREW_OFFSITE_SECRET_ACCESS_KEY: OFFSITE_KEY.secretAccessKey,
      OPSCREW_OFFSITE_RECIPIENT: recipient,
    });
    expect(env(s)).not.toHaveProperty("OPSCREW_OFFSITE_SSH_KEY");
    expect(result.backupsPlanHash).toBeUndefined();
    await expect(readFile(join(s.root, "opscrew/infra/backups/main.tf"), "utf8")).rejects.toThrow();
    expect(await everythingPublished(s)).not.toContain(OFFSITE_KEY.secretAccessKey);
  });

  it("changes no stack when the Portainer host can't write to the SFTP machine, naming what to fix", async () => {
    const keyFile = join(await mkdtemp(join(tmpdir(), "opscrew-sftp-key-")), "id");
    await writeFile(keyFile, `${fakeSecret("private-key-pem", "portainer-sftp")}\n`);
    const s = await setup({
      plan: ownStorage({
        provider: "sftp",
        host: "backup.example.com",
        user: "shop-backups",
        path: "/backups",
        hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
      }),
      env: { OPSCREW_OFFSITE_SFTP_KEY: keyFile },
    });
    hostDocker(s, () => ({
      exitCode: 1,
      stderr:
        '2026/11/14 03:28:55 NOTICE: Failed to touch: failed to touch (create): Put mkParentDir failed: mkdir "/backups/shop-prod" failed: permission denied',
    }));
    await sopsYaml(s, generateAgeIdentity().recipient);
    await expect(s.run()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        "Your Portainer could not write a test file in the folder /backups/shop-prod/backups on backup.example.com",
      ),
      hint: expect.stringContaining("give it write permission on /backups"),
    });
    expect(s.fake.stacks.find((stack) => stack.Name === "opscrew-shop")).toBeUndefined();
  });
});

describe.skipIf(!findExecutable("git"))(
  "scheduled dump drills in the user's Portainer (029)",
  () => {
    /** `shop` in Portainer behind the user's proxy, with snapshots and drills on `every`. */
    const drilled = (every?: "weekly" | "daily") =>
      DeployPlanSchema.parse({
        ...portainerPlan({ web: { mode: "proxy", port: 8080 } }),
        snapshots: {
          schedule: {},
          ...(every === undefined ? {} : { drills: { schedule: every } }),
        },
      });
    const stackRequests = (s: Setup) => s.handler.requests.filter((r) => r.kind === "stack-apply");
    /** `plan`'s stack template, committed on the default branch as a merged pull request leaves it. */
    const commitTemplate = async (s: Setup, plan: DeployPlan) => {
      const template = renderPortainerStack(plan, {
        opscrewVersion: s.deps.version,
        github: { owner: "acme", repo: "shop" },
        deploySshPublicKey: "",
      });
      await mkdir(join(s.root, "opscrew/runtime"), { recursive: true });
      await writeFile(join(s.root, STACK_TEMPLATE), template.content);
      await s.git(s.root, "add", "-A");
      await s.git(s.root, "commit", "-qm", "the stack template");
    };

    it("approves the stack plan that brings them like a removal, with <app>-drill typed", async () => {
      const s = await setup({ plan: drilled("weekly") });
      await s.run();
      const [request] = stackRequests(s);
      expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-drill" });
      expect(request?.title).toContain("with scheduled restore drills");
      expect(request?.details).toContain("drill-db, weekly, on Thursdays from 03:00 UTC");
      expect(request?.details).toContain("clears its scratch volume (db_drill)");
      expect(request?.details).toContain("Typing shop-drill approves them.");
    });

    it("asks as before once the committed template has the same drills, and without drills", async () => {
      const same = await setup({ plan: drilled("weekly") });
      await commitTemplate(same, drilled("weekly"));
      await same.run();
      expect(stackRequests(same)[0]).not.toHaveProperty("confirmPhrase");
      expect(stackRequests(same)[0]).not.toHaveProperty("allowDestroy");
      const none = await setup({ plan: drilled() });
      await none.run();
      expect(stackRequests(none)[0]).not.toHaveProperty("confirmPhrase");
    });

    it("asks again when the schedule changes, even when nothing else in Portainer changes", async () => {
      const s = await setup({ plan: drilled("weekly") });
      await commitTemplate(s, drilled("weekly"));
      await s.run();
      s.github.openPull = OPEN_PULL;
      s.handler.requests.length = 0;
      const daily = drilled("daily");
      await writeArtifact("plan", s.deps.paths.files.plan, daily);
      // The report names it as well, with what is typed.
      const planned = await s.run({ planOnly: true });
      const hints = { host: "", stack: "", local: "" };
      expect(await pendingPlans(s.deps.paths, daily, planned, hints)).toEqual([
        expect.objectContaining({ hash: planned.stackPlanHash, confirm: ["shop-drill"] }),
      ]);
      await s.run();
      const requests = stackRequests(s);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-drill" });
      expect(requests[0]?.title).toMatch(/^Apply the stack plan to your Portainer \(0 changes\)/);
      expect(requests[0]?.details).toContain("drill-db, daily, from 03:00 UTC");
    });

    it("names --confirm <app>-drill beside the hash, in --plan-only and when refused", async () => {
      const planned = await setup({ plan: drilled("weekly") });
      const { stackPlanHash = "", typedNames } = await planned.run({ planOnly: true });
      expect(typedNames).toEqual({ [stackPlanHash]: { phrase: "shop-drill", deletes: false } });
      expect(planned.deps.reporter.text()).toContain(
        `a script approves it with --approve ${stackPlanHash} --confirm shop-drill.`,
      );
      const refused = await setup({
        plan: drilled("weekly"),
        answer: (request) => request.kind !== "stack-apply",
      });
      const error = (await refused.run().catch((e: unknown) => e)) as OpsCrewError;
      expect(error.code).toBe("APPROVAL_REFUSED");
      expect(error.hint).toMatch(/--approve [0-9a-f]{64} --confirm shop-drill$/);
      expect(refused.fake.mutations()).toEqual([]);
    });

    const SCRATCH = "opscrew-shop_db_drill";
    const recorded = async (s: Setup) =>
      (await readPortainerConnection(s.deps.paths))?.created.volumes ?? [];
    const scratchRemovals = (s: Setup) =>
      s.fake.calls.filter((call) => call.startsWith("DELETE /api/endpoints/3/docker/volumes/"));
    /**
     * `shop` set up with weekly drills, its scratch volume on the host, then the schedule turned off
     * in the plan; the host's Docker runs the loop `drill-db` on the scratch volume while `loop`.
     */
    const turnedOff = async (loop: boolean) => {
      const s = await setup({ plan: drilled("weekly") });
      await s.run();
      s.fake.volumes.push({
        Name: SCRATCH,
        Labels: { "com.docker.compose.project": "opscrew-shop" },
      });
      const docker = new FakeDocker();
      if (loop) {
        docker.containers.set("loop", {
          id: "loop",
          image: "postgres",
          cmd: [],
          env: [],
          labels: {
            "com.docker.compose.project": "opscrew-shop",
            "com.docker.compose.service": "drill-db",
          },
          binds: [],
          mounts: [{ type: "volume", source: SCRATCH, target: "/var/lib/postgresql/data" }],
          state: "running",
          exitCode: 0,
          stdout: "",
          stderr: "",
        });
      }
      s.services.docker = () => docker;
      await writeArtifact("plan", s.deps.paths.files.plan, drilled());
      s.github.openPull = OPEN_PULL;
      s.handler.requests.length = 0;
      s.deps.reporter.lines.length = 0;
      return { s, docker };
    };

    it("records the scratch volume of drills whose stack plan changes nothing else", async () => {
      const s = await setup({ plan: drilled() });
      await s.run();
      expect(await recorded(s)).not.toContain(SCRATCH);
      s.github.openPull = OPEN_PULL;
      await writeArtifact("plan", s.deps.paths.files.plan, drilled("weekly"));
      await s.run();
      expect(stackRequests(s).at(-1)?.title).toMatch(/\(0 changes\), with scheduled restore/);
      expect(await recorded(s)).toContain(SCRATCH);
    });

    it("records it too when a script approves that stack plan by its hash", async () => {
      const s = await setup({ plan: drilled() });
      await s.run();
      s.github.openPull = OPEN_PULL;
      await writeArtifact("plan", s.deps.paths.files.plan, drilled("daily"));
      const planned = await s.run({ planOnly: true });
      const listed = planned.stackPlanHash as string;
      const approving = new ScriptedApprovalHandler(
        (request) => request.kind !== "stack-apply" || request.planHash === listed,
      );
      const deps = await createTestPhaseDeps({
        root: s.root,
        env: s.deps.env,
        runner: projectRunner(),
        approvalHandler: approving,
      });
      await runProvision(deps, { services: s.services, approveHashes: [listed] });
      // The --plan-only run wrote the new stack template; the drills are still new, as HEAD has
      // none: the approving run asks for <app>-drill too.
      expect(approving.requests.filter((r) => r.kind === "stack-apply")).toEqual([
        expect.objectContaining({ planHash: listed, confirmPhrase: "shop-drill" }),
      ]);
      expect(await recorded(s)).toContain(SCRATCH);
    });

    it("removes the scratch volume once the schedule is off and no container uses it, approved with <app>-drill typed", async () => {
      const { s } = await turnedOff(false);
      // Recorded names other than the plan's services' scratch volumes are never removed.
      const connection = await readPortainerConnection(s.deps.paths);
      if (connection === undefined) throw new Error("no connection");
      const others = ["opscrew-shop_cache_drill", "opscrew-shop_db_data"];
      await recordPortainerConnection(s.deps.paths, {
        ...connection,
        created: {
          ...connection.created,
          volumes: [...new Set([...connection.created.volumes, ...others])].sort(),
        },
      });
      const { stackPlanHash = "", typedNames } = await s.run({ planOnly: true });
      expect(typedNames).toEqual({ [stackPlanHash]: { phrase: "shop-drill", deletes: true } });
      expect(s.deps.reporter.text()).toContain(
        `It removes the scheduled drills' scratch volume, so a script approves it with --approve ${stackPlanHash} --confirm shop-drill.`,
      );
      expect(scratchRemovals(s)).toEqual([]);

      await s.run();
      const [request] = stackRequests(s);
      expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-drill" });
      expect(request?.title).toBe(
        "Apply the stack plan to your Portainer (1 change), removing the scheduled drills' scratch volume",
      );
      expect(request?.details).toContain(
        `Remove the scheduled drills' scratch volume ${SCRATCH} (empty, left after their schedule was turned off)`,
      );
      expect(request?.details).toContain("Typing shop-drill approves it.");
      expect(scratchRemovals(s)).toEqual([`DELETE /api/endpoints/3/docker/volumes/${SCRATCH}`]);
      expect(s.fake.volumes.map((volume) => volume.Name)).not.toContain(SCRATCH);
      expect(await recorded(s)).not.toContain(SCRATCH);
      expect(await recorded(s)).toEqual(expect.arrayContaining(others));

      // Gone: the next provision has nothing to remove.
      s.handler.requests.length = 0;
      await s.run();
      expect(stackRequests(s)).toEqual([]);
    });

    it("keeps one a container still uses, says so in one line, and removes it at the next provision", async () => {
      const { s, docker } = await turnedOff(true);
      await s.run();
      expect(stackRequests(s)).toEqual([]);
      expect(scratchRemovals(s)).toEqual([]);
      expect(await recorded(s)).toContain(SCRATCH);
      const said = s.deps.reporter.lines.filter((line) => line.message.includes(SCRATCH));
      expect(said.map((line) => line.message)).toEqual([
        `The scheduled drills' scratch volume ${SCRATCH} stays for now: a container still uses it, as its loop runs until the deploy of the pull request that turns their schedule off. The next \`opscrew provision\` after that deploy removes it.`,
      ]);

      // The deploy removed the loop.
      docker.containers.clear();
      await s.run();
      expect(stackRequests(s)[0]).toMatchObject({ confirmPhrase: "shop-drill" });
      expect(scratchRemovals(s)).toEqual([`DELETE /api/endpoints/3/docker/volumes/${SCRATCH}`]);
    });

    it("removes it too when the snapshot schedule goes off with the drills (snapshot schedule off)", async () => {
      const s = await setup({
        plan: DeployPlanSchema.parse({
          ...portainerPlan(),
          snapshots: { schedule: {}, drills: { schedule: "daily" } },
        }),
        changes: APP_TUNNEL,
      });
      await s.run();
      expect(await recorded(s)).toContain(SCRATCH);
      s.fake.volumes.push({
        Name: SCRATCH,
        Labels: { "com.docker.compose.project": "opscrew-shop" },
      });
      const docker = new FakeDocker();
      docker.containers.set("loop", {
        id: "loop",
        image: "postgres",
        cmd: [],
        env: [],
        labels: {
          "com.docker.compose.project": "opscrew-shop",
          "com.docker.compose.service": "drill-db",
        },
        binds: [],
        mounts: [{ type: "volume", source: SCRATCH, target: "/var/lib/postgresql/data" }],
        state: "running",
        exitCode: 0,
        stdout: "",
        stderr: "",
      });
      s.services.docker = () => docker;
      s.github.openPull = OPEN_PULL;
      await writeArtifact(
        "plan",
        s.deps.paths.files.plan,
        DeployPlanSchema.parse({ ...portainerPlan(), snapshots: { drills: {} } }),
      );
      s.handler.requests.length = 0;
      await s.run();
      expect(scratchRemovals(s)).toEqual([]);
      expect(await recorded(s)).toContain(SCRATCH);
      docker.containers.clear();
      s.handler.requests.length = 0;
      await s.run();
      expect(stackRequests(s)[0]).toMatchObject({ confirmPhrase: "shop-drill" });
      expect(scratchRemovals(s)).toEqual([`DELETE /api/endpoints/3/docker/volumes/${SCRATCH}`]);
    });
  },
);

describe("portainerContainerUrl", () => {
  it.each([
    ["https://localhost:9443", "https://host.docker.internal:9443"],
    ["http://127.0.0.1:9000", "http://host.docker.internal:9000"],
    ["https://[::1]:9443/base/", "https://host.docker.internal:9443/base"],
    ["https://192.168.1.10:9443", "https://192.168.1.10:9443"],
    ["https://nas.home.arpa:9443/", "https://nas.home.arpa:9443"],
  ])("%s → %s", (url, expected) => {
    expect(portainerContainerUrl(url)).toBe(expected);
  });
});

describe.skipIf(!findExecutable("git"))(
  "opscrew provision for the user's Portainer: review",
  () => {
    const proxyPlan = () => portainerPlan({ web: { mode: "proxy", port: 8080 } });

    it("remembers that the image is public, and an explicit false switches back", async () => {
      const s = await setup({ plan: proxyPlan(), env: { [REGISTRY_TOKEN_VAR]: undefined } });
      await s.run({ publicImage: true });
      expect(s.fake.registries).toEqual([]);
      expect((await readPortainerConnection(s.deps.paths))?.publicImage).toBe(true);
      s.github.openPull = OPEN_PULL;
      const mutations = s.fake.mutations().length;
      s.handler.requests.length = 0;

      await s.run();
      expect(s.fake.mutations()).toHaveLength(mutations);
      expect(kinds(s)).not.toContain("stack-apply");

      s.deps.env[REGISTRY_TOKEN_VAR] = GHCR_TOKEN;
      await s.run({ publicImage: false });
      expect(s.fake.registries).toEqual([expect.objectContaining({ Name: "opscrew-shop" })]);
      expect((await readPortainerConnection(s.deps.paths))?.publicImage).toBe(false);
    });

    it("a second app of the same GitHub owner gets its own registry entry in the same Portainer", async () => {
      const shop = await setup({ plan: proxyPlan() });
      await shop.run();
      const base = proxyPlan();
      const blog = await setup({
        plan: { ...base, app: { ...base.app, name: "blog" } },
        fake: shop.fake,
      });
      await blog.run();
      // Portainer refuses two entries with the same URL and user name: each logs in with its name.
      expect(shop.fake.registries).toEqual([
        expect.objectContaining({ Name: "opscrew-shop", URL: "ghcr.io", Username: "opscrew-shop" }),
        expect.objectContaining({ Name: "opscrew-blog", URL: "ghcr.io", Username: "opscrew-blog" }),
      ]);
      expect(shop.fake.stacks.map((stack) => stack.Name).sort()).toEqual([
        "opscrew-blog",
        "opscrew-blog-updater",
        "opscrew-shop",
        "opscrew-shop-updater",
      ]);
    });

    it("a Portainer on this computer over plain HTTP: the updater reaches the host, no pin, no TLS probe", async () => {
      let probes = 0;
      const s = await setup({
        plan: proxyPlan(),
        connection: { url: "http://localhost:9000", certFingerprint: undefined },
      });
      const portainer = s.services.portainer ?? {};
      s.services.portainer = {
        ...portainer,
        inspectCertificate: async () => {
          probes++;
          return CERT;
        },
      };
      await s.run();
      const updater = s.fake.stacks.find((stack) => stack.Name === "opscrew-shop-updater");
      const env = Object.fromEntries((updater?.Env ?? []).map((pair) => [pair.name, pair.value]));
      expect(env.PORTAINER_WEBHOOK_URL).toMatch(
        /^http:\/\/host\.docker\.internal:9000\/api\/stacks\/webhooks\/[0-9a-f-]{36}$/,
      );
      expect(env.PORTAINER_PINNED_KEY).toBe("");
      expect(probes).toBe(0);
      expect(s.clients[0]?.endpoint).toEqual({ url: "http://localhost:9000" });
    });

    it("Cloudflare redeploys with a Portainer on this computer: the connector reaches the host", async () => {
      const s = await setup({
        plan: portainerPlan({ web: { mode: "caddy" }, redeploy: "cloudflare" }),
        changes: WEBHOOK_TUNNEL,
        connection: { url: "https://localhost:9443" },
        origin: "https://host.docker.internal:9443",
      });
      await s.run();
      expect(s.engine.initOptions?.env?.TF_VAR_portainer_origin).toBe(
        "https://host.docker.internal:9443",
      );
    });

    it("Cloudflare redeploys need Portainer's root address: a path stops before anything changes", async () => {
      const s = await setup({
        plan: portainerPlan({ web: { mode: "caddy" }, redeploy: "cloudflare" }),
        changes: WEBHOOK_TUNNEL,
        connection: { url: `${PORTAINER_URL}/portainer` },
      });
      const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("cannot add a path");
      expect(error.hint).toContain("root address");
      expect(kinds(s)).toEqual([]);
      expect(s.engine.calls).toEqual([]);
      expect(s.fake.calls).toEqual([]);
      expectNoSecrets(`${error.message} ${error.hint}`);
    });

    it("a refused deploy branch after the Cloudflare apply says the Cloudflare changes are applied", async () => {
      const s = await setup({
        changes: APP_TUNNEL,
        answer: (request) => !request.title.includes("opscrew-deploy"),
      });
      const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
      expect(error.code).toBe("APPROVAL_REFUSED");
      expect(error.message).toContain(
        "The Cloudflare changes are applied; nothing in Portainer was changed.",
      );
      expect(s.engine.applied).toHaveLength(1);
      expect(s.fake.mutations()).toEqual([]);
    });

    it("refuses a stack plan approved by a hash that no longer matches what Portainer has", async () => {
      const s = await setup({ plan: proxyPlan() });
      const planned = await s.run({ planOnly: true });
      // Something changed in Portainer since: another ghcr.io entry, which the plan names.
      s.fake.registries.push({
        Id: 9,
        Name: "ghcr-other",
        URL: "ghcr.io",
        Type: 3,
        RegistryAccesses: {},
      });
      const listed = planned.stackPlanHash as string;
      const scripted = await createTestPhaseDeps({
        root: s.root,
        env: s.deps.env,
        runner: projectRunner(),
        approvalHandler: new ScriptedApprovalHandler(
          (request) => request.kind !== "stack-apply" || request.planHash === listed,
        ),
      });
      const error = (await runProvision(scripted, {
        services: s.services,
        approveHashes: [listed],
      }).catch((e: unknown) => e)) as OpsCrewError;
      expect(error.code).toBe("APPROVAL_REFUSED");
      expect(error.hint).not.toContain(listed);
      expect(s.fake.mutations()).toEqual([]);
    });

    /** A deployed Caddy + Cloudflare redeploy setup whose plan now uses the updater (no root). */
    async function switched(env: Record<string, string | undefined> = {}) {
      const s = await setup({
        plan: portainerPlan({ web: { mode: "caddy" }, redeploy: "cloudflare" }),
        changes: WEBHOOK_TUNNEL,
        env: { CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token"), ...env },
      });
      await s.run();
      await writeFakeState(s.deps.paths);
      s.github.openPull = OPEN_PULL;
      const current = await readArtifact("plan", s.deps.paths.files.plan);
      if (current.target.provider !== "portainer") throw new Error("expected a Portainer plan");
      await writeArtifact("plan", s.deps.paths.files.plan, {
        ...current,
        target: { ...current.target, redeploy: "updater" },
      });
      const events: string[] = [];
      deleteTunnelIn(s.engine, events, () => true);
      const connectorRunning = () =>
        s.fake.stacks.some((stack) => stack.Name === "opscrew-shop-portainer-tunnel");
      const fetch = s.withDns(fakeTunnelApi({ events, connectorRunning }).fetch);
      s.deps.fetch = fetch;
      s.handler.requests.length = 0;
      s.deps.reporter.lines.length = 0;
      return { ...s, fetch };
    }

    it("the removal of an earlier Cloudflare setup through scripts: both hashes, connector first", async () => {
      const s = await switched();
      const planned = await s.run({ planOnly: true });
      expect(planned.planHash).toMatch(/^[0-9a-f]{64}$/);
      expect(planned.stackPlanHash).toMatch(/^[0-9a-f]{64}$/);
      expect(s.deps.reporter.text()).toContain("Applying this removal also takes the Cloudflare");
      expect(s.fake.stacks.map((stack) => stack.Name)).toContain("opscrew-shop-portainer-tunnel");

      const listed = new Set([planned.planHash, planned.stackPlanHash]);
      const scripted = await createTestPhaseDeps({
        root: s.root,
        env: s.deps.env,
        runner: projectRunner(),
        fetch: s.fetch,
        approvalHandler: new ScriptedApprovalHandler(
          (request) =>
            (request.kind !== "iac-apply" && request.kind !== "stack-apply") ||
            listed.has(request.planHash),
        ),
      });
      const result = await runProvision(scripted, {
        services: s.services,
        approveHashes: [planned.planHash as string, planned.stackPlanHash as string],
      });
      expect(result.applied).toBe(true);
      expect(s.fake.stacks.map((stack) => stack.Name).sort()).toEqual([
        "opscrew-shop",
        "opscrew-shop-updater",
      ]);
      expect(await s.git(s.root, "ls-files", "--", "opscrew/infra")).toBe("");
      expect(scripted.reporter.text()).toContain(ROUTE_CHANGE_NOTE);
    });

    it("the removal needs the Cloudflare token: without it nothing changes", async () => {
      const s = await switched();
      delete s.deps.env.CLOUDFLARE_API_TOKEN;
      const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
      expect(error.code).toBe("CREDENTIALS_MISSING");
      expect(error.message).toBe(
        "No Cloudflare token found: set CLOUDFLARE_API_TOKEN. Nothing was changed.",
      );
      expect(error.hint).toBe(
        `Create a token at https://dash.cloudflare.com/profile/api-tokens with these permissions: ${tunnelTokenPermissions()}. Then try again.`,
      );
      expect(kinds(s)).toEqual([]);
      expect(s.fake.stacks.map((stack) => stack.Name)).toContain("opscrew-shop-portainer-tunnel");
    });

    it("an earlier setup counts only while the engine lists managed resources, not its outputs, encrypted or not", async () => {
      const s = await switched();
      // Without the token a removal stops before anything changes, so it shows plainly.
      delete s.deps.env.CLOUDFLARE_API_TOKEN;
      const statePath = join(s.deps.paths.files.tfstateDir, "prod.tfstate");
      let inside: string[] = [];
      const engine = withStateList(s.engine, () => inside);
      const tunnel = "module.portainer_tunnel.cloudflare_zero_trust_tunnel_cloudflared.this";

      for (const [held, listed] of [
        [plainState([MANAGED_TUNNEL]), []],
        [encryptedState(), [tunnel]],
      ] as const) {
        await writeFile(statePath, held);
        inside = [...listed];
        const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
        expect(error.code).toBe("CREDENTIALS_MISSING");
        expect(kinds(s)).toEqual([]);
      }
      // The encrypted state was read with the project's passphrase (OpenTofu's TF_ENCRYPTION).
      expect(engine.stateCalls.map((call) => call.encryption !== undefined)).toEqual([false, true]);

      // What a removal leaves: no resource, encrypted or not. The engine would still read outputs
      // (the fake's from its earlier apply); they are no infrastructure.
      expect(Object.keys(await s.engine.output())).not.toEqual([]);
      for (const emptied of [plainState([]), encryptedState()]) {
        await writeFile(statePath, emptied);
        inside = [];
        s.engine.calls.length = 0;
        s.handler.requests.length = 0;
        s.deps.reporter.lines.length = 0;
        await s.run();
        expect(kinds(s)).not.toContain("iac-apply");
        expect(s.engine.calls).not.toContain("plan");
        expect(s.deps.reporter.text()).not.toContain("an earlier setup");
      }
    });

    it("opscrew dns with a Portainer plan runs the same flow for the new domain", async () => {
      const s = await setup({ plan: proxyPlan() });
      const result = await runDns(s.deps, { services: s.services, domain: "app.example.com" });
      expect(result.stackApplied).toBe(true);
      const plan = await readArtifact("plan", s.deps.paths.files.plan);
      expect(plan.dns.domain).toBe("app.example.com");
      expect(s.github.pulls[0]?.body).toContain("app.example.com");
      expect(s.deps.reporter.text()).toContain(
        "let your reverse proxy forward app.example.com to port 8080 of that host",
      );
      expect(s.deps.reporter.text()).not.toContain(ROUTE_CHANGE_NOTE);
    });

    it("records the web route the app's stack was set up with", async () => {
      const s = await setup({ plan: proxyPlan() });
      await s.run();
      expect((await readPortainerConnection(s.deps.paths))?.appliedWeb).toEqual({
        mode: "proxy",
        port: 8080,
      });
    });

    it("a switch that must create the app's stack again creates the deploy branch before the stack change that goes first", async () => {
      const s = await switched();
      // The user removed the app's stack in Portainer and the deploy branch on GitHub meanwhile.
      const index = s.fake.stacks.findIndex((stack) => stack.Name === "opscrew-shop");
      s.fake.stacks.splice(index, 1);
      await s.git(s.bare, "update-ref", "-d", "refs/heads/opscrew-deploy");

      await s.run();
      const order = s.handler.requests.map((request) =>
        request.kind === "git-push" && request.title.includes("opscrew-deploy")
          ? "deploy-branch"
          : request.kind,
      );
      expect(order.indexOf("iac-apply")).toBeLessThan(order.indexOf("deploy-branch"));
      expect(order.indexOf("deploy-branch")).toBeLessThan(order.indexOf("stack-apply"));
      expect(order.filter((kind) => kind === "deploy-branch")).toHaveLength(1);
      expect(s.github.branches).toHaveLength(2);
      expect(s.fake.stacks.map((stack) => stack.Name).sort()).toEqual([
        "opscrew-shop",
        "opscrew-shop-updater",
      ]);
    });

    it("a new app stack starts from the placeholder although opscrew-deploy exists (a fresh provision after destroy)", async () => {
      const s = await setup({ plan: proxyPlan() });
      // An earlier deployment (perhaps of another web mode) left the deploy branch behind.
      const head = await s.git(s.root, "rev-parse", "HEAD");
      await s.git(s.root, "push", "-q", "origin", `${head}:refs/heads/opscrew-deploy`);

      const planned = await s.run({ planOnly: true });
      expect(planned.stackPlanHash).toBeDefined();
      expect(s.deps.reporter.text()).toContain("Applying replaces the branch opscrew-deploy");
      expect(s.github.replaced).toEqual([]);

      s.handler.requests.length = 0;
      await s.run();
      const order = s.handler.requests.map((request) =>
        request.kind === "git-push" && request.title.includes("opscrew-deploy")
          ? request.title.split(" ")[0]
          : request.kind,
      );
      expect(order.indexOf("Replace")).toBeGreaterThan(-1);
      expect(order.indexOf("Replace")).toBeLessThan(order.indexOf("stack-apply"));
      expect(order.filter((kind) => kind === "Replace" || kind === "Create")).toHaveLength(1);
      expect(s.github.branches).toEqual([]);
      expect(s.github.replaced).toEqual([
        expect.objectContaining({ branch: "opscrew-deploy", path: "compose.yaml" }),
      ]);
      expect(s.github.replaced[0]?.content).toContain("sleep");
      expect(s.deps.audit.entries).toContainEqual(
        expect.objectContaining({
          kind: "git",
          target: "acme/shop:opscrew-deploy",
          detail: expect.stringContaining("replacing"),
        }),
      );
      expect(s.fake.stacks.map((stack) => stack.Name)).toContain("opscrew-shop");

      // Once the stack exists the branch is the deploy workflow's again: never replaced.
      s.github.openPull = OPEN_PULL;
      await s.run();
      expect(s.github.replaced).toHaveLength(1);
    });

    it("a refused replacement of opscrew-deploy creates no app stack from the earlier file", async () => {
      const s = await setup({
        plan: proxyPlan(),
        answer: (request) => !request.title.startsWith("Replace the branch opscrew-deploy"),
      });
      const head = await s.git(s.root, "rev-parse", "HEAD");
      await s.git(s.root, "push", "-q", "origin", `${head}:refs/heads/opscrew-deploy`);
      const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
      expect(error.code).toBe("APPROVAL_REFUSED");
      expect(error.message).toContain(
        "The opscrew-deploy branch was not replaced, so OpsCrew does not create the app's stack in Portainer from its earlier file.",
      );
      expect(s.github.replaced).toEqual([]);
      expect(s.fake.mutations()).toEqual([]);
    });

    it("a switch that creates the app's stack again while opscrew-deploy exists replaces the branch once, before the stack change that goes first", async () => {
      const s = await switched();
      const index = s.fake.stacks.findIndex((stack) => stack.Name === "opscrew-shop");
      s.fake.stacks.splice(index, 1);
      // The deploy workflow wrote the app's stack file there since the placeholder.
      s.github.holds.set("opscrew-deploy", { path: "compose.yaml", content: "services: {}" });

      await s.run();
      const order = s.handler.requests.map((request) =>
        request.kind === "git-push" && request.title.includes("opscrew-deploy")
          ? "deploy-branch"
          : request.kind,
      );
      expect(order.filter((kind) => kind === "deploy-branch")).toHaveLength(1);
      expect(order.indexOf("iac-apply")).toBeLessThan(order.indexOf("deploy-branch"));
      expect(order.indexOf("deploy-branch")).toBeLessThan(order.indexOf("stack-apply"));
      expect(s.github.replaced).toHaveLength(1);
    });

    it("a refused stack-apply, then a rerun: the branch already holds only the placeholder, so nothing is asked or pushed for it", async () => {
      let refuse = true;
      const s = await setup({
        plan: proxyPlan(),
        answer: (request) => !(refuse && request.kind === "stack-apply"),
      });
      // A branch an earlier deployment left: replaced on the first run.
      const head = await s.git(s.root, "rev-parse", "HEAD");
      await s.git(s.root, "push", "-q", "origin", `${head}:refs/heads/opscrew-deploy`);
      const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
      expect(error.code).toBe("APPROVAL_REFUSED");
      expect(s.github.replaced).toHaveLength(1);

      refuse = false;
      s.handler.requests.length = 0;
      await s.run();
      const branchRequests = s.handler.requests.filter(
        (request) => request.kind === "git-push" && request.title.includes("opscrew-deploy"),
      );
      expect(branchRequests).toEqual([]);
      expect(s.github.replaced).toHaveLength(1);
      expect(s.github.branches).toEqual([]);
      expect(s.deps.reporter.text()).toContain(
        "The branch opscrew-deploy already holds only the placeholder compose.yaml; it stays as it is.",
      );
      expect(s.fake.stacks.map((stack) => stack.Name)).toContain("opscrew-shop");
    });
  },
);

describe.skipIf(!findExecutable("git"))(
  "opscrew provision for the user's Portainer: Caddy waits for the domain's DNS record",
  () => {
    const caddyPlan = (options: { www?: boolean } = {}) =>
      portainerPlan({ web: { mode: "caddy" }, ...options });
    const MISSING = "has no DNS record that points at your Portainer host yet";
    const CONTINUES = "then run `opscrew provision` again: it continues from there";

    it("stops before the deploy branch and the stack change while the domain has no record, then continues", async () => {
      const s = await setup({ plan: caddyPlan(), dns: new Map() });
      const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
      expect(error).toBeInstanceOf(OpsCrewError);
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(`shop.example.com ${MISSING}`);
      expect(error.message).toContain("Caddy asks Let's Encrypt");
      expect(error.message).toContain("Nothing in Portainer was changed.");
      expect(error.hint).toContain(
        "an A record (and AAAA for IPv6) for shop.example.com to your Portainer host's public address, or a CNAME to its dynamic-DNS name",
      );
      expect(error.hint).toContain(CONTINUES);
      // A read-only lookup through the public resolver; NXDOMAIN answers for every type.
      expect(s.dnsQueries).toEqual(["shop.example.com A"]);
      expect(s.fake.mutations()).toEqual([]);
      expect(kinds(s)).toEqual(["repo-write"]);
      expect(s.github.branches).toEqual([]);
      expect(s.github.pulls).toEqual([]);
      expectNoSecrets(`${error.message} ${error.hint}`);

      // The user creates the record (an AAAA record counts): the next run continues from there.
      s.dns.set("shop.example.com", { AAAA: HOST_IPV6 });
      s.handler.requests.length = 0;
      s.dnsQueries.length = 0;
      const result = await s.run();
      expect(s.dnsQueries).toEqual(["shop.example.com A", "shop.example.com AAAA"]);
      expect(result.stackApplied).toBe(true);
      expect(kinds(s)).toEqual([
        "git-push",
        "stack-apply",
        "github-secrets",
        "git-push",
        "pull-request",
      ]);
      expect(s.fake.stacks.map((stack) => stack.Name)).toContain("opscrew-shop");
    });

    it("checks www. too when planned and names only the missing record; a CNAME counts", async () => {
      const dns = new Map<string, FakeDnsRecords>([["shop.example.com", { A: HOST_IPV4 }]]);
      const s = await setup({ plan: caddyPlan({ www: true }), dns });
      const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(`www.shop.example.com ${MISSING}`);
      expect(error.message).not.toContain("shop.example.com and");
      expect(error.hint).toContain("for www.shop.example.com to");
      expect(s.fake.mutations()).toEqual([]);

      dns.set("www.shop.example.com", { CNAME: "nas.dyndns.example.net" });
      const result = await s.run();
      expect(result.stackApplied).toBe(true);
      expect(s.dnsQueries).toContain("www.shop.example.com A");
    });

    it("--plan-only says the record must exist first and looks nothing up", async () => {
      const s = await setup({ plan: caddyPlan(), dns: new Map() });
      const planned = await s.run({ planOnly: true });
      expect(planned.stackPlanHash).toMatch(/^[0-9a-f]{64}$/);
      expect(s.deps.reporter.text()).toContain(
        "Before Caddy starts, shop.example.com must have a DNS record that points at your Portainer host",
      );
      expect(s.deps.reporter.text()).toContain(
        "applying checks it through a public resolver and stops before the app's stack changes until it resolves",
      );
      expect(s.dnsQueries).toEqual([]);
      expect(s.fake.mutations()).toEqual([]);
    });

    it("a lookup that fails stops plainly before anything changes in Portainer", async () => {
      const s = await setup({ plan: caddyPlan() });
      const queries: string[] = [];
      s.deps.fetch = fakeDoh(s.dns, queries, s.deps.fetch, { status: 503 });
      const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
      expect(error.code).toBe("PROVIDER_ERROR");
      expect(error.message).toContain(
        "OpsCrew could not check through a public resolver whether shop.example.com has a DNS record (HTTP 503)",
      );
      expect(error.message).toContain("Nothing in Portainer was changed.");
      expect(error.hint).toContain("it continues from there");
      expect(queries).toEqual(["shop.example.com A"]);
      expect(s.fake.mutations()).toEqual([]);
    });

    it("other web modes look nothing up", async () => {
      const proxy = await setup({
        plan: portainerPlan({ web: { mode: "proxy", port: 8080 } }),
        dns: new Map(),
      });
      await proxy.run();
      expect(proxy.dnsQueries).toEqual([]);
      const tunnel = await setup({ changes: APP_TUNNEL, dns: new Map() });
      await tunnel.run();
      expect(tunnel.dnsQueries).toEqual([]);
      expect(tunnel.fake.stacks.map((stack) => stack.Name)).toContain("opscrew-shop");
    });

    /** A deployed tunnel + updater setup whose plan now serves the app with Caddy (no root). */
    async function tunnelToCaddy() {
      const s = await setup({
        changes: APP_TUNNEL,
        env: { CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token") },
      });
      await s.run();
      await writeFakeState(s.deps.paths);
      s.github.openPull = OPEN_PULL;
      const current = await readArtifact("plan", s.deps.paths.files.plan);
      if (current.target.provider !== "portainer") throw new Error("expected a Portainer plan");
      await writeArtifact("plan", s.deps.paths.files.plan, {
        ...current,
        target: { ...current.target, web: { mode: "caddy" } },
        dns: { ...current.dns, proxied: false },
      });
      const events: string[] = [];
      deleteTunnelIn(s.engine, events, () => true);
      // As OpenTofu names them: the tunnel's records are keyed by their host name.
      const plan = s.engine.plan.bind(s.engine);
      s.engine.plan = async (dir: string, planFile: string) => {
        const summary = await plan(dir, planFile);
        return {
          ...summary,
          changes: summary.changes.map((change) =>
            change.type === "cloudflare_dns_record"
              ? { ...change, address: `${change.address}["shop.example.com"]` }
              : change,
          ),
        };
      };
      const connectorRunning = () =>
        s.fake.stacks.some(
          (stack) =>
            stack.Name === "opscrew-shop" &&
            stack.Env.some((pair) => pair.name === "OPSCREW_TUNNEL_TOKEN"),
        );
      s.deps.fetch = s.withDns(fakeTunnelApi({ events, connectorRunning }).fetch);
      // The public resolver may still remember the tunnel's record for a few minutes.
      s.dns.set("shop.example.com", { CNAME: "shop.example.com.cdn.cloudflare.net" });
      s.handler.requests.length = 0;
      s.deps.reporter.lines.length = 0;
      return { ...s, events };
    }

    it("a switch from the tunnel stops after the removal deleted the tunnel's record, says what is applied, and continues once the record exists", async () => {
      const s = await tunnelToCaddy();
      const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
      expect(error).toBeInstanceOf(OpsCrewError);
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(`shop.example.com ${MISSING}`);
      expect(error.message).toContain("deleted the Cloudflare Tunnel's record");
      expect(error.message).toContain(
        "The earlier setup's Cloudflare resources (its Cloudflare Tunnel, DNS records and Access) are removed.",
      );
      expect(error.message).toContain("The change in your Portainer that goes first is applied");
      expect(error.message).toContain("nothing else in Portainer was changed");
      expect(error.hint).toContain(CONTINUES);
      // The record was just deleted: an answer now could only be the tunnel's, still cached.
      expect(s.dnsQueries.filter((query) => query.startsWith("shop.example.com"))).toEqual([]);
      // Caddy serves the app without Cloudflare's tunnel: its hostname leaves OpsCrew's probe block
      // first, in a Cloudflare plan of its own (the user's records are the user's).
      expect(kinds(s)).toEqual([
        "cloudflare-apply",
        "repo-write",
        "iac-apply",
        "stack-apply",
        "repo-write",
      ]);
      expect(error.message).toContain("The Cloudflare plan of OpsCrew's shared rules is applied.");
      expect(s.zone.opscrewRule("http_request_firewall_custom")).toBeUndefined();
      expect(JSON.parse(await readFile(s.deps.paths.files.cloudflareRecord, "utf8"))).toMatchObject(
        {
          hostnames: {},
        },
      );
      expect(s.events.indexOf("iac-apply")).toBeGreaterThan(-1);
      const stack = s.fake.stacks.find((item) => item.Name === "opscrew-shop");
      expect(stack?.Env.map((pair) => pair.name)).not.toContain("OPSCREW_TUNNEL_TOKEN");
      expectNoSecrets(`${error.message} ${error.hint}`);

      // A real removal leaves an empty state; the user creates the record OpsCrew named.
      await writeFile(join(s.deps.paths.files.tfstateDir, "prod.tfstate"), plainState([]));
      s.dns.set("shop.example.com", { A: HOST_IPV4 });
      s.handler.requests.length = 0;
      const result = await s.run();
      expect(s.dnsQueries).toContain("shop.example.com A");
      expect(kinds(s)).not.toContain("iac-apply");
      expect(kinds(s)).toContain("git-push");
      expect(result.branch).toBeDefined();
      // The earlier configuration the first run removed is committed with the deployment files.
      expect(await s.git(s.root, "ls-files", "--", "opscrew/infra")).toBe("");
      expect(await s.git(s.root, "status", "--porcelain", "--", "opscrew/infra")).toBe("");
    });

    it("--plan-only in a switch from the tunnel: create the record once the removal is applied", async () => {
      const s = await tunnelToCaddy();
      await s.run({ planOnly: true });
      const text = s.deps.reporter.text();
      expect(text).toContain("Before Caddy starts, shop.example.com must have a DNS record");
      expect(text).toContain(
        "This plan deletes the Cloudflare Tunnel's record for shop.example.com, so create yours once it is applied; the next `opscrew provision` then continues.",
      );
      expect(s.dnsQueries).toEqual([]);
    });
  },
);

describe("switchesWebRoute", () => {
  const target = (web: PortainerWeb): PortainerDeployTarget => ({
    provider: "portainer",
    mode: "portainer-stack",
    environmentId: 3,
    arch: "amd64",
    redeploy: "updater",
    web,
  });
  const connection = (appliedWeb?: PortainerWeb): PortainerConnection => ({
    url: "https://nas.example:9443",
    environmentId: 3,
    environmentName: "local",
    ...(appliedWeb !== undefined ? { appliedWeb } : {}),
    created: { stacks: [{ id: 12, name: "opscrew-shop", role: "app" }], volumes: [] },
  });
  const proxy = (port: number): PortainerWeb => ({ mode: "proxy", port });

  it("compares the recorded route with the plan's: proxy:8080 → caddy is a switch", () => {
    expect(switchesWebRoute(target({ mode: "caddy" }), connection(proxy(8080)))).toBe(true);
    expect(switchesWebRoute(target(proxy(8080)), connection({ mode: "caddy" }))).toBe(true);
  });

  it("the same proxy port is no switch, another port is", () => {
    expect(switchesWebRoute(target(proxy(8080)), connection(proxy(8080)))).toBe(false);
    expect(switchesWebRoute(target(proxy(9090)), connection(proxy(8080)))).toBe(true);
  });

  it("no route recorded or no stack recorded: never a switch", () => {
    expect(switchesWebRoute(target({ mode: "caddy" }), connection())).toBe(false);
    const none: PortainerConnection = {
      ...connection(proxy(8080)),
      created: { stacks: [], volumes: [] },
    };
    expect(switchesWebRoute(target({ mode: "caddy" }), none)).toBe(false);
  });
});

describe.skipIf(!findExecutable("git"))(
  "opscrew provision for the user's Portainer: the stack Caddy's origin TLS",
  () => {
    const proxied = () => {
      const base = portainerPlan({ web: { mode: "caddy" } });
      return DeployPlanSchema.parse({ ...base, dns: { ...base.dns, proxied: true } });
    };

    it("on a Docker Swarm, refuses the stack Caddy's origin TLS before anything is planned or applied in Cloudflare (FR-7509)", async () => {
      const plan = proxied();
      const s = await setup({
        plan: DeployPlanSchema.parse({
          ...plan,
          target: { ...plan.target, swarm: true },
          deploy: { ...plan.deploy, snapshots: false },
        }),
        fake: swarmPortainer({ token: PORTAINER_TOKEN }),
      });
      await expect(s.run()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(
          "Cloudflare origin TLS between Cloudflare and the stack's Caddy",
        ),
      });
      // Cloudflare was not even read: no origin certificate, client certificate or rule planned.
      expect(s.zone.calls).toEqual([]);
      expect(s.handler.requests).toEqual([]);
      expect(s.fake.mutations()).toEqual([]);
      expect(await readOriginTlsValues(s.deps)).toEqual({});
    });

    it("on a Docker Swarm, stops before anything changes when its networks aren't encrypted as the plan asks (FR-11304)", async () => {
      const network = "opscrew-shop_internal";
      const provision = async (wanted: boolean, live: boolean) => {
        const plan = swarmPlan();
        const target = { ...plan.target, ...(wanted ? { overlayEncrypted: true } : {}) };
        const fake = swarmPortainer({ token: PORTAINER_TOKEN, networks: { [network]: live } });
        const s = await setup({
          plan: DeployPlanSchema.parse({ ...plan, target }),
          fake,
          changes: APP_TUNNEL,
        });
        const error = await s.run().then(
          () => undefined,
          (e: unknown) => e as OpsCrewError,
        );
        return { s, error };
      };
      for (const wanted of [true, false]) {
        const { s, error } = await provision(wanted, !wanted);
        expect(error?.code).toBe("PHASE_PRECONDITION");
        expect(error?.message).toContain(
          `(${network}) are ${wanted ? "not encrypted" : "encrypted"}`,
        );
        expect(error?.hint).toContain("remove the app's services (opscrew-shop_…)");
        expect(error?.hint).toContain("Keep the stack itself");
        expect(s.fake.mutations()).toEqual([]);
        expect(s.handler.requests).toEqual([]);
      }
      const { s, error } = await provision(true, true);
      expect(error).toBeUndefined();
      expect(s.deps.reporter.text()).toContain("IP protocol 50 (ESP)");
    });

    /** A Swarm plan with nothing beside the app's stack, and one with snapshots and the autoscaler. */
    const besidePlans = (): { base: DeployPlan; on: DeployPlan } => {
      const base = DeployPlanSchema.parse({
        ...swarmPlan(),
        observability: { check: { enabled: true, intervalMinutes: 60 } },
      });
      const on = DeployPlanSchema.parse({
        ...base,
        snapshots: { schedule: { every: "daily", keep: 4 }, drills: { schedule: "weekly" } },
        scaling: {
          swarmAutoscale: {
            app: "shop",
            environment: "prod",
            billing: "kept",
            monthlyBudgetCap: { amount: 50, currency: "EUR" },
            web: {
              minCopies: 2,
              maxCopies: 5,
              triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
            },
          },
        },
      });
      return { base, on };
    };
    /** Puts OpsCrew's snapshots, Beszel and autoscaler beside the app's stack, as earlier runs did. */
    const addStacksBeside = (fake: ReturnType<typeof swarmPortainer>) => {
      const own = fake.stacks.find(({ Name }) => Name === "opscrew-shop");
      if (own === undefined) throw new Error("The app's stack is missing.");
      const { GitConfig: _git, AutoUpdate: _update, ...stack } = own;
      for (const [index, [name, marker]] of [
        ["opscrew-shop-snapshots", SWARM_SCHEDULE_MANAGED_MARKER],
        ["opscrew-beszel", SWARM_ADDON_MANAGED_MARKER],
        ["opscrew-shop-scaler", SWARM_SCALER_MANAGED_MARKER],
      ].entries()) {
        fake.stacks.push({ ...stack, Id: 900 + index, Name: name as string, file: `${marker}\n` });
      }
      fake.serviceAddonLabels.set("opscrew-shop", ["beszel"]);
    };

    it("on a Docker Swarm, names with --plan-only every plan the run that applies asks for (113)", async () => {
      const { base, on } = besidePlans();
      /** What a `--plan-only` run names, once the run that applies asked for exactly those plans. */
      const named = async (s: Setup, plan: DeployPlan) => {
        s.handler.requests.length = 0;
        s.deps.reporter.lines.length = 0;
        const planned = await s.run({ planOnly: true });
        // Only the files of the plan are written here.
        expect(s.handler.requests.filter(({ kind }) => kind !== "repo-write")).toEqual([]);
        const hints = { host: "", stack: "", local: "" };
        const pending = await pendingPlans(s.deps.paths, plan, planned, hints);
        const text = s.deps.reporter.text();
        for (const { hash } of pending) expect(text).toContain(hash);
        // A command shown with a plan beside the stack approves what is asked for before it too.
        const isBeside = ({ field }: { field: string }) => field === "swarmStepPlanHashes";
        for (const step of pending.filter(isBeside)) {
          const all = [...pending.filter((one) => !isBeside(one)), step];
          const flags = [
            ...all.map(({ hash }) => `--approve ${hash}`),
            ...[...new Set(all.flatMap(({ confirm }) => confirm))].map((n) => `--confirm ${n}`),
          ];
          expect(text).toContain(`Approve it with \`opscrew provision ${flags.join(" ")}\``);
        }
        await s.run();
        const asked = s.handler.requests.flatMap(({ planHash, confirmPhrase }) =>
          planHash === undefined ? [] : [[planHash, confirmPhrase ?? ""]],
        );
        expect(pending.map(({ hash, confirm }) => [hash, confirm.join(" ")])).toEqual(asked);
        return pending.map(({ label, deletes }) => [label, deletes === true]);
      };

      // Without its tunnel the app's stack has no hash yet, so nothing can be approved with it.
      const first = await setup({ plan: on, fake: swarmPortainer({ token: PORTAINER_TOKEN }) });
      const [schedule] = (await first.run({ planOnly: true })).swarmStepPlanHashes ?? [];
      expect(first.deps.reporter.text()).toContain(
        `Once the app's stack is up, approve it with \`opscrew provision --approve ${schedule}\``,
      );

      const s = await setup({ plan: on, fake: swarmPortainer({ token: PORTAINER_TOKEN }) });
      // The app's tunnel is there already, so the stacks don't wait for its token.
      s.engine.applied.push({ planFile: "", approval: {} as never });
      expect(await named(s, on)).toEqual([
        ["Cloudflare plan", false],
        ["stack plan for your Portainer", false],
        ["scheduled snapshots' stack opscrew-shop-snapshots", false],
        ["autoscaler's stack opscrew-shop-scaler", false],
      ]);
      // The autoscaler acts on its own later, so its bounds are shown here too.
      const said = s.deps.reporter.text();
      expect(said).toContain("Metrics mode: ");
      expect(said).toContain("Scale-in removal: disabled");
      expect(said).toContain(swarmAutoscaleDisclosure("shop", "portainer"));

      // Now all of it is there, with an add-on, and the plan has none of it any more.
      const fake = swarmPortainer({ token: PORTAINER_TOKEN });
      const gone = await setup({ plan: base, fake, changes: APP_TUNNEL });
      await gone.run();
      gone.engine.scenario.changes = [];
      gone.github.openPull = OPEN_PULL;
      addStacksBeside(fake);
      expect(await named(gone, base)).toEqual([
        ["removal of the scheduled snapshots' stack opscrew-shop-snapshots", true],
        ["removal of the add-on stack opscrew-beszel", true],
        ["removal of the autoscaler's stack opscrew-shop-scaler", true],
      ]);
      expect(fake.stacks.map(({ Name }) => Name)).toEqual(
        expect.not.arrayContaining(["opscrew-beszel", "opscrew-shop-scaler"]),
      );
    });

    it("on a Docker Swarm, warns of every plan beside the app's stack that isn't approved, and goes on (113)", async () => {
      const { base, on } = besidePlans();
      const withBeszel = DeployPlanSchema.parse({
        ...on,
        observability: {
          ...on.observability,
          beszel: {
            enabled: true,
            version: "0.21.1",
            mode: "hub",
            access: "local",
            memoryMb: { hub: 192, agent: 64 },
          },
        },
      });
      const isBeside = ({ title }: { title: string }) =>
        /Swarm (snapshot schedule|add-on|autoscaler) stack/.test(title);
      let refuses = true;
      const answer = (request: { title: string }) => !refuses || !isBeside(request);
      /** What a run that applies warns of, once it asked for each of those plans by its hash. */
      const refused = async (s: Setup) => {
        s.handler.requests.length = 0;
        s.deps.reporter.lines.length = 0;
        const beside = () =>
          s.fake.stacks
            .map(({ Name }) => Name)
            .filter((name) => /-(snapshots|beszel|scaler)$/.test(name));
        const before = beside();
        await s.run();
        // The run's report lists what was asked for, so each needs its hash there.
        const asked = s.handler.requests.filter(isBeside);
        expect(asked.map(({ planHash }) => planHash)).toEqual(
          asked.map(() => expect.stringMatching(/^[0-9a-f]{64}$/)),
        );
        expect(asked).toHaveLength(3);
        expect(beside()).toEqual(before);
        const later =
          " was not approved. Run `opscrew provision --plan-only` for the command that approves it with the stack's plan.";
        return s.deps.reporter.lines.flatMap(({ level, message }) =>
          level === "warn" && message.endsWith(later) ? [message.slice(0, -later.length)] : [],
        );
      };

      const fresh = await setup({
        plan: withBeszel,
        fake: swarmPortainer({ token: PORTAINER_TOKEN }),
        changes: APP_TUNNEL,
        answer,
      });
      expect(await refused(fresh)).toEqual([
        'Swarm snapshot schedule stack deployment ("opscrew-shop-snapshots")',
        'Swarm add-on stack deployment ("opscrew-beszel")',
        'Swarm autoscaler stack deployment ("opscrew-shop-scaler")',
      ]);

      const fake = swarmPortainer({ token: PORTAINER_TOKEN });
      const gone = await setup({ plan: base, fake, changes: APP_TUNNEL, answer });
      refuses = false;
      await gone.run();
      refuses = true;
      gone.engine.scenario.changes = [];
      gone.github.openPull = OPEN_PULL;
      addStacksBeside(fake);
      expect(await refused(gone)).toEqual([
        'Swarm snapshot schedule stack removal ("opscrew-shop-snapshots")',
        'Swarm add-on stack removal ("opscrew-beszel")',
        'Swarm autoscaler stack removal ("opscrew-shop-scaler")',
      ]);
    });

    it("on a Docker Swarm, the Git stack of an app named after an add-on stops no other app's run", async () => {
      const plan = swarmPlan();
      const fake = swarmPortainer({ token: PORTAINER_TOKEN });
      const s = await setup({ plan, fake, changes: APP_TUNNEL });
      await s.run();
      s.engine.scenario.changes = [];
      s.github.openPull = OPEN_PULL;
      const own = fake.stacks.find(({ Name }) => Name === "opscrew-shop");
      if (own?.GitConfig === undefined) throw new Error("The app's Git stack is missing.");
      fake.stacks.push({ ...own, Id: 900, Name: "opscrew-gitea" });
      const mutations = fake.mutations().length;
      for (const options of [{ planOnly: true }, {}]) {
        s.deps.reporter.lines.length = 0;
        const result = await s.run(options);
        expect(result.swarmStepPlanHashes).toBeUndefined();
        expect(s.deps.reporter.text()).toContain('Leaving the stack "opscrew-gitea" in Portainer');
      }
      expect(fake.mutations()).toHaveLength(mutations);
      expect(fake.stacks.map(({ Name }) => Name)).toContain("opscrew-gitea");

      // The stack of the app's own snapshots can't be made in its place: said before any change.
      const taken = swarmPortainer({ token: PORTAINER_TOKEN });
      taken.stacks.push({ ...own, Id: 901, Name: "opscrew-shop-snapshots" });
      const scheduled = DeployPlanSchema.parse({
        ...plan,
        snapshots: { schedule: { every: "daily", keep: 4 } },
      });
      const blocked = await setup({ plan: scheduled, fake: taken, changes: APP_TUNNEL });
      for (const options of [{ planOnly: true }, {}]) {
        await expect(blocked.run(options)).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringContaining("a Git stack named opscrew-shop-snapshots"),
        });
      }
      expect(taken.mutations()).toEqual([]);
      expect(blocked.engine.applied).toEqual([]);
    });

    it("on a Docker Swarm, says how the app starts once its networks were removed by hand (113)", async () => {
      const plan = swarmPlan();
      const network = "opscrew-shop_internal";
      const networks: Record<string, boolean> = { [network]: true };
      const fake = swarmPortainer({ token: PORTAINER_TOKEN, networks });
      const target = { ...plan.target, overlayEncrypted: true };
      const s = await setup({
        plan: DeployPlanSchema.parse({ ...plan, target }),
        fake,
        changes: APP_TUNNEL,
      });
      await s.run();
      s.github.openPull = OPEN_PULL;
      s.engine.scenario.changes = [];
      const mutations = fake.mutations().length;

      // The stack is as planned, and only its network from before is not.
      networks[network] = false;
      await expect(s.run()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        hint: expect.stringContaining(
          'open Stacks → opscrew-shop in Portainer and choose "Pull and redeploy"',
        ),
      });

      // The user does as it says: the services and the networks go, the stack stays.
      fake.emptied.add("opscrew-shop");
      delete networks[network];
      s.deps.reporter.lines.length = 0;
      await s.run();
      const said = s.deps.reporter.text();
      expect(said).toContain("none of its services is on the Docker Swarm, so the app is down");
      expect(said).toContain('choose "Pull and redeploy" instead');
      expect(said).not.toContain("already set up as planned");
      expect(fake.mutations()).toHaveLength(mutations);

      // A redeploy brings its services back.
      fake.emptied.clear();
      networks[network] = true;
      s.deps.reporter.lines.length = 0;
      await s.run();
      expect(s.deps.reporter.text()).toContain("already set up as planned");
    });

    it("web mode caddy behind Cloudflare's proxy: Cloudflare first, then the stack holds the certificates in one variable", async () => {
      const s = await setup({ plan: proxied() });
      const result = await s.run();
      expect(result.stackApplied).toBe(true);
      // The Cloudflare plan (origin TLS and the zone's minimum TLS) goes before anything else.
      expect(kinds(s)[0]).toBe("cloudflare-apply");
      const cloudflare = s.handler.requests[0]?.details ?? "";
      expect(cloudflare).toContain(
        "Create a Cloudflare origin certificate for shop.example.com (15 years)",
      );
      // The stack's Caddy delivers it itself: no deploy is started for it.
      expect(cloudflare).not.toContain("starts the deploy workflow");
      expect(s.zone.hostnameAop.get("shop.example.com")?.enabled).toBe(true);

      // The stack template serves the origin certificate and requires the client certificate,
      // from the variable it writes to a tmpfs; Portainer holds the variable's value.
      const template = await readFile(join(s.root, STACK_TEMPLATE), "utf8");
      expect(template).toContain("client_auth");
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a Compose variable, not a JavaScript template.
      expect(template).toContain("OPSCREW_ORIGIN_TLS: ${OPSCREW_ORIGIN_TLS}");
      const values = await readOriginTlsValues(s.deps);
      const stack = s.fake.stacks.find((item) => item.Name === "opscrew-shop");
      const bundle = stack?.Env.find((entry) => entry.name === "OPSCREW_ORIGIN_TLS")?.value ?? "";
      expect(Buffer.from(bundle, "base64").toString("utf8")).toBe(
        `${values.ORIGIN_TLS_CERT}${values.ORIGIN_TLS_KEY}${values.ORIGIN_PULL_CERT}`,
      );
      // No pull.pem in the repository: the stack has it in the variable.
      await expect(stat(join(s.root, "opscrew/runtime/edge/tls/pull.pem"))).rejects.toThrow();

      const published = await everythingPublished(s);
      for (const secret of [values.ORIGIN_TLS_KEY, values.ORIGIN_PULL_KEY, bundle] as string[]) {
        expect(published).not.toContain(secret);
      }
      expect(published).not.toContain("PRIVATE KEY-----\n");
    });

    /**
     * Like the CLI without a terminal and with `--yes`: a Cloudflare, infrastructure or stack plan
     * only by a hash in `approved`, everything else (files, branch, secrets, pull request) granted.
     */
    const byHash =
      (approved: readonly string[]) =>
      (request: ApprovalRequest): boolean =>
        request.kind === "cloudflare-apply" ||
        request.kind === "iac-apply" ||
        request.kind === "stack-apply"
          ? approved.includes(request.planHash ?? "")
          : true;
    const appStack = (s: Setup) => s.fake.stacks.find((item) => item.Name === "opscrew-shop");
    const SCRIPTS_LINE = "in scripts: run again with `--approve` and the stack plan's hash";
    const FOLLOWS_NOTE =
      "The stack plan for your Portainer follows once this Cloudflare plan is applied, because the stack's Caddy needs the origin certificate it creates. Applying it shows the stack plan and asks for its approval separately (in scripts: run with `--approve` and this hash, then again with `--approve` and the stack plan's hash).";
    /** The hash a refused stack plan's hint names (`… --approve <hash>`). */
    const hintedHash = (error: OpsCrewError): string =>
      /--approve ([0-9a-f]{64})$/.exec(error.hint ?? "")?.[1] ?? "";

    it("in scripts the stack plan follows the Cloudflare plan: --approve applies it and stops at the stack plan, which a second --approve applies", async () => {
      const approved: string[] = [];
      const s = await setup({ plan: proxied(), answer: byHash(approved) });
      const planned = await s.run({ planOnly: true });
      const cloudflare = planned.cloudflarePlanHash as string;
      expect(cloudflare).toMatch(/^[0-9a-f]{64}$/);
      // The stack plan follows: --plan-only says so up front and shows no stack plan.
      expect(planned).toMatchObject({ stackFollowsOriginTls: true });
      expect(planned.stackPlanHash).toBeUndefined();
      expect(s.deps.reporter.text()).toContain(FOLLOWS_NOTE);
      expect(s.zone.writes()).toEqual([]);
      expect(followingPlans(planned)).toEqual([
        { plan: "the stack plan for your Portainer", certain: true },
      ]);

      // The Cloudflare plan is applied. The stack plan, with the stack Caddy's origin TLS, has a hash
      // that was not given: the run stops at it, before anything changes in Portainer.
      approved.push(cloudflare);
      s.deps.reporter.lines.length = 0;
      const stopped = (await s
        .run({ approveHashes: [cloudflare] })
        .catch((e: unknown) => e)) as OpsCrewError;
      expect(stopped).toBeInstanceOf(OpsCrewError);
      expect(stopped.code).toBe("APPROVAL_REFUSED");
      expect(stopped.message).toContain("Nothing in Portainer was changed.");
      const next = hintedHash(stopped);
      expect(next).toMatch(/^[0-9a-f]{64}$/);
      expect(stopped.hint).toBe(
        `To apply it later without prompts, run: opscrew provision --approve ${next}`,
      );
      const output = s.deps.reporter.text();
      expect(output).toContain(`Stack plan hash: ${next}`);
      expect(output).toContain(SCRIPTS_LINE);
      expect(s.zone.originCertificates).toHaveLength(1);
      expect(s.zone.hostnameAop.get("shop.example.com")?.enabled).toBe(true);
      expect(s.fake.mutations()).toEqual([]);
      expect(s.github.pulls).toEqual([]);
      // The files in the working copy are those of the plan shown: the template serves the origin
      // certificate and requires the client certificate.
      const template = await readFile(join(s.root, STACK_TEMPLATE), "utf8");
      expect(template).toContain("client_auth");
      // The Cloudflare record and the values on this computer are saved before the stop, so the next
      // run renders the same certificate (and creates no other).
      const record = await readCloudflareRecord(s.deps.paths);
      expect(record?.tls?.client?.enabled).toEqual(["shop.example.com"]);
      const values = await readOriginTlsValues(s.deps);
      expect(fingerprintSha256(values.ORIGIN_TLS_CERT ?? "")).toBe(record?.tls?.origin?.sha256);
      expect(values.ORIGIN_TLS_KEY).toBeDefined();
      expect(values.ORIGIN_TLS_REQUEST).toBeUndefined();

      // The next run approves that hash: the same stack plan, applied.
      approved.push(next);
      s.handler.requests.length = 0;
      const result = await s.run({ approveHashes: [next] });
      expect(result).toMatchObject({ stackApplied: true, stackPlanHash: next });
      expect(kinds(s)).not.toContain("cloudflare-apply");
      expect(s.zone.originCertificates).toHaveLength(1);
      const bundle =
        appStack(s)?.Env.find((entry) => entry.name === "OPSCREW_ORIGIN_TLS")?.value ?? "";
      expect(Buffer.from(bundle, "base64").toString("utf8")).toBe(
        `${values.ORIGIN_TLS_CERT}${values.ORIGIN_TLS_KEY}${values.ORIGIN_PULL_CERT}`,
      );
      // The committed template is the one the stack plan was made for. The deploy writes it to the
      // deploy branch: the stack's Caddyfile then requires the client certificate.
      const committed = await s.git(s.root, "show", `HEAD:${STACK_TEMPLATE}`);
      expect(committed).toBe(template.trimEnd());
      const app = appStack(s);
      if (app === undefined) throw new Error("no app stack");
      app.file = committed;
      expect(stackServed(app.file, record, { held: undefined, fingerprint: undefined })).toEqual({
        requiring: ["shop.example.com"],
      });

      const published = [await everythingPublished(s), stopped.message, stopped.hint].join("\n");
      for (const secret of [values.ORIGIN_TLS_KEY, values.ORIGIN_PULL_KEY, bundle] as string[]) {
        expect(published).not.toContain(secret);
      }
    });

    it("with Cloudflare redeploys, the run that applies the saved infrastructure plan writes the template of the stack plan it stops at", async () => {
      const approved: string[] = [];
      const base = portainerPlan({ web: { mode: "caddy" }, redeploy: "cloudflare" });
      const s = await setup({
        plan: DeployPlanSchema.parse({ ...base, dns: { ...base.dns, proxied: true } }),
        changes: WEBHOOK_TUNNEL,
        env: { CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token") },
        answer: byHash(approved),
      });
      const planned = await s.run({ planOnly: true });
      const cloudflare = planned.cloudflarePlanHash as string;
      const infrastructure = planned.planHash as string;
      // The stack plan needs the webhook tunnel's token: it follows the infrastructure apply.
      expect(planned.stackPlanHash).toBeUndefined();
      const before = await readFile(join(s.root, STACK_TEMPLATE), "utf8");
      expect(before).not.toContain("client_auth");

      approved.push(cloudflare, infrastructure);
      const stopped = (await s
        .run({ approveHashes: [cloudflare, infrastructure] })
        .catch((e: unknown) => e)) as OpsCrewError;
      expect(stopped.code).toBe("APPROVAL_REFUSED");
      expect(s.engine.applied).toHaveLength(1);
      expect(s.fake.mutations()).toEqual([]);
      // The infrastructure code stays as the saved plan was made from; the template is the new one.
      const template = await readFile(join(s.root, STACK_TEMPLATE), "utf8");
      expect(template).toContain("client_auth");

      // The infrastructure is applied: the next run plans no change there.
      s.engine.scenario.changes = [];
      approved.push(hintedHash(stopped));
      const result = await s.run({ approveHashes: [hintedHash(stopped)] });
      expect(result).toMatchObject({ stackApplied: true, stackPlanHash: hintedHash(stopped) });
      expect(appStack(s)?.Env.some((entry) => entry.name === "OPSCREW_ORIGIN_TLS")).toBe(true);
      expect(await s.git(s.root, "show", `HEAD:${STACK_TEMPLATE}`)).toBe(template.trimEnd());
    });

    it("an approving run with no origin TLS change applies the stack plan it was shown, as before", async () => {
      const approved: string[] = [];
      let scripted = false;
      const s = await setup({
        plan: proxied(),
        answer: (request) => !scripted || byHash(approved)(request),
      });
      await s.run();
      s.github.openPull = OPEN_PULL;
      const rotated = fakeSecret("stripe-live-key", "rotated");
      await writeFile(join(s.root, "production.env"), `STRIPE_SECRET_KEY=${rotated}\n`);
      scripted = true;
      const planned = await s.run({ planOnly: true });
      expect(planned.cloudflarePlanHash).toBeUndefined();
      const shown = planned.stackPlanHash as string;

      approved.push(shown);
      s.handler.requests.length = 0;
      s.deps.reporter.lines.length = 0;
      const result = await s.run({ approveHashes: [shown] });
      expect(result).toMatchObject({ stackApplied: true, stackPlanHash: shown });
      expect(kinds(s)).not.toContain("cloudflare-apply");
      expect(kinds(s)).not.toContain("repo-write");
      expect(s.deps.reporter.text()).not.toContain(SCRIPTS_LINE);
      expect(s.zone.originCertificates).toHaveLength(1);
      expect(appStack(s)?.Env.find((entry) => entry.name === "STRIPE_SECRET_KEY")?.value).toBe(
        rotated,
      );
    });

    it("--plan-only says the stack plan follows exactly when the Cloudflare plan changes the stack Caddy's origin TLS", async () => {
      const approved: string[] = [];
      let scripted = false;
      const s = await setup({
        plan: proxied(),
        answer: (request) => !scripted || byHash(approved)(request),
      });
      // A first origin certificate and client certificate: the stack plan follows.
      const first = await s.run({ planOnly: true });
      expect(first).toMatchObject({ stackFollowsOriginTls: true });
      expect(s.deps.reporter.text()).toContain(FOLLOWS_NOTE);

      // Once set up, a Cloudflare plan without new origin TLS for the stack: the hostname's origin
      // pull setting turned back on (the site already requires the client certificate for it) and
      // the zone's minimum TLS raised again. The stack plan (a rotated secret) comes with it.
      await s.run();
      s.github.openPull = OPEN_PULL;
      const setting = s.zone.hostnameAop.get("shop.example.com");
      if (setting === undefined) throw new Error("no origin pull setting");
      setting.enabled = false;
      s.zone.minTls.value = "1.0";
      const rotated = fakeSecret("stripe-live-key", "rotated");
      await writeFile(join(s.root, "production.env"), `STRIPE_SECRET_KEY=${rotated}\n`);
      scripted = true;
      s.deps.reporter.lines.length = 0;
      const again = await s.run({ planOnly: true });
      const output = s.deps.reporter.text();
      const cloudflare = again.cloudflarePlanHash as string;
      const shown = again.stackPlanHash as string;
      expect(cloudflare).toMatch(/^[0-9a-f]{64}$/);
      expect(output).toContain("Turn on this app's client certificate for shop.example.com");
      expect(output).toContain("Raise the zone's minimum TLS version from 1.0 to 1.2");
      expect(again.stackFollowsOriginTls).toBeUndefined();
      expect(shown).toMatch(/^[0-9a-f]{64}$/);
      expect(output).not.toContain(FOLLOWS_NOTE);

      // Approving both applies both: the stack plan is the one shown, with no stop.
      approved.push(cloudflare, shown);
      s.deps.reporter.lines.length = 0;
      const result = await s.run({ approveHashes: [cloudflare, shown] });
      expect(result).toMatchObject({
        cloudflarePlanHash: cloudflare,
        stackApplied: true,
        stackPlanHash: shown,
      });
      expect(s.zone.hostnameAop.get("shop.example.com")?.enabled).toBe(true);
      expect(s.zone.minTls.value).toBe("1.2");
      expect(s.deps.reporter.text()).not.toContain(SCRIPTS_LINE);
    });

    it("with a Cloudflare root whose infrastructure plan makes no tunnel, the stack plan follows the Cloudflare plan's origin certificate", async () => {
      // Set up with Cloudflare redeploys and the domain DNS only, then behind Cloudflare's proxy.
      const s = await setup({
        plan: portainerPlan({ web: { mode: "caddy" }, redeploy: "cloudflare" }),
        changes: WEBHOOK_TUNNEL,
        env: { CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token") },
      });
      await s.run();
      s.github.openPull = OPEN_PULL;
      const current = await readArtifact("plan", s.deps.paths.files.plan);
      await writeArtifact("plan", s.deps.paths.files.plan, {
        ...current,
        dns: { ...current.dns, proxied: true },
      });
      // A new DNS record and no new tunnel: the stack plan has every token it needs.
      s.engine.scenario.changes = [
        tunnelChange("portainer_tunnel", "cloudflare_dns_record", "route"),
      ];
      s.deps.reporter.lines.length = 0;
      const planned = await s.run({ planOnly: true });
      expect(planned.planHash).toMatch(/^[0-9a-f]{64}$/);
      expect(planned.cloudflarePlanHash).toMatch(/^[0-9a-f]{64}$/);
      expect(planned).toMatchObject({ stackFollowsOriginTls: true });
      expect(planned.stackPlanHash).toBeUndefined();
      const output = s.deps.reporter.text();
      expect(output).toContain(FOLLOWS_NOTE);
      expect(output).not.toContain("because it needs the Cloudflare Tunnel's token");
      // What the CLI and opscrew_plan say, with the saved infrastructure plan beside it.
      expect(stackFollowsReason(planned, true)).toBe(
        "this Cloudflare plan is applied, because the stack's Caddy needs the origin certificate it creates",
      );
    });

    it("a refused file write after the Cloudflare apply says what is applied and that the next run continues", async () => {
      const s = await setup({
        plan: proxied(),
        answer: (request) => request.kind !== "repo-write",
      });
      const error = (await s.run().catch((e: unknown) => e)) as OpsCrewError;
      expect(error.code).toBe("APPROVAL_REFUSED");
      const cloudflare = s.handler.requests.find((r) => r.kind === "cloudflare-apply")?.planHash;
      expect(error.message).toBe(
        `OpsCrew applied the Cloudflare changes you approved (Cloudflare plan ${cloudflare}); it wrote no files and changed nothing in your Portainer. Run \`opscrew provision\` again to continue from there.`,
      );
      expect(s.zone.originCertificates).toHaveLength(1);
      expect(s.fake.mutations()).toEqual([]);
    });

    it("through opscrew_apply (its hashes, the user's dialogs) the new stack plan gets its own dialog; declined, nothing in Portainer changes", async () => {
      const given: { cloudflare?: string } = {};
      const dialogs: ApprovalRequest[] = [];
      let accept = false;
      const s = await setup({
        plan: proxied(),
        // opscrew_apply's gate: a Cloudflare plan only with the cloudflarePlanHash opscrew_plan
        // returned; every other plan in a dialog of the user's.
        answer: (request) => {
          if (request.kind === "cloudflare-apply") return request.planHash === given.cloudflare;
          if (request.kind === "stack-apply") {
            dialogs.push(request);
            return accept;
          }
          return true;
        },
      });
      // opscrew_plan returns only the Cloudflare plan and says why the stack plan follows; then
      // opscrew_apply with its cloudflarePlanHash.
      const planned = await s.run({ planOnly: true });
      given.cloudflare = planned.cloudflarePlanHash as string;
      expect(planned.stackPlanHash).toBeUndefined();
      expect(stackFollowsReason(planned, false)).toBe(
        "this Cloudflare plan is applied, because the stack's Caddy needs the origin certificate it creates",
      );
      const declined = (await s
        .run({ approveHashes: [given.cloudflare] })
        .catch((e: unknown) => e)) as OpsCrewError;
      expect(declined.code).toBe("APPROVAL_REFUSED");
      expect(s.zone.originCertificates).toHaveLength(1);
      const dialog = dialogs.at(-1);
      expect(dialogs).toHaveLength(1);
      expect(dialog?.planHash).toMatch(/^[0-9a-f]{64}$/);
      expect(dialog?.details).toContain(`Stack plan hash: ${dialog?.planHash}`);
      expect(s.fake.mutations()).toEqual([]);

      // opscrew_plan again returns that stack plan, and the user approves it in its dialog.
      const again = await s.run({ planOnly: true });
      expect(again.cloudflarePlanHash).toBeUndefined();
      expect(again.stackPlanHash).toBe(dialog?.planHash);
      accept = true;
      const result = await s.run({ approveHashes: [again.stackPlanHash as string] });
      expect(result).toMatchObject({ stackApplied: true, stackPlanHash: dialog?.planHash });
      expect(appStack(s)?.Env.some((entry) => entry.name === "OPSCREW_ORIGIN_TLS")).toBe(true);
    });

    it("asks for the recovery copy's first key through the run's recovery options", async () => {
      const s = await setup({ plan: proxied() });
      const asked: string[] = [];
      await s.run({
        recovery: {
          keyOut: async () => {
            asked.push("keyOut");
            return undefined;
          },
        },
      });
      expect(asked).toEqual(["keyOut"]);
    });
  },
);
