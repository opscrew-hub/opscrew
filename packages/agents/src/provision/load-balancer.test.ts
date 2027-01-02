// Feature 058 Wave A: two-run managed cloud load balancer cutover in `runProvision`
// (`to-managed`: Run 1 prepare -> deploy -> Run 2 health/HTTPS gate -> active;
//  `to-edge`: Run 1 rollback -> deploy + DNS TTL -> Run 2 edge destroy + cert delete).
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { type AppRecord, HostFactsSchema, LB_PRIVATE_INTERFACE } from "@opscrew/connector-ssh-host";
import {
  type ApprovalRequest,
  type AppServer,
  CLOUD_PROVIDER_DECLARATIONS,
  type LoadBalancerApi,
  type LoadBalancerHealth,
  type ServerSnapshotApi,
} from "@opscrew/contracts";
import {
  findExecutable,
  generateP256,
  OpsCrewError,
  selfSignedClientCertificate,
} from "@opscrew/core";
import { fakeSecret, fakeToken } from "@opscrew/core/testing";
import { serverResourceAddress } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { describe, expect, it, vi } from "vitest";
import { recordTeardown } from "../destroy/common";
import { generatedValuesFile, recordGeneratedEntries } from "../shared/app-secrets";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  FakeHostServer,
  fakeCloudflare,
  fakeSharedCloudflare,
  freshFacts,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  SERVER_IPV6,
  secondAppRecord,
  testPlan,
  writeFakeState,
} from "../testing";
import { firstAppLook } from "../testing/other-apps";
import { type LoadBalancerHttpsProbeInput, replacedRuleNotes } from "./load-balancer";
import { runProvision } from "./run";
import { recordExtraServers } from "./servers";
import type { ProvisionServices } from "./types";

/** The copies the autoscaler keeps stopped. */
const scaledIn = vi.hoisted(() => new Set<string>());
vi.mock("../scaling/copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../scaling/copies")>()),
  scaledInCopies: async () => [...scaledIn],
}));

const STRIPE = fakeSecret("stripe-live-key");
const HCLOUD = fakeSecret("hcloud-token");
const DO_TOKEN = fakeSecret("digitalocean-token");
const WG_KEY = (n: number) => `${String(n).repeat(42)}A=`;

interface LbPlanOptions {
  kind: "provider" | "edge";
  provider?: CloudProvider;
  httpAllowedFrom?: "edge" | "any";
  deploymentLb?: {
    id?: string;
    stage: "prepare" | "active" | "rollback";
    certificateId?: string;
    certificateName?: string;
    certificateSha256?: string;
    serverPrivateIps?: Record<string, string>;
    rollbackAt?: string;
    size?: string;
    policy?: "round_robin" | "least_conn" | "ip_hash";
    healthGate?: "prepare" | "active";
    unfinished?: true;
  };
  /** A second copy beside web2. */
  web3?: boolean;
}

function lbPlan(options: LbPlanOptions) {
  const provider = options.provider ?? "hetzner";
  const { samples } = cloudProvider(provider);
  const sampleTarget = {
    provider,
    mode: "vps-compose" as const,
    location: samples.location,
    serverType: samples.serverType,
    backups: false,
  };
  const other = provider !== "hetzner" && provider !== "digitalocean";
  const base = testPlan({ domain: "shop.example.com", deployed: true });
  const defaultHttpAllowed =
    options.httpAllowedFrom ??
    (options.kind === "provider" && provider === "hetzner" ? "any" : "edge");
  return DeployPlanSchema.parse({
    ...base,
    ...(provider === "digitalocean"
      ? {
          target: {
            provider: "digitalocean",
            mode: "vps-compose",
            location: "fra1",
            serverType: "s-1vcpu-2gb",
            backups: false,
            edge: "caddy",
          },
        }
      : other
        ? { target: { ...sampleTarget, edge: "caddy" } }
        : {}),
    dns: { ...base.dns, provider: "cloudflare", proxied: true },
    security: {
      ...base.security,
      httpAllowedFrom: defaultHttpAllowed,
    },
    app: { ...base.app, servers: options.web3 === true ? ["web2", "web3"] : ["web2"] },
    servers: (options.web3 === true ? ["web2", "web3"] : ["web2"]).map((name) => ({
      name,
      target: other
        ? sampleTarget
        : provider === "digitalocean"
          ? {
              provider: "digitalocean",
              mode: "vps-compose",
              location: "fra1",
              serverType: "s-1vcpu-2gb",
              backups: false,
            }
          : {
              provider: "hetzner",
              mode: "vps-compose",
              location: "nbg1",
              serverType: "cx23",
              backups: false,
            },
    })),
    scaling: {
      loadBalancer:
        options.kind === "provider"
          ? {
              kind: "provider",
              policy: "least_conn",
              ...(other ? {} : { size: provider === "digitalocean" ? "1" : "lb11" }),
            }
          : { kind: "edge", policy: "least_conn" },
    },
    deployment: {
      ...base.deployment,
      ...(options.deploymentLb !== undefined ? { loadBalancer: options.deploymentLb } : {}),
    },
    network: {
      range: "10.200.4.0/24",
      members: [
        { name: APP_SERVER, address: "10.200.4.1", port: 51820, publicKey: WG_KEY(1) },
        { name: "web2", address: "10.200.4.2", port: 51820, publicKey: WG_KEY(2) },
        ...(options.web3 === true
          ? [{ name: "web3", address: "10.200.4.3", port: 51820, publicKey: WG_KEY(5) }]
          : []),
      ],
    },
  });
}

function recordingEngine(
  root: string,
  planDir: string,
  runtimeDir: string,
  options: { destroysLb?: boolean; hasAppliedState?: boolean; noInfraChanges?: boolean } = {},
) {
  const snapshots: Array<{
    mainTf: string;
    tfvars: string;
    caddy: string;
    appCompose: string;
    copyCompose: string;
    hasDestroy: boolean;
    env: Record<string, string | undefined>;
  }> = [];
  let planNumber = 0;
  const outputs = {
    server_ipv4: SERVER_IPV4,
    server_ipv6: SERVER_IPV6,
    server_id: "101",
    server_name: "shop",
    url: "https://shop.example.com",
    load_balancer_id: "8801",
    private_interfaces: { app: "fa:16:3e:00:00:01", web2: "fa:16:3e:00:00:02" },
    private_addresses: { app: "192.168.140.7", web2: "192.168.141.8" },
    load_balancer_ipv4: "198.51.100.88",
    load_balancer_ipv6: "2001:db8:88::1",
    extra_servers: {
      web2: { ipv4: "198.51.100.20", ipv6: "2001:db8:20::1", id: "102", name: "shop-web2" },
    },
  };
  const base = new FakeEngine({ outputs });
  if (options.hasAppliedState === true) {
    base.output = async () => outputs;
  }
  const origPlan = base.plan.bind(base);
  base.plan = async (dir, planFile, opts) => {
    planNumber += 1;
    const mainTf = await readFile(join(root, planDir, "main.tf"), "utf8");
    const tfvars = await readFile(join(root, planDir, "terraform.tfvars.json"), "utf8");
    const caddy = await readFile(join(root, runtimeDir, "edge/sites/shop.caddy"), "utf8");
    const appCompose = await readFile(join(root, runtimeDir, "compose.yaml"), "utf8");
    const copyCompose = await readFile(join(root, runtimeDir, "servers/web2/compose.yaml"), "utf8");
    const hasDestroy = options.destroysLb === true && !mainTf.includes('module "load_balancer"');
    snapshots.push({
      mainTf,
      tfvars,
      caddy,
      appCompose,
      copyCompose,
      hasDestroy,
      env: { ...(opts?.env ?? {}) },
    });
    const summary = await origPlan(dir, planFile, opts);
    if (options.noInfraChanges === true) {
      return {
        ...summary,
        hasDestroy: false,
        changes: [],
        counts: { create: 0, update: 0, delete: 0, replace: 0 },
      };
    }
    if (hasDestroy) {
      return {
        ...summary,
        hasDestroy: true,
        changes: [
          {
            address: "module.load_balancer.hcloud_load_balancer.app",
            type: "hcloud_load_balancer",
            name: "app",
            provider: "hetzner",
            action: "delete",
          },
        ],
        counts: { create: 0, update: 0, delete: 1, replace: 0 },
      };
    }
    return {
      ...summary,
      changes: [
        ...summary.changes,
        {
          address: `module.step_${planNumber}.resource`,
          type: "hcloud_load_balancer",
          name: `step_${planNumber}`,
          provider: "hetzner",
          action: planNumber === 1 ? "create" : "update",
        },
      ],
    };
  };
  return { engine: base, snapshots };
}

/** What a plan of `mainTf` says of UpCloud's two running servers, whose firewall is their own. */
function runningUpcloudServers(mainTf: string, tfvars: string) {
  const modules = mainTf.split(/^module "/m).slice(1);
  const calls = modules.flatMap((text) => {
    const name = text.slice(0, text.indexOf('"'));
    if (!/^server(_web2)?$/.test(name)) return [];
    const value = (argument: string) =>
      new RegExp(`^  ${argument} += (.+)$`, "m").exec(text)?.[1] ?? "";
    const constant = (argument: string) =>
      value(argument) === ""
        ? {}
        : { [argument]: { constant_value: JSON.parse(value(argument)) as unknown } };
    const expressions = {
      ...constant("web"),
      ...constant("wireguard_port"),
      ...constant("load_balancer_cidr"),
    };
    return [{ name, expressions, address: `module.${name}.upcloud_server.this` }];
  });
  const server = (address: string) => ({ address, type: "upcloud_server", name: "this" });
  const values = {
    hostname: "shop",
    firewall: false,
    login: [{ keys: ["ssh-ed25519 AAAA shop"] }],
    user_data: [
      "# opscrew-server-firewall: the first step",
      "type filter hook input priority filter; policy drop;",
    ].join("\n"),
  };
  return {
    format_version: "1.2",
    variables: Object.fromEntries(
      Object.entries(JSON.parse(tfvars) as Record<string, unknown>).map(([name, value]) => [
        name,
        { value },
      ]),
    ),
    configuration: {
      root_module: {
        module_calls: Object.fromEntries(
          calls.map(({ name, expressions }) => [name, { expressions }]),
        ),
      },
    },
    planned_values: {
      root_module: {
        child_modules: calls.map(({ name, address }) => ({
          address: `module.${name}`,
          resources: [{ ...server(address), mode: "managed", values }],
        })),
      },
    },
    resource_changes: calls.map(({ address }) => ({
      ...server(address),
      change: { actions: ["no-op"], before: values, after: values },
    })),
  };
}

/** The addresses of the plan's servers in the infrastructure's state. */
const stateOf = (plan: DeployPlan) =>
  [APP_SERVER, ...(plan.servers ?? []).map(({ name }) => name)].flatMap(
    (name) => serverResourceAddress(plan, name) ?? [],
  );

/** The outputs an earlier run left of the plan's other servers. */
const extraOutputs = ({ servers = [] }: Pick<DeployPlan, "servers">) => ({
  extra_servers: Object.fromEntries(
    servers.map(({ name }, index) => [
      name,
      {
        ipv4: `198.51.100.2${index}`,
        ipv6: `2001:db8:2${index}::1`,
        id: `10${index + 2}`,
        name: `shop-${name}`,
      },
    ]),
  ),
});

async function setupLbProvision(
  plan: ReturnType<typeof lbPlan>,
  options: {
    healthImpl?: (id: string, callIndex: number) => Promise<LoadBalancerHealth>;
    probeImpl?: (input: LoadBalancerHttpsProbeInput) => Promise<void>;
    portBoundImpl?: (server: string, ip: string, port: number) => Promise<boolean>;
    detectPublicIpv4?: () => Promise<string | undefined>;
    destroysLb?: boolean;
    noInfraChanges?: boolean;
    now?: Date;
    minRollbackWaitMs?: number;
    otherAppRecords?: readonly AppRecord[];
    approveImpl?: (req: ApprovalRequest) => boolean;
  } = {},
) {
  const project = await createProject(plan);
  await writeFile(join(project.root, "production.env"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
  const { engine, snapshots } = recordingEngine(project.root, plan.infra.dir, "opscrew/runtime", {
    ...options,
    hasAppliedState:
      plan.deployment.loadBalancer?.id !== undefined || options.noInfraChanges === true,
  });
  const github = new FakeGitHub();
  const handler = new ScriptedApprovalHandler((req) =>
    options.approveImpl ? options.approveImpl(req) : true,
  );
  const zone = new FakeZone();
  const healthCalls: string[] = [];
  const uploadedCerts: Array<Parameters<NonNullable<LoadBalancerApi["uploadCertificate"]>>[0]> = [];
  const deletedCerts: string[] = [];
  const probeCalls: LoadBalancerHttpsProbeInput[] = [];
  let currentNow = options.now ?? new Date("2026-12-03T12:00:00.000Z");

  const deps = await createTestPhaseDeps({
    root: project.root,
    env: {
      ...process.env,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      HCLOUD_TOKEN: HCLOUD,
      DIGITALOCEAN_TOKEN: DO_TOKEN,
      SCW_ACCESS_KEY: fakeToken("SCW{{upper:17}}", "lb"),
      SCW_SECRET_KEY: fakeToken("{{hex:32}}", "lb-scw"),
      SCW_DEFAULT_PROJECT_ID: "11111111-2222-4333-8444-777777777777",
      LINODE_TOKEN: fakeToken("{{hex:64}}", "lb-linode"),
      UPCLOUD_TOKEN: fakeToken("{{hex:32}}", "lb-upcloud"),
      OVH_ENDPOINT: "ovh-eu",
      OVH_CLIENT_ID: fakeToken("{{hex:16}}", "lb-ovh-id"),
      OVH_CLIENT_SECRET: fakeToken("{{hex:32}}", "lb-ovh"),
      OVH_CLOUD_PROJECT_SERVICE: fakeToken("{{hex:32}}", "lb-ovh-project"),
      CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token"),
      OPSCREW_APP_ENV_FILE: "production.env",
    },
    clock: { now: () => currentNow },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  await recordGeneratedEntries(deps, "network", {
    app: WG_KEY(3),
    web2: WG_KEY(4),
    web3: WG_KEY(6),
  });
  const look = await firstAppLook(deps.paths, options.otherAppRecords ?? []);
  const serverHost = new FakeHostServer(HostFactsSchema.parse(freshFacts()));
  const services: ProvisionServices = {
    otherApps: { inspect: look.inspect },
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    loadBalancers: {
      health: async (id) => {
        healthCalls.push(id);
        if (options.healthImpl) return options.healthImpl(id, healthCalls.length);
        return {
          id,
          status: "running",
          allHealthy: true,
          targets: [
            { targetId: "101", healthy: true, status: "healthy" },
            { targetId: "102", healthy: true, status: "healthy" },
          ],
        };
      },
      uploadCertificate: async (input) => {
        uploadedCerts.push(input);
        return { id: "cert-99", name: input.name };
      },
      deleteCertificate: async (idOrName) => {
        deletedCerts.push(idOrName);
        return true;
      },
    },
    probeLoadBalancerHttps: async (input) => {
      probeCalls.push(input);
      if (options.probeImpl) return options.probeImpl(input);
    },
    ...(options.detectPublicIpv4 !== undefined
      ? { detectPublicIpv4: options.detectPublicIpv4 }
      : {}),
    checkLoadBalancerPortBound: options.portBoundImpl ?? (async () => false),
    ...(options.minRollbackWaitMs !== undefined
      ? { loadBalancerMinRollbackWaitMs: options.minRollbackWaitMs }
      : {}),
    loadBalancerHealthPollMs: 1,
    loadBalancerHealthTimeoutMs: 500,
    cloudflare: fakeCloudflare(),
    sharedCloudflare: fakeSharedCloudflare(zone),
    github,
    tcpConnect: async () => true,
    remote: readyRemote,
    serverHost,
    sleep: async () => undefined,
  };
  return {
    ...project,
    plan,
    deps,
    engine,
    snapshots,
    handler,
    services,
    serverHost,
    healthCalls,
    uploadedCerts,
    deletedCerts,
    probeCalls,
    setNow: (next: Date) => {
      currentNow = next;
    },
  };
}

describe.skipIf(!findExecutable("git"))(
  "two-run managed load balancer cutover in runProvision",
  () => {
    it("runs to-managed across TWO provision runs: Run 1 prepares LB + cert + lb-private filter + Compose :18090, Run 2 waits through unknown health + HTTPS probe then cuts over DNS", async () => {
      const ctx = await setupLbProvision(lbPlan({ kind: "provider" }), {
        healthImpl: async (id, call) => ({
          id,
          status: "running",
          allHealthy: call >= 2,
          targets: [
            { targetId: "101", healthy: true, status: "healthy" },
            {
              targetId: "102",
              healthy: call >= 2,
              status: call >= 2 ? "healthy" : "unknown",
            },
          ],
        }),
      });

      // Run 1: prepare (creates LB, uploads origin cert via API, installs lb-private DOCKER-USER
      // filter, renders Compose publishing :18090; NEVER checks LB health before deploy!).
      const run1 = await runProvision(ctx.deps, {
        services: ctx.services,
        push: false,
        secrets: false,
      });
      expect(run1.applied).toBe(true);
      expect(ctx.healthCalls).toEqual([]);
      expect(ctx.probeCalls).toEqual([]);
      expect(ctx.uploadedCerts).toHaveLength(1);
      expect(ctx.uploadedCerts[0]?.name).toBe("shop-lb-origin");
      expect(ctx.uploadedCerts[0]?.certificate).toContain("BEGIN CERTIFICATE");
      expect(ctx.uploadedCerts[0]?.privateKey).toContain("BEGIN PRIVATE KEY");

      // Private key NEVER leaked into Terraform files or approval text.
      expect(ctx.snapshots).toHaveLength(1);
      expect(ctx.snapshots[0]?.mainTf).toContain('module "load_balancer"');
      expect(ctx.snapshots[0]?.mainTf).not.toContain("PRIVATE KEY");
      expect(ctx.snapshots[0]?.mainTf).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);
      expect(ctx.snapshots[0]?.mainTf).not.toContain("module.load_balancer.load_balancer_ipv4");
      expect(ctx.snapshots[0]?.caddy).toContain("10.200.4.2:18090");
      expect(ctx.snapshots[0]?.appCompose).toContain("10.10.1.10:18090:80");
      expect(ctx.snapshots[0]?.copyCompose).toContain("10.10.1.11:18090:80");
      for (const req of ctx.handler.requests) {
        expect(req.details).not.toContain("PRIVATE KEY");
      }
      // Prepare infrastructure approval includes the Cloudflare Origin CA certificate details.
      const prepareApproval = ctx.handler.requests.find((r) =>
        r.details.includes("Managed load balancer cutover run 1 of 2 (prepare)"),
      );
      expect(prepareApproval?.details).toContain(
        'Cloudflare Origin CA certificate: "shop-lb-origin" (id cert-99)',
      );
      expect(prepareApproval?.details).toContain("Certificate SHA-256:");

      // Hetzner lb-private DOCKER-USER host filter was applied on both app and web2.
      const lbFilterSteps = ctx.serverHost.applies
        .flatMap((a) => a.plan.steps)
        .filter((s) => s.id === "network-filter" && s.params.interface === LB_PRIVATE_INTERFACE);
      expect(lbFilterSteps).toHaveLength(2);
      expect(lbFilterSteps.map((s) => s.params.address).sort()).toEqual([
        "10.10.1.10",
        "10.10.1.11",
      ]);
      expect(lbFilterSteps.every((s) => s.params.rules === "18090=10.10.1.2")).toBe(true);

      // plan.yaml persisted stage "prepare", cert ID/name, and stable private IPs — NEVER public ipv4!
      const afterRun1 = await readArtifact("plan", ctx.deps.paths.files.plan);
      expect(afterRun1.deployment.loadBalancer).toEqual({
        id: "8801",
        stage: "prepare",
        certificateId: "cert-99",
        certificateName: "shop-lb-origin",
        certificateSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" },
        size: "lb11",
        policy: "least_conn",
      });
      expect("ipv4" in (afterRun1.deployment.loadBalancer ?? {})).toBe(false);

      // Run 2 (after deploy binds :18090): waits through "unknown" -> "healthy", runs HTTPS origin
      // probe pinned to ORIGIN_TLS_CERT, does not re-upload cert, and cuts DNS over to LB.
      const run2 = await runProvision(ctx.deps, {
        services: ctx.services,
        push: false,
        secrets: false,
      });
      expect(run2.applied).toBe(true);
      expect(ctx.uploadedCerts).toHaveLength(1);
      expect(ctx.healthCalls).toEqual(["8801", "8801"]);
      expect(ctx.probeCalls).toHaveLength(1);
      expect(ctx.probeCalls[0]).toMatchObject({
        ip: "198.51.100.88",
        domain: "shop.example.com",
        healthPath: "/api/health",
        requiredSuccesses: 3,
      });
      expect(ctx.probeCalls[0]?.expectedCertPem).toContain("BEGIN CERTIFICATE");

      expect(ctx.snapshots).toHaveLength(2);
      expect(ctx.snapshots[1]?.mainTf).toMatch(
        /ipv4\s+=\s+module\.load_balancer\.load_balancer_ipv4/,
      );
      expect(ctx.snapshots[1]?.caddy).not.toContain("10.200.4.2:18090");

      const afterRun2 = await readArtifact("plan", ctx.deps.paths.files.plan);
      expect(afterRun2.deployment.loadBalancer?.stage).toBe("active");
    });

    it("shows the private network's host plans in a plan-only run, which applies none of them", async () => {
      const ctx = await setupLbProvision(
        lbPlan({
          kind: "provider",
          deploymentLb: {
            id: "8801",
            stage: "active",
            certificateId: "cert-99",
            certificateName: "shop-lb-origin",
            serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" },
          },
        }),
        { noInfraChanges: true },
      );
      const options = { services: ctx.services, push: false, secrets: false };
      const filterHashes = (from: number) =>
        ctx.serverHost.applies
          .slice(from)
          .filter(({ plan }) =>
            plan.steps.some((step) => step.params.interface === LB_PRIVATE_INTERFACE),
          )
          .map(({ options: { approvedHash } }) => approvedHash);
      // This run also records the servers' addresses and host keys, which a plan-only run needs.
      await runProvision(ctx.deps, options);
      expect(filterHashes(0)).toHaveLength(2);

      const before = {
        applies: ctx.serverHost.applies.length,
        requests: ctx.handler.requests.length,
      };
      const planned = await runProvision(ctx.deps, { ...options, planOnly: true });
      expect(ctx.serverHost.applies).toHaveLength(before.applies);
      expect(
        ctx.handler.requests.slice(before.requests).filter(({ kind }) => kind !== "repo-write"),
      ).toEqual([]);

      await runProvision(ctx.deps, options);
      const asked = filterHashes(before.applies);
      expect(asked).toHaveLength(2);
      expect(planned.serverHostPlanHashes).toEqual(expect.arrayContaining(asked));
    });

    it("refuses DNS cutover on Run 2 when a target is unhealthy or HTTPS probe fails, keeping stage prepare", async () => {
      const unhealthy = await setupLbProvision(
        lbPlan({
          kind: "provider",
          deploymentLb: {
            id: "8801",
            stage: "prepare",
            certificateId: "cert-99",
            certificateName: "shop-lb-origin",
            serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" },
          },
        }),
        {
          healthImpl: async (id) => ({
            id,
            status: "running",
            allHealthy: false,
            targets: [
              { targetId: "101", healthy: true, status: "healthy" },
              { targetId: "102", healthy: false, status: "unhealthy" },
            ],
          }),
        },
      );
      const err1 = await runProvision(unhealthy.deps, {
        services: unhealthy.services,
        push: false,
        secrets: false,
      }).catch((e: unknown) => e);
      expect(err1).toBeInstanceOf(OpsCrewError);
      expect((err1 as OpsCrewError).code).toBe("PHASE_PRECONDITION");
      expect((err1 as OpsCrewError).message).toContain("102 (unhealthy)");
      expect(unhealthy.snapshots).toHaveLength(0);

      // Even when provider API reports allHealthy (e.g. DigitalOcean), failing HTTPS origin probe blocks cutover.
      const badHttps = await setupLbProvision(
        lbPlan({
          kind: "provider",
          deploymentLb: {
            id: "8801",
            stage: "prepare",
            certificateId: "cert-99",
            certificateName: "shop-lb-origin",
            serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" },
          },
        }),
        {
          probeImpl: async () => {
            throw new OpsCrewError(
              "PHASE_PRECONDITION",
              "Direct HTTPS probe to managed load balancer 198.51.100.88 failed (HTTP 502). DNS remains on the front server.",
            );
          },
        },
      );
      const err2 = await runProvision(badHttps.deps, {
        services: badHttps.services,
        push: false,
        secrets: false,
      }).catch((e: unknown) => e);
      expect(err2).toBeInstanceOf(OpsCrewError);
      expect((err2 as OpsCrewError).message).toContain("HTTP 502");
      expect(badHttps.snapshots).toHaveLength(0);
    });

    it("runs to-edge removal across TWO runs: rollback unbinds :18090 while keeping LB, then edge enforces DNS TTL + port-unbound before destroying LB & cert", async () => {
      let portBound = true;
      const ctx = await setupLbProvision(
        lbPlan({
          kind: "edge",
          deploymentLb: {
            id: "8801",
            stage: "active",
            certificateId: "cert-99",
            certificateName: "shop-lb-origin",
            serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" },
            size: "lb11",
            policy: "least_conn",
          },
        }),
        {
          destroysLb: true,
          portBoundImpl: async (server) => portBound && server === "web2",
          now: new Date("2026-12-03T12:00:00.000Z"),
        },
      );

      // Run 1: rollback restores DNS + front-server balancing, keeps module.load_balancer alive,
      // and drops :18090 from Compose so the user's deploy unbinds it before hcloud_network is destroyed.
      const run1 = await runProvision(ctx.deps, {
        services: ctx.services,
        push: false,
        secrets: false,
      });
      expect(run1.applied).toBe(true);
      expect(ctx.snapshots).toHaveLength(1);
      expect(ctx.snapshots[0]?.mainTf).toContain('module "load_balancer"');
      expect(ctx.snapshots[0]?.mainTf).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);
      expect(ctx.snapshots[0]?.caddy).toContain("10.200.4.2:18090");
      expect(ctx.snapshots[0]?.appCompose).not.toContain(":18090:80");
      expect(ctx.snapshots[0]?.copyCompose).not.toContain("10.10.1.11:18090:80");
      expect(ctx.deletedCerts).toEqual([]);

      const afterRollback = await readArtifact("plan", ctx.deps.paths.files.plan);
      expect(afterRollback.deployment.loadBalancer?.stage).toBe("rollback");
      expect(afterRollback.deployment.loadBalancer?.rollbackAt).toBe("2026-12-03T12:00:00.000Z");

      // Run 2a: too soon (60s < 300s DNS TTL) -> refuses cleanly.
      ctx.setNow(new Date("2026-12-03T12:01:00.000Z"));
      const tooSoon = await runProvision(ctx.deps, {
        services: ctx.services,
        push: false,
        secrets: false,
      }).catch((e: unknown) => e);
      expect(tooSoon).toBeInstanceOf(OpsCrewError);
      expect((tooSoon as OpsCrewError).message).toContain("240s remaining");

      // Run 2b: after 300s, while :18090 is still bound on web2 -> refuses cleanly.
      ctx.setNow(new Date("2026-12-03T12:06:00.000Z"));
      const stillBound = await runProvision(ctx.deps, {
        services: ctx.services,
        push: false,
        secrets: false,
      }).catch((e: unknown) => e);
      expect(stillBound).toBeInstanceOf(OpsCrewError);
      expect((stillBound as OpsCrewError).message).toContain("web2 (10.10.1.11:18090)");

      // Run 2c: after deploy unbinds :18090 -> destroys LB, removes lb-private filter, deletes cert, clears plan.
      portBound = false;
      const run2 = await runProvision(ctx.deps, {
        services: ctx.services,
        push: false,
        secrets: false,
      });
      expect(run2.applied).toBe(true);
      expect(ctx.snapshots).toHaveLength(2);
      expect(ctx.snapshots[1]?.mainTf).not.toContain('module "load_balancer"');
      expect(ctx.snapshots[1]?.hasDestroy).toBe(true);
      expect(ctx.deletedCerts).toEqual(["cert-99"]);

      const removalSteps = ctx.serverHost.applies
        .flatMap((a) => a.plan.steps)
        .filter(
          (s) =>
            s.id === "network-filter" &&
            s.params.interface === LB_PRIVATE_INTERFACE &&
            s.params.remove === true,
        );
      expect(removalSteps).toHaveLength(2);

      const afterEdge = await readArtifact("plan", ctx.deps.paths.files.plan);
      expect(afterEdge.deployment.loadBalancer).toBeUndefined();
    });

    it("treats abandoning a prepared LB before active as rollback -> edge across two runs (no Hetzner :18090 deadlock)", async () => {
      let portBound = true;
      const ctx = await setupLbProvision(
        lbPlan({
          kind: "edge",
          deploymentLb: {
            id: "8801",
            stage: "prepare",
            certificateId: "cert-99",
            certificateName: "shop-lb-origin",
            serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" },
            size: "lb11",
            policy: "least_conn",
          },
        }),
        {
          destroysLb: true,
          portBoundImpl: async () => portBound,
          now: new Date("2026-12-03T12:00:00.000Z"),
        },
      );

      // Run 1: leaving from prepare runs rollback (keeps LB/network alive while pushing Compose without :18090).
      const run1 = await runProvision(ctx.deps, {
        services: ctx.services,
        push: false,
        secrets: false,
      });
      expect(run1.applied).toBe(true);
      expect(ctx.snapshots).toHaveLength(1);
      expect(ctx.snapshots[0]?.mainTf).toContain('module "load_balancer"');
      expect(ctx.snapshots[0]?.appCompose).not.toContain(":18090:80");
      expect(ctx.snapshots[0]?.copyCompose).not.toContain("10.10.1.11:18090:80");
      expect(ctx.deletedCerts).toEqual([]);
      const afterRollback = await readArtifact("plan", ctx.deps.paths.files.plan);
      expect(afterRollback.deployment.loadBalancer?.stage).toBe("rollback");

      // Run 2: once TTL elapses and deploy unbinds :18090, edge destroys LB/network, removes filter, and deletes cert.
      ctx.setNow(new Date("2026-12-03T12:06:00.000Z"));
      portBound = false;
      const run2 = await runProvision(ctx.deps, {
        services: ctx.services,
        push: false,
        secrets: false,
      });
      expect(run2.applied).toBe(true);
      expect(ctx.snapshots).toHaveLength(2);
      expect(ctx.snapshots[1]?.mainTf).not.toContain('module "load_balancer"');
      expect(ctx.snapshots[1]?.hasDestroy).toBe(true);
      expect(ctx.deletedCerts).toEqual(["cert-99"]);
      const afterEdge = await readArtifact("plan", ctx.deps.paths.files.plan);
      expect(afterEdge.deployment.loadBalancer).toBeUndefined();
    });

    it("stops cleanly in --plan-only before tofu plan when no cert is uploaded, and records an uploaded cert immediately so an aborted prepare cleans it up", async () => {
      const shared = await setupLbProvision(lbPlan({ kind: "provider" }), {
        otherAppRecords: [secondAppRecord({ app: "blog" })],
      });
      const err = await runProvision(shared.deps, {
        services: shared.services,
        push: false,
        secrets: false,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OpsCrewError);
      expect((err as OpsCrewError).code).toBe("PHASE_PRECONDITION");
      expect((err as OpsCrewError).message).toContain("blog");
      expect(shared.uploadedCerts).toEqual([]);

      // --plan-only with no cert uploaded prints the cert plan & hash and stops with PHASE_PRECONDITION before tofu plan.
      const planOnly = await setupLbProvision(lbPlan({ kind: "provider" }));
      const key = generateP256();
      const cert = selfSignedClientCertificate({
        key: key.privateKey,
        commonName: "shop.example.com",
        days: 30,
        now: new Date("2026-12-03T12:00:00.000Z"),
        keyCertSign: false,
      });
      await writeFile(
        generatedValuesFile(planOnly.deps),
        `${JSON.stringify({
          network: { app: WG_KEY(3), web2: WG_KEY(4), web3: WG_KEY(6) },
          originTls: { ORIGIN_TLS_CERT: cert, ORIGIN_TLS_KEY: key.privateKey },
        })}\n`,
      );
      const planOnlyErr = await runProvision(planOnly.deps, {
        services: planOnly.services,
        planOnly: true,
        push: false,
        secrets: false,
      }).catch((e: unknown) => e);
      expect(planOnlyErr).toBeInstanceOf(OpsCrewError);
      expect((planOnlyErr as OpsCrewError).code).toBe("PHASE_PRECONDITION");
      expect((planOnlyErr as OpsCrewError).message).toContain("certificate plan hash:");
      expect(planOnly.uploadedCerts).toEqual([]);
      expect(planOnly.snapshots).toHaveLength(0);

      // If certificate upload is approved but the subsequent infrastructure apply is refused,
      // certificateId/certificateName are already recorded so switching back to edge deletes it.
      let refusePrepareApply = true;
      let refusalArmed = false;
      const aborted = await setupLbProvision(lbPlan({ kind: "provider" }), {
        approveImpl: (req) => {
          if (
            refusePrepareApply &&
            req.details.includes("Managed load balancer cutover run 1 of 2")
          ) {
            refusalArmed = true;
            return false;
          }
          return true;
        },
      });
      const refusedErr = await runProvision(aborted.deps, {
        services: aborted.services,
        push: false,
        secrets: false,
      }).catch((e: unknown) => e);
      expect(refusalArmed).toBe(true);
      expect(refusedErr).toBeInstanceOf(OpsCrewError);
      expect((refusedErr as OpsCrewError).code).toBe("APPROVAL_REFUSED");
      const recordedAfterAbort = await readArtifact("plan", aborted.deps.paths.files.plan);
      expect(recordedAfterAbort.deployment.loadBalancer).toMatchObject({
        stage: "prepare",
        certificateId: "cert-99",
        certificateName: "shop-lb-origin",
      });
      expect(recordedAfterAbort.deployment.loadBalancer?.id).toBeUndefined();

      // Switching back to kind: "edge" cleans up the uploaded cert cleanly without needing rollback.
      await writeArtifact("plan", aborted.deps.paths.files.plan, {
        ...recordedAfterAbort,
        scaling: { loadBalancer: { kind: "edge", policy: "least_conn" } },
      });
      refusePrepareApply = false;
      const cleaned = await runProvision(aborted.deps, {
        services: aborted.services,
        push: false,
        secrets: false,
      });
      expect(cleaned.applied).toBe(true);
      expect(aborted.deletedCerts).toEqual(["cert-99"]);
      expect(
        (await readArtifact("plan", aborted.deps.paths.files.plan)).deployment.loadBalancer,
      ).toBeUndefined();
    });

    it("passes DigitalOcean prepare probe /32 only via TF_VAR_lb_probe_cidrs (disclosed in approval, never committed) and drops it on active cutover", async () => {
      const ctx = await setupLbProvision(
        lbPlan({ kind: "provider", provider: "digitalocean", httpAllowedFrom: "edge" }),
        {
          detectPublicIpv4: async () => "203.0.113.42",
        },
      );

      // Run 1: prepare admits 203.0.113.42/32 strictly via TF_VAR_lb_probe_cidrs (never written to git).
      const run1 = await runProvision(ctx.deps, {
        services: ctx.services,
        push: false,
        secrets: false,
      });
      expect(run1.applied).toBe(true);
      expect(ctx.snapshots).toHaveLength(1);
      expect(ctx.snapshots[0]?.env.TF_VAR_lb_probe_cidrs).toBe('["203.0.113.42/32"]');
      expect(ctx.snapshots[0]?.mainTf).toMatch(
        /allowed_cidrs\s+=\s+concat\(var\.http_allowed_cidrs,\s+var\.lb_probe_cidrs\)/,
      );
      expect(ctx.snapshots[0]?.mainTf).not.toContain("203.0.113.42");
      expect(ctx.snapshots[0]?.tfvars).not.toContain("203.0.113.42");
      const prepareReq = ctx.handler.requests.find((r) =>
        r.details.includes("Managed load balancer cutover run 1 of 2 (prepare)"),
      );
      expect(prepareReq?.details).toContain("203.0.113.42/32");
      expect(prepareReq?.details).toContain("Run 2 (active) drops it automatically");

      // Run 2: active drops lb_probe_cidrs from main.tf and does not pass TF_VAR_lb_probe_cidrs.
      const run2 = await runProvision(ctx.deps, {
        services: ctx.services,
        push: false,
        secrets: false,
      });
      expect(run2.applied).toBe(true);
      expect(ctx.snapshots).toHaveLength(2);
      expect(ctx.snapshots[1]?.env.TF_VAR_lb_probe_cidrs).toBeUndefined();
      expect(ctx.snapshots[1]?.mainTf).toMatch(/allowed_cidrs\s+=\s+var\.http_allowed_cidrs/);
      expect(ctx.snapshots[1]?.mainTf).not.toContain("lb_probe_cidrs");
    });

    it("uploads Scaleway's certificate in a run of its own, once the balancer it belongs to exists (126)", async () => {
      const ctx = await setupLbProvision(
        lbPlan({ kind: "provider", provider: "scaleway", httpAllowedFrom: "edge" }),
      );
      const run = () =>
        runProvision(ctx.deps, { services: ctx.services, push: false, secrets: false });

      // Run 1: the balancer, the servers' private network and no certificate, so no HTTPS yet.
      await run();
      expect(ctx.uploadedCerts).toEqual([]);
      expect(ctx.snapshots[0]?.mainTf).toContain('source = "../modules/scaleway-private-network"');
      expect(ctx.snapshots[0]?.mainTf).toMatch(/certificate_id\s+=\s+null/);
      const first = await readArtifact("plan", ctx.deps.paths.files.plan);
      expect(first.deployment.loadBalancer).toMatchObject({ id: "8801", stage: "prepare" });
      expect(first.deployment.loadBalancer?.certificateId).toBeUndefined();
      expect(first.deployment.privateNetwork).toEqual({
        provider: "scaleway",
        servers: { app: "10.126.1.10", web2: "10.126.1.11" },
      });

      // Run 2: the certificate, for that balancer, and its HTTPS. The traffic stays.
      await run();
      expect(ctx.uploadedCerts).toEqual([
        expect.objectContaining({ name: "shop-lb-origin", loadBalancerId: "8801" }),
      ]);
      expect(ctx.healthCalls).toEqual([]);
      expect(ctx.snapshots[1]?.mainTf).toMatch(/certificate_id\s+=\s+"cert-99"/);
      expect(ctx.snapshots[1]?.mainTf).toMatch(/ipv4\s+=\s+module\.server\.ipv4_address/);

      // Run 3: every server healthy and HTTPS proven, then the traffic.
      await run();
      expect(ctx.uploadedCerts).toHaveLength(1);
      expect(ctx.healthCalls).toEqual(["8801"]);
      expect(ctx.probeCalls).toHaveLength(1);
      expect(ctx.snapshots[2]?.mainTf).toMatch(
        /ipv4\s+=\s+module\.load_balancer\.load_balancer_ipv4/,
      );
      const last = await readArtifact("plan", ctx.deps.paths.files.plan);
      expect(last.deployment.loadBalancer?.stage).toBe("active");
      for (const text of [
        ...ctx.handler.requests.map(({ details }) => details),
        ...ctx.snapshots.map(({ mainTf, tfvars }) => `${mainTf}${tfvars}`),
      ]) {
        expect(text).not.toContain("PRIVATE KEY");
      }
    });

    it("sets up each OVHcloud server's private interface with an approval of its own, before its filter (126)", async () => {
      const ctx = await setupLbProvision(
        lbPlan({ kind: "provider", provider: "ovhcloud", httpAllowedFrom: "edge" }),
      );
      const run = () =>
        runProvision(ctx.deps, { services: ctx.services, push: false, secrets: false });
      await run();
      const main = ctx.snapshots[0]?.mainTf ?? "";
      expect(main).toContain('source = "../modules/ovhcloud-private-network"');
      expect(main).toMatch(/private_interface\s+=\s+\{[^}]*"10\.126\.1\.11"/);
      expect(main).toMatch(/load_balancer_cidr\s+=\s+"10\.126\.1\.128\/25"/);
      expect(ctx.uploadedCerts).toEqual([expect.objectContaining({ location: "GRA11" })]);

      const steps = ctx.serverHost.applies.flatMap(({ plan, options }) =>
        plan.steps
          .filter(
            ({ id, params }) =>
              id === "private-interface" ||
              (id === "network-filter" && params.interface === LB_PRIVATE_INTERFACE),
          )
          .map(({ id, params }) => ({ id, params, hash: options.approvedHash })),
      );
      expect(steps.map(({ id }) => id)).toEqual([
        "private-interface",
        "private-interface",
        "network-filter",
        "network-filter",
      ]);
      expect(steps.slice(0, 2).map(({ params }) => params)).toEqual([
        { mac: "fa:16:3e:00:00:01", address: "10.126.1.10/24" },
        { mac: "fa:16:3e:00:00:02", address: "10.126.1.11/24" },
      ]);
      expect(steps.slice(2).every(({ params }) => params.rules === "18090=10.126.1.128/25")).toBe(
        true,
      );
      expect(new Set(steps.map(({ hash }) => hash)).size).toBe(4);

      await run();
      expect((await readArtifact("plan", ctx.deps.paths.files.plan)).deployment).toMatchObject({
        loadBalancer: { stage: "active" },
        privateNetwork: {
          provider: "ovhcloud",
          servers: { app: "10.126.1.10", web2: "10.126.1.11" },
        },
      });
    });

    it("restarts Linode's running servers one a run, and gives the certificate's key only to OpenTofu (126)", async () => {
      const ctx = await setupLbProvision(
        lbPlan({ kind: "provider", provider: "linode", httpAllowedFrom: "edge" }),
      );
      await writeFakeState(ctx.deps.paths);
      await recordExtraServers(ctx.deps, ctx.plan, extraOutputs(ctx.plan));
      Object.assign(ctx.engine, {
        stateResources: async () => stateOf(ctx.plan),
        output: async () => ctx.engine.outputs,
      });
      const power: string[] = [];
      const up = new Set<string>();
      const server = (name: string) => ({ id: name, name, status: "running" }) as AppServer;
      const { services } = ctx;
      services.provider = {
        configured: true,
        verify: async () => ({ ok: true, message: "ok" }),
        servers: {
          findAppServers: async (_app: string, names: readonly string[] = []) => names.map(server),
          powerOff: async (id: string) => void power.push(`off ${id}`),
          powerOn: async (id: string) => {
            power.push(`on ${id}`);
            // Linode's Network Helper sets the address up at the boot.
            up.add(id === "shop" ? "192.168.140.7" : "192.168.141.8");
          },
        } as unknown as ServerSnapshotApi,
      };
      services.remote = (host) => {
        const remote = readyRemote(host);
        return {
          ...remote,
          run: async (command, options) =>
            command === "ip -4 -o addr show"
              ? {
                  exitCode: 0,
                  stdout: [...up]
                    .map((ip) => `2: eth0    inet ${ip}/17 scope global eth0`)
                    .join("\n"),
                  stderr: "",
                }
              : remote.run(command, options),
        };
      };
      const run = async () => {
        await runProvision(ctx.deps, { services, push: false, secrets: false });
        return (await readArtifact("plan", ctx.deps.paths.files.plan)).deployment;
      };
      const mains = () => ctx.snapshots.at(-1)?.mainTf ?? "";

      // Two runs: the copy, then the main server. No balancer yet, and no certificate.
      expect((await run()).privateNetwork?.servers).toEqual({ web2: "192.168.141.8" });
      expect(power).toEqual(["off shop-web2", "on shop-web2"]);
      expect(mains().match(/private_ip += true/g)).toHaveLength(1);
      expect(mains()).not.toContain('module "load_balancer"');
      expect((await run()).privateNetwork?.servers).toEqual({
        app: "192.168.140.7",
        web2: "192.168.141.8",
      });
      expect(power.slice(2)).toEqual(["off shop", "on shop"]);
      const restart = ctx.handler.requests.find(({ details }) =>
        details.includes('the running Linode "app" joins it'),
      );
      expect(restart?.details).toContain("so the app is offline until it is back");
      expect(restart?.details).toContain("can't take this private address away again");

      // Then the balancer, and the traffic. Nothing restarts.
      expect((await run()).loadBalancer).toMatchObject({ id: "8801", stage: "prepare" });
      expect(mains()).toContain('source = "../modules/linode-load-balancer"');
      expect(mains()).toContain("module.server_web2.private_ipv4");
      const env = ctx.snapshots.at(-1)?.env ?? {};
      expect(env.TF_VAR_lb_certificate).toContain("BEGIN CERTIFICATE");
      const key = env.TF_VAR_lb_certificate_key ?? "";
      expect(key).toContain("BEGIN PRIVATE KEY");
      expect((await run()).loadBalancer?.stage).toBe("active");
      expect(power).toHaveLength(4);
      expect(ctx.uploadedCerts).toEqual([]);

      const body = key.split("\n")[1] ?? "";
      expect(body.length).toBeGreaterThan(40);
      const plan = await readFile(ctx.deps.paths.files.plan, "utf8");
      for (const text of [
        plan,
        ...ctx.handler.requests.map(({ details }) => details),
        ...ctx.snapshots.flatMap(({ mainTf, tfvars, caddy, appCompose, copyCompose }) => [
          mainTf,
          tfvars,
          caddy,
          appCompose,
          copyCompose,
        ]),
      ]) {
        expect(text).not.toContain(body);
      }
    });

    it("shuts UpCloud's running servers down one a run, and has each back before its own firewall changes (126)", async () => {
      const ctx = await setupLbProvision(
        lbPlan({ kind: "provider", provider: "upcloud", httpAllowedFrom: "edge" }),
      );
      await writeFakeState(ctx.deps.paths);
      await recordExtraServers(ctx.deps, ctx.plan, extraOutputs(ctx.plan));
      const mains = () => ctx.snapshots.at(-1)?.mainTf ?? "";
      const plan = ctx.engine.plan.bind(ctx.engine);
      Object.assign(ctx.engine, {
        stateResources: async () => stateOf(ctx.plan),
        output: async () => ctx.engine.outputs,
        plan: async (...args: Parameters<typeof plan>) => {
          const summary = await plan(...args);
          const { mainTf = "", tfvars = "{}" } = ctx.snapshots.at(-1) ?? {};
          return { ...summary, planJson: runningUpcloudServers(mainTf, tfvars) };
        },
      });
      const off = new Set<string>();
      const power: string[] = [];
      const server = (name: string) => ({ id: name, name, status: "running" }) as AppServer;
      const { services, serverHost } = ctx;
      services.provider = {
        configured: true,
        verify: async () => ({ ok: true, message: "ok" }),
        servers: {
          findAppServers: async (_app: string, names: readonly string[] = []) => names.map(server),
          powerOff: async (id: string) => {
            power.push(`off ${id}`);
            off.add(id === "shop" ? SERVER_IPV4 : "198.51.100.20");
          },
          powerOn: async (id: string) => {
            power.push(`on ${id}`);
            off.delete(id === "shop" ? SERVER_IPV4 : "198.51.100.20");
          },
        } as unknown as ServerSnapshotApi,
      };
      services.remote = (host) => {
        const remote = readyRemote(host);
        return {
          ...remote,
          run: async (command, options) => {
            if (off.has(host)) throw new Error(`${host} is off`);
            return command.includes("# opscrew-host: privilege")
              ? { exitCode: 0, stdout: "sudo\n", stderr: "" }
              : remote.run(command, options);
          },
        };
      };
      // What each server's own firewall lets in: at first the web ports are open to everyone.
      const firewalls = new Map<string, Record<string, unknown>>();
      const apply = serverHost.apply.bind(serverHost);
      const order: string[] = [];
      Object.assign(serverHost, {
        readNetworks: async ({ host }: { host: string }) =>
          firewalls.get(host) ?? {
            schemaVersion: 1,
            ssh: ["0.0.0.0/0", "::/0"],
            web: ["0.0.0.0/0"],
          },
        apply: async (...args: Parameters<typeof apply>) => {
          const [remote, { steps }] = args;
          for (const { id, params } of steps) {
            order.push(`${id} ${remote.host}`);
            if (id !== "server-firewall") continue;
            const list = (name: string) =>
              String(params[name] ?? "")
                .split(" ")
                .filter(Boolean);
            const { wireguardPort, balancerSource } = params;
            firewalls.set(remote.host, {
              schemaVersion: 1,
              ssh: list("ssh"),
              web: list("web"),
              ...(wireguardPort === undefined ? {} : { wireguardPort }),
              ...(balancerSource === undefined ? {} : { balancerSource }),
            });
          }
          return apply(...args);
        },
      });
      const run = async () => {
        order.length = 0;
        await runProvision(ctx.deps, { services, push: false, secrets: false });
        return (await readArtifact("plan", ctx.deps.paths.files.plan)).deployment;
      };
      const balancer = () => [...firewalls.values()].map(({ balancerSource }) => balancerSource);

      // Two runs: the copy, then the main server, each in the network and with its address set up.
      expect((await run()).privateNetwork?.servers).toEqual({ web2: "10.126.1.201" });
      expect(power).toEqual(["off shop-web2", "on shop-web2"]);
      expect(mains().match(/private_interface += \{/g)).toHaveLength(1);
      expect(mains()).not.toContain('module "load_balancer"');
      expect(order.filter((one) => /^(server-firewall|private-interface) /.test(one))).toEqual([
        `server-firewall ${SERVER_IPV4}`,
        "server-firewall 198.51.100.20",
        "private-interface 198.51.100.20",
      ]);
      const joined = { app: "10.126.1.200", web2: "10.126.1.201" };
      expect((await run()).privateNetwork?.servers).toEqual(joined);
      expect(power.slice(2)).toEqual(["off shop", "on shop"]);
      expect(order).toContain(`private-interface ${SERVER_IPV4}`);
      const stop = ctx.handler.requests.find(({ details }) =>
        details.includes('"app" joins it, which'),
      );
      expect(stop?.details).toContain("so the app is offline until it is back");
      expect(stop?.details).toContain("it never forces it off");
      expect(balancer()).toEqual([undefined, undefined]);
      expect(ctx.uploadedCerts).toEqual([]);

      // Then the balancer, whose network each server lets in, and the traffic. Nothing restarts.
      expect((await run()).loadBalancer).toMatchObject({
        id: "8801",
        stage: "prepare",
        certificateId: "cert-99",
      });
      expect(mains()).toContain('source = "../modules/upcloud-load-balancer"');
      expect(balancer()).toEqual(["10.126.1.0/24", "10.126.1.0/24"]);
      expect((await run()).loadBalancer?.stage).toBe("active");
      expect(power).toHaveLength(4);
      expect(ctx.uploadedCerts).toHaveLength(1);
      expect(Object.keys(ctx.snapshots.at(-1)?.env ?? {})).not.toContain(
        "TF_VAR_lb_certificate_key",
      );
    });

    it("refuses Terraform where the state would hold the certificate's key (FR-12612)", async () => {
      const ctx = await setupLbProvision(
        lbPlan({ kind: "provider", provider: "linode", httpAllowedFrom: "edge" }),
      );
      const engine = Object.assign(Object.create(ctx.engine), {
        info: { name: "terraform", version: "1.14.0", binary: "/fake/terraform" },
      }) as typeof ctx.engine;
      ctx.services.engine = async () => engine;
      await expect(
        runProvision(ctx.deps, { services: ctx.services, push: false, secrets: false }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("only with OpenTofu"),
        hint: expect.stringContaining("Install OpenTofu"),
      });
      expect(ctx.snapshots).toEqual([]);
    });

    it("requires a dedicated hash-bound approval before deleting an orphaned origin certificate when the edge OpenTofu plan has zero changes (Constitution I)", async () => {
      let allowCertDelete = false;
      const ctx = await setupLbProvision(
        lbPlan({
          kind: "edge",
          deploymentLb: {
            stage: "prepare",
            certificateId: "cert-99",
            certificateName: "shop-lb-origin",
            certificateSha256: "a".repeat(64),
          },
        }),
        {
          noInfraChanges: true,
          approveImpl: (req) => {
            if (req.details.includes("Delete uploaded Cloudflare Origin CA certificate")) {
              return allowCertDelete;
            }
            return true;
          },
        },
      );

      // A plan-only run names the deletion's own hash, never as the infrastructure plan's.
      const planned = await runProvision(ctx.deps, {
        services: ctx.services,
        planOnly: true,
        push: false,
        secrets: false,
      });
      expect(planned.loadBalancerCertificatePlanHash).toMatch(/^[0-9a-f]{64}$/);
      expect(planned.loadBalancerCertificatePlanHash).not.toBe(planned.planHash);

      // Refusing the cert-delete approval leaves the certificate untouched and keeps deployment.loadBalancer recorded.
      const refused = await runProvision(ctx.deps, {
        services: ctx.services,
        push: false,
        secrets: false,
      }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(OpsCrewError);
      expect((refused as OpsCrewError).code).toBe("APPROVAL_REFUSED");
      expect(ctx.deletedCerts).toEqual([]);
      expect(
        (await readArtifact("plan", ctx.deps.paths.files.plan)).deployment.loadBalancer
          ?.certificateId,
      ).toBe("cert-99");

      // Approving deletes the certificate and clears deployment.loadBalancer.
      allowCertDelete = true;
      const approved = await runProvision(ctx.deps, {
        services: ctx.services,
        approveHashes: [planned.loadBalancerCertificatePlanHash ?? ""],
        push: false,
        secrets: false,
      });
      expect(approved.applied).toBe(false);
      expect(ctx.deletedCerts).toEqual(["cert-99"]);
      expect(
        (await readArtifact("plan", ctx.deps.paths.files.plan)).deployment.loadBalancer,
      ).toBeUndefined();
      const deleteReq = ctx.handler.requests.find((r) =>
        r.details.includes("Delete uploaded Cloudflare Origin CA certificate"),
      );
      expect(deleteReq?.details).toContain("Certificate delete plan hash:");
    });

    it("refuses to reuse a recorded origin certificate when the local Cloudflare Origin CA certificate SHA-256 has changed", async () => {
      const ctx = await setupLbProvision(
        lbPlan({
          kind: "provider",
          deploymentLb: {
            stage: "prepare",
            certificateId: "cert-99",
            certificateName: "shop-lb-origin",
            certificateSha256: "f".repeat(64),
          },
        }),
      );
      const key = generateP256();
      const cert = selfSignedClientCertificate({
        key: key.privateKey,
        commonName: "shop.example.com",
        days: 30,
        now: new Date("2026-12-03T12:00:00.000Z"),
        keyCertSign: false,
      });
      await writeFile(
        generatedValuesFile(ctx.deps),
        `${JSON.stringify({
          network: { app: WG_KEY(3), web2: WG_KEY(4), web3: WG_KEY(6) },
          originTls: { ORIGIN_TLS_CERT: cert, ORIGIN_TLS_KEY: key.privateKey },
        })}\n`,
      );
      const err = await runProvision(ctx.deps, {
        services: ctx.services,
        push: false,
        secrets: false,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OpsCrewError);
      expect((err as OpsCrewError).code).toBe("PHASE_PRECONDITION");
      expect((err as OpsCrewError).message).toContain("refusing to reuse a mismatched certificate");
      expect(ctx.uploadedCerts).toEqual([]);
      expect(ctx.snapshots).toHaveLength(0);
    });
  },
);

/** Every provider with a managed load balancer, from the declarations. */
const BALANCER_PROVIDERS = CLOUD_PROVIDER_DECLARATIONS.flatMap(({ id, loadBalancer }) =>
  loadBalancer === undefined ? [] : [id],
);

/**
 * An app behind a provider's balancer that behaves as the real one: a server answers the health
 * check only once its own plans are applied and the deploy has the published Compose, and HTTPS
 * works only once an applied plan has the certificate. `stops` says which approvals this run gets.
 */
async function balancedApp(
  plan: ReturnType<typeof lbPlan>,
  approve: (request: ApprovalRequest) => boolean = () => true,
) {
  let applied = "";
  let deployed = "";
  const there = new Set(["shop", ...(plan.servers ?? []).map(({ name }) => `shop-${name}`)]);
  const up = new Set<string>();
  const ADDRESSES: Record<string, string> = {
    shop: "192.168.140.7",
    "shop-web2": "192.168.141.8",
    "shop-web3": "192.168.142.9",
  };
  const macs: Record<string, string> = {
    app: "fa:16:3e:00:00:01",
    web2: "fa:16:3e:00:00:02",
    web3: "fa:16:3e:00:00:03",
  };
  const filtered = () =>
    new Set(
      ctx.serverHost.applies
        .flatMap(({ plan: { steps } }) => steps)
        .filter(
          ({ id, params }) => id === "network-filter" && params.interface === LB_PRIVATE_INTERFACE,
        )
        .map(({ params }) => String(params.address)),
    );
  const planned = new Map<string, string>();
  const module = cloudProvider(plan.target.provider as CloudProvider).terraform.loadBalancerModule;
  /** How many servers get a filter of their own; none where the provider's firewall does it. */
  const filters = module?.privateNetwork === undefined ? 0 : 1 + (plan.servers ?? []).length;
  const ctx = await setupLbProvision(plan, {
    approveImpl: approve,
    detectPublicIpv4: async () => "203.0.113.42",
    healthImpl: async (id) => {
      const { deployment, servers } = await readArtifact("plan", ctx.deps.paths.files.plan);
      const addresses = Object.values(deployment.loadBalancer?.serverPrivateIps ?? {});
      const allHealthy =
        (filters === 0 || (addresses.length > 0 && addresses.every((ip) => filtered().has(ip)))) &&
        deployed.includes("18090:80") &&
        there.size > (servers ?? []).length;
      return {
        id,
        status: "running",
        allHealthy,
        targets: (addresses.length > 0 ? addresses : ["101", "102"]).map((ip) => ({
          targetId: ip,
          healthy: allHealthy,
          status: allHealthy ? "healthy" : "unhealthy",
        })),
      };
    },
    probeImpl: async () => {
      if (!/certificate(?:_id|_name)?\s+=\s+(?:"[^"]+"|var\.)/.test(applied)) {
        throw new OpsCrewError("PHASE_PRECONDITION", "the balancer has no certificate");
      }
    },
  });
  await writeFakeState(ctx.deps.paths);
  await recordExtraServers(ctx.deps, plan, extraOutputs(plan));
  const { engine } = ctx;
  Object.assign(engine, { stateResources: async () => stateOf(plan) });
  const outputs = engine.outputs;
  // Nobody has a private address before the infrastructure gives one.
  delete outputs.private_addresses;
  engine.output = async () => outputs;
  const planOnce = ctx.engine.plan.bind(ctx.engine);
  ctx.engine.plan = async (...args) => {
    const summary = await planOnce(...args);
    // The plan that lifts a leaving server's delete protection: here it has none.
    if (Object.keys(args[2]?.vars ?? {}).some((name) => name.endsWith("_delete_protection"))) {
      return { ...summary, changes: [], hasDestroy: false };
    }
    planned.set(summary.planHash, ctx.snapshots.at(-1)?.mainTf ?? "");
    return summary;
  };
  const apply = ctx.engine.apply.bind(ctx.engine);
  ctx.engine.apply = async (dir, file, approval, options) => {
    const result = await apply(dir, file, approval, options);
    if (result.ok) {
      applied = planned.get(approval.approvedPlanHash) ?? "";
      const extras = ["web2", "web3"].filter((name) => applied.includes(`"server_${name}"`));
      const addresses = { app: "192.168.140.7", web2: "192.168.141.8", web3: "192.168.142.9" };
      const asked =
        /output "private_addresses" \{[\s\S]*?\n\}/.exec(
          await readFile(join(dir, "outputs.tf"), "utf8"),
        )?.[0] ?? "";
      Object.assign(outputs, {
        private_interfaces: macs,
        private_addresses: Object.fromEntries(
          Object.entries(addresses).filter(([name]) => asked.includes(`"${name}"`)),
        ),
        ...extraOutputs({
          servers: (plan.servers ?? []).filter(({ name }) => extras.includes(name)),
        }),
      });
      there.clear();
      for (const name of ["shop", ...extras.map((extra) => `shop-${extra}`)]) there.add(name);
    }
    return result;
  };
  ctx.services.provider = {
    configured: true,
    verify: async () => ({ ok: true, message: "ok" }),
    servers: {
      findAppServers: async (_app: string, names: readonly string[] = []) =>
        names
          .filter((name) => there.has(name))
          .map((name) => ({ id: name, name, status: "running" }) as AppServer),
      powerOff: async () => undefined,
      powerOn: async (id: string) => void up.add(ADDRESSES[id] ?? ""),
    } as unknown as ServerSnapshotApi,
  };
  ctx.services.remote = (host) => {
    const remote = readyRemote(host);
    return {
      ...remote,
      run: async (command, options) =>
        command === "ip -4 -o addr show"
          ? {
              exitCode: 0,
              stdout: [...up].map((ip) => `2: eth0    inet ${ip}/17 scope global eth0`).join("\n"),
              stderr: "",
            }
          : remote.run(command, options),
    };
  };
  // Git's own lock: no commit works while it is there.
  const lockFile = join(ctx.root, ".git", "index.lock");
  const lock = () => writeFile(lockFile, "");
  const unlock = () =>
    rm(lockFile).then(
      () => true,
      () => false,
    );
  const recorded = async () =>
    (await readArtifact("plan", ctx.deps.paths.files.plan)).deployment.loadBalancer;
  /** One run; what it published is deployed. */
  const run = async (options: Partial<Parameters<typeof runProvision>[1]> = {}) => {
    const result = await runProvision(ctx.deps, {
      services: ctx.services,
      push: false,
      secrets: false,
      ...options,
    });
    const commit = await ctx.git(
      ctx.root,
      ...["log", "--all", "-1", "--format=%H", "--", "opscrew/runtime/compose.yaml"],
    );
    if (commit !== "") {
      deployed = await ctx.git(ctx.root, "show", `${commit}:opscrew/runtime/compose.yaml`);
      expect(await ctx.git(ctx.root, "show", `${commit}:opscrew/plan.yaml`)).not.toContain(
        "unfinished",
      );
    }
    return result;
  };
  return {
    ...{ ...ctx, run, recorded, lock, unlock, there, macs, filtered, filters },
    main: () => applied,
  };
}

/** One approval, told apart from the same one in another run or stage. */
function approvalKey({ kind, title, details, planHash }: ApprovalRequest): string {
  const stage = /cutover run \d of \d \(\w+\)/.exec(details)?.[0] ?? "";
  return [kind, title, stage, kind === "host-apply" ? (planHash ?? "") : ""].join("|");
}

/** Runs until the traffic is at the balancer; a run may only stop at a refused approval. */
async function untilActive(
  app: Awaited<ReturnType<typeof balancedApp>>,
  options: () => Partial<Parameters<typeof runProvision>[1]> = () => ({}),
): Promise<string[]> {
  const stopped: string[] = [];
  for (let runs = 0; runs < 40; runs += 1) {
    const error = await app.run(options()).then(
      () => undefined,
      (e: unknown) => e,
    );
    if (error !== undefined) {
      if (await app.unlock()) continue;
      if (!(error instanceof OpsCrewError) || error.code !== "APPROVAL_REFUSED") throw error;
      stopped.push(error.message);
      continue;
    }
    const recorded = await app.recorded();
    if (recorded?.stage === "active") {
      expect(recorded.unfinished).toBeUndefined();
      return stopped;
    }
  }
  throw new Error(`still not active: ${stopped.join("; ")}`);
}

describe.skipIf(!findExecutable("git"))("a load balancer's runs that stop on the way (126)", () => {
  it.each(BALANCER_PROVIDERS)("refuses every step at %s once and still gets there", async (id) => {
    const refused = new Set<string>();
    const app = await balancedApp(
      lbPlan({
        kind: "provider",
        provider: id,
        httpAllowedFrom: id === "hetzner" ? "any" : "edge",
      }),
      (request) => {
        const key = approvalKey(request);
        if (refused.has(key)) return true;
        refused.add(key);
        return false;
      },
    );
    await untilActive(app);
    expect([...refused].some((key) => key.includes("(prepare)"))).toBe(true);
    expect(app.filtered().size).toBe(app.filters);
    expect(app.main()).toMatch(/module\.load_balancer\.load_balancer_ipv4/);
    expect(app.uploadedCerts.length).toBeLessThanOrEqual(1);
  });

  it.each(BALANCER_PROVIDERS)("gets there at %s with only --approve <hash>", async (id) => {
    const hashes: string[] = [];
    const app = await balancedApp(
      lbPlan({
        kind: "provider",
        provider: id,
        httpAllowedFrom: id === "hetzner" ? "any" : "edge",
      }),
      ({ planHash }) => {
        if (planHash === undefined || hashes.includes(planHash)) return true;
        hashes.push(planHash);
        return false;
      },
    );
    await untilActive(app, () => ({ approveHashes: [...hashes] }));
    expect(app.filtered().size).toBe(app.filters);
    expect(app.main()).toMatch(/module\.load_balancer\.load_balancer_ipv4/);
    expect(app.uploadedCerts.length).toBeLessThanOrEqual(1);
  });

  it.each(BALANCER_PROVIDERS)("fails at every step at %s once and still gets there", async (id) => {
    const app = await balancedApp(
      lbPlan({
        kind: "provider",
        provider: id,
        httpAllowedFrom: id === "hetzner" ? "any" : "edge",
      }),
    );
    const failed = new Set<string>();
    const once = (step: string) => {
      if (failed.has(step)) return;
      failed.add(step);
      throw new OpsCrewError("APPROVAL_REFUSED", `stopped at ${step}`);
    };
    // Then everything worked but the commit, so its files never reach the deploy.
    const commitFails = async () => {
      if (failed.has("the commit")) return;
      failed.add("the commit");
      await app.lock();
    };
    const upload = app.services.loadBalancers?.uploadCertificate;
    if (app.services.loadBalancers !== undefined && upload !== undefined) {
      app.services.loadBalancers.uploadCertificate = async (input) => {
        once("the upload");
        return upload(input);
      };
    }
    const apply = app.engine.apply.bind(app.engine);
    app.engine.apply = async (...args) => {
      once("the apply");
      const result = await apply(...args);
      if (app.filters === 0 && app.main().includes('module "load_balancer"')) await commitFails();
      return result;
    };
    const host = app.serverHost.apply.bind(app.serverHost);
    app.serverHost.apply = async (remote, plan, options) => {
      const own = plan.steps.find(
        ({ id: step, params }) =>
          step === "private-interface" ||
          (step === "network-filter" && params.interface === LB_PRIVATE_INTERFACE),
      );
      if (own !== undefined) once(`${own.id} ${String(own.params.address)}`);
      const result = await host(remote, plan, options);
      if (app.filters > 0 && app.filtered().size === app.filters) await commitFails();
      return result;
    };
    await untilActive(app);
    expect(failed).toContain("the commit");
    expect(app.filtered().size).toBe(app.filters);
  });

  it("prepares again when the files of a prepared balancer couldn't be published", async () => {
    const app = await balancedApp(lbPlan({ kind: "provider" }));
    const host = app.serverHost.apply.bind(app.serverHost);
    app.serverHost.apply = async (...args) => {
      const result = await host(...args);
      if (app.filtered().size === 2) await app.lock();
      return result;
    };
    await expect(app.run()).rejects.toThrow();
    app.serverHost.apply = host;
    expect(await app.unlock()).toBe(true);
    expect(await app.recorded()).toMatchObject({ stage: "prepare", unfinished: true });
    await app.run();
    expect(app.healthCalls).toEqual([]);
    expect(await app.recorded()).toMatchObject({ stage: "prepare" });
    expect((await app.recorded())?.unfinished).toBeUndefined();
    await app.run();
    expect((await app.recorded())?.stage).toBe("active");
  });

  it.each(BALANCER_PROVIDERS)("goes on at %s without a copy that left the plan", async (id) => {
    const app = await balancedApp(
      lbPlan({
        kind: "provider",
        provider: id,
        httpAllowedFrom: id === "hetzner" ? "any" : "edge",
        web3: true,
      }),
    );
    while ((await app.recorded())?.stage !== "prepare") await app.run();
    const drop = async () => {
      const plan = await readArtifact("plan", app.deps.paths.files.plan);
      await writeArtifact("plan", app.deps.paths.files.plan, {
        ...plan,
        app: { ...plan.app, servers: ["web2"] },
        servers: (plan.servers ?? []).filter(({ name }) => name !== "web3"),
        ...(plan.network === undefined
          ? {}
          : {
              network: {
                ...plan.network,
                members: plan.network.members.filter(({ name }) => name !== "web3"),
              },
            }),
      });
    };
    await drop();
    await untilActive(app);
    const { deployment } = await readArtifact("plan", app.deps.paths.files.plan);
    expect(Object.keys(deployment.loadBalancer?.serverPrivateIps ?? {}).sort()).toEqual(
      app.filters > 0 ? ["app", "web2"] : [],
    );
    expect(Object.keys(deployment.privateNetwork?.servers ?? { app: "", web2: "" })).not.toContain(
      "web3",
    );
  });

  it.each(BALANCER_PROVIDERS)("makes a lost copy again at %s, before and after", async (id) => {
    const app = await balancedApp(
      lbPlan({
        kind: "provider",
        provider: id,
        httpAllowedFrom: id === "hetzner" ? "any" : "edge",
      }),
    );
    while ((await app.recorded())?.stage !== "prepare") await app.run();
    app.there.delete("shop-web2");
    await untilActive(app);
    expect(app.there.has("shop-web2")).toBe(true);
    // Live, a lost copy stops nothing either, and the traffic stays where it is.
    app.there.delete("shop-web2");
    await app.run();
    expect((await app.recorded())?.stage).toBe("active");
    expect(app.main()).toMatch(/module\.load_balancer\.load_balancer_ipv4/);
  });

  const RESTARTING = CLOUD_PROVIDER_DECLARATIONS.flatMap(({ id, loadBalancer }) =>
    (loadBalancer?.join.restart ?? "none") === "none" ? [] : [id],
  );

  it.each(RESTARTING)("brings a server back at %s that a killed run left off", async (id) => {
    const app = await balancedApp(
      lbPlan({ kind: "provider", provider: id, httpAllowedFrom: "edge" }),
    );
    const power: string[] = [];
    const servers = app.services.provider?.servers;
    if (servers === undefined) throw new Error("no servers");
    const on = servers.powerOn.bind(servers);
    // As when the run is killed between the two: nothing starts the server again.
    servers.powerOn = async () => {
      throw new Error("killed");
    };
    await expect(app.run()).rejects.toMatchObject({
      message: expect.stringContaining("could not start it again"),
    });
    const read = () => readArtifact("plan", app.deps.paths.files.plan);
    const stopped = await read();
    expect(stopped.deployment.privateNetwork).toMatchObject({ servers: {}, joining: "web2" });

    // The balancer is turned off before the next run.
    await writeArtifact("plan", app.deps.paths.files.plan, {
      ...stopped,
      scaling: { ...stopped.scaling, loadBalancer: { kind: "edge", policy: "round_robin" } },
    });
    servers.powerOn = async (server) => {
      power.push(server);
      await on(server);
    };
    await app.run();
    expect(power[0]).toBe("shop-web2");
    const { privateNetwork, loadBalancer } = (await read()).deployment;
    expect(privateNetwork?.joining).toBeUndefined();
    expect(Object.keys(privateNetwork?.servers ?? {})).toEqual(["web2"]);
    expect(loadBalancer).toBeUndefined();
    expect(app.main()).not.toContain('module "load_balancer"');
    // That was all: the main server stays out of the network and doesn't restart.
    const after = power.length;
    await app.run();
    expect(power).toHaveLength(after);
    expect(Object.keys((await read()).deployment.privateNetwork?.servers ?? {})).toEqual(["web2"]);
  });

  it.each([
    ["its server's id", "102"],
    ["its private address", "10.10.1.11"],
    ["its private address and port", "10.10.1.11:18090"],
    ["its name", "web2"],
  ])(
    "moves the traffic without a copy that the autoscaler keeps stopped, by %s",
    async (_, named) => {
      const health = (app: string) => async (id: string) => ({
        id,
        status: "running",
        allHealthy: false,
        targets: [
          { targetId: "101", healthy: app === "healthy", status: app },
          { targetId: named, healthy: false, status: "unhealthy" },
        ],
      });
      const prepared = lbPlan({
        kind: "provider",
        deploymentLb: {
          id: "8801",
          stage: "prepare",
          certificateId: "cert-99",
          certificateName: "shop-lb-origin",
          serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" },
        },
      });
      const go = async (app: string) => {
        const ctx = await setupLbProvision(prepared, { healthImpl: health(app) });
        await writeFakeState(ctx.deps.paths);
        await recordExtraServers(ctx.deps, prepared, extraOutputs(prepared));
        Object.assign(ctx.engine, {
          stateResources: async () => stateOf(prepared),
          output: async () => ctx.engine.outputs,
        });
        ctx.services.provider = {
          configured: true,
          verify: async () => ({ ok: true, message: "ok" }),
          servers: {
            findAppServers: async (_app: string, names: readonly string[] = []) =>
              names.map((name) => ({ id: name === "shop" ? "101" : "102", name }) as AppServer),
          } as unknown as ServerSnapshotApi,
        };
        await runProvision(ctx.deps, { services: ctx.services, push: false, secrets: false });
        return (await readArtifact("plan", ctx.deps.paths.files.plan)).deployment.loadBalancer
          ?.stage;
      };
      await expect(go("healthy")).rejects.toMatchObject({
        message: expect.stringContaining(`${named} (unhealthy)`),
      });
      scaledIn.add("web2");
      try {
        expect(await go("healthy")).toBe("active");
        // The servers that do run still have to answer.
        await expect(go("unhealthy")).rejects.toMatchObject({
          message: expect.stringContaining("(101 (unhealthy))"),
        });
      } finally {
        scaledIn.clear();
      }
    },
  );

  it("says why a plan that only replaces the balancer's own rule asks for the name", () => {
    const rule = {
      address: "module.load_balancer.upcloud_loadbalancer_frontend_rule.allowed",
      type: "upcloud_loadbalancer_frontend_rule",
      action: "replace" as const,
    };
    const update = {
      ...rule,
      address: "module.server.x.this",
      type: "x",
      action: "update" as const,
    };
    expect(replacedRuleNotes([rule, update]).join()).toContain("asks for the app's name");
    expect(replacedRuleNotes([update])).toEqual([]);
    const server = { ...update, action: "delete" as const };
    expect(replacedRuleNotes([rule, server])).toEqual([]);
    expect(replacedRuleNotes([{ ...rule, action: "delete" }])).toEqual([]);
  });

  /** Both stages of a record as 0.2.18 wrote it, without any mark of a finished run. */
  async function keepsOldRecord(
    plan: Pick<LbPlanOptions, "provider" | "httpAllowedFrom">,
    record: Pick<NonNullable<LbPlanOptions["deploymentLb"]>, "serverPrivateIps" | "size">,
  ) {
    for (const stage of ["prepare", "active"] as const) {
      const ctx = await setupLbProvision(
        lbPlan({
          kind: "provider",
          ...plan,
          deploymentLb: {
            id: "8801",
            certificateId: "cert-99",
            certificateName: "shop-lb-origin",
            policy: "least_conn",
            ...record,
            stage,
          },
        }),
      );
      await runProvision(ctx.deps, { services: ctx.services, push: false, secrets: false });
      const { deployment } = await readArtifact("plan", ctx.deps.paths.files.plan);
      expect(deployment.loadBalancer?.stage).toBe("active");
      expect(deployment.loadBalancer?.unfinished).toBeUndefined();
      expect(ctx.snapshots.at(-1)?.mainTf).toMatch(
        /ipv4\s+=\s+module\.load_balancer\.load_balancer_ipv4/,
      );
    }
  }

  it("keeps the records 0.2.18 wrote at a provider that checks the private addresses", async () => {
    await keepsOldRecord(
      { provider: "hetzner", httpAllowedFrom: "any" },
      { serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" }, size: "lb11" },
    );
  });

  it("keeps the records 0.2.18 wrote at a provider that has no addresses in them", async () => {
    await keepsOldRecord({ provider: "digitalocean", httpAllowedFrom: "edge" }, { size: "1" });
  });

  it("names the server whose private interface can't be told, not another one", async () => {
    const app = await balancedApp(
      lbPlan({ kind: "provider", provider: "ovhcloud", httpAllowedFrom: "edge" }),
    );
    app.macs.web2 = "unknown";
    await expect(app.run()).rejects.toMatchObject({ message: expect.stringContaining("web2") });
    app.macs.web2 = "fa:16:3e:00:00:02";
    await untilActive(app);
  });

  it("goes on with a removal that stopped at a server's filter, and skips a lost server", async () => {
    const refused = new Set<string>();
    const app = await balancedApp(
      lbPlan({
        kind: "edge",
        deploymentLb: {
          id: "8801",
          stage: "active",
          certificateId: "cert-99",
          certificateName: "shop-lb-origin",
          serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" },
          size: "lb11",
          policy: "least_conn",
        },
      }),
      (request) => {
        const key = approvalKey(request);
        if (refused.has(key)) return true;
        refused.add(key);
        return false;
      },
    );
    // The fake server never says that a filter is gone already, so a run may ask for one twice.
    const removed = new Set<string>();
    const host = app.serverHost.apply.bind(app.serverHost);
    app.serverHost.apply = async (remote, plan, options) => {
      const result = await host(remote, plan, options);
      if (plan.steps.some(({ id, params }) => id === "network-filter" && params.remove === true)) {
        removed.add(remote.host);
      }
      return result;
    };
    let runs = 0;
    for (; runs < 30 && (await app.recorded()) !== undefined; runs += 1) {
      app.setNow(new Date(Date.UTC(2026, 11, 3, 12 + runs)));
      await app.run().catch((error: unknown) => {
        if (!(error instanceof OpsCrewError) || error.code !== "APPROVAL_REFUSED") throw error;
      });
    }
    expect(await app.recorded()).toBeUndefined();
    expect([...removed].sort()).toEqual(["198.51.100.20", SERVER_IPV4]);
    expect(app.deletedCerts).toEqual(["cert-99"]);
  });

  it("starts at the beginning after destroy, with a certificate of its own (126)", async () => {
    const app = await balancedApp(lbPlan({ kind: "provider" }));
    await untilActive(app);
    const plan = await readArtifact("plan", app.deps.paths.files.plan);
    await recordTeardown(app.deps, plan, [], { summary: "gone", forgetAddress: true });
    await app.run();
    expect(await app.recorded()).toMatchObject({ stage: "prepare", certificateId: "cert-99" });
    expect(app.uploadedCerts).toHaveLength(2);
  });
});
