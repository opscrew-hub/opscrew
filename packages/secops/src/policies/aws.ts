/**
 * Deterministic AWS static policy checks on OpenTofu/Terraform plan JSON (Feature 034, T3406,
 * ADR 0040 D11). Because `floci` does not enforce runtime IAM authorization, these checks
 * deterministically enforce least privilege, strict GitHub OIDC trust policies, private databases,
 * per-bucket S3 Block Public Access + encryption at rest, secrets-out-of-state, CloudWatch log
 * retention (blocking), open-port security group rules, and no ACM Private CA before any apply.
 *
 * Fail-closed rule (Blocker #4): when `policy` or `assume_role_policy` is marked unknown in
 * `after_unknown` (`r.unknown`), we never silently pass — we inspect `configuration` references if
 * present or fail closed so an unknown policy cannot smuggle wildcards past the gate.
 */
import type { PlannedResourceJson, PolicyResult, Severity } from "@opscrew/contracts";
import { isRecord } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { hclResourceBodies } from "./hcl-blocks";
import { type PlanKind, plannedResources } from "./plan";
import { configResourceExpressions } from "./plan-json";

const DANGEROUS_MANAGED_POLICIES = [
  "AdministratorAccess",
  "PowerUserAccess",
  "IAMFullAccess",
  "FullAccess",
];

const SENSITIVE_DB_AND_SSH_PORTS = new Set([22, 3306, 5432, 6379, 27017]);
/** Files of more than one bucket: a wildcard in the bucket's own name. */
const SEVERAL_BUCKETS = /^arn:[^:]*:s3:::[^/]*[*?]/;
const OPEN_CIDRS = new Set(["0.0.0.0/0", "::/0"]);

/**
 * AWS IAM actions that AWS itself requires `Resource: "*"` for (no resource-level ARN exists in
 * AWS IAM): ECR auth token and the minimal SSM Agent / EC2Messages / SSMMessages control channel
 * actions (explicitly NEVER `ssm:GetParameter*`, `ssm:PutParameter`, or `ssm:SendCommand`).
 */
const STAR_RESOURCE_ALLOWED_ACTIONS = new Set([
  "ecr:GetAuthorizationToken",
  "ssm:UpdateInstanceInformation",
  "ssmmessages:CreateControlChannel",
  "ssmmessages:CreateDataChannel",
  "ssmmessages:OpenControlChannel",
  "ssmmessages:OpenDataChannel",
  "ec2messages:AcknowledgeMessage",
  "ec2messages:DeleteMessage",
  "ec2messages:FailMessage",
  "ec2messages:GetEndpoint",
  "ec2messages:GetMessages",
  "ec2messages:SendReply",
]);

function policy(
  policyId: string,
  title: string,
  severity: Severity,
  passed: boolean,
  message: string,
  resource?: string,
): PolicyResult {
  return { policyId, title, severity, passed, message, ...(resource ? { resource } : {}) };
}

function parseJsonDoc(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function statementsOf(doc: Record<string, unknown> | undefined): Record<string, unknown>[] {
  if (doc === undefined) return [];
  const raw = doc.Statement;
  if (Array.isArray(raw)) return raw.filter(isRecord);
  if (isRecord(raw)) return [raw];
  return [];
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  return [];
}

function checkPolicyStatementsForWildcards(doc: Record<string, unknown>): string | undefined {
  for (const stmt of statementsOf(doc)) {
    if (stmt.Effect !== "Allow") continue;
    const actions = stringList(stmt.Action);
    const res = stringList(stmt.Resource);
    const hasStarAction = actions.some((a) => a === "*" || a.endsWith(":*"));
    const hasStarResource = res.includes("*");
    // Only exact AWS actions that lack resource-level ARN support (e.g. ecr:GetAuthorizationToken
    // and the minimal SSM agent channel actions) may use Resource: "*".
    const allStarResourceAllowed =
      actions.length > 0 &&
      actions.every((a) => STAR_RESOURCE_ALLOWED_ACTIONS.has(a)) &&
      hasStarResource;
    if (hasStarAction || (hasStarResource && !allStarResourceAllowed)) {
      return `Statement "${String(stmt.Sid ?? "unnamed")}" allows broad wildcard Action/Resource (${actions.join(", ")} on ${res.join(", ")}).`;
    }
    const buckets = res.filter((one) => SEVERAL_BUCKETS.test(one));
    if (buckets.length > 0) {
      return `Statement "${String(stmt.Sid ?? "unnamed")}" reaches more than one S3 bucket (${buckets.join(", ")}).`;
    }
  }
  return undefined;
}

/** Checks IAM inline policies, standalone policies, user policies, inline_policy blocks, and managed policy attachments. */
function checkIamLeastPrivilege(resources: readonly PlannedResourceJson[]): PolicyResult[] {
  const out: PolicyResult[] = [];
  for (const r of resources) {
    if (
      r.type === "aws_iam_role_policy" ||
      r.type === "aws_iam_user_policy" ||
      r.type === "aws_iam_policy"
    ) {
      const isUnknown = r.unknown?.policy === true;
      const doc = parseJsonDoc(r.values.policy);
      if (isUnknown || doc === undefined) {
        out.push(
          policy(
            "aws-iam-least-privilege",
            "AWS IAM deploy/task policy follows least privilege",
            "high",
            false,
            `${r.address} has an unknown or unparseable IAM policy at plan time (fail-closed: cannot verify zero wildcards before apply).`,
            r.address,
          ),
        );
        continue;
      }
      const wildcardViolation = checkPolicyStatementsForWildcards(doc);
      out.push(
        policy(
          "aws-iam-least-privilege",
          "AWS IAM deploy/task policy follows least privilege",
          "high",
          wildcardViolation === undefined,
          wildcardViolation ?? `${r.address} scopes actions and resources without wildcards.`,
          r.address,
        ),
      );
    }

    if (r.type === "aws_iam_role" && Array.isArray(r.values.inline_policy)) {
      for (const inline of r.values.inline_policy) {
        if (!isRecord(inline)) continue;
        const doc = parseJsonDoc(inline.policy);
        if (doc === undefined) {
          out.push(
            policy(
              "aws-iam-least-privilege",
              "AWS IAM inline role policy follows least privilege",
              "high",
              false,
              `${r.address} has an unknown or unparseable inline_policy "${String(inline.name ?? "unnamed")}".`,
              r.address,
            ),
          );
          continue;
        }
        const violation = checkPolicyStatementsForWildcards(doc);
        out.push(
          policy(
            "aws-iam-least-privilege",
            "AWS IAM inline role policy follows least privilege",
            "high",
            violation === undefined,
            violation ??
              `${r.address} inline_policy scopes actions and resources without wildcards.`,
            r.address,
          ),
        );
      }
    }

    if (r.type === "aws_iam_role_policy_attachment") {
      const arn = typeof r.values.policy_arn === "string" ? r.values.policy_arn : "";
      const role = typeof r.values.role === "string" ? r.values.role : "";
      const isUnknown = r.unknown?.policy_arn === true;
      const dangerous = DANGEROUS_MANAGED_POLICIES.find(
        (suffix) => arn.endsWith(`/${suffix}`) || arn.includes(suffix),
      );
      // AmazonSSMManagedInstanceCore grants ssm:GetParameter on * across the whole account (B9).
      const broadSsmOnDb =
        arn.endsWith("/AmazonSSMManagedInstanceCore") &&
        (r.address.includes("db") || role.endsWith("-db-host"));
      if (isUnknown || dangerous !== undefined || broadSsmOnDb) {
        out.push(
          policy(
            "aws-iam-least-privilege",
            "AWS IAM role does not attach overly broad managed policies",
            "critical",
            false,
            isUnknown
              ? `${r.address} attaches an unknown policy_arn at plan time (fail-closed).`
              : broadSsmOnDb
                ? `${r.address} attaches AmazonSSMManagedInstanceCore to a database role, which grants ssm:GetParameter on every parameter in the account; use a least-privilege inline policy scoped to this app's single SSM parameter instead.`
                : `${r.address} attaches broad managed policy "${arn}" (${dangerous}); replace with a least-privilege custom policy.`,
            r.address,
          ),
        );
      }
    }
  }
  return out;
}

/** Checks GitHub Actions OIDC assume-role trust policies for strict `StringEquals` and zero wildcards. */
function checkOidcTrust(resources: readonly PlannedResourceJson[]): PolicyResult[] {
  const out: PolicyResult[] = [];
  for (const r of resources) {
    if (r.type !== "aws_iam_role") continue;
    const isUnknown = r.unknown?.assume_role_policy === true;
    const doc = parseJsonDoc(r.values.assume_role_policy);
    if (isUnknown || (r.values.assume_role_policy !== undefined && doc === undefined)) {
      out.push(
        policy(
          "aws-oidc-strict-sub",
          "GitHub Actions OIDC role pins aud and exact sub without wildcards",
          "critical",
          false,
          `${r.address} has an unknown or unparseable assume_role_policy at plan time (fail-closed: cannot verify OIDC StringEquals/sub before apply).`,
          r.address,
        ),
      );
      continue;
    }
    const oidcStmts = statementsOf(doc).filter((s) => s.Action === "sts:AssumeRoleWithWebIdentity");
    if (oidcStmts.length === 0) continue;

    let violation: string | undefined;
    for (const stmt of oidcStmts) {
      const cond = isRecord(stmt.Condition) ? stmt.Condition : undefined;
      if (cond !== undefined && "StringLike" in cond) {
        violation = "OIDC trust policy uses StringLike instead of strict StringEquals.";
        break;
      }
      const eq = cond !== undefined && isRecord(cond.StringEquals) ? cond.StringEquals : undefined;
      const aud = eq?.["token.actions.githubusercontent.com:aud"];
      const sub = eq?.["token.actions.githubusercontent.com:sub"];
      if (aud !== "sts.amazonaws.com") {
        violation =
          'OIDC trust policy must constrain token.actions.githubusercontent.com:aud to "sts.amazonaws.com".';
        break;
      }
      if (typeof sub !== "string" || !sub.startsWith("repo:") || sub.includes("*")) {
        violation = `OIDC trust policy must pin token.actions.githubusercontent.com:sub to one repo/environment without wildcards (got ${String(sub)}).`;
        break;
      }
    }
    out.push(
      policy(
        "aws-oidc-strict-sub",
        "GitHub Actions OIDC role pins aud and exact sub without wildcards",
        "critical",
        violation === undefined,
        violation ??
          `${r.address} pins aud=sts.amazonaws.com and an exact wildcard-free sub claim.`,
        r.address,
      ),
    );
  }
  return out;
}

/** Checks RDS/Aurora instances and cluster instances for private placement, encryption at rest, and zero plaintext master_password. */
function checkDatabases(
  resources: readonly PlannedResourceJson[],
  configExprs: ReadonlyMap<string, Record<string, unknown>>,
  deployPlan: DeployPlan,
): PolicyResult[] {
  const out: PolicyResult[] = [];
  const allowPublic =
    deployPlan.target.provider === "aws" && deployPlan.target.guardrails.privateDatabase === false;
  const allowUnencrypted =
    deployPlan.target.provider === "aws" && deployPlan.target.guardrails.encryptionAtRest === false;

  for (const r of resources) {
    if (
      r.type !== "aws_db_instance" &&
      r.type !== "aws_rds_cluster" &&
      r.type !== "aws_rds_cluster_instance"
    ) {
      continue;
    }
    if (r.type === "aws_db_instance") {
      const isPublic = r.values.publicly_accessible === true;
      out.push(
        policy(
          "aws-rds-private",
          "RDS instance is not publicly accessible",
          "critical",
          !isPublic || allowPublic,
          !isPublic
            ? `${r.address} sets publicly_accessible = false.`
            : allowPublic
              ? `${r.address} is publicly accessible under a recorded guardrail exception.`
              : `${r.address} sets publicly_accessible = true without a recorded guardrail exception.`,
          r.address,
        ),
      );
    }
    if (r.type === "aws_rds_cluster_instance") {
      const pubUnknown = r.unknown?.publicly_accessible === true;
      const isPrivate = !pubUnknown && r.values.publicly_accessible === false;
      const allowedPublic = !pubUnknown && r.values.publicly_accessible === true && allowPublic;
      out.push(
        policy(
          "aws-rds-private",
          "Aurora cluster instance is not publicly accessible",
          "critical",
          isPrivate || allowedPublic,
          isPrivate
            ? `${r.address} sets publicly_accessible = false.`
            : allowedPublic
              ? `${r.address} is publicly accessible under a recorded guardrail exception.`
              : `${r.address} must set publicly_accessible = false at plan time (fail-closed: got ${pubUnknown ? "unknown" : String(r.values.publicly_accessible)}).`,
          r.address,
        ),
      );
    }
    if (r.type === "aws_db_instance" || r.type === "aws_rds_cluster") {
      const encUnknown = r.unknown?.storage_encrypted === true;
      const encrypted = !encUnknown && r.values.storage_encrypted === true;
      const allowedUnencrypted =
        !encUnknown && r.values.storage_encrypted === false && allowUnencrypted;
      out.push(
        policy(
          "aws-storage-encrypted-private",
          "Database storage is encrypted at rest",
          "high",
          encrypted || allowedUnencrypted,
          encrypted
            ? `${r.address} enables storage_encrypted = true.`
            : allowedUnencrypted
              ? `${r.address} disables storage encryption under a recorded guardrail exception.`
              : `${r.address} must enable storage_encrypted = true at plan time (fail-closed: got ${encUnknown ? "unknown" : String(r.values.storage_encrypted)}).`,
          r.address,
        ),
      );

      // Fail closed if plaintext master_password is supplied in plan values or HCL configuration.
      const hasMasterPasswordValue =
        typeof r.values.master_password === "string" && r.values.master_password.length > 0;
      const hasMasterPasswordExpr = configExprs.get(r.address)?.master_password !== undefined;
      if (hasMasterPasswordValue || hasMasterPasswordExpr) {
        out.push(
          policy(
            "aws-no-secret-in-state",
            "No plaintext master_password in Terraform plan/state",
            "critical",
            false,
            `${r.address} sets master_password in Terraform, which persists plaintext in .tfstate (Constitution IV); use manage_master_user_password = true and set the password out-of-band via OpsCrew's AWS connector.`,
            r.address,
          ),
        );
      }
    }
  }
  return out;
}

/**
 * Checks Wave 3 Aurora Serverless v2 cluster parameter groups for mandatory TLS enforcement
 * (`rds.force_ssl = "1"` for PostgreSQL; `require_secure_transport = "ON"` for MySQL).
 * Fails closed when an `aws_rds_cluster` lacks a matching TLS-enforcing cluster parameter group
 * or when any `aws_rds_cluster_parameter_group` omits/disables TLS.
 */
function checkAuroraClusters(
  resources: readonly PlannedResourceJson[],
  configExprs: ReadonlyMap<string, Record<string, unknown>>,
): PolicyResult[] {
  const out: PolicyResult[] = [];
  const paramGroups = resources.filter((r) => r.type === "aws_rds_cluster_parameter_group");
  const clusters = resources.filter((r) => r.type === "aws_rds_cluster");

  const requiredTlsParam = (
    engineOrFamily: unknown,
  ):
    | { readonly name: string; readonly check: (val: string) => boolean; readonly expected: string }
    | undefined => {
    if (typeof engineOrFamily !== "string") return undefined;
    const lower = engineOrFamily.toLowerCase();
    if (lower.includes("postgres")) {
      return {
        name: "rds.force_ssl",
        check: (v) => v.trim() === "1" || v.trim().toLowerCase() === "on",
        expected: 'rds.force_ssl = "1"',
      };
    }
    if (lower.includes("mysql")) {
      return {
        name: "require_secure_transport",
        check: (v) => v.trim().toUpperCase() === "ON" || v.trim() === "1",
        expected: 'require_secure_transport = "ON"',
      };
    }
    return undefined;
  };

  const groupEnforcesTls = (
    pg: PlannedResourceJson,
    req: NonNullable<ReturnType<typeof requiredTlsParam>>,
  ): boolean => {
    if (pg.unknown?.parameter === true) return false;
    const params = records(pg.values.parameter);
    return params.some(
      (p) =>
        typeof p.name === "string" &&
        p.name === req.name &&
        typeof p.value === "string" &&
        req.check(p.value),
    );
  };

  const checkedGroupAddresses = new Set<string>();
  for (const cluster of clusters) {
    const req = requiredTlsParam(cluster.values.engine);
    if (req === undefined) {
      out.push(
        policy(
          "aws-aurora-tls-enforced",
          "Aurora cluster enforces TLS via aws_rds_cluster_parameter_group",
          "critical",
          false,
          `${cluster.address} has an unknown or unsupported engine (${String(cluster.values.engine)}) so TLS parameter enforcement cannot be verified (fail-closed).`,
          cluster.address,
        ),
      );
      continue;
    }
    const groupName =
      typeof cluster.values.db_cluster_parameter_group_name === "string"
        ? cluster.values.db_cluster_parameter_group_name
        : undefined;
    const refs = referencedAddresses(
      configExprs.get(cluster.address),
      "db_cluster_parameter_group_name",
    ).map((ref) => ref.replace(/\.name$/, ""));
    const matching = paramGroups.find(
      (pg) =>
        refs.includes(pg.address) ||
        (groupName !== undefined &&
          typeof pg.values.name === "string" &&
          pg.values.name === groupName),
    );
    if (matching !== undefined) checkedGroupAddresses.add(matching.address);
    const enforced = matching !== undefined && groupEnforcesTls(matching, req);
    out.push(
      policy(
        "aws-aurora-tls-enforced",
        "Aurora cluster enforces TLS via aws_rds_cluster_parameter_group",
        "critical",
        enforced,
        enforced
          ? `${cluster.address} enforces TLS (${req.expected}) via ${matching.address}.`
          : matching === undefined
            ? `${cluster.address} does not attach an aws_rds_cluster_parameter_group enforcing ${req.expected} (fail-closed).`
            : `${matching.address} attached to ${cluster.address} does not enforce ${req.expected} (fail-closed).`,
        cluster.address,
      ),
    );
  }

  for (const pg of paramGroups) {
    if (checkedGroupAddresses.has(pg.address)) continue;
    const req = requiredTlsParam(pg.values.family);
    if (req === undefined) continue;
    const enforced = groupEnforcesTls(pg, req);
    out.push(
      policy(
        "aws-aurora-tls-enforced",
        "Aurora cluster parameter group enforces TLS",
        "critical",
        enforced,
        enforced
          ? `${pg.address} enforces TLS (${req.expected}).`
          : `${pg.address} (${String(pg.values.family)}) does not enforce ${req.expected} (fail-closed).`,
        pg.address,
      ),
    );
  }

  return out;
}

/** Checks whether a companion S3 resource (BPA or SSE) targets `bucket`. */
function targetsBucket(
  companion: PlannedResourceJson,
  bucket: PlannedResourceJson,
  configExprs: ReadonlyMap<string, Record<string, unknown>>,
): boolean {
  // 1. Direct bucket name/id match when known in planned values.
  const bucketVal = typeof bucket.values.bucket === "string" ? bucket.values.bucket : undefined;
  const bucketId = typeof bucket.values.id === "string" ? bucket.values.id : undefined;
  const refBucket =
    typeof companion.values.bucket === "string" ? companion.values.bucket : undefined;
  if (refBucket !== undefined && (refBucket === bucketVal || refBucket === bucketId)) {
    return true;
  }
  // 2. Terraform configuration reference match (`bucket = aws_s3_bucket.<name>.id`).
  const expr = configExprs.get(companion.address);
  const bucketExpr = expr !== undefined && isRecord(expr.bucket) ? expr.bucket : undefined;
  const refs = Array.isArray(bucketExpr?.references) ? bucketExpr.references : [];
  if (
    refs.some(
      (ref) =>
        typeof ref === "string" && (ref === bucket.address || ref.startsWith(`${bucket.address}.`)),
    )
  ) {
    return true;
  }
  // 3. Matching resource label fallback (`aws_s3_bucket.<name>` <-> `aws_s3_bucket_* .<name>`).
  const bucketName = bucket.address.split(".").pop();
  const compName = companion.address.split(".").pop();
  return (
    bucketName !== undefined &&
    compName !== undefined &&
    bucketName === compName &&
    refBucket === undefined
  );
}

/** Checks per-bucket S3 BPA + encryption, secrets-out-of-state, CloudWatch retention (high), and no Private CA. */
function checkStorageAndSecrets(
  resources: readonly PlannedResourceJson[],
  configExprs: ReadonlyMap<string, Record<string, unknown>>,
  deployPlan: DeployPlan,
): PolicyResult[] {
  const out: PolicyResult[] = [];
  const buckets = resources.filter((r) => r.type === "aws_s3_bucket");
  const blocks = resources.filter((r) => r.type === "aws_s3_bucket_public_access_block");
  const encryptions = resources.filter(
    (r) => r.type === "aws_s3_bucket_server_side_encryption_configuration",
  );
  const allowUnencrypted =
    deployPlan.target.provider === "aws" && deployPlan.target.guardrails.encryptionAtRest === false;

  for (const bucket of buckets) {
    const matchingBpa = blocks.find(
      (b) =>
        targetsBucket(b, bucket, configExprs) &&
        b.values.block_public_acls === true &&
        b.values.block_public_policy === true &&
        b.values.ignore_public_acls === true &&
        b.values.restrict_public_buckets === true,
    );
    out.push(
      policy(
        "aws-storage-encrypted-private",
        "S3 bucket enables all four Block Public Access controls",
        "critical",
        matchingBpa !== undefined,
        matchingBpa !== undefined
          ? `${bucket.address} is protected by ${matchingBpa.address} with all four Block Public Access flags enabled.`
          : `${bucket.address} lacks a matching aws_s3_bucket_public_access_block enabling all four public-access blocks.`,
        bucket.address,
      ),
    );

    const matchingSse = encryptions.find((e) => targetsBucket(e, bucket, configExprs));
    out.push(
      policy(
        "aws-storage-encrypted-private",
        "S3 bucket enables server-side encryption at rest",
        "high",
        matchingSse !== undefined || allowUnencrypted,
        matchingSse !== undefined
          ? `${bucket.address} enables server-side encryption via ${matchingSse.address}.`
          : allowUnencrypted
            ? `${bucket.address} disables S3 encryption under a recorded guardrail exception.`
            : `${bucket.address} lacks a matching aws_s3_bucket_server_side_encryption_configuration.`,
        bucket.address,
      ),
    );
  }

  for (const r of resources) {
    if (r.type === "aws_secretsmanager_secret_version") {
      out.push(
        policy(
          "aws-no-secret-in-state",
          "No plaintext secret values stored in Terraform state",
          "critical",
          false,
          `${r.address} writes a Secrets Manager value via Terraform, which persists plaintext in .tfstate; populate secret values out-of-band via OpsCrew's AWS connector.`,
          r.address,
        ),
      );
    }
    if (
      r.type === "aws_ssm_parameter" &&
      r.values.type === "SecureString" &&
      typeof r.values.value === "string" &&
      r.values.value.length > 0
    ) {
      out.push(
        policy(
          "aws-no-secret-in-state",
          "No plaintext SecureString values stored in Terraform state",
          "critical",
          false,
          `${r.address} embeds a SecureString value in Terraform, which persists plaintext in .tfstate; write values out-of-band via OpsCrew's AWS connector.`,
          r.address,
        ),
      );
    }
    if (r.type === "aws_cloudwatch_log_group") {
      const days = typeof r.values.retention_in_days === "number" ? r.values.retention_in_days : 0;
      out.push(
        policy(
          "aws-cloudwatch-retention",
          "CloudWatch Log Group sets explicit retention_in_days",
          "high",
          days > 0,
          days > 0
            ? `${r.address} sets retention_in_days = ${days}.`
            : `${r.address} omits retention_in_days (Never Expire accumulates unbounded log storage costs; ADR 0040 D6 requires explicit retention).`,
          r.address,
        ),
      );
    }
    if (r.type === "aws_acmpca_certificate_authority") {
      out.push(
        policy(
          "aws-no-private-ca",
          "No unintended ACM Private CA ($400/mo)",
          "high",
          false,
          `${r.address} provisions an ACM Private CA (~$400/mo); use free public ACM certificates instead.`,
          r.address,
        ),
      );
    }
  }
  return out;
}

/**
 * Whether an ingress rule open to the internet is the SSH the plan allows (#87): on an
 * `ec2-compose` target only (deployed over SSH, as OpsCrew's servers are), TCP port 22 alone, and
 * every open range it admits listed in the plan's `security.sshAllowedCidrs`.
 */
function sshOpenAsPlanned(
  deployPlan: DeployPlan,
  rule: { protocol: unknown; fromPort: unknown; toPort: unknown; openCidrs: readonly string[] },
  isDbSecurityGroup = false,
): boolean {
  if (isDbSecurityGroup) return false;
  const { target } = deployPlan;
  if (target.provider !== "aws" || target.compute !== "ec2-compose") return false;
  if (rule.protocol !== "tcp" || rule.fromPort !== 22 || rule.toPort !== 22) return false;
  const allowed = deployPlan.security?.sshAllowedCidrs ?? [];
  return rule.openCidrs.every((cidr) => allowed.includes(cidr));
}

/** The passing result for SSH open as the plan allows, worded as servers' `ssh-not-public`. */
function sshAsPlannedResult(address: string, openCidrs: readonly string[]): PolicyResult {
  return policy(
    "ssh-not-public",
    "SSH is open only as planned",
    "high",
    true,
    `${address}: SSH (port 22) is open to the internet as the plan allows; only key logins are accepted (${openCidrs.join(", ")}).`,
    address,
  );
}

/**
 * Checks AWS security groups for publicly exposed DB/cache/SSH ports (`0.0.0.0/0` or `::/0`),
 * except ec2-compose's SSH where the plan allows it ({@link sshOpenAsPlanned}).
 * `aws_security_group.db` is never allowed to admit any port from `0.0.0.0/0` or `::/0`.
 */
function checkSecurityGroups(
  resources: readonly PlannedResourceJson[],
  configExprs: ReadonlyMap<string, Record<string, unknown>>,
  deployPlan: DeployPlan,
): PolicyResult[] {
  const out: PolicyResult[] = [];
  const portHitsSensitive = (fromPort: number, toPort: number): number | undefined => {
    for (const p of SENSITIVE_DB_AND_SSH_PORTS) {
      if (fromPort <= p && p <= toPort) return p;
    }
    return undefined;
  };
  const dbSgIds = new Set(
    resources
      .filter((r) => r.type === "aws_security_group" && r.address === "aws_security_group.db")
      .flatMap((r) => (typeof r.values.id === "string" ? [r.values.id] : [])),
  );
  const targetsDbSg = (r: PlannedResourceJson): boolean => {
    if (r.address === "aws_security_group.db") return true;
    if (typeof r.values.security_group_id === "string" && dbSgIds.has(r.values.security_group_id)) {
      return true;
    }
    return referencedAddresses(configExprs.get(r.address), "security_group_id").includes(
      "aws_security_group.db",
    );
  };

  for (const r of resources) {
    if (r.type === "aws_security_group" && Array.isArray(r.values.ingress)) {
      const isDbSg = targetsDbSg(r);
      for (const rule of r.values.ingress) {
        if (!isRecord(rule)) continue;
        const cidrs = [...stringList(rule.cidr_blocks), ...stringList(rule.ipv6_cidr_blocks)];
        if (!cidrs.some((c) => OPEN_CIDRS.has(c))) continue;
        const fromPort = typeof rule.from_port === "number" ? rule.from_port : 0;
        const toPort = typeof rule.to_port === "number" ? rule.to_port : 65535;
        const exposed =
          rule.protocol === "-1"
            ? 5432
            : (portHitsSensitive(fromPort, toPort) ?? (isDbSg ? fromPort : undefined));
        const openCidrs = cidrs.filter((c) => OPEN_CIDRS.has(c));
        const ssh = {
          protocol: rule.protocol,
          fromPort: rule.from_port,
          toPort: rule.to_port,
          openCidrs,
        };
        if (exposed !== undefined && sshOpenAsPlanned(deployPlan, ssh, isDbSg)) {
          out.push(sshAsPlannedResult(r.address, openCidrs));
        } else if (exposed !== undefined) {
          out.push(
            policy(
              "aws-sg-no-open-sensitive-ports",
              "AWS security group does not expose database/cache/SSH ports to the internet",
              "critical",
              false,
              `${r.address} exposes port ${exposed} (range ${fromPort}-${toPort}) to ${openCidrs.join(", ")}.`,
              r.address,
            ),
          );
        }
      }
    }
    if (
      (r.type === "aws_security_group_rule" && r.values.type === "ingress") ||
      r.type === "aws_vpc_security_group_ingress_rule"
    ) {
      const isDbSg = targetsDbSg(r);
      const cidrs = [
        ...stringList(r.values.cidr_blocks),
        ...stringList(r.values.ipv6_cidr_blocks),
        ...(typeof r.values.cidr_ipv4 === "string" ? [r.values.cidr_ipv4] : []),
        ...(typeof r.values.cidr_ipv6 === "string" ? [r.values.cidr_ipv6] : []),
      ];
      if (!cidrs.some((c) => OPEN_CIDRS.has(c))) continue;
      const fromPort = typeof r.values.from_port === "number" ? r.values.from_port : 0;
      const toPort = typeof r.values.to_port === "number" ? r.values.to_port : 65535;
      const proto = r.values.protocol ?? r.values.ip_protocol;
      const exposed =
        proto === "-1"
          ? 5432
          : (portHitsSensitive(fromPort, toPort) ?? (isDbSg ? fromPort : undefined));
      const openCidrs = cidrs.filter((c) => OPEN_CIDRS.has(c));
      const ssh = {
        protocol: proto,
        fromPort: r.values.from_port,
        toPort: r.values.to_port,
        openCidrs,
      };
      if (exposed !== undefined && sshOpenAsPlanned(deployPlan, ssh, isDbSg)) {
        out.push(sshAsPlannedResult(r.address, openCidrs));
      } else if (exposed !== undefined) {
        out.push(
          policy(
            "aws-sg-no-open-sensitive-ports",
            "AWS security group rule does not expose database/cache/SSH ports to the internet",
            "critical",
            false,
            `${r.address} exposes port ${exposed} (range ${fromPort}-${toPort}) to ${openCidrs.join(", ")}.`,
            r.address,
          ),
        );
      }
    }
  }
  return out;
}

const AUTOSCALE_FORBIDDEN_PREFIXES = ["application-autoscaling:", "autoscaling:"];

/**
 * Checks ECS Application Auto Scaling bounds, scale-in approval alignment, and deploy-role
 * isolation (Feature 058, ADR 0042 D11).
 *
 * - Every `aws_appautoscaling_target` must have known integer bounds (`1 <= min < max`).
 * - Every `aws_appautoscaling_policy` must use `TargetTrackingScaling` with a positive target,
 *   non-negative cooldowns, and `disable_scale_in = true` unless the plan explicitly authorizes
 *   `compute.config.allowScaleInRemoval === true`.
 * - Deploy role policies must never grant `application-autoscaling:*` or `autoscaling:*`
 *   permissions so CI cannot alter the scaling bounds or scalable target.
 */
function checkEcsAutoscale(
  resources: readonly PlannedResourceJson[],
  deployPlan: DeployPlan,
): PolicyResult[] {
  const out: PolicyResult[] = [];
  const targets = resources.filter((r) => r.type === "aws_appautoscaling_target");
  const policies = resources.filter((r) => r.type === "aws_appautoscaling_policy");

  const planAllowScaleIn =
    deployPlan.target.provider === "aws" &&
    deployPlan.target.components.compute?.config.allowScaleInRemoval === true;

  for (const target of targets) {
    const minUnknown = target.unknown?.min_capacity === true;
    const maxUnknown = target.unknown?.max_capacity === true;
    const min = target.values.min_capacity;
    const max = target.values.max_capacity;
    const namespace = target.values.service_namespace;
    const dimension = target.values.scalable_dimension;

    const validBounds =
      !minUnknown &&
      !maxUnknown &&
      typeof min === "number" &&
      Number.isInteger(min) &&
      typeof max === "number" &&
      Number.isInteger(max) &&
      min >= 1 &&
      max > min;
    const validDimension = namespace !== "ecs" || dimension === "ecs:service:DesiredCount";

    out.push(
      policy(
        "aws-autoscale-bounds",
        "Application Auto Scaling target enforces bounded min/max capacity",
        "high",
        validBounds && validDimension,
        !validBounds
          ? `${target.address} must define known integer bounds with 1 <= min_capacity < max_capacity at plan time (got min=${String(min)}, max=${String(max)}).`
          : !validDimension
            ? `${target.address} uses unexpected scalable_dimension "${String(dimension)}" for ECS (expected "ecs:service:DesiredCount").`
            : `${target.address} bounds ${String(namespace)} scaling to ${min}-${max} tasks.`,
        target.address,
      ),
    );
  }

  for (const scalingPolicy of policies) {
    const policyType = scalingPolicy.values.policy_type;
    const rawConfigs = scalingPolicy.values.target_tracking_scaling_policy_configuration;
    const configs = Array.isArray(rawConfigs)
      ? rawConfigs.filter(isRecord)
      : isRecord(rawConfigs)
        ? [rawConfigs]
        : [];
    const cfg = configs[0];
    const targetValue = cfg?.target_value;
    const disableScaleIn = cfg?.disable_scale_in === true;
    const scaleInCooldown = cfg?.scale_in_cooldown;
    const scaleOutCooldown = cfg?.scale_out_cooldown;

    const validType = policyType === "TargetTrackingScaling" && cfg !== undefined;
    const validTarget =
      typeof targetValue === "number" && Number.isFinite(targetValue) && targetValue > 0;
    const validCooldowns =
      (scaleInCooldown === undefined ||
        (typeof scaleInCooldown === "number" &&
          Number.isInteger(scaleInCooldown) &&
          scaleInCooldown >= 0)) &&
      (scaleOutCooldown === undefined ||
        (typeof scaleOutCooldown === "number" &&
          Number.isInteger(scaleOutCooldown) &&
          scaleOutCooldown >= 0));
    const scaleInAuthorized = disableScaleIn || planAllowScaleIn;

    out.push(
      policy(
        "aws-autoscale-bounds",
        "Application Auto Scaling policy uses target tracking and matches approved scale-in setting",
        "high",
        validType && validTarget && validCooldowns && scaleInAuthorized,
        !validType
          ? `${scalingPolicy.address} must use TargetTrackingScaling with a target_tracking_scaling_policy_configuration block.`
          : !validTarget
            ? `${scalingPolicy.address} must set a positive target_value (got ${String(targetValue)}).`
            : !validCooldowns
              ? `${scalingPolicy.address} must set non-negative integer cooldowns.`
              : !scaleInAuthorized
                ? `${scalingPolicy.address} enables scale-in (disable_scale_in = false), but the plan does not authorize compute.allowScaleInRemoval = true.`
                : `${scalingPolicy.address} tracks target ${targetValue} with scale-in ${disableScaleIn ? "disabled" : "authorized by plan"}.`,
        scalingPolicy.address,
      ),
    );
  }

  if (targets.length === 0 && policies.length === 0) {
    return out;
  }

  // ADR 0042 D11: when ECS Application Auto Scaling is present, no deploy role policy may grant
  // application-autoscaling:* or autoscaling:* permissions.
  const oidcRoleNames = new Set<string>();
  for (const r of resources) {
    if (r.type !== "aws_iam_role") continue;
    const doc = parseJsonDoc(r.values.assume_role_policy);
    const isOidc = statementsOf(doc).some((s) => s.Action === "sts:AssumeRoleWithWebIdentity");
    const name = typeof r.values.name === "string" ? r.values.name : "";
    if (isOidc || /deploy/i.test(r.address) || /deploy/i.test(name)) {
      if (name !== "") oidcRoleNames.add(name);
      oidcRoleNames.add(r.address);
    }
  }

  const isDeployPolicy = (r: PlannedResourceJson): boolean => {
    if (/deploy/i.test(r.address)) return true;
    const role = typeof r.values.role === "string" ? r.values.role : "";
    const name = typeof r.values.name === "string" ? r.values.name : "";
    return oidcRoleNames.has(role) || /deploy/i.test(role) || /deploy/i.test(name);
  };

  for (const r of resources) {
    if ((r.type === "aws_iam_role_policy" || r.type === "aws_iam_policy") && isDeployPolicy(r)) {
      const isUnknown = r.unknown?.policy === true;
      const doc = parseJsonDoc(r.values.policy);
      if (isUnknown || doc === undefined) {
        out.push(
          policy(
            "aws-autoscale-deploy-role-isolated",
            "Deploy role cannot alter Application Auto Scaling targets or policies",
            "critical",
            false,
            `${r.address} has an unknown or unparseable IAM policy at plan time (fail-closed: cannot verify zero autoscaling permissions).`,
            r.address,
          ),
        );
        continue;
      }

      const forbidden: string[] = [];
      let grantsUpdateService = false;
      for (const stmt of statementsOf(doc)) {
        if (stmt.Effect !== "Allow") continue;
        for (const action of stringList(stmt.Action)) {
          const lower = action.toLowerCase();
          if (
            lower === "*" ||
            AUTOSCALE_FORBIDDEN_PREFIXES.some((prefix) => lower.startsWith(prefix))
          ) {
            forbidden.push(action);
          }
          if (lower === "ecs:updateservice" || lower === "ecs:*") {
            grantsUpdateService = true;
          }
        }
      }

      out.push(
        policy(
          "aws-autoscale-deploy-role-isolated",
          "Deploy role cannot alter Application Auto Scaling targets or policies",
          "critical",
          forbidden.length === 0,
          forbidden.length === 0
            ? `${r.address} holds no application-autoscaling:* or autoscaling:* permissions.`
            : `${r.address} grants scaling-bound permissions (${forbidden.join(", ")}) to the deploy role; remove them so CI cannot exceed the approved autoscaling bounds.`,
          r.address,
        ),
      );

      if (forbidden.length === 0 && grantsUpdateService) {
        out.push(
          policy(
            "aws-autoscale-deploy-role-updateservice-note",
            "Deploy role holds ecs:UpdateService and can set desiredCount past max",
            "info",
            true,
            `${r.address} grants ecs:UpdateService on the service (required for task-definition rollouts; AWS IAM cannot narrow it to taskDefinition alone), so anyone who can push to the deploy branch, edit the deploy workflow, or use its GitHub environment can set desiredCount past max_capacity and the monthly cap. Application Auto Scaling only lowers an elevated count on a scale-in alarm, and not at all when scale-in is disabled.`,
            r.address,
          ),
        );
      }
    }
  }

  return out;
}

/** CloudFront's managed prefix list for an IPv4 VPC origin (research R8.8). */
const CLOUDFRONT_PREFIX_LIST = "com.amazonaws.global.cloudfront.origin-facing";

/** Records of `value`'s list (a plan's nested blocks are lists of objects). */
function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** The resource addresses an expression of `config` refers to (`aws_x.y.id` read as `aws_x.y`). */
function referencedAddresses(config: Record<string, unknown> | undefined, field: string): string[] {
  const expr = config?.[field];
  const refs = isRecord(expr) ? stringList(expr.references) : [];
  return refs.map((ref) => ref.replace(/\.id$/, ""));
}

/** Whether an ingress (inline or a rule resource) is open to the whole internet, on any port. */
function openToInternet(rule: Record<string, unknown>): boolean {
  return [
    ...stringList(rule.cidr_blocks),
    ...stringList(rule.ipv6_cidr_blocks),
    ...stringList(rule.cidr_ipv4),
    ...stringList(rule.cidr_ipv6),
  ].some((cidr) => OPEN_CIDRS.has(cidr));
}

/**
 * With CloudFront in front of an AWS app (`components.edge.service: cloudfront-acm`), once its
 * distribution is planned, the load balancer is reached only through CloudFront's VPC origin
 * (research R8.8). Each check reads the plan's values (known once the state is refreshed) and its
 * configuration's references (known before the first apply), and fails closed:
 * - `aws-cloudfront-origin-internal`: every load balancer is internal;
 * - `aws-cloudfront-origin-security-group`: the load balancer's security groups admit HTTPS from
 *   CloudFront's managed prefix list and nothing from `0.0.0.0/0` or `::/0`.
 * Before the distribution exists (the certificates aren't issued yet) the app keeps its
 * internet-facing load balancer, and nothing here applies.
 */
function checkCloudFrontOrigin(
  resources: readonly PlannedResourceJson[],
  configExprs: ReadonlyMap<string, Record<string, unknown>>,
  deployPlan: DeployPlan,
): PolicyResult[] {
  const { target } = deployPlan;
  if (target.provider !== "aws" || target.components.edge?.service !== "cloudfront-acm") {
    return [];
  }
  const distributions = resources.filter((r) => r.type === "aws_cloudfront_distribution");
  if (distributions.length === 0) return [];

  if (target.compute === "ec2-compose") {
    const instances = resources.filter((r) => r.type === "aws_instance");
    const groupAddresses = new Set(
      instances.flatMap((r) =>
        referencedAddresses(configExprs.get(r.address), "vpc_security_group_ids"),
      ),
    );
    const groupIds = new Set(instances.flatMap((r) => stringList(r.values.vpc_security_group_ids)));
    const groups = resources.filter(
      (r) =>
        r.type === "aws_security_group" &&
        (groupAddresses.has(r.address) ||
          (typeof r.values.id === "string" && groupIds.has(r.values.id))),
    );
    for (const group of groups) groupAddresses.add(group.address);
    const ofGroups = (r: PlannedResourceJson) =>
      (typeof r.values.security_group_id === "string" &&
        groupIds.has(r.values.security_group_id)) ||
      referencedAddresses(configExprs.get(r.address), "security_group_id").some((a) =>
        groupAddresses.has(a),
      );
    const rules = resources.filter(
      (r) =>
        (r.type === "aws_vpc_security_group_ingress_rule" ||
          (r.type === "aws_security_group_rule" && r.values.type === "ingress")) &&
        ofGroups(r),
    );
    const openWebRule = (rule: Record<string, unknown>): boolean => {
      if (!openToInternet(rule)) return false;
      const openCidrs = [
        ...stringList(rule.cidr_blocks),
        ...stringList(rule.ipv6_cidr_blocks),
        ...stringList(rule.cidr_ipv4),
        ...stringList(rule.cidr_ipv6),
      ].filter((cidr) => OPEN_CIDRS.has(cidr));
      // Planned SSH port 22 from sshAllowedCidrs is allowed; any other open rule (including 80/443) fails closed.
      if (
        sshOpenAsPlanned(deployPlan, {
          protocol: rule.ip_protocol ?? rule.protocol,
          fromPort: rule.from_port,
          toPort: rule.to_port,
          openCidrs,
        })
      ) {
        return false;
      }
      return true;
    };
    const openWeb = [
      ...groups.filter((g) => records(g.values.ingress).some(openWebRule)),
      ...rules.filter((r) => openWebRule(r.values)),
    ];
    const admitsCloudFront = rules.some((r) => {
      const v = r.values;
      if (r.type !== "aws_vpc_security_group_ingress_rule") return false;
      if (v.from_port !== 443 || v.to_port !== 443 || v.ip_protocol !== "tcp") return false;
      return referencedAddresses(configExprs.get(r.address), "prefix_list_id").some((ref) => {
        if (!ref.startsWith("data.aws_ec2_managed_prefix_list.")) return false;
        const name = configExprs.get(ref)?.name;
        return isRecord(name) && name.constant_value === CLOUDFRONT_PREFIX_LIST;
      });
    });

    // Origin header check (T3415): KeyValueStore + associated viewer-request Function attached to
    // the distribution (no custom_header secret in state) + custom_origin_config https-only TLSv1.2.
    const kvsAddresses = new Set(
      resources.filter((r) => r.type === "aws_cloudfront_key_value_store").map((r) => r.address),
    );
    const kvsArns = new Set(
      resources
        .filter(
          (r) => r.type === "aws_cloudfront_key_value_store" && typeof r.values.arn === "string",
        )
        .map((r) => r.values.arn as string),
    );
    const kvsFunctionAddresses = new Set<string>();
    const kvsFunctionArns = new Set<string>();
    for (const r of resources) {
      if (r.type !== "aws_cloudfront_function") continue;
      const assocRefs = referencedAddresses(
        configExprs.get(r.address),
        "key_value_store_associations",
      );
      const assocVals = stringList(r.values.key_value_store_associations);
      const linked =
        assocRefs.some((ref) => kvsAddresses.has(ref.replace(/\.arn$/, ""))) ||
        assocVals.some((arn) => kvsArns.has(arn));
      if (linked) {
        kvsFunctionAddresses.add(r.address);
        if (typeof r.values.arn === "string") kvsFunctionArns.add(r.values.arn);
      }
    }
    const viewerRequestAttached = distributions.every((d) => {
      const behaviors = records(d.values.default_cache_behavior);
      const valAttached = behaviors.some((b) =>
        records(b.function_association).some(
          (fa) =>
            fa.event_type === "viewer-request" &&
            typeof fa.function_arn === "string" &&
            kvsFunctionArns.has(fa.function_arn),
        ),
      );
      const cfgRefs = referencedAddresses(configExprs.get(d.address), "default_cache_behavior");
      const refAttached = cfgRefs.some((ref) =>
        kvsFunctionAddresses.has(ref.replace(/\.arn$/, "")),
      );
      return valAttached || refAttached;
    });
    const hasInlineCustomHeader = distributions.some((d) =>
      records(d.values.origin).some((o) => records(o.custom_header).length > 0),
    );
    const httpsOnlyTls12Origin = distributions.every((d) => {
      const origins = records(d.values.origin);
      if (origins.length === 0) return false;
      return origins.every((o) => {
        const custom = records(o.custom_origin_config);
        if (custom.length === 0) return false;
        return custom.every((c) => {
          if (c.origin_protocol_policy !== "https-only") return false;
          const protocols = stringList(c.origin_ssl_protocols);
          return protocols.length > 0 && protocols.every((p) => p === "TLSv1.2");
        });
      });
    });

    return [
      policy(
        "aws-cloudfront-origin-security-group",
        "The ec2-compose host behind CloudFront admits HTTPS only from CloudFront's prefix list and nothing from the internet",
        "critical",
        instances.length > 0 && admitsCloudFront && openWeb.length === 0,
        instances.length === 0
          ? "No EC2 instance is planned for CloudFront to reach. Run opscrew design again so the infrastructure is rendered with it."
          : openWeb.length > 0
            ? `${openWeb.map((r) => r.address).join(", ")} opens the ec2-compose host web ports to 0.0.0.0/0 or ::/0. Behind CloudFront it admits HTTPS only from CloudFront's managed prefix list; run opscrew design again so it's rendered that way.`
            : admitsCloudFront
              ? "The ec2-compose host admits HTTPS only from CloudFront's managed prefix list."
              : `No HTTPS ingress rule of the ec2-compose host admits CloudFront's managed prefix list (${CLOUDFRONT_PREFIX_LIST}), so CloudFront can't reach the app. Run opscrew design again so the infrastructure is rendered with it.`,
        openWeb[0]?.address,
      ),
      policy(
        "aws-cloudfront-origin-header",
        "CloudFront on ec2-compose injects the origin-verification header from a KeyValueStore over HTTPS (TLSv1.2) with no secret in state",
        "critical",
        kvsAddresses.size > 0 &&
          kvsFunctionAddresses.size > 0 &&
          viewerRequestAttached &&
          !hasInlineCustomHeader &&
          httpsOnlyTls12Origin,
        hasInlineCustomHeader
          ? "aws_cloudfront_distribution declares an inline custom_header, which leaks the origin-verification secret into Terraform state. Use a CloudFront KeyValueStore + viewer-request Function instead."
          : !httpsOnlyTls12Origin
            ? "CloudFront on ec2-compose must configure custom_origin_config with origin_protocol_policy = https-only and TLSv1.2 only."
            : kvsAddresses.size === 0 || kvsFunctionAddresses.size === 0 || !viewerRequestAttached
              ? "CloudFront on ec2-compose requires an aws_cloudfront_key_value_store associated with a viewer-request aws_cloudfront_function attached to default_cache_behavior so Caddy can verify origin requests without storing secrets in state."
              : "CloudFront injects X-OpsCrew-Origin-Verify from a KeyValueStore via viewer-request Function over HTTPS (TLSv1.2) with zero secrets in state.",
        distributions[0]?.address,
      ),
    ];
  }

  const balancers = resources.filter((r) => r.type === "aws_lb");
  const facing = balancers.filter((r) => r.values.internal !== true);
  const out: PolicyResult[] = [
    policy(
      "aws-cloudfront-origin-internal",
      "The load balancer behind CloudFront is internal",
      "critical",
      balancers.length > 0 && facing.length === 0,
      balancers.length === 0
        ? "No load balancer is planned for CloudFront's VPC origin to reach. Run opscrew design again so the infrastructure is rendered with it."
        : facing.length === 0
          ? "The load balancer is internal: only CloudFront's VPC origin reaches it."
          : `${facing.map((r) => r.address).join(", ")} is internet-facing, so visitors could reach the app without CloudFront. Run opscrew design again so it's rendered internal.`,
      facing[0]?.address,
    ),
  ];

  // The load balancers' security groups, by address (configuration) and by id (refreshed values).
  const groupAddresses = new Set(
    balancers.flatMap((r) => referencedAddresses(configExprs.get(r.address), "security_groups")),
  );
  const groupIds = new Set(balancers.flatMap((r) => stringList(r.values.security_groups)));
  const groups = resources.filter(
    (r) =>
      r.type === "aws_security_group" &&
      (groupAddresses.has(r.address) ||
        (typeof r.values.id === "string" && groupIds.has(r.values.id))),
  );
  for (const group of groups) groupAddresses.add(group.address);
  const ofGroups = (r: PlannedResourceJson) =>
    (typeof r.values.security_group_id === "string" && groupIds.has(r.values.security_group_id)) ||
    referencedAddresses(configExprs.get(r.address), "security_group_id").some((a) =>
      groupAddresses.has(a),
    );
  const rules = resources.filter(
    (r) =>
      (r.type === "aws_vpc_security_group_ingress_rule" ||
        (r.type === "aws_security_group_rule" && r.values.type === "ingress")) &&
      ofGroups(r),
  );
  const open = [
    ...groups.filter((g) => records(g.values.ingress).some(openToInternet)),
    ...rules.filter((r) => openToInternet(r.values)),
  ];
  const admitsCloudFront = rules.some((r) => {
    const v = r.values;
    if (r.type !== "aws_vpc_security_group_ingress_rule") return false;
    if (v.from_port !== 443 || v.to_port !== 443 || v.ip_protocol !== "tcp") return false;
    return referencedAddresses(configExprs.get(r.address), "prefix_list_id").some((ref) => {
      if (!ref.startsWith("data.aws_ec2_managed_prefix_list.")) return false;
      const name = configExprs.get(ref)?.name;
      return isRecord(name) && name.constant_value === CLOUDFRONT_PREFIX_LIST;
    });
  });
  out.push(
    policy(
      "aws-cloudfront-origin-security-group",
      "The load balancer behind CloudFront admits CloudFront's prefix list and nothing from the internet",
      "critical",
      admitsCloudFront && open.length === 0,
      open.length > 0
        ? `${open.map((r) => r.address).join(", ")} opens the load balancer to 0.0.0.0/0 or ::/0. Behind CloudFront it admits only CloudFront's managed prefix list; run opscrew design again so it's rendered that way.`
        : admitsCloudFront
          ? "The load balancer admits HTTPS only from CloudFront's managed prefix list."
          : `No HTTPS ingress rule of the load balancer admits CloudFront's managed prefix list (${CLOUDFRONT_PREFIX_LIST}), so CloudFront can't reach the app. Run opscrew design again so the infrastructure is rendered with it.`,
      open[0]?.address,
    ),
  );
  return out;
}

/** Tags on an EC2 instance or EBS volume that mark it as OpsCrew's database host or data volume. */
function isDbTagged(values: Record<string, unknown>, key: "host" | "volume"): boolean {
  const tags = isRecord(values.tags)
    ? values.tags
    : isRecord(values.tags_all)
      ? values.tags_all
      : undefined;
  if (tags === undefined) return false;
  if (key === "host") {
    return tags.OpsCrewRole === "database" || tags.OpsCrewDbHost === "true";
  }
  return tags.OpsCrewDbVolume === "true" || tags.OpsCrewRole === "database";
}

function isDbInstanceAddressOrTags(address: string, values: Record<string, unknown>): boolean {
  return address === "aws_instance.db" || isDbTagged(values, "host");
}

function isDbVolumeAddressOrTags(address: string, values: Record<string, unknown>): boolean {
  return address === "aws_ebs_volume.db" || isDbTagged(values, "volume");
}

/**
 * Secret-shaped or plaintext password literal patterns forbidden in EC2 `user_data` (Constitution IV).
 * Safe references (empty `""`, shell variables `$VAR`/`${VAR}`, command substitutions `$(...)`) are allowed.
 */
const USER_DATA_SECRET_ASSIGNMENT =
  /\b(?:POSTGRES_PASSWORD|MYSQL_ROOT_PASSWORD|MYSQL_PASSWORD|MARIADB_ROOT_PASSWORD|MARIADB_PASSWORD|MONGO_INITDB_ROOT_PASSWORD|MONGODB_ATLAS_CLIENT_SECRET|MONGODB_URI|DB_PASSWORD|DATABASE_PASSWORD|REDIS_PASSWORD|AWS_SECRET_ACCESS_KEY|SMTP_PASS|SMTP_PASSWORD|API_SECRET|APP_SECRET|MASTER_PASSWORD)\s*[:=]\s*(['"]?)([^'"\s\r\n]+)\1/gi;

const USER_DATA_CREDENTIAL_URI =
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/[^:@/\s\r\n]+:([^@/\s\r\n]+)@/gi;

const USER_DATA_AWS_KEY_LITERAL = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/;
const USER_DATA_PRIVATE_KEY_LITERAL = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

function isDynamicShellRef(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  return (
    trimmed === "" ||
    trimmed.startsWith("$") ||
    trimmed.startsWith("`") ||
    trimmed.startsWith("/var/lib/") ||
    trimmed.startsWith("/run/") ||
    trimmed.startsWith("/etc/")
  );
}

/** Returns a short redacted description if `text` contains a secret/password literal; else `undefined`. */
function findUserDataSecretViolation(text: string): string | undefined {
  if (USER_DATA_PRIVATE_KEY_LITERAL.test(text)) {
    return "embeds a private key block";
  }
  if (USER_DATA_AWS_KEY_LITERAL.test(text)) {
    return "embeds an AWS access key ID literal";
  }
  for (const match of text.matchAll(USER_DATA_SECRET_ASSIGNMENT)) {
    const val = match[2] ?? "";
    if (!isDynamicShellRef(val)) {
      const key = match[0].split(/[:=]/)[0]?.trim() ?? "credential";
      return `embeds a plaintext literal for ${key}`;
    }
  }
  for (const match of text.matchAll(USER_DATA_CREDENTIAL_URI)) {
    const pw = match[1] ?? "";
    if (!isDynamicShellRef(pw)) {
      return "embeds a database/cache URI with an inline password literal";
    }
  }
  return undefined;
}

/** Extracts string literals from a Terraform configuration expression node (e.g. `user_data`). */
function expressionStrings(expr: unknown): string[] {
  if (typeof expr === "string") return [expr];
  if (Array.isArray(expr)) return expr.flatMap(expressionStrings);
  if (!isRecord(expr)) return [];
  const out: string[] = [];
  if (typeof expr.constant_value === "string") out.push(expr.constant_value);
  for (const [k, v] of Object.entries(expr)) {
    if (k === "references" || k === "constant_value") continue;
    out.push(...expressionStrings(v));
  }
  return out;
}

/**
 * Extracts EC2 `user_data` and `user_data_base64` literal/heredoc bodies from rendered Terraform HCL.
 * Scanning only `user_data*` bodies avoids false positives on ECS/SSM ARN maps in `compute.tf`
 * (e.g. `APP_SECRET = "arn:${local.partition}:ssm:..."`) while catching plaintext secrets that the
 * AWS Terraform provider replaces with a SHA-1 hash in plan JSON.
 */
function extractHclUserDataTexts(hcl: string): string[] {
  const texts: string[] = [];

  // 1. Heredocs: `user_data = <<-EOF ... EOF` or `user_data_base64 = base64encode(<<-EOF ... EOF)`
  const heredocRe =
    /\buser_data(?:_base64)?\s*=\s*(?:base64encode\(\s*)?<<-?([A-Za-z_][A-Za-z0-9_]*)[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1(?:\s*\))?(?=\r?\n|$)/g;
  for (const m of hcl.matchAll(heredocRe)) {
    const body = m[2];
    if (body !== undefined && body.length > 0) texts.push(body);
  }

  // 2. Quoted single-line literals: `user_data = "..."` or `user_data_base64 = base64encode("...")`
  const quotedUserDataRe = /\buser_data\s*=\s*"((?:[^"\\]|\\.)*)"/g;
  for (const m of hcl.matchAll(quotedUserDataRe)) {
    const body = m[1];
    if (body !== undefined && body.length > 0) {
      texts.push(body.replace(/\\n/g, "\n").replace(/\\"/g, '"'));
    }
  }
  const b64EncodeQuotedRe = /\buser_data_base64\s*=\s*base64encode\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g;
  for (const m of hcl.matchAll(b64EncodeQuotedRe)) {
    const body = m[1];
    if (body !== undefined && body.length > 0) {
      texts.push(body.replace(/\\n/g, "\n").replace(/\\"/g, '"'));
    }
  }
  const rawB64Re = /\buser_data_base64\s*=\s*"([A-Za-z0-9+/=\r\n]+)"/g;
  for (const m of hcl.matchAll(rawB64Re)) {
    const b64 = m[1];
    if (b64 !== undefined && b64.length > 0) {
      texts.push(Buffer.from(b64, "base64").toString("utf8"));
    }
  }

  return texts;
}

const HCL_IAM_ACCESS_KEY_RESOURCE = /\bresource\s+"aws_iam_access_key"\s+"[^"]+"/;
const HCL_MASTER_PASSWORD_ATTR = /^\s*master_password\s*=/m;

/** Whether a database user of Atlas gets its password in `hcl`, whose state then has it. */
const setsAtlasPassword = (hcl: string) =>
  hclResourceBodies(hcl, "mongodbatlas_database_user").some(({ code }) =>
    /(?<![\w.-])password\s*=(?!=)/.test(code),
  );

/** Whether an access list of Atlas in `hcl` names the whole internet. */
const opensAtlas = (hcl: string) =>
  hclResourceBodies(hcl, "mongodbatlas_project_ip_access_list").some(({ text }) =>
    /0\.0\.0\.0\/0|::\/0/.test(text),
  );

/**
 * Evaluates rendered AWS HCL files directly for secret/password literals in EC2 `user_data` (L3),
 * forbidden secret-storing IAM access keys (`aws_iam_access_key`, Feature 114 T11405),
 * plaintext `master_password` attributes on RDS/Aurora clusters (Feature 114 T11409), and
 * MongoDB Atlas `mongodbatlas_database_user` passwords / open `0.0.0.0/0` IP access lists (T11413).
 * AWS Terraform provider stores only a SHA-1 hash of `user_data` in plan/state values after apply,
 * so scanning rendered `user_data` / `user_data_base64` text guarantees plaintext secrets are caught.
 */
export function evaluateAwsRenderedFilesPolicies(
  files: readonly { readonly path: string; readonly content: string }[],
): PolicyResult[] {
  const out: PolicyResult[] = [];
  for (const file of files) {
    if (file.path.endsWith(".tf") && HCL_IAM_ACCESS_KEY_RESOURCE.test(file.content)) {
      out.push(
        policy(
          "aws-no-iam-access-key-in-state",
          "No aws_iam_access_key resource in rendered AWS HCL",
          "critical",
          false,
          `${file.path} declares an aws_iam_access_key resource, which stores secret and ses_smtp_password_v4 in plaintext in .tfstate (Constitution IV); create IAM access keys out-of-band via OpsCrew's AWS connector.`,
          file.path,
        ),
      );
    }
    if (file.path.endsWith(".tf") && HCL_MASTER_PASSWORD_ATTR.test(file.content)) {
      out.push(
        policy(
          "aws-no-secret-in-state",
          "No plaintext master_password in rendered AWS HCL",
          "critical",
          false,
          `${file.path} sets a master_password attribute in HCL, which persists plaintext in .tfstate (Constitution IV); use manage_master_user_password = true and set the password out-of-band via OpsCrew's AWS connector.`,
          file.path,
        ),
      );
    }
    if (file.path.endsWith(".tf") && setsAtlasPassword(file.content)) {
      out.push(
        policy(
          "aws-atlas-no-db-user-in-state",
          "No mongodbatlas_database_user with password in rendered AWS HCL",
          "critical",
          false,
          `${file.path} declares mongodbatlas_database_user with a password attribute, which persists plaintext in .tfstate (Constitution IV); OpsCrew manages Atlas SCRAM-SHA-256 users out-of-band via the Atlas Admin API.`,
          file.path,
        ),
      );
    }
    if (file.path.endsWith(".tf") && opensAtlas(file.content)) {
      out.push(
        policy(
          "aws-atlas-private-network",
          "MongoDB Atlas project does not open 0.0.0.0/0 in rendered AWS HCL",
          "critical",
          false,
          `${file.path} declares mongodbatlas_project_ip_access_list opening 0.0.0.0/0 or ::/0 to the internet; use private AWS VPC Peering or AWS PrivateLink instead.`,
          file.path,
        ),
      );
    }
    const candidates = file.path.endsWith(".tf")
      ? extractHclUserDataTexts(file.content)
      : file.path.endsWith(".sh") || /cloud-?init/i.test(file.path)
        ? [file.content]
        : [];
    for (const text of candidates) {
      const violation = findUserDataSecretViolation(text);
      if (violation !== undefined) {
        out.push(
          policy(
            "aws-ec2-user-data-no-secrets",
            "Rendered AWS HCL contains no secret or password literals in user_data",
            "critical",
            false,
            `${file.path} ${violation}, which would persist in .tfstate and IMDS (Constitution IV); pass database passwords out-of-band after apply.`,
            file.path,
          ),
        );
        break;
      }
    }
  }
  return out;
}

const SES_ALLOWED_ARN =
  /^arn:[^:]+:ses:[a-z0-9-]+:\d{12}:(?:identity|configuration-set)\/[^*?/\s]+$/;
const SES_POLICY_ADDRESSES = new Set([
  "aws_iam_user_policy.ses_smtp",
  "aws_iam_role_policy.app_ses",
]);
const isSesPolicyName = (name: unknown): boolean =>
  typeof name === "string" && /(?:-ses-smtp|-ses-api)$/i.test(name);

/**
 * Checks Wave 2 Amazon SES static policies (Feature 114, T11405):
 * - `aws-no-iam-access-key-in-state`: fails closed if `aws_iam_access_key` appears anywhere in
 *   the plan (stores `secret` and `ses_smtp_password_v4` plaintext in `.tfstate`, Constitution IV);
 * - `aws-ses-least-privilege`: fails closed if any SES IAM policy (`aws_iam_user_policy.ses_smtp`,
 *   `aws_iam_role_policy.app_ses`, policies ending in `-ses-smtp`/`-ses-api`, or any policy
 *   containing `ses:` statements) is unknown/unparseable at plan time or grants wildcard SES
 *   actions/resources instead of scoping strictly to a domain identity or configuration-set ARN.
 */
function checkSesPolicies(resources: readonly PlannedResourceJson[]): PolicyResult[] {
  const out: PolicyResult[] = [];
  for (const r of resources) {
    if (r.type === "aws_iam_access_key") {
      out.push(
        policy(
          "aws-no-iam-access-key-in-state",
          "No aws_iam_access_key resource in Terraform plan/state",
          "critical",
          false,
          `${r.address} provisions an aws_iam_access_key via Terraform, which persists secret and ses_smtp_password_v4 in plaintext in .tfstate (Constitution IV); create IAM access keys out-of-band via OpsCrew's AWS connector.`,
          r.address,
        ),
      );
      continue;
    }

    const checkSesPolicyDoc = (
      address: string,
      rawPolicy: unknown,
      isUnknown: boolean,
      isSesPolicy: boolean,
    ) => {
      if (isUnknown) {
        if (isSesPolicy) {
          out.push(
            policy(
              "aws-ses-least-privilege",
              "Amazon SES IAM policy scopes actions and resources to the domain identity ARN",
              "critical",
              false,
              `${address} has an unknown IAM policy at plan time (fail-closed: cannot verify SES action and identity ARN scoping before apply).`,
              address,
            ),
          );
        }
        return;
      }
      const doc = parseJsonDoc(rawPolicy);
      if (doc === undefined) {
        if (isSesPolicy) {
          out.push(
            policy(
              "aws-ses-least-privilege",
              "Amazon SES IAM policy scopes actions and resources to the domain identity ARN",
              "critical",
              false,
              `${address} has an unparseable IAM policy at plan time (fail-closed: cannot verify SES action and identity ARN scoping).`,
              address,
            ),
          );
        }
        return;
      }
      const sesStmts = statementsOf(doc).filter(
        (stmt) =>
          stmt.Effect === "Allow" &&
          stringList(stmt.Action).some(
            (a) =>
              a.toLowerCase().startsWith("ses:") || (isSesPolicy && (a === "*" || a === "*:*")),
          ),
      );
      if (sesStmts.length === 0) return;

      let violation: string | undefined;
      for (const stmt of sesStmts) {
        const actions = stringList(stmt.Action);
        const res = stringList(stmt.Resource);
        const wildcardAction = actions.find((a) => a.includes("*") || a.includes("?"));
        if (wildcardAction !== undefined) {
          violation = `${address} grants wildcard SES action "${wildcardAction}"; allow only explicit actions (ses:SendRawEmail or ses:SendEmail).`;
          break;
        }
        const badRes = res.find(
          (arn) =>
            arn === "*" || arn.includes("*") || arn.includes("?") || !SES_ALLOWED_ARN.test(arn),
        );
        if (res.length === 0 || badRes !== undefined) {
          violation = `${address} must scope SES Resource strictly to a specific domain identity or configuration-set ARN (got ${res.length === 0 ? "none" : badRes}).`;
          break;
        }
      }
      out.push(
        policy(
          "aws-ses-least-privilege",
          "Amazon SES IAM policy scopes actions and resources to the domain identity ARN",
          "critical",
          violation === undefined,
          violation ??
            `${address} scopes SES sending actions strictly to the domain identity and configuration-set ARNs.`,
          address,
        ),
      );
    };

    const isSesPolicy = SES_POLICY_ADDRESSES.has(r.address) || isSesPolicyName(r.values.name);
    if (
      r.type === "aws_iam_user_policy" ||
      r.type === "aws_iam_role_policy" ||
      r.type === "aws_iam_policy"
    ) {
      checkSesPolicyDoc(r.address, r.values.policy, r.unknown?.policy === true, isSesPolicy);
    } else if (r.type === "aws_iam_role" && Array.isArray(r.values.inline_policy)) {
      for (const inline of r.values.inline_policy) {
        if (!isRecord(inline)) continue;
        checkSesPolicyDoc(
          r.address,
          inline.policy,
          false,
          isSesPolicy || isSesPolicyName(inline.name),
        );
      }
    }
  }
  return out;
}

/**
 * Checks Wave 1 EC2 + EBS container database policies (Feature 114, T11401):
 * - `aws-ebs-encrypted`: every `aws_ebs_volume` must set `encrypted = true` (fail closed);
 * - `aws-ec2-db-private`: a database EC2 machine must never have a public IPv4/EIP or public subnet;
 * - `aws-ec2-db-no-unintended-replace`: outside `destroy`, a plan must not replace or delete the DB
 *   EC2 machine or its EBS data volume;
 * - `aws-ec2-user-data-no-secrets`: no EC2 `user_data` / `user_data_base64` may embed secret or
 *   password literals.
 */
function checkEc2EbsDatabases(
  planJson: unknown,
  resources: readonly PlannedResourceJson[],
  configExprs: ReadonlyMap<string, Record<string, unknown>>,
  deployPlan: DeployPlan,
  planKind: PlanKind,
): PolicyResult[] {
  const out: PolicyResult[] = [];
  const allowUnencrypted =
    deployPlan.target.provider === "aws" && deployPlan.target.guardrails.encryptionAtRest === false;

  // 1. Every aws_ebs_volume must have encrypted = true (fail closed on false, undefined, or unknown).
  for (const r of resources) {
    if (r.type !== "aws_ebs_volume") continue;
    const isUnknown = r.unknown?.encrypted === true;
    const encrypted = !isUnknown && r.values.encrypted === true;
    out.push(
      policy(
        "aws-ebs-encrypted",
        "EBS volume is encrypted at rest",
        "high",
        encrypted || (!isUnknown && r.values.encrypted === false && allowUnencrypted),
        encrypted
          ? `${r.address} sets encrypted = true.`
          : !isUnknown && r.values.encrypted === false && allowUnencrypted
            ? `${r.address} disables EBS encryption under a recorded guardrail exception.`
            : `${r.address} must set encrypted = true at plan time (fail-closed: got ${isUnknown ? "unknown" : String(r.values.encrypted)}).`,
        r.address,
      ),
    );
  }

  // 2. Database EC2 instances must have no public address, no EIP, and no public subnet.
  const dbInstanceIds = new Set<string>();
  const dbInstanceAddresses = new Set<string>();
  for (const r of resources) {
    if (r.type !== "aws_instance") continue;
    if (!isDbInstanceAddressOrTags(r.address, r.values)) continue;
    dbInstanceAddresses.add(r.address);
    if (typeof r.values.id === "string" && r.values.id !== "") dbInstanceIds.add(r.values.id);

    const pubUnknown = r.unknown?.associate_public_ip_address === true;
    const noPublicIp = !pubUnknown && r.values.associate_public_ip_address === false;
    const subnetRefs = referencedAddresses(configExprs.get(r.address), "subnet_id");
    const inPublicSubnet = subnetRefs.some((ref) => /public_subnet/i.test(ref));

    out.push(
      policy(
        "aws-ec2-db-private",
        "Database EC2 machine has no public address",
        "critical",
        noPublicIp && !inPublicSubnet,
        !noPublicIp
          ? `${r.address} must set associate_public_ip_address = false at plan time (got ${pubUnknown ? "unknown" : String(r.values.associate_public_ip_address)}): a database machine must never have a public address.`
          : inPublicSubnet
            ? `${r.address} is placed in a public subnet (${subnetRefs.join(", ")}): a database machine must stand only in a private subnet.`
            : `${r.address} sets associate_public_ip_address = false in a private subnet.`,
        r.address,
      ),
    );
  }

  // Also fail closed if any aws_eip or aws_eip_association attaches to a database EC2 instance.
  for (const r of resources) {
    if (r.type !== "aws_eip" && r.type !== "aws_eip_association") continue;
    const refField = r.type === "aws_eip" ? "instance" : "instance_id";
    const refs = referencedAddresses(configExprs.get(r.address), refField);
    const val = typeof r.values[refField] === "string" ? (r.values[refField] as string) : undefined;
    const attachesToDb =
      refs.some((ref) => dbInstanceAddresses.has(ref) || ref === "aws_instance.db") ||
      (val !== undefined && dbInstanceIds.has(val));
    if (attachesToDb) {
      out.push(
        policy(
          "aws-ec2-db-private",
          "Database EC2 machine has no public Elastic IP",
          "critical",
          false,
          `${r.address} attaches a public Elastic IP to a database EC2 machine; a database machine must never have a public address.`,
          r.address,
        ),
      );
    }
  }

  // 3. Outside destroy, fail closed if a plan would replace or delete a DB machine or its EBS volume.
  if (planKind !== "removal" && isRecord(planJson) && Array.isArray(planJson.resource_changes)) {
    for (const entry of planJson.resource_changes) {
      if (!isRecord(entry) || typeof entry.address !== "string" || !isRecord(entry.change))
        continue;
      const type = typeof entry.type === "string" ? entry.type : "";
      if (type !== "aws_instance" && type !== "aws_ebs_volume") continue;
      const actions = Array.isArray(entry.change.actions)
        ? entry.change.actions.filter((a): a is string => typeof a === "string")
        : [];
      if (!actions.includes("delete")) continue;
      const before = isRecord(entry.change.before) ? entry.change.before : {};
      const after = isRecord(entry.change.after) ? entry.change.after : {};
      const isDbMachine =
        type === "aws_instance" &&
        (isDbInstanceAddressOrTags(entry.address, before) ||
          isDbInstanceAddressOrTags(entry.address, after));
      const isDbVol =
        type === "aws_ebs_volume" &&
        (isDbVolumeAddressOrTags(entry.address, before) ||
          isDbVolumeAddressOrTags(entry.address, after));
      if (!isDbMachine && !isDbVol) continue;
      const verb = actions.includes("create") ? "replace" : "delete";
      out.push(
        policy(
          "aws-ec2-db-no-unintended-replace",
          "Database EC2 machine and EBS volume are not replaced or deleted outside destroy",
          "critical",
          false,
          `${entry.address} would ${verb} the database ${isDbVol ? "EBS data volume" : "EC2 machine"} outside \`opscrew destroy\` (actions: ${actions.join(", ")}). A newer AMI or user_data must never replace the database machine unasked.`,
          entry.address,
        ),
      );
    }
  }

  // 4. EC2 user_data / user_data_base64 must never contain secret-shaped or password literals
  //    (check both planned values and raw configuration expressions in case the provider hashed user_data).
  for (const r of resources) {
    if (r.type !== "aws_instance") continue;
    const rawText = typeof r.values.user_data === "string" ? r.values.user_data : undefined;
    const rawB64 =
      typeof r.values.user_data_base64 === "string" ? r.values.user_data_base64 : undefined;
    const decoded =
      rawB64 !== undefined ? Buffer.from(rawB64, "base64").toString("utf8") : undefined;
    const exprs = configExprs.get(r.address);
    const exprTexts = [
      ...expressionStrings(exprs?.user_data),
      ...expressionStrings(exprs?.user_data_base64).map((s) =>
        Buffer.from(s, "base64").toString("utf8"),
      ),
    ];
    const texts = [rawText, decoded, ...exprTexts].filter(
      (t): t is string => t !== undefined && t.length > 0,
    );
    for (const text of texts) {
      const violation = findUserDataSecretViolation(text);
      if (violation !== undefined) {
        out.push(
          policy(
            "aws-ec2-user-data-no-secrets",
            "EC2 user_data contains no secret or password literals",
            "critical",
            false,
            `${r.address} user_data ${violation}, which would persist in .tfstate and IMDS (Constitution IV); pass database passwords out-of-band after apply.`,
            r.address,
          ),
        );
        break;
      }
    }
  }

  return out;
}

const ATLAS_PUBLIC_ONLY_SIZES = new Set(["M0", "M2", "M5", "FLEX", "TENANT"]);

/**
 * Checks Wave 4 MongoDB Atlas on AWS static policies (Feature 114, T11413):
 * - `aws-atlas-no-db-user-in-state`: fails closed if `mongodbatlas_database_user` sets `password`
 *   in planned values, `after_unknown`, or HCL config expressions (Constitution IV — Atlas SCRAM
 *   users must be created out-of-band via the Atlas Admin API);
 * - `aws-atlas-private-network`: fails closed if `mongodbatlas_project_ip_access_list` opens
 *   `0.0.0.0/0` / `::/0` / `0.0.0.0` (or is unknown) under `guardrails.privateDatabase = true`, or
 *   if a cluster uses a public-only tier (`M0`, `M2`, `M5`, `FLEX`, `TENANT`, or
 *   `mongodbatlas_flex_cluster`);
 * - `aws-atlas-backup-enabled`: fails closed if `mongodbatlas_advanced_cluster` omits
 *   `backup_enabled = true` or `pit_enabled = true` when `guardrails.automatedBackups = true`.
 */
function checkMongoDbAtlas(
  resources: readonly PlannedResourceJson[],
  configExprs: ReadonlyMap<string, Record<string, unknown>>,
  deployPlan: DeployPlan,
): PolicyResult[] {
  const out: PolicyResult[] = [];
  const allowPublic =
    deployPlan.target.provider === "aws" && deployPlan.target.guardrails.privateDatabase === false;
  const allowNoBackups =
    deployPlan.target.provider === "aws" && deployPlan.target.guardrails.automatedBackups === false;

  for (const r of resources) {
    if (r.type === "mongodbatlas_database_user") {
      const hasPasswordVal = typeof r.values.password === "string" && r.values.password.length > 0;
      const hasPasswordUnknown = r.unknown?.password === true;
      const hasPasswordExpr = configExprs.get(r.address)?.password !== undefined;
      if (hasPasswordVal || hasPasswordUnknown || hasPasswordExpr) {
        out.push(
          policy(
            "aws-atlas-no-db-user-in-state",
            "No mongodbatlas_database_user password in Terraform plan/state",
            "critical",
            false,
            `${r.address} sets password on mongodbatlas_database_user in Terraform, which persists plaintext in .tfstate (Constitution IV); create SCRAM-SHA-256 users out-of-band via OpsCrew's Atlas connector or use MONGODB-AWS IAM auth.`,
            r.address,
          ),
        );
      }
    }

    if (r.type === "mongodbatlas_project_ip_access_list") {
      const cidrUnknown = r.unknown?.cidr_block === true || r.unknown?.ip_address === true;
      const cidr = typeof r.values.cidr_block === "string" ? r.values.cidr_block.trim() : "";
      const ip = typeof r.values.ip_address === "string" ? r.values.ip_address.trim() : "";
      const isOpen = OPEN_CIDRS.has(cidr) || cidr === "0.0.0.0" || ip === "0.0.0.0" || ip === "::";
      if (!allowPublic && (cidrUnknown || isOpen)) {
        out.push(
          policy(
            "aws-atlas-private-network",
            "MongoDB Atlas project IP access list does not open 0.0.0.0/0",
            "critical",
            false,
            cidrUnknown
              ? `${r.address} has an unknown cidr_block/ip_address at plan time (fail-closed: cannot verify Atlas IP access list is not 0.0.0.0/0 under guardrails.privateDatabase).`
              : `${r.address} opens MongoDB Atlas to ${cidr || ip} while guardrails.privateDatabase is true; use private AWS VPC Peering or AWS PrivateLink instead.`,
            r.address,
          ),
        );
      }
    }

    if (r.type === "mongodbatlas_flex_cluster") {
      out.push(
        policy(
          "aws-atlas-private-network",
          "MongoDB Atlas cluster uses a dedicated M10+ tier with private networking",
          "critical",
          false,
          `${r.address} provisions a MongoDB Atlas Flex cluster, which is public-internet-only and cannot join AWS VPC Peering or PrivateLink; use a dedicated M10+ mongodbatlas_advanced_cluster or ec2-ebs-mongodb.`,
          r.address,
        ),
      );
    }

    if (r.type === "mongodbatlas_advanced_cluster" || r.type === "mongodbatlas_cluster") {
      const sizes: string[] = [];
      if (typeof r.values.provider_instance_size_name === "string") {
        sizes.push(r.values.provider_instance_size_name.trim().toUpperCase());
      }
      for (const spec of records(r.values.replication_specs)) {
        for (const rc of records(spec.region_configs)) {
          if (
            isRecord(rc.electable_specs) &&
            typeof rc.electable_specs.instance_size === "string"
          ) {
            sizes.push(rc.electable_specs.instance_size.trim().toUpperCase());
          }
          if (typeof rc.provider_name === "string" && rc.provider_name.toUpperCase() === "TENANT") {
            sizes.push("TENANT");
          }
        }
      }
      const badSize = sizes.find((s) => ATLAS_PUBLIC_ONLY_SIZES.has(s));
      if (badSize !== undefined) {
        out.push(
          policy(
            "aws-atlas-private-network",
            "MongoDB Atlas cluster uses a dedicated M10+ tier with private networking",
            "critical",
            false,
            `${r.address} uses public-only Atlas tier "${badSize}"; OpsCrew requires dedicated M10+ clusters with private AWS VPC Peering or PrivateLink and Cloud Backup + PITR.`,
            r.address,
          ),
        );
      } else if (r.type === "mongodbatlas_advanced_cluster") {
        const backupOk = r.unknown?.backup_enabled !== true && r.values.backup_enabled === true;
        const pitOk = r.unknown?.pit_enabled !== true && r.values.pit_enabled === true;
        out.push(
          policy(
            "aws-atlas-backup-enabled",
            "MongoDB Atlas cluster enables Cloud Backup and Continuous PITR",
            "high",
            (backupOk && pitOk) || allowNoBackups,
            backupOk && pitOk
              ? `${r.address} enables backup_enabled = true and pit_enabled = true.`
              : allowNoBackups
                ? `${r.address} disables Atlas backups under a recorded guardrail exception.`
                : `${r.address} must enable both backup_enabled = true and pit_enabled = true at plan time (fail-closed: backup_enabled=${String(r.values.backup_enabled)}, pit_enabled=${String(r.values.pit_enabled)}).`,
            r.address,
          ),
        );
      }
    }
  }
  return out;
}

/** Evaluates all deterministic AWS SecOps policies against Terraform/OpenTofu plan JSON. */
export function evaluateAwsPlanPolicies(
  planJson: unknown,
  deployPlan: DeployPlan,
  options?: { readonly planKind?: PlanKind },
): PolicyResult[] {
  const resources = plannedResources(planJson);
  const configExprs = configResourceExpressions(planJson);
  const planKind = options?.planKind ?? "app-root";
  return [
    ...checkIamLeastPrivilege(resources),
    ...checkOidcTrust(resources),
    ...checkDatabases(resources, configExprs, deployPlan),
    ...checkAuroraClusters(resources, configExprs),
    ...checkEc2EbsDatabases(planJson, resources, configExprs, deployPlan, planKind),
    ...checkMongoDbAtlas(resources, configExprs, deployPlan),
    ...checkStorageAndSecrets(resources, configExprs, deployPlan),
    ...checkSesPolicies(resources),
    ...checkSecurityGroups(resources, configExprs, deployPlan),
    ...checkEcsAutoscale(resources, deployPlan),
    ...checkCloudFrontOrigin(resources, configExprs, deployPlan),
  ];
}
