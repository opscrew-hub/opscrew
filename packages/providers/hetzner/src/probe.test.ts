import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { hetznerConnector } from "./connector";

const PROV_TOKEN = ["hcloud", "prov", "0123456789abcdef0123456789abcdef"].join("_");
const POOL_TOKEN = ["hcloud", "pool", "fedcba9876543210fedcba9876543210"].join("_");

interface FakeProjectState {
  servers?: Array<{ id: number; name: string; status: string; labels?: Record<string, string> }>;
  volumes?: Array<{ id: number; name: string; labels?: Record<string, string> }>;
  networks?: Array<{ id: number; name: string; labels?: Record<string, string> }>;
  firewalls?: Array<{ id: number; name: string; labels?: Record<string, string> }>;
  ssh_keys?: Array<{ id: number; name: string; labels?: Record<string, string> }>;
  snapshots?: Array<{ id: number; description: string; labels?: Record<string, string> }>;
  backups?: Array<{ id: number; description: string; labels?: Record<string, string> }>;
  load_balancers?: Array<{ id: number; name: string; labels?: Record<string, string> }>;
  primary_ips?: Array<{ id: number; name: string; labels?: Record<string, string> }>;
  floating_ips?: Array<{
    id: number;
    name?: string;
    description?: string;
    labels?: Record<string, string>;
  }>;
  certificates?: Array<{ id: number; name: string; labels?: Record<string, string> }>;
  placement_groups?: Array<{ id: number; name: string; labels?: Record<string, string> }>;
  rejectAuth?: boolean;
}

function fakeFetch(state: FakeProjectState): FetchLike {
  return async (input) => {
    const url = new URL(String(input));
    if (state.rejectAuth) {
      return new Response(
        JSON.stringify({ error: { code: "unauthorized", message: "unable to authenticate" } }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (url.pathname.endsWith("/locations"))
      return json({ locations: [{ id: 1, name: "nbg1", country: "DE" }] });
    if (url.pathname.endsWith("/servers")) return json({ servers: state.servers ?? [] });
    if (url.pathname.endsWith("/volumes")) return json({ volumes: state.volumes ?? [] });
    if (url.pathname.endsWith("/networks")) return json({ networks: state.networks ?? [] });
    if (url.pathname.endsWith("/firewalls")) return json({ firewalls: state.firewalls ?? [] });
    if (url.pathname.endsWith("/ssh_keys")) return json({ ssh_keys: state.ssh_keys ?? [] });
    if (url.pathname.endsWith("/load_balancers"))
      return json({ load_balancers: state.load_balancers ?? [] });
    if (url.pathname.endsWith("/primary_ips"))
      return json({ primary_ips: state.primary_ips ?? [] });
    if (url.pathname.endsWith("/floating_ips"))
      return json({ floating_ips: state.floating_ips ?? [] });
    if (url.pathname.endsWith("/certificates"))
      return json({ certificates: state.certificates ?? [] });
    if (url.pathname.endsWith("/placement_groups"))
      return json({ placement_groups: state.placement_groups ?? [] });
    if (url.pathname.endsWith("/images")) {
      const type = url.searchParams.get("type");
      return json({
        images: type === "snapshot" ? (state.snapshots ?? []) : (state.backups ?? []),
      });
    }
    return new Response("not found", { status: 404 });
  };
}

describe("hetznerConnector.probeControllerToken (ADR 0042 D5)", () => {
  it("accepts a dedicated empty project or a project containing only this app's pool resources", async () => {
    const connector = hetznerConnector({
      env: { HCLOUD_TOKEN: PROV_TOKEN },
      fetch: fakeFetch({
        servers: [
          {
            id: 101,
            name: "shop-web-2",
            status: "running",
            labels: { "managed-by": "opscrew", "opscrew-pool": "shop" },
          },
        ],
        firewalls: [
          {
            id: 201,
            name: "shop-pool-fw",
            labels: { "managed-by": "opscrew", "opscrew-pool": "shop" },
          },
        ],
        ssh_keys: [
          {
            id: 301,
            name: "shop-pool-key",
            labels: { "managed-by": "opscrew", "opscrew-pool": "shop" },
          },
        ],
      }),
    });

    const result = await connector.probeControllerToken?.({
      token: POOL_TOKEN,
      provisioningToken: PROV_TOKEN,
      app: "shop",
      poolServerNames: ["shop-web-2", "shop-web-3"],
    });
    expect(result).toEqual({ ok: true, foreignResources: [] });
  });

  it("refuses when the controller token is identical to the provisioning token", async () => {
    const connector = hetznerConnector({
      env: { HCLOUD_TOKEN: PROV_TOKEN },
      fetch: fakeFetch({}),
    });
    const result = await connector.probeControllerToken?.({
      token: PROV_TOKEN,
      provisioningToken: PROV_TOKEN,
      app: "shop",
      poolServerNames: ["shop-web-2"],
    });
    expect(result?.ok).toBe(false);
    expect(result?.sameAsProvisioningToken).toBe(true);
    expect(result?.reason).toContain("identical");
  });

  it("refuses an invalid/unauthenticated token and never leaks the token", async () => {
    const connector = hetznerConnector({
      env: { HCLOUD_TOKEN: PROV_TOKEN },
      fetch: fakeFetch({ rejectAuth: true }),
    });
    const result = await connector.probeControllerToken?.({
      token: POOL_TOKEN,
      provisioningToken: PROV_TOKEN,
      app: "shop",
      poolServerNames: ["shop-web-2"],
    });
    expect(result?.ok).toBe(false);
    expect(result?.reason).not.toContain(POOL_TOKEN);
  });

  it("refuses foreign resources of EVERY resource kind (server, volume, network, firewall, ssh-key, snapshot, image, load-balancer, primary-ip, floating-ip, certificate, placement-group)", async () => {
    const cases: Array<{ kind: string; state: FakeProjectState; expectedName: string }> = [
      {
        kind: "server",
        state: { servers: [{ id: 1, name: "prod-db", status: "running", labels: {} }] },
        expectedName: "prod-db",
      },
      {
        kind: "server",
        // Even labeled for opscrew, a server belonging to another app or outside poolServerNames is refused.
        state: {
          servers: [
            {
              id: 2,
              name: "shop-web-99",
              status: "running",
              labels: { "managed-by": "opscrew", "opscrew-pool": "shop" },
            },
          ],
        },
        expectedName: "shop-web-99",
      },
      {
        kind: "volume",
        state: { volumes: [{ id: 3, name: "pg-data" }] },
        expectedName: "pg-data",
      },
      {
        kind: "network",
        state: { networks: [{ id: 4, name: "corp-vpc" }] },
        expectedName: "corp-vpc",
      },
      {
        kind: "firewall",
        state: { firewalls: [{ id: 5, name: "prod-fw" }] },
        expectedName: "prod-fw",
      },
      {
        kind: "ssh-key",
        state: { ssh_keys: [{ id: 6, name: "admin-key" }] },
        expectedName: "admin-key",
      },
      {
        kind: "snapshot",
        state: { snapshots: [{ id: 7, description: "prod-snap-1" }] },
        expectedName: "prod-snap-1",
      },
      {
        kind: "image",
        state: { backups: [{ id: 8, description: "prod-backup-1" }] },
        expectedName: "prod-backup-1",
      },
      {
        kind: "load-balancer",
        state: { load_balancers: [{ id: 9, name: "prod-lb" }] },
        expectedName: "prod-lb",
      },
      {
        kind: "primary-ip",
        state: { primary_ips: [{ id: 10, name: "prod-primary-ip" }] },
        expectedName: "prod-primary-ip",
      },
      {
        kind: "floating-ip",
        state: { floating_ips: [{ id: 11, name: "prod-floating-ip" }] },
        expectedName: "prod-floating-ip",
      },
      {
        kind: "certificate",
        state: { certificates: [{ id: 12, name: "prod-tls-cert" }] },
        expectedName: "prod-tls-cert",
      },
      {
        kind: "placement-group",
        state: { placement_groups: [{ id: 13, name: "prod-pg" }] },
        expectedName: "prod-pg",
      },
    ];

    for (const tc of cases) {
      const connector = hetznerConnector({
        env: { HCLOUD_TOKEN: PROV_TOKEN },
        fetch: fakeFetch(tc.state),
      });
      const result = await connector.probeControllerToken?.({
        token: POOL_TOKEN,
        provisioningToken: PROV_TOKEN,
        app: "shop",
        poolServerNames: ["shop-web-2"],
      });
      expect(result?.ok, `expected refusal for ${tc.kind}`).toBe(false);
      expect(result?.foreignResources).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: tc.kind, name: tc.expectedName })]),
      );
      expect(result?.reason).toContain(tc.expectedName);
    }
  });
});
