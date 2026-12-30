// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are HCL interpolation, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import {
  activeEdgeProvider,
  type DeployPlan,
  hasPublicAdminPorts,
  publicAdminPortsOf,
} from "@opscrew/plan-schema";
import type { EdgeProxy } from "../edge";
import { usesCloudflare } from "../predicates";
import type { RenderContext } from "../types";
import { moduleBlock, output, sensitiveOutput, type VariableSpec } from "./hcl";

/** The Cloudflare account the tunnels, Access, R2 buckets and Workers belong to. */
export function accountId(ctx: RenderContext): string {
  const id = ctx.cloudflare?.accountId;
  if (!id) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "A Cloudflare account id is required to render the Cloudflare Tunnel, Access, R2 bucket or Worker of this plan.",
      {
        hint: "Check that your Cloudflare token can read the account that owns the domain's zone, then run the command again.",
      },
    );
  }
  return id;
}

/**
 * What a root module needs from the app's Cloudflare zone: `records` (the DNS module: the domain,
 * the proxy and `www.`), `previews` (the DNS module: a preview environment's wildcard record under
 * its base name), `domain` (the domain: an app served through a tunnel, or on a server-less target)
 * or `zone` (the zone id only).
 */
export type ZoneUse = "records" | "previews" | "domain" | "zone";

/**
 * The records a server's root module points at the server: a preview environment's wildcard
 * (`previews`: `environment.previews`, whose plan has a zone and no domain), the app's domain on
 * Cloudflare (`records`), or none.
 */
export function serverZoneUse(plan: DeployPlan): "records" | "previews" | "zone" | undefined {
  if (plan.environment?.previews !== undefined) {
    return plan.dns.provider === "cloudflare" ? "previews" : undefined;
  }
  if (usesCloudflare(plan)) return "records";
  if (plan.dns.provider === "cloudflare" && hasPublicAdminPorts(plan)) return "zone";
  return undefined;
}

/** The `www` root variable. */
export const WWW_VARIABLE: VariableSpec = {
  name: "www",
  type: "bool",
  description: "Also serve www.<domain>.",
};

/** The zone's root variables for `use`, in the order every root declares them. */
export function zoneVariables(use: ZoneUse): VariableSpec[] {
  const specs: VariableSpec[] = [];
  if (use === "previews") {
    specs.push({
      name: "preview_domain",
      type: "string",
      description: "The previews' domain: each one is pr-<number>-<random>.<domain>.",
    });
  } else if (use !== "zone") {
    specs.push({ name: "domain", type: "string", description: "Hostname of the app." });
  }
  specs.push({ name: "cloudflare_zone_id", type: "string", description: "Cloudflare zone id." });
  if (use === "records") {
    specs.push(
      { name: "proxied", type: "bool", description: "Proxy traffic through Cloudflare." },
      WWW_VARIABLE,
      {
        name: "caa_issuers",
        type: "list(string)",
        description: "Certificate authorities named in CAA records at the domain (DNS only).",
      },
    );
  }
  return specs;
}

/** The values of {@link zoneVariables} for `use`. */
export function zoneTfvars(
  plan: DeployPlan,
  ctx: RenderContext,
  use: ZoneUse,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  if (use === "previews") values.preview_domain = plan.environment?.previews?.domain;
  else if (use !== "zone") values.domain = plan.dns.domain;
  values.cloudflare_zone_id = ctx.cloudflare?.zoneId ?? "";
  if (use === "records") {
    values.proxied = activeEdgeProvider(plan) === "cloudflare" && plan.dns.proxied;
    values.www = plan.dns.www;
    values.caa_issuers = caaIssuers(plan);
  }
  return values;
}

/**
 * The authorities each edge gets certificates from (research R4): Caddy falls back to ZeroSSL,
 * which issues under Sectigo's CAA name; certbot, beside nginx and OpenLiteSpeed, uses Let's
 * Encrypt only.
 */
export const CAA_ISSUERS: Record<EdgeProxy, string[]> = {
  caddy: ["letsencrypt.org", "sectigo.com"],
  nginx: ["letsencrypt.org"],
  openlitespeed: ["letsencrypt.org"],
};

/**
 * The CAA issuers of the app's domain, from the plan's edge (Caddy in the app's stack for a
 * Portainer target in web mode `caddy`). None for an app on the zone apex (or a zone not yet
 * known), since CAA there would bind every name in the zone (FR-1430).
 */
export function caaIssuers(plan: DeployPlan): string[] {
  const { dns, target } = plan;
  if (dns.zone === undefined || dns.domain === dns.zone) return [];
  if (target.provider === "portainer") {
    return target.web.mode === "caddy" ? CAA_ISSUERS[target.edge ?? "caddy"] : [];
  }
  if ("edge" in target && target.edge !== undefined) return CAA_ISSUERS[target.edge];
  return [];
}

/**
 * `module "dns"` pointing the records of `use` at `ipv4` and `ipv6` (HCL expressions; none when
 * the module makes no A and AAAA record): the app's domain with its proxy, `www.` and CAA
 * settings, or a preview environment's wildcard `*.<base>` through Cloudflare's proxy, without
 * `www.` or CAA (the preview server serves Cloudflare's Origin CA certificate for `*.<base>`; on the
 * user's own Swarm each preview gets a public one, `publicCertificates`).
 * `ipv6Record` and `ipv4Record` (HCL booleans) say whether it makes the AAAA and the A record.
 */
export function dnsModule(
  use: "records" | "previews",
  ipv4: string | undefined,
  ipv6: string | undefined,
  ipv6Record?: string,
  ipv4Record?: string,
  options: { dependsOnAccess?: boolean; publicCertificates?: boolean } = {},
): string[] {
  const previews = use === "previews";
  const optional = (name: string, value: string | undefined) =>
    value === undefined ? [] : [[name, value] as const];
  return moduleBlock({
    comment: previews
      ? [
          "# The previews' wildcard record, through Cloudflare's proxy: each preview is",
          options.publicCertificates === true
            ? "# pr-<number>-<random>.<base>, with a public certificate of its own."
            : "# pr-<number>-<random>.<base>, a name in no public certificate.",
        ]
      : [],
    name: "dns",
    source: "cloudflare-dns",
    args: [
      ["zone_id", "var.cloudflare_zone_id"],
      ["domain", previews ? '"*.${var.preview_domain}"' : "var.domain"],
      ...optional("ipv4", ipv4),
      ...optional("ipv6", ipv6),
      ...optional("ipv4_record", ipv4Record),
      ...optional("ipv6_record", ipv6Record),
      ["proxied", previews ? "true" : "var.proxied"],
      ["www", previews ? "false" : "var.www"],
      ["caa_issuers", previews ? "[]" : "var.caa_issuers"],
    ],
    ...(options.dependsOnAccess === true
      ? {
          body: [
            "  # Create Cloudflare Access before the DNS records, and remove it only after them,",
            "  # so the site is never publicly reachable before Access is in front of it.",
            "  depends_on = [module.access]",
          ],
        }
      : {}),
  });
}

/**
 * The DNS module's one-time state renames: its A and AAAA records got a `count` (T2907), so both
 * engines move each to its index `[0]` by themselves in the first plan of a root rendered before,
 * and nothing changes at Cloudflare.
 */
export const DNS_STATE_RENAMES: readonly { from: string; to: string }[] = ["a", "aaaa"].map(
  (record) => ({
    from: `module.dns.cloudflare_dns_record.${record}`,
    to: `module.dns.cloudflare_dns_record.${record}[0]`,
  }),
);

/**
 * The preview root's advanced certificate pack, for previews below the app's zone
 * (`previews.domain` below `dns.zone`): Universal SSL covers one level only, so the edge needs a
 * certificate for `*.<domain>`. Its `main.tf` resource and `outputs.tf` output; none for previews
 * in a zone of their own.
 */
export function previewsCertificatePack(
  plan: DeployPlan,
): { main: string[]; outputs: string[] } | undefined {
  if (plan.dns.provider !== "cloudflare") return undefined;
  const zone = plan.dns.zone;
  const domain = plan.environment?.previews?.domain;
  if (domain === undefined || domain === zone) return undefined;
  return {
    main: [
      "# Universal SSL covers one level below the zone: this advanced pack covers the previews'",
      "# names. A pack can't change in place, so a new one is ordered before the old one goes.",
      'resource "cloudflare_certificate_pack" "previews" {',
      "  zone_id               = var.cloudflare_zone_id",
      '  type                  = "advanced"',
      `  hosts                 = ["${zone}", "*.\${var.preview_domain}"]`,
      '  certificate_authority = "lets_encrypt"',
      '  validation_method     = "txt"',
      "  validity_days         = 90",
      "",
      "  lifecycle {",
      "    create_before_destroy = true",
      "  }",
      "}",
      "",
    ],
    outputs: output("previews_certificate_pack_id", "cloudflare_certificate_pack.previews.id"),
  };
}

/** The arguments of a `cloudflare-tunnel` module call named `name` (an HCL expression). */
export function tunnelArguments(name: string): [string, string][] {
  return [
    ["account_id", "var.cloudflare_account_id"],
    ["zone_id", "var.cloudflare_zone_id"],
    ["name", name],
  ];
}

/**
 * The arguments of `module "access"`: the hostnames it protects (`hostnames`), then its
 * applications, held back by the root's `access_applications` variable.
 */
export function accessArguments(hostnames: readonly [string, string][]): [string, string][] {
  return [
    ["account_id", "var.cloudflare_account_id"],
    ["app_name", "var.app_name"],
    ...hostnames,
    ["applications", "var.access_applications"],
  ];
}

/**
 * `cloudflare-dns` module calls for each public admin page (feature 120 wave 2, FR-12008) when
 * the plan's DNS is on Cloudflare (and not in tunnel mode, where the tunnel module writes the
 * proxied CNAME). Pages gated by Cloudflare Access are always proxied and depend on `module.access`
 * so their hostname is never publicly reachable before Access is in front of it.
 */
export function adminPageDnsModules(
  plan: DeployPlan,
  ipv4: string | undefined,
  ipv6: string | undefined,
  ipv6Record?: string,
  ipv4Record?: string,
): string[] {
  const pages = publicAdminPortsOf(plan);
  if (plan.dns.provider !== "cloudflare" || pages.length === 0) return [];
  const edge = ("edge" in plan.target ? plan.target.edge : undefined) ?? "caddy";
  const zone = plan.dns.zone;
  const optional = (name: string, value: string | undefined) =>
    value === undefined ? [] : [[name, value] as const];
  return pages.flatMap((page) => {
    const safeName = page.name.replaceAll("-", "_");
    const hasAccess = page.public.cloudflareAccess !== undefined;
    const proxied = hasAccess || (activeEdgeProvider(plan) === "cloudflare" && plan.dns.proxied);
    const issuers =
      proxied || zone === undefined || page.public.hostname === zone ? [] : CAA_ISSUERS[edge];
    return moduleBlock({
      comment: [
        `# Public admin page "${page.name}" (${page.public.hostname}), HTTPS only; port ${page.port}/tcp stays closed to the internet.`,
      ],
      name: `admin_page_dns_${safeName}`,
      source: "cloudflare-dns",
      args: [
        ["zone_id", "var.cloudflare_zone_id"],
        ["domain", JSON.stringify(page.public.hostname)],
        ...optional("ipv4", ipv4),
        ...optional("ipv6", ipv6),
        ...optional("ipv4_record", ipv4Record),
        ...optional("ipv6_record", ipv6Record),
        ["proxied", String(proxied)],
        ["www", "false"],
        ["caa_issuers", `[${issuers.map((issuer) => JSON.stringify(issuer)).join(", ")}]`],
      ],
      ...(hasAccess
        ? {
            body: [
              "  # Create Cloudflare Access before this admin page's DNS record, and remove it only after,",
              "  # so the admin page is never publicly reachable before Access is in front of it.",
              "  depends_on = [module.access]",
            ],
          }
        : {}),
    });
  });
}

/** `output "admin_page_urls"` mapping each public admin page's name to its HTTPS URL; empty without any. */
export function adminPageUrlsOutput(plan: DeployPlan): string[] {
  const pages = publicAdminPortsOf(plan);
  if (pages.length === 0) return [];
  return [
    "# Public HTTPS URLs of the plan's public admin pages (feature 120).",
    'output "admin_page_urls" {',
    "  value = {",
    ...pages.map(
      (page) =>
        `    ${JSON.stringify(page.name)} = ${JSON.stringify(`https://${page.public.hostname}`)}`,
    ),
    "  }",
    "}",
    "",
  ];
}

/** The outputs of the deploy workflow's Access service token (both sensitive). */
export const DEPLOY_TOKEN_OUTPUTS = [
  "# The deploy workflow's Access service token: it goes only into the deploy secrets.",
  ...sensitiveOutput("deploy_service_token_client_id", "module.access.ssh_service_token_client_id"),
  ...sensitiveOutput(
    "deploy_service_token_client_secret",
    "module.access.ssh_service_token_client_secret",
  ),
];
