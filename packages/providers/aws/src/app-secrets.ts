/**
 * Where an AWS app's secret values live, and how its compute reads them (#87).
 *
 * OpsCrew writes the values out-of-band after an approved apply (never into HCL, state or the
 * workflow): with SSM Parameter Store each one is a `SecureString` parameter
 * `/opscrew/<app>/<env>/<NAME>`; with the Secrets Manager bundle they are the keys of one JSON
 * secret `opscrew/<app>/<env>/app-env`. The rendered files name only these places.
 */
import type { AwsTarget } from "@opscrew/plan-schema";
import { AwsProviderError } from "./connector";

/** The app's secrets: which store holds them and the environment variables they become. */
export interface AwsAppSecrets {
  readonly store: "ssm-parameter" | "secrets-manager";
  /** The environment variable names (the plan's `app.env` entries marked `secret`). */
  readonly names: readonly string[];
  /** The SSM path the parameters live under: `/opscrew/<app>/<env>`. */
  readonly ssmPath: string;
  /** The Secrets Manager secret holding them all as JSON: `opscrew/<app>/<env>/app-env`. */
  readonly secretName: string;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The target's secrets store and the app's secret names, checked. */
export function awsAppSecrets(
  target: AwsTarget,
  appName: string,
  environment: string,
  names: readonly string[] = [],
): AwsAppSecrets {
  for (const name of names) {
    if (!ENV_NAME.test(name)) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `The secret "${name}" is not an environment variable name (letters, digits and _, not starting with a digit). Fix it in app.env in opscrew/plan.yaml and try again.`,
      );
    }
  }
  return {
    store:
      target.components.secrets?.service === "secrets-manager-bundle"
        ? "secrets-manager"
        : "ssm-parameter",
    names: [...new Set(names)],
    ssmPath: `/opscrew/${appName}/${environment}`,
    secretName: `opscrew/${appName}/${environment}/app-env`,
  };
}

/** The HCL ARN of the app's Secrets Manager secret, whose last six characters AWS picks. */
const HCL_SECRET_ARN = `arn:\${local.partition}:secretsmanager:\${var.aws_region}:\${local.account_id}:secret:opscrew/\${var.app_name}/\${var.environment}/app-env-??????`;

/** The HCL ARN of the release command's separate DB owner Secrets Manager secret (ADR 0037). */
const HCL_RELEASE_DB_SECRET_ARN = `arn:\${local.partition}:secretsmanager:\${var.aws_region}:\${local.account_id}:secret:opscrew/\${var.app_name}/\${var.environment}/release-db-??????`;

/** The Secrets Manager secret holding the release command's database owner variables (ADR 0037). */
export function awsReleaseDbSecretName(appName: string, environment: string): string {
  return `opscrew/${appName}/${environment}/release-db`;
}

/** Whether `name` is a database URL or credential env variable overridden by the release owner login. */
export function isAwsDatabaseSecretName(name: string): boolean {
  return /^(?:DATABASE_URL|POSTGRES(?:QL)?_URL|DB_URL|DATABASE_USER|DB_USER|PGUSER|POSTGRES_USER|DATABASE_PASSWORD|DB_PASSWORD|PGPASSWORD|POSTGRES_PASSWORD)$/i.test(
    name,
  );
}

/** The HCL ARN of the app's SSM parameter `name`. */
export function hclParameterArn(name: string): string {
  return `arn:\${local.partition}:ssm:\${var.aws_region}:\${local.account_id}:parameter/opscrew/\${var.app_name}/\${var.environment}/${name}`;
}

/** The HCL ARN of the release command's separate DB owner SSM parameter `name` (ADR 0037). */
export function hclReleaseParameterArn(name: string): string {
  return `arn:\${local.partition}:ssm:\${var.aws_region}:\${local.account_id}:parameter/opscrew/\${var.app_name}/\${var.environment}/release/${name}`;
}

/** An IAM statement in HCL: `actions` on the quoted `resources`. */
function hclStatement(sid: string, actions: readonly string[], resources: readonly string[]) {
  const list = (items: readonly string[], indent: string) =>
    items.length === 1
      ? `["${items[0]}"]`
      : `[\n${items.map((item) => `${indent}  "${item}"`).join(",\n")}\n${indent}]`;
  const attrs: Array<[string, string]> = [
    ["Sid", `"${sid}"`],
    ["Effect", '"Allow"'],
    ["Action", list(actions, "        ")],
    ["Resource", list(resources, "        ")],
  ];
  // As `tofu fmt`: the `=` of the one-line attributes before a multi-line one line up.
  const multi = attrs.findIndex(([, value]) => value.includes("\n"));
  const aligned = multi < 0 ? attrs : attrs.slice(0, multi);
  const width = Math.max(...aligned.map(([key]) => key.length));
  const lines = attrs.map(
    ([key, value], i) => `        ${i < aligned.length ? key.padEnd(width) : key} = ${value}`,
  );
  return `      {\n${lines.join("\n")}\n      }`;
}

/**
 * The IAM statement that reads the app's secret values, and nothing else: `ssm:GetParameters`
 * (and `GetParameter`, for an app reading one) on exactly its parameters, or
 * `secretsmanager:GetSecretValue` on its one secret. Both stores' default AWS managed keys need no
 * `kms:Decrypt` grant. Built from locals, so OpenTofu knows it at plan time.
 */
export function hclSecretsReadStatement(secrets: AwsAppSecrets, sid: string): string {
  return secrets.store === "secrets-manager"
    ? hclStatement(sid, ["secretsmanager:GetSecretValue"], [HCL_SECRET_ARN])
    : hclStatement(
        sid,
        ["ssm:GetParameter", "ssm:GetParameters"],
        secrets.names.map(hclParameterArn),
      );
}

/**
 * The IAM statement that reads the Secrets Manager secret's metadata (its full ARN), no value:
 * the ECS deploy names the secret by its full ARN in the task definition it registers.
 */
export function hclSecretDescribeStatement(sid: string): string {
  return hclStatement(sid, ["secretsmanager:DescribeSecret"], [HCL_SECRET_ARN]);
}

/**
 * The IAM statement for the release command's execution role (ADR 0037 on `ec2-ebs-postgres`):
 * reads the app's own secrets plus the dedicated release DB owner secret(s). The web/worker task
 * execution role never gets access to the release DB owner secret(s).
 */
export function hclReleaseSecretsReadStatement(
  secrets: AwsAppSecrets,
  releaseDbNames: readonly string[],
  sid: string,
): string {
  return secrets.store === "secrets-manager"
    ? hclStatement(
        sid,
        ["secretsmanager:GetSecretValue"],
        [HCL_SECRET_ARN, HCL_RELEASE_DB_SECRET_ARN],
      )
    : hclStatement(
        sid,
        ["ssm:GetParameter", "ssm:GetParameters"],
        [...secrets.names.map(hclParameterArn), ...releaseDbNames.map(hclReleaseParameterArn)],
      );
}

/**
 * The IAM statement allowing the deploy role to read the metadata (full ARN) of the separate
 * release DB owner secret when using the Secrets Manager bundle.
 */
export function hclReleaseSecretDescribeStatement(sid: string): string {
  return hclStatement(sid, ["secretsmanager:DescribeSecret"], [HCL_RELEASE_DB_SECRET_ARN]);
}
