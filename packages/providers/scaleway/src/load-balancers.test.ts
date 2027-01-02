import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { ScalewayClient } from "./client";
import { scalewayLoadBalancerApi } from "./load-balancers";

// The answers below have the form of Scaleway's Load Balancer API v1 (scaleway-sdk-go, lb_sdk.go).

const CREDS = {
  accessKey: fakeToken("SCW{{upper:17}}", "lb"),
  secretKey: fakeToken("{{hex:8}}-{{hex:4}}-4{{hex:3}}-8{{hex:3}}-{{hex:12}}", "lb-secret"),
  projectId: fakeToken("{{hex:8}}-{{hex:4}}-4{{hex:3}}-8{{hex:3}}-{{hex:12}}", "lb-project"),
};
const LB = "fr-par-1/11111111-2222-4333-8444-555555555555";
const LB_PATH = "/lb/v1/zones/fr-par-1/lbs/11111111-2222-4333-8444-555555555555";
const CERTIFICATES = "/lb/v1/zones/fr-par-1/certificates";

/** A self-signed certificate of shop.example.com; its key was never kept. */
const CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBjTCCATOgAwIBAgIUPen0Itc/FKQ+J/cilFoT1hqY36gwCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQc2hvcC5leGFtcGxlLmNvbTAgFw0yNzAxMDIwOTA0MTdaGA8y
MTI2MTIwOTA5MDQxN1owGzEZMBcGA1UEAwwQc2hvcC5leGFtcGxlLmNvbTBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABGItN+j0qoDeweeIN0omwDuTMhxHC66DLrRG
ifRmDU4/GTfZOyvdQeFQGJmPH3NTIOq4xiTOc3ZcF5EpF0GFhjSjUzBRMB0GA1Ud
DgQWBBRAvWZsWGDA8y3OZZ7tQhUkkbXXIzAfBgNVHSMEGDAWgBRAvWZsWGDA8y3O
ZZ7tQhUkkbXXIzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCICOr
CRSgFqgqWlbe9WjDa5Y7/uGYygcuXy0gAjHQzW8dAiEAlfV9iSAWNWXuaar/rfbf
zVfGw04qD0iWZaYz7usvRCc=
-----END CERTIFICATE-----
`;
const FINGERPRINT = "f724fc3e7b5e0ebefaa137c6cf276700bd870e71";
/** Stands for the key: nothing here reads it. */
const KEY = fakeToken("{{hex:64}}", "lb-key");

interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** An API of answers by `METHOD /path`; a list answers one after the other. */
function api(answers: Record<string, unknown>) {
  const calls: Call[] = [];
  const waits: number[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: pathname, body });
    const found = answers[`${method} ${pathname}`];
    const answer = Array.isArray(found) ? found.shift() : found;
    if (answer === undefined) {
      return Response.json({ message: "resource not found" }, { status: 404 });
    }
    return answer === null ? new Response(null, { status: 204 }) : Response.json(answer);
  };
  const client = new ScalewayClient({ credentials: CREDS, fetch });
  const sleep = async (ms: number) => {
    waits.push(ms);
  };
  return { calls, waits, balancers: scalewayLoadBalancerApi(client, sleep) };
}

const stats = (ip: string, last_health_check_status: string, instance = "a") => ({
  instance_id: instance,
  backend_id: "backend",
  ip,
  server_state: "running",
  server_state_changed_at: "2027-01-02T09:00:00.000Z",
  last_health_check_status,
});

const certificate = (edit: Record<string, unknown> = {}) => ({
  type: "custom",
  id: "99999999-2222-4333-8444-555555555555",
  common_name: "shop.example.com",
  subject_alternative_name: [],
  fingerprint: FINGERPRINT,
  status: "ready",
  name: "opscrew-shop-origin",
  status_details: null,
  ...edit,
});

describe("the health of a Scaleway load balancer's targets", () => {
  const health = (status: string, servers: unknown[]) =>
    api({
      [`GET ${LB_PATH}`]: { id: LB.split("/")[1], status, name: "shop-lb" },
      [`GET ${LB_PATH}/backend-stats`]: {
        backend_servers_stats: servers,
        total_count: servers.length,
      },
    }).balancers.health(LB);

  it("is healthy when the balancer is ready and every server's last check passed", async () => {
    expect(
      await health("ready", [stats("10.126.1.10", "passed"), stats("10.126.1.11", "passed")]),
    ).toEqual({
      id: LB,
      status: "ready",
      allHealthy: true,
      targets: [
        { targetId: "10.126.1.10", healthy: true, status: "passed" },
        { targetId: "10.126.1.11", healthy: true, status: "passed" },
      ],
    });
  });

  it("isn't for any other check, for a balancer that isn't ready, or without servers", async () => {
    for (const check of ["unknown", "neutral", "failed", "condpass"]) {
      const answer = await health("ready", [
        stats("10.126.1.10", "passed"),
        stats("10.126.1.11", check),
      ]);
      expect(answer.allHealthy, check).toBe(false);
      expect(answer.targets[1]).toEqual({ targetId: "10.126.1.11", healthy: false, status: check });
    }
    expect((await health("pending", [stats("10.126.1.10", "passed")])).allHealthy).toBe(false);
    expect((await health("ready", [])).allHealthy).toBe(false);
  });

  it("counts a server once, healthy only when each of the balancer's machines reaches it", async () => {
    const answer = await health("ready", [
      stats("10.126.1.10", "passed", "a"),
      stats("10.126.1.10", "failed", "b"),
      stats("10.126.1.10", "passed", "c"),
    ]);
    expect(answer.targets).toEqual([{ targetId: "10.126.1.10", healthy: false, status: "failed" }]);
  });

  it("refuses an id without its zone", async () => {
    await expect(api({}).balancers.health("11111111")).rejects.toThrow(
      /not a Scaleway load balancer id/,
    );
  });
});

describe("the certificate of a Scaleway load balancer", () => {
  const input = {
    name: "opscrew-shop-origin",
    certificate: CERTIFICATE,
    privateKey: KEY,
    loadBalancerId: LB,
  };
  const LIST = `GET ${LB_PATH}/certificates`;
  const CREATE = `POST ${LB_PATH}/certificates`;

  it("is uploaded to that load balancer with its key, and used once Scaleway took it", async () => {
    const pending = certificate({ status: "pending", fingerprint: "" });
    const { balancers, calls, waits } = api({
      [LIST]: { certificates: [], total_count: 0 },
      [CREATE]: pending,
      [`GET ${CERTIFICATES}/${pending.id}`]: [pending, certificate()],
    });
    expect(await balancers.uploadCertificate?.(input)).toEqual({
      id: `fr-par-1/${pending.id}`,
      name: "opscrew-shop-origin",
    });
    expect(calls.find(({ method }) => method === "POST")?.body).toEqual({
      name: "opscrew-shop-origin",
      custom_certificate: { certificate_chain: `${CERTIFICATE}${KEY}\n` },
    });
    expect(waits).toHaveLength(2);
  });

  it("is used again when it is there already, and never when another has its name", async () => {
    const same = api({ [LIST]: { certificates: [certificate()], total_count: 1 } });
    expect(await same.balancers.uploadCertificate?.(input)).toMatchObject({
      id: `fr-par-1/${certificate().id}`,
    });
    expect(same.calls.every(({ method }) => method === "GET")).toBe(true);

    const other = api({
      [LIST]: { certificates: [certificate({ fingerprint: "00" })], total_count: 1 },
    });
    await expect(other.balancers.uploadCertificate?.(input)).rejects.toThrow(/refused to reuse it/);
  });

  it("says why Scaleway refused it, without the key", async () => {
    const { balancers } = api({
      [LIST]: { certificates: [], total_count: 0 },
      [CREATE]: certificate({ status: "error", status_details: "invalid key" }),
    });
    const refused = await balancers.uploadCertificate?.(input).catch((error: Error) => error);
    expect(String(refused)).toMatch(/status: error, invalid key/);
    expect(JSON.stringify(refused)).not.toContain(KEY);
  });

  it("needs the load balancer it belongs to", async () => {
    const { loadBalancerId: _, ...without } = input;
    await expect(api({}).balancers.uploadCertificate?.(without)).rejects.toThrow(
      /belongs to a load balancer/,
    );
  });

  it("is deleted by its id, and gone already is fine", async () => {
    const id = certificate().id;
    const { balancers } = api({ [`DELETE ${CERTIFICATES}/${id}`]: [null] });
    expect(await balancers.deleteCertificate?.(`fr-par-1/${id}`)).toBe(true);
    expect(await balancers.deleteCertificate?.(`fr-par-1/${id}`)).toBe(false);
    expect(await balancers.deleteCertificate?.("opscrew-shop-origin")).toBe(false);
  });
});
