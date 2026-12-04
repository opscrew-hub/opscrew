/**
 * AWS ECS Application Auto Scaling configuration, worst-case budget enforcement, and ADR 0042 D11
 * summary helpers (Feature 058).
 *
 * AWS Application Auto Scaling enforces `minCopies`..`maxCopies` and cooldowns directly on the
 * target service with no runtime OpsCrew credential, but it cannot refuse a scale-out on cost.
 * OpsCrew therefore validates every bound and refuses at design/render time whenever fixed monthly
 * cost plus `maxCopies` tasks at their price exceeds the monthly budget cap.
 */
import type { AwsTarget } from "@opscrew/plan-schema";
import { AwsProviderError } from "./connector";
import { ecsWeb } from "./ecs-task";
import { AWS_UNIT_RATES_USD, awsComputeMonthlyPrice, regionalUsd, roundUsd } from "./pricing";

/** Default seconds after a scale-out before Application Auto Scaling may scale out again. */
export const DEFAULT_ECS_SCALE_OUT_COOLDOWN_SECONDS = 60;

/** Default seconds after a scale-in before Application Auto Scaling may scale in again. */
export const DEFAULT_ECS_SCALE_IN_COOLDOWN_SECONDS = 300;

/** All `compute.config` keys belonging to ECS Application Auto Scaling. */
export const ECS_AUTOSCALE_CONFIG_KEYS = [
  "minCopies",
  "maxCopies",
  "cpuTargetPercent",
  "requestsPerTarget",
  "scaleOutCooldownSeconds",
  "scaleInCooldownSeconds",
  "allowScaleInRemoval",
  "monthlyBudgetCapUsd",
] as const;

/** Validated ECS Application Auto Scaling recipe read from an `AwsTarget`. */
export interface AwsEcsAutoscaleConfig {
  readonly minCopies: number;
  readonly maxCopies: number;
  /** Target average CPU utilization percentage (`ECSServiceAverageCPUUtilization`), when set. */
  readonly cpuTargetPercent?: number;
  /** Target ALB request count per target (`ALBRequestCountPerTarget`), when set. */
  readonly requestsPerTarget?: number;
  readonly scaleOutCooldownSeconds: number;
  readonly scaleInCooldownSeconds: number;
  /**
   * Whether Application Auto Scaling may scale in (remove running tasks down to `minCopies`).
   * Maps to `disable_scale_in = !allowScaleInRemoval` on every target tracking policy.
   */
  readonly allowScaleInRemoval: boolean;
  /** Monthly USD budget cap proven to cover fixed costs plus `maxCopies` tasks. */
  readonly monthlyBudgetCapUsd: number;
}

/** Worst-case monthly cost breakdown at `autoscale.maxCopies` tasks. */
export interface AwsEcsAutoscaleMaxCost {
  readonly fixedMonthlyUsd: number;
  readonly maxComputeMonthlyUsd: number;
  readonly maxTotalMonthlyUsd: number;
}

/** True when any ECS Application Auto Scaling key is present in `target.components.compute.config`. */
export function hasEcsAutoscaleConfig(target: Pick<AwsTarget, "components">): boolean {
  const cfg = target.components.compute?.config;
  if (cfg === undefined) return false;
  return ECS_AUTOSCALE_CONFIG_KEYS.some((key) => cfg[key] !== undefined);
}

function requirePositiveInt(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `${label} must be a whole number from ${min} to ${max} (got ${String(value)}).`,
    );
  }
  return value;
}

function requireCooldown(value: unknown, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  return requirePositiveInt(value, label, 0, 86_400);
}

/**
 * Parses and validates ECS Application Auto Scaling settings from `target`.
 * Returns `undefined` when no autoscaling key is configured on `target.components.compute.config`.
 */
export function ecsAutoscaleConfig(target: AwsTarget): AwsEcsAutoscaleConfig | undefined {
  if (!hasEcsAutoscaleConfig(target)) return undefined;

  if (target.compute !== "ecs-fargate" && target.compute !== "ecs-ec2") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `AWS ECS Application Auto Scaling works only on ecs-fargate or ecs-ec2 (got "${target.compute}"). Switch compute (--set compute.service=ecs-fargate) or remove the compute autoscaling fields.`,
    );
  }

  const cfg = target.components.compute?.config ?? {};
  if (cfg.minCopies === undefined || cfg.maxCopies === undefined) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "ECS autoscaling requires both compute.minCopies and compute.maxCopies (for example, --set compute.minCopies=1 --set compute.maxCopies=4).",
    );
  }

  const minCopies = requirePositiveInt(cfg.minCopies, "compute.minCopies", 1, 50);
  const maxCopies = requirePositiveInt(cfg.maxCopies, "compute.maxCopies", 2, 50);
  if (maxCopies <= minCopies) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `compute.maxCopies (${maxCopies}) must be greater than compute.minCopies (${minCopies}).`,
    );
  }

  let cpuTargetPercent: number | undefined;
  if (cfg.cpuTargetPercent !== undefined) {
    if (
      typeof cfg.cpuTargetPercent !== "number" ||
      !Number.isFinite(cfg.cpuTargetPercent) ||
      cfg.cpuTargetPercent <= 0 ||
      cfg.cpuTargetPercent > 100
    ) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `compute.cpuTargetPercent must be a number above 0 and at most 100 (got ${String(cfg.cpuTargetPercent)}).`,
      );
    }
    cpuTargetPercent = cfg.cpuTargetPercent;
  }

  let requestsPerTarget: number | undefined;
  if (cfg.requestsPerTarget !== undefined) {
    if (
      typeof cfg.requestsPerTarget !== "number" ||
      !Number.isFinite(cfg.requestsPerTarget) ||
      cfg.requestsPerTarget <= 0
    ) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `compute.requestsPerTarget must be a positive number (got ${String(cfg.requestsPerTarget)}).`,
      );
    }
    if (!ecsWeb(target)) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        "compute.requestsPerTarget uses ALBRequestCountPerTarget, which requires an Application Load Balancer; this ECS service has no ALB (compute.alb=false). Use compute.cpuTargetPercent instead.",
      );
    }
    requestsPerTarget = cfg.requestsPerTarget;
  }

  if (cpuTargetPercent === undefined && requestsPerTarget === undefined) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "ECS autoscaling requires at least one target-tracking trigger: set compute.cpuTargetPercent (1-100) and/or compute.requestsPerTarget (> 0).",
    );
  }

  const scaleOutCooldownSeconds = requireCooldown(
    cfg.scaleOutCooldownSeconds,
    "compute.scaleOutCooldownSeconds",
    DEFAULT_ECS_SCALE_OUT_COOLDOWN_SECONDS,
  );
  const scaleInCooldownSeconds = requireCooldown(
    cfg.scaleInCooldownSeconds,
    "compute.scaleInCooldownSeconds",
    DEFAULT_ECS_SCALE_IN_COOLDOWN_SECONDS,
  );

  if (cfg.allowScaleInRemoval !== undefined && typeof cfg.allowScaleInRemoval !== "boolean") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `compute.allowScaleInRemoval must be true or false (got ${String(cfg.allowScaleInRemoval)}).`,
    );
  }
  const allowScaleInRemoval = cfg.allowScaleInRemoval === true;

  const computeCap = cfg.monthlyBudgetCapUsd;
  const pinCap = target.pins.budgetCapUsd;
  if (
    computeCap !== undefined &&
    (typeof computeCap !== "number" || !Number.isFinite(computeCap) || computeCap <= 0)
  ) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `compute.monthlyBudgetCapUsd must be a positive USD amount (got ${String(computeCap)}).`,
    );
  }
  const caps = [computeCap, pinCap].filter(
    (c): c is number => typeof c === "number" && Number.isFinite(c) && c > 0,
  );
  if (caps.length === 0) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "ECS autoscaling requires a positive monthly USD budget cap so OpsCrew can prove maxCopies fits within it. Set --set pins.budgetCapUsd=<usd> or --set compute.monthlyBudgetCapUsd=<usd>.",
    );
  }
  const effectiveCap = Math.min(...caps);

  return {
    minCopies,
    maxCopies,
    ...(cpuTargetPercent === undefined ? {} : { cpuTargetPercent }),
    ...(requestsPerTarget === undefined ? {} : { requestsPerTarget }),
    scaleOutCooldownSeconds,
    scaleInCooldownSeconds,
    allowScaleInRemoval,
    monthlyBudgetCapUsd: roundUsd(effectiveCap),
  };
}

/**
 * Initial `desired_count` for `aws_ecs_service.app` when autoscaling is enabled: uses
 * `compute.config.desiredCount` when set (refusing values outside `[minCopies, maxCopies]`),
 * otherwise `autoscale.minCopies`.
 */
export function ecsAutoscaleInitialDesiredCount(
  target: AwsTarget,
  autoscale: AwsEcsAutoscaleConfig,
): number {
  const raw = target.components.compute?.config.desiredCount;
  if (raw === undefined) return autoscale.minCopies;
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < autoscale.minCopies ||
    raw > autoscale.maxCopies
  ) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `compute.desiredCount (${String(raw)}) must be a whole number between compute.minCopies (${autoscale.minCopies}) and compute.maxCopies (${autoscale.maxCopies}).`,
    );
  }
  return raw;
}

/**
 * Computes the worst-case monthly USD cost of `target` when Application Auto Scaling runs all
 * `autoscale.maxCopies` tasks (plus every fixed non-compute component and observability add-on).
 * Refuses when the compute's unit price is unknown so a cap check never passes on missing data.
 */
export function ecsAutoscaleMaxMonthlyCost(
  target: AwsTarget,
  autoscale: AwsEcsAutoscaleConfig,
): AwsEcsAutoscaleMaxCost {
  const compute = target.components.compute;
  const atMax: AwsTarget = {
    ...target,
    components: {
      ...target.components,
      ...(compute === undefined
        ? {}
        : {
            compute: {
              ...compute,
              config: {
                ...compute.config,
                desiredCount: autoscale.maxCopies,
              },
            },
          }),
    },
  };

  const priced = awsComputeMonthlyPrice(atMax);
  if (priced === undefined || priced.unpriced !== undefined) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `Cannot prove ECS autoscaling fits your $${autoscale.monthlyBudgetCapUsd}/mo cap because OpsCrew has no price for this compute configuration${priced?.unpriced ? ` (${priced.unpriced})` : ""}. Pick a priced instance or Fargate task size before enabling autoscaling.`,
    );
  }

  let fixedMonthlyUsd = 0;
  for (const [key, comp] of Object.entries(target.components)) {
    if (key === "compute") continue;
    fixedMonthlyUsd += roundUsd(comp.monthlyCostUsd);
  }
  if (target.observability.containerInsights) {
    fixedMonthlyUsd += regionalUsd(AWS_UNIT_RATES_USD.containerInsightsMonthly, target.region);
  }
  if (target.observability.managedGrafana) {
    fixedMonthlyUsd += AWS_UNIT_RATES_USD.managedGrafanaMonthly;
  }
  if (target.observability.openSearch) {
    fixedMonthlyUsd += regionalUsd(
      AWS_UNIT_RATES_USD.openSearchServerlessMinMonthly,
      target.region,
    );
  }

  fixedMonthlyUsd = roundUsd(fixedMonthlyUsd);
  const maxComputeMonthlyUsd = roundUsd(priced.monthlyUsd);
  const maxTotalMonthlyUsd = roundUsd(fixedMonthlyUsd + maxComputeMonthlyUsd);
  return { fixedMonthlyUsd, maxComputeMonthlyUsd, maxTotalMonthlyUsd };
}

/**
 * Enforces ADR 0042 D11's budget cap rule: refuses when fixed monthly costs plus `maxCopies`
 * tasks at their price exceed `autoscale.monthlyBudgetCapUsd`, because AWS Application Auto
 * Scaling cannot refuse a scale-out on cost.
 */
export function checkEcsAutoscaleBudget(
  target: AwsTarget,
  autoscale: AwsEcsAutoscaleConfig,
): AwsEcsAutoscaleMaxCost {
  const cost = ecsAutoscaleMaxMonthlyCost(target, autoscale);
  if (cost.maxTotalMonthlyUsd > autoscale.monthlyBudgetCapUsd) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `ECS autoscaling refused: at maxCopies=${autoscale.maxCopies}, fixed costs ($${cost.fixedMonthlyUsd.toFixed(2)}/mo) plus compute at max capacity ($${cost.maxComputeMonthlyUsd.toFixed(2)}/mo) total $${cost.maxTotalMonthlyUsd.toFixed(2)}/mo, which exceeds the monthly budget cap of $${autoscale.monthlyBudgetCapUsd.toFixed(2)}/mo. AWS Application Auto Scaling cannot refuse a scale-out on cost. Lower compute.maxCopies, pick a smaller task or instance size, or raise pins.budgetCapUsd / compute.monthlyBudgetCapUsd.`,
    );
  }
  return cost;
}

/**
 * Plain-English summary of the ECS autoscaling recipe and who can exceed its bounds
 * (ADR 0042 D11), used in design output and `iac-apply` approval details.
 */
export function ecsAutoscaleSummary(
  target: AwsTarget,
  autoscale: AwsEcsAutoscaleConfig,
  serviceName?: string,
): string {
  const cost = ecsAutoscaleMaxMonthlyCost(target, autoscale);
  const triggers = [
    ...(autoscale.cpuTargetPercent === undefined
      ? []
      : [`CPU target ${autoscale.cpuTargetPercent}% (ECSServiceAverageCPUUtilization)`]),
    ...(autoscale.requestsPerTarget === undefined
      ? []
      : [`ALB ${autoscale.requestsPerTarget} requests/target (ALBRequestCountPerTarget)`]),
  ].join(" and ");
  const scaleIn = autoscale.allowScaleInRemoval
    ? `scale-in enabled (Application Auto Scaling removes tasks down to ${autoscale.minCopies} without asking again)`
    : "scale-in disabled (disable_scale_in = true)";
  const svc = serviceName ?? target.compute;
  const ec2Note =
    target.compute === "ecs-ec2" ? " or the EC2 Auto Scaling group (autoscaling:*)" : "";
  return (
    `ECS Application Auto Scaling on ${svc}: ${autoscale.minCopies}-${autoscale.maxCopies} tasks, ` +
    `triggers: ${triggers}, cooldowns: scale-out ${autoscale.scaleOutCooldownSeconds}s / scale-in ${autoscale.scaleInCooldownSeconds}s, ` +
    `worst-case max cost $${cost.maxTotalMonthlyUsd.toFixed(2)}/mo <= $${autoscale.monthlyBudgetCapUsd.toFixed(2)}/mo cap, ${scaleIn}. ` +
    `Who can exceed these bounds: anyone in the AWS account who can modify the Application Auto Scaling scalable target (application-autoscaling:*)${ec2Note} or the ECS service's desired count (ecs:UpdateService). ` +
    "OpsCrew holds no runtime credential and the GitHub OIDC deploy role holds no application-autoscaling:* or autoscaling:* permissions (note: AWS IAM cannot restrict desiredCount separately on ecs:UpdateService, which the deploy workflow never passes)."
  );
}
