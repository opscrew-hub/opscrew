import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { AWS_CLOUDFRONT_ORIGIN_HEADER, DEPLOY_SECRETS } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitHubSetup } from "../provision/credentials";
import { readEdgeOriginToken, writeEdgeOriginToken } from "../provision/edge-origin-token";
import { rotateEdgeOriginToken } from "../rotate/edge-origin-token";
import { recordServerAddress } from "../shared";
import { ensureDeployKey } from "../shared/ssh-keys";
import { createTestPhaseDeps, FakeHold, ScriptedApprovalHandler } from "../testing";
import { storeEc2ComposeDeploySecrets } from "./server";

const tempDirs: string[] = [];
const KVS_ARN = "arn:aws:cloudfront::123456789012:key-value-store/origin-verify-id";

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function ec2CloudFrontPlan(keepCloudflareDns = true) {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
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
    dns: {
      provider: keepCloudflareDns ? "cloudflare" : "none",
      domain: "shop.example.com",
      zone: "example.com",
      proxied: false,
      www: false,
    },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: { httpAllowedFrom: "edge", wafCustomRules: false },
    deploy: { drainSeconds: 10 },
    infra: { engine: "tofu", dir: "opscrew/infra" },
    services: [],
    externalServices: [],
    codeChanges: [],
    cost: {
      monthly: { amount: 0, currency: "USD" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-14T00:00:00.000Z",
    },
  });
}

function fakeGitHub(stored: Record<string, string>): GitHubSetup {
  let paused: string | undefined;
  return {
    owner: "acme",
    repo: "shop",
    defaultBranch: "main",
    api: {
      getActionsPublicKey: vi.fn(async () => ({
        key_id: "k1",
        key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      })),
      setActionsSecret: vi.fn(async (_o: string, _r: string, name: string, value: string) => {
        stored[name] = value;
      }),
      setEnvironmentSecret: vi.fn(
        async (_o: string, _r: string, _e: string, name: string, value: string) => {
          stored[name] = value;
        },
      ),
      listWorkflowRuns: async () => [],
      getRepoVariable: async () => paused,
      setRepoVariable: async (_o: string, _r: string, _name: string, value: string) => {
        paused = value;
      },
      deleteRepoVariable: async () => {
        paused = undefined;
      },
    } as unknown as GitHubSetup["api"],
  };
}

describe("AWS ec2-compose + CloudFront origin token lifecycle & rotation (T3415)", () => {
  it("seeds KVS & GitHub on first provision, delivers Cloudflare DNS token, and reuses token on re-provision", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-ec2-cf-"));
    tempDirs.push(root);
    const cfDnsToken = fakeSecret("generic-password", "cf-dns01-zone-token");
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
      env: { OPSCREW_CLOUDFLARE_DNS_TOKEN: cfDnsToken },
    });
    const plan = ec2CloudFrontPlan(true);
    const stored: Record<string, string> = {};
    const github = fakeGitHub(stored);

    let kvsValue: string | undefined;
    const getKvsKey = vi.fn(async () =>
      kvsValue === undefined ? undefined : { value: kvsValue, etag: "E1" },
    );
    const putKvsKey = vi.fn(async (req: { readonly value: string }) => {
      kvsValue = req.value;
      return { etag: "E2" };
    });

    // First provision: generates token, stores in GitHub + KVS + local file, and delivers Cloudflare DNS token.
    const first = await storeEc2ComposeDeploySecrets(deps, {
      plan,
      github,
      host: "203.0.113.10",
      knownHosts: "203.0.113.10 ssh-ed25519 AAAA",
      services: {},
      cloudfrontOriginKvsArn: KVS_ARN,
      getKvsKey,
      putKvsKey,
    });

    expect(first.edgeOriginToken).toMatch(/^[0-9a-f]{64}$/);
    expect(stored[DEPLOY_SECRETS.edgeOriginToken]).toBe(first.edgeOriginToken);
    expect(stored[DEPLOY_SECRETS.cloudflareDnsToken]).toBe(cfDnsToken);
    expect(putKvsKey).toHaveBeenCalledTimes(1);
    expect(putKvsKey).toHaveBeenCalledWith({
      kvsArn: KVS_ARN,
      key: "origin_verify",
      value: first.edgeOriginToken,
    });
    expect(await readEdgeOriginToken(deps)).toEqual({ current: first.edgeOriginToken });
    // Registered with redactor so neither token can leak in logs or plan output.
    expect(deps.redactor.redact(`tok=${first.edgeOriginToken}`)).not.toContain(
      first.edgeOriginToken ?? "",
    );
    expect(deps.redactor.redact(`cf=${cfDnsToken}`)).not.toContain(cfDnsToken);

    // Second provision: reuses existing token without rotating or overwriting KVS.
    const second = await storeEc2ComposeDeploySecrets(deps, {
      plan,
      github,
      host: "203.0.113.10",
      knownHosts: "203.0.113.10 ssh-ed25519 AAAA",
      services: {},
      cloudfrontOriginKvsArn: KVS_ARN,
      getKvsKey,
      putKvsKey,
    });

    expect(second.edgeOriginToken).toBe(first.edgeOriginToken);
    expect(putKvsKey).toHaveBeenCalledTimes(1);
  });

  it("prefers the live KVS token over a stale local token (Finding M) and requires explicit OPSCREW_CLOUDFLARE_DNS_TOKEN (Finding N)", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-ec2-cf-mn-"));
    tempDirs.push(root);
    const broadToken = fakeSecret("generic-password", "cf-broad-operator-token");
    const scopedToken = fakeSecret("generic-password", "cf-scoped-dns-token");

    // Finding N: even with broad CLOUDFLARE_API_TOKEN set, provision refuses without OPSCREW_CLOUDFLARE_DNS_TOKEN.
    const depsMissing = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
      env: { CLOUDFLARE_API_TOKEN: broadToken },
    });
    const plan = ec2CloudFrontPlan(true);
    await expect(
      storeEc2ComposeDeploySecrets(depsMissing, {
        plan,
        github: fakeGitHub({}),
        host: "203.0.113.10",
        knownHosts: "203.0.113.10 ssh-ed25519 AAAA",
        services: {},
        cloudfrontOriginKvsArn: KVS_ARN,
        getKvsKey: vi.fn(async () => undefined),
        putKvsKey: vi.fn(async () => ({ etag: "E1" })),
      }),
    ).rejects.toThrow(/OPSCREW_CLOUDFLARE_DNS_TOKEN/);

    // Finding M: stale local token vs different live KVS token -> prefers KVS token and does NOT overwrite KVS.
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
      env: { OPSCREW_CLOUDFLARE_DNS_TOKEN: scopedToken },
    });
    const staleLocal = "a".repeat(64);
    const liveKvs = "c".repeat(64);
    await writeEdgeOriginToken(deps, { current: staleLocal });
    const stored: Record<string, string> = {};
    const putKvsKey = vi.fn(async () => ({ etag: "E9" }));

    const res = await storeEc2ComposeDeploySecrets(deps, {
      plan,
      github: fakeGitHub(stored),
      host: "203.0.113.10",
      knownHosts: "203.0.113.10 ssh-ed25519 AAAA",
      services: {},
      cloudfrontOriginKvsArn: KVS_ARN,
      getKvsKey: vi.fn(async () => ({ value: liveKvs, etag: "E1" })),
      putKvsKey,
    });

    expect(res.edgeOriginToken).toBe(liveKvs);
    expect(stored[DEPLOY_SECRETS.edgeOriginToken]).toBe(liveKvs);
    expect(await readEdgeOriginToken(deps)).toEqual({ current: liveKvs });
    expect(putKvsKey).not.toHaveBeenCalled();
  });

  it("rotates edge-origin-token with zero-downtime dual-token overlap on host before updating CloudFront KVS", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-ec2-cf-rot-"));
    tempDirs.push(root);
    const deps = await createTestPhaseDeps({
      root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.10" });
    await ensureDeployKey(deps.paths, deps.redactor);

    const oldToken = "a".repeat(64);
    const newToken = "b".repeat(64);
    await writeEdgeOriginToken(deps, { current: oldToken });

    const plan = ec2CloudFrontPlan(false);
    const stored: Record<string, string> = {};
    const github = fakeGitHub(stored);
    const timeline: string[] = [];
    const snippets: string[] = [];

    const hold = new FakeHold();
    const remoteExec = (host: string): RemoteExec => ({
      host,
      run: vi.fn(async (cmd: string, opts?: { input?: string }) => {
        const answer = hold.answer(cmd, opts?.input);
        if (answer !== undefined) return answer;
        if (opts?.input) {
          snippets.push(opts.input);
          timeline.push(
            opts.input.includes(`${newToken}|${oldToken}`) ? "host:dual" : "host:narrow",
          );
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }),
    });
    const putKvsKey = vi.fn(
      async (req: { readonly kvsArn: string; readonly key: string; readonly value: string }) => {
        timeline.push(`kvs:${req.key}`);
        expect(req.kvsArn).toBe(KVS_ARN);
        expect(req.value).toBe(newToken);
        return { etag: "E3" };
      },
    );

    const result = await rotateEdgeOriginToken(deps, plan, {
      resourceId: KVS_ARN,
      github,
      remote: remoteExec,
      putKvsKey,
      randomBytes: () => Buffer.from(newToken, "hex"),
      sleep: async () => {},
    });

    expect(hold.line).toBeUndefined();
    expect(result.rotated).toBe(true);
    // Strict zero-downtime ordering: host dual-accept -> KVS switch -> host narrow.
    expect(timeline).toEqual(["host:dual", "kvs:origin_verify", "host:narrow"]);
    expect(snippets[0]).toContain(AWS_CLOUDFRONT_ORIGIN_HEADER);
    expect(snippets[0]).toContain(`${newToken}|${oldToken}`);
    expect(snippets[1]).toContain(`^(${newToken})$`);
    expect(stored[DEPLOY_SECRETS.edgeOriginToken]).toBe(newToken);
    expect(await readEdgeOriginToken(deps)).toEqual({ current: newToken });
  });
});
