import type {
  CloudProviderDefinition,
  ModuleCall,
  PlannedFirewallRule,
  PlannedResourceJson,
  ProviderSecOps,
} from "@opscrew/contracts";
import { isRecord, listText } from "@opscrew/core";
import declaration from "../declaration.json";
import {
  OVHCLOUD_VPS_ACCESS_RULES_URL,
  OVHCLOUD_VPS_CONSOLE_URL,
  OVHCLOUD_VPS_CREDENTIALS_HINT,
  OVHCLOUD_VPS_ENDPOINT,
  OVHCLOUD_VPS_ENV,
  OVHCLOUD_VPS_REQUIRED_ROUTES_SUMMARY,
  OVHCLOUD_VPS_TOKEN_URL,
} from "./client";
import { ovhcloudVpsConnector } from "./connector";
import { MODULE_FILES } from "./generated/module";
import { STATIC_PRICING_PAGE } from "./static-prices";

const ENV_VARS = [
  OVHCLOUD_VPS_ENV.endpoint,
  OVHCLOUD_VPS_ENV.applicationKey,
  OVHCLOUD_VPS_ENV.applicationSecret,
  OVHCLOUD_VPS_ENV.consumerKey,
];

const CONSOLE = "OVHcloud's Control Panel";

/** The server's name: the app's, or `<app>-<name>` for an extra server. */
function nameArgument({ extra }: ModuleCall): readonly [string, string] {
  return ["name", extra === undefined ? "var.app_name" : `"\${var.app_name}-${extra}"`];
}

/** The web's CIDRs, only on the VPS that serves the web (not on an extra server). */
function httpArguments({ extra }: ModuleCall): (readonly [string, string])[] {
  return extra === undefined ? [["http_allowed_cidrs", "var.http_allowed_cidrs"]] : [];
}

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

/** The planned host-plan firewall rules recorded in `terraform_data.firewall`'s `input`. */
function wantedFirewall(resource: PlannedResourceJson): Record<string, unknown> {
  return isRecord(resource.values.input) ? resource.values.input : {};
}

/**
 * The planned host-plan firewall's rules, in the Hetzner rule shape: one rule per port (none means
 * every port), its IPv4 and IPv6 sources together. A loopback sentinel (`127.0.0.1/32`, `::1/128`)
 * stands for a family with no network and opens nothing.
 */
function inboundRules(resource: PlannedResourceJson): PlannedFirewallRule[] {
  const rules = wantedFirewall(resource).rules;
  return (Array.isArray(rules) ? rules : []).filter(isRecord).flatMap((rule) => {
    const sources = [...strings(rule.ipv4), ...strings(rule.ipv6)];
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

/**
 * SecOps checks for OVHcloud VPS: `ovh_vps` has no cloud security group, so the module records
 * OpsCrew's host-plan UFW/nftables rules in `terraform_data.firewall` (matching Proxmox VE).
 */
const SECOPS: ProviderSecOps = {
  noun: "VPS",
  sshKeyAttribute: "public_ssh_key",
  keylessOrderAttribute: "do_not_send_password",
  rules: inboundRules,
  attached: (server, firewalls) => {
    const serviceName =
      typeof server.values.service_name === "string" ? server.values.service_name : "";
    const prefix = modulePrefix(configAddress(server.address));
    return firewalls.some(
      (firewall) =>
        (serviceName !== "" &&
          strings(wantedFirewall(firewall).server_ids).includes(serviceName)) ||
        modulePrefix(configAddress(firewall.address)) === prefix,
    );
  },
  attachedText:
    "The VPS has OpsCrew's host-plan firewall recorded in the plan (`terraform_data.firewall`), applied on the VPS over SSH right after creation.",
  unattachedText:
    "No firewall resource is recorded for this VPS in the plan. Add OpsCrew's `terraform_data.firewall` resource to the module.",
  keylessText:
    "The VPS has no SSH key (`public_ssh_key`) in the plan; OpsCrew requires an SSH key and suppresses default password emails.",
  backupsText:
    "OpsCrew turns on no OVHcloud VPS backup option: its own snapshots of the app's data cover them.",
};

/** OVHcloud VPS, ordered via `ovh_vps` and set up by OpsCrew's host plans (feature 080, design 6). */
type BuiltInProviderDefinition = CloudProviderDefinition & {
  texts: CloudProviderDefinition["texts"] & {
    init: CloudProviderDefinition["texts"]["init"] & { tokenSteps: string };
  };
};

export const definition: BuiltInProviderDefinition = {
  contractVersion: 1,
  id: declaration.id,
  displayName: "OVHcloud VPS",
  name: "OVHcloud VPS",
  serverNoun: "VPS",
  sizeNoun: "model",
  consoleUrl: OVHCLOUD_VPS_CONSOLE_URL,
  accountUrl: OVHCLOUD_VPS_CONSOLE_URL,
  signupUrl: "https://manager.eu.ovhcloud.com/account-creation/",
  pricingUrl: STATIC_PRICING_PAGE,
  credentials: {
    envVars: ENV_VARS,
    labels: {
      [OVHCLOUD_VPS_ENV.endpoint]: `OVHcloud API zone (${OVHCLOUD_VPS_ENDPOINT})`,
      [OVHCLOUD_VPS_ENV.applicationKey]: "OVHcloud v1 API application key",
      [OVHCLOUD_VPS_ENV.applicationSecret]: "OVHcloud v1 API application secret",
      [OVHCLOUD_VPS_ENV.consumerKey]:
        "OVHcloud v1 API consumer key (order, email-history, and /vps/* routes)",
    },
    mode: "all",
    createUrl: OVHCLOUD_VPS_TOKEN_URL,
    tokenRules: [],
    envPrefixes: declaration.credentials.envPrefixes,
    apiPattern: /eu\.api\.ovh\.com|ovh_vps/i,
  },
  connector: (deps) => ovhcloudVpsConnector(deps),
  regions: {
    locations: {
      "eu-central": ["DE", "SBG", "GRA", "EU-WEST-RBX", "EU-SOUTH-MIL", "UK", "WAW"],
      "eu-north": ["WAW", "DE"],
      "us-east": ["BHS"],
      "us-west": ["BHS"],
      "ap-southeast": ["SGP", "SYD", "YNM"],
    },
    locationNames: {
      DE: "Limburg, near Frankfurt",
      SBG: "Strasbourg",
      GRA: "Gravelines",
      "EU-WEST-RBX": "Roubaix",
      "EU-SOUTH-MIL": "Milan",
      UK: "Erith, near London",
      WAW: "Warsaw",
      BHS: "Beauharnois, near Montreal",
      SGP: "Singapore",
      SYD: "Sydney",
      YNM: "Mumbai",
    },
    notes: {
      "eu-north":
        "OVHcloud VPS has no datacenter in the Nordics (outside Local Zones), so OpsCrew uses Warsaw or Limburg.",
      "us-east":
        "OVHcloud US is a separate account, so OVHcloud Europe VPS orders in North America use Beauharnois, near Montreal.",
      "us-west":
        "OVHcloud US is a separate account, so OVHcloud Europe VPS orders in North America use Beauharnois, near Montreal.",
    },
    coordinates: {
      DE: [50.4, 8.0],
      SBG: [48.6, 7.8],
      GRA: [51.0, 2.1],
      "EU-WEST-RBX": [50.7, 3.2],
      "EU-SOUTH-MIL": [45.5, 9.2],
      UK: [51.5, 0.2],
      WAW: [52.2, 21.0],
      BHS: [45.3, -73.9],
      SGP: [1.35, 103.8],
      SYD: [-33.9, 151.2],
      YNM: [19.1, 72.9],
    },
  },
  offering: {
    currency: "EUR",
    billing: { model: "monthly", setupFee: false },
    defaultImage: declaration.defaultImage,
    backupPercent: 0,
    providerBackups: false,
    backupsOutliveServer: false,
    snapshots: { kind: "included" },
    serverSnapshotsOutliveServer: false,
    deleteProtection: false,
    resize: false,
    offAfterRefusedResize: false,
    removal: { kind: "confirm-by-email" },
    unavailable: /out[ _]of[ _]stock|sold out|not available|unavailable/i,
    serverLimit: /quota|limit reached|maximum number/i,
  },
  terraform: {
    provider: { name: "ovh", source: "ovh/ovh", version: "~> 2.25.0" },
    serverResourceType: "ovh_vps",
    firewallResourceType: "terraform_data.firewall",
    connectorFirewall: false,
    connectorBackups: false,
    connectorRemoval: false,
    homeCacheFiles: [],
    mirroredAttributes: {},
    lifecycleIgnored: ["do_not_send_password"],
    module: { name: "ovhcloudvps-server", files: MODULE_FILES },
    credentialsComment: `Credentials from the ${listText(ENV_VARS)} environment variables (never stored in files or state).`,
    deleteProtectionVariable: false,
    descriptions: {
      location: "OVHcloud VPS datacenter code (DE, GRA, SBG, WAW, BHS, SGP, SYD, etc.).",
      serverType: "OVHcloud VPS 2027 plan code (for example vps-2027-model1).",
      backups:
        "OVHcloud VPS backup options are not turned on by OpsCrew; always false (OpsCrew snapshots cover the data).",
    },
    moduleArguments: (call) => [
      nameArgument(call),
      ["location", `var.${call.prefix}location`],
      ["server_type", `var.${call.prefix}server_type`],
      ["image", `var.${call.prefix}image`],
      ["image_id", "var.created_image_id"],
      ["admin_ssh_public_key", "var.admin_ssh_public_key"],
      ["ssh_allowed_cidrs", "var.ssh_allowed_cidrs"],
      ...httpArguments(call),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
      ["app_tag", '"opscrew-app:${var.app_name}"'],
    ],
    extraShared: { resources: [], sshKeyId: "var.deploy_ssh_public_key" },
  },
  texts: {
    rotate: {
      deleteToken: `${CONSOLE} (API keys / ${OVHCLOUD_VPS_TOKEN_URL})`,
    },
    interview: {
      label: "OVHcloud VPS",
      hint: "month-by-month OVHcloud VPS ordered via the OVH API (from EUR 4.49/mo) and set up over SSH",
    },
    design: { summaryNoun: "OVHcloud VPS", titleSuffix: " on OVHcloud VPS" },
    init: {
      fix: OVHCLOUD_VPS_CREDENTIALS_HINT,
      tokenSteps: `Create an OVHcloud API application and consumer key at ${OVHCLOUD_VPS_TOKEN_URL} with permission for ${OVHCLOUD_VPS_REQUIRED_ROUTES_SUMMARY} (see ${OVHCLOUD_VPS_ACCESS_RULES_URL}). Copy the region endpoint (such as ${OVHCLOUD_VPS_ENDPOINT}), application key, application secret and consumer key.`,
      scopeNote: "",
    },
    runbook: {
      serverLabel: (type, location) => `OVHcloud VPS ${type} in ${location}`,
      console: CONSOLE,
      backupsOnDatabaseCell: "snapshots with `opscrew snapshot`",
      backupsOn:
        "OVHcloud VPS backup options are not enabled; OpsCrew's own snapshots (`opscrew snapshot`) cover the app's data and keep an encrypted copy off the server.",
      cloudFirewall: "the server's own firewall (managed by OpsCrew's host plan)",
      deletes: (app) =>
        `the OVHcloud VPS (\`opscrew-app:${app}\`): Terraform requests termination and confirms it from the account's emails (which can take up to 30 minutes)`,
      connectNote: [
        "- **OVHcloud VPS (host-plan setup):** OpsCrew orders the VPS in two hash-approved plans (order with Ubuntu 24.04 and password emails suppressed, then rebuild with your admin SSH key) and sets up Docker, the deploy login and firewall over SSH.",
      ],
      snapshotReason: "the app keeps data on the server",
      snapshotFirst: [
        "OpsCrew offers its own snapshot of the data first,",
        "  with its encrypted copy off the server. Terminating the VPS deletes the VPS and its local data.",
      ],
      noSnapshot: [
        "- **Snapshot:** this app keeps no database on the server, so OpsCrew does not offer a snapshot before terminating it.",
      ],
      deleteProtectionNote: [
        "- **Email-confirmed termination:** `opscrew destroy` requests termination from OVHcloud and Terraform confirms it from the account's emails, which can take up to 30 minutes. If destroy stops after the request, `opscrew status` reports that the VPS is awaiting the email's confirmation until it is gone.",
      ],
      whatRemains: (image, folder, workflowPath) => [
        `- **What remains:** the container images in GitHub Container Registry (\`${image}\`), and the files in this repository (\`${folder}/\` and \`${workflowPath}\`). If termination stopped before confirmation completed, the OVHcloud VPS stays until confirmed.`,
      ],
      hostKey: "the VPS's host key",
    },
    destroy: {
      console: CONSOLE,
      snapshotRef: (id) => `OVHcloud VPS snapshot ${id}`,
      snapshotBilling: "not managed by OpsCrew (use OpsCrew data snapshots)",
      snapshotBilled: "not managed by OpsCrew",
      lookup: (app) => `named \`opscrew-app:${app}\` in ${CONSOLE}`,
      tokenHint: (command) =>
        `Set ${listText(ENV_VARS)} (with ${OVHCLOUD_VPS_REQUIRED_ROUTES_SUMMARY}) and run \`${command}\` again.`,
    },
    secops: SECOPS,
  },
  samples: {
    location: "DE",
    serverType: "vps-2027-model1",
    monthly: 4.49,
    pricesIncludeVat: false,
    server: { id: "vps-00000001.vps.ovh.net", status: "running" },
    newServer: { id: "vps-00000002.vps.ovh.net", ipv4: "198.51.100.77", ipv6: "2001:db8::77" },
    snapshotId: "vps-00000001-snap",
  },
};
