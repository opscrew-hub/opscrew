import { X509Certificate } from "node:crypto";
import { generateP256, OpsCrewError, Redactor, selfSignedClientCertificate } from "@opscrew/core";
import { type FakeReply, fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { fakeSleep, fixture, hetznerFetch, param } from "./__fixtures__/fixtures";
import { HetznerCatalog, StaticHetznerCatalog } from "./catalog";
import { hetznerConnector } from "./connector";

const token = fakeSecret("hcloud-token");

function connector(
  routes: Record<string, FakeReply | FakeReply[]>,
  env: Record<string, string> = { HCLOUD_TOKEN: token },
  redactor?: Redactor,
) {
  const fake = hetznerFetch(routes);
  return {
    connector: hetznerConnector({
      env,
      fetch: fake.fetch,
      sleep: fakeSleep().sleep,
      ...(redactor ? { redactor } : {}),
    }),
    calls: fake.calls,
  };
}

describe("hetznerConnector", () => {
  it("describes the least-privilege credential", () => {
    const { connector: c } = connector({});
    expect(c.id).toBe("hetzner");
    expect(c.credentials).toMatchObject({
      envVars: ["HCLOUD_TOKEN"],
      scopes: ["Read & Write"],
      createUrl: "https://console.hetzner.cloud/",
    });
  });

  it("verifies credentials by listing one location", async () => {
    const { connector: c, calls } = connector({
      "/locations": { body: fixture("locations.json") },
    });
    expect(c.catalog()).toBeInstanceOf(HetznerCatalog);
    expect(await c.verifyCredentials()).toMatchObject({ ok: true });
    expect(param(calls[0], "per_page")).toBe("1");
  });

  it("reports an invalid token without leaking it", async () => {
    const { connector: c } = connector({
      "/locations": {
        status: 401,
        body: { error: { code: "unauthorized", message: `token ${token} is invalid` } },
      },
    });
    const check = await c.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(check.message).toContain("Hetzner rejected the API token");
    expect(check.message).not.toContain(token);
    expect(check.message).toContain("[REDACTED");
  });

  it("reports a missing token and falls back to the static catalogue", async () => {
    const { connector: c, calls } = connector({}, {});
    const check = await c.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(check.message).toContain("HCLOUD_TOKEN");
    expect(c.client).toBeUndefined();
    expect(c.catalog()).toBeInstanceOf(StaticHetznerCatalog);
    const offers = await c.catalog().listOffers("nbg1");
    expect(offers.map((o) => o.id)).toContain("cx23");
    expect(calls).toHaveLength(0);
  });

  it("registers the token with a shared redactor", async () => {
    const redactor = new Redactor();
    const { connector: c } = connector(
      {
        "/locations": {
          status: 403,
          body: { error: { code: "forbidden", message: `no ${token}` } },
        },
      },
      { HCLOUD_TOKEN: token },
      redactor,
    );
    const check = await c.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(check.message).toContain("HTTP 403");
    expect(check.message).not.toContain(token);
    expect(redactor.redact(token)).not.toContain(token);
  });

  it("verifies certificate fingerprint before reusing an existing Hetzner certificate", async () => {
    const key1 = generateP256();
    const cert1 = selfSignedClientCertificate({
      key: key1.privateKey,
      commonName: "shop.example.com",
      days: 30,
      now: new Date("2026-12-04T00:00:00Z"),
      keyCertSign: false,
    });
    const key2 = generateP256();
    const cert2 = selfSignedClientCertificate({
      key: key2.privateKey,
      commonName: "shop.example.com",
      days: 30,
      now: new Date("2026-12-04T00:00:00Z"),
      keyCertSign: false,
    });
    const fp1 = new X509Certificate(cert1).fingerprint256;

    // Matching certificate fingerprint is reused without POSTing.
    const reuse = connector({
      "/certificates": {
        body: { certificates: [{ id: 77, name: "shop-lb-origin", fingerprint: fp1 }] },
      },
    });
    await expect(
      reuse.connector.loadBalancers?.uploadCertificate?.({
        name: "shop-lb-origin",
        certificate: cert1,
        privateKey: key1.privateKey,
      }),
    ).resolves.toEqual({ id: "77", name: "shop-lb-origin" });
    expect(reuse.calls.filter((c) => c.method === "POST")).toHaveLength(0);

    // Mismatched certificate with the same name is refused instead of silently reused.
    const mismatch = connector({
      "/certificates": {
        body: { certificates: [{ id: 77, name: "shop-lb-origin", certificate: cert2 }] },
      },
    });
    const err = await mismatch.connector.loadBalancers
      ?.uploadCertificate?.({
        name: "shop-lb-origin",
        certificate: cert1,
        privateKey: key1.privateKey,
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("PROVIDER_ERROR");
    expect((err as OpsCrewError).message).toContain("fingerprint does not match");
  });
});
