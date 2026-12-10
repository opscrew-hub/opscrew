import type { FirewallApi, WantedFirewall, WantedFirewallRule } from "@opscrew/contracts";
import { OpsCrewError, plural } from "@opscrew/core";
import { z } from "zod";
import {
  isTemplate,
  listQemuVms,
  type ProxmoxClient,
  parseProxmoxVmId,
  VmConfigSchema,
  vmPath,
} from "./client";

/** Prefix on every Proxmox VM firewall rule comment managed by OpsCrew. */
export const OPSCREW_FIREWALL_COMMENT_PREFIX = "opscrew:";

/** Single command shown to users who choose to enable Proxmox VE's datacenter firewall themselves. */
export const PROXMOX_DATACENTER_FIREWALL_COMMAND = "pvesh set /cluster/firewall/options -enable 1";

/** Plain-English note returned when Proxmox VE's datacenter firewall is disabled. */
export const PROXMOX_DATACENTER_FIREWALL_OFF_MESSAGE = `Proxmox VE's datacenter firewall is off, so OpsCrew left the VM's Proxmox firewall untouched; the VM's in-OS firewall from OpsCrew's host plan is active. To enable the hypervisor firewall yourself, run \`${PROXMOX_DATACENTER_FIREWALL_COMMAND}\`.`;

/**
 * The note on a VM's firewall while Proxmox VE's datacenter firewall is off, for `opscrew drift`:
 * a fact, not a difference from the wanted firewall.
 */
export const PROXMOX_FIREWALL_OFF_NOTE = `Proxmox VE's own firewall is off (its datacenter firewall), so the VM's Proxmox firewall rules from OpsCrew don't apply; the firewall OpsCrew's host plan set up on the VM still protects it. To turn Proxmox VE's on, run \`${PROXMOX_DATACENTER_FIREWALL_COMMAND}\`.`;

/** Sentinel non-routable placeholders used in HCL so lists stay non-empty. Never emitted to Proxmox. */
const SENTINEL_SOURCES = new Set(["127.0.0.1/32", "::1/128"]);

/** One Proxmox VE VM firewall rule sent to `/nodes/{node}/qemu/{vmid}/firewall/rules`. */
export interface ProxmoxFirewallRuleInput {
  type: "in";
  action: "ACCEPT";
  enable: 1;
  proto: "tcp" | "udp" | "icmp" | "ipv6-icmp";
  dport?: string;
  source: string;
  comment: string;
}

const ClusterFirewallOptionsSchema = z.object({
  enable: z.union([z.number(), z.boolean()]).optional(),
});

const VmFirewallOptionsSchema = z.object({
  enable: z.union([z.number(), z.boolean()]).optional(),
  policy_in: z.string().optional(),
  policy_out: z.string().optional(),
});

const ExistingProxmoxRuleSchema = z.object({
  pos: z.number().int().nonnegative(),
  type: z.string().optional(),
  action: z.string().optional(),
  enable: z.union([z.number(), z.boolean()]).optional(),
  proto: z.string().optional(),
  dport: z.union([z.string(), z.number()]).optional(),
  source: z.string().optional(),
  comment: z.string().optional(),
});
type ExistingProxmoxRule = z.infer<typeof ExistingProxmoxRuleSchema>;

/** True for Proxmox's `enable` flag set (`1` or `true`). */
function isOn(enable: number | boolean | undefined): boolean {
  return enable === 1 || enable === true;
}

/** True when the VM firewall is on with OpsCrew's policies (`DROP` in, `ACCEPT` out). */
function vmFirewallReady(options: z.output<typeof VmFirewallOptionsSchema>): boolean {
  return isOn(options.enable) && options.policy_in === "DROP" && options.policy_out === "ACCEPT";
}

/** True for a rule OpsCrew manages (its comment starts with `opscrew:`). */
function isManaged(rule: ExistingProxmoxRule): boolean {
  return (rule.comment ?? "").startsWith(OPSCREW_FIREWALL_COMMENT_PREFIX);
}

/** `sources` trimmed, deduplicated and sorted, without blanks or the sentinel placeholders. */
function realSources(sources: readonly string[]): string[] {
  const kept = sources.map((s) => s.trim()).filter((s) => s !== "" && !SENTINEL_SOURCES.has(s));
  return [...new Set(kept)].sort();
}

/**
 * Maps OpsCrew's {@link WantedFirewallRule} list to Proxmox VE VM inbound rules marked with
 * `comment = "opscrew:<firewallName>"`.
 *
 * Security invariant: sentinel addresses (`127.0.0.1/32`, `::1/128`) are stripped before emitting
 * rules. A family with only a sentinel produces NO rule (never an open rule with empty `source`).
 */
export function buildProxmoxFirewallRules(
  firewallName: string,
  wantedRules: readonly WantedFirewallRule[],
): ProxmoxFirewallRuleInput[] {
  const comment = `${OPSCREW_FIREWALL_COMMENT_PREFIX}${firewallName}`;
  const out: ProxmoxFirewallRuleInput[] = [];

  for (const rule of wantedRules) {
    const v4 = realSources(rule.ipv4);
    const v6 = realSources(rule.ipv6);

    if (v4.length === 0 && v6.length === 0) continue;

    if (rule.protocol === "icmp") {
      for (const source of v4) {
        out.push({ type: "in", action: "ACCEPT", enable: 1, proto: "icmp", source, comment });
      }
      for (const source of v6) {
        out.push({ type: "in", action: "ACCEPT", enable: 1, proto: "ipv6-icmp", source, comment });
      }
      continue;
    }

    const ports = [...new Set(rule.ports.map((p) => p.trim()).filter(Boolean))].sort();
    if (ports.length === 0) continue;

    for (const dport of ports) {
      for (const source of [...v4, ...v6]) {
        out.push({
          type: "in",
          action: "ACCEPT",
          enable: 1,
          proto: rule.protocol,
          dport,
          source,
          comment,
        });
      }
    }
  }

  return out;
}

/** Stable comparison key for one Proxmox firewall rule (type, action, enable, proto, dport, source). */
function ruleSignature(rule: {
  type?: string;
  action?: string;
  enable?: number | boolean;
  proto?: string;
  dport?: string | number;
  source?: string;
}): string {
  const enabled = rule.enable === 0 || rule.enable === false ? "0" : "1";
  return [
    (rule.type ?? "").toLowerCase(),
    (rule.action ?? "").toUpperCase(),
    enabled,
    (rule.proto ?? "").toLowerCase(),
    rule.dport === undefined ? "" : String(rule.dport).trim(),
    (rule.source ?? "").trim(),
  ].join("|");
}

/** True when a Proxmox NIC string (`net0`, `net1`, ...) has `firewall=1` enabled. */
function nicHasFirewall(value: string): boolean {
  return /(?:^|,)firewall=1(?:,|$)/.test(value);
}

/** The VM's NICs (`net0`, `net1`, ...) whose `firewall=1` is not set, with their values. */
function nicsWithoutFirewall(config: Record<string, unknown>): [string, string][] {
  return Object.entries(config).filter(
    (entry): entry is [string, string] =>
      /^net\d+$/.test(entry[0]) && typeof entry[1] === "string" && !nicHasFirewall(entry[1]),
  );
}

/** Returns `value` with `firewall=1` added or flipped from `firewall=0`. */
function withNicFirewallEnabled(value: string): string {
  if (/(?:^|,)firewall=0(?:,|$)/.test(value)) {
    return value.replace(/(^|,)firewall=0(,|$)/, "$1firewall=1$2");
  }
  if (nicHasFirewall(value)) return value;
  return `${value},firewall=1`;
}

/** Reads whether Proxmox VE's datacenter firewall is currently enabled (read-only). */
export async function isDatacenterFirewallEnabled(client: ProxmoxClient): Promise<boolean> {
  const options = await client.get(
    "/cluster/firewall/options",
    ClusterFirewallOptionsSchema,
    "read Proxmox VE datacenter firewall state",
  );
  return isOn(options.enable);
}

/**
 * Implements OpsCrew's {@link FirewallApi} for Proxmox VE VM firewalls (074 design 6, Decision 6).
 *
 * - Never writes under `/cluster/firewall` or `/nodes/{node}/firewall`.
 * - When the datacenter firewall is off, makes zero writes and returns a plain note + command,
 *   and `notes` says so (no difference).
 * - When on, enables the VM firewall (`DROP` in / `ACCEPT` out), enables `firewall=1` on the
 *   VM's NICs, and reconciles only `opscrew:`-commented rules, preserving all user rules.
 */
export function createProxmoxFirewallApi(client: ProxmoxClient): FirewallApi {
  async function locateVms(
    serverIds: readonly string[],
  ): Promise<Array<{ vmid: number; node: string }>> {
    const vms = await listQemuVms(client, "locate Proxmox VE VMs for firewall");
    const byId = new Map(vms.map((r) => [r.vmid, r.node] as const));
    return serverIds.map((raw) => {
      const vmid = parseProxmoxVmId(raw);
      const node = byId.get(vmid);
      if (node === undefined) {
        throw new OpsCrewError("PROVIDER_ERROR", `Proxmox VE VM ${vmid} was not found.`);
      }
      return { vmid, node };
    });
  }

  return {
    async sync(wanted: WantedFirewall): Promise<string[]> {
      if (!(await isDatacenterFirewallEnabled(client))) {
        return [PROXMOX_DATACENTER_FIREWALL_OFF_MESSAGE];
      }

      const targets = await locateVms(wanted.serverIds);
      const desired = buildProxmoxFirewallRules(wanted.name, wanted.rules);
      const desiredBySig = new Map<string, ProxmoxFirewallRuleInput>();
      for (const rule of desired) desiredBySig.set(ruleSignature(rule), rule);

      const changes: string[] = [];

      for (const { vmid, node } of targets) {
        const base = vmPath(node, vmid);

        // 1. VM firewall options: enable=1, policy_in=DROP, policy_out=ACCEPT.
        const currentOpts = await client.get(
          `${base}/firewall/options`,
          VmFirewallOptionsSchema,
          `read firewall options of VM ${vmid}`,
        );
        if (!vmFirewallReady(currentOpts)) {
          await client.put(
            `${base}/firewall/options`,
            z.unknown(),
            `enable VM ${vmid} firewall (policy_in DROP, policy_out ACCEPT)`,
            { enable: 1, policy_in: "DROP", policy_out: "ACCEPT" },
          );
          changes.push(
            `Enabled Proxmox VM firewall on VM ${vmid} (inbound DROP, outbound ACCEPT).`,
          );
        }

        // 2. Ensure each NIC on the VM has firewall=1.
        const config = await client.get(
          `${base}/config`,
          VmConfigSchema,
          `read network devices of VM ${vmid}`,
        );
        const nicUpdates = Object.fromEntries(
          nicsWithoutFirewall(config).map(([key, val]) => [key, withNicFirewallEnabled(val)]),
        );
        if (Object.keys(nicUpdates).length > 0) {
          await client.put(
            `${base}/config`,
            z.unknown(),
            `enable firewall flag on VM ${vmid} network interfaces`,
            nicUpdates,
          );
          changes.push(
            `Enabled firewall=1 on ${Object.keys(nicUpdates).sort().join(", ")} of VM ${vmid}.`,
          );
        }

        // 3. Reconcile only opscrew:-commented rules; preserve all user rules.
        const existing = await client.get(
          `${base}/firewall/rules`,
          z.array(ExistingProxmoxRuleSchema),
          `list firewall rules of VM ${vmid}`,
        );
        const managed = existing.filter(isManaged);

        const keptSigs = new Set<string>();
        const toDelete: ExistingProxmoxRule[] = [];
        for (const rule of managed) {
          const sig = ruleSignature(rule);
          if (desiredBySig.has(sig) && !keptSigs.has(sig)) {
            keptSigs.add(sig);
          } else {
            toDelete.push(rule);
          }
        }

        const toAdd = desired.filter((rule) => !keptSigs.has(ruleSignature(rule)));

        // Delete in descending pos order so earlier deletions never shift remaining indices.
        for (const rule of [...toDelete].sort((a, b) => b.pos - a.pos)) {
          await client.delete(
            `${base}/firewall/rules/${rule.pos}`,
            z.unknown(),
            `remove obsolete OpsCrew firewall rule ${rule.pos} on VM ${vmid}`,
          );
        }
        for (const rule of toAdd) {
          await client.post(
            `${base}/firewall/rules`,
            z.unknown(),
            `add OpsCrew firewall rule (${rule.proto}${rule.dport ? `/${rule.dport}` : ""}) on VM ${vmid}`,
            { ...rule },
          );
        }

        if (toAdd.length > 0 || toDelete.length > 0) {
          const parts: string[] = [];
          if (toAdd.length > 0) parts.push(`added ${plural(toAdd.length, "rule")}`);
          if (toDelete.length > 0) parts.push(`removed ${plural(toDelete.length, "rule")}`);
          changes.push(`Updated Proxmox VM firewall rules on VM ${vmid} (${parts.join(", ")}).`);
        }
      }

      return changes;
    },

    async differences(wanted: WantedFirewall): Promise<string[]> {
      if (!(await isDatacenterFirewallEnabled(client))) {
        return [];
      }

      const targets = await locateVms(wanted.serverIds);
      const desired = buildProxmoxFirewallRules(wanted.name, wanted.rules);
      const desiredSigs = new Set(desired.map((r) => ruleSignature(r)));
      const diffs: string[] = [];

      for (const { vmid, node } of targets) {
        const base = vmPath(node, vmid);
        const [opts, config, existing] = await Promise.all([
          client.get(
            `${base}/firewall/options`,
            VmFirewallOptionsSchema,
            `read firewall options of VM ${vmid}`,
          ),
          client.get(`${base}/config`, VmConfigSchema, `read network devices of VM ${vmid}`),
          client.get(
            `${base}/firewall/rules`,
            z.array(ExistingProxmoxRuleSchema),
            `list firewall rules of VM ${vmid}`,
          ),
        ]);

        if (!vmFirewallReady(opts)) {
          diffs.push(
            `VM ${vmid} Proxmox firewall options differ (expected enabled with policy_in DROP and policy_out ACCEPT).`,
          );
        }

        for (const [key] of nicsWithoutFirewall(config)) {
          diffs.push(`VM ${vmid} network device ${key} does not have firewall=1 enabled.`);
        }

        const managed = existing.filter(isManaged);
        const managedSigs = new Set(managed.map((r) => ruleSignature(r)));
        const missingCount = [...desiredSigs].filter((s) => !managedSigs.has(s)).length;
        const extraCount = managed.filter((r) => !desiredSigs.has(ruleSignature(r))).length;
        const duplicateCount = managed.length - managedSigs.size;

        if (missingCount > 0 || extraCount > 0 || duplicateCount > 0) {
          diffs.push(
            `VM ${vmid} OpsCrew firewall rules differ (${missingCount} missing, ${extraCount + duplicateCount} extra).`,
          );
        }
      }

      return diffs;
    },

    async notes(): Promise<string[]> {
      return (await isDatacenterFirewallEnabled(client)) ? [] : [PROXMOX_FIREWALL_OFF_NOTE];
    },

    async remove(name: string): Promise<boolean> {
      if (!(await isDatacenterFirewallEnabled(client))) {
        return false;
      }

      const targetComment = `${OPSCREW_FIREWALL_COMMENT_PREFIX}${name}`;
      const vms = await listQemuVms(client, `find Proxmox VE VMs for firewall "${name}" removal`);

      let removedAny = false;
      for (const vm of vms) {
        if (isTemplate(vm)) continue;
        const base = vmPath(vm.node, vm.vmid);
        const existing = await client.get(
          `${base}/firewall/rules`,
          z.array(ExistingProxmoxRuleSchema),
          `list firewall rules of VM ${vm.vmid}`,
        );
        const matching = existing
          .filter((r) => r.comment === targetComment)
          .sort((a, b) => b.pos - a.pos);

        for (const rule of matching) {
          await client.delete(
            `${base}/firewall/rules/${rule.pos}`,
            z.unknown(),
            `remove OpsCrew firewall rule ${rule.pos} on VM ${vm.vmid}`,
          );
          removedAny = true;
        }
      }

      return removedAny;
    },
  };
}
