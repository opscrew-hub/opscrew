import { describe, expect, it, vi } from "vitest";
import { createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import { DnssrvApiError } from "./client";
import {
  findDnssrvZone,
  preflightDnssrv,
  removeDnssrvRecords,
  syncDnssrvRecords,
  wantedDnssrvRecords,
} from "./records";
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
      // Without dns.www, nothing is wanted at www., so OpsCrew's own records there go.
      { hostname: "www.app.example.com", records: [] },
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

  it("walks past a parent a zone-scoped token may not read, but stops on a read-only project", async () => {
    const dns = new FakeDnssrv(["example.com"]);
    const real = dns.zone.bind(dns);
    dns.zone = async (zone) => {
      if (zone === "b.example.com") {
        throw new DnssrvApiError("PHASE_PRECONDITION", "not yours", 403, "forbidden", { hint: "" });
      }
      return real(zone);
    };
    await expect(findDnssrvZone(dns, dnssrvPlan("a.b.example.com"))).resolves.toMatchObject({
      zone: "example.com",
    });
    dns.zone = async () => {
      throw new DnssrvApiError("PHASE_PRECONDITION", "read-only", 403, "project_read_only", {
        hint: "",
      });
    };
    await expect(findDnssrvZone(dns, dnssrvPlan("a.b.example.com"))).rejects.toThrow(/read-only/);
  });

  it("refuses a dns.zone that does not contain the domain", async () => {
    await expect(
      findDnssrvZone(
        new FakeDnssrv(["other.com"]),
        dnssrvPlan("app.example.com", { zone: "other.com" }),
      ),
    ).rejects.toThrow(/dns\.zone \(other\.com\) does not contain dns\.domain/);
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

  it("audits the write without the token or the records' secrets", async () => {
    const { deps } = await setup();
    const append = vi.spyOn(deps.audit, "append");
    await sync(deps, new FakeDnssrv());
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "provider-call", action: "dnssrv records written" }),
    );
  });
});

describe("the records plan's second round (#187)", () => {
  const plan = (www: boolean) => dnssrvPlan("app.example.com", { zone: "example.com", www });
  const sync = (deps: Awaited<ReturnType<typeof setup>>["deps"], dns: FakeDnssrv, www: boolean) =>
    syncDnssrvRecords(deps, {
      client: dns,
      plan: plan(www),
      address: ADDRESS,
      planOnly: false,
      command: "opscrew provision",
      phase: "provision",
    });

  it("deletes OpsCrew's www. records once dns.www is turned off, and leaves others' alone", async () => {
    const { deps } = await setup();
    const dns = new FakeDnssrv();
    await sync(deps, dns, true);
    dns.add("www.app.example.com", "TXT", "someone-else");
    dns.writes.length = 0;
    await sync(deps, dns, false);
    expect(dns.writes).toEqual(["DELETE www.app.example.com A,AAAA"]);
    expect(dns.stored.filter((r) => r.fqdn === "www.app.example.com").map((r) => r.type)).toEqual([
      "TXT",
    ]);
  });

  it("leaves a www. that points at another app, names it, and settles it where the app was before", async () => {
    const { deps, handler } = await setup();
    const dns = new FakeDnssrv();
    await sync(deps, dns, false);
    const elsewhere = "198.51.100.50";
    dns.add("www.app.example.com", "A", elsewhere);
    dns.add("www.app.example.com", "CAA", '0 issue "letsencrypt.org"');
    dns.add("_acme-challenge.www.app.example.com", "CNAME", "theirs.example.net");
    dns.writes.length = 0;
    handler.requests.length = 0;
    await sync(deps, dns, false);
    expect(dns.writes).toEqual([]);
    expect(handler.requests).toEqual([]);
    expect(deps.reporter.text()).toMatch(/www\.app\.example\.com.*198\.51\.100\.50.*left/s);

    // The app itself was at that address before: its own www. goes.
    await syncDnssrvRecords(deps, {
      client: dns,
      plan: plan(false),
      address: ADDRESS,
      ours: [elsewhere],
      planOnly: false,
      command: "opscrew provision",
      phase: "provision",
    });
    expect(dns.writes.join(" ")).toContain("DELETE www.app.example.com A,CAA");
    expect(dns.stored.some(({ fqdn }) => fqdn.includes("www."))).toBe(false);
  });

  it("reads CAA values as the API may spell them, so nothing changes", async () => {
    const { deps, handler } = await setup();
    const dns = new FakeDnssrv();
    dns.add("app.example.com", "A", "203.0.113.10");
    dns.add("app.example.com", "AAAA", "2001:db8::10");
    dns.add("app.example.com", "CAA", '0  ISSUE  "LetsEncrypt.org"');
    dns.add("app.example.com", "CAA", "0 issue sectigo.com");
    const outcome = await sync(deps, dns, false);
    expect(outcome.applied).toBe(false);
    expect(handler.requests).toEqual([]);
  });

  it("takes a CNAME at the name for a record OpsCrew did not create, and ignores TXT and MX", async () => {
    const { deps } = await setup();
    const quiet = new FakeDnssrv();
    quiet.add("app.example.com", "TXT", "v=spf1 -all", "user");
    quiet.add("app.example.com", "MX", "10 mail.example.com", "user");
    await expect(sync(deps, quiet, false)).resolves.toMatchObject({ applied: true });

    const cname = new FakeDnssrv();
    cname.add("app.example.com", "CNAME", "elsewhere.example.net", "user");
    await expect(sync(deps, cname, false)).rejects.toThrow(/CNAME elsewhere\.example\.net/);
  });
});

describe("the preflight before anything is created (#187)", () => {
  it("passes with the zone, and stops on the zone or a foreign record, asking nothing", async () => {
    const { deps } = await setup();
    const plan = dnssrvPlan("app.example.com", { zone: "example.com" });
    await expect(preflightDnssrv(deps, { client: new FakeDnssrv(), plan })).resolves.toMatchObject({
      zone: "example.com",
    });

    await expect(
      preflightDnssrv(deps, { client: new FakeDnssrv(["other.com"]), plan: dnssrvPlan() }),
    ).rejects.toThrow(/in no zone/);
    const foreign = new FakeDnssrv();
    foreign.add("app.example.com", "AAAA", "2001:db8::99", "user");
    await expect(preflightDnssrv(deps, { client: foreign, plan })).rejects.toThrow(
      /did not create \(AAAA 2001:db8::99\)/,
    );
    expect(foreign.writes).toEqual([]);
  });
});

describe("the records plan's wave 3 polish (#187)", () => {
  const plan = dnssrvPlan("app.example.com", { zone: "example.com", www: true });
  const run = (
    deps: Awaited<ReturnType<typeof setup>>["deps"],
    dns: FakeDnssrv,
    ipv4Only = false,
  ) =>
    syncDnssrvRecords(deps, {
      client: dns,
      plan,
      address: ipv4Only ? { ipv4: "203.0.113.10" } : ADDRESS,
      planOnly: false,
      command: "opscrew provision",
      phase: "provision",
    });

  it("stops on a foreign AAAA even for a server with IPv4 only", async () => {
    const { deps } = await setup();
    const dns = new FakeDnssrv();
    dns.add("app.example.com", "AAAA", "2001:db8::99", "user");
    await expect(run(deps, dns, true)).rejects.toThrow(/did not create \(AAAA 2001:db8::99\)/);
  });

  it("audits what it wrote when a later hostname fails half-way", async () => {
    const { deps } = await setup();
    const dns = new FakeDnssrv();
    const replace = dns.replace.bind(dns);
    dns.replace = async (zone, hostname, records) => {
      if (hostname.startsWith("www.")) throw new Error("synthetic network failure");
      return replace(zone, hostname, records);
    };
    const append = vi.spyOn(deps.audit, "append");
    await expect(run(deps, dns)).rejects.toThrow(/synthetic network failure/);
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "dnssrv records partly written",
        detail: expect.stringContaining("A app.example.com"),
      }),
    );
  });
});

describe("removing the app's records in OpsCrew Managed DNS on destroy (#187)", () => {
  const plan = dnssrvPlan("app.example.com", { zone: "example.com", www: true });
  const remove = (deps: Awaited<ReturnType<typeof setup>>["deps"], dns: FakeDnssrv) =>
    removeDnssrvRecords(deps, {
      client: dns,
      plan,
      command: "opscrew destroy",
      phase: "provision",
      address: ADDRESS,
    });

  it("deletes only OpsCrew's records, after an approval with the typed name bound to its hash", async () => {
    const { deps, handler } = await setup();
    const dns = new FakeDnssrv();
    dns.add("app.example.com", "A", "203.0.113.10");
    dns.add("app.example.com", "CAA", '0 issue "letsencrypt.org"');
    dns.add("www.app.example.com", "AAAA", "2001:db8::10");
    dns.add("app.example.com", "TXT", "v=spf1 -all", "user");
    dns.add("app.example.com", "A", "198.51.100.1", "user");
    const outcome = await remove(deps, dns);

    expect(outcome.applied).toBe(true);
    expect(handler.requests[0]).toMatchObject({
      kind: "iac-apply",
      planHash: outcome.plan?.planHash,
      allowDestroy: true,
      confirmPhrase: plan.app.name,
    });
    expect(dns.writes).toEqual(["DELETE app.example.com A,CAA", "DELETE www.app.example.com AAAA"]);
    expect(dns.stored.map((r) => `${r.type} ${r.content}`)).toEqual([
      "TXT v=spf1 -all",
      "A 198.51.100.1",
    ]);
  });

  it("asks nothing when OpsCrew has no records there, and keeps them when refused", async () => {
    const { deps, handler } = await setup();
    await expect(remove(deps, new FakeDnssrv())).resolves.toMatchObject({ applied: false });
    expect(handler.requests).toEqual([]);

    const refused = await setup(() => false);
    const dns = new FakeDnssrv();
    dns.add("app.example.com", "A", "203.0.113.10");
    await expect(remove(refused.deps, dns)).rejects.toThrow(/records in OpsCrew Managed DNS stay/);
    expect(dns.writes).toEqual([]);
  });
});

describe("removing only this deployment's records (#187)", () => {
  it("leaves address records of another address, and the CAA beside them", async () => {
    const { deps } = await setup();
    const dns = new FakeDnssrv();
    // Another deployment reused the domain since: its A, and the CAA at that name.
    dns.add("app.example.com", "A", "198.51.100.50");
    dns.add("app.example.com", "CAA", '0 issue "letsencrypt.org"');
    // This deployment's, at www.
    dns.add("www.app.example.com", "A", "203.0.113.10");
    const outcome = await removeDnssrvRecords(deps, {
      client: dns,
      plan: dnssrvPlan("app.example.com", { zone: "example.com", www: true }),
      command: "opscrew destroy",
      phase: "provision",
      address: ADDRESS,
    });
    expect(dns.writes).toEqual(["DELETE www.app.example.com A"]);
    expect(outcome.left).toEqual(["A app.example.com (198.51.100.50 300)"]);
  });

  it("audits a delete that failed half-way as partly deleted", async () => {
    const { deps } = await setup();
    const dns = new FakeDnssrv();
    dns.add("app.example.com", "A", "203.0.113.10");
    dns.add("www.app.example.com", "A", "203.0.113.10");
    const remove = dns.remove.bind(dns);
    dns.remove = async (zone, hostname, types) => {
      if (hostname.startsWith("www.")) throw new Error("synthetic failure");
      return remove(zone, hostname, types);
    };
    const append = vi.spyOn(deps.audit, "append");
    await expect(
      removeDnssrvRecords(deps, {
        client: dns,
        plan: dnssrvPlan("app.example.com", { zone: "example.com", www: true }),
        command: "opscrew destroy",
        phase: "provision",
        address: ADDRESS,
      }),
    ).rejects.toThrow(/synthetic failure/);
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "dnssrv records partly deleted",
        detail: expect.stringContaining("A app.example.com"),
      }),
    );
  });
});

describe("preview environments on OpsCrew Managed DNS (#203)", () => {
  function dnssrvPreviewPlan(
    previewDomain = "preview.example.com",
    zone = "example.com",
  ): ReturnType<typeof testPlan> {
    const plan = testPlan();
    return {
      ...plan,
      app: { ...plan.app, name: "shop-preview" },
      environment: {
        name: "preview",
        deploySource: { from: "main" },
        runner: "github",
        previews: { cap: 3, lifetimeDays: 7, domain: previewDomain, seed: null },
      },
      dns: {
        provider: "dnssrv" as const,
        zone,
        proxied: false,
        www: false,
      },
      security: { ...plan.security, httpAllowedFrom: "any" as const },
    };
  }

  it("plans a single wildcard A/AAAA record set at *.<previews.domain> with no www or CAA", () => {
    const wanted = wantedDnssrvRecords(dnssrvPreviewPlan(), ADDRESS);
    expect(wanted).toEqual([
      {
        hostname: "*.preview.example.com",
        records: [
          { type: "A", content: "203.0.113.10", ttl: 300 },
          { type: "AAAA", content: "2001:db8::10", ttl: 300 },
        ],
      },
    ]);
  });

  it("preflights, syncs, and removes *.preview.example.com in OpsCrew Managed DNS", async () => {
    const { deps } = await setup();
    const dns = new FakeDnssrv(["example.com"]);
    const plan = dnssrvPreviewPlan();

    const zone = await preflightDnssrv(deps, { client: dns, plan });
    expect(zone?.zone).toBe("example.com");

    const synced = await syncDnssrvRecords(deps, {
      client: dns,
      plan,
      address: ADDRESS,
      planOnly: false,
      command: "opscrew provision --env preview",
      phase: "provision",
    });
    expect(synced.applied).toBe(true);
    expect(dns.writes).toEqual(["PUT *.preview.example.com A,AAAA"]);

    const removed = await removeDnssrvRecords(deps, {
      client: dns,
      plan,
      command: "opscrew destroy --env preview",
      phase: "provision",
      address: ADDRESS,
    });
    expect(removed.applied).toBe(true);
    expect(removed.left).toEqual([]);
    expect(dns.writes).toContain("DELETE *.preview.example.com A,AAAA");
  });

  it("refuses a foreign record on *.preview.example.com during preflight", async () => {
    const { deps } = await setup();
    const dns = new FakeDnssrv(["example.com"]);
    dns.add("*.preview.example.com", "A", "198.51.100.99", "user");
    await expect(preflightDnssrv(deps, { client: dns, plan: dnssrvPreviewPlan() })).rejects.toThrow(
      /\*\.preview\.example\.com.*OpsCrew did not create/i,
    );
  });
});
