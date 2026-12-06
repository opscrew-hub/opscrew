import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runAdvise } from "../advise/run";
import { createTestPhaseDeps } from "../testing";
import { writeAppValues } from "../values/record";
import { testPlan } from "../verify/__fixtures__/plan";
import {
  emailDnsChecks,
  inspectEmailDns,
  parseDmarcRecords,
  parseSpfRecords,
  senderDomainOf,
  type TxtResolver,
} from "./email-dns";
import { settingsChecks } from "./settings";

function fakeTxt(records: Record<string, string[][] | Error>): TxtResolver {
  return async (hostname: string) => {
    const entry = records[hostname.toLowerCase()];
    if (entry instanceof Error) throw entry;
    if (entry === undefined) {
      const err = Object.assign(new Error(`queryTxt ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
      throw err;
    }
    return entry;
  };
}

describe("senderDomainOf", () => {
  const plan = testPlan({ domain: "app.example.com" });

  it("extracts the domain from bare and display-name MAIL_FROM_ADDRESS values in the app's zone", () => {
    expect(
      senderDomainOf(plan, { app: { MAIL_FROM_ADDRESS: "no-reply@example.com" }, build: {} }),
    ).toEqual({ domain: "example.com", zone: "example.com", variable: "MAIL_FROM_ADDRESS" });

    expect(
      senderDomainOf(plan, {
        app: { MAIL_FROM_ADDRESS: '"Acme Support" <hello@send.example.com>' },
        build: {},
      }),
    ).toEqual({ domain: "send.example.com", zone: "example.com", variable: "MAIL_FROM_ADDRESS" });
  });

  it("checks common fallback env var names in priority order", () => {
    expect(
      senderDomainOf(plan, {
        app: { EMAIL_FROM: "team@example.com", SMTP_FROM: "other@mail.example.com" },
        build: {},
      }),
    ).toEqual({ domain: "example.com", zone: "example.com", variable: "EMAIL_FROM" });
  });

  it("ignores third-party domains, suffix-spoofing domains, malformed values, and header injection", () => {
    for (const value of [
      "onboarding@resend.dev",
      "founder@gmail.com",
      "no-reply@evil-example.com",
      "no-reply@[192.0.2.1]",
      "no-reply@example.com\r\nBcc: attacker@evil.test",
      "not-an-email",
      "",
    ]) {
      expect(
        senderDomainOf(plan, { app: { MAIL_FROM_ADDRESS: value }, build: {} }),
        value,
      ).toBeUndefined();
    }
  });

  it("returns undefined when the plan has no DNS zone or domain", () => {
    const noDns = testPlan({ domain: undefined });
    expect(
      senderDomainOf(noDns, { app: { MAIL_FROM_ADDRESS: "no-reply@example.com" }, build: {} }),
    ).toBeUndefined();
  });

  it("derives the organizational zone from the last two labels when dns.zone is absent", () => {
    const base = testPlan({ domain: "shop.example.com" });
    const withoutZone = { ...base, dns: { ...base.dns, zone: undefined } };
    expect(
      senderDomainOf(withoutZone, {
        app: { MAIL_FROM_ADDRESS: "no-reply@example.com" },
        build: {},
      }),
    ).toEqual({ domain: "example.com", zone: "example.com", variable: "MAIL_FROM_ADDRESS" });
    expect(
      senderDomainOf(withoutZone, {
        app: { MAIL_FROM_ADDRESS: "no-reply@shop.example.com" },
        build: {},
      }),
    ).toEqual({ domain: "shop.example.com", zone: "example.com", variable: "MAIL_FROM_ADDRESS" });
  });
});

describe("parseSpfRecords", () => {
  it("recognises a valid SPF record, including multi-chunk TXT strings and uppercase version", () => {
    expect(
      parseSpfRecords(["google-site-verification=abc", "v=spf1 include:_spf.resend.com ~all"]),
    ).toEqual({ status: "ok", qualifier: "~all" });
    expect(parseSpfRecords(["V=SPF1 include:spf.postmarkapp.com -all"])).toEqual({
      status: "ok",
      qualifier: "-all",
    });
  });

  it("ignores non-SPF versions like v=spf10 or v=spf2.0/pra", () => {
    expect(parseSpfRecords(["v=spf10 ~all", "v=spf2.0/pra ~all"])).toEqual({ status: "missing" });
  });

  it("flags multiple SPF records on one name as RFC 7208 PermError", () => {
    expect(parseSpfRecords(["v=spf1 include:a.test ~all", "v=spf1 include:b.test -all"])).toEqual({
      status: "multiple",
      count: 2,
    });
  });

  it("flags +all and bare all as overly permissive, and ?all as neutral", () => {
    expect(parseSpfRecords(["v=spf1 +all"])).toEqual({ status: "permissive" });
    expect(parseSpfRecords(["v=spf1 include:_spf.example.com all"])).toEqual({
      status: "permissive",
    });
    expect(parseSpfRecords(["v=spf1 include:_spf.example.com ?all"])).toEqual({
      status: "neutral",
    });
  });
});

describe("parseDmarcRecords", () => {
  it("recognises enforcing quarantine and reject policies, including RFC 7489 §6.6.4 pct fallback", () => {
    expect(parseDmarcRecords(["v=DMARC1; p=quarantine; rua=mailto:dmarc@example.com"])).toEqual({
      status: "enforced",
      policy: "quarantine",
      effectivePolicy: "quarantine",
      pct: 100,
      hasRua: true,
    });
    expect(parseDmarcRecords(["v=DMARC1; p=reject; pct=100"])).toEqual({
      status: "enforced",
      policy: "reject",
      effectivePolicy: "reject",
      pct: 100,
      hasRua: false,
    });
    // RFC 7489 §6.6.4: reject with pct < 100 falls back to quarantine for the excluded mail.
    expect(parseDmarcRecords(["v=DMARC1; p=reject; pct=0"])).toEqual({
      status: "enforced",
      policy: "reject",
      effectivePolicy: "quarantine",
      pct: 0,
      hasRua: false,
    });
    expect(parseDmarcRecords(["v=DMARC1; p=reject; pct=50"])).toEqual({
      status: "enforced",
      policy: "reject",
      effectivePolicy: "quarantine",
      pct: 50,
      hasRua: false,
    });
  });

  it("flags p=none and p=quarantine with pct=0 as monitoring-only", () => {
    expect(parseDmarcRecords(["v=DMARC1; p=none;"])).toEqual({
      status: "monitoring-only",
      policy: "none",
      effectivePolicy: "none",
      pct: 100,
      hasRua: false,
    });
    expect(parseDmarcRecords(["v=DMARC1; p=quarantine; pct=0; rua=mailto:r@example.com"])).toEqual({
      status: "monitoring-only",
      policy: "quarantine",
      effectivePolicy: "none",
      pct: 0,
      hasRua: true,
    });
  });

  it("applies sp= when evaluating a subdomain against the organizational DMARC record", () => {
    expect(
      parseDmarcRecords(["v=DMARC1; p=reject; sp=none; rua=mailto:r@example.com"], {
        isSubdomainFallback: true,
      }),
    ).toEqual({
      status: "monitoring-only",
      policy: "none",
      effectivePolicy: "none",
      pct: 100,
      hasRua: true,
    });
    expect(
      parseDmarcRecords(["v=DMARC1; p=reject; sp=quarantine;"], { isSubdomainFallback: true }),
    ).toEqual({
      status: "enforced",
      policy: "quarantine",
      effectivePolicy: "quarantine",
      pct: 100,
      hasRua: false,
    });
  });

  it("flags missing, duplicate, and malformed DMARC records", () => {
    expect(parseDmarcRecords(["unrelated=1"])).toEqual({ status: "missing" });
    expect(parseDmarcRecords(["v=DMARC1; p=reject", "v=DMARC1; p=none"])).toEqual({
      status: "multiple",
      count: 2,
    });
    expect(parseDmarcRecords(["v=DMARC1; rua=mailto:r@example.com"])).toEqual({
      status: "invalid",
    });
    expect(parseDmarcRecords(["v=DMARC1; p=strict"])).toEqual({ status: "invalid" });
  });
});

describe("inspectEmailDns and emailDnsChecks", () => {
  it("returns no checks when no sending email variable is configured", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testPlan({ domain: "example.com" });
    let called = false;
    const checks = await emailDnsChecks(deps, plan, {
      resolveTxt: async () => {
        called = true;
        return [];
      },
    });
    expect(checks).toEqual([]);
    expect(called).toBe(false);
  });

  it("passes when SPF (including multi-chunk TXT or send.<zone> fallback) and enforcing DMARC exist", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testPlan({ domain: "example.com" });
    await writeAppValues(deps, plan, {
      app: { MAIL_FROM_ADDRESS: "secret-local-part@example.com" },
      build: {},
    });
    const checks = await emailDnsChecks(deps, plan, {
      resolveTxt: fakeTxt({
        "send.example.com": [["v=spf1 ", "include:amazonses.com ~all"]],
        "_dmarc.example.com": [["v=DMARC1; p=reject; rua=mailto:private-rua@example.com"]],
      }),
    });
    expect(checks.map((c) => [c.id, c.status])).toEqual([
      ["email-spf", "pass"],
      ["email-dmarc", "pass"],
    ]);
    const allText = checks.map((c) => `${c.message} ${c.remediation ?? ""}`).join("\n");
    expect(allText).toContain("send.example.com");
    expect(allText).not.toContain("secret-local-part");
    expect(allText).not.toContain("private-rua");
  });

  it("warns with low severity and tightening guidance when DMARC is p=none, and medium when missing", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testPlan({ domain: "example.com" });
    await writeAppValues(deps, plan, {
      app: { MAIL_FROM_ADDRESS: "no-reply@example.com" },
      build: {},
    });

    const monitoring = await emailDnsChecks(deps, plan, {
      resolveTxt: fakeTxt({
        "example.com": [["v=spf1 include:_spf.resend.com ~all"]],
        "_dmarc.example.com": [["v=DMARC1; p=none;"]],
      }),
    });
    expect(monitoring.find((c) => c.id === "email-spf")?.status).toBe("pass");
    const dmarcWarn = monitoring.find((c) => c.id === "email-dmarc");
    expect(dmarcWarn).toMatchObject({ status: "warn", severity: "low" });
    expect(dmarcWarn?.remediation).toContain("p=quarantine");
    expect(dmarcWarn?.remediation).toContain("p=reject");
    expect(dmarcWarn?.remediation).toContain("rua=");
    expect(dmarcWarn?.remediation).toContain("Cloudflare dashboard");

    const missing = await emailDnsChecks(deps, plan, { resolveTxt: fakeTxt({}) });
    expect(missing.find((c) => c.id === "email-spf")).toMatchObject({
      status: "warn",
      severity: "low",
    });
    expect(missing.find((c) => c.id === "email-dmarc")).toMatchObject({
      status: "warn",
      severity: "medium",
    });

    const neutralAndPartial = await emailDnsChecks(deps, plan, {
      resolveTxt: fakeTxt({
        "example.com": [["v=spf1 include:_spf.resend.com ?all"]],
        "_dmarc.example.com": [["v=DMARC1; p=reject; pct=50"]],
      }),
    });
    expect(neutralAndPartial.find((c) => c.id === "email-spf")).toMatchObject({
      status: "warn",
      severity: "low",
    });
    const partialDmarc = neutralAndPartial.find((c) => c.id === "email-dmarc");
    expect(partialDmarc?.status).toBe("pass");
    expect(partialDmarc?.message).toContain("p=quarantine");
    expect(partialDmarc?.message).toContain("pct=50");
  });

  it("skips cleanly on offline mode or transient DNS lookup errors without leaking local-part", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testPlan({ domain: "example.com" });
    await writeAppValues(deps, plan, {
      app: { MAIL_FROM_ADDRESS: "hidden-user@example.com" },
      build: {},
    });

    const offline = await emailDnsChecks(deps, plan, { offline: true });
    expect(offline).toHaveLength(1);
    expect(offline[0]).toMatchObject({ id: "email-dns", status: "skip" });

    const timeout = Object.assign(new Error("queryTxt ETIMEOUT example.com"), { code: "ETIMEOUT" });
    const failed = await emailDnsChecks(deps, plan, {
      resolveTxt: fakeTxt({ "example.com": timeout }),
    });
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ id: "email-dns", status: "skip" });
    expect(failed[0]?.message).not.toContain("hidden-user");

    const reading = await inspectEmailDns(deps, plan, {
      resolveTxt: fakeTxt({
        "mail.example.com": [["v=spf1 include:_spf.postmarkapp.com ~all"]],
        "_dmarc.example.com": [["v=DMARC1; p=quarantine; rua=mailto:sec@example.com"]],
      }),
    });
    expect(reading?.spf.status).toBe("missing");
  });

  it("flows through settingsChecks and runAdvise end-to-end without leaking addresses", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testPlan({ domain: "app.example.com" });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await writeAppValues(deps, plan, {
      app: { MAIL_FROM_ADDRESS: "private-sender@example.com" },
      build: {},
    });

    const resolver = fakeTxt({
      "example.com": [["v=spf1 include:_spf.resend.com ~all"]],
      "_dmarc.example.com": [["v=DMARC1; p=none; rua=mailto:secret-dmarc-inbox@example.com"]],
    });

    const settings = await settingsChecks(deps, plan, { resolveTxt: resolver });
    expect(settings.find((c) => c.id === "email-spf")?.status).toBe("pass");
    expect(settings.find((c) => c.id === "email-dmarc")).toMatchObject({
      status: "warn",
      severity: "low",
    });

    const advice = await runAdvise(deps, plan, {
      github: null,
      cloudflare: null,
      resolveTxt: resolver,
    });
    expect(advice.checked).toContain("email authentication DNS (SPF and DMARC) for example.com");
    const tighten = advice.proposals.find((p) => p.id === "security.env.email-dmarc-tighten");
    expect(tighten).toBeDefined();
    expect(JSON.stringify(advice)).not.toContain("private-sender");
    expect(JSON.stringify(advice)).not.toContain("secret-dmarc-inbox");

    const dnsDown = await runAdvise(deps, plan, {
      github: null,
      cloudflare: null,
      resolveTxt: fakeTxt({
        "example.com": Object.assign(new Error("queryTxt SERVFAIL"), { code: "SERVFAIL" }),
      }),
    });
    expect(dnsDown.notRead.some((line) => line.includes("email authentication DNS"))).toBe(true);
  });
});
