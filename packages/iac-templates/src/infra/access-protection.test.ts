// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolation strings in test assertions.
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { renderInfra } from "./index";

function workersPlan(options: { www?: boolean; emails?: string[]; healthPath?: string } = {}) {
  const base = testPlan({
    domain: options.www ? "example.com" : "staging.example.com",
    www: options.www ?? false,
  });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      ...(options.healthPath === undefined ? {} : { healthPath: options.healthPath }),
    },
    target: {
      provider: "cloudflare-workers",
      mode: "workers-assets",
      worker: "shop-staging",
      render: "static",
      notFound: "single-page-application",
      site: { tool: "none", outputDir: "public" },
    },
    services: [],
    security: {
      ...base.security,
      ...(options.emails === undefined
        ? {}
        : { cloudflareAccess: { allowedEmails: options.emails } }),
    },
  });
}

describe("Cloudflare Access environment protection (055)", () => {
  const ctx = testContext({ cloudflare: testCloudflareAccount() });

  it("adds module.access with depends_on, ACCESS_HOLD_VARIABLES, and health bypass on Workers", () => {
    const plan = workersPlan({
      www: true,
      emails: ["alice@example.com", "bob@example.com"],
      healthPath: "/healthz",
    });
    const files = renderInfra(plan, ctx);
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const vars = files.find((f) => f.path.endsWith("/variables.tf"))?.content ?? "";
    const tfvars = JSON.parse(
      files.find((f) => f.path.endsWith("/terraform.tfvars.json"))?.content ?? "{}",
    );
    expect(main).toContain('module "access"');
    expect(main).toContain('source = "../modules/cloudflare-access"');
    expect(main).toContain(
      'app_hostnames                     = var.www ? [var.domain, "www.${var.domain}"] : [var.domain]',
    );
    expect(main).toContain("app_health_path                   = var.app_health_path");
    expect(main).toContain("depends_on = [module.access]");
    expect(vars).toContain('variable "access_applications"');
    expect(vars).not.toContain('variable "protected_route_records"');
    expect(tfvars.app_allowed_emails).toEqual(["alice@example.com", "bob@example.com"]);
    expect(tfvars.app_health_path).toBe("/healthz");
    expect(tfvars.access_applications).toBe(true);
    expect(tfvars.protected_route_records).toBeUndefined();
    expect(tfvars.one_time_pin_identity_provider_id).toBe(
      testCloudflareAccount().oneTimePinIdentityProviderId,
    );
    expect(files.some((f) => f.path.endsWith("/modules/cloudflare-access/main.tf"))).toBe(true);
  });

  it("never passes app_health_path when healthPath is root /", () => {
    const plan = workersPlan({ emails: ["alice@example.com"], healthPath: "/" });
    const files = renderInfra(plan, ctx);
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const tfvars = JSON.parse(
      files.find((f) => f.path.endsWith("/terraform.tfvars.json"))?.content ?? "{}",
    );
    expect(main).not.toContain("app_health_path");
    expect(tfvars.app_health_path).toBeUndefined();
  });

  it("throws PHASE_PRECONDITION when one-time PIN identity provider id is missing for Workers Access", () => {
    const plan = workersPlan({ emails: ["alice@example.com"] });
    const noPinCtx = testContext({
      cloudflare: testCloudflareAccount({ oneTimePinIdentityProviderId: undefined }),
    });
    expect(() => renderInfra(plan, noPinCtx)).toThrow(/one-time PIN login method/);
  });

  it("renders standalone module.access with module.dns depends_on = [module.access] and no unused protected_route_records on a proxied cloud server", () => {
    const base = testPlan({ domain: "staging.example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      security: {
        ...base.security,
        httpAllowedFrom: "edge",
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
    });
    const files = renderInfra(plan, ctx);
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const vars = files.find((f) => f.path.endsWith("/variables.tf"))?.content ?? "";
    const tfvars = JSON.parse(
      files.find((f) => f.path.endsWith("/terraform.tfvars.json"))?.content ?? "{}",
    );
    expect(main).toContain('module "access"');
    expect(main).toContain('source = "../modules/cloudflare-access"');
    expect(main).toContain("app_hostnames                     = [var.domain]");
    // module.dns depends on module.access so the first provision never exposes the site before Access exists.
    const dnsBlock = main.slice(main.indexOf('module "dns"'), main.indexOf('module "access"'));
    expect(dnsBlock).toContain("depends_on = [module.access]");
    expect(vars).toContain('variable "access_applications"');
    expect(vars).not.toContain('variable "protected_route_records"');
    expect(tfvars.app_allowed_emails).toEqual(["ops@example.com"]);
    expect(tfvars.access_applications).toBe(true);
    expect(tfvars.protected_route_records).toBeUndefined();
    expect(files.some((f) => f.path.endsWith("/modules/cloudflare-access/main.tf"))).toBe(true);
  });

  it("renders wildcard app_hostnames without health bypass for a preview environment", () => {
    const base = testPlan({ domain: "example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      environment: {
        name: "preview",
        previews: { domain: "previews.example.net", cap: 3, lifetimeDays: 7 },
      },
      app: { ...base.app, name: "shop-preview" },
      dns: { provider: "cloudflare", zone: "previews.example.net", proxied: true, www: false },
      security: {
        ...base.security,
        httpAllowedFrom: "edge",
        cloudflareAccess: { allowedEmails: ["team@example.com"] },
      },
    });
    const files = renderInfra(plan, ctx);
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    expect(main).toContain('module "access"');
    expect(main).toContain('app_hostnames                     = ["*.${var.preview_domain}"]');
    expect(main).not.toContain("app_health_path");
  });

  it("bypasses /.well-known/opscrew-version in Cloudflare Access on Portainer Swarm (T11310, FR-11313)", () => {
    const base = testPlan({ domain: "staging.example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 1,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "tunnel" },
        swarm: true,
      },
      security: {
        ...base.security,
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
    });
    const files = renderInfra(plan, ctx);
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const vars = files.find((f) => f.path.endsWith("/variables.tf"))?.content ?? "";
    const tfvars = JSON.parse(
      files.find((f) => f.path.endsWith("/terraform.tfvars.json"))?.content ?? "{}",
    );
    const accessMod =
      files.find((f) => f.path.endsWith("/modules/cloudflare-access/main.tf"))?.content ?? "";
    expect(main).toContain('module "access"');
    expect(main).toContain("app_version_path                  = var.app_version_path");
    expect(main).toContain("depends_on = [module.access]");
    expect(vars).toContain('variable "app_version_path"');
    expect(tfvars.app_version_path).toBe("/.well-known/opscrew-version");
    expect(tfvars.app_allowed_emails).toEqual(["ops@example.com"]);
    expect(accessMod).toContain('resource "cloudflare_zero_trust_access_policy" "app_version"');
    expect(accessMod).toContain('decision   = "bypass"');
  });

  it("renders Cloudflare Access-only root on Own Swarm without DNS or server_ipv4 (T11310, FR-11313)", () => {
    const base = testPlan({ domain: "staging.example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        swarm: true,
      },
      security: {
        ...base.security,
        httpAllowedFrom: "edge",
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
    });
    const files = renderInfra(plan, ctx);
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const tfvars = JSON.parse(
      files.find((f) => f.path.endsWith("/terraform.tfvars.json"))?.content ?? "{}",
    );
    expect(main).toContain('module "access"');
    expect(main).not.toContain('module "dns"');
    expect(main).not.toContain("server_ipv4");
    expect(tfvars.app_allowed_emails).toEqual(["ops@example.com"]);
  });
});
