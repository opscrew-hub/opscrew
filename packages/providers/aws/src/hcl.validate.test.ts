/**
 * Real OpenTofu schema validation of every AWS compute's HCL against `hashicorp/aws ~> 6.0` (#87).
 *
 * Skipped during offline unit test runs unless `OPSCREW_IT=1` is set (downloads the AWS provider
 * once into `TF_PLUGIN_CACHE_DIR`, or `<OPSCREW_TEST_TMP>/tofu-plugin-cache`). One `tofu init`,
 * then `tofu validate` on each variant's files in the same folder.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ManagedCloudJob } from "@opscrew/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATA_TASK } from "./__fixtures__/data-task";
import { RELEASE } from "./__fixtures__/release";
import { applyAwsOverrides, designAwsTarget, renderAwsHcl } from "./index";

const execFileAsync = promisify(execFile);
const IT_ENABLED = process.env.OPSCREW_IT === "1";
const TOFU_BIN = process.env.OPSCREW_TOFU_BIN || "tofu";

const BUCKET = {
  service: "s3-cloudfront-oac",
  why: "fixture",
  monthlyCostUsd: 0.5,
  config: {},
  alternatives: [],
};

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

/** Two jobs of the compute's kind; an HCL keyword as a map key must be quoted. */
const jobsFor = (sets: readonly string[]): ManagedCloudJob[] => {
  const called = sets.some((set) => /=(lambda|lightsail)-/.test(set));
  return ["for", "tick"].map((name) => ({
    name,
    schedule: "0 3 * * ? *",
    memoryMb: 512,
    timeoutSeconds: 3600,
    callsApp: called || name === "tick",
    ...(called ? { start: [], route: `/api/${name}` } : { start: ["node", `${name}.js`] }),
  }));
};

const VARIANTS: ReadonlyArray<{
  name: string;
  preset: "lean" | "balanced" | "production-ha";
  sets: string[];
  appKind?: "fullstack" | "worker";
  workers?: boolean;
  /** Scheduled jobs: on ECS each a command, elsewhere a route that OpsCrew's function calls. */
  jobs?: true;
  /** The app's image in its ECR repository (lambda-web plans its function only with it). */
  appImage?: true;
  /** Also serve www.<domain> (the plan's dns.www). */
  www?: true;
  /** The bucket has a lifecycle rule of the user's, and the state holds OpsCrew's. */
  ownFileRules?: true;
  /** With a bucket the app signs in to (feature 109), instead of 0.2.17's; `existing`: that one. */
  files?: "new" | "existing";
  /** With Amazon SES email (feature 114 Wave 2). */
  email?: true;
  /** Read an existing SES domain identity instead of managing it (shared-domain mode). */
  existingEmailIdentity?: true;
  /** MongoDB app instead of PostgreSQL + Redis (feature 114 Wave 4). */
  mongodb?: true;
}> = [
  { name: "ecs-fargate with files", preset: "balanced", sets: [], files: "new", workers: true },
  {
    name: "ecs-fargate with files, the bucket of 0.2.17",
    preset: "balanced",
    sets: [],
    files: "existing",
  },
  {
    name: "ecs-ec2 with files",
    preset: "balanced",
    sets: ["compute.service=ecs-ec2"],
    files: "new",
  },
  {
    name: "ecs-fargate with files and jobs",
    preset: "balanced",
    sets: [],
    files: "new",
    jobs: true,
  },
  {
    name: "ec2-compose with files",
    preset: "lean",
    sets: ["compute.service=ec2-compose"],
    files: "new",
  },
  {
    name: "ec2-compose with files behind CloudFront, Route 53",
    preset: "lean",
    sets: ["compute.service=ec2-compose", "pins.keepCloudflareDns=false", "pins.cloudFront=true"],
    files: "new",
  },
  {
    name: "lambda-web with files",
    preset: "lean",
    sets: ["compute.service=lambda-web"],
    files: "new",
    appImage: true,
  },
  {
    name: "ecs-fargate, a bucket with a rule of the user's",
    preset: "balanced",
    sets: [],
    ownFileRules: true,
  },
  {
    name: "lambda-web, before its first image",
    preset: "lean",
    sets: ["compute.service=lambda-web"],
  },
  {
    name: "lambda-web",
    preset: "lean",
    sets: ["compute.service=lambda-web"],
    appImage: true,
  },
  { name: "lightsail-containers", preset: "lean", sets: ["compute.service=lightsail-containers"] },
  { name: "ec2-compose", preset: "lean", sets: ["compute.service=ec2-compose"] },
  { name: "ecs-fargate, no NAT", preset: "lean", sets: ["compute.service=ecs-fargate"] },
  { name: "ecs-fargate production-ha", preset: "production-ha", sets: [] },
  {
    name: "ecs-fargate, a database that also takes connections without TLS",
    preset: "balanced",
    sets: ["database.requireTls=false"],
  },
  { name: "ecs-fargate worker", preset: "balanced", sets: [], appKind: "worker" },
  { name: "ecs-ec2", preset: "balanced", sets: ["compute.service=ecs-ec2"] },
  {
    name: "ecs-ec2 x86_64, HTTPS",
    preset: "balanced",
    sets: ["compute.service=ecs-ec2", "compute.instanceType=t3.medium", "edge.httpsListener=true"],
  },
  { name: "ecs-ec2 production-ha", preset: "production-ha", sets: ["compute.service=ecs-ec2"] },
  {
    name: "ecs-fargate behind CloudFront, before its certificates",
    preset: "balanced",
    sets: ["pins.cloudFront=true"],
  },
  {
    name: "ecs-fargate behind CloudFront's VPC origin",
    preset: "balanced",
    sets: [
      "pins.cloudFront=true",
      "edge.httpsListener=true",
      "edge.validatedNames=shop.example.com",
    ],
  },
  {
    name: "ecs-fargate behind CloudFront, Route 53, before its certificates",
    preset: "balanced",
    sets: ["pins.keepCloudflareDns=false", "pins.cloudFront=true"],
  },
  {
    name: "ecs-fargate behind CloudFront in a pinned VPC",
    preset: "balanced",
    sets: [
      "pins.existingVpcId=vpc-0123456789abcdef0",
      "pins.cloudFront=true",
      "edge.httpsListener=true",
      "edge.validatedNames=shop.example.com",
    ],
  },
  {
    name: "ecs-fargate behind CloudFront with www, Route 53",
    preset: "balanced",
    sets: [
      "pins.keepCloudflareDns=false",
      "pins.cloudFront=true",
      "edge.httpsListener=true",
      "edge.validatedNames=shop.example.com www.shop.example.com",
    ],
    www: true,
  },
  {
    name: "ecs-fargate behind CloudFront, www turned on, Route 53",
    preset: "balanced",
    sets: [
      "pins.keepCloudflareDns=false",
      "pins.cloudFront=true",
      "edge.httpsListener=true",
      "edge.validatedNames=shop.example.com",
    ],
    www: true,
  },
  {
    name: "ecs-ec2 behind CloudFront, Route 53",
    preset: "balanced",
    sets: [
      "compute.service=ecs-ec2",
      "pins.keepCloudflareDns=false",
      "pins.cloudFront=true",
      "edge.httpsListener=true",
      "edge.validatedNames=shop.example.com",
    ],
  },
  {
    name: "ecs-ec2 worker",
    preset: "balanced",
    sets: ["compute.service=ecs-ec2"],
    appKind: "worker",
  },
  { name: "ecs-fargate with workers", preset: "balanced", sets: [], workers: true },
  { name: "ecs-fargate with jobs", preset: "balanced", sets: [], jobs: true },
  {
    name: "ecs-ec2 with workers and jobs, HTTPS",
    preset: "balanced",
    sets: ["compute.service=ecs-ec2", "compute.instanceType=t4g.xlarge", "edge.httpsListener=true"],
    workers: true,
    jobs: true,
  },
  {
    name: "existing VPC, ecs-fargate behind CloudFront with jobs",
    preset: "balanced",
    sets: [
      "pins.existingVpcId=vpc-0123456789abcdef0",
      "pins.cloudFront=true",
      "edge.httpsListener=true",
      "edge.validatedNames=shop.example.com",
    ],
    jobs: true,
  },
  {
    name: "lambda-web with a job",
    preset: "lean",
    sets: ["compute.service=lambda-web"],
    appImage: true,
    jobs: true,
  },
  {
    name: "lightsail-containers with a job",
    preset: "lean",
    sets: ["compute.service=lightsail-containers"],
    jobs: true,
  },
  {
    name: "ecs-ec2 with workers, HTTPS",
    preset: "balanced",
    sets: [
      "compute.service=ecs-ec2",
      "compute.desiredCount=2",
      "compute.instanceType=t4g.large",
      "edge.httpsListener=true",
    ],
    workers: true,
  },
  {
    name: "existing VPC, ecs-ec2 worker, no NAT",
    preset: "balanced",
    sets: [
      "compute.service=ecs-ec2",
      "compute.desiredCount=2",
      "compute.instanceType=t4g.large",
      "pins.existingVpcId=vpc-0123456789abcdef0",
      "pins.noNat=true",
    ],
    appKind: "worker",
    workers: true,
  },
  {
    name: "existing VPC, ecs-fargate worker, no NAT",
    preset: "balanced",
    sets: ["pins.existingVpcId=vpc-0123456789abcdef0", "pins.noNat=true"],
    appKind: "worker",
    workers: true,
  },
  {
    name: "ecs-ec2 with workers, one instance",
    preset: "balanced",
    sets: ["compute.service=ecs-ec2", "compute.desiredCount=1", "compute.instanceType=t4g.xlarge"],
    workers: true,
  },
  {
    name: "existing VPC, ecs-fargate",
    preset: "balanced",
    sets: ["pins.existingVpcId=vpc-0123456789abcdef0", "pins.noNat=true"],
  },
  {
    name: "existing VPC, ecs-ec2",
    preset: "balanced",
    sets: ["compute.service=ecs-ec2", "pins.existingVpcId=vpc-0123456789abcdef0"],
  },
  {
    name: "ecs-fargate with Application Auto Scaling (CPU + ALB requests)",
    preset: "balanced",
    sets: [
      "compute.minCopies=1",
      "compute.maxCopies=4",
      "compute.cpuTargetPercent=70",
      "compute.requestsPerTarget=500",
      "pins.budgetCapUsd=200",
    ],
  },
  {
    name: "ecs-ec2 with Application Auto Scaling (CPU + scale-in enabled)",
    preset: "balanced",
    sets: [
      "compute.service=ecs-ec2",
      "compute.minCopies=1",
      "compute.maxCopies=3",
      "compute.cpuTargetPercent=75",
      "compute.allowScaleInRemoval=true",
      "pins.budgetCapUsd=250",
    ],
  },
  {
    name: "ecs-fargate production-ha with dedicated private EC2+EBS PostgreSQL (114 Wave 1)",
    preset: "production-ha",
    sets: ["database.service=ec2-ebs-postgres"],
  },
  {
    name: "ecs-fargate production-ha with dedicated private EC2+EBS MySQL (114 Wave 1)",
    preset: "production-ha",
    sets: ["database.service=ec2-ebs-mysql", "database.instanceType=t4g.small"],
  },
  {
    name: "ecs-fargate production-ha with dedicated private EC2+EBS MariaDB (114 Wave 1)",
    preset: "production-ha",
    sets: ["database.service=ec2-ebs-mariadb"],
  },
  {
    name: "ecs-ec2 production-ha with dedicated private EC2+EBS PostgreSQL (114 Wave 1)",
    preset: "production-ha",
    sets: ["compute.service=ecs-ec2", "database.service=ec2-ebs-postgres"],
  },
  {
    name: "ecs-fargate with Amazon SES ses-smtp, Cloudflare DNS (114 Wave 2)",
    preset: "balanced",
    sets: [],
    email: true,
  },
  {
    name: "ecs-fargate with Amazon SES ses-smtp, Route 53 DNS (114 Wave 2)",
    preset: "balanced",
    sets: ["pins.keepCloudflareDns=false"],
    email: true,
  },
  {
    name: "ecs-fargate with Amazon SES ses-api, Cloudflare DNS (114 Wave 2)",
    preset: "balanced",
    sets: ["email.service=ses-api"],
    email: true,
  },
  {
    name: "ec2-compose with Amazon SES ses-api, Route 53 DNS (114 Wave 2)",
    preset: "lean",
    sets: ["compute.service=ec2-compose", "pins.keepCloudflareDns=false", "email.service=ses-api"],
    email: true,
  },
  {
    name: "lambda-web with Amazon SES ses-api (114 Wave 2)",
    preset: "lean",
    sets: ["compute.service=lambda-web", "email.service=ses-api"],
    appImage: true,
    email: true,
  },
  {
    name: "lightsail-containers with Amazon SES ses-smtp (114 Wave 2)",
    preset: "lean",
    sets: ["compute.service=lightsail-containers"],
    email: true,
  },
  {
    name: "ecs-fargate with Amazon SES ses-smtp reading existing shared identity (114 Wave 2)",
    preset: "balanced",
    sets: [],
    email: true,
    existingEmailIdentity: true,
  },
  {
    name: "ecs-fargate balanced with Aurora Serverless v2 PostgreSQL 0 ACU Standard (114 Wave 3)",
    preset: "balanced",
    sets: ["database.service=aurora-postgres-serverless-v2"],
  },
  {
    name: "ecs-fargate production-ha with Aurora Serverless v2 PostgreSQL I/O-Optimized Multi-AZ (114 Wave 3)",
    preset: "production-ha",
    sets: [
      "database.service=aurora-postgres-serverless-v2",
      "database.storageType=aurora-iopt1",
      "database.minAcu=0.5",
      "database.maxAcu=8",
    ],
  },
  {
    name: "ecs-fargate balanced with Aurora Serverless v2 MySQL 0 ACU Standard (114 Wave 3)",
    preset: "balanced",
    sets: [
      "database.service=aurora-mysql-serverless-v2",
      "database.minAcu=0",
      "database.secondsUntilAutoPause=600",
    ],
  },
  {
    name: "ec2-compose lean with Aurora Serverless v2 PostgreSQL (114 Wave 3)",
    preset: "lean",
    sets: ["compute.service=ec2-compose", "database.service=aurora-postgres-serverless-v2"],
  },
  {
    name: "ecs-fargate production-ha with dedicated private EC2+EBS MongoDB 8.0 (114 Wave 4)",
    preset: "production-ha",
    sets: [],
    mongodb: true,
  },
  {
    name: "ecs-ec2 production-ha with dedicated private EC2+EBS MongoDB 8.0 (114 Wave 4)",
    preset: "production-ha",
    sets: ["compute.service=ecs-ec2"],
    mongodb: true,
  },
];

describe.skipIf(!IT_ENABLED)("034 AWS HCL passes tofu validate on every compute (#87)", () => {
  let dir = "";

  beforeAll(async () => {
    const base = process.env.OPSCREW_TEST_TMP || os.tmpdir();
    dir = await mkdtemp(path.join(base, "opscrew-aws-validate-"));
    const pluginCacheDir = process.env.TF_PLUGIN_CACHE_DIR ?? path.join(base, "tofu-plugin-cache");
    await mkdir(pluginCacheDir, { recursive: true });
    process.env.TF_PLUGIN_CACHE_DIR = pluginCacheDir;
    await writeFile(
      path.join(dir, "versions.tf"),
      'terraform {\n  required_providers {\n    aws = {\n      source  = "hashicorp/aws"\n      version = "~> 6.0"\n    }\n    archive = {\n      source  = "hashicorp/archive"\n      version = "~> 2.8"\n    }\n  }\n}\n',
    );
    await execFileAsync(TOFU_BIN, ["init", "-backend=false", "-input=false", "-no-color"], {
      cwd: dir,
      timeout: 480_000,
    });
  }, 600_000);

  afterAll(async () => {
    if (dir !== "") await rm(dir, { recursive: true, force: true });
  });

  for (const variant of VARIANTS) {
    it(variant.name, async () => {
      for (const name of await readdir(dir)) {
        if (name.endsWith(".tf") || ["cloud-init.yaml", "cron.py", "data-task.sh"].includes(name))
          await rm(path.join(dir, name));
      }
      const { target } = designAwsTarget({
        facts: {
          appKind: variant.appKind ?? "fullstack",
          languages: ["python"],
          // Lambda and Lightsail can't reach a database or cache in the app's network.
          services: [
            ...(variant.sets.some((set) => /=(lambda|lightsail)-/.test(set))
              ? []
              : variant.mongodb === true
                ? [{ kind: "mongodb" as const, evidence: ["mongodb"] }]
                : [
                    { kind: "postgres" as const, evidence: ["pg"] },
                    { kind: "redis" as const, evidence: ["ioredis"] },
                  ]),
            ...(variant.email === true
              ? [{ kind: "email" as const, evidence: ["nodemailer"] }]
              : []),
          ],
          cronJobs: [],
        },
        requirements:
          variant.email === true ? { ...requirements, domain: "shop.example.com" } : requirements,
        preset: variant.preset,
        ...(variant.files === undefined
          ? {}
          : {
              appBucket: {
                browserUploads: true,
                storageGb: 10,
                egressGbPerMonth: 50,
                ...(variant.files === "existing" ? { existing: true as const } : {}),
              },
            }),
      });
      const files = renderAwsHcl({
        appName: "shop",
        environment: "prod",
        infraDir: ".",
        // With the bucket of an app that OpsCrew 0.2.17 or before designed.
        target: applyAwsOverrides(
          { ...target, components: { storage: BUCKET, ...target.components } },
          variant.sets,
        ).target,
        // Without a domain, browsers upload from the address the cloud gives the app.
        ...(variant.files === undefined || variant.sets.length > 1
          ? { domain: "shop.example.com" }
          : {}),
        ...(variant.www === true ? { wwwAlias: true } : {}),
        github: { owner: "acme", repo: "shop", environmentName: "prod" },
        containerPort: 3000,
        secretNames:
          variant.mongodb === true
            ? ["API_KEY", "MONGODB_URI"]
            : variant.sets.some((set) => set.includes("ec2-ebs-") || set.includes("aurora-"))
              ? ["API_KEY", "DATABASE_URL"]
              : ["API_KEY"],
        dataTask: DATA_TASK,
        // Those two can't run one.
        ...(variant.sets.some((set) => /=(lambda|lightsail)-/.test(set))
          ? {}
          : { release: RELEASE }),
        // ec2-compose's SSH rule, with both address families (the plan's default).
        sshAllowedCidrs: ["0.0.0.0/0", "::/0"],
        ...(variant.files === "existing" ? { keptBucket: "opscrew-files-0a1b" } : {}),
        ...(variant.existingEmailIdentity === true ? { existingEmailIdentity: true } : {}),
        ...(variant.ownFileRules === true
          ? {
              fileRules: { yours: true },
              stateResources: [
                "aws_s3_bucket_lifecycle_configuration.uploads",
                "terraform_data.files_since",
              ],
            }
          : {}),
        ...(variant.appImage === true
          ? {
              appImage: `123456789012.dkr.ecr.us-east-1.amazonaws.com/opscrew-shop-prod@sha256:${"a".repeat(64)}`,
            }
          : {}),
        ...(variant.jobs === true ? { jobs: jobsFor(variant.sets) } : {}),
        ...(variant.workers === true
          ? {
              workers: [
                {
                  name: "queue",
                  command: "celery -A shop worker",
                  count: 2,
                  single: false,
                  memoryMb: 768,
                  stopGraceSeconds: 300,
                },
                { name: "beat", command: "celery -A shop beat", count: 1, single: true },
                // An HCL keyword as a map key must be quoted, or the file doesn't parse.
                { name: "for", command: "node for.js", count: 1, single: false },
              ],
            }
          : {}),
      });
      for (const file of files) await writeFile(path.join(dir, file.path), file.content, "utf8");
      // ec2-compose reads OpsCrew's first-boot file, which provision writes beside the HCL.
      await writeFile(path.join(dir, "cloud-init.yaml"), "#cloud-config\n", "utf8");
      const result = await execFileAsync(TOFU_BIN, ["validate", "-json", "-no-color"], {
        cwd: dir,
      }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
      const report = JSON.parse(result.stdout) as {
        valid: boolean;
        diagnostics: Array<{ severity: string; summary: string; detail?: string }>;
      };
      expect(report.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(report.valid).toBe(true);
    }, 120_000);
  }
});

const ATLAS_VARIANTS: ReadonlyArray<{
  name: string;
  preset: "balanced" | "production-ha";
  sets: string[];
}> = [
  {
    name: "ecs-fargate balanced with mongodb-atlas-aws VPC Peering + SCRAM (114 Wave 4)",
    preset: "balanced",
    sets: [],
  },
  {
    name: "ecs-fargate production-ha with mongodb-atlas-aws PrivateLink + MONGODB-AWS IAM auth (114 Wave 4)",
    preset: "production-ha",
    sets: ["database.privateLink=true", "database.iamAuth=true"],
  },
  {
    name: "ecs-fargate balanced with mongodb-atlas-aws VPC Peering in an existing VPC of several blocks (114 Wave 4)",
    preset: "balanced",
    sets: ["pins.existingVpcId=vpc-0123456789abcdef0"],
  },
];

describe.skipIf(!IT_ENABLED)(
  "114 Wave 4 MongoDB Atlas HCL passes validate against hashicorp/aws ~> 6.0 and mongodb/mongodbatlas ~> 2.0",
  () => {
    let dir = "";

    beforeAll(async () => {
      const base = process.env.OPSCREW_TEST_TMP || os.tmpdir();
      dir = await mkdtemp(path.join(base, "opscrew-aws-atlas-validate-"));
      const pluginCacheDir =
        process.env.TF_PLUGIN_CACHE_DIR ?? path.join(base, "tofu-plugin-cache");
      await mkdir(pluginCacheDir, { recursive: true });
      process.env.TF_PLUGIN_CACHE_DIR = pluginCacheDir;
      await writeFile(
        path.join(dir, "versions.tf"),
        'terraform {\n  required_providers {\n    aws = {\n      source  = "hashicorp/aws"\n      version = "~> 6.0"\n    }\n    mongodbatlas = {\n      source  = "mongodb/mongodbatlas"\n      version = "~> 2.0"\n    }\n  }\n}\n',
      );
      await execFileAsync(TOFU_BIN, ["init", "-backend=false", "-input=false", "-no-color"], {
        cwd: dir,
        timeout: 480_000,
      });
    }, 600_000);

    afterAll(async () => {
      if (dir !== "") await rm(dir, { recursive: true, force: true });
    });

    for (const variant of ATLAS_VARIANTS) {
      it(variant.name, async () => {
        for (const name of await readdir(dir)) {
          if (name.endsWith(".tf") || ["cloud-init.yaml", "cron.py", "data-task.sh"].includes(name))
            await rm(path.join(dir, name));
        }
        const { target } = designAwsTarget({
          facts: {
            appKind: "fullstack",
            languages: ["typescript"],
            services: [{ kind: "mongodb", evidence: ["mongodb"] }],
            cronJobs: [],
          },
          requirements,
          preset: variant.preset,
          databaseService: "mongodb-atlas-aws",
        });
        const files = renderAwsHcl({
          appName: "shop",
          environment: "prod",
          infraDir: ".",
          target: applyAwsOverrides(target, variant.sets).target,
          domain: "shop.example.com",
          github: { owner: "acme", repo: "shop", environmentName: "prod" },
          containerPort: 3000,
          secretNames: ["API_KEY", "MONGODB_URI"],
          dataTask: DATA_TASK,
          release: RELEASE,
          sshAllowedCidrs: ["0.0.0.0/0", "::/0"],
        });
        for (const file of files) await writeFile(path.join(dir, file.path), file.content, "utf8");
        const result = await execFileAsync(TOFU_BIN, ["validate", "-json", "-no-color"], {
          cwd: dir,
        }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
        const report = JSON.parse(result.stdout) as {
          valid: boolean;
          diagnostics: Array<{ severity: string; summary: string; detail?: string }>;
        };
        expect(report.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
        expect(report.valid).toBe(true);
      }, 120_000);
    }
  },
);
