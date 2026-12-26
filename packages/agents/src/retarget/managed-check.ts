/**
 * What a move to AWS, Azure or Google Cloud can't take (feature 104, FR-10409): asked of the plan
 * alone, before anything is reached, asked or made. Every reason is named at once, each with the way
 * that exists.
 */
import type { ManagedCloudProviderDefinition } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  type ManagedCloudProvider,
  type PlanService,
  postgresExtensions,
} from "@opscrew/plan-schema";
import type { CloudCompute } from "../design/idle-processes";
import { followsBranch } from "../environments/branches";
import { extraServers, hasExtraServers } from "../shared/servers";

/**
 * The computes whose app runs all the time as the old server's did, with the database's network. Each
 * runs the app's workers and scheduled jobs, and the connector's `stopApp` stops them there: nothing
 * may work on the copied data beside the old side.
 */
export const MOVE_COMPUTES: Record<ManagedCloudProvider, readonly CloudCompute[]> = {
  aws: ["ecs-fargate", "ecs-ec2"],
  azure: ["container-apps"],
  gcp: ["cloud-run"],
};

export const isMoveCompute = (provider: ManagedCloudProvider, compute: string): boolean =>
  (MOVE_COMPUTES[provider] as readonly string[]).includes(compute);

/**
 * The PostgreSQL extensions of OpsCrew's list that a cloud doesn't have for version 17.
 * AWS: https://docs.aws.amazon.com/AmazonRDS/latest/PostgreSQLReleaseNotes/postgresql-extensions.html
 * Google Cloud, which has them all: https://docs.cloud.google.com/sql/docs/postgres/extensions
 * Azure, which has them all: https://learn.microsoft.com/azure/postgresql/extensions/concepts-extensions-versions
 */
const NO_EXTENSION: Partial<Record<ManagedCloudProvider, readonly string[]>> = {
  aws: ["postgis_sfcgal"],
};

/** The app's database that a move copies: the one PostgreSQL or MySQL of the old side. */
export type MovedDatabase = PlanService & { kind: "postgres" | "mysql" };

const enabled = (plan: DeployPlan) => plan.services.filter((service) => service.enabled);

/** The database of `plan`, whose move {@link requireMovable} let through. */
export function movedDatabase(plan: DeployPlan): MovedDatabase | undefined {
  return enabled(plan).find(
    (service): service is MovedDatabase => service.kind === "postgres" || service.kind === "mysql",
  );
}

const isCache = (service: PlanService) =>
  service.kind === "redis" || service.kind === "valkey" || service.kind === "dragonfly";

/** The cache of `plan`, which starts empty at the cloud. */
export const movedCache = (plan: DeployPlan): PlanService | undefined =>
  enabled(plan).find(isCache);

const holdsJobs = (service: PlanService) =>
  "mode" in service.options && service.options.mode === "queue";

function databaseProblems(plan: DeployPlan, provider: ManagedCloudProvider, cloud: string) {
  const problems: string[] = [];
  const databases = enabled(plan).filter(({ kind }) => kind === "postgres" || kind === "mysql");
  if (databases.length > 1) {
    problems.push(
      `it has ${databases.length} databases (${listText(databases.map(({ name }) => name))}), and OpsCrew makes one for an app on ${cloud}`,
    );
  }
  for (const database of databases) {
    const missing = postgresExtensions(database).filter((name) =>
      NO_EXTENSION[provider]?.includes(name),
    );
    if (missing.length > 0) {
      problems.push(
        `${database.name} uses the extension ${listText(missing)}, which ${cloud} doesn't have`,
      );
    }
  }
  return problems;
}

/** What `plan` has that a move to `cloud` doesn't take along, each as the end of "…because". */
function problemsOf(
  plan: DeployPlan,
  provider: ManagedCloudProvider,
  cloud: string,
  empty: readonly string[],
): string[] {
  const problems = databaseProblems(plan, provider, cloud);
  const caches = enabled(plan).filter(isCache);
  if (caches.length > 1) {
    problems.push(`it has ${caches.length} caches (${listText(caches.map(({ name }) => name))})`);
  }
  for (const cache of caches) {
    if (!holdsJobs(cache) || empty.includes(cache.name)) continue;
    problems.push(
      `${cache.name} keeps the app's queued jobs, which the move would lose. Add \`--empty ${cache.name}\` if it may start empty there`,
    );
  }
  const others = enabled(plan).filter(
    (service) => !isCache(service) && service.kind !== "postgres" && service.kind !== "mysql",
  );
  if (others.length > 0) {
    problems.push(
      `it uses ${listText(others.map(({ name, kind }) => (name === kind ? name : `${name} (${kind})`)))}, which OpsCrew doesn't run on ${cloud}`,
    );
  }
  const { storage } = plan;
  if (storage?.sqlite !== undefined) {
    problems.push(
      `its database is a SQLite file in ${storage.sqlite.dir}, and the app has no lasting disk on ${cloud}`,
    );
  }
  const folders = [storage?.files?.dir, ...(storage?.volumes ?? []).map(({ dir }) => dir)].filter(
    (dir) => dir !== undefined,
  );
  if (folders.length > 0) {
    problems.push(
      `it keeps files in ${listText(folders)}, and the app has no lasting disk on ${cloud}. Files in a bucket are fine`,
    );
  }
  if (hasExtraServers(plan)) {
    problems.push(`it has more servers (${listText(extraServers(plan))})`);
  }
  if (plan.network !== undefined) problems.push("it has a private network for your devices");
  if (plan.scaling !== undefined) {
    problems.push(`it scales over servers (scaling), and ${cloud} scales the app its own way`);
  }
  if (["buildpacks", "railpack"].includes(plan.app.build?.builder ?? "")) {
    problems.push(
      `its image is built without a Dockerfile, and the deploys to ${cloud} build it from one`,
    );
  }
  const extras: [unknown, string][] = [
    [plan.companions, "companions (companions)"],
    [plan.gitea?.enabled, "its own Gitea"],
    [plan.headscale?.enabled, "its own Headscale"],
    [plan.gameServer, "a game server"],
    [plan.mailServer, "a mail server"],
    [plan.app.publicPorts, "ports of its own on the internet (app.publicPorts)"],
    [plan.app.capAdd, "Linux capabilities of its own (app.capAdd)"],
    [plan.security.basicAuth, "a password in front of it (security.basicAuth)"],
    [plan.security.cloudflareAccess, "Cloudflare Access in front of it"],
    [plan.dns.edge, `${plan.dns.edge} in front of it (dns.edge)`],
    [plan.dataEncryption, "encrypted data (dataEncryption)"],
  ];
  const has = extras.flatMap(([value, words]) =>
    value === undefined || value === false ? [] : [words],
  );
  if (has.length > 0) problems.push(`it has ${listText(has)}`);
  if (plan.dns.provider !== "cloudflare" && plan.dns.provider !== "none") {
    problems.push(
      `OpsCrew manages its DNS at ${plan.dns.provider}, and points a domain at ${cloud} only at Cloudflare. Records that you change yourself are fine`,
    );
  }
  if (!followsBranch(plan)) {
    problems.push(
      "its environment takes only versions that `opscrew promote` deploys, and the first deploy there builds the branch",
    );
  }
  return problems;
}

/**
 * Stops unless `plan`'s app is one that OpsCrew moves to `cloud`: one PostgreSQL or MySQL database at
 * most, a cache, and files in a bucket.
 */
export function requireMovable(
  plan: DeployPlan,
  provider: ManagedCloudProvider,
  cloud: string,
  empty: readonly string[] = [],
): void {
  const queues = enabled(plan)
    .filter((service) => isCache(service))
    .map(({ name }) => name);
  const unknown = empty.filter((name) => !queues.includes(name));
  if (unknown.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `In a move to ${cloud} only the app's cache starts empty, so \`--empty ${unknown.join(" --empty ")}\` doesn't fit. Nothing was changed.`,
      {
        hint:
          queues.length > 0
            ? `The cache is ${listText(queues)}. Leave the other names out and run the command again.`
            : "The app has no cache. Leave --empty out and run the command again.",
      },
    );
  }
  refuse(plan, cloud, problemsOf(plan, provider, cloud, empty));
}

/**
 * Stops when `plan`'s database is newer than the one the cloud's package makes (`versions`, its
 * definition's): a dump only loads into its own version or a newer one.
 */
export function requireOlderDatabase(
  plan: DeployPlan,
  versions: ManagedCloudProviderDefinition["newDatabaseVersions"],
  cloud: string,
): void {
  const database = movedDatabase(plan);
  const made = database === undefined ? undefined : versions?.[database.kind];
  if (database === undefined || made === undefined) return;
  if (Number.parseFloat(database.version) <= Number.parseFloat(made)) return;
  refuse(plan, cloud, [
    `${database.name} is version ${database.version}, and the new database on ${cloud} would be ${made}: a newer database's data doesn't load into an older one`,
  ]);
}

function refuse(plan: DeployPlan, cloud: string, problems: readonly string[]): void {
  if (problems.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    [
      `OpsCrew can't move ${plan.app.name} to ${cloud} as it is:`,
      ...problems.map((problem) => `  - ${problem}.`),
      "A move there takes one PostgreSQL or MySQL database, a cache and files in a bucket. Nothing was changed.",
    ].join("\n"),
    {
      hint: `Change what is named above and provision the app where it is, then run the same command again. Or move it to another server (\`opscrew retarget --to <target>\`), or set it up on ${cloud} beside this one (\`opscrew env add <name>\`) and bring its data over yourself.`,
    },
  );
}
