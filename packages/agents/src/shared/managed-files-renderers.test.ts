import path from "node:path";
import type { ManagedCloudProviderDefinition, ManagedCloudRenderedFile } from "@opscrew/contracts";
import {
  AwsComputeKindSchema,
  type AwsTarget,
  AzureComputeKindSchema,
  GcpComputeKindSchema,
  type GcpTarget,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { awsHostFiles } from "../aws/host";
import { loadAwsPlugin } from "../aws/loader";
import { loadAzurePlugin } from "../azure/loader";
import { loadGcpPlugin } from "../gcp/loader";
import { createTestPhaseDeps } from "../testing";
import { dataTaskInput } from "./data-task";
import { AWS_RENDERED_FILES, AZURE_RENDERED_FILES, GCP_RENDERED_FILES } from "./managed-files";
import { releaseInput } from "./release-task";

/** Facts with every service a design can map: a database, a cache, object storage. */
const facts = {
  name: "shop",
  languages: ["typescript"],
  packageManager: "pnpm",
  frameworks: [{ name: "nextjs", path: "." }],
  platformExport: { platform: "none", evidence: [] },
  build: {},
  runtimeVersions: { node: "22" },
  docker: {},
  monorepo: false,
  appDir: ".",
  appKind: "fullstack",
  port: 3000,
  healthEndpoint: "/health",
  envVars: [],
  services: [
    { kind: "postgres", evidence: ["DATABASE_URL"], variable: "DATABASE_URL" },
    { kind: "redis", evidence: ["REDIS_URL"], variable: "REDIS_URL" },
    { kind: "s3", evidence: ["S3_BUCKET"], variable: "S3_BUCKET" },
  ],
  git: { owner: "acme", repo: "shop", defaultBranch: "main" },
};
/** The release command, for a compute that can run one. */
const release = (plugin: ManagedCloudProviderDefinition, target: unknown) =>
  plugin.appServices?.({ target })?.releaseCommand === undefined
    ? releaseInput({ app: { releaseCommand: "bin/migrate" } } as Parameters<typeof releaseInput>[0])
    : {};
/** A scheduled job that calls a route, as each of AWS's computes gets it. */
const awsJob = (compute: string) => {
  const called = !compute.startsWith("ecs-");
  const job = { name: "tick", schedule: "0 3 * * ? *", memoryMb: 512, timeoutSeconds: 60 };
  return {
    ...(compute === "lambda-web" ? { appImage: "repo@sha256:0" } : {}),
    jobs: [
      { ...job, callsApp: true, ...(called ? { start: [], route: "/tick" } : { start: ["true"] }) },
    ],
  };
};
const PRESETS = ["lean", "balanced", "production-ha"] as const;
const names = (files: readonly ManagedCloudRenderedFile[]) =>
  files.map((file) => path.basename(file.path));

/** Every file a cloud's renderer emits across its computes, presets and options, by name. */
function rendered(sets: readonly (readonly ManagedCloudRenderedFile[])[]): string[] {
  return [...new Set(sets.flatMap(names))].sort();
}

describe("the lists of files OpsCrew renders into a managed-cloud root", () => {
  it("name exactly the files the AWS, Azure and Google Cloud renderers emit", async () => {
    const deps = await createTestPhaseDeps();
    const options = { allowWorkspaceFallback: true } as const;

    const aws = await loadAwsPlugin(deps, options);
    const awsSets: ManagedCloudRenderedFile[][] = [];
    for (const preset of PRESETS) {
      const design = (services: typeof facts.services) =>
        aws.designTarget?.({
          facts: { ...facts, services },
          requirements: {
            provider: "aws",
            region: "eu-central",
            domain: "shop.example.com",
            expectedMonthlyUsers: "<1k",
          },
          preset,
        }).target as AwsTarget;
      const storage = {
        service: "s3-cloudfront-oac",
        why: "The bucket of an app that OpsCrew 0.2.17 or before designed.",
        monthlyCostUsd: 0.5,
        config: {},
        alternatives: [],
      };
      // Classic Lambda runs event jobs only and has no web root of its own to render.
      // CloudFront in front of ECS adds `cloudfront.tf`, which must go again when it's turned off.
      const variants = [
        ...AwsComputeKindSchema.options
          .filter((c) => c !== "lambda-event")
          .map((compute) => [`compute.service=${compute}`, "edge.httpsListener=true"]),
        ["compute.service=ecs-fargate", "edge.httpsListener=true", "pins.cloudFront=true"],
        ["compute.service=ecs-fargate", "edge.httpsListener=true", "email.service=ses-smtp"],
      ];
      for (const setFlags of variants) {
        // Lambda and Lightsail don't reach a database or cache in the app's own network.
        const alone = /lambda-web|lightsail/.test(setFlags[0] ?? "");
        const base = design(alone ? [] : facts.services);
        const target = aws.applyOverrides?.({
          target: { ...base, components: { ...base.components, storage } },
          setFlags,
        }).target as AwsTarget;
        awsSets.push([
          ...(aws.renderHcl?.({
            appName: "shop",
            environment: "prod",
            target,
            domain: "shop.example.com",
            dnsProvider: "cloudflare",
            githubRepo: "acme/shop",
            containerPort: 3000,
            // An app without a scheduled job has no processes.tf; a function calls a route on Lambda.
            ...(target.compute === "ec2-compose" ? {} : awsJob(target.compute)),
            ...dataTaskInput(aws, target),
            ...release(aws, target),
          }) ?? []),
          ...awsHostFiles(target, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleOnly deploy"),
        ]);
      }
    }
    expect(rendered(awsSets)).toEqual([...AWS_RENDERED_FILES].sort());

    const azure = await loadAzurePlugin(deps, options);
    const azureSets: ManagedCloudRenderedFile[][] = [];
    for (const preset of PRESETS) {
      for (const dnsProvider of ["cloudflare", "none"]) {
        const base = azure.designTarget?.({
          facts,
          requirements: {
            provider: "azure",
            region: "eu-central",
            domain: "shop.example.com",
            dnsProvider,
            budgetMonthly: { amount: 900, currency: "USD" },
          },
          preset,
        }).target;
        for (const compute of AzureComputeKindSchema.options) {
          const target = azure.applyOverrides?.({
            target: base,
            setFlags: [`compute=${compute}`, "compute.customDomain=true"],
          }).target;
          azureSets.push([
            ...(azure.renderHcl?.({
              appName: "shop",
              environment: "prod",
              target,
              domain: "shop.example.com",
              dnsProvider,
              githubRepo: "acme/shop",
              containerPort: 3000,
              // An app without a worker has no processes.tf, so it must go with the last one.
              ...(compute === "container-apps"
                ? { workers: [{ name: "mailer", command: "node m.js", count: 1, single: false }] }
                : {}),
              ...dataTaskInput(azure, target),
              ...release(azure, target),
            }) ?? []),
          ]);
        }
      }
    }
    expect(rendered(azureSets)).toEqual([...AZURE_RENDERED_FILES].sort());

    const gcp = await loadGcpPlugin(deps, options);
    const gcpSets: ManagedCloudRenderedFile[][] = [];
    for (const preset of PRESETS) {
      const designed = gcp.designTarget?.({
        facts,
        requirements: { provider: "gcp", region: "eu-central", domain: "shop.example.com" },
        preset,
      }).target as GcpTarget;
      // The bucket of an app an earlier OpsCrew made one for.
      const storage = {
        service: "gcs",
        why: "kept",
        alternatives: [],
        monthlyCostUsd: 1,
        config: {},
      };
      const base = { ...designed, components: { ...designed.components, storage } };
      for (const compute of GcpComputeKindSchema.options) {
        const target = gcp.applyOverrides?.({
          target: base,
          setFlags: [`compute=${compute}`],
        }).target;
        gcpSets.push([
          ...(gcp.renderHcl?.({
            appName: "shop",
            environment: "prod",
            target,
            domain: "shop.example.com",
            dnsProvider: "cloudflare",
            githubRepo: "acme/shop",
            containerPort: 3000,
            secretNames: ["APP_SECRET"],
            ...(compute === "cloud-run"
              ? { workers: [{ name: "mailer", command: "node m.js", count: 1, single: false }] }
              : {}),
            ...dataTaskInput(gcp, target),
            ...release(gcp, target),
            stateResources: ['google_secret_manager_secret.app["APP_SECRET"]'],
          }) ?? []),
        ]);
      }
    }
    expect(rendered(gcpSets)).toEqual([...GCP_RENDERED_FILES].sort());
  });
});
