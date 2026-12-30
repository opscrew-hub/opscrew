/**
 * The managed database and cache of an AWS app (issue #540): which ones OpsCrew makes and connects
 * the app to, where they can be reached from, and the infrastructure outputs with their addresses.
 */
import type { ManagedCloudAppServices } from "@opscrew/contracts";
import {
  type AwsTarget,
  isAwsAuroraDatabaseService,
  isAwsEc2EbsDatabaseService,
  isAwsMongoDbAtlasService,
  isAwsSesEmailService,
} from "@opscrew/plan-schema";
import {
  ATLAS_DUAL_USER_A,
  ATLAS_INSTANCE_PREFIX,
  ATLAS_TIERS,
  atlasConfig,
  atlasCopyTier,
} from "./atlas";
import { AURORA_INSTANCE_PREFIX, auroraConfig, auroraSpec } from "./aurora";
import { AwsProviderError } from "./connector";
import {
  EC2_DB_ALLOWED_INSTANCE_TYPES,
  EC2_DB_DEFAULT_INSTANCE_TYPE,
  EC2_DB_INSTANCE_PREFIX,
  EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE,
  EC2_DB_MONGODB_DEFAULT_STORAGE_GB,
  ec2DbPlacementFor,
  ec2DbSpec,
} from "./ec2-db";
import { requireBucketSignIn } from "./file-access";
import { appRole } from "./hcl/files";
import { awsReleaseRefusal } from "./release";
import { awsSesConfig } from "./ses-smtp";

/** The user OpsCrew connects the app with, and the database it makes for it. */
export const AWS_DATABASE_USER = "opscrew";
export const AWS_DATABASE_NAME = "app";

/** The cache OpsCrew makes: one ElastiCache node. */
export const AWS_CACHE_SERVICE = "elasticache-valkey-node";

const ENGINES: Readonly<Record<string, "postgres" | "mysql" | "mongodb">> = {
  "rds-postgres": "postgres",
  "rds-mysql": "mysql",
  "ec2-ebs-postgres": "postgres",
  "ec2-ebs-mysql": "mysql",
  "ec2-ebs-mariadb": "mysql",
  "ec2-ebs-mongodb": "mongodb",
  "aurora-postgres-serverless-v2": "postgres",
  "aurora-mysql-serverless-v2": "mysql",
  "mongodb-atlas-aws": "mongodb",
};

/** The engine of the database OpsCrew makes for `target` (RDS, Aurora, EC2+EBS, or Atlas), if it makes one. */
export function awsDatabaseEngine(
  target: Pick<AwsTarget, "components">,
): "postgres" | "mysql" | "mongodb" | undefined {
  return ENGINES[target.components.database?.service ?? ""];
}

/** A database the user has elsewhere: OpsCrew makes none. */
const OWN_DATABASES: readonly string[] = ["existing-database"];

/** The sizes OpsCrew has a price for. */
const DATABASE_SIZES: readonly unknown[] = ["db.t4g.micro", "db.t4g.small"];
const CACHE_SIZES: readonly unknown[] = ["cache.t4g.micro"];

/**
 * Stops a target with a database or cache that OpsCrew doesn't make on AWS, or that its compute
 * can't reach: both are private in the app's own network, where Lambda and Lightsail aren't. So it
 * does one whose compute can't sign the app in to its bucket.
 * @throws AwsProviderError `INVALID_INPUT`.
 */
export function requireAwsAppServices(target: AwsTarget): void {
  const { database, cache, email } = target.components;
  const unknown = [
    database !== undefined &&
    awsDatabaseEngine(target) === undefined &&
    !OWN_DATABASES.includes(database.service)
      ? `${database.service} as the database`
      : "",
    cache !== undefined && cache.service !== AWS_CACHE_SERVICE
      ? `${cache.service} as the cache`
      : "",
    email !== undefined && !isAwsSesEmailService(email.service) ? `${email.service} as email` : "",
  ].filter((text) => text !== "");
  if (unknown.length > 0) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `The plan names ${unknown.join(" and ")}, which OpsCrew doesn't set up on AWS: it makes RDS for PostgreSQL or MySQL (rds-postgres, rds-mysql), Aurora Serverless v2 (aurora-postgres-serverless-v2, aurora-mysql-serverless-v2), EC2 + EBS container databases (ec2-ebs-postgres, ec2-ebs-mysql, ec2-ebs-mariadb, ec2-ebs-mongodb), MongoDB Atlas on AWS (mongodb-atlas-aws), an ElastiCache node (${AWS_CACHE_SERVICE}), and Amazon SES email (ses-smtp, ses-api).`,
      {
        hint: "Run `opscrew design` again: it picks from what OpsCrew sets up. If the app uses one you already have, remove it from target.components in opscrew/plan.yaml and give the app its address.",
      },
    );
  }
  if (email?.service === "ses-api" && target.compute === "lightsail-containers") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      'An app on lightsail-containers can\'t use Amazon SES "ses-api" because Lightsail container services have no app IAM role.',
      {
        hint: "Use `--set email.service=ses-smtp` (works on all AWS computes) or switch compute to ec2-compose, ecs-fargate, ecs-ec2, or lambda-web.",
      },
    );
  }
  const { instanceClass = "db.t4g.micro", requireTls } = database?.config ?? {};
  if (requireTls !== undefined && typeof requireTls !== "boolean") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `database.requireTls is ${JSON.stringify(requireTls)}, and it can only be true or false.`,
    );
  }
  awsDatabaseDiskGb(target);
  const atlas = atlasConfig(target);
  if (atlas !== undefined && atlas.storageGb > ATLAS_TIERS[atlas.tier].largestStorageGb) {
    const { largestStorageGb } = ATLAS_TIERS[atlas.tier];
    const fits = atlasCopyTier(atlas.storageGb);
    throw new AwsProviderError(
      "INVALID_INPUT",
      `MongoDB Atlas gives an ${atlas.tier} cluster a disk of ${largestStorageGb} GB at most, and the plan asks for ${atlas.storageGb} GB.`,
      {
        hint: `Set \`database.storageGb\` to ${largestStorageGb} or less${fits === undefined ? "" : `, or \`database.tier\` to ${fits} or larger`}.`,
      },
    );
  }

  const isEc2Db = database !== undefined && isAwsEc2EbsDatabaseService(database.service);
  const isAurora = database !== undefined && isAwsAuroraDatabaseService(database.service);
  const isAtlas = database !== undefined && isAwsMongoDbAtlasService(database.service);
  if (isAtlas) {
    if (target.compute === "lambda-web" || target.compute === "lightsail-containers") {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `An app on ${target.compute} can't reach ${database.service}, which connects privately over AWS VPC Peering or AWS PrivateLink.`,
        {
          hint: "Run `opscrew design --set compute.service=ec2-compose`, `--set compute.service=ecs-fargate`, or `--set compute.service=ecs-ec2`.",
        },
      );
    }
    if (cache !== undefined) {
      const { nodeType = "cache.t4g.micro" } = cache.config ?? {};
      if (!CACHE_SIZES.includes(nodeType)) {
        throw new AwsProviderError(
          "INVALID_INPUT",
          `OpsCrew has no price for ${String(nodeType)}, so it doesn't plan one.`,
          { hint: `Set cache.nodeType to ${CACHE_SIZES.join(" or ")}.` },
        );
      }
    }
  } else if (isAurora) {
    if (target.compute === "lambda-web" || target.compute === "lightsail-containers") {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `An app on ${target.compute} can't reach ${database.service}, which runs privately in the app's own VPC.`,
        {
          hint: "Run `opscrew design --set compute.service=ec2-compose`, `--set compute.service=ecs-fargate`, or `--set compute.service=ecs-ec2`.",
        },
      );
    }
    if (cache !== undefined) {
      const { nodeType = "cache.t4g.micro" } = cache.config ?? {};
      if (!CACHE_SIZES.includes(nodeType)) {
        throw new AwsProviderError(
          "INVALID_INPUT",
          `OpsCrew has no price for ${String(nodeType)}, so it doesn't plan one.`,
          { hint: `Set cache.nodeType to ${CACHE_SIZES.join(" or ")}.` },
        );
      }
    }
  } else if (isEc2Db) {
    if (target.compute === "lambda-web" || target.compute === "lightsail-containers") {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `An app on ${target.compute} can't reach ${database.service}, which runs privately in the app's own VPC.`,
        {
          hint: "Run `opscrew design --set compute.service=ec2-compose` (co-located EBS disk) or `--set compute.service=ecs-fargate` / `ecs-ec2` behind a NAT Gateway.",
        },
      );
    }
    if (target.compute === "ec2-compose") {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `${database.service} on ec2-compose (co-located placement) is not supported yet.`,
        {
          hint: "Use RDS (`--set database.service=rds-postgres` or `rds-mysql`, $14.00/mo) on ec2-compose, or use dedicated EC2+EBS on `ecs-fargate` / `ecs-ec2` behind a NAT Gateway (`production-ha`).",
        },
      );
    }
    const placement = ec2DbPlacementFor(target);
    if (placement === undefined) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `${database.service} has no viable placement on ${target.compute} without a NAT Gateway: OpsCrew never puts a database machine in a public subnet or adds $14.60-$21.90/mo SSM Interface Endpoints.`,
        {
          hint: "Use RDS (`--set database.service=rds-postgres` or `rds-mysql`, $14.00/mo), or enable a NAT Gateway (`production-ha`) on `ecs-fargate` / `ecs-ec2`.",
        },
      );
    }
    if (placement === "dedicated") {
      const defaultType =
        database.service === "ec2-ebs-mongodb"
          ? EC2_DB_MONGODB_DEFAULT_INSTANCE_TYPE
          : EC2_DB_DEFAULT_INSTANCE_TYPE;
      const dbType =
        typeof database.config.instanceType === "string"
          ? database.config.instanceType
          : defaultType;
      if (!EC2_DB_ALLOWED_INSTANCE_TYPES.includes(dbType)) {
        throw new AwsProviderError(
          "INVALID_INPUT",
          `OpsCrew has no price for ${dbType}, so it doesn't plan one.`,
          { hint: `Set database.instanceType to ${EC2_DB_ALLOWED_INSTANCE_TYPES.join(", ")}.` },
        );
      }
    }
  } else {
    const { nodeType = "cache.t4g.micro" } = cache?.config ?? {};
    for (const [size, sizes, set] of [
      [
        awsDatabaseEngine(target) === undefined ? "db.t4g.micro" : instanceClass,
        DATABASE_SIZES,
        "database.instanceClass",
      ],
      [nodeType, CACHE_SIZES, "cache.nodeType"],
    ] as const) {
      if (sizes.includes(size)) continue;
      throw new AwsProviderError(
        "INVALID_INPUT",
        `OpsCrew has no price for ${String(size)}, so it doesn't plan one.`,
        { hint: `Set ${set} to ${sizes.join(" or ")}.` },
      );
    }
  }
  if (isEc2Db && cache !== undefined) {
    const { nodeType = "cache.t4g.micro" } = cache.config ?? {};
    if (!CACHE_SIZES.includes(nodeType)) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `OpsCrew has no price for ${String(nodeType)}, so it doesn't plan one.`,
        { hint: `Set cache.nodeType to ${CACHE_SIZES.join(" or ")}.` },
      );
    }
  }
  requireBucketSignIn(target);
  const services = awsAppServices(target);
  const reached = services.database !== undefined || services.cache !== undefined;
  if (reached && (target.compute === "lambda-web" || target.compute === "lightsail-containers")) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `An app on ${target.compute} can't reach the database or cache OpsCrew makes, which are private in the app's own network.`,
      {
        hint: "Run `opscrew design --set compute.service=ec2-compose` (one server) or `--set compute.service=ecs-fargate`. For an app that is deployed, the plan then deletes the service that runs now, with its address, once you approve it.",
      },
    );
  }
}

/** The disk in GB that RDS, Aurora, EC2+EBS, or Atlas uses for sizing. */
export function awsDatabaseDiskGb(target: Pick<AwsTarget, "components">): number {
  const service = target.components.database?.service ?? "";
  const isAurora = isAwsAuroraDatabaseService(service);
  const isAtlas = isAwsMongoDbAtlasService(service);
  const isEc2Db = isAwsEc2EbsDatabaseService(service);
  const defaultGb =
    isAurora || isAtlas
      ? 10
      : service === "ec2-ebs-mongodb"
        ? EC2_DB_MONGODB_DEFAULT_STORAGE_GB
        : 20;
  const { storageGb = defaultGb } = target.components.database?.config ?? {};
  const minGb = isAurora || isAtlas ? 10 : 20;
  const maxGb = isAurora ? 131_072 : isAtlas ? 4_096 : isEc2Db ? 16_384 : 65_536;
  if (
    typeof storageGb === "number" &&
    Number.isInteger(storageGb) &&
    storageGb >= minGb &&
    storageGb <= maxGb
  ) {
    return storageGb;
  }
  throw new AwsProviderError(
    "INVALID_INPUT",
    `database.storageGb is ${JSON.stringify(storageGb)}, and it can only be a whole number from ${minGb} to ${maxGb}, in GB.`,
  );
}

/** The database and cache OpsCrew connects the app to. */
export function awsAppServices(
  target: Pick<AwsTarget, "components"> & Partial<Pick<AwsTarget, "compute" | "pins">>,
): ManagedCloudAppServices {
  const engine = awsDatabaseEngine(target);
  const { compute } = target;
  const releaseCommand = compute === undefined ? undefined : awsReleaseRefusal({ compute });
  const dbService = target.components.database?.service;
  const isEc2Db = dbService !== undefined && isAwsEc2EbsDatabaseService(dbService);
  const aurora = auroraConfig(target);
  const atlas = atlasConfig(target);
  const placement =
    isEc2Db && compute !== undefined
      ? ec2DbPlacementFor({ compute, components: target.components, pins: target.pins })
      : isEc2Db &&
          (target.components.database?.config.placement === "colocated" ||
            target.components.database?.config.placement === "dedicated")
        ? target.components.database.config.placement
        : undefined;
  const ses = awsSesConfig(target);
  return {
    ...(engine === undefined
      ? {}
      : isEc2Db
        ? {
            database: {
              engine,
              kind: "ec2-ebs" as const,
              ...(placement === undefined ? {} : { placement }),
            },
          }
        : aurora !== undefined
          ? {
              database: {
                engine,
                kind: "aurora-serverless-v2" as const,
                minAcu: aurora.minAcu,
                maxAcu: aurora.maxAcu,
                storageType: aurora.storageType,
              },
            }
          : atlas !== undefined
            ? {
                database: {
                  engine,
                  kind: "mongodb-atlas" as const,
                  tier: atlas.tier,
                  privateLink: atlas.privateLink,
                  iamAuth: atlas.iamAuth,
                },
              }
            : { database: { engine } }),
    ...(target.components.cache?.service === AWS_CACHE_SERVICE ? { cache: { tls: true } } : {}),
    ...(ses === undefined
      ? {}
      : { email: { mode: ses.mode, mailFromSubdomain: ses.mailFromSubdomain } }),
    ...(releaseCommand === undefined ? {} : { releaseCommand }),
  };
}

/** Their addresses, and what OpsCrew does after the apply, as HCL outputs; none is secret. */
export function awsAppServiceOutputs(
  target: Pick<AwsTarget, "components"> & Partial<Pick<AwsTarget, "compute" | "pins">>,
): string {
  const { database, cache } = awsAppServices(target);
  const output = (name: string, value: string) => `\noutput "${name}" {\n  value = ${value}\n}\n`;
  const ec2Spec = ec2DbSpec(target.components.database?.service);
  const aurSpec = auroraSpec(target.components.database?.service);
  const atlas = atlasConfig(target);
  const ec2HostRef = "aws_instance.db";
  // The standard address leads to the same servers over the peering, and to none over PrivateLink:
  // there an address that is missing stays empty, and provision says so.
  const atlasAddresses = "data.mongodbatlas_advanced_cluster.app.connection_strings";
  const atlasHostExpr =
    atlas?.privateLink === true
      ? `try(trimprefix(${atlasAddresses}.private_endpoint[0].srv_connection_string, "mongodb+srv://"), "")`
      : `trimprefix(coalesce(${atlasAddresses}.private_srv, ${atlasAddresses}.standard_srv), "mongodb+srv://")`;
  // The login the database starts with. A rotation changes to the other one, which isn't known here:
  // the app's store or Atlas's own list says which one it is.
  const atlasUserExpr =
    atlas?.iamAuth === true && target.compute !== undefined
      ? `aws_iam_role.${appRole({ compute: target.compute, components: target.components })}.arn`
      : `"${ATLAS_DUAL_USER_A}"`;

  return [
    ...(database === undefined
      ? []
      : ec2Spec !== undefined
        ? [
            output("database_host", `${ec2HostRef}.private_ip`),
            output("database_port", String(ec2Spec.port)),
            output("database_name", `"${AWS_DATABASE_NAME}"`),
            output("database_user", `"${ec2Spec.appUser}"`),
            output(
              "database_instance",
              `"${EC2_DB_INSTANCE_PREFIX}\${${ec2HostRef}.id}:\${aws_ebs_volume.db.id}"`,
            ),
            `
output "data_task" {
  value = {
    mode              = "ec2-ebs"
    instance_id       = ${ec2HostRef}.id
    volume_id         = aws_ebs_volume.db.id
    availability_zone = aws_ebs_volume.db.availability_zone
    placement         = "dedicated"
    engine            = "${ec2Spec.engine}"
    service           = "${ec2Spec.service}"
    image             = "${ec2Spec.image}"
  }
}

# Not done by this apply: OpsCrew does it right after over the private SSM channel, so no password is ever in the state or user_data.
output "opscrew_after_apply" {
  value = "OpsCrew sets a password of its own for the database user ${ec2Spec.appUser} over SSM (never in user_data or state), and writes the app's settings to its secret store."
}
`,
          ]
        : aurSpec !== undefined
          ? [
              output("database_host", "aws_rds_cluster.app.endpoint"),
              output("database_port", "aws_rds_cluster.app.port"),
              output("database_name", "aws_rds_cluster.app.database_name"),
              output(
                "database_user",
                aurSpec.engine === "postgres"
                  ? `"${aurSpec.appUser}"`
                  : "aws_rds_cluster.app.master_username",
              ),
              ...(aurSpec.engine === "postgres"
                ? [output("database_admin_user", "aws_rds_cluster.app.master_username")]
                : []),
              output(
                "database_instance",
                `"${AURORA_INSTANCE_PREFIX}\${aws_rds_cluster.app.cluster_identifier}"`,
              ),
              `
# Not done by this apply: OpsCrew sets the password via ModifyDBCluster right after (and ADR 0037 app_owner/app_runtime roles for PostgreSQL), so no password is ever in .tfstate.
output "opscrew_after_apply" {
  value = "OpsCrew sets a password of its own on the Aurora cluster via ModifyDBCluster${aurSpec.engine === "postgres" ? " and configures the non-superuser PostgreSQL logins app_owner and app_runtime" : ""}, and writes the app's settings to its secret store."
}
`,
            ]
          : atlas !== undefined
            ? [
                output("database_host", atlasHostExpr),
                output("database_port", "0"),
                output("database_name", `"${AWS_DATABASE_NAME}"`),
                output("database_user", atlasUserExpr),
                output(
                  "database_instance",
                  `"${ATLAS_INSTANCE_PREFIX}\${mongodbatlas_project.app.id}:\${mongodbatlas_advanced_cluster.app.name}"`,
                ),
                output("atlas_project_id", "mongodbatlas_project.app.id"),
                output("atlas_cluster_name", "mongodbatlas_advanced_cluster.app.name"),
                `
# Not done by this apply: OpsCrew creates the Atlas database user out-of-band via the Atlas Admin API v2 (OAuth 2.0 Service Account), so no password is ever in HCL or .tfstate.
output "opscrew_after_apply" {
  value = "${
    atlas.iamAuth
      ? "OpsCrew registers the app IAM role for MONGODB-AWS authentication on MongoDB Atlas out-of-band via the Atlas Admin API v2 and writes MONGODB_URI to the AWS secret store."
      : "OpsCrew creates the SCRAM-SHA-256 user opscrew_a on MongoDB Atlas out-of-band via the Atlas Admin API v2 (never in .tfstate) and writes MONGODB_URI to the AWS secret store."
  }"
}
`,
              ]
            : [
                output("database_host", "aws_db_instance.app.address"),
                output("database_port", "aws_db_instance.app.port"),
                output("database_name", "aws_db_instance.app.db_name"),
                output("database_user", "aws_db_instance.app.username"),
                output("database_instance", "aws_db_instance.app.identifier"),
                `
# Not done by this apply: OpsCrew does it right after, so no password is ever in the state.
output "opscrew_after_apply" {
  value = "OpsCrew sets a password of its own for the database user \${aws_db_instance.app.username}, and writes the app's settings to its secret store."
}
`,
              ]),
    ...(cache === undefined
      ? []
      : [
          output("cache_host", "aws_elasticache_replication_group.app.primary_endpoint_address"),
          output("cache_port", "aws_elasticache_replication_group.app.port"),
        ]),
  ].join("");
}
