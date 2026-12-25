import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import { type DnssrvEdge, dnssrvEdgeOf, edgesDeleted } from "./edge";
import { preflightDnssrv, removeDnssrvRecords, syncDnssrvRecords } from "./records";
import { FakeDnssrv } from "./testing";

const ADDRESS = { ipv4: "203.0.113.10", ipv6: "2001:db8::10" };

const BUNNY: DnssrvEdge = {
  displayName: "Bunny.net",
  cname: "opscrew-shop.b-cdn.net",
  ipv4: [],
  ipv6: [],
  validation: [],
};
const FASTLY: DnssrvEdge = {
  displayName: "Fastly",
  cname: "t.sni.global.fastly.net",
  ipv4: ["151.101.2.132", "151.101.66.132"],
  ipv6: ["2a04:4e42::644"],
  validation: [{ name: "_acme-challenge.app.example.com", target: "abc.fastly-validations.com" }],
};

type EdgeId = "bunny" | "gcore" | "fastly";

function plan(edge?: EdgeId, domain = "app.example.com", www = false) {
  const base = testPlan();
  return {
    ...base,
    dns: {
      provider: "dnssrv" as const,
      domain,
      zone: "example.com",
      proxied: edge !== undefined,
      www,
      ...(edge === undefined ? {} : { edge }),
    },
    security: { ...base.security, httpAllowedFrom: edge === undefined ? "any" : "edge" } as const,
  };
}

async function setup() {
  const handler = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({ approvalHandler: handler });
  const dns = new FakeDnssrv();
  const sync = (p: ReturnType<typeof plan>, edge?: DnssrvEdge) =>
    syncDnssrvRecords(deps, {
      client: dns,
      plan: p,
      address: ADDRESS,
      ...(edge === undefined ? {} : { edge }),
      planOnly: false,
      command: "opscrew provision",
      phase: "provision",
    });
  const stored = () => dns.stored.map((r) => `${r.type} ${r.fqdn} ${r.content}`).sort();
  return { deps, handler, dns, sync, stored };
}

describe("an edge in front of OpsCrew Managed DNS (#599)", () => {
  it("points a name below the apex at the edge with a CNAME, www. too, and writes no CAA", async () => {
    const { dns, sync, stored } = await setup();
    await sync(plan("bunny", "app.example.com", true), BUNNY);
    expect(stored()).toEqual([
      "CNAME app.example.com opscrew-shop.b-cdn.net",
      "CNAME www.app.example.com opscrew-shop.b-cdn.net",
    ]);
    expect(dns.writes).toEqual(["PUT app.example.com CNAME", "PUT www.app.example.com CNAME"]);
  });

  it("uses ALIAS at the apex and says what that costs", async () => {
    const { handler, sync, stored } = await setup();
    await sync(plan("bunny", "example.com", true), BUNNY);
    expect(stored()).toEqual([
      "ALIAS example.com opscrew-shop.b-cdn.net",
      "CNAME www.example.com opscrew-shop.b-cdn.net",
    ]);
    expect(handler.requests[0]?.details).toMatch(/near OpsCrew's name servers/);
    expect(handler.requests[0]?.details).toContain("www.example.com");
  });

  it("uses the edge's anycast addresses at the apex when it publishes them", async () => {
    const { handler, sync, stored } = await setup();
    await sync(plan("fastly", "example.com"), { ...FASTLY, validation: [] });
    expect(stored()).toEqual([
      "A example.com 151.101.2.132",
      "A example.com 151.101.66.132",
      "AAAA example.com 2a04:4e42::644",
    ]);
    expect(handler.requests[0]?.details).not.toMatch(/near OpsCrew's name servers/);
  });

  it("switches direct to edge and back in one call per name, showing both sides", async () => {
    const { dns, handler, sync, stored } = await setup();
    await sync(plan());
    const direct = stored();
    dns.writes.length = 0;
    await sync(plan("bunny"), BUNNY);
    expect(dns.writes).toEqual(["PUT app.example.com CNAME"]);
    const details = handler.requests[1]?.details ?? "";
    expect(details).toContain("203.0.113.10");
    expect(details).toContain("opscrew-shop.b-cdn.net");
    expect(details).toMatch(/HTTPS/);
    dns.writes.length = 0;
    await sync(plan());
    expect(dns.writes).toEqual(["PUT app.example.com A,AAAA,CAA"]);
    expect(stored()).toEqual(direct);
  });

  it("writes the edge's validation record, and removes its own once it isn't wanted", async () => {
    const { dns, handler, sync, stored } = await setup();
    await sync(plan("fastly"), FASTLY);
    expect(stored()).toEqual([
      "CNAME _acme-challenge.app.example.com abc.fastly-validations.com",
      "CNAME app.example.com t.sni.global.fastly.net",
    ]);
    // Fastly proves the name by DNS, but its certificate takes some minutes after that.
    expect(handler.requests[0]?.details).toMatch(/HTTPS at app\.example\.com: Fastly/);
    dns.add("_acme-challenge.www.app.example.com", "TXT", "someone", "acme");
    await sync(plan("bunny"), BUNNY);
    expect(stored()).toEqual([
      "CNAME app.example.com opscrew-shop.b-cdn.net",
      "TXT _acme-challenge.www.app.example.com someone",
    ]);
  });

  it("never falls back to the server's address when the edge's hostname is unknown", async () => {
    const { dns, handler, sync } = await setup();
    await expect(sync(plan("bunny"))).rejects.toThrow(/hostname/);
    expect(dns.writes).toEqual([]);
    expect(handler.requests).toEqual([]);
  });

  it("stops on any foreign record at a name that becomes a CNAME", async () => {
    const { dns, sync } = await setup();
    dns.add("app.example.com", "TXT", "v=spf1 -all", "user");
    await expect(sync(plan("bunny"), BUNNY)).rejects.toThrow(/did not create \(TXT v=spf1 -all\)/);
    expect(dns.writes).toEqual([]);
  });

  it("stops on the project's own TXT or MX too: a CNAME allows no other record there", async () => {
    const { deps, dns, handler, sync } = await setup();
    dns.add("app.example.com", "TXT", "v=spf1 -all", "opscrew");
    const refused = /TXT v=spf1 -all.*allows no other record/s;
    await expect(preflightDnssrv(deps, { client: dns, plan: plan("bunny") })).rejects.toThrow(
      refused,
    );
    await expect(sync(plan("bunny"), BUNNY)).rejects.toThrow(refused);
    // Serving the app directly, the TXT isn't in the way.
    await expect(preflightDnssrv(deps, { client: dns, plan: plan() })).resolves.toBeDefined();
    expect(handler.requests).toEqual([]);
    expect(dns.writes).toEqual([]);
  });

  it("writes the certificate checks before any name moves, and moves none when one is refused", async () => {
    const { dns, sync, stored } = await setup();
    const fastly: DnssrvEdge = {
      ...FASTLY,
      validation: [
        ...FASTLY.validation,
        { name: "_acme-challenge.www.app.example.com", target: "def.fastly-validations.com" },
      ],
    };
    await sync(plan("bunny", "app.example.com", true), BUNNY);
    const before = stored();
    dns.writes.length = 0;
    dns.elsewhere.push("api.app.example.com");
    const failure = await sync(plan("fastly", "app.example.com", true), fastly).then(
      () => undefined,
      (error: unknown) => error as Error & { hint?: string },
    );
    expect(failure?.message).toContain("_acme-challenge.app.example.com");
    expect(failure?.message).toContain('affects "api.app.example.com"');
    expect(failure?.message).toContain("Fastly");
    expect(failure?.message).not.toContain("OPSCREW_DNSSRV_TOKEN");
    expect(failure?.hint).toContain("the other project");
    expect(failure?.hint).toContain("opscrew provision");
    expect(stored()).toEqual(before);

    // Once nothing is in the way, the same command goes on, the checks first.
    dns.elsewhere.length = 0;
    await sync(plan("fastly", "app.example.com", true), fastly);
    expect(dns.writes).toEqual([
      "PUT _acme-challenge.app.example.com CNAME",
      "PUT _acme-challenge.www.app.example.com CNAME",
      "PUT app.example.com CNAME",
      "PUT www.app.example.com CNAME",
    ]);
  });

  it("deletes old certificate checks only after the names moved", async () => {
    const { dns, sync } = await setup();
    await sync(plan("fastly"), FASTLY);
    dns.writes.length = 0;
    await sync(plan("bunny"), BUNNY);
    expect(dns.writes).toEqual([
      "PUT app.example.com CNAME",
      "DELETE _acme-challenge.app.example.com CNAME",
    ]);
  });

  it("removes on destroy only what points at this deployment's edge", async () => {
    const { deps, dns, sync, stored } = await setup();
    await sync(plan("fastly"), FASTLY);
    const remove = (edge: DnssrvEdge) =>
      removeDnssrvRecords(deps, {
        client: dns,
        plan: plan("fastly"),
        command: "opscrew destroy",
        phase: "provision",
        address: ADDRESS,
        edge,
      });
    const other = await remove({ ...FASTLY, cname: "other.example.net", validation: [] });
    expect(other.left).toHaveLength(2);
    expect(stored()).toHaveLength(2);
    expect((await remove(FASTLY)).left).toEqual([]);
    expect(stored()).toEqual([]);
  });
});

describe("the preflight with an edge (#599)", () => {
  it("stops while the service doesn't take CNAME and ALIAS", async () => {
    const { deps, dns } = await setup();
    dns.recordTypes = undefined;
    await expect(preflightDnssrv(deps, { client: dns, plan: plan("bunny") })).rejects.toThrow(
      /not available in this Managed DNS service yet/,
    );
    await expect(preflightDnssrv(deps, { client: dns, plan: plan() })).resolves.toBeDefined();
  });

  it("stops on a foreign record at the name, and on a TXT where Fastly's CNAME goes", async () => {
    const { deps, dns } = await setup();
    dns.add("_acme-challenge.app.example.com", "TXT", "value", "acme");
    await expect(preflightDnssrv(deps, { client: dns, plan: plan("fastly") })).rejects.toThrow(
      /_acme-challenge\.app\.example\.com/,
    );
    await expect(
      preflightDnssrv(deps, { client: dns, plan: plan("bunny") }),
    ).resolves.toBeDefined();
    dns.add("app.example.com", "MX", "10 mail.example.com", "user");
    await expect(preflightDnssrv(deps, { client: dns, plan: plan("bunny") })).rejects.toThrow(
      /MX 10 mail\.example\.com/,
    );
  });

  it("stops on a CNAME where the server's certificate needs its TXT record", async () => {
    const { deps, dns } = await setup();
    const check = (edge: EdgeId, www = false) =>
      preflightDnssrv(deps, { client: dns, plan: plan(edge, "app.example.com", www) });
    // OpsCrew's own, from an edge before this one, goes with the records plan.
    dns.add("_acme-challenge.app.example.com", "CNAME", "abc.fastly-validations.com");
    await expect(check("bunny")).resolves.toBeDefined();
    dns.stored.length = 0;
    // One certificate covers www. too, proved at the domain's name alone.
    dns.add("_acme-challenge.www.app.example.com", "CNAME", "other.example.net", "user");
    await expect(check("bunny", true)).resolves.toBeDefined();
    dns.add("_acme-challenge.app.example.com", "CNAME", "other.example.net", "user");
    await expect(check("bunny")).rejects.toThrow(
      /CNAME record at _acme-challenge\.app\.example\.com .*Nothing was changed/,
    );
    // Behind Gcore the server signs its own certificate (#607).
    await expect(check("gcore")).resolves.toBeDefined();
  });

  it("stops while a zone isn't delegated, where the certificates need it", async () => {
    const { deps, dns } = await setup();
    dns.zones.set("example.com", {
      zone: "example.com",
      status: "pending_delegation",
      nameservers: ["ns1.example.net"],
    });
    await expect(preflightDnssrv(deps, { client: dns, plan: plan("bunny") })).rejects.toMatchObject(
      {
        message: expect.stringContaining("is not delegated"),
        hint: expect.stringContaining("ns1.example.net"),
      },
    );
  });

  it("refuses Fastly with the server open to everyone: it would have no certificate", async () => {
    const { deps, dns } = await setup();
    const open = plan("fastly");
    await expect(
      preflightDnssrv(deps, {
        client: dns,
        plan: { ...open, security: { ...open.security, httpAllowedFrom: "any" } },
      }),
    ).rejects.toThrow(/security\.httpAllowedFrom/);
  });
});

describe("reading the edge from the infrastructure's outputs (#599)", () => {
  it("reads the hostname, the anycast addresses and the validation records", () => {
    expect(
      dnssrvEdgeOf(plan("fastly"), {
        edge_cname_target: "T.sni.global.fastly.net.",
        edge_ipv4_targets: ["151.101.2.132"],
        edge_ipv6_targets: ["2a04:4e42::644"],
        edge_tls_validation_records: {
          "app.example.com": {
            type: "CNAME",
            name: "_acme-challenge.app.example.com.",
            value: "abc.fastly-validations.com.",
          },
        },
      }),
    ).toEqual({
      displayName: "Fastly",
      cname: "t.sni.global.fastly.net",
      ipv4: ["151.101.2.132"],
      ipv6: ["2a04:4e42::644"],
      validation: FASTLY.validation,
    });
  });

  it("answers nothing without the hostname or without an edge, and refuses another name", () => {
    expect(dnssrvEdgeOf(plan("bunny"), {})).toBeUndefined();
    expect(dnssrvEdgeOf(plan("bunny"), { edge_cname_target: null })).toBeUndefined();
    expect(dnssrvEdgeOf(plan(), { edge_cname_target: "x.b-cdn.net" })).toBeUndefined();
    expect(() =>
      dnssrvEdgeOf(plan("fastly"), {
        edge_cname_target: "t.sni.global.fastly.net",
        edge_tls_validation_records: {
          x: { type: "CNAME", name: "mail.example.com", value: "abc.fastly-validations.com" },
        },
      }),
    ).toThrow(/mail\.example\.com/);
  });
});

describe("the edges an infrastructure plan deletes (#599)", () => {
  const change = (type: string, action: "create" | "delete" | "replace" | "update") => ({
    address: `module.edge.${type}.this`,
    type,
    name: "this",
    provider: "",
    action,
  });

  it("names an edge that goes, not one that stays or another module's resources", () => {
    const changes = [
      change("bunnynet_pullzone", "delete"),
      change("gcore_cdn_resource", "create"),
      { ...change("fastly_service_vcl", "delete"), address: "module.other.fastly_service_vcl.x" },
    ];
    expect(edgesDeleted(changes)).toEqual(["bunny"]);
    // www. turned off deletes a hostname of the edge that stays.
    expect(edgesDeleted([change("bunnynet_pullzone_hostname", "delete")], "bunny")).toEqual([]);
    expect(edgesDeleted([change("bunnynet_pullzone", "replace")])).toEqual([]);
  });
});
