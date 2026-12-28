/**
 * A bucket for an app's files on AWS, from the design to the values the app gets (feature 109). The
 * infrastructure files of each compute are in `packages/providers/aws/src/file-access.test.ts`.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitCryptBlob, sopsDotenv, sopsValue } from "@opscrew/core/testing";
import {
  type DeployPlan,
  type ProjectFacts,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { appKeepsOwnStorage } from "../design/cloud-storage";
import type { ScriptedApprovalHandler } from "../testing/deps";
import {
  type ManagedCloudProjectOptions,
  managedCloudProject,
  provisionWithValues,
  writeManagedState,
} from "../testing/managed-cloud";
import { runAwsDesign, runAwsDrift } from "./index";

const variable = (name: string, secretLikely = false) => ({
  name,
  files: ["src/files.ts"],
  clientExposed: false,
  secretLikely,
});

/** An app that keeps files in S3, and nothing else. */
const FILES: Partial<ProjectFacts> = {
  services: [{ kind: "s3", evidence: ["dependency:@aws-sdk/client-s3"] }],
  objectStorage: {
    client: "@aws-sdk/client-s3",
    presignedUploads: false,
    variables: ["S3_BUCKET", "S3_ENDPOINT"],
  },
  envVars: [
    variable("APP_NAME"),
    variable("AWS_ACCESS_KEY_ID", true),
    variable("AWS_REGION"),
    variable("AWS_SECRET_ACCESS_KEY", true),
    variable("S3_BUCKET"),
    variable("S3_ENDPOINT"),
  ],
};

const project = (options: ManagedCloudProjectOptions = {}) =>
  managedCloudProject("aws", {
    deployed: false,
    ...options,
    facts: { ...FILES, ...options.facts },
  });
type Project = Awaited<ReturnType<typeof project>>;

async function answer(deps: Project["deps"], keep: Requirements["keepExternalServices"]) {
  const { requirements } = deps.paths.files;
  const before = await readArtifact("requirements", requirements);
  await writeArtifact("requirements", requirements, { ...before, keepExternalServices: keep });
}

const design = (deps: Project["deps"], setFlags: string[] = [], optionId = "aws-balanced") =>
  runAwsDesign(deps, { optionId, setFlags, allowWorkspaceFallback: true });

const bucketOf = (plan: DeployPlan) =>
  plan.target.provider === "aws" ? plan.target.components.storage : undefined;
const env = (plan: DeployPlan) => Object.fromEntries(plan.app.env.map((one) => [one.name, one]));

const OLD = {
  service: "s3-cloudfront-oac",
  why: "fixture",
  monthlyCostUsd: 0.5,
  config: {},
  alternatives: [],
};
const withOldBucket = (plan: DeployPlan): DeployPlan => {
  if (plan.target.provider !== "aws") throw new Error("a plan for AWS");
  const { target } = plan;
  return {
    ...plan,
    app: { ...plan.app, env: plan.app.env.filter(({ name }) => name !== "S3_ENDPOINT") },
    target: { ...target, components: { ...target.components, storage: OLD } },
  };
};
const bucketState = (bucket: string) => ({
  resources: [
    {
      mode: "managed",
      type: "aws_s3_bucket",
      name: "uploads",
      provider: 'provider["registry.opentofu.org/hashicorp/aws"]',
      instances: [{ schema_version: 0, attributes: { bucket, id: bucket } }],
    },
  ],
});

describe("109 opscrew design offers an app that keeps files a bucket on AWS", () => {
  it("plans one, priced for the app's users, with the settings its code reads and no key", async () => {
    const { plan, deps } = await project();
    expect(bucketOf(plan)).toMatchObject({
      service: "s3",
      config: { appAccess: true, browserUploads: false, storageGb: 50, egressGbPerMonth: 250 },
    });
    expect(plan.cost.breakdown.find(({ item }) => item === "storage: s3")?.monthly.amount).toBe(
      bucketOf(plan)?.monthlyCostUsd,
    );
    const derived = { secret: false, source: "derived" };
    expect(env(plan)).toMatchObject({
      AWS_DEFAULT_REGION: derived,
      AWS_REGION: derived,
      S3_BUCKET: derived,
      APP_NAME: { source: "user" },
    });
    expect(Object.keys(env(plan))).toEqual(
      expect.not.arrayContaining(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "S3_ENDPOINT"]),
    );
    const { warnings } = await design(deps);
    expect(warnings.join("\n")).toMatch(
      /gives the app no AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY (?:and|or) S3_ENDPOINT/,
    );
  });

  it("asks nothing for an app without files, whose plan has no bucket", async () => {
    const { plan } = await project({
      facts: { services: [], objectStorage: undefined, envVars: [variable("APP_NAME")] },
    });
    expect(bucketOf(plan)).toBeUndefined();
    expect(Object.keys(env(plan))).toEqual(["APP_NAME"]);
  });

  it.each([
    ["a bucket", "S3_BUCKET=acme-uploads\n"],
    ["an endpoint elsewhere", "S3_ENDPOINT=https://abc.r2.cloudflarestorage.com\n"],
  ])("leaves the app at its own storage when .env names %s, and says so", async (_what, text) => {
    const { deps } = await project();
    await writeFile(join(deps.paths.root, ".env"), text);
    // As the first design: nothing planned before.
    await rm(deps.paths.files.plan);
    const { plan, warnings } = await design(deps);
    expect(bucketOf(plan)).toBeUndefined();
    expect(env(plan).S3_BUCKET?.source).toBe("user");
    expect(env(plan)).toHaveProperty("AWS_ACCESS_KEY_ID");
    const said = warnings.join("\n");
    expect(said).toMatch(/keeps its files where it stores them now \(S3_\w+ in \.env\)/);
    expect(said).toContain("keepExternalServices.s3: false");
    expect(said).not.toMatch(/acme-uploads|cloudflarestorage/);
  });

  it.each([
    [
      "S3_BUCKET in .env, which is encrypted with SOPS",
      sopsDotenv({ S3_BUCKET: sopsValue("bucket") }),
    ],
    [".env, which is encrypted with git-crypt", gitCryptBlob()],
  ])("leaves the app at the storage it may have: %s (116)", async (where, content) => {
    const { deps } = await project();
    await writeFile(join(deps.paths.root, ".env"), content);
    // As the first design: nothing planned before.
    await rm(deps.paths.files.plan);
    const { plan, warnings } = await design(deps);
    expect(bucketOf(plan)).toBeUndefined();
    const said = warnings.join("\n");
    expect(said).toContain(`keeps its files where it stores them now (${where})`);
    expect(said).not.toContain("ENC[");
  });

  it("counts no storage on the developer's own computer as the app's", async () => {
    const { deps } = await project();
    // As the first design: nothing planned before.
    await rm(deps.paths.files.plan);
    await writeFile(
      join(deps.paths.root, ".env"),
      "S3_ENDPOINT=http://localhost:9000\nS3_BUCKET=uploads\n",
    );
    expect(bucketOf((await design(deps)).plan)).toBeDefined();
  });

  it("goes by the user's answer, either way", async () => {
    const { deps } = await project();
    await rm(deps.paths.files.plan);
    await answer(deps, { s3: true });
    const own = (await design(deps)).plan;
    expect(bucketOf(own)).toBeUndefined();
    expect(env(own)).toMatchObject({ S3_BUCKET: { source: "user" }, S3_ENDPOINT: {} });
    expect(env(own)).not.toHaveProperty("AWS_DEFAULT_REGION");
    await answer(deps, { s3: false });
    await writeFile(join(deps.paths.root, ".env"), "S3_BUCKET=acme-uploads\n");
    const { plan, warnings } = await design(deps);
    expect(bucketOf(plan)).toBeDefined();
    expect(warnings.join("\n")).toMatch(/doesn't move the files/);
  });

  it("names the variable it uses when the code reads no bucket's name", async () => {
    const { deps, plan } = await project({
      facts: {
        objectStorage: { client: "boto3", presignedUploads: false, variables: [] },
        envVars: [variable("APP_NAME")],
      },
    });
    expect(env(plan).S3_BUCKET).toMatchObject({ source: "derived" });
    expect((await design(deps)).warnings.join("\n")).toMatch(/S3_BUCKET.*make the app read it/);
  });

  it("says once that no file in it can be public", async () => {
    const { deps } = await project();
    expect((await design(deps)).warnings.join("\n").match(/ACL/g)).toHaveLength(1);
  });

  it("takes the keys of other names for the storage's too, and leaves another service's", async () => {
    const names = [
      "AWS_ACCESS_KEY",
      "AWS_SECRET_KEY",
      "DO_SPACES_KEY",
      "DO_SPACES_SECRET",
      "MINIO_ACCESS_KEY",
      "MINIO_SECRET_KEY",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
      "S3_KEY",
      "S3_SECRET",
    ];
    const others = ["AWS_SES_ACCESS_KEY_ID", "S3_ENCRYPTION_KEY", "STORAGE_ENCRYPTION_KEY"];
    const { plan } = await project({
      facts: { envVars: [...names, ...others].sort().map((name) => variable(name, true)) },
    });
    expect(Object.keys(env(plan))).toEqual(expect.arrayContaining(others));
    expect(Object.keys(env(plan)).filter((name) => names.includes(name))).toEqual([]);
  });

  it("says that the keys it leaves out reach no other service, and where the code reads them", async () => {
    const { deps } = await project();
    const said = (await design(deps)).warnings.join("\n");
    expect(said).toMatch(/SES, SQS or Bedrock/);
    expect(said).toContain("src/files.ts");
  });

  it("keeps the storage of an app with MinIO's client, unless the user says otherwise", async () => {
    const facts = {
      services: [{ kind: "s3" as const, evidence: ["dependency:minio"] }],
      objectStorage: { client: "minio", presignedUploads: false, variables: ["MINIO_BUCKET"] },
      envVars: [variable("MINIO_ACCESS_KEY", true), variable("MINIO_BUCKET")],
    };
    const { deps, plan } = await project({ facts });
    expect(bucketOf(plan)).toBeUndefined();
    expect(env(plan)).toHaveProperty("MINIO_ACCESS_KEY");
    await mkdir(join(deps.paths.root, "src"), { recursive: true });
    await writeFile(
      join(deps.paths.root, "src/files.ts"),
      'import * as Minio from "minio";\nexport const files = new Minio.Client({ endPoint, accessKey, secretKey });\n',
    );
    const again = await design(deps);
    expect(again.warnings.join("\n")).toMatch(/MinIO's client/);
    await answer(deps, { s3: false });
    const { plan: next } = await design(deps);
    expect(bucketOf(next)).toBeDefined();
    expect(next.codeChanges).toContainEqual(
      expect.objectContaining({ path: "src/files.ts", reason: expect.stringMatching(/AWS's own/) }),
    );
  });

  it("asks for browser uploads only when the app signs them", async () => {
    const { plan } = await project({
      facts: {
        objectStorage: { client: "boto3", presignedUploads: true, variables: ["S3_BUCKET"] },
      },
    });
    expect(bucketOf(plan)?.config.browserUploads).toBe(true);
  });

  it("refuses Lightsail before anything is made", async () => {
    const { deps } = await project();
    await expect(design(deps, ["compute.service=lightsail-containers"])).rejects.toMatchObject({
      message: expect.stringMatching(/lightsail-containers can't use the bucket/),
      hint: expect.stringMatching(/ec2-compose.*ecs-fargate.*keepExternalServices\.s3: true/),
    });
  });

  it("says who shares the bucket on one server, and that Lambda's app reads its settings itself", async () => {
    const { deps } = await project();
    const server = await design(deps, ["compute.service=ec2-compose"]);
    expect(server.warnings.join("\n")).toMatch(/every container on (?:it|the server)/i);
    const lambda = await design(deps, ["compute.service=lambda-web"]);
    expect(lambda.warnings.join("\n")).toMatch(/reads? S3_BUCKET .*store/);
    // Lambda sets its own region, and keeps the name for itself.
    expect(Object.keys(env(lambda.plan))).toEqual(
      expect.not.arrayContaining(["AWS_REGION", "AWS_DEFAULT_REGION"]),
    );
  });
});

/** The plan of a design that knew nothing of the bucket. */
function withoutBucket(plan: DeployPlan): DeployPlan {
  if (plan.target.provider !== "aws") throw new Error("a plan for AWS");
  const { storage: _left, ...components } = plan.target.components;
  return {
    ...plan,
    target: { ...plan.target, components },
    app: {
      ...plan.app,
      env: (FILES.envVars ?? []).map(({ name, secretLikely }) => ({
        name,
        secret: secretLikely,
        source: "user" as const,
      })),
    },
  };
}

describe("109 what the app's own code has to do", () => {
  const source = async (text: string) => {
    const { deps } = await project();
    await mkdir(join(deps.paths.root, "src"), { recursive: true });
    await writeFile(join(deps.paths.root, "src/files.ts"), text);
    return design(deps);
  };

  it("says that keys the code passes won't work, and plans the change", async () => {
    const { plan, warnings } = await source(
      'import { S3Client } from "@aws-sdk/client-s3";\nexport const s3 = new S3Client({ credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID!, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY! } });\n',
    );
    expect(warnings.join("\n")).toMatch(/src\/files\.ts.*passes? keys/);
    expect(plan.codeChanges).toContainEqual(
      expect.objectContaining({
        id: "storage-sign-in-1",
        kind: "other",
        path: "src/files.ts",
        status: "pending",
        // The app still runs against a storage of the developer's own.
        reason: expect.stringMatching(/credentials.*only when the environment has them/s),
      }),
    );
  });

  it("says how long a link lasts for an app that signs links, and only then", async () => {
    const signs = await source("export const link = () => getSignedUrl(s3, command);\n");
    expect(signs.warnings.join("\n")).toMatch(/few hours.*when the page is opened/s);
    expect(signs.plan.codeChanges.some(({ id }) => id.startsWith("storage-"))).toBe(false);
    const plain = await source("export const list = () => s3.send(command);\n");
    expect(plain.warnings.join("\n")).not.toMatch(/few hours/);
  });
});

describe("109 an app that is deployed already", () => {
  const PREFIXED = "opscrew-shop-api-prod-20261201000000000000000001";

  it("keeps the storage it has, and the same plan, until the user chooses the bucket", async () => {
    const { deps, plan } = await project({ edit: withOldBucket });
    await writeManagedState(deps, plan, bucketState(PREFIXED));
    const again = await design(deps);
    expect(bucketOf(again.plan)).toEqual(OLD);
    expect(env(again.plan).S3_BUCKET).toEqual(env(plan).S3_BUCKET);
    expect(again.warnings.join("\n")).toContain("keepExternalServices.s3: false");
  });

  it("keeps its storage on a computer without the state, whatever this one lacks", async () => {
    for (const edit of [(one: DeployPlan) => withOldBucket(withoutBucket(one)), withoutBucket]) {
      const { deps, plan } = await project({ edit });
      const { plan: next, warnings } = await design(deps);
      expect(bucketOf(next)).toEqual(bucketOf(plan));
      expect(env(next)).toHaveProperty("AWS_ACCESS_KEY_ID");
      expect(env(next).S3_BUCKET?.source).toBe("user");
      expect(warnings.join("\n")).toContain("keepExternalServices.s3: false");
    }
  });

  it("keeps its storage when it ran elsewhere before", async () => {
    const { deps, plan } = await project({ edit: withoutBucket });
    const { target } = await managedCloudProject("azure", { deployed: false }).then(
      (other) => other.plan,
    );
    await writeArtifact("plan", deps.paths.files.plan, { ...plan, target });
    expect(bucketOf((await design(deps)).plan)).toBeUndefined();
  });

  it("gets a bucket as a new app does once it was destroyed", async () => {
    const { deps, plan } = await project({ edit: withoutBucket });
    const deployment = { ...plan.deployment, destroyedAt: "2026-12-20T00:00:00.000Z" };
    await writeArtifact("plan", deps.paths.files.plan, { ...plan, deployment });
    expect(bucketOf((await design(deps)).plan)?.config).toMatchObject({ appAccess: true });
  });

  it("then connects the one that is there, under the name it has", async () => {
    const { deps, plan } = await project({ edit: withOldBucket });
    await writeManagedState(deps, plan, bucketState(PREFIXED));
    await answer(deps, { s3: false });
    const { plan: next } = await design(deps);
    expect(bucketOf(next)?.config).toMatchObject({ appAccess: true, ownName: false });
    // And again, from the plan that has it now.
    expect(bucketOf((await design(deps)).plan)?.config).toMatchObject({ ownName: false });
  });

  it("never gives an earlier bucket another name on a computer without the state", async () => {
    const { deps } = await project({ edit: withOldBucket });
    await answer(deps, { s3: false });
    expect(bucketOf((await design(deps)).plan)?.config).toMatchObject({ ownName: false });
  });

  it("stays connected on a later design, whatever .env has since", async () => {
    const { deps, plan } = await project();
    await writeManagedState(deps, plan, bucketState(`opscrew-files-${"ab12".repeat(10)}`));
    await writeFile(join(deps.paths.root, ".env"), "S3_BUCKET=for-development\n");
    const { plan: next } = await design(deps, ["storage.storageGb=500"]);
    expect(bucketOf(next)?.config).toMatchObject({ ownName: true, storageGb: 500 });
    expect(bucketOf((await design(deps)).plan)).toEqual(bucketOf(next));
  });

  it("keeps a bucket with files in the plan when the app goes back to its own storage", async () => {
    const { deps, plan } = await project();
    await writeManagedState(deps, plan, bucketState(`opscrew-files-${"ab12".repeat(10)}`));
    await answer(deps, { s3: true });
    const { plan: next, warnings } = await design(deps);
    expect(bucketOf(next)?.config).toMatchObject({ appAccess: false, ownName: true });
    expect(env(next).S3_BUCKET?.source).toBe("user");
    expect(warnings.join("\n")).toMatch(/bucket stays/);
    // It costs what it holds: nobody reads it.
    expect(bucketOf(next)?.why).toMatch(/no longer uses/);
    expect(bucketOf(next)?.why).not.toMatch(/sent a month|role/);
    expect(bucketOf(next)?.monthlyCostUsd).toBeLessThan(bucketOf(plan)?.monthlyCostUsd ?? 0);
    expect(bucketOf((await design(deps)).plan)).toEqual(bucketOf(next));
  });

  it("keeps it also on a computer that can't tell whether it was made, and says so", async () => {
    const { deps } = await project();
    await answer(deps, { s3: true });
    const { plan, warnings } = await design(deps);
    expect(bucketOf(plan)?.config).toMatchObject({ appAccess: false });
    expect(warnings.join("\n")).toMatch(/can't tell.*bucket.*components\.storage/s);
  });

  it("puts a bucket that is there back into a plan that lost it", async () => {
    const name = `opscrew-files-${"ab12".repeat(10)}`;
    const { deps, plan } = await project({ edit: withoutBucket });
    await writeManagedState(deps, plan, bucketState(name));
    const { plan: next } = await design(deps);
    expect(bucketOf(next)?.config).toMatchObject({ appAccess: false, ownName: true });
  });
});

describe("109 what the interview takes for the app's storage when nobody answered", () => {
  const facts = async (deps: Project["deps"]) =>
    (await readArtifact("architecture", deps.paths.files.architecture)).facts;
  const keeps = async (deps: Project["deps"]) => appKeepsOwnStorage(deps, await facts(deps), "aws");

  it("is its own one for an app that may run, unless OpsCrew connected its bucket", async () => {
    const old = await project({ edit: withOldBucket });
    expect(await keeps(old.deps)).toBe(true);
    const connected = await project();
    expect(await keeps(connected.deps)).toBe(false);
  });

  it("is what .env names for a new app, and none without that", async () => {
    const { deps } = await project();
    await rm(deps.paths.files.plan);
    expect(await keeps(deps)).toBe(false);
    await writeFile(join(deps.paths.root, ".env"), "S3_BUCKET=acme-uploads\n");
    expect(await keeps(deps)).toBe(true);
  });
});

describe("109 the app gets the bucket's name by the road its other settings take", () => {
  const BUCKET = `opscrew-files-${"ab12".repeat(10)}`;
  const outputs = {
    uploads_bucket_name: BUCKET,
    files: { bucket: BUCKET, since: "2026-12-25T00:00:00Z" },
    app_endpoint: "shop.example.elb.amazonaws.com",
  };
  const edit = (plan: DeployPlan): DeployPlan => ({
    ...plan,
    app: { ...plan.app, env: plan.app.env.filter(({ name }) => name !== "APP_NAME") },
  });

  it("writes it to the store after the apply that made the bucket", async () => {
    const written: Record<string, string> = {};
    const { deps, plan, engine } = await project({
      edit,
      outputs,
      cloud: {
        storedSecrets: async () => [],
        writeSecrets: async ({ secrets }) => {
          for (const { name, value } of secrets) written[name.replace(/^.*\//, "")] = value;
          return { written: secrets.map(({ name }) => name) };
        },
      },
    });
    engine.pending = [
      {
        address: "aws_s3_bucket.uploads",
        type: "aws_s3_bucket",
        name: "uploads",
        action: "create",
      } as (typeof engine.pending)[number],
    ];
    await provisionWithValues("aws", deps, { plan, engine });
    expect(written).toMatchObject({
      S3_BUCKET: BUCKET,
      AWS_REGION: "eu-central-1",
      AWS_DEFAULT_REGION: "eu-central-1",
    });
    expect(Object.keys(written)).toEqual(
      expect.not.arrayContaining(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "S3_ENDPOINT"]),
    );
    const compute = await readFile(join(deps.paths.root, plan.infra.dir, "compute.tf"), "utf8");
    expect(compute).toMatch(/name\s+= "S3_BUCKET"/);
    expect(compute).not.toContain(BUCKET);
    expect(compute).not.toContain("opscrew.invalid");
  });

  describe("when the app runs already", () => {
    const approval = async (
      creates: boolean,
      setFlags: string[] = [],
      runs = true,
      facts: Partial<ProjectFacts> = {},
    ) => {
      const { deps, plan, engine } = await project({
        facts,
        edit,
        setFlags,
        outputs: creates ? { app_endpoint: outputs.app_endpoint } : outputs,
        cloud: { storedSecrets: async () => [], runningVariables: async () => [] },
      });
      if (runs) {
        await writeManagedState(deps, plan);
        engine.resources = [
          setFlags.length > 0 ? "aws_instance.app" : "aws_ecs_service.app",
          ...(creates ? [] : ["aws_s3_bucket.uploads"]),
        ];
      }
      const bucket = { type: "aws_s3_bucket", name: "uploads", provider: "aws" };
      engine.pending = creates
        ? [{ ...bucket, address: "aws_s3_bucket.uploads", action: "create" }]
        : [];
      const { apply } = engine;
      engine.apply = async (...args) => {
        engine.outputs = outputs;
        return apply(...args);
      };
      await provisionWithValues("aws", deps, { plan, engine });
      const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
      return requests.find(({ kind }) => kind === "iac-apply")?.details ?? "";
    };

    it("the approval says that new copies use it right after the apply, and the order", async () => {
      expect(await approval(false)).toMatch(
        /new copies.*right after this apply.*copy the files.*before you approve.*deploy/is,
      );
      expect(await approval(true)).toMatch(
        /new copies.*right after this apply.*empty.*copy the files.*as soon as.*deploy/is,
      );
    });

    it("the approval names the app's workers, whose new copies do so too", async () => {
      const worker = {
        name: "worker",
        command: "node dist/worker.js",
        source: "procfile" as const,
        single: false,
        evidence: ["Procfile"],
      };
      expect(await approval(false, [], true, { workers: [worker] })).toContain(
        "new copies of the version that runs now, also of its workers, do so right after this apply",
      );
      expect(await approval(false)).toContain(
        "new copies of the version that runs now do so right after this apply",
      );
    });

    it("and nothing of it for one that doesn't run yet", async () => {
      expect(await approval(true, [], false)).not.toMatch(/new copies/i);
    });
  });

  it("names the old keys that stay in the store", async () => {
    const { deps, plan, engine } = await project({
      edit,
      outputs,
      cloud: { storedSecrets: async () => ["AWS_ACCESS_KEY_ID"] },
    });
    await provisionWithValues("aws", deps, { plan, engine });
    expect(deps.reporter.text()).toMatch(/AWS_ACCESS_KEY_ID is still in.*delete it.*revoke/s);
  });

  it("shows no drift right after", async () => {
    const { deps, plan, engine } = await project({
      edit,
      outputs,
      cloud: { storedSecrets: async ({ names }) => [...names] },
    });
    await provisionWithValues("aws", deps, { plan, engine });
    const report = await runAwsDrift(deps, { engine, githubRepo: "acme/shop" });
    expect(report.files.changed).toEqual([]);
  });
});
