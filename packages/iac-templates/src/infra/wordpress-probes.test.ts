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
function plan(
  edge: Edge,
  security: { wordpressXmlrpc?: boolean; wafCustomRules?: boolean; probeRule?: "root" } = {},
) {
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
    security: { httpAllowedFrom: "edge", wafCustomRules: true, ...security },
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

// T8315: Jetpack and the WordPress mobile apps call /xmlrpc.php (`security.wordpressXmlrpc`).
describe.each<Edge>(["bunny", "gcore", "fastly"])(
  "%s in front of a WordPress site that leaves xmlrpc.php open",
  (edge) => {
    const render = (wordpress: boolean | undefined, security: Parameters<typeof plan>[1] = {}) => {
      const files = renderInfra(plan(edge, security), ctx(wordpress));
      const text = (suffix: string) => files.find((f) => f.path.endsWith(suffix))?.content ?? "";
      return { files, text };
    };

    it("asks the edge's module to leave xmlrpc.php open too, and changes nothing else", () => {
      const site = render(true);
      const open = render(true, { wordpressXmlrpc: true });
      const block = moduleBlock(open.text("/main.tf"), "edge");
      expect(block).toMatch(new RegExp(`\\n  wordpress\\s+= var\\.${edge}_wordpress\\n`));
      expect(block).toMatch(
        new RegExp(`\\n  wordpress_xmlrpc\\s+= var\\.${edge}_wordpress_xmlrpc\\n`),
      );
      expect(open.text("/variables.tf")).toContain(`variable "${edge}_wordpress_xmlrpc"`);
      const tfvars = JSON.parse(open.text("/terraform.tfvars.json")) as Record<string, unknown>;
      expect(tfvars[`${edge}_wordpress_xmlrpc`]).toBe(true);
      expect(tfvars[`${edge}_wordpress`]).toBe(true);
      expect(tfvars[`${edge}_waf_custom_rules`]).toBe(true);
      // The module the root calls has the variable and the rule's variant without xmlrpc.php.
      const module = open.files.filter((f) => f.path.includes(`/modules/${edge}-edge/`));
      const moduleText = module.map((f) => f.content).join("\n");
      expect(moduleText).toContain('variable "wordpress_xmlrpc"');
      expect(moduleText).toContain("var.wordpress_xmlrpc ?");
      // Only the root's three files differ from the same site without the setting.
      const changed = open.files
        .filter((f) => site.files.find((s) => s.path === f.path)?.content !== f.content)
        .map((f) => f.path.slice(f.path.lastIndexOf("/") + 1));
      expect(changed.sort()).toEqual(["main.tf", "terraform.tfvars.json", "variables.tf"]);
      expect(open.files.map((f) => f.path)).toEqual(site.files.map((f) => f.path));
    });

    it("renders a WordPress site without the setting, and another app with it, as before", () => {
      const site = render(true).files;
      expect(render(true, { wordpressXmlrpc: false }).files).toEqual(site);
      const other = render(undefined).files;
      expect(render(undefined, { wordpressXmlrpc: true }).files).toEqual(other);
      expect(render(false, { wordpressXmlrpc: true }).files).toEqual(other);
      const root = other.filter((f) => !f.path.includes("/modules/"));
      expect(root.map((f) => f.content).join("\n")).not.toContain("xmlrpc");
    });
  },
);

it("a DNS-only module in front of another edge gets no WordPress setting", () => {
  // Bunny hosts the DNS, Fastly is the edge: only Fastly has a probe rule.
  const files = renderInfra(plan("fastly"), ctx(true));
  const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
  expect(moduleBlock(main, "dns")).not.toBe("");
  expect(moduleBlock(main, "dns")).not.toContain("wordpress");
  expect(main).not.toContain("bunny_wordpress");
  // Nor the xmlrpc.php one (T8315).
  const open = renderInfra(plan("fastly", { wordpressXmlrpc: true }), ctx(true));
  const openMain = open.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
  expect(moduleBlock(openMain, "edge")).toContain("var.fastly_wordpress_xmlrpc");
  expect(moduleBlock(openMain, "dns")).not.toContain("wordpress");
  expect(openMain).not.toContain("bunny_wordpress");
});

// #629: Fastly's and Gcore's rules check only the start of the path already.
describe("security.probeRule: root", () => {
  it.each<Edge>(["bunny", "gcore", "fastly"])("reaches %s only where its rule differs", (edge) => {
    const root = renderInfra(plan(edge, { probeRule: "root" }), ctx());
    const before = renderInfra(plan(edge), ctx());
    if (edge === "bunny") {
      const tfvars = root.find((f) => f.path.endsWith("/terraform.tfvars.json"))?.content ?? "{}";
      expect((JSON.parse(tfvars) as Record<string, unknown>).bunny_probe_root).toBe(true);
    } else {
      expect(root).toEqual(before);
    }
  });
});
