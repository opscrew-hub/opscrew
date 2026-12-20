import type {
  CloudProviderDefinition,
  ModuleCall,
  PlannedFirewallRule,
  PlannedResourceJson,
  ProviderSecOps,
} from "@opscrew/contracts";
import { isRecord } from "@opscrew/core";
import declaration from "../declaration.json";
import { NETCUP_CCP_URL, NETCUP_CREDENTIALS_HINT, NETCUP_ENV, NETCUP_SCP_URL } from "./client";
import { netcupConnector } from "./connector";
import { MODULE_FILES } from "./generated/module";

const ENV_VARS = [NETCUP_ENV.refreshToken];
const SCP_NAME = "netcup's Server Control Panel (SCP)";
const CCP_NAME = "netcup's Customer Control Panel (CCP)";

const COMMON_ARGUMENTS = {
  sshKey: ["ssh_public_key", "var.deploy_ssh_public_key"],
  sshCidrs: ["ssh_allowed_cidrs", "var.ssh_allowed_cidrs"],
  // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
  appTag: ["app_tag", '"opscrew-app:${var.app_name}"'],
} as const;

/** The server's name: the app's, or `<app>-<name>` for an extra server. */
function nameArgument({ extra }: ModuleCall): readonly [string, string] {
  return ["name", extra === undefined ? "var.app_name" : `"\${var.app_name}-${extra}"`];
}

/** The web's CIDRs, only on the server that serves the web (not on an extra server). */
function httpArguments({ extra }: ModuleCall): (readonly [string, string])[] {
  return extra === undefined ? [["http_allowed_cidrs", "var.http_allowed_cidrs"]] : [];
}

/** The adopted server recorded in the module (ADR 0029, D14). */
const SERVER = "terraform_data.server";

/** The hypervisor firewall the module describes for the connector to apply (ADR 0029, D8). */
const FIREWALL = "terraform_data.firewall";

/** Resource address without `count`/`for_each` keys: `module.a[0].x.y["k"]` becomes `module.a.x.y`. */
function configAddress(address: string): string {
  return address.replace(/\[[^\]]*\]/g, "");
}

/** Module prefix of a resource address (e.g. `"module.server."`), or `""` at root. */
function modulePrefix(address: string): string {
  return /^(module\.[^.]+\.)/.exec(address)?.[1] ?? "";
}

/** A list attribute's strings, or none. */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** The wanted firewall in a `terraform_data.firewall`'s `input`, as far as the plan knows it. */
function wantedFirewall(resource: PlannedResourceJson): Record<string, unknown> {
  return isRecord(resource.values.input) ? resource.values.input : {};
}

/**
 * The wanted firewall's rules, in the Hetzner rule shape: one rule per port (none means every
 * port), its IPv4 and IPv6 sources together. Sentinel loopbacks (`127.0.0.1/32`, `::1/128`) are
 * stripped by the netcup firewall mapper and represent no open public source.
 */
function netcupInboundRules(resource: PlannedResourceJson): PlannedFirewallRule[] {
  const rules = wantedFirewall(resource).rules;
  return (Array.isArray(rules) ? rules : []).filter(isRecord).flatMap((rule) => {
    const ipv4 = strings(rule.ipv4);
    const ipv6 = strings(rule.ipv6);
    const sources = [
      ...(ipv4.length === 0 ? ["0.0.0.0/0"] : ipv4),
      ...(ipv6.length === 0 ? ["::/0"] : ipv6),
    ];
    const protocol = typeof rule.protocol === "string" ? rule.protocol : "";
    const ports = strings(rule.ports);
    return (ports.length === 0 ? [""] : ports).map((port) => ({
      direction: "in",
      protocol,
      port,
      source_ips: sources,
    }));
  });
}

/** SecOps checks of a plan's adopted netcup servers and the firewalls the connector applies. */
const SECOPS: ProviderSecOps = {
  noun: "server",
  sshKeyAttribute: "input.ssh_keys",
  rules: netcupInboundRules,
  attached: (server, firewalls) => {
    const serverInput = isRecord(server.values.input) ? server.values.input : {};
    const serverId =
      typeof serverInput.server_id === "string" && serverInput.server_id !== ""
        ? serverInput.server_id
        : typeof server.values.id === "string"
          ? server.values.id
          : "";
    const serverPrefix = modulePrefix(configAddress(server.address));
    return firewalls.some((firewall) => {
      const ids = strings(wantedFirewall(firewall).server_ids);
      if (serverId !== "" && ids.includes(serverId)) return true;
      return modulePrefix(configAddress(firewall.address)) === serverPrefix;
    });
  },
  attachedText: "The server is attached to a netcup hypervisor firewall.",
  unattachedText:
    "No netcup hypervisor firewall lists this server, so every port is reachable from the internet. Attach the OpsCrew firewall.",
  keylessText:
    "The server has no SSH key recorded in the plan; netcup adoption requires the OpsCrew deploy key.",
  backupsText: "OpsCrew snapshots cover the app's data on netcup.",
};

/** netcup, as OpsCrew adopts and manages G12.5 VPS and Root Servers there (ADR 0029, D14). */
type BuiltInProviderDefinition = CloudProviderDefinition & {
  texts: CloudProviderDefinition["texts"] & {
    init: CloudProviderDefinition["texts"]["init"] & { tokenSteps: string };
  };
};

export const definition: BuiltInProviderDefinition = {
  contractVersion: 1,
  id: declaration.id,
  displayName: "netcup",
  name: "netcup",
  serverNoun: "server",
  sizeNoun: "plan",
  consoleUrl: NETCUP_SCP_URL,
  accountUrl: NETCUP_CCP_URL,
  signupUrl: "https://www.netcup.com/en/server/vps",
  pricingUrl: "https://www.netcup.com/en/server/vps",
  credentials: {
    envVars: ENV_VARS,
    labels: {
      [NETCUP_ENV.refreshToken]: "netcup SCP OIDC offline refresh token",
    },
    mode: "any",
    createUrl: NETCUP_SCP_URL,
    tokenRules: [],
    envPrefixes: declaration.credentials.envPrefixes,
    apiPattern: /servercontrolpanel\.de|customercontrolpanel\.de|netcup/i,
  },
  connector: (deps) => netcupConnector(deps),
  regions: {
    locations: {
      "eu-central": ["NUE", "VIE", "AMS", "EU"],
      "eu-north": ["AMS", "NUE", "EU"],
      "us-east": ["MNZ"],
      "us-west": ["MNZ"],
      "ap-southeast": ["SIN"],
    },
    locationNames: {
      NUE: "Nuremberg, Germany",
      VIE: "Vienna, Austria",
      AMS: "Amsterdam, Netherlands",
      MNZ: "Manassas, US East",
      SIN: "Singapore",
      EU: "European Union (netcup choice)",
    },
    notes: {
      "eu-north":
        "netcup has no location in the Nordics, so OpsCrew uses Amsterdam or Nuremberg, the nearest ones.",
      "us-west":
        "netcup's US location is Manassas (Virginia, US East), so OpsCrew uses it for US West.",
    },
    coordinates: {
      NUE: [49.4521, 11.0767],
      VIE: [48.2082, 16.3738],
      AMS: [52.3676, 4.9041],
      MNZ: [38.7509, -77.4753],
      SIN: [1.3521, 103.8198],
      EU: [49.4521, 11.0767],
    },
  },
  offering: {
    currency: "EUR",
    // Monthly contracts (1M flexible with €4.20 net setup fee; 12M/24M have €0 setup fee).
    billing: { model: "monthly", setupFee: true },
    defaultImage: declaration.defaultImage,
    backupPercent: 0,
    providerBackups: false,
    backupsOutliveServer: false,
    snapshots: { kind: "included" },
    serverSnapshotsOutliveServer: false,
    deleteProtection: false,
    resize: false,
    offAfterRefusedResize: false,
    removal: { kind: "cancel-at-term-end", minimumTermMonths: 1 },
    unavailable: /out of stock|sold out|not available|unavailable/i,
    serverLimit: /server limit|maximum number of servers|quota/i,
  },
  terraform: {
    // Built-in `terraform_data` only (ADR 0029, D14): iac-templates emits no required_providers or
    // provider block when `builtinOnly: true`.
    provider: { name: "netcup", source: "hashicorp/terraform", version: ">= 1.6.0" },
    serverResourceType: SERVER,
    firewallResourceType: FIREWALL,
    connectorFirewall: true,
    connectorBackups: false,
    connectorRemoval: true,
    connectorServerAdoption: true,
    builtinOnly: true,
    homeCacheFiles: [],
    mirroredAttributes: {},
    lifecycleIgnored: ["input"],
    module: { name: "netcup-server", files: MODULE_FILES },
    credentialsComment: `netcup uses built-in terraform_data resources; SCP REST API mutations use ${NETCUP_ENV.refreshToken} on your machine (never stored in files or state).`,
    deleteProtectionVariable: false,
    descriptions: {
      location: "netcup datacenter code (NUE, VIE, AMS, MNZ, SIN or EU).",
      serverType: "netcup G12.5 plan id (for example vps-500-g12.5 or rs-1000-g12.5).",
      backups:
        "netcup offers no automated provider backups; always false (OpsCrew snapshots cover the data).",
    },
    // The adopted server's id and addresses are the own root's variables, passed only as TF_VAR_*
    // from .opscrew/server.json once provision read them from SCP (ADR 0029, D14 and D15).
    moduleArguments: (call) => [
      nameArgument(call),
      ["location", `var.${call.prefix}location`],
      ["server_type", `var.${call.prefix}server_type`],
      ["image", `var.${call.prefix}image`],
      ["server_id", "var.adopted_server_id"],
      ["ipv4_address", "var.adopted_ipv4"],
      ["ipv6_address", "var.adopted_ipv6"],
      COMMON_ARGUMENTS.sshKey,
      COMMON_ARGUMENTS.sshCidrs,
      ...httpArguments(call),
      COMMON_ARGUMENTS.appTag,
    ],
    // netcup registers the deploy SSH key in SCP via the connector during adoption, so there is no
    // shared Terraform SSH-key resource.
    extraShared: { resources: [], sshKeyId: "var.deploy_ssh_public_key" },
  },
  texts: {
    rotate: { deleteToken: `${SCP_NAME} (${NETCUP_SCP_URL}, Keycloak OIDC sessions)` },
    interview: {
      label: "netcup",
      hint: "a VPS or Root Server you order in netcup's portal (Europe, US East, Singapore); OpsCrew adopts it by its SCP id and sets it up over SSH; monthly contracts, prices in EUR",
    },
    design: { summaryNoun: "netcup server", titleSuffix: " on netcup" },
    init: {
      fix: `${NETCUP_CREDENTIALS_HINT} SCP tokens reach every server on your netcup account, so keep them only where OpsCrew runs.`,
      tokenSteps: `Create an offline OIDC refresh token for netcup's Server Control Panel (${NETCUP_SCP_URL}, client id scp, scope openid offline_access) and copy the refresh token (and your numeric SCP user id if the token does not include it). SCP tokens have permission for every server on your netcup account, so keep them only where OpsCrew runs.`,
      scopeNote: "",
    },
    runbook: {
      serverLabel: (type, location) => `netcup ${type} in ${location}`,
      console: SCP_NAME,
      backupsOnDatabaseCell: "snapshots with `opscrew snapshot`",
      backupsOn:
        "netcup does not offer managed automated backups; OpsCrew's own snapshots (`opscrew snapshot`) cover the app's data and keep an encrypted copy off the server.",
      cloudFirewall: "the netcup hypervisor firewall (managed via SCP)",
      deletes: (app) =>
        `the netcup hypervisor firewall and OpsCrew ownership marker (\`opscrew-app:${app}\`), and powers the server off gracefully. Cancel the server contract in ${CCP_NAME} (${NETCUP_CCP_URL}) to stop billing`,
      connectNote: [
        "- **Portal-ordered server (ADR 0029 D14 and D15):** you ordered this server in netcup's Customer Control Panel (CCP); OpsCrew adopted it by its Server Control Panel (SCP) id and set it up over SSH as a server you own.",
      ],
      snapshotReason: "the app keeps data on the server",
      snapshotFirst: [
        "OpsCrew offers its own snapshot of the data first,",
        "  with its encrypted copy off the server. Cancelling the server in netcup's Customer Control Panel deletes all",
        "  netcup snapshots with it, so OpsCrew's off-server copy is the one that stays.",
      ],
      noSnapshot: [
        "- **Snapshot:** this app keeps no database on the server, so OpsCrew does not offer a snapshot before releasing",
        "  it. Cancelling the server in netcup's Customer Control Panel deletes its netcup snapshots with it.",
      ],
      deleteProtectionNote: [
        "- **No API cancellation:** netcup's SCP API cannot cancel server contracts. `opscrew destroy` detaches the",
        `  firewall, clears OpsCrew's nickname marker and powers the server off gracefully, then reminds you to cancel the contract in ${CCP_NAME}.`,
      ],
      whatRemains: (image, folder, workflowPath) => [
        "- **What remains:** the server contract in netcup's Customer Control Panel until you cancel it there (billing",
        "  continues until the contract term ends, and cancellation deletes netcup snapshots with the server), the",
        `  container images in GitHub Container Registry (\`${image}\`), and the files in this repository (\`${folder}/\` and \`${workflowPath}\`).`,
      ],
      hostKey: "the server's host key",
    },
    destroy: {
      console: CCP_NAME,
      snapshotRef: (id) => `netcup snapshot ${id}`,
      snapshotBilling: "included in the server plan (removed if you cancel the server in CCP)",
      snapshotBilled: "included in the server plan (deleted with the server when cancelled in CCP)",
      lookup: (app) => `tagged with nickname \`opscrew-app:${app}\` in SCP`,
      tokenHint: (command) =>
        `Set ${NETCUP_ENV.refreshToken} (optionally ${NETCUP_ENV.userId}) and run \`${command}\` again.`,
    },
    secops: SECOPS,
  },
  samples: {
    location: "NUE",
    serverType: "vps-500-g12.5",
    monthly: 7.29,
    pricesIncludeVat: false,
    server: { id: "1001", status: "running" },
    newServer: { id: "1002", ipv4: "198.51.100.42", ipv6: "2001:db8::42" },
    snapshotId: "1001:opscrew-2026-12-06",
  },
};
