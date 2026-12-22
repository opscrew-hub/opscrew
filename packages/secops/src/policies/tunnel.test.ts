import type { PolicyResult } from "@opscrew/contracts";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { blockingPolicyFailures, evaluatePlanPolicies } from "./plan";

const ACCESS_APPLICATION = "cloudflare_zero_trust_access_application";
const ACCESS_POLICY = "cloudflare_zero_trust_access_policy";
const SERVICE_TOKEN = "cloudflare_zero_trust_access_service_token";
const DOMAIN = "shop.example.com";
const SSH_HOST = "ssh-shop.example.com";
const PORTAINER_HOST = "portainer-shop.example.com";
// The user's Portainer as the webhook connector reaches it: a name, never an address.
const PORTAINER_ORIGIN = "https://nas.home.arpa:9443";

function deployPlan(target: Record<string, unknown>, dns: Record<string, unknown> = {}) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
    target,
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [{ item: "Your own server", monthly: { amount: 0, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-21T00:00:00.000Z",
    },
    codeChanges: [],
    infra: { engine: "tofu" },
    dns: { provider: "cloudflare", domain: DOMAIN, zone: "example.com", proxied: true, ...dns },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {},
  });
}

const ownPlan = (access: "tunnel" | "public" = "tunnel") =>
  deployPlan({ provider: "own", mode: "vps-compose", arch: "amd64", access });
/** A Portainer target serving the app and its `www.` alias (`www`) through the app's tunnel. */
const portainerPlan = (redeploy: "cloudflare" | "updater" = "cloudflare", www = true) =>
  deployPlan(
    {
      provider: "portainer",
      mode: "portainer-stack",
      environmentId: 3,
      arch: "amd64",
      redeploy,
      web: { mode: "tunnel" },
    },
    { www },
  );

interface Resource {
  module: string;
  type: string;
  name: string;
  index?: string;
  values: Record<string, unknown>;
  unknown?: Record<string, unknown>;
}

/** An include item as the Cloudflare provider plans it: every selector, unset ones null. */
function include(selectors: Record<string, unknown>) {
  return {
    any_valid_service_token: null,
    email: null,
    everyone: null,
    service_token: null,
    ...selectors,
  };
}

/** The deploy's policy: a Service Auth policy whose only include is the (unknown) token. */
function deployPolicy(): Resource {
  return {
    module: "access",
    type: "cloudflare_zero_trust_access_policy",
    name: "ssh",
    index: "[0]",
    values: {
      name: "OpsCrew deploy (shop)",
      decision: "non_identity",
      include: [include({ service_token: {} })],
    },
    unknown: { id: true, include: [{ service_token: { token_id: true } }] },
  };
}

/** The deploy service's Access application in front of `hostname`, with its policy's id unknown. */
function serviceApplication(hostname: string, label: string): Resource {
  return {
    module: "access",
    type: "cloudflare_zero_trust_access_application",
    name: "ssh",
    index: "[0]",
    values: {
      name: `OpsCrew ${label} (shop)`,
      type: "self_hosted",
      domain: hostname,
      destinations: [{ type: "public", uri: hostname }],
      service_auth_401_redirect: true,
      policies: [{ precedence: 1 }],
    },
    unknown: { id: true, policies: [{ id: true }] },
  };
}

function serviceToken(): Resource {
  return {
    module: "access",
    type: "cloudflare_zero_trust_access_service_token",
    name: "ssh",
    index: "[0]",
    values: { name: "OpsCrew deploy (shop)", duration: "forever" },
    unknown: { id: true, client_id: true, client_secret: true },
  };
}

function tunnel(module: string): Resource {
  return {
    module,
    type: "cloudflare_zero_trust_tunnel_cloudflared",
    name: "this",
    values: { name: "opscrew-shop", config_src: "cloudflare" },
    unknown: { id: true },
  };
}

function tunnelConfig(module: string, ingress: Record<string, unknown>[]): Resource {
  return {
    module,
    type: "cloudflare_zero_trust_tunnel_cloudflared_config",
    name: "this",
    values: { config: { ingress } },
    unknown: { tunnel_id: true },
  };
}

function route(service: string, hostname: string | null = null, path: string | null = null) {
  return { hostname, path, service, origin_request: null };
}

const CATCH_ALL = route("http_status:404");

/** A tunnel's record of `hostname`: a proxied CNAME to the (unknown) tunnel id. */
function record(module: string, hostname: string): Resource {
  return {
    module,
    type: "cloudflare_dns_record",
    name: "route",
    index: `["${hostname}"]`,
    values: { name: hostname, type: "CNAME", ttl: 1, proxied: true, comment: "Managed by OpsCrew" },
    unknown: { id: true, content: true },
  };
}

/** The app's own Access (`security.cloudflareAccess`) with its health route's bypass. */
function appAccess(): Resource[] {
  return [
    {
      module: "access",
      type: "cloudflare_zero_trust_access_policy",
      name: "app",
      index: "[0]",
      values: {
        name: "OpsCrew app (shop)",
        decision: "allow",
        include: [include({ email: { email: "alice@example.com" } })],
      },
      unknown: { id: true },
    },
    {
      module: "access",
      type: "cloudflare_zero_trust_access_application",
      name: "app",
      index: "[0]",
      values: {
        type: "self_hosted",
        domain: DOMAIN,
        destinations: [{ type: "public", uri: DOMAIN }],
        policies: [{ precedence: 1 }],
      },
      unknown: { id: true, policies: [{ id: true }] },
    },
    {
      module: "access",
      type: "cloudflare_zero_trust_access_policy",
      name: "app_health",
      index: "[0]",
      values: {
        name: "OpsCrew app health bypass (shop)",
        decision: "bypass",
        include: [include({ everyone: {} })],
      },
      unknown: { id: true },
    },
    {
      module: "access",
      type: "cloudflare_zero_trust_access_application",
      name: "app_health",
      index: "[0]",
      values: {
        type: "self_hosted",
        domain: `${DOMAIN}/health`,
        destinations: [{ type: "public", uri: `${DOMAIN}/health` }],
        policies: [{ precedence: 1 }],
      },
      unknown: { id: true, policies: [{ id: true }] },
    },
  ];
}

/**
 * The references the engine lists for `<type>.<name>[0].id` of each name, as in
 * `policies = [{ id = cloudflare_zero_trust_access_policy.<name>[0].id, … }]`. A name with a dot is
 * a whole reference of its own (`var.extra_policy_id`), listed as it is.
 */
function references(type: string, names: string[]) {
  return names.flatMap((name) =>
    name.includes(".")
      ? [name]
      : [`${type}.${name}[0].id`, `${type}.${name}[0]`, `${type}.${name}`],
  );
}

/**
 * `show -json` of a root: its resources in `planned_values` (unknown attributes left out, as the
 * engine does), their `after_unknown`, the root's `variables`, and the access module's
 * configuration: the policies each application references (`applications`, by application name)
 * and the service tokens each policy's include references (`includes`, by policy name).
 */
function planJson(
  resources: Resource[],
  applications: Record<string, string[]> = { ssh: ["ssh"] },
  {
    includes = { ssh: ["ssh"] },
    variables = {},
  }: { includes?: Record<string, string[]>; variables?: Record<string, unknown> } = {},
) {
  const address = (r: Resource) => `module.${r.module}.${r.type}.${r.name}${r.index ?? ""}`;
  const modules = [...new Set(resources.map((r) => r.module))];
  return {
    format_version: "1.2",
    planned_values: {
      root_module: {
        child_modules: modules.map((module) => ({
          address: `module.${module}`,
          resources: resources
            .filter((r) => r.module === module)
            .map((r) => ({
              address: address(r),
              mode: "managed",
              type: r.type,
              name: r.name,
              values: r.values,
            })),
        })),
      },
    },
    variables: Object.fromEntries(
      Object.entries(variables).map(([name, value]) => [name, { value }]),
    ),
    resource_changes: resources.map((r) => ({
      address: address(r),
      type: r.type,
      change: { actions: ["create"], after_unknown: r.unknown ?? {} },
    })),
    configuration: {
      root_module: {
        module_calls: {
          access: {
            source: "../modules/cloudflare-access",
            module: {
              resources: [
                ...Object.entries(applications).map(([name, policies]) => ({
                  address: `${ACCESS_APPLICATION}.${name}`,
                  mode: "managed",
                  type: ACCESS_APPLICATION,
                  name,
                  expressions: {
                    policies: { references: references(ACCESS_POLICY, policies) },
                  },
                })),
                ...Object.entries(includes).map(([name, tokens]) => ({
                  address: `${ACCESS_POLICY}.${name}`,
                  mode: "managed",
                  type: ACCESS_POLICY,
                  name,
                  expressions: { include: { references: references(SERVICE_TOKEN, tokens) } },
                })),
              ],
            },
          },
        },
      },
    },
  };
}

/** The own-server-over-tunnel root: the 7 resources of a server with no app Access. */
function ownTunnelResources(options: { appAccess?: boolean } = {}): Resource[] {
  return [
    tunnel("tunnel"),
    tunnelConfig("tunnel", [
      route("http://localhost:18080", DOMAIN),
      route("ssh://localhost:22", SSH_HOST),
      CATCH_ALL,
    ]),
    record("tunnel", DOMAIN),
    record("tunnel", SSH_HOST),
    serviceToken(),
    deployPolicy(),
    serviceApplication(SSH_HOST, "SSH"),
    ...(options.appAccess ? appAccess() : []),
  ];
}

const OWN_REFERENCES = { ssh: ["ssh"], app: ["app"], app_health: ["app_health"] };

/** Portainer on a subdomain of a server, behind the listed emails' one-time PIN login. */
function portainerUi(): Resource[] {
  return [
    {
      module: "access",
      type: ACCESS_POLICY,
      name: "portainer",
      index: "[0]",
      values: {
        name: "OpsCrew Portainer (shop)",
        decision: "allow",
        include: [include({ email: { email: "alice@example.com" } })],
      },
      unknown: { id: true },
    },
    {
      module: "access",
      type: ACCESS_APPLICATION,
      name: "portainer",
      index: "[0]",
      values: {
        type: "self_hosted",
        domain: PORTAINER_HOST,
        destinations: [{ type: "public", uri: PORTAINER_HOST }],
        policies: [{ precedence: 1 }],
      },
      unknown: { id: true, policies: [{ id: true }] },
    },
  ];
}

/** The Portainer root's webhook hostname, as OpsCrew writes it from the deploy plan. */
const PORTAINER_VARIABLES = { portainer_hostname: PORTAINER_HOST };

/** The Portainer root: the app's tunnel to Caddy, and the webhook's tunnel behind Access. */
function portainerResources(): Resource[] {
  return [
    tunnel("tunnel"),
    tunnelConfig("tunnel", [
      route("http://caddy:80", DOMAIN),
      route("http://caddy:80", `www.${DOMAIN}`),
      CATCH_ALL,
    ]),
    record("tunnel", DOMAIN),
    record("tunnel", `www.${DOMAIN}`),
    tunnel("portainer_tunnel"),
    tunnelConfig("portainer_tunnel", [
      {
        ...route(PORTAINER_ORIGIN, PORTAINER_HOST, "^/api/stacks/webhooks/"),
        origin_request: { no_tls_verify: true },
      },
      CATCH_ALL,
    ]),
    record("portainer_tunnel", PORTAINER_HOST),
    serviceToken(),
    deployPolicy(),
    serviceApplication(PORTAINER_HOST, "Portainer webhook"),
  ];
}

const TUNNEL_POLICIES = ["tunnel-ssh-access", "tunnel-ingress", "tunnel-ssh-dns"];

function tunnelResults(results: PolicyResult[]) {
  return results.filter((r) => TUNNEL_POLICIES.includes(r.policyId));
}

function only(results: PolicyResult[], policyId: string): PolicyResult {
  const matching = results.filter((r) => r.policyId === policyId);
  expect(matching).toHaveLength(1);
  return matching[0] as PolicyResult;
}

/** `resources` with the one of `type` and `name` changed by `change`. */
function mutate(
  resources: Resource[],
  type: string,
  name: string,
  change: (r: Resource) => Resource,
): Resource[] {
  return resources.map((r) => (r.type === type && r.name === name ? change(r) : r));
}

describe("evaluatePlanPolicies on a tunnel carrying the deploy's SSH (#492)", () => {
  it("passes every check on the own-server-over-tunnel root, with or without app Access", () => {
    for (const withAppAccess of [false, true]) {
      const results = evaluatePlanPolicies(
        planJson(ownTunnelResources({ appAccess: withAppAccess }), OWN_REFERENCES),
        ownPlan(),
      );
      expect(blockingPolicyFailures(results)).toEqual([]);
      const tunnelChecks = tunnelResults(results);
      expect(tunnelChecks.map((r) => [r.policyId, r.severity, r.passed])).toEqual([
        ["tunnel-ingress", "high", true],
        ["tunnel-ssh-access", "high", true],
        ["tunnel-ssh-dns", "high", true],
      ]);
      expect(only(results, "tunnel-ssh-access").resource).toBe(
        "module.access.cloudflare_zero_trust_access_application.ssh[0]",
      );
      expect(only(results, "tunnel-ssh-dns").resource).toBe(
        `module.tunnel.cloudflare_dns_record.route["${SSH_HOST}"]`,
      );
    }
  });

  it("checks the Portainer root's tunnels and the webhook's Access and record", () => {
    const results = evaluatePlanPolicies(
      planJson(portainerResources(), undefined, { variables: PORTAINER_VARIABLES }),
      portainerPlan(),
    );
    expect(blockingPolicyFailures(results)).toEqual([]);
    expect(tunnelResults(results).map((r) => [r.policyId, r.resource, r.passed])).toEqual([
      [
        "tunnel-ingress",
        "module.tunnel.cloudflare_zero_trust_tunnel_cloudflared_config.this",
        true,
      ],
      [
        "tunnel-ingress",
        "module.portainer_tunnel.cloudflare_zero_trust_tunnel_cloudflared_config.this",
        true,
      ],
      ["tunnel-ssh-access", "module.access.cloudflare_zero_trust_access_application.ssh[0]", true],
      [
        "tunnel-ssh-dns",
        `module.portainer_tunnel.cloudflare_dns_record.route["${PORTAINER_HOST}"]`,
        true,
      ],
    ]);
    expect(only(results, "tunnel-ssh-access").title).toBe(
      "Cloudflare Access lets only the deploy's service token reach its webhook",
    );
    // The messages never carry the Portainer's origin.
    expect(JSON.stringify(results)).not.toContain(PORTAINER_ORIGIN);
  });

  describe("Portainer's webhook (#492 on the Portainer root)", () => {
    const portainerResults = (
      resources: Resource[],
      variables: Record<string, unknown> = PORTAINER_VARIABLES,
    ) => evaluatePlanPolicies(planJson(resources, undefined, { variables }), portainerPlan());
    /** The root with the webhook's route changed by `change`. */
    const webhookRoute = (
      resources: Resource[],
      change: (rule: Record<string, unknown>) => Record<string, unknown>,
    ) =>
      mutate(resources, "cloudflare_zero_trust_tunnel_cloudflared_config", "this", (r) => {
        if (r.module !== "portainer_tunnel") return r;
        const ingress = (r.values.config as { ingress: Record<string, unknown>[] }).ingress;
        return { ...r, values: { config: { ingress: [change(ingress[0] ?? {}), CATCH_ALL] } } };
      });

    it("checks the deploy plan's webhook hostname when its route loses the path and its policy is no longer Service Auth", () => {
      const resources = mutate(
        webhookRoute(portainerResources(), (rule) => ({ ...rule, path: null })),
        ACCESS_POLICY,
        "ssh",
        (r) => ({
          ...r,
          values: { ...r.values, decision: "allow", include: [include({ everyone: {} })] },
        }),
      );
      const result = only(portainerResults(resources), "tunnel-ssh-access");
      expect(result.passed).toBe(false);
      expect(result.message).toContain(PORTAINER_HOST);
      expect(result.message).toContain("the policy OpsCrew deploy (shop) lets in more");
    });

    it("fails a plan that does not name the webhook's hostname", () => {
      for (const variables of [{}, { portainer_hostname: "" }, { portainer_hostname: null }]) {
        const failures = portainerResults(portainerResources(), variables).filter(
          (r) => r.policyId === "tunnel-ssh-access" && !r.passed,
        );
        expect(failures.map((r) => r.message)).toContain(
          "The plan does not name Portainer's webhook hostname (the root's portainer_hostname variable), so OpsCrew cannot check what protects the deploy's webhook. Render the infrastructure again with `opscrew provision`.",
        );
      }
    });

    it("fails when no route serves the webhook's hostname", () => {
      const elsewhere = webhookRoute(portainerResources(), (rule) => ({
        ...rule,
        hostname: "portainer-2-shop.example.com",
      }));
      const failures = portainerResults(elsewhere).filter((r) => !r.passed);
      expect(failures.map((r) => r.message)).toContain(
        `No tunnel route serves ${PORTAINER_HOST}, the deploy's webhook hostname. Render the infrastructure again with \`opscrew provision\`.`,
      );
    });

    it("fails a missing webhook record unless the root holds the protected records back", () => {
      const noRecord = portainerResources().filter(
        (r) => !(r.type === "cloudflare_dns_record" && r.values.name === PORTAINER_HOST),
      );
      const result = only(portainerResults(noRecord), "tunnel-ssh-dns");
      expect(result.passed).toBe(false);
      expect(result.message).toContain(PORTAINER_HOST);
      const heldBack = portainerResults(
        noRecord.filter((r) => r.type !== ACCESS_APPLICATION),
        { ...PORTAINER_VARIABLES, access_applications: false, protected_route_records: false },
      );
      expect(blockingPolicyFailures(heldBack)).toEqual([]);
      expect(heldBack.map((r) => r.policyId)).not.toContain("tunnel-ssh-dns");
    });

    it("needs no webhook hostname when Portainer's updater redeploys", () => {
      const appTunnelOnly = portainerResources().filter((r) => r.module === "tunnel");
      const results = evaluatePlanPolicies(planJson(appTunnelOnly, {}), portainerPlan("updater"));
      expect(blockingPolicyFailures(results)).toEqual([]);
      expect(results.map((r) => r.policyId)).not.toContain("tunnel-ssh-access");
    });

    describe("the hostnames a Portainer target's tunnels route", () => {
      const ingressFailures = (resources: Resource[], plan = portainerPlan()) =>
        evaluatePlanPolicies(
          planJson(resources, undefined, { variables: PORTAINER_VARIABLES }),
          plan,
        ).filter((r) => r.policyId === "tunnel-ingress" && !r.passed);

      it("passes every route OpsCrew renders: the app's domain, its www. alias and the webhook's", () => {
        expect(ingressFailures(portainerResources())).toEqual([]);
        // The updater's root has only the app's tunnel.
        const appTunnelOnly = portainerResources().filter((r) => r.module === "tunnel");
        expect(ingressFailures(appTunnelOnly, portainerPlan("updater"))).toEqual([]);
      });

      it("fails an extra hostname routed to Portainer, on either tunnel", () => {
        const extra = route(PORTAINER_ORIGIN, "admin-shop.example.com");
        for (const module of ["portainer_tunnel", "tunnel"]) {
          const resources = mutate(
            portainerResources(),
            "cloudflare_zero_trust_tunnel_cloudflared_config",
            "this",
            (r) => {
              if (r.module !== module) return r;
              const ingress = (r.values.config as { ingress: Record<string, unknown>[] }).ingress;
              return { ...r, values: { config: { ingress: [extra, ...ingress] } } };
            },
          );
          const failures = ingressFailures(resources);
          expect(
            failures.map((r) => r.resource),
            module,
          ).toEqual([`module.${module}.cloudflare_zero_trust_tunnel_cloudflared_config.this`]);
          expect(failures[0]?.message).toContain(
            "admin-shop.example.com is not a hostname OpsCrew routes on a Portainer target",
          );
          expect(failures[0]?.message).toMatch(
            /Render the infrastructure again with `opscrew provision`\.$/,
          );
          expect(failures[0]?.message).not.toContain(PORTAINER_ORIGIN);
        }
      });

      it("fails the www. alias when the deploy plan has none", () => {
        const failures = ingressFailures(portainerResources(), portainerPlan("cloudflare", false));
        expect(failures).toHaveLength(1);
        expect(failures[0]?.message).toContain(`www.${DOMAIN} is not a hostname OpsCrew routes`);
      });

      it("fails the webhook's hostname when the updater redeploys, which has no webhook", () => {
        const failures = ingressFailures(portainerResources(), portainerPlan("updater"));
        expect(failures.map((r) => r.resource)).toEqual([
          "module.portainer_tunnel.cloudflare_zero_trust_tunnel_cloudflared_config.this",
        ]);
        expect(failures[0]?.message).toContain(
          `${PORTAINER_HOST} is not a hostname OpsCrew routes`,
        );
      });
    });

    const withPolicyInclude = (resources: Resource[]) =>
      mutate(resources, ACCESS_POLICY, "ssh", (r) => ({
        ...r,
        values: {
          ...r.values,
          include: [include({ service_token: {} }), include({ everyone: {} })],
        },
      }));

    it("fails an everyone include on the webhook's Service Auth policy", () => {
      const result = only(
        portainerResults(withPolicyInclude(portainerResources())),
        "tunnel-ssh-access",
      );
      expect(result.passed).toBe(false);
      expect(result.message).toContain(PORTAINER_HOST);
      expect(result.message).toContain("may guard the deploy's webhook");
    });

    it("fails the webhook's hostname with a record and no Access application", () => {
      const result = only(
        portainerResults(portainerResources().filter((r) => r.type !== ACCESS_APPLICATION)),
        "tunnel-ssh-access",
      );
      expect(result.passed).toBe(false);
      expect(result.message).toContain("anyone could reach the deploy's webhook");
    });

    it("fails an address record or an unproxied record for the webhook's hostname", () => {
      for (const values of [{ type: "A" }, { proxied: false }]) {
        const resources = portainerResources().map((r) =>
          r.type === "cloudflare_dns_record" && r.values.name === PORTAINER_HOST
            ? { ...r, values: { ...r.values, ...values } }
            : r,
        );
        const result = only(portainerResults(resources), "tunnel-ssh-dns");
        expect(result.passed).toBe(false);
        expect(result.title).toBe("The webhook's DNS record points at the tunnel");
      }
    });

    it("still checks the webhook's hostname when its route loses the path, by its Service Auth application", () => {
      const wholePortainer = mutate(
        withPolicyInclude(portainerResources()),
        "cloudflare_zero_trust_tunnel_cloudflared_config",
        "this",
        (r) =>
          r.module === "portainer_tunnel"
            ? {
                ...r,
                values: {
                  config: { ingress: [route(PORTAINER_ORIGIN, PORTAINER_HOST), CATCH_ALL] },
                },
              }
            : r,
      );
      const result = only(portainerResults(wholePortainer), "tunnel-ssh-access");
      expect(result.passed).toBe(false);
      expect(result.message).toContain(PORTAINER_HOST);
    });
  });

  it("leaves Portainer's UI on a server to its own email login", () => {
    // Portainer on a subdomain of a server: an allow policy for the listed emails, not Service Auth.
    const resources = mutate(
      [...ownTunnelResources(), ...portainerUi()],
      "cloudflare_zero_trust_tunnel_cloudflared_config",
      "this",
      (r) => ({
        ...r,
        values: {
          config: {
            ingress: [
              route("http://localhost:18080", DOMAIN),
              route("ssh://localhost:22", SSH_HOST),
              {
                ...route("https://localhost:9443", PORTAINER_HOST),
                origin_request: { no_tls_verify: true },
              },
              CATCH_ALL,
            ],
          },
        },
      }),
    );
    const results = evaluatePlanPolicies(
      planJson([...resources, record("tunnel", PORTAINER_HOST)], {
        ...OWN_REFERENCES,
        portainer: ["portainer"],
      }),
      ownPlan(),
    );
    expect(blockingPolicyFailures(results)).toEqual([]);
    expect(
      tunnelResults(results)
        .filter((r) => r.policyId !== "tunnel-ingress")
        .map((r) => r.resource),
    ).toEqual([
      "module.access.cloudflare_zero_trust_access_application.ssh[0]",
      `module.tunnel.cloudflare_dns_record.route["${SSH_HOST}"]`,
    ]);
  });

  describe("SSH's Access application", () => {
    const accessResult = (
      resources: Resource[],
      applications: Record<string, string[]> = OWN_REFERENCES,
      includes?: Record<string, string[]>,
    ) =>
      only(
        evaluatePlanPolicies(planJson(resources, applications, { includes }), ownPlan()),
        "tunnel-ssh-access",
      );
    const failsAccess = (...args: Parameters<typeof accessResult>) => {
      const result = accessResult(...args);
      expect(result.passed).toBe(false);
      expect(result.severity).toBe("high");
      expect(result.message).toMatch(/Render the infrastructure again with `opscrew provision`\.$/);
      return result;
    };
    /**
     * A later plan: every id known, the deploy's policy including the planned token by its id, and
     * the SSH application's one entry pointing at `sshPolicyId`, with `entry`'s fields added.
     */
    const withIds = (sshPolicyId: string, entry: Record<string, unknown> = {}) =>
      ownTunnelResources({ appAccess: true }).map((r) => {
        if (r.type === SERVICE_TOKEN) {
          return { ...r, values: { ...r.values, id: "token-ssh" }, unknown: {} };
        }
        if (r.type === ACCESS_POLICY) {
          const includes =
            r.name === "ssh" ? [include({ service_token: { token_id: "token-ssh" } })] : undefined;
          const values = {
            ...r.values,
            id: `policy-${r.name}`,
            ...(includes ? { include: includes } : {}),
          };
          return { ...r, values, unknown: {} };
        }
        if (r.type === ACCESS_APPLICATION) {
          const id = r.name === "ssh" ? sshPolicyId : `policy-${r.name}`;
          const policies = [{ id, precedence: 1, ...(r.name === "ssh" ? entry : {}) }];
          return { ...r, values: { ...r.values, policies }, unknown: {} };
        }
        return r;
      });

    it("fails an everyone include next to the service token", () => {
      failsAccess(
        mutate(ownTunnelResources(), "cloudflare_zero_trust_access_policy", "ssh", (r) => ({
          ...r,
          values: {
            ...r.values,
            include: [include({ service_token: {} }), include({ everyone: {} })],
          },
        })),
      );
    });

    it("fails an include with any service token of the account", () => {
      failsAccess(
        mutate(ownTunnelResources(), "cloudflare_zero_trust_access_policy", "ssh", (r) => ({
          ...r,
          values: { ...r.values, include: [include({ any_valid_service_token: {} })] },
        })),
      );
    });

    it("fails a bypass decision on the deploy's policy", () => {
      failsAccess(
        mutate(ownTunnelResources(), "cloudflare_zero_trust_access_policy", "ssh", (r) => ({
          ...r,
          values: { ...r.values, decision: "bypass" },
        })),
      );
    });

    it("fails the health route's bypass policy added to the SSH application", () => {
      const resources = mutate(
        ownTunnelResources({ appAccess: true }),
        "cloudflare_zero_trust_access_application",
        "ssh",
        (r) => ({
          ...r,
          values: { ...r.values, policies: [{ precedence: 1 }, { precedence: 2 }] },
          unknown: { id: true, policies: [{ id: true }, { id: true }] },
        }),
      );
      const result = failsAccess(resources, { ...OWN_REFERENCES, ssh: ["ssh", "app_health"] });
      expect(result.message).toContain("OpsCrew app health bypass (shop)");
    });

    it("matches known policy ids on a later plan, and fails one that is not the deploy's", () => {
      expect(accessResult(withIds("policy-ssh"), {}).passed).toBe(true);
      failsAccess(withIds("policy-app_health"), {});
      // A policy the plan does not hold cannot be checked.
      failsAccess(withIds("policy-elsewhere"), {});
    });

    it("fails two entries without known ids when only one planned policy is referenced", () => {
      const twoEntries = mutate(ownTunnelResources(), ACCESS_APPLICATION, "ssh", (r) => ({
        ...r,
        values: { ...r.values, policies: [{ precedence: 1 }, { precedence: 2 }] },
        unknown: { id: true, policies: [{ id: true }, { id: true }] },
      }));
      // `policies = [{ id = …access_policy.ssh[0].id }, { id = var.extra_policy_id }]`
      const result = failsAccess(twoEntries, { ssh: ["ssh", "var.extra_policy_id"] });
      expect(result.message).toContain(
        "OpsCrew cannot tell which policies module.access.cloudflare_zero_trust_access_application.ssh[0] has",
      );
      // The second entry's policy is not in the configuration's references at all.
      failsAccess(twoEntries, { ssh: ["ssh"] });
    });

    it("fails a policies expression that references anything but the module's access policies", () => {
      for (const reference of [
        "var.extra_policy_id",
        "local.policy_id",
        "data.cloudflare_zero_trust_access_policy.shared.id",
        "module.policies.id",
        "cloudflare_zero_trust_access_policy.app[0].decision",
      ]) {
        const result = failsAccess(ownTunnelResources(), { ssh: ["ssh", reference] });
        expect(result.message, reference).toContain("OpsCrew cannot tell which policies");
      }
    });

    it("checks a policy written into the application's own entry", () => {
      // A first plan: the entry's id is unknown, and it carries a bypass for everyone.
      const inline = mutate(ownTunnelResources(), ACCESS_APPLICATION, "ssh", (r) => ({
        ...r,
        values: {
          ...r.values,
          policies: [{ precedence: 1, decision: "bypass", include: [include({ everyone: {} })] }],
        },
      }));
      expect(failsAccess(inline).message).toContain(
        "a policy written into module.access.cloudflare_zero_trust_access_application.ssh[0] lets in more than the deploy's service token",
      );
      // A later plan: the entry carries the deploy's own decision and include, or other ones.
      const token = include({ service_token: { token_id: "token-ssh" } });
      expect(
        accessResult(withIds("policy-ssh", { decision: "non_identity", include: [token] }), {})
          .passed,
      ).toBe(true);
      failsAccess(withIds("policy-ssh", { decision: "bypass" }), {});
      failsAccess(
        withIds("policy-ssh", { decision: "non_identity", include: [include({ everyone: {} })] }),
        {},
      );
      failsAccess(
        withIds("policy-ssh", {
          decision: "non_identity",
          include: [include({ service_token: { token_id: "token-elsewhere" } })],
        }),
        {},
      );
    });

    it("accepts only a service token the plan holds in the deploy's policy", () => {
      // A later plan: the include's known token id must be a planned token's.
      const otherToken = mutate(withIds("policy-ssh"), ACCESS_POLICY, "ssh", (r) => ({
        ...r,
        values: {
          ...r.values,
          include: [include({ service_token: { token_id: "token-elsewhere" } })],
        },
      }));
      expect(failsAccess(otherToken, {}).message).toContain(
        "the policy OpsCrew deploy (shop) lets in more than the deploy's service token",
      );
      // A first plan: the unknown token id must come from a service token of the module.
      failsAccess(ownTunnelResources(), OWN_REFERENCES, { ssh: ["module.tokens.token_id"] });
      failsAccess(ownTunnelResources(), OWN_REFERENCES, { ssh: ["ssh", "var.token_id"] });
      failsAccess(ownTunnelResources(), OWN_REFERENCES, { ssh: ["missing"] });
      failsAccess(ownTunnelResources(), OWN_REFERENCES, {});
    });

    it("fails closed when it cannot tell which policies the application has", () => {
      failsAccess(ownTunnelResources(), {});
    });

    it("fails an SSH hostname with a DNS record and no Access application", () => {
      const result = failsAccess(
        ownTunnelResources().filter((r) => r.type !== "cloudflare_zero_trust_access_application"),
        {},
      );
      expect(result.message).toContain(SSH_HOST);
    });

    describe("held back during a Cloudflare move", () => {
      const heldBack = () =>
        ownTunnelResources().filter(
          (r) =>
            r.type !== ACCESS_APPLICATION &&
            !(r.type === "cloudflare_dns_record" && r.values.name === SSH_HOST),
        );
      const HELD_BACK = { access_applications: false, protected_route_records: false };

      it("passes while the root holds Access applications and their records back", () => {
        const results = evaluatePlanPolicies(
          planJson(heldBack(), {}, { variables: HELD_BACK }),
          ownPlan(),
        );
        expect(only(results, "tunnel-ssh-access").passed).toBe(true);
        expect(results.map((r) => r.policyId)).not.toContain("tunnel-ssh-dns");
      });

      it("fails a missing application when the root does not hold them back", () => {
        for (const variables of [{}, { access_applications: true }]) {
          const result = only(
            evaluatePlanPolicies(planJson(heldBack(), {}, { variables }), ownPlan()),
            "tunnel-ssh-access",
          );
          expect(result.passed).toBe(false);
          expect(result.message).toContain("does not hold Access applications back");
        }
      });

      it("fails a wildcard SSH hostname, which no record named exactly and no application covers", () => {
        const wildcard = mutate(
          ownTunnelResources(),
          "cloudflare_zero_trust_tunnel_cloudflared_config",
          "this",
          (r) => ({
            ...r,
            values: {
              config: {
                ingress: [
                  route("http://localhost:18080", DOMAIN),
                  route("ssh://localhost:22", "*.example.com"),
                  CATCH_ALL,
                ],
              },
            },
          }),
        );
        const results = evaluatePlanPolicies(planJson(wildcard), ownPlan());
        expect(only(results, "tunnel-ssh-access").passed).toBe(false);
      });

      it("finds a record named relative to the zone", () => {
        // `ssh-shop` in example.com: an A record that would show the server's address.
        const relative: Resource = {
          ...record("tunnel", "ssh-shop"),
          values: { name: "ssh-shop", type: "A", content: "203.0.113.7", ttl: 1, proxied: false },
          unknown: { id: true },
        };
        const results = evaluatePlanPolicies(
          planJson([...heldBack(), relative], {}, { variables: HELD_BACK }),
          ownPlan(),
        );
        const access = only(results, "tunnel-ssh-access");
        expect(access.passed).toBe(false);
        expect(access.message).toContain("but the plan gives it a DNS record");
        const dns = only(results, "tunnel-ssh-dns");
        expect(dns.passed).toBe(false);
        expect(dns.resource).toBe('module.tunnel.cloudflare_dns_record.route["ssh-shop"]');
        expect(JSON.stringify(results)).not.toContain("203.0.113.7");
      });
    });
  });

  describe("the tunnel's routes", () => {
    const failsIngress = (ingress: Record<string, unknown>[]) => {
      const resources = mutate(
        ownTunnelResources(),
        "cloudflare_zero_trust_tunnel_cloudflared_config",
        "this",
        (r) => ({ ...r, values: { config: { ingress } } }),
      );
      const result = only(evaluatePlanPolicies(planJson(resources), ownPlan()), "tunnel-ingress");
      expect(result.passed).toBe(false);
      expect(result.severity).toBe("high");
      return result;
    };

    it("fails an extra route to another host", () => {
      const result = failsIngress([
        route("http://localhost:18080", DOMAIN),
        route("ssh://localhost:22", SSH_HOST),
        route("tcp://db.internal:5432", "db-shop.example.com"),
        CATCH_ALL,
      ]);
      expect(result.message).toContain("db-shop.example.com");
      expect(result.message).not.toContain("db.internal");
    });

    it("fails a route that leaves the server on a tunnel without SSH (#492 item 2)", () => {
      // A server whose tunnel serves only Portainer's UI: its connector runs on the server too.
      const resources = [
        tunnel("tunnel"),
        tunnelConfig("tunnel", [
          route("https://localhost:9443", PORTAINER_HOST),
          route("tcp://db.internal:5432", "db-shop.example.com"),
          CATCH_ALL,
        ]),
        record("tunnel", PORTAINER_HOST),
      ];
      const result = only(
        evaluatePlanPolicies(planJson(resources, {}), ownPlan("public")),
        "tunnel-ingress",
      );
      expect(result.passed).toBe(false);
      expect(result.message).toContain("db-shop.example.com goes somewhere other than the server");
      expect(result.message).not.toContain("db.internal");
      const local = resources.map((r) =>
        r.type === "cloudflare_zero_trust_tunnel_cloudflared_config"
          ? {
              ...r,
              values: {
                config: { ingress: [route("https://localhost:9443", PORTAINER_HOST), CATCH_ALL] },
              },
            }
          : r,
      );
      const passing = evaluatePlanPolicies(planJson(local, {}), ownPlan("public"));
      expect(only(passing, "tunnel-ingress").passed).toBe(true);
    });

    it("fails SSH on a route without a hostname ahead of the app's", () => {
      // cloudflared would send the app's own hostname to sshd, with no Access in front of it.
      const result = failsIngress([
        route("ssh://localhost:22"),
        route("http://localhost:18080", DOMAIN),
        CATCH_ALL,
      ]);
      expect(result.message).toContain(
        "a route without a hostname comes before the last route, so it takes every hostname",
      );
      expect(result.message).toContain(
        "a route without a hostname carries SSH, which OpsCrew routes only for its one exact hostname",
      );
    });

    it("fails SSH on a wildcard hostname", () => {
      const result = failsIngress([
        route("http://localhost:18080", DOMAIN),
        route("ssh://localhost:22", "*.example.com"),
        CATCH_ALL,
      ]);
      expect(result.message).toContain(
        "*.example.com carries SSH, which OpsCrew routes only for its one exact hostname",
      );
    });

    it("fails any route without a hostname before the last one", () => {
      failsIngress([
        route("http://localhost:18080"),
        route("ssh://localhost:22", SSH_HOST),
        CATCH_ALL,
      ]);
      failsIngress([
        route("http://localhost:18080", null, "^/admin"),
        route("ssh://localhost:22", SSH_HOST),
        CATCH_ALL,
      ]);
    });

    it("fails SSH routed to another host", () => {
      failsIngress([
        route("http://localhost:18080", DOMAIN),
        route("ssh://other-host:22", SSH_HOST),
        CATCH_ALL,
      ]);
    });

    it("fails routes without the 404 catch-all last", () => {
      failsIngress([
        route("http://localhost:18080", DOMAIN),
        route("ssh://localhost:22", SSH_HOST),
      ]);
      failsIngress([
        route("http://localhost:18080", DOMAIN),
        route("ssh://localhost:22", SSH_HOST),
        route("http://localhost:18080"),
      ]);
    });

    it("fails closed on routes that are not known before apply", () => {
      const resources = mutate(
        ownTunnelResources(),
        "cloudflare_zero_trust_tunnel_cloudflared_config",
        "this",
        (r) => ({ ...r, values: {}, unknown: { tunnel_id: true, config: true } }),
      );
      const result = only(evaluatePlanPolicies(planJson(resources), ownPlan()), "tunnel-ingress");
      expect(result.passed).toBe(false);
    });

    it("accepts SSH on 127.0.0.1 and [::1]", () => {
      for (const host of ["127.0.0.1", "[::1]"]) {
        const resources = mutate(
          ownTunnelResources(),
          "cloudflare_zero_trust_tunnel_cloudflared_config",
          "this",
          (r) => ({
            ...r,
            values: { config: { ingress: [route(`ssh://${host}:22`, SSH_HOST), CATCH_ALL] } },
          }),
        );
        const results = evaluatePlanPolicies(planJson(resources), ownPlan());
        expect(only(results, "tunnel-ingress").passed).toBe(true);
      }
    });
  });

  describe("SSH's DNS record", () => {
    const sshRecord = (change: (values: Record<string, unknown>) => Record<string, unknown>) =>
      ownTunnelResources().map((r) => {
        if (r.type !== "cloudflare_dns_record" || r.values.name !== SSH_HOST) return r;
        return { ...r, values: change(r.values) };
      });
    const dnsResult = (resources: Resource[]) =>
      only(evaluatePlanPolicies(planJson(resources), ownPlan()), "tunnel-ssh-dns");

    it("fails an A record for the SSH hostname", () => {
      const result = dnsResult(sshRecord((values) => ({ ...values, type: "A" })));
      expect(result.passed).toBe(false);
      expect(result.severity).toBe("high");
    });

    it("fails a CNAME that is not proxied", () => {
      expect(dnsResult(sshRecord((values) => ({ ...values, proxied: false }))).passed).toBe(false);
    });

    it("checks a known target against the tunnel's id", () => {
      const withTunnelId = (content: string) =>
        mutate(
          sshRecord((values) => ({ ...values, content })),
          "cloudflare_zero_trust_tunnel_cloudflared_config",
          "this",
          (r) => ({ ...r, values: { ...r.values, tunnel_id: "tunnel-1" }, unknown: {} }),
        );
      expect(dnsResult(withTunnelId("tunnel-1.cfargotunnel.com")).passed).toBe(true);
      expect(dnsResult(withTunnelId("tunnel-2.cfargotunnel.com")).passed).toBe(false);
    });

    it("checks the SSH hostname's records whatever their case or final dot", () => {
      for (const name of ["SSH-shop.example.com", `${SSH_HOST}.`, "Ssh-Shop"]) {
        const extra: Resource = {
          ...record("tunnel", name),
          values: { name, type: "A", ttl: 1, proxied: true },
        };
        const results = evaluatePlanPolicies(planJson([...ownTunnelResources(), extra]), ownPlan());
        const failed = results.filter((r) => r.policyId === "tunnel-ssh-dns" && !r.passed);
        expect(
          failed.map((r) => r.resource),
          name,
        ).toEqual([`module.tunnel.cloudflare_dns_record.route["${name}"]`]);
      }
    });

    it("fails a known target while the tunnel's id is still unknown", () => {
      const elsewhere = sshRecord((values) => ({ ...values, content: "elsewhere.example.net" }));
      expect(dnsResult(elsewhere).passed).toBe(false);
    });
  });
});
