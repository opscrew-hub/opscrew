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
import { plannedResources } from "./plan";

const DANGEROUS_MANAGED_POLICIES = [
  "AdministratorAccess",
  "PowerUserAccess",
  "IAMFullAccess",
  "FullAccess",
];

const SENSITIVE_DB_AND_SSH_PORTS = new Set([22, 3306, 5432, 6379, 27017]);
const OPEN_CIDRS = new Set(["0.0.0.0/0", "::/0"]);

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

/** Extracts `configuration.root_module.resources` map keyed by `address` when present in plan JSON. */
function configResourceExpressions(
  planJson: unknown,
): ReadonlyMap<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  if (!isRecord(planJson) || !isRecord(planJson.configuration)) return map;
  const root = planJson.configuration.root_module;
  const walk = (mod: unknown, prefix: string) => {
    if (!isRecord(mod)) return;
    if (Array.isArray(mod.resources)) {
      for (const res of mod.resources) {
        if (!isRecord(res) || typeof res.address !== "string") continue;
        const addr = prefix === "" ? res.address : `${prefix}.${res.address}`;
        if (isRecord(res.expressions)) map.set(addr, res.expressions);
      }
    }
    if (isRecord(mod.module_calls)) {
      for (const [name, call] of Object.entries(mod.module_calls)) {
        if (isRecord(call) && isRecord(call.module)) {
          walk(call.module, prefix === "" ? `module.${name}` : `${prefix}.module.${name}`);
        }
      }
    }
  };
  walk(root, "");
  return map;
}

function checkPolicyStatementsForWildcards(doc: Record<string, unknown>): string | undefined {
  for (const stmt of statementsOf(doc)) {
    if (stmt.Effect !== "Allow") continue;
    const actions = stringList(stmt.Action);
    const res = stringList(stmt.Resource);
    const hasStarAction = actions.some((a) => a === "*" || a.endsWith(":*"));
    const hasStarResource = res.includes("*");
    // `ecr:GetAuthorizationToken` requires Resource: "*" per AWS IAM design.
    const onlyEcrAuth =
      actions.length === 1 && actions[0] === "ecr:GetAuthorizationToken" && hasStarResource;
    if (hasStarAction || (hasStarResource && !onlyEcrAuth)) {
      return `Statement "${String(stmt.Sid ?? "unnamed")}" allows broad wildcard Action/Resource (${actions.join(", ")} on ${res.join(", ")}).`;
    }
  }
  return undefined;
}

/** Checks IAM inline policies, standalone policies, inline_policy blocks, and managed policy attachments. */
function checkIamLeastPrivilege(resources: readonly PlannedResourceJson[]): PolicyResult[] {
  const out: PolicyResult[] = [];
  for (const r of resources) {
    if (r.type === "aws_iam_role_policy" || r.type === "aws_iam_policy") {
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
      const isUnknown = r.unknown?.policy_arn === true;
      const dangerous = DANGEROUS_MANAGED_POLICIES.find(
        (suffix) => arn.endsWith(`/${suffix}`) || arn.includes(suffix),
      );
      if (isUnknown || dangerous !== undefined) {
        out.push(
          policy(
            "aws-iam-least-privilege",
            "AWS IAM role does not attach overly broad managed policies",
            "critical",
            false,
            isUnknown
              ? `${r.address} attaches an unknown policy_arn at plan time (fail-closed).`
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

/** Checks RDS/Aurora instances and cluster instances for private placement and encryption at rest. */
function checkDatabases(
  resources: readonly PlannedResourceJson[],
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
    if (r.type === "aws_db_instance" || r.type === "aws_rds_cluster_instance") {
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
    if (r.type === "aws_db_instance" || r.type === "aws_rds_cluster") {
      const encrypted = r.values.storage_encrypted === true;
      out.push(
        policy(
          "aws-storage-encrypted-private",
          "Database storage is encrypted at rest",
          "high",
          encrypted || allowUnencrypted,
          encrypted
            ? `${r.address} enables storage_encrypted = true.`
            : allowUnencrypted
              ? `${r.address} disables storage encryption under a recorded guardrail exception.`
              : `${r.address} does not enable storage_encrypted = true.`,
          r.address,
        ),
      );
    }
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
): boolean {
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
 */
function checkSecurityGroups(
  resources: readonly PlannedResourceJson[],
  deployPlan: DeployPlan,
): PolicyResult[] {
  const out: PolicyResult[] = [];
  const portHitsSensitive = (fromPort: number, toPort: number): number | undefined => {
    for (const p of SENSITIVE_DB_AND_SSH_PORTS) {
      if (fromPort <= p && p <= toPort) return p;
    }
    return undefined;
  };

  for (const r of resources) {
    if (r.type === "aws_security_group" && Array.isArray(r.values.ingress)) {
      for (const rule of r.values.ingress) {
        if (!isRecord(rule)) continue;
        const cidrs = [...stringList(rule.cidr_blocks), ...stringList(rule.ipv6_cidr_blocks)];
        if (!cidrs.some((c) => OPEN_CIDRS.has(c))) continue;
        const fromPort = typeof rule.from_port === "number" ? rule.from_port : 0;
        const toPort = typeof rule.to_port === "number" ? rule.to_port : 65535;
        const exposed = rule.protocol === "-1" ? 5432 : portHitsSensitive(fromPort, toPort);
        const openCidrs = cidrs.filter((c) => OPEN_CIDRS.has(c));
        const ssh = {
          protocol: rule.protocol,
          fromPort: rule.from_port,
          toPort: rule.to_port,
          openCidrs,
        };
        if (exposed !== undefined && sshOpenAsPlanned(deployPlan, ssh)) {
          out.push(sshAsPlannedResult(r.address, openCidrs));
        } else if (exposed !== undefined) {
          out.push(
            policy(
              "aws-sg-no-open-sensitive-ports",
              "AWS security group does not expose database/cache/SSH ports to the internet",
              "critical",
              false,
              `${r.address} exposes port ${exposed} (range ${fromPort}-${toPort}) to ${cidrs.filter((c) => OPEN_CIDRS.has(c)).join(", ")}.`,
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
      const exposed = proto === "-1" ? 5432 : portHitsSensitive(fromPort, toPort);
      const openCidrs = cidrs.filter((c) => OPEN_CIDRS.has(c));
      const ssh = {
        protocol: proto,
        fromPort: r.values.from_port,
        toPort: r.values.to_port,
        openCidrs,
      };
      if (exposed !== undefined && sshOpenAsPlanned(deployPlan, ssh)) {
        out.push(sshAsPlannedResult(r.address, openCidrs));
      } else if (exposed !== undefined) {
        out.push(
          policy(
            "aws-sg-no-open-sensitive-ports",
            "AWS security group rule does not expose database/cache/SSH ports to the internet",
            "critical",
            false,
            `${r.address} exposes port ${exposed} (range ${fromPort}-${toPort}) to ${cidrs.filter((c) => OPEN_CIDRS.has(c)).join(", ")}.`,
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

/** Evaluates all deterministic AWS SecOps policies against Terraform/OpenTofu plan JSON. */
export function evaluateAwsPlanPolicies(planJson: unknown, deployPlan: DeployPlan): PolicyResult[] {
  const resources = plannedResources(planJson);
  const configExprs = configResourceExpressions(planJson);
  return [
    ...checkIamLeastPrivilege(resources),
    ...checkOidcTrust(resources),
    ...checkDatabases(resources, deployPlan),
    ...checkStorageAndSecrets(resources, configExprs, deployPlan),
    ...checkSecurityGroups(resources, deployPlan),
    ...checkEcsAutoscale(resources, deployPlan),
    ...checkCloudFrontOrigin(resources, configExprs, deployPlan),
  ];
}
