import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { usesDnssrvOriginCertificate } from "../predicates";
import { edgeCheckStep } from "../workflow/edge-check";
import { certbotHosts, renderEdgeSite } from "./index";

/** A server app behind an edge in front of OpsCrew Managed DNS (#599). */
function planWith(
  proxy: "caddy" | "nginx" | "openlitespeed",
  dns: Record<string, unknown> = { provider: "dnssrv", edge: "bunny" },
) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "fsn1",
      serverType: "cx23",
      backups: true,
      edge: proxy,
    },
    dns: { domain: "app.example.com", zone: "example.com", proxied: true, www: true, ...dns },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: { httpAllowedFrom: "edge", wafCustomRules: true },
    services: [],
    externalServices: [],
    codeChanges: [],
    cost: {
      monthly: { amount: 4.5, currency: "EUR" },
      breakdown: [{ item: "Hetzner cx23", monthly: { amount: 4.5, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-25T00:00:00.000Z",
    },
  });
}

const PROXIES = [
  ["caddy", "/etc/caddy/tls/.dns01-shop/origin.pem"],
  ["nginx", "/etc/nginx/tls/.dns01-shop/origin.pem"],
  ["openlitespeed", "/etc/opscrew/tls/.dns01-shop/origin.pem"],
] as const;

describe("the server's own certificate behind an edge in front of Managed DNS (#599)", () => {
  it.each(PROXIES)("serves every hostname on %s with the certificate at %s", (proxy, file) => {
    const plan = planWith(proxy);
    const files = renderEdgeSite(plan, {});
    const text = files.map(({ content }) => content).join("\n");
    expect(text).toContain(file);
    // The edge proves itself with its secret header, not with a client certificate.
    expect(text).not.toMatch(/client_auth|ssl_verify_client|clientVerify|pull\.pem/);
    expect(text).not.toContain("letsencrypt/live");
    expect(certbotHosts(plan, {})).toEqual([]);
    expect(files.some(({ path }) => path.includes(".http."))).toBe(false);
  });

  it.each(PROXIES)("checks the site on %s with a placeholder in that folder", (proxy) => {
    const step = edgeCheckStep(planWith(proxy), { originTls: false, additions: false }).join("\n");
    expect(step).toContain("/tls/.dns01-shop/origin.pem");
  });

  it("is only for an edge that proves itself with a header, in front of Managed DNS", () => {
    expect(usesDnssrvOriginCertificate(planWith("caddy"))).toBe(true);
    expect(
      usesDnssrvOriginCertificate(planWith("caddy", { provider: "dnssrv", edge: "gcore" })),
    ).toBe(true);
    expect(
      usesDnssrvOriginCertificate(planWith("caddy", { provider: "dnssrv", edge: "fastly" })),
    ).toBe(false);
    expect(usesDnssrvOriginCertificate(planWith("caddy", { provider: "bunny" }))).toBe(false);
  });

  it("changes nothing for an edge with its own DNS", () => {
    const [site] = renderEdgeSite(planWith("caddy", { provider: "bunny" }), {});
    expect(site?.content).not.toContain(".dns01-");
  });
});
