import type {
  BuiltInCloudProviderDefinition,
  ModuleCall,
  PlannedFirewallRule,
  PlannedResourceJson,
} from "@opscrew/contracts";
import { isRecord } from "@opscrew/core";
import declaration from "../declaration.json";
import { LINODE_TOKEN_ENV, LINODE_TOKEN_HINT, LINODE_TOKEN_URL } from "./client";
import { LINODE_CREDENTIALS, linodeConnector } from "./connector";
import { LOAD_BALANCER_MODULE_FILES } from "./generated/load-balancer-module";
import { MODULE_FILES } from "./generated/module";
import { VOLUME_MODULE_FILES } from "./generated/volume-module";
import { linodeServerPool } from "./pool";
import {
  SNAPSHOT_PER_GB_HOUR,
  SNAPSHOT_PER_GB_MONTH,
  STATIC_BACKUP_PERCENT,
  STATIC_LOAD_BALANCER_MONTHLY_USD,
  STATIC_LOAD_BALANCER_PRICES_AS_OF,
  STATIC_LOAD_BALANCER_PRICING_SOURCE,
  STATIC_VOLUME_PER_GB_MONTH_USD,
  STATIC_VOLUME_PRICES_AS_OF,
  STATIC_VOLUME_PRICING_SOURCE,
} from "./static-prices";

const CONSOLE = "Akamai Cloud Manager";
const CONSOLE_URL = "https://cloud.linode.com/";
const SIGNUP_URL = "https://login.linode.com/signup";
const PRICING_URL = "https://www.linode.com/pricing/";

/** The region's network of private addresses, which every Linode customer there shares. */
const PRIVATE_RANGE = "192.168.128.0/17";
/** The part of it that NodeBalancers connect from. */
const NODEBALANCER_RANGE = "192.168.255.0/24";
/** Prints the server's own address in {@link PRIVATE_RANGE}, on its interface to the internet. */
const PRIVATE_IP_COMMAND = [
  `ip -4 -o addr show dev "$(ip -4 route show default | sed -nE '1s/.* dev ([^ ]+).*/\\1/p')" 2> /dev/null`,
  `sed -nE 's#.* inet (192\\.168\\.(12[89]|1[3-9][0-9]|2[0-9][0-9])\\.[0-9]+)/.*#\\1#p'`,
  "head -n 1 || true",
].join(" | ");

const COMMON_ARGUMENTS = {
  sshKey: ["ssh_public_key", "var.deploy_ssh_public_key"],
  sshCidrs: ["ssh_allowed_cidrs", "var.ssh_allowed_cidrs"],
  // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
  appTag: ["app_tag", '"opscrew-app:${var.app_name}"'],
} as const;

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

/** Extracts SecOps {@link PlannedFirewallRule}s from a planned `linode_firewall` resource. */
function linodeFirewallRules(resource: PlannedResourceJson): PlannedFirewallRule[] {
  const inbound = resource.values.inbound;
  if (!Array.isArray(inbound)) return [];
  const out: PlannedFirewallRule[] = [];
  for (const entry of inbound) {
    if (!isRecord(entry)) continue;
    if (String(entry.action ?? "ACCEPT").toUpperCase() !== "ACCEPT") continue;
    const protocol = String(entry.protocol ?? "").toLowerCase();
    const ipv4 = Array.isArray(entry.ipv4)
      ? entry.ipv4.filter((v): v is string => typeof v === "string")
      : [];
    const ipv6 = Array.isArray(entry.ipv6)
      ? entry.ipv6.filter((v): v is string => typeof v === "string")
      : [];
    const source_ips = [...ipv4, ...ipv6];
    const portsRaw = typeof entry.ports === "string" ? entry.ports.trim() : "";
    const ports = portsRaw.length > 0 ? portsRaw.split(",").map((p) => p.trim()) : [""];
    for (const port of ports) {
      out.push({
        direction: "in",
        protocol,
        port,
        source_ips,
      });
    }
  }
  return out;
}

/** True when `linode_instance` has a `firewall_id` or is referenced in a firewall's `linodes`. */
function linodeFirewallAttached(
  server: PlannedResourceJson,
  firewalls: PlannedResourceJson[],
): boolean {
  if (isSet(server, "firewall_id")) return true;
  const serverId = server.values.id;
  if (serverId === undefined || serverId === null) return false;
  return firewalls.some((fw) => {
    const linodes = fw.values.linodes;
    return Array.isArray(linodes) && linodes.some((id) => String(id) === String(serverId));
  });
}

/** Akamai Cloud (Linode) as a cloud server provider (ADR 0029). */
export const definition: BuiltInCloudProviderDefinition = {
  contractVersion: 1,
  id: declaration.id,
  displayName: "Akamai Cloud (Linode)",
  name: "Linode",
  serverNoun: "Linode",
  sizeNoun: "plan",
  consoleUrl: CONSOLE_URL,
  accountUrl: CONSOLE_URL,
  signupUrl: SIGNUP_URL,
  pricingUrl: PRICING_URL,
  credentials: {
    envVars: LINODE_CREDENTIALS.envVars,
    labels: { [LINODE_TOKEN_ENV]: "Akamai Cloud (Linode) Personal Access Token" },
    mode: "any",
    createUrl: LINODE_TOKEN_URL,
    // Linode Personal Access Tokens are 64-character hex strings with no distinctive prefix.
    tokenRules: [],
    envPrefixes: declaration.credentials.envPrefixes,
    apiPattern: /api\.linode\.com|linode_/i,
  },
  connector: (deps) => linodeConnector(deps),
  serverPool: linodeServerPool,
  regions: {
    locations: {
      "eu-central": ["eu-central", "nl-ams", "fr-par", "eu-west"],
      "eu-north": ["se-sto", "nl-ams"],
      "us-east": ["us-east", "us-iad", "us-southeast", "us-ord"],
      "us-west": ["us-west", "us-sea", "us-lax"],
      "ap-southeast": ["ap-south", "ap-southeast", "ap-northeast"],
    },
    locationNames: {
      "eu-central": "Frankfurt",
      "nl-ams": "Amsterdam",
      "fr-par": "Paris",
      "eu-west": "London",
      "se-sto": "Stockholm",
      "us-east": "Newark",
      "us-iad": "Washington, DC",
      "us-southeast": "Atlanta",
      "us-ord": "Chicago",
      "us-west": "Fremont",
      "us-sea": "Seattle",
      "us-lax": "Los Angeles",
      "ap-south": "Singapore",
      "ap-southeast": "Sydney",
      "ap-northeast": "Tokyo",
    },
    notes: {},
    coordinates: {
      "eu-central": [50.1109, 8.6821],
      "nl-ams": [52.3676, 4.9041],
      "fr-par": [48.8566, 2.3522],
      "eu-west": [51.5074, -0.1278],
      "se-sto": [59.3293, 18.0686],
      "us-east": [40.7357, -74.1724],
      "us-iad": [38.9072, -77.0369],
      "us-southeast": [33.749, -84.388],
      "us-ord": [41.8781, -87.6298],
      "us-west": [37.5485, -121.9886],
      "us-sea": [47.6062, -122.3321],
      "us-lax": [34.0522, -118.2437],
      "ap-south": [1.3521, 103.8198],
      "ap-southeast": [-33.8688, 151.2093],
      "ap-northeast": [35.6762, 139.6503],
    },
  },
  offering: {
    currency: "USD",
    billing: { model: "hourly", counts: "started-hour", setupFee: false },
    // Ubuntu 24.04 LTS's public image id (`GET /v4/images`).
    defaultImage: declaration.defaultImage,
    backupPercent: STATIC_BACKUP_PERCENT,
    providerBackups: true,
    backupsOutliveServer: false,
    snapshots: {
      kind: "per-gb",
      perGbMonth: SNAPSHOT_PER_GB_MONTH.amount,
      perGbHour: SNAPSHOT_PER_GB_HOUR.amount,
    },
    serverSnapshotsOutliveServer: true,
    deleteProtection: false,
    resize: true,
    offAfterRefusedResize: false,
    removal: { kind: "delete" },
    unavailable:
      /type .* not available|not available in (this|the selected) region|out of capacity|sold out|(?<!service (temporarily )?)unavailable/i,
    serverLimit: /account limit|quota exceeded|too many linodes|maximum number of linodes/i,
    loadBalancer: {
      pricesAsOf: STATIC_LOAD_BALANCER_PRICES_AS_OF,
      pricingSource: STATIC_LOAD_BALANCER_PRICING_SOURCE,
      monthly: STATIC_LOAD_BALANCER_MONTHLY_USD,
    },
    volume: {
      perGbMonth: STATIC_VOLUME_PER_GB_MONTH_USD,
      pricesAsOf: STATIC_VOLUME_PRICES_AS_OF,
      pricingSource: STATIC_VOLUME_PRICING_SOURCE,
      billing: "hourly",
    },
  },
  terraform: {
    provider: {
      name: "linode",
      source: "linode/linode",
      version: "~> 4.10.0",
    },
    serverResourceType: "linode_instance",
    firewallResourceType: "linode_firewall",
    connectorFirewall: false,
    connectorBackups: false,
    connectorRemoval: false,
    homeCacheFiles: [],
    mirroredAttributes: {},
    lifecycleIgnored: [
      "metadata",
      "image",
      "authorized_keys",
      "interface_generation",
      "network_helper",
    ],
    module: { name: "linode-instance", files: MODULE_FILES },
    loadBalancerModule: {
      name: "linode-load-balancer",
      files: LOAD_BALANCER_MODULE_FILES,
      hasIpv6Output: true,
      assignedNetwork: {
        range: PRIVATE_RANGE,
        serverArguments: [["private_ip", "true"]],
        address: (module) => `module.${module}.private_ipv4`,
      },
      hostPrivateIp: {
        command: PRIVATE_IP_COMMAND,
        from: `its network (${PRIVATE_RANGE}; Linode's Network Helper sets it up at boot)`,
      },
      serverFirewallArg: ["load_balancer_cidr", JSON.stringify(NODEBALANCER_RANGE)],
      arguments: (call) => [
        ["app_name", "var.app_name"],
        ["location", "var.location"],
        ["load_balancer_type", JSON.stringify(call.size)],
        ["algorithm", JSON.stringify(call.policy === "least_conn" ? "leastconn" : "roundrobin")],
        [
          "servers",
          `{ ${call.webServerModules
            .map(({ name, module }) => `${JSON.stringify(name)} = module.${module}.private_ipv4`)
            .join(", ")} }`,
        ],
        ["certificate", call.stateCertificate?.certificate ?? "null"],
        ["certificate_key", call.stateCertificate?.key ?? "null"],
        ["target_port", String(call.targetPort)],
        ["health_path", JSON.stringify(call.healthPath)],
        ["health_interval_seconds", String(call.healthIntervalSeconds)],
        [
          "allowed_cidrs",
          call.includeProbeCidrs === true
            ? "concat(var.http_allowed_cidrs, var.lb_probe_cidrs)"
            : "var.http_allowed_cidrs",
        ],
        // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
        ["tags", '["managed-by:opscrew", "opscrew-app:${var.app_name}"]'],
      ],
    },
    volumeModule: {
      name: "linode-volume",
      files: VOLUME_MODULE_FILES,
      arguments: (call) => [
        ["label", `"\${var.app_name}-${call.server}-volume"`],
        ["region", `var.${call.prefix}location`],
        ["size_gb", `var.${call.prefix}volume_gb`],
        ["linode_id", `tonumber(module.${call.serverModule}.server_id)`],
        // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
        ["tags", '["managed-by:opscrew", "opscrew-app:${var.app_name}"]'],
      ],
    },
    credentialsComment:
      "Token from the LINODE_TOKEN environment variable (never stored in files or state).",
    deleteProtectionVariable: false,
    descriptions: {
      location: "Linode region id (e.g. eu-central, se-sto, us-east, us-west, ap-south).",
      serverType: "Linode plan id (e.g. g6-standard-1).",
      backups: "Linode automated backups (~21% of the Linode price).",
    },
    moduleArguments: (call) => [
      nameArgument(call),
      ["location", `var.${call.prefix}location`],
      ["server_type", `var.${call.prefix}server_type`],
      ["image", `var.${call.prefix}image`],
      ["backups", `var.${call.prefix}backups`],
      COMMON_ARGUMENTS.sshKey,
      COMMON_ARGUMENTS.sshCidrs,
      ...httpArguments(call),
      COMMON_ARGUMENTS.appTag,
    ],
    // Linode instances accept the public key text directly in `authorized_keys`: no profile SSH
    // key resource is created (so Account Read Only suffices), and extra servers receive the key
    // text directly through `ssh_key_id`.
    extraShared: { resources: [], sshKeyId: "var.deploy_ssh_public_key" },
  },
  texts: {
    resizeOffline:
      "The app is briefly offline while Akamai Cloud resizes the Linode and reboots; its IP addresses stay the same (disk downgrades are refused)",
    rotate: { deleteToken: LINODE_TOKEN_URL },
    interview: {
      label: "Akamai Cloud (Linode)",
      hint: "use your Akamai Cloud (Linode) account; data centres across Europe, the US and Asia-Pacific; prices in USD",
    },
    design: {
      summaryNoun: "Linode",
      titleSuffix: " on Akamai Cloud (Linode)",
      livePricesVar: LINODE_TOKEN_ENV,
    },
    init: {
      fix: LINODE_TOKEN_HINT,
      tokenSteps: `Create a Personal Access Token at ${LINODE_TOKEN_URL} with these permissions: Linodes (Read/Write), Firewalls (Read/Write), Images (Read/Write) and Account (Read Only), and for an app with a load balancer NodeBalancers (Read/Write), then copy the token.`,
      scopeNote: "",
    },
    runbook: {
      serverLabel: (type, location) => `Linode ${type} in ${location}`,
      console: CONSOLE,
      hostKey: `${CONSOLE} → your Linode → Launch LISH Console`,
      backupsOnDatabaseCell: "Linode automated backups are on",
      backupsOn:
        "Linode takes automated daily and weekly backups of the whole instance (control panel at https://cloud.linode.com/ → your Linode → Backups). Automated backups are deleted when the Linode is deleted.",
      cloudFirewall: "the Linode Cloud Firewall",
      deletes: (app) => `the Linode, its Linode Cloud Firewall and tags (\`opscrew-app:${app}\`)`,
      connectNote: [
        "Root SSH login is disabled; connect as `deploy` with the OpsCrew deploy key. If you use LISH in Cloud Manager,",
        "use `deploy` or recovery mode rather than root SSH.",
        "",
      ],
      snapshotReason: "automated backups are deleted when the Linode is deleted",
      snapshotFirst: [
        "OpsCrew captures a private Linode Image (snapshot) of the root disk before deleting the Linode (skip with `--no-snapshot`).",
        "  Automated backups disappear with the Linode, so the private Image is the only permanent copy.",
      ],
      noSnapshot: [
        "- **Snapshot:** this app keeps no database on the Linode and automated backups are off, so OpsCrew does not capture a snapshot",
        "  before deleting the Linode.",
      ],
      deleteProtectionNote: [
        "- **No delete protection:** Linode has no delete-protection flag for instances. Always use `opscrew destroy` so OpsCrew shows",
        "  the plan, offers a snapshot and asks for typed confirmation first. Stopped Linodes continue billing until destroyed.",
      ],
      whatRemains: (image, folder, workflowPath, backups) => [
        `- **What remains:** the private Linode Image, if a snapshot was taken (billed per GB per month at the rate listed on ${PRICING_URL} until you delete it in ${CONSOLE} at ${CONSOLE_URL}),`,
        ...(backups ? ["  (automated Linode backups are deleted with the Linode itself),"] : []),
        `  the container image (${image}), your repository files (\`${folder}/\`, \`${workflowPath}\`) and your Cloudflare zone.`,
      ],
    },
    destroy: {
      console: CONSOLE,
      snapshotRef: (id) => `Linode image ${id}`,
      snapshotBilling: `Akamai Cloud (Linode) bills private images per GB per month at the rate listed on ${PRICING_URL}`,
      snapshotBilled: `billed per GB per month at the rate listed on ${PRICING_URL}`,
      lookup: (app) => `tagged opscrew-app:${app}`,
      tokenHint: () => LINODE_TOKEN_HINT,
      deletedBackups: "Linode's automatic backups of the instance",
      storageConsole: `${CONSOLE} (Object Storage)`,
    },
    secops: {
      noun: "Linode",
      attachedText: "The Linode is attached to a Linode Cloud Firewall with default-deny inbound.",
      unattachedText:
        "The Linode has no Linode Cloud Firewall attached (every port would be exposed).",
      keylessText: "The Linode has no SSH deploy key in authorized_keys.",
      backupsText: "Linode automated backups are enabled on the instance.",
      sshKeyAttribute: "authorized_keys",
      rules: linodeFirewallRules,
      attached: linodeFirewallAttached,
      backups: (server) => server.values.backups_enabled === true,
    },
  },
  samples: {
    location: "eu-central",
    serverType: "g6-standard-1",
    monthly: 12,
    pricesIncludeVat: false,
    server: { id: "123456", status: "running" },
    newServer: { id: "123457", ipv4: "198.51.100.70", ipv6: "2001:db8:70::1" },
    snapshotId: "private/77777",
  },
};
