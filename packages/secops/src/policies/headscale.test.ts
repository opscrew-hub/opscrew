import { readFile } from "node:fs/promises";
import path from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { evaluateHeadscalePolicies } from "./headscale";

const PLAN_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../plan-schema/src/__fixtures__/plan.yaml",
);

const VALID_COMPOSE = [
  "name: opscrew-headscale",
  "services:",
  "  headscale:",
  "    image: ghcr.io/juanfont/headscale:v0.29.8@sha256:f549a444481d7ab0ad8b506a7ee43cadb00001a20fbaec34b56f8ccb136735e0",
  "    read_only: true",
  "    cap_drop:",
  "      - ALL",
  "    security_opt:",
  "      - no-new-privileges:true",
].join("\n");

const VALID_CONFIG = [
  "server_url: https://hs.example.com",
  "listen_addr: 0.0.0.0:8080",
  "metrics_listen_addr: 127.0.0.1:9090",
  "grpc_listen_addr: 127.0.0.1:50443",
  "grpc_allow_insecure: false",
].join("\n");

const VALID_PROXY = [
  {
    filename: "opscrew-headscale.caddy",
    content: [
      "hs.example.com {",
      "  header Strict-Transport-Security max-age=31536000",
      "  reverse_proxy opscrew-headscale:8080",
      "}",
    ].join("\n"),
  },
];

async function headscalePlan() {
  const raw = parse(await readFile(PLAN_FIXTURE, "utf8")) as Record<string, unknown>;
  return DeployPlanSchema.parse({
    ...raw,
    dns: { ...(raw.dns as Record<string, unknown>), proxied: false },
    headscale: {
      enabled: true,
      version: "0.29.8",
      hostname: "hs.example.com",
    },
  });
}

describe("evaluateHeadscalePolicies", () => {
  it("passes all policies for a hardened Headscale configuration", async () => {
    const plan = await headscalePlan();
    const results = evaluateHeadscalePolicies(plan, {
      composeYaml: VALID_COMPOSE,
      configYaml: VALID_CONFIG,
      proxyFiles: VALID_PROXY,
      policyJson: JSON.stringify({ groups: { "group:opscrew-admins": ["admin@"] }, acls: [] }),
    });
    expect(results.length).toBeGreaterThanOrEqual(7);
    expect(results.every((r) => r.passed)).toBe(true);
  });

  it("blocks unpinned image, public ports, unhardened container, exposed gRPC, leaked keys, missing HSTS, and autogroup:admin", async () => {
    const plan = await headscalePlan();
    const results = evaluateHeadscalePolicies(plan, {
      composeYaml: [
        "services:",
        "  headscale:",
        "    image: ghcr.io/juanfont/headscale:latest",
        "    ports:",
        '      - "8080:8080"',
      ].join("\n"),
      configYaml: [
        `# leaked ${fakeSecret("headscale-key")}`,
        "metrics_listen_addr: 0.0.0.0:9090",
        "grpc_listen_addr: 0.0.0.0:50443",
        "grpc_allow_insecure: true",
      ].join("\n"),
      proxyFiles: [{ filename: "opscrew-headscale.caddy", content: "http://hs.example.com {}" }],
      policyJson: '{"tagOwners":{"tag:opscrew-app":["autogroup:admin"]}}',
    });
    const failedIds = results.filter((r) => !r.passed).map((r) => r.policyId);
    expect(failedIds).toContain("headscale-image-pinned");
    expect(failedIds).toContain("headscale-no-public-ports");
    expect(failedIds).toContain("headscale-container-hardened");
    expect(failedIds).toContain("headscale-grpc-loopback-only");
    expect(failedIds).toContain("headscale-no-plaintext-secrets");
    expect(failedIds).toContain("headscale-proxy-hardened");
    expect(failedIds).toContain("headscale-policy-no-autogroup-admin");
  });
});
