import { Redactor } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { OvhcloudVpsClient } from "./client";
import { ovhcloudVpsServerApi, vpsAppTag } from "./servers";

const CREDS = {
  applicationKey: "ovh-test-app-key-01",
  applicationSecret: "ovh-test-app-secret-02",
  consumerKey: "ovh-test-consumer-key-03",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ovhcloudVpsServerApi", () => {
  it("finds app VPS instances, splits IPv4/IPv6, and reports OVHcloud state without guessing termination from serviceInfos (Finding 9)", async () => {
    const calls: string[] = [];
    const client = new OvhcloudVpsClient({
      credentials: CREDS,
      redactor: new Redactor(),
      now: () => new Date("2026-12-12T00:00:00Z"),
      fetch: async (url, init) => {
        const u = String(url);
        calls.push(`${init?.method ?? "GET"} ${u}`);
        if (u.endsWith("/1.0/vps")) {
          return jsonResponse(["vps-a.vps.ovh.net", "vps-b.vps.ovh.net"]);
        }
        if (u.endsWith("/vps/vps-a.vps.ovh.net")) {
          return jsonResponse({
            name: "vps-a.vps.ovh.net",
            displayName: vpsAppTag("shop"),
            state: "running",
          });
        }
        if (u.endsWith("/vps/vps-a.vps.ovh.net/ips")) {
          return jsonResponse(["198.51.100.10", "2001:db8::10"]);
        }
        if (u.endsWith("/vps/vps-a.vps.ovh.net/serviceInfos")) {
          return jsonResponse({
            status: "pendingDebt",
            renew: { deleteAtExpiration: true },
          });
        }
        if (u.endsWith("/vps/vps-b.vps.ovh.net")) {
          return jsonResponse({
            name: "vps-b.vps.ovh.net",
            displayName: vpsAppTag("other"),
            state: "running",
          });
        }
        if (u.endsWith("/stop") || u.endsWith("/start") || u.endsWith("/reboot")) {
          return jsonResponse({ id: 1 });
        }
        return jsonResponse({}, 404);
      },
    });

    const api = ovhcloudVpsServerApi(client);
    const found = await api.findAppServers("shop");
    expect(found).toEqual([
      {
        id: "vps-a.vps.ovh.net",
        name: "opscrew-app:shop",
        status: "running",
        ipv4: "198.51.100.10",
        ipv6: "2001:db8::10",
      },
    ]);
    // Never calls serviceInfos to guess termination from substrings like pendingDebt or expired.
    expect(calls.some((c) => c.includes("serviceInfos"))).toBe(false);

    await api.powerOff?.("vps-a.vps.ovh.net");
    await api.powerOn?.("vps-a.vps.ovh.net");
    await api.restart?.("vps-a.vps.ovh.net");
    expect(calls.some((c) => c.includes("POST") && c.endsWith("/stop"))).toBe(true);
    expect(calls.some((c) => c.includes("POST") && c.endsWith("/start"))).toBe(true);
    expect(calls.some((c) => c.includes("POST") && c.endsWith("/reboot"))).toBe(true);
    await expect(
      api.snapshotServer("vps-a.vps.ovh.net", { name: "snap", description: "test", labels: {} }),
    ).rejects.toThrow(/data snapshots/);
  });
});
