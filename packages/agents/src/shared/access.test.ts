import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import { closedHealthPath, visit } from "./access";

const APP = "https://shop.example.com";
const LOGIN = "https://acme.cloudflareaccess.com/cdn-cgi/access/login/shop.example.com?kid=a1b2";
/** Where an app that logs its users in through Access as its identity provider sends them. */
const SSO =
  "https://acme.cloudflareaccess.com/cdn-cgi/access/sso/oidc/a1b2/authorization?client_id=a1";

/** Answers each address with a page's status or, for a text, a redirect there; records each request. */
function internet(answers: Record<string, number | string>) {
  const asked: { url: string; redirect: RequestInit["redirect"]; headers: Headers }[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = String(input);
    asked.push({ url, redirect: init?.redirect, headers: new Headers(init?.headers) });
    const answer = answers[url];
    if (answer === undefined) throw new Error(`no answer for ${url}`);
    return typeof answer === "number"
      ? new Response("page", { status: answer })
      : new Response(null, { status: 302, headers: { location: answer } });
  };
  return { fetch, asked, urls: () => asked.map(({ url }) => url) };
}

describe("visit", () => {
  it("stops at Access's login page, without asking for it", async () => {
    const web = internet({ [`${APP}/`]: LOGIN });
    for (const follow of [true, false]) {
      const seen = await visit(web.fetch, `${APP}/`, { follow });
      expect(seen).toMatchObject({ status: 302, login: `${APP}/` });
    }
    expect(web.urls()).toEqual([`${APP}/`, `${APP}/`]);
  });

  it("names the page behind the login when a redirect of the app's led there", async () => {
    const web = internet({ [`${APP}/`]: "/admin", [`${APP}/admin`]: LOGIN });
    const seen = await visit(web.fetch, `${APP}/`, { follow: true });
    expect(seen).toMatchObject({ status: 302, login: `${APP}/admin` });
  });

  it("follows the app's own redirects when asked to, and keeps the first status", async () => {
    const web = internet({ [`${APP}/`]: "/en/", [`${APP}/en/`]: 200 });
    const headers = { "X-Request-ID": "42" };
    const followed = await visit(web.fetch, `${APP}/`, { follow: true, headers });
    expect(followed.status).toBe(302);
    expect(followed.response.status).toBe(200);
    expect(followed.login).toBeUndefined();
    expect(web.asked.every((each) => each.headers.get("x-request-id") === "42")).toBe(true);
    expect(web.asked.every((each) => each.redirect === "manual")).toBe(true);

    const first = await visit(web.fetch, `${APP}/`, { follow: false });
    expect(first.response.status).toBe(302);
  });

  it("takes a login of the app's own through Access for the app's answer", async () => {
    // Access's own page then sends on to a login page: the app answered all the same.
    const web = internet({ [`${APP}/`]: SSO, [SSO]: LOGIN, [LOGIN]: 200 });
    const seen = await visit(web.fetch, `${APP}/`, { follow: true });
    expect(seen.login).toBeUndefined();
    expect(seen.response.status).toBe(200);
  });

  it("gives up on redirects in a circle", async () => {
    const web = internet({ [`${APP}/`]: "/" });
    await expect(visit(web.fetch, `${APP}/`, { follow: true })).rejects.toThrow(
      "too many redirects",
    );
    expect(web.asked).toHaveLength(21);
  });
});

describe("closedHealthPath", () => {
  const plan = testPlan({ domain: "shop.example.com" });
  const access = {
    ...plan,
    security: { ...plan.security, cloudflareAccess: { allowedEmails: ["ops@example.com"] } },
  };

  it("is true for a login page on the one path OpsCrew leaves open", () => {
    const at = (healthPath: string) => ({ ...access, app: { ...access.app, healthPath } });
    expect(closedHealthPath(at("/up"), "/up")).toBe(true);
    expect(closedHealthPath(at("/up"), "/")).toBe(false);
    expect(closedHealthPath(at("/"), "/")).toBe(false);
    // Without Access in the plan, OpsCrew opens nothing.
    expect(closedHealthPath(plan, "/up")).toBe(false);
  });
});
