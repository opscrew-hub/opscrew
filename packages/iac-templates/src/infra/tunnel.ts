// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are HCL interpolation, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import {
  cloudflareAccessAdminPortsOf,
  type DeployPlan,
  requireWebProcess,
} from "@opscrew/plan-schema";
import {
  BESZEL_PORT,
  beszelHostname,
  PORTAINER_PORT,
  portainerHostname,
  sshHostname,
  TUNNEL_ORIGIN_PORT,
  tunnelMode,
  usesTunnel,
} from "../tunnel";
import type { RenderContext } from "../types";
import { accessArguments, accountId, DEPLOY_TOKEN_OUTPUTS, tunnelArguments } from "./cloudflare";
import { moduleBlock, output, sensitiveOutput, type VariableSpec } from "./hcl";

/**
 * The root variables that hold back the Access applications (`access_applications`) and the
 * tunnels' records of the hostnames Access protects (`protected_route_records`): Cloudflare refuses
 * Access applications on a zone that is not active yet, and such a record without its application
 * would make the hostname public. Every root with Access declares them; both are true in its
 * `terraform.tfvars.json`.
 */
export const ACCESS_HOLD_VARIABLES: readonly VariableSpec[] = [
  {
    name: "access_applications",
    type: "bool",
    description:
      "Create the Access applications (false while the zone is not active: Cloudflare refuses them there).",
  },
  {
    name: "protected_route_records",
    type: "bool",
    description:
      "Create the tunnels' DNS records of the hostnames behind Access (false until their Access applications exist).",
  },
];

/** The values of {@link ACCESS_HOLD_VARIABLES} in `terraform.tfvars.json`. */
export const ACCESS_HOLD_TFVARS = Object.fromEntries(
  ACCESS_HOLD_VARIABLES.map(({ name }) => [name, true]),
);

/** What the Cloudflare Tunnel and Access add to a root module (own server or cloud server). */
export interface TunnelPieces {
  main: string[];
  variables: VariableSpec[];
  outputs: string[];
  tfvars: Record<string, unknown>;
  /** Vendored module directories. */
  modules: string[];
}

/**
 * The tunnel and Access modules for a plan that serves an own server through a tunnel, or Portainer
 * or Beszel's hub on a subdomain; `undefined` when the plan needs none (the root module is then
 * unchanged).
 *
 * The connector runs on the server's host network, so every route points at `localhost`: the app
 * at Caddy's loopback port, SSH at sshd's port, Portainer at its loopback-only HTTPS port and
 * Beszel's hub at its loopback-only HTTP port.
 */
/** HCL expression for the app hostnames protected by `security.cloudflareAccess` (055). */
function appAccessHostnamesExpr(plan: DeployPlan): string {
  if (plan.environment?.previews !== undefined) {
    return '["*.${var.preview_domain}"]';
  }
  return plan.dns.www ? '[var.domain, "www.${var.domain}"]' : "[var.domain]";
}

/** Exact health path to bypass in Cloudflare Access, or undefined when previews or root `/`. */
function appAccessHealthPath(plan: DeployPlan): string | undefined {
  if (plan.environment?.previews !== undefined) return undefined;
  const path = requireWebProcess(plan, "Cloudflare Access").healthPath;
  return path.startsWith("/") && path !== "/" ? path : undefined;
}

/** Map value for `var.admin_page_access`: each Cloudflare-Access-gated admin page's hostname and allowed emails. */
function adminPageAccessTfvar(
  plan: DeployPlan,
): Record<string, { hostname: string; allowed_emails: string[] }> {
  return Object.fromEntries(
    cloudflareAccessAdminPortsOf(plan).map((page) => [
      page.name,
      {
        hostname: page.public.hostname,
        allowed_emails: [...page.public.cloudflareAccess.allowedEmails],
      },
    ]),
  );
}

const ADMIN_PAGE_ACCESS_VARIABLE: VariableSpec = {
  name: "admin_page_access",
  type: "map(object({ hostname = string, allowed_emails = list(string) }))",
  description:
    "Public admin pages gated by Cloudflare Access (hostname and allowed email addresses).",
};

/**
 * Standalone `module "access"` for a Cloudflare-proxied server, Own Swarm, or preview environment
 * that opts into `security.cloudflareAccess` or public admin pages gated by Cloudflare Access
 * without a Cloudflare Tunnel.
 */
export function standaloneAppAccessPieces(plan: DeployPlan, ctx: RenderContext): TunnelPieces {
  const account = accountId(ctx);
  const pin = ctx.cloudflare?.oneTimePinIdentityProviderId;
  const appAccess = plan.security.cloudflareAccess;
  const accessPages = cloudflareAccessAdminPortsOf(plan);
  if (pin === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Cloudflare Access for this environment needs the account's one-time PIN login method, and OpsCrew does not know its id yet.",
      {
        hint: "Run `opscrew provision` again: it sets up the Cloudflare Zero Trust organization and one-time PIN login before rendering the infrastructure.",
      },
    );
  }
  const healthPath = appAccess !== undefined ? appAccessHealthPath(plan) : undefined;
  const accessHostnames: [string, string][] = [];
  if (appAccess !== undefined) {
    accessHostnames.push(
      ["app_hostnames", appAccessHostnamesExpr(plan)],
      ["app_allowed_emails", "var.app_allowed_emails"],
    );
    if (healthPath !== undefined) {
      accessHostnames.push(["app_health_path", "var.app_health_path"]);
    }
  }
  if (accessPages.length > 0) {
    accessHostnames.push(["admin_pages", "var.admin_page_access"]);
  }
  accessHostnames.push([
    "one_time_pin_identity_provider_id",
    "var.one_time_pin_identity_provider_id",
  ]);
  const comment =
    appAccess !== undefined && accessPages.length > 0
      ? "# Cloudflare Access in front of this environment's hostnames and public admin pages."
      : accessPages.length > 0
        ? "# Cloudflare Access in front of the plan's public admin pages (adminPorts)."
        : "# Cloudflare Access in front of this environment's hostnames (security.cloudflareAccess).";
  return {
    main: moduleBlock({
      comment: [comment],
      name: "access",
      source: "cloudflare-access",
      args: accessArguments(accessHostnames),
    }),
    variables: [
      {
        name: "cloudflare_account_id",
        type: "string",
        description: "Cloudflare account id (Access belongs to it).",
      },
      ...(appAccess === undefined
        ? []
        : [
            {
              name: "app_allowed_emails",
              type: "list(string)",
              description: "Email addresses Cloudflare Access lets through to this environment.",
            },
          ]),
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
      ...(accessPages.length > 0 ? [ADMIN_PAGE_ACCESS_VARIABLE] : []),
      {
        name: "one_time_pin_identity_provider_id",
        type: "string",
        description: "Id of the account's one-time PIN login method for Cloudflare Access.",
      },
      ACCESS_HOLD_VARIABLES[0] as VariableSpec,
    ],
    outputs: [],
    tfvars: {
      cloudflare_account_id: account,
      ...(appAccess === undefined ? {} : { app_allowed_emails: appAccess.allowedEmails }),
      ...(healthPath === undefined ? {} : { app_health_path: healthPath }),
      ...(accessPages.length > 0 ? { admin_page_access: adminPageAccessTfvar(plan) } : {}),
      one_time_pin_identity_provider_id: pin,
      access_applications: true,
    },
    modules: ["cloudflare-access"],
  };
}

export function tunnelPieces(plan: DeployPlan, ctx: RenderContext): TunnelPieces | undefined {
  const appAccess = plan.security.cloudflareAccess;
  const accessPages = cloudflareAccessAdminPortsOf(plan);
  if (!usesTunnel(plan)) {
    return appAccess === undefined && accessPages.length === 0
      ? undefined
      : standaloneAppAccessPieces(plan, ctx);
  }
  const tunnel = tunnelMode(plan);
  const ssh = sshHostname(plan); // throws first when tunnel mode has no Cloudflare domain
  const account = accountId(ctx);
  const portainer = portainerHostname(plan);
  const beszel = beszelHostname(plan);
  // The listed emails' login (a one-time PIN), Portainer's, Beszel's, the app's, or admin pages'.
  const pinLogin =
    portainer !== undefined ||
    beszel !== undefined ||
    appAccess !== undefined ||
    accessPages.length > 0;
  const domain = plan.dns.domain;

  const app = `"http://localhost:${TUNNEL_ORIGIN_PORT}"`;
  const routes: string[] = [];
  if (tunnel && domain) {
    const protect = appAccess !== undefined ? ", protected = true" : "";
    routes.push(`    { hostname = var.domain, service = ${app}${protect} },`);
    if (plan.dns.www) {
      routes.push(`    { hostname = "www.\${var.domain}", service = ${app}${protect} },`);
    }
    for (const page of accessPages) {
      routes.push(
        `    { hostname = ${JSON.stringify(page.public.hostname)}, service = ${app}, protected = true },`,
      );
    }
  }
  if (ssh !== undefined) {
    routes.push(
      '    { hostname = var.ssh_hostname, service = "ssh://localhost:${var.ssh_port}", protected = true },',
    );
  }
  if (portainer !== undefined) {
    routes.push(
      `    { hostname = var.portainer_hostname, service = "https://localhost:${PORTAINER_PORT}", no_tls_verify = true, protected = true },`,
    );
  }
  if (beszel !== undefined) {
    routes.push(
      `    { hostname = var.beszel_hostname, service = "http://localhost:${BESZEL_PORT}", protected = true },`,
    );
  }

  const accessHostnames: [string, string][] = [];
  if (ssh !== undefined) accessHostnames.push(["service_hostname", "var.ssh_hostname"]);
  if (portainer !== undefined) {
    accessHostnames.push(
      ["portainer_hostname", "var.portainer_hostname"],
      ["portainer_allowed_emails", "var.portainer_allowed_emails"],
    );
  }
  if (beszel !== undefined) {
    accessHostnames.push(
      ["beszel_hostname", "var.beszel_hostname"],
      ["beszel_allowed_emails", "var.beszel_allowed_emails"],
    );
  }
  const healthPath = appAccess !== undefined ? appAccessHealthPath(plan) : undefined;
  if (appAccess !== undefined) {
    accessHostnames.push(
      ["app_hostnames", appAccessHostnamesExpr(plan)],
      ["app_allowed_emails", "var.app_allowed_emails"],
    );
    if (healthPath !== undefined) {
      accessHostnames.push(["app_health_path", "var.app_health_path"]);
    }
  }
  if (accessPages.length > 0) {
    accessHostnames.push(["admin_pages", "var.admin_page_access"]);
  }
  if (pinLogin) {
    accessHostnames.push([
      "one_time_pin_identity_provider_id",
      "var.one_time_pin_identity_provider_id",
    ]);
  }

  const main = [
    ...moduleBlock({
      comment: [
        "# A Cloudflare Tunnel: the connector on the server dials out to Cloudflare, so these hostnames",
        "# need no open port. Its token is the sensitive output tunnel_token.",
      ],
      name: "tunnel",
      source: "cloudflare-tunnel",
      args: tunnelArguments('"opscrew-${var.app_name}"'),
      body: [
        "  routes = [",
        ...routes,
        "  ]",
        "",
        "  protected_records = var.protected_route_records",
        "",
        "  # Every hostname gets its Access application before its route and DNS record, and loses it",
        "  # only after them, so nothing is reachable without Access in front of it.",
        "  depends_on = [module.access]",
      ],
    }),
    ...moduleBlock({
      comment: [
        beszel === undefined
          ? "# Cloudflare Access in front of the tunnel's SSH and Portainer hostnames."
          : "# Cloudflare Access in front of the tunnel's SSH, Portainer and Beszel hostnames.",
      ],
      name: "access",
      source: "cloudflare-access",
      args: accessArguments(accessHostnames),
    }),
  ];

  const variables: VariableSpec[] = [
    {
      name: "cloudflare_account_id",
      type: "string",
      description: "Cloudflare account id (the tunnel and Access belong to it).",
    },
  ];
  const tfvars: Record<string, unknown> = { cloudflare_account_id: account };
  if (ssh !== undefined) {
    variables.push(
      {
        name: "ssh_hostname",
        type: "string",
        description: "Hostname the deploy workflow reaches SSH on, through the tunnel and Access.",
      },
      { name: "ssh_port", type: "number", description: "Port sshd listens on, on the server." },
    );
    tfvars.ssh_hostname = ssh;
    tfvars.ssh_port = ctx.sshPort ?? 22;
  }
  const pin = ctx.cloudflare?.oneTimePinIdentityProviderId;
  if (pinLogin && pin === undefined) {
    const owner =
      portainer !== undefined
        ? "Portainer's"
        : beszel !== undefined
          ? "Beszel's"
          : "This environment's";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${owner} Cloudflare Access needs the account's one-time PIN login method, and OpsCrew does not know its id yet.`,
      {
        hint: "Run `opscrew provision` again: it sets up the Cloudflare Zero Trust login (the account's organization and its one-time PIN login) before the infrastructure.",
      },
    );
  }
  if (portainer !== undefined) {
    variables.push(
      {
        name: "portainer_hostname",
        type: "string",
        description: "Hostname Portainer is served on, behind Cloudflare Access.",
      },
      {
        name: "portainer_allowed_emails",
        type: "list(string)",
        description: "Email addresses Cloudflare Access lets through to Portainer.",
      },
    );
    tfvars.portainer_hostname = portainer;
    tfvars.portainer_allowed_emails = plan.portainer?.allowedEmails ?? [];
  }
  if (beszel !== undefined) {
    variables.push(
      {
        name: "beszel_hostname",
        type: "string",
        description: "Hostname Beszel's dashboard is served on, behind Cloudflare Access.",
      },
      {
        name: "beszel_allowed_emails",
        type: "list(string)",
        description: "Email addresses Cloudflare Access lets through to Beszel's dashboard.",
      },
    );
    tfvars.beszel_hostname = beszel;
    tfvars.beszel_allowed_emails = plan.observability?.beszel?.allowedEmails ?? [];
  }
  if (appAccess !== undefined) {
    variables.push({
      name: "app_allowed_emails",
      type: "list(string)",
      description: "Email addresses Cloudflare Access lets through to this environment.",
    });
    tfvars.app_allowed_emails = appAccess.allowedEmails;
    if (healthPath !== undefined) {
      variables.push({
        name: "app_health_path",
        type: "string",
        description: "Exact health-check path bypassed in Cloudflare Access for uptime checks.",
      });
      tfvars.app_health_path = healthPath;
    }
  }
  if (accessPages.length > 0) {
    variables.push(ADMIN_PAGE_ACCESS_VARIABLE);
    tfvars.admin_page_access = adminPageAccessTfvar(plan);
  }
  if (pinLogin) {
    const logins = [
      ...(portainer === undefined ? [] : ["Portainer's"]),
      ...(beszel === undefined ? [] : ["Beszel's"]),
      ...(appAccess === undefined ? [] : ["the environment's"]),
      ...(accessPages.length === 0 ? [] : ["the admin pages'"]),
    ];
    variables.push({
      name: "one_time_pin_identity_provider_id",
      type: "string",
      description: `Id of the account's one-time PIN login method, ${logins.join(" and ")} login.`,
    });
    tfvars.one_time_pin_identity_provider_id = pin;
  }
  variables.push(...ACCESS_HOLD_VARIABLES);
  Object.assign(tfvars, ACCESS_HOLD_TFVARS);

  const outputs = [
    ...output("tunnel_id", "module.tunnel.tunnel_id"),
    "# The connector's token: it goes only into a root-only file on the server.",
    ...sensitiveOutput("tunnel_token", "module.tunnel.token"),
  ];
  if (ssh !== undefined) {
    outputs.push(...output("ssh_hostname", "var.ssh_hostname"), ...DEPLOY_TOKEN_OUTPUTS);
  }
  if (portainer !== undefined) {
    outputs.push(...output("portainer_url", '"https://${var.portainer_hostname}"'));
  }
  if (beszel !== undefined) {
    outputs.push(...output("beszel_url", '"https://${var.beszel_hostname}"'));
  }

  return {
    main,
    variables,
    outputs,
    tfvars,
    modules: ["cloudflare-tunnel", "cloudflare-access"],
  };
}
