// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are HCL interpolation, not JavaScript templates.
import { type DeployPlan, isKubernetesTarget, webProcessOf } from "@opscrew/plan-schema";
import { k8sWorkloadName } from "../kubernetes/workloads";
import type { RenderContext } from "../types";
import { accountId, tunnelArguments, WWW_VARIABLE, zoneTfvars, zoneVariables } from "./cloudflare";
import {
  APP_NAME_VARIABLE,
  CLOUDFLARE_PROVIDER,
  CLOUDFLARE_PROVIDER_BLOCK,
  moduleBlock,
  output,
  type RootFiles,
  rootHeader,
  sensitiveOutput,
  variablesTf,
  versionsTf,
} from "./hcl";

/** The vendored module of the record at an Ingress controller's address. */
const INGRESS_DNS_MODULE = "cloudflare-dns/ingress";

/** The variable the Ingress controller's address reaches the engine in, never a committed file. */
export const INGRESS_ADDRESS_VARIABLE = "TF_VAR_ingress_address";

/**
 * What OpsCrew keeps at Cloudflare for an app in the user's cluster: the tunnel that serves it and
 * its hostnames' records (`tunnel`), or the record at the Ingress controller's address (`record`).
 * `undefined` without a domain on Cloudflare or without a web process.
 */
export function kubernetesCloudflare(
  plan: Pick<DeployPlan, "target" | "dns" | "app">,
): "tunnel" | "record" | undefined {
  const { target, dns } = plan;
  if (!isKubernetesTarget(target) || webProcessOf(plan) === undefined) return undefined;
  if (dns.provider !== "cloudflare" || dns.domain === undefined) return undefined;
  return target.tunnel === "cloudflare" ? "tunnel" : "record";
}

/** The app's own address inside the cluster, which the tunnel's routes name. */
export function kubernetesWebAddress(plan: Pick<DeployPlan, "app">): string {
  return `http://${k8sWorkloadName(plan.app.name, "web")}:80`;
}

/**
 * The root module of an app in the user's Kubernetes cluster, or `undefined` when nothing of it is
 * at Cloudflare. OpsCrew creates nothing else outside the namespace.
 */
export function kubernetesRoot(plan: DeployPlan, ctx: RenderContext): RootFiles | undefined {
  const use = kubernetesCloudflare(plan);
  if (use === undefined) return undefined;
  if (!ctx.cloudflare?.zoneId) {
    throw new Error("A Cloudflare zone id is required to render DNS for this plan.");
  }
  const www = plan.dns.www;
  const versions = versionsTf(plan, [CLOUDFLARE_PROVIDER]);
  const start = [rootHeader(plan), "", ...CLOUDFLARE_PROVIDER_BLOCK];
  if (use === "record") {
    return {
      versions,
      main: [
        ...start,
        ...moduleBlock({
          comment: [
            "# The app runs in your Kubernetes cluster: its record points at your Ingress controller's",
            "# address, which OpsCrew reads from the app's Ingress and passes as TF_VAR_ingress_address.",
          ],
          name: "dns",
          source: INGRESS_DNS_MODULE,
          args: [
            ["zone_id", "var.cloudflare_zone_id"],
            ["domain", "var.domain"],
            ["address", "var.ingress_address"],
            ["proxied", "var.proxied"],
            ["www", "var.www"],
          ],
        }),
      ].join("\n"),
      variables: variablesTf(plan, [
        ...zoneVariables("domain"),
        {
          name: "ingress_address",
          type: "string",
          description:
            "Public address of the cluster's Ingress controller. OpsCrew passes it as TF_VAR_ingress_address.",
        },
        { name: "proxied", type: "bool", description: "Proxy traffic through Cloudflare." },
        WWW_VARIABLE,
      ]),
      outputs: [rootHeader(plan), "", ...output("url", "module.dns.url")].join("\n"),
      tfvars: { ...zoneTfvars(plan, ctx, "domain"), proxied: plan.dns.proxied, www },
      modules: [INGRESS_DNS_MODULE],
    };
  }
  const service = `"${kubernetesWebAddress(plan)}"`;
  return {
    versions,
    main: [
      ...start,
      ...moduleBlock({
        comment: [
          "# A Cloudflare Tunnel for the app: its connector runs in the app's namespace, dials out to",
          "# Cloudflare and reaches the app's Service, so the cluster opens no port. Its token is the",
          "# sensitive output tunnel_token, which goes only into a Secret in the namespace.",
        ],
        name: "tunnel",
        source: "cloudflare-tunnel",
        args: tunnelArguments('"opscrew-${var.app_name}"'),
        body: [
          "  routes = [",
          `    { hostname = var.domain, service = ${service} },`,
          ...(www ? [`    { hostname = "www.\${var.domain}", service = ${service} },`] : []),
          "  ]",
        ],
      }),
    ].join("\n"),
    variables: variablesTf(plan, [
      APP_NAME_VARIABLE,
      ...zoneVariables("domain"),
      {
        name: "cloudflare_account_id",
        type: "string",
        description: "Cloudflare account id (the tunnel belongs to it).",
      },
    ]),
    outputs: [
      rootHeader(plan),
      "",
      ...output("url", '"https://${var.domain}"'),
      ...output("tunnel_id", "module.tunnel.tunnel_id"),
      "# The connector's token: it goes only into a Secret in the app's namespace.",
      ...sensitiveOutput("tunnel_token", "module.tunnel.token"),
    ].join("\n"),
    tfvars: {
      app_name: plan.app.name,
      ...zoneTfvars(plan, ctx, "domain"),
      cloudflare_account_id: accountId(ctx),
    },
    modules: ["cloudflare-tunnel"],
  };
}
