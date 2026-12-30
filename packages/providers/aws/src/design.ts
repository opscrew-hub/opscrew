/**
 * Deterministic AWS Architect & preset mapper (Feature 034, ADR 0040 D6–D9).
 *
 * Maps detected `ProjectFacts` + user `Requirements` + `preset` (`lean`, `balanced`,
 * `production-ha`) + user `pins` into a validated `AwsTarget` with per-component `service`,
 * plain-English `why`, rejected `alternatives`, itemized `monthlyCostUsd`, default-on guardrails,
 * and cost-trap avoidance.
 */
import type { ManagedCloudAppBucket } from "@opscrew/contracts";
import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  type AwsComponentDecision,
  type AwsComputeKind,
  type AwsPins,
  type AwsPreset,
  type AwsTarget,
  AwsTargetSchema,
  awsCloudFrontOrigin,
  isAwsEc2EbsDatabaseService,
  isAwsMongoDbAtlasService,
  type ProjectFacts,
  type Requirements,
} from "@opscrew/plan-schema";
import { AWS_CACHE_SERVICE, awsAppServices, requireAwsAppServices } from "./app-services";
import { buildAtlasDecision, mongoDbPriceComparison } from "./atlas";
import { auroraPriceComparison } from "./aurora";
import { AwsProviderError } from "./connector";
import { buildEc2DbDecision, ec2DbPriceComparison } from "./ec2-db";
import { checkEcsEc2Fit } from "./ecs-task";
import { awsBucketDecision } from "./file-access";
import {
  AWS_CLOUDFRONT_TRAFFIC,
  AWS_REGIONS,
  AWS_UNIT_RATES_USD,
  type AwsCloudFrontTraffic,
  albMonthlyUsd,
  awsComputeMonthlyPrice,
  awsRegionFor,
  cloudFrontMonthlyUsd,
  ec2HostMonthlyUsd,
  estimateAwsMonthlyCost,
  fargateTaskMonthlyUsd,
  natMonthlyUsd,
  regionalUsd,
  roundUsd,
} from "./pricing";
import { buildSesDecision, hasExternalEmailProvider } from "./ses-smtp";

export interface DesignAwsInput {
  readonly facts: Pick<ProjectFacts, "appKind" | "languages" | "services" | "cronJobs"> & {
    readonly workers?: readonly { readonly name: string }[];
    readonly envVars?: readonly { readonly name: string }[];
  };
  readonly requirements: Pick<
    Requirements,
    "region" | "expectedMonthlyUsers" | "uptime" | "dataCriticality" | "budgetMonthly"
  > & { readonly domain?: string };
  readonly preset?: AwsPreset;
  readonly pins?: AwsPins;
  readonly computeOverride?: AwsComputeKind;
  /**
   * Whether the plan runs workers, the user's own too (#87): the compute is then one that runs
   * them. Only detected workers (`facts.workers`) add a queue cache.
   */
  readonly runsWorkers?: boolean;
  /** The plan's `security.wafCustomRules`, for CloudFront's price ({@link awsEdgeDecision}). */
  readonly wafCustomRules?: boolean;
  /** The bucket to make for the app's files, and let it into (feature 109). Absent: none. */
  readonly appBucket?: ManagedCloudAppBucket;
  /**
   * True when the user already supplied a non-AWS outbound mail configuration value (e.g. a
   * third-party `SMTP_HOST` value in the environment or recorded values), so design skips SES.
   */
  readonly externalEmailConfigured?: boolean;
  /**
   * Explicit database service requested via `--set database.service=<id>` (e.g. `mongodb-atlas-aws`
   * on a preset without an automatic MongoDB placement).
   */
  readonly databaseService?: string;
}

export interface DesignAwsResult {
  readonly target: AwsTarget;
  readonly totalMonthlyUsd: number;
  readonly warnings: readonly string[];
  /** Additional plain-English design notes (such as all-in database price comparisons). */
  readonly notes?: readonly string[];
}

/** Chooses the default AWS preset from interview requirements when the user didn't pick one explicitly. */
export function defaultAwsPreset(
  req: Pick<Requirements, "expectedMonthlyUsers" | "uptime" | "budgetMonthly">,
): AwsPreset {
  if (req.uptime === "high" || req.expectedMonthlyUsers === ">100k") return "production-ha";
  if (req.budgetMonthly.amount <= 25 && req.expectedMonthlyUsers === "<1k") return "lean";
  return "balanced";
}

/**
 * Selects the best AWS compute primitive for the app's shape and preset (ADR 0040 D7).
 * Never selects App Runner (closed to new customers on 2026-04-30).
 */
function selectCompute(
  input: DesignAwsInput,
  preset: AwsPreset,
  region: string,
  workerTasks: number,
  hasWorkers: boolean,
  hasWebsockets: boolean,
  hasServices: boolean,
  useNat: boolean,
): { compute: AwsComputeKind; decision: AwsComponentDecision } {
  const regionInfo = AWS_REGIONS.find((r) => r.id === region);
  const isNodeHttp =
    (input.facts.languages.includes("typescript") ||
      input.facts.languages.includes("javascript")) &&
    !hasWorkers &&
    !hasWebsockets &&
    // Lambda sets no variable of the app: its code would have to read them from the store itself.
    (input.facts.envVars ?? []).length === 0 &&
    (input.facts.appKind === "api" ||
      input.facts.appKind === "ssr" ||
      input.facts.appKind === "fullstack");

  const chosen: AwsComputeKind =
    input.computeOverride ??
    (preset === "lean"
      ? // Lightsail can't sign the app in to a bucket.
        hasWorkers || hasServices || input.appBucket !== undefined
        ? "ec2-compose"
        : isNodeHttp &&
            regionInfo?.supportsLambdaWeb === true &&
            input.requirements.expectedMonthlyUsers === "<1k"
          ? "lambda-web"
          : "lightsail-containers"
      : "ecs-fargate");

  const albCost = albMonthlyUsd(region);
  // A worker app serves no web port, so its ECS tasks get no load balancer (and no ALB cost).
  const web = input.facts.appKind !== "worker";
  const ipv4 = AWS_UNIT_RATES_USD.publicIpv4Monthly;
  /** The config with its price: the one the estimate and `--set` reprice the compute with. */
  const priced = (compute: AwsComputeKind, config: AwsComponentDecision["config"]) => ({
    monthlyCostUsd:
      awsComputeMonthlyPrice({
        compute,
        region,
        components: { compute: { config }, network: { config: { natGateway: useNat } } },
      })?.monthlyUsd ?? 0,
    config,
  });
  // One task per worker, at the web task's size: each worker is its own ECS service (#87).
  const workers: AwsComponentDecision["config"] = workerTasks > 0 ? { workerTasks } : {};
  /** Graviton Fargate tasks, for the alternatives. */
  const fargateUsd = (cpu: number, memoryMb: number, tasks = 1) =>
    regionalUsd(fargateTaskMonthlyUsd(cpu, memoryMb, "arm64") * tasks, region);

  switch (chosen) {
    case "lambda-web":
      return {
        compute: "lambda-web",
        decision: {
          service: "lambda-web",
          why: "AWS Lambda Web Functions (Oct 2026) run standard Node.js HTTP servers with active-CPU-only billing and zero ALB/IPv4 idle floor for low or spiky traffic.",
          alternatives: [
            {
              service: "lightsail-containers",
              monthlyCostUsd: AWS_UNIT_RATES_USD.lightsailNanoMonthly,
              whyNot: "Flat $7/mo always-on container; slightly higher floor for sporadic traffic.",
            },
            {
              service: "ecs-fargate",
              monthlyCostUsd: roundUsd(fargateUsd(256, 512) + albCost + ipv4),
              whyNot: "ALB ($18/mo) + Fargate + IPv4 adds ~$36/mo base before serving any traffic.",
            },
          ],
          ...priced("lambda-web", { memoryMb: 512, architecture: "arm64", runtime: "nodejs22.x" }),
        },
      };

    case "lightsail-containers":
      return {
        compute: "lightsail-containers",
        decision: {
          service: "lightsail-containers",
          why: "Flat-rate predictable container hosting with built-in HTTPS endpoint, 500 GB transfer, and zero ALB/NAT/IPv4 cost surprises.",
          alternatives: [
            {
              service: "ecs-fargate",
              monthlyCostUsd: roundUsd(fargateUsd(256, 512) + albCost + ipv4),
              whyNot: "Requires ALB (~$18/mo) and public IPv4 charges (~$3.65/mo each).",
            },
            {
              service: "ec2-compose",
              monthlyCostUsd: ec2HostMonthlyUsd("t4g.micro", 20, true, region),
              whyNot:
                "Requires managing an EC2 host OS instead of a flat-rate managed container endpoint.",
            },
          ],
          ...priced("lightsail-containers", { power: "nano", scale: 1 }),
        },
      };

    case "ec2-compose":
      return {
        compute: "ec2-compose",
        decision: {
          service: "ec2-compose",
          why: `Single Graviton EC2 instance running Docker Compose (includes web + workers + Caddy HTTPS, zero ALB fee)${hasServices ? ", in the network of the app's own database and cache" : ""}.`,
          alternatives: [
            {
              service: "ecs-fargate",
              monthlyCostUsd: roundUsd(fargateUsd(512, 1024) + albCost + ipv4),
              whyNot:
                "Higher baseline cost for small steady apps with workers due to ALB + per-task billing.",
            },
          ],
          ...priced("ec2-compose", {
            instanceType: hasWorkers ? "t4g.small" : "t4g.micro",
            volumeGb: 20,
            ipv4: true,
          }),
        },
      };

    case "ecs-ec2":
      return {
        compute: "ecs-ec2",
        decision: {
          service: "ecs-ec2",
          why: `Amazon ECS on EC2 capacity providers for large steady compute or GPU workloads${web ? " behind an Application Load Balancer" : ""}.`,
          alternatives: [
            {
              service: "ecs-fargate",
              monthlyCostUsd: roundUsd(fargateUsd(1024, 2048, 2) + albCost),
              whyNot: "Higher per-vCPU cost at sustained high utilization and no GPU instances.",
            },
          ],
          ...priced("ecs-ec2", {
            instanceType: "t4g.medium",
            desiredCount: 2,
            ...workers,
            alb: web,
          }),
        },
      };

    case "lambda-event":
      return {
        compute: "lambda-event",
        decision: {
          service: "lambda-event",
          why: "Event-driven AWS Lambda Event Functions for lightweight scheduled or queue jobs.",
          alternatives: [],
          ...priced("lambda-event", { memoryMb: 256, architecture: "arm64" }),
        },
      };

    default: {
      const replicas = preset === "production-ha" ? 2 : 1;
      return {
        compute: "ecs-fargate",
        decision: {
          service: "ecs-fargate",
          why: `Amazon ECS on Fargate (${replicas} ${web ? "web" : "worker"} task${replicas > 1 ? "s" : ""}${hasWorkers ? " + worker service" : ""})${web ? " behind an ALB" : ""} with zero-downtime rolling deploys and least-privilege IAM task roles.`,
          alternatives: [
            {
              service: "lightsail-containers",
              monthlyCostUsd: AWS_UNIT_RATES_USD.lightsailMicroMonthly,
              whyNot:
                "Cheaper ($10/mo), but lacks private VPC security groups, sidecars, and fine-grained IAM task roles.",
            },
            {
              service: "ec2-compose",
              monthlyCostUsd: ec2HostMonthlyUsd("t4g.small", 20, true, region),
              whyNot: "Single-server scaling ceiling without multi-AZ task failover.",
            },
          ],
          ...priced("ecs-fargate", {
            cpu: preset === "production-ha" ? 512 : 256,
            memoryMb: preset === "production-ha" ? 1024 : 512,
            desiredCount: replicas,
            ...workers,
            architecture: "arm64",
            alb: web,
          }),
        },
      };
    }
  }
}

/** Maps detected database needs to zero-code-rewrite AWS managed services (ADR 0040 D8). */
function selectDatabase(
  services: readonly string[],
  preset: AwsPreset,
  region: string,
  pins: AwsPins,
  useNat: boolean,
  explicitDatabaseService: string | undefined,
  warnings: string[],
): AwsComponentDecision | undefined {
  if (pins.existingDb !== undefined) {
    return {
      service: "existing-database",
      why: `Pinned to existing database (${pins.existingDb}); OpsCrew will not provision a new database.`,
      alternatives: [],
      monthlyCostUsd: 0,
      config: { existingDb: pins.existingDb },
    };
  }
  const multiAz = preset === "production-ha";
  if (services.includes("postgres")) {
    const small = AWS_UNIT_RATES_USD.rdsSmallSingleAzMonthly;
    const micro = AWS_UNIT_RATES_USD.rdsMicroSingleAzMonthly;
    return {
      service: "rds-postgres",
      why: multiAz
        ? "Amazon RDS PostgreSQL (db.t4g.small Graviton) with a standby in a second Availability Zone, automated daily backups, encryption at rest, and zero driver changes."
        : "Amazon RDS PostgreSQL (db.t4g.micro Graviton) with automated daily backups, encryption at rest, and zero driver changes.",
      alternatives: [],
      monthlyCostUsd: regionalUsd(multiAz ? small * 2 : micro, region),
      config: {
        engine: "postgres",
        instanceClass: multiAz ? "db.t4g.small" : "db.t4g.micro",
        storageGb: 20,
        multiAz,
        encrypted: true,
        backupRetentionDays: 7,
      },
    };
  }
  if (services.includes("mysql") || services.includes("mariadb")) {
    const cost = regionalUsd(
      AWS_UNIT_RATES_USD.rdsMicroSingleAzMonthly * (multiAz ? 2 : 1),
      region,
    );
    return {
      service: "rds-mysql",
      why: "Amazon RDS MySQL (db.t4g.micro) with automated daily backups, private subnet placement, and unchanged MySQL driver compatibility.",
      alternatives: [],
      monthlyCostUsd: cost,
      config: {
        engine: "mysql",
        instanceClass: "db.t4g.micro",
        storageGb: 20,
        multiAz,
        encrypted: true,
        backupRetentionDays: 7,
      },
    };
  }
  if (services.includes("mongodb")) {
    // Wave 4 (FR-11419–FR-11420): never auto-pick MongoDB Atlas without explicit `--set`;
    // pick `ec2-ebs-mongodb` automatically where a Wave 1 placement exists (dedicated behind NAT),
    // and stop with a clear comparison of what each option needs when neither placement nor choice exists.
    if (explicitDatabaseService === "mongodb-atlas-aws") {
      return buildAtlasDecision({ region, preset });
    }
    if (useNat) {
      return buildEc2DbDecision({
        service: "ec2-ebs-mongodb",
        placement: "dedicated",
        region,
        backupRetentionDays: 7,
      });
    }
    const cmp = mongoDbPriceComparison({
      region,
      compute: preset === "lean" ? "ec2-compose" : "ecs-fargate",
      behindNat: false,
    });
    throw new AwsProviderError(
      "INVALID_INPUT",
      `MongoDB on AWS (${preset} preset) needs an explicit choice because no private EC2 + EBS placement is available without a NAT Gateway and OpsCrew never auto-selects MongoDB Atlas (a second vendor account).\n${cmp.summary}`,
      {
        hint: `Choose one: (1) use \`--option aws-production-ha\` for self-hosted \`ec2-ebs-mongodb\` (~$${cmp.ec2LowUsd.toFixed(2)}-$${cmp.ec2HighUsd.toFixed(2)}/mo on t4g.small + 50 GiB gp3 behind the NAT Gateway), (2) opt into managed MongoDB Atlas M10 (\`--set database.service=mongodb-atlas-aws\`, $${cmp.atlasPeeringUsd.toFixed(2)}/mo + VPC Peering $0 or PrivateLink +$${cmp.privateLinkDeltaUsd.toFixed(2)}/mo; requires a MongoDB Atlas account and OAuth Service Account), or (3) bring your own MongoDB with \`--set pins.existingDb=<name>\`.`,
      },
    );
  }
  if (services.includes("cassandra")) {
    warnings.push(
      "The app uses cassandra, which OpsCrew doesn't set up on AWS (Amazon Keyspaces is not offered because of Cassandra feature and billing differences). Give the app the address of a Cassandra cluster you run, as one of its variables.",
    );
  }
  const others = ["clickhouse", "neo4j"].filter((kind) => services.includes(kind));
  if (others.length > 0) {
    warnings.push(
      `The app uses ${others.join(" and ")}, which OpsCrew doesn't set up on AWS. Give the app the address of one you have, as one of its variables.`,
    );
  }
  return undefined;
}

/**
 * The app's edge (`components.edge`): its DNS (kept at Cloudflare, or Route 53) with free ACM
 * certificates, and Amazon CloudFront in front of the whole app when `pins.cloudFront` asks for it.
 * CloudFront is listed as an alternative, with its price, in front of an ECS app's load balancer,
 * which turns internal behind CloudFront's VPC origin (research R8.8); the pin on any other compute
 * is refused, on ec2-compose until a later release. `traffic` is what CloudFront is priced for,
 * kept in the config so a later `--set` prices it the same way. With the plan's
 * `security.wafCustomRules` off (`wafCustomRules` false), the distribution behind a load balancer
 * has no Function, so its calls are neither priced nor named; on `ec2-compose` the Function stays
 * for the origin's header (T8315).
 */
export function awsEdgeDecision(input: {
  readonly compute: AwsComputeKind;
  readonly components: Readonly<Record<string, AwsComponentDecision>>;
  readonly region: string;
  readonly pins: AwsPins;
  readonly traffic: AwsCloudFrontTraffic;
  readonly wafCustomRules?: boolean;
}): AwsComponentDecision {
  const { pins, region, traffic } = input;
  const keepCloudflareDns = pins.keepCloudflareDns ?? true;
  const origin = awsCloudFrontOrigin(input);
  if (pins.cloudFront === true && origin === undefined) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `OpsCrew can't put CloudFront in front of ${input.compute}: ${
        input.compute.startsWith("ecs-")
          ? "a worker app has no load balancer for CloudFront to reach"
          : "it has no security group to hold CloudFront's prefix list, so the app could still be reached without CloudFront"
      }.`,
      {
        hint: "Pick ecs-fargate, ecs-ec2, or ec2-compose for a web app (--set compute.service=ecs-fargate), or remove pins.cloudFront.",
      },
    );
  }
  const dnsUsd = keepCloudflareDns ? 0 : AWS_UNIT_RATES_USD.route53ZoneMonthly;
  const dnsWhy = keepCloudflareDns
    ? "Keeps DNS at Cloudflare ($0 Route 53 cost) with free AWS ACM certificates validated via DNS-only (`proxied = false`) CNAMEs."
    : "Amazon Route 53 hosted zone ($0.50/mo) with automated free AWS ACM DNS-01 TLS validation.";
  const dnsService = keepCloudflareDns ? "cloudflare-dns-acm" : "route53-acm";
  const config = {
    keepCloudflareDns,
    acmFreePublicCert: true,
    monthlyRequests: traffic.monthlyRequests,
    monthlyGbOut: traffic.monthlyGbOut,
  };
  if (origin === undefined) {
    return { service: dnsService, why: dnsWhy, alternatives: [], monthlyCostUsd: dnsUsd, config };
  }
  const hasFunction = input.wafCustomRules !== false || input.compute === "ec2-compose";
  const cloudFrontUsd = roundUsd(cloudFrontMonthlyUsd(traffic, region, hasFunction) + dnsUsd);
  const requestRate = region.startsWith("eu-") ? "0.0120" : "0.0100";
  const rates = hasFunction
    ? `at $0.085/GB, $${requestRate} per 10,000 HTTPS requests and $0.10 per million Function calls, after the free 1 TB, 10 million requests and 2 million Function calls`
    : `at $0.085/GB and $${requestRate} per 10,000 HTTPS requests, after the free 1 TB and 10 million requests`;
  const priced = `priced for ${traffic.monthlyRequests.toLocaleString("en-US")} requests and ${traffic.monthlyGbOut.toLocaleString("en-US")} GB a month ${rates}`;
  const probes = hasFunction
    ? "a CloudFront Function blocks common probe paths (no AWS WAF)"
    : "no probe path is blocked there (security.wafCustomRules is off)";
  if (pins.cloudFront === true) {
    const originDetail =
      origin === "EC2 host"
        ? "whose security group admits HTTPS (443) only from CloudFront's managed prefix list, with Caddy on the host using DNS-01 TLS validation and an origin-verification header guard (403 without it, fed from a CloudFront KeyValueStore with no secret in state)"
        : "which becomes internal, in private subnets, and is reached only through CloudFront's VPC origin";
    return {
      service: AWS_CLOUDFRONT_EDGE_SERVICE,
      why: `Amazon CloudFront in front of the app's ${origin}, ${originDetail}; ${probes}, and nothing is cached by default; ${priced}. ${dnsWhy}`,
      alternatives: [
        {
          service: dnsService,
          monthlyCostUsd: dnsUsd,
          whyNot: `Visitors reach the ${origin} directly, with no CDN in front of it.`,
        },
      ],
      monthlyCostUsd: cloudFrontUsd,
      config: { ...config, cloudFront: true },
    };
  }
  return {
    service: dnsService,
    why: dnsWhy,
    alternatives: [
      {
        service: AWS_CLOUDFRONT_EDGE_SERVICE,
        monthlyCostUsd: cloudFrontUsd,
        whyNot: `Off unless you ask for it (--set pins.cloudFront=true): CloudFront in front of the ${origin}, which then admits only CloudFront; ${priced}.`,
      },
    ],
    monthlyCostUsd: dnsUsd,
    config,
  };
}

/** Builds a complete, validated AWS managed-services target from facts, requirements, preset, and pins. */
export function designAwsTarget(input: DesignAwsInput): DesignAwsResult {
  const preset = input.preset ?? defaultAwsPreset(input.requirements);
  const pins: AwsPins = input.pins ?? {};
  const region = pins.region ?? awsRegionFor(input.requirements.region ?? "us-east").id;
  const detectedServices = input.facts.services.map((s) => s.kind);
  // The detected workers (Procfile types, job libraries): a task each, and a Redis of theirs that
  // drops no job. A compute that runs workers for them, or for the plan's own (runsWorkers).
  const workerTasks = input.facts.workers?.length ?? 0;
  const runsWorkers = workerTasks > 0 || input.runsWorkers === true;
  const hasWebsockets = detectedServices.includes("websocket");
  const hasQueue = detectedServices.includes("queue") || workerTasks > 0;
  // Network: lean & balanced avoid NAT Gateway ($36.50/mo) by default; production-ha uses one + a free S3 Gateway Endpoint unless pins.noNat.
  const useNat = preset === "production-ha" && pins.noNat !== true;
  const warnings: string[] = [];
  const database = selectDatabase(
    detectedServices,
    preset,
    region,
    pins,
    useNat,
    input.databaseService,
    warnings,
  );
  // Not for any worker: its jobs may be in the database, or it has none.
  const usesCache = detectedServices.includes("redis") || detectedServices.includes("queue");

  const { compute, decision: computeDecision } = selectCompute(
    input,
    preset,
    region,
    workerTasks,
    runsWorkers,
    hasWebsockets,
    usesCache ||
      (database !== undefined &&
        awsAppServices({ components: { database } }).database !== undefined),
    useNat,
  );

  const components: Record<string, AwsComponentDecision> = {
    compute: computeDecision,
  };

  const network = { config: { natGateway: useNat } };
  components.network = {
    service: pins.existingVpcId
      ? "existing-vpc"
      : useNat
        ? "vpc-private-nat-endpoints"
        : "vpc-public-strict-sg",
    why: pins.existingVpcId
      ? `Reuses pinned VPC ${pins.existingVpcId}.`
      : useNat
        ? "Private subnets in two zones for production HA, which reach the internet through one NAT Gateway, and S3 through a free VPC Gateway Endpoint."
        : "Avoids $36.50/mo NAT Gateway cost trap: compute uses strict security groups while databases stay in private subnets with zero public IP.",
    alternatives: useNat
      ? [
          {
            service: "vpc-public-strict-sg",
            monthlyCostUsd: 0,
            whyNot:
              "Saves ~$36.50/mo by omitting the NAT Gateway; available via `--set network.natGateway=false` or `pins.noNat: true`.",
          },
        ]
      : [
          {
            service: "vpc-private-nat-endpoints",
            monthlyCostUsd: regionalUsd(AWS_UNIT_RATES_USD.natGatewayMonthly, region),
            whyNot: "NAT Gateway adds ~$36.50/mo plus $0.045/GB processed.",
          },
        ],
    monthlyCostUsd: natMonthlyUsd({ region, pins, components: { network } }),
    config: {
      natGateway: useNat,
      natAzs: useNat ? 1 : 0,
      s3GatewayEndpoint: true,
      ...(pins.existingVpcId !== undefined ? { existingVpcId: pins.existingVpcId } : {}),
    },
  };

  if (database !== undefined) components.database = database;

  // Wave 1 & Wave 4 (FR-11407, FR-11419, SC-11402, SC-11405): show all-in monthly database price
  // comparisons including VPC endpoints and public IPv4.
  const notes: string[] = [];
  if (
    database !== undefined &&
    (database.service === "ec2-ebs-mongodb" || isAwsMongoDbAtlasService(database.service))
  ) {
    const mongoCmp = mongoDbPriceComparison({
      region,
      compute,
      behindNat: useNat,
      storageGb: typeof database.config.storageGb === "number" ? database.config.storageGb : 50,
    });
    notes.push(mongoCmp.summary);
  } else if (
    database !== undefined &&
    (database.service === "rds-postgres" ||
      database.service === "rds-mysql" ||
      isAwsEc2EbsDatabaseService(database.service))
  ) {
    const comparison = ec2DbPriceComparison({
      region,
      compute,
      behindNat: useNat,
      storageGb: typeof database.config.storageGb === "number" ? database.config.storageGb : 20,
    });
    notes.push(comparison.summary);
    if (database.service === "rds-postgres" || database.service === "rds-mysql") {
      const ec2Service =
        database.service === "rds-postgres"
          ? "ec2-ebs-postgres"
          : detectedServices.includes("mariadb")
            ? "ec2-ebs-mariadb"
            : "ec2-ebs-mysql";
      const viableRow = comparison.rows.find(
        (r) => r.viableForCurrentTarget && r.id !== "rds-micro",
      );
      const trapRow = comparison.rows.find((r) => r.id === "ec2-ebs-ssm-endpoints-trap");
      const alts = [...database.alternatives];
      if (viableRow !== undefined) {
        alts.push({
          service: ec2Service,
          monthlyCostUsd: viableRow.lowMonthlyUsd,
          whyNot: `Opt-in cheaper container DB (--set database.service=${ec2Service}): ${viableRow.notes}`,
        });
      }
      if (trapRow !== undefined) {
        alts.push({
          service: `${ec2Service}-ssm-endpoints`,
          monthlyCostUsd: trapRow.lowMonthlyUsd,
          whyNot: trapRow.notes,
        });
      }
      // Wave 3 (FR-11415, L4): offer Aurora Serverless v2 as a priced opt-in alternative only on
      // VPC-capable computes (`ecs-fargate`, `ecs-ec2`, `ec2-compose`), never on Lightsail/Lambda.
      const auroraViable = compute !== "lightsail-containers" && compute !== "lambda-web";
      if (auroraViable) {
        const auroraEngine = database.service === "rds-postgres" ? "postgres" : "mysql";
        const auroraService =
          auroraEngine === "postgres"
            ? "aurora-postgres-serverless-v2"
            : "aurora-mysql-serverless-v2";
        const auroraCmp = auroraPriceComparison({ region, engine: auroraEngine });
        notes.push(auroraCmp.summary);
        alts.push({
          service: auroraService,
          monthlyCostUsd: auroraCmp.standardIdleUsd,
          whyNot: `Opt-in elastic Serverless v2 (--set database.service=${auroraService}): Standard ~$${auroraCmp.standardIdleUsd.toFixed(2)}/mo at 0 ACU (2 h/day) or ~$${auroraCmp.standardAlwaysOnUsd.toFixed(2)}/mo always-on 0.5 ACU; I/O-Optimized (--set database.storageType=aurora-iopt1) ~$${auroraCmp.ioOptIdleUsd.toFixed(2)}/mo at 0 ACU or ~$${auroraCmp.ioOptAlwaysOnUsd.toFixed(2)}/mo always-on 0.5 ACU. RDS ($${auroraCmp.rdsMicroUsd.toFixed(2)}/mo) is cheaper for steady small apps.`,
        });
      }
      components.database = { ...database, alternatives: alts };
    }
  }

  if (usesCache) {
    // One node: the serverless cache runs as a cluster, which job libraries and commands on several
    // keys don't work with.
    components.cache = {
      service: AWS_CACHE_SERVICE,
      why: hasQueue
        ? "ElastiCache for Valkey (20% cheaper than Redis OSS), one node with `maxmemory-policy: noeviction` so queued background jobs are never dropped."
        : "ElastiCache for Valkey (20% cheaper than Redis OSS), one node that works with every Redis client.",
      alternatives: [],
      monthlyCostUsd: regionalUsd(AWS_UNIT_RATES_USD.valkeyNodeMicroMonthly, region),
      config: {
        engine: "valkey",
        nodeType: "cache.t4g.micro",
        maxmemoryPolicy: hasQueue ? "noeviction" : "volatile-lru",
        transitEncryption: true,
      },
    };
  }

  if (input.appBucket !== undefined) {
    components.storage = awsBucketDecision(input.appBucket, region);
  }

  // Wave 2 (FR-11411, B5): offer Amazon SES (`ses-smtp` default) when `@opscrew/detect` finds
  // `email`, no dedicated third-party mail SDK or user-supplied external `SMTP_HOST` value is
  // configured, and `dns.domain` is set (SES requires a verified domain for DKIM & MAIL FROM).
  const detectedEnvNames = (input.facts.envVars ?? []).map((v) => v.name);
  const hasDomain =
    typeof input.requirements.domain === "string" && input.requirements.domain.trim() !== "";
  if (
    detectedServices.includes("email") &&
    !hasExternalEmailProvider(detectedEnvNames) &&
    input.externalEmailConfigured !== true
  ) {
    if (hasDomain) {
      components.email = buildSesDecision({
        service: "ses-smtp",
        compute,
        expectedMonthlyUsers: input.requirements.expectedMonthlyUsers,
      });
    } else {
      warnings.push(
        "Detected transactional email in this app, but no domain (dns.domain) is set yet — Amazon SES requires a domain for DKIM and MAIL FROM verification. Set a domain in opscrew/requirements.yaml or opscrew/plan.yaml and re-run `opscrew design` to enable Amazon SES, or configure your own mail provider.",
      );
    }
  }

  const useSecretsManager = preset === "production-ha";
  components.secrets = {
    service: useSecretsManager ? "secrets-manager-bundle" : "ssm-parameter-store-standard",
    why: useSecretsManager
      ? "One bundled AWS Secrets Manager JSON secret ($0.40/mo instead of $0.40 per env var) supporting rotation; values are written out-of-band, never in Terraform state."
      : "AWS SSM Parameter Store Standard (`SecureString`, $0/mo up to 10,000 params) encrypted with KMS; values are written out-of-band, never in Terraform state.",
    alternatives: [
      {
        service: useSecretsManager ? "ssm-parameter-store-standard" : "secrets-manager-bundle",
        monthlyCostUsd: useSecretsManager ? 0 : AWS_UNIT_RATES_USD.secretsManagerSingleMonthly,
        whyNot: useSecretsManager
          ? "No built-in Secrets Manager rotation hooks."
          : "SSM Parameter Store Standard is free for lean/balanced apps without managed rotation.",
      },
    ],
    monthlyCostUsd: useSecretsManager ? AWS_UNIT_RATES_USD.secretsManagerSingleMonthly : 0,
    config: { bundledJson: true, secretsOutOfState: true },
  };

  components.edge = awsEdgeDecision({
    compute,
    components,
    region,
    pins,
    traffic: AWS_CLOUDFRONT_TRAFFIC[input.requirements.expectedMonthlyUsers],
    ...(input.wafCustomRules === false ? { wafCustomRules: false } : {}),
  });

  const target = AwsTargetSchema.parse({
    provider: "aws",
    mode: "aws-managed",
    region,
    preset,
    compute,
    components,
    pins,
    observability: {
      logsRetentionDays: preset === "lean" ? 14 : 30,
      containerInsights: false,
      alarms: true,
      managedGrafana: false,
      openSearch: false,
      tracing: "none",
      otelCollector: false,
    },
  });

  checkEcsEc2Fit(target);
  requireAwsAppServices(target);
  const estimate = estimateAwsMonthlyCost(target);
  return {
    target,
    totalMonthlyUsd: estimate.totalMonthlyUsd,
    warnings: [...warnings, ...estimate.warnings],
    ...(notes.length === 0 ? {} : { notes }),
  };
}
