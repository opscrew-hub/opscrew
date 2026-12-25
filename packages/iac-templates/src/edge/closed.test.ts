/**
 * Feature 107 (T10702): which apps can close, and where their page comes in each proxy's site. What
 * visitors then get is closed.docker.test.ts's.
 */
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { homePlan, noWebPlan, testContext, testPlan } from "../__fixtures__/plans";
import { renderCaddyfile, renderEdgeSite } from "../runtime";
import { shellQuote } from "../runtime/services";
import { localhostPlan } from "../workflow/__fixtures__/plans";
import { basicAuthShellRender } from "./basic-auth";
import {
  CLOSED_PAGE_HTML,
  CLOSED_PAGE_MESSAGE,
  CLOSED_SITE_NOTE,
  canClose,
  closedPageFile,
  closedPageName,
} from "./closed";

const EDGES = ["caddy", "nginx", "openlitespeed"] as const;

function onEdge(edge: (typeof EDGES)[number]): DeployPlan {
  const base = testPlan({ domain: "example.com", www: true });
  return DeployPlanSchema.parse({ ...base, target: { ...base.target, edge } });
}

const site = (plan: DeployPlan) =>
  renderEdgeSite(plan, testContext())
    .map((file) => file.content)
    .join("\n");

const times = (text: string, part: string) => text.split(part).length - 1;

describe("the page of a closed app (107)", () => {
  it("can close an app with a web part on a server, and nothing else", () => {
    for (const plan of [
      testPlan(),
      testPlan({ provider: "own", access: "public" }),
      testPlan({ provider: "own", access: "tunnel", domain: "example.com" }),
      homePlan(),
    ]) {
      expect(canClose(plan), plan.target.provider).toBe(true);
    }
    for (const plan of [localhostPlan(), noWebPlan()]) {
      expect(canClose(plan), plan.target.provider).toBe(false);
    }
    const own = testPlan({ provider: "own" });
    expect(canClose({ ...own, target: { ...own.target, swarm: true } } as DeployPlan)).toBe(false);
  });

  it.each(EDGES)("shows it on every host of the app on %s, before the app answers", (edge) => {
    const text = site(onEdge(edge));
    expect(text).toContain(CLOSED_SITE_NOTE);
    expect(text).toContain(closedPageName("shop"));
    if (edge !== "openlitespeed") {
      const app = edge === "caddy" ? "reverse_proxy" : "proxy_pass";
      expect(text.indexOf(CLOSED_SITE_NOTE)).toBeLessThan(text.indexOf(app));
    }
    // On Caddy and nginx www has a server of its own; OpenLiteSpeed's virtual host has them all.
    expect(times(text, CLOSED_SITE_NOTE)).toBeGreaterThanOrEqual(edge === "openlitespeed" ? 1 : 2);
  });

  it("leaves the site of an app that can't close as it was", () => {
    expect(
      renderCaddyfile(localhostPlan(), {
        ...testContext(),
        localhost: { hostname: "shop.localhost" },
      }).content,
    ).not.toContain("closed");
  });

  it("asks for no password while the app is closed, on Caddy, which asks before the page", () => {
    const auth = { realm: "Staging", healthPath: "/up" };
    expect(basicAuthShellRender("caddy", auth, [], "shop")).toContain("try_files /shop.closed");
    expect(basicAuthShellRender("caddy", auth)).not.toContain("closed");
    expect(basicAuthShellRender("nginx", auth, [], "shop")).toBe(
      basicAuthShellRender("nginx", auth),
    );
  });

  it("is one line without a file from outside, a quote for sh, a backtick or a template", () => {
    expect(CLOSED_PAGE_HTML).toContain(CLOSED_PAGE_MESSAGE);
    expect(CLOSED_PAGE_HTML).not.toMatch(/[\n`']|src=|href=|url\(|https?:|\{|\$/);
    expect(shellQuote(CLOSED_PAGE_HTML)).toBe(`'${CLOSED_PAGE_HTML}'`);
    expect(closedPageFile("shop")).toBe("/srv/edge/sites/shop.closed");
  });
});
