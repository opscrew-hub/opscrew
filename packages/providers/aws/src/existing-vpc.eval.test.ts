/**
 * Evaluates the existing-VPC locals with real OpenTofu (#87, #171). `tofu validate` does not read
 * data sources and the unit tests only match strings, so an expression that fails on real values
 * (such as `coalesce("", "")` on a subnet with no Outpost) would pass both. Here the rendered
 * `locals` block reads mock subnets, route tables and zones instead of the data sources, and
 * `tofu console` evaluates it: no provider, no `tofu init`, no network.
 *
 * Skipped unless `OPSCREW_IT=1` is set, like `hcl.validate.test.ts`.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget, renderAwsHcl } from "./index";

const execFileAsync = promisify(execFile);
const IT_ENABLED = process.env.OPSCREW_IT === "1";
const TOFU_BIN = process.env.OPSCREW_TOFU_BIN || "tofu";

/** The `locals` block of the rendered `vpc.tf` for a pinned VPC, reading mocks in place of data. */
function pinnedVpcLocals(): string {
  const { target } = designAwsTarget({
    facts: {
      appKind: "fullstack",
      languages: ["python"],
      services: [{ kind: "postgres", evidence: ["pg"] }],
      cronJobs: [],
    },
    requirements: {
      region: "us-east",
      expectedMonthlyUsers: "1k-10k",
      uptime: "standard",
      dataCriticality: "important",
      budgetMonthly: { amount: 200, currency: "USD" },
    },
    preset: "balanced",
  });
  const vpc =
    renderAwsHcl({
      appName: "shop",
      environment: "prod",
      infraDir: "infra",
      target: applyAwsOverrides(target, ["pins.existingVpcId=vpc-0123456789abcdef0"]).target,
      github: { owner: "acme", repo: "shop", environmentName: "prod" },
      containerPort: 3000,
    }).find((f) => f.path === "infra/vpc.tf")?.content ?? "";
  const start = vpc.indexOf("locals {\n  vpc_id = data.aws_vpc.main.id");
  const end = vpc.indexOf("\n}\n", start);
  if (start < 0 || end < 0) throw new Error("vpc.tf has no existing-VPC locals block");
  return vpc
    .slice(start, end + 3)
    .replaceAll("data.aws_availability_zones.standard.names", "local.mock_zone_names")
    .replaceAll("data.aws_subnet.vpc", "local.mock_subnets")
    .replaceAll("data.aws_route_table.vpc", "local.mock_route_tables")
    .replaceAll("data.aws_vpc.main", "local.mock_vpc");
}

// Subnets as the AWS provider reads them: `outpost_arn` is "" or null off an Outpost.
const MOCKS = `locals {
  mock_vpc = {
    id         = "vpc-0123456789abcdef0"
    cidr_block = "10.0.0.0/16"
    cidr_block_associations = [
      { cidr_block = "10.0.0.0/16", state = "associated" },
      { cidr_block = "10.1.0.0/16", state = "associated" },
      { cidr_block = "10.2.0.0/16", state = "disassociated" },
    ]
  }
  mock_zone_names = ["us-east-1a", "us-east-1b"]
  mock_subnets = {
    "subnet-a1" = { availability_zone = "us-east-1a", outpost_arn = null }
    "subnet-a2" = { availability_zone = "us-east-1a", outpost_arn = "" }
    "subnet-a3" = { availability_zone = "us-east-1a", outpost_arn = "" }
    "subnet-b1" = { availability_zone = "us-east-1b", outpost_arn = "" }
    "subnet-b2" = { availability_zone = "us-east-1b", outpost_arn = "" }
    "subnet-0op" = { availability_zone = "us-east-1a", outpost_arn = "arn:aws:outposts:us-east-1:123456789012:outpost/op-0123456789abcdef0" }
    "subnet-0lz" = { availability_zone = "us-east-1-bos-1a", outpost_arn = "" }
  }
  mock_route_tables = {
    "rtb-main" = {
      associations = [{ main = true, subnet_id = null }]
      routes       = [{ cidr_block = "0.0.0.0/0", gateway_id = "igw-0123456789abcdef0" }]
    }
    "rtb-public" = {
      associations = [{ main = false, subnet_id = "subnet-a2" }]
      routes       = [{ cidr_block = "0.0.0.0/0", gateway_id = "igw-0123456789abcdef0" }]
    }
    "rtb-private" = {
      associations = [
        { main = false, subnet_id = "subnet-a3" },
        { main = false, subnet_id = "subnet-b1" },
      ]
      routes = [{ cidr_block = "0.0.0.0/0", gateway_id = null }]
    }
  }
}
`;

describe.skipIf(!IT_ENABLED)("034 existing-VPC locals evaluate on real subnets (#87)", () => {
  let dir = "";

  beforeAll(async () => {
    const base = process.env.OPSCREW_TEST_TMP || os.tmpdir();
    dir = await mkdtemp(path.join(base, "opscrew-aws-vpc-eval-"));
    await writeFile(path.join(dir, "main.tf"), `${MOCKS}\n${pinnedVpcLocals()}`);
  });

  afterAll(async () => {
    if (dir !== "") await rm(dir, { recursive: true, force: true });
  });

  it("keeps the region's own zones, one subnet per zone, and every associated CIDR block", async () => {
    const child = execFileAsync(TOFU_BIN, ["console", "-no-color"], {
      cwd: dir,
      timeout: 60_000,
    });
    child.child.stdin?.end(
      "jsonencode({ public = local.public_subnet_ids, private = local.private_subnet_ids, cidrs = local.vpc_cidr_blocks })\n",
    );
    const { stdout } = await child;
    // `tofu console` prints the string quoted: "{\"public\":...}".
    expect(JSON.parse(JSON.parse(stdout.trim()))).toEqual({
      // Zone a: subnet-a1 (main route table) and subnet-a2 are public, the lowest wins; the
      // Outpost and Local Zone subnets are left out. Zone b: subnet-b2 by the main route table.
      public: ["subnet-a1", "subnet-b2"],
      private: ["subnet-a3", "subnet-b1"],
      cidrs: ["10.0.0.0/16", "10.1.0.0/16"],
    });
  });
});
