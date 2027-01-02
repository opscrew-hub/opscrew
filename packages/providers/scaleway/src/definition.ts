import type {
  BuiltInCloudProviderDefinition,
  ModuleCall,
  PlannedFirewallRule,
  PlannedResourceJson,
} from "@opscrew/contracts";
import { isRecord, listText } from "@opscrew/core";
import declaration from "../declaration.json";
import { SCALEWAY_CREDENTIALS_HINT, SCALEWAY_ENV, SCALEWAY_KEYS_URL } from "./client";
import { SCALEWAY_CREDENTIALS, scalewayConnector } from "./connector";
import { LOAD_BALANCER_MODULE_FILES } from "./generated/load-balancer-module";
import { MODULE_FILES } from "./generated/module";
import { PRIVATE_NETWORK_MODULE_FILES } from "./generated/private-network-module";
import { VOLUME_MODULE_FILES } from "./generated/volume-module";
import { scalewayServerPool } from "./pool";
import {
  SNAPSHOT_PER_GB_HOUR,
  SNAPSHOT_PER_GB_MONTH,
  STATIC_LB_PRICES_AS_OF,
  STATIC_LB_PRICES_EUR,
  STATIC_LB_PRICING_SOURCE,
  STATIC_VOLUME_PER_GB_MONTH_EUR,
  STATIC_VOLUME_PRICES_AS_OF,
  STATIC_VOLUME_PRICING_SOURCE,
} from "./static-prices";

const ENV_VARS = Object.values(SCALEWAY_ENV);
const CONSOLE = "Scaleway Console";
const CONSOLE_URL = "https://console.scaleway.com/";
const SIGNUP_URL = "https://console.scaleway.com/register";
const PRICING_URL = "https://www.scaleway.com/en/pricing/virtual-instances/";

// biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
const TAGS = '["managed-by:opscrew", "opscrew-app:${var.app_name}"]';

/** The load balancer's own address in the private network, below the servers'. */
const LB_PRIVATE_IP = "10.126.1.5";
const LB_RANGE = "10.126.1.0/24";

const COMMON_ARGUMENTS = {
  sshKey: ["ssh_public_key", "var.deploy_ssh_public_key"],
  sshCidrs: ["ssh_allowed_cidrs", "var.ssh_allowed_cidrs"],
  // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
  appTag: ["app_tag", '"opscrew-app:${var.app_name}"'],
} as const;

/** A list of strings the way `tofu fmt` writes it. */
function hclList(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

function nameArgument({ extra }: ModuleCall): readonly [string, string] {
  return ["name", extra === undefined ? "var.app_name" : `"\${var.app_name}-${extra}"`];
}

function httpArguments({ extra }: ModuleCall): (readonly [string, string])[] {
  return extra === undefined ? [["http_allowed_cidrs", "var.http_allowed_cidrs"]] : [];
}

function isSet(resource: PlannedResourceJson, attribute: string): boolean {
  const value = resource.values[attribute];
  if (Array.isArray(value)) return value.length > 0 || resource.unknown[attribute] !== undefined;
  if (value !== undefined && value !== null && value !== "") return true;
  const unknown = resource.unknown[attribute];
  return unknown === true || (Array.isArray(unknown) && unknown.length > 0);
}

/** Extracts SecOps {@link PlannedFirewallRule}s from a planned `scaleway_instance_security_group`. */
function scalewaySecurityGroupRules(resource: PlannedResourceJson): PlannedFirewallRule[] {
  const inbound = resource.values.inbound_rule;
  if (!Array.isArray(inbound)) return [];
  const out: PlannedFirewallRule[] = [];
  for (const entry of inbound) {
    if (!isRecord(entry)) continue;
    if (String(entry.action ?? "accept").toLowerCase() !== "accept") continue;
    const protocol = String(entry.protocol ?? "").toLowerCase();
    const port =
      entry.port !== undefined && entry.port !== null && entry.port !== ""
        ? String(entry.port)
        : typeof entry.port_range === "string"
          ? entry.port_range
          : "";
    const ipRange =
      typeof entry.ip_range === "string" && entry.ip_range.trim().length > 0
        ? entry.ip_range.trim()
        : typeof entry.ip === "string" && entry.ip.trim().length > 0
          ? entry.ip.trim()
          : "";
    const source_ips = ipRange.length > 0 ? [ipRange] : ["0.0.0.0/0", "::/0"];
    out.push({
      direction: "in",
      protocol,
      port,
      source_ips,
    });
  }
  return out;
}

/** True when `scaleway_instance_server` attaches a `security_group_id`. */
function scalewaySecurityGroupAttached(server: PlannedResourceJson): boolean {
  return isSet(server, "security_group_id");
}

/** Scaleway as a cloud server provider (ADR 0029). */
export const definition: BuiltInCloudProviderDefinition = {
  contractVersion: 1,
  id: declaration.id,
  displayName: "Scaleway",
  name: "Scaleway",
  serverNoun: "Instance",
  sizeNoun: "type",
  consoleUrl: CONSOLE_URL,
  accountUrl: CONSOLE_URL,
  signupUrl: SIGNUP_URL,
  pricingUrl: PRICING_URL,
  credentials: {
    envVars: SCALEWAY_CREDENTIALS.envVars,
    labels: {
      [SCALEWAY_ENV.accessKey]: "Scaleway API access key",
      [SCALEWAY_ENV.secretKey]: "Scaleway API secret key",
      [SCALEWAY_ENV.projectId]: "Scaleway Project ID",
    },
    mode: "all",
    createUrl: SCALEWAY_KEYS_URL,
    // Scaleway secret keys are UUIDs with no distinctive prefix; scrubbed via envPrefixes + redactor.
    tokenRules: [],
    envPrefixes: declaration.credentials.envPrefixes,
    apiPattern: /api\.scaleway\.com|scaleway_/i,
  },
  connector: (deps) => scalewayConnector(deps),
  serverPool: scalewayServerPool,
  regions: {
    locations: {
      "eu-central": ["fr-par-1", "fr-par-2", "nl-ams-1", "nl-ams-2", "pl-waw-1", "pl-waw-2"],
      "eu-north": ["nl-ams-1", "nl-ams-2", "pl-waw-1", "pl-waw-2"],
      "us-east": ["fr-par-1", "fr-par-2", "nl-ams-1", "nl-ams-2"],
      "us-west": ["fr-par-1", "fr-par-2", "nl-ams-1", "nl-ams-2"],
      "ap-southeast": ["fr-par-1", "fr-par-2", "nl-ams-1", "nl-ams-2"],
    },
    locationNames: {
      "fr-par-1": "Paris (fr-par-1)",
      "fr-par-2": "Paris (fr-par-2)",
      "nl-ams-1": "Amsterdam (nl-ams-1)",
      "nl-ams-2": "Amsterdam (nl-ams-2)",
      "pl-waw-1": "Warsaw (pl-waw-1)",
      "pl-waw-2": "Warsaw (pl-waw-2)",
    },
    notes: {
      "eu-north":
        "Scaleway operates European zones; OpsCrew places eu-north in Amsterdam or Warsaw.",
      "us-east":
        "Scaleway operates European zones only; OpsCrew places us-east in Paris or Amsterdam.",
      "us-west":
        "Scaleway operates European zones only; OpsCrew places us-west in Paris or Amsterdam.",
      "ap-southeast":
        "Scaleway operates European zones only; OpsCrew places ap-southeast in Paris or Amsterdam.",
    },
    coordinates: {
      "fr-par-1": [48.8566, 2.3522],
      "fr-par-2": [48.8566, 2.3522],
      "nl-ams-1": [52.3676, 4.9041],
      "nl-ams-2": [52.3676, 4.9041],
      "pl-waw-1": [52.2297, 21.0122],
      "pl-waw-2": [52.2297, 21.0122],
    },
  },
  offering: {
    currency: "EUR",
    billing: { model: "hourly", counts: "started-hour", setupFee: false },
    defaultImage: declaration.defaultImage,
    backupPercent: 0,
    providerBackups: false,
    backupsOutliveServer: false,
    snapshots: {
      kind: "per-gb",
      perGbMonth: SNAPSHOT_PER_GB_MONTH.amount,
      perGbHour: SNAPSHOT_PER_GB_HOUR.amount,
    },
    serverSnapshotsOutliveServer: true,
    deleteProtection: false,
    // In-place commercial type migrations on Scaleway can require stops or replacement depending on
    // volume constraints; OpsCrew moves cleanly with `opscrew retarget` instead.
    resize: false,
    offAfterRefusedResize: false,
    removal: { kind: "delete" },
    unavailable: /shortage|out of stock|not available in|no available capacity/i,
    serverLimit: /quota|limit exceeded|maximum number of servers/i,
    loadBalancer: {
      pricesAsOf: STATIC_LB_PRICES_AS_OF,
      pricingSource: STATIC_LB_PRICING_SOURCE,
      monthly: STATIC_LB_PRICES_EUR,
    },
    volume: {
      perGbMonth: STATIC_VOLUME_PER_GB_MONTH_EUR,
      pricesAsOf: STATIC_VOLUME_PRICES_AS_OF,
      pricingSource: STATIC_VOLUME_PRICING_SOURCE,
      billing: "hourly",
    },
  },
  terraform: {
    provider: {
      name: "scaleway",
      source: "scaleway/scaleway",
      version: "~> 2.49.0",
    },
    serverResourceType: "scaleway_instance_server",
    firewallResourceType: "scaleway_instance_security_group",
    connectorFirewall: false,
    connectorBackups: false,
    connectorRemoval: false,
    homeCacheFiles: [],
    mirroredAttributes: {},
    lifecycleIgnored: ["image", "cloud_init"],
    module: { name: "scaleway-instance", files: MODULE_FILES },
    loadBalancerModule: {
      name: "scaleway-load-balancer",
      files: LOAD_BALANCER_MODULE_FILES,
      privateNetwork: {
        loadBalancerIp: LB_PRIVATE_IP,
        serverIp: (index) => `10.126.1.${10 + index}`,
      },
      network: {
        name: "scaleway-private-network",
        files: PRIVATE_NETWORK_MODULE_FILES,
        range: LB_RANGE,
        arguments: ({ servers, location }) => [
          ["app_name", "var.app_name"],
          ["location", location],
          ["range", JSON.stringify(LB_RANGE)],
          [
            "servers",
            `{ ${servers
              .map(
                ({ name, module, privateIp }) =>
                  `${JSON.stringify(name)} = { server_id = module.${module}.server_id, private_ip = ${JSON.stringify(privateIp)} }`,
              )
              .join(", ")} }`,
          ],
          ["tags", TAGS],
        ],
      },
      arguments: (call) => [
        ["app_name", "var.app_name"],
        ["location", "var.location"],
        ["load_balancer_type", JSON.stringify(call.size)],
        ["algorithm", JSON.stringify(call.policy === "least_conn" ? "leastconn" : "roundrobin")],
        ["private_network_id", "module.private_network.private_network_id"],
        ["load_balancer_private_ip", JSON.stringify(LB_PRIVATE_IP)],
        ["server_ips", hclList(Object.values(call.serverPrivateIps ?? {}))],
        ["domains", hclList(call.domains)],
        ["certificate_id", JSON.stringify(call.certificateId ?? null)],
        ["target_port", String(call.targetPort)],
        ["health_path", JSON.stringify(call.healthPath)],
        ["health_interval_seconds", String(call.healthIntervalSeconds)],
        [
          "allowed_cidrs",
          call.includeProbeCidrs === true
            ? "concat(var.http_allowed_cidrs, var.lb_probe_cidrs)"
            : "var.http_allowed_cidrs",
        ],
        ["tags", TAGS],
      ],
    },
    volumeModule: {
      name: "scaleway-volume",
      files: VOLUME_MODULE_FILES,
      arguments: (call) => [
        ["name", `"\${var.app_name}-${call.server}-volume"`],
        ["zone", `var.${call.prefix}location`],
        ["size_gb", `var.${call.prefix}volume_gb`],
        ["tags", TAGS],
      ],
    },
    credentialsComment: `Credentials from the ${listText(ENV_VARS)} environment variables (never stored in files or state).`,
    deleteProtectionVariable: false,
    descriptions: {
      location:
        "Scaleway availability zone (fr-par-1, fr-par-2, nl-ams-1, nl-ams-2, pl-waw-1 or pl-waw-2).",
      serverType: "Scaleway commercial instance type (e.g. DEV1-S, DEV1-M, GP1-XS).",
      backups:
        "Scaleway Instances have no automatic daily backup toggle; OpsCrew snapshots cover the app's data.",
    },
    moduleArguments: (call) => [
      nameArgument(call),
      ["location", `var.${call.prefix}location`],
      ["server_type", `var.${call.prefix}server_type`],
      ["image", `var.${call.prefix}image`],
      COMMON_ARGUMENTS.sshKey,
      COMMON_ARGUMENTS.sshCidrs,
      ...httpArguments(call),
      COMMON_ARGUMENTS.appTag,
      ...(call.volumeIds === undefined ? [] : ([["volume_ids", call.volumeIds]] as const)),
    ],
    // Scaleway receives the deploy public key directly through cloud-init (no IAM SSH key write
    // required), so extra servers share no key resource and take the key text via `ssh_key_id`.
    extraShared: { resources: [], sshKeyId: "var.deploy_ssh_public_key" },
  },
  texts: {
    rotate: { deleteToken: `${CONSOLE} (${SCALEWAY_KEYS_URL})` },
    interview: {
      label: "Scaleway",
      hint: "use your Scaleway account; European data centres in Paris, Amsterdam and Warsaw; billed hourly in EUR (local SSD storage and IPv4 billed separately)",
    },
    design: {
      summaryNoun: "Scaleway Instance",
      titleSuffix: " on Scaleway",
      livePricesVar: SCALEWAY_ENV.secretKey,
    },
    init: {
      fix: SCALEWAY_CREDENTIALS_HINT,
      tokenSteps: `Create a Scaleway API key with InstancesFullAccess and BlockStorageFullAccess permissions on your project at ${SCALEWAY_KEYS_URL}, then copy the access key, secret key and project id.`,
      scopeNote:
        " For a managed load balancer, give the key LoadBalancersFullAccess, VPCFullAccess, PrivateNetworksFullAccess and IPAMFullAccess on that project too.",
    },
    runbook: {
      serverLabel: (type, location) => `Scaleway ${type} in ${location}`,
      console: CONSOLE,
      hostKey: `${CONSOLE} → Instances → your instance → Console`,
      backupsOnDatabaseCell: "snapshots with `opscrew snapshot`",
      backupsOn:
        "Scaleway Instances have no automatic daily backup switch; use `opscrew snapshot` for whole-server snapshots and database dumps.",
      cloudFirewall: "the Scaleway Instance Security Group",
      deletes: (app) =>
        `the Scaleway Instance, its routed IPv4/IPv6 addresses, Security Group and tags (\`opscrew-app:${app}\`)`,
      connectNote: [
        "Root SSH login is disabled; connect as `deploy` with the OpsCrew deploy key.",
        "",
      ],
      snapshotReason: "Scaleway Instances have no automated backups turned on",
      snapshotFirst: [
        "OpsCrew captures a Scaleway local-SSD Snapshot of the root volume before deleting the Instance (skip with `--no-snapshot`).",
        "  Snapshots outlive the Instance and bill per GB per hour until deleted.",
      ],
      noSnapshot: [
        "- **Snapshot:** this app keeps no database on the Instance, so OpsCrew does not capture a snapshot before deleting it.",
      ],
      deleteProtectionNote: [
        "- **No delete protection:** Scaleway Instances have no delete-protection flag. Always use `opscrew destroy` so OpsCrew shows",
        "  the plan, offers a snapshot and asks for typed confirmation first. Stopped (standby) instances and reserved IPv4 addresses keep billing until destroyed.",
      ],
      whatRemains: (image, folder, workflowPath) => [
        `- **What remains:** the Scaleway Snapshot, if one was taken (billed per GB per hour at the rate listed on ${PRICING_URL} until you delete it in ${CONSOLE} at ${CONSOLE_URL}),`,
        `  the container image (${image}), your repository files (\`${folder}/\`, \`${workflowPath}\`) and your Cloudflare zone.`,
      ],
    },
    destroy: {
      console: CONSOLE,
      snapshotRef: (id) => `Scaleway snapshot ${id}`,
      snapshotBilling: `Scaleway bills snapshots per GB per hour at the rate listed on ${PRICING_URL}`,
      snapshotBilled: `billed per GB per hour at the rate listed on ${PRICING_URL}`,
      lookup: (app) => `tagged opscrew-app:${app}`,
      tokenHint: () => SCALEWAY_CREDENTIALS_HINT,
      storageConsole: `${CONSOLE} (Object Storage)`,
    },
    secops: {
      noun: "Instance",
      attachedText:
        "The Scaleway Instance is attached to a stateful Scaleway Security Group with default-deny inbound.",
      unattachedText:
        "The Scaleway Instance has no Security Group attached (every port would be exposed).",
      keylessText: "The Scaleway Instance has no cloud-init deploy SSH key configured.",
      backupsText: "OpsCrew snapshots cover the Scaleway Instance's data.",
      sshKeyAttribute: "cloud_init",
      rules: scalewaySecurityGroupRules,
      attached: scalewaySecurityGroupAttached,
    },
  },
  samples: {
    location: "fr-par-1",
    serverType: "DEV1-S",
    monthly: 7.27,
    pricesIncludeVat: false,
    server: { id: "fr-par-1/11111111-2222-4333-8444-555555555555", status: "running" },
    newServer: {
      id: "fr-par-1/11111111-2222-4333-8444-666666666666",
      ipv4: "198.51.100.80",
      ipv6: "2001:db8:80::1",
    },
    snapshotId: "fr-par-1/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  },
};
