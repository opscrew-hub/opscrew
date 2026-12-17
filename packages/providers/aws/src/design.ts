/**
 * Deterministic AWS Architect & preset mapper (Feature 034, ADR 0040 D6–D9).
 *
 * Maps detected `ProjectFacts` + user `Requirements` + `preset` (`lean`, `balanced`,
 * `production-ha`) + user `pins` into a validated `AwsTarget` with per-component `service`,
 * plain-English `why`, rejected `alternatives`, itemized `monthlyCostUsd`, default-on guardrails,
 * and cost-trap avoidance.
 */
import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  type AwsComponentDecision,
  type AwsComputeKind,
  type AwsPins,
  type AwsPreset,
  type AwsTarget,
  AwsTargetSchema,
  awsCloudFrontOrigin,
  type ProjectFacts,
  type Requirements,
} from "@opscrew/plan-schema";
import { AwsProviderError } from "./connector";
import { checkEcsEc2Fit } from "./ecs-task";
import {
  AWS_CLOUDFRONT_TRAFFIC,
  AWS_REGIONS,
  AWS_UNIT_RATES_USD,
  type AwsCloudFrontTraffic,
  awsComputeMonthlyPrice,
  awsRegionFor,
  cloudFrontMonthlyUsd,
  ec2HostMonthlyUsd,
  estimateAwsMonthlyCost,
  fargateTaskMonthlyUsd,
  regionalUsd,
  roundUsd,
} from "./pricing";

export interface DesignAwsInput {
  readonly facts: Pick<ProjectFacts, "appKind" | "languages" | "services" | "cronJobs"> & {
    readonly workers?: readonly { readonly name: string }[];
  };
  readonly requirements: Pick<
    Requirements,
    "region" | "expectedMonthlyUsers" | "uptime" | "dataCriticality" | "budgetMonthly"
  >;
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
}

export interface DesignAwsResult {
  readonly target: AwsTarget;
  readonly totalMonthlyUsd: number;
  readonly warnings: readonly string[];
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
  useNat: boolean,
): { compute: AwsComputeKind; decision: AwsComponentDecision } {
  const regionInfo = AWS_REGIONS.find((r) => r.id === region);
  const isNodeHttp =
    (input.facts.languages.includes("typescript") ||
      input.facts.languages.includes("javascript")) &&
    !hasWorkers &&
    !hasWebsockets &&
    (input.facts.appKind === "api" ||
      input.facts.appKind === "ssr" ||
      input.facts.appKind === "fullstack");

  const chosen: AwsComputeKind =
    input.computeOverride ??
    (preset === "lean"
      ? hasWorkers
        ? "ec2-compose"
        : isNodeHttp &&
            regionInfo?.supportsLambdaWeb === true &&
            input.requirements.expectedMonthlyUsers === "<1k"
          ? "lambda-web"
          : "lightsail-containers"
      : "ecs-fargate");

  const albCost = regionalUsd(AWS_UNIT_RATES_USD.albBaseMonthly, region);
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
              whyNot: "ALB ($18/mo) + Fargate + IPv4 adds ~$29/mo base before serving any traffic.",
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
          why: "Single Graviton EC2 instance running Docker Compose (includes web + workers + Caddy HTTPS, zero ALB fee, supports `opscrew retarget --to aws`).",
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
    const useAurora = preset === "production-ha";
    const cost = useAurora
      ? regionalUsd(AWS_UNIT_RATES_USD.auroraServerlessHalfAcuMonthly, region)
      : regionalUsd(AWS_UNIT_RATES_USD.rdsMicroSingleAzMonthly * (multiAz ? 2 : 1), region);
    return {
      service: useAurora ? "aurora-postgres-serverless-v2" : "rds-postgres",
      why: useAurora
        ? "Amazon Aurora PostgreSQL Serverless v2 for automatic Multi-AZ HA, PITR backups, and zero code changes for standard PostgreSQL drivers."
        : "Amazon RDS PostgreSQL (db.t4g.micro Graviton) with automated daily backups, encryption at rest, and zero driver changes.",
      alternatives: [
        {
          service: useAurora ? "rds-postgres" : "aurora-postgres-serverless-v2",
          monthlyCostUsd: useAurora
            ? regionalUsd(AWS_UNIT_RATES_USD.rdsSmallSingleAzMonthly * 2, region)
            : regionalUsd(AWS_UNIT_RATES_USD.auroraServerlessHalfAcuMonthly, region),
          whyNot: useAurora
            ? "Fixed instance sizing instead of elastic ACU scaling."
            : "Higher continuous 0.5 ACU floor (~$44/mo) than db.t4g.micro (~$14/mo) for always-on prod.",
        },
        {
          service: "ec2-ebs-postgres",
          monthlyCostUsd: ec2HostMonthlyUsd("t4g.micro", 20, false, region),
          whyNot: "Self-managed backups and patching instead of managed RDS automated snapshots.",
        },
      ],
      monthlyCostUsd: cost,
      config: useAurora
        ? { engine: "aurora-postgresql", minAcu: 0.5, maxAcu: 4, multiAz: true, encrypted: true }
        : {
            engine: "postgres",
            instanceClass: "db.t4g.micro",
            storageGb: 20,
            multiAz,
            encrypted: true,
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
      },
    };
  }
  if (services.includes("mongodb")) {
    return {
      service: "mongodb-atlas-aws",
      why: "MongoDB Atlas on AWS preserves 100% MongoDB driver and query compatibility with zero code rewrites.",
      alternatives: [
        {
          service: "documentdb",
          monthlyCostUsd: regionalUsd(190, region),
          whyNot:
            "High instance floor and partial MongoDB API compatibility requiring driver/query checks.",
        },
      ],
      monthlyCostUsd: 0,
      config: { externalManaged: true },
    };
  }
  if (services.includes("cassandra")) {
    return {
      service: "amazon-keyspaces",
      why: "Amazon Keyspaces (for Apache Cassandra) runs existing CQL drivers serverless with zero server management.",
      alternatives: [],
      monthlyCostUsd: regionalUsd(5, region),
      config: { capacityMode: "PAY_PER_REQUEST" },
    };
  }
  if (services.includes("clickhouse") || services.includes("neo4j")) {
    const engine = services.includes("clickhouse") ? "clickhouse" : "neo4j";
    return {
      service: `ec2-ebs-${engine}`,
      why: `Runs ${engine} on dedicated EC2 + EBS so existing ${engine} drivers work unchanged (Redshift/Neptune are incompatible).`,
      alternatives: [],
      monthlyCostUsd: ec2HostMonthlyUsd("t4g.small", 50, false, region),
      config: { instanceType: "t4g.small", volumeGb: 50 },
    };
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
  // The detected workers (Procfile types, job libraries): a task each, and a queue cache that
  // keeps their jobs. A compute that runs workers for them, or for the plan's own (runsWorkers).
  const workerTasks = input.facts.workers?.length ?? 0;
  const runsWorkers = workerTasks > 0 || input.runsWorkers === true;
  const hasCron = (input.facts.cronJobs?.length ?? 0) > 0 || detectedServices.includes("cron");
  const hasWebsockets = detectedServices.includes("websocket");
  const hasQueue = detectedServices.includes("queue") || workerTasks > 0;
  // Network: lean & balanced avoid NAT Gateway ($36.50/AZ/mo) by default; production-ha uses NAT + free S3/DynamoDB Gateway Endpoints unless pins.noNat.
  const useNat = preset === "production-ha" && pins.noNat !== true;

  const { compute, decision: computeDecision } = selectCompute(
    input,
    preset,
    region,
    workerTasks,
    runsWorkers,
    hasWebsockets,
    useNat,
  );

  const components: Record<string, AwsComponentDecision> = {
    compute: computeDecision,
  };

  const natAzs = useNat ? 2 : 0;
  components.network = {
    service: pins.existingVpcId
      ? "existing-vpc"
      : useNat
        ? "vpc-private-nat-endpoints"
        : "vpc-public-strict-sg",
    why: pins.existingVpcId
      ? `Reuses pinned VPC ${pins.existingVpcId}.`
      : useNat
        ? "Multi-AZ private subnets with NAT Gateways and free S3/DynamoDB VPC Gateway Endpoints for production HA."
        : "Avoids $36.50/AZ/mo NAT Gateway cost trap: compute uses strict security groups while databases stay in private subnets with zero public IP.",
    alternatives: useNat
      ? [
          {
            service: "vpc-public-strict-sg",
            monthlyCostUsd: 0,
            whyNot:
              "Saves ~$73/mo by omitting NAT Gateways; available via `--set network.natGateway=false` or `pins.noNat: true`.",
          },
        ]
      : [
          {
            service: "vpc-private-nat-endpoints",
            monthlyCostUsd: regionalUsd(AWS_UNIT_RATES_USD.natGatewayPerAzMonthly, region),
            whyNot: "NAT Gateway adds ~$36.50/mo per AZ plus $0.045/GB processed.",
          },
        ],
    monthlyCostUsd: useNat
      ? regionalUsd(AWS_UNIT_RATES_USD.natGatewayPerAzMonthly * natAzs, region)
      : 0,
    config: {
      natGateway: useNat,
      natAzs,
      s3GatewayEndpoint: true,
      ...(pins.existingVpcId !== undefined ? { existingVpcId: pins.existingVpcId } : {}),
    },
  };

  const database = selectDatabase(detectedServices, preset, region, pins);
  if (database !== undefined) components.database = database;

  if (detectedServices.includes("redis") || hasQueue) {
    const useNodeValkey = hasQueue;
    components.cache = {
      service: useNodeValkey ? "elasticache-valkey-node" : "elasticache-valkey-serverless",
      why: useNodeValkey
        ? "ElastiCache for Valkey (20% cheaper than Redis OSS) with `maxmemory-policy: noeviction` so queued background jobs are never dropped."
        : "ElastiCache Serverless for Valkey (33% cheaper than Redis OSS serverless) with automatic Multi-AZ scaling and zero node management.",
      alternatives: [
        {
          service: useNodeValkey ? "elasticache-valkey-serverless" : "elasticache-valkey-node",
          monthlyCostUsd: regionalUsd(
            useNodeValkey
              ? AWS_UNIT_RATES_USD.valkeyServerlessFloorMonthly
              : AWS_UNIT_RATES_USD.valkeyNodeMicroMonthly,
            region,
          ),
          whyNot: useNodeValkey
            ? "Node-based parameter groups guarantee explicit `noeviction` for job queues."
            : "Node-based requires sizing and patching a single node.",
        },
      ],
      monthlyCostUsd: regionalUsd(
        useNodeValkey
          ? AWS_UNIT_RATES_USD.valkeyNodeMicroMonthly
          : AWS_UNIT_RATES_USD.valkeyServerlessFloorMonthly,
        region,
      ),
      config: {
        engine: "valkey",
        maxmemoryPolicy: useNodeValkey ? "noeviction" : "volatile-lru",
        transitEncryption: true,
      },
    };
  }

  if (detectedServices.includes("s3") || input.facts.appKind === "static-spa") {
    components.storage = {
      service: "s3-cloudfront-oac",
      why: "Private Amazon S3 bucket (Block Public Access enabled) fronted by Amazon CloudFront via Origin Access Control (OAC) with $0 S3-to-CloudFront transfer.",
      alternatives: [],
      monthlyCostUsd: 0.5,
      config: { blockPublicAccess: true, cloudFrontOac: true, versioning: true },
    };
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

  if (detectedServices.includes("email")) {
    components.email = {
      service: "amazon-ses",
      why: "Amazon SES ($0.10 per 1,000 emails) with DKIM/SPF records for transactional email.",
      alternatives: [],
      monthlyCostUsd: 0.1,
      config: { dkim: true },
    };
  }

  if (hasCron) {
    components.cron = {
      service: "eventbridge-scheduler",
      why: "Amazon EventBridge Scheduler (14M free invocations/month) triggers scheduled tasks cleanly without duplicating cron across replicas.",
      alternatives: [],
      monthlyCostUsd: 0,
      config: { flexibleTimeWindow: "OFF" },
    };
  }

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
      containerInsights: preset === "production-ha",
      alarms: true,
      managedGrafana: false,
      openSearch: false,
      tracing: "none",
      otelCollector: false,
    },
  });

  checkEcsEc2Fit(target);
  const estimate = estimateAwsMonthlyCost(target);
  return {
    target,
    totalMonthlyUsd: estimate.totalMonthlyUsd,
    warnings: estimate.warnings,
  };
}
