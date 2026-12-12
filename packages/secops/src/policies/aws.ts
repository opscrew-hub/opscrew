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

/** CloudFront's managed prefix lists, which the origin admits alone (research R8.1). */
const CLOUDFRONT_PREFIX_LISTS = [
  "com.amazonaws.global.cloudfront.origin-facing",
  "com.amazonaws.global.ipv6.cloudfront.origin-facing",
];
/** The header CloudFront sends the origin (`AWS_CLOUDFRONT_ORIGIN_HEADER` in provider-aws). */
const CLOUDFRONT_ORIGIN_HEADER = "x-opscrew-origin-token";
/**
 * The only value the header may have in a plan (`AWS_CLOUDFRONT_ORIGIN_PLACEHOLDER` in
 * provider-aws): OpsCrew writes the secret after apply, through the AWS API.
 */
const CLOUDFRONT_ORIGIN_PLACEHOLDER = "opscrew-origin-token-not-set";

/** Records of `value`'s list (a plan's nested blocks are lists of objects). */
function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** Whether an ingress (inline or a rule resource) opens a web port, 80 or 443, to the internet. */
function opensWebPort(rule: Record<string, unknown>): boolean {
  const cidrs = [
    ...stringList(rule.cidr_blocks),
    ...stringList(rule.ipv6_cidr_blocks),
    ...stringList(rule.cidr_ipv4),
    ...stringList(rule.cidr_ipv6),
  ];
  if (!cidrs.some((c) => OPEN_CIDRS.has(c))) return false;
  const protocol = rule.protocol ?? rule.ip_protocol;
  if (protocol === "-1") return true;
  const fromPort = typeof rule.from_port === "number" ? rule.from_port : 0;
  const toPort = typeof rule.to_port === "number" ? rule.to_port : 65535;
  return [80, 443].some((port) => fromPort <= port && port <= toPort);
}

/**
 * With CloudFront in front of an AWS app (`components.edge.service: cloudfront-acm`), the origin
 * must accept CloudFront alone, and the origin header's value must stay out of the plan (T3413,
 * research R8.1). Each check fails closed:
 * - `aws-cloudfront-origin-prefix-list`: an HTTPS ingress rule from each of CloudFront's managed
 *   prefix lists (IPv4, IPv6), and no web port open to the internet anywhere;
 * - `aws-cloudfront-origin-header`: once a distribution or HTTPS listener is planned, the load
 *   balancer answers 403 by default and has the rule for the origin header; an `ec2-compose` host
 *   fails, since OpsCrew doesn't render its check of the header yet;
 * - `aws-cloudfront-origin-header-out-of-state`: the header has only the placeholder in the plan.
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
  const out: PolicyResult[] = [];

  // A rule resource on 443 whose prefix list is a data source named like CloudFront's list.
  const admitted = new Set<string>();
  for (const r of resources) {
    if (r.type !== "aws_vpc_security_group_ingress_rule") continue;
    const v = r.values;
    if (v.from_port !== 443 || v.to_port !== 443 || v.ip_protocol !== "tcp") continue;
    const expr = configExprs.get(r.address)?.prefix_list_id;
    const refs = isRecord(expr) ? stringList(expr.references) : [];
    for (const ref of refs) {
      if (!ref.startsWith("data.aws_ec2_managed_prefix_list.")) continue;
      const name = configExprs.get(ref.replace(/\.id$/, ""))?.name;
      const list = isRecord(name) ? name.constant_value : undefined;
      if (typeof list === "string" && CLOUDFRONT_PREFIX_LISTS.includes(list)) admitted.add(list);
    }
  }
  const open = resources.filter(
    (r) =>
      (r.type === "aws_security_group" && records(r.values.ingress).some(opensWebPort)) ||
      ((r.type === "aws_vpc_security_group_ingress_rule" ||
        (r.type === "aws_security_group_rule" && r.values.type === "ingress")) &&
        opensWebPort(r.values)),
  );
  const missing = CLOUDFRONT_PREFIX_LISTS.filter((list) => !admitted.has(list));
  out.push(
    policy(
      "aws-cloudfront-origin-prefix-list",
      "The app's origin admits only CloudFront's managed prefix lists",
      "critical",
      missing.length === 0 && open.length === 0,
      missing.length > 0
        ? `No HTTPS ingress rule admits CloudFront's managed prefix list ${missing.join(" and ")}, so the origin isn't limited to CloudFront. Run opscrew design again so the infrastructure is rendered with it.`
        : open.length > 0
          ? `${open.map((r) => r.address).join(", ")} opens a web port to the internet, so visitors could reach the app without CloudFront.`
          : "HTTPS reaches the origin only from CloudFront's managed prefix lists (IPv4 and IPv6).",
      open[0]?.address,
    ),
  );

  const distributions = resources.filter((r) => r.type === "aws_cloudfront_distribution");
  const httpsListeners = resources.filter(
    (r) => r.type === "aws_lb_listener" && r.values.port === 443,
  );
  const headerRules = resources.filter(
    (r) =>
      r.type === "aws_lb_listener_rule" &&
      records(r.values.condition).some((c) =>
        records(c.http_header).some(
          (h) =>
            typeof h.http_header_name === "string" &&
            h.http_header_name.toLowerCase() === CLOUDFRONT_ORIGIN_HEADER,
        ),
      ),
  );
  const denies = (listener: PlannedResourceJson) => {
    const [action] = records(listener.values.default_action);
    return (
      action?.type === "fixed-response" &&
      records(action.fixed_response).some((f) => f.status_code === "403")
    );
  };
  if (target.compute === "ec2-compose") {
    out.push(
      policy(
        "aws-cloudfront-origin-header",
        "The origin accepts only requests carrying CloudFront's origin header",
        "critical",
        false,
        "OpsCrew doesn't yet render the ec2-compose host's check of CloudFront's origin header, so any CloudFront distribution could reach the host. Put CloudFront in front of ECS (--set compute.service=ecs-fargate), or remove pins.cloudFront.",
      ),
    );
  } else {
    const live = distributions.length > 0 || httpsListeners.length > 0;
    const checked =
      httpsListeners.length > 0 && httpsListeners.every(denies) && headerRules.length > 0;
    out.push(
      policy(
        "aws-cloudfront-origin-header",
        "The origin accepts only requests carrying CloudFront's origin header",
        "critical",
        !live || checked,
        !live
          ? "No CloudFront distribution yet (it waits for the domain's certificates): the load balancer has no HTTPS listener, and only CloudFront's prefix lists may reach it."
          : checked
            ? "The load balancer answers 403 to HTTPS requests without CloudFront's origin header."
            : "The load balancer's HTTPS listener doesn't answer 403 by default with a rule for CloudFront's origin header, so other CloudFront distributions could reach the app. Run opscrew design again so the infrastructure is rendered with them.",
        httpsListeners[0]?.address ?? distributions[0]?.address,
      ),
    );
  }

  const leaked = [
    ...distributions.filter((r) =>
      records(r.values.origin).some((o) =>
        records(o.custom_header).some(
          (h) =>
            typeof h.name === "string" &&
            h.name.toLowerCase() === CLOUDFRONT_ORIGIN_HEADER &&
            h.value !== CLOUDFRONT_ORIGIN_PLACEHOLDER,
        ),
      ),
    ),
    ...headerRules.filter((r) =>
      records(r.values.condition).some((c) =>
        records(c.http_header).some((h) =>
          stringList(h.values).some((v) => v !== CLOUDFRONT_ORIGIN_PLACEHOLDER),
        ),
      ),
    ),
  ];
  out.push(
    policy(
      "aws-cloudfront-origin-header-out-of-state",
      "CloudFront's origin header value stays out of the plan and state",
      "critical",
      leaked.length === 0,
      leaked.length === 0
        ? "The origin header has only its placeholder in the plan; OpsCrew writes the value after apply."
        : `${leaked.map((r) => r.address).join(", ")} sets CloudFront's origin header to a value in the plan, which would keep it in the state. Leave the placeholder; OpsCrew writes the value after apply.`,
      leaked[0]?.address,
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
