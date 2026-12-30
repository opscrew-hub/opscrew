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

  it("fails behind a tunnel, also with DNS only", () => {
    const own = check({ target: { provider: "own", access: "tunnel" } });
    expect(own?.passed).toBe(false);
    expect(own?.message).toContain('set target.access to "public" and dns.proxied to false');
    const portainer = check({ target: { provider: "portainer", web: { mode: "tunnel" } } });
    expect(portainer?.passed).toBe(false);
    expect(portainer?.message).toContain('set target.web.mode to "caddy"');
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
    ["azure", "azure-front-door", "Azure Front Door", "pins.noFrontDoor=true"],
    ["gcp", "global-alb-cloud-cdn", "Google Cloud CDN", "pins.noGlobalAlb=true"],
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
