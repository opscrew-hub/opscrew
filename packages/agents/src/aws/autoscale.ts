/**
 * Core-side reader for ECS Application Auto Scaling settings on `AwsTarget` (Feature 058,
 * ADR 0042 D11), keeping `@opscrew/agents` independent of `@opscrew/provider-aws` (ADR 0040).
 */
import type { AwsTarget } from "@opscrew/plan-schema";

export interface AwsTargetAutoscaleView {
  readonly minCopies: number;
  readonly maxCopies: number;
  readonly cpuTargetPercent?: number;
  readonly requestsPerTarget?: number;
  readonly scaleOutCooldownSeconds: number;
  readonly scaleInCooldownSeconds: number;
  readonly allowScaleInRemoval: boolean;
  readonly monthlyBudgetCapUsd?: number;
}

/** Reads validated ECS autoscaling summary fields from `target`, or `undefined` when off. */
export function awsTargetAutoscale(target: AwsTarget): AwsTargetAutoscaleView | undefined {
  if (target.compute !== "ecs-fargate" && target.compute !== "ecs-ec2") return undefined;
  const cfg = target.components.compute?.config;
  if (cfg === undefined) return undefined;
  const minCopies = cfg.minCopies;
  const maxCopies = cfg.maxCopies;
  if (typeof minCopies !== "number" || typeof maxCopies !== "number") return undefined;
  const cpuTargetPercent =
    typeof cfg.cpuTargetPercent === "number" ? cfg.cpuTargetPercent : undefined;
  const requestsPerTarget =
    typeof cfg.requestsPerTarget === "number" ? cfg.requestsPerTarget : undefined;
  const scaleOutCooldownSeconds =
    typeof cfg.scaleOutCooldownSeconds === "number" ? cfg.scaleOutCooldownSeconds : 60;
  const scaleInCooldownSeconds =
    typeof cfg.scaleInCooldownSeconds === "number" ? cfg.scaleInCooldownSeconds : 300;
  const allowScaleInRemoval = cfg.allowScaleInRemoval === true;
  const caps = [cfg.monthlyBudgetCapUsd, target.pins.budgetCapUsd].filter(
    (c): c is number => typeof c === "number" && Number.isFinite(c) && c > 0,
  );
  const monthlyBudgetCapUsd = caps.length > 0 ? Math.min(...caps) : undefined;
  return {
    minCopies,
    maxCopies,
    ...(cpuTargetPercent === undefined ? {} : { cpuTargetPercent }),
    ...(requestsPerTarget === undefined ? {} : { requestsPerTarget }),
    scaleOutCooldownSeconds,
    scaleInCooldownSeconds,
    allowScaleInRemoval,
    ...(monthlyBudgetCapUsd === undefined ? {} : { monthlyBudgetCapUsd }),
  };
}

/** Plain-English ADR 0042 D11 summary for design output and `iac-apply` approval details. */
export function awsAutoscaleApprovalText(
  target: AwsTarget,
  autoscale: AwsTargetAutoscaleView,
  serviceName: string,
): string {
  const triggers = [
    ...(autoscale.cpuTargetPercent === undefined
      ? []
      : [`CPU target ${autoscale.cpuTargetPercent}%`]),
    ...(autoscale.requestsPerTarget === undefined
      ? []
      : [`ALB ${autoscale.requestsPerTarget} req/target`]),
  ].join(" and ");
  const cap =
    autoscale.monthlyBudgetCapUsd === undefined
      ? "unspecified cap"
      : `$${autoscale.monthlyBudgetCapUsd.toFixed(2)}/mo cap`;
  const scaleIn = autoscale.allowScaleInRemoval
    ? `scale-in enabled (Application Auto Scaling removes tasks down to ${autoscale.minCopies} without asking again)`
    : "scale-in disabled (disable_scale_in = true)";
  const ec2Note =
    target.compute === "ecs-ec2" ? " or the EC2 Auto Scaling group (autoscaling:*)" : "";
  return (
    `ECS Application Auto Scaling (${serviceName}): ${autoscale.minCopies}-${autoscale.maxCopies} tasks, ` +
    `triggers: ${triggers || "none"}, cooldowns: scale-out ${autoscale.scaleOutCooldownSeconds}s / scale-in ${autoscale.scaleInCooldownSeconds}s, ` +
    `${cap}, ${scaleIn}. ` +
    `Who can exceed bounds: anyone in the AWS account who can modify the Application Auto Scaling scalable target (application-autoscaling:*)${ec2Note} or the ECS service's desired count (ecs:UpdateService); ` +
    "the GitHub OIDC deploy role holds no application-autoscaling:* or autoscaling:* permissions."
  );
}
