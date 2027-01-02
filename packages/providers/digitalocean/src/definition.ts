import type {
  BuiltInCloudProviderDefinition,
  ModuleCall,
  ObjectStoragePrice,
  ObjectStorageUse,
} from "@opscrew/contracts";
import { formatMoney } from "@opscrew/core";
import declaration from "../declaration.json";
import { DIGITALOCEAN_CREDENTIALS, digitaloceanConnector } from "./connector";
import { LOAD_BALANCER_MODULE_FILES } from "./generated/load-balancer-module";
import { MODULE_FILES } from "./generated/module";
import { VOLUME_MODULE_FILES } from "./generated/volume-module";
import { digitaloceanServerPool } from "./pool";
import { SECOPS } from "./secops";
import {
  BACKUP_PERCENT,
  SNAPSHOT_PER_GB_HOUR,
  SNAPSHOT_PER_GB_MONTH,
  STATIC_LB_PRICES_AS_OF,
  STATIC_LB_PRICES_USD,
  STATIC_LB_PRICING_SOURCE,
  STATIC_VOLUME_PER_GB_MONTH_USD,
  STATIC_VOLUME_PRICES_AS_OF,
  STATIC_VOLUME_PRICING_SOURCE,
} from "./static-prices";

const DISPLAY_NAME = "DigitalOcean";
const TOKEN_VARS = ["DIGITALOCEAN_TOKEN", "DIGITALOCEAN_ACCESS_TOKEN"] as const;
const TOKEN_URL = DIGITALOCEAN_CREDENTIALS.createUrl;
const CONSOLE = "the DigitalOcean control panel";
/** The price page: snapshot texts link to it instead of quoting a rate, so they never go stale. */
const PRICING_URL = "https://www.digitalocean.com/pricing";
const SCOPES = DIGITALOCEAN_CREDENTIALS.scopes.join(", ");

/** Droplet locations whose Spaces region has another name. */
const SPACES_REGION: Readonly<Record<string, string>> = { nyc1: "nyc3" };

const GB_PER_GIB = 2 ** 30 / 1e9;

/**
 * DigitalOcean Spaces: USD 5 a month with 250 GiB stored and 1,024 GiB out, then USD 0.02 per
 * GiB stored and USD 0.01 per GiB out. The base is per account: "Each subscription allows you
 * to create multiple Spaces buckets", and the included amounts are "shared between all buckets".
 */
function storagePrice({ storageGb, egressGbPerMonth }: ObjectStorageUse): ObjectStoragePrice {
  const storedGib = storageGb / GB_PER_GIB;
  const egressGib = egressGbPerMonth / GB_PER_GIB;
  return {
    amount: 5 + 0.02 * Math.max(0, storedGib - 250) + 0.01 * Math.max(0, egressGib - 1_024),
    currency: "USD",
    note:
      "DigitalOcean charges the base price once per account, for all its Spaces buckets. If " +
      "your account already pays it, this app adds only what it uses beyond the shared quota.",
    source: "https://docs.digitalocean.com/products/spaces/details/pricing/",
    checkedOn: "2026-10-19",
  };
}

const COMMON_ARGUMENTS = {
  sshKey: ["ssh_public_key", "var.deploy_ssh_public_key"],
  sshCidrs: ["ssh_allowed_cidrs", "var.ssh_allowed_cidrs"],
} as const;

/** The Droplet's name: the app's, or `<app>-<name>` for an extra Droplet. */
function nameArgument({ extra }: ModuleCall): readonly [string, string] {
  return ["name", extra === undefined ? "var.app_name" : `"\${var.app_name}-${extra}"`];
}

/** The web's CIDRs, only on the Droplet that serves the web (not on an extra Droplet). */
function httpArguments({ extra }: ModuleCall): (readonly [string, string])[] {
  return extra === undefined ? [["http_allowed_cidrs", "var.http_allowed_cidrs"]] : [];
}

/** DigitalOcean, as OpsCrew creates Droplets there (ADR 0029). */
export const definition: BuiltInCloudProviderDefinition = {
  contractVersion: 1,
  id: declaration.id,
  displayName: DISPLAY_NAME,
  name: "DigitalOcean",
  serverNoun: "Droplet",
  sizeNoun: "size",
  consoleUrl: "https://cloud.digitalocean.com/",
  accountUrl: "https://cloud.digitalocean.com/account",
  signupUrl: "https://cloud.digitalocean.com/registrations/new",
  pricingUrl: PRICING_URL,
  credentials: {
    envVars: TOKEN_VARS,
    labels: {
      DIGITALOCEAN_TOKEN: "DigitalOcean API token",
      DIGITALOCEAN_ACCESS_TOKEN: "DigitalOcean API token",
    },
    mode: "any",
    createUrl: TOKEN_URL,
    // The declaration's token formats, each pattern built from its JSON (ADR 0041, D13).
    tokenRules: declaration.credentials.redaction.map(({ id, pattern, sample }) => ({
      id,
      title: "DigitalOcean API token",
      severity: "critical",
      pattern: new RegExp(pattern.source, pattern.flags),
      description:
        "A DigitalOcean API token is written in this file. Depending on its scopes it can create, change and delete Droplets, firewalls and other resources in your DigitalOcean team.",
      sample,
    })),
    envPrefixes: declaration.credentials.envPrefixes,
    apiPattern: /api\.digitalocean\.com|digitalocean_/i,
  },
  connector: (deps) => digitaloceanConnector(deps),
  serverPool: digitaloceanServerPool,
  regions: {
    locations: {
      "eu-central": ["fra1", "ams3"],
      "eu-north": ["ams3"],
      "us-east": ["nyc3", "nyc1", "atl1"],
      "us-west": ["sfo3"],
      "ap-southeast": ["sgp1"],
    },
    locationNames: {
      fra1: "Frankfurt",
      ams3: "Amsterdam",
      lon1: "London",
      nyc1: "New York",
      nyc3: "New York",
      atl1: "Atlanta",
      sfo3: "San Francisco",
      tor1: "Toronto",
      sgp1: "Singapore",
      blr1: "Bangalore",
      syd1: "Sydney",
    },
    notes: {
      "eu-north":
        "DigitalOcean has no data centre in northern Europe, so OpsCrew uses Amsterdam, the closest one.",
    },
    coordinates: {
      nyc1: [40.7128, -74.006],
      nyc2: [40.7128, -74.006],
      nyc3: [40.7128, -74.006],
      sfo2: [37.7749, -122.4194],
      sfo3: [37.7749, -122.4194],
      tor1: [43.6532, -79.3832],
      atl1: [33.749, -84.388],
      ric1: [37.5407, -77.436],
      mkc1: [39.0997, -94.5786],
      mem1: [35.1495, -90.049],
      ams3: [52.3676, 4.9041],
      lon1: [51.5074, -0.1278],
      fra1: [50.1109, 8.6821],
      sgp1: [1.3521, 103.8198],
      blr1: [12.9716, 77.5946],
      syd1: [-33.8688, 151.2093],
    },
  },
  offering: {
    currency: "USD",
    // By the second up to the monthly price, reached after 672 hours
    // (https://docs.digitalocean.com/products/droplets/details/pricing/).
    billing: { model: "hourly", counts: "second", setupFee: false },
    defaultImage: declaration.defaultImage,
    backupPercent: BACKUP_PERCENT,
    providerBackups: true,
    backupsOutliveServer: true,
    snapshots: {
      kind: "per-gb",
      perGbMonth: SNAPSHOT_PER_GB_MONTH,
      perGbHour: SNAPSHOT_PER_GB_HOUR,
    },
    serverSnapshotsOutliveServer: true,
    deleteProtection: false,
    resize: true,
    offAfterRefusedResize: false,
    removal: { kind: "delete" },
    unavailable:
      /(size|image|region) is not available|not available in (this|the selected) region|(?<!service (temporarily )?)unavailable|out of stock/i,
    serverLimit: /droplet limit|droplet quota|exceed(s|ed)? (your|the) droplet/i,
    loadBalancer: {
      pricesAsOf: STATIC_LB_PRICES_AS_OF,
      pricingSource: STATIC_LB_PRICING_SOURCE,
      monthly: STATIC_LB_PRICES_USD,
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
      name: "digitalocean",
      source: "digitalocean/digitalocean",
      version: "~> 2.106",
    },
    serverResourceType: "digitalocean_droplet",
    firewallResourceType: "digitalocean_firewall",
    connectorFirewall: false,
    connectorBackups: false,
    connectorRemoval: false,
    homeCacheFiles: [],
    mirroredAttributes: {},
    lifecycleIgnored: ["image", "ssh_keys", "user_data"],
    module: { name: "digitalocean-droplet", files: MODULE_FILES },
    loadBalancerModule: {
      name: "digitalocean-load-balancer",
      files: LOAD_BALANCER_MODULE_FILES,
      hasIpv6Output: false,
      hostPrivateIp: {
        command:
          "curl -fsS --max-time 5 http://169.254.169.254/metadata/v1/interfaces/private/0/ipv4/address 2> /dev/null || true",
        from: "DigitalOcean metadata (169.254.169.254)",
      },
      serverFirewallArg: ["load_balancer_uids", "[module.load_balancer.load_balancer_id]"],
      arguments: (call) => {
        const algo = call.policy === "least_conn" ? "least_connections" : "round_robin";
        const dropletIds = `[${call.webServerModules.map((s) => `tonumber(module.${s.module}.server_id)`).join(", ")}]`;
        const domains = `[${call.domains.map((d) => JSON.stringify(d)).join(", ")}]`;
        return [
          ["app_name", "var.app_name"],
          ["region", "var.location"],
          ["size_unit", String(Number.parseInt(call.size, 10) || 1)],
          ["algorithm", JSON.stringify(algo)],
          ["droplet_ids", dropletIds],
          ["domains", domains],
          ["certificate_name", JSON.stringify(call.certificateName)],
          ["target_port", String(call.targetPort)],
          ["health_path", JSON.stringify(call.healthPath)],
          ["health_interval_seconds", String(call.healthIntervalSeconds)],
          [
            "allowed_cidrs",
            call.includeProbeCidrs === true
              ? "concat(var.http_allowed_cidrs, var.lb_probe_cidrs)"
              : "var.http_allowed_cidrs",
          ],
        ];
      },
    },
    volumeModule: {
      name: "digitalocean-volume",
      files: VOLUME_MODULE_FILES,
      arguments: (call) => [
        ["name", `"\${var.app_name}-${call.server}-volume"`],
        ["region", `var.${call.prefix}location`],
        ["size_gb", `var.${call.prefix}volume_gb`],
        ["droplet_id", `tonumber(module.${call.serverModule}.server_id)`],
        // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
        ["tags", '["managed-by:opscrew", "opscrew-app:${var.app_name}"]'],
      ],
    },
    credentialsComment:
      "Token from the DIGITALOCEAN_TOKEN environment variable (never stored in files or state).",
    deleteProtectionVariable: false,
    descriptions: {
      location: "DigitalOcean region.",
      serverType: "DigitalOcean Droplet size.",
      backups: "DigitalOcean daily backups.",
    },
    moduleArguments: (call) => [
      nameArgument(call),
      ["region", `var.${call.prefix}location`],
      ["size", `var.${call.prefix}server_type`],
      ["image", `var.${call.prefix}image`],
      ["backups", `var.${call.prefix}backups`],
      COMMON_ARGUMENTS.sshKey,
      COMMON_ARGUMENTS.sshCidrs,
      ...httpArguments(call),
      // One place manages the app's tag; the app's other Droplets get it by name from there.
      ...(call.appTag === undefined
        ? ([
            // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
            ["app_tag", '"opscrew-app:${var.app_name}"'],
            ["shared_tags", '["managed-by:opscrew"]'],
          ] as const)
        : ([["shared_tags", `[${call.appTag}, "managed-by:opscrew"]`]] as const)),
    ],
    extraShared: {
      resources: [
        "# The deploy key and the app's tag of the app's Droplets, kept here so that removing a Droplet",
        "# never deletes them (DigitalOcean refuses the same key twice). The Droplets get the key's id",
        "# through coalesce, whose result is known not to be null before apply, so their own key's count",
        "# is known.",
        'resource "digitalocean_ssh_key" "deploy" {',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
        '  name       = "${var.app_name}-deploy"',
        "  public_key = var.deploy_ssh_public_key",
        "}",
        "",
        'resource "digitalocean_tag" "app" {',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
        '  name = "opscrew-app:${var.app_name}"',
        "}",
        "",
      ],
      sshKeyId: "coalesce(digitalocean_ssh_key.deploy.id)",
      appTag: "digitalocean_tag.app.name",
    },
  },
  texts: {
    resizeOffline:
      "The app is offline while DigitalOcean resizes the Droplet: about a minute per GB of disk in use, often less; its addresses stay the same",
    rotate: { deleteToken: TOKEN_URL },
    interview: {
      label: "DigitalOcean",
      hint: "use your DigitalOcean account; data centres in Germany, the Netherlands, the US and Singapore; prices in USD",
    },
    design: {
      summaryNoun: "DigitalOcean Droplet",
      titleSuffix: " on DigitalOcean",
      livePricesVar: TOKEN_VARS[0],
    },
    init: {
      fix: `Create a personal access token with custom scopes at ${TOKEN_URL}, select these scopes (${SCOPES}), and set ${TOKEN_VARS[0]} to it.`,
      tokenSteps: `Create a personal access token with custom scopes at ${TOKEN_URL}, select these scopes (${SCOPES}), and copy the token.`,
      scopeNote: ` ${DISPLAY_NAME} cannot report which scopes a token has, so make sure it has these (${SCOPES}).`,
    },
    runbook: {
      serverLabel: (type, location) => `DigitalOcean Droplet ${type} in ${location}`,
      console: CONSOLE,
      backupsOnDatabaseCell: "DigitalOcean daily backups are on",
      backupsOn:
        "DigitalOcean takes a backup of the whole Droplet every day (control panel at https://cloud.digitalocean.com/ → your Droplet → Backups). Each backup expires four weeks after it was taken, also after the Droplet is deleted.",
      cloudFirewall: "the DigitalOcean cloud firewall",
      deletes: (app) => `the Droplet, its firewall, SSH key and app tag (\`opscrew-app:${app}\`)`,
      connectNote: [
        "The web Droplet Console in the DigitalOcean control panel cannot log in as root (root SSH login is disabled and",
        "only `deploy` may log in); the Recovery Console still works if you ever need it.",
        "",
      ],
      snapshotReason: "daily backups are on for this Droplet",
      snapshotFirst: [
        "OpsCrew takes a DigitalOcean snapshot of the Droplet",
        "  before deleting it (skip it with `--no-snapshot`). DigitalOcean keeps daily backups after the Droplet is deleted,",
        "  but each one expires four weeks after it was taken, so the snapshot is the only copy that stays.",
      ],
      noSnapshot: [
        "- **Snapshot:** this app keeps no database on the Droplet and backups are off, so OpsCrew does not take a snapshot",
        "  before deleting the Droplet.",
      ],
      deleteProtectionNote: [
        "- **No delete protection:** DigitalOcean has no delete protection for Droplets. Deleting the Droplet in the",
        "  control panel removes it and its data immediately; `opscrew destroy` is the safe way, because it shows the plan,",
        "  offers a snapshot and asks for the typed name first.",
      ],
      whatRemains: (image, folder, workflowPath, backups) => [
        "- **What remains:** the snapshot, if one was taken (DigitalOcean bills it per GB per month at the rate listed on",
        "  https://www.digitalocean.com/pricing until you delete it in the control panel at https://cloud.digitalocean.com/),",
        ...(backups
          ? [
              "  the daily backups DigitalOcean already took (each is kept for up to four weeks after it was taken, then expires),",
            ]
          : []),
        "  the `managed-by:opscrew` tag (other OpsCrew apps in this account may use it), the container images in GitHub",
        `  Container Registry (\`${image}\`), and the files in this repository (\`${folder}/\` and \`${workflowPath}\`).`,
      ],
      hostKey: "the Droplet's host key",
    },
    destroy: {
      console: CONSOLE,
      snapshotRef: (id) => `DigitalOcean snapshot ${id}`,
      snapshotBilling: `DigitalOcean bills snapshots per GB per month at the rate listed on ${PRICING_URL}`,
      snapshotBilled: `billed per GB per month at the rate listed on ${PRICING_URL}`,
      lookup: (app) => `tagged opscrew-app:${app} and managed-by:opscrew`,
      tokenHint: (command) =>
        `Create a custom-scoped token at ${TOKEN_URL}, then set it as ${TOKEN_VARS[0]} and run \`${command}\` again.`,
      keptBackups:
        "DigitalOcean keeps the Droplet's automatic backups until they expire, four weeks after they were taken",
      keptBackupsRemaining:
        "The Droplet's automatic backups. DigitalOcean keeps them until they expire, four weeks after they were taken; you can delete them earlier in the DigitalOcean control panel.",
      storageConsole: "the DigitalOcean control panel (Spaces Object Storage)",
    },
    secops: SECOPS,
  },
  objectStorage: {
    name: "DigitalOcean Spaces",
    regionAt: (location) => SPACES_REGION[location] ?? location,
    regionDescription: (bucket) => `Spaces region of ${bucket}, for example fra1.`,
    endpoint: (region) => `https://${region}.digitaloceanspaces.com`,
    signing: {
      region: "us-east-1",
      note: "Spaces creates buckets only with us-east-1 here; the endpoint picks the real region.",
    },
    rclone: { provider: "DigitalOcean" },
    key: {
      made: "console",
      steps: (app) => [
        `Open Spaces Object Storage → Access Keys in ${CONSOLE} (https://cloud.digitalocean.com/spaces/access_keys) and choose Create Access Key.`,
        `Choose Full Access (a key limited to buckets cannot create the bucket) and name it opscrew-${app}.`,
        "Copy the access key ID and the secret key: DigitalOcean shows the secret key only once.",
      ],
      place:
        "DigitalOcean control panel → Spaces Object Storage → Access Keys (https://cloud.digitalocean.com/spaces/access_keys)",
    },
    // Spaces' lifecycle rules were never tried live, so the server deletes the old copies.
    backups: {
      expires: false,
      regionHelp: "Choose a Spaces region, such as fra1, ams3 or nyc3",
    },
    monthlyPrice: storagePrice,
    offeredWhere: "on DigitalOcean",
    egressText: (sent, gib) =>
      `Egress: the copy sends about ${sent} out of DigitalOcean Spaces, which includes 1,024 GiB of outbound traffic a month and then charges $0.01 per GiB: at most ${formatMoney({ amount: gib * 0.01, currency: "USD" })} for this copy.`,
  },
  samples: {
    location: "fra1",
    serverType: "s-1vcpu-2gb",
    monthly: 12,
    pricesIncludeVat: false,
    server: { id: "3164444", status: "active" },
    newServer: { id: "3164445", ipv4: "198.51.100.30", ipv6: "2001:db8:30::1" },
    snapshotId: "6372321",
  },
};
