import type {
  BuiltInCloudProviderDefinition,
  ModuleCall,
  PlannedFirewallRule,
  PlannedResourceJson,
} from "@opscrew/contracts";
import { isRecord } from "@opscrew/core";
import {
  FIXTURECLOUD_CREDENTIALS,
  FIXTURECLOUD_TOKEN_ENV,
  FIXTURECLOUD_TOKEN_URL,
  fixtureCloudConnector,
} from "./connector";
import declaration from "../declaration.json";
import { LOAD_BALANCER_MODULE_FILES } from "./generated/load-balancer-module";
import { MODULE_FILES } from "./generated/module";
import { PRIVATE_NETWORK_MODULE_FILES } from "./generated/private-network-module";
import {
  BACKUP_PERCENT,
  LOAD_BALANCER_MONTHLY,
  SNAPSHOT_PER_GB_HOUR,
  SNAPSHOT_PER_GB_MONTH,
  STATIC_PRICES_AS_OF,
  STATIC_SIZE,
} from "./static-prices";

const CONSOLE_URL = "https://console.fixturecloud.example/";
const PRICING_URL = "https://fixturecloud.example/pricing";
const CONSOLE = "the FixtureCloud console";
const TOKEN_HINT = `Create an API token at ${FIXTURECLOUD_TOKEN_URL} and set it as ${FIXTURECLOUD_TOKEN_ENV}.`;
const LABELS = '{ "managed-by" = "opscrew", app = var.app_name }';

/** The server's name: the app's, or `<app>-<name>` for an extra server. */
function nameArgument({ extra }: ModuleCall): readonly [string, string] {
  return ["name", extra === undefined ? "var.app_name" : `"\${var.app_name}-${extra}"`];
}

/** The web's CIDRs, only on the server that serves the web (not on an extra server). */
function httpArguments({ extra }: ModuleCall): (readonly [string, string])[] {
  return extra === undefined ? [["http_allowed_cidrs", "var.http_allowed_cidrs"]] : [];
}

/** The `rule` blocks of a `fixturecloud_firewall`. */
function firewallRules(resource: PlannedResourceJson): PlannedFirewallRule[] {
  const rules = resource.values.rule;
  return Array.isArray(rules) ? rules.filter(isRecord).map((r) => r as PlannedFirewallRule) : [];
}

/** True when the server names a firewall, or will once the firewall is created. */
function hasFirewall(server: PlannedResourceJson): boolean {
  const ids = server.values.firewall_ids;
  return (Array.isArray(ids) && ids.length > 0) || server.unknown.firewall_ids !== undefined;
}

/**
 * FixtureCloud, a made-up cloud server provider (ADR 0041, D12): a complete provider package that
 * proves a provider's package alone adds it. It has a static price list and no API.
 */
export const definition: BuiltInCloudProviderDefinition = {
  contractVersion: 1,
  id: declaration.id,
  displayName: "FixtureCloud",
  name: "FixtureCloud",
  serverNoun: "server",
  sizeNoun: "size",
  consoleUrl: CONSOLE_URL,
  accountUrl: `${CONSOLE_URL}account`,
  signupUrl: "https://fixturecloud.example/signup",
  pricingUrl: PRICING_URL,
  credentials: {
    envVars: FIXTURECLOUD_CREDENTIALS.envVars,
    labels: { [FIXTURECLOUD_TOKEN_ENV]: "FixtureCloud API token" },
    mode: "any",
    createUrl: FIXTURECLOUD_TOKEN_URL,
    // The declaration's token formats, each pattern built from its JSON (ADR 0041, D13).
    tokenRules: declaration.credentials.redaction.map(({ id, pattern, sample }) => ({
      id,
      title: "FixtureCloud API token",
      severity: "critical",
      pattern: new RegExp(pattern.source, pattern.flags),
      description:
        "A FixtureCloud API token is written in this file. It could create and delete servers in your FixtureCloud account.",
      sample,
    })),
    envPrefixes: declaration.credentials.envPrefixes,
    apiPattern: /api\.fixturecloud\.example|fixturecloud_/i,
  },
  connector: (deps) => fixtureCloudConnector(deps),
  regions: {
    locations: {
      "eu-central": ["fra1"],
      "eu-north": ["fra1"],
      "us-east": ["nyc1"],
      "us-west": ["nyc1"],
      "ap-southeast": ["fra1"],
    },
    locationNames: { fra1: "Frankfurt", nyc1: "New York" },
    notes: {
      "eu-north": "FixtureCloud has no location in northern Europe; Frankfurt is the closest.",
      "us-west": "FixtureCloud has no location on the US west coast; New York is the closest.",
      "ap-southeast": "FixtureCloud has no location in Asia; Frankfurt is its first.",
    },
    coordinates: { fra1: [50.1109, 8.6821], nyc1: [40.7128, -74.006] },
  },
  offering: {
    currency: "EUR",
    billing: { model: "hourly", counts: "started-hour", setupFee: false },
    defaultImage: declaration.defaultImage,
    backupPercent: BACKUP_PERCENT,
    providerBackups: true,
    backupsOutliveServer: false,
    snapshots: {
      kind: "per-gb",
      perGbMonth: SNAPSHOT_PER_GB_MONTH,
      perGbHour: SNAPSHOT_PER_GB_HOUR,
    },
    serverSnapshotsOutliveServer: true,
    deleteProtection: true,
    resize: true,
    offAfterRefusedResize: false,
    removal: { kind: "delete" },
    unavailable: /out of stock|(?<!service )unavailable/i,
    serverLimit: /server limit/i,
    loadBalancer: {
      pricesAsOf: STATIC_PRICES_AS_OF,
      pricingSource: PRICING_URL,
      monthly: LOAD_BALANCER_MONTHLY,
    },
  },
  terraform: {
    provider: { name: "fixturecloud", source: "opscrew-fixtures/fixturecloud", version: "~> 1.0" },
    serverResourceType: "fixturecloud_server",
    firewallResourceType: "fixturecloud_firewall",
    connectorFirewall: false,
    connectorBackups: false,
    connectorRemoval: false,
    homeCacheFiles: [],
    mirroredAttributes: {},
    lifecycleIgnored: ["image", "ssh_keys", "user_data"],
    module: { name: "fixturecloud-server", files: MODULE_FILES },
    loadBalancerModule: {
      name: "fixturecloud-load-balancer",
      files: LOAD_BALANCER_MODULE_FILES,
      privateNetwork: {
        loadBalancerIp: "10.126.1.2",
        serverIp: (index) => `10.126.1.${10 + index}`,
      },
      network: {
        name: "fixturecloud-private-network",
        files: PRIVATE_NETWORK_MODULE_FILES,
        range: "10.126.1.0/24",
        arguments: () => [["app_name", "var.app_name"]],
        serverArguments: ({ privateIp }) => [["private_ip", JSON.stringify(privateIp)]],
        macAddress: (module) => `module.${module}.private_mac`,
      },
      arguments: (call) => [
        ["app_name", "var.app_name"],
        ["size", JSON.stringify(call.size)],
        ["network_id", "module.private_network.network_id"],
        ["server_ips", JSON.stringify(Object.values(call.serverPrivateIps ?? {}))],
        ["target_port", String(call.targetPort)],
        ["health_path", JSON.stringify(call.healthPath)],
        ["certificate_name", JSON.stringify(call.certificateName)],
      ],
    },
    credentialsComment: `Token from the ${FIXTURECLOUD_TOKEN_ENV} environment variable (never stored in files or state).`,
    deleteProtectionVariable: true,
    descriptions: {
      location: "FixtureCloud location (fra1 or nyc1).",
      serverType: `FixtureCloud size (${STATIC_SIZE.id}).`,
      backups: "FixtureCloud automated backups.",
    },
    moduleArguments: (call) => [
      nameArgument(call),
      ["location", `var.${call.prefix}location`],
      ["server_type", `var.${call.prefix}server_type`],
      ["image", `var.${call.prefix}image`],
      ["backups", `var.${call.prefix}backups`],
      ["delete_protection", `var.${call.prefix}delete_protection`],
      ["ssh_public_key", "var.deploy_ssh_public_key"],
      ["ssh_allowed_cidrs", "var.ssh_allowed_cidrs"],
      ...httpArguments(call),
      ["labels", LABELS],
    ],
    extraShared: {
      resources: [
        "# The deploy key of the app's servers on FixtureCloud, kept here so that removing a server",
        "# never deletes it.",
        'resource "fixturecloud_ssh_key" "deploy" {',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
        '  name       = "${var.app_name}-deploy"',
        "  public_key = var.deploy_ssh_public_key",
        `  labels     = ${LABELS}`,
        "}",
        "",
      ],
      sshKeyId: "coalesce(fixturecloud_ssh_key.deploy.id)",
    },
  },
  texts: {
    resizeOffline:
      "The app is offline a minute or two while FixtureCloud restarts the server on its new size; its addresses stay the same",
    rotate: { deleteToken: FIXTURECLOUD_TOKEN_URL },
    interview: {
      label: "FixtureCloud",
      hint: "a test fixture, not a real provider; one size in Frankfurt and New York",
    },
    design: { summaryNoun: "FixtureCloud server", titleSuffix: " on FixtureCloud" },
    init: {
      fix: TOKEN_HINT,
      tokenSteps: `Create a Read & Write API token in the FixtureCloud Console (${FIXTURECLOUD_TOKEN_URL}) and copy the token.`,
      scopeNote: "",
    },
    runbook: {
      serverLabel: (type, location) => `FixtureCloud ${type} in ${location}`,
      console: CONSOLE,
      backupsOnDatabaseCell: "FixtureCloud automated backups are on",
      backupsOn: "FixtureCloud backs up the whole server every day and keeps the last seven.",
      cloudFirewall: "the FixtureCloud firewall",
      deletes: () => "the server, its firewall and SSH key",
      connectNote: [],
      snapshotReason: "automated backups are on for this server",
      snapshotFirst: [
        "OpsCrew takes a FixtureCloud snapshot of the server before deleting it (skip it with `--no-snapshot`).",
        "  FixtureCloud deletes the automated backups together with the server.",
      ],
      noSnapshot: [
        "- **Snapshot:** this app keeps no database on the server and backups are off, so OpsCrew does not take a snapshot",
        "  before deleting the server.",
      ],
      deleteProtectionNote: [],
      whatRemains: (image, folder, workflowPath) => [
        `- **What remains:** the snapshot, if one was taken (billed per GB per month at the rate listed on ${PRICING_URL}),`,
        `  the container images in GitHub Container Registry (\`${image}\`), and the files in this repository (\`${folder}/\` and \`${workflowPath}\`).`,
      ],
      hostKey: "the server's host key",
    },
    destroy: {
      console: CONSOLE,
      snapshotRef: (id) => `FixtureCloud snapshot ${id}`,
      snapshotBilling: `FixtureCloud bills snapshots per GB per month at the rate listed on ${PRICING_URL}`,
      snapshotBilled: `billed per GB per month at the rate listed on ${PRICING_URL}`,
      lookup: (app) => `labelled managed-by=opscrew,app=${app}`,
      tokenHint: (command) => `${TOKEN_HINT} Then run \`${command}\` again.`,
      deletedBackups: "FixtureCloud's automated backups of the server",
    },
    secops: {
      noun: "server",
      rules: firewallRules,
      attached: hasFirewall,
      attachedText: "The server is attached to a FixtureCloud firewall.",
      unattachedText:
        "The server has no firewall attached, so every port is reachable from the internet. Attach the OpsCrew firewall.",
      keylessText: "The server has no SSH key. Add the deploy key.",
      backupsText: "FixtureCloud automated backups are enabled as the plan requires.",
    },
  },
  samples: {
    location: "fra1",
    serverType: STATIC_SIZE.id,
    monthly: STATIC_SIZE.monthly,
    pricesIncludeVat: false,
    server: { id: "7001", status: "running" },
    newServer: { id: "7002", ipv4: "198.51.100.70", ipv6: "2001:db8::70" },
    snapshotId: "7101",
  },
};
