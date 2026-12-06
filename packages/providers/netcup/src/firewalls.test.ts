import type { FetchLike, WantedFirewall } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import {
  NETCUP_API_URL,
  NETCUP_TOKEN_URL,
  NetcupClient,
  type NetcupFirewallPolicy,
  type NetcupServerFirewall,
} from "./client";
import { buildNetcupFirewallRules, netcupFirewallApi } from "./firewalls";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("buildNetcupFirewallRules (empty-source security invariants)", () => {
  it("NEVER emits a TCP/22 rule with empty sources when SSH is closed or sentinel-only", () => {
    const rules = buildNetcupFirewallRules([
      // Closed SSH expressed as empty arrays
      { protocol: "tcp", ports: ["22"], ipv4: [], ipv6: [] },
      // Closed SSH expressed with HCL non-routable sentinel placeholders
      { protocol: "tcp", ports: ["22"], ipv4: ["127.0.0.1/32"], ipv6: ["::1/128"] },
      // Public web ports
      { protocol: "tcp", ports: ["80", "443"], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
    ]);

    const ingress = rules.filter((r) => r.direction === "INGRESS");
    expect(ingress.find((r) => r.destinationPorts === "22")).toBeUndefined();
    expect(ingress).toEqual([
      {
        direction: "INGRESS",
        protocol: "TCP",
        action: "ACCEPT",
        sources: ["0.0.0.0/0", "::/0"],
        destinationPorts: "443",
      },
      {
        direction: "INGRESS",
        protocol: "TCP",
        action: "ACCEPT",
        sources: ["0.0.0.0/0", "::/0"],
        destinationPorts: "80",
      },
    ]);

    // Every INGRESS ACCEPT rule MUST carry explicit non-empty sources!
    for (const r of ingress) {
      expect(r.sources && r.sources.length > 0).toBe(true);
    }

    // Explicit EGRESS ACCEPT rules are present for all four protocols.
    const egress = rules.filter((r) => r.direction === "EGRESS");
    expect(egress.map((r) => r.protocol)).toEqual(["TCP", "UDP", "ICMP", "ICMPv6"]);
  });

  it("splits ICMP into ICMP (IPv4) and ICMPv6 (IPv6) and strips sentinel placeholders", () => {
    const rules = buildNetcupFirewallRules([
      { protocol: "tcp", ports: ["22"], ipv4: ["203.0.113.10/32"], ipv6: ["::1/128"] },
      { protocol: "udp", ports: ["51820"], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
      { protocol: "icmp", ports: [], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
    ]);

    const ingress = rules.filter((r) => r.direction === "INGRESS");
    expect(ingress).toEqual([
      {
        direction: "INGRESS",
        protocol: "TCP",
        action: "ACCEPT",
        sources: ["203.0.113.10/32"],
        destinationPorts: "22",
      },
      {
        direction: "INGRESS",
        protocol: "UDP",
        action: "ACCEPT",
        sources: ["0.0.0.0/0", "::/0"],
        destinationPorts: "51820",
      },
      {
        direction: "INGRESS",
        protocol: "ICMP",
        action: "ACCEPT",
        sources: ["0.0.0.0/0"],
      },
      {
        direction: "INGRESS",
        protocol: "ICMPv6",
        action: "ACCEPT",
        sources: ["::/0"],
      },
    ]);
  });
});

describe("netcupFirewallApi sync, drift detection, VLAN skipping, and remove", () => {
  it("creates policy, attaches only to public interfaces (skipping VLAN), detects drift, reapplies, and removes", async () => {
    let policies: NetcupFirewallPolicy[] = [];
    let ifaceFirewall: NetcupServerFirewall = {
      copiedPolicies: [],
      userPolicies: [],
      active: false,
      consistent: true,
    };
    const calls: string[] = [];

    const fakeFetch: FetchLike = async (url, init) => {
      const method = init?.method ?? "GET";
      const path = String(url).replace(NETCUP_API_URL, "");
      if (String(url) === NETCUP_TOKEN_URL) {
        return jsonResponse({ access_token: "access-tok", expires_in: 300 });
      }
      calls.push(`${method} ${path}`);

      if (method === "GET" && path === "/api/v1/users/7/firewall-policies") {
        return jsonResponse(policies);
      }
      if (method === "POST" && path === "/api/v1/users/7/firewall-policies") {
        const body = JSON.parse(String(init?.body));
        const created: NetcupFirewallPolicy = { id: 101, ...body };
        policies = [created];
        return jsonResponse(created, 201);
      }
      if (method === "PUT" && path === "/api/v1/users/7/firewall-policies/101") {
        const body = JSON.parse(String(init?.body));
        const updated: NetcupFirewallPolicy = { id: 101, ...body };
        policies = [updated];
        ifaceFirewall = { ...ifaceFirewall, userPolicies: [updated], consistent: false };
        return jsonResponse(updated);
      }
      if (method === "DELETE" && path === "/api/v1/users/7/firewall-policies/101") {
        policies = [];
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path === "/api/v1/servers/500?loadServerLiveInfo=true") {
        return jsonResponse({
          id: 500,
          name: "v20261206",
          serverLiveInfo: {
            state: "RUNNING",
            interfaces: [
              { mac: "aa:bb:cc:dd:ee:01", ipv4Addresses: ["198.51.100.10"], vlanInterface: false },
              { mac: "aa:bb:cc:dd:ee:02", vlanInterface: true, vlanId: 42 },
            ],
          },
        });
      }
      if (method === "GET" && path.includes("/interfaces/aa%3Abb%3Acc%3Add%3Aee%3A01/firewall")) {
        return jsonResponse(ifaceFirewall);
      }
      if (method === "PUT" && path.endsWith("/interfaces/aa%3Abb%3Acc%3Add%3Aee%3A01/firewall")) {
        const body = JSON.parse(String(init?.body));
        ifaceFirewall = {
          copiedPolicies: [],
          userPolicies: body.userPolicies
            .map((p: { id: number }) => policies.find((x) => x.id === p.id))
            .filter(
              (p: NetcupFirewallPolicy | undefined): p is NetcupFirewallPolicy => p !== undefined,
            ),
          active: body.active,
          consistent: true,
        };
        return jsonResponse({ uuid: "fw-attach-task", state: "PENDING" }, 202);
      }
      if (
        method === "POST" &&
        path.endsWith("/interfaces/aa%3Abb%3Acc%3Add%3Aee%3A01/firewall:reapply")
      ) {
        ifaceFirewall = { ...ifaceFirewall, consistent: true };
        return jsonResponse({ uuid: "fw-reapply-task", state: "PENDING" }, 202);
      }
      if (method === "GET" && path.startsWith("/api/v1/tasks/")) {
        return jsonResponse({ uuid: path.split("/").pop(), state: "FINISHED" });
      }
      return jsonResponse({ message: `unexpected ${method} ${path}` }, 404);
    };

    const client = new NetcupClient({
      credentials: { refreshToken: "tok-fw", userId: 7 },
      fetch: fakeFetch,
      sleep: async () => {},
    });
    const api = netcupFirewallApi(client);

    const wanted: WantedFirewall = {
      name: "myapp-firewall",
      description: "OpsCrew firewall for myapp.",
      serverIds: ["500"],
      rules: [
        { protocol: "tcp", ports: ["22"], ipv4: ["203.0.113.5/32"], ipv6: ["::1/128"] },
        { protocol: "tcp", ports: ["80", "443"], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
      ],
    };

    // Initial drift before sync
    expect(await api.differences(wanted)).toEqual([
      "netcup SCP has no firewall policy named myapp-firewall.",
    ]);

    // First sync creates policy and attaches ONLY to the public interface (never VLAN ee:02)
    const firstChanges = await api.sync(wanted);
    expect(firstChanges.length).toBeGreaterThanOrEqual(2);
    expect(calls.some((c) => c.includes("ee%3A02"))).toBe(false);
    expect(await api.differences(wanted)).toEqual([]);

    // Second sync with identical state is a no-op
    expect(await api.sync(wanted)).toEqual([]);

    // Simulate manual drift in SCP: an extra open SSH rule + unapplied change
    policies[0]?.rules.push({
      direction: "INGRESS",
      protocol: "TCP",
      action: "ACCEPT",
      sources: ["0.0.0.0/0"],
      destinationPorts: "22",
    });
    ifaceFirewall.consistent = false;

    const drift = await api.differences(wanted);
    expect(drift.some((d) => d.includes("unexpected rule"))).toBe(true);
    expect(drift.some((d) => d.includes("unapplied policy changes"))).toBe(true);

    // Re-sync updates policy AND invokes :reapply
    const repairChanges = await api.sync(wanted);
    expect(repairChanges.some((c) => c.includes("Reapplied"))).toBe(true);
    expect(calls.some((c) => c.includes("firewall:reapply"))).toBe(true);
    expect(await api.differences(wanted)).toEqual([]);

    // Remove deletes policy once, then returns false
    expect(await api.remove("myapp-firewall")).toBe(true);
    expect(await api.remove("myapp-firewall")).toBe(false);
  });
});
