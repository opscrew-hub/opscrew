import { describe, expect, it } from "vitest";
import { recordServerAddress } from "../shared/server-record";
import { createTestPhaseDeps, testPlan } from "../testing";
import { dnssrvDrift } from "./drift";
import { recordDnssrvEdge } from "./edge";
import { FakeDnssrv } from "./testing";

/** The test plan with its domain in OpsCrew Managed DNS. */
function dnssrvPlan() {
  const plan = testPlan();
  return {
    ...plan,
    dns: {
      ...plan.dns,
      provider: "dnssrv" as const,
      domain: "app.example.com",
      proxied: false,
      zone: "example.com",
    },
  };
}

describe("opscrew drift compares the records in OpsCrew Managed DNS (#187)", () => {
  async function setup() {
    const deps = await createTestPhaseDeps();
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.10" });
    const dns = new FakeDnssrv(["example.com"]);
    return { deps, dns };
  }

  it("reports nothing when the records point at the server", async () => {
    const { deps, dns } = await setup();
    dns.add("app.example.com", "A", "203.0.113.10");
    dns.add("app.example.com", "CAA", '0 issue "letsencrypt.org"');
    dns.add("app.example.com", "CAA", '0 issue "sectigo.com"');
    await expect(dnssrvDrift(deps, dnssrvPlan(), dns, [])).resolves.toEqual([]);
  });

  it("reports a record changed elsewhere, and one that is gone", async () => {
    const { deps, dns } = await setup();
    dns.add("app.example.com", "A", "198.51.100.7");
    const drift = await dnssrvDrift(deps, dnssrvPlan(), dns, []);
    expect(drift).toEqual([
      {
        address: "dnssrv_record.A.app.example.com",
        type: "dnssrv_record",
        name: "A app.example.com",
        provider: "dnssrv",
        action: "update",
        attributes: ["content"],
      },
      {
        address: "dnssrv_record.CAA.app.example.com",
        type: "dnssrv_record",
        name: "CAA app.example.com",
        provider: "dnssrv",
        action: "delete",
        attributes: [],
      },
    ]);
  });

  it("notes what it could not compare instead of stopping", async () => {
    const deps = await createTestPhaseDeps();
    const notes: string[] = [];
    await expect(dnssrvDrift(deps, dnssrvPlan(), new FakeDnssrv(), notes)).resolves.toEqual([]);
    expect(notes[0]).toContain("no record of the server's address");

    const { deps: withAddress, dns } = await setup();
    dns.add("app.example.com", "A", "198.51.100.7", "user");
    const foreign: string[] = [];
    await expect(dnssrvDrift(withAddress, dnssrvPlan(), dns, foreign)).resolves.toEqual([]);
    expect(foreign[0]).toContain("OpsCrew did not create");
  });

  it("does nothing for another DNS provider", async () => {
    const deps = await createTestPhaseDeps();
    await expect(dnssrvDrift(deps, testPlan(), new FakeDnssrv(), [])).resolves.toEqual([]);
  });
});

describe("opscrew drift without OpsCrew Managed DNS's token (#187)", () => {
  it("notes it and goes on, never stopping the report", async () => {
    const deps = await createTestPhaseDeps({ env: {} });
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.10" });
    const notes: string[] = [];
    await expect(dnssrvDrift(deps, dnssrvPlan(), undefined, notes)).resolves.toEqual([]);
    expect(notes[0]).toContain("OPSCREW_DNSSRV_TOKEN is not set");
  });
});

describe("opscrew drift with an edge in front of OpsCrew Managed DNS (#599)", () => {
  const behindEdge = () => {
    const plan = dnssrvPlan();
    return { ...plan, dns: { ...plan.dns, proxied: true, edge: "bunny" as const } };
  };

  it("compares the name with the edge's hostname, never with the server", async () => {
    const deps = await createTestPhaseDeps();
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.10" });
    await recordDnssrvEdge(deps.paths, behindEdge(), {
      displayName: "Bunny.net",
      cname: "opscrew-shop.b-cdn.net",
      ipv4: [],
      ipv6: [],
      validation: [],
    });
    const dns = new FakeDnssrv(["example.com"]);
    dns.add("app.example.com", "CNAME", "opscrew-shop.b-cdn.net");
    await expect(dnssrvDrift(deps, behindEdge(), dns, [])).resolves.toEqual([]);

    const moved = new FakeDnssrv(["example.com"]);
    moved.add("app.example.com", "A", "203.0.113.10");
    const drift = await dnssrvDrift(deps, behindEdge(), moved, []);
    expect(drift.map((d) => d.name)).toContain("CNAME app.example.com");
  });

  it("notes that it can't compare on a computer without the edge's record", async () => {
    const deps = await createTestPhaseDeps();
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.10" });
    const notes: string[] = [];
    await expect(dnssrvDrift(deps, behindEdge(), new FakeDnssrv(), notes)).resolves.toEqual([]);
    expect(notes[0]).toContain("no record of the edge's hostname");
  });
});
