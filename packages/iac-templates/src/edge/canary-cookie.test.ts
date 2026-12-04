import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderEdgeSite } from "../runtime";
import { NGINX_CONF } from "./nginx";

function edgePlan(
  edge: "caddy" | "nginx" | "openlitespeed",
  opts: { domain?: string; canary?: boolean } = {},
): DeployPlan {
  const base = testPlan(opts.domain === undefined ? {} : { domain: opts.domain });
  return DeployPlanSchema.parse({
    ...base,
    target: { ...base.target, edge },
    ...(opts.canary === true ? { scaling: { canary: { enabled: true } } } : {}),
  });
}

describe("kamal-rollout edge cookie across Caddy, nginx, and OpenLiteSpeed (058)", () => {
  const ctx = testContext({ acmeEmail: "ops@example.com" });

  it("omits Set-Cookie on all proxies when scaling.canary.enabled is not turned on", () => {
    for (const proxy of ["caddy", "nginx", "openlitespeed"] as const) {
      const site =
        renderEdgeSite(edgePlan(proxy, { domain: "shop.example.com" }), ctx)[0]?.content ?? "";
      expect(site, proxy).not.toContain("kamal-rollout");
    }
    expect(NGINX_CONF).not.toContain("kamal-rollout");
  });

  it("Caddy sets a random kamal-rollout cookie only when canary is enabled and request has none", () => {
    const httpsSite =
      renderEdgeSite(edgePlan("caddy", { domain: "shop.example.com", canary: true }), ctx)[0]
        ?.content ?? "";
    expect(httpsSite).toContain("\t@no_rollout_cookie not header Cookie *kamal-rollout=*\n");
    expect(httpsSite).toContain(
      '\theader @no_rollout_cookie +Set-Cookie "kamal-rollout={http.request.uuid}; Path=/; HttpOnly; SameSite=Lax; Secure"\n',
    );

    const httpOnlySite = renderEdgeSite(edgePlan("caddy", { canary: true }), ctx)[0]?.content ?? "";
    expect(httpOnlySite).toContain(
      '\theader @no_rollout_cookie +Set-Cookie "kamal-rollout={http.request.uuid}; Path=/; HttpOnly; SameSite=Lax"\n',
    );
    expect(httpOnlySite).not.toContain("; Secure");
  });

  it("nginx maps $http_cookie per app and emits Set-Cookie with $request_id only when canary is enabled", () => {
    const httpsSite =
      renderEdgeSite(edgePlan("nginx", { domain: "shop.example.com", canary: true }), ctx)[0]
        ?.content ?? "";
    expect(httpsSite).toContain("map $http_cookie $opscrew_rollout_shop {");
    expect(httpsSite).toContain('"~(?:^|;\\s*)kamal-rollout=" "";');
    expect(httpsSite).toContain(
      'default "kamal-rollout=$request_id; Path=/; HttpOnly; SameSite=Lax";',
    );
    expect(httpsSite).toContain("map $http_cookie $opscrew_rollout_shop_secure {");
    expect(httpsSite).toContain(
      'default "kamal-rollout=$request_id; Path=/; HttpOnly; SameSite=Lax; Secure";',
    );
    expect(httpsSite).toContain("\tadd_header Set-Cookie $opscrew_rollout_shop_secure always;\n");

    const httpOnlySite = renderEdgeSite(edgePlan("nginx", { canary: true }), ctx)[0]?.content ?? "";
    expect(httpOnlySite).toContain("\tadd_header Set-Cookie $opscrew_rollout_shop always;\n");
    expect(httpOnlySite).not.toContain("add_header Set-Cookie $opscrew_rollout_shop_secure");
  });

  it("OpenLiteSpeed sets a host-only kamal-rollout cookie using TIME and REMOTE_PORT (no UNIQUE_ID, no Domain) only when canary is enabled", () => {
    const httpsSite =
      renderEdgeSite(
        edgePlan("openlitespeed", { domain: "shop.example.com", canary: true }),
        ctx,
      )[0]?.content ?? "";
    expect(httpsSite).toContain("RewriteCond %{HTTP_COOKIE} !(^|;\\s*)kamal-rollout=\n");
    expect(httpsSite).toContain(
      "RewriteRule ^ - [CO=kamal-rollout:%{TIME}-%{REMOTE_PORT};HttpOnly;SameSite=Lax;Secure]\n",
    );
    expect(httpsSite).not.toContain("UNIQUE_ID");
    expect(httpsSite).not.toContain("Domain=");

    const httpOnlySite =
      renderEdgeSite(edgePlan("openlitespeed", { canary: true }), ctx)[0]?.content ?? "";
    expect(httpOnlySite).toContain(
      "RewriteRule ^ - [CO=kamal-rollout:%{TIME}-%{REMOTE_PORT};HttpOnly;SameSite=Lax]\n",
    );
    expect(httpOnlySite).not.toContain(";Secure");
  });
});
