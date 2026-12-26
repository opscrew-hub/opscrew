/**
 * The bucket OpsCrew makes for an app's files on AWS, and the app's way into it (feature 109): for
 * each compute the sign-in, the rights and the browser rules, or the refusal.
 */
import { describe, expect, it } from "vitest";
import { RELEASE } from "./__fixtures__/release";
import { awsAppBucket, awsBucketMonthlyUsd } from "./file-access";
import {
  AWS_MANAGED_PROVIDER,
  applyAwsOverrides,
  designAwsTarget,
  renderAwsDeployWorkflow,
  renderAwsHcl,
} from "./index";

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};
const FILES = { browserUploads: false, storageGb: 50, egressGbPerMonth: 250 };

type Bucket = NonNullable<Parameters<typeof designAwsTarget>[0]["appBucket"]>;

function design(sets: string[] = [], bucket: Partial<Bucket> | "none" = {}, preset = "balanced") {
  const { target } = designAwsTarget({
    facts: { appKind: "fullstack", languages: ["python"], services: [], cronJobs: [] },
    requirements,
    preset: preset as "balanced",
    ...(bucket === "none" ? {} : { appBucket: { ...FILES, ...bucket } }),
  });
  return applyAwsOverrides(target, sets).target;
}

type Context = Partial<Parameters<typeof renderAwsHcl>[0]>;
const IMAGE = `123456789012.dkr.ecr.us-east-1.amazonaws.com/opscrew-shop-prod@sha256:${"a".repeat(64)}`;
const WORKERS = [{ name: "queue", command: "celery -A shop worker", count: 1, single: false }];

function files(target: ReturnType<typeof design>, more: Context = {}) {
  const all = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: ".",
    target,
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    containerPort: 3000,
    secretNames: ["S3_BUCKET"],
    ...more,
  });
  const text = (name: string) => all.find(({ path }) => path === `./${name}`)?.content ?? "";
  return {
    compute: text("compute.tf"),
    storage: text("storage.tf"),
    iam: text("iam-oidc.tf"),
    all,
  };
}

/** One resource's block. */
const block = (hcl: string, type: string, name: string) =>
  hcl.split(`resource "${type}" "${name}" {`)[1]?.split("\n}\n")[0] ?? "";

const COMPUTES = {
  "ecs-fargate": { sets: [], role: "ecs_app", type: "ecs-tasks.amazonaws.com" },
  "ecs-ec2": {
    sets: ["compute.service=ecs-ec2"],
    role: "ecs_app",
    type: "ecs-tasks.amazonaws.com",
  },
  "ec2-compose": {
    sets: ["compute.service=ec2-compose"],
    role: "ec2_app",
    type: "ec2.amazonaws.com",
  },
  "lambda-web": {
    sets: ["compute.service=lambda-web"],
    role: "lambda_exec",
    type: "lambda.amazonaws.com",
  },
} as const;

describe("109 an app's bucket on AWS: its sign-in and rights, per compute", () => {
  it.each(Object.entries(COMPUTES))(
    "%s signs in with its own role",
    (_name, { sets, role, type }) => {
      const { compute, storage } = files(design([...sets]), { appImage: IMAGE });
      expect(block(compute, "aws_iam_role", role)).toContain(`Service = "${type}"`);
      const rights = block(storage, "aws_iam_role_policy", "app_files");
      expect(rights).toContain(`role = aws_iam_role.${role}.id`);
      for (const action of ["ListBucket", "GetObject", "PutObject", "DeleteObject"]) {
        expect(rights).toContain(`"s3:${action}"`);
      }
      // Its own bucket only.
      const resources = [...rights.matchAll(/Resource = (.+)/g)].map(([, value]) => value);
      expect(resources).toEqual([
        '"arn:${local.partition}:s3:::${local.files_bucket}"',
        '"arn:${local.partition}:s3:::${local.files_bucket}/*"',
      ]);
      expect(rights).not.toMatch(/"s3:\*"|s3:(?:Delete|Put)Bucket|ObjectVersion/);
    },
  );

  it.each(Object.entries(COMPUTES))("%s gets no key in any file", (_name, { sets }) => {
    const { all } = files(design([...sets]), { appImage: IMAGE });
    const text = all.map(({ content }) => content).join("\n");
    expect(text).not.toMatch(/aws_iam_access_key|aws_iam_user|AWS_SECRET_ACCESS_KEY|access_key/);
  });

  it("gives the role to the web and worker tasks on ECS, and the starting role gets nothing", () => {
    const { compute, storage, iam } = files(design(), { workers: WORKERS });
    expect(compute.match(/task_role_arn {12}= aws_iam_role\.ecs_app\.arn/g)).toHaveLength(2);
    expect(compute).not.toContain('"s3:');
    expect(storage).not.toContain("ecs_task_execution");
    // The deploy may hand over the two roles, and no other.
    expect(iam).toContain(`Action   = ["iam:PassRole"]
        Resource = [
          "arn:\${local.partition}:iam::\${local.account_id}:role/\${local.resource_name}-ecs-exec",
          "arn:\${local.partition}:iam::\${local.account_id}:role/\${local.resource_name}-ecs-app"
        ]`);
  });

  it("puts the role in each task definition the deploy registers", () => {
    const workflow = (target: ReturnType<typeof design>) =>
      renderAwsDeployWorkflow({
        appName: "shop",
        environment: "prod",
        workflowPath: "deploy.yml",
        branch: "main",
        target,
        containerPort: 3000,
        workers: WORKERS,
        release: RELEASE,
      }).content;
    const text = workflow(design());
    expect(text).toContain(
      '--arg task "arn:$PARTITION:iam::$ACCOUNT_ID:role/$SERVICE_NAME-ecs-app"',
    );
    expect(text).toContain(".executionRoleArn = $exec | .taskRoleArn = $task | ");
    // The release command's, which a program of its own registers.
    expect(text).toContain(
      'task["taskRoleArn"] = f"arn:{partition}:iam::{account}:role/{service}-ecs-app"',
    );
    expect(workflow(design([], "none"))).not.toMatch(/taskRoleArn|ecs-app/);
  });

  it("gives a server's containers its profile: two hops, and the same role as its DNS rights", () => {
    const alone = files(design(["compute.service=ec2-compose"])).compute;
    expect(alone).toContain("iam_instance_profile        = aws_iam_instance_profile.ec2_app.name");
    expect(alone).toContain("http_put_response_hop_limit = 2");
    expect(alone).toContain('http_tokens                 = "required"');
    const { compute, storage } = files(
      design([
        "compute.service=ec2-compose",
        "pins.cloudFront=true",
        "pins.keepCloudflareDns=false",
      ]),
      { domain: "shop.example.com" },
    );
    expect(compute).not.toContain("ec2_app");
    expect(compute.match(/iam_instance_profile {8}=/g)).toHaveLength(1);
    expect(block(storage, "aws_iam_role_policy", "app_files")).toContain(
      "role = aws_iam_role.ec2_caddy_dns.id",
    );
    const without = files(design(["compute.service=ec2-compose"], "none")).compute;
    expect(without).not.toMatch(/iam_instance_profile|aws_iam_role/);
    expect(without).toContain("http_put_response_hop_limit = 1");
  });

  it("refuses Lightsail, which gives an app no role, and names the computes that do", () => {
    expect(() => design(["compute.service=lightsail-containers"])).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message: expect.stringMatching(/lightsail-containers.*no sign-in of its own/),
        hint: expect.stringMatching(/ec2-compose.*ecs-fargate/),
      }),
    );
    const target = design([], "none");
    const lightsail = applyAwsOverrides(target, ["compute.service=lightsail-containers"]).target;
    const { storage } = design().components;
    if (storage === undefined) throw new Error("a bucket");
    expect(() => files({ ...lightsail, components: { ...lightsail.components, storage } })).toThrow(
      /lightsail-containers/,
    );
  });

  it("picks a compute that can reach the bucket for a small app, not Lightsail", () => {
    expect(design([], "none", "lean").compute).toBe("lightsail-containers");
    expect(design([], {}, "lean").compute).toBe("ec2-compose");
  });
});

describe("109 the bucket's name, guards and browser rules", () => {
  it("knows a new bucket's name before the apply, one per account, region, app and environment", () => {
    const { storage } = files(design());
    expect(storage).toContain(
      'files_bucket = "opscrew-files-${substr(sha256("${local.account_id}/${var.aws_region}/${local.resource_name}"), 0, 40)}"',
    );
    expect(block(storage, "aws_s3_bucket", "uploads")).toContain("bucket = local.files_bucket");
  });

  it("keeps the name of one that is there already", () => {
    const { storage } = files(design([], { existing: true }));
    expect(block(storage, "aws_s3_bucket", "uploads")).toContain(
      'bucket_prefix = "opscrew-${var.app_name}-${var.environment}-"',
    );
    expect(storage).toContain("files_bucket = aws_s3_bucket.uploads.bucket");
  });

  it("takes only encrypted connections, ends unfinished uploads and keeps old versions", () => {
    const { storage } = files(design());
    const guard = block(storage, "aws_s3_bucket_policy", "uploads");
    expect(guard).toContain('Effect    = "Deny"');
    expect(guard).toContain('"aws:SecureTransport" = "false"');
    expect(block(storage, "aws_s3_bucket_lifecycle_configuration", "uploads")).toContain(
      "days_after_initiation = 7",
    );
    expect(block(storage, "aws_s3_bucket_versioning", "uploads")).toContain('status = "Enabled"');
  });

  const cors = (sets: string[], more: Context = {}) =>
    block(
      files(design(sets, { browserUploads: true }), { appImage: IMAGE, ...more }).storage,
      "aws_s3_bucket_cors_configuration",
      "uploads",
    );
  const origins = (sets: string[], more?: Context) =>
    /allowed_origins = \[(.*)\]/.exec(cors(sets, more))?.[1];

  it("lets browsers upload from the app's own addresses only, and only when the app signs uploads", () => {
    expect(files(design()).storage).not.toContain("cors");
    const domain = "shop.example.com";
    expect(origins([], { domain })).toBe('"https://shop.example.com"');
    expect(origins([], { domain, wwwAlias: true })).toBe(
      '"https://shop.example.com", "https://www.shop.example.com"',
    );
    expect(cors([], { domain })).toMatch(/allowed_methods = \["GET", "PUT", "POST", "HEAD"\]/);
    expect(cors([], { domain })).toContain('expose_headers  = ["ETag"]');
  });

  it("uses the address the cloud gives an app without a domain", () => {
    expect(origins([])).toBe('"http://${aws_lb.app.dns_name}"');
    expect(origins(["compute.service=ec2-compose"])).toContain("${aws_eip.app.public_dns}");
    expect(origins(["compute.service=lambda-web"])).toBe(
      'trimsuffix(aws_lambda_function_url.app.function_url, "/")',
    );
    // A function that is not there yet has no address: the provision that makes it adds the rule.
    expect(cors(["compute.service=lambda-web"], { appImage: undefined })).toBe("");
  });
});

describe("109 what the bucket costs", () => {
  it("counts the files, the requests and the traffic out", () => {
    // 50 GB × $0.023, 50,000 uploads × $0.005/1,000, 250,000 reads × $0.0004/1,000, 150 GB × $0.09.
    expect(awsBucketMonthlyUsd(FILES, "us-east-1")).toBeCloseTo(1.15 + 0.25 + 0.1 + 13.5, 2);
    const storage = design().components.storage;
    expect(storage?.monthlyCostUsd).toBeCloseTo(15, 2);
    expect(storage?.why).toMatch(/50 GB.*250 GB/);
  });

  it("counts the region's own price for traffic", () => {
    const traffic = (region: string) =>
      awsBucketMonthlyUsd({ storageGb: 0, egressGbPerMonth: 1100 }, region) -
      awsBucketMonthlyUsd({ storageGb: 0, egressGbPerMonth: 100 }, region);
    expect(traffic("eu-central-1")).toBeCloseTo(90, 0);
    expect(traffic("ap-southeast-1")).toBeCloseTo(120, 0);
  });

  it("is only what it holds once the app no longer uses it", () => {
    const storage = design([], { connected: false }).components.storage;
    expect(storage?.config).toMatchObject({ appAccess: false, ownName: true });
    expect(storage?.monthlyCostUsd).toBeCloseTo(1.15 + 0.25, 2);
    expect(storage?.why).toMatch(/no longer uses.*50 GB/);
    expect(
      design(["storage.storageGb=500"], { connected: false }).components.storage,
    ).toMatchObject({ why: expect.stringMatching(/no longer uses.*500 GB/) });
  });

  it("is priced again for another size, traffic or region", () => {
    const price = (...sets: string[]) => design(sets).components.storage?.monthlyCostUsd ?? 0;
    expect(price("storage.storageGb=500")).toBeCloseTo(
      awsBucketMonthlyUsd({ ...FILES, storageGb: 500 }, "us-east-1"),
      2,
    );
    expect(price("storage.egressGbPerMonth=50")).toBeCloseTo(1.15 + 0.25 + 0.02, 2);
    expect(price("region=eu-central-1")).toBeCloseTo(awsBucketMonthlyUsd(FILES, "eu-central-1"), 2);
  });

  it.each([
    ["storage.ownName=false", /storage\.storageGb/],
    ["storage.appAccess=false", /storage\.storageGb/],
    ["storage.service=s3-cloudfront-oac", /storage\.storageGb/],
    ["storage.storageGb=-1", /storage\.storageGb/],
    ["storage.egressGbPerMonth=lots", /storage\.egressGbPerMonth/],
  ])("refuses --set %s", (flag, text) => {
    expect(() => design([flag])).toThrow(text);
  });
});

describe("109 apps without the bucket render as before", () => {
  const OLD = {
    service: "s3-cloudfront-oac",
    why: "fixture",
    monthlyCostUsd: 0.5,
    config: {},
    alternatives: [],
  };

  it("leaves one that OpsCrew 0.2.17 planned as it was, on every compute", () => {
    for (const name of ["ecs-fargate", "ecs-ec2", "ec2-compose", "lightsail-containers"]) {
      const target = design([`compute.service=${name}`], "none");
      const old = { ...target, components: { ...target.components, storage: OLD } };
      expect(awsAppBucket(old)).toBeUndefined();
      const { all, storage } = files(old);
      const text = all.map(({ content }) => content).join("\n");
      expect(text).not.toMatch(
        /files_bucket|app_files|s3_bucket_policy|cors|ecs_app|ec2_app|task_role/,
      );
      expect(storage).toContain("bucket_prefix = ");
    }
  });

  it("plans no bucket for an app that only has an S3 library, unless it is asked for", () => {
    const { target, warnings } = designAwsTarget({
      facts: {
        appKind: "api",
        languages: ["python"],
        services: [{ kind: "s3", evidence: ["boto3"] }],
        cronJobs: [],
      },
      requirements,
    });
    expect(target.components.storage).toBeUndefined();
    expect(warnings.join("\n")).not.toMatch(/bucket/);
  });

  it("takes the bucket through the plugin's own contract", () => {
    const designed = AWS_MANAGED_PROVIDER.designTarget?.({
      facts: { appKind: "api", languages: ["python"], services: [], cronJobs: [] },
      requirements,
      appBucket: { ...FILES, browserUploads: true },
    });
    expect(awsAppBucket(designed?.target as ReturnType<typeof design>)).toEqual({
      browserUploads: true,
      ownName: true,
    });
    expect(designed?.costLines.map(({ component }) => component)).toContain("storage");
  });
});
