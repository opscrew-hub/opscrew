import { readFile } from "node:fs/promises";
import { DeployPlanSchema, parseArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  CADDY_DNS_MODULE_VERSIONS,
  caddyDnsModule,
  originTokenSnippet,
  renderCaddyDnsDockerfile,
  renderEdgeCompose,
} from "../edge";
import { IMAGES } from "../pins";
import { usesSharedOriginHeader } from "../predicates";
import { renderWorkflowFiles } from "../workflow";
import { AWS_CLOUDFRONT_ORIGIN_HEADER, renderCaddyfile, renderRuntimeFiles } from "./index";

const PLAN_FIXTURE = new URL("../../../plan-schema/src/__fixtures__/plan.yaml", import.meta.url);
const VALID_TOKEN = "a".repeat(64);

async function makeEc2CloudFrontPlan(keepCloudflareDns: boolean) {
  const base = parseArtifact("plan", await readFile(PLAN_FIXTURE, "utf8"), "plan.yaml");
  return DeployPlanSchema.parse({
    ...base,
    dns: { ...base.dns, domain: "shop.example.com", proxied: false },
    target: {
      provider: "aws",
      mode: "aws-managed",
      region: "us-east-1",
      preset: "lean",
      compute: "ec2-compose",
      pins: { cloudFront: true, keepCloudflareDns },
      components: {
        compute: {
          service: "ec2-compose",
          why: "Single EC2 host with Docker Compose",
          alternatives: [],
          monthlyCostUsd: 8,
          config: { instanceType: "t4g.micro", volumeGb: 20 },
        },
        edge: {
          service: "cloudfront-acm",
          why: "CloudFront in front of EC2 host",
          alternatives: [],
          monthlyCostUsd: 1,
          config: { keepCloudflareDns, cloudFront: true },
        },
      },
    },
  });
}

describe("renderCaddyfile & edge for AWS ec2-compose behind CloudFront (T3415)", () => {
  it("uses DNS-01 (cloudflare), enforces 403 origin-verification header, and builds xcaddy with cloudflare module", async () => {
    const plan = await makeEc2CloudFrontPlan(true);
    expect(usesSharedOriginHeader(plan)).toBe(true);
    expect(caddyDnsModule(plan)).toBe("github.com/caddy-dns/cloudflare");

    const file = renderCaddyfile(plan, { acmeEmail: "ops@example.com" });
    expect(file.content).toContain("tls ops@example.com {");
    expect(file.content).toContain("dns cloudflare {env.CLOUDFLARE_API_TOKEN}");
    expect(file.content).toContain(`import /etc/caddy/tls/${plan.app.name}/origin-token.caddy`);
    expect(file.content).toContain(`header_up -${AWS_CLOUDFRONT_ORIGIN_HEADER}`);
    expect(file.content).toContain("CloudFront-Viewer-Address");

    // Verify the imported 0600 origin-token snippet enforces 403 and refuses empty tokens.
    const snippet = originTokenSnippet("caddy", AWS_CLOUDFRONT_ORIGIN_HEADER, [VALID_TOKEN]);
    expect(snippet).toContain(
      `not header_regexp ${AWS_CLOUDFRONT_ORIGIN_HEADER} ^(${VALID_TOKEN})$`,
    );
    expect(snippet).toContain("respond @bad_origin_token 403");
    expect(() => originTokenSnippet("caddy", AWS_CLOUDFRONT_ORIGIN_HEADER, [""])).toThrow(
      /64 lower-case hexadecimal/,
    );

    const compose = renderEdgeCompose(plan);
    expect(compose.content).toContain("dockerfile: Dockerfile.caddy");
    expect(compose.content).toContain("./tls/cloudflare-dns.env");

    const dockerfile = renderCaddyDnsDockerfile("github.com/caddy-dns/cloudflare");
    expect(dockerfile).toContain(`FROM ${IMAGES.caddyBuilder.ref} AS builder`);
    expect(dockerfile).toContain(
      `xcaddy build --with github.com/caddy-dns/cloudflare@${CADDY_DNS_MODULE_VERSIONS["github.com/caddy-dns/cloudflare"]}`,
    );

    const runtimeFiles = renderRuntimeFiles(plan);
    const emittedDockerfile = runtimeFiles.find((f) => f.path.endsWith("/edge/Dockerfile.caddy"));
    expect(emittedDockerfile?.content).toBe(dockerfile);

    // Full deploy workflow renders cleanly without an active third-party edge provider (Finding H),
    // uploading both OPSCREW_EDGE_ORIGIN_TOKEN and OPSCREW_CLOUDFLARE_DNS_TOKEN (mode 0600).
    const workflowText = renderWorkflowFiles(plan, {
      opscrewVersion: "0.2.16",
      github: { owner: "acme", repo: "shop" },
      deploySshPublicKey: "ssh-ed25519 AAAA test@opscrew",
    })
      .map((f) => f.content)
      .join("\n");
    expect(workflowText).toContain("OPSCREW_EDGE_ORIGIN_TOKEN");
    expect(workflowText).toContain(AWS_CLOUDFRONT_ORIGIN_HEADER);
    expect(workflowText).toContain("OPSCREW_CLOUDFLARE_DNS_TOKEN");
    expect(workflowText).toContain("/srv/edge/tls/cloudflare-dns.env");
    expect(workflowText).toContain("Dockerfile.caddy");
  });

  it("says that the earlier version coming back leaves the database as it is (#540)", async () => {
    const { app, ...plan } = await makeEc2CloudFrontPlan(false);
    const { releaseCommand: _none, ...without } = app;
    const said = (more: { releaseCommand?: string }) =>
      renderWorkflowFiles(
        { ...plan, app: { ...without, ...more } },
        {
          opscrewVersion: "0.2.17",
          github: { owner: "acme", repo: "shop" },
          deploySshPublicKey: "ssh-ed25519 AAAA test@opscrew",
        },
      )
        .map((file) => file.content)
        .join("\n");
    expect(said({})).toContain(
      "OpsCrew restored the previous version. If the new version changed the database, that stays.",
    );
    expect(said({ releaseCommand: "npm run migrate" })).toContain(
      "OpsCrew restored the previous version. The release command already ran: what it changed in the database stays.",
    );
  });

  it("uses DNS-01 (route53) and pinned xcaddy route53 module when keepCloudflareDns is false", async () => {
    const plan = await makeEc2CloudFrontPlan(false);
    expect(caddyDnsModule(plan)).toBe("github.com/caddy-dns/route53");

    const file = renderCaddyfile(plan, { acmeEmail: "ops@example.com" });
    expect(file.content).toContain("tls ops@example.com {");
    expect(file.content).toContain("dns route53");
    expect(file.content).toContain(`import /etc/caddy/tls/${plan.app.name}/origin-token.caddy`);

    const compose = renderEdgeCompose(plan);
    expect(compose.content).toContain("dockerfile: Dockerfile.caddy");
    expect(compose.content).not.toContain("cloudflare-dns.env");

    const dockerfile = renderCaddyDnsDockerfile("github.com/caddy-dns/route53");
    expect(dockerfile).toContain(`FROM ${IMAGES.caddyBuilder.ref} AS builder`);
    expect(dockerfile).toContain(
      `xcaddy build --with github.com/caddy-dns/route53@${CADDY_DNS_MODULE_VERSIONS["github.com/caddy-dns/route53"]}`,
    );

    const workflowText = renderWorkflowFiles(plan, {
      opscrewVersion: "0.2.16",
      github: { owner: "acme", repo: "shop" },
      deploySshPublicKey: "ssh-ed25519 AAAA test@opscrew",
    })
      .map((f) => f.content)
      .join("\n");
    expect(workflowText).toContain("OPSCREW_EDGE_ORIGIN_TOKEN");
    expect(workflowText).toContain(AWS_CLOUDFRONT_ORIGIN_HEADER);
    expect(workflowText).not.toContain("OPSCREW_CLOUDFLARE_DNS_TOKEN");
    expect(workflowText).toContain("Dockerfile.caddy");
  });
});
