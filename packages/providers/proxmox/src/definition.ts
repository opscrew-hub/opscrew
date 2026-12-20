import type {
  CloudProviderDefinition,
  ModuleCall,
  PlannedFirewallRule,
  PlannedResourceJson,
  ProviderSecOps,
} from "@opscrew/contracts";
import { isRecord } from "@opscrew/core";
import declaration from "../declaration.json";
import { PROXMOX_SETUP_COMMANDS } from "./client";
import { PROXMOX_CREDENTIALS, proxmoxConnector } from "./connector";
import { PROXMOX_DATACENTER_FIREWALL_COMMAND } from "./firewalls";
import { MODULE_FILES } from "./generated/module";
import { PROXMOX_LOCATION } from "./sizes";
import { PROXMOX_ENV } from "./tls";

const WEB_UI = "your Proxmox VE node's web interface";
/** The guide's section on OpsCrew's user, role and API token, as published. */
const TOKEN_GUIDE = "https://docs.opscrew.dev/proxmox/#api-token";
const ENV_HINT = `Set ${PROXMOX_ENV.endpoint} to your node's https:// address (https://<host>:8006) and ${PROXMOX_ENV.apiToken} to OpsCrew's token, opscrew@pve!opscrew=<secret> (${TOKEN_GUIDE})`;

/** Matches no text: the user's own node has no server limit. */
const NEVER = /(?!)/;

/** The VM's name: the app's, or `<app>-<name>` for an extra server. */
function nameArgument({ extra }: ModuleCall): readonly [string, string] {
  return ["name", extra === undefined ? "var.app_name" : `"\${var.app_name}-${extra}"`];
}

/** The web's CIDRs, only on the VM that serves the web (not on an extra server). */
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

/** The wanted firewall in a `terraform_data.firewall`'s `input`, as far as the plan knows it. */
function wantedFirewall(resource: PlannedResourceJson): Record<string, unknown> {
  return isRecord(resource.values.input) ? resource.values.input : {};
}

/**
 * The wanted VM firewall's rules, in the Hetzner rule shape: one rule per port (none means every
 * port), its IPv4 and IPv6 sources together. A loopback sentinel (`127.0.0.1/32`, `::1/128`) stands
 * for a family with no network; the connector never writes it, and it opens nothing.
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

/** SecOps checks of a plan's Proxmox VE VM and the VM firewall the connector applies. */
const SECOPS: ProviderSecOps = {
  noun: "VM",
  sshKeyAttribute: "initialization.user_account.keys",
  rules: inboundRules,
  attached: (server, firewalls) => {
    const vmId = server.values.vm_id;
    const id = typeof vmId === "number" || typeof vmId === "string" ? String(vmId) : "";
    const prefix = modulePrefix(configAddress(server.address));
    return firewalls.some(
      (firewall) =>
        (id !== "" && strings(wantedFirewall(firewall).server_ids).includes(id)) ||
        modulePrefix(configAddress(firewall.address)) === prefix,
    );
  },
  attachedText:
    "The VM has OpsCrew's Proxmox VE VM firewall. It works only while the datacenter firewall is on; the firewall OpsCrew's host plan sets up on the VM itself is the one that always applies.",
  unattachedText:
    "No Proxmox VE VM firewall lists this VM, so only the firewall OpsCrew's host plan sets up on the VM protects it. Add OpsCrew's VM firewall to the module.",
  keylessText:
    "The VM has no SSH key in its cloud-init drive, so OpsCrew can't log in to set it up. Add the admin key.",
  backupsText: "OpsCrew snapshots cover the app's data on Proxmox VE.",
};

/**
 * Proxmox VE: a VM cloned from the user's template on their own node, by a plan approved by its
 * hash, then set up as a server the user owns by the own-server host plans (ADR 0029, D15).
 */
type BuiltInProviderDefinition = CloudProviderDefinition & {
  texts: CloudProviderDefinition["texts"] & {
    init: CloudProviderDefinition["texts"]["init"] & { tokenSteps: string };
  };
};

export const definition: BuiltInProviderDefinition = {
  contractVersion: 1,
  id: declaration.id,
  displayName: "Proxmox VE",
  name: "Proxmox VE",
  serverNoun: "VM",
  sizeNoun: "size",
  consoleUrl: "https://pve.proxmox.com/pve-docs/chapter-pve-gui.html",
  accountUrl: "https://pve.proxmox.com/pve-docs/chapter-pveum.html",
  signupUrl: "https://www.proxmox.com/en/downloads",
  pricingUrl: "https://www.proxmox.com/en/products/proxmox-virtual-environment/pricing",
  credentials: {
    envVars: PROXMOX_CREDENTIALS.envVars,
    labels: {
      [PROXMOX_ENV.endpoint]: "Proxmox VE node address (https://<host>:8006)",
      [PROXMOX_ENV.apiToken]: "Proxmox VE API token (USER@REALM!TOKENID=SECRET)",
    },
    mode: "all",
    createUrl: TOKEN_GUIDE,
    tokenRules: declaration.credentials.redaction.map(({ id, pattern, sample }) => ({
      id,
      title: "Proxmox VE API token",
      severity: "critical",
      pattern: new RegExp(pattern.source, pattern.flags),
      description:
        "A Proxmox VE API token is written in this file. With its rights it can create, change and delete VMs on your Proxmox VE node.",
      sample,
    })),
    envPrefixes: declaration.credentials.envPrefixes,
    apiPattern: /api2\/json|proxmox_virtual_environment|PVEAPIToken/i,
  },
  connector: (deps) => proxmoxConnector(deps),
  regions: {
    // The VM goes on the node that holds the template, wherever the user's region is.
    locations: {
      "eu-central": [PROXMOX_LOCATION],
      "eu-north": [PROXMOX_LOCATION],
      "us-east": [PROXMOX_LOCATION],
      "us-west": [PROXMOX_LOCATION],
      "ap-southeast": [PROXMOX_LOCATION],
    },
    locationNames: { [PROXMOX_LOCATION]: "the Proxmox VE node that holds your template" },
    notes: {},
    // Where the user's node is is unknown, as an own server's is (ADR 0029, D15).
    coordinates: {},
  },
  offering: {
    // No price: every amount is 0 and is never shown for a server the user owns.
    currency: "EUR",
    billing: { model: "monthly", setupFee: false },
    defaultImage: declaration.defaultImage,
    backupPercent: 0,
    providerBackups: false,
    backupsOutliveServer: false,
    snapshots: { kind: "included" },
    serverSnapshotsOutliveServer: false,
    deleteProtection: false,
    resize: true,
    offAfterRefusedResize: false,
    removal: { kind: "delete" },
    unavailable: /not enough memory|out of memory|no space left|insufficient (?:memory|space)/i,
    serverLimit: NEVER,
  },
  terraform: {
    provider: { name: "proxmox", source: "bpg/proxmox", version: "= 0.125.1" },
    serverResourceType: "proxmox_virtual_environment_vm",
    firewallResourceType: "terraform_data.firewall",
    connectorFirewall: true,
    connectorBackups: false,
    connectorRemoval: false,
    homeCacheFiles: [],
    mirroredAttributes: {},
    lifecycleIgnored: ["initialization", "clone"],
    module: { name: "proxmox-vm", files: MODULE_FILES },
    credentialsComment: `Endpoint and API token from the ${PROXMOX_ENV.endpoint} and ${PROXMOX_ENV.apiToken} environment variables (never stored in files or state).`,
    deleteProtectionVariable: false,
    descriptions: {
      location: `Always ${PROXMOX_LOCATION}: the Proxmox VE node that holds your template.`,
      serverType: "Proxmox VE VM size c<cores>-m<GiB>-d<GiB>, for example c2-m4-d40.",
      backups:
        "Proxmox VE backup jobs are not turned on by OpsCrew; always false (OpsCrew snapshots cover the data).",
    },
    // The created server's address, gateway and admin key are the own root's variables, passed
    // only as TF_VAR_* from .opscrew/server.json (074 design 5).
    moduleArguments: (call) => [
      nameArgument(call),
      ["server_type", `var.${call.prefix}server_type`],
      ["image", `var.${call.prefix}image`],
      ["address", "var.created_address"],
      ["gateway", "var.created_gateway"],
      ["admin_ssh_public_key", "var.admin_ssh_public_key"],
      ["deploy_ssh_public_key", "var.deploy_ssh_public_key"],
      ["ssh_allowed_cidrs", "var.ssh_allowed_cidrs"],
      ...httpArguments(call),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not JavaScript.
      ["app_tag", '"opscrew-app-${var.app_name}"'],
    ],
    // The key goes into the clone's cloud-init drive: there is no SSH-key resource to share.
    extraShared: { resources: [], sshKeyId: "var.deploy_ssh_public_key" },
  },
  texts: {
    resizeOffline:
      "The app is offline about a minute while Proxmox VE restarts the VM with its new cores and memory; a disk only grows, and the VM's address stays the same",
    rotate: {
      deleteToken: `${WEB_UI} (Datacenter → Permissions → API Tokens), or \`pveum user token remove opscrew@pve opscrew\``,
    },
    interview: {
      label: "Proxmox VE",
      hint: "a VM on your own Proxmox VE node, cloned from your template; no price, uses your own hardware",
    },
    design: { summaryNoun: "Proxmox VE VM", titleSuffix: " on Proxmox VE" },
    init: {
      fix: `Create OpsCrew's user, role and API token on your node (${PROXMOX_SETUP_COMMANDS.map((c) => `\`${c}\``).join(", then ")}). ${ENV_HINT}.`,
      tokenSteps: `Create OpsCrew's user, role and API token on your Proxmox VE node (see ${TOKEN_GUIDE}): add user opscrew@pve, create the OpsCrew role with the pool, clone, storage, bridge and node permissions, grant it on /pool/opscrew, and create the API token (opscrew@pve!opscrew) with privilege separation off. Copy your node's https:// address (port 8006) and the full token value.`,
      scopeNote: "",
    },
    runbook: {
      serverLabel: (type) => `Proxmox VE VM ${type} on your node`,
      console: "the Proxmox VE web interface",
      backupsOnDatabaseCell: "snapshots with `opscrew snapshot`",
      backupsOn:
        "OpsCrew turns on no Proxmox VE backup jobs; its own snapshots (`opscrew snapshot`) cover the app's data and keep an encrypted copy off the VM.",
      cloudFirewall: `the Proxmox VE VM firewall (only while the datacenter firewall is on: \`${PROXMOX_DATACENTER_FIREWALL_COMMAND}\`)`,
      deletes: (app) =>
        `the VM tagged \`opscrew-app-${app}\` with its disks and snapshots, and OpsCrew's rules in its VM firewall`,
      connectNote: [
        "- **Your own hardware:** OpsCrew cloned this VM from your template on your Proxmox VE node and set it up as a server you own, over SSH.",
      ],
      snapshotReason: "the app keeps data on the VM",
      snapshotFirst: [
        "OpsCrew offers its own snapshot of the data first,",
        "  with its encrypted copy off the VM. Deleting the VM deletes its Proxmox VE snapshots with it, so OpsCrew's",
        "  off-server copy is the one that stays.",
      ],
      noSnapshot: [
        "- **Snapshot:** this app keeps no database on the VM, so OpsCrew does not offer a snapshot before deleting it.",
        "  Deleting the VM deletes its Proxmox VE snapshots with it.",
      ],
      deleteProtectionNote: [],
      whatRemains: (image, folder, workflowPath) => [
        "- **What remains:** your node with its template, the `opscrew` pool and OpsCrew's user and API token (remove",
        `  them with \`pveum\` when you no longer need them), the container images in GitHub Container Registry (\`${image}\`),`,
        `  and the files in this repository (\`${folder}/\` and \`${workflowPath}\`).`,
      ],
      hostKey: "the VM's host key",
    },
    destroy: {
      console: WEB_UI,
      snapshotRef: (id) => `Proxmox VE snapshot ${id}`,
      snapshotBilling: "no price: snapshots use your own storage and are deleted with the VM",
      snapshotBilled: "no price (your own storage), deleted with the VM",
      lookup: (app) => `tagged \`opscrew-app-${app}\` in the \`opscrew\` pool`,
      tokenHint: (command) => `${ENV_HINT}, then run \`${command}\` again.`,
    },
    secops: SECOPS,
  },
  samples: {
    location: PROXMOX_LOCATION,
    serverType: "c2-m4-d40",
    monthly: 0,
    pricesIncludeVat: false,
    server: { id: "100", status: "running" },
    newServer: { id: "101", ipv4: "198.51.100.30", ipv6: "2001:db8:30::1" },
    snapshotId: "100:opscrew-20261207-1200",
  },
};
