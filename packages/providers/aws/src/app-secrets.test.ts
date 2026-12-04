import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget, renderAwsDeployWorkflow, renderAwsHcl } from "./index";

/** The app's image in its ECR repository, which `lambda-web` needs before its function is planned. */
const APP_IMAGE =
  "123456789012.dkr.ecr.us-east-1.amazonaws.com/opscrew-shop-prod@sha256:" + "a".repeat(64);

/**
 * The app's secrets reach it on each AWS compute (#87), by reference only: OpsCrew writes the
 * values out-of-band into SSM Parameter Store or the one Secrets Manager JSON secret, and the
 * rendered files name those places and the variables, never a value.
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

const NAMES = ["DATABASE_URL", "API_KEY"];

function target(preset: "lean" | "balanced" | "production-ha", sets: string[] = []) {
  const designed = designAwsTarget({
    facts: { appKind: "fullstack", languages: ["typescript"], services: [], cronJobs: [] },
    requirements,
    preset,
  });
  return applyAwsOverrides(designed.target, sets).target;
}

function rendered(t: ReturnType<typeof target>, secretNames: readonly string[] = NAMES) {
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: "infra",
    target: t,
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    appImage: APP_IMAGE,
    containerPort: 3000,
    secretNames,
  });
  const workflow = renderAwsDeployWorkflow({
    appName: "shop",
    environment: "prod",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    branch: "main",
    target: t,
    containerPort: 3000,
    secretNames,
  }).content;
  const byPath = new Map(files.map((f) => [f.path, f.content]));
  return {
    compute: byPath.get("infra/compute.tf") ?? "",
    iam: byPath.get("infra/iam-oidc.tf") ?? "",
    workflow,
  };
}

/** The HCL `resource "<type>" "<name>"` block. */
function block(hcl: string, header: string): string {
  const start = hcl.indexOf(header);
  if (start < 0) return "";
  const end = hcl.indexOf("\n}\n", start);
  return hcl.slice(start, end + 2);
}

/** The container the workflow registers. */
function workflowContainer(workflow: string): Record<string, unknown> {
  const line = workflow.match(/^\s+TASK_DEFINITION: (.+)$/m)?.[1] ?? '""';
  const td = JSON.parse(JSON.parse(line)) as { containerDefinitions: Record<string, unknown>[] };
  return td.containerDefinitions[0] ?? {};
}

/** Every key path of a JSON value (`a.b`, list items as `[]`). */
function jsonKeys(value: unknown, at = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => jsonKeys(item, `${at}[]`));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) => [
    `${at}.${key}`,
    ...jsonKeys(item, `${at}.${key}`),
  ]);
}

/** Every key path of the HCL `container_definitions = jsonencode([ { ... } ])` container. */
function hclContainerKeys(compute: string): string[] {
  const body = compute.slice(compute.indexOf("container_definitions = jsonencode(["));
  const out: string[] = [];
  // The open objects and lists, by the indentation of the attribute that opened them.
  const open: Array<{ indent: number; path: string }> = [];
  for (const line of body.split("\n").slice(1)) {
    if (/^\s*\]\)$/.test(line)) break;
    const attr = line.match(/^(\s*)("?[\w-]+"?)\s*=\s*(.*)$/);
    if (!attr) continue;
    const indent = attr[1]?.length ?? 0;
    while ((open.at(-1)?.indent ?? -1) >= indent) open.pop();
    const path = `${open.at(-1)?.path ?? ""}.${(attr[2] ?? "").replace(/"/g, "")}`;
    out.push(path);
    if (attr[3] === "{") open.push({ indent, path });
    if (attr[3] === "[") open.push({ indent, path: `${path}[]` });
  }
  return out;
}

describe("034 ECS tasks get the app's secrets from the store, by reference (#87)", () => {
  for (const [name, t] of [
    ["ecs-fargate, SSM Parameter Store", target("balanced")],
    ["ecs-ec2, SSM Parameter Store", target("balanced", ["compute.service=ecs-ec2"])],
    ["ecs-fargate production-ha, Secrets Manager bundle", target("production-ha")],
  ] as const) {
    it(`${name}: the HCL's container and the workflow's have the same keys`, () => {
      const { compute, workflow } = rendered(t);
      const fromWorkflow = [...new Set(jsonKeys(workflowContainer(workflow)))].sort();
      expect(fromWorkflow).toContain(".secrets[].valueFrom");
      // But the placeholder's command, which only the HCL's container has (#87).
      const fromHcl = [...new Set(hclContainerKeys(compute))].filter((key) => key !== ".command");
      expect(fromHcl.sort()).toEqual(fromWorkflow);
    });
  }

  it("SSM: each variable is its parameter's ARN, read by the execution role on exactly those", () => {
    const { compute, workflow, iam } = rendered(target("balanced"));
    for (const name of NAMES) {
      expect(compute).toContain(
        `valueFrom = "arn:\${local.partition}:ssm:\${var.aws_region}:\${local.account_id}:parameter/opscrew/\${var.app_name}/\${var.environment}/${name}"`,
      );
    }
    const policy = block(compute, 'resource "aws_iam_role_policy" "ecs_task_secrets"');
    expect(policy).toContain("role = aws_iam_role.ecs_task_execution.id");
    expect(policy).toMatch(/Action\s+= \[\n\s+"ssm:GetParameter",\n\s+"ssm:GetParameters"\n\s+\]/);
    expect(policy).toContain(
      `"arn:\${local.partition}:ssm:\${var.aws_region}:\${local.account_id}:parameter/opscrew/\${var.app_name}/\${var.environment}/DATABASE_URL"`,
    );
    expect(policy).not.toContain("kms:");
    // The workflow's task definition: the same parameters, with the account filled in at run time.
    expect(workflowContainer(workflow).secrets).toEqual(
      NAMES.map((name) => ({ name, valueFrom: `parameter/opscrew/shop/prod/${name}` })),
    );
    expect(workflow).toContain('SECRET_ARN_START="arn:$PARTITION:ssm:us-east-1:$ACCOUNT_ID:"');
    expect(workflow).toContain(
      "| .containerDefinitions[0].secrets |= map(.valueFrom = $secret + .valueFrom)' > task-definition.json",
    );
    // The deploy role reads no secret.
    expect(iam).not.toMatch(/ssm:GetParameter|secretsmanager:/);
  });

  it("Secrets Manager: each variable is a JSON key of the app's one secret", () => {
    const { compute, workflow, iam } = rendered(target("production-ha"));
    for (const name of NAMES) {
      expect(compute).toContain(
        `valueFrom = "\${aws_secretsmanager_secret.app_env.arn}:${name}::"`,
      );
    }
    const secretArn = `arn:\${local.partition}:secretsmanager:\${var.aws_region}:\${local.account_id}:secret:opscrew/\${var.app_name}/\${var.environment}/app-env-??????`;
    const policy = block(compute, 'resource "aws_iam_role_policy" "ecs_task_secrets"');
    expect(policy).toContain('Action   = ["secretsmanager:GetSecretValue"]');
    expect(policy).toContain(`Resource = ["${secretArn}"]`);
    expect(workflowContainer(workflow).secrets).toEqual(
      NAMES.map((name) => ({ name, valueFrom: `:${name}::` })),
    );
    // The job reads the secret's full ARN (its metadata), never its value.
    expect(workflow).toContain(
      'SECRET_ARN_START=$(aws secretsmanager describe-secret --secret-id "opscrew/shop/prod/app-env" --query ARN --output text)',
    );
    expect(workflow).not.toContain("get-secret-value");
    const describe = iam.slice(iam.indexOf('Sid      = "DescribeAppSecret"'));
    expect(describe).toContain('Action   = ["secretsmanager:DescribeSecret"]');
    expect(describe).toContain(`Resource = ["${secretArn}"]`);
    expect(iam).not.toContain("secretsmanager:GetSecretValue");
  });

  it("an app without secrets gets no secrets entry and no read", () => {
    const { compute, workflow, iam } = rendered(target("production-ha"), []);
    expect(compute).not.toContain("secrets = [");
    expect(compute).not.toContain("ecs_task_secrets");
    expect(workflowContainer(workflow)).not.toHaveProperty("secrets");
    expect(workflow).not.toContain("SECRET_ARN_START");
    expect(iam).not.toContain("secretsmanager:");
  });
});

describe("034 Lambda functions read their secrets themselves, from where their environment says (#87)", () => {
  it("names the SSM path, and lets only the function's role read its parameters", () => {
    const { compute } = rendered(target("lean", ["compute.service=lambda-web"]));
    const fn = block(compute, 'resource "aws_lambda_function" "app"');
    expect(fn).toMatch(
      /environment \{\n\s+variables = \{\n\s+OPSCREW_SSM_PARAMETER_PATH = "\/opscrew\/\$\{var\.app_name\}\/\$\{var\.environment\}"\n\s+\}\n\s+\}/,
    );
    const policy = block(compute, 'resource "aws_iam_role_policy" "lambda_secrets"');
    expect(policy).toContain("role = aws_iam_role.lambda_exec.id");
    expect(policy).toContain('"ssm:GetParameters"');
    expect(policy).toContain(`parameter/opscrew/\${var.app_name}/\${var.environment}/API_KEY`);
  });

  it("names the Secrets Manager secret with the bundle", () => {
    const { compute } = rendered(
      target("lean", ["compute.service=lambda-web", "secrets.service=secrets-manager-bundle"]),
    );
    expect(compute).toContain(
      `OPSCREW_SECRETS_MANAGER_SECRET_ID = "opscrew/\${var.app_name}/\${var.environment}/app-env"`,
    );
    expect(block(compute, 'resource "aws_iam_role_policy" "lambda_secrets"')).toContain(
      '["secretsmanager:GetSecretValue"]',
    );
  });

  it("without secrets, sets no environment and grants no read", () => {
    const { compute } = rendered(target("lean", ["compute.service=lambda-web"]), []);
    expect(compute).not.toContain("environment {");
    expect(compute).not.toContain("lambda_secrets");
  });
});

describe("034 Lightsail deployments carry the secrets the job reads at run time (#87)", () => {
  const lightsail = () => target("lean", ["compute.service=lightsail-containers"]);
  const step = (workflow: string) =>
    workflow.slice(workflow.indexOf("- name: Deploy the image to Lightsail"));

  it("reads exactly the app's parameters with the deploy role, masks them, and removes the file", () => {
    const { workflow, iam } = rendered(lightsail());
    const deploy = step(workflow);
    expect(deploy).toContain('SECRET_NAMES: "DATABASE_URL API_KEY"');
    expect(deploy).toContain('SSM_PATH: "/opscrew/shop/prod"');
    // Only the job's user can read the files holding values, which go when the step ends.
    expect(deploy).toContain(
      "umask 077\n          trap 'rm -f containers.json secrets.jsonl' EXIT",
    );
    expect(deploy).toContain(
      `RESULT=$(aws ssm get-parameters --with-decryption --names "\${PARAMS[@]}" --output json)`,
    );
    expect(deploy).toContain('if [ -n "$LINE" ]; then echo "::add-mask::$LINE"; fi');
    expect(deploy).toContain(
      `jq --arg img "$IMAGE_URI" --arg port "$APP_PORT" '{app: {image: $img, ports: {($port): "HTTP"}, environment: .}}' <<< "$ENV_JSON" > containers.json`,
    );
    // Values are masked before anything else runs, and never echoed or traced.
    expect(deploy.indexOf("::add-mask::")).toBeLessThan(deploy.indexOf("> containers.json"));
    expect(deploy).not.toMatch(/set -x|echo "\$ENV_JSON|cat containers\.json/);

    const read = iam.slice(iam.search(/Sid\s+= "ReadAppSecretsForDeployment"/));
    expect(read).toContain('"ssm:GetParameters"');
    expect(read).toContain(`parameter/opscrew/\${var.app_name}/\${var.environment}/DATABASE_URL`);
  });

  it("reads the Secrets Manager bundle and keeps only the app's secrets", () => {
    const { workflow, iam } = rendered(
      target("lean", [
        "compute.service=lightsail-containers",
        "secrets.service=secrets-manager-bundle",
      ]),
    );
    const deploy = step(workflow);
    expect(deploy).toContain('APP_SECRET_ID: "opscrew/shop/prod/app-env"');
    expect(deploy).toContain(
      'SECRET_JSON=$(aws secretsmanager get-secret-value --secret-id "$APP_SECRET_ID" --query SecretString --output text)',
    );
    expect(iam).toContain('Action   = ["secretsmanager:GetSecretValue"]');
  });

  it("without secrets, deploys as before and reads nothing", () => {
    const { workflow, iam } = rendered(lightsail(), []);
    expect(step(workflow)).not.toContain("SECRET_NAMES");
    expect(iam).not.toContain("ReadAppSecretsForDeployment");
  });
});

describe("034 AWS secret names (#87)", () => {
  it("refuses a name that is no environment variable", () => {
    expect(() => rendered(target("balanced"), ["BAD-NAME"])).toThrow(
      /"BAD-NAME" is not an environment variable name/,
    );
  });
});

// OpenTofu from OPSCREW_TOFU_BIN or PATH (`.tools/bin` in this repository); skipped without it.
const TOFU_BIN = process.env.OPSCREW_TOFU_BIN || "tofu";
const HAS_TOFU = spawnSync(TOFU_BIN, ["version"]).status === 0;

describe.skipIf(!HAS_TOFU)("034 AWS HCL with secrets is as `tofu fmt` writes it (#87)", () => {
  for (const [name, t] of [
    ["ecs-fargate, SSM", target("balanced")],
    ["ecs-fargate, Secrets Manager", target("production-ha")],
    ["lambda-web, SSM", target("lean", ["compute.service=lambda-web"])],
    ["lightsail-containers, SSM", target("lean", ["compute.service=lightsail-containers"])],
  ] as const) {
    it(name, () => {
      const { compute, iam } = rendered(t);
      for (const hcl of [compute, iam]) {
        const formatted = spawnSync(TOFU_BIN, ["fmt", "-"], { input: hcl, encoding: "utf8" });
        expect(formatted.status).toBe(0);
        expect(formatted.stdout).toBe(hcl);
      }
    });
  }
});
