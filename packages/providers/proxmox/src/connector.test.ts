import { createPrivateKey } from "node:crypto";
import { fingerprintSha256, generateP256, localCaCertificate, Redactor } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { proxmoxConnector } from "./connector";
import { PROXMOX_ENV, type ProxmoxTransport, type ProxmoxTransportResponse } from "./tls";

const SAMPLE_TOKEN = fakeToken(
  "opscrew@pve!opscrew={{hex:8}}-{{hex:4}}-{{hex:4}}-{{hex:4}}-{{hex:12}}",
  "t7407",
);

function makeHealthyTransport(): ProxmoxTransport {
  return async (req): Promise<ProxmoxTransportResponse> => {
    const p = new URL(req.url).pathname.replace(/^\/api2\/json/, "");
    const ok = (data: unknown): ProxmoxTransportResponse => ({
      status: 200,
      headers: { "content-type": "application/json" },
      text: JSON.stringify({ data }),
    });
    if (p === "/version") return ok({ version: "8.4.1" });
    if (p === "/pools/opscrew") return ok({ poolid: "opscrew" });
    if (p === "/cluster/resources") {
      return ok([
        {
          vmid: 9000,
          name: "opscrew-ubuntu-2404",
          node: "pve1",
          type: "qemu",
          template: 1,
          tags: "opscrew-template",
        },
      ]);
    }
    if (p === "/nodes/pve1/qemu/9000/config") {
      return ok({
        template: 1,
        scsi0: "local-lvm:base-9000-disk-0,size=20G",
        ide2: "local-lvm:vm-9000-cloudinit,media=cdrom",
        net0: "virtio=AA:BB:CC:DD:EE:FF,bridge=vmbr0",
        agent: "enabled=1",
      });
    }
    if (p === "/access/permissions") {
      const path = new URL(req.url).searchParams.get("path") ?? "";
      const granted: Record<string, Record<string, number>> = {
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
          "Pool.Audit": 1,
        },
        "/vms/9000": { "VM.Clone": 1, "VM.Audit": 1 },
        "/storage/local-lvm": { "Datastore.AllocateSpace": 1, "Datastore.Audit": 1 },
        "/sdn/zones/localnetwork/vmbr0": { "SDN.Use": 1 },
        "/nodes/pve1": { "Sys.Audit": 1 },
      };
      return ok({ [path]: granted[path] ?? {} });
    }
    if (p === "/cluster/firewall/options") return ok({ enable: 1 });
    if (p === "/nodes/pve1/status") {
      return ok({ memory: { total: 16 * 1024 ** 3, used: 4 * 1024 ** 3, free: 12 * 1024 ** 3 } });
    }
    return { status: 404, headers: {}, text: `unexpected ${p}` };
  };
}

describe("074 T7407: proxmoxConnector", () => {
  it("lists static offers with an empty env and no network, and leaves servers/firewalls undefined", async () => {
    const conn = proxmoxConnector({ env: {} });
    expect(conn.configured).toBe(false);
    expect(conn.servers).toBeUndefined();
    expect(conn.firewalls).toBeUndefined();

    const offers = await conn.catalog().listOffers();
    expect(offers).toHaveLength(4);
    expect(offers[0]?.location).toBe("node");
    expect(offers[0]?.monthly).toEqual({ amount: 0, currency: "EUR" });

    const check = await conn.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(check.message).toContain(PROXMOX_ENV.endpoint);
    expect(check.message).toContain(PROXMOX_ENV.apiToken);
  });

  it("leaves servers/firewalls undefined when only one of the two required env vars is set", () => {
    const onlyEndpoint = proxmoxConnector({
      env: { [PROXMOX_ENV.endpoint]: "https://pve.example.com:8006" },
    });
    expect(onlyEndpoint.configured).toBe(false);
    expect(onlyEndpoint.servers).toBeUndefined();
    expect(onlyEndpoint.firewalls).toBeUndefined();

    const onlyToken = proxmoxConnector({
      env: { [PROXMOX_ENV.apiToken]: SAMPLE_TOKEN },
    });
    expect(onlyToken.configured).toBe(false);
    expect(onlyToken.servers).toBeUndefined();
    expect(onlyToken.firewalls).toBeUndefined();
  });

  it("refuses PROXMOX_VE_INSECURE in verifyCredentials without calling the API", async () => {
    let called = false;
    const redactor = new Redactor();
    const conn = proxmoxConnector({
      env: {
        [PROXMOX_ENV.endpoint]: "https://pve.example.com:8006",
        [PROXMOX_ENV.apiToken]: SAMPLE_TOKEN,
        [PROXMOX_ENV.insecure]: "true",
      },
      redactor,
      transport: async () => {
        called = true;
        return { status: 200, headers: {}, text: "{}" };
      },
    });
    expect(conn.configured).toBe(false);
    expect(conn.servers).toBeUndefined();
    expect(conn.firewalls).toBeUndefined();

    const check = await conn.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(check.message).toContain(PROXMOX_ENV.insecure);
    expect(called).toBe(false);
    // Secret was registered with the redactor even when insecure was refused.
    expect(redactor.redact(SAMPLE_TOKEN)).not.toContain(SAMPLE_TOKEN);
  });

  it("stays unconfigured with a root@pam token and verifyCredentials names the fix", async () => {
    let called = false;
    const conn = proxmoxConnector({
      env: {
        [PROXMOX_ENV.endpoint]: "https://pve.example.com:8006",
        [PROXMOX_ENV.apiToken]: fakeToken(
          "root@pam!opscrew={{hex:8}}-{{hex:4}}-{{hex:4}}-{{hex:4}}-{{hex:12}}",
          "t7407-root",
        ),
      },
      transport: async () => {
        called = true;
        return { status: 200, headers: {}, text: "{}" };
      },
    });
    expect(conn.configured).toBe(false);
    expect(conn.servers).toBeUndefined();
    expect(conn.firewalls).toBeUndefined();

    const check = await conn.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(check.message).toContain("root@pam");
    expect(check.message).toContain("opscrew@pve");
    expect(check.message).toContain("pveum user token add");
    expect(called).toBe(false);
  });

  it("names the pinned CA's full SHA-256 fingerprint in verifyCredentials' message", async () => {
    const key = createPrivateKey(generateP256().privateKey);
    const ca = localCaCertificate(key, {
      commonName: "Proxmox Virtual Environment",
      days: 30,
      now: new Date(),
    });
    const conn = proxmoxConnector({
      env: {
        [PROXMOX_ENV.endpoint]: "https://pve.example.com:8006",
        [PROXMOX_ENV.apiToken]: SAMPLE_TOKEN,
        [PROXMOX_ENV.caFile]: "/etc/opscrew/pve-root-ca.pem",
      },
      readFile: () => ca,
      transport: makeHealthyTransport(),
      sleep: async () => {},
    });
    const ok = await conn.verifyCredentials();
    expect(ok.ok).toBe(true);
    expect(ok.message).toContain(
      `TLS via the pinned CA in /etc/opscrew/pve-root-ca.pem, SHA-256 fingerprint ${fingerprintSha256(ca)}`,
    );
  });

  it("runs preflight in verifyCredentials and exposes servers and firewalls when configured", async () => {
    const redactor = new Redactor();
    const conn = proxmoxConnector({
      env: {
        [PROXMOX_ENV.endpoint]: "https://pve.example.com:8006",
        [PROXMOX_ENV.apiToken]: SAMPLE_TOKEN,
      },
      redactor,
      transport: makeHealthyTransport(),
      sleep: async () => {},
    });

    expect(conn.configured).toBe(true);
    expect(conn.servers).toBeDefined();
    expect(conn.firewalls).toBeDefined();

    const ok = await conn.verifyCredentials();
    expect(ok.ok).toBe(true);
    expect(ok.identity).toBe("opscrew@pve!opscrew");
    expect(ok.message).toContain("8.4.1");
    expect(ok.message).toContain("pve1");
    expect(ok.message).not.toContain(SAMPLE_TOKEN);

    // Failing preflight (e.g. Proxmox VE 7.x) returns ok: false with actionable guidance.
    const oldConn = proxmoxConnector({
      env: {
        [PROXMOX_ENV.endpoint]: "https://pve.example.com:8006",
        [PROXMOX_ENV.apiToken]: SAMPLE_TOKEN,
      },
      redactor,
      sleep: async () => {},
      transport: async (req) => {
        const p = new URL(req.url).pathname.replace(/^\/api2\/json/, "");
        if (p === "/version") {
          return {
            status: 200,
            headers: {},
            text: JSON.stringify({ data: { version: "7.4-17" } }),
          };
        }
        return makeHealthyTransport()(req);
      },
    });
    const failed = await oldConn.verifyCredentials();
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain("7.4-17");
  });
});
