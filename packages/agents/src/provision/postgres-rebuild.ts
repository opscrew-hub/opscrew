/**
 * The rebuild of an existing PostgreSQL onto the pinned pgvector image when its plan adds `vector`
 * (045, T4508): its eligibility, the read-only preflight on the app's server, and the production
 * plan `opscrew provision --plan-only` shows with a hash bound to every safety-critical identity and
 * value. The narrow path it covers:
 * - one PostgreSQL 17 service on the app's own single server (a cloud server OpsCrew created, or
 *   the user's own Linux server with Docker Compose), with a recorded deployment, no move, no
 *   preview environment and no extra servers;
 * - separate logins (047) already in use, no pooler (050);
 * - the source runs the stock `postgres:17-alpine` this or an earlier OpsCrew pinned (by digest) on the bind-mounted
 *   folder `/srv/data/<app>/<service>`, its database `app` in UTF8 with the image's default locale;
 * - the target is OpsCrew's pinned `pgvector/pgvector` (Debian) image with the plan's extensions,
 *   `vector` among them and none removed.
 *
 * The reviewed hash authorizes a restore rehearsal into a fresh isolated candidate. A cutover
 * requires separate approval and a fresh archive taken after fencing production writes.
 */
import type { RemoteExec, Reporter } from "@opscrew/contracts";
import { canonicalJson, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { appDir, IMAGES, POSTGRES_OWNER, processServices } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  createdCopies,
  type DeployPlan,
  isCloudTarget,
  type PlanService,
  POSTGRES_CONTRIB_EXTENSIONS,
  POSTGRES_VECTOR_EXTENSION,
  postgresLogins,
  postgresPooler,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { isOwnSwarmPlan } from "../own/swarm";
import { planFile } from "../runners/words";
import { hasDeployment } from "../shared/server-address";
import { executePreparation } from "./postgres-rebuild-execute";
import {
  KNOWN_LOGINS,
  lookForRebuild,
  PG17_DATA_DIR,
  type RebuildFacts,
  type RebuildLook,
  sourceImage,
  stockImage,
} from "./postgres-rebuild-host";
import { preparedArchive } from "./postgres-rebuild-remote";

/** Bumped whenever the plan's meaning changes, so an older hash never matches a newer plan. */
const REBUILD_PLAN_VERSION = 2;

/** The only source locale the rebuild covers: the pinned Alpine image's default (`LANG`). */
const SOURCE_LOCALE = "en_US.utf8";

const GIB = 1024 * 1024 * 1024;
const HUNDRED_MIB = 100 * 1024 * 1024;

/** The digest an image pin names (`sha256:…` after `@`). */
export function pinDigest(ref: string): string {
  return ref.slice(ref.indexOf("@") + 1);
}

/** An image pin without its digest (`postgres:17-alpine`). */
function pinTag(ref: string): string {
  return ref.slice(0, ref.indexOf("@"));
}

/** The source folder, the candidate's and the dump's on the app's server. */
export interface RebuildPaths {
  source: string;
  candidate: string;
  dump: string;
}

/**
 * Where the rebuild reads and would write: the service's data folder (as Compose mounts it on a
 * server), a new folder beside it for the candidate, and the dump beside both, on the same file
 * system. None of them depends on the plan's hash, which binds them.
 */
export function rebuildPaths(
  plan: DeployPlan,
  service: Pick<PlanService, "name">,
  layout?: RebuildFacts["layout"],
): RebuildPaths {
  const root = `/srv/data/${plan.app.name}`;
  if (layout === "private") {
    // Plan-validated names contain no dots. The separator makes app/service pairs unambiguous.
    const candidate = `/srv/data/.opscrew-rebuild.${plan.app.name}.${service.name}`;
    return { source: `${root}/${service.name}`, candidate, dump: `${candidate}/source.dump` };
  }
  return {
    source: `${root}/${service.name}`,
    candidate: `${root}/${service.name}.pgvector-17`,
    dump: `${root}/.opscrew-rebuild-${service.name}.dump`,
  };
}

/** One database whose extensions change, with what was recorded and what the plan asks. */
export interface RebuildChange {
  service: PlanService;
  recorded: readonly string[];
  planned: readonly string[];
}

const CONTRIB: ReadonlySet<string> = new Set(POSTGRES_CONTRIB_EXTENSIONS);

/**
 * Why the plan and this environment's records put `change` off the rebuild's narrow path, in
 * plain words (none when it is on it). `ownerKept`: this environment keeps the owner login's
 * password (047's switch is done); `others`: how many other databases with data change too.
 */
export function rebuildRefusals(
  plan: DeployPlan,
  change: RebuildChange,
  o: { ownerKept: boolean; others: number },
): string[] {
  const { service, recorded, planned } = change;
  const reasons: string[] = [];
  if (!isCloudTarget(plan.target) && plan.target.provider !== "own") {
    reasons.push(
      `it runs on ${plan.target.provider}, and the rebuild covers only a cloud server OpsCrew created or your own Linux server with Docker Compose`,
    );
  }
  if (isOwnSwarmPlan(plan)) {
    reasons.push("it runs on a Docker Swarm, and this covers only Docker Compose");
  }
  if (!hasDeployment(plan)) reasons.push("the plan records no deployment of it");
  if (plan.move !== undefined) reasons.push(`a move of ${plan.move.service} is in progress`);
  if (plan.environment?.previews !== undefined) reasons.push("it is a preview environment");
  if ((plan.servers ?? []).length > 0 || service.server !== undefined) {
    reasons.push("the app has extra servers, and the rebuild covers one server");
  }
  const created = createdCopies(plan).map((copy) => copy.server);
  if (created.length > 0) {
    reasons.push(
      `the app also runs on servers created on demand (${listText(created)}), and the rebuild covers one server`,
    );
  }
  if (o.others > 0) reasons.push("other databases' extensions change in the same run");
  const postgres = plan.services.filter((each) => each.enabled && each.kind === "postgres");
  if (postgres.length !== 1) {
    reasons.push("the app has more than one PostgreSQL, and the rebuild covers an app with one");
  }
  if (service.version !== "17") {
    reasons.push(`it runs PostgreSQL ${service.version}, and the rebuild covers 17 only`);
  }
  if (!postgresLogins(service) || !o.ownerKept) {
    reasons.push(
      "it doesn't use separate logins yet (switch it first: add `logins: separate` alone, run `opscrew provision`, which shows that switch)",
    );
  }
  if (postgresPooler(service)) reasons.push("it has a PgBouncer pooler in front of it");
  if (recorded.some((name) => !CONTRIB.has(name))) {
    reasons.push("it doesn't run the stock PostgreSQL image now");
  }
  if (!planned.includes(POSTGRES_VECTOR_EXTENSION)) {
    reasons.push("the change doesn't add `vector`, the only move onto another image covered");
  }
  if (planned.some((name) => name !== POSTGRES_VECTOR_EXTENSION && !CONTRIB.has(name))) {
    reasons.push("it asks for extensions besides `vector` and the standard contrib ones");
  }
  const removed = recorded.filter((name) => !planned.includes(name));
  if (removed.length > 0) {
    reasons.push(`it removes ${listText(removed)}, which the rebuild never does`);
  }
  return reasons;
}

/** What the facts are checked against. */
export interface RebuildExpectations {
  service: string;
  /** The data folder that must be bind-mounted at the cluster's folder. */
  source: string;
  /** The extensions recorded for the database: the only ones it may have (and `plpgsql`). */
  recorded: readonly string[];
  /** Both protected artifacts were found; their contents and Docker identity must be verified next. */
  inspectReceipt?: boolean;
}

/** Room the rebuild needs on the data folder's file system: the dump, the candidate and 1 GiB. */
export function neededBytes(sizeBytes: number): number {
  return 2 * sizeBytes + GIB;
}

/**
 * Why the server's facts put the database off the rebuild's narrow path (none when it is on it).
 */
export function factRefusals(look: RebuildLook, expect: RebuildExpectations): string[] {
  const facts = look.facts;
  if (facts === undefined) {
    return [
      `${look.containers} containers of ${expect.service} run on the app's server, and the rebuild needs exactly one`,
    ];
  }
  const reasons: string[] = [];
  if (facts.layout === "conflict")
    reasons.push(
      "both candidate locations have artifacts; preserve them and verify their identities before continuing",
    );
  if (facts.layout === "unavailable")
    reasons.push(
      "the deploy login cannot safely create a private rehearsal directory on the source filesystem; verify the provisioned data root is owned and writable by that login and has no group or other write access",
    );
  if (stockImage(facts) === undefined) {
    reasons.push(
      `its container doesn't run the ${pinTag(IMAGES.postgres.ref)} image this or an earlier release of OpsCrew pinned (now ${pinDigest(IMAGES.postgres.ref)})`,
    );
  }
  if (facts.arch !== "amd64" && facts.arch !== "arm64") {
    reasons.push(`its image is for ${facts.arch}, and the pgvector image is for amd64 and arm64`);
  }
  const data = facts.mounts.filter((mount) => mount.destination === PG17_DATA_DIR);
  const [mount] = data;
  if (data.length !== 1 || mount?.type !== "bind" || mount.source !== expect.source) {
    reasons.push(`its data isn't the folder ${expect.source} bind-mounted at ${PG17_DATA_DIR}`);
  }
  if (facts.mounts.some((m) => m.destination.startsWith(`${PG17_DATA_DIR}/`))) {
    reasons.push("something else is mounted inside its data folder");
  }
  if (
    facts.dataVersion !== "17" ||
    facts.serverVersionNum < 170000 ||
    facts.serverVersionNum >= 180000
  ) {
    reasons.push(
      `its cluster is PostgreSQL ${facts.dataVersion} (server ${facts.serverVersionNum}), not 17`,
    );
  }
  if (facts.encoding !== "UTF8") reasons.push(`its database's encoding is ${facts.encoding}`);
  if (
    facts.collate !== SOURCE_LOCALE ||
    facts.ctype !== SOURCE_LOCALE ||
    facts.localeProvider !== "c"
  ) {
    reasons.push(
      `its database's locale is ${facts.collate}/${facts.ctype} (provider ${facts.localeProvider}), and the rebuild covers only the image's default ${SOURCE_LOCALE} from the C library`,
    );
  }
  if (facts.roles.join(",") !== [...KNOWN_LOGINS].sort().join(",")) {
    reasons.push(`it lacks some of the logins ${listText([...KNOWN_LOGINS])}`);
  }
  const counted: [number, string][] = [
    [facts.otherRoles, "other logins or roles, which a database's dump doesn't carry"],
    [facts.otherDatabases, "other databases besides app, which the rebuild doesn't carry"],
    [facts.postgresObjects, "user objects in the postgres maintenance database"],
    [facts.templateObjects, "user objects in template1"],
    [facts.roleSettings, "database or login settings outside the managed login contract"],
    [facts.tablespaces, "tablespaces of its own"],
    [facts.slots, "replication slots"],
    [facts.senders, "replicas streaming from it"],
    [facts.prepared, "prepared transactions"],
    [facts.subscriptions, "logical replication subscriptions"],
    [facts.publications, "logical replication publications"],
    [facts.eventTriggers, "event triggers (remove them with DROP EVENT TRIGGER)"],
  ];
  for (const [count, what] of counted) {
    if (count > 0) reasons.push(`it has ${count} ${what}`);
  }
  if (facts.databaseOwner !== POSTGRES_OWNER || facts.publicOwner !== POSTGRES_OWNER) {
    reasons.push(
      `its database or schema public isn't owned by ${POSTGRES_OWNER} (047's switch isn't complete)`,
    );
  }
  const extra = facts.extensions.filter(
    (name) => name !== "plpgsql" && !expect.recorded.includes(name),
  );
  if (extra.length > 0) {
    reasons.push(`it has extensions OpsCrew didn't record (${listText(extra)})`);
  }
  if (expect.recorded.some((extension) => !facts.extensions.includes(extension))) {
    reasons.push("it lacks an extension recorded by the provisioning environment");
  }
  if (facts.candidate === "present" && !expect.inspectReceipt) {
    reasons.push("the candidate's folder exists already on the server (an earlier attempt's?)");
  }
  if (facts.dump === "present" && !expect.inspectReceipt)
    reasons.push("the rebuild's dump exists already on the server");
  if (!expect.inspectReceipt && facts.freeBytes < neededBytes(facts.sizeBytes)) {
    reasons.push(
      `its file system has ${bytesText(facts.freeBytes)} free, and the dump and the candidate need about ${bytesText(neededBytes(facts.sizeBytes))}`,
    );
  }
  return reasons;
}

/** `512.0 MiB`, `3.2 GiB`. */
export function bytesText(bytes: number): string {
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** Minutes of downtime the dump and the load of `sizeBytes` take, roughly. */
export function rebuildMinutes(sizeBytes: number): number {
  return 5 + 2 * Math.ceil(sizeBytes / HUNDRED_MIB);
}

/** The rebuild's production plan, its hash, and what it shows besides. */
export interface PostgresRebuild {
  service: string;
  /** SHA-256 of {@link rebuildHashInput}: every line and every safety-critical identity. */
  hash: string;
  /** The plan, every line bound by the hash. */
  lines: string[];
  /** Measured now, shown but not bound by the hash: measured again before any change. */
  estimates: string[];
  alternatives: string[];
  /** SHA-256 of the verified rehearsal archive after approved execution. */
  preparedChecksum?: string;
  releaseStaged?: boolean;
  cancelled?: boolean;
  cancellationStaged?: boolean;
  /** A cancellation's first plan: a second one, with its own approval, resumes the deploys. */
  resumes?: boolean;
  cutover?: boolean;
  activated?: boolean;
  /** True after approved in-place trusted extension enablement completed and verified. */
  extensionsEnabled?: boolean;
  /** Public operation summary: no identities or paths, only a safe aggregate duration. */
  summary: PostgresRebuildSummary;
}

export interface PostgresRebuildSummary {
  phase: "rehearsal" | "staging" | "cutover" | "recovery" | "cancellation" | "enable";
  text: string;
  minutes?: number;
}

/** What the rebuild's plan is made from. */
export interface RebuildInput {
  plan: DeployPlan;
  environment: string;
  change: RebuildChange;
  facts: RebuildFacts;
}

/** The writers stopped for the window: the app, its workers and cron, and the release command. */
function writersOf(plan: DeployPlan): string[] {
  return ["app", ...processServices(plan), "release"];
}

function extensionsText(list: readonly string[]): string {
  return list.length === 0 ? "none" : list.join(", ");
}

/** The concrete alternatives to the rebuild, for `service` with `recorded` extensions. */
export function rebuildAlternatives(plan: DeployPlan, change: RebuildChange): string[] {
  const name = change.service.name;
  const file = planFile(plan);
  return [
    `Keep ${name} as it is: put its \`extensions\` back to ${extensionsText(change.recorded)} in ${file}. Nothing changes.`,
    `Keep ${name}, and add a second PostgreSQL service with \`extensions: [vector]\` in ${file} for the vector data: a new database gets its extensions when it is created.`,
  ];
}

// This value is included in already-approved online rehearsal receipts.
const LEGACY_PRIVATE_REHEARSAL_SCOPE =
  "The deploy login uses its own private rehearsal folder. Staging requires separate host-administrator support to fence the original source. This rehearsal leaves deployments and production writers running.";

/** The lines the hash binds, from the plan, the change and the facts (no volatile value). */
function planLines(input: RebuildInput, paths: RebuildPaths): string[] {
  const { plan, change, facts } = input;
  const db = change.service.name;
  const folder = appDir(plan);
  const target = IMAGES.pgvector.ref;
  const stock = sourceImage(facts);
  return [
    `Rebuild ${db} (PostgreSQL 17) of ${plan.app.name} on the pinned pgvector image, with the extensions ${extensionsText(change.planned)} (now ${extensionsText(change.recorded)}).`,
    `Source, never written: container ${facts.container.slice(0, 12)} of ${pinTag(stock)} (${pinDigest(stock)}, ${facts.arch}), its cluster in ${paths.source} bind-mounted at ${PG17_DATA_DIR}, database app in ${facts.encoding} with ${facts.collate} from musl (collation version ${facts.collationVersion === "" ? "none" : facts.collationVersion}), logins ${listText([...KNOWN_LOGINS])}, extensions ${extensionsText(facts.extensions)}.`,
    `Candidate: a new folder ${paths.candidate}, initialized by ${pinTag(target)} (${pinDigest(target)}, Debian with glibc), reading the passwords from the same ${folder}/${db}.env the deploy writes; no password is in a command line, prompt or log.`,
    "Stage 1, prepare: take a consistent logical snapshot on the running source. The app stays online throughout the rehearsal.",
    `  Acquire the deployment lock, check the source container and image, write the custom-format pg_dump to ${paths.dump} (mode 0600), check the archive with pg_restore --list and SHA-256.`,
    `  Start the pinned target image isolated from all networks with bind-mounted data inside ${paths.candidate}/data. Load the regular archive file with the separate-login restore and verify the requested extensions and roles.`,
    `  Stop the candidate. Its protected receipt in ${paths.candidate} binds it to this plan, the source container, and the archive checksum. Existing backup or candidate paths are never overwritten.`,
    ...(facts.layout === "private" ? [LEGACY_PRIVATE_REHEARSAL_SCOPE] : []),
    "Stage 2, activate: a separate production cutover requires an approved final fresh backup under write fencing. A rehearsal never promotes its snapshot.",
    `Risk: musl's ${SOURCE_LOCALE} sorts text by code point and glibc's by language rules, so ORDER BY on text can return another order on the candidate; unique indexes are built again during the load and stop it on a conflict.`,
    `Recovery: the source in ${paths.source} continues serving throughout the rehearsal. Keep the verified archive and source volume. Once a future cutover accepts writes, remounting the old volume loses those writes.`,
    "Cost: no new server or paid resource; the dump and the candidate use disk on the app's server until you delete them.",
  ];
}

/**
 * Everything the hash binds: the plan's identity (app, environment, server, target), the source's
 * identities (container, image ID and pinned digest, architecture, mount, cluster version, locale,
 * logins, extensions), the candidate's image and paths, the writers and every line. Sizes, free
 * space and connections change all the time, so they are measured again before any change instead.
 */
export function rebuildHashInput(input: RebuildInput, lines: readonly string[]): unknown {
  const { plan, change, facts } = input;
  const paths = rebuildPaths(plan, change.service, facts.layout);
  return {
    kind: "postgres-extension-rebuild",
    version: REBUILD_PLAN_VERSION,
    app: plan.app.name,
    environment: input.environment,
    server: APP_SERVER,
    target: plan.target.provider,
    service: change.service.name,
    source: {
      container: facts.container,
      image: facts.image,
      digest: pinDigest(sourceImage(facts)),
      arch: facts.arch,
      mount: { type: "bind", source: paths.source, destination: PG17_DATA_DIR },
      dataVersion: facts.dataVersion,
      major: Math.floor(facts.serverVersionNum / 10000),
      encoding: facts.encoding,
      collate: facts.collate,
      ctype: facts.ctype,
      localeProvider: facts.localeProvider,
      collationVersion: facts.collationVersion,
      roles: facts.roles,
      extensions: facts.extensions,
      recorded: [...change.recorded].sort(),
    },
    candidate: {
      image: IMAGES.pgvector.ref,
      extensions: [...change.planned].sort(),
      folder: paths.candidate,
      ...(facts.layout === "private" ? { parent: facts.privateParent } : {}),
      dump: paths.dump,
    },
    writers: writersOf(plan),
    lines,
  };
}

/** The rebuild's production plan for `input`, its hash, estimates and alternatives. */
export function rebuildPlan(input: RebuildInput): PostgresRebuild {
  const { facts } = input;
  const paths = rebuildPaths(input.plan, input.change.service, facts.layout);
  const lines = planLines(input, paths);
  const clients = Object.entries(facts.clients)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([login, count]) => `${login} ${count}`);
  return {
    service: input.change.service.name,
    hash: sha256Hex(canonicalJson(rebuildHashInput(input, lines))),
    lines,
    estimates: [
      ...(facts.layout === "private"
        ? [
            "The quoted rehearsal scope above belongs to its original approval. Current releases support a later, independently approved stock-configuration cutover on this layout.",
          ]
        : []),
      `Database size: ${bytesText(facts.sizeBytes)}; free on its file system: ${bytesText(facts.freeBytes)} (the rebuild needs about ${bytesText(neededBytes(facts.sizeBytes))}).`,
      `The online rehearsal takes about ${rebuildMinutes(facts.sizeBytes)} minutes (more with large indexes). Only the later production cutover needs a maintenance window.`,
      `Client connections now: ${clients.length === 0 ? "none" : clients.join(", ")}.`,
    ],
    alternatives: rebuildAlternatives(input.plan, input.change),
    summary: {
      phase: "rehearsal",
      text: "Online rehearsal of the PostgreSQL rebuild on a copy. The app stays online and production is unchanged.",
      minutes: rebuildMinutes(facts.sizeBytes),
    },
  };
}

/** The plan as provision shows it. */
export function rebuildText(rebuild: PostgresRebuild): string {
  return [
    `Rehearse the rebuild of ${rebuild.service} on the pgvector image:`,
    ...rebuild.lines,
    "Measured now (not bound by the hash; measured again before any change):",
    ...rebuild.estimates.map((line) => `  ${line}`),
    "Alternatives:",
    ...rebuild.alternatives.map((line) => `  ${line}`),
    `Rebuild hash: ${rebuild.hash}`,
  ].join("\n");
}

/** What provision gives the rebuild's step. */
export interface RebuildContext {
  /** `--plan-only`: show the plan and stop the run there, with nothing changed. */
  planOnly: boolean;
  approvals?: PhaseDeps["approvals"];
  stage?: (
    input: RebuildInput,
    rehearsal: PostgresRebuild,
    remote: RemoteExec,
  ) => Promise<PostgresRebuild>;
  /** The environment's name, bound by the hash. */
  environment: string;
  /** The app's server's shell (the typed SSH remote); only the read-only look runs there. */
  remote: () => Promise<RemoteExec>;
  reporter: Pick<Reporter, "step" | "info" | "warn">;
  redact: (text: string) => string;
  command: string;
}

/**
 * The rebuild's step for a database on its narrow path ({@link rebuildRefusals} found nothing):
 * the read-only look on the app's server, then the facts' refusals (`INVALID_INPUT`, nothing
 * changed), then the plan shown. With `planOnly` it returns the plan, otherwise the exact
 * approval is required before creating the isolated candidate.
 */
export async function postgresRebuildStep(
  plan: DeployPlan,
  change: RebuildChange,
  context: RebuildContext,
): Promise<PostgresRebuild> {
  const name = change.service.name;
  const paths = rebuildPaths(plan, change.service);
  context.reporter.step(`Reading ${name} on the app's server (read-only) for the rebuild's plan`);
  const read = async () => {
    const remote = await context.remote();
    const look = await lookForRebuild(
      remote,
      {
        app: plan.app.name,
        service: name,
        dataDir: paths.source,
        candidate: paths.candidate,
        dump: paths.dump,
        privateCandidate: rebuildPaths(plan, change.service, "private").candidate,
      },
      context.redact,
    );
    const inspectReceipt = look.facts?.candidate === "present" && look.facts.dump === "present";
    const refusals = factRefusals(look, {
      service: name,
      source: paths.source,
      recorded: change.recorded,
      inspectReceipt,
    });
    if (refusals.length > 0 || look.facts === undefined) {
      const alternatives = rebuildAlternatives(plan, change);
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${name} already has data, and OpsCrew rebuilds an existing database onto the pgvector image only on a narrow path this one is off: ${refusals.join("; ")}. Nothing was changed.`,
        { hint: `${alternatives.join(" Or: ")} Then run \`${context.command}\` again.` },
      );
    }
    const input = { plan, environment: context.environment, change, facts: look.facts };
    const rehearsal = rebuildPlan(input);
    if (inspectReceipt)
      rehearsal.preparedChecksum = await preparedArchive(remote, input, rehearsal.hash);
    return { remote, input, plan: rehearsal };
  };
  const { plan: rebuild, input, remote } = await read();
  if (rebuild.preparedChecksum !== undefined) {
    context.reporter.info(
      `The previous rehearsal for ${name} is intact. Verified archive SHA-256: ${rebuild.preparedChecksum}. The source still serves the app.`,
    );
    if (input.facts.layout !== "private" && input.facts.sourceParentWritable === "no") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "The online PostgreSQL rehearsal passed. Staging is unavailable because this deploy login cannot fence the original source under its protected data parent.",
        {
          hint: "Keep the verified rehearsal and its receipt. Production and deployments are still running. Resume using a release with a supported host-administrator fence for this data parent.",
        },
      );
    }
    if (context.stage !== undefined) return context.stage(input, rebuild, remote);
    return rebuild;
  }
  context.reporter.info(rebuildText(rebuild));
  if (context.planOnly) return rebuild;
  if (!context.approvals) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The PostgreSQL rehearsal requires approval of its displayed plan hash. Nothing was changed.",
    );
  }
  const preparedChecksum = await executePreparation(
    { approvals: context.approvals, reporter: context.reporter },
    rebuild,
    context.command,
    read,
  );
  context.reporter.info(
    `The isolated restore of ${name} passed. Verified archive SHA-256: ${preparedChecksum}. The source still serves the app.`,
  );
  return { ...rebuild, preparedChecksum };
}

/**
 * The hint a refusal of a change off the rebuild's path adds, when the change adds `vector`: why
 * the rebuild doesn't cover it. Empty otherwise.
 */
export function rebuildOffHint(change: RebuildChange, reasons: readonly string[]): string {
  if (!change.planned.includes(POSTGRES_VECTOR_EXTENSION) || reasons.length === 0) return "";
  return ` OpsCrew can plan a rebuild of ${change.service.name} onto the pgvector image only on a narrow path, and ${reasons.join("; ")}.`;
}
