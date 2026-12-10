import type { WantedFirewall } from "@opscrew/contracts";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { ProxmoxClient, parseProxmoxApiToken } from "./client";
import {
  buildProxmoxFirewallRules,
  createProxmoxFirewallApi,
  PROXMOX_DATACENTER_FIREWALL_COMMAND,
  PROXMOX_FIREWALL_OFF_NOTE,
} from "./firewalls";
import type { ProxmoxTransport, ProxmoxTransportRequest, ProxmoxTransportResponse } from "./tls";

const SAMPLE_TOKEN = fakeToken(
  "opscrew@pve!opscrew={{hex:8}}-{{hex:4}}-{{hex:4}}-{{hex:4}}-{{hex:12}}",
  "t7406",
);

interface RecordedRequest {
  method: string;
  path: string;
  body?: unknown;
}

interface FakeVmFirewallState {
  options: { enable?: number; policy_in?: string; policy_out?: string };
  config: Record<string, unknown>;
  rules: Array<{
    pos: number;
    type: string;
    action: string;
    enable?: number;
    proto?: string;
    dport?: string;
    source?: string;
    comment?: string;
  }>;
}

function makeFakeFirewallHarness(opts: {
  datacenterEnable: 0 | 1;
  vm?: Partial<FakeVmFirewallState>;
}) {
  const vmState: FakeVmFirewallState = {
    options: { enable: 0, policy_in: "ACCEPT", policy_out: "ACCEPT" },
    config: {
      name: "shop",
      net0: "virtio=AA:BB:CC:DD:EE:FF,bridge=vmbr0",
    },
    rules: [
      {
        pos: 0,
        type: "in",
        action: "ACCEPT",
        enable: 1,
        proto: "tcp",
        dport: "9100",
        source: "10.0.0.0/8",
        comment: "user-prometheus-rule",
      },
    ],
    ...opts.vm,
  };

  const calls: RecordedRequest[] = [];

  const transport: ProxmoxTransport = async (
    req: ProxmoxTransportRequest,
  ): Promise<ProxmoxTransportResponse> => {
    const u = new URL(req.url);
    const path = u.pathname.replace(/^\/api2\/json/, "");
    const body = req.body === undefined ? undefined : JSON.parse(req.body);
    calls.push({ method: req.method, path, ...(body === undefined ? {} : { body }) });

    const ok = (data: unknown): ProxmoxTransportResponse => ({
      status: 200,
      headers: { "content-type": "application/json" },
      text: JSON.stringify({ data }),
    });

    if (req.method === "GET" && path === "/cluster/firewall/options") {
      return ok({ enable: opts.datacenterEnable });
    }
    if (req.method === "GET" && path === "/cluster/resources") {
      return ok([{ vmid: 101, name: "shop", node: "pve1", type: "qemu", status: "running" }]);
    }
    if (path === "/nodes/pve1/qemu/101/config") {
      if (req.method === "GET") return ok(vmState.config);
      if (req.method === "PUT" && typeof body === "object" && body !== null) {
        Object.assign(vmState.config, body);
        return ok(null);
      }
    }
    if (path === "/nodes/pve1/qemu/101/firewall/options") {
      if (req.method === "GET") return ok(vmState.options);
      if (req.method === "PUT" && typeof body === "object" && body !== null) {
        Object.assign(vmState.options, body);
        return ok(null);
      }
    }
    if (path === "/nodes/pve1/qemu/101/firewall/rules") {
      if (req.method === "GET") {
        return ok(vmState.rules.map((r, idx) => ({ ...r, pos: idx })));
      }
      if (req.method === "POST" && typeof body === "object" && body !== null) {
        const rec = body as Record<string, unknown>;
        vmState.rules.unshift({
          pos: 0,
          type: String(rec.type ?? "in"),
          action: String(rec.action ?? "ACCEPT"),
          enable: typeof rec.enable === "number" ? rec.enable : 1,
          ...(rec.proto === undefined ? {} : { proto: String(rec.proto) }),
          ...(rec.dport === undefined ? {} : { dport: String(rec.dport) }),
          ...(rec.source === undefined ? {} : { source: String(rec.source) }),
          ...(rec.comment === undefined ? {} : { comment: String(rec.comment) }),
        });
        return ok(null);
      }
    }
    const delMatch = /^\/nodes\/pve1\/qemu\/101\/firewall\/rules\/(\d+)$/.exec(path);
    if (req.method === "DELETE" && delMatch) {
      const pos = Number(delMatch[1]);
      vmState.rules.splice(pos, 1);
      return ok(null);
    }

    return { status: 404, headers: {}, text: `unexpected ${req.method} ${path}` };
  };

  const client = new ProxmoxClient({
    endpoint: "https://pve.example.com:8006",
    token: parseProxmoxApiToken(SAMPLE_TOKEN),
    transport,
    sleep: async () => {},
  });

  const api = createProxmoxFirewallApi(client);

  function assertNoClusterOrNodeFirewallWrites() {
    const forbidden = calls.filter(
      (c) =>
        c.method !== "GET" &&
        (c.path.startsWith("/cluster/firewall") || /^\/nodes\/[^/]+\/firewall/.test(c.path)),
    );
    expect(forbidden).toEqual([]);
  }

  return { api, calls, vmState, assertNoClusterOrNodeFirewallWrites };
}

const SAMPLE_WANTED: WantedFirewall = {
  name: "opscrew-shop",
  description: "OpsCrew's firewall of shop.",
  serverIds: ["101"],
  rules: [
    { protocol: "tcp", ports: ["22"], ipv4: ["203.0.113.10/32"], ipv6: ["::1/128"] },
    { protocol: "tcp", ports: ["80", "443"], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
    { protocol: "icmp", ports: [], ipv4: ["0.0.0.0/0"], ipv6: ["::1/128"] },
  ],
};

describe("074 T7406: Proxmox VE VM firewall API", () => {
  it("strips sentinel addresses so a family with only a sentinel gets no rule (never an open rule)", () => {
    const mapped = buildProxmoxFirewallRules("opscrew-shop", [
      // IPv4-only SSH rule with IPv6 sentinel -> only IPv4 rule emitted.
      { protocol: "tcp", ports: ["22"], ipv4: ["203.0.113.10/32"], ipv6: ["::1/128"] },
      // Both families sentinels (e.g. closed SSH) -> ZERO rules emitted.
      { protocol: "tcp", ports: ["2222"], ipv4: ["127.0.0.1/32"], ipv6: ["::1/128"] },
      // IPv6-only ICMP with IPv4 sentinel -> only ipv6-icmp emitted.
      { protocol: "icmp", ports: [], ipv4: ["127.0.0.1/32"], ipv6: ["::/0"] },
    ]);

    expect(mapped).toEqual([
      {
        type: "in",
        action: "ACCEPT",
        enable: 1,
        proto: "tcp",
        dport: "22",
        source: "203.0.113.10/32",
        comment: "opscrew:opscrew-shop",
      },
      {
        type: "in",
        action: "ACCEPT",
        enable: 1,
        proto: "ipv6-icmp",
        source: "::/0",
        comment: "opscrew:opscrew-shop",
      },
    ]);
    expect(mapped.every((r) => r.source !== "127.0.0.1/32" && r.source !== "::1/128")).toBe(true);
    expect(mapped.some((r) => r.dport === "2222")).toBe(false);
  });

  it("syncs options, NIC firewall=1, and opscrew:-commented rules while preserving user rules, then reports zero differences", async () => {
    const h = makeFakeFirewallHarness({ datacenterEnable: 1 });

    // Before sync, differences reports options, NIC flag, and missing rules.
    const beforeDiff = await h.api.differences(SAMPLE_WANTED);
    expect(beforeDiff.length).toBeGreaterThan(0);

    const changes = await h.api.sync(SAMPLE_WANTED);
    expect(changes.length).toBeGreaterThan(0);
    expect(h.vmState.options).toEqual({ enable: 1, policy_in: "DROP", policy_out: "ACCEPT" });
    expect(h.vmState.config.net0).toContain("firewall=1");

    // User's own rule is untouched!
    expect(h.vmState.rules.some((r) => r.comment === "user-prometheus-rule")).toBe(true);
    // Exact wanted opscrew: rules exist (no IPv6 sentinel rule on port 22 or ICMP).
    const opscrewRules = h.vmState.rules.filter((r) => r.comment?.startsWith("opscrew:"));
    expect(opscrewRules).toHaveLength(6); // 22/v4 + 80/v4 + 80/v6 + 443/v4 + 443/v6 + icmp/v4

    // Second sync and differences are now completely in-place, and there is nothing to note.
    expect(await h.api.differences(SAMPLE_WANTED)).toEqual([]);
    expect(await h.api.notes?.(SAMPLE_WANTED)).toEqual([]);
    expect(await h.api.sync(SAMPLE_WANTED)).toEqual([]);

    // Updating wanted rules removes stale opscrew: rules and adds new ones without touching user rules.
    const updated: WantedFirewall = {
      ...SAMPLE_WANTED,
      rules: [{ protocol: "tcp", ports: ["443"], ipv4: ["0.0.0.0/0"], ipv6: ["::1/128"] }],
    };
    const updateChanges = await h.api.sync(updated);
    expect(updateChanges.length).toBeGreaterThan(0);
    expect(h.vmState.rules.filter((r) => r.comment?.startsWith("opscrew:"))).toHaveLength(1);
    expect(h.vmState.rules.some((r) => r.comment === "user-prometheus-rule")).toBe(true);

    // remove deletes only OpsCrew's rules and leaves user's rule intact.
    expect(await h.api.remove("opscrew-shop")).toBe(true);
    expect(h.vmState.rules.filter((r) => r.comment?.startsWith("opscrew:"))).toEqual([]);
    expect(h.vmState.rules.some((r) => r.comment === "user-prometheus-rule")).toBe(true);
    expect(await h.api.remove("opscrew-shop")).toBe(false);

    h.assertNoClusterOrNodeFirewallWrites();
  });

  it("makes zero writes when the datacenter firewall is off and returns the plain sentence and command", async () => {
    const h = makeFakeFirewallHarness({ datacenterEnable: 0 });

    const syncResult = await h.api.sync(SAMPLE_WANTED);
    expect(syncResult).toHaveLength(1);
    expect(syncResult[0]).toMatch(/datacenter firewall is off/i);
    expect(syncResult[0]).toContain(PROXMOX_DATACENTER_FIREWALL_COMMAND);

    expect(await h.api.differences(SAMPLE_WANTED)).toEqual([]);
    // Said as a note, never as a difference.
    expect(await h.api.notes?.(SAMPLE_WANTED)).toEqual([PROXMOX_FIREWALL_OFF_NOTE]);
    expect(PROXMOX_FIREWALL_OFF_NOTE).toContain("Proxmox VE's own firewall is off");
    expect(PROXMOX_FIREWALL_OFF_NOTE).toContain(PROXMOX_DATACENTER_FIREWALL_COMMAND);
    expect(await h.api.remove("opscrew-shop")).toBe(false);

    // ZERO non-GET requests anywhere!
    const writes = h.calls.filter((c) => c.method !== "GET");
    expect(writes).toEqual([]);
    h.assertNoClusterOrNodeFirewallWrites();
  });
});
