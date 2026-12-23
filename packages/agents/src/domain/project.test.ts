import { readFile } from "node:fs/promises";
import type { RegisteredDomain } from "@opscrew/contracts";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, MAIL, mailPlan, testPlan } from "../testing";
import { nextProjectStep, projectChanges, readProjectFiles, recordDomain } from "./project";

const INFO: RegisteredDomain = {
  domain: "example.com",
  registrar: "cloudflare",
  createdAt: "2026-10-01T09:00:00.000Z",
  expiresAt: "2027-10-01T09:00:00.000Z",
  autoRenew: true,
  privacy: true,
};

describe("recordDomain", () => {
  it("leaves plan.yaml byte-identical when it already records the same domain", async () => {
    let now = Date.parse("2026-10-21T08:00:00.000Z");
    const deps = await createTestPhaseDeps({ clock: { now: () => new Date(now) } });
    await writeArtifact("plan", deps.paths.files.plan, testPlan());
    const record = async () =>
      recordDomain(deps, await readProjectFiles(deps), {
        domain: "example.com",
        hostname: "shop.example.com",
        info: INFO,
        dnssec: true,
      });
    await record();
    const first = await readFile(deps.paths.files.plan, "utf8");
    expect(first).toContain("updatedAt: 2026-10-21T08:00:00.000Z");

    // An hour later: a plan written again would carry a new updatedAt.
    now += 3_600_000;
    expect(await record()).toEqual({ plan: true, requirements: false });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(first);
  });
});

describe("a mail server's domain that moves to Cloudflare (103)", () => {
  it("is recorded without the proxy, which carries no mail, and provision writes its records", async () => {
    const deps = await createTestPhaseDeps();
    const before = mailPlan({ dns: "none" });
    const plan = { ...before, deployment: { lastApplyAt: "2026-10-12T09:00:00.000Z" } };
    await writeArtifact("plan", deps.paths.files.plan, plan as typeof before);
    const files = await readProjectFiles(deps);
    const { hostname, lines } = projectChanges(files, MAIL.domain);
    expect(hostname).toBe(MAIL.hostname);
    expect(lines.join("\n")).not.toMatch(/the app|proxied|httpAllowedFrom/);
    await recordDomain(deps, files, { domain: MAIL.domain, hostname, info: INFO, dnssec: true });
    const after = await readArtifact("plan", deps.paths.files.plan);
    expect(after.dns).toMatchObject({
      provider: "cloudflare",
      domain: MAIL.hostname,
      zone: MAIL.domain,
      proxied: false,
    });
    expect(after.security.httpAllowedFrom).toBe("any");
    const next = nextProjectStep(deps, await readProjectFiles(deps), {
      domain: MAIL.domain,
      hostname,
      stays: "stays on Cloudflare DNS",
    });
    expect(next).toMatch(/^Run `opscrew provision` to write the mail server's DNS records/);
  });
});
