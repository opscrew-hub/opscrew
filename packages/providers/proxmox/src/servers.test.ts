import { OpsCrewError } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { ProxmoxClient, parseProxmoxApiToken } from "./client";
import { createProxmoxServerApi, parseProxmoxSnapshotId } from "./servers";
import type { ProxmoxTransport, ProxmoxTransportRequest, ProxmoxTransportResponse } from "./tls";

const SAMPLE_TOKEN = fakeToken(
  "opscrew@pve!opscrew={{hex:8}}-{{hex:4}}-{{hex:4}}-{{hex:4}}-{{hex:12}}",
  "t7405",
);

interface RecordedRequest {
  method: string;
  path: string;
  body?: unknown;
}

interface FakeCluster {
  vms: Array<{
    vmid: number;
    name: string;
    node: string;
    type: string;
    status: string;
    template?: number;
    tags?: string;
  }>;
  configs: Record<number, Record<string, unknown>>;
  storages: Record<string, Array<{ storage: string; type: string; content?: string }>>;
  snapshots: Record<
    number,
    Array<{ name: string; description?: string; snaptime?: number; vmstate?: number }>
  >;
  /** The guest agent's `network-get-interfaces` answer per VM; absent: the agent isn't running. */
  agent?: Record<number, unknown>;
  /** An error status the agent's route answers with per VM, such as 403 for a refused token. */
  agentStatus?: Record<number, number>;
}

/** One interface of the guest agent's answer, with its addresses. */
function agentInterface(name: string, addresses: Array<[type: "ipv4" | "ipv6", ip: string]>) {
  return {
    name,
    "hardware-address": "bc:24:11:00:00:01",
    "ip-addresses": addresses.map(([type, ip]) => ({
      "ip-address-type": type,
      "ip-address": ip,
      prefix: type === "ipv4" ? 24 : 64,
    })),
  };
}

function makeFakeServerHarness(overrides: Partial<FakeCluster> = {}) {
  const cluster: FakeCluster = {
    vms: [
      {
        vmid: 101,
        name: "shop",
        node: "pve1",
        type: "qemu",
        status: "running",
        tags: "opscrew;opscrew-app-shop",
      },
      {
        vmid: 102,
        name: "shop-staging",
        node: "pve1",
        type: "qemu",
        status: "running",
        tags: "opscrew;opscrew-app-shop-staging",
      },
      {
        vmid: 9000,
        name: "opscrew-ubuntu-2404",
        node: "pve1",
        type: "qemu",
        status: "stopped",
        template: 1,
        tags: "opscrew-template;opscrew-app-shop",
      },
    ],
    configs: {
      101: {
        name: "shop",
        scsi0: "local-lvm:vm-101-disk-0,size=40G",
        ide2: "local-lvm:vm-101-cloudinit,media=cdrom",
      },
      102: {
        name: "shop-staging",
        scsi0: "thick-lvm:vm-102-disk-0,size=40G",
      },
    },
    storages: {
      pve1: [
        { storage: "local-lvm", type: "lvmthin", content: "images,rootdir" },
        { storage: "thick-lvm", type: "lvm", content: "images" },
        { storage: "local-dir", type: "dir", content: "images,iso" },
      ],
    },
    snapshots: {
      101: [
        { name: "manual-user-snap", snaptime: 1_700_000_100 },
        { name: "opscrew-20261207-0800", snaptime: 1_796_630_400 },
        { name: "opscrew-20261206-0800", snaptime: 1_796_544_000 },
        { name: "current" },
      ],
    },
    ...overrides,
  };

  const calls: RecordedRequest[] = [];
  const upid = "UPID:pve1:0001:0002:67540000:qmsnapshot:101:opscrew@pve!opscrew:";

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

    if (req.method === "GET" && path === "/cluster/resources") return ok(cluster.vms);

    const cfgMatch = /^\/nodes\/([^/]+)\/qemu\/(\d+)\/config$/.exec(path);
    if (req.method === "GET" && cfgMatch) {
      return ok(cluster.configs[Number(cfgMatch[2])] ?? {});
    }

    const storageMatch = /^\/nodes\/([^/]+)\/storage$/.exec(path);
    if (req.method === "GET" && storageMatch) {
      return ok(cluster.storages[storageMatch[1] ?? ""] ?? []);
    }

    const snapListMatch = /^\/nodes\/([^/]+)\/qemu\/(\d+)\/snapshot$/.exec(path);
    if (req.method === "GET" && snapListMatch) {
      return ok(cluster.snapshots[Number(snapListMatch[2])] ?? []);
    }
    if (req.method === "POST" && snapListMatch) {
      return ok(upid);
    }

    const snapDelMatch = /^\/nodes\/([^/]+)\/qemu\/(\d+)\/snapshot\/([^/]+)$/.exec(path);
    if (req.method === "DELETE" && snapDelMatch) {
      return ok(upid);
    }

    const rollbackMatch = /^\/nodes\/([^/]+)\/qemu\/(\d+)\/snapshot\/([^/]+)\/rollback$/.exec(path);
    if (req.method === "POST" && rollbackMatch) {
      return ok(upid);
    }

    if (
      req.method === "POST" &&
      /^\/nodes\/[^/]+\/qemu\/\d+\/status\/(shutdown|start|reboot)$/.test(path)
    ) {
      return ok(upid);
    }

    const agentMatch = /^\/nodes\/([^/]+)\/qemu\/(\d+)\/agent\/network-get-interfaces$/.exec(path);
    if (req.method === "GET" && agentMatch) {
      const vmid = Number(agentMatch[2]);
      const status = cluster.agentStatus?.[vmid];
      if (status !== undefined) {
        return {
          status,
          headers: {},
          text: JSON.stringify({
            data: null,
            message: `Permission check failed (/vms/${vmid}, VM.GuestAgent.Audit)\n`,
          }),
        };
      }
      const answer = cluster.agent?.[vmid];
      if (answer === undefined) {
        // Proxmox VE's answer while the guest agent doesn't run.
        return {
          status: 500,
          headers: {},
          text: JSON.stringify({ data: null, message: "QEMU guest agent is not running\n" }),
        };
      }
      return ok(answer);
    }

    if (req.method === "GET" && /^\/nodes\/[^/]+\/tasks\/[^/]+\/status$/.test(path)) {
      return ok({ status: "stopped", exitstatus: "OK", upid });
    }

    return { status: 404, headers: {}, text: `unexpected ${req.method} ${path}` };
  };

  const client = new ProxmoxClient({
    endpoint: "https://pve.example.com:8006",
    token: parseProxmoxApiToken(SAMPLE_TOKEN),
    transport,
    sleep: async () => {},
    now: () => new Date("2026-12-07T07:30:00.000Z"),
  });

  const api = createProxmoxServerApi(client, {
    now: () => new Date("2026-12-07T07:30:00.000Z"),
  });

  return { api, calls };
}

describe("074 T7405: Proxmox VE servers and snapshots API", () => {
  it("finds app servers by exact tag opscrew-app-<app> across the cluster and excludes templates", async () => {
    const { api } = makeFakeServerHarness();
    const found = await api.findAppServers("shop");
    expect(found).toEqual([{ id: "101", name: "shop", status: "running" }]);
  });

  it("snapshots a VM without RAM, waits for the UPID task, and returns <vmid>:<snapname>", async () => {
    const { api, calls } = makeFakeServerHarness();
    const res = await api.snapshotServer("101", {
      name: "opscrew-20261207-0730",
      description: "Before upgrade",
      labels: { app: "shop" },
    });
    expect(res).toEqual({ snapshotId: "101:opscrew-20261207-0730" });

    const snapCall = calls.find(
      (c) => c.method === "POST" && c.path === "/nodes/pve1/qemu/101/snapshot",
    );
    expect(snapCall?.body).toEqual({
      snapname: "opscrew-20261207-0730",
      description: "Before upgrade",
      vmstate: 0,
    });
    expect(calls.some((c) => c.path.includes("/tasks/") && c.path.endsWith("/status"))).toBe(true);
  });

  it("refuses snapshotServer before the API call when the VM disk is on storage without snapshots", async () => {
    // Plain thick LVM storage (VM 102).
    const { api, calls } = makeFakeServerHarness();
    await expect(
      api.snapshotServer("102", {
        name: "opscrew-20261207-0730",
        description: "Test",
        labels: {},
      }),
    ).rejects.toThrow(/thick-lvm.*lvm.*does not support VM snapshots/i);
    expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/snapshot"))).toBe(false);

    // Raw image on file-based `dir` storage also refuses; `.qcow2` on `dir` succeeds.
    const rawHarness = makeFakeServerHarness({
      configs: {
        101: { scsi0: "local-dir:101/vm-101-disk-0.raw,size=20G" },
      },
    });
    await expect(
      rawHarness.api.snapshotServer("101", {
        name: "opscrew-20261207-0730",
        description: "Test",
        labels: {},
      }),
    ).rejects.toThrow(/qcow2/i);
    expect(rawHarness.calls.some((c) => c.method === "POST")).toBe(false);

    const qcow2Harness = makeFakeServerHarness({
      configs: {
        101: { scsi0: "local-dir:101/vm-101-disk-0.qcow2,size=20G" },
      },
    });
    const okRes = await qcow2Harness.api.snapshotServer("101", {
      name: "opscrew-20261207-0730",
      description: "qcow2 snapshot",
      labels: {},
    });
    expect(okRes.snapshotId).toBe("101:opscrew-20261207-0730");
  });

  it("lists only OpsCrew snapshots sorted oldest first with <vmid>:<snapname> ids", async () => {
    const { api } = makeFakeServerHarness();
    const list = await api.listSnapshots("101");
    expect(list).toEqual([
      {
        id: "101:opscrew-20261206-0800",
        createdAt: new Date(1_796_544_000 * 1000).toISOString(),
      },
      {
        id: "101:opscrew-20261207-0800",
        createdAt: new Date(1_796_630_400 * 1000).toISOString(),
      },
    ]);
  });

  it("deletes a snapshot and rolls back in place via rebuild while refusing invalid or cross-VM ids", async () => {
    const { api, calls } = makeFakeServerHarness();

    expect(parseProxmoxSnapshotId("101:opscrew-20261207-0800")).toEqual({
      vmid: 101,
      snapname: "opscrew-20261207-0800",
    });
    expect(() => parseProxmoxSnapshotId("101:manual-snap")).toThrow(OpsCrewError);
    expect(() => parseProxmoxSnapshotId("bad-id")).toThrow(OpsCrewError);

    await api.deleteSnapshot("101:opscrew-20261206-0800");
    expect(
      calls.some(
        (c) =>
          c.method === "DELETE" && c.path === "/nodes/pve1/qemu/101/snapshot/opscrew-20261206-0800",
      ),
    ).toBe(true);

    // Cross-VM rollback is refused before any API call.
    await expect(api.rebuild("102", "101:opscrew-20261207-0800")).rejects.toThrow(
      /belongs to VM 101, not VM 102/,
    );

    await api.rebuild("101", "101:opscrew-20261207-0800");
    const rollback = calls.find(
      (c) =>
        c.method === "POST" &&
        c.path === "/nodes/pve1/qemu/101/snapshot/opscrew-20261207-0800/rollback",
    );
    // OpsCrew's snapshots hold no RAM, so the rollback must start the VM again.
    expect(rollback?.body).toEqual({ start: 1 });
  });

  it("uses graceful shutdown for powerOff (never stop), plus powerOn and restart", async () => {
    const { api, calls } = makeFakeServerHarness();

    await api.powerOff("101");
    await api.powerOn("101");
    await api.restart?.("101");

    const powerPaths = calls
      .filter((c) => c.method === "POST" && c.path.includes("/status/"))
      .map((c) => c.path);
    expect(powerPaths).toEqual([
      "/nodes/pve1/qemu/101/status/shutdown",
      "/nodes/pve1/qemu/101/status/start",
      "/nodes/pve1/qemu/101/status/reboot",
    ]);
    expect(calls.some((c) => c.path.endsWith("/status/stop"))).toBe(false);
  });
});

describe("074 T7417 (L-new-3): the VM's current address from its guest agent", () => {
  it("reads the first IPv4 that isn't loopback, link-local or unspecified, across interfaces", async () => {
    const { api, calls } = makeFakeServerHarness({
      agent: {
        101: {
          result: [
            agentInterface("lo", [
              ["ipv4", "127.0.0.1"],
              ["ipv6", "::1"],
            ]),
            agentInterface("eth0", [
              ["ipv6", "fe80::be24:11ff:fe00:1"],
              ["ipv4", "169.254.10.20"],
              ["ipv4", "0.0.0.0"],
            ]),
            agentInterface("eth1", [
              ["ipv4", "192.0.2.57"],
              ["ipv4", "192.0.2.58"],
            ]),
          ],
        },
      },
    });

    await expect(api.serverAddress?.("101")).resolves.toBe("192.0.2.57");
    expect(calls.map((c) => c.path)).toContain("/nodes/pve1/qemu/101/agent/network-get-interfaces");
  });

  it("is undefined when the VM has only loopback and link-local addresses, or none yet", async () => {
    const { api } = makeFakeServerHarness({
      agent: {
        101: {
          result: [
            agentInterface("lo", [["ipv4", "127.0.0.1"]]),
            agentInterface("eth0", [["ipv4", "169.254.1.1"]]),
          ],
        },
        102: { result: [{ name: "eth0", "hardware-address": "bc:24:11:00:00:02" }] },
      },
    });

    await expect(api.serverAddress?.("101")).resolves.toBeUndefined();
    await expect(api.serverAddress?.("102")).resolves.toBeUndefined();
  });

  it("is undefined, without throwing, when the guest agent doesn't answer, after one request", async () => {
    const { api, calls } = makeFakeServerHarness();

    await expect(api.serverAddress?.("101")).resolves.toBeUndefined();
    // A silent agent costs one round trip: its 500 is not retried as other reads are.
    expect(calls.filter((c) => c.path.endsWith("/agent/network-get-interfaces"))).toHaveLength(1);
  });

  it("still stops when Proxmox VE refuses the token on the agent's read", async () => {
    for (const status of [401, 403]) {
      const { api } = makeFakeServerHarness({ agentStatus: { 101: status } });
      await expect(api.serverAddress?.("101")).rejects.toMatchObject({
        code: "CREDENTIALS_INVALID",
      });
    }
  });

  it("still stops when the VM is not on any node", async () => {
    const { api } = makeFakeServerHarness();

    await expect(api.serverAddress?.("555")).rejects.toThrow("was not found on any node");
  });

  it("is undefined when the agent's answer isn't the shape Proxmox VE documents", async () => {
    const { api } = makeFakeServerHarness({ agent: { 101: { result: "not a list" } } });

    await expect(api.serverAddress?.("101")).resolves.toBeUndefined();
  });
});
