import { EDGE_PROVIDERS } from "@opscrew/edge-providers";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { evaluatePlanPolicies } from "./plan";
import { evaluateStreamingPolicies } from "./streaming";

const PLAN = {
  app: { name: "radio", port: 8000, streaming: true, env: [] },
  target: {
    provider: "hetzner",
    mode: "vps-compose",
    location: "fsn1",
    serverType: "cx23",
    backups: true,
  },
  dns: { provider: "cloudflare", domain: "radio.example.com", proxied: false },
  security: { sshAllowedCidrs: ["0.0.0.0/0"], httpAllowedFrom: "any" },
} as unknown as DeployPlan;

/** The check's only result for the plan with `edit`. */
function check(edit: object = {}) {
  const results = evaluateStreamingPolicies({ ...PLAN, ...edit } as unknown as DeployPlan);
  expect(results).toHaveLength(1);
  return results[0];
}
const dns = (edit: object) => ({ dns: { ...PLAN.dns, ...edit } });
const cloud = (provider: string, service: string) => ({
  target: { provider, components: { edge: { service } } },
});

describe("evaluateStreamingPolicies", () => {
  it("has nothing for a plan whose app doesn't stream", () => {
    const app = { name: "shop", port: 3000, env: [] };
    const plan = { ...PLAN, app, ...dns({ proxied: true }) } as unknown as DeployPlan;
    expect(evaluateStreamingPolicies(plan)).toEqual([]);
  });

  it("passes when nothing is in front of the app", () => {
    expect(check()).toMatchObject({ policyId: "streaming-no-edge", passed: true });
    expect(check(cloud("aws", "alb"))?.passed).toBe(true);
  });

  it("fails behind the DNS host's own proxy and says what to change", () => {
    const failed = check(dns({ proxied: true }));
    expect(failed).toMatchObject({ passed: false, severity: "high" });
    expect(failed?.message).toContain("Cloudflare's proxy is in front of it");
    expect(failed?.message).toContain("in opscrew/plan.yaml set dns.proxied to false.");
  });

  it("says to open the web ports that only the edge could reach", () => {
    const security = { ...PLAN.security, httpAllowedFrom: "edge" };
    expect(check({ ...dns({ proxied: true }), security })?.message).toContain(
      'set dns.proxied to false and security.httpAllowedFrom to "any".',
    );
  });

  it("fails behind every separate edge, by its name in the registry", () => {
    const separate = EDGE_PROVIDERS.filter((edge) => edge.id !== "cloudflare");
    expect(separate.length).toBeGreaterThan(0);
    for (const edge of separate) {
      const failed = check(dns({ proxied: true, edge: edge.id }));
      expect(failed?.passed).toBe(false);
      expect(failed?.message).toContain(`${edge.displayName}'s proxy`);
      expect(failed?.message).toContain("set dns.proxied to false, and remove dns.edge");
    }
  });

  it("names the interview's answer where design takes the serving from it", () => {
    const own = check({ target: { provider: "own", access: "tunnel" } });
    expect(own?.passed).toBe(false);
    expect(own?.message).toContain("a tunnel is in front of it");
    expect(own?.message).toContain(
      "answer server.serve with dns-only in `opscrew interview`, then run `opscrew design`",
    );
    const proxied = check({
      target: { provider: "own", access: "public" },
      ...dns({ proxied: true }),
    });
    expect(proxied?.message).toContain("answer server.serve with dns-only");
    const portainer = check({ target: { provider: "portainer", web: { mode: "tunnel" } } });
    expect(portainer?.passed).toBe(false);
    expect(portainer?.message).toContain("answer portainer.web with caddy");
  });

  it("says a second app on a server follows the other app's proxy", () => {
    const shares = { app: "shop", project: "shop" };
    const failed = check({
      target: { provider: "own", access: "public", shares },
      ...dns({ proxied: true }),
    });
    expect(failed?.message).toContain("set dns.proxied to false (if another app's website");
    expect(failed?.message).not.toContain("server.serve");
  });

  it("fails behind a cluster's tunnel, and says how to use its Ingress controller", () => {
    const failed = check({
      target: { provider: "kubernetes", tunnel: "cloudflare" },
      ...dns({ proxied: true }),
    });
    expect(failed?.message).toContain("a tunnel is in front of it");
    expect(failed?.message).toContain("answer kubernetes.web with ingress in `opscrew interview`");
    expect(check({ target: { provider: "kubernetes" } })?.passed).toBe(true);
  });

  it("names the plan's own file and flags for a further app's environment", () => {
    const app = { ...PLAN.app, key: "radio" };
    const environment = { name: "staging" };
    expect(check({ app, environment, ...dns({ proxied: true }) })?.message).toContain(
      "in opscrew/apps/radio/environments/staging/plan.yaml set dns.proxied to false",
    );
    expect(check({ app, environment, ...cloud("aws", "cloudfront-acm") })?.message).toContain(
      "`opscrew design --app radio --env staging --set pins.cloudFront=false`",
    );
  });

  it("says dns.proxied is true where OpsCrew put no proxy", () => {
    const failed = check(dns({ provider: "none", proxied: true }));
    expect(failed?.passed).toBe(false);
    expect(failed?.message).toContain("but dns.proxied is true in opscrew/plan.yaml");
  });

  it("fails for previews behind Cloudflare, and passes with OpsCrew Managed DNS", () => {
    const environment = { name: "preview", previews: {} };
    const failed = check({ environment, ...dns({ proxied: true }) });
    expect(failed?.passed).toBe(false);
    expect(failed?.message).toContain('dns.provider to "dnssrv"');
    expect(check({ environment, ...dns({ provider: "dnssrv" }) })?.passed).toBe(true);
  });

  it.each([
    ["aws", "cloudfront-acm", "Amazon CloudFront", "pins.cloudFront=false"],
    ["azure", "azure-front-door", "Azure Front Door", "edge.service=built-in-tls"],
    ["gcp", "global-alb-cloud-cdn", "Google Cloud CDN", "compute=compute-engine"],
  ])("fails behind %s's own edge", (provider, service, name, off) => {
    const failed = check(cloud(provider, service));
    expect(failed?.passed).toBe(false);
    expect(failed?.message).toContain(`${name} is in front of it`);
    expect(failed?.message).toContain(`opscrew design --set ${off}`);
  });

  it("is one of the plan's policies, but never stops a removal", () => {
    const plan = { ...PLAN, ...dns({ proxied: true }) } as unknown as DeployPlan;
    const ids = (planKind: "app-root" | "removal") =>
      evaluatePlanPolicies({}, plan, { planKind })
        .filter((result) => !result.passed)
        .map((result) => result.policyId);
    expect(ids("app-root")).toContain("streaming-no-edge");
    expect(ids("removal")).not.toContain("streaming-no-edge");
  });
});
