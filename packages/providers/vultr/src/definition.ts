import type {
  CloudProviderDefinition,
  ModuleCall,
  PlannedFirewallRule,
  PlannedResourceJson,
  ProviderSecOps,
} from "@opscrew/contracts";
import { isRecord } from "@opscrew/core";
import declaration from "../declaration.json";
import { VULTR_API_KEY_ENV, VULTR_CREDENTIALS_HINT, VULTR_TOKEN_URL } from "./client";
import { vultrConnector } from "./connector";
import { MODULE_FILES } from "./generated/module";
import { VOLUME_MODULE_FILES } from "./generated/volume-module";
import {
  BACKUP_PERCENT,
  SNAPSHOT_PER_GB_HOUR,
  SNAPSHOT_PER_GB_MONTH,
  STATIC_VOLUME_PER_GB_MONTH_USD,
  STATIC_VOLUME_PRICES_AS_OF,
  STATIC_VOLUME_PRICING_SOURCE,
} from "./static-prices";

const DISPLAY_NAME = "Vultr";
const CONSOLE_URL = "https://my.vultr.com/";
const CONSOLE = "the Vultr Customer Portal";
const PRICING_URL = "https://www.vultr.com/pricing/";

/** The firewall resource the module describes for the connector to apply (ADR 0029, D8). */
const FIREWALL = "terraform_data.firewall";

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

function configAddress(address: string): string {
  return address.replace(/\[[^\]]*\]/g, "");
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function wantedFirewall(resource: PlannedResourceJson): Record<string, unknown> {
  return isRecord(resource.values.input) ? resource.values.input : {};
}

function firewallInstanceReferences(planJson: unknown): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const walk = (module: unknown, prefix: string) => {
    if (!isRecord(module)) return;
    for (const resource of Array.isArray(module.resources) ? module.resources : []) {
      if (!isRecord(resource) || resource.address !== FIREWALL) continue;
      const expressions = isRecord(resource.expressions) ? resource.expressions : {};
      const input = isRecord(expressions.input) ? expressions.input : {};
      const instances = new Set<string>();
      for (const reference of strings(input.references)) {
        const target = configAddress(reference).replace(/\.id$/, "");
        if (/^vultr_instance\.[^.]+$/.test(target)) instances.add(`${prefix}${target}`);
      }
      out.set(`${prefix}${FIREWALL}`, instances);
    }
    const calls = isRecord(module.module_calls) ? module.module_calls : {};
    for (const [name, call] of Object.entries(calls)) {
      if (isRecord(call)) walk(call.module, `${prefix}module.${name}.`);
    }
  };
  if (isRecord(planJson) && isRecord(planJson.configuration)) {
    walk(planJson.configuration.root_module, "");
  }
  return out;
}

function vultrInboundRules(resource: PlannedResourceJson): PlannedFirewallRule[] {
  const rules = wantedFirewall(resource).rules;
  return (Array.isArray(rules) ? rules : []).filter(isRecord).flatMap((rule) => {
    const ipv4 = strings(rule.ipv4);
    const ipv6 = strings(rule.ipv6);
    const sources = [
      ...ipv4.filter((c) => c !== "127.0.0.1/32"),
      ...ipv6.filter((c) => c !== "::1/128"),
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

/** SecOps checks of a plan's Vultr instances and the firewalls the connector reconciles. */
const SECOPS: ProviderSecOps = {
  noun: "instance",
  rules: vultrInboundRules,
  attached: (server, firewalls, planJson) => {
    const id = server.values.id;
    const target = configAddress(server.address);
    const references = firewallInstanceReferences(planJson);
    return firewalls.some((firewall) => {
      const ids = strings(wantedFirewall(firewall).server_ids);
      if (typeof id === "string" && id !== "" && ids.includes(id)) return true;
      return references.get(configAddress(firewall.address))?.has(target) ?? false;
    });
  },
  attachedText: "The instance is attached to a Vultr Cloud Firewall group.",
  unattachedText:
    "No Vultr Cloud Firewall group protects this instance, so every port is reachable from the internet. Attach the OpsCrew firewall.",
  keylessText:
    "The instance has no SSH key; Vultr would generate a root password instead. Add the deploy key.",
  sshKeyAttribute: "ssh_key_ids",
  backupsText: "Vultr automatic backups are enabled on the instance.",
  backups: (server) => server.values.backups === "enabled",
};

/** Vultr, as OpsCrew creates Cloud Compute instances there (ADR 0029, feature 037). */
type BuiltInProviderDefinition = CloudProviderDefinition & {
  texts: CloudProviderDefinition["texts"] & {
    init: CloudProviderDefinition["texts"]["init"] & { tokenSteps: string };
  };
};

export const definition: BuiltInProviderDefinition = {
  contractVersion: 1,
  id: declaration.id,
  displayName: DISPLAY_NAME,
  name: "Vultr",
  serverNoun: "instance",
  sizeNoun: "plan",
  consoleUrl: CONSOLE_URL,
  accountUrl: "https://my.vultr.com/billing/",
  signupUrl: "https://www.vultr.com/register/",
  pricingUrl: PRICING_URL,
  credentials: {
    envVars: [VULTR_API_KEY_ENV],
    labels: {
      [VULTR_API_KEY_ENV]: "Vultr API key",
    },
    mode: "any",
    createUrl: VULTR_TOKEN_URL,
    // Vultr API keys are 36-char uppercase alphanumeric strings with no unique prefix.
    tokenRules: [],
    envPrefixes: declaration.credentials.envPrefixes,
    apiPattern: /api\.vultr\.com|vultr_/i,
  },
  connector: (deps) => vultrConnector(deps),
  regions: {
    locations: {
      "eu-central": ["fra", "ams", "cdg", "lhr"],
      "eu-north": ["sto", "ams"],
      "us-east": ["ewr", "atl", "mia", "ord"],
      "us-west": ["sjc", "lax", "sea"],
      "ap-southeast": ["sgp", "syd", "nrt"],
    },
    locationNames: {
      fra: "Frankfurt",
      ams: "Amsterdam",
      cdg: "Paris",
      lhr: "London",
      sto: "Stockholm",
      ewr: "New Jersey",
      atl: "Atlanta",
      mia: "Miami",
      ord: "Chicago",
      sjc: "Silicon Valley",
      lax: "Los Angeles",
      sea: "Seattle",
      sgp: "Singapore",
      syd: "Sydney",
      nrt: "Tokyo",
    },
    notes: {},
    coordinates: {
      fra: [50.1109, 8.6821],
      ams: [52.3676, 4.9041],
      cdg: [48.8566, 2.3522],
      lhr: [51.5074, -0.1278],
      sto: [59.3293, 18.0686],
      ewr: [40.7357, -74.1724],
      atl: [33.749, -84.388],
      mia: [25.7617, -80.1918],
      ord: [41.8781, -87.6298],
      sjc: [37.3382, -121.8863],
      lax: [34.0522, -118.2437],
      sea: [47.6062, -122.3321],
      sgp: [1.3521, 103.8198],
      syd: [-33.8688, 151.2093],
      nrt: [35.6762, 139.6503],
    },
  },
  offering: {
    currency: "USD",
    billing: { model: "hourly", counts: "started-hour", setupFee: false },
    // Ubuntu 24.04 LTS x64's OS id (`GET /v2/os`).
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
      /plan .* not available|not available in (this|the selected) region|out of stock|sold out|(?<!service (temporarily )?)unavailable/i,
    serverLimit: /instance limit|max(imum)? instances|quota exceeded|account limit/i,
    volume: {
      perGbMonth: STATIC_VOLUME_PER_GB_MONTH_USD,
      pricesAsOf: STATIC_VOLUME_PRICES_AS_OF,
      pricingSource: STATIC_VOLUME_PRICING_SOURCE,
      billing: "hourly",
    },
  },
  terraform: {
    provider: {
      name: "vultr",
      source: "vultr/vultr",
      version: "~> 2.33.2",
    },
    serverResourceType: "vultr_instance",
    firewallResourceType: FIREWALL,
    connectorFirewall: true,
    connectorBackups: false,
    connectorRemoval: false,
    homeCacheFiles: [],
    mirroredAttributes: {},
    lifecycleIgnored: ["user_data", "os_id", "ssh_key_ids"],
    module: { name: "vultr-instance", files: MODULE_FILES },
    volumeModule: {
      name: "vultr-volume",
      files: VOLUME_MODULE_FILES,
      arguments: (call) => [
        ["label", `"\${var.app_name}-${call.server}-volume"`],
        ["region", `var.${call.prefix}location`],
        ["size_gb", `var.${call.prefix}volume_gb`],
        ["instance_id", `module.${call.serverModule}.server_id`],
      ],
    },
    credentialsComment:
      "API key from the VULTR_API_KEY environment variable (never stored in files or state).",
    deleteProtectionVariable: false,
    descriptions: {
      location: "Vultr region code (e.g. fra, sto, ewr, sjc, sgp).",
      serverType: "Vultr plan id (e.g. vc2-1c-2gb).",
      backups: "Vultr automatic backups (+20% of the instance price).",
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
    extraShared: {
      resources: [
        "# Shared deploy SSH key for the app's extra Vultr instances so removing an instance never",
        "# deletes the key while another instance still uses it.",
        'resource "vultr_ssh_key" "deploy" {',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
        '  name    = "${var.app_name}-deploy"',
        "  ssh_key = var.deploy_ssh_public_key",
        "}",
        "",
      ],
      sshKeyId: "coalesce(vultr_ssh_key.deploy.id)",
    },
  },
  texts: {
    resizeOffline:
      "The app is briefly offline while Vultr upgrades the instance plan and reboots; its IP addresses stay the same (disk downgrades are refused)",
    rotate: { deleteToken: VULTR_TOKEN_URL },
    interview: {
      label: "Vultr",
      hint: "use your Vultr account; data centres across Europe, the US and Asia-Pacific; prices in USD",
    },
    design: {
      summaryNoun: "Vultr instance",
      titleSuffix: " on Vultr",
      livePricesVar: VULTR_API_KEY_ENV,
    },
    init: {
      fix: VULTR_CREDENTIALS_HINT,
      tokenSteps: `Create an API key at ${VULTR_TOKEN_URL}, allow your machine's IP under Account → API → Access Control (or Allow All IPv4/IPv6 for CI/roaming; Vultr API keys have full-account permission), and copy the key.`,
      scopeNote:
        " Make sure your machine's IP (or Allow All IPv4/IPv6) is permitted under Account → API → Access Control in Vultr.",
    },
    runbook: {
      serverLabel: (type, location) => `Vultr instance ${type} in ${location}`,
      console: CONSOLE,
      backupsOnDatabaseCell: "Vultr automatic backups are on",
      backupsOn:
        "Vultr takes automatic backups of the whole instance (+20%, control panel at https://my.vultr.com/ → your instance → Backups). When an instance is deleted, Vultr retains the two most recent backups for 7 days.",
      cloudFirewall: "the Vultr Cloud Firewall group",
      deletes: (app) =>
        `the instance, its Vultr Cloud Firewall group, SSH key and tags (\`opscrew-app:${app}\`)`,
      connectNote: [
        "Root SSH login is disabled; connect as `deploy` with the OpsCrew deploy key. If you use the Vultr web console,",
        "use `deploy` or recovery mode rather than root SSH.",
        "",
      ],
      snapshotReason: "automatic backups are on for this instance",
      snapshotFirst: [
        "OpsCrew takes a Vultr snapshot of the instance before deleting it (skip with `--no-snapshot`).",
        "  Vultr retains the two most recent automatic backups for 7 days after deletion, so a snapshot is the only permanent copy.",
      ],
      noSnapshot: [
        "- **Snapshot:** this app keeps no database on the instance and automatic backups are off, so OpsCrew does not take a snapshot",
        "  before deleting the instance.",
      ],
      deleteProtectionNote: [
        "- **No delete protection:** Vultr has no delete-protection flag for instances. Always use `opscrew destroy` so OpsCrew shows",
        "  the plan, offers a snapshot and asks for typed confirmation first. Stopped Vultr instances continue billing until destroyed.",
      ],
      whatRemains: (image, folder, workflowPath, backups) => [
        `- **What remains:** the snapshot, if one was taken (Vultr bills snapshots per GB per month at the rate listed on ${PRICING_URL} until you delete them in ${CONSOLE} at ${CONSOLE_URL}),`,
        ...(backups
          ? [
              "  the two most recent automatic backups (retained by Vultr for 7 days after deletion, unless converted to a snapshot),",
            ]
          : []),
        `  the container images in GitHub Container Registry (\`${image}\`), and the files in this repository (\`${folder}/\` and \`${workflowPath}\`).`,
      ],
      hostKey: "the instance's host key",
    },
    destroy: {
      console: CONSOLE,
      snapshotRef: (id) => `Vultr snapshot ${id}`,
      snapshotBilling: `Vultr bills snapshots per GB per month at the rate listed on ${PRICING_URL}`,
      snapshotBilled: `billed per GB per month at the rate listed on ${PRICING_URL}`,
      lookup: (app) => `tagged opscrew-app:${app} and managed-by:opscrew`,
      tokenHint: (command) => `${VULTR_CREDENTIALS_HINT} Then run \`${command}\` again.`,
      keptBackups:
        "Vultr keeps the instance's two most recent automatic backups for 7 days after deletion",
      keptBackupsRemaining:
        "The two most recent automatic backups (retained by Vultr for 7 days after deletion; convert one to a snapshot in the Vultr Customer Portal if you need permanent retention).",
    },
    secops: SECOPS,
  },
  samples: {
    location: "fra",
    serverType: "vc2-1c-2gb",
    monthly: 10,
    pricesIncludeVat: false,
    server: { id: "22222222-3333-4444-8555-666666666666", status: "active" },
    newServer: {
      id: "22222222-3333-4444-8555-777777777777",
      ipv4: "198.51.100.70",
      ipv6: "2001:db8:70::1",
    },
    snapshotId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
  },
};
