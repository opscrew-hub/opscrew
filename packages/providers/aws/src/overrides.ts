/**
 * Override engine for `opscrew design --set <component>.<field>=<value>` on AWS targets
 * (Feature 034, US2, ADR 0040 D6). Re-validates guardrails, re-prices, and returns a plain-English
 * cost & field diff before apply.
 */
import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  AWS_CLOUDFRONT_VALIDATED_NAMES,
  type AwsTarget,
  AwsTargetSchema,
  isAwsAtlasDedicatedTier,
  isAwsAuroraDatabaseService,
  isAwsEc2EbsDatabaseService,
  isAwsMongoDbAtlasService,
  isAwsSesEmailService,
} from "@opscrew/plan-schema";
import { requireAwsAppServices } from "./app-services";
import { awsComputeArchitecture, FIXED_ARCHITECTURE_COMPUTES } from "./architecture";
import { ATLAS_DEFAULT_TIER, atlasMonthlyUsd, buildAtlasDecision } from "./atlas";
import {
  AURORA_DEFAULT_MIN_ACU,
  AURORA_DEFAULT_STORAGE_GB,
  auroraMonthlyUsd,
  buildAuroraDecision,
} from "./aurora";
import { AwsProviderError } from "./connector";
import { awsEdgeDecision } from "./design";
import {
  buildEc2DbDecision,
  EC2_DB_DEFAULT_INSTANCE_TYPE,
  EC2_DB_DEFAULT_RETENTION_DAYS,
  EC2_DB_DEFAULT_STORAGE_GB,
  EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE,
  EC2_DB_MONGODB_DEFAULT_STORAGE_GB,
  ec2DbMonthlyUsd,
  ec2DbPlacementFor,
} from "./ec2-db";
import {
  checkEcsAutoscaleBudget,
  ecsAutoscaleConfig,
  ecsAutoscaleInitialDesiredCount,
} from "./ecs-autoscale";
import { checkEcsEc2Fit } from "./ecs-task";
import { awsBucketPrice, checkBucketSetting } from "./file-access";
import {
  AWS_CLOUDFRONT_TRAFFIC,
  AWS_UNIT_RATES_USD,
  awsComputeMonthlyPrice,
  awsRegionMultiplier,
  estimateAwsMonthlyCost,
  natMonthlyUsd,
  regionalUsd,
  roundUsd,
} from "./pricing";
import { awsSesConfig, buildSesDecision, sesMonthlyUsd } from "./ses-smtp";

export interface AwsOverrideEntry {
  readonly path: string;
  readonly rawValue: string;
  readonly value: string | number | boolean;
}

export interface AwsOverrideResult {
  readonly target: AwsTarget;
  readonly beforeMonthlyUsd: number;
  readonly afterMonthlyUsd: number;
  readonly deltaMonthlyUsd: number;
  readonly changes: readonly string[];
  readonly warnings: readonly string[];
}

/**
 * Switches the target's compute service. On EC2 or Lightsail the hardware decides the architecture,
 * so the old compute's designed `compute.architecture` (Fargate's or Lambda's) goes. So does the
 * instance type `designed` for one server with Compose, too small for two copies of an ECS task.
 */
function switchCompute(draft: AwsTarget, service: string, designed: AwsTarget): void {
  (draft as unknown as Record<string, unknown>).compute = service;
  const comp = draft.components.compute;
  if (comp === undefined) return;
  if (
    service === "ecs-ec2" &&
    designed.compute === "ec2-compose" &&
    comp.config.instanceType === designed.components.compute?.config.instanceType
  ) {
    delete comp.config.instanceType;
  }
  comp.service = service;
  if (FIXED_ARCHITECTURE_COMPUTES.includes(service)) delete comp.config.architecture;
}

/** Parses `true`/`false`/number/string literals from a CLI `--set key=value` string. */
function parseScalar(raw: string): string | number | boolean {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

/** Parses one `--set <path>=<value>` flag into a typed override entry. */
export function parseAwsSetFlag(expr: string): AwsOverrideEntry {
  const eq = expr.indexOf("=");
  if (eq <= 0 || eq === expr.length - 1) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `Invalid --set override "${expr}": expected <component>.<field>=<value> (for example, network.natGateway=false or database.multiAz=true).`,
    );
  }
  const path = expr.slice(0, eq).trim();
  const rawValue = expr.slice(eq + 1).trim();
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z][a-zA-Z0-9_-]*)*$/.test(path)) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `Invalid --set path "${path}": use dot-separated field names such as database.multiAz or observability.logsRetentionDays.`,
    );
  }
  return { path, rawValue, value: parseScalar(rawValue) };
}

/** Recomputes component cost adjustments when key cost-driving config fields change. */
function repriceComponent(
  name: string,
  service: string,
  config: Record<string, string | number | boolean>,
  currentUsd: number,
  region: string,
): number {
  if (name === "database" && (service === "rds-postgres" || service === "rds-mysql")) {
    const base =
      config.instanceClass === "db.t4g.small"
        ? AWS_UNIT_RATES_USD.rdsSmallSingleAzMonthly
        : AWS_UNIT_RATES_USD.rdsMicroSingleAzMonthly;
    const { storageGb } = config;
    const more = typeof storageGb === "number" ? Math.max(0, storageGb - 20) : 0;
    const disk = more * AWS_UNIT_RATES_USD.rdsGp3GbMonthly;
    return regionalUsd((base + disk) * (config.multiAz === true ? 2 : 1), region);
  }
  if (name === "database" && isAwsEc2EbsDatabaseService(service)) {
    const placement = config.placement === "colocated" ? "colocated" : "dedicated";
    const isMongo = service === "ec2-ebs-mongodb";
    const storageGb =
      typeof config.storageGb === "number"
        ? config.storageGb
        : isMongo
          ? EC2_DB_MONGODB_DEFAULT_STORAGE_GB
          : EC2_DB_DEFAULT_STORAGE_GB;
    const instanceType =
      typeof config.instanceType === "string"
        ? config.instanceType
        : isMongo
          ? EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE
          : EC2_DB_DEFAULT_INSTANCE_TYPE;
    return ec2DbMonthlyUsd({ placement, instanceType, storageGb, region }).monthlyUsd;
  }
  if (name === "database" && isAwsAuroraDatabaseService(service)) {
    const storageType = config.storageType === "aurora-iopt1" ? "aurora-iopt1" : "standard";
    const minAcu = typeof config.minAcu === "number" ? config.minAcu : AURORA_DEFAULT_MIN_ACU;
    const storageGb =
      typeof config.storageGb === "number" ? config.storageGb : AURORA_DEFAULT_STORAGE_GB;
    const multiAz = config.multiAz === true;
    return auroraMonthlyUsd({ storageType, minAcu, storageGb, multiAz, region }).monthlyUsd;
  }
  if (name === "database" && isAwsMongoDbAtlasService(service)) {
    const rawTier =
      typeof config.tier === "string" ? config.tier.trim().toUpperCase() : ATLAS_DEFAULT_TIER;
    const tier = isAwsAtlasDedicatedTier(rawTier) ? rawTier : ATLAS_DEFAULT_TIER;
    const privateLink = config.privateLink === true;
    return atlasMonthlyUsd({ tier, privateLink, region }).monthlyUsd;
  }
  if (name === "email" && isAwsSesEmailService(service)) {
    const monthlyEmails = typeof config.monthlyEmails === "number" ? config.monthlyEmails : 10_000;
    const pricingPlan = config.pricingPlan === "a-la-carte" ? "a-la-carte" : "essentials";
    return sesMonthlyUsd({ monthlyEmails, pricingPlan });
  }
  return currentUsd;
}

/**
 * Applies one or more `--set <component>.<field>=<value>` overrides to an `AwsTarget`, validates
 * the updated target through `AwsTargetSchema` (enforcing guardrails & pin rules), re-prices, and
 * reports the exact before/after monthly cost difference. `options.wafCustomRules` is the plan's
 * `security.wafCustomRules`, which an edge these overrides rebuild is priced by.
 */
export function applyAwsOverrides(
  target: AwsTarget,
  expressions: readonly string[],
  options: { readonly wafCustomRules?: boolean } = {},
): AwsOverrideResult {
  const before = estimateAwsMonthlyCost(target);
  const draft: AwsTarget = structuredClone(target);
  const changes: string[] = [];
  let computeChanged = false;
  let desiredCountExplicit = false;
  // The edge follows pins.cloudFront, pins.keepCloudflareDns and the compute (whether CloudFront
  // can front it).
  let edgeChanged = false;

  for (const expr of expressions) {
    const entry = parseAwsSetFlag(expr);
    const parts = entry.path.split(".");
    const [head, field, sub] = parts;
    // The compute's price reads the network too: instances behind a NAT Gateway have no IPv4.
    if (head === "compute" || head === "network" || entry.path === "pins.noNat") {
      computeChanged = true;
    }
    if (
      entry.path === "pins.cloudFront" ||
      entry.path === "pins.keepCloudflareDns" ||
      (parts.length === 1 && head === "compute") ||
      entry.path === "compute.service"
    ) {
      edgeChanged = true;
    }
    if (
      head === "compute" &&
      (field === "desiredCount" || (field === "config" && sub === "desiredCount"))
    ) {
      desiredCountExplicit = true;
    }

    if (parts.length === 1 && (head === "region" || head === "preset" || head === "compute")) {
      const prev = draft[head];
      if (head === "compute" && typeof entry.value === "string") {
        switchCompute(draft, entry.value, target);
      } else {
        (draft as unknown as Record<string, unknown>)[head] = entry.value;
      }
      if (head === "region") {
        // The compute is priced below, and a domain's edge and one secret cost the same everywhere.
        computeChanged = true;
        const factor = awsRegionMultiplier(String(entry.value)) / awsRegionMultiplier(String(prev));
        for (const name of ["database", "cache"]) {
          const component = draft.components[name];
          if (component === undefined) continue;
          component.monthlyCostUsd = roundUsd(component.monthlyCostUsd * factor);
        }
      }
      changes.push(`${head}: ${String(prev)} → ${String(entry.value)}`);
      continue;
    }

    if (head === "pins" && field !== undefined && parts.length === 2) {
      const prev = (draft.pins as Record<string, unknown>)[field];
      (draft.pins as Record<string, unknown>)[field] = entry.value;
      changes.push(`pins.${field}: ${String(prev ?? "unset")} → ${String(entry.value)}`);
      continue;
    }

    if (
      head === "observability" &&
      field !== "logsRetentionDays" &&
      ![false, "none"].includes(entry.value as false)
    ) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `OpsCrew sets up CloudWatch's logs and nothing more to watch the app, so it doesn't take --set ${expr}. Turn it on in the AWS console, or set observability.logsRetentionDays.`,
      );
    }

    if (head === "observability" && field !== undefined && parts.length === 2) {
      const prev = (draft.observability as Record<string, unknown>)[field];
      (draft.observability as Record<string, unknown>)[field] = entry.value;
      changes.push(`observability.${field}: ${String(prev)} → ${String(entry.value)}`);
      continue;
    }

    if (head === "guardrails" && field !== undefined && parts.length === 2) {
      const prev = (draft.guardrails as Record<string, unknown>)[field];
      (draft.guardrails as Record<string, unknown>)[field] = entry.value;
      changes.push(`guardrails.${field}: ${String(prev)} → ${String(entry.value)}`);
      continue;
    }

    if (head !== undefined && field !== undefined) {
      let comp = draft.components[head];
      // Allow explicit opt-in via `--set email.service=ses-smtp|ses-api` when `email` wasn't detected (FR-11411).
      if (
        comp === undefined &&
        head === "email" &&
        field === "service" &&
        parts.length === 2 &&
        typeof entry.value === "string" &&
        isAwsSesEmailService(entry.value)
      ) {
        const built = buildSesDecision({
          service: entry.value,
          compute: draft.compute,
        });
        draft.components.email = built;
        changes.push(`email.service: unset → ${entry.value}`);
        continue;
      }
      if (comp === undefined) {
        const known = Object.keys(draft.components).join(", ");
        throw new AwsProviderError(
          "INVALID_INPUT",
          `Unknown AWS component "${head}" in --set ${expr}. Available components: ${known}.`,
        );
      }
      const configKey = field === "config" && sub !== undefined ? sub : field;
      if (head === "storage" && typeof comp.config.appAccess === "boolean") {
        checkBucketSetting(configKey, expr);
      }
      if (field === "service" && parts.length === 2 && typeof entry.value === "string") {
        const prev = comp.service;
        if (head === "compute") {
          switchCompute(draft, entry.value, target);
        } else if (head === "email" && isAwsSesEmailService(entry.value)) {
          const existingSes = awsSesConfig(draft);
          draft.components.email = buildSesDecision({
            service: entry.value,
            compute: draft.compute,
            ...(existingSes === undefined
              ? {}
              : {
                  monthlyEmails: existingSes.monthlyEmails,
                  pricingPlan: existingSes.pricingPlan,
                  mailFromSubdomain: existingSes.mailFromSubdomain,
                  behaviorOnMxFailure: existingSes.behaviorOnMxFailure,
                  dmarcPolicy: existingSes.dmarcPolicy,
                }),
          });
          comp = draft.components.email;
          changes.push(`${head}.service: ${prev} → ${entry.value}`);
          continue;
        } else if (head === "database" && isAwsEc2EbsDatabaseService(entry.value)) {
          const placement = ec2DbPlacementFor(draft);
          if (placement === undefined) {
            throw new AwsProviderError(
              "INVALID_INPUT",
              draft.compute === "ec2-compose"
                ? `${entry.value} on ec2-compose (co-located placement) is not supported yet.`
                : `${entry.value} has no viable placement on ${draft.compute}${draft.components.network?.config.natGateway === true ? "" : " without a NAT Gateway"}: OpsCrew never puts a database machine in a public subnet or enables $14.60-$21.90/mo SSM Interface Endpoints.`,
              {
                hint:
                  draft.compute === "ec2-compose"
                    ? "Use RDS (`rds-postgres` / `rds-mysql`, $14.00/mo) on ec2-compose, or use dedicated EC2+EBS on `ecs-fargate` / `ecs-ec2` behind a NAT Gateway (`production-ha`)."
                    : "Use RDS (`rds-postgres` / `rds-mysql`, $14.00/mo), or enable a NAT Gateway (`production-ha`) on `ecs-fargate` / `ecs-ec2`.",
              },
            );
          }
          const isMongo = entry.value === "ec2-ebs-mongodb";
          const built = buildEc2DbDecision({
            service: entry.value,
            placement,
            region: draft.region,
            storageGb:
              typeof comp.config.storageGb === "number"
                ? comp.config.storageGb
                : isMongo
                  ? EC2_DB_MONGODB_DEFAULT_STORAGE_GB
                  : EC2_DB_DEFAULT_STORAGE_GB,
            backupRetentionDays:
              typeof comp.config.backupRetentionDays === "number"
                ? comp.config.backupRetentionDays
                : EC2_DB_DEFAULT_RETENTION_DAYS,
            ...(typeof comp.config.instanceType === "string"
              ? { instanceType: comp.config.instanceType }
              : {}),
          });
          draft.components.database = built;
          changes.push(`${head}.service: ${prev} → ${entry.value}`);
          continue;
        } else if (head === "database" && isAwsMongoDbAtlasService(entry.value)) {
          const rawTier =
            typeof comp.config.tier === "string"
              ? comp.config.tier.trim().toUpperCase()
              : ATLAS_DEFAULT_TIER;
          const built = buildAtlasDecision({
            region: draft.region,
            preset: draft.preset,
            ...(isAwsAtlasDedicatedTier(rawTier) ? { tier: rawTier } : {}),
            ...(typeof comp.config.privateLink === "boolean"
              ? { privateLink: comp.config.privateLink }
              : {}),
            ...(typeof comp.config.iamAuth === "boolean" ? { iamAuth: comp.config.iamAuth } : {}),
            ...(typeof comp.config.storageGb === "number" && comp.config.storageGb >= 10
              ? { storageGb: comp.config.storageGb }
              : {}),
            ...(typeof comp.config.backupRetentionDays === "number" &&
            comp.config.backupRetentionDays >= 1 &&
            comp.config.backupRetentionDays <= 365
              ? { backupRetentionDays: comp.config.backupRetentionDays }
              : {}),
            ...(typeof comp.config.atlasCidrBlock === "string"
              ? { atlasCidrBlock: comp.config.atlasCidrBlock }
              : {}),
          });
          draft.components.database = built;
          changes.push(`${head}.service: ${prev} → ${entry.value}`);
          continue;
        } else if (head === "database" && isAwsAuroraDatabaseService(entry.value)) {
          const built = buildAuroraDecision({
            service: entry.value,
            region: draft.region,
            preset: draft.preset,
            ...(typeof comp.config.minAcu === "number" ? { minAcu: comp.config.minAcu } : {}),
            ...(typeof comp.config.maxAcu === "number" ? { maxAcu: comp.config.maxAcu } : {}),
            ...(typeof comp.config.secondsUntilAutoPause === "number"
              ? { secondsUntilAutoPause: comp.config.secondsUntilAutoPause }
              : {}),
            ...(comp.config.storageType === "standard" || comp.config.storageType === "aurora-iopt1"
              ? { storageType: comp.config.storageType }
              : {}),
            ...(typeof comp.config.backupRetentionDays === "number" &&
            comp.config.backupRetentionDays >= 1 &&
            comp.config.backupRetentionDays <= 35
              ? { backupRetentionDays: comp.config.backupRetentionDays }
              : {}),
            ...(typeof comp.config.multiAz === "boolean" ? { multiAz: comp.config.multiAz } : {}),
          });
          draft.components.database = built;
          changes.push(`${head}.service: ${prev} → ${entry.value}`);
          continue;
        } else {
          comp.service = entry.value;
        }
        comp.monthlyCostUsd = repriceComponent(
          head,
          comp.service,
          comp.config,
          comp.monthlyCostUsd,
          draft.region,
        );
        changes.push(`${head}.service: ${prev} → ${entry.value}`);
        continue;
      }
      const prev = comp.config[configKey];
      comp.config[configKey] = entry.value;
      comp.monthlyCostUsd = repriceComponent(
        head,
        comp.service,
        comp.config,
        comp.monthlyCostUsd,
        draft.region,
      );
      changes.push(`${head}.${configKey}: ${String(prev ?? "unset")} → ${String(entry.value)}`);
      continue;
    }

    throw new AwsProviderError("INVALID_INPUT", `Unsupported --set override "${expr}".`);
  }

  const edge = draft.components.edge;
  if (edgeChanged && edge !== undefined) {
    const fallback = AWS_CLOUDFRONT_TRAFFIC["<1k"];
    const { monthlyRequests, monthlyGbOut } = edge.config;
    const rebuilt = awsEdgeDecision({
      compute: draft.compute,
      components: draft.components,
      region: draft.region,
      pins: draft.pins,
      traffic: {
        monthlyRequests:
          typeof monthlyRequests === "number" ? monthlyRequests : fallback.monthlyRequests,
        monthlyGbOut: typeof monthlyGbOut === "number" ? monthlyGbOut : fallback.monthlyGbOut,
      },
      ...(options.wafCustomRules === false ? { wafCustomRules: false } : {}),
    });
    // Without CloudFront its validated names go too: turned on again, it starts over.
    const { cloudFront: _dropped, [AWS_CLOUDFRONT_VALIDATED_NAMES]: names, ...kept } = edge.config;
    const validated: Record<string, string | number | boolean> =
      rebuilt.service === AWS_CLOUDFRONT_EDGE_SERVICE && names !== undefined
        ? { [AWS_CLOUDFRONT_VALIDATED_NAMES]: names }
        : {};
    draft.components.edge = { ...rebuilt, config: { ...kept, ...validated, ...rebuilt.config } };
  }

  // Keep an EC2+EBS database's placement and price aligned if compute or network changed.
  const dbComp = draft.components.database;
  if (dbComp !== undefined && isAwsEc2EbsDatabaseService(dbComp.service)) {
    const inferred = ec2DbPlacementFor(draft);
    if (inferred !== undefined && dbComp.config.placement !== inferred) {
      const rebuilt = buildEc2DbDecision({
        service: dbComp.service,
        placement: inferred,
        region: draft.region,
        storageGb:
          typeof dbComp.config.storageGb === "number"
            ? dbComp.config.storageGb
            : EC2_DB_DEFAULT_STORAGE_GB,
        backupRetentionDays:
          typeof dbComp.config.backupRetentionDays === "number"
            ? dbComp.config.backupRetentionDays
            : EC2_DB_DEFAULT_RETENTION_DAYS,
        ...(typeof dbComp.config.instanceType === "string"
          ? { instanceType: dbComp.config.instanceType }
          : {}),
      });
      draft.components.database = {
        ...rebuilt,
        config: {
          ...rebuilt.config,
          ...(typeof dbComp.config.requireTls === "boolean"
            ? { requireTls: dbComp.config.requireTls }
            : {}),
        },
      };
    }
  }

  const parsed = AwsTargetSchema.safeParse(draft);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.join(".") ?? "target";
    throw new AwsProviderError(
      "INVALID_INPUT",
      `Override rejected at ${where}: ${first?.message ?? "invalid AWS target"}.`,
    );
  }

  // Refuses an architecture AWS doesn't run, or one the compute's hardware doesn't, at --set time.
  awsComputeArchitecture(parsed.data);
  // Validates ECS Application Auto Scaling bounds, triggers, and worst-case cap (ADR 0042 D11).
  const autoscale = ecsAutoscaleConfig(parsed.data);
  if (autoscale !== undefined && parsed.data.components.compute !== undefined) {
    const cfg = parsed.data.components.compute.config;
    cfg.scaleOutCooldownSeconds = autoscale.scaleOutCooldownSeconds;
    cfg.scaleInCooldownSeconds = autoscale.scaleInCooldownSeconds;
    cfg.allowScaleInRemoval = autoscale.allowScaleInRemoval;
    if (!desiredCountExplicit) {
      const current = typeof cfg.desiredCount === "number" ? cfg.desiredCount : autoscale.minCopies;
      cfg.desiredCount = Math.min(autoscale.maxCopies, Math.max(autoscale.minCopies, current));
      computeChanged = true;
    } else {
      ecsAutoscaleInitialDesiredCount(parsed.data, autoscale);
    }
  }
  // A database or cache OpsCrew doesn't make, or has no price for, or the compute can't reach.
  requireAwsAppServices(parsed.data);
  // And an ECS on EC2 task size two copies of which don't fit one instance.
  checkEcsEc2Fit(parsed.data);
  const { network, storage } = parsed.data.components;
  if (storage !== undefined) Object.assign(storage, awsBucketPrice(parsed.data));
  if (network !== undefined) network.monthlyCostUsd = natMonthlyUsd(parsed.data);
  // Reprices the compute once all its fields are set: its architecture, instance type or size.
  const compute = parsed.data.components.compute;
  const repriced = computeChanged ? awsComputeMonthlyPrice(parsed.data) : undefined;
  if (compute !== undefined && repriced !== undefined) compute.monthlyCostUsd = repriced.monthlyUsd;
  if (autoscale !== undefined) {
    checkEcsAutoscaleBudget(parsed.data, autoscale);
  }
  const after = estimateAwsMonthlyCost(parsed.data);
  return {
    target: parsed.data,
    beforeMonthlyUsd: before.totalMonthlyUsd,
    afterMonthlyUsd: after.totalMonthlyUsd,
    deltaMonthlyUsd: roundUsd(after.totalMonthlyUsd - before.totalMonthlyUsd),
    changes,
    warnings: after.warnings,
  };
}
