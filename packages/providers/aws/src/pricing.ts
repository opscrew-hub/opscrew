/**
 * Dated AWS baseline pricing catalog (`us-east-1`, On-Demand Linux, 730 h/mo; checked 2026-11-26 in
 * `specs/034-aws/research.md`; compute rates per architecture read 2026-12-02) and itemized monthly
 * cost estimator.
 */
import type { ManagedCloudCostLine, ManagedCloudRegion } from "@opscrew/contracts";
import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  type AwsTarget,
  isAwsAuroraDatabaseService,
  isAwsMongoDbAtlasService,
  isAwsSesEmailService,
  type Region,
  type UserScale,
} from "@opscrew/plan-schema";
import {
  type AwsComputeShape,
  type AwsCpuArchitecture,
  awsComputeArchitecture,
} from "./architecture";
import { atlasConfig, atlasWarnings } from "./atlas";
import { auroraConfig, auroraZeroAcuWarnings } from "./aurora";
import { AwsProviderError } from "./connector";
import {
  type AwsNetworkShape,
  awsBehindNat,
  ECS_EC2_ROOT_VOLUME_GB,
  ec2ComposeVolumeGb,
  ecsEc2Capacity,
  ecsJobs,
  ecsWorkerCopiesMb,
  fargateTaskSize,
} from "./ecs-task";

/** Date the static baseline prices were verified against official AWS pricing pages. */
export const AWS_PRICES_AS_OF = "2026-11-26" as const;

const DEFAULT_AWS_REGION: ManagedCloudRegion = {
  id: "us-east-1",
  label: "US East (N. Virginia)",
  geography: "us-east",
  priceMultiplier: 1.0,
  supportsLambdaWeb: true,
};

/** AWS commercial regions supported by OpsCrew, with relative pricing multipliers vs `us-east-1`. */
export const AWS_REGIONS: readonly ManagedCloudRegion[] = [
  DEFAULT_AWS_REGION,
  {
    id: "us-west-2",
    label: "US West (Oregon)",
    geography: "us-west",
    priceMultiplier: 1.0,
    supportsLambdaWeb: true,
  },
  {
    id: "eu-central-1",
    label: "Europe (Frankfurt)",
    geography: "eu-central",
    priceMultiplier: 1.12,
    supportsLambdaWeb: true,
  },
  {
    id: "eu-north-1",
    label: "Europe (Stockholm)",
    geography: "eu-north",
    priceMultiplier: 1.04,
    supportsLambdaWeb: false,
  },
  {
    id: "ap-southeast-1",
    label: "Asia Pacific (Singapore)",
    geography: "ap-southeast",
    priceMultiplier: 1.15,
    supportsLambdaWeb: true,
  },
] as const;

/** Default AWS region for each provider-neutral OpsCrew geography. */
export function awsRegionFor(geography: Region): ManagedCloudRegion {
  return AWS_REGIONS.find((r) => r.geography === geography) ?? DEFAULT_AWS_REGION;
}

/** Looks up an AWS region by code (e.g., `eu-central-1`), falling back to `1.05` multiplier if custom. */
export function awsRegionMultiplier(region: string): number {
  return AWS_REGIONS.find((r) => r.id === region)?.priceMultiplier ?? 1.05;
}

/** Reference monthly USD rates (`us-east-1`, 730 h/mo, verified 2026-11-26). */
export const AWS_UNIT_RATES_USD = {
  /** Public IPv4 address ($0.005/hr, global). */
  publicIpv4Monthly: 3.65,
  /** NAT Gateway base ($0.045/hr) + 1 EIP ($3.65/mo). */
  natGatewayMonthly: 36.5,
  /** Application Load Balancer base ($0.0225/hr) + ~1 LCU floor. */
  albBaseMonthly: 18.0,
  /** Lightsail Containers Nano ($7) / Micro ($10) / Small ($25). */
  lightsailNanoMonthly: 7.0,
  lightsailMicroMonthly: 10.0,
  lightsailSmallMonthly: 25.0,
  /** EBS gp3 storage ($0.08/GB-month). */
  gp3GbMonthly: 0.08,
  /** EBS snapshot incremental storage ($0.05/GB-month, verified 2026-12-27). */
  ebsSnapshotGbMonthly: 0.05,
  /** AWS PrivateLink Interface VPC Endpoint ($0.01/hr * 730h = $7.30/mo per endpoint/AZ, verified 2026-12-27). */
  interfaceEndpointMonthly: 7.3,
  /** Lambda Web Functions low/spiky baseline on Arm (free-tier / minimal warm memory). */
  lambdaWebBaselineMonthly: 2.0,
  /** Lambda event functions' scheduled/queue baseline (256 MB on Arm). */
  lambdaEventBaselineMonthly: 1.0,
  /** RDS db.t4g.micro Single-AZ ($11.68 + $2.30 gp3 20 GB). */
  rdsMicroSingleAzMonthly: 14.0,
  rdsSmallSingleAzMonthly: 28.0,
  /** Each GB of RDS gp3 storage over those 20, Single-AZ ($0.115/GB-month). */
  rdsGp3GbMonthly: 0.115,
  /** ElastiCache for Valkey, one cache.t4g.micro node. */
  valkeyNodeMicroMonthly: 9.34,
  /** Secrets Manager single bundled JSON secret ($0.40/mo) vs SSM Parameter Store Standard ($0). */
  secretsManagerSingleMonthly: 0.4,
  ssmStandardMonthly: 0,
  /** S3 Standard, first 50 TB, and its requests; traffic to the internet after the free 100 GB. */
  s3GbMonthly: 0.023,
  s3PerThousandWrites: 0.005,
  s3PerThousandReads: 0.0004,
  egressPerGb: { default: 0.09, "ap-southeast-1": 0.12 } as Readonly<Record<string, number>>,
  freeEgressGb: 100,
  /** Route 53 hosted zone ($0.50/mo); Cloudflare DNS stays $0 on AWS. */
  route53ZoneMonthly: 0.5,
  /** CloudWatch Logs within 5 GB free tier ($0) vs paid ingestion estimate; Managed Grafana editor ($9/user/mo). */
  cloudWatchBasicMonthly: 0,
  containerInsightsMonthly: 5.0,
  managedGrafanaMonthly: 9.0,
  openSearchServerlessMinMonthly: 175.0,
  /** Amazon SES 2026 Essentials default ($0.16/1,000, $0 base, VDM included) vs à-la-carte ($0.10/1,000) & attachments ($0.12/GB), verified 2026-12-27. */
  sesEssentialsPerThousand: 0.16,
  sesALaCartePerThousand: 0.1,
  sesAttachmentGb: 0.12,
  /** Amazon Aurora Serverless v2 (`us-east-1`, verified 2026-12-27): Standard vs I/O-Optimized (`aurora-iopt1`) and excess backup storage. */
  auroraStandardAcuHourly: 0.12,
  auroraStandardStorageGbMonthly: 0.1,
  auroraStandardIoPerMillion: 0.2,
  auroraIoOptimizedAcuHourly: 0.16,
  auroraIoOptimizedStorageGbMonthly: 0.225,
  auroraBackupExcessGbMonthly: 0.021,
} as const;

/**
 * Amazon CloudFront pay-as-you-go rates for viewers in the United States, Mexico and Canada, and in
 * Europe, Israel and Türkiye, first 10 TB (research R8.6, checked 2026-12-12), with the free tier
 * every account gets each month. 1 TB is counted as 1,000 GB, the smaller reading.
 */
export const AWS_CLOUDFRONT_RATES_USD = {
  perGbOut: 0.085,
  freeGbOut: 1000,
  perTenThousandHttpsRequests: { us: 0.01, europe: 0.012 },
  freeRequests: 10_000_000,
  perMillionFunctionCalls: 0.1,
  freeFunctionCalls: 2_000_000,
} as const;

/** The monthly traffic a CloudFront price is estimated for. */
export interface AwsCloudFrontTraffic {
  readonly monthlyRequests: number;
  readonly monthlyGbOut: number;
}

/**
 * The traffic OpsCrew prices CloudFront for, from the interview's expected monthly users: about a
 * thousand requests and 50 MB per user a month. Past 10 TB it over-estimates, since the rate there
 * is lower.
 */
export const AWS_CLOUDFRONT_TRAFFIC: Readonly<Record<UserScale, AwsCloudFrontTraffic>> = {
  "<1k": { monthlyRequests: 1_000_000, monthlyGbOut: 50 },
  "1k-10k": { monthlyRequests: 10_000_000, monthlyGbOut: 500 },
  "10k-100k": { monthlyRequests: 100_000_000, monthlyGbOut: 5_000 },
  ">100k": { monthlyRequests: 1_000_000_000, monthlyGbOut: 50_000 },
};

/**
 * CloudFront's monthly price for `traffic` in front of an app in `region`: data out per GB, HTTPS
 * requests per 10,000 (Europe's rate for an app in an `eu-` region, else the US one), and one
 * CloudFront Function call per request (the probe rule) per million, each past its free tier.
 * `functionCalls` false leaves the Function calls out: the distribution has no Function (behind a
 * load balancer with the plan's `security.wafCustomRules` off, T8315).
 */
export function cloudFrontMonthlyUsd(
  traffic: AwsCloudFrontTraffic,
  region: string,
  functionCalls = true,
): number {
  const rates = AWS_CLOUDFRONT_RATES_USD;
  const past = (used: number, free: number) => Math.max(0, used - free);
  const perTenThousand = region.startsWith("eu-")
    ? rates.perTenThousandHttpsRequests.europe
    : rates.perTenThousandHttpsRequests.us;
  return roundUsd(
    past(traffic.monthlyGbOut, rates.freeGbOut) * rates.perGbOut +
      (past(traffic.monthlyRequests, rates.freeRequests) / 10_000) * perTenThousand +
      (functionCalls
        ? (past(traffic.monthlyRequests, rates.freeFunctionCalls) / 1_000_000) *
          rates.perMillionFunctionCalls
        : 0),
  );
}

/**
 * What one Single-AZ RDS server costs a month in `region`; undefined for a size that OpsCrew has no
 * price for.
 */
export function awsDatabaseMonthlyUsd(
  size: string,
  storageGb: number,
  region: string,
): number | undefined {
  const rates = AWS_UNIT_RATES_USD;
  const base =
    size === "db.t4g.micro"
      ? rates.rdsMicroSingleAzMonthly
      : size === "db.t4g.small"
        ? rates.rdsSmallSingleAzMonthly
        : undefined;
  if (base === undefined) return undefined;
  return regionalUsd(base + Math.max(0, storageGb - 20) * rates.rdsGp3GbMonthly, region);
}

/** Seconds AWS bills in a 730-hour month. */
const SECONDS_PER_MONTH = 730 * 3600;

/**
 * Fargate Linux rates per vCPU-second and per GB-second, `us-east-1`
 * (https://aws.amazon.com/fargate/pricing/, read 2026-12-02).
 */
export const AWS_FARGATE_RATES_USD: Readonly<
  Record<AwsCpuArchitecture, { readonly vcpuSecond: number; readonly gbSecond: number }>
> = {
  arm64: { vcpuSecond: 0.0000089944, gbSecond: 0.0000009889 },
  x86_64: { vcpuSecond: 0.000011244, gbSecond: 0.000001235 },
};

/**
 * Lambda duration per GB-second (first tier), `us-east-1`, from AWS's price list for Lambda
 * (https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSLambda/current/us-east-1/index.json,
 * published 2026-11-25, read 2026-12-02). That list names Lambda Web Functions rates for Arm only.
 */
export const AWS_LAMBDA_GB_SECOND_USD: Readonly<Record<AwsCpuArchitecture, number>> = {
  arm64: 0.0000133334,
  x86_64: 0.0000166667,
};

/**
 * EC2 On-Demand Linux hourly prices, `us-east-1`, for the burstable types the design picks (t4g)
 * and their x86_64 counterparts (t3, t3a), from AWS's price data behind
 * https://aws.amazon.com/ec2/pricing/on-demand/ (published 2026-12-01, read 2026-12-02).
 */
export const AWS_EC2_HOURLY_USD: Readonly<Record<string, number>> = {
  "t4g.nano": 0.0042,
  "t4g.micro": 0.0084,
  "t4g.small": 0.0168,
  "t4g.medium": 0.0336,
  "t4g.large": 0.0672,
  "t4g.xlarge": 0.1344,
  "t4g.2xlarge": 0.2688,
  "t3.nano": 0.0052,
  "t3.micro": 0.0104,
  "t3.small": 0.0208,
  "t3.medium": 0.0416,
  "t3.large": 0.0832,
  "t3.xlarge": 0.1664,
  "t3.2xlarge": 0.3328,
  "t3a.nano": 0.0047,
  "t3a.micro": 0.0094,
  "t3a.small": 0.0188,
  "t3a.medium": 0.0376,
  "t3a.large": 0.0752,
  "t3a.xlarge": 0.1504,
  "t3a.2xlarge": 0.3008,
};

/** One Fargate task's monthly `us-east-1` price for its CPU units (1024 = 1 vCPU) and memory. */
export function fargateTaskMonthlyUsd(
  cpuUnits: number,
  memoryMb: number,
  arch: AwsCpuArchitecture,
): number {
  const rate = AWS_FARGATE_RATES_USD[arch];
  return (
    ((cpuUnits / 1024) * rate.vcpuSecond + (memoryMb / 1024) * rate.gbSecond) * SECONDS_PER_MONTH
  );
}

/** An EC2 instance type's monthly `us-east-1` price, or `undefined` when OpsCrew has none. */
export function ec2InstanceMonthlyUsd(instanceType: string): number | undefined {
  const hourly = AWS_EC2_HOURLY_USD[instanceType];
  return hourly === undefined ? undefined : hourly * 730;
}

/**
 * One EC2 host's monthly price in `region`: the instance, its gp3 disk and (with `ipv4`) its public
 * IPv4 address. An instance type with no known price is left out (see `awsComputeMonthlyPrice`).
 */
export function ec2HostMonthlyUsd(
  instanceType: string,
  volumeGb: number,
  ipv4: boolean,
  region: string,
): number {
  const local =
    (ec2InstanceMonthlyUsd(instanceType) ?? 0) + volumeGb * AWS_UNIT_RATES_USD.gp3GbMonthly;
  return roundUsd(regionalUsd(local, region) + (ipv4 ? AWS_UNIT_RATES_USD.publicIpv4Monthly : 0));
}

/** A load balancer with its public IPv4 addresses, one in each of its two zones. */
export function albMonthlyUsd(region: string): number {
  const { albBaseMonthly, publicIpv4Monthly } = AWS_UNIT_RATES_USD;
  return roundUsd(regionalUsd(albBaseMonthly, region) + 2 * publicIpv4Monthly);
}

/** The one NAT Gateway OpsCrew makes for its own network; a network the user has keeps its own. */
export function natMonthlyUsd(target: AwsNetworkShape & Pick<AwsTarget, "region">): number {
  return awsBehindNat(target) && target.pins?.existingVpcId === undefined
    ? regionalUsd(AWS_UNIT_RATES_USD.natGatewayMonthly, target.region)
    : 0;
}

const EC2_PRICES_URL = "https://aws.amazon.com/ec2/pricing/on-demand/";

/** Lightsail container power prices per node, from `AWS_UNIT_RATES_USD`. */
const LIGHTSAIL_POWER_MONTHLY_USD: Readonly<Record<string, number>> = {
  nano: AWS_UNIT_RATES_USD.lightsailNanoMonthly,
  micro: AWS_UNIT_RATES_USD.lightsailMicroMonthly,
  small: AWS_UNIT_RATES_USD.lightsailSmallMonthly,
};

/**
 * The compute's monthly price from its design config and the architecture it runs (#87), and,
 * when AWS lists no price for part of it, the plain sentence saying what the estimate leaves out.
 * `undefined` for a compute OpsCrew has no price model for.
 *
 * - `ecs-fargate`: the web tasks, each worker copy (`ecsWorkerCopiesMb`) and the runs of the
 *   scheduled jobs (`ecsJobs`), each at its own size at the architecture's Fargate rate, the ALB
 *   (`alb`) and a public IPv4 address per task (none behind the NAT Gateway).
 * - `ecs-ec2`: the instances of `ecsEc2Capacity` (each with its root volume, and its public IPv4
 *   address unless it sits behind the NAT Gateway, `awsBehindNat`), and the ALB.
 * - `ec2-compose`: one `instanceType` host with its disk and public IPv4 address.
 * - `lightsail-containers`: the power's flat monthly price × `scale` (the same in every region).
 * - Lambda: the low-traffic baseline (Web Functions on Arm; event functions at the architecture's
 *   duration rate).
 */
export function awsComputeMonthlyPrice(
  target: AwsComputeShape & AwsNetworkShape & Pick<AwsTarget, "region">,
): { readonly monthlyUsd: number; readonly unpriced?: string } | undefined {
  const { compute, region } = target;
  const cfg = target.components.compute?.config ?? {};
  const arch = awsComputeArchitecture(target);
  const num = (key: string, fallback: number) =>
    typeof cfg[key] === "number" ? (cfg[key] as number) : fallback;
  const alb = cfg.alb !== false ? albMonthlyUsd(region) : 0;
  const instanceType = (fallback: string) =>
    typeof cfg.instanceType === "string" ? cfg.instanceType : fallback;
  const unpricedInstance = (type: string) =>
    ec2InstanceMonthlyUsd(type) === undefined
      ? `OpsCrew has no price for the instance type ${type}, so the estimate leaves the instance out. See its price at ${EC2_PRICES_URL}.`
      : undefined;
  const withNote = (monthlyUsd: number, unpriced: string | undefined) => ({
    monthlyUsd: roundUsd(monthlyUsd),
    ...(unpriced === undefined ? {} : { unpriced }),
  });

  switch (compute) {
    case "ecs-fargate": {
      const replicas = num("desiredCount", 1);
      const cpu = num("cpu", 256);
      // Each worker copy at its own size, the one its task definition gets (#87).
      const workers = ecsWorkerCopiesMb(target).map(
        (mb) => fargateTaskSize(cpu, mb) ?? { cpu, memoryMb: mb },
      );
      const usd =
        fargateTaskMonthlyUsd(cpu, num("memoryMb", 512), arch) * replicas +
        workers.reduce((sum, w) => sum + fargateTaskMonthlyUsd(w.cpu, w.memoryMb, arch), 0);
      // A public IPv4 address per task, web and worker alike (assign_public_ip), unless the tasks
      // sit behind the NAT Gateway with none (#87).
      const jobs = ecsJobs(target).map(({ memoryMb: mb, seconds }) => ({
        ...(fargateTaskSize(cpu, mb) ?? { cpu, memoryMb: mb }),
        months: seconds / SECONDS_PER_MONTH,
      }));
      const jobsUsd = jobs.reduce(
        (sum, job) => sum + fargateTaskMonthlyUsd(job.cpu, job.memoryMb, arch) * job.months,
        0,
      );
      const addresses = awsBehindNat(target)
        ? 0
        : replicas + workers.length + jobs.reduce((sum, job) => sum + job.months, 0);
      return withNote(
        regionalUsd(usd + jobsUsd, region) + alb + AWS_UNIT_RATES_USD.publicIpv4Monthly * addresses,
        undefined,
      );
    }
    case "ecs-ec2": {
      // The instances the HCL's Auto Scaling group runs, each with its root volume, and a public
      // IPv4 address unless they sit in private subnets behind the NAT Gateway (#87).
      const { instanceType: type, instances } = ecsEc2Capacity(target);
      const perInstance =
        (ec2InstanceMonthlyUsd(type) ?? 0) +
        ECS_EC2_ROOT_VOLUME_GB * AWS_UNIT_RATES_USD.gp3GbMonthly;
      const ipv4 = awsBehindNat(target) ? 0 : AWS_UNIT_RATES_USD.publicIpv4Monthly;
      return withNote(
        regionalUsd(perInstance * instances, region) + ipv4 * instances + alb,
        unpricedInstance(type),
      );
    }
    case "ec2-compose": {
      const type = instanceType("t4g.micro");
      return withNote(
        ec2HostMonthlyUsd(type, ec2ComposeVolumeGb(target), cfg.ipv4 !== false, region),
        unpricedInstance(type),
      );
    }
    case "lightsail-containers": {
      const power = typeof cfg.power === "string" ? cfg.power : "nano";
      const perNode = LIGHTSAIL_POWER_MONTHLY_USD[power];
      return withNote(
        (perNode ?? 0) * num("scale", 1),
        perNode === undefined
          ? `OpsCrew has no price for the Lightsail power ${power}, so the estimate leaves the container service out. See its price at https://aws.amazon.com/lightsail/pricing/.`
          : undefined,
      );
    }
    case "lambda-web":
      // awsComputeArchitecture refuses x86_64 here: AWS lists Web Functions prices for Arm only.
      return withNote(regionalUsd(AWS_UNIT_RATES_USD.lambdaWebBaselineMonthly, region), undefined);
    case "lambda-event":
      return withNote(
        regionalUsd(
          (AWS_UNIT_RATES_USD.lambdaEventBaselineMonthly * AWS_LAMBDA_GB_SECOND_USD[arch]) /
            AWS_LAMBDA_GB_SECOND_USD.arm64,
          region,
        ),
        undefined,
      );
    default:
      return undefined;
  }
}

/** Rounds USD amounts cleanly to 2 decimal places. */
export function roundUsd(amount: number): number {
  return Math.round(amount * 100) / 100;
}

/** Scales a `us-east-1` baseline USD price to `region` (keeping global fixed fees unchanged when flagged). */
export function regionalUsd(usEast1Usd: number, region: string, globalFixed = false): number {
  if (usEast1Usd === 0) return 0;
  return roundUsd(globalFixed ? usEast1Usd : usEast1Usd * awsRegionMultiplier(region));
}

/**
 * What the compute's price leaves out, if anything. A target whose architecture is refused gets
 * no note: its stored prices still add up, so the `--set` that fixes it can run.
 */
function unpricedCompute(target: AwsTarget): string | undefined {
  try {
    return awsComputeMonthlyPrice(target)?.unpriced;
  } catch (error) {
    if (error instanceof AwsProviderError) return undefined;
    throw error;
  }
}

/**
 * What CloudFront in front of the app does to the running app (research R8.8), among the design's
 * warnings whenever it's chosen.
 */
export const AWS_CLOUDFRONT_SWITCH_WARNING =
  "CloudFront in front of the app replaces its internet-facing load balancer with an internal one in the apply that creates the distribution (once the domain's certificates are issued). From then on the app is unreachable at the load balancer's old address until the domain points at CloudFront: in that same apply on Route 53, and right after it on Cloudflare.";

/** Itemizes monthly USD costs across all components and observability choices of an `AwsTarget`. */
export function estimateAwsMonthlyCost(target: AwsTarget): {
  readonly lines: readonly ManagedCloudCostLine[];
  readonly totalMonthlyUsd: number;
  readonly warnings: readonly string[];
} {
  const lines: ManagedCloudCostLine[] = [];
  const warnings: string[] = [];
  const unpriced = unpricedCompute(target);
  if (unpriced !== undefined) warnings.push(unpriced);

  for (const [key, comp] of Object.entries(target.components)) {
    lines.push({
      component: key,
      label: `${key} (${comp.service})`,
      monthlyUsd: roundUsd(comp.monthlyCostUsd),
      notes: comp.why,
    });
    if (key === "network" && comp.monthlyCostUsd > 0) {
      warnings.push(
        `NAT Gateway is enabled (~$${roundUsd(comp.monthlyCostUsd)}/mo + $0.045/GB processed). Set \`pins.noNat: true\` or switch to the \`lean\` preset to avoid NAT charges.`,
      );
    }
    if (key === "edge" && comp.service === AWS_CLOUDFRONT_EDGE_SERVICE) {
      warnings.push(AWS_CLOUDFRONT_SWITCH_WARNING);
    }
    if (key === "database" && /documentdb/i.test(comp.service)) {
      warnings.push(
        "Amazon DocumentDB is wire-protocol-compatible with a subset of MongoDB APIs; verify your app's aggregation/index features or use MongoDB Atlas on AWS.",
      );
    }
    if (key === "database" && isAwsAuroraDatabaseService(comp.service)) {
      const cfg = auroraConfig(target);
      if (cfg !== undefined && cfg.minAcu === 0) {
        warnings.push(...auroraZeroAcuWarnings(cfg.service, cfg.secondsUntilAutoPause));
      }
    }
    if (key === "database" && isAwsMongoDbAtlasService(comp.service)) {
      const cfg = atlasConfig(target);
      if (cfg !== undefined) {
        warnings.push(
          ...atlasWarnings(cfg, target.region, {
            existingVpc: target.pins.existingVpcId !== undefined,
          }),
        );
      }
    }
    if (key === "email" && isAwsSesEmailService(comp.service)) {
      warnings.push(
        "Amazon SES starts every new AWS account and region in the SES Sandbox (verified recipients only, 200 messages/24 h, 1 message/sec). Request production access in the AWS SES console (Account dashboard -> Request production access) for this region before launching to real users.",
      );
    }
  }

  if (target.observability.containerInsights) {
    lines.push({
      component: "observability-ci",
      label: "CloudWatch Container Insights",
      monthlyUsd: regionalUsd(AWS_UNIT_RATES_USD.containerInsightsMonthly, target.region),
    });
  }
  if (target.observability.managedGrafana) {
    lines.push({
      component: "observability-grafana",
      label: "Amazon Managed Grafana (1 editor)",
      monthlyUsd: AWS_UNIT_RATES_USD.managedGrafanaMonthly,
    });
  }
  if (target.observability.openSearch) {
    lines.push({
      component: "observability-opensearch",
      label: "Amazon OpenSearch Service (minimum capacity)",
      monthlyUsd: regionalUsd(AWS_UNIT_RATES_USD.openSearchServerlessMinMonthly, target.region),
    });
    warnings.push(
      "Amazon OpenSearch Service carries a high minimum monthly capacity charge (~$175+/mo). CloudWatch Logs (5 GB/mo free) is far cheaper for small and medium apps.",
    );
  }

  const totalMonthlyUsd = roundUsd(lines.reduce((sum, line) => sum + line.monthlyUsd, 0));
  if (target.pins.budgetCapUsd !== undefined && totalMonthlyUsd > target.pins.budgetCapUsd) {
    warnings.push(
      `Estimated monthly cost ($${totalMonthlyUsd}/mo) exceeds your pinned budget cap ($${target.pins.budgetCapUsd}/mo). Consider \`--set preset=lean\` or \`--set network.natGateway=false\`.`,
    );
  }

  return { lines, totalMonthlyUsd, warnings };
}
