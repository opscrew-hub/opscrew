import type { FirewallApi, WantedFirewall, WantedFirewallRule } from "@opscrew/contracts";
import { OpsCrewError, plural } from "@opscrew/core";
import { z } from "zod";
import type { ProxmoxClient } from "./client";

/** Prefix on every Proxmox VM firewall rule comment managed by OpsCrew. */
export const OPSCREW_FIREWALL_COMMENT_PREFIX = "opscrew:";

/** Single command shown to users who choose to enable Proxmox VE's datacenter firewall themselves. */
export const PROXMOX_DATACENTER_FIREWALL_COMMAND = "pvesh set /cluster/firewall/options -enable 1";

/** Plain-English note returned when Proxmox VE's datacenter firewall is disabled. */
export const PROXMOX_DATACENTER_FIREWALL_OFF_MESSAGE = `Proxmox VE's datacenter firewall is off, so OpsCrew left the VM's Proxmox firewall untouched; the VM's in-OS firewall from OpsCrew's host plan is active. To enable the hypervisor firewall yourself, run \`${PROXMOX_DATACENTER_FIREWALL_COMMAND}\`.`;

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

const ClusterVmSchema = z.object({
  vmid: z.number().int().positive(),
  node: z.string().min(1),
  type: z.string(),
  template: z.union([z.number(), z.boolean()]).optional(),
});

const VmConfigSchema = z.record(z.string(), z.unknown());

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

function parseVmId(raw: string): number {
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid Proxmox VE VM ID "${raw}": expected a positive integer VMID.`,
    );
  }
  return Number.parseInt(trimmed, 10);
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
    const v4 = [
      ...new Set(
        rule.ipv4.map((s) => s.trim()).filter((s) => s !== "" && !SENTINEL_SOURCES.has(s)),
      ),
    ].sort();
    const v6 = [
      ...new Set(
        rule.ipv6.map((s) => s.trim()).filter((s) => s !== "" && !SENTINEL_SOURCES.has(s)),
      ),
    ].sort();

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
  return options.enable === 1 || options.enable === true;
}

/**
 * Implements OpsCrew's {@link FirewallApi} for Proxmox VE VM firewalls (074 design 6, Decision 6).
 *
 * - Never writes under `/cluster/firewall` or `/nodes/{node}/firewall`.
 * - When the datacenter firewall is off, makes zero writes and returns a plain note + command.
 * - When on, enables the VM firewall (`DROP` in / `ACCEPT` out), enables `firewall=1` on the
 *   VM's NICs, and reconciles only `opscrew:`-commented rules, preserving all user rules.
 */
export function createProxmoxFirewallApi(client: ProxmoxClient): FirewallApi {
  async function locateVms(
    serverIds: readonly string[],
  ): Promise<Array<{ vmid: number; node: string }>> {
    const resources = await client.get(
      "/cluster/resources",
      z.array(ClusterVmSchema),
      "locate Proxmox VE VMs for firewall",
      { type: "vm" },
    );
    const byId = new Map(
      resources.filter((r) => r.type === "qemu").map((r) => [r.vmid, r.node] as const),
    );
    return serverIds.map((raw) => {
      const vmid = parseVmId(raw);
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
        const base = `/nodes/${encodeURIComponent(node)}/qemu/${vmid}`;

        // 1. VM firewall options: enable=1, policy_in=DROP, policy_out=ACCEPT.
        const currentOpts = await client.get(
          `${base}/firewall/options`,
          VmFirewallOptionsSchema,
          `read firewall options of VM ${vmid}`,
        );
        const optsMatch =
          (currentOpts.enable === 1 || currentOpts.enable === true) &&
          currentOpts.policy_in === "DROP" &&
          currentOpts.policy_out === "ACCEPT";
        if (!optsMatch) {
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
        const nicUpdates: Record<string, string> = {};
        for (const [key, val] of Object.entries(config)) {
          if (!/^net\d+$/.test(key) || typeof val !== "string") continue;
          if (!nicHasFirewall(val)) {
            nicUpdates[key] = withNicFirewallEnabled(val);
          }
        }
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
        const managed = existing.filter((r) =>
          (r.comment ?? "").startsWith(OPSCREW_FIREWALL_COMMENT_PREFIX),
        );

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
        const base = `/nodes/${encodeURIComponent(node)}/qemu/${vmid}`;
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

        if (
          !(opts.enable === 1 || opts.enable === true) ||
          opts.policy_in !== "DROP" ||
          opts.policy_out !== "ACCEPT"
        ) {
          diffs.push(
            `VM ${vmid} Proxmox firewall options differ (expected enabled with policy_in DROP and policy_out ACCEPT).`,
          );
        }

        for (const [key, val] of Object.entries(config)) {
          if (/^net\d+$/.test(key) && typeof val === "string" && !nicHasFirewall(val)) {
            diffs.push(`VM ${vmid} network device ${key} does not have firewall=1 enabled.`);
          }
        }

        const managed = existing.filter((r) =>
          (r.comment ?? "").startsWith(OPSCREW_FIREWALL_COMMENT_PREFIX),
        );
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

    async remove(name: string): Promise<boolean> {
      if (!(await isDatacenterFirewallEnabled(client))) {
        return false;
      }

      const targetComment = `${OPSCREW_FIREWALL_COMMENT_PREFIX}${name}`;
      const resources = await client.get(
        "/cluster/resources",
        z.array(ClusterVmSchema),
        `find Proxmox VE VMs for firewall "${name}" removal`,
        { type: "vm" },
      );

      let removedAny = false;
      for (const vm of resources) {
        if (vm.type !== "qemu" || vm.template === 1 || vm.template === true) continue;
        const base = `/nodes/${encodeURIComponent(vm.node)}/qemu/${vm.vmid}`;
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
