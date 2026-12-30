// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are HCL interpolation, not JavaScript templates.
import type { CloudProviderDefinition } from "@opscrew/contracts";
import { APP_SERVER, type DeployPlan, serverPublicPortsOf } from "@opscrew/plan-schema";
import { ordersInLocation } from "@opscrew/providers";
import { usesCloudflare } from "../predicates";
import { isOwnSwarmPlan } from "../swarm/own";
import { ownAccessMode, tunnelMode, webFilterMode } from "../tunnel";
import type { RenderContext } from "../types";
import {
  adminPageDnsModules,
  adminPageUrlsOutput,
  dnsModule,
  previewsCertificatePack,
  serverZoneUse,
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
  type VariableSpec,
  variablesTf,
  versionsTf,
} from "./hcl";
import {
  addressVariables,
  type CreatedServerCall,
  createdServerCall,
  createdServerTfvars,
  createdServerVariables,
  type ExtraServerCall,
  extraServerCalls,
  extraServerModules,
  extraServersOutput,
  httpAllowedCidrs,
  keyTfvars,
  keyVariables,
  meshSshArgument,
  providerBlock,
  rootVariables,
  serverTfvars,
  serverVariables,
  wireguardArgument,
} from "./servers";
import { type StorageServerRoot, storageServerRoot } from "./storage-server";
import { standaloneAppAccessPieces, type TunnelPieces, tunnelPieces } from "./tunnel";

const OWN_NOTE = [
  "# A server you already own: OpsCrew neither creates nor deletes it, so this configuration has no",
  "# server resources, only what Cloudflare needs to send traffic to it.",
];

const OWN_NOTE_WITH_EXTRAS = [
  "# The app's server is one you already own: OpsCrew neither creates nor deletes it. The app's",
  "# extra servers below are ones OpsCrew creates.",
];

const CREATED_NOTE = [
  `# The app's server is one OpsCrew creates (module "server") and then sets up over SSH as a server`,
  "# you own. Its address, gateway and admin key are never committed: OpsCrew passes them from its",
  "# local state (.opscrew/server.json) as TF_VAR_* when it runs the engine.",
];

const ADOPTED_NOTE = [
  `# The app's server is one you ordered in its provider's portal (module "server" records it), which`,
  "# OpsCrew adopts once the plan is approved, never wiping it, and then sets up over SSH as a server",
  "# you own. Its id and addresses are never committed: OpsCrew passes them from its local state",
  "# (.opscrew/server.json) as TF_VAR_* when it runs the engine.",
];

const ORDERED_NOTE = [
  `# The app's server is one OpsCrew orders at its provider (module "server") and then sets up over`,
  "# SSH as a server you own. Its admin key and resolved image id are never committed: OpsCrew passes",
  "# them as TF_VAR_* from .opscrew/server.json when it runs the engine.",
];

/** True when `created` is ordered in a declared provider location (adopted or Terraform-ordered), not own hardware. */
function isOrderedCreated(created: CreatedServerCall | undefined): boolean {
  return created !== undefined && ordersInLocation(created.provider.id);
}

const CREATED_EXTRAS_NOTE = "# The app's extra servers below are ones OpsCrew creates too.";

const ADDRESS_NOTE = [
  "# The server's addresses are never committed: OpsCrew passes them from its local state",
  "# (.opscrew/server.json) as TF_VAR_server_ipv4 and TF_VAR_server_ipv6 when it runs the engine.",
];

const HOME_NOTE = [
  "# The server is at your home, whose address can change: the address updater on the server keeps",
  "# the app's A and AAAA records, so neither they nor the address are in this configuration.",
];

/**
 * `module "dns"` of a server at home: `www.` and the CAA records only, without the A and AAAA
 * records the address updater keeps.
 */
const HOME_DNS_MODULE = dnsModule("records", undefined, undefined, "false", "false");

/** The web's networks and the plan's public ports, which the created server's module opens. */
function webVariables(plan: DeployPlan): VariableSpec[] {
  return [
    {
      name: "http_allowed_cidrs",
      type: "list(string)",
      description: "Networks allowed to reach ports 80 and 443.",
    },
    ...(serverPublicPortsOf(plan).length > 0
      ? [
          {
            name: "public_ports",
            type: "list(object({ port = number, protocol = string }))",
            description: "Additional public TCP/UDP ports opened on the app server firewall.",
          },
        ]
      : []),
  ];
}

function variables(
  plan: DeployPlan,
  pieces: TunnelPieces | undefined,
  created: CreatedServerCall | undefined,
  extras: readonly ExtraServerCall[],
  checkKey: boolean,
  zone: ZoneUse | undefined,
  storage: StorageServerRoot | undefined,
): VariableSpec[] {
  const specs: VariableSpec[] = [APP_NAME_VARIABLE];
  if (ownAccessMode(plan) === "public" && !isOrderedCreated(created)) {
    specs.push(...addressVariables("", "your server"));
  }
  if (created !== undefined) specs.push(...createdServerVariables(created));
  const servers = [...(created === undefined ? [] : [created]), ...extras];
  if (servers.length > 0) {
    specs.push(
      ...extras.flatMap((extra) => serverVariables(extra, extra.name)),
      ...rootVariables(servers),
      // The scheduled check's key line goes in at a first boot of OpsCrew's: an extra server's.
      ...keyVariables(checkKey && extras.length > 0),
    );
  }
  specs.push(...(storage?.variables ?? []));
  if (created !== undefined) specs.push(...webVariables(plan));
  if (zone !== undefined) specs.push(...zoneVariables(zone));
  return [...specs, ...(pieces?.variables ?? [])];
}

/**
 * What the root needs from the Cloudflare zone: the domain in tunnel mode, otherwise the records
 * it points at the server ({@link serverZoneUse}); none without either.
 */
function zoneUse(plan: DeployPlan): ZoneUse | undefined {
  if (tunnelMode(plan)) return usesCloudflare(plan) ? "domain" : undefined;
  return serverZoneUse(plan);
}

/**
 * `module "server"` of the created server: the creator's module arguments, and the plan's public
 * ports, private network port and mesh SSH port as on a cloud server; no check key line, since
 * its first boot is none of OpsCrew's.
 */
function createdServerModule(plan: DeployPlan, created: CreatedServerCall): string[] {
  return moduleBlock({
    name: "server",
    source: created.provider.terraform.module.name,
    args: [
      ...created.provider.terraform.moduleArguments({ prefix: "" }),
      ...(serverPublicPortsOf(plan).length > 0
        ? [["public_ports", "var.public_ports"] as const]
        : []),
      ...wireguardArgument(plan, APP_SERVER),
      ...meshSshArgument(plan, created.provider),
    ],
  });
}

/** The note at the top of `main.tf` on who creates the servers. */
function serversNote(created: CreatedServerCall | undefined, extras: boolean): string[] {
  if (created !== undefined) {
    const note = !isOrderedCreated(created)
      ? CREATED_NOTE
      : created.provider.terraform.connectorServerAdoption === true
        ? ADOPTED_NOTE
        : ORDERED_NOTE;
    return extras ? [...note, CREATED_EXTRAS_NOTE] : note;
  }
  return extras ? OWN_NOTE_WITH_EXTRAS : OWN_NOTE;
}

function mainTf(
  plan: DeployPlan,
  pieces: TunnelPieces | undefined,
  created: CreatedServerCall | undefined,
  extras: readonly ExtraServerCall[],
  providers: readonly CloudProviderDefinition[],
  checkKey: boolean,
  zone: ZoneUse | undefined,
  storage: StorageServerRoot | undefined,
): string {
  const lines = [rootHeader(plan), ""];
  for (const provider of providers) lines.push(...providerBlock(provider));
  if (zone !== undefined) lines.push(...CLOUDFLARE_PROVIDER_BLOCK);
  lines.push(...serversNote(created, extras.length > 0));
  const mode = ownAccessMode(plan);
  const ordered = isOrderedCreated(created);
  if (mode === "home") {
    if (zone === "records") lines.push("#", ...HOME_NOTE);
  } else if (mode === "public" && !ordered) {
    lines.push("#", ...ADDRESS_NOTE);
  }
  lines.push("");
  if (created !== undefined) lines.push(...createdServerModule(plan, created));
  lines.push(...extraServerModules(plan, extras, { bothSides: false, finishing: false }, checkKey));
  if (zone === "records" && mode === "home") {
    lines.push(...HOME_DNS_MODULE);
  } else if (zone === "records" || zone === "previews" || zone === "zone") {
    const ipv4Expr = ordered ? "module.server.ipv4" : "var.server_ipv4";
    const ipv6Expr = ordered ? "module.server.ipv6" : "var.server_ipv6";
    const ipv6Rec = webFilterMode(plan) ? "false" : `${ipv6Expr} != null`;
    if (zone === "records" || zone === "previews") {
      lines.push(
        ...dnsModule(zone, ipv4Expr, ipv6Expr, ipv6Rec, undefined, {
          dependsOnAccess: plan.security.cloudflareAccess !== undefined && pieces !== undefined,
          publicCertificates: isOwnSwarmPlan(plan),
        }),
      );
    }
    if (mode !== "tunnel") {
      lines.push(...adminPageDnsModules(plan, ipv4Expr, ipv6Expr, ipv6Rec));
    }
  }
  lines.push(...(storage?.main ?? []));
  lines.push(...(previewsCertificatePack(plan)?.main ?? []));
  if (pieces) lines.push(...pieces.main);
  return lines.join("\n");
}

/**
 * The created server's id, its address (as given, or the one it got by DHCP), the admin login its
 * module gave it and, when its provider's connector applies its firewall, `wanted_firewalls` (ADR
 * 0029 D8); none without one.
 */
function createdOutputs(created: CreatedServerCall | undefined): string[] {
  if (created === undefined) return [];
  const { provider } = created;
  return [
    "# The server OpsCrew created: its id, its address as given or as it got it by DHCP, and the",
    "# admin login OpsCrew sets it up with.",
    ...output("server_id", "module.server.server_id"),
    ...output("created_ipv4", "module.server.ipv4"),
    ...output("created_admin_user", "module.server.admin_user"),
    ...(provider.terraform.connectorFirewall
      ? [
          "# Its firewall, which OpsCrew makes through the provider's API after every apply.",
          'output "wanted_firewalls" {',
          "  value = {",
          "    server = {",
          `      provider = "${provider.id}"`,
          "      firewall = module.server.wanted_firewall",
          "    }",
          "  }",
          "}",
          "",
        ]
      : []),
  ];
}

function outputsTf(
  plan: DeployPlan,
  pieces: TunnelPieces | undefined,
  created: CreatedServerCall | undefined,
  extras: readonly ExtraServerCall[],
  storage: StorageServerRoot | undefined,
): string {
  const lines = [rootHeader(plan), ""];
  const mode = ownAccessMode(plan);
  if (mode === "tunnel") {
    lines.push(...output("url", '"https://${var.domain}"'));
  } else if (mode === "home") {
    if (usesCloudflare(plan)) {
      lines.push(
        ...output("url", "module.dns.url"),
        "# The address updater on the server keeps the app's A and AAAA records.",
        ...output("address_updater", "true"),
      );
    } else {
      // The DNS is elsewhere: the user's records point the domain at the home.
      lines.push(...output("url", JSON.stringify(`https://${plan.dns.domain}`)));
    }
  } else {
    const ordered = isOrderedCreated(created);
    const ipv4Expr = ordered ? "module.server.ipv4" : "var.server_ipv4";
    const ipv6Expr = ordered ? "module.server.ipv6" : "var.server_ipv6";
    lines.push(
      ...output("server_ipv4", ipv4Expr),
      ...output("server_ipv6", ipv6Expr),
      ...output("url", usesCloudflare(plan) ? "module.dns.url" : `"http://\${${ipv4Expr}}"`),
      "# Same shape as on OpsCrew-created servers, keyed by provider; an own server has no id.",
      'output "servers" {',
      "  value = {",
      "    own = {",
      `      ipv4 = ${ipv4Expr}`,
      `      ipv6 = ${ipv6Expr}`,
      "    }",
      "  }",
      "}",
      "",
    );
  }
  lines.push(...createdOutputs(created));
  lines.push(...extraServersOutput(extras));
  lines.push(...(storage?.outputs ?? []));
  lines.push(...(previewsCertificatePack(plan)?.outputs ?? []));
  lines.push(...adminPageUrlsOutput(plan));
  if (pieces) lines.push(...pieces.outputs);
  return lines.join("\n");
}

/**
 * The root module of a server the user owns: no resources for that server. Public mode points the
 * DNS module at the `server_ipv4`/`server_ipv6` variables, which the CLI supplies as `TF_VAR_*`
 * and which never appear in `terraform.tfvars.json` (FR-902). Tunnel mode serves the app, SSH (and
 * Portainer when opted in) through a Cloudflare Tunnel behind Access instead of DNS records to an
 * address. A server at home (`homeMode`) has no address variables: with DNS on Cloudflare
 * the DNS module keeps only `www.` and the CAA records, since the address updater on the server
 * keeps the A and AAAA records, and the root outputs `address_updater = true`; with the DNS
 * elsewhere the root holds nothing. The plan's extra cloud servers are `module "server_<name>"`
 * each, with the `extra_servers` output.
 *
 * With `target.created` (ADR 0029 D15) the root also creates the app's server: the creator's
 * provider block and `module "server"`, with `server_type` and `image` from `target.created` (the
 * provider's default image without one), the shared variables, and the created server's address,
 * gateway and admin key as variables OpsCrew passes only as `TF_VAR_*` (074 design 5). It outputs
 * the server's id (`server_id`), its address (`created_ipv4`), the admin login the creator's
 * module gave it (`created_admin_user`) and, when the creator's connector applies its firewall,
 * `wanted_firewalls`. Every access mode renders as without it: the public DNS
 * records still point at `server_ipv4`.
 */
export function ownRoot(plan: DeployPlan, ctx: RenderContext): RootFiles {
  // Own Docker Swarm with Cloudflare Access: manage only the optional Cloudflare Access module
  // (external DNS records and tunnels stay user-managed per ADR 0045, FR-11313).
  if (
    isOwnSwarmPlan(plan) &&
    usesCloudflare(plan) &&
    plan.security.cloudflareAccess !== undefined
  ) {
    const access = standaloneAppAccessPieces(plan, ctx);
    const lines = [
      rootHeader(plan),
      "",
      ...CLOUDFLARE_PROVIDER_BLOCK,
      "# Optional Cloudflare Access root for your own Docker Swarm (FR-11313).",
      "# External DNS records and Swarm node firewalls stay user-managed (ADR 0045).",
      "",
      ...access.main,
    ];
    return {
      versions: versionsTf(plan, [CLOUDFLARE_PROVIDER]),
      main: lines.join("\n"),
      variables: variablesTf(plan, [
        APP_NAME_VARIABLE,
        ...zoneVariables("domain"),
        ...access.variables,
      ]),
      outputs: [rootHeader(plan), "", ...output("url", '"https://${var.domain}"')].join("\n"),
      tfvars: {
        app_name: plan.app.name,
        ...zoneTfvars(plan, ctx, "domain"),
        ...access.tfvars,
      },
      modules: [...access.modules],
    };
  }
  const pieces = tunnelPieces(plan, ctx);
  const zone = zoneUse(plan);
  const created = createdServerCall(plan);
  const extras = extraServerCalls(plan);
  const storage = storageServerRoot(plan, extras);
  const providers = [
    ...new Set([
      ...(created === undefined ? [] : [created.provider]),
      ...extras.map((extra) => extra.provider),
    ]),
  ];
  const publicPorts = serverPublicPortsOf(plan);
  const checkKey = ctx.checkKeyLine !== undefined;
  return {
    versions: versionsTf(plan, [
      ...providers
        .filter((provider) => !provider.terraform.builtinOnly)
        .map((provider) => provider.terraform.provider),
      ...(zone !== undefined ? [CLOUDFLARE_PROVIDER] : []),
    ]),
    main: mainTf(plan, pieces, created, extras, providers, checkKey, zone, storage),
    variables: variablesTf(plan, variables(plan, pieces, created, extras, checkKey, zone, storage)),
    outputs: outputsTf(plan, pieces, created, extras, storage),
    tfvars: {
      app_name: plan.app.name,
      ...(created === undefined ? {} : createdServerTfvars(created)),
      ...Object.assign({}, ...extras.map((extra) => serverTfvars(extra.prefix, extra.target))),
      ...storage?.tfvars,
      ...(extras.length > 0 || created !== undefined
        ? keyTfvars(plan, ctx, extras.length > 0)
        : {}),
      ...(created === undefined
        ? {}
        : {
            http_allowed_cidrs: httpAllowedCidrs(plan, ctx),
            ...(publicPorts.length > 0
              ? { public_ports: publicPorts.map(({ port, protocol }) => ({ port, protocol })) }
              : {}),
          }),
      ...(zone !== undefined ? zoneTfvars(plan, ctx, zone) : {}),
      ...(pieces?.tfvars ?? {}),
    },
    modules: [
      ...providers.map((provider) => provider.terraform.module.name),
      ...(zone === "records" || zone === "previews" || zone === "zone" ? ["cloudflare-dns"] : []),
      ...(storage?.modules ?? []),
      ...(pieces?.modules ?? []),
    ],
  };
}
