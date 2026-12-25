import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  certificateLaterHosts,
  lacksOriginCertificate,
  originCertificateFolder,
  usesDns01OriginCertificate,
  usesSelfSignedOriginCertificate,
} from "../predicates";
import { edgeCheckStep } from "../workflow/edge-check";
import { switchCommands } from "../workflow/switch";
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

  it("adds no step to the deploy: the server gets this certificate itself", () => {
    const commands = switchCommands(planWith("caddy"), [], { originTls: false, additions: false });
    expect(commands.join("\n")).not.toContain("openssl");
  });
});

describe("which certificate the server serves to a third-party edge (#607)", () => {
  it.each([
    ["Managed DNS, Bunny", { provider: "dnssrv", edge: "bunny" }, "dns01"],
    ["Bunny DNS, Bunny", { provider: "bunny" }, "dns01"],
    ["Gcore DNS, Bunny", { provider: "gcore", edge: "bunny" }, "dns01"],
    ["other DNS, Bunny", { provider: "none", edge: "bunny" }, "none"],
    ["Managed DNS, Gcore", { provider: "dnssrv", edge: "gcore" }, "self"],
    ["Gcore DNS, Gcore", { provider: "gcore" }, "self"],
    ["Bunny DNS, Gcore", { provider: "bunny", edge: "gcore" }, "self"],
    ["other DNS, Gcore", { provider: "none", edge: "gcore" }, "self"],
    ["Bunny DNS, Fastly", { provider: "bunny", edge: "fastly" }, undefined],
    ["Cloudflare", { provider: "cloudflare", www: false }, undefined],
    ["Bunny DNS, no edge", { provider: "bunny", proxied: false }, undefined],
  ] as const)("%s", (_name, dns, kind) => {
    const plan = planWith("caddy", dns);
    expect(usesDns01OriginCertificate(plan)).toBe(kind === "dns01");
    expect(usesSelfSignedOriginCertificate(plan)).toBe(kind === "self");
    expect(lacksOriginCertificate(plan)).toBe(kind === "none");
    expect(originCertificateFolder(plan)).toBe(
      kind === "dns01" || kind === "self" ? `.${kind}-shop` : undefined,
    );
  });

  it.each(PROXIES)(
    "serves every hostname on %s with the server's own behind Gcore",
    (proxy, file) => {
      const plan = planWith(proxy, { provider: "none", edge: "gcore" });
      const files = renderEdgeSite(plan, {});
      const text = files.map(({ content }) => content).join("\n");
      expect(text).toContain(file.replace(".dns01-", ".self-"));
      expect(text).not.toContain("letsencrypt/live");
      expect(certbotHosts(plan, {})).toEqual([]);
      const step = edgeCheckStep(plan, { originTls: false, additions: false }).join("\n");
      expect(step).toContain("/tls/.self-shop/origin.pem");
    },
  );

  it("makes it in the deploy, for the site's names, before the proxy reads it", () => {
    const plan = planWith("nginx", { provider: "gcore" });
    const text = switchCommands(plan, [], { originTls: false, additions: false }).join("\n");
    expect(text).toContain("DNS:app.example.com,DNS:www.app.example.com");
    expect(text.indexOf("openssl req -x509")).toBeGreaterThan(-1);
    expect(text.indexOf("openssl req -x509")).toBeLessThan(text.indexOf('uploaded="$('));
  });
});

describe("the names Bunny asks no certificate for yet, with the DNS in the same plan (#607)", () => {
  const names = ["app.example.com", "www.app.example.com"];
  const at = "2026-12-25T10:00:00.000Z";
  const withDeployment = (deployment: Record<string, unknown>, dns = { provider: "bunny" }) => ({
    ...planWith("caddy", dns),
    deployment,
  });
  it.each([
    ["a new app", {}, names],
    ["an app deployed before this was recorded", { lastApplyAt: at }, []],
    [
      "one whose names don't point there yet",
      { lastApplyAt: at, edgeNames: { edge: "bunny", hostnames: [] } },
      names,
    ],
    [
      "one whose domain does",
      { lastApplyAt: at, edgeNames: { edge: "bunny", hostnames: names.slice(0, 1) } },
      names.slice(1),
    ],
    ["one that was destroyed", { lastApplyAt: at, destroyedAt: at }, names],
  ])("%s", (_name, deployment, later) => {
    expect(certificateLaterHosts(withDeployment(deployment))).toEqual(later);
  });

  it("are none for an edge that proves the names another way", () => {
    expect(certificateLaterHosts(withDeployment({}, { provider: "gcore" }))).toEqual([]);
  });
});
