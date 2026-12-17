/**
 * T8313: a WordPress site signs in at /wp-login.php and is run from /wp-admin, so the probe rule of
 * the edge in front of it leaves both open. The render asks the edge's module for that only for a
 * WordPress site (`RenderContext.wordpress`); every other app's files stay as they were.
 */
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { renderInfra } from "./index";

type Edge = "bunny" | "gcore" | "fastly";

function ctx(wordpress?: boolean) {
  return {
    opscrewVersion: "0.2.18",
    github: { owner: "acme", repo: "shop" },
    deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey test@opscrew",
    edge: { dnsZoneId: 42 },
    edgeRanges: ["198.51.100.0/24"],
    ...(wordpress === undefined ? {} : { wordpress }),
  };
}

/** Bunny and Gcore host the DNS too; Fastly is the edge in front of Bunny's DNS. */
function plan(edge: Edge) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
    app: { name: "shop", port: 8080, healthPath: "/health", env: [] },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "fsn1",
      serverType: "cx23",
      backups: true,
    },
    dns: {
      provider: edge === "fastly" ? "bunny" : edge,
      ...(edge === "fastly" ? { edge } : {}),
      domain: "app.example.com",
      zone: "example.com",
      proxied: true,
      www: true,
    },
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
      asOf: "2026-12-17T00:00:00.000Z",
    },
  });
}

/** `module "<name>" { … }` of the root's main.tf. */
const moduleBlock = (main: string, name: string) =>
  new RegExp(`module "${name}" \\{[\\s\\S]*?\\n\\}`).exec(main)?.[0] ?? "";

describe.each<Edge>(["bunny", "gcore", "fastly"])("%s in front of a WordPress site", (edge) => {
  const render = (wordpress?: boolean) => {
    const files = renderInfra(plan(edge), ctx(wordpress));
    const text = (suffix: string) => files.find((f) => f.path.endsWith(suffix))?.content ?? "";
    return { files, text };
  };

  it("asks the edge's module to leave the sign-in open", () => {
    const { text } = render(true);
    expect(moduleBlock(text("/main.tf"), "edge")).toMatch(
      new RegExp(`\\n  wordpress\\s+= var\\.${edge}_wordpress\\n`),
    );
    expect(text("/variables.tf")).toContain(`variable "${edge}_wordpress"`);
    const tfvars = JSON.parse(text("/terraform.tfvars.json")) as Record<string, unknown>;
    expect(tfvars[`${edge}_wordpress`]).toBe(true);
    // The probe rule itself stays on.
    expect(tfvars[`${edge}_waf_custom_rules`]).toBe(true);
  });

  it("renders every other app's files as before", () => {
    const before = render().files;
    expect(render(false).files).toEqual(before);
    const root = before.filter((f) => !f.path.includes("/modules/"));
    expect(root.map((f) => f.content).join("\n")).not.toContain("wordpress");
  });
});

it("a DNS-only module in front of another edge gets no WordPress setting", () => {
  // Bunny hosts the DNS, Fastly is the edge: only Fastly has a probe rule.
  const files = renderInfra(plan("fastly"), ctx(true));
  const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
  expect(moduleBlock(main, "dns")).not.toBe("");
  expect(moduleBlock(main, "dns")).not.toContain("wordpress");
  expect(main).not.toContain("bunny_wordpress");
});
