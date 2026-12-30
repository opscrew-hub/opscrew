import { readFile, rm } from "node:fs/promises";
import {
  type ApplyOptions,
  type ApplyResult,
  HostFactsSchema,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { FetchLike, RemoteExec } from "@opscrew/contracts";
import { Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  HEADSCALE_PINNED_VERSION,
  renderInfra,
  renderPortainerCompose,
  renderServerCompose,
  TAILSCALE_PERSONAL_NOTICE,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  isMeshOnlyNetwork,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { serversDrift } from "../drift/servers";
import { serverNetworkInputs } from "../network/inputs";
import { readNetwork } from "../network/read";
import { TailscalePolicyClient } from "../network/tailscale-api";
import { portainerStatusOf } from "../portainer/status";
import { applyNetworkPlans, markMeshNodesFiltered } from "../provision/network";
import { closePublicSsh, openPublicSsh } from "../secure/public-ssh";
import { privateReach } from "../shared/server-address";
import { updateServerAddresses } from "../shared/server-record";
import { writeKnownHost } from "../shared/wait";
import { networkStatusLines } from "../status/network";
import {
  createTestPhaseDeps,
  DEPLOYED_AT,
  firstAppLook,
  freshFacts,
  ScriptedApprovalHandler,
  testKeyMaker,
  testPlan,
} from "../testing";
import { dashboardOnNetwork } from "./dashboards";
import { vpnList } from "./list";
import { vpnMesh } from "./mesh";
import type { VpnServices } from "./servers";

let tempRoot: string | undefined;
afterEach(async () => {
  if (tempRoot !== undefined) {
    await rm(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  }
});

interface SetupOptions {
  env?: Record<string, string>;
  extraServers?: boolean;
  runner?: "github" | "server";
  headscaleInstalled?: boolean;
  tailscaleConnected?: boolean;
}

async function setup(options: SetupOptions = {}) {
  const approvals = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({
    approvalHandler: approvals,
    env: options.env ?? {},
  });
  tempRoot = deps.paths.root;
  const base = testPlan();
  const extraTarget =
    base.target.provider === "hetzner"
      ? {
          provider: base.target.provider,
          mode: base.target.mode,
          location: base.target.location,
          serverType: base.target.serverType,
          backups: base.target.backups,
        }
      : {
          provider: "hetzner" as const,
          mode: "vps-compose" as const,
          location: "nbg1",
          serverType: "cpx22",
          backups: true,
        };
  const plan: DeployPlan = {
    ...base,
    app: { ...base.app, name: "demo" },
    ...(options.runner !== undefined
      ? { environment: { deploySource: { from: "main" as const }, runner: options.runner } }
      : {}),
    ...(options.extraServers === true
      ? {
          servers: [{ name: "data", target: extraTarget }],
          services: base.services.map((s) => (s.name === "db" ? { ...s, server: "data" } : s)),
          network: {
            members: [],
            devices: [],
            grants: [],
            publicSsh: true,
            mesh: {
              provider: "tailscale" as const,
              tags: ["tag:opscrew-demo"],
              acceptDns: false,
              nodes: [],
            },
          },
        }
      : {}),
    deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
  };
  await writeArtifact("plan", deps.paths.files.plan, plan);
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    deployment: { ipv4: "203.0.113.10" },
    ...(options.extraServers === true ? { servers: { data: { ipv4: "203.0.113.11" } } } : {}),
  }));
  const hostKey = {
    type: "ssh-ed25519",
    key: "AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyOfTheMeshServersForTests",
  };
  await writeKnownHost(deps.paths.files.knownHosts, "203.0.113.10", [hostKey]);
  if (options.extraServers === true) {
    await writeKnownHost(deps.paths.files.knownHosts, "203.0.113.11", [hostKey]);
  }

  const applies: Array<{ server: string; plan: HostPlan; options: ApplyOptions }> = [];
  const connected = new Map<string, boolean>([
    ["app", options.tailscaleConnected === true],
    ["data", options.tailscaleConnected === true],
  ]);
  const publicSshOpen = new Map<string, boolean>([
    ["app", true],
    ["data", true],
  ]);
  const serverIps: Record<string, string> = {
    app: "100.64.0.10",
    data: "100.64.0.11",
  };
  const otherApps = await firstAppLook(deps.paths);
  const services: VpnServices = {
    otherApps,
    remote: async (server): Promise<RemoteExec> => ({
      host: server,
      run: async () => ({ exitCode: 0, stdout: "docker\n", stderr: "" }),
    }),
    host: {
      inspect: async (remote) => {
        const isUp = connected.get(remote.host) === true;
        const isPublicOpen = publicSshOpen.get(remote.host) !== false;
        const baseFacts = freshFacts({ user: "deploy", privilege: "docker" });
        return HostFactsSchema.parse({
          ...baseFacts,
          firewall: {
            ...baseFacts.firewall,
            ufw: "active",
            ufwRules: [
              ...(isPublicOpen ? [{ rule: "allow 22/tcp", comment: null }] : []),
              ...(isUp
                ? [
                    {
                      rule: "allow in on tailscale0 to any port 22 proto tcp",
                      comment: "opscrew-network-ssh",
                    },
                  ]
                : []),
            ],
          },
          tailscale: {
            installed: true,
            running: isUp,
            backendState: isUp ? "Running" : "Stopped",
            hostname: `demo-${remote.host}`,
            ips: isUp ? [serverIps[remote.host] ?? "100.64.0.10"] : [],
            dnsName: isUp ? `demo-${remote.host}.tailnet.ts.net` : null,
            tags: ["tag:opscrew-demo"],
            headscaleInstalled: options.headscaleInstalled === true,
            netfilterMode: isUp ? "off" : null,
          },
        });
      },
      async apply(
        remote: RemoteExec,
        hostPlan: HostPlan,
        opts: ApplyOptions,
      ): Promise<ApplyResult> {
        if (opts.approvedHash !== hostPlanHash(hostPlan)) throw new Error("hash mismatch");
        applies.push({ server: remote.host, plan: hostPlan, options: opts });
        const meshStep = hostPlan.steps.find((s) => s.id === "tailscale-mesh");
        if (meshStep !== undefined) {
          connected.set(remote.host, meshStep.params.remove !== true);
        }
        const sshStep = hostPlan.steps.find((s) => s.id === "public-ssh");
        if (sshStep !== undefined) {
          publicSshOpen.set(remote.host, sshStep.params.open === true);
        }
        return {
          applied: hostPlan.steps.filter((s) => s.state === "change").map((s) => s.id),
          skipped: [],
        };
      },
    },
    keys: testKeyMaker("mesh"),
    readTailscaleStatus: async (remote) => {
      const ip = serverIps[remote.host] ?? "100.64.0.10";
      return {
        backendState: "Running",
        self: {
          hostname: `demo-${remote.host}`,
          dnsName: `demo-${remote.host}.tailnet.ts.net`,
          tailscaleIps: [ip],
          online: true,
          tags: ["tag:opscrew-demo"],
        },
        peers: [
          {
            hostname: remote.host === "app" ? "demo-data" : "demo-app",
            dnsName: remote.host === "app" ? "demo-data.tailnet.ts.net" : "demo-app.tailnet.ts.net",
            tailscaleIps: [remote.host === "app" ? "100.64.0.11" : "100.64.0.10"],
            online: true,
            lastHandshake: new Date("2026-10-11T11:59:50.000Z"),
            tags: ["tag:opscrew-demo"],
          },
        ],
      };
    },
    readLocalTailscale: async () => ({
      backendState: "Running",
      self: {
        hostname: "operator-laptop",
        tailscaleIps: ["100.64.0.99"],
        online: true,
        tags: ["tag:opscrew-demo-operator"],
      },
      peers: [],
    }),
  };
  return { deps, approvals, applies, services };
}

describe("056 vpnMesh (Tailscale & Headscale)", () => {
  it("runs mesh-only mode without adding WireGuard range, members, keys, wireguard_port, or WireGuard host plans", async () => {
    const authKey = fakeSecret("tailscale-key");
    const { deps, applies, services } = await setup({ env: { OPSCREW_MESH_AUTHKEY: authKey } });

    const result = await vpnMesh(deps, { provider: "tailscale", services });
    expect(result.provider).toBe("tailscale");
    expect(result.notice).toBe(TAILSCALE_PERSONAL_NOTICE);
    expect(result.applied).toBe(true);
    expect(result.hostPlanHashes).toHaveLength(1);
    expect(applies[0]?.options.secrets?.tailscaleAuthKey).toBe(authKey);

    // Zero secret leakage in plan.yaml or host plan JSON
    const planText = await readFile(deps.paths.files.plan, "utf8");
    expect(planText).not.toContain(authKey);
    expect(JSON.stringify(applies[0]?.plan)).not.toContain(authKey);

    // Real mesh-only mode: NO WireGuard range, NO WireGuard members!
    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect(isMeshOnlyNetwork(plan.network)).toBe(true);
    expect(plan.network?.range).toBeUndefined();
    expect(plan.network?.members).toEqual([]);
    expect(plan.network?.mesh?.nodes).toEqual([
      { name: "app", address: "100.64.0.10", dnsName: "demo-app.tailnet.ts.net" },
    ]);

    // Provision's rendered root main.tf has NO wireguard_port and NO WireGuard host plans!
    const infraFiles = renderInfra(plan, {
      opscrewVersion: "0.1.0",
      github: { owner: "acme", repo: "demo" },
      deploySshPublicKey: "ssh-ed25519 AAAA test",
    });
    const mainTf = infraFiles.find((f) => f.path === "main.tf")?.content ?? "";
    expect(mainTf).not.toContain("wireguard_port");

    const filterApplies: HostPlan[] = [];
    const wgOutcomes = await applyNetworkPlans(deps, {
      plan,
      servers: [
        {
          name: "app",
          remote: { host: "app", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
          facts: HostFactsSchema.parse(freshFacts({ user: "deploy", privilege: "docker" })),
          apply: async (_r, hostPlan) => {
            filterApplies.push(hostPlan);
            return { applied: hostPlan.steps.map((s) => s.id), skipped: [] };
          },
          verifyLogin: async () => true,
          sshPort: 22,
          alone: true,
        },
      ],
      command: "opscrew provision",
      phase: "provision",
    });
    expect(wgOutcomes.size).toBe(1);
    // Mesh-only provision applies ONLY `network-filter` on `tailscale0` — NEVER a WireGuard `network` step!
    expect(filterApplies).toHaveLength(1);
    expect(filterApplies[0]?.steps.map((s) => s.id)).toEqual(["network-filter"]);
    expect(filterApplies[0]?.steps[0]?.params).toMatchObject({
      interface: "tailscale0",
      address: "100.64.0.10",
    });

    // In mesh-only mode, dashboards (Portainer & Beszel) stay on loopback via SSH tunnel —
    // never published on tailscale0, and `dashboardOnNetwork` / `portainerStatusOf` never point to 100.x!
    const withPortainer: DeployPlan = {
      ...plan,
      portainer: { enabled: true, version: "2.33.1", access: "local" },
    };
    expect(serverNetworkInputs(withPortainer, "app", true).dashboardsOnNetwork).toBe(false);
    expect(await dashboardOnNetwork(deps, withPortainer, "portainer")).toBeUndefined();
    const pStatus = await portainerStatusOf(deps, withPortainer);
    expect(pStatus.privateUrl).toBeUndefined();
    expect(pStatus.tunnelCommand).toContain("127.0.0.1:9443");
    const portainerCompose = renderPortainerCompose(withPortainer, {
      initialAdmin: false,
      dashboardsOnNetwork: true,
    });
    expect(portainerCompose.content).toContain("127.0.0.1:9443:9443");
    expect(portainerCompose.content).not.toContain("100.64.0.10:9443:9443");

    // Status lines never print a WireGuard range in mesh-only mode
    const statusText = networkStatusLines(plan, [], []).join("\n");
    expect(statusText).toContain("Private network (Tailscale):");
    expect(statusText).toContain("Server app: 100.64.0.10 (demo-app.tailnet.ts.net)");
    expect(statusText).not.toContain("10.200.");
    expect(statusText).not.toContain("undefined");
  });

  it("joins two servers (app + data) with a reusable non-ephemeral tagged key and records both tailnet addresses", async () => {
    const authKey = fakeSecret("tailscale-key", "multi-server");
    const { deps, applies, services } = await setup({
      env: { OPSCREW_MESH_AUTHKEY: authKey },
      extraServers: true,
    });

    const result = await vpnMesh(deps, { provider: "tailscale", services });
    expect(result.applied).toBe(true);
    expect(applies.map((a) => a.server)).toEqual(["app", "data"]);
    expect(applies[0]?.options.secrets?.tailscaleAuthKey).toBe(authKey);
    expect(applies[1]?.options.secrets?.tailscaleAuthKey).toBe(authKey);

    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect(plan.network?.members).toEqual([]);
    expect(plan.network?.mesh?.nodes).toEqual([
      { name: "app", address: "100.64.0.10", dnsName: "demo-app.tailnet.ts.net" },
      { name: "data", address: "100.64.0.11", dnsName: "demo-data.tailnet.ts.net" },
    ]);

    const links = await readNetwork(deps, plan, services);
    expect(links).toEqual([
      expect.objectContaining({ from: "app", to: "data", kind: "server", up: true }),
      expect.objectContaining({ from: "data", to: "app", kind: "server", up: true }),
    ]);

    const planText = await readFile(deps.paths.files.plan, "utf8");
    expect(planText).not.toContain(authKey);

    // Zero exposure window: BEFORE the `tailscale0` `network-filter` host plan is applied,
    // `renderServerCompose` does NOT publish Postgres on `100.64.0.11:5432`.
    const composeBeforeFilter = renderServerCompose(plan, "data");
    expect(composeBeforeFilter.content).not.toContain("100.64.0.11:5432:5432");

    // Mesh-only app + data with Postgres installs host-side `network-filter` on `tailscale0`
    // admitting ONLY `app`'s tailnet address (100.64.0.10) to 5432, with ZERO WireGuard steps!
    const meshFilterPlans = new Map<string, HostPlan>();
    const filterOutcomes = await applyNetworkPlans(deps, {
      plan,
      servers: ["app", "data"].map((name) => ({
        name,
        remote: { host: name, run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
        facts: HostFactsSchema.parse(freshFacts({ user: "deploy", privilege: "docker" })),
        apply: async (_r, hostPlan) => {
          meshFilterPlans.set(name, hostPlan);
          return { applied: hostPlan.steps.map((s) => s.id), skipped: [] };
        },
        verifyLogin: async () => true,
        sshPort: 22,
        alone: true,
      })),
      command: "opscrew provision",
      phase: "provision",
    });
    expect(meshFilterPlans.get("app")?.steps.map((s) => s.id)).toEqual(["network-filter"]);
    expect(meshFilterPlans.get("data")?.steps.map((s) => s.id)).toEqual(["network-filter"]);
    expect(meshFilterPlans.get("data")?.steps[0]?.params).toEqual({
      interface: "tailscale0",
      address: "100.64.0.11",
      rules: "5432=100.64.0.10",
    });

    // AFTER the `tailscale0` `network-filter` host plan is applied and recorded, Postgres IS
    // published on `100.64.0.11:5432:5432`!
    const filteredPlan = markMeshNodesFiltered(plan, filterOutcomes);
    expect(filteredPlan.network?.mesh?.nodes.every((n) => n.filtered === true)).toBe(true);
    const composeAfterFilter = renderServerCompose(filteredPlan, "data");
    expect(composeAfterFilter.content).toContain("100.64.0.11:5432:5432");

    // Refuses `vpn mesh --remove` while extra server `data` depends on the mesh as its only network!
    await expect(
      vpnMesh(deps, { provider: "tailscale", remove: true, services }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: /only private network.*extra servers \(data\)/,
    });
  });

  it("merges, validates, approves by hash, writes, and removes Tailscale ACLs via Policy API v2 without replacing user rules", async () => {
    const authKey = fakeSecret("tailscale-key", "policy-api");
    const oauthSecret = fakeSecret("tailscale-key", "oauth").replace(
      "tskey-auth-",
      "tskey-client-",
    );
    const accessToken = fakeSecret("tailscale-key", "api").replace("tskey-auth-", "tskey-api-");

    const calls: Array<{
      method: string;
      url: string;
      headers?: Record<string, string>;
      body?: string;
    }> = [];
    let storedPolicy = JSON.stringify({
      hosts: { "office-nas": "100.64.0.50" },
      tagOwners: { "tag:existing": ["autogroup:admin"] },
      acls: [{ action: "accept", src: ["group:eng"], dst: ["office-nas:*"] }],
    });

    const fakeFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ method, url, headers, ...(body !== undefined ? { body } : {}) });

      if (url.endsWith("/oauth/token")) {
        return new Response(JSON.stringify({ access_token: accessToken, token_type: "Bearer" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/acl") && method === "GET") {
        return new Response(storedPolicy, {
          status: 200,
          headers: { ETag: '"etag-v1"' },
        });
      }
      if (url.endsWith("/acl/validate") && method === "POST") {
        return new Response("{}", { status: 200 });
      }
      if (url.endsWith("/acl") && method === "POST") {
        if (headers["If-Match"] !== '"etag-v1"') {
          return new Response("etag mismatch", { status: 412 });
        }
        storedPolicy = body ?? storedPolicy;
        return new Response(storedPolicy, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const redactor = new Redactor();
    const policyClient = new TailscalePolicyClient({
      credentials: { clientId: "kClientId123", clientSecret: oauthSecret },
      fetch: fakeFetch,
      redactor,
    });

    const { deps, approvals, services } = await setup({
      env: { OPSCREW_MESH_AUTHKEY: authKey },
    });
    const result = await vpnMesh(deps, {
      provider: "tailscale",
      services: { ...services, tailscalePolicy: policyClient },
    });

    expect(result.policyApplied).toBe(true);
    expect(result.policyPlanHash).toMatch(/^[0-9a-f]{64}$/);
    // Validate ran BEFORE writing, and POST carried If-Match ETag
    expect(calls.map((c) => `${c.method} ${c.url.split("/api/v2")[1]}`)).toEqual([
      "POST /oauth/token",
      "GET /tailnet/-/acl",
      "POST /tailnet/-/acl/validate",
      "POST /tailnet/-/acl",
    ]);
    expect(calls[3]?.headers?.["If-Match"]).toBe('"etag-v1"');

    // User's existing rules and hosts were preserved alongside OpsCrew's tags
    const written = JSON.parse(storedPolicy) as {
      hosts: Record<string, string>;
      tagOwners: Record<string, string[]>;
      acls: Array<{ src: string[]; dst: string[] }>;
    };
    expect(written.hosts).toEqual({ "office-nas": "100.64.0.50" });
    expect(written.tagOwners["tag:existing"]).toEqual(["autogroup:admin"]);
    expect(written.tagOwners["tag:opscrew-demo"]).toEqual(["autogroup:admin"]);
    expect(written.acls.some((r) => r.dst.includes("office-nas:*"))).toBe(true);

    // Approval showed diff and bound the SHA-256 hash; secrets are redacted
    const policyApproval = approvals.requests.find((r) => r.planHash === result.policyPlanHash);
    expect(policyApproval?.details).toContain("+");
    expect(policyApproval?.details).toContain("tag:opscrew-demo");
    expect(redactor.redact(`secret=${oauthSecret} token=${accessToken}`)).not.toContain(
      oauthSecret,
    );
    expect(redactor.redact(`secret=${oauthSecret} token=${accessToken}`)).not.toContain(
      accessToken,
    );

    // 412 conflict produces a clear error
    await expect(policyClient.setPolicy(storedPolicy, '"stale-etag"')).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: /412/,
    });

    // Changing ports (enabling Portainer) and re-running `vpnMesh` updates OpsCrew's own rules
    // cleanly using `network.mesh.appliedPolicy` instead of refusing as a conflict!
    const afterFirstJoin = await readArtifact("plan", deps.paths.files.plan);
    expect(afterFirstJoin.network?.mesh?.appliedPolicy).toBeDefined();
    await writeArtifact("plan", deps.paths.files.plan, {
      ...afterFirstJoin,
      portainer: { enabled: true, version: "2.33.1", access: "local" },
    });
    const updated = await vpnMesh(deps, {
      provider: "tailscale",
      services: { ...services, tailscalePolicy: policyClient },
    });
    expect(updated.policyApplied).toBe(true);
    const afterUpdateWritten = JSON.parse(storedPolicy) as typeof written;
    expect(afterUpdateWritten.acls.some((r) => r.dst.includes("tag:opscrew-demo:9443"))).toBe(true);
    expect(
      afterUpdateWritten.acls.filter((r) => r.dst.some((d) => d.startsWith("tag:opscrew-demo:"))),
    ).toHaveLength(2);

    // Disable Portainer locally so current desired differs from what's on Tailscale, then remove:
    // `--remove` still cleans up the previously applied rules cleanly!
    const beforeRemove = await readArtifact("plan", deps.paths.files.plan);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...beforeRemove,
      portainer: undefined,
    });

    // Removing the mesh takes OpsCrew's managed section back out of Tailscale's ACL policy
    const removed = await vpnMesh(deps, {
      provider: "tailscale",
      remove: true,
      services: { ...services, tailscalePolicy: policyClient },
    });
    expect(removed.removed).toBe(true);
    expect(removed.policyApplied).toBe(true);
    const afterRemovePolicy = JSON.parse(storedPolicy) as typeof written;
    expect(afterRemovePolicy.hosts).toEqual({ "office-nas": "100.64.0.50" });
    expect(afterRemovePolicy.tagOwners).toEqual({ "tag:existing": ["autogroup:admin"] });
    expect(afterRemovePolicy.acls).toEqual([
      { action: "accept", src: ["group:eng"], dst: ["office-nas:*"] },
    ]);
  });

  it("configures Headscale v0.29.9, warns on empty Headscale allow-all policy, applies via CLI, and cleans up on --remove", async () => {
    const authKey = fakeSecret("headscale-key");
    const { deps, approvals, applies, services } = await setup({
      env: { TS_AUTHKEY: authKey },
      headscaleInstalled: true,
    });

    // First write against an EMPTY Headscale policy warns explicitly that it replaces allow-all
    let liveHeadscalePolicy = "";
    const result = await vpnMesh(deps, {
      provider: "headscale",
      controlUrl: "https://headscale.example.com",
      headscaleAdminUsers: ["ops@"],
      services: {
        ...services,
        readHeadscalePolicy: async () => liveHeadscalePolicy,
      },
    });
    expect(result.provider).toBe("headscale");
    expect(result.controlUrl).toBe("https://headscale.example.com");
    expect(result.headscaleConfig).toContain("server_url: https://headscale.example.com");
    expect(result.headscaleCompose).toContain(HEADSCALE_PINNED_VERSION);
    expect(result.aclPolicy).not.toContain("autogroup:admin");
    expect(result.aclPolicy).toContain("group:opscrew-admins");
    expect(result.policyApplied).toBe(true);
    expect(applies[0]?.options.secrets?.tailscaleAuthKey).toBe(authKey);
    const hsApproval = approvals.requests.find((r) => r.planHash === result.policyPlanHash);
    expect(hsApproval?.details).toContain("allow-all");
    expect(hsApproval?.details).toContain("headscale policy check --file");

    const appliedPolicy = String(applies[0]?.plan.steps[0]?.params.headscalePolicy ?? "");
    liveHeadscalePolicy = appliedPolicy;
    expect(appliedPolicy).toContain("group:opscrew-admins");
    expect(appliedPolicy).not.toContain("autogroup:admin");

    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect(networkStatusLines(plan, [], []).join("\n")).toContain(
      "Private network (Headscale (https://headscale.example.com)):",
    );

    const listed = await vpnList(deps, { services });
    expect(listed.devices).toEqual([]);

    // Removing the mesh clears plan.network cleanly and removes OpsCrew's section from Headscale policy
    const removed = await vpnMesh(deps, {
      provider: "headscale",
      remove: true,
      services: {
        ...services,
        readHeadscalePolicy: async () => liveHeadscalePolicy,
      },
    });
    expect(removed.removed).toBe(true);
    expect(removed.applied).toBe(true);
    expect(removed.policyApplied).toBe(true);
    const removalPolicy = String(applies.at(-1)?.plan.steps[0]?.params.headscalePolicy ?? "");
    expect(JSON.parse(removalPolicy)).toEqual({ groups: {}, tagOwners: {}, acls: [] });
    const afterRemove = await readArtifact("plan", deps.paths.files.plan);
    expect(afterRemove.network).toBeUndefined();
  });

  it("closes and opens public SSH on a mesh-only app using tailnet addresses and refuses vpn mesh --remove while closed", async () => {
    const authKey = fakeSecret("tailscale-key", "public-ssh");
    const { deps, applies, services } = await setup({
      env: { OPSCREW_MESH_AUTHKEY: authKey },
      runner: "server",
    });

    await vpnMesh(deps, { provider: "tailscale", services });
    const afterJoin = await readArtifact("plan", deps.paths.files.plan);

    // privateReach resolves the tailnet address once publicSsh is closed
    const reach = await privateReach(
      deps,
      {
        ...afterJoin,
        network: { ...(afterJoin.network as NonNullable<DeployPlan["network"]>), publicSsh: false },
      },
      "app",
      { port: 22, own: false },
    );
    expect(reach).toEqual({ host: "100.64.0.10", port: 22 });

    // Refuses closing public SSH when this computer is NOT connected to the tailnet
    await expect(
      closePublicSsh(deps, {
        services: {
          ...services,
          readLocalTailscale: async () => undefined,
          provision: async () => ({
            applied: true,
            planHash: "a".repeat(64),
            files: [],
            hostPlanHashes: [],
            hostApplied: false,
            outputs: {},
          }),
        },
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: /not connected to the app's Tailscale mesh network/,
    });

    // Closing public SSH succeeds when this computer IS on the tailnet
    const closed = await closePublicSsh(deps, {
      services: {
        ...services,
        provision: async () => ({
          applied: true,
          planHash: "a".repeat(64),
          files: [],
          hostPlanHashes: [],
          hostApplied: false,
          outputs: {},
        }),
      },
    });
    expect(closed.open).toBe(false);
    expect(closed.hostApplied).toBe(true);
    const closePlan = applies.at(-1)?.plan;
    expect(closePlan?.steps[0]?.id).toBe("public-ssh");
    expect(closePlan?.steps[0]?.params.interface).toBe("tailscale0");

    // Refuses `vpn mesh --remove` while public SSH is closed on a mesh-only app
    await expect(
      vpnMesh(deps, { provider: "tailscale", remove: true, services }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: /Public SSH is closed and this mesh network is the only private path/,
      hint: /opscrew secure --open-public-ssh/,
    });

    // Opening public SSH restores public SSH and then allows --remove
    const opened = await openPublicSsh(deps, {
      services: {
        ...services,
        provision: async () => ({
          applied: true,
          planHash: "b".repeat(64),
          files: [],
          hostPlanHashes: [],
          hostApplied: false,
          outputs: {},
        }),
      },
    });
    expect(opened.open).toBe(true);

    const removed = await vpnMesh(deps, { provider: "tailscale", remove: true, services });
    expect(removed.removed).toBe(true);
  });

  it("reports tailscale-mesh drift when a server leaves the mesh and zero drift when connected", async () => {
    const authKey = fakeSecret("tailscale-key", "drift");
    const { deps, services } = await setup({ env: { OPSCREW_MESH_AUTHKEY: authKey } });
    await vpnMesh(deps, { provider: "tailscale", services });
    const plan = await readArtifact("plan", deps.paths.files.plan);

    const connectedFacts = HostFactsSchema.parse({
      ...freshFacts({ user: "deploy", privilege: "docker" }),
      firewall: {
        ufw: "active",
        ufwRules: [
          {
            rule: "allow in on tailscale0 to any port 22 proto tcp",
            comment: "opscrew-network-ssh",
          },
        ],
        ufwDefaults: { incoming: "deny", outgoing: "allow", routed: "deny" },
        foreign: [],
      },
      tailscale: {
        installed: true,
        running: true,
        backendState: "Running",
        hostname: "demo-app",
        ips: ["100.64.0.10"],
        dnsName: "demo-app.tailnet.ts.net",
        tags: ["tag:opscrew-demo"],
        headscaleInstalled: false,
        netfilterMode: "off",
      },
    });

    const notes: string[] = [];
    const clean = await serversDrift(deps, plan, notes, {
      services: {
        remote: () => ({ host: "app", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) }),
      },
      inspect: async () => connectedFacts,
    });
    expect(clean).toEqual([]);

    // Server left the mesh (BackendState: NeedsLogin)
    const leftFacts = HostFactsSchema.parse({
      ...connectedFacts,
      tailscale: {
        ...connectedFacts.tailscale,
        backendState: "NeedsLogin",
        ips: [],
      },
    });
    const drifted = await serversDrift(deps, plan, notes, {
      services: {
        remote: () => ({ host: "app", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) }),
      },
      inspect: async () => leftFacts,
    });
    expect(drifted).toHaveLength(1);
    expect(drifted[0]).toMatchObject({
      area: "tailscale-mesh",
      detail: expect.stringMatching(/left the Tailscale mesh network \(state: NeedsLogin\)/),
    });

    // Server joined without --netfilter-mode=off -> drift reports it
    const netfilterDriftFacts = HostFactsSchema.parse({
      ...connectedFacts,
      tailscale: {
        ...connectedFacts.tailscale,
        netfilterMode: "on",
      },
    });
    const nfDrifted = await serversDrift(deps, plan, notes, {
      services: {
        remote: () => ({ host: "app", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) }),
      },
      inspect: async () => netfilterDriftFacts,
    });
    expect(nfDrifted).toHaveLength(1);
    expect(nfDrifted[0]).toMatchObject({
      area: "tailscale-mesh",
      detail: expect.stringMatching(/--netfilter-mode=off/),
    });
  });

  it("refuses Headscale without HTTPS controlUrl or with embedded login, and refuses missing auth key cleanly", async () => {
    const { deps, services } = await setup();
    await expect(
      vpnMesh(deps, { provider: "headscale", controlUrl: "http://insecure.example.com", services }),
    ).rejects.toThrow(/https/i);

    await expect(
      vpnMesh(deps, {
        provider: "headscale",
        controlUrl: "https://user:pass@headscale.example.com",
        services,
      }),
    ).rejects.toThrow(/embedded credentials/i);

    await expect(vpnMesh(deps, { provider: "tailscale", services })).rejects.toMatchObject({
      message: /reusable, pre-authorised, non-ephemeral/,
      hint: /OPSCREW_MESH_AUTHKEY/,
    });
  });

  it("never claims pre-existing identical user ACL rules in appliedPolicy, so --remove never deletes them", async () => {
    const { deps, services } = await setup();
    const { buildMeshAclPolicy } = await import("@opscrew/iac-templates");
    const initialPlan = await readArtifact("plan", deps.paths.files.plan);
    const previewPlan = {
      ...initialPlan,
      network: {
        members: [],
        devices: [],
        grants: [],
        publicSsh: true,
        mesh: {
          provider: "tailscale" as const,
          tags: ["tag:opscrew-demo"],
          operatorTag: "tag:opscrew-demo-operator",
          acceptDns: false,
          nodes: [],
        },
      },
    };
    const userAuthored = `${JSON.stringify(buildMeshAclPolicy(previewPlan, { sshPort: 22 }), null, 2)}\n`;
    const writtenPolicies: string[] = [];
    const fakePolicy = {
      getPolicy: async () => ({ policyText: userAuthored, etag: '"etag-user"' }),
      validatePolicy: async () => {},
      setPolicy: async (policyJson: string) => {
        writtenPolicies.push(policyJson);
      },
    };
    deps.env.OPSCREW_MESH_AUTHKEY = fakeSecret("tailscale-key", "user-rules");

    await vpnMesh(deps, {
      provider: "tailscale",
      services: { ...services, tailscalePolicy: fakePolicy },
    });
    const afterJoin = await readArtifact("plan", deps.paths.files.plan);
    expect(writtenPolicies).toEqual([]);
    expect(afterJoin.network?.mesh?.appliedPolicy).toBeUndefined();

    // Removing the mesh MUST leave the user's identical ACL rules untouched.
    await vpnMesh(deps, {
      provider: "tailscale",
      remove: true,
      services: { ...services, tailscalePolicy: fakePolicy },
    });
    expect(writtenPolicies).toEqual([]);
  });
});
