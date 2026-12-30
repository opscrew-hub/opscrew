import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { cloudHostChecks, ownServerHostChecks, runHostChecks } from "../hardening";
import {
  blockingPolicyFailures,
  closedPublicPorts,
  evaluatePlanPolicies,
  serverFirewallUpdates,
} from "./index";

function testPlan(publicPorts: { port: number; protocol: "tcp" | "udp"; purpose?: string }[] = []) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    app: {
      name: "mc",
      port: 8080,
      healthPath: "/healthz",
      dockerfile: "Dockerfile",
      memoryMb: 1024,
      env: [],
      ...(publicPorts.length > 0 ? { publicPorts } : {}),
    },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cx23",
      backups: false,
      edge: "caddy",
    },
    deploy: {
      strategy: publicPorts.length > 0 ? "recreate" : "rolling",
    },
    services: [],
    externalServices: [],
    dns: { provider: "cloudflare", domain: "mc.example.com", proxied: false, www: false },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: { sshAllowedCidrs: ["203.0.113.7/32"] },
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-01-01T00:00:00Z",
    },
    codeChanges: [],
    infra: { engine: "tofu", dir: "opscrew/infra" },
    deployment: {},
  });
}

function hetznerPlanJson(
  rules: { direction?: string; protocol: string; port?: string; source_ips: string[] }[],
  moduleName = "server",
) {
  return {
    planned_values: {
      root_module: {
        child_modules: [
          {
            address: `module.${moduleName}`,
            resources: [
              {
                address: `module.${moduleName}.hcloud_server.this`,
                type: "hcloud_server",
                name: "this",
                values: {
                  firewall_ids: [1],
                  ssh_keys: [1],
                  delete_protection: true,
                },
              },
              {
                address: `module.${moduleName}.hcloud_firewall.this`,
                type: "hcloud_firewall",
                name: "this",
                values: {
                  id: 1,
                  rule: rules.map((r) => ({ direction: "in", ...r })),
                },
              },
            ],
          },
        ],
      },
    },
    resource_changes: [],
  };
}

describe("SecOps policies for app.publicPorts (feature 067)", () => {
  it("allows plan-declared publicPorts on the app server firewall while blocking undeclared ports", () => {
    const plan = testPlan([
      { port: 25565, protocol: "tcp", purpose: "Minecraft Java" },
      { port: 19132, protocol: "udp", purpose: "Minecraft Bedrock" },
    ]);
    const baseRules = [
      { protocol: "tcp", port: "22", source_ips: ["203.0.113.7/32"] },
      { protocol: "tcp", port: "80", source_ips: ["0.0.0.0/0", "::/0"] },
      { protocol: "tcp", port: "443", source_ips: ["0.0.0.0/0", "::/0"] },
      { protocol: "udp", port: "443", source_ips: ["0.0.0.0/0", "::/0"] },
      { protocol: "tcp", port: "25565", source_ips: ["0.0.0.0/0", "::/0"] },
      { protocol: "udp", port: "19132", source_ips: ["0.0.0.0/0", "::/0"] },
    ];
    const results = evaluatePlanPolicies(hetznerPlanJson(baseRules), plan);
    expect(blockingPolicyFailures(results)).toEqual([]);
    const portPolicy = results.find((r) => r.policyId === "no-open-admin-ports");
    expect(portPolicy?.passed).toBe(true);
    expect(portPolicy?.message).toContain("tcp/25565");
    expect(portPolicy?.message).toContain("udp/19132");
    // The printed line is the title alone, so it names them as well (#750).
    expect(portPolicy?.title).toBe(
      "Only SSH, the web ports and the declared public ports (tcp/25565, udp/19132) are open to the internet",
    );

    // Undeclared port (e.g. Postgres 5432 or wrong protocol 25565/udp) MUST still fail critical.
    const withUndeclared = evaluatePlanPolicies(
      hetznerPlanJson([
        ...baseRules,
        { protocol: "tcp", port: "5432", source_ips: ["0.0.0.0/0", "::/0"] },
        { protocol: "udp", port: "25565", source_ips: ["0.0.0.0/0", "::/0"] },
      ]),
      plan,
    );
    const badPolicy = withUndeclared.find((r) => r.policyId === "no-open-admin-ports");
    expect(badPolicy?.passed).toBe(false);
    expect(badPolicy?.message).toContain("tcp/5432");
    expect(badPolicy?.message).toContain("udp/25565");
  });

  it("never allows app.publicPorts on an extra server's firewall", () => {
    const plan = testPlan([{ port: 25565, protocol: "tcp" }]);
    const extraServerRules = [
      { protocol: "tcp", port: "22", source_ips: ["203.0.113.7/32"] },
      { protocol: "tcp", port: "25565", source_ips: ["0.0.0.0/0", "::/0"] },
    ];
    const results = evaluatePlanPolicies(hetznerPlanJson(extraServerRules, "server_db"), plan);
    const portPolicy = results.find((r) => r.policyId === "no-open-admin-ports");
    expect(portPolicy?.passed).toBe(false);
    expect(portPolicy?.message).toContain("tcp/25565");
  });

  it("detects publicPorts drift in serverFirewallUpdates for server-owned firewalls", () => {
    const planJson = {
      variables: {
        ssh_allowed_cidrs: { value: ["203.0.113.7/32"] },
        http_allowed_cidrs: { value: ["0.0.0.0/0", "::/0"] },
        public_ports: { value: [{ port: 25565, protocol: "tcp" }] },
      },
      configuration: {
        root_module: {
          module_calls: {
            server: {
              expressions: {
                public_ports: { references: ["var.public_ports"] },
              },
            },
          },
        },
      },
      planned_values: {
        root_module: {
          child_modules: [
            {
              address: "module.server",
              resources: [
                {
                  address: "module.server.kamatera_server.this",
                  type: "kamatera_server",
                  name: "this",
                  values: {},
                },
              ],
            },
          ],
        },
      },
      resource_changes: [
        {
          address: "module.server.kamatera_server.this",
          change: { actions: ["no-op"], before: {} },
        },
      ],
    };
    const updates = serverFirewallUpdates(planJson, {
      serverFirewallNetworks: {
        "module.server.kamatera_server.this": {
          ssh: ["203.0.113.7/32"],
          web: ["0.0.0.0/0", "::/0"],
          wireguard: "",
        },
      },
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.planned.publicPorts).toEqual(["25565/tcp"]);
    expect(updates[0]?.differences.join(" ")).toContain("public ports");
    expect(updates[0]?.differences.join(" ")).toContain("25565/tcp");
  });

  it("permits declared TCP publicPorts in cloudHostChecks and ownServerHostChecks while still flagging undeclared ports", async () => {
    const ssWithPublic = [
      "LISTEN 0 128 0.0.0.0:22 0.0.0.0:*",
      "LISTEN 0 128 0.0.0.0:80 0.0.0.0:*",
      "LISTEN 0 128 0.0.0.0:443 0.0.0.0:*",
      "LISTEN 0 128 0.0.0.0:25565 0.0.0.0:*",
    ].join("\n");
    const ssWithExtra = `${ssWithPublic}\nLISTEN 0 128 0.0.0.0:5432 0.0.0.0:*`;
    const makeRemote = (ssOut: string) => ({
      host: "198.51.100.10",
      run: async (cmd: string) => ({
        exitCode: 0,
        stdout: cmd === "ss -H -tln" ? ssOut : "",
        stderr: "",
      }),
    });

    const cloudCheck = cloudHostChecks([25565]).filter((c) => c.id === "listening-ports");
    const [cloudPass] = await runHostChecks(makeRemote(ssWithPublic), cloudCheck);
    expect(cloudPass?.status).toBe("pass");
    expect(cloudPass?.message).toContain("25565");

    const [cloudFail] = await runHostChecks(makeRemote(ssWithExtra), cloudCheck);
    expect(cloudFail?.status).toBe("fail");
    expect(cloudFail?.message).toContain("5432");

    const ownCheck = ownServerHostChecks({
      sshPorts: [2222],
      rootLogin: false,
      passwordsKept: false,
      publicTcpPorts: [25565],
    }).filter((c) => c.id === "listening-ports");
    const [ownPass] = await runHostChecks(
      makeRemote(ssWithPublic.replace(":22 ", ":2222 ")),
      ownCheck,
    );
    expect(ownPass?.status).toBe("pass");
    expect(ownPass?.message).toContain("25565");
  });
});

describe("the first app's firewall and the other apps on its server (094, 108)", () => {
  const ALL = ["0.0.0.0/0", "::/0"];
  const CLOUDFLARE = ["173.245.48.0/20", "2400:cb00::/32"];

  /** The plan of an app without a website, with `target` changes. */
  function firstApp(target: Record<string, unknown>) {
    const plan = testPlan([{ port: 27015, protocol: "udp" }]);
    const { port: _port, healthPath: _path, ...app } = plan.app;
    return DeployPlanSchema.parse({
      ...plan,
      app: { ...app, healthCheck: { kind: "process" } },
      dns: { provider: "none", proxied: false, www: false },
      target: { ...plan.target, ...target },
    });
  }
  /** Its server's rules: SSH, the web ports from `web`, its own port and `more`. */
  const rules = (web: string[], more: Parameters<typeof hetznerPlanJson>[0] = []) =>
    hetznerPlanJson([
      { protocol: "tcp", port: "22", source_ips: ["203.0.113.7/32"] },
      { protocol: "tcp", port: "80", source_ips: web },
      { protocol: "tcp", port: "443", source_ips: web },
      { protocol: "udp", port: "443", source_ips: web },
      { protocol: "udp", port: "27015", source_ips: ALL },
      ...more,
    ]);
  const policy = (results: ReturnType<typeof evaluatePlanPolicies>, id: string) =>
    results.find((result) => result.policyId === id);

  it("allows the ports target.sharedPorts lists, and no other", () => {
    const plan = firstApp({ sharedPorts: [{ app: "valheim", port: 2466, protocol: "udp" }] });
    const shared = { protocol: "udp", port: "2466", source_ips: ALL };
    const results = evaluatePlanPolicies(rules(ALL, [shared]), plan);
    expect(blockingPolicyFailures(results)).toEqual([]);
    expect(policy(results, "no-open-admin-ports")?.message).toContain("udp/2466");
    const other = { protocol: "udp", port: "2467", source_ips: ALL };
    const refused = evaluatePlanPolicies(rules(ALL, [shared, other]), plan);
    expect(policy(refused, "no-open-admin-ports")).toMatchObject({ passed: false });
  });

  it("holds the web ports to Cloudflare with target.sharedWeb, and only then", () => {
    const shared = firstApp({ sharedWeb: "cloudflare" });
    expect(
      policy(evaluatePlanPolicies(rules(CLOUDFLARE), shared), "origin-cloudflare-only"),
    ).toMatchObject({ passed: true, title: "Web ports accept only Cloudflare" });
    expect(
      policy(evaluatePlanPolicies(rules(ALL), shared), "origin-cloudflare-only"),
    ).toMatchObject({ passed: false });
    const without = evaluatePlanPolicies(rules(ALL), firstApp({}));
    expect(policy(without, "origin-cloudflare-only")).toBeUndefined();
    expect(blockingPolicyFailures(without)).toEqual([]);
  });
});

describe("closedPublicPorts (094, FR-9427)", () => {
  const ALL = ["0.0.0.0/0", "::/0"];
  const open = (protocol: string, port: string, source_ips = ALL) => ({
    direction: "in",
    protocol,
    port,
    source_ips,
  });
  const WEB = [open("tcp", "22"), open("tcp", "80"), open("tcp", "443"), open("udp", "443")];

  /** A Hetzner plan whose server firewall goes from the rules `before` to `after`. */
  function hetzner(before: ReturnType<typeof open>[], after: ReturnType<typeof open>[]) {
    return {
      ...hetznerPlanJson(after),
      resource_changes: [
        {
          address: "module.server.hcloud_firewall.this",
          type: "hcloud_firewall",
          name: "this",
          change: { actions: ["update"], before: { rule: before }, after: { rule: after } },
        },
      ],
    };
  }

  it("names the public ports a plan takes out of the server's firewall, in order", () => {
    const before = [...WEB, open("udp", "27016"), open("udp", "2466"), open("udp", "2456")];
    expect(closedPublicPorts(hetzner(before, [...WEB, open("udp", "2456")]), "hetzner")).toEqual([
      "2466/udp",
      "27016/udp",
    ]);
  });

  it("names none when every port stays, is new, was not public, or is SSH's or the web's", () => {
    const game = open("udp", "2466");
    expect(closedPublicPorts(hetzner([...WEB, game], [...WEB, game]), "hetzner")).toEqual([]);
    expect(closedPublicPorts(hetzner(WEB, [...WEB, game]), "hetzner")).toEqual([]);
    const limited = open("tcp", "9000", ["203.0.113.7/32"]);
    expect(closedPublicPorts(hetzner([...WEB, limited], WEB), "hetzner")).toEqual([]);
    expect(closedPublicPorts(hetzner(WEB, [open("tcp", "22")]), "hetzner")).toEqual([]);
  });

  it("names none for a new server or a plan whose rules it can't read", () => {
    expect(closedPublicPorts(hetznerPlanJson(WEB), "hetzner")).toEqual([]);
    expect(closedPublicPorts(hetzner([...WEB, open("udp", "2466")], []), "hetzner")).toEqual([]);
    expect(closedPublicPorts(undefined, "hetzner")).toEqual([]);
    expect(closedPublicPorts({}, "no-such-provider")).toEqual([]);
  });

  it("reads a provider that keeps each rule in a resource of its own", () => {
    const address = (port: number) => `module.server.ionoscloud_firewall.this["udp-${port}"]`;
    const values = (port: number) => ({
      protocol: "UDP",
      type: "INGRESS",
      port_range_start: port,
      port_range_end: port,
    });
    const change = (port: number, after: unknown) => ({
      address: address(port),
      type: "ionoscloud_firewall",
      name: "this",
      change: { actions: [after === null ? "delete" : "no-op"], before: values(port), after },
    });
    const planJson = {
      planned_values: {
        root_module: {
          child_modules: [
            {
              address: "module.server",
              resources: [
                {
                  address: address(2456),
                  type: "ionoscloud_firewall",
                  name: "this",
                  values: values(2456),
                },
              ],
            },
          ],
        },
      },
      resource_changes: [change(2456, values(2456)), change(2466, null)],
    };
    expect(closedPublicPorts(planJson, "ionos")).toEqual(["2466/udp"]);
  });
});
