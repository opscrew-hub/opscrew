import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { runProxmoxPreflight } from "./checks";
import { ProxmoxClient, parseProxmoxApiToken } from "./client";
import {
  PROXMOX_DATACENTER_FIREWALL_COMMAND,
  PROXMOX_DATACENTER_FIREWALL_OFF_MESSAGE,
} from "./firewalls";
import type { ProxmoxTransport, ProxmoxTransportRequest, ProxmoxTransportResponse } from "./tls";

const SAMPLE_TOKEN = fakeToken(
  "opscrew@pve!opscrew={{hex:8}}-{{hex:4}}-{{hex:4}}-{{hex:4}}-{{hex:12}}",
  "t7404",
);

interface FakeProxmoxState {
  version: string;
  poolExists: boolean;
  datacenterFirewallEnable: 0 | 1 | "forbidden";
  /** A pool read that fails with something other than "does not exist". */
  poolError?: { status: number; message: string };
  resources: Array<{
    vmid: number;
    name: string;
    node: string;
    type: string;
    template?: number;
    tags?: string;
  }>;
  vmConfig: Record<string, unknown>;
  permissions: Record<string, Record<string, number>>;
  nodeMemory: { total: number; used: number; free: number };
}

function defaultState(overrides: Partial<FakeProxmoxState> = {}): FakeProxmoxState {
  return {
    version: "8.4.1",
    poolExists: true,
    datacenterFirewallEnable: 1,
    resources: [
      {
        vmid: 9000,
        name: "opscrew-ubuntu-2404",
        node: "pve1",
        type: "qemu",
        template: 1,
        tags: "opscrew-template",
      },
    ],
    vmConfig: {
      name: "opscrew-ubuntu-2404",
      template: 1,
      scsi0: "local-lvm:base-9000-disk-0,size=20G",
      ide2: "local-lvm:vm-9000-cloudinit,media=cdrom",
      net0: "virtio=AA:BB:CC:DD:EE:FF,bridge=vmbr0",
      agent: "enabled=1",
    },
    permissions: {
      "/pool/opscrew": {
        "VM.Allocate": 1,
        "VM.Audit": 1,
        "VM.Config.CPU": 1,
        "VM.Config.Memory": 1,
        "VM.Config.Disk": 1,
        "VM.Config.Network": 1,
        "VM.Config.Cloudinit": 1,
        "VM.Config.Options": 1,
        "VM.PowerMgmt": 1,
        "VM.Snapshot": 1,
        "VM.Snapshot.Rollback": 1,
        "VM.GuestAgent.Unrestricted": 1,
        "Pool.Audit": 1,
      },
      "/vms/9000": { "VM.Clone": 1, "VM.Audit": 1 },
      "/storage/local-lvm": { "Datastore.AllocateSpace": 1, "Datastore.Audit": 1 },
      "/sdn/zones/localnetwork/vmbr0": { "SDN.Use": 1, "SDN.Audit": 1 },
      "/nodes/pve1": { "Sys.Audit": 1 },
    },
    nodeMemory: {
      total: 32 * 1024 ** 3,
      used: 16 * 1024 ** 3,
      free: 16 * 1024 ** 3,
    },
    ...overrides,
  };
}

function makeFakeClient(state: FakeProxmoxState, calls: string[] = []): ProxmoxClient {
  const transport: ProxmoxTransport = async (
    req: ProxmoxTransportRequest,
  ): Promise<ProxmoxTransportResponse> => {
    const u = new URL(req.url);
    const p = u.pathname.replace(/^\/api2\/json/, "");
    calls.push(`${p}${u.search}`);
    const ok = (data: unknown): ProxmoxTransportResponse => ({
      status: 200,
      headers: { "content-type": "application/json" },
      text: JSON.stringify({ data }),
    });

    if (p === "/version") return ok({ version: state.version, release: state.version });
    if (p === "/pools/opscrew") {
      if (state.poolError !== undefined) {
        return {
          status: state.poolError.status,
          headers: {},
          text: JSON.stringify({ data: null, message: state.poolError.message }),
        };
      }
      if (!state.poolExists) {
        return {
          status: 500,
          headers: {},
          text: JSON.stringify({ data: null, message: "pool 'opscrew' does not exist" }),
        };
      }
      return ok({ poolid: "opscrew", members: [] });
    }
    if (p === "/cluster/resources") return ok(state.resources);
    if (p === "/nodes/pve1/qemu/9000/config") return ok(state.vmConfig);
    if (p === "/access/permissions") {
      // Proxmox answers `?path=` with the effective rights at that path (inheritance, pools and
      // propagation already applied); the fake keeps them per path.
      const path = u.searchParams.get("path") ?? "";
      return ok({ [path]: state.permissions[path] ?? {} });
    }
    if (p === "/cluster/firewall/options") {
      if (state.datacenterFirewallEnable === "forbidden") {
        return {
          status: 403,
          headers: {},
          text: JSON.stringify({ data: null, message: "Permission check failed (/, Sys.Audit)\n" }),
        };
      }
      return ok({ enable: state.datacenterFirewallEnable });
    }
    if (p === "/nodes/pve1/status") return ok({ memory: state.nodeMemory });
    return { status: 404, headers: {}, text: `unexpected path ${p}` };
  };

  return new ProxmoxClient({
    endpoint: "https://pve.example.com:8006",
    token: parseProxmoxApiToken(SAMPLE_TOKEN),
    transport,
    sleep: async () => {},
  });
}

describe("074 T7404: Proxmox VE preflight checks", () => {
  it("passes on Proxmox VE 8.x and 9.x with all checks green", async () => {
    const r8 = await runProxmoxPreflight(makeFakeClient(defaultState({ version: "8.4.1" })), {
      requestedSize: { memoryGb: 4, diskGb: 40 },
    });
    expect(r8.ok).toBe(true);
    expect(r8.version).toBe("8.4.1");
    expect(r8.node).toBe("pve1");
    expect(r8.templateVmId).toBe(9000);
    expect(r8.templateStorage).toBe("local-lvm");
    expect(r8.templateBridge).toBe("vmbr0");
    expect(r8.templateDiskGb).toBe(20);
    expect(r8.datacenterFirewallEnabled).toBe(true);
    expect(r8.issues).toEqual([]);
    expect(r8.warnings).toEqual([]);

    const r9 = await runProxmoxPreflight(makeFakeClient(defaultState({ version: "9.0.2" })), {
      dhcp: true,
      requestedSize: { memoryGb: 4, diskGb: 40 },
    });
    expect(r9.ok).toBe(true);
    expect(r9.version).toBe("9.0.2");
  });

  it("stops on Proxmox VE 7.x with upgrade guidance", async () => {
    const res = await runProxmoxPreflight(makeFakeClient(defaultState({ version: "7.4-17" })));
    expect(res.ok).toBe(false);
    const issue = res.issues.find((i) => i.check === "version");
    expect(issue?.message).toContain("7.4-17");
    expect(issue?.nextStep).toMatch(/8\.x|9\.x/);
  });

  it("names each missing privilege with its pveum command", async () => {
    const base = defaultState();
    const perms = structuredClone(base.permissions);
    delete perms["/pool/opscrew"]?.["VM.Allocate"];
    delete perms["/vms/9000"]?.["VM.Clone"];
    delete perms["/storage/local-lvm"]?.["Datastore.AllocateSpace"];
    delete perms["/sdn/zones/localnetwork/vmbr0"]?.["SDN.Use"];

    const res = await runProxmoxPreflight(makeFakeClient(defaultState({ permissions: perms })));
    expect(res.ok).toBe(false);
    const privIssues = res.issues.filter((i) => i.check === "privileges");
    const combined = privIssues.map((i) => `${i.message} ${i.nextStep}`).join("\n");
    expect(combined).toContain("VM.Allocate");
    expect(combined).toContain("VM.Clone");
    expect(combined).toContain("Datastore.AllocateSpace");
    expect(combined).toContain("SDN.Use");
    expect(combined).toContain("pveum");
    expect(combined).toContain("aclmod");
  });

  it("stops when pool opscrew is missing and gives the pveum pool add command", async () => {
    const res = await runProxmoxPreflight(makeFakeClient(defaultState({ poolExists: false })));
    expect(res.ok).toBe(false);
    const issue = res.issues.find((i) => i.check === "pool");
    expect(issue?.message).toContain("opscrew");
    expect(issue?.nextStep).toContain("pveum pool add opscrew");
  });

  it("stops when the template is missing, duplicated, or not a template", async () => {
    const missing = await runProxmoxPreflight(makeFakeClient(defaultState({ resources: [] })));
    expect(missing.ok).toBe(false);
    expect(missing.issues.find((i) => i.check === "template")?.nextStep).toContain("qm template");

    const dup = await runProxmoxPreflight(
      makeFakeClient(
        defaultState({
          resources: [
            {
              vmid: 9000,
              name: "opscrew-ubuntu-2404",
              node: "pve1",
              type: "qemu",
              template: 1,
              tags: "opscrew-template",
            },
            {
              vmid: 9001,
              name: "opscrew-ubuntu-2404",
              node: "pve2",
              type: "qemu",
              template: 1,
              tags: "opscrew-template",
            },
          ],
        }),
      ),
    );
    expect(dup.ok).toBe(false);
    expect(dup.issues.find((i) => i.check === "template")?.message).toMatch(/2|two|multiple/i);

    const notTemplate = await runProxmoxPreflight(
      makeFakeClient(
        defaultState({
          resources: [
            {
              vmid: 9000,
              name: "opscrew-ubuntu-2404",
              node: "pve1",
              type: "qemu",
              template: 0,
              tags: "opscrew-template",
            },
          ],
          vmConfig: { ...defaultState().vmConfig, template: 0 },
        }),
      ),
    );
    expect(notTemplate.ok).toBe(false);
    expect(notTemplate.issues.find((i) => i.check === "template")?.nextStep).toContain(
      "qm template 9000",
    );
  });

  it("stops when the template has no cloud-init drive", async () => {
    const cfg = { ...defaultState().vmConfig };
    delete cfg.ide2;
    const res = await runProxmoxPreflight(makeFakeClient(defaultState({ vmConfig: cfg })));
    expect(res.ok).toBe(false);
    const issue = res.issues.find((i) => i.check === "template");
    expect(issue?.message).toMatch(/cloud-init/i);
    expect(issue?.nextStep).toContain("cloudinit");
  });

  it("stops when DHCP is requested and the template has no guest agent enabled (passes for static)", async () => {
    const cfg = { ...defaultState().vmConfig, agent: "enabled=0" };
    const dhcpRes = await runProxmoxPreflight(makeFakeClient(defaultState({ vmConfig: cfg })), {
      dhcp: true,
    });
    expect(dhcpRes.ok).toBe(false);
    const issue = dhcpRes.issues.find((i) => i.check === "template");
    expect(issue?.message).toMatch(/guest agent/i);
    expect(issue?.nextStep).toContain("--agent enabled=1");

    const staticRes = await runProxmoxPreflight(makeFakeClient(defaultState({ vmConfig: cfg })), {
      dhcp: false,
    });
    expect(staticRes.ok).toBe(true);
  });

  it("reports datacenter firewall both on and off without failing", async () => {
    const on = await runProxmoxPreflight(
      makeFakeClient(defaultState({ datacenterFirewallEnable: 1 })),
    );
    expect(on.ok).toBe(true);
    expect(on.datacenterFirewallEnabled).toBe(true);

    expect(on.warnings).toEqual([]);

    const off = await runProxmoxPreflight(
      makeFakeClient(defaultState({ datacenterFirewallEnable: 0 })),
    );
    expect(off.ok).toBe(true);
    expect(off.datacenterFirewallEnabled).toBe(false);
    expect(off.warnings).toHaveLength(1);
    expect(off.warnings[0]?.check).toBe("firewall");
    // Before any apply it says what OpsCrew will do, not the sync's "left untouched".
    expect(off.warnings[0]?.message).toBe(
      `Proxmox VE's datacenter firewall is off, so OpsCrew will leave the VM's Proxmox firewall untouched and rely on the server's own firewall from OpsCrew's host plan. To enable the hypervisor firewall yourself, run \`${PROXMOX_DATACENTER_FIREWALL_COMMAND}\`.`,
    );
    expect(off.warnings[0]?.message).not.toBe(PROXMOX_DATACENTER_FIREWALL_OFF_MESSAGE);
  });

  it("names Sys.Audit on / with its pveum line when the datacenter firewall read is forbidden", async () => {
    const res = await runProxmoxPreflight(
      makeFakeClient(defaultState({ datacenterFirewallEnable: "forbidden" })),
    );
    expect(res.ok).toBe(false);
    expect(res.datacenterFirewallEnabled).toBeUndefined();
    const issue = res.issues.find((i) => i.check === "privileges");
    expect(issue?.message).toContain("Sys.Audit");
    expect(issue?.message).toContain("datacenter firewall");
    expect(issue?.nextStep).toContain(
      "pveum aclmod / -user opscrew@pve -role PVEAuditor -propagate 0",
    );
  });

  it("stops when a VM has the template's name but not the opscrew-template tag", async () => {
    const res = await runProxmoxPreflight(
      makeFakeClient(
        defaultState({
          resources: [
            { vmid: 9000, name: "opscrew-ubuntu-2404", node: "pve1", type: "qemu", template: 1 },
          ],
        }),
      ),
    );
    expect(res.ok).toBe(false);
    expect(res.templateVmId).toBeUndefined();
    const issue = res.issues.find((i) => i.check === "template");
    expect(issue?.message).toContain('named "opscrew-ubuntu-2404" but not tagged');
    expect(issue?.nextStep).toContain("qm set 9000 --tags opscrew-template");
  });

  it("finds the template like the module: by name, tag and template flag together", async () => {
    // A tagged VM with the same name that isn't a template doesn't hide the real template.
    const res = await runProxmoxPreflight(
      makeFakeClient(
        defaultState({
          resources: [
            ...defaultState().resources,
            {
              vmid: 120,
              name: "opscrew-ubuntu-2404",
              node: "pve2",
              type: "qemu",
              template: 0,
              tags: "opscrew-template",
            },
          ],
        }),
      ),
    );
    expect(res.ok).toBe(true);
    expect(res.templateVmId).toBe(9000);
    expect(res.node).toBe("pve1");
  });

  it("counts rights Proxmox derives from the pool, and grants without propagation at the exact path", async () => {
    const calls: string[] = [];
    const state = defaultState();
    // The template sits in the opscrew pool and gets VM.Clone and VM.Audit from it; nothing is
    // granted on /vms/9000 or /vms. Proxmox's answer for `path=/vms/9000` already includes them.
    state.permissions["/vms/9000"] = { "VM.Clone": 1, "VM.Audit": 1 };
    // A grant on the storage without propagation is reported with the value 0.
    state.permissions["/storage/local-lvm"] = {
      "Datastore.AllocateSpace": 0,
      "Datastore.Audit": 0,
    };
    const res = await runProxmoxPreflight(makeFakeClient(state, calls));
    expect(res.ok).toBe(true);
    expect(res.issues).toEqual([]);
    expect(calls).toContain("/access/permissions?path=%2Fvms%2F9000");
    expect(calls).toContain("/access/permissions?path=%2Fstorage%2Flocal-lvm");
    expect(calls).not.toContain("/access/permissions");
  });

  it('only treats Proxmox\'s "does not exist" as a missing pool and passes other errors on', async () => {
    await expect(
      runProxmoxPreflight(
        makeFakeClient(
          defaultState({ poolError: { status: 500, message: "cfs-lock 'file-user_cfg' error" } }),
        ),
      ),
    ).rejects.toThrow(/cfs-lock/);
  });

  it("warns without stopping when node free memory is below the requested size", async () => {
    const res = await runProxmoxPreflight(
      makeFakeClient(
        defaultState({
          nodeMemory: {
            total: 8 * 1024 ** 3,
            used: 6 * 1024 ** 3,
            free: 2 * 1024 ** 3,
          },
        }),
      ),
      { requestedSize: { memoryGb: 8, diskGb: 40 } },
    );
    expect(res.ok).toBe(true);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]?.check).toBe("memory");
    expect(res.warnings[0]?.severity).toBe("warning");
    expect(res.warnings[0]?.nextStep).toMatch(/smaller|free memory/i);
  });

  it("stops when the requested disk is smaller than the template's disk", async () => {
    const res = await runProxmoxPreflight(
      makeFakeClient(
        defaultState({
          vmConfig: {
            ...defaultState().vmConfig,
            scsi0: "local-lvm:base-9000-disk-0,size=50G",
          },
        }),
      ),
      { requestedSize: { memoryGb: 4, diskGb: 40 } },
    );
    expect(res.ok).toBe(false);
    const issue = res.issues.find((i) => i.check === "disk");
    expect(issue?.message).toContain("40");
    expect(issue?.message).toContain("50");
    expect(issue?.nextStep).toMatch(/larger|50/);
  });
});
