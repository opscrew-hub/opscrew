// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are HCL interpolation, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  type PortainerDeployTarget,
  requireWebProcess,
} from "@opscrew/plan-schema";
import { NGINX_PORTS } from "../edge/nginx";
import { usesCloudflare } from "../predicates";
import { portainerTarget } from "../providers";
import { PORTAINER_VERSION_PATH } from "../runtime/services";
import { swarmEdgeProxy } from "../swarm/edge";
import { hasPreviewGate, PREVIEW_GATE_SUBDOMAIN } from "../swarm/preview-gate";
import type { RenderContext } from "../types";
import {
  accessArguments,
  accountId,
  DEPLOY_TOKEN_OUTPUTS,
  dnsModule,
  previewsCertificatePack,
  tunnelArguments,
  type ZoneUse,
  zoneTfvars,
  zoneVariables,
} from "./cloudflare";
import {
  APP_NAME_VARIABLE,
  CLOUDFLARE_PROVIDER,
  CLOUDFLARE_PROVIDER_BLOCK,
  moduleBlock,
  output,
  type RootFiles,
  rootHeader,
  sensitiveOutput,
  type VariableSpec,
  variablesTf,
  versionsTf,
} from "./hcl";
import { addressVariables } from "./servers";
import { ACCESS_HOLD_TFVARS, ACCESS_HOLD_VARIABLES } from "./tunnel";

/**
 * Where the app's stack connector sends the app's hostnames on the stack's `edge` network, or the
 * preview gate's connector the previews': their edge is Caddy whatever the plan's is.
 */
function appOrigin(plan: DeployPlan): string {
  if (hasPreviewGate(plan)) return '"http://caddy:80"';
  const edge = swarmEdgeProxy(plan);
  if (edge === "nginx") return `"http://nginx:${NGINX_PORTS.http}"`;
  if (edge === "openlitespeed") return '"http://openlitespeed:80"';
  return '"http://caddy:80"';
}

/** The only request paths the tunnel serves on Portainer's hostname (a regular expression). */
export const PORTAINER_WEBHOOK_PATH = "^/api/stacks/webhooks/";

/**
 * True when OpsCrew manages the app's DNS records of a Portainer target: web mode `caddy` with
 * `records` (a move adopted them). Otherwise they are the user's.
 */
export function managesPortainerRecords(target: PortainerDeployTarget): boolean {
  return target.web.mode === "caddy" && target.web.records === true;
}

/** What the root module contains for the plan. */
interface Shape {
  /** The previews' gate instead of an app: its tunnel serves `*.<domain>` and `gate.<domain>`. */
  previews: boolean;
  /** `module "tunnel"`: the app's tunnel (web mode `tunnel`). */
  appTunnel: boolean;
  /** `module "portainer_tunnel"` and `module "access"`: the webhook behind Access. */
  webhook: boolean;
  /** `module "dns"`: the app's records, which OpsCrew manages (web mode `caddy`, `records`). */
  dns: boolean;
  /** `module "access"` for the app's hostnames (`security.cloudflareAccess` on Portainer Swarm). */
  appAccess: boolean;
}

function shape(plan: DeployPlan): Shape {
  const target = portainerTarget(plan.target);
  // Previews have a zone and no domain of their own.
  const previews = plan.dns.provider === "cloudflare" && hasPreviewGate(plan);
  const cloudflare = usesCloudflare(plan) || previews;
  return {
    previews,
    appTunnel: cloudflare && target.web.mode === "tunnel",
    webhook: cloudflare && target.redeploy === "cloudflare",
    dns: cloudflare && managesPortainerRecords(target),
    appAccess: cloudflare && target.swarm === true && plan.security.cloudflareAccess !== undefined,
  };
}

/** What the root needs from the zone: the domain for the app's tunnel or Access, its records, or neither. */
function zoneUse(s: Shape): ZoneUse {
  if (s.previews) return "previews";
  if (s.appTunnel || s.appAccess) return "domain";
  return s.dns ? "records" : "zone";
}

/** The gate's address in HCL. */
const gateHostname = () => `"${PREVIEW_GATE_SUBDOMAIN}.\${var.preview_domain}"`;

function portainerAppHealthPath(plan: DeployPlan): string | undefined {
  // Each preview's workflow asks the gate, never a preview.
  if (hasPreviewGate(plan)) return undefined;
  const path = requireWebProcess(plan, "Cloudflare Access").healthPath;
  return path.startsWith("/") && path !== "/" ? path : undefined;
}

/**
 * Hostname the deploy workflow reaches Portainer's webhook on through Cloudflare Access, in
 * redeploy mode `cloudflare`: `portainer-<app>.<zone>`, directly under the zone so Cloudflare's
 * Universal SSL certificate covers it. `undefined` for other plans. Throws when the plan has no
 * Cloudflare zone yet.
 */
export function portainerWebhookHostname(plan: DeployPlan): string | undefined {
  const { target, dns } = plan;
  if (target.provider !== "portainer" || target.redeploy !== "cloudflare") return undefined;
  if (dns.provider !== "cloudflare" || dns.domain === undefined || dns.zone === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Redeploys through Cloudflare reach Portainer on a hostname in your Cloudflare zone, and this plan has none.",
      {
        hint: 'Add a domain whose DNS is on Cloudflare with `opscrew design` (or `opscrew domain`), or choose the redeploy mode "updater", then run `opscrew provision` again.',
      },
    );
  }
  return `portainer-${plan.app.name}.${dns.zone}`;
}

function mainTf(plan: DeployPlan, s: Shape): string {
  const lines = [rootHeader(plan), "", ...CLOUDFLARE_PROVIDER_BLOCK];
  if (s.dns) {
    lines.push(
      "# Your existing Portainer: OpsCrew creates no server and changes nothing on the host. The app's",
      "# DNS records point at the environment's public address, where Caddy in the app's stack serves",
      ...(s.webhook
        ? [
            "# it, and a Cloudflare Tunnel lets the deploy workflow reach Portainer's webhook behind",
            "# Cloudflare Access.",
          ]
        : ["# it."]),
      "#",
      "# The environment's public address is never committed: OpsCrew passes it from its local state",
      "# (.opscrew/server.json) as TF_VAR_server_ipv4 and TF_VAR_server_ipv6.",
    );
  } else {
    lines.push(
      "# Your existing Portainer: OpsCrew creates no server and changes nothing on the host, and the",
      "# app's own DNS records stay yours. This configuration has only Cloudflare Tunnels: the one",
      "# that serves the app, or the one that lets the deploy workflow reach Portainer's webhook",
      "# behind Cloudflare Access, or both.",
    );
  }
  if (s.webhook) {
    lines.push(
      "#",
      "# Portainer's address is never committed: OpsCrew passes it from its local state",
      "# (.opscrew/server.json) as TF_VAR_portainer_origin.",
    );
  }
  lines.push("");
  if (s.dns) {
    lines.push(
      ...dnsModule("records", "var.server_ipv4", "var.server_ipv6", "var.server_ipv6 != null"),
    );
  }
  if (s.appTunnel) {
    const www = plan.dns.www;
    const protect = s.appAccess ? ", protected = true" : "";
    const origin = appOrigin(plan);
    const edgeName =
      swarmEdgeProxy(plan) === "nginx"
        ? "Nginx"
        : swarmEdgeProxy(plan) === "openlitespeed"
          ? "OpenLiteSpeed"
          : "Caddy";
    const routes = s.previews
      ? [
          `    { hostname = ${gateHostname()}, service = ${origin} },`,
          `    { hostname = "*.\${var.preview_domain}", service = ${origin}${protect} },`,
        ]
      : [
          `    { hostname = var.domain, service = ${origin}${protect} },`,
          ...(www
            ? [`    { hostname = "www.\${var.domain}", service = ${origin}${protect} },`]
            : []),
        ];
    lines.push(
      ...moduleBlock({
        comment: s.previews
          ? [
              "# A Cloudflare Tunnel for the pull-request previews and the gate GitHub asks for them: the",
              "# cloudflared service of the gate's stack dials out to Cloudflare and reaches Caddy on the",
              "# stack's network, so the Swarm opens no port. Each preview is pr-<number>-<random>.<base>, a",
              "# name in no public certificate. The tunnel's token is the sensitive output tunnel_token.",
            ]
          : [
              "# A Cloudflare Tunnel for the app: the cloudflared service of the app's stack dials out to",
              `# Cloudflare and reaches ${edgeName} on the stack's network, so the host opens no port. Its token is`,
              "# the sensitive output tunnel_token.",
            ],
        name: "tunnel",
        source: "cloudflare-tunnel",
        args: tunnelArguments('"opscrew-${var.app_name}"'),
        body: [
          "  routes = [",
          ...routes,
          "  ]",
          ...(s.appAccess
            ? [
                "",
                "  protected_records = var.protected_route_records",
                "",
                "  depends_on = [module.access]",
              ]
            : []),
        ],
      }),
    );
  }
  lines.push(...(previewsCertificatePack(plan)?.main ?? []));
  if (s.webhook) {
    lines.push(
      ...moduleBlock({
        comment: [
          "# A tunnel for Portainer's webhook: its connector runs as its own stack in Portainer and",
          "# reaches Portainer at TF_VAR_portainer_origin (Portainer's own certificate is self-signed, so",
          "# the connector does not check it). It serves only the webhook paths; every other path gets a",
          "# 404. Its token is the sensitive output portainer_tunnel_token.",
        ],
        name: "portainer_tunnel",
        source: "cloudflare-tunnel",
        args: tunnelArguments('"opscrew-${var.app_name}-portainer"'),
        body: [
          "  routes = [",
          "    {",
          "      hostname      = var.portainer_hostname",
          `      path          = ${JSON.stringify(PORTAINER_WEBHOOK_PATH)}`,
          "      service       = var.portainer_origin",
          "      no_tls_verify = true",
          "      protected     = true",
          "    },",
          "  ]",
          "",
          "  protected_records = var.protected_route_records",
          "",
          "  # Portainer's hostname gets its Access application before its route and DNS record, and",
          "  # loses it only after them, so the webhook is never reachable without Access in front of it.",
          "  depends_on = [module.access]",
        ],
      }),
    );
  }
  if (s.webhook || s.appAccess) {
    const healthPath = s.appAccess ? portainerAppHealthPath(plan) : undefined;
    const hostnamesExpr = s.previews
      ? '["*.${var.preview_domain}"]'
      : plan.dns.www
        ? '[var.domain, "www.${var.domain}"]'
        : "[var.domain]";
    const accessArgs: [string, string][] = [
      ...(s.webhook
        ? ([
            ["service_hostname", "var.portainer_hostname"],
            ["service_label", '"Portainer webhook"'],
          ] as [string, string][])
        : []),
      ...(s.appAccess
        ? ([
            ["app_hostnames", hostnamesExpr],
            ...(s.previews ? [["app_bypass_hostname", gateHostname()]] : []),
            ["app_allowed_emails", "var.app_allowed_emails"],
            ...(healthPath === undefined ? [] : [["app_health_path", "var.app_health_path"]]),
            ...(s.previews ? [] : [["app_version_path", "var.app_version_path"]]),
            ["one_time_pin_identity_provider_id", "var.one_time_pin_identity_provider_id"],
          ] as [string, string][])
        : []),
    ];
    lines.push(
      ...moduleBlock({
        comment: [
          ...(s.webhook
            ? [
                "# Cloudflare Access in front of Portainer's whole hostname: a Service Auth policy that lets only",
                "# the deploy workflow's service token through (the module's service-token hostname).",
              ]
            : []),
          ...(s.appAccess && s.previews
            ? [
                "# Cloudflare Access in front of the previews (security.cloudflareAccess), but not of the gate's",
                "# address: GitHub can't log in there, and the gate checks a token of its own.",
              ]
            : []),
          ...(s.appAccess && !s.previews
            ? [
                "# Cloudflare Access in front of this Swarm app's hostnames (security.cloudflareAccess),",
                `# keeping ${PORTAINER_VERSION_PATH} open for staged deploy checks.`,
              ]
            : []),
        ],
        name: "access",
        source: "cloudflare-access",
        args: accessArguments(accessArgs),
      }),
    );
  }
  return lines.join("\n");
}

function variables(plan: DeployPlan, s: Shape): VariableSpec[] {
  const specs: VariableSpec[] = [
    APP_NAME_VARIABLE,
    ...(s.dns ? addressVariables("", "your Portainer environment") : []),
    ...zoneVariables(zoneUse(s)),
  ];
  if (s.appTunnel || s.webhook || s.appAccess) {
    specs.push({
      name: "cloudflare_account_id",
      type: "string",
      description: "Cloudflare account id (the tunnels and Access belong to it).",
    });
  }
  if (s.webhook) {
    specs.push(
      {
        name: "portainer_hostname",
        type: "string",
        description:
          "Hostname the deploy workflow reaches Portainer's webhook on, behind Cloudflare Access.",
      },
      {
        name: "portainer_origin",
        type: "string",
        description:
          "Portainer's address as the tunnel connector reaches it, for example https://192.168.1.10:9443. OpsCrew passes it as TF_VAR_portainer_origin from .opscrew/server.json; it is never written to a committed file.",
        // The engines never show Portainer's address in a plan.
        sensitive: true,
      },
    );
  }
  if (s.appAccess) {
    const healthPath = portainerAppHealthPath(plan);
    specs.push(
      {
        name: "app_allowed_emails",
        type: "list(string)",
        description: "Email addresses Cloudflare Access lets through to this environment.",
      },
      ...(healthPath === undefined
        ? []
        : [
            {
              name: "app_health_path",
              type: "string",
              description:
                "Exact health-check path bypassed in Cloudflare Access for uptime checks.",
            },
          ]),
      ...(s.previews
        ? []
        : [
            {
              name: "app_version_path",
              type: "string",
              description:
                "Exact version-check path bypassed in Cloudflare Access so staged deploy checks pass without login.",
            },
          ]),
      {
        name: "one_time_pin_identity_provider_id",
        type: "string",
        description: "Id of the account's one-time PIN login method for Cloudflare Access.",
      },
    );
  }
  if (s.webhook || (s.appAccess && s.appTunnel)) {
    specs.push(...ACCESS_HOLD_VARIABLES);
  } else if (s.appAccess) {
    specs.push(ACCESS_HOLD_VARIABLES[0] as VariableSpec);
  }
  return specs;
}

function outputsTf(plan: DeployPlan, s: Shape): string {
  const lines = [rootHeader(plan), ""];
  if (s.dns) lines.push(...output("url", "module.dns.url"));
  if (s.appTunnel) {
    lines.push(
      // A preview environment serves no address of its own.
      ...(s.previews ? [] : output("url", '"https://${var.domain}"')),
      ...output("tunnel_id", "module.tunnel.tunnel_id"),
      `# The ${s.previews ? "gate's" : "app"} stack's connector token: it goes only into the stack's environment in Portainer.`,
      ...sensitiveOutput("tunnel_token", "module.tunnel.token"),
    );
  }
  lines.push(...(previewsCertificatePack(plan)?.outputs ?? []));
  if (s.webhook) {
    lines.push(
      ...output("portainer_hostname", "var.portainer_hostname"),
      ...output("portainer_tunnel_id", "module.portainer_tunnel.tunnel_id"),
      "# The webhook connector's token: it goes only into its stack's environment in Portainer.",
      ...sensitiveOutput("portainer_tunnel_token", "module.portainer_tunnel.token"),
      ...DEPLOY_TOKEN_OUTPUTS,
    );
  }
  return lines.join("\n");
}

function tfvars(plan: DeployPlan, ctx: RenderContext, s: Shape): Record<string, unknown> {
  let appAccessVars: Record<string, unknown> = {};
  if (s.appAccess) {
    const pin = ctx.cloudflare?.oneTimePinIdentityProviderId;
    if (pin === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "Cloudflare Access for this environment needs the account's one-time PIN login method, and OpsCrew does not know its id yet.",
        {
          hint: "Run `opscrew provision` again: it sets up the Cloudflare Zero Trust organization and one-time PIN login before rendering the infrastructure.",
        },
      );
    }
    const healthPath = portainerAppHealthPath(plan);
    appAccessVars = {
      app_allowed_emails: plan.security.cloudflareAccess?.allowedEmails ?? [],
      ...(healthPath === undefined ? {} : { app_health_path: healthPath }),
      ...(s.previews ? {} : { app_version_path: PORTAINER_VERSION_PATH }),
      one_time_pin_identity_provider_id: pin,
    };
  }
  const holdVars =
    s.webhook || (s.appAccess && s.appTunnel)
      ? ACCESS_HOLD_TFVARS
      : s.appAccess
        ? { access_applications: true }
        : {};
  // Never Portainer's address: it reaches the engine only as TF_VAR_portainer_origin.
  return {
    app_name: plan.app.name,
    ...zoneTfvars(plan, ctx, zoneUse(s)),
    ...(s.appTunnel || s.webhook || s.appAccess ? { cloudflare_account_id: accountId(ctx) } : {}),
    ...(s.webhook ? { portainer_hostname: portainerWebhookHostname(plan) } : {}),
    ...appAccessVars,
    ...holdVars,
  };
}

/**
 * The root module of a Portainer target, or `undefined` when the plan needs none. OpsCrew creates
 * no server and changes nothing on the host. Web modes `proxy` and `caddy` work with any DNS
 * (`opscrew provision` says which record to create), so OpsCrew creates no DNS record for them,
 * except in web mode `caddy` with `records` (OpsCrew manages them since a move adopted them):
 * `module "dns"` points the app's records at the environment's public address, the variables
 * `server_ipv4`/`server_ipv6` supplied as `TF_VAR_*` from `.opscrew/server.json` (never in
 * `terraform.tfvars.json`); output `url`. Web mode `tunnel` gets `module "tunnel"` to Caddy in the
 * app's stack (outputs `url`, `tunnel_id`, `tunnel_token`). Redeploy mode `cloudflare` gets
 * `module "portainer_tunnel"` (Portainer's hostname, only the webhook paths, to the sensitive
 * variable `portainer_origin` supplied as `TF_VAR_portainer_origin`) and `module "access"` with a
 * Service Auth policy for the deploy workflow's service token (outputs `portainer_hostname`,
 * `portainer_tunnel_id`, `portainer_tunnel_token`, `deploy_service_token_client_id` and
 * `deploy_service_token_client_secret`, the tokens sensitive).
 *
 * A preview environment (a Docker Swarm, `hasPreviewGate`) gets `module "tunnel"` to Caddy in the
 * gate's stack for `gate.<base>` and `*.<base>`, the certificate pack of previews below the app's
 * zone, and with `security.cloudflareAccess` the previews behind Access and the gate's address in
 * front of it; no `url`.
 */
export function portainerRoot(plan: DeployPlan, ctx: RenderContext): RootFiles | undefined {
  const s = shape(plan);
  if (!s.appTunnel && !s.webhook && !s.dns && !s.appAccess) return undefined;
  if (!ctx.cloudflare?.zoneId) {
    throw new Error(
      "A Cloudflare zone id is required to render the Cloudflare Tunnel or DNS records for this plan.",
    );
  }
  return {
    versions: versionsTf(plan, [CLOUDFLARE_PROVIDER]),
    main: mainTf(plan, s),
    variables: variablesTf(plan, variables(plan, s)),
    outputs: outputsTf(plan, s),
    tfvars: tfvars(plan, ctx, s),
    modules: [
      ...(s.dns ? ["cloudflare-dns"] : []),
      ...(s.appTunnel || s.webhook ? ["cloudflare-tunnel"] : []),
      ...(s.webhook || s.appAccess ? ["cloudflare-access"] : []),
    ],
  };
}
