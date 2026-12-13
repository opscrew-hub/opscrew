import type { CloudProviderDefinition, ModuleCall, ProviderSecOps } from "@opscrew/contracts";
import { listText } from "@opscrew/core";
import declaration from "../declaration.json";
import {
  OVHCLOUD_VPS_CONSOLE_URL,
  OVHCLOUD_VPS_CREDENTIALS_HINT,
  OVHCLOUD_VPS_ENDPOINT,
  OVHCLOUD_VPS_ENV,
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

/**
 * SecOps checks for OVHcloud VPS: `ovh_vps` has no cloud security group; OpsCrew's host plan
 * sets up the server's own firewall (nftables/UFW) over SSH right after creation (ADR 0029 D15).
 */
const SECOPS: ProviderSecOps = {
  noun: "VPS",
  firewallCheck: "server",
  sshKeyAttribute: "public_ssh_key",
  rules: () => [],
  attached: () => false,
  attachedText:
    "Cloud firewall: none; server firewall: on. OVHcloud VPS has no cloud security group; OpsCrew's host plan configures the server's own firewall right after creation.",
  unattachedText:
    "Cloud firewall: none; server firewall: off. Run `opscrew provision` to apply OpsCrew's host plan and configure the server's firewall.",
  keylessText:
    "The VPS has no SSH key (`public_ssh_key`) in the plan; OpsCrew requires an SSH key and suppresses default password emails.",
  backupsText:
    "OpsCrew turns on no OVHcloud VPS backup option: its own snapshots of the app's data cover them.",
};

/** OVHcloud VPS, ordered via `ovh_vps` and set up by OpsCrew's host plans (feature 080, design 6). */
export const definition: CloudProviderDefinition = {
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
      [OVHCLOUD_VPS_ENV.consumerKey]: "OVHcloud v1 API consumer key (order + /vps* routes)",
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
    firewallResourceType: "",
    connectorFirewall: false,
    connectorBackups: false,
    connectorRemoval: false,
    homeCacheFiles: [],
    mirroredAttributes: {},
    lifecycleIgnored: ["image_id", "public_ssh_key", "do_not_send_password"],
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
      hint: "month-by-month OVHcloud VPS ordered via the OVH API (from EUR 4.49/mo) and set up over SSH; termination requires email confirmation",
    },
    design: { summaryNoun: "OVHcloud VPS", titleSuffix: " on OVHcloud VPS" },
    init: {
      fix: OVHCLOUD_VPS_CREDENTIALS_HINT,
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
        `the OVHcloud VPS (\`opscrew-app:${app}\`) by requesting termination; OVHcloud emails a confirmation link to your account's admin contact, and billing stops only once confirmed`,
      connectNote: [
        "- **OVHcloud VPS (host-plan setup):** OpsCrew orders the VPS through `ovh_vps` with your admin SSH key and sets up Docker, the deploy login and firewall over SSH.",
      ],
      snapshotReason: "the app keeps data on the server",
      snapshotFirst: [
        "OpsCrew offers its own snapshot of the data first,",
        "  with its encrypted copy off the server. Confirming OVHcloud's termination email deletes the VPS and its local data.",
      ],
      noSnapshot: [
        "- **Snapshot:** this app keeps no database on the server, so OpsCrew does not offer a snapshot before requesting termination.",
      ],
      deleteProtectionNote: [
        "- **Email-confirmed termination:** `opscrew destroy` requests termination from OVHcloud, which sends a confirmation email to your account's admin contact. Billing stops only once you confirm that email; `opscrew status` reports when a VPS is still awaiting confirmation.",
      ],
      whatRemains: (image, folder, workflowPath) => [
        "- **What remains:** the OVHcloud VPS until your account's admin contact confirms the termination email (billing stops only once confirmed), the",
        `  container images in GitHub Container Registry (\`${image}\`), and the files in this repository (\`${folder}/\` and \`${workflowPath}\`).`,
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
        `Set ${listText(ENV_VARS)} (with /me, /me/payment/method, /order/cart* and /vps* access rules) and run \`${command}\` again.`,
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
