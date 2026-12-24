import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ApplyOptions,
  DNSSRV_ACME_ENV_FILE,
  type HostFacts,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { renderPreviewRecipe } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, type ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { previewPlan, previewsLine } from "../design/previews";
import type { NetworkServer } from "../provision/network";
import { requirePreviewCertificate } from "../provision/origin-tls";
import { previewZoneNames } from "../provision/shared-cloudflare";
import { freshFacts } from "../testing";
import { previewProject } from "./__fixtures__/plan";
import { appZoneDomain } from "./app-zone";
import { ensurePreviewKey } from "./keys";
import { applyPreviewsHostPlan, previewEnvironment } from "./setup";

const STRIPE = fakeSecret("stripe-live-key", "preview-dnssrv");
const ACME_TOKEN = ["dnssrv", "acme", "previewtoken0123456789abcdef"].join("_");

function toDnssrvPreviewPlan(base: DeployPlan): DeployPlan {
  const basePreviews = base.environment?.previews;
  if (basePreviews === undefined) throw new Error("expected preview plan fixture");
  return DeployPlanSchema.parse({
    ...base,
    dns: {
      provider: "dnssrv",
      zone: "example.com",
      proxied: false,
      www: false,
    },
    environment: {
      ...base.environment,
      previews: {
        ...basePreviews,
        domain: "preview.example.com",
      },
    },
    security: {
      ...base.security,
      httpAllowedFrom: "any",
    },
  });
}

function serverWith(facts: HostFacts) {
  const applies: { plan: HostPlan; options: ApplyOptions }[] = [];
  const server: NetworkServer = {
    name: "app",
    remote: { host: "203.0.113.20", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    facts,
    apply: async (_remote, plan, options) => {
      if (options.approvedHash !== hostPlanHash(plan)) throw new Error("host plan hash mismatch");
      applies.push({ plan, options });
      return { applied: plan.steps.map((step) => step.id), skipped: [] };
    },
    verifyLogin: async () => true,
    sshPort: 22,
    alone: true,
  };
  return { server, applies };
}

describe("PR preview environments on OpsCrew Managed DNS (#203)", () => {
  it("guards Cloudflare-only preview helpers when dns.provider is dnssrv", async () => {
    const { plan: cfPlan } = await previewProject();
    const dnssrvPlan = toDnssrvPreviewPlan(cfPlan);

    expect(previewZoneNames(dnssrvPlan)).toEqual([]);
    expect(appZoneDomain(dnssrvPlan)).toBeUndefined();
    expect(() =>
      requirePreviewCertificate(
        dnssrvPlan,
        {
          record: {
            zoneId: "z",
            zoneName: "example.com",
            hostnames: {},
            tls: { gap: "permission" },
          },
        } as never,
        "opscrew provision --env preview",
      ),
    ).not.toThrow();

    const designed = previewPlan(
      cfPlan,
      "example.com",
      { build: {} } as unknown as ProjectFacts,
      "dnssrv",
    );
    expect(designed.dns).toEqual({
      provider: "dnssrv",
      zone: "example.com",
      proxied: false,
      www: false,
    });
    expect(designed.security.httpAllowedFrom).toBe("any");
    const designedPreviews = designed.environment?.previews;
    expect(designedPreviews).toBeDefined();
    if (designedPreviews !== undefined) {
      expect(previewsLine(designedPreviews, "dnssrv")).toContain("OpsCrew Managed DNS");
    }
  });

  it("refuses missing or malformed OPSCREW_DNSSRV_ACME_TOKEN before running any host plan", async () => {
    const { deps, plan: cfPlan, root } = await previewProject();
    const plan = toDnssrvPreviewPlan(cfPlan);
    await writeFile(join(root, ".env.preview"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
    const env = await previewEnvironment(deps, plan);
    const key = await ensurePreviewKey(deps.paths, deps.redactor);
    const repository = "acme/shop";
    const imageName = "ghcr.io/acme/shop";
    const recipe = renderPreviewRecipe(plan, { repository, imageName, env: env.templates });
    const { server, applies } = serverWith(freshFacts());

    await expect(
      applyPreviewsHostPlan(deps, plan, {
        server,
        recipe,
        env,
        key,
        repository,
        imageName,
        branchRules: true,
        readable: [],
        command: "opscrew provision --env preview",
        phase: "provision",
      }),
    ).rejects.toThrow(/OPSCREW_DNSSRV_ACME_TOKEN is missing/);
    expect(applies).toHaveLength(0);

    deps.env.OPSCREW_DNSSRV_ACME_TOKEN = "bad_prefix_value_1234567890";
    await expect(
      applyPreviewsHostPlan(deps, plan, {
        server,
        recipe,
        env,
        key,
        repository,
        imageName,
        branchRules: true,
        readable: [],
        command: "opscrew provision --env preview",
        phase: "provision",
      }),
    ).rejects.toThrow(/dnssrv_acme_\*/);
    expect(applies).toHaveLength(0);
  });

  it("runs root dnssrv-acme-tls first with stdin-only token, then previews step with tlsMode dnssrv-acme and no previewTls", async () => {
    const requests: ApprovalRequest[] = [];
    const {
      deps,
      plan: cfPlan,
      root,
    } = await previewProject({
      answer: (req) => {
        requests.push(req);
        return true;
      },
    });
    const plan = toDnssrvPreviewPlan(cfPlan);
    deps.env.OPSCREW_DNSSRV_ACME_TOKEN = ACME_TOKEN;
    await writeFile(join(root, ".env.preview"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
    const env = await previewEnvironment(deps, plan);
    const key = await ensurePreviewKey(deps.paths, deps.redactor);
    const repository = "acme/shop";
    const imageName = "ghcr.io/acme/shop";
    const recipe = renderPreviewRecipe(plan, { repository, imageName, env: env.templates });
    const { server, applies } = serverWith(freshFacts());

    const outcome = await applyPreviewsHostPlan(deps, plan, {
      server,
      recipe,
      env,
      key,
      repository,
      imageName,
      branchRules: true,
      readable: [],
      command: "opscrew provision --env preview",
      phase: "provision",
    });

    expect(outcome.applied).toBe(true);
    expect(outcome.tls?.approval).toBeDefined();
    expect(applies).toHaveLength(2);

    // 1. Root-owned dnssrv-acme-tls step first.
    const tlsApply = applies[0];
    expect(tlsApply?.plan.steps[0]?.id).toBe("dnssrv-acme-tls");
    expect(JSON.stringify(tlsApply?.plan)).not.toContain(ACME_TOKEN);
    expect(tlsApply?.options.secrets?.dnssrvAcmeToken).toBe(ACME_TOKEN);

    // 2. Deploy-owned previews recipe step second, with tlsMode: "dnssrv-acme" and NO previewTls.
    const previewsApply = applies[1];
    expect(previewsApply?.plan.steps[0]?.id).toBe("previews");
    expect(previewsApply?.plan.steps[0]?.params.tlsMode).toBe("dnssrv-acme");
    expect(previewsApply?.options.secrets?.previewTls).toBeUndefined();
    expect(previewsApply?.options.secrets?.previewValues).toBe(`STRIPE_SECRET_KEY=${STRIPE}\n`);

    // Approvals disclose root-only token file and DNS-only tradeoffs without ever echoing the token.
    expect(requests).toHaveLength(2);
    const tlsRequest = requests[0];
    expect(tlsRequest?.details).toContain(DNSSRV_ACME_ENV_FILE);
    expect(tlsRequest?.details).toContain("DNS-only");
    expect(tlsRequest?.details).not.toContain(ACME_TOKEN);
    const previewsRequest = requests[1];
    expect(previewsRequest?.details).toContain("OpsCrew Managed DNS");
    expect(previewsRequest?.details).not.toContain(ACME_TOKEN);
  });
});
