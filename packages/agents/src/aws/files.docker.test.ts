/**
 * Connecting a deployed app to its bucket (feature 109) replaces neither the bucket, which has the
 * app's files, nor the server, which has the app: a plan of the real AWS provider, over a state from
 * before.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and OpenTofu (`OPSCREW_TOFU_BIN` or `tofu` on PATH), which
 * downloads the provider. It signs in with made-up credentials: a plan that doesn't refresh asks AWS
 * nothing.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AwsTarget, DeployPlan } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { managedCloudProject, provisionWithValues } from "../testing/managed-cloud";

const run = promisify(execFile);
const RUN = process.env.OPSCREW_DOCKER_TESTS === "1";
const TMP = process.env.OPSCREW_TEST_TMP ?? os.tmpdir();
const TOFU = process.env.OPSCREW_TOFU_BIN ?? "tofu";
const NAME = "opscrew-shop-api-prod-20261201000000000000000001";

const PlanSchema = z.object({
  resource_changes: z.array(
    z.object({
      address: z.string(),
      change: z.object({
        actions: z.array(z.string()),
        before: z.record(z.string(), z.unknown()).nullable(),
        after: z.record(z.string(), z.unknown()),
        after_unknown: z.record(z.string(), z.unknown()),
      }),
    }),
  ),
});
type Change = z.infer<typeof PlanSchema>["resource_changes"][number]["change"];

/** What the two blocks take from the files beside them. */
const LITERALS: readonly (readonly [string | RegExp, string])[] = [
  ["data.aws_ssm_parameter.ubuntu.value", '"ami-0123456789abcdef0"'],
  ["local.public_subnet_ids[0]", '"subnet-0123456789abcdef0"'],
  [/vpc_security_group_ids {6}= .*/, 'vpc_security_group_ids      = ["sg-0123456789abcdef0"]'],
  ["aws_iam_instance_profile.ec2_app.name", '"opscrew-shop-api-prod-ec2-app"'],
  [/ {4}replace_triggered_by = .*\n/, ""],
];

describe.skipIf(!RUN)("109 a deployed app gets connected to its bucket", () => {
  const folders: string[] = [];
  afterAll(async () => {
    await Promise.all(folders.map((one) => rm(one, { recursive: true, force: true })));
  });

  /** The server's and the bucket's blocks as OpsCrew writes them for a bucket like `storage`. */
  async function blocks(config: AwsTarget["components"][string]["config"]) {
    const { deps, plan, engine } = await managedCloudProject("aws", {
      deployed: false,
      facts: {
        services: [{ kind: "s3", evidence: ["dependency:@aws-sdk/client-s3"] }],
        objectStorage: {
          client: "@aws-sdk/client-s3",
          presignedUploads: true,
          variables: ["S3_BUCKET"],
        },
        envVars: [],
      },
      setFlags: ["compute.service=ec2-compose"],
      edit: (plan: DeployPlan): DeployPlan => {
        if (plan.target.provider !== "aws") throw new Error("a plan for AWS");
        const { storage, ...components } = plan.target.components;
        if (storage === undefined) throw new Error("a plan with a bucket");
        const connected = config.appAccess === true;
        return {
          ...plan,
          app: { ...plan.app, env: connected ? plan.app.env : [] },
          target: {
            ...plan.target,
            components: { ...components, storage: { ...storage, config } },
          },
        };
      },
    });
    folders.push(deps.paths.root);
    await provisionWithValues("aws", deps, { plan, engine, planOnly: true });
    const infra = path.join(deps.paths.root, plan.infra.dir);
    const texts = await Promise.all(
      ["main.tf", "providers.tf", "versions.tf", "compute.tf", "storage.tf"].map((file) =>
        readFile(path.join(infra, file), "utf8").catch(() => ""),
      ),
    );
    const text = texts.join("\n");
    const needs = /required_providers \{.*?\n {2}\}\n/s.exec(text)?.[0];
    const [server, bucket] = ['aws_instance" "app', 'aws_s3_bucket" "uploads'].map(
      (one) => new RegExp(`resource "${one}" \\{.*?\\n\\}\\n`, "s").exec(text)?.[0],
    );
    expect([needs, server, bucket]).not.toContain(undefined);
    return LITERALS.reduce(
      (hcl, [from, to]) => hcl.replace(from, to),
      `terraform {
  ${needs}}

provider "aws" {
  region                      = "eu-central-1"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_requesting_account_id  = true
}

variable "app_name" {
  default = "shop-api"
}

variable "environment" {
  default = "prod"
}

${server}
${bucket}`,
    );
  }

  it("changes the server in place and leaves the bucket alone", async () => {
    const before = await blocks({});
    const after = await blocks({ appAccess: true, browserUploads: true, ownName: false });
    expect(before).not.toContain("iam_instance_profile");
    expect(after).toContain("iam_instance_profile");

    const dir = await mkdtemp(path.join(TMP, "opscrew-files-plan-"));
    folders.push(dir);
    await writeFile(path.join(dir, "cloud-init.yaml"), "#cloud-config\n");
    const cache = process.env.TF_PLUGIN_CACHE_DIR ?? path.join(TMP, "tofu-plugin-cache");
    await mkdir(cache, { recursive: true });
    const env = {
      ...process.env,
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
      TF_PLUGIN_CACHE_DIR: cache,
    };
    const tofu = async (...args: string[]) =>
      (await run(TOFU, args, { cwd: dir, env, maxBuffer: 64 * 1024 * 1024 })).stdout;
    const planned = async (hcl: string) => {
      await writeFile(path.join(dir, "main.tf"), hcl);
      await tofu("plan", "-refresh=false", "-input=false", "-no-color", "-out=tfplan");
      const { resource_changes } = PlanSchema.parse(
        JSON.parse(await tofu("show", "-json", "tfplan")),
      );
      const changes = Object.fromEntries(resource_changes.map((one) => [one.address, one.change]));
      const { "aws_instance.app": server, "aws_s3_bucket.uploads": bucket } = changes;
      if (server === undefined || bucket === undefined) throw new Error("both are in the plan");
      return { server, bucket };
    };
    /** What the state has of one of them: what the provider only knows after an apply is filled in. */
    const made = ({ after, after_unknown }: Change, known: Record<string, unknown>) => ({
      ...after,
      ...Object.fromEntries(
        Object.entries(after_unknown)
          .filter(([, value]) => value === true)
          .map(([name]) => [name, null]),
      ),
      ...known,
    });

    await writeFile(path.join(dir, "main.tf"), before);
    await tofu("init", "-input=false", "-no-color");
    const resource = (type: string, name: string, version: number, attributes: unknown) => ({
      mode: "managed",
      type,
      name,
      provider: 'provider["registry.opentofu.org/hashicorp/aws"]',
      instances: [{ schema_version: version, attributes }],
    });
    // The second round fills in what the provider still made of the first one's state.
    let last = await planned(before);
    for (let round = 0; round < 2; round += 1) {
      const state = {
        version: 4,
        terraform_version: "1.11.0",
        serial: 1,
        lineage: "opscrew-test",
        outputs: {},
        resources: [
          resource(
            "aws_instance",
            "app",
            2,
            made(last.server, { id: "i-0123456789abcdef0", iam_instance_profile: "" }),
          ),
          resource("aws_s3_bucket", "uploads", 0, made(last.bucket, { id: NAME, bucket: NAME })),
        ],
      };
      await writeFile(path.join(dir, "terraform.tfstate"), JSON.stringify(state));
      last = await planned(before);
    }
    // The state is as after an apply: the files from before change nothing.
    expect([last.server.actions, last.bucket.actions]).toEqual([["no-op"], ["no-op"]]);

    const { server, bucket } = await planned(after);
    expect(bucket.actions).toEqual(["no-op"]);
    expect(server.actions).toEqual(["update"]);
    expect(server.after).toMatchObject({
      iam_instance_profile: "opscrew-shop-api-prod-ec2-app",
      metadata_options: [{ http_put_response_hop_limit: 2 }],
    });
    // The plan does compare: a name of its own would make the bucket anew.
    const renamed = await planned(after.replace(/bucket_prefix = .*/, 'bucket = "another-name"'));
    expect(renamed.bucket.actions).toEqual(["delete", "create"]);
  }, 600_000);
});
