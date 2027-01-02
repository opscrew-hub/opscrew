/**
 * Registry-driven managed cloud load balancer module renderer, root-module wiring, private-network
 * listener addressing, ordered cutover planner, and dated per-size cost estimator (Feature 058 Wave A).
 *
 * Reads provider load balancer capabilities, published prices (`offering.loadBalancer`), and
 * vendored HCL modules strictly from `@opscrew/providers` (`CLOUD_PROVIDER_DECLARATIONS` /
 * `cloudProvider(id)`). Zero provider IDs are branched on here.
 */
import {
  CLOUD_PROVIDER_DECLARATIONS,
  type Currency,
  type ProviderLoadBalancerModuleSpec,
} from "@opscrew/contracts";
import { OpsCrewError, orText } from "@opscrew/core";
import {
  APP_SERVER,
  BALANCER_CHECK_PATH,
  type DeployPlan,
  isCloudProvider,
  requireWebProcess,
  webServers,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { APP_COPY_PROXY_PORT } from "../edge";
import { besideInfraDir, moduleBlock, output, type VariableSpec } from "../infra/hcl";
import { APP_COPY_HEALTH_GATE_PORT, balancerCheck } from "../runtime/health-gate";
import type { LoadBalancerStage, RenderContext, RenderedFile } from "../types";
import { existingServersToJoin, joinedServers, STATE_CERTIFICATE_VARIABLES } from "./join";

/** Baseline monthly cost shown in `opscrew design` before approving a managed load balancer. */
export interface ManagedLoadBalancerCost {
  kind: "provider";
  providerName: string;
  size: string;
  priceKey: string;
  monthlyAmount: number;
  currency: Currency;
  /** ISO 8601 date the static published price table was read from official provider docs. */
  pricesAsOf: string;
  /** Official provider pricing documentation URL. */
  pricingSource: string;
  note: string;
}

/** Private HTTP bind details for a web server's `app-proxy` behind a managed cloud load balancer. */
export type LoadBalancerPrivateBind = {
  /** IP or Compose env interpolation bound on host port `port` (never `0.0.0.0`). */
  bindAddress: string;
  /** Host port the managed load balancer forwards plain HTTP and health probes to (`18090`). */
  port: number;
} & (
  | {
      /** `bindAddress` is an address OpsCrew chose and the infrastructure declares. */
      deterministic: true;
      /** The load balancer's own address in that network. */
      loadBalancerIp: string;
    }
  | {
      /** The provider chose the address: the server reads it itself (`OPSCREW_PRIVATE_IPV4`). */
      deterministic: false;
      /** How it does, from the provider's package. */
      read: NonNullable<ProviderLoadBalancerModuleSpec["hostPrivateIp"]>;
    }
);

/** True when `plan` configures a managed cloud provider load balancer (`kind: "provider"`). */
export function usesManagedLoadBalancer(plan: Pick<DeployPlan, "scaling">): boolean {
  return plan.scaling?.loadBalancer?.kind === "provider";
}

/**
 * Resolves the effective cutover stage for `plan`, defaulting safely to `"prepare"` when a managed
 * load balancer does not exist yet (never jumping straight to `"active"` in one plan) and to
 * `"rollback"` when removing an active managed load balancer. `"join"` while running servers still
 * have to join the provider's private network with a restart (126).
 */
export function effectiveLoadBalancerStage(
  plan: Pick<DeployPlan, "scaling" | "deployment" | "target" | "app">,
  override?: RenderContext["loadBalancerStage"],
): LoadBalancerStage {
  if (override !== undefined) return override;
  const recorded = plan.deployment.loadBalancer;
  if (usesManagedLoadBalancer(plan)) {
    if (recorded?.id !== undefined) return recorded.stage === "active" ? "active" : "prepare";
    return existingServersToJoin(plan).length > 0 ? "join" : "prepare";
  }
  if (recorded?.id !== undefined) {
    return recorded.stage === "rollback" && recorded.unfinished !== true ? "edge" : "rollback";
  }
  return "edge";
}

/**
 * True when the managed load balancer is actively serving traffic and the front server's own edge
 * load balancer (`Caddy`/`nginx`/`OpenLiteSpeed` upstream pool) should be retired. Returns `false`
 * for `kind: "edge"` and during `"prepare"` / `"rollback"` cutover stages so the front server keeps
 * balancing across copies until DNS switches (and again before the LB is removed).
 */
export function managedLoadBalancerActive(
  plan: Pick<DeployPlan, "scaling" | "deployment" | "target" | "app">,
  stage?: RenderContext["loadBalancerStage"],
): boolean {
  return effectiveLoadBalancerStage(plan, stage) === "active";
}

/** Deterministic provider certificate name for the app's uploaded Cloudflare Origin CA cert. */
export function loadBalancerCertificateName(plan: Pick<DeployPlan, "app" | "deployment">): string {
  return plan.deployment.loadBalancer?.certificateName ?? `${plan.app.name}-lb-origin`;
}

/**
 * Allocates stable provider-private IPv4 addresses for every web server behind a managed load
 * balancer whose provider uses a deterministic private subnet (Hetzner `10.10.1.0/24`).
 *
 * Preserves every already-recorded `serverName -> ip` from `plan.deployment.loadBalancer.serverPrivateIps`
 * so removing a middle copy server never renumbers remaining web servers, and assigns the lowest
 * unused slot (`10.10.1.10+`) only to newly added servers.
 */
export function allocateLoadBalancerPrivateIps(
  plan: Pick<DeployPlan, "target" | "app" | "deployment">,
): Record<string, string> | undefined {
  if (!isCloudProvider(plan.target.provider)) return undefined;
  const mod = cloudProvider(plan.target.provider).terraform.loadBalancerModule;
  if (mod?.privateNetwork === undefined) return undefined;
  const joined = joinedServers(plan, plan.target.provider);
  const recorded: Readonly<Record<string, string>> = {
    ...joined,
    ...plan.deployment.loadBalancer?.serverPrivateIps,
  };
  const webs = webServers(plan);
  const out: Record<string, string> = {};
  // A server that serves the web no more keeps its address in the network it stays in (126).
  const used = new Set<string>([
    mod.privateNetwork.loadBalancerIp,
    ...Object.entries(joined).flatMap(([name, ip]) => (webs.includes(name) ? [] : [ip])),
  ]);
  for (const name of webs) {
    const existing = recorded[name];
    if (existing !== undefined && !used.has(existing)) {
      out[name] = existing;
      used.add(existing);
    }
  }
  let slot = 0;
  for (const name of webs) {
    if (out[name] !== undefined) continue;
    let candidate = mod.privateNetwork.serverIp(slot);
    while (used.has(candidate)) {
      slot += 1;
      candidate = mod.privateNetwork.serverIp(slot);
    }
    out[name] = candidate;
    used.add(candidate);
    slot += 1;
  }
  return out;
}

/**
 * Returns the provider-private HTTP bind address on port `18090` (`APP_COPY_PROXY_PORT`) for web
 * server `serverName` (`"app"` or a copy in `plan.app.servers`) while a managed provider load
 * balancer is preparing or active (`prepare` or `active`). Returns `undefined` for `"edge"` AND
 * for `"rollback"` so the rollback deploy cleanly unbinds `:18090` before a later provision
 * destroys the load balancer and its private network.
 */
export function loadBalancerPrivateBind(
  plan: Pick<DeployPlan, "target" | "app" | "scaling" | "deployment">,
  serverName: string,
  stage?: RenderContext["loadBalancerStage"],
): LoadBalancerPrivateBind | undefined {
  const effective = effectiveLoadBalancerStage(plan, stage);
  if (effective !== "prepare" && effective !== "active") return undefined;
  if (!isCloudProvider(plan.target.provider)) return undefined;
  const webs = webServers(plan);
  if (!webs.includes(serverName)) return undefined;
  const mod = cloudProvider(plan.target.provider).terraform.loadBalancerModule;
  if (mod === undefined) return undefined;
  if (mod.privateNetwork !== undefined) {
    const ips = allocateLoadBalancerPrivateIps(plan);
    const bindAddress = ips?.[serverName];
    if (bindAddress === undefined) return undefined;
    return {
      bindAddress,
      port: APP_COPY_PROXY_PORT,
      deterministic: true,
      loadBalancerIp: mod.privateNetwork.loadBalancerIp,
    };
  }
  if (mod.hostPrivateIp === undefined) return undefined;
  return {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Compose environment interpolation, not a JS template.
    bindAddress: "${OPSCREW_PRIVATE_IPV4:?OPSCREW_PRIVATE_IPV4 is not set}",
    port: APP_COPY_PROXY_PORT,
    deterministic: false,
    read: mod.hostPrivateIp,
  };
}

/**
 * Computes the baseline monthly price for `plan.scaling.loadBalancer` when `kind` is `"provider"`
 * (`undefined` for `"edge"` or when no managed LB is configured).
 *
 * Reads the single copy of each provider's published monthly prices from `offering.loadBalancer`
 * (`static-prices.ts`) and refuses unknown sizes instead of guessing.
 */
export function managedLoadBalancerCost(plan: DeployPlan): ManagedLoadBalancerCost | undefined {
  const lb = plan.scaling?.loadBalancer;
  if (lb === undefined || lb.kind !== "provider") return undefined;
  if (!isCloudProvider(plan.target.provider)) return undefined;

  const decl = CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === plan.target.provider);
  const cap = decl?.loadBalancer;
  if (decl === undefined || cap === undefined) return undefined;
  const provider = cloudProvider(plan.target.provider);
  const pricing = provider.offering.loadBalancer;
  if (pricing === undefined) return undefined;

  const size = lb.size ?? cap.defaultSize;
  const monthlyAmount = pricing.monthly[size];
  if (!cap.sizes.includes(size) || monthlyAmount === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${provider.displayName} does not offer managed load balancer size "${size}".`,
      {
        hint: `Valid sizes for ${provider.displayName} are ${orText(cap.sizes)} (default "${cap.defaultSize}").`,
      },
    );
  }
  return {
    kind: "provider",
    providerName: provider.displayName,
    size,
    priceKey: `${cap.priceKey}:${size}`,
    monthlyAmount,
    currency: cap.currency,
    pricesAsOf: pricing.pricesAsOf,
    pricingSource: pricing.pricingSource,
    note: `${provider.displayName} managed load balancer (${size}, published rate as of ${pricing.pricesAsOf.slice(0, 10)}).`,
  };
}

/**
 * Renders the vendored Terraform/OpenTofu load balancer module files for `plan` under
 * `<modulesDir>/<module.name>/*` whenever a managed provider load balancer is active, preparing,
 * or rolling back. Returns an empty array for `"edge"` or plans without a managed LB.
 */
export function renderManagedLoadBalancerFiles(
  plan: DeployPlan,
  stage?: RenderContext["loadBalancerStage"],
): RenderedFile[] {
  const effective = effectiveLoadBalancerStage(plan, stage);
  if (effective === "edge" || effective === "join") return [];
  if (!isCloudProvider(plan.target.provider)) return [];
  const modulesDir = besideInfraDir(plan, "modules");

  const provider = cloudProvider(plan.target.provider);
  const mod = provider.terraform.loadBalancerModule;
  if (mod === undefined) {
    const supported = CLOUD_PROVIDER_DECLARATIONS.filter((d) => d.loadBalancer !== undefined).map(
      (d) => d.id,
    );
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${provider.displayName} does not ship a managed cloud load balancer module in OpsCrew.`,
      {
        hint: `Providers with managed load balancers are ${orText(supported)}, or switch scaling.loadBalancer.kind to "edge".`,
      },
    );
  }
  return Object.entries(mod.files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, content]) => ({
      path: `${modulesDir}/${mod.name}/${file}`,
      kind: "infra" as const,
      content,
    }));
}

/** Root Terraform fragments contributed by a managed load balancer in `renderInfra`. */
export interface ManagedLoadBalancerRoot {
  kind: "provider";
  stage: "prepare" | "active" | "rollback";
  moduleName: string;
  main: string[];
  variables: VariableSpec[];
  outputs: string[];
  tfvars: Record<string, unknown>;
  /** When set, `module "dns"` points IPv4 at this expression instead of `module.server`. */
  dnsIpv4?: string;
  /** When set, `module "dns"` points IPv6 at this expression instead of `module.server`. */
  dnsIpv6?: string;
  /** When set, passed as `ipv6_record` to `module "dns"` (e.g. `"false"` when LB has no IPv6). */
  dnsIpv6Record?: string;
  /** Optional firewall argument passed to every web server module (e.g. DigitalOcean `load_balancer_uids`). */
  serverFirewallArg?: readonly [string, string];
  /** Additional firewall arguments passed to every web server module (e.g. DigitalOcean `load_balancer_health_port` for the gate). */
  serverFirewallExtraArgs?: readonly (readonly [string, string])[];
  /** Private HTTP port the load balancer forwards to on every web server (`18090`). */
  targetPort: number;
  /** Private HTTP port probed for target health checks (`18091` with the gate, else `18090`). */
  healthPort?: number;
  /** Web server names included as LB origins (always includes `"app"` + `plan.app.servers`). */
  origins: readonly string[];
}

/**
 * Single source of truth for a managed cloud load balancer's effective health-check interval
 * (seconds), shared between the Terraform LB module and the autoscaler's drain wait (L5).
 * Prefers the plan's configured interval, then the recorded interval on `deployment.loadBalancer`,
 * then the provider's declared minimum (at least 15s) from `@opscrew/providers`.
 */
export function loadBalancerHealthIntervalSeconds(plan: DeployPlan): number {
  const lb = plan.scaling?.loadBalancer;
  const recorded = plan.deployment.loadBalancer;
  const cap = isCloudProvider(plan.target.provider)
    ? CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === plan.target.provider)?.loadBalancer
    : undefined;
  return (
    (lb?.kind === "provider" ? lb.healthCheckIntervalSeconds : undefined) ??
    recorded?.healthCheckIntervalSeconds ??
    Math.max(15, cap?.minHealthIntervalSeconds ?? 15)
  );
}

/**
 * True when the provider load balancer module itself should probe the gate port (`18091`):
 * true for provider LB + kept autoscale EXCEPT while `healthGate === "prepare"` on an
 * already-active LB upgrade (L8: keeps the live LB checking `:18090` until the deploy publishes
 * `:18091` on every web server).
 */
export function loadBalancerHealthPortActive(
  plan: DeployPlan,
  override?: RenderContext["loadBalancerHealthGate"],
): boolean {
  if (balancerCheck(plan) !== "own") return false;
  const gateStage = override ?? plan.deployment.loadBalancer?.healthGate;
  return gateStage !== "prepare";
}

/**
 * Renders the root module wiring (`module "load_balancer"`, DNS cutover expressions, variables,
 * outputs, and tfvars) when `effectiveLoadBalancerStage(plan, ctx.loadBalancerStage)` is
 * `"prepare"`, `"active"`, or `"rollback"`. Returns `undefined` for `"edge"`.
 *
 * The front server (`app`, `module.server`) ALWAYS counts as an origin alongside every web copy
 * server in `plan.app.servers` (`module.server_<name>`). TLS ends at the load balancer with the
 * app's Cloudflare Origin CA certificate (uploaded via the provider's API), and plain HTTP flows
 * over the provider's private network to each web server's `app-proxy:18090`.
 */
export function managedLoadBalancerRoot(
  plan: DeployPlan,
  ctx: RenderContext,
): ManagedLoadBalancerRoot | undefined {
  const stage = effectiveLoadBalancerStage(plan, ctx.loadBalancerStage);
  if (stage === "edge" || stage === "join") return undefined;

  if (!isCloudProvider(plan.target.provider)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Managed provider load balancers require a cloud server target (got "${plan.target.provider}").`,
    );
  }
  const decl = CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === plan.target.provider);
  const provider = cloudProvider(plan.target.provider);
  const mod = provider.terraform.loadBalancerModule;
  const cap = decl?.loadBalancer;
  if (mod === undefined || cap === undefined) {
    const supported = CLOUD_PROVIDER_DECLARATIONS.filter((d) => d.loadBalancer !== undefined).map(
      (d) => d.id,
    );
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${provider.displayName} does not ship a managed cloud load balancer module in OpsCrew.`,
      {
        hint: `Providers with managed load balancers are ${orText(supported)}, or switch scaling.loadBalancer.kind to "edge".`,
      },
    );
  }

  const domain = plan.dns.domain;
  if (domain === undefined || domain === "") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${provider.displayName}'s managed load balancer requires dns.domain on Cloudflare (proxied) to serve Cloudflare's origin certificate.`,
      {
        hint: 'Set a proxied Cloudflare domain in opscrew/plan.yaml, or switch scaling.loadBalancer.kind to "edge".',
      },
    );
  }
  const domains = plan.dns.www ? [domain, `www.${domain}`] : [domain];
  const certificateName = loadBalancerCertificateName(plan);
  const serverPrivateIps = allocateLoadBalancerPrivateIps(plan);

  const lb = plan.scaling?.loadBalancer;
  const recorded = plan.deployment.loadBalancer;
  const size = (lb?.kind === "provider" ? lb.size : undefined) ?? recorded?.size ?? cap.defaultSize;
  if (!cap.sizes.includes(size)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${provider.displayName} does not offer managed load balancer size "${size}".`,
      {
        hint: `Valid sizes for ${provider.displayName} are ${orText(cap.sizes)} (default "${cap.defaultSize}").`,
      },
    );
  }
  const policy =
    (lb?.kind === "provider" ? lb.policy : undefined) ?? recorded?.policy ?? "round_robin";
  const interval = loadBalancerHealthIntervalSeconds(plan);
  const web = requireWebProcess(plan, "the managed load balancer");

  const webServerModules = webServers(plan).map((name) => ({
    name,
    module: name === APP_SERVER ? "server" : `server_${name}`,
  }));
  const origins = webServerModules.map((s) => s.name);
  const active = stage === "active";
  const hasIpv6 = mod.hasIpv6Output === true;
  const includeProbeCidrs =
    stage === "prepare" && cap.sourceFiltering === true && plan.security.httpAllowedFrom !== "any";
  const withGate = loadBalancerHealthPortActive(plan, ctx.loadBalancerHealthGate);
  const certificateId = recorded?.certificateId;
  const inState = cap.certificate === "state";

  return {
    kind: "provider",
    stage,
    moduleName: mod.name,
    main: moduleBlock({
      comment: [
        `# Managed ${provider.displayName} load balancer across all web origins (${origins.join(", ")}) -> private app-proxy:${APP_COPY_PROXY_PORT}.`,
        active
          ? "# Active cutover: DNS points at the managed load balancer; front-server edge balancing is retired."
          : `# Stage "${stage}": load balancer is provisioned and health-checked while DNS stays on the front server.`,
      ],
      name: "load_balancer",
      source: mod.name,
      args: [
        ...mod.arguments({
          webServerModules,
          policy,
          size,
          // Where it can check only the visitors' port, the path is OpsCrew's own there (126, D2).
          healthPath: cap.checkPort === "traffic" ? BALANCER_CHECK_PATH : web.healthPath,
          healthIntervalSeconds: interval,
          domains,
          certificateName,
          ...(certificateId !== undefined ? { certificateId } : {}),
          ...(inState
            ? {
                stateCertificate: {
                  certificate: `var.${STATE_CERTIFICATE_VARIABLES.certificate}`,
                  key: `var.${STATE_CERTIFICATE_VARIABLES.key}`,
                },
              }
            : {}),
          ...(serverPrivateIps !== undefined ? { serverPrivateIps } : {}),
          targetPort: APP_COPY_PROXY_PORT,
          ...(includeProbeCidrs ? { includeProbeCidrs: true } : {}),
        }),
        ...(withGate ? ([["health_port", String(APP_COPY_HEALTH_GATE_PORT)]] as const) : []),
      ],
    }),
    variables: [
      ...(includeProbeCidrs
        ? [
            {
              name: "lb_probe_cidrs",
              type: "list(string)",
              description:
                "Temporary operator IPv4 /32 CIDR admitted during load balancer prepare so Run 2 can verify HTTPS directly before active cutover drops it. OpsCrew passes it as TF_VAR_lb_probe_cidrs; it is never written to a committed file.",
              default: "[]",
            },
          ]
        : []),
      ...(inState
        ? [
            {
              name: STATE_CERTIFICATE_VARIABLES.certificate,
              type: "string",
              description:
                "The app's Cloudflare origin certificate for the load balancer (PEM). OpsCrew passes it as TF_VAR_lb_certificate; it is never written to a committed file.",
              default: "null",
            },
            {
              name: STATE_CERTIFICATE_VARIABLES.key,
              type: "string",
              description:
                "That certificate's private key. OpsCrew passes it as TF_VAR_lb_certificate_key; only the encrypted state and the provider hold it.",
              default: "null",
              sensitive: true,
            },
          ]
        : []),
    ],
    outputs: [
      ...output("load_balancer_id", "module.load_balancer.load_balancer_id"),
      ...output("load_balancer_ipv4", "module.load_balancer.load_balancer_ipv4"),
      ...(hasIpv6 ? output("load_balancer_ipv6", "module.load_balancer.load_balancer_ipv6") : []),
    ],
    tfvars: {},
    ...(active
      ? {
          dnsIpv4: "module.load_balancer.load_balancer_ipv4",
          ...(hasIpv6
            ? { dnsIpv6: "module.load_balancer.load_balancer_ipv6" }
            : { dnsIpv6Record: "false" }),
        }
      : {}),
    ...(mod.serverFirewallArg !== undefined ? { serverFirewallArg: mod.serverFirewallArg } : {}),
    ...(mod.serverFirewallArg !== undefined && balancerCheck(plan) === "own"
      ? {
          serverFirewallExtraArgs: [
            ["load_balancer_health_port", String(APP_COPY_HEALTH_GATE_PORT)],
          ],
        }
      : {}),
    targetPort: APP_COPY_PROXY_PORT,
    ...(withGate ? { healthPort: APP_COPY_HEALTH_GATE_PORT } : {}),
    origins,
  };
}

/** One ordered, hash-approved step in moving to or from a managed load balancer (Constitution I). */
export interface LoadBalancerCutoverStep {
  step: number;
  stage: "prepare" | "active" | "rollback" | "edge";
  title: string;
  dnsTarget: "front-server" | "load-balancer";
  frontServerBalances: boolean;
  action: string;
}

/**
 * Returns the ordered, reversible cutover plan (Constitution I) for moving from the `$0` edge
 * balancer to a managed cloud load balancer (`"to-managed"`) or rolling back to the front-server
 * edge balancer (`"to-edge"`). Every step is an ordinary hash-approved plan.
 */
export function loadBalancerCutoverPlan(
  direction: "to-managed" | "to-edge",
): LoadBalancerCutoverStep[] {
  if (direction === "to-managed") {
    return [
      {
        step: 1,
        stage: "prepare",
        title: "Create managed load balancer and verify every target healthy",
        dnsTarget: "front-server",
        frontServerBalances: true,
        action:
          "Upload the app's Cloudflare Origin CA certificate to the provider, create the load balancer and private-network/firewall attachments while DNS stays on the front server, and push/deploy app-proxy:18090 on every web server.",
      },
      {
        step: 2,
        stage: "active",
        title: "Verify target health and cut over DNS to the managed load balancer",
        dnsTarget: "load-balancer",
        frontServerBalances: false,
        action:
          "In the next opscrew provision run, verify provider target health and direct HTTPS origin probes against the load balancer, then move module.dns records to module.load_balancer and retire front-server edge balancing.",
      },
    ];
  }
  return [
    {
      step: 1,
      stage: "rollback",
      title: "Restore front-server edge balancing, move DNS back, and unbind :18090",
      dnsTarget: "front-server",
      frontServerBalances: true,
      action:
        "Re-enable the front server's edge upstream pool, point module.dns records back to module.server, keep the load balancer alive in Terraform during DNS propagation, and push/deploy Compose files without the private :18090 bind.",
    },
    {
      step: 2,
      stage: "edge",
      title: "Remove the idle load balancer, private network, and uploaded certificate",
      dnsTarget: "front-server",
      frontServerBalances: true,
      action:
        "In a later opscrew provision run (after the rollback deploy removed :18090 binds and at least one DNS TTL has elapsed), apply the approved removal plan to destroy the idle load balancer and delete its uploaded certificate.",
    },
  ];
}
