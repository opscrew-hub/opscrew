import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { withAccess } from "./__fixtures__/access";
import { testPlan } from "./__fixtures__/plans";
import { accessHealthPath, behindAccess, isAccessLogin, isOpenAnswer } from "./access";
import { previewPlan } from "./previews/__fixtures__/plans";

const plan = testPlan({ domain: "shop.example.com" });

describe("an app behind Cloudflare Access, seen from outside", () => {
  it("leaves the health path open, and nothing else", () => {
    const access = withAccess(plan, { healthPath: "/up" });
    expect(accessHealthPath(access)).toBe("/up");
    expect(["/up", "/", "/up/more"].map((path) => behindAccess(access, path))).toEqual([
      false,
      true,
      true,
    ]);
  });

  it("leaves nothing open when the health path is the front page, or for previews", () => {
    const front = withAccess(plan, { healthPath: "/" });
    expect([accessHealthPath(front), behindAccess(front, "/")]).toEqual([undefined, true]);
    const base = previewPlan();
    const previews = DeployPlanSchema.parse({
      ...base,
      security: { ...base.security, cloudflareAccess: { allowedEmails: ["ops@example.com"] } },
    });
    expect(accessHealthPath(previews)).toBeUndefined();
    expect(behindAccess(previews, "/api/health")).toBe(true);
  });

  it("is behind nothing without Access", () => {
    expect([accessHealthPath(plan), behindAccess(plan, "/")]).toEqual([undefined, false]);
  });
});

describe("isAccessLogin", () => {
  const to = (location: string, status = 302) =>
    isAccessLogin({ status, headers: new Headers({ location }) });

  it("knows the login page by the team's domain, which only Cloudflare serves", () => {
    expect(to("https://acme.cloudflareaccess.com/cdn-cgi/access/login/shop.example.com?x=1")).toBe(
      true,
    );
    for (const other of [
      "https://shop.example.com/login",
      "http://acme.cloudflareaccess.com/cdn-cgi/access/login/shop.example.com",
      "https://acme.cloudflareaccess.com.example.com/cdn-cgi/access/login/x",
      "https://notcloudflareaccess.com/",
      "/cdn-cgi/access/login",
    ]) {
      expect(to(other), other).toBe(false);
    }
    expect(to("https://acme.cloudflareaccess.com/", 200)).toBe(false);
  });

  it("leaves an app that logs its users in through Access itself its own answer", () => {
    expect(
      to("https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/abc/authorization?x=1"),
    ).toBe(false);
  });
});

describe("isOpenAnswer", () => {
  it("is an answer the app gave a visitor: no refusal of Cloudflare's and no error", () => {
    expect([200, 302, 401, 404].map(isOpenAnswer)).toEqual([true, true, true, true]);
    expect([403, 429, 500, 521].map(isOpenAnswer)).toEqual([false, false, false, false]);
  });
});
