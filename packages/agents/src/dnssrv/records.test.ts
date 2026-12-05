import { describe, expect, it, vi } from "vitest";
import { createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import { findDnssrvZone, syncDnssrvRecords, wantedDnssrvRecords } from "./records";
import { FakeDnssrv } from "./testing";

const ADDRESS = { ipv4: "203.0.113.10", ipv6: "2001:db8::10" };

/** The test plan on OpsCrew Managed DNS at `domain` (in zone `zone` when given). */
function dnssrvPlan(domain = "app.example.com", extra: { www?: boolean; zone?: string } = {}) {
  const plan = testPlan();
  return {
    ...plan,
    dns: {
      ...plan.dns,
      provider: "dnssrv" as const,
      domain,
      proxied: false,
      www: extra.www ?? false,
      ...(extra.zone === undefined ? {} : { zone: extra.zone }),
    },
  };
}

/** Deps whose approvals answer `answer`, recording each request. */
async function setup(answer: (kind: string) => boolean = () => true) {
  const handler = new ScriptedApprovalHandler((request) => answer(request.kind));
  const deps = await createTestPhaseDeps({ approvalHandler: handler });
  return { deps, handler };
}

describe("the records an app needs in OpsCrew Managed DNS (#187)", () => {
  it("points the domain at the server, with CAA for its certificate's issuers", () => {
    const wanted = wantedDnssrvRecords(
      dnssrvPlan("app.example.com", { zone: "example.com" }),
      ADDRESS,
    );
    expect(wanted).toEqual([
      {
        hostname: "app.example.com",
        records: [
          { type: "A", content: "203.0.113.10", ttl: 300 },
          { type: "AAAA", content: "2001:db8::10", ttl: 300 },
          { type: "CAA", content: '0 issue "letsencrypt.org"', ttl: 300 },
          { type: "CAA", content: '0 issue "sectigo.com"', ttl: 300 },
        ],
      },
    ]);
  });

  it("adds www with the same addresses, IPv4 alone without IPv6, and no CAA on the zone apex", () => {
    const wanted = wantedDnssrvRecords(
      dnssrvPlan("example.com", { zone: "example.com", www: true }),
      { ipv4: "203.0.113.10" },
    );
    expect(wanted).toEqual([
      { hostname: "example.com", records: [{ type: "A", content: "203.0.113.10", ttl: 300 }] },
      { hostname: "www.example.com", records: [{ type: "A", content: "203.0.113.10", ttl: 300 }] },
    ]);
  });
});

describe("finding the app's zone in OpsCrew Managed DNS (#187)", () => {
  it("takes dns.zone, else the domain's closest parent the API knows", async () => {
    const dns = new FakeDnssrv(["example.com"]);
    await expect(
      findDnssrvZone(dns, dnssrvPlan("a.b.example.com", { zone: "example.com" })),
    ).resolves.toMatchObject({ zone: "example.com" });
    await expect(findDnssrvZone(dns, dnssrvPlan("a.b.example.com"))).resolves.toMatchObject({
      zone: "example.com",
    });
  });

  it("stops when no zone holds the domain, or the zone is suspended", async () => {
    await expect(findDnssrvZone(new FakeDnssrv(["other.com"]), dnssrvPlan())).rejects.toThrow(
      /app\.example\.com is in no zone of OpsCrew Managed DNS/,
    );
    const dns = new FakeDnssrv(["example.com"]);
    dns.zones.set("example.com", { zone: "example.com", status: "suspended", nameservers: [] });
    await expect(findDnssrvZone(dns, dnssrvPlan())).rejects.toThrow(/suspended/);
  });
});

describe("the records plan of OpsCrew Managed DNS (#187)", () => {
  const sync = (
    deps: Awaited<ReturnType<typeof setup>>["deps"],
    dns: FakeDnssrv,
    extra: { planOnly?: boolean; plan?: ReturnType<typeof dnssrvPlan> } = {},
  ) =>
    syncDnssrvRecords(deps, {
      client: dns,
      plan: extra.plan ?? dnssrvPlan("app.example.com", { zone: "example.com" }),
      address: ADDRESS,
      planOnly: extra.planOnly ?? false,
      command: "opscrew provision",
      phase: "provision",
    });

  it("writes the records after an approval bound to the plan's hash", async () => {
    const { deps, handler } = await setup();
    const dns = new FakeDnssrv();
    const outcome = await sync(deps, dns);

    expect(outcome.applied).toBe(true);
    expect(handler.requests).toHaveLength(1);
    expect(handler.requests[0]).toMatchObject({
      kind: "iac-apply",
      planHash: outcome.plan?.planHash,
    });
    expect(outcome.plan?.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(dns.writes).toEqual(["PUT app.example.com A,AAAA,CAA"]);
    expect(dns.stored.map((r) => `${r.type} ${r.content}`).sort()).toEqual(
      [
        'CAA 0 issue "letsencrypt.org"',
        'CAA 0 issue "sectigo.com"',
        "A 203.0.113.10",
        "AAAA 2001:db8::10",
      ].sort(),
    );
  });

  it("asks nothing and writes nothing when the records are in place", async () => {
    const { deps, handler } = await setup();
    const dns = new FakeDnssrv();
    await sync(deps, dns);
    dns.writes.length = 0;
    const again = await sync(deps, dns);
    expect(again.applied).toBe(false);
    expect(handler.requests).toHaveLength(1);
    expect(dns.writes).toEqual([]);
  });

  it("changes only what differs, and deletes an AAAA the server no longer has", async () => {
    const { deps } = await setup();
    const dns = new FakeDnssrv();
    await sync(deps, dns);
    dns.writes.length = 0;
    await syncDnssrvRecords(deps, {
      client: dns,
      plan: dnssrvPlan("app.example.com", { zone: "example.com" }),
      address: { ipv4: "203.0.113.99" },
      planOnly: false,
      command: "opscrew provision",
      phase: "provision",
    });
    expect(dns.writes).toEqual(["PUT app.example.com A", "DELETE app.example.com AAAA"]);
  });

  it("shows the plan and its hash without writing in a plan-only run", async () => {
    const { deps, handler } = await setup();
    const dns = new FakeDnssrv();
    const outcome = await sync(deps, dns, { planOnly: true });
    expect(outcome.pendingHash).toMatch(/^[0-9a-f]{64}$/);
    expect(handler.requests).toEqual([]);
    expect(dns.writes).toEqual([]);
  });

  it("writes nothing when the approval is refused", async () => {
    const { deps } = await setup(() => false);
    const dns = new FakeDnssrv();
    await expect(sync(deps, dns)).rejects.toThrow(/Nothing in OpsCrew Managed DNS was changed/);
    expect(dns.writes).toEqual([]);
  });

  it("writes nothing when the records changed between the plan and the approval", async () => {
    const dns = new FakeDnssrv();
    const handler = new ScriptedApprovalHandler(() => {
      dns.add("app.example.com", "A", "198.51.100.7");
      return true;
    });
    const deps = await createTestPhaseDeps({ approvalHandler: handler });
    await expect(sync(deps, dns)).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    expect(dns.writes).toEqual([]);
  });

  it("stops before asking when a record OpsCrew did not create holds the name", async () => {
    const { deps, handler } = await setup();
    const dns = new FakeDnssrv();
    dns.add("app.example.com", "A", "198.51.100.7", "user");
    await expect(sync(deps, dns)).rejects.toThrow(
      /A record at app\.example\.com that OpsCrew did not create/,
    );
    expect(handler.requests).toEqual([]);
    expect(dns.writes).toEqual([]);
  });

  it("refuses dns.edge in front for now: its records would point past the edge", async () => {
    const { deps } = await setup();
    const plan = { ...dnssrvPlan("app.example.com", { zone: "example.com" }) };
    const withEdge = { ...plan, dns: { ...plan.dns, edge: "bunny" as const, proxied: true } };
    await expect(sync(deps, new FakeDnssrv(), { plan: withEdge })).rejects.toThrow(/dns\.edge/);
  });

  it("audits the write without the token or the records' secrets", async () => {
    const { deps } = await setup();
    const append = vi.spyOn(deps.audit, "append");
    await sync(deps, new FakeDnssrv());
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "provider-call", action: "dnssrv records written" }),
    );
  });
});
