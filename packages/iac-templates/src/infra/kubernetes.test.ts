// Feature 111 (T11117): what OpsCrew keeps at Cloudflare for an app in the user's cluster.
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderInfra } from "./index";
import { kubernetesCloudflare } from "./kubernetes";

function clusterPlan(
  target: Record<string, unknown> = {},
  dns: Record<string, unknown> = {},
): DeployPlan {
  const base = testPlan({ postgres: false, domain: "shop.example.com" });
  const { snapshots: _snapshots, ...deploy } = base.deploy;
  return DeployPlanSchema.parse({
    ...base,
    deploy,
    services: [],
    externalServices: [],
    security: { ...base.security, httpAllowedFrom: "any" },
    dns: {
      provider: "cloudflare",
      zone: "example.com",
      domain: "shop.example.com",
      proxied: false,
      www: true,
      ...dns,
    },
    target: {
      provider: "kubernetes",
      mode: "kubernetes",
      namespace: "shop",
      clusterKind: "k3s",
      ...target,
    },
  });
}

const ctx = {
  ...testContext(),
  cloudflare: { zoneId: "zone-1234", accountId: fakeSecret("generic-password", "account") },
};
const filesOf = (plan: DeployPlan) =>
  new Map(renderInfra(plan, ctx).map((file) => [file.path.split("/").slice(-2).join("/"), file]));

describe("the Cloudflare root of an app in a Kubernetes cluster", () => {
  it("points the record at the Ingress controller, whose address no committed file has", () => {
    const plan = clusterPlan();
    expect(kubernetesCloudflare(plan)).toBe("record");
    const files = [...filesOf(plan).values()];
    const text = (name: string) =>
      files.find(({ path }) => path === `${plan.infra.dir}/${name}`)?.content ?? "";
    expect(text("main.tf")).toContain('source = "../modules/cloudflare-dns/ingress"');
    expect(text("main.tf")).toMatch(/address\s+= var\.ingress_address/);
    expect(text("variables.tf")).toContain('variable "ingress_address"');
    expect(JSON.parse(text("terraform.tfvars.json"))).toEqual({
      domain: "shop.example.com",
      cloudflare_zone_id: "zone-1234",
      proxied: false,
      www: true,
    });
    expect(
      files.filter(({ path }) => path.includes("/modules/")).map(({ path }) => path),
    ).toHaveLength(4);
  });

  it("creates the tunnel to the app's Service, its token only a sensitive output", () => {
    // Cloudflare's certificate has www only for the zone's own name.
    const plan = clusterPlan({ tunnel: "cloudflare" }, { proxied: true, domain: "example.com" });
    expect(kubernetesCloudflare(plan)).toBe("tunnel");
    const files = renderInfra(plan, ctx);
    const text = (name: string) =>
      files.find(({ path }) => path === `${plan.infra.dir}/${name}`)?.content ?? "";
    expect(text("main.tf")).toContain(
      `{ hostname = var.domain, service = "http://${plan.app.name}-web:80" }`,
    );
    expect(text("main.tf")).toContain('"www.${var.domain}"');
    expect(text("outputs.tf")).toMatch(/output "tunnel_token" \{[^}]*sensitive\s+= true/);
    expect(Object.keys(JSON.parse(text("terraform.tfvars.json")))).not.toContain("tunnel_token");
  });

  it("is none with the DNS elsewhere", () => {
    const plan = clusterPlan({}, { provider: "none", zone: undefined });
    expect(kubernetesCloudflare(plan)).toBeUndefined();
    expect(renderInfra(plan, ctx)).toEqual([]);
  });
});
