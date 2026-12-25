/**
 * The managed database and cache of an AWS app (issue #540): which ones OpsCrew makes and connects
 * the app to, where they can be reached from, and the infrastructure outputs with their addresses.
 */
import type { ManagedCloudAppServices } from "@opscrew/contracts";
import type { AwsTarget } from "@opscrew/plan-schema";
import { AwsProviderError } from "./connector";
import { requireBucketSignIn } from "./file-access";
import { awsReleaseRefusal } from "./release";

/** The user OpsCrew connects the app with, and the database it makes for it. */
export const AWS_DATABASE_USER = "opscrew";
export const AWS_DATABASE_NAME = "app";

/** The cache OpsCrew makes: one ElastiCache node. */
export const AWS_CACHE_SERVICE = "elasticache-valkey-node";

const ENGINES: Readonly<Record<string, "postgres" | "mysql">> = {
  "rds-postgres": "postgres",
  "rds-mysql": "mysql",
};

/** The engine of the RDS database OpsCrew makes for `target`, if it makes one. */
export function awsDatabaseEngine(
  target: Pick<AwsTarget, "components">,
): "postgres" | "mysql" | undefined {
  return ENGINES[target.components.database?.service ?? ""];
}

/** A database the user has elsewhere: OpsCrew makes none. */
const OWN_DATABASES: readonly string[] = ["existing-database", "mongodb-atlas-aws"];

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
  const { database, cache } = target.components;
  const unknown = [
    database !== undefined &&
    awsDatabaseEngine(target) === undefined &&
    !OWN_DATABASES.includes(database.service)
      ? `${database.service} as the database`
      : "",
    cache !== undefined && cache.service !== AWS_CACHE_SERVICE
      ? `${cache.service} as the cache`
      : "",
  ].filter((text) => text !== "");
  if (unknown.length > 0) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `The plan names ${unknown.join(" and ")}, which OpsCrew doesn't set up on AWS: it makes RDS for PostgreSQL or MySQL (rds-postgres, rds-mysql) and an ElastiCache node (${AWS_CACHE_SERVICE}).`,
      {
        hint: "Run `opscrew design` again: it picks from what OpsCrew sets up. If the app uses one you already have, remove it from target.components in opscrew/plan.yaml and give the app its address.",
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

/** The disk in GB that RDS makes the database with: gp3 takes 20 to 65,536. */
export function awsDatabaseDiskGb(target: Pick<AwsTarget, "components">): number {
  const { storageGb = 20 } = target.components.database?.config ?? {};
  if (
    typeof storageGb === "number" &&
    Number.isInteger(storageGb) &&
    storageGb >= 20 &&
    storageGb <= 65_536
  ) {
    return storageGb;
  }
  throw new AwsProviderError(
    "INVALID_INPUT",
    `database.storageGb is ${JSON.stringify(storageGb)}, and it can only be a whole number from 20 to 65536, in GB.`,
  );
}

/** The database and cache OpsCrew connects the app to. */
export function awsAppServices(
  target: Pick<AwsTarget, "components"> & Partial<Pick<AwsTarget, "compute">>,
): ManagedCloudAppServices {
  const engine = awsDatabaseEngine(target);
  const { compute } = target;
  const releaseCommand = compute === undefined ? undefined : awsReleaseRefusal({ compute });
  return {
    ...(engine === undefined ? {} : { database: { engine } }),
    ...(target.components.cache?.service === AWS_CACHE_SERVICE ? { cache: { tls: true } } : {}),
    ...(releaseCommand === undefined ? {} : { releaseCommand }),
  };
}

/** Their addresses, and what OpsCrew does after the apply, as HCL outputs; none is secret. */
export function awsAppServiceOutputs(target: Pick<AwsTarget, "components">): string {
  const { database, cache } = awsAppServices(target);
  const output = (name: string, value: string) => `\noutput "${name}" {\n  value = ${value}\n}\n`;
  return [
    ...(database === undefined
      ? []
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
