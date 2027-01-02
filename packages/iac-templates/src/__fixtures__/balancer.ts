/** Plans of an app behind each provider's load balancer. */
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  DeployPlanSchema,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { testPlan } from "./plans";

/** A WireGuard public key of the right form. */
export const WG_KEY = (n: number) => `${"A".repeat(42)}${"AEIMQUYcgkosw048"[n % 16]}=`;
/** Every provider with a load balancer. */
export const LB_PROVIDERS = CLOUD_PROVIDER_DECLARATIONS.flatMap((decl) =>
  decl.loadBalancer === undefined
    ? []
    : [
        {
          id: decl.id as CloudProvider,
          lb: decl.loadBalancer,
          def: cloudProvider(decl.id as CloudProvider),
        },
      ],
);
/**
 * An app on `app` and `web2` behind the load balancer of `provider`, as its package declares it;
 * `active` once the balancer serves. `extra` are more of the plan's scaling settings.
 */
export function providerPlan(
  provider: CloudProvider,
  options: {
    withAutoscale?: boolean;
    stage?: "prepare" | "active";
    extra?: Partial<NonNullable<DeployPlan["scaling"]>>;
    canaryFront?: true;
  } = {},
) {
  const base = testPlan({ domain: "shop.example.com" });
  const entry = LB_PROVIDERS.find((p) => p.id === provider);
  if (entry === undefined) throw new Error(`Provider ${provider} has no managed load balancer`);
  const { lb: lbDecl, def } = entry;
  const target = {
    provider,
    mode: "vps-compose" as const,
    location: def.samples.location,
    serverType: def.samples.serverType,
    backups: false,
  };
  const privateNet = def.terraform.loadBalancerModule?.privateNetwork;
  return DeployPlanSchema.parse({
    ...base,
    target,
    dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
    security: {
      ...base.security,
      httpAllowedFrom: lbDecl.sourceFiltering ? "edge" : "any",
    },
    app: { ...base.app, servers: ["web2"] },
    servers: [{ name: "web2", target }],
    network: {
      range: "10.200.4.0/24",
      members: [
        { name: APP_SERVER, address: "10.200.4.1", port: 51820, publicKey: WG_KEY(1) },
        { name: "web2", address: "10.200.4.2", port: 51820, publicKey: WG_KEY(2) },
      ],
    },
    scaling: {
      loadBalancer: {
        kind: "provider",
        policy: "round_robin",
        size: lbDecl.defaultSize,
      },
      ...(options.withAutoscale
        ? {
            autoscale: {
              app: base.app.name,
              environment: "prod",
              poolMode: "kept" as const,
              billing: "kept" as const,
              statelessCopies: ["web2"],
              minCopies: 1,
              maxCopies: 2,
              triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 25 }],
              monthlyBudgetCap: {
                amount: 60,
                currency: lbDecl.currency,
              },
              allowScaleInRemoval: true,
            },
          }
        : {}),
      ...options.extra,
    },
    deployment:
      options.stage === "active"
        ? {
            ...base.deployment,
            loadBalancer: {
              id: "lb-42",
              stage: "active",
              ...(options.canaryFront ? { canaryFront: true } : {}),
              ...(privateNet !== undefined
                ? {
                    serverPrivateIps: {
                      app: privateNet.serverIp(0),
                      web2: privateNet.serverIp(1),
                    },
                  }
                : {}),
            },
          }
        : base.deployment,
  });
}
