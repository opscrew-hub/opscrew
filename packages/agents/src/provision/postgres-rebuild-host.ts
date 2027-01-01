/**
 * The read-only look at a PostgreSQL service on the app's server that the extension rebuild's plan
 * (045, T4508) is made from. One fixed sh script, run once through the server's typed SSH remote:
 * it finds the service's one running container by its Compose labels, reads its image's ID, repo
 * digests and architecture, its mounts, the cluster's `PG_VERSION`, and through `psql` as the
 * image's superuser over the container's socket only catalog facts (version, encoding and locale,
 * which of the three logins exist, counts of other roles, databases, tablespaces, replication,
 * prepared transactions, publications, subscriptions and event triggers, the database's owner and
 * `public`'s, its extensions, its size, and the logins of the client connections, any other name
 * counted as `other`). Then the free space of the data folder's file system and whether the
 * candidate folder and the dump exist yet.
 *
 * It reads no row, no setting with a secret (never `docker inspect`'s environment), and changes
 * nothing: no container is started, stopped or created, and nothing is written on the server.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { errorMessage, OpsCrewError, POSTGRES_SESSION, sha256Hex } from "@opscrew/core";
import {
  EARLIER_PGVECTOR_PINS,
  EARLIER_POSTGRES_PINS,
  IMAGES,
  serviceImagesOf,
  shellQuote,
} from "@opscrew/iac-templates";
import { AppNameSchema } from "@opscrew/plan-schema";
import { z } from "zod";
import { withoutData } from "../retarget/server-ops";

/** Where the pinned PostgreSQL 17 images (Alpine and pgvector's Debian) keep the cluster. */
export const PG17_DATA_DIR = "/var/lib/postgresql/data";

/** The image's superuser and the two logins of 047; any other login is counted, never named. */
export const KNOWN_LOGINS = ["app", "app_owner", "app_runtime"] as const;

/** What the look reads, and where. */
export interface RebuildProbeTarget {
  /** The app's name: its Compose project (`com.docker.compose.project`). */
  app: string;
  /** The PostgreSQL service's Compose name (`com.docker.compose.service`). */
  service: string;
  /** The folder whose file system's free space is read (the data folder's). */
  dataDir: string;
  /** The candidate's folder, which must not exist yet. */
  candidate: string;
  /** The dump's file, which must not exist yet. */
  dump: string;
  /** Optional protected app/service slot immediately under the provisioned data root. */
  privateCandidate?: string;
}

const NAME = /^[a-z][a-z0-9-]*$/;
const PATH = /^\/[A-Za-z0-9._/-]+$/;

const LOGINS = KNOWN_LOGINS.map((login) => `'${login}'`).join(", ");

/** Catalog facts of the cluster, read on the `postgres` database. Counts only, never rows. */
const CLUSTER_SQL = [
  "SET search_path = pg_catalog;",
  "SELECT 'serverVersionNum=' || current_setting('server_version_num');",
  "SELECT 'locale=' || pg_encoding_to_char(encoding) || '|' || datcollate || '|' || datctype || '|' || datlocprovider::text || '|' || coalesce(datcollversion, '') FROM pg_database WHERE datname = 'app';",
  `SELECT 'role=' || rolname FROM pg_roles WHERE rolname IN (${LOGINS}) ORDER BY 1;`,
  `SELECT 'otherRoles=' || count(*) FROM pg_roles WHERE rolname !~ '^pg_' AND rolname NOT IN (${LOGINS});`,
  "SELECT 'otherDatabases=' || count(*) FROM pg_database WHERE datname NOT IN ('app', 'postgres', 'template0', 'template1');",
  "SELECT 'roleSettings=' || count(*) FROM pg_db_role_setting;",
  "SELECT 'tablespaces=' || count(*) FROM pg_tablespace WHERE spcname NOT IN ('pg_default', 'pg_global');",
  "SELECT 'slots=' || count(*) FROM pg_replication_slots;",
  "SELECT 'senders=' || count(*) FROM pg_stat_replication;",
  "SELECT 'prepared=' || count(*) FROM pg_prepared_xacts;",
  "SELECT 'subscriptions=' || count(*) FROM pg_subscription;",
  "SELECT 'sizeBytes=' || pg_database_size('app');",
  "SELECT 'databaseOwner=' || pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'app';",
  `SELECT 'client=' || CASE WHEN usename IN (${LOGINS}) THEN usename ELSE 'other' END FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid();`,
].join("\n");

/** Catalog facts of the app's database `app`. */
const APP_SQL = [
  "SET search_path = pg_catalog;",
  "SELECT 'extension=' || extname FROM pg_extension ORDER BY 1;",
  "SELECT 'eventTriggers=' || count(*) FROM pg_event_trigger;",
  "SELECT 'publications=' || count(*) FROM pg_publication;",
  "SELECT 'publicOwner=' || pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'public';",
].join("\n");

/** A single database pg_dump does not contain user objects or data from postgres or template1. */
function auxiliaryObjects(key: "postgresObjects" | "templateObjects"): string {
  return `SET search_path=pg_catalog; SELECT '${key}=' || (
    (SELECT count(*) FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) +
    (SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace) +
    (SELECT count(*) FROM pg_type WHERE typnamespace='public'::regnamespace) +
    (SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace) +
    (SELECT count(*) FROM pg_extension WHERE extname<>'plpgsql') +
    (SELECT count(*) FROM pg_largeobject_metadata) + (SELECT count(*) FROM pg_default_acl) +
    (SELECT count(*) FROM pg_publication) + (SELECT count(*) FROM pg_event_trigger) +
    (SELECT count(*) FROM pg_foreign_server));`;
}

/** psql as the image's superuser over the container's socket, reading SQL from stdin. */
function psql(database: string): string {
  return `docker exec -i -e ${shellQuote(`PGOPTIONS=${POSTGRES_SESSION}`)} "$id" psql -X -q -At -v ON_ERROR_STOP=1 -U app -d ${database}`;
}

/** The same supported-catalog checks run against the source and again against its frozen copy. */
export function rebuildCatalogQueries(): string[] {
  return [
    `printf '%s\\n' ${shellQuote(CLUSTER_SQL)} | ${psql("postgres")} || exit 3`,
    `printf '%s\\n' ${shellQuote(APP_SQL)} | ${psql("app")} || exit 3`,
    `printf '%s\\n' ${shellQuote(auxiliaryObjects("postgresObjects"))} | ${psql("postgres")} || exit 3`,
    `printf '%s\\n' ${shellQuote(auxiliaryObjects("templateObjects"))} | ${psql("template1")} || exit 3`,
  ];
}

/** Values that cannot change without invalidating the approved restore contract. */
export function approvedCatalog(facts: RebuildFacts): string {
  const keys = [
    "serverVersionNum",
    "otherRoles",
    "otherDatabases",
    "roleSettings",
    "tablespaces",
    "slots",
    "senders",
    "prepared",
    "subscriptions",
    "databaseOwner",
    "eventTriggers",
    "publications",
    "publicOwner",
    "postgresObjects",
    "templateObjects",
  ] as const;
  const rows = [
    ...keys.map((k) => `${k}=${facts[k]}`),
    `locale=${[facts.encoding, facts.collate, facts.ctype, facts.localeProvider, facts.collationVersion].join("|")}`,
    ...facts.roles.map((r) => `role=${r}`),
    ...facts.extensions.map((e) => `extension=${e}`),
  ];
  return sha256Hex(`${rows.sort().join("\n")}\n`);
}

/**
 * The look's sh script for `target`: `key=value` lines on stdout, exit 3 when Docker or psql
 * failed. Only `containers=<n>` when the service has no single running container.
 * @throws Error when a name or path is not one OpsCrew writes (before anything runs).
 */
export function rebuildProbeScript(target: RebuildProbeTarget): string {
  if (!AppNameSchema.safeParse(target.app).success || !NAME.test(target.service)) {
    throw new Error(`Not an app or service name: ${JSON.stringify([target.app, target.service])}`);
  }
  for (const path of [
    target.dataDir,
    target.candidate,
    target.dump,
    ...(target.privateCandidate ? [target.privateCandidate] : []),
  ]) {
    if (!PATH.test(path))
      throw new Error(`Not a server path OpsCrew uses: ${JSON.stringify(path)}`);
  }
  return [
    `ids="$(docker ps --no-trunc -q --filter label=com.docker.compose.project=${target.app} --filter label=com.docker.compose.service=${target.service})" || exit 3`,
    `n="$(printf '%s\\n' "$ids" | grep -c . || true)"`,
    'echo "containers=$n"',
    '[ "$n" = 1 ] || exit 0',
    'id="$ids"',
    'echo "container=$id"',
    `img="$(docker inspect -f '{{.Image}}' "$id")" || exit 3`,
    'echo "image=$img"',
    `docker image inspect -f '{{range .RepoDigests}}digest={{.}}{{println}}{{end}}arch={{.Architecture}}' "$img" || exit 3`,
    `docker inspect -f '{{range .Mounts}}mount={{.Type}} {{.Source}} {{.Destination}}{{println}}{{end}}' "$id" || exit 3`,
    `v="$(docker exec "$id" cat ${PG17_DATA_DIR}/PG_VERSION)" || exit 3`,
    'echo "dataVersion=$v"',
    ...rebuildCatalogQueries(),
    `p=${shellQuote(target.candidate)}; archive=${shellQuote(target.dump)}`,
    'parent="$(dirname "$p")"',
    'exists() { [ -e "$1" ] || [ -L "$1" ]; }',
    ...(target.privateCandidate
      ? [
          `sourceparent="$(dirname ${shellQuote(target.dataDir)})"`,
          `slot=${shellQuote(target.privateCandidate)}`,
          'root="$(dirname "$slot")"; state=legacy',
          'can_allocate() { [ -d "$1" ] && [ "$(readlink -f "$1")" = "$1" ] && [ -x "$1" ] && [ -w "$1" ] && [ "$((0$(stat -c %a "$1") & 0022))" = 0 ]; }',
          'if can_allocate "$parent"; then echo sourceParentWritable=yes; else echo sourceParentWritable=no; fi',
          'if exists "$slot" && { exists "$p" || exists "$archive"; }; then state=conflict',
          'elif exists "$slot" || { ! exists "$p" && ! exists "$archive" && ! can_allocate "$parent"; }; then',
          '  state=private; p="$slot"; archive="$slot/source.dump"; parent="$root"',
          `  if ! can_allocate "$root" || [ "$(stat -c %u "$root")" != "$(id -u)" ] || [ "$(readlink -f "$sourceparent")" != "$sourceparent" ] || [ "$(stat -c %d "$root")" != "$(stat -c %d ${shellQuote(target.dataDir)})" ]; then state=unavailable; fi`,
          "fi",
          'if [ "$state" = private ]; then printf "privateParent="; stat -c "%d:%i:%u:%a" "$root" || exit 3; fi',
          'printf "layout=%s\\n" "$state"',
        ]
      : []),
    'f="$(df -Pk "$parent" | awk \'NR == 2 { print $4 }\')" || exit 3',
    'echo "freeKb=$f"',
    'if exists "$p"; then echo candidate=present; else echo candidate=absent; fi',
    'if exists "$archive"; then echo dump=present; else echo dump=absent; fi',
  ].join("\n");
}

const Count = z.number().int().nonnegative();
const Presence = z.enum(["absent", "present"]);

const MountSchema = z.strictObject({
  type: z.string().min(1),
  source: z.string().min(1),
  destination: z.string().min(1),
});

/** What the look found about the service's one running container. */
export const RebuildFactsSchema = z.strictObject({
  container: z.string().regex(/^[0-9a-f]{64}$/),
  image: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  digests: z.array(z.string().min(1)),
  arch: z.string().min(1),
  mounts: z.array(MountSchema),
  dataVersion: z.string().min(1),
  serverVersionNum: z.number().int().positive(),
  encoding: z.string().min(1),
  collate: z.string().min(1),
  ctype: z.string().min(1),
  /** `c` (libc), `i` (ICU) or `b` (builtin). */
  localeProvider: z.string().min(1),
  /** Empty when the C library reports none (musl). */
  collationVersion: z.string(),
  roles: z.array(z.string()),
  otherRoles: Count,
  otherDatabases: Count,
  postgresObjects: Count,
  templateObjects: Count,
  roleSettings: Count,
  tablespaces: Count,
  slots: Count,
  senders: Count,
  prepared: Count,
  subscriptions: Count,
  publications: Count,
  eventTriggers: Count,
  extensions: z.array(z.string().min(1)),
  databaseOwner: z.string().min(1),
  publicOwner: z.string().min(1),
  sizeBytes: Count,
  freeBytes: Count,
  sourceParentWritable: z.enum(["yes", "no"]).optional(),
  layout: z.enum(["legacy", "private", "conflict", "unavailable"]).optional(),
  /** Device, inode, uid and mode of the private slot's parent at planning time. */
  privateParent: z
    .string()
    .regex(/^\d+:\d+:\d+:[0-7]{3,4}$/)
    .optional(),
  candidate: Presence,
  dump: Presence,
  /** Client connections by login (`other` for any login besides the three). */
  clients: z.record(z.string(), Count),
});
export type RebuildFacts = z.infer<typeof RebuildFactsSchema>;

/** The look's result: how many containers run the service, and with exactly one, its facts. */
export interface RebuildLook {
  containers: number;
  facts?: RebuildFacts;
}

/** Keys that may repeat. */
const MULTI = new Set(["digest", "mount", "role", "extension", "client"]);

function unexpected(service: string, why: string): OpsCrewError {
  return new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not read ${service} on the app's server for the rebuild's plan: ${why}. Nothing was changed.`,
    {
      hint: `Check that ${service} runs (\`docker compose ps ${service}\` in the app's folder on the server), then run the command again.`,
    },
  );
}

/**
 * The look's output as {@link RebuildLook}.
 * @throws OpsCrewError `COMMAND_FAILED` when it isn't what {@link rebuildProbeScript} prints; the
 * output itself is never quoted.
 */
export function parseRebuildLook(service: string, stdout: string): RebuildLook {
  const single = new Map<string, string>();
  const multi = new Map<string, string[]>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const at = line.indexOf("=");
    if (at <= 0) throw unexpected(service, "its output was not what OpsCrew expects");
    const key = line.slice(0, at);
    const value = line.slice(at + 1);
    if (MULTI.has(key)) {
      multi.set(key, [...(multi.get(key) ?? []), value]);
    } else if (single.has(key)) {
      throw unexpected(service, "its output was not what OpsCrew expects");
    } else {
      single.set(key, value);
    }
  }
  const int = (key: string): number => {
    const text = single.get(key) ?? "";
    return /^\d+$/.test(text) ? Number(text) : Number.NaN;
  };
  const containers = int("containers");
  if (!Number.isInteger(containers)) {
    throw unexpected(service, "its output was not what OpsCrew expects");
  }
  if (containers !== 1) return { containers };
  const [encoding, collate, ctype, localeProvider, collationVersion] = (
    single.get("locale") ?? ""
  ).split("|");
  const mounts = (multi.get("mount") ?? []).map((line) => {
    const [type, source, destination, ...rest] = line.split(" ");
    return rest.length === 0 ? { type, source, destination } : { type: "", source, destination };
  });
  const clients: Record<string, number> = {};
  for (const login of multi.get("client") ?? []) clients[login] = (clients[login] ?? 0) + 1;
  const freeKb = int("freeKb");
  const parsed = RebuildFactsSchema.safeParse({
    container: single.get("container"),
    image: single.get("image"),
    digests: multi.get("digest") ?? [],
    arch: single.get("arch"),
    mounts,
    dataVersion: single.get("dataVersion"),
    serverVersionNum: int("serverVersionNum"),
    encoding,
    collate,
    ctype,
    localeProvider,
    collationVersion,
    roles: [...(multi.get("role") ?? [])].sort(),
    otherRoles: int("otherRoles"),
    otherDatabases: int("otherDatabases"),
    postgresObjects: int("postgresObjects"),
    templateObjects: int("templateObjects"),
    roleSettings: int("roleSettings"),
    tablespaces: int("tablespaces"),
    slots: int("slots"),
    senders: int("senders"),
    prepared: int("prepared"),
    subscriptions: int("subscriptions"),
    publications: int("publications"),
    eventTriggers: int("eventTriggers"),
    extensions: [...(multi.get("extension") ?? [])].sort(),
    databaseOwner: single.get("databaseOwner"),
    publicOwner: single.get("publicOwner"),
    sizeBytes: int("sizeBytes"),
    freeBytes: freeKb * 1024,
    sourceParentWritable: single.get("sourceParentWritable"),
    layout: single.get("layout"),
    privateParent: single.get("privateParent"),
    candidate: single.get("candidate"),
    dump: single.get("dump"),
    clients,
  });
  if (!parsed.success || (parsed.data.layout === "private" && !parsed.data.privateParent))
    throw unexpected(service, "its output was not what OpsCrew expects");
  return { containers, facts: parsed.data };
}

/**
 * The stock PostgreSQL image the source runs, as this or an earlier release pinned it; `undefined`
 * for any other image. The rebuild compares the source with it ({@link withoutTag}) and reads the
 * source's files with it, never with this release's own pin: that may be a newer PostgreSQL. An
 * earlier release's tag comes first, so a rehearsal approved with that release keeps its hash.
 */
export function stockImage(facts: Pick<RebuildFacts, "digests">): string | undefined {
  return [...EARLIER_POSTGRES_PINS, IMAGES.postgres.ref].find((ref) =>
    facts.digests.some((digest) => digest.endsWith(ref.slice(ref.indexOf("@")))),
  );
}

/** {@link stockImage} of a source whose facts passed the rebuild's checks. */
export function sourceImage(facts: Pick<RebuildFacts, "digests">): string {
  const image = stockImage(facts);
  if (image === undefined) throw new Error("The PostgreSQL source doesn't run a stock image.");
  return image;
}

/**
 * A pinned image without its tag (`postgres@sha256:…`): releases have pinned one image by different
 * tags, and a container keeps the one it was created with.
 */
export function withoutTag(ref: string): string {
  return ref.replace(/:[^:@/]+@/, "@");
}

/** Shell filter that does what {@link withoutTag} does. */
export const WITHOUT_TAG = "sed 's/:[^:@/]*@/@/'";

/** Shell that prints the image of the container `id` (a quoted word) as {@link withoutTag} does. */
export function containerImage(id: string): string {
  return `docker inspect -f '{{.Config.Image}}' ${id} | ${WITHOUT_TAG}`;
}

/**
 * `ref` as this or an earlier release pinned it, whatever its tag; `undefined` when it isn't
 * OpsCrew's pgvector image. A database keeps the image of the release that rebuilt it until the next
 * deploy from a newer one.
 */
export function pgvectorImage(ref: string): string | undefined {
  return [IMAGES.pgvector.ref, ...EARLIER_PGVECTOR_PINS].find(
    (pinned) => withoutTag(pinned) === withoutTag(ref),
  );
}

/**
 * The pgvector image of the release `compose` that the database goes live with. Another release of
 * OpsCrew than the one that staged it may go on with the cutover, with another image of its own.
 */
export function releaseImage(compose: string, service: string): string {
  const image = pgvectorImage(serviceImagesOf(compose)[service] ?? "");
  if (image !== undefined) return image;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "The approved PostgreSQL release has a pgvector image that this version of OpsCrew doesn't know. Keep deploys paused.",
    { hint: "Go on with the OpsCrew version that staged the release, or a newer one." },
  );
}

/** How long the look may take. */
const LOOK_MS = 120_000;
const STDERR_LIMIT = 300;

/**
 * Runs the look ({@link rebuildProbeScript}) once on `remote` (the app's server) and parses it.
 * `redact` passes the error's text through the redactor; lines that can quote data are dropped
 * first.
 * @throws OpsCrewError `COMMAND_FAILED` when it fails, with nothing changed.
 */
export async function lookForRebuild(
  remote: RemoteExec,
  target: RebuildProbeTarget,
  redact: (text: string) => string,
): Promise<RebuildLook> {
  const command = `sh -c ${shellQuote(rebuildProbeScript(target))}`;
  let result: Awaited<ReturnType<RemoteExec["run"]>>;
  try {
    result = await remote.run(command, { timeoutMs: LOOK_MS });
  } catch (error) {
    throw unexpected(target.service, redact(errorMessage(error)).slice(0, STDERR_LIMIT));
  }
  if (result.timedOut === true) {
    throw unexpected(target.service, "it did not finish within 2 minutes");
  }
  if (result.exitCode !== 0) {
    const text = redact(withoutData(result.stderr).trim()).slice(0, STDERR_LIMIT);
    throw unexpected(target.service, text === "" ? `exit code ${result.exitCode}` : text);
  }
  return parseRebuildLook(target.service, result.stdout);
}
