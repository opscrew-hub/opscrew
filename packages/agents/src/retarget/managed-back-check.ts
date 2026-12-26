/**
 * What a move from AWS, Azure or Google Cloud back to a server can't take (feature 104, US4, plan.md
 * decision 10), asked before anything is made. What only the cloud's plan says is asked first, then
 * what the cloud and the server's design say together. Every reason of each is named at once.
 */
import { listText, OpsCrewError, plural } from "@opscrew/core";
import {
  type DeployPlan,
  isCloudProvider,
  isManagedCloudProvider,
  isManagedCloudTarget,
  isServerlessProvider,
  type PlanService,
  POSTGRES_CONTRIB_EXTENSIONS,
  POSTGRES_EXTENSIONS,
  postgresExtensions,
} from "@opscrew/plan-schema";
import { followsBranch } from "../environments/branches";
import { managedCloudName, managedDatabase } from "../shared/managed-cloud";
import { enabledBeside } from "./managed-rest";
import { homeNoMove, siteServerNoMove, thisComputerNoMove } from "./start";
import { RUN_COMMAND, sizeText } from "./texts";
import type { MoveTargetId, RetargetOptions } from "./types";

/** The files in the app's bucket at the cloud. */
export interface CloudFiles {
  readonly count: number;
  readonly bytes: number;
}

/** What the cloud says of the app's data, for {@link requireFits}. */
export interface CloudFacts {
  /** The database's version as the cloud words it: `17.5`, `POSTGRES_16`, `MYSQL_8_4`. */
  readonly version?: string | undefined;
  /** What the live PostgreSQL uses; absent for MySQL. */
  readonly extensions?: readonly string[] | undefined;
  /** Absent for an app without a bucket there. */
  readonly files?: CloudFiles | undefined;
}

type Kind = "postgres" | "mysql";

const cloudOf = (plan: Pick<DeployPlan, "target">) =>
  managedCloudName(plan.target.provider) ?? plan.target.provider;

const enabled = (plan: DeployPlan) => plan.services.filter((service) => service.enabled);

/** The parts of the app at its cloud, by their name in the plan. */
const componentsOf = ({ target }: Pick<DeployPlan, "target">) =>
  isManagedCloudTarget(target) ? target.components : undefined;

/** The kind of the database the cloud runs for the app; `undefined` without one. */
export function cloudKind(plan: Pick<DeployPlan, "target">): Kind | undefined {
  const service = managedDatabase(plan);
  return service === undefined ? undefined : service.includes("mysql") ? "mysql" : "postgres";
}

const DATABASES: readonly string[] = ["postgres", "mysql", "mariadb"];
const CACHES: readonly string[] = ["redis", "valkey", "dragonfly"];

/** The server's database that the copy goes into, once {@link requireFits} let the plans through. */
export const serverDatabase = (next: DeployPlan): PlanService | undefined =>
  enabled(next).find(({ kind }) => DATABASES.includes(kind));

/** The server's cache, which starts empty. */
export const serverCache = (next: DeployPlan): PlanService | undefined =>
  enabled(next).find(({ kind }) => CACHES.includes(kind));

const no = (message: string, hint: string) =>
  new OpsCrewError("PHASE_PRECONDITION", `${message} Nothing was changed.`, { hint });

const SERVER = `Move it to a server instead: \`${RUN_COMMAND} --to <provider>\` for one OpsCrew creates, or \`${RUN_COMMAND} --to own\` for one you have.`;

/**
 * Stops for each place that isn't a server OpsCrew sets up for the app alone. `to` is the provider
 * to go to.
 */
export function requireServerTarget(
  old: DeployPlan,
  to: string,
  options: Pick<RetargetOptions, "ownServer" | "sharedServer" | "serverLost">,
): asserts to is Exclude<MoveTargetId, "portainer"> {
  const cloud = cloudOf(old);
  const { name } = old.app;
  if (to === old.target.provider) {
    throw no(
      `${name} already runs on ${cloud}, so there is nothing to move.`,
      "Run the command with `--to` and a server's provider, or `--to own` for a server you have.",
    );
  }
  if (isManagedCloudProvider(to)) {
    throw no(
      `OpsCrew doesn't move an app from ${cloud} to ${managedCloudName(to)}.`,
      `Move it to a server first, and from there to ${managedCloudName(to)}.`,
    );
  }
  if (to === "portainer") {
    throw no(`OpsCrew doesn't move an app from ${cloud} to a Portainer.`, SERVER);
  }
  if (to === "localhost") throw thisComputerNoMove();
  if (isServerlessProvider(to)) throw siteServerNoMove(old);
  if (to !== "own" && !isCloudProvider(to)) {
    throw no(`OpsCrew doesn't move an app from ${cloud} there.`, SERVER);
  }
  if (options.sharedServer !== undefined) {
    throw no(
      `OpsCrew doesn't move an app from ${cloud} to a server beside another app.`,
      `Move it to a server of its own: \`${RUN_COMMAND} --to <provider>\` for one OpsCrew creates, or \`${RUN_COMMAND} --to own\` for one you have.`,
    );
  }
  if (to === "own" && options.ownServer?.home !== undefined) throw homeNoMove();
  if (options.serverLost !== undefined) {
    throw no(
      `${name} runs on ${cloud}, not on a server that can be lost.`,
      "Run the command again without --server-lost.",
    );
  }
}

/** The stop that names `problems`, each the end of "…because". */
function refusal(old: DeployPlan, where: string, problems: readonly string[], hint: string) {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    [
      `OpsCrew can't move ${old.app.name} from ${cloudOf(old)} to ${where} as it is:`,
      ...problems.map((problem) => `  - ${problem}.`),
      "Nothing was changed.",
    ].join("\n"),
    { hint },
  );
}

/** Stops for what the cloud's plan alone says, before the cloud or a server is reached. */
export function requireLeavable(old: DeployPlan, where: string): void {
  const problems: string[] = [];
  const database = componentsOf(old)?.database;
  if (database !== undefined && managedDatabase(old) === undefined) {
    problems.push(`OpsCrew can't copy a database out of ${database.service}`);
  }
  if (!followsBranch(old)) {
    problems.push(
      "its environment takes only versions that `opscrew promote` deploys, and the first deploy there builds the branch",
    );
  }
  if (problems.length === 0) return;
  throw refusal(
    old,
    where,
    problems,
    "Set the app up on the server beside this one (`opscrew env add <name>`) and bring its data over yourself.",
  );
}

/** Stops for an `--empty` that names no cache of the server's. */
function requireCacheNames(next: DeployPlan, empty: readonly string[]): void {
  const cache = serverCache(next)?.name;
  const unknown = empty.filter((name) => name !== cache);
  if (unknown.length === 0) return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `In a move from a cloud only the app's cache starts empty, so \`--empty ${unknown.join(" --empty ")}\` doesn't fit. Nothing was changed.`,
    {
      hint:
        cache === undefined
          ? "The app has no cache. Leave --empty out and run the command again."
          : `The cache is ${cache}. Leave the other names out and run the command again.`,
    },
  );
}

/** The parts of a version that decide whether a dump loads: PostgreSQL's first number, MySQL's two. */
function release(kind: Kind, version: string | undefined): number[] | undefined {
  const [, major, minor] = /(\d+)(?:[._](\d+))?/.exec(version ?? "") ?? [];
  if (major === undefined) return undefined;
  return kind === "postgres" ? [Number(major)] : [Number(major), Number(minor ?? 0)];
}

const newer = ([a = 0, b = 0]: number[], [c = 0, d = 0]: number[]) => a > c || (a === c && b > d);

function databaseProblems(
  old: DeployPlan,
  next: DeployPlan,
  cloud: string,
  { version, extensions = [] }: CloudFacts,
): string[] {
  const kind = cloudKind(old);
  const databases = enabled(next).filter((service) => DATABASES.includes(service.kind));
  const [database] = databases;
  if (kind === undefined) {
    return database === undefined
      ? []
      : [
          `the server's design adds the database ${database.name} (${database.kind}), and OpsCrew runs none for the app on ${cloud}. If the app has one elsewhere, answer keepExternalServices.${database.kind}: true in \`opscrew interview\``,
        ];
  }
  if (database === undefined) {
    return [
      `the server's design has no database for the app's ${kind} one. Run \`opscrew analyze\`, so that OpsCrew knows what the app uses now, and answer keepExternalServices.${kind}: false in \`opscrew interview\``,
    ];
  }
  if (databases.length > 1) {
    return [
      `the server's design has ${databases.length} databases (${listText(databases.map(({ name }) => name))}), and the app has one on ${cloud}`,
    ];
  }
  if (database.kind !== kind) {
    return [
      `the server's design has ${database.kind} for the app's ${kind} database on ${cloud}, and the data of one doesn't load into the other`,
    ];
  }
  const problems: string[] = [];
  const has = release(kind, version);
  const takes = release(kind, database.version);
  if (has === undefined || takes === undefined) {
    problems.push(
      `${cloud} didn't say which version the app's database is, so OpsCrew can't tell whether ${database.name} on the server takes its data`,
    );
  } else if (newer(has, takes)) {
    problems.push(
      `the app's database on ${cloud} is ${kind} ${has.join(".")}, and ${database.name} on the server would be ${database.version}: a newer database's data doesn't load into an older one. Set that version for ${database.name} in opscrew/declared.yaml`,
    );
  }
  const there = new Set<string>([...postgresExtensions(database), ...POSTGRES_CONTRIB_EXTENSIONS]);
  const missing = extensions.filter((name) => !there.has(name));
  const known: readonly string[] = POSTGRES_EXTENSIONS;
  const declared = missing.filter((name) => known.includes(name));
  const foreign = missing.filter((name) => !known.includes(name));
  const uses = (names: readonly string[]) =>
    `the app's database on ${cloud} uses the extension${names.length === 1 ? "" : "s"} ${listText(names)}, which ${database.name} on the server wouldn't have`;
  if (declared.length > 0) {
    problems.push(
      `${uses(declared)}. Name ${declared.length === 1 ? "it" : "them"} in opscrew/declared.yaml (options.extensions of ${database.name})`,
    );
  }
  if (foreign.length > 0) {
    problems.push(
      `${uses(foreign)}, and OpsCrew's PostgreSQL has none of that name. If the app doesn't need ${foreign.length === 1 ? "it" : "them"}, drop ${foreign.length === 1 ? "it" : "them"} in the database there (DROP EXTENSION)`,
    );
  }
  return problems;
}

function fileProblems(
  old: DeployPlan,
  next: DeployPlan,
  cloud: string,
  files: CloudFiles | undefined,
): string[] {
  if (files === undefined || files.count === 0) return [];
  const has = `the app's bucket on ${cloud} has ${plural(files.count, "file")}`;
  if (old.target.provider !== "aws") {
    const why = `${has}, which the app reaches with ${cloud}'s own library and no key, as its account there. A server can't sign in like that`;
    return [
      old.target.provider === "gcp"
        ? `${why}. Have the app's code reach the bucket with an S3 client. Then run \`opscrew analyze\`, \`opscrew design\` and \`opscrew provision\`, which makes a key for it, and deploy: the app then keeps that bucket and its files on the server`
        : `${why}. Have the app keep its files in an S3-compatible bucket and copy them there. Then run \`opscrew analyze\` and answer keepExternalServices.s3: true in \`opscrew interview\`, run \`opscrew design\` and \`opscrew provision\`, and deploy`,
    ];
  }
  if (next.storage?.objectStorage !== undefined) return [];
  return [
    `${has} (${sizeText(files.bytes)}), and the server's design has no bucket for ${files.count === 1 ? "it" : "them"}. Answer keepExternalServices.s3: false in \`opscrew interview\`, and objectStorage with where the bucket goes: garage keeps it on the server`,
  ];
}

/** What a design has that needs more than one server with the app's own records. */
function setupProblems(next: DeployPlan): string[] {
  const { dns, observability, portainer, scaling, security, servers = [] } = next;
  const design = "the server's design";
  return [
    ...(servers.length === 0
      ? []
      : [
          `${design} has ${plural(servers.length, "more server")} beside the app's (${listText(servers.map(({ name }) => name))}), and a move from a cloud makes only the app's`,
        ]),
    ...(dns.edge === undefined
      ? []
      : [
          `${design} has ${dns.edge} in front of the app, which a move from a cloud doesn't set up. Turn it on once the app runs on the server`,
        ]),
    ...(portainer === undefined && observability?.beszel?.access !== "subdomain"
      ? []
      : [
          `${design} has ${portainer === undefined ? "Beszel at a subdomain" : "Portainer beside the app"}, which a move from a cloud doesn't set up. Turn it on once the app runs on the server`,
        ]),
    ...(security?.cloudflareAccess === undefined
      ? []
      : [
          `${design} puts Cloudflare Access in front of the app, which a move from a cloud doesn't set up. Turn it on once the app runs on the server`,
        ]),
    ...(scaling?.loadBalancer === undefined
      ? []
      : [
          `${design} has a load balancer, which a move from a cloud doesn't set up. Turn it on once the app runs on the server`,
        ]),
  ];
}

/** Stops unless the server's design has a place for everything the app has at its cloud. */
export function requireFits(
  old: DeployPlan,
  next: DeployPlan,
  input: CloudFacts & { readonly where: string; readonly empty?: readonly string[] | undefined },
): void {
  const { where, empty = [], files } = input;
  const cloud = cloudOf(old);
  requireCacheNames(next, empty);
  const problems = databaseProblems(old, next, cloud, input);
  const cache = serverCache(next);
  const cached = componentsOf(old)?.cache !== undefined;
  if (cached && cache === undefined) {
    problems.push(
      "the server's design has no cache, and the app uses one. Run `opscrew analyze`, so that OpsCrew knows what the app uses now",
    );
  }
  const queue = cache !== undefined && "mode" in cache.options && cache.options.mode === "queue";
  if (cached && queue && !empty.includes(cache.name)) {
    problems.push(
      `${cache.name} keeps the app's queued jobs, which the move would lose. Add \`--empty ${cache.name}\` if it may start empty there`,
    );
  }
  const others = enabled(next).filter(({ kind }) => ![...DATABASES, ...CACHES].includes(kind));
  // Garage is the bucket's own service.
  const added = others.filter(({ kind }) => kind !== "garage");
  if (added.length > 0) {
    problems.push(
      `the server's design adds ${listText(added.map(({ name, kind }) => (name === kind ? name : `${name} (${kind})`)))}, which would start empty, and OpsCrew runs none for the app on ${cloud}. Keep the one the app uses now: answer keepExternalServices in \`opscrew interview\``,
    );
  }
  const runs = enabledBeside(next);
  const dropped = enabledBeside(old).filter((name) => !runs.includes(name));
  if (dropped.length > 0) {
    problems.push(
      `the server's design doesn't run ${listText(dropped)}, which the app has on ${cloud}. To keep ${dropped.length === 1 ? "it" : "them"}, write ${dropped.length === 1 ? "it" : "them"} in opscrew/declared.yaml (processes). Otherwise set enabled: false there in opscrew/plan.yaml and run \`opscrew provision\``,
    );
  }
  problems.push(...fileProblems(old, next, cloud, files), ...setupProblems(next));
  if (problems.length === 0) return;
  throw refusal(
    old,
    where,
    problems,
    "Change what is named above, then run the same command again.",
  );
}
