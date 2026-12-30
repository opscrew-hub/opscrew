import type { PolicyResult } from "@opscrew/contracts";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { blockingPolicyFailures, evaluatePlanPolicies } from "./plan";
import { OTHER_ORIGIN_VALUE, PORTAINER_ORIGIN_VALUE, SENSITIVE_VALUE } from "./plan-json";

const ACCESS_APPLICATION = "cloudflare_zero_trust_access_application";
const ACCESS_POLICY = "cloudflare_zero_trust_access_policy";
const SERVICE_TOKEN = "cloudflare_zero_trust_access_service_token";
const TUNNEL = "cloudflare_zero_trust_tunnel_cloudflared";
const TUNNEL_CONFIG = "cloudflare_zero_trust_tunnel_cloudflared_config";
const DOMAIN = "shop.example.com";
/**
 * A Portainer target's app domain: the zone itself, as a `www.` alias through the tunnel needs
 * (Cloudflare's certificate covers only one level below the zone, so the plan schema refuses
 * `www.shop.example.com`).
 */
const PORTAINER_DOMAIN = "example.com";
const SSH_HOST = "ssh-shop.example.com";
const PORTAINER_HOST = "portainer-shop.example.com";
// The user's Portainer as the webhook connector reaches it: a name, never an address.
const PORTAINER_ORIGIN = "https://nas.home.arpa:9443";
/** Portainer's UI on a subdomain of a server, behind the listed emails' login. */
const PORTAINER_UI_HOST = "portainer.example.com";
const PORTAINER_UI = {
  enabled: true,
  version: "2.33.1",
  access: "subdomain",
  hostname: PORTAINER_UI_HOST,
  allowedEmails: ["alice@example.com"],
};
const WEBHOOK_PATH = "^/api/stacks/webhooks/";

function deployPlan(
  target: Record<string, unknown>,
  dns: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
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
    ...extra,
  });
}

const ownPlan = (access: "tunnel" | "public" = "tunnel", extra: Record<string, unknown> = {}) =>
  deployPlan({ provider: "own", mode: "vps-compose", arch: "amd64", access }, {}, extra);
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
    { domain: PORTAINER_DOMAIN, www },
  );

interface Resource {
  module: string;
  type: string;
  name: string;
  index?: string;
  values: Record<string, unknown>;
  unknown?: Record<string, unknown>;
  /** The plan's actions on it (default `["create"]`); only `delete` or `forget` leaves it unplanned. */
  actions?: string[];
  /** Why the plan replaces it (`action_reason`). */
  reason?: string;
  /** Configuration expressions in place of the ones {@link planJson} writes. */
  expressions?: Record<string, unknown>;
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

const addressOf = (r: Resource) => `module.${r.module}.${r.type}.${r.name}${r.index ?? ""}`;

/** The references the engine lists for `cloudflare_zero_trust_tunnel_cloudflared.<name>.id`. */
const tunnelReferences = (name = "this") => [`${TUNNEL}.${name}.id`, `${TUNNEL}.${name}`];

/**
 * A resource's configuration expressions as OpsCrew's modules write them: each planned value as a
 * constant, a tunnel config's `tunnel_id` and a record's `content` from its module's tunnel, the
 * policies each application references (`applications`, by application name) and the service
 * tokens each policy's include references (`includes`, by policy name), then the resource's own.
 */
function expressionsOf(
  r: Resource,
  applications: Record<string, string[]>,
  includes: Record<string, string[]>,
): Record<string, unknown> {
  const policies = r.type === ACCESS_APPLICATION ? applications[r.name] : undefined;
  const tokens = r.type === ACCESS_POLICY ? includes[r.name] : undefined;
  return {
    ...Object.fromEntries(
      Object.entries(r.values).map(([key, value]) => [key, { constant_value: value }]),
    ),
    ...(r.type === TUNNEL_CONFIG ? { tunnel_id: { references: tunnelReferences() } } : {}),
    ...(r.type === "cloudflare_dns_record" ? { content: { references: tunnelReferences() } } : {}),
    ...(policies ? { policies: { references: references(ACCESS_POLICY, policies) } } : {}),
    ...(tokens ? { include: { references: references(SERVICE_TOKEN, tokens) } } : {}),
    ...r.expressions,
  };
}

/**
 * `show -json` of a root: its resources in `planned_values` (unknown attributes left out, as the
 * engine does, and only those the plan keeps), their actions and `after_unknown`, the root's
 * `variables` (sshd's port 22 unless given), and each module's configuration
 * ({@link expressionsOf}), with the arguments' expressions the root passes each module in
 * `calls`.
 */
function planJson(
  resources: Resource[],
  applications: Record<string, string[]> = { ssh: ["ssh"] },
  {
    includes = { ssh: ["ssh"] },
    variables = {},
    calls = {},
  }: {
    includes?: Record<string, string[]>;
    variables?: Record<string, unknown>;
    calls?: Record<string, Record<string, unknown>>;
  } = {},
) {
  const actions = (r: Resource) => r.actions ?? ["create"];
  const planned = resources.filter(
    (r) => !actions(r).every((action) => action === "delete" || action === "forget"),
  );
  const modules = (list: Resource[]) => [...new Set(list.map((r) => r.module))];
  return {
    format_version: "1.2",
    planned_values: {
      root_module: {
        child_modules: modules(planned).map((module) => ({
          address: `module.${module}`,
          resources: planned
            .filter((r) => r.module === module)
            .map((r) => ({
              address: addressOf(r),
              mode: "managed",
              type: r.type,
              name: r.name,
              values: r.values,
            })),
        })),
      },
    },
    variables: Object.fromEntries(
      Object.entries({ ssh_port: 22, ...variables }).map(([name, value]) => [name, { value }]),
    ),
    resource_changes: resources.map((r) => ({
      address: addressOf(r),
      mode: "managed",
      type: r.type,
      change: { actions: actions(r), after_unknown: r.unknown ?? {} },
      ...(r.reason ? { action_reason: r.reason } : {}),
    })),
    configuration: {
      root_module: {
        module_calls: Object.fromEntries(
          modules(resources).map((module) => {
            const configured = new Map<string, Record<string, unknown>>();
            for (const resource of resources.filter((r) => r.module === module)) {
              const { type, name } = resource;
              configured.set(`${type}.${name}`, {
                address: `${type}.${name}`,
                mode: "managed",
                type,
                name,
                expressions: expressionsOf(resource, applications, includes),
              });
            }
            return [
              module,
              {
                source: `../modules/${module}`,
                ...(calls[module] === undefined ? {} : { expressions: calls[module] }),
                module: { resources: [...configured.values()] },
              },
            ];
          }),
        ),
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
        domain: PORTAINER_UI_HOST,
        destinations: [{ type: "public", uri: PORTAINER_UI_HOST }],
        policies: [{ precedence: 1 }],
      },
      unknown: { id: true, policies: [{ id: true }] },
    },
  ];
}

/**
 * The Portainer root's webhook hostname, as OpsCrew writes it from the deploy plan, and Portainer's
 * address as the CLI passes it (TF_VAR_portainer_origin).
 */
const PORTAINER_VARIABLES = {
  portainer_hostname: PORTAINER_HOST,
  portainer_origin: PORTAINER_ORIGIN,
};

/** The Portainer root: the app's tunnel to Caddy, and the webhook's tunnel behind Access. */
function portainerResources(): Resource[] {
  return [
    tunnel("tunnel"),
    tunnelConfig("tunnel", [
      route("http://caddy:80", PORTAINER_DOMAIN),
      route("http://caddy:80", `www.${PORTAINER_DOMAIN}`),
      CATCH_ALL,
    ]),
    record("tunnel", PORTAINER_DOMAIN),
    record("tunnel", `www.${PORTAINER_DOMAIN}`),
    tunnel("portainer_tunnel"),
    tunnelConfig("portainer_tunnel", [
      {
        ...route(PORTAINER_ORIGIN, PORTAINER_HOST, WEBHOOK_PATH),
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

/** The failures of `tunnel-checkable` in `plan`, for `deploy` (the own server over a tunnel). */
function checkable(plan: ReturnType<typeof planJson>, deploy = ownPlan()): PolicyResult[] {
  return evaluatePlanPolicies(plan, deploy).filter(
    (r) => r.policyId === "tunnel-checkable" && !r.passed,
  );
}

/** `resources` on a later plan of their tunnel: its id known, its config naming `tunnelId`. */
function knownTunnel(resources: Resource[], tunnelId = "tunnel-1"): Resource[] {
  const unchanged = { unknown: {}, actions: ["no-op"] };
  return resources.map((r) => {
    if (r.type === TUNNEL && r.name === "this") {
      return { ...r, values: { ...r.values, id: "tunnel-1" }, ...unchanged };
    }
    if (r.type === TUNNEL_CONFIG) {
      return { ...r, values: { ...r.values, tunnel_id: tunnelId }, ...unchanged };
    }
    return r;
  });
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

    it("fails a root whose portainer_hostname is not the deploy plan's webhook hostname (N-1)", () => {
      for (const hostname of [undefined, "", null, "portainer-other.example.com"]) {
        const failures = portainerResults(portainerResources(), {
          ...PORTAINER_VARIABLES,
          portainer_hostname: hostname,
        }).filter((r) => r.policyId === "tunnel-ssh-access" && !r.passed);
        expect(
          failures.map((r) => r.message),
          String(hostname),
        ).toContain(
          `The root's portainer_hostname is not ${PORTAINER_HOST}, the webhook's hostname OpsCrew derives from the deploy plan. Render the infrastructure again with \`opscrew provision\`.`,
        );
      }
      // Case and a final dot do not matter.
      const upper = portainerResults(portainerResources(), {
        ...PORTAINER_VARIABLES,
        portainer_hostname: `${PORTAINER_HOST.toUpperCase()}.`,
      });
      expect(blockingPolicyFailures(upper)).toEqual([]);
    });

    it("fails the webhook's route moved to another hostname", () => {
      const elsewhere = webhookRoute(portainerResources(), (rule) => ({
        ...rule,
        hostname: "portainer-2-shop.example.com",
      }));
      const result = only(
        portainerResults(elsewhere).filter((r) => !r.passed),
        "tunnel-ingress",
      );
      expect(result.resource).toBe(
        "module.portainer_tunnel.cloudflare_zero_trust_tunnel_cloudflared_config.this",
      );
      expect(result.message).toContain("portainer-2-shop.example.com");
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
            "The tunnel's routes are not the ones OpsCrew renders for the deploy plan, at: admin-shop.example.com;",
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
        expect(failures[0]?.message).toContain(`at: www.${PORTAINER_DOMAIN};`);
      });

      it("fails the webhook's hostname when the updater redeploys, which has no webhook", () => {
        const failures = ingressFailures(portainerResources(), portainerPlan("updater"));
        expect(failures.map((r) => r.resource)).toEqual([
          "module.portainer_tunnel.cloudflare_zero_trust_tunnel_cloudflared_config.this",
          "module.portainer_tunnel.cloudflare_zero_trust_tunnel_cloudflared.this",
        ]);
        expect(failures[0]?.message).toContain(
          "OpsCrew renders no tunnel here for this deploy plan, so nothing may route through it.",
        );
      });

      it("fails the app's domain sent to Portainer or a stream, not Caddy (B-3)", () => {
        for (const service of [PORTAINER_ORIGIN, "bastion", "tcp://caddy:80"]) {
          const resources = mutate(
            portainerResources(),
            "cloudflare_zero_trust_tunnel_cloudflared_config",
            "this",
            (r) =>
              r.module === "tunnel"
                ? {
                    ...r,
                    values: {
                      config: {
                        ingress: [
                          route(service, PORTAINER_DOMAIN),
                          route("http://caddy:80", `www.${PORTAINER_DOMAIN}`),
                          CATCH_ALL,
                        ],
                      },
                    },
                  }
                : r,
          );
          const failures = ingressFailures(resources);
          expect(
            failures.map((r) => r.resource),
            service,
          ).toEqual(["module.tunnel.cloudflare_zero_trust_tunnel_cloudflared_config.this"]);
          expect(failures[0]?.message).toContain(`at: ${PORTAINER_DOMAIN}.`);
          expect(failures[0]?.message).not.toContain(PORTAINER_ORIGIN);
        }
      });

      it("fails the webhook's route to anything but the root's Portainer address", () => {
        const elsewhere = mutate(
          portainerResources(),
          "cloudflare_zero_trust_tunnel_cloudflared_config",
          "this",
          (r) => {
            if (r.module !== "portainer_tunnel") return r;
            const ingress = (r.values.config as { ingress: Record<string, unknown>[] }).ingress;
            return {
              ...r,
              values: {
                config: {
                  ingress: [{ ...ingress[0], service: "https://nas.home.arpa:9000" }, CATCH_ALL],
                },
              },
            };
          },
        );
        expect(ingressFailures(elsewhere).map((r) => r.resource)).toEqual([
          "module.portainer_tunnel.cloudflare_zero_trust_tunnel_cloudflared_config.this",
        ]);
        // Without the root's portainer_origin no route can match.
        const results = evaluatePlanPolicies(
          planJson(portainerResources(), undefined, {
            variables: { portainer_hostname: PORTAINER_HOST },
          }),
          portainerPlan(),
        );
        expect(
          results
            .filter((r) => r.policyId === "tunnel-ingress" && !r.passed)
            .map((r) => r.resource),
        ).toEqual(["module.portainer_tunnel.cloudflare_zero_trust_tunnel_cloudflared_config.this"]);
      });
    });

    describe("pull requests' previews behind the preview gate (113, D7)", () => {
      const PREVIEWS = "previews.example.com";
      const GATE = `gate.${PREVIEWS}`;
      const CADDY = "http://caddy:80";
      const plan = deployPlan(
        {
          provider: "portainer",
          mode: "portainer-stack",
          environmentId: 3,
          arch: "amd64",
          swarm: true,
          redeploy: "updater",
          web: { mode: "tunnel" },
        },
        { domain: undefined },
        {
          app: { name: "shop-preview", port: 3000, healthPath: "/health", env: [] },
          deploy: { snapshots: false },
          environment: {
            name: "preview",
            deploySource: { from: "main" },
            runner: "github",
            previews: { cap: 2, lifetimeDays: 7, domain: PREVIEWS, seed: null },
          },
        },
      );
      const resources = (routes = [route(CADDY, GATE), route(CADDY, `*.${PREVIEWS}`)]) => [
        tunnel("tunnel"),
        tunnelConfig("tunnel", [...routes, CATCH_ALL]),
        record("tunnel", GATE),
        record("tunnel", `*.${PREVIEWS}`),
      ];
      const failures = (planned: Resource[]) =>
        blockingPolicyFailures(evaluatePlanPolicies(planJson(planned, {}), plan));

      it("passes the gate's hostname and the previews' wildcard, both to the previews' Caddy", () => {
        expect(failures(resources())).toEqual([]);
      });

      it.each([
        [
          "Portainer behind the wildcard",
          [route(CADDY, GATE), route(PORTAINER_ORIGIN, `*.${PREVIEWS}`)],
        ],
        [
          "the gate's own containers",
          [route("http://gate:8080", GATE), route(CADDY, `*.${PREVIEWS}`)],
        ],
        [
          "another hostname",
          [route(CADDY, GATE), route(CADDY, `*.${PREVIEWS}`), route(CADDY, "example.com")],
        ],
        ["the wildcard before the gate", [route(CADDY, `*.${PREVIEWS}`), route(CADDY, GATE)]],
        ["the wildcard alone", [route(CADDY, `*.${PREVIEWS}`)]],
      ])("fails a tunnel that routes %s", (_what, routes) => {
        expect(failures(resources(routes)).map((r) => r.policyId)).toEqual(["tunnel-ingress"]);
      });

      it("fails a record of theirs that leads past the tunnel", () => {
        const direct = resources().map((r) =>
          r.type === "cloudflare_dns_record" && r.index === `["${GATE}"]`
            ? { ...r, values: { ...r.values, type: "A", content: "192.0.2.7" }, unknown: {} }
            : r,
        );
        expect(failures(direct).map((r) => r.policyId)).toEqual(["tunnel-host-dns"]);
      });

      it("fails a second tunnel beside theirs, also Portainer's webhook's", () => {
        const webhook = portainerResources().filter((r) => r.module === "portainer_tunnel");
        expect(failures([...resources(), ...webhook]).length).toBeGreaterThan(0);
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

    describe("the webhook's service in the plan provision evaluates, with sensitive values masked", () => {
      const WEBHOOK_CONFIG =
        "module.portainer_tunnel.cloudflare_zero_trust_tunnel_cloudflared_config.this";
      /**
       * A plan saved before the mask told Portainer's address apart: the address (a sensitive
       * variable) and the webhook route's service both read SENSITIVE_VALUE. The webhook tunnel's
       * `config` references `inner`, and the root passes its module `routes` referencing `routes`
       * (no expression when `undefined`).
       */
      const masked = (routes: string[] | undefined, inner = ["var.routes"]) => {
        const resources = mutate(
          webhookRoute(portainerResources(), (rule) => ({ ...rule, service: SENSITIVE_VALUE })),
          TUNNEL_CONFIG,
          "this",
          (r) =>
            r.module === "portainer_tunnel"
              ? { ...r, expressions: { config: { references: inner } } }
              : r,
        );
        return evaluatePlanPolicies(
          planJson(resources, undefined, {
            variables: { ...PORTAINER_VARIABLES, portainer_origin: SENSITIVE_VALUE },
            calls:
              routes === undefined ? {} : { portainer_tunnel: { routes: { references: routes } } },
          }),
          portainerPlan(),
        );
      };
      const webhookIngress = (results: PolicyResult[]) =>
        results.find((r) => r.policyId === "tunnel-ingress" && r.resource === WEBHOOK_CONFIG);

      it("passes it as Portainer's own address, and fails any other hidden value", () => {
        // The engine lists the same references for `replace(var.portainer_origin, …)`, so only the
        // mask shows that the service is the address itself.
        const results = (service: string) =>
          evaluatePlanPolicies(
            planJson(
              webhookRoute(portainerResources(), (rule) => ({ ...rule, service })),
              undefined,
              {
                variables: { ...PORTAINER_VARIABLES, portainer_origin: PORTAINER_ORIGIN_VALUE },
                calls: {
                  portainer_tunnel: {
                    routes: { references: ["var.portainer_hostname", "var.portainer_origin"] },
                  },
                },
              },
            ),
            portainerPlan(),
          );
        expect(blockingPolicyFailures(results(PORTAINER_ORIGIN_VALUE))).toEqual([]);
        const hidden = webhookIngress(results(SENSITIVE_VALUE));
        expect(hidden?.passed).toBe(false);
        expect(hidden?.message).toContain(`at: ${PORTAINER_HOST}.`);
      });

      it("fails an address another variables file put in place of OpsCrew's (round 5, L1)", () => {
        for (const service of [SENSITIVE_VALUE, OTHER_ORIGIN_VALUE]) {
          const results = evaluatePlanPolicies(
            planJson(
              webhookRoute(portainerResources(), (rule) => ({ ...rule, service })),
              undefined,
              {
                variables: { ...PORTAINER_VARIABLES, portainer_origin: OTHER_ORIGIN_VALUE },
                calls: {
                  portainer_tunnel: {
                    routes: { references: ["var.portainer_hostname", "var.portainer_origin"] },
                  },
                },
              },
            ),
            portainerPlan(),
          );
          expect(blockingPolicyFailures(results).length, service).toBeGreaterThan(0);
        }
      });

      it("passes it in an earlier plan while the configuration builds it from var.portainer_origin", () => {
        const results = masked(["var.portainer_hostname", "var.portainer_origin"]);
        expect(webhookIngress(results)?.passed).toBe(true);
        expect(blockingPolicyFailures(results)).toEqual([]);
      });

      it("fails it built from another variable, or with no expression to show where it comes from", () => {
        for (const results of [
          masked(["var.portainer_hostname", "var.other_secret"]),
          masked(undefined),
          masked(["var.portainer_hostname", "var.portainer_origin"], ["var.routes", "var.other"]),
        ]) {
          const result = webhookIngress(results);
          expect(result?.passed).toBe(false);
          expect(result?.message).toBe(
            `The plan hides the service of the route for ${PORTAINER_HOST} (a sensitive value), and its configuration does not show that it is Portainer's address alone (var.portainer_origin), so OpsCrew cannot check where the route goes. Render the infrastructure again with \`opscrew provision\`.`,
          );
        }
      });
    });
  });

  /** The own server's root with Portainer's UI on a subdomain, behind the listed emails' login. */
  const withUi = () => {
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
                ...route("https://localhost:9443", PORTAINER_UI_HOST),
                origin_request: { no_tls_verify: true },
              },
              CATCH_ALL,
            ],
          },
        },
      }),
    );
    return [...resources, record("tunnel", PORTAINER_UI_HOST)];
  };
  const uiResults = (resources: Resource[], portainer: Record<string, unknown> = PORTAINER_UI) =>
    evaluatePlanPolicies(
      planJson(resources, { ...OWN_REFERENCES, portainer: ["portainer"] }),
      ownPlan("tunnel", { portainer }),
    );

  it("leaves Portainer's UI on a server to its own email login", () => {
    // Portainer on a subdomain of a server: an allow policy for the listed emails, not Service Auth.
    const results = uiResults(withUi());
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

  describe("the other hostnames a tunnel serves (round 5, L4)", () => {
    const failed = (results: PolicyResult[]) =>
      results
        .filter((r) => !r.passed && r.severity === "high")
        .map((r) => [r.policyId, r.resource]);
    const UI_APPLICATION = `module.access.${ACCESS_APPLICATION}.portainer[0]`;
    const UI_FAILS = [["tunnel-host-access", UI_APPLICATION]];
    const uiPolicy = (values: Record<string, unknown>) =>
      mutate(withUi(), ACCESS_POLICY, "portainer", (r) => ({
        ...r,
        values: { ...r.values, ...values },
      }));

    it("passes the listed emails, in any order and case", () => {
      const emails = ["bob@example.com", "Alice@example.com"];
      const resources = uiPolicy({
        include: ["alice@example.com", "bob@example.com"].map((email) =>
          include({ email: { email } }),
        ),
      });
      expect(failed(uiResults(resources, { ...PORTAINER_UI, allowedEmails: emails }))).toEqual([]);
    });

    it("fails anyone else in Portainer's policy", () => {
      for (const values of [
        { decision: "bypass" },
        { include: [include({ everyone: {} })] },
        { include: [] },
        { include: [include({ email: { email: "mallory@example.com" } })] },
        {
          include: ["alice@example.com", "mallory@example.com"].map((email) =>
            include({ email: { email } }),
          ),
        },
        { include: [include({ email: { email: "alice@example.com" }, everyone: {} })] },
      ]) {
        expect(failed(uiResults(uiPolicy(values))), JSON.stringify(values)).toEqual(UI_FAILS);
      }
    });

    it("fails Portainer's hostname with no application, or with a second one", () => {
      const none = withUi().filter(
        (r) => !(r.type === ACCESS_APPLICATION && r.name === "portainer"),
      );
      expect(failed(uiResults(none))).toEqual([["tunnel-host-access", undefined]]);
      const second: Resource = {
        module: "edge",
        type: ACCESS_APPLICATION,
        name: "second",
        values: { type: "self_hosted", domain: `${PORTAINER_UI_HOST}/x`, policies: [] },
        unknown: { id: true },
      };
      expect(failed(uiResults([...withUi(), second]))).toEqual(UI_FAILS);
    });

    it("fails a record of Portainer's or the app's hostname that leaves the tunnel", () => {
      for (const host of [PORTAINER_UI_HOST, DOMAIN]) {
        for (const values of [
          { type: "A", content: "192.0.2.10" },
          { content: "elsewhere.example.net" },
          { proxied: false },
        ]) {
          const resources = withUi().map((r) =>
            r.type === "cloudflare_dns_record" && r.values.name === host
              ? {
                  ...r,
                  values: { ...r.values, ...values },
                  ...("content" in values ? { unknown: { id: true } } : {}),
                }
              : r,
          );
          expect(failed(uiResults(resources)), `${host} ${JSON.stringify(values)}`).toEqual([
            ["tunnel-host-dns", `module.tunnel.cloudflare_dns_record.route["${host}"]`],
          ]);
        }
      }
    });

    it("leaves the app's own hostnames public by choice", () => {
      const results = uiResults(withUi());
      expect(
        results.filter((r) => r.policyId === "tunnel-host-access").map((r) => r.resource),
      ).toEqual([UI_APPLICATION]);
      expect(results.filter((r) => r.policyId === "tunnel-host-dns")).toHaveLength(2);
    });

    describe("beside the previews' wildcard application (round 6)", () => {
      const WILDCARD = "*.example.com";
      const app = (uris: string[], module = "access"): Resource => ({
        module,
        type: ACCESS_APPLICATION,
        name: "app",
        index: "[0]",
        values: {
          type: "self_hosted",
          domain: uris[0],
          destinations: uris.map((uri) => ({ type: "public", uri })),
          policies: [{ precedence: 1 }],
        },
        unknown: { id: true, policies: [{ id: true }] },
      });
      const appPolicy = appAccess().filter((r) => r.type === ACCESS_POLICY && r.name === "app");
      /** A public server's root whose tunnel serves only Portainer's UI. */
      const uiAlone = (applications: Resource[], own = true) =>
        failed(
          evaluatePlanPolicies(
            planJson(
              [
                tunnel("tunnel"),
                tunnelConfig("tunnel", [
                  {
                    ...route("https://localhost:9443", PORTAINER_UI_HOST),
                    origin_request: { no_tls_verify: true },
                  },
                  CATCH_ALL,
                ]),
                record("tunnel", PORTAINER_UI_HOST),
                ...portainerUi().filter((r) => own || r.type !== ACCESS_APPLICATION),
                ...appPolicy,
                ...applications,
              ],
              { portainer: ["portainer"], app: ["app"] },
            ),
            ownPlan("public", { portainer: PORTAINER_UI }),
          ),
        );

      it("passes Portainer's hostname, whose own application is the more specific one", () => {
        expect(uiAlone([app([WILDCARD])])).toEqual([]);
      });

      it("fails it without its own application", () => {
        expect(uiAlone([app([WILDCARD])], false).map(([id]) => id)).toEqual(["tunnel-host-access"]);
      });

      it("fails an application that names the hostname or a path, or isn't the access module's", () => {
        for (const other of [
          app([WILDCARD, PORTAINER_UI_HOST]),
          app([WILDCARD, `${PORTAINER_UI_HOST}/api`]),
          app([`${WILDCARD}/api`]),
          { ...app([WILDCARD], "edge"), unknown: { id: true } },
        ]) {
          expect(uiAlone([other]), JSON.stringify(other.values)).toEqual(UI_FAILS);
        }
      });

      it("never passes the deploy's SSH hostname", () => {
        const results = evaluatePlanPolicies(
          planJson([...withUi(), ...appPolicy, app([WILDCARD])], {
            ...OWN_REFERENCES,
            portainer: ["portainer"],
          }),
          ownPlan("tunnel", { portainer: PORTAINER_UI }),
        );
        expect(failed(results)).toEqual([
          ["tunnel-ssh-access", `module.access.${ACCESS_APPLICATION}.ssh[0]`],
        ]);
      });
    });

    it("fails Beszel's dashboard open to everyone", () => {
      const HOST = "beszel.example.com";
      const beszel = (everyone: boolean): Resource[] => [
        tunnel("tunnel"),
        tunnelConfig("tunnel", [route("http://localhost:8090", HOST), CATCH_ALL]),
        record("tunnel", HOST),
        ...mutate(
          portainerUi().map((r) => ({
            ...r,
            name: "beszel",
            values:
              r.type === ACCESS_APPLICATION
                ? { ...r.values, domain: HOST, destinations: [{ type: "public", uri: HOST }] }
                : r.values,
          })),
          ACCESS_POLICY,
          "beszel",
          (r) =>
            everyone ? { ...r, values: { ...r.values, include: [include({ everyone: {} })] } } : r,
        ),
      ];
      const base = ownPlan("public");
      const plan = {
        ...base,
        observability: {
          ...base.observability,
          beszel: {
            enabled: true,
            access: "subdomain",
            hostname: HOST,
            allowedEmails: ["alice@example.com"],
          },
        },
      } as unknown as typeof base;
      const results = (everyone: boolean) =>
        evaluatePlanPolicies(planJson(beszel(everyone), { beszel: ["beszel"] }), plan);
      expect(failed(results(false))).toEqual([]);
      expect(failed(results(true))).toEqual([
        ["tunnel-host-access", `module.access.${ACCESS_APPLICATION}.beszel[0]`],
      ]);
    });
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
     * A later plan: Access unchanged with every id known, the deploy's policy including the planned
     * token by its id, and the SSH application's one entry pointing at `sshPolicyId`, with `entry`'s
     * fields added.
     */
    const withIds = (sshPolicyId: string, entry: Record<string, unknown> = {}) =>
      ownTunnelResources({ appAccess: true }).map((r): Resource => {
        const unchanged = { unknown: {}, actions: ["no-op"] };
        if (r.type === SERVICE_TOKEN) {
          return { ...r, values: { ...r.values, id: "token-ssh" }, ...unchanged };
        }
        if (r.type === ACCESS_POLICY) {
          const includes =
            r.name === "ssh" ? [include({ service_token: { token_id: "token-ssh" } })] : undefined;
          const values = {
            ...r.values,
            id: `policy-${r.name}`,
            ...(includes ? { include: includes } : {}),
          };
          return { ...r, values, ...unchanged };
        }
        if (r.type === ACCESS_APPLICATION) {
          const id = r.name === "ssh" ? sshPolicyId : `policy-${r.name}`;
          const policies = [{ id, precedence: 1, ...(r.name === "ssh" ? entry : {}) }];
          return { ...r, values: { ...r.values, policies }, ...unchanged };
        }
        return r;
      });

    it("fails an application that lets preflight requests past Access (round 5, N1)", () => {
      const preflight = (value: unknown) =>
        accessResult(
          mutate(ownTunnelResources(), ACCESS_APPLICATION, "ssh", (r) => ({
            ...r,
            values: { ...r.values, options_preflight_bypass: value },
          })),
        );
      expect(preflight(true).passed).toBe(false);
      expect(preflight(true).message).toContain("lets preflight (OPTIONS) requests past Access");
      expect(preflight(false).passed).toBe(true);
      expect(preflight(null).passed).toBe(true);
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
      expect(result.message).toContain(
        "module.access.cloudflare_zero_trust_access_application.ssh[0] has 2 policies, where OpsCrew gives it only the deploy policy",
      );
    });

    it("matches known policy ids on a later plan, and fails one that is not the deploy's", () => {
      expect(accessResult(withIds("policy-ssh"), {}).passed).toBe(true);
      expect(failsAccess(withIds("policy-app_health"), {}).message).toContain(
        "module.access.cloudflare_zero_trust_access_application.ssh[0] uses a policy other than OpsCrew's deploy policy",
      );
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
        "module.access.cloudflare_zero_trust_access_application.ssh[0] has 2 policies",
      );
      // The second entry's policy is not in the configuration's references at all.
      failsAccess(twoEntries, { ssh: ["ssh"] });
    });

    it("fails a second entry next to the deploy policy's known id on a later plan (B-2)", () => {
      // `policies = [{ id = …access_policy.ssh[0].id }, { id = timestamp() != "" ? "<id>" : "" }]`
      const second = mutate(withIds("policy-ssh"), ACCESS_APPLICATION, "ssh", (r) => ({
        ...r,
        values: {
          ...r.values,
          policies: [{ id: "policy-ssh", precedence: 1 }, { precedence: 2 }],
        },
        unknown: { policies: [{}, { id: true }] },
      }));
      expect(failsAccess(second, { ssh: ["ssh"] }).message).toContain(
        "module.access.cloudflare_zero_trust_access_application.ssh[0] has 2 policies",
      );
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
        expect(result.message, reference).toContain(
          "OpsCrew cannot tell which policy module.access.cloudflare_zero_trust_access_application.ssh[0] uses",
        );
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

    it("accepts only its module's deploy token, not another planned one (L-1)", () => {
      const other: Resource = { ...serviceToken(), name: "other" };
      // A first plan: the include references the other token.
      expect(
        failsAccess([...ownTunnelResources(), other], OWN_REFERENCES, { ssh: ["other"] }).message,
      ).toContain("the policy OpsCrew deploy (shop) lets in more than the deploy's service token");
      // A later plan: the include names the other token's id.
      const later = mutate(
        [...withIds("policy-ssh"), { ...other, values: { ...other.values, id: "token-other" } }],
        ACCESS_POLICY,
        "ssh",
        (r) => ({
          ...r,
          values: {
            ...r.values,
            include: [include({ service_token: { token_id: "token-other" } })],
          },
        }),
      );
      failsAccess(later, {});
    });

    it("fails an include whose selectors are not known before apply (L-2)", () => {
      // `everyone = <unknown>`: the plan's values leave it out, its after_unknown marks it.
      const unknownEveryone = mutate(ownTunnelResources(), ACCESS_POLICY, "ssh", (r) => ({
        ...r,
        values: {
          ...r.values,
          include: [{ any_valid_service_token: null, email: null, service_token: {} }],
        },
        unknown: { id: true, include: [{ everyone: true, service_token: { token_id: true } }] },
      }));
      expect(failsAccess(unknownEveryone).message).toContain(
        "OpsCrew cannot read the includes of the policy OpsCrew deploy (shop)",
      );
      const wholeInclude = mutate(ownTunnelResources(), ACCESS_POLICY, "ssh", (r) => ({
        ...r,
        values: { name: "OpsCrew deploy (shop)", decision: "non_identity" },
        unknown: { id: true, include: true },
      }));
      failsAccess(wholeInclude);
      // The application's entry: only its policy's id may be unknown.
      const unknownDecision = mutate(ownTunnelResources(), ACCESS_APPLICATION, "ssh", (r) => ({
        ...r,
        unknown: { id: true, policies: [{ id: true, decision: true }] },
      }));
      expect(failsAccess(unknownDecision).message).toContain(
        "a policy written into module.access.cloudflare_zero_trust_access_application.ssh[0] lets in more than the deploy's service token",
      );
    });

    it("compares application names in lower case without a final dot (N-2)", () => {
      const named = mutate(ownTunnelResources(), ACCESS_APPLICATION, "ssh", (r) => ({
        ...r,
        values: {
          ...r.values,
          domain: "SSH-Shop.Example.com.",
          destinations: [{ type: "public", uri: "SSH-Shop.Example.com." }],
        },
      }));
      expect(accessResult(named).passed).toBe(true);
      // A bypass application on a path of the hostname, however it is spelled.
      const bypass: Resource = {
        module: "access",
        type: ACCESS_APPLICATION,
        name: "bypass",
        index: "[0]",
        values: {
          type: "self_hosted",
          domain: "SSH-SHOP.example.com./",
          destinations: [{ type: "public", uri: "SSH-SHOP.example.com./" }],
          policies: [{ precedence: 1 }],
        },
        unknown: { id: true, policies: [{ id: true }] },
      };
      expect(
        failsAccess([...ownTunnelResources({ appAccess: true }), bypass], {
          ...OWN_REFERENCES,
          bypass: ["app_health"],
        }).message,
      ).toContain(
        "module.access.cloudflare_zero_trust_access_application.bypass[0] is an Access application on it too",
      );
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

    it("fails the deploy policy's or token's id behind an expression on a later plan (finding 1)", () => {
      // `id = timestamp() == "" ? …access_policy.ssh[0].id : "<bypass id>"`: unknown before apply,
      // and it references only the deploy policy, whose id is known.
      const policyId = mutate(withIds("policy-ssh"), ACCESS_APPLICATION, "ssh", (r) => ({
        ...r,
        values: { ...r.values, policies: [{ precedence: 1 }] },
        unknown: { policies: [{ id: true }] },
        actions: ["update"],
      }));
      expect(failsAccess(policyId, { ssh: ["ssh"] }).message).toContain(
        "OpsCrew cannot tell which policy module.access.cloudflare_zero_trust_access_application.ssh[0] uses",
      );
      expect(checkable(planJson(policyId, { ssh: ["ssh"] })).map((r) => r.resource)).toEqual([
        "module.access.cloudflare_zero_trust_access_application.ssh[0]",
      ]);
      // `token_id = timestamp() == "" ? …service_token.ssh[0].id : "<another token's id>"`.
      const tokenId = mutate(withIds("policy-ssh"), ACCESS_POLICY, "ssh", (r) => ({
        ...r,
        values: { ...r.values, include: [include({ service_token: {} })] },
        unknown: { include: [{ service_token: { token_id: true } }] },
        actions: ["update"],
      }));
      expect(failsAccess(tokenId, {}).message).toContain(
        "the policy OpsCrew deploy (shop) lets in more than the deploy's service token",
      );
      expect(checkable(planJson(tokenId, {})).map((r) => r.resource)).toEqual([
        "module.access.cloudflare_zero_trust_access_policy.ssh[0]",
      ]);
    });

    it("passes the access-token rotation, which replaces the token on request", () => {
      // `opscrew rotate access-token` plans with `-replace` on the token: its new id is unknown, and
      // the deploy's policy, updated in place, names it.
      const rotation = (reason: string) =>
        withIds("policy-ssh").map((r): Resource => {
          if (r.type === SERVICE_TOKEN) {
            return { ...serviceToken(), actions: ["delete", "create"], reason };
          }
          if (r.type !== ACCESS_POLICY || r.name !== "ssh") return r;
          return {
            ...r,
            values: { ...r.values, include: [include({ service_token: {} })] },
            unknown: { include: [{ service_token: { token_id: true } }] },
            actions: ["update"],
          };
        });
      const results = evaluatePlanPolicies(planJson(rotation("replace_by_request"), {}), ownPlan());
      expect(blockingPolicyFailures(results)).toEqual([]);
      // Replaced because the configuration triggers it, the token is not the rotation's.
      expect(
        checkable(planJson(rotation("replace_by_triggers"), {})).map((r) => r.resource),
      ).toEqual(["module.access.cloudflare_zero_trust_access_policy.ssh[0]"]);
    });

    it("fails an Access application whose hostname is not known before apply (finding 2)", () => {
      // A bypass application on a hostname the plan hides: behind a variable, a function or an id
      // the plan creates. After apply it could be a path of the SSH hostname.
      for (const expression of [
        { references: ["var.bypass_hostname"] },
        {},
        { references: references(ACCESS_POLICY, ["app_health"]) },
      ]) {
        const hidden: Resource = {
          module: "access",
          type: ACCESS_APPLICATION,
          name: "bypass",
          index: "[0]",
          values: { type: "self_hosted", policies: [{ precedence: 1 }] },
          unknown: { id: true, domain: true, destinations: true, policies: [{ id: true }] },
          expressions: { domain: expression, destinations: expression },
        };
        const failures = checkable(
          planJson([...ownTunnelResources({ appAccess: true }), hidden], {
            ...OWN_REFERENCES,
            bypass: ["app_health"],
          }),
        );
        expect(
          failures.map((r) => r.resource),
          JSON.stringify(expression),
        ).toEqual(["module.access.cloudflare_zero_trust_access_application.bypass[0]"]);
        expect(failures[0]?.message).toContain("domain, destinations");
        expect(failures[0]?.message).toMatch(
          /Render the infrastructure again with `opscrew provision`\.$/,
        );
      }
    });

    it("takes the deploy's application, policy and token only from module.access (finding 7)", () => {
      // A parallel module with its own `ssh` application, policy and token on the SSH hostname.
      const parallel = ownTunnelResources().map((r) =>
        r.module === "access" ? { ...r, module: "bastion" } : r,
      );
      const result = failsAccess(parallel);
      expect(result.message).toContain(
        "no self-hosted application module.access.cloudflare_zero_trust_access_application.ssh covers exactly ssh-shop.example.com",
      );
      expect(result.message).toContain(
        "module.bastion.cloudflare_zero_trust_access_application.ssh[0] is an Access application on it too",
      );
    });

    it("counts a wildcard application, or one by its self-hosted domains, on the SSH hostname (finding 8)", () => {
      const application = (values: Record<string, unknown>): Resource => ({
        module: "access",
        type: ACCESS_APPLICATION,
        name: "everything",
        index: "[0]",
        values: { type: "self_hosted", policies: [{ precedence: 1 }], ...values },
        unknown: { id: true, policies: [{ id: true }] },
      });
      const wildcard = (domain: string) =>
        application({ domain, destinations: [{ type: "public", uri: domain }] });
      const applications = { ...OWN_REFERENCES, everything: ["app_health"] };
      const withApplication = (extra: Resource) => [
        ...ownTunnelResources({ appAccess: true }),
        extra,
      ];
      for (const extra of [
        wildcard("*.example.com/x"),
        wildcard("*.EXAMPLE.com."),
        wildcard("ssh-*.example.com"),
        application({ self_hosted_domains: [SSH_HOST] }),
      ]) {
        expect(
          failsAccess(withApplication(extra), applications).message,
          JSON.stringify(extra.values),
        ).toContain(
          "module.access.cloudflare_zero_trust_access_application.everything[0] is an Access application on it too",
        );
      }
      // A wildcard on other names leaves the SSH hostname alone.
      for (const domain of ["*.other.example.com", `${DOMAIN}/*`, "*-shop.example.net"]) {
        expect(accessResult(withApplication(wildcard(domain)), applications).passed, domain).toBe(
          true,
        );
      }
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
        // A Cloudflare move passes them as `-var <name>=false`, which the engines write into the
        // plan JSON as the text "false"; a value from terraform.tfvars.json stays a boolean.
        for (const variables of [
          HELD_BACK,
          { access_applications: "false", protected_route_records: "false" },
        ]) {
          const results = evaluatePlanPolicies(planJson(heldBack(), {}, { variables }), ownPlan());
          expect(only(results, "tunnel-ssh-access").passed, JSON.stringify(variables)).toBe(true);
          expect(results.map((r) => r.policyId)).not.toContain("tunnel-ssh-dns");
        }
      });

      it("fails a missing application unless the root holds both applications and records back (B-4)", () => {
        for (const variables of [
          {},
          { access_applications: true },
          // A Cloudflare move renders both false; applications alone leave the records coming.
          { access_applications: false },
          { access_applications: false, protected_route_records: true },
          { protected_route_records: false },
          { access_applications: "true", protected_route_records: "true" },
        ]) {
          const result = only(
            evaluatePlanPolicies(planJson(heldBack(), {}, { variables }), ownPlan()),
            "tunnel-ssh-access",
          );
          expect(result.passed, JSON.stringify(variables)).toBe(false);
          expect(result.message).toContain(
            "does not hold Access applications and their records back",
          );
        }
      });

      it("fails a wildcard record that sends the held-back hostname to a tunnel (B-4)", () => {
        // `*` (zone-relative) or `*.example.com`: a proxied CNAME to the tunnel reaches sshd.
        for (const name of ["*", "*.example.com", "*.EXAMPLE.com."]) {
          const wildcard: Resource = {
            ...record("tunnel", name),
            values: { name, type: "CNAME", ttl: 1, proxied: true },
          };
          const result = only(
            evaluatePlanPolicies(
              planJson([...heldBack(), wildcard], {}, { variables: HELD_BACK }),
              ownPlan(),
            ),
            "tunnel-ssh-access",
          );
          expect(result.passed, name).toBe(false);
          expect(result.message).toContain("but a wildcard DNS record covers it");
        }
        // An address record (the previews' wildcard) does not reach a tunnel, nor one elsewhere.
        for (const values of [
          { name: "*", type: "A", content: "192.0.2.1", ttl: 1, proxied: true },
          { name: "*.other.example.com", type: "CNAME", ttl: 1, proxied: true },
        ]) {
          const other: Resource = { ...record("tunnel", values.name), values };
          const result = only(
            evaluatePlanPolicies(
              planJson([...heldBack(), other], {}, { variables: HELD_BACK }),
              ownPlan(),
            ),
            "tunnel-ssh-access",
          );
          expect(result.passed, values.name).toBe(true);
        }
      });

      it("fails a record whose name is not known before apply (finding 3)", () => {
        // `name = var.hidden`, or an expression over the tunnel's id: with both hold variables
        // false it could be the SSH hostname once applied.
        for (const expression of [
          { references: ["var.hidden"] },
          { references: tunnelReferences() },
        ]) {
          const unnamed: Resource = {
            ...record("tunnel", "hidden"),
            values: { type: "CNAME", ttl: 1, proxied: true },
            unknown: { id: true, name: true, content: true },
            expressions: { name: expression },
          };
          const failures = checkable(
            planJson([...heldBack(), unnamed], {}, { variables: HELD_BACK }),
          );
          expect(
            failures.map((r) => r.resource),
            JSON.stringify(expression),
          ).toEqual(['module.tunnel.cloudflare_dns_record.route["hidden"]']);
          expect(failures[0]?.message).toContain("leaves name of");
        }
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

    const APP = route("http://localhost:18080", DOMAIN);
    const SSH = route("ssh://localhost:22", SSH_HOST);
    const ingressOf = (resources: Resource[], variables: Record<string, unknown> = {}) =>
      only(
        evaluatePlanPolicies(planJson(resources, undefined, { variables }), ownPlan()),
        "tunnel-ingress",
      );
    const withIngress = (ingress: Record<string, unknown>[]) =>
      mutate(
        ownTunnelResources(),
        "cloudflare_zero_trust_tunnel_cloudflared_config",
        "this",
        (r) => ({
          ...r,
          values: { config: { ingress } },
        }),
      );

    it("fails a route that leaves the server on a tunnel without SSH (#492 item 2)", () => {
      // A public server whose tunnel serves only Portainer's UI: its connector runs on the server.
      const ui = {
        ...route("https://localhost:9443", PORTAINER_UI_HOST),
        origin_request: { no_tls_verify: true },
      };
      const portainerOnly = (ingress: Record<string, unknown>[]) => [
        tunnel("tunnel"),
        tunnelConfig("tunnel", ingress),
        record("tunnel", PORTAINER_UI_HOST),
      ];
      const plan = ownPlan("public", { portainer: PORTAINER_UI });
      const result = only(
        evaluatePlanPolicies(
          planJson(
            portainerOnly([ui, route("tcp://db.internal:5432", "db-shop.example.com"), CATCH_ALL]),
            {},
          ),
          plan,
        ),
        "tunnel-ingress",
      );
      expect(result.passed).toBe(false);
      expect(result.message).toContain("at: db-shop.example.com;");
      expect(result.message).not.toContain("db.internal");
      const passing = evaluatePlanPolicies(planJson(portainerOnly([ui, CATCH_ALL]), {}), plan);
      expect(only(passing, "tunnel-ingress").passed).toBe(true);
      // Without Portainer in the deploy plan, the server's root renders no tunnel at all: both the
      // tunnel and its config fail.
      const none = evaluatePlanPolicies(
        planJson(portainerOnly([ui, CATCH_ALL]), {}),
        ownPlan("public"),
      ).filter((r) => r.policyId === "tunnel-ingress");
      expect(none.map((r) => [r.resource, r.passed])).toEqual([
        ["module.tunnel.cloudflare_zero_trust_tunnel_cloudflared_config.this", false],
        ["module.tunnel.cloudflare_zero_trust_tunnel_cloudflared.this", false],
      ]);
      expect(none[0]?.message).toContain("OpsCrew renders no tunnel here");
    });

    it("fails SSH on a route without a hostname ahead of the app's", () => {
      // cloudflared would send the app's own hostname to sshd, with no Access in front of it.
      const result = failsIngress([route("ssh://localhost:22"), APP, CATCH_ALL]);
      expect(result.message).toContain("at: a route without a hostname;");
    });

    it("fails SSH on a wildcard hostname", () => {
      const result = failsIngress([APP, route("ssh://localhost:22", "*.example.com"), CATCH_ALL]);
      expect(result.message).toContain("at: *.example.com.");
    });

    it("fails a stream to the server on any other hostname, in any scheme or case (B-1)", () => {
      // cloudflared lower-cases schemes and streams all but http, https, ws and wss as raw TCP.
      const BASTION = "bastion-shop.example.com";
      for (const service of [
        "tcp://localhost:22",
        "SSH://localhost:22",
        "socks5://localhost:1080",
        "rdp://localhost:3389",
        "bastion",
      ]) {
        const result = failsIngress([APP, SSH, route(service, BASTION), CATCH_ALL]);
        expect(result.message, service).toContain(`at: ${BASTION};`);
      }
      // `*` first takes every hostname, the app's included.
      expect(
        failsIngress([route("ssh://localhost:22", "*"), APP, SSH, CATCH_ALL]).message,
      ).toContain("at: *;");
      // SSH's own hostname streamed another way.
      for (const service of ["tcp://localhost:22", "SSH://localhost:22", "ssh://localhost:2222"]) {
        const result = failsIngress([APP, route(service, SSH_HOST), CATCH_ALL]);
        expect(result.message, service).toContain(`at: ${SSH_HOST}.`);
      }
    });

    it("fails the app's domain routed to Portainer's UI on the server (L-4)", () => {
      const portainerUi = {
        ...route("https://localhost:9443", DOMAIN),
        origin_request: { no_tls_verify: true },
      };
      expect(failsIngress([portainerUi, SSH, CATCH_ALL]).message).toContain(`at: ${DOMAIN}.`);
    });

    it("fails origin settings OpsCrew never renders, on a route or for the whole tunnel (L-3)", () => {
      const socks = { ...SSH, origin_request: { proxy_type: "socks" } };
      expect(failsIngress([APP, socks, CATCH_ALL]).message).toContain(`at: ${SSH_HOST}.`);
      const noTlsVerify = { ...APP, origin_request: { no_tls_verify: true } };
      expect(failsIngress([noTlsVerify, SSH, CATCH_ALL]).message).toContain(`at: ${DOMAIN}.`);
      // Settings a route does not use may be written as null.
      const nulls = { ...APP, origin_request: { no_tls_verify: null, proxy_type: null } };
      expect(ingressOf(withIngress([nulls, SSH, CATCH_ALL])).passed).toBe(true);
      const tunnelWide = withIngress([APP, SSH, CATCH_ALL]).map((r) =>
        r.type === "cloudflare_zero_trust_tunnel_cloudflared_config"
          ? {
              ...r,
              values: {
                config: { ...(r.values.config as object), origin_request: { proxy_type: "socks" } },
              },
            }
          : r,
      );
      const result = ingressOf(tunnelWide);
      expect(result.passed).toBe(false);
      expect(result.message).toContain("at: the tunnel-wide origin_request.");
    });

    it("fails a route setting that is not known before apply", () => {
      const resources = mutate(
        ownTunnelResources(),
        "cloudflare_zero_trust_tunnel_cloudflared_config",
        "this",
        (r) => ({
          ...r,
          unknown: { tunnel_id: true, config: { ingress: [{}, { origin_request: true }, {}] } },
        }),
      );
      const result = ingressOf(resources);
      expect(result.passed).toBe(false);
      expect(result.message).toContain("not known before apply");
    });

    it("fails private-network routes, virtual networks and tunnels OpsCrew does not render (L-3)", () => {
      for (const type of [
        "cloudflare_zero_trust_tunnel_cloudflared_route",
        "cloudflare_zero_trust_tunnel_cloudflared_virtual_network",
      ]) {
        const extra: Resource = {
          module: "tunnel",
          type,
          name: "private",
          values: { network: "10.0.0.0/8" },
          unknown: { id: true },
        };
        const failures = evaluatePlanPolicies(
          planJson([...ownTunnelResources(), extra]),
          ownPlan(),
        ).filter((r) => r.policyId === "tunnel-ingress" && !r.passed);
        expect(failures.map((r) => r.resource)).toEqual([`module.tunnel.${type}.private`]);
        expect(failures[0]?.message).not.toContain("10.0.0.0");
      }
      const other = tunnelConfig("bastion", [
        route("ssh://localhost:22", "bastion.example.com"),
        CATCH_ALL,
      ]);
      const failures = evaluatePlanPolicies(
        planJson([...ownTunnelResources(), other]),
        ownPlan(),
      ).filter((r) => r.policyId === "tunnel-ingress" && !r.passed);
      expect(failures.map((r) => r.resource)).toEqual([
        "module.bastion.cloudflare_zero_trust_tunnel_cloudflared_config.this",
      ]);
    });

    it("fails hostname routes and every other Zero Trust resource OpsCrew does not render (finding 6)", () => {
      for (const type of [
        "cloudflare_zero_trust_network_hostname_route",
        "cloudflare_zero_trust_gateway_policy",
        "cloudflare_tunnel_route",
      ]) {
        const extra: Resource = {
          module: "tunnel",
          type,
          name: "extra",
          values: { hostname: SSH_HOST },
          unknown: { id: true },
        };
        const failures = evaluatePlanPolicies(
          planJson([...ownTunnelResources(), extra]),
          ownPlan(),
        ).filter((r) => r.policyId === "tunnel-ingress" && !r.passed);
        expect(
          failures.map((r) => r.resource),
          type,
        ).toEqual([`module.tunnel.${type}.extra`]);
      }
    });

    it("fails a plan that moves the deploy's tunnel to another module (round 4)", () => {
      // The tunnel and its SSH record moved to module.edge, module.tunnel's config dropped: the
      // checks of the SSH hostname must not be skipped because its tunnel isn't where it was.
      const moved = ownTunnelResources().map((resource) =>
        resource.module === "tunnel" ? { ...resource, module: "edge" } : resource,
      );
      const failures = evaluatePlanPolicies(planJson(moved), ownPlan()).filter((r) => !r.passed);
      expect(
        failures.some(
          (r) => r.policyId === "tunnel-ssh-access" && /moves or drops the tunnel/.test(r.message),
        ),
      ).toBe(true);
      expect(
        failures.some(
          (r) =>
            r.policyId === "tunnel-ingress" &&
            r.resource === "module.edge.cloudflare_zero_trust_tunnel_cloudflared.this",
        ),
      ).toBe(true);
    });

    it("fails a plan that moves the webhook's tunnel into the app's module (round 4)", () => {
      // The app's tunnel destroyed, the webhook's tunnel, config and record moved to module.tunnel.
      const moved = portainerResources()
        .filter((resource) => resource.module !== "tunnel")
        .map((resource) =>
          resource.module === "portainer_tunnel" ? { ...resource, module: "tunnel" } : resource,
        );
      const failures = evaluatePlanPolicies(
        planJson(moved, undefined, { variables: PORTAINER_VARIABLES }),
        portainerPlan(),
      ).filter((r) => !r.passed);
      expect(
        failures.some(
          (r) => r.policyId === "tunnel-ssh-access" && /moves or drops the tunnel/.test(r.message),
        ),
      ).toBe(true);
    });

    it("fails page rules, load balancers and the provider's older Access and record names", () => {
      for (const type of [
        "cloudflare_page_rule",
        "cloudflare_load_balancer",
        "cloudflare_load_balancer_pool",
        "cloudflare_access_application",
        "cloudflare_record",
      ]) {
        const extra: Resource = {
          module: "edge",
          type,
          name: "extra",
          values: { hostname: SSH_HOST },
          unknown: { id: true },
        };
        const failures = evaluatePlanPolicies(
          planJson([...ownTunnelResources(), extra]),
          ownPlan(),
        ).filter((r) => r.policyId === "tunnel-ingress" && !r.passed);
        expect(
          failures.map((r) => r.resource),
          type,
        ).toEqual([`module.edge.${type}.extra`]);
      }
    });

    it("fails every other Cloudflare type beside a tunnel, one OpsCrew has never heard of too (round 5, N2)", () => {
      const failures = (type: string, resources = ownTunnelResources()) =>
        evaluatePlanPolicies(
          planJson([...resources, { module: "edge", type, name: "extra", values: {} }]),
          ownPlan(),
        )
          .filter((r) => r.policyId === "tunnel-ingress" && !r.passed)
          .map((r) => r.resource);
      for (const type of [
        "cloudflare_spectrum_application",
        "cloudflare_snippet_rules",
        "cloudflare_workers_custom_domain",
        "cloudflare_workers_route",
        "cloudflare_type_of_next_year",
      ]) {
        expect(failures(type), type).toEqual([`module.edge.${type}.extra`]);
      }
      // A Workers site's and a bucket's root have no tunnel.
      expect(failures("cloudflare_workers_custom_domain", [])).toEqual([]);
      expect(failures("cloudflare_r2_bucket", [])).toEqual([]);
      expect(failures("cloudflare_type_of_next_year", [])).toHaveLength(1);
      // Other providers' types are not these checks'.
      expect(failures("random_password")).toEqual([]);
    });

    it("fails rulesets, whose origin rules can send a request on to the SSH hostname (finding 9)", () => {
      const ruleset = (phase: string): Resource => ({
        module: "edge",
        type: "cloudflare_ruleset",
        name: "rules",
        values: {
          kind: "zone",
          phase,
          rules: [{ action: "route", action_parameters: { host_header: SSH_HOST } }],
        },
        unknown: { id: true },
      });
      const failures = (phase: string) =>
        evaluatePlanPolicies(planJson([...ownTunnelResources(), ruleset(phase)]), ownPlan())
          .filter((r) => r.policyId.startsWith("tunnel-") && !r.passed)
          .map((r) => [r.policyId, r.resource]);
      for (const phase of ["http_request_origin", "http_request_firewall_custom"]) {
        expect(failures(phase), phase).toEqual([
          ["tunnel-ingress", "module.edge.cloudflare_ruleset.rules"],
        ]);
      }
    });

    it("fails a tunnel OpsCrew does not render: elsewhere, or with routes set on its connector (finding 5)", () => {
      const failures = (resources: Resource[]) =>
        evaluatePlanPolicies(planJson(resources), ownPlan())
          .filter((r) => r.policyId === "tunnel-ingress" && !r.passed)
          .map((r) => r.resource);
      for (const configSrc of ["local", null]) {
        const resources = mutate(ownTunnelResources(), TUNNEL, "this", (r) => ({
          ...r,
          values: { ...r.values, config_src: configSrc },
        }));
        expect(failures(resources), String(configSrc)).toEqual([
          "module.tunnel.cloudflare_zero_trust_tunnel_cloudflared.this",
        ]);
      }
      // A second tunnel beside the module's, which a record could send a hostname to.
      expect(failures([...ownTunnelResources(), { ...tunnel("tunnel"), name: "bastion" }])).toEqual(
        ["module.tunnel.cloudflare_zero_trust_tunnel_cloudflared.bastion"],
      );
    });

    it("fails a tunnel the plan keeps without its config, whose live routes it does not show", () => {
      const failures = evaluatePlanPolicies(
        planJson(
          ownTunnelResources().map((r) =>
            r.type === TUNNEL_CONFIG ? { ...r, actions: ["delete"], unknown: {} } : r,
          ),
        ),
        ownPlan(),
      ).filter((r) => r.policyId.startsWith("tunnel-") && !r.passed);
      expect(failures.map((r) => [r.policyId, r.resource])).toEqual([
        ["tunnel-ingress", "module.tunnel.cloudflare_zero_trust_tunnel_cloudflared.this"],
      ]);
      expect(failures[0]?.message).toContain("without its routes");
    });

    it("fails a tunnel config that does not name its module's tunnel (finding 5)", () => {
      const CONFIG = "module.tunnel.cloudflare_zero_trust_tunnel_cloudflared_config.this";
      const configResult = (resources: Resource[]) =>
        evaluatePlanPolicies(planJson(resources), ownPlan()).find(
          (r) => r.policyId === "tunnel-ingress" && r.resource === CONFIG,
        );
      // A later plan: the tunnel's id is known.
      expect(configResult(knownTunnel(ownTunnelResources()))?.passed).toBe(true);
      expect(configResult(knownTunnel(ownTunnelResources(), "tunnel-2"))?.message).toContain(
        "does not name module.tunnel.cloudflare_zero_trust_tunnel_cloudflared.this",
      );
      // A first plan: the config references another tunnel the plan creates.
      const other = mutate(
        [...ownTunnelResources(), { ...tunnel("tunnel"), name: "bastion" }],
        TUNNEL_CONFIG,
        "this",
        (r) => ({ ...r, expressions: { tunnel_id: { references: tunnelReferences("bastion") } } }),
      );
      expect(configResult(other)?.passed).toBe(false);
    });

    it("routes SSH to the port OpsCrew rendered, whatever the plan's ssh_port says (round 5, L1)", () => {
      const at = (port: number) =>
        planJson(
          mutate(ownTunnelResources(), TUNNEL_CONFIG, "this", (r) => ({
            ...r,
            values: {
              config: {
                ingress: [APP, route(`ssh://localhost:${port}`, SSH_HOST), CATCH_ALL],
              },
            },
          })),
          undefined,
          { variables: { ssh_port: port } },
        );
      const passes = (port: number, sshPort?: number) =>
        only(
          evaluatePlanPolicies(at(port), ownPlan(), sshPort === undefined ? {} : { sshPort }),
          "tunnel-ingress",
        ).passed;
      expect(passes(5432, 22)).toBe(false);
      expect(passes(2222, 2222)).toBe(true);
      expect(passes(2222)).toBe(true);
    });

    it("routes SSH to the root's sshd port, and fails without one", () => {
      const port2222 = withIngress([APP, route("ssh://localhost:2222", SSH_HOST), CATCH_ALL]);
      expect(ingressOf(port2222, { ssh_port: 2222 }).passed).toBe(true);
      expect(ingressOf(port2222).passed).toBe(false);
      expect(ingressOf(ownTunnelResources(), { ssh_port: null }).passed).toBe(false);
    });

    it("fails SSH on another loopback spelling, which OpsCrew never renders", () => {
      for (const host of ["127.0.0.1", "[::1]"]) {
        failsIngress([APP, route(`ssh://${host}:22`, SSH_HOST), CATCH_ALL]);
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
          mutate(
            sshRecord((values) => ({ ...values, content })),
            TUNNEL_CONFIG,
            "this",
            (r) => ({ ...r, values: { ...r.values, tunnel_id: "tunnel-1" }, unknown: {} }),
          ),
          TUNNEL,
          "this",
          (r) => ({
            ...r,
            values: { ...r.values, id: "tunnel-1" },
            unknown: {},
            actions: ["no-op"],
          }),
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

    it("fails a record whose target is unknown while the tunnel's id is known (finding 5)", () => {
      // `content = "${timestamp() == "" ? …tunnel.this.id : "<other>"}.cfargotunnel.com"`.
      const plan = planJson(knownTunnel(ownTunnelResources()));
      expect(only(evaluatePlanPolicies(plan, ownPlan()), "tunnel-ssh-dns").passed).toBe(false);
      expect(checkable(plan).map((r) => r.resource)).toEqual([
        `module.tunnel.cloudflare_dns_record.route["${DOMAIN}"]`,
        `module.tunnel.cloudflare_dns_record.route["${SSH_HOST}"]`,
      ]);
    });

    it("fails a known target while the tunnel's id is still unknown", () => {
      const elsewhere = sshRecord((values) => ({ ...values, content: "elsewhere.example.net" }));
      expect(dnsResult(elsewhere).passed).toBe(false);
    });
  });

  describe("values unknown before apply and forgotten resources (round 3)", () => {
    it("fails a value the plan marks sensitive, but for the ones always secret (round 5, B1)", () => {
      const secret = (type: string, values: Record<string, unknown>) =>
        checkable(
          planJson(
            mutate(ownTunnelResources(), type, type === TUNNEL ? "this" : "ssh", (r) => ({
              ...r,
              values: { ...r.values, ...values },
              // A masked value is a known one.
              unknown: Object.fromEntries(
                Object.entries(r.unknown ?? {}).filter(([key]) => !(key in values)),
              ),
            })),
          ),
        ).map((r) => r.message);
      const messages = secret(ACCESS_APPLICATION, {
        domain: SENSITIVE_VALUE,
        destinations: [{ type: "public", uri: SENSITIVE_VALUE }],
      });
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("marks domain, destinations of");
      expect(secret(ACCESS_POLICY, { include: SENSITIVE_VALUE })).toHaveLength(1);
      expect(secret(TUNNEL, { config_src: SENSITIVE_VALUE })).toHaveLength(1);
      expect(
        secret(TUNNEL, { connections: SENSITIVE_VALUE, tunnel_secret: SENSITIVE_VALUE }),
      ).toEqual([]);
      expect(
        secret(SERVICE_TOKEN, { client_id: SENSITIVE_VALUE, client_secret: SENSITIVE_VALUE }),
      ).toEqual([]);
      expect(secret(SERVICE_TOKEN, { name: SENSITIVE_VALUE })).toHaveLength(1);
    });

    it("fails a plan that forgets the tunnel or Access, which would stay in Cloudflare (finding 4)", () => {
      // `removed { from = module.tunnel, lifecycle { destroy = false } }`: the live tunnel keeps
      // routing SSH while the plan changes Access.
      for (const module of ["tunnel", "access"]) {
        const forgotten = ownTunnelResources().map((r) =>
          r.module === module ? { ...r, actions: ["forget"] } : r,
        );
        const failures = checkable(planJson(forgotten));
        expect(
          failures.map((r) => r.resource),
          module,
        ).toEqual(
          ownTunnelResources()
            .filter((r) => r.module === module)
            .map(addressOf),
        );
        expect(failures[0]?.message).toContain("forgets");
      }
    });

    it("fails a plan that drops every tunnel but keeps a record of the deploy's hostname", () => {
      const record = (name: string): Resource => ({
        module: "dns",
        type: "cloudflare_dns_record",
        name: "kept",
        values: { name, type: "CNAME", content: "elsewhere.example.net", ttl: 1, proxied: true },
      });
      const wildcard = `*.${SSH_HOST.slice(SSH_HOST.indexOf(".") + 1)}`;
      for (const [name, deploy] of [
        [SSH_HOST, ownPlan()],
        [wildcard, ownPlan()],
        [PORTAINER_HOST, portainerPlan()],
      ] as const) {
        const failures = evaluatePlanPolicies(planJson([record(name)]), deploy).filter(
          (r) => !r.passed && r.severity === "high",
        );
        expect(
          failures.map((r) => r.policyId),
          name,
        ).toEqual(["tunnel-ssh-access"]);
        expect(failures[0]?.message).toMatch(/keeps a (?:wildcard )?DNS record for/);
      }
    });

    it("fails a plan that drops every tunnel but keeps the deploy's Access application (round 5, L2)", () => {
      const access = ownTunnelResources().filter((r) => r.module === "access");
      const failures = evaluatePlanPolicies(planJson(access), ownPlan()).filter(
        (r) => !r.passed && r.severity === "high",
      );
      expect(failures.map((r) => r.policyId)).toEqual(["tunnel-ssh-access"]);
      expect(failures[0]?.message).toContain(`keeps an Access application on ${SSH_HOST} but not`);
    });

    it("checks nothing in a root without tunnels or records, such as a bucket's", () => {
      const bucket: Resource = {
        module: "bucket",
        type: "cloudflare_r2_bucket",
        name: "this",
        values: { name: "shop-files" },
        unknown: { id: true },
      };
      const results = evaluatePlanPolicies(planJson([bucket]), ownPlan(), {
        planKind: "separate-root",
      });
      expect(results.filter((r) => r.policyId.startsWith("tunnel-"))).toEqual([]);
    });

    it("passes a plan that destroys them", () => {
      const destroyed = ownTunnelResources().map((r) => ({
        ...r,
        actions: ["delete"],
        unknown: {},
      }));
      const results = evaluatePlanPolicies(planJson(destroyed), ownPlan());
      expect(results.filter((r) => r.policyId.startsWith("tunnel-") && !r.passed)).toEqual([]);
    });

    it("leaves a new server's address unknown in its address records, and nothing else", () => {
      // `content = var.ipv4`, the address of a server the plan creates.
      const dnsRecord = (type: string): Resource => ({
        module: "dns",
        type: "cloudflare_dns_record",
        name: type.toLowerCase(),
        index: "[0]",
        values: { name: DOMAIN, type, ttl: 1, proxied: true },
        unknown: { id: true, content: true },
        expressions: { content: { references: ["var.ipv4"] } },
      });
      const deploy = ownPlan("public");
      expect(checkable(planJson([dnsRecord("A"), dnsRecord("AAAA")]), deploy)).toEqual([]);
      const failures = checkable(planJson([dnsRecord("CNAME")]), deploy);
      expect(failures.map((r) => r.resource)).toEqual([
        "module.dns.cloudflare_dns_record.cname[0]",
      ]);
      expect(failures[0]?.message).toContain("leaves content of");
    });
  });
});
