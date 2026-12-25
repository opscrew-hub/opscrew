import { describe, expect, it } from "vitest";
import { tlsStatusReport } from "../status";
import { createTestPhaseDeps, testPlan } from "../testing";
import { runVerifyChecks, type VerifyCheckContext, verifyHosts } from "./checks";

describe("opscrew verify checks a domain in OpsCrew Managed DNS (#187)", () => {
  it("checks the domain, and www. with dns.www, as for a domain on Cloudflare", () => {
    const plan = testPlan();
    const dnssrv = (www: boolean) => ({
      ...plan,
      dns: {
        ...plan.dns,
        provider: "dnssrv" as const,
        domain: "app.example.com",
        proxied: false,
        www,
      },
    });
    expect(verifyHosts(dnssrv(false))).toEqual(["app.example.com"]);
    expect(verifyHosts(dnssrv(true))).toEqual(["app.example.com", "www.app.example.com"]);
  });
});

describe("opscrew verify checks a domain whose DNS is at Bunny, Gcore or anywhere else (#607)", () => {
  const base = testPlan();
  const planOf = (dns: Record<string, unknown>) =>
    ({
      ...base,
      dns: { domain: "app.example.com", zone: "example.com", proxied: true, www: true, ...dns },
      deployment: {},
    }) as typeof base;
  const SERVER = { ipv4: "203.0.113.10" };
  const dnsAt = async (dns: Record<string, unknown>, address: string | undefined) => {
    const { checks } = await runVerifyChecks({
      plan: planOf(dns),
      server: SERVER,
      resolver: {
        resolve4: async () => (address === undefined ? [] : [address]),
        resolve6: async () => [],
      },
      fetch: async () => new Response("ok"),
      tlsConnect: async () => {
        throw new Error("synthetic: handshake refused");
      },
      tcpConnect: async () => false,
      now: new Date("2026-12-24T12:00:00.000Z"),
      deployRuns: async () => undefined,
    });
    return checks.find((check) => check.id === "dns-records");
  };

  it.each([
    [{ provider: "bunny" }, "Bunny.net", "opscrew provision"],
    [{ provider: "gcore" }, "Gcore", "opscrew provision"],
    [{ provider: "none", edge: "gcore" }, "Gcore", "CNAME record"],
  ])("%j", async (dns, edge, fix) => {
    expect(verifyHosts(planOf(dns))).toEqual(["app.example.com", "www.app.example.com"]);
    const right = await dnsAt(dns, "198.51.100.20");
    expect(right).toMatchObject({ status: "pass" });
    expect(right?.message).toContain(edge);
    const past = await dnsAt(dns, SERVER.ipv4);
    expect(past).toMatchObject({ status: "fail" });
    expect(past?.remediation).toContain(fix);
    const none = await dnsAt(dns, undefined);
    expect(`${none?.remediation} ${past?.message}`).not.toContain("Cloudflare");
  });

  it.each([true, false])(
    "accepts the user's own DNS without an edge, also with a proxy of theirs (proxied: %s)",
    async (proxied) => {
      const dns = { provider: "none", proxied };
      expect(await dnsAt(dns, SERVER.ipv4)).toMatchObject({ status: "pass" });
      const other = await dnsAt(dns, "198.51.100.20");
      expect(other).toMatchObject({ status: "warn" });
      expect(other?.remediation).toContain("at your DNS provider");
      const none = await dnsAt(dns, undefined);
      expect(none).toMatchObject({ status: "fail" });
      expect(JSON.stringify([other, none])).not.toContain("Cloudflare");
    },
  );
});

describe("opscrew verify with an edge in front of OpsCrew Managed DNS (#599)", () => {
  const SERVER = { ipv4: "203.0.113.10" };
  const plan = (deployment = {}) => {
    const base = testPlan();
    return {
      ...base,
      dns: {
        ...base.dns,
        provider: "dnssrv" as const,
        domain: "app.example.com",
        zone: "example.com",
        proxied: true,
        edge: "bunny" as const,
      },
      security: { ...base.security, httpAllowedFrom: "edge" as const },
      deployment: { ...base.deployment, ...deployment },
    };
  };
  const dnsAt = async (address: string | undefined) => {
    const context: VerifyCheckContext = {
      plan: plan(),
      server: SERVER,
      resolver: {
        resolve4: async () => (address === undefined ? [] : [address]),
        resolve6: async () => [],
      },
      fetch: async () => new Response("ok"),
      tlsConnect: async () => {
        throw new Error("synthetic: handshake refused");
      },
      tcpConnect: async () => false,
      now: new Date("2026-12-24T12:00:00.000Z"),
      deployRuns: async () => undefined,
    };
    const { checks } = await runVerifyChecks(context);
    const find = (id: string) => checks.find((check) => check.id === id);
    return { dns: find("dns-records"), tls: find("tls-certificate") };
  };

  it("passes when the name resolves to the edge, and names the edge, never Cloudflare", async () => {
    const { dns, tls } = await dnsAt("198.51.100.20");
    expect(dns).toMatchObject({ status: "pass" });
    expect(dns?.message).toContain("Bunny.net");
    expect(dns?.message).not.toContain("Cloudflare");
    // The edge has no certificate yet: what to do is there, not in the server's Caddy.
    expect(tls).toMatchObject({ status: "fail" });
    expect(tls?.remediation).toContain("opscrew provision");
    expect(tls?.remediation).not.toContain("Caddy");
  });

  it("fails when the name still resolves to the server, or to nothing", async () => {
    const past = (await dnsAt(SERVER.ipv4)).dns;
    expect(past).toMatchObject({ status: "fail" });
    expect(past?.message).toContain("Bunny.net's proxy is bypassed");
    expect(past?.remediation).toContain("opscrew provision");
    const none = (await dnsAt(undefined)).dns;
    expect(none?.remediation).toContain("OpsCrew Managed DNS");
  });

  it("status says HTTPS isn't ready at the edge until its certificate was applied", async () => {
    const deps = await createTestPhaseDeps();
    const text = async (deployment = {}) =>
      (await tlsStatusReport(deps, plan(deployment))).lines.join("\n");
    expect(await text()).toContain("HTTPS isn't ready yet at Bunny.net for app.example.com");
    const edgeNames = { edge: "bunny" as const, hostnames: ["app.example.com"] };
    expect(await text({ edgeNames })).toContain("HTTPS isn't ready yet");
    expect(
      await text({ edgeNames: { ...edgeNames, at: "2026-12-24T12:00:00.000Z" } }),
    ).not.toContain("HTTPS isn't ready yet");
  });
});
