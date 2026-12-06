import type { FirewallApi, WantedFirewall, WantedFirewallRule } from "@opscrew/contracts";
import { OpsCrewError, plural } from "@opscrew/core";
import type {
  NetcupClient,
  NetcupFirewallPolicy,
  NetcupFirewallRule,
  NetcupServerInterface,
} from "./client";

/** Sentinel non-routable placeholders used in HCL so lists stay non-empty. Never emitted to SCP. */
const SENTINEL_SOURCES = new Set(["127.0.0.1/32", "::1/128"]);
const ANY_IPV4 = "0.0.0.0/0";
const ANY_IPV6 = "::/0";

/** Outbound protocols allowed when netcup's hypervisor firewall is active. */
const EGRESS_PROTOCOLS: readonly NetcupFirewallRule["protocol"][] = [
  "TCP",
  "UDP",
  "ICMP",
  "ICMPv6",
];

export function parseNetcupServerId(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Invalid netcup server ID "${raw}": expected a positive integer SCP server ID.`,
    );
  }
  const id = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Invalid netcup server ID "${raw}": expected a positive integer SCP server ID.`,
    );
  }
  return id;
}

/**
 * Maps OpsCrew's `WantedFirewallRule[]` into netcup SCP `FirewallRule[]`.
 *
 * Security invariant (critical):
 * netcup treats `sources: []` or `null` as **ANY IP** (`0.0.0.0/0` + `::/0`).
 * Therefore:
 * - Sentinel non-routable entries (`127.0.0.1/32`, `::1/128`) are stripped first.
 * - If a rule has zero remaining sources in both IPv4 and IPv6 (e.g., closed public SSH),
 *   **zero rules are emitted** — we NEVER emit `sources: []` for an allow rule unless the caller
 *   explicitly passed `0.0.0.0/0` or `::/0`!
 * - For `icmp`, IPv4 sources produce `ICMP` rules and IPv6 sources produce `ICMPv6` rules.
 * - Explicit `EGRESS` `ACCEPT` rules are appended so outbound traffic continues to work when the
 *   stateful hypervisor firewall is active.
 */
export function buildNetcupFirewallRules(
  wantedRules: readonly WantedFirewallRule[],
): NetcupFirewallRule[] {
  const out: NetcupFirewallRule[] = [];

  for (const rule of wantedRules) {
    const v4 = [
      ...new Set(rule.ipv4.map((s) => s.trim()).filter((s) => s && !SENTINEL_SOURCES.has(s))),
    ].sort();
    const v6 = [
      ...new Set(rule.ipv6.map((s) => s.trim()).filter((s) => s && !SENTINEL_SOURCES.has(s))),
    ].sort();

    if (v4.length === 0 && v6.length === 0) {
      // Closed rule (for example public SSH disabled): emit nothing so netcup's DROP_ALL blocks it.
      continue;
    }

    if (rule.protocol === "icmp") {
      if (v4.length > 0) {
        out.push({
          direction: "INGRESS",
          protocol: "ICMP",
          action: "ACCEPT",
          sources: v4.includes(ANY_IPV4) ? [ANY_IPV4] : v4,
        });
      }
      if (v6.length > 0) {
        out.push({
          direction: "INGRESS",
          protocol: "ICMPv6",
          action: "ACCEPT",
          sources: v6.includes(ANY_IPV6) ? [ANY_IPV6] : v6,
        });
      }
      continue;
    }

    const protocol = rule.protocol === "tcp" ? "TCP" : "UDP";
    const ports = [...new Set(rule.ports.map((p) => p.trim()).filter(Boolean))].sort();
    if (ports.length === 0) continue;

    const combinedSources = [
      ...(v4.includes(ANY_IPV4) ? [ANY_IPV4] : v4),
      ...(v6.includes(ANY_IPV6) ? [ANY_IPV6] : v6),
    ];

    for (const port of ports) {
      out.push({
        direction: "INGRESS",
        protocol,
        action: "ACCEPT",
        sources: combinedSources,
        destinationPorts: port,
      });
    }
  }

  for (const protocol of EGRESS_PROTOCOLS) {
    out.push({
      direction: "EGRESS",
      protocol,
      action: "ACCEPT",
    });
  }

  return out;
}

/** Stable comparison signature for a netcup firewall rule (ignoring description/order). */
function ruleKey(rule: NetcupFirewallRule): string {
  const sources = (rule.sources ?? [])
    .map((s) => s.trim())
    .filter(Boolean)
    .sort()
    .join(",");
  const dests = (rule.destinations ?? [])
    .map((d) => d.trim())
    .filter(Boolean)
    .sort()
    .join(",");
  const sport = (rule.sourcePorts ?? "").trim();
  const dport = (rule.destinationPorts ?? "").trim();
  return `${rule.direction}|${rule.action}|${rule.protocol}|s=${sources}|d=${dests}|sp=${sport}|dp=${dport}`;
}

function describeRule(rule: NetcupFirewallRule): string {
  const port = rule.destinationPorts ? `:${rule.destinationPorts}` : "";
  const src =
    rule.sources && rule.sources.length > 0 ? ` from ${rule.sources.join(", ")}` : " from any";
  return `${rule.direction} ${rule.action} ${rule.protocol}${port}${src}`;
}

function publicInterfaces(
  interfaces: readonly NetcupServerInterface[] | undefined,
): NetcupServerInterface[] {
  return (interfaces ?? []).filter((iface) => iface.vlanInterface !== true);
}

/**
 * netcup hypervisor firewalls via SCP REST API v1 (ADR 0029 D8):
 * - Manages a single user firewall policy named `wanted.name`.
 * - Attaches it (`active: true`) to every public interface of each server in `wanted.serverIds`
 *   (skipping private VLAN interfaces) and invokes `:reapply` whenever needed.
 * - Detects rule changes, inactive firewall, inconsistent state, or missing attachment as drift.
 */
export function netcupFirewallApi(client: NetcupClient): FirewallApi {
  async function findPolicy(name: string): Promise<NetcupFirewallPolicy | undefined> {
    const matches = (await client.listFirewallPolicies()).filter((p) => p.name === name);
    if (matches.length > 1) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `netcup SCP has ${matches.length} firewall policies named ${name}.`,
        {
          hint: "Delete or rename the duplicate policies in netcup's Server Control Panel, then try again.",
        },
      );
    }
    return matches[0];
  }

  function diffRules(
    actual: readonly NetcupFirewallRule[],
    expected: readonly NetcupFirewallRule[],
  ): { missing: NetcupFirewallRule[]; extra: NetcupFirewallRule[] } {
    const actualKeys = new Set(actual.map(ruleKey));
    const expectedKeys = new Set(expected.map(ruleKey));
    return {
      missing: expected.filter((r) => !actualKeys.has(ruleKey(r))),
      extra: actual.filter((r) => !expectedKeys.has(ruleKey(r))),
    };
  }

  return {
    async sync(wanted: WantedFirewall): Promise<string[]> {
      const expectedRules = buildNetcupFirewallRules(wanted.rules);
      const label = `netcup firewall policy ${wanted.name}`;
      const changes: string[] = [];

      let policy = await findPolicy(wanted.name);
      let policyRulesChanged = false;
      if (policy === undefined) {
        policy = await client.createFirewallPolicy({
          name: wanted.name,
          description: wanted.description,
          rules: expectedRules,
        });
        changes.push(`Created ${label} with ${plural(expectedRules.length, "rule")}.`);
      } else {
        const { missing, extra } = diffRules(policy.rules, expectedRules);
        const descriptionChanged = (policy.description ?? "") !== wanted.description;
        if (missing.length > 0 || extra.length > 0 || descriptionChanged) {
          policy = await client.updateFirewallPolicy(policy.id, {
            name: wanted.name,
            description: wanted.description,
            rules: expectedRules,
          });
          policyRulesChanged = true;
          changes.push(
            ...missing.map((r) => `Added ${describeRule(r)} to ${label}.`),
            ...extra.map((r) => `Removed ${describeRule(r)} from ${label}.`),
            ...(descriptionChanged ? [`Updated description of ${label}.`] : []),
          );
        }
      }

      for (const rawId of wanted.serverIds) {
        const serverId = parseNetcupServerId(rawId);
        const server = await client.getServer(serverId, true);
        const ifaces = publicInterfaces(server.serverLiveInfo?.interfaces);
        if (ifaces.length === 0) {
          throw new OpsCrewError(
            "PROVIDER_ERROR",
            `netcup server ${serverId} reported no public network interface to attach ${label}.`,
          );
        }
        for (const iface of ifaces) {
          const current = await client.getInterfaceFirewall(serverId, iface.mac);
          const hasExactPolicy =
            current.userPolicies.length === 1 &&
            current.userPolicies[0]?.id === policy.id &&
            current.copiedPolicies.length === 0;
          const isActive = current.active === true;

          if (!hasExactPolicy || !isActive) {
            const task = await client.setInterfaceFirewall(serverId, iface.mac, {
              userPolicies: [{ id: policy.id }],
              copiedPolicies: [],
              active: true,
            });
            if (task) {
              await client.waitForTask(task.uuid, `attaching ${label} to server ${serverId}`);
            }
            changes.push(`Attached and activated ${label} on server ${serverId} (${iface.mac}).`);
          } else if (policyRulesChanged || current.consistent === false) {
            const task = await client.reapplyInterfaceFirewall(serverId, iface.mac);
            if (task) {
              await client.waitForTask(task.uuid, `reapplying ${label} on server ${serverId}`);
            }
            changes.push(`Reapplied ${label} on server ${serverId} (${iface.mac}).`);
          }
        }
      }

      return changes;
    },

    async differences(wanted: WantedFirewall): Promise<string[]> {
      const expectedRules = buildNetcupFirewallRules(wanted.rules);
      const label = `netcup firewall policy ${wanted.name}`;
      const policy = await findPolicy(wanted.name);
      if (policy === undefined) {
        return [`netcup SCP has no firewall policy named ${wanted.name}.`];
      }

      const diffs: string[] = [];
      const { missing, extra } = diffRules(policy.rules, expectedRules);
      for (const r of missing) diffs.push(`${label} lacks rule ${describeRule(r)}.`);
      for (const r of extra) diffs.push(`${label} has an unexpected rule ${describeRule(r)}.`);
      if ((policy.description ?? "") !== wanted.description) {
        diffs.push(
          `The description of ${label} is "${policy.description ?? ""}", expected "${wanted.description}".`,
        );
      }

      for (const rawId of wanted.serverIds) {
        const serverId = parseNetcupServerId(rawId);
        const server = await client.getServer(serverId, true);
        for (const iface of publicInterfaces(server.serverLiveInfo?.interfaces)) {
          const current = await client.getInterfaceFirewall(serverId, iface.mac);
          const attached = current.userPolicies.some((p) => p.id === policy.id);
          if (!attached) {
            diffs.push(`Server ${serverId} (${iface.mac}) does not use ${label}.`);
          }
          if (current.active !== true) {
            diffs.push(`Firewall on server ${serverId} (${iface.mac}) is inactive.`);
          }
          if (current.consistent === false) {
            diffs.push(
              `Firewall on server ${serverId} (${iface.mac}) has unapplied policy changes.`,
            );
          }
        }
      }

      return diffs;
    },

    async remove(name: string): Promise<boolean> {
      const policy = await findPolicy(name);
      if (policy === undefined) return false;
      await client.deleteFirewallPolicy(policy.id);
      return true;
    },
  };
}
