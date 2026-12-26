// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * The owner of a companion's new folder (#617, T7011). Docker gives a new volume to root unless the
 * image has the folder, so a companion that runs as a user of its own (`companions[].user`) could
 * not write to it: PostgreSQL as 999:999 never starts. Before the companions start, a folder that is
 * still empty gets the `user` of the first companion that mounts it read-write:
 * - when it still belongs to root, so nobody gave it an owner;
 * - or when that companion is a known database server, whose data folder only it writes.
 * An empty folder that the app's image gave to another user stays that user's, and a folder with
 * content never changes.
 */
import {
  type CompanionService,
  companionsOf,
  type DeployPlan,
  storageVolumeKey,
} from "@opscrew/plan-schema";
import { IMAGES } from "../pins";
import { memoryLimit } from "./components";
import { cryptVolumeName } from "./crypt-paths";
import { composeLiteral, hardened, shellQuote } from "./services";

/** Image names (the last part of the repository) of database servers that keep data in a folder. */
const DATABASE_IMAGES =
  /^(?:postgres|postgresql|postgis|pgvector|pgvecto-rs|timescaledb(?:-ha)?|mysql|mysql-server|mariadb|percona(?:-server)?|mongo|mongodb|mongodb-community-server|redis|redis-stack(?:-server)?|valkey|keydb|dragonfly|clickhouse(?:-server)?|cassandra|scylla|couchdb|couchbase|influxdb|neo4j|elasticsearch|opensearch|cockroach|rethinkdb|surrealdb|arangodb|questdb|victoria-metrics|meilisearch|typesense|qdrant|weaviate|milvus|etcd|mssql-server)$/;

/** Microsoft's SQL Server, whose image is only called `server`. */
const SQL_SERVER = /(?:^|\/)mssql\/server$/;

/** True when the companion's image is a known database server (by its repository's last part). */
export function isDatabaseCompanion(companion: Pick<CompanionService, "image">): boolean {
  const { repository } = companion.image;
  return DATABASE_IMAGES.test(repository.split("/").at(-1) ?? "") || SQL_SERVER.test(repository);
}

/**
 * The app's Compose project in a script that runs in the app's folder: the folder's name on a
 * server, and on this computer `opscrew-<app>`, which its folder is not called.
 */
export function composeProjectShell(plan: Pick<DeployPlan, "app" | "target">): string {
  const name =
    plan.target.provider === "localhost" ? `opscrew-${plan.app.name}` : '$(basename "$PWD")';
  return `\${COMPOSE_PROJECT_NAME:-${name}}`;
}

/** A companion's folder that gets an owner while it is new. */
export interface CompanionFolder {
  /** The Compose volume key (`vol_<name>`). */
  key: string;
  /** The numeric `uid` or `uid:gid`. */
  user: string;
  /** Owned by a known database server: an empty one gets its user whoever owned it before. */
  database: boolean;
}

/**
 * The volumes an enabled companion with a `user` mounts read-write, each once: the first
 * companion's in the plan's order, a known database server's before the others'.
 */
export function companionFolders(plan: Pick<DeployPlan, "companions">): CompanionFolder[] {
  const folders = new Map<string, CompanionFolder>();
  for (const companion of companionsOf(plan)) {
    if (companion.user === undefined) continue;
    const database = isDatabaseCompanion(companion);
    for (const mount of companion.volumes ?? []) {
      if (mount.readOnly) continue;
      const key = storageVolumeKey(mount.volume);
      const known = folders.get(key);
      if (known !== undefined && (known.database || !database)) continue;
      folders.set(key, { key, user: companion.user, database });
    }
  }
  return [...folders.values()];
}

/**
 * Busybox sh that gives each folder, mounted at `/f<n>`, its owner. `$1`, when given, is one more
 * owner that says nothing (the deploy user's, who makes an encrypted app's folders).
 */
function ownScript(folders: readonly CompanionFolder[]): string {
  return [
    // A folder it can't read counts as one with content, by the error it prints.
    'own() { c="$(find "$1" -mindepth 1 -maxdepth 1 2>&1 | head -n 1)"; [ -z "$c" ] || return 0; o="$(stat -c %u:%g "$1")"; if [ "$3" = db ] || [ "$o" = 0:0 ] || [ "$o" = "$n" ]; then chown "$2" "$1"; fi; }',
    'n="${1:-0:0}"',
    ...folders.map(
      ({ user, database }, index) => `own /f${index} ${user} ${database ? "db" : "-"}`,
    ),
  ].join("; ");
}

/**
 * The lines (POSIX sh, in the app's folder, under `set -e`) that run just before `docker compose
 * up` of the companions on a server or this computer: Compose makes the containers and their
 * volumes, which a new image's content fills then, and one busybox container without a network gives
 * each empty folder its owner. When that fails, the companions that ran before run again, as
 * Compose may have made them anew, after the lines `failed`, and the deploy stops. Nothing without
 * such a folder.
 */
export function companionFolderLines(plan: DeployPlan, failed: readonly string[] = []): string[] {
  const own = companionOwnerCommand(plan, companionFolders(plan));
  if (own === undefined) return [];
  const names = companionsOf(plan)
    .map((companion) => companion.name)
    .join(" ");
  return [
    `_companions_ran="$(docker compose ps --status running --services ${names} 2> /dev/null | tr '\\n' ' ')"`,
    ...own.before,
    `if ! docker compose up --no-start --no-deps ${names} || ! ${own.command}; then`,
    ...failed.map((line) => `  ${line}`),
    '  if [ -n "$_companions_ran" ]; then docker compose up -d --no-deps $_companions_ran || true; fi',
    `  echo ${shellQuote("OpsCrew could not give the companions' folders their owner, so this deploy stopped. The companions that ran before were started again. Fix what Docker says above, then deploy again.")} >&2`,
    "  exit 1",
    "fi",
  ];
}

/**
 * The command in the app's folder that gives `folders`, whose volumes exist, their owner, and the
 * line to run `before` it. `undefined` without folders.
 */
export function companionOwnerCommand(
  plan: DeployPlan,
  folders: readonly CompanionFolder[],
): { before: string[]; command: string } | undefined {
  if (folders.length === 0) return undefined;
  const encrypted = plan.dataEncryption !== undefined;
  return {
    before: encrypted ? [] : [`_folders_of="${composeProjectShell(plan)}"`],
    command: ownFoldersCommand(
      folders,
      (key) => (encrypted ? cryptVolumeName(plan.app.name, key) : `"$_folders_of"_${key}`),
      encrypted,
    ),
  };
}

/** `docker run` of {@link ownScript} on the volumes `volume` names. */
export function ownFoldersCommand(
  folders: readonly CompanionFolder[],
  volume: (key: string) => string,
  deployUser = false,
): string {
  const mounts = folders.map(({ key }, index) => `-v ${volume(key)}:/f${index}`).join(" ");
  return `docker run --rm --network none ${mounts} ${IMAGES.busybox.ref} sh -c ${shellQuote(ownScript(folders))}${deployUser ? ' sh "$(id -u):$(id -g)"' : ""} < /dev/null`;
}

/** The service of a stack without deploy steps that gives the companions' new folders their owner. */
export const COMPANION_FOLDERS_SERVICE = "companion_folders";

const FOLDERS_MEMORY_MB = 16;

/**
 * The one-shot service {@link COMPANION_FOLDERS_SERVICE} of a stack in the user's Portainer, whose
 * companions with such a folder wait until it succeeded; Compose made every container, and so the
 * volumes' first content, before it starts. `undefined` without such a folder.
 */
export function companionFoldersService(plan: DeployPlan): object | undefined {
  const folders = companionFolders(plan);
  if (folders.length === 0) return undefined;
  return {
    image: IMAGES.busybox.ref,
    restart: "no",
    user: "0:0",
    entrypoint: ["sh", "-c", composeLiteral(ownScript(folders))],
    volumes: folders.map(({ key }, index) => `${key}:/f${index}`),
    ...memoryLimit(FOLDERS_MEMORY_MB),
    ...hardened({ internal: true }),
  };
}

/**
 * {@link companionFoldersService} on a Docker Swarm, which has no one-off service a stack waits for:
 * it looks at the folders every few seconds for ten minutes after each start, then every minute, for
 * a companion whose image takes longer to download (a deploy doesn't start this service again, as
 * nothing in it changes). A companion that could not write to its folder yet is started again by
 * Swarm.
 */
export function swarmCompanionFoldersService(plan: DeployPlan): object | undefined {
  const folders = companionFolders(plan);
  if (folders.length === 0) return undefined;
  const loop = `i=0; while :; do ( ${ownScript(folders)} ); if [ "$i" -lt 200 ]; then i=$((i + 1)); sleep 3; else sleep 60; fi; done`;
  return {
    image: IMAGES.busybox.ref,
    user: "0:0",
    init: true,
    entrypoint: ["sh", "-c", composeLiteral(loop)],
    volumes: folders.map(({ key }, index) => `${key}:/f${index}`),
    read_only: true,
    mem_limit: `${FOLDERS_MEMORY_MB}m`,
  };
}
