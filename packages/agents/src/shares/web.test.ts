import type { AppRecord } from "@opscrew/connector-ssh-host";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, secondAppRecord, testPlan } from "../testing";
import { botPlan, gamePlan } from "./__fixtures__/first-apps";
import type { OtherApps } from "./guard";
import { servingAmong } from "./serving";
import { firstAppSharedWeb, sharedWebOf, sharedWebProblem, webSourcesMisfit } from "./web";

/** A website there, behind Cloudflare's proxy or with DNS only; a bot; and one with its data kept. */
const proxied = secondAppRecord({ app: "blog" });
const direct: AppRecord = { ...secondAppRecord({ app: "wiki" }), access: "public" };
const bot: AppRecord = {
  ...secondAppRecord({ app: "helper" }),
  access: "public",
  hostnames: [],
  web: false,
};
const kept = secondAppRecord({ app: "archive", state: "data-kept" });

/** `plan` with `target.sharedWeb: cloudflare`. */
function limited(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({ ...plan, target: { ...plan.target, sharedWeb: "cloudflare" } });
}

describe("how the websites there are served, from the records (108, FR-10802)", () => {
  it("never takes an older OpsCrew's record of a bot for a website with DNS only", () => {
    const { web: _web, ...old } = bot;
    expect(servingAmong([old])).toBeUndefined();
    expect(servingAmong([old, proxied])).toEqual({ proxied: true, app: "blog", why: "web" });
    // With public ports it still decides, as what it is.
    expect(servingAmong([{ ...old, publicPorts: ["3000/tcp"] }])).toEqual({
      proxied: false,
      app: "helper",
      why: "ports",
    });
    // A site without a domain may have such a record: the firewall must not cut it off.
    expect(sharedWebProblem(limited(botPlan()), [old])).toEqual({
      kind: "stale",
      apps: ["helper"],
    });
  });
});

describe("target.sharedWeb from the other apps' records (108, FR-10804)", () => {
  it("is cloudflare only while every website there is behind Cloudflare's proxy", () => {
    expect(sharedWebOf([proxied, bot, kept])).toBe("cloudflare");
    expect(sharedWebOf([direct])).toBeUndefined();
    expect(sharedWebOf([proxied, direct])).toBeUndefined();
    expect(sharedWebOf([bot, kept])).toBeUndefined();
    expect(sharedWebOf([])).toBeUndefined();
  });

  it("names how a plan disagrees with the websites there (FR-10806)", () => {
    for (const plan of [botPlan(), gamePlan()]) {
      expect(sharedWebProblem(plan, [proxied, bot])).toEqual({ kind: "missing", apps: ["blog"] });
      expect(sharedWebProblem(plan, [direct, bot])).toBeUndefined();
      expect(sharedWebProblem(limited(plan), [proxied])).toBeUndefined();
      expect(sharedWebProblem(limited(plan), [direct])).toEqual({ kind: "stale", apps: ["wiki"] });
      // The last such site left: its plan still limits the web ports, which cuts nobody off now.
      expect(sharedWebProblem(limited(plan), [bot, kept])).toBeUndefined();
    }
    expect(sharedWebProblem(testPlan(), [proxied])).toBeUndefined();
  });

  it("names the websites there that the web ports' sources of a plan don't fit", () => {
    const site = testPlan({ domain: "shop.example.com" });
    expect(webSourcesMisfit(site, [proxied, bot])).toEqual([]);
    expect(webSourcesMisfit(site, [direct])).toEqual(["wiki"]);
    expect(webSourcesMisfit(testPlan(), [direct, bot])).toEqual([]);
    expect(webSourcesMisfit(testPlan(), [proxied])).toEqual(["blog"]);
    expect(webSourcesMisfit(limited(botPlan()), [proxied])).toEqual([]);
    // Fastly's addresses alone let in the visitors of neither.
    const fastly = { ...site, dns: { ...site.dns, provider: "bunny", edge: "fastly" } };
    expect(webSourcesMisfit(DeployPlanSchema.parse(fastly), [proxied, direct])).toEqual([
      "blog",
      "wiki",
    ]);
  });

  it("keeps the last value while the server can't be looked at or a record can't be read, and says so", async () => {
    const say = async (plan: DeployPlan, found: OtherApps) => {
      const deps = await createTestPhaseDeps();
      return { value: firstAppSharedWeb(deps, plan, found), said: deps.reporter.text() };
    };
    const away: OtherApps = { reached: false, reason: "it could not be reached over SSH" };
    const unread = (apps: AppRecord[]): OtherApps => ({
      reached: true,
      apps,
      unreadable: ["damaged"],
    });

    const unseen = await say(limited(botPlan()), away);
    expect(unseen.value).toBe("cloudflare");
    expect(unseen.said).toContain(
      "(it could not be reached over SSH), so the plan keeps target.sharedWeb: cloudflare, as before",
    );
    // Without a last value none is written, and that isn't silent either.
    const none = await say(botPlan(), away);
    expect(none.value).toBeUndefined();
    expect(none.said).toContain(
      "(it could not be reached over SSH), so the plan has no target.sharedWeb: its firewall lets everyone reach ports 80 and 443",
    );

    const damaged = await say(limited(botPlan()), unread([bot]));
    expect(damaged.value).toBe("cloudflare");
    expect(damaged.said).toContain('can\'t read the record of "damaged"');
    // A website whose record can be read decides.
    expect((await say(limited(botPlan()), unread([direct]))).value).toBeUndefined();
    expect((await say(botPlan(), unread([proxied]))).value).toBe("cloudflare");
    expect((await say(botPlan(), unread([]))).value).toBeUndefined();
  });
});
