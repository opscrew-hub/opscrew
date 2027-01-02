// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.

import { APP_MARKERS, closedTest, holdTest, otherHoldTest, POSTGRES_SESSION } from "@opscrew/core";
import {
  APP_SERVER,
  appFolderSnapshotOf,
  companionsOf,
  DATABASE_KINDS,
  type DeployPlan,
  gameServerAgentOf,
  giteaOf,
  linuxGsmOf,
  ONLINE_SNAPSHOT_KINDS,
  type PostgresExtension,
  postgresExtensions,
  postgresLogins,
  postgresUsesVector,
  REDIS_PROTOCOL_KINDS,
  type SelfHostedServiceKind,
  type StorageVolumeSnapshot,
  servicesOn,
  snapshotScheduleOf,
  snapshotStopOf,
  snapshotsOn,
  storageFilesSnapshotOf,
  storageVolumeKey,
  storageVolumeSnapshotOf,
  storageVolumesOf,
} from "@opscrew/plan-schema";
import { dataDirs, serviceImageRef, serviceSpec } from "../catalog";
import { extensionsAvailable, extensionsInstall } from "../catalog/postgres-extensions";
import { LOGINS_LOAD_NOTE, loginsCheck, loginsLoad } from "../catalog/postgres-logins";
import { GITEA_PROJECT, GITEA_VOLUMES } from "../gitea";
import { IMAGES } from "../pins";
import { FILES_VOLUME, HEADER_SCRIPT, SQLITE_VOLUME, UNLOCKED_DIR } from "../runtime";
import { composeProjectShell } from "../runtime/companion-folders";
import { companionsInOrder } from "../runtime/companions";
import { storageFolder } from "../runtime/components";
import { GAME_AGENT_BACKUP_PREFIX, GAME_AGENT_DATA_PREFIX } from "../runtime/game-agent";
import { shellQuote } from "../runtime/services";
import { mailcowParts, mailcowTake } from "./mailcow-snapshots";
import { canaryOnServer, opscrew, planFilePath, printfFormat, said, serverLogNote } from "./shared";

/** The snapshots' folder in the app's folder (019 plan.md 12.3, 024 plan.md 1.). */
export const SNAPSHOTS_DIR = ".snapshots";

/**
 * On a storage server, verifies the storage volume is mounted (when required) and carries this
 * server's `.opscrew-volume` marker before `snapshot_take` creates `<root>/.snapshots` or writes
 * anything under `<root>` (SC-7603).
 */
export function snapshotVolumeCheck(plan: DeployPlan, server: string): string[] {
  const storage = storageFolder(plan, server);
  if (storage === undefined) return [];
  const file = `${storage.root}/.opscrew-volume`;
  const marker = `opscrew-volume 1 ${plan.app.name} ${server}`;
  const read = `"$(head -c 256 ${file} 2> /dev/null | head -n 1)"`;
  const stopped = `The storage volume isn't mounted on ${server}; run \`npx ${opscrew(plan, "status")}\`. OpsCrew took no snapshot.`;
  return [
    `  if ${storage.mount ? `! mountpoint -q ${storage.root} || ` : ""}[ ${read} != ${shellQuote(marker)} ]; then`,
    `    echo ${shellQuote(stopped)} >&2`,
    "    return 1",
    "  fi",
  ];
}

/**
 * The snapshots' folder on `server`: `<root>/.snapshots` on a storage server (on the volume,
 * outside the chroot; 076 plan.md 12.), and {@link SNAPSHOTS_DIR} on every other server.
 */
export function storageSnapshotsDir(
  plan: Pick<DeployPlan, "servers">,
  server: string = APP_SERVER,
): string {
  const storage = storageFolder(plan, server);
  return storage === undefined ? SNAPSHOTS_DIR : `${storage.root}/${SNAPSHOTS_DIR}`;
}

/** Host path for a Docker bind mount of `dir` (`dir` itself when absolute, else `folder/dir`). */
function snapshotsMountDir(dir: string, folder: string): string {
  return dir.startsWith("/") ? dir : `${folder}/${dir}`;
}

/** The last run's copies' and restores' output, never printed (plan.md 12.3). */
export const SNAPSHOT_LOG = `${SNAPSHOTS_DIR}/snapshot.log`;

/**
 * The file whose ISO time says that `.snapshots/<id>` was taken (written before `about.json`), in
 * `dir`, the server's snapshots' folder ({@link storageSnapshotsDir}).
 */
export function snapshotTakenPath(id: string, dir: string = SNAPSHOTS_DIR): string {
  return `${dir}/${id}/taken`;
}

/**
 * The file that describes the complete snapshot `.snapshots/<id>`, written last (024 plan.md 1.), in
 * `dir`, the server's snapshots' folder ({@link storageSnapshotsDir}).
 */
export function snapshotAboutPath(id: string, dir: string = SNAPSHOTS_DIR): string {
  return `${dir}/${id}/about.json`;
}

/**
 * The file that says that the snapshot `<id>` in `dir` on an extra server isn't from when its version
 * last stopped running (#778): the disk was too full for a newer copy, or a rollback left that version
 * without one there. A newer copy replaces the folder, this file included. The snapshot can still be
 * restored by hand, and a rollback never takes it for a part of the last release's. With no room even
 * for this file, it is the renamed `about.json`: the data stays, but no command lists it any more.
 */
export function snapshotOlderPath(id: string, dir: string): string {
  return `${dir}/${id}/older`;
}

/**
 * The generation of each service's values on the server, in the app's folder (025 plan.md 12.):
 * one `<service> <generation>` line per service rotated there, the generation the rotation record
 * (`opscrew/credentials.yaml`) gives it; a service it does not name has its first values,
 * generation 1. Numbers only, never a value. `rotate.sh` writes it as each service's data takes
 * its new value (and the old again on an undo), and a rotation on this computer the same. The
 * `about.json` of a volume copy of a stop-only kind, the only copy that holds the service's logins,
 * records the generation it was taken under, so a restore of an older one knows the values its
 * data logs in with; a whole server's own file gives its services' (T2520).
 */
export const SNAPSHOT_GENERATIONS = `${SNAPSHOTS_DIR}/generations`;

/** The one-time approval of a rollback that changes the data (plan.md 12.3), in the app's folder. */
export const ROLLBACK_APPROVAL_FILE = ".rollback-database";

/**
 * The line of {@link ROLLBACK_APPROVAL_FILE}, without its newline (plan.md 12.3): with `kept`, the
 * app's queues ({@link queueServices}) a snapshot's restore keeps as they are, comma-joined.
 */
export function rollbackApprovalLine(
  hex: string,
  choice: "snapshot" | "migrations",
  expiresAt: number,
  kept: readonly string[] = [],
): string {
  const line = `${hex} ${choice} ${expiresAt}`;
  return kept.length === 0 ? line : `${line} ${kept.join(",")}`;
}

/**
 * The script in the app's folder on each server that holds data, which takes, restores, lists and
 * deletes its snapshots (024 plan.md 3.); the deploy uploads it.
 */
export const SNAPSHOT_SCRIPT = "snapshot.sh";

/**
 * The line that reads {@link SNAPSHOT_SCRIPT}'s functions into the start or rollback script, in
 * the app's folder, without running any of its commands.
 */
export const SNAPSHOT_FUNCTIONS = `OPSCREW_SNAPSHOT_FUNCTIONS=1 . ./${SNAPSHOT_SCRIPT}`;

/** Snapshot part name and file holding the gzipped LUKS2 header backup (feature 081, T8111). */
export const CRYPT_HEADER_PART = "crypt-header";
export const CRYPT_HEADER_FILE = "crypt-header.bin.gz";

/**
 * One part of a snapshot: a service that keeps data, the app's SQLite/kept/named volumes,
 * self-hosted Gitea, the game's shared data folder, the game-server agent's world backups,
 * an encrypted environment's LUKS2 header backup, or one of a mail server's (`mailcowParts`).
 */
export interface SnapshotPart {
  /**
   * The service's name; `sqlite`/`files`/`vol_<name>` for app volumes, `gitea`/`gitea-db` for
   * self-hosted Gitea, `game-data` for the game's shared data folder, `game-backups` for the
   * game-server agent's world backups, `crypt-header` for the LUKS2 header backup.
   */
  name: string;
  kind:
    | SelfHostedServiceKind
    | "sqlite"
    | "files"
    | "volume"
    | "gitea"
    | "gitea-db"
    | "game-data"
    | "game-backups"
    | "crypt-header"
    | "storage-files"
    | "mailcow";
  /** Its file in the snapshot's folder (024 plan.md 1.). */
  file: string;
  /** Copied while it runs; otherwise stopped alone for its copy. */
  online: boolean;
  /**
   * A folder with `snapshot: "stopped"` (#617), which is not `online`: instead of one service, every
   * container that mounts it stops for the copy, the app's included, in every kind of snapshot.
   */
  stopsApp?: true;
  /** Compose volume key (`vol_<name_underscored>`) when `kind === "volume"` (feature 069). */
  volumeKey?: string;
  /**
   * Its folder in the app's folder when `kind === "game-data"`: `game-data/<dataDir>`, which the
   * game writes as whatever user its image runs as; when `kind === "game-backups"`:
   * `game-backups/<backupLimits.dir>`, owned by the deploy user, whom the agent writes as (ADR 0043).
   */
  folder?: string;
  /** Valkey's, Redis's and Dragonfly's mode (`options.mode`). */
  mode?: "cache" | "queue";
  /**
   * PostgreSQL's `logins: separate` (047): its restore keeps the two logins' owners and grants,
   * and a drill's count needs them in place.
   */
  logins?: true;
  /**
   * PostgreSQL's configured extensions (045, `options.extensions`; none when it has none): every
   * restore of the part checks the image offers them before it drops the database and installs
   * them into the new one, so a dump without them never removes them (T4508).
   */
  extensions?: PostgresExtension[];
  /**
   * The image the service runs, as its Compose service pins it, which `about.json` records with
   * its copy; none for the app's volumes.
   */
  image?: string;
}

/** True for a kind a snapshot copies while it runs ({@link ONLINE_SNAPSHOT_KINDS}). */
function onlineKind(kind: SelfHostedServiceKind): boolean {
  return ONLINE_SNAPSHOT_KINDS.some((online) => online === kind);
}

/** True for one of the four databases a snapshot dumps ({@link DATABASE_KINDS}). */
function databaseKind(kind: string): kind is (typeof DATABASE_KINDS)[number] {
  return DATABASE_KINDS.some((database) => database === kind);
}

/** True for Valkey, Redis or Dragonfly ({@link REDIS_PROTOCOL_KINDS}). */
function redisProtocolKind(kind: string): kind is (typeof REDIS_PROTOCOL_KINDS)[number] {
  return REDIS_PROTOCOL_KINDS.some((redis) => redis === kind);
}

/** How a folder's part is copied: while the app runs, or once what mounts it has stopped. */
function copied(how: StorageVolumeSnapshot): Pick<SnapshotPart, "online" | "stopsApp"> {
  return how === "stopped" ? { online: false, stopsApp: true } : { online: true };
}

/**
 * The parts of a snapshot on `server` (the app's by default, or an extra server's name), in the
 * plan's order: each enabled service placed there, then on the app's server the app's SQLite
 * volume and its kept folder's volume, and last, with the game-server agent, the game's shared
 * data folder (its world) and the agent's world backups when it keeps them
 * (`gameServer.agent.backupLimits`, ADR 0043). The four databases' dumps are `<service>.dump`,
 * Valkey's, Redis's and Dragonfly's copies `<service>.rdb`, the SQLite volume `sqlite.tar` (D6),
 * the kept folder `files.tar`, the game's data `game-data.tar`, the world backups' folder
 * `game-backups.tar` and every other kind's volumes `<service>.tar` (024 plan.md 1., the store's
 * contract). The kept folder, the game's data and the world backups are copied while the app
 * runs, as their files are. A folder with `snapshot: "none"` (`storage.files`, `storage.volumes[]`)
 * is no part; those with `"stopped"` ({@link SnapshotPart.stopsApp}) are copied last, in one stop of
 * the containers that mount them. On the user's own Docker Swarm SQLite's folder and the kept one stop
 * the app by default ({@link storageFilesSnapshotOf}).
 */
export function snapshotParts(plan: DeployPlan, server: string = APP_SERVER): SnapshotPart[] {
  // A mail server runs nothing else (feature 103).
  if (plan.mailServer !== undefined) return server === APP_SERVER ? mailcowParts() : [];
  const services = servicesOn(plan, server).map((service): SnapshotPart => {
    const extension = databaseKind(service.kind)
      ? "dump"
      : onlineKind(service.kind)
        ? "rdb"
        : "tar";
    return {
      name: service.name,
      kind: service.kind,
      file: `${service.name}.${extension}`,
      online: onlineKind(service.kind),
      ...("mode" in service.options ? { mode: service.options.mode } : {}),
      ...(postgresLogins(service) ? { logins: true as const } : {}),
      ...(service.kind === "postgres" && postgresExtensions(service).length > 0
        ? { extensions: [...postgresExtensions(service)] }
        : {}),
      image: serviceImageRef(service),
    };
  });
  if (server !== APP_SERVER) {
    const storageServer = plan.servers?.find((s) => s.name === server);
    const storage = storageFolder(plan, server);
    if (storageServer?.storage?.kind === "sftp-links" && storage !== undefined) {
      return [
        ...services,
        {
          name: server,
          kind: "storage-files",
          file: "storage-files.tar",
          online: true,
          folder: `${storage.root}/${plan.app.name}/files`,
        },
      ];
    }
    return services;
  }
  const { sqlite, files } = plan.storage ?? {};
  const gitea = giteaOf(plan);
  const giteaParts: SnapshotPart[] =
    gitea === undefined
      ? []
      : [
          {
            name: "gitea",
            kind: "gitea",
            file: "gitea.tar",
            online: false,
            image: IMAGES.gitea.ref,
          },
          ...(gitea.database === "postgres"
            ? [
                {
                  name: "gitea-db",
                  kind: "gitea-db" as const,
                  file: "gitea-db.dump",
                  online: false,
                  image: IMAGES.postgres.ref,
                },
              ]
            : []),
        ];
  const extraVolumes = storageVolumesOf(plan).flatMap((volume): SnapshotPart[] => {
    const how = storageVolumeSnapshotOf(volume);
    if (how === "none") return [];
    const key = storageVolumeKey(volume.name);
    return [
      {
        name: key,
        kind: "volume",
        file: `volumes/${volume.name}.tar.gz`,
        volumeKey: key,
        ...copied(how),
      },
    ];
  });
  // The native game and its backups belong to the isolated game user on the host.
  const game = linuxGsmOf(plan) === undefined ? gameServerAgentOf(plan) : undefined;
  const worldBackups = game?.backupLimits;
  return [
    ...services,
    ...(sqlite === undefined
      ? []
      : [
          {
            name: "sqlite",
            kind: "sqlite",
            file: "sqlite.tar",
            ...copied(appFolderSnapshotOf(plan)),
          } as const,
        ]),
    ...(files === undefined || storageFilesSnapshotOf(plan) === "none"
      ? []
      : [
          {
            name: "files",
            kind: "files",
            file: "files.tar",
            ...copied(storageFilesSnapshotOf(plan)),
          } as const,
        ]),
    ...extraVolumes,
    ...giteaParts,
    ...(game === undefined
      ? []
      : [
          {
            name: GAME_AGENT_DATA_PREFIX,
            kind: "game-data",
            file: `${GAME_AGENT_DATA_PREFIX}.tar`,
            online: true,
            folder: `${GAME_AGENT_DATA_PREFIX}/${game.dataDir}`,
          } as const,
        ]),
    ...(worldBackups === undefined
      ? []
      : [
          {
            name: GAME_AGENT_BACKUP_PREFIX,
            kind: "game-backups",
            file: `${GAME_AGENT_BACKUP_PREFIX}.tar`,
            online: true,
            folder: `${GAME_AGENT_BACKUP_PREFIX}/${worldBackups.dir}`,
          } as const,
        ]),
    ...(plan.dataEncryption === undefined
      ? []
      : [
          {
            name: CRYPT_HEADER_PART,
            kind: "crypt-header",
            file: CRYPT_HEADER_FILE,
            online: true,
          } as const,
        ]),
  ];
}

/**
 * True when each release snapshots the data on `server` (the app's by default, or an extra
 * server's name): snapshots on ({@link snapshotsOn}) and a part there ({@link snapshotParts}).
 */
export function releaseSnapshotOn(plan: DeployPlan, server: string = APP_SERVER): boolean {
  return snapshotsOn(plan) && snapshotParts(plan, server).length > 0;
}

/**
 * The extra servers, in plan order, whose data each release snapshots ({@link releaseSnapshotOn}):
 * the deploy takes their part of the snapshot from the runner, a rollback restores it there, and
 * the deploy keeps their {@link RUNNING_FILE} (plan.md D7).
 */
export function releaseSnapshotServers(plan: DeployPlan): string[] {
  return (plan.servers ?? [])
    .map((server) => server.name)
    .filter((name) => releaseSnapshotOn(plan, name));
}

/** The parts on `server` that a rollback's down migrations change: its databases and SQLite. */
export function migratedParts(plan: DeployPlan, server: string): SnapshotPart[] {
  return snapshotParts(plan, server).filter(
    (part) => part.kind === "sqlite" || databaseKind(part.kind),
  );
}

/** The message brokers among the service kinds. */
const BROKER_KINDS = ["rabbitmq", "nats", "kafka", "redpanda"] as const;

/**
 * The app's queues (ADR 0028, 2026-11-12), in the plan's order: its enabled RabbitMQ, NATS, Kafka
 * and Redpanda services, and each enabled Valkey, Redis or Dragonfly in `queue` mode, the mode
 * design gives one the app keeps its background jobs in.
 */
export function queueServices(plan: Pick<DeployPlan, "services">): string[] {
  return plan.services
    .filter(
      (service) =>
        service.enabled &&
        (BROKER_KINDS.some((kind) => kind === service.kind) ||
          ("mode" in service.options && service.options.mode === "queue")),
    )
    .map((service) => service.name);
}

/**
 * True when any of the app's servers holds data ({@link snapshotParts}): then the app's server has
 * {@link SNAPSHOT_SCRIPT}, and a restore can hold the app.
 */
export function holdsData(plan: DeployPlan): boolean {
  const servers = [APP_SERVER, ...(plan.servers ?? []).map((server) => server.name)];
  return servers.some((server) => snapshotParts(plan, server).length > 0);
}

/**
 * The extra servers, in plan order, whose data a rollback changes, each after its own one-time
 * approval, saving it first under the running version (plan.md D7, D13): for `snapshot`, those
 * that hold part of the release snapshot ({@link releaseSnapshotServers}); for `migrations`, with
 * `app.migrations`, those that hold a database the down migrations change; with neither, those of
 * either choice.
 */
export function rollbackServers(plan: DeployPlan, choice?: "snapshot" | "migrations"): string[] {
  const snapshot = releaseSnapshotServers(plan);
  const migrations =
    plan.app.migrations === undefined
      ? []
      : (plan.servers ?? [])
          .map((server) => server.name)
          .filter((name) => migratedParts(plan, name).length > 0);
  if (choice === "snapshot") return snapshot;
  if (choice === "migrations") return migrations;
  return (plan.servers ?? [])
    .map((server) => server.name)
    .filter((name) => snapshot.includes(name) || migrations.includes(name));
}

/**
 * The extra servers, in plan order, whose {@link RUNNING_FILE} the deploy keeps, so their
 * snapshots record the version that runs: those with a part ({@link snapshotParts}), when
 * snapshots are on before each release or on a schedule (plan.md D13).
 */
export function runningServers(plan: DeployPlan): string[] {
  if (!snapshotsOn(plan) && snapshotScheduleOf(plan) === undefined) return [];
  return (plan.servers ?? [])
    .map((server) => server.name)
    .filter((name) => snapshotParts(plan, name).length > 0);
}

/**
 * The file in the app's folder on an extra server that names the image running on the app's
 * server (`ghcr.io/…@sha256:<hex>`), which the deploy writes there once the app answers (T2417):
 * extra servers have no `.env`.
 */
export const RUNNING_FILE = ".running";

/**
 * `snapshot_running`, which prints the 64-hex digest of the version that runs, in the app's
 * folder: the one `.env` names, or on an extra server {@link RUNNING_FILE}'s; nothing when neither
 * names one by digest. The start script and the snapshot script read it alone.
 */
export function snapshotRunning(): string[] {
  return shellFunction("snapshot_running", [
    "  if [ -f .env ]; then",
    "    sed -n 's/^APP_IMAGE=.*@sha256:\\([0-9a-f]\\{64\\}\\)$/\\1/p' .env",
    `  elif [ -f ${RUNNING_FILE} ]; then`,
    `    sed -n 's/^[^=]*@sha256:\\([0-9a-f]\\{64\\}\\)$/\\1/p' ${RUNNING_FILE}`,
    "  fi",
  ]);
}

/**
 * `snapshot_version`, which prints the 64 hex digits of the version a snapshot records: the one
 * {@link snapshotRunning} prints, else, for a local build on this computer (`.env`'s `APP_IMAGE`
 * without a digest), its image's ID (`docker image inspect`); nothing without either. Only
 * `snapshot.sh` records it: the start script's own version stays {@link snapshotRunning}'s, so a
 * local build's deploy takes no release snapshot.
 */
function snapshotVersionFunction(): string[] {
  return shellFunction("snapshot_version", [
    '  _version="$(snapshot_running)"',
    '  if [ -z "$_version" ] && [ -f .env ]; then',
    "    _version_image=\"$(sed -n 's/^APP_IMAGE=//p' .env)\"",
    '    case "$_version_image" in',
    '      "" | *@sha256:*) ;;',
    "      *) _version=\"$(docker image inspect --format '{{.Id}}' \"$_version_image\" 2> /dev/null | sed -n 's/^sha256:\\([0-9a-f]\\{64\\}\\)$/\\1/p')\" ;;",
    "    esac",
    "  fi",
    '  echo "$_version"',
  ]);
}

/** Where a one-off container of a service mounts the snapshot's folder. */
const MOUNT = "/snapshot";

/** How one database is dumped and restored, inside a one-off container of its service. */
interface DatabaseCommands {
  /** Sets the login from the service's own environment, inside the container. */
  login: string;
  /** Writes the dump of the running service `host` to `file`. */
  dump: (host: string, file: string) => string;
  /** Replaces the database of `host` with exactly what `file` holds. */
  restore: (host: string, file: string) => string;
}

/** For a row larger than MySQL's and MariaDB's tools and servers take by default. */
export const LARGE_ROWS = "--max-allowed-packet=1G";
/** Prints the statement that gives a database the character set and collation `name` has. */
const characterSet = (name: string) =>
  `SELECT CONCAT('ALTER DATABASE CHARACTER SET ', DEFAULT_CHARACTER_SET_NAME, ' COLLATE ', DEFAULT_COLLATION_NAME, ';') FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '${name}'`;

/**
 * MySQL's and MariaDB's commands: root, whose password reaches the client in `MYSQL_PWD`. A dump
 * begins with the database's own character set, which the tools leave out; a dump of an earlier
 * OpsCrew has none, and its database gets the server's. A row's bytes can be twice as long in the
 * dump, so the server takes longer statements than usual until the load ends. One that such a row was
 * too much for starts again by itself: the data from before the restore is put back once it answers.
 */
function mysqlCommands(
  client: string,
  dump: string,
  rootPassword: string,
  name = "app",
): DatabaseCommands {
  return {
    login: `export MYSQL_PWD="$${rootPassword}"`,
    dump: (host, file) => {
      const stream = `{ ${client} -h ${host} -u root -N -B -e "${characterSet(name)}" && ${dump} -h ${host} -u root ${LARGE_ROWS} --single-transaction --routines --events --triggers --no-tablespaces ${name}; }`;
      return file === "-" ? stream : `${stream} > ${file}`;
    },
    restore: (host, file) => {
      const run = `${client} -h ${host} -u root`;
      const answers = `{ tries=0; until ${run} -e "SELECT 1" > /dev/null 2>&1; do tries=$((tries + 1)); [ "$tries" -lt 60 ] || break; sleep 1; done; }`;
      const load =
        file === "-" ? `${run} ${LARGE_ROWS} ${name}` : `${run} ${LARGE_ROWS} ${name} < ${file}`;
      return `${answers} && most="$(${run} -N -B -e "SELECT @@GLOBAL.max_allowed_packet")" && ${run} -e "SET GLOBAL max_allowed_packet = 1073741824; DROP DATABASE IF EXISTS ${name}; CREATE DATABASE ${name}" && { loaded=yes; ${load} || loaded=no; ${run} -e "SET GLOBAL max_allowed_packet = $most" && [ "$loaded" = yes ]; }`;
    },
  };
}

/** The file inside a MongoDB one-off container that holds the root password for its tools. */
const MONGO_CONFIG = "/tmp/opscrew-mongo.yaml";

/** The MongoDB tools' login: the root user `app` in `admin`, its password in {@link MONGO_CONFIG}. */
function mongoLogin(host: string): string {
  return `--host ${host} --username app --authenticationDatabase admin --config ${MONGO_CONFIG}`;
}

/** MySQL's or MariaDB's database `from` as the dump on stdout, and its load from stdin as `to`. */
export function mysqlCopy(
  kind: "mysql" | "mariadb",
  host: string,
  from: string,
  to: string,
): { dump: string; load: string } {
  const [client, dump, password] = MYSQL_TOOLS[kind];
  return {
    dump: mysqlCommands(client, dump, password, from).dump(host, "-"),
    load: mysqlCommands(client, dump, password, to).restore(host, "-"),
  };
}

/** MongoDB's database `from` as the archive on stdout, and its load from stdin as the new one `to`. */
export function mongoCopy(host: string, from: string, to: string): { dump: string; load: string } {
  return {
    dump: `mongodump ${mongoLogin(host)} --db ${from} --archive`,
    load: `mongorestore ${mongoLogin(host)} --nsInclude="${from}.*" --nsFrom="${from}.*" --nsTo="${to}.*" --archive`,
  };
}

/** The client, the dump's tool and the variable with root's password of each. */
const MYSQL_TOOLS = {
  mysql: ["mysql", "mysqldump", "MYSQL_ROOT_PASSWORD"],
  mariadb: ["mariadb", "mariadb-dump", "MARIADB_ROOT_PASSWORD"],
} as const;

/**
 * The databases a snapshot holds, by kind, and their commands (019 research R9), with the
 * catalog's database and user `app` (`catalog/entries.ts`). No password is ever in an argument:
 * each comes from the service's env file inside the container, in the client's variable or a file
 * there. Each restore is exact: the tables and collections created since go too.
 */
export const DATABASES: Record<(typeof DATABASE_KINDS)[number], DatabaseCommands> = {
  postgres: {
    login: 'export PGPASSWORD="$POSTGRES_PASSWORD"',
    dump: (host, file) =>
      file === "-"
        ? `pg_dump -h ${host} -U app -Fc app`
        : `pg_dump -h ${host} -U app -Fc -f ${file} app`,
    // `--clean` would drop only the objects in the dump: the database is made anew instead, from
    // `template0`, which nobody can change: PostgreSQL 14 lets every login create in `template1`.
    restore: (host, file) => {
      const load =
        file === "-"
          ? `pg_restore -h ${host} -U app -d app --no-owner --single-transaction`
          : `pg_restore -h ${host} -U app -d app --no-owner --single-transaction ${file}`;
      return `psql -X -q -h ${host} -U app -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS app WITH (FORCE)" -c "CREATE DATABASE app OWNER app TEMPLATE template0" && ${load}`;
    },
  },
  mysql: mysqlCommands(...MYSQL_TOOLS.mysql),
  mariadb: mysqlCommands(...MYSQL_TOOLS.mariadb),
  mongodb: {
    login: `printf "password: '%s'\\n" "$MONGO_INITDB_ROOT_PASSWORD" > ${MONGO_CONFIG}`,
    dump: (host, file) =>
      file === "-"
        ? `mongodump ${mongoLogin(host)} --db app --archive --gzip`
        : `mongodump ${mongoLogin(host)} --db app --archive=${file} --gzip`,
    // `mongorestore --drop` would keep the collections that aren't in the dump.
    restore: (host, file) => {
      const archive = file === "-" ? "--archive" : `--archive=${file}`;
      return `HOME=/tmp mongosh --quiet --nodb --eval 'const c = connect("mongodb://${host}:27017/admin"); c.auth("app", process.env.MONGO_INITDB_ROOT_PASSWORD); c.getSiblingDB("app").dropDatabase()' && mongorestore ${mongoLogin(host)} --nsInclude="app.*" ${archive} --gzip`;
    },
  },
};

/**
 * The dump of a database with its own logins (047): as the superuser whatever role the database
 * gives its sessions, which `--role` takes back. pg_dump lifts the time limits itself.
 */
function loginsDump(host: string, file: string): string {
  return file === "-"
    ? `pg_dump -h ${host} -U app --role=app -Fc app`
    : `pg_dump -h ${host} -U app --role=app -Fc -f ${file} app`;
}

/**
 * The exact restore of the database `part` into its running service `host` from `file`: its
 * kind's, and with PostgreSQL's `logins: separate` (047) the logins' load (`loginsLoad`), which
 * makes any missing login first and restores the app's objects as the owner, with the passwords of
 * the container's environment (the service's own, or a drill copy's). A PostgreSQL's configured
 * extensions ({@link SnapshotPart.extensions}) are checked on the image before anything is dropped
 * and installed into the new database, so a dump without them never removes them (T4508).
 */
export function databaseRestore(
  part: SnapshotPart & { kind: (typeof DATABASE_KINDS)[number] },
  host: string,
  file: string,
): string {
  const extensions = part.kind === "postgres" ? (part.extensions ?? []) : [];
  if (part.logins === true) {
    return loginsLoad({
      host,
      file: file === "-" ? "/dev/stdin" : file,
      setup: true,
      ...(extensions.length > 0 ? { extensions } : {}),
    });
  }
  const restore = DATABASES[part.kind].restore(host, file);
  if (extensions.length === 0) return restore;
  // Without separate logins the app logs in as the superuser itself: no event trigger is refused,
  // and the extensions go in after the dump, whose own choice of schema for one it holds stays.
  return `${extensionsAvailable(host, extensions, host)} && ${restore} && ${extensionsInstall(host, extensions, host)}`;
}

/**
 * A restore drill's read of the restored database `part` (029 research R17): sh inside its running
 * container, with its environment and its login from there (no password in an argument), that
 * prints one number once the server answers (`pg_isready` for PostgreSQL), and with PostgreSQL's
 * `logins: separate` once its logins check passes (047): the tables of the database `app`, or for
 * MongoDB its collections. Undefined for a part that is none of the four databases.
 */
export function databaseCount(part: SnapshotPart, host: string = part.name): string | undefined {
  const { kind } = part;
  if (!databaseKind(kind)) return undefined;
  const { login } = DATABASES[kind];
  const tables = "SELECT COUNT(*) FROM information_schema.tables";
  switch (kind) {
    case "postgres": {
      // The load gives the copy the database's own settings: not for this read's sessions. A limit
      // on a transaction's length is for the check's alone to lift; this one short read may keep it.
      const logins =
        part.logins === true
          ? `export PGOPTIONS='${POSTGRES_SESSION} -c statement_timeout=0 -c lock_timeout=0' && ${loginsCheck(host)} && `
          : "";
      return `${login} && pg_isready -q -h ${host} -U app -d app && ${logins}psql -X -q -At -h ${host} -U app -d app -c "${tables} WHERE table_schema NOT IN ('pg_catalog', 'information_schema')"`;
    }
    case "mysql":
    case "mariadb": {
      const [client, admin] =
        kind === "mysql" ? ["mysql", "mysqladmin"] : ["mariadb", "mariadb-admin"];
      return `${login} && ${admin} -h ${host} -u root ping > /dev/null && ${client} -h ${host} -u root -N -B -e "${tables} WHERE table_schema = 'app'"`;
    }
    case "mongodb":
      return `HOME=/tmp mongosh --quiet --nodb --eval 'const c = connect("mongodb://${host}:27017/admin"); c.auth("app", process.env.MONGO_INITDB_ROOT_PASSWORD); print(c.getSiblingDB("app").getCollectionNames().length)'`;
  }
}

/**
 * Valkey's, Redis's and Dragonfly's client in their own image, and the variable of the service's
 * env file that holds the default user's password (`catalog/entries.ts`).
 */
export const REDIS_CLIENTS: Record<
  (typeof REDIS_PROTOCOL_KINDS)[number],
  { cli: string; password: string }
> = {
  valkey: { cli: "valkey-cli", password: "VALKEY_PASSWORD" },
  redis: { cli: "redis-cli", password: "REDIS_PASSWORD" },
  dragonfly: { cli: "redis-cli", password: "DFLY_requirepass" },
};

/**
 * The name of the file Dragonfly's `SAVE RDB` writes in its data folder (`<name>.rdb`), never a
 * `dump*` it would load.
 */
export const DRAGONFLY_SAVE = "opscrew-snapshot";

/**
 * Has the running Dragonfly at `host` write {@link DRAGONFLY_SAVE}, over the one from before: it has
 * no SYNC for its client's `--rdb`. sh with the service's environment; redis-cli answers an error
 * with exit code 0, so the reply is read.
 */
export function dragonflySave(host: string): string {
  const { cli, password } = REDIS_CLIENTS.dragonfly;
  return `REDISCLI_AUTH="$${password}" ${cli} -h ${host} SAVE RDB ${DRAGONFLY_SAVE} | grep -qx OK`;
}

/**
 * The copy of the app's SQLite volume (plan.md D6, research R7 S1): a Python program for the pinned
 * Python image, run as root with the volume mounted read-write at `sys.argv[1]` while the app runs.
 * It takes the volume's owner, the app's user, so no `-wal` or `-shm` file it opens belongs to root,
 * and writes one tar of the volume to stdout:
 * - every SQLite database, found by its 16-byte header, copied through
 *   `sqlite3.connect(src).backup(dst)`, then `journal_mode=delete` on the copy, so it is one file;
 * - every other file and folder as it is, without the databases' `-wal`, `-shm` and `-journal`;
 * - numeric owners, which busybox's tar keeps when it restores the volume.
 * An empty volume exits 3 and writes nothing: the snapshot lists the part as skipped. Servers and
 * Portainer run this same program.
 */
export const SQLITE_COPY = [
  "import os, sqlite3, sys, tarfile, tempfile",
  "d = sys.argv[1]",
  "s = os.stat(d)",
  "os.setgroups([])",
  "os.setgid(s.st_gid)",
  "os.setuid(s.st_uid)",
  "if not os.listdir(d):",
  `    print("OpsCrew: the app's SQLite volume is empty, so the snapshot holds nothing of it.", file=sys.stderr)`,
  "    sys.exit(3)",
  "def numeric(info):",
  '    info.uname = info.gname = ""',
  "    return info",
  "def database(path):",
  "    if os.path.islink(path) or not os.path.isfile(path):",
  "        return False",
  '    with open(path, "rb") as f:',
  '        return f.read(16) == b"SQLite format 3\\x00"',
  // A failed copy leaves nothing behind in the container that runs it.
  "with tempfile.TemporaryDirectory() as tmp:",
  '    copy = os.path.join(tmp, "copy")',
  '    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|", format=tarfile.GNU_FORMAT) as tar:',
  "        for root, dirs, files in os.walk(d):",
  "            dirs.sort()",
  "            tar.add(root, os.path.relpath(root, d), recursive=False, filter=numeric)",
  "            for name in sorted(files):",
  "                path = os.path.join(root, name)",
  "                arcname = os.path.relpath(path, d)",
  '                if name.endswith(("-wal", "-shm", "-journal")):',
  "                    continue",
  "                if not database(path):",
  "                    tar.add(path, arcname, recursive=False, filter=numeric)",
  "                    continue",
  '                src = sqlite3.connect("file:" + path + "?mode=rw", uri=True)',
  "                dst = sqlite3.connect(copy)",
  "                src.backup(dst)",
  "                src.close()",
  '                dst.execute("pragma journal_mode=delete")',
  "                dst.close()",
  "                info = numeric(tar.gettarinfo(path, arcname))",
  "                info.size = os.path.getsize(copy)",
  '                with open(copy, "rb") as f:',
  "                    tar.addfile(info, f)",
  "                os.remove(copy)",
].join("\n");

/**
 * `python -c` with `program` as one line, `exec` of its text as a string literal: the deploy embeds
 * the script in its YAML one line at a time.
 */
function pythonOneLine(program: string): string {
  return `python -c ${shellQuote(`exec(${JSON.stringify(program)})`)}`;
}

/** `script` in a busybox one-off with `service`'s volumes (`ro` or `rw`), stdin and stdout passed. */
function box(mode: "ro" | "rw", service: string, script: string): string {
  return `snapshot_box ${mode} ${service} ${shellQuote(script)}`;
}

/** The lines of a part's copy (`part_take`) and exact restore (`part_restore`), `$2` its folder. */
interface PartCommands {
  take: string[];
  restore: string[];
}

/**
 * How a part's copy is put back exactly (024 plan.md 2., research R7), the same on servers and in
 * the user's Portainer, shaped like Portainer's copies: sh that runs inside containers, with no
 * password in an argument. In this order: the service stops cleanly (with `stop`), `put` runs, the
 * service starts again (with `stop`), then `load`, then `after`.
 */
export interface PartRestore {
  /** True when the service stops for `put` and starts again after it. */
  stop: boolean;
  /**
   * Busybox sh, as root, with the service's data volumes read-write at their folders (the app's
   * SQLite volume or kept folder's volume at `/data`), that puts the copy at `from` (`-`: on stdin)
   * back in place of the data there.
   */
  put?: (from: string) => string;
  /**
   * sh in a one-off of the service's own image with its environment, on its network, that loads
   * the copy at `file` into the running service: the four databases' exact restores (the tables and
   * collections made since go too), and Dragonfly's cache from the copy `put` placed.
   */
  load?: (file: string) => string;
  /** Busybox sh like `put`'s, once the service runs again: a cache's placed copy removed. */
  after?: string;
}

/** `cat` of `from`, or of stdin for `-`. */
function catOf(from: string): string {
  return from === "-" ? "cat" : `cat ${from}`;
}

/** Valkey's, Redis's and Dragonfly's client login, its password from the service's environment. */
function redisLogin(kind: keyof typeof REDIS_CLIENTS): string {
  return `export REDISCLI_AUTH="$${REDIS_CLIENTS[kind].password}"`;
}

/**
 * The copy of the running `part` into `file`, sh inside a one-off of its own image with the
 * service's environment, its login from there (no password in an argument): the four databases'
 * dumps (019 research R9), and Valkey's and Redis's `--rdb`. Undefined for the other parts, which
 * Dragonfly, SQLite and the stop-only kinds copy their own way. Servers and Portainer both run it.
 */
export function onlineCopy(
  part: SnapshotPart,
  file: string,
  host: string = part.name,
): string | undefined {
  const { kind } = part;
  if (databaseKind(kind)) {
    const commands = DATABASES[kind];
    const { dump } = part.logins === true ? { dump: loginsDump } : commands;
    return `${commands.login} && ${dump(host, file)}`;
  }
  if (kind === "valkey" || kind === "redis") {
    return `${redisLogin(kind)} && ${REDIS_CLIENTS[kind].cli} -h ${host} --rdb ${file}`;
  }
  return undefined;
}

/**
 * The exact restore of `part` ({@link PartRestore}): the four databases as 019 restores them;
 * Valkey and Redis as `dump.rdb` for a cache (removed once it is loaded), and as the base of a new
 * append-only folder for a queue; Dragonfly as its only `dump` file for a queue, and with
 * `DFLY LOAD` while it runs for a cache; the SQLite volume, the kept folder's and the game's data
 * folder (the app stopped) and every stop-only kind's folders emptied and untarred.
 * @throws Error for the game-server agent's world backups, which a server restores with its own
 * tools ({@link serverRestore}), and for a mail server's parts, which a host plan restores.
 */
export function partRestore(part: SnapshotPart): PartRestore {
  if (part.kind === "mailcow") {
    throw new Error(`The snapshot part ${part.name} is restored by a host plan, not on its own.`);
  }
  if (part.kind === "game-backups") {
    throw new Error(
      `The snapshot part ${part.name} (the game-server agent's world backups) is restored with the server's own tools, not in a container.`,
    );
  }
  if (
    part.kind === "sqlite" ||
    part.kind === "files" ||
    part.kind === "game-data" ||
    part.kind === "storage-files"
  ) {
    return {
      stop: false,
      put: (from) => `find /data -mindepth 1 -delete && tar -C /data -xpf ${from}`,
    };
  }
  if (part.kind === "volume") {
    return {
      stop: false,
      put: (from) => `find /data -mindepth 1 -delete && tar -C /data -xzpf ${from}`,
    };
  }
  if (part.kind === "gitea") {
    return {
      stop: true,
      put: (from) =>
        `find /var/lib/gitea /etc/gitea -mindepth 1 -delete && tar -C / -xpf ${from} var/lib/gitea etc/gitea`,
    };
  }
  if (part.kind === "gitea-db") {
    return {
      stop: true,
      load: (file) =>
        `umask 077 && export PGPASSWORD="$POSTGRES_PASSWORD" && psql -X -q -h gitea-db -U gitea -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS gitea WITH (FORCE)" -c "CREATE DATABASE gitea OWNER gitea" && pg_restore -h gitea-db -U gitea -d gitea --no-owner --single-transaction ${file}`,
    };
  }
  if (part.kind === "crypt-header") {
    return { stop: false };
  }
  const { name: service, kind } = part;
  if (databaseKind(kind)) {
    const { login } = DATABASES[kind];
    return {
      stop: false,
      load: (file) =>
        `umask 077 && ${login} && ${databaseRestore({ ...part, kind }, service, file)}`,
    };
  }
  const dirs = dataDirs(serviceSpec(kind)).map(([, dir]) => dir);
  if (redisProtocolKind(kind)) {
    const [data = "/data"] = dirs;
    const owner = `o="$(stat -c %u:%g ${data})"`;
    const queue = part.mode === "queue";
    if (kind !== "dragonfly") {
      const dir = `${data}/appendonlydir`;
      const base = "appendonly.aof.1.base.rdb";
      return queue
        ? {
            stop: true,
            put: (from) =>
              `${owner} && rm -rf ${dir} && mkdir ${dir} && ${catOf(from)} > ${dir}/${base} && printf 'file ${base} seq 1 type b\\n' > ${dir}/appendonly.aof.manifest && chown -R "$o" ${dir}`,
          }
        : {
            stop: true,
            put: (from) =>
              `${owner} && ${catOf(from)} > ${data}/dump.rdb && chown "$o" ${data}/dump.rdb`,
            // A cache saves nothing: its next start must not load this copy again.
            after: `rm -f ${data}/dump.rdb`,
          };
    }
    const saved = `${data}/${DRAGONFLY_SAVE}.rdb`;
    return queue
      ? {
          stop: true,
          put: (from) =>
            `${owner} && rm -f ${data}/dump* && ${catOf(from)} > ${data}/dump.rdb && chown "$o" ${data}/dump.rdb`,
        }
      : {
          stop: false,
          put: (from) => `${owner} && ${catOf(from)} > ${saved} && chown "$o" ${saved}`,
          load: () =>
            `umask 077 && ${redisLogin(kind)} && [ "$(${REDIS_CLIENTS[kind].cli} -h ${service} DFLY LOAD ${DRAGONFLY_SAVE}.rdb)" = OK ]`,
          after: `rm -f ${saved}`,
        };
  }
  const members = dirs.map((dir) => dir.replace(/^\//, "")).join(" ");
  return {
    stop: true,
    put: (from) => `find ${dirs.join(" ")} -mindepth 1 -delete && tar -C / -xpf ${from} ${members}`,
  };
}

/**
 * The Compose project a server's part restores put the data in, other than the app's own: a
 * restore drill's `<app>-drill`. Its names hold only letters, digits, `.`, `-`, `_` and `/`; its
 * file and log may start with a quoted shell variable instead (`"$_drill_dir"/compose.yaml`), which
 * the script sets to a folder of such a name.
 */
export interface RestoreProject {
  /** The project's name, which its volumes' names start with (`<name>_sqlite`). */
  name: string;
  /** Its Compose file, from the app's folder. */
  file: string;
  /** The file, from the app's folder, the restores' output is appended to. */
  log: string;
}

/** `docker compose` for `project`, or for the app's own project in its folder. */
function composeOf(project: RestoreProject | undefined): string {
  return project === undefined
    ? "docker compose"
    : `docker compose -p ${project.name} -f ${project.file}`;
}

/** Where the copies' and restores' output goes: `project`'s log, or {@link SNAPSHOT_LOG}. */
function logOf(project: RestoreProject | undefined): string {
  return project?.log ?? SNAPSHOT_LOG;
}

/**
 * A server's lines of `part`'s exact restore ({@link partRestore}) from `file`, `$2` its folder: a
 * stop-only kind through `snapshot_untar`, the others stopped and started as their restore says,
 * with `put` and `after` in busybox one-offs and `load` in a one-off of the service, the game's
 * data folder bind-mounted into a busybox one-off (root there, so the game's own owners come back),
 * and the game-server agent's world backups with the server's own `find` and `tar`; in
 * `project` when given ({@link RestoreProject}), else in the app's own.
 */
function serverRestore(
  part: SnapshotPart,
  file: string,
  project?: RestoreProject,
  logOverride?: string,
): string[] {
  const log = project !== undefined ? logOf(project) : (logOverride ?? logOf(project));
  if (part.kind === "crypt-header") {
    // A restore never applies the LUKS2 header backup (081 design 11).
    return [":"];
  }
  if (part.kind === "storage-files") {
    // A drill's copy mounts its own folder beside its Compose file, never the live storage files.
    const folder = partFolder(part);
    const dir =
      project === undefined ? folder : `"$PWD"/"$(dirname ${project.file})"/storage-files`;
    return [
      `_storage_files=${dir}`,
      `mkdir -p "$_storage_files" && docker run --rm -i --network none -v "$_storage_files":/data ${IMAGES.busybox.ref} sh -c ${shellQuote(partRestore(part).put?.("-") ?? "")} < ${file} >> ${log} 2>&1`,
    ];
  }
  if (part.kind === "game-data") {
    // A drill's copy mounts its own folder beside its Compose file, never the game's.
    const folder = partFolder(part);
    const dir =
      project === undefined ? `"$PWD"/${folder}` : `"$PWD"/"$(dirname ${project.file})"/${folder}`;
    return [
      `_game_data=${dir}`,
      `mkdir -p "$_game_data" && docker run --rm -i --network none -v "$_game_data":/data ${IMAGES.busybox.ref} sh -c ${shellQuote(partRestore(part).put?.("-") ?? "")} < ${file} >> ${log} 2>&1`,
    ];
  }
  if (part.kind === "game-backups") {
    // The deploy user's own folder in the app's folder, emptied and untarred in place; a drill
    // restores into its own folder beside its Compose file, never the game's.
    const folder = partFolder(part);
    const dir = project === undefined ? folder : `"$(dirname ${project.file})"/${folder}`;
    return [
      `_game_backups=${dir}`,
      `mkdir -p "$_game_backups" && find "$_game_backups" -mindepth 1 -delete && tar -C "$_game_backups" -xpf ${file} >> ${log} 2>&1`,
    ];
  }
  const restore = partRestore(part);
  const { name: service } = part;
  const put = restore.put?.("-");
  if (part.kind === "sqlite" || part.kind === "files") {
    return [
      // `snapshot_sqlite_volume` or `snapshot_files_volume` (appVolumeFunction).
      `snapshot_${part.kind}_volume || return 1`,
      `docker run --rm -i --network none -v "$_volume":/data ${IMAGES.busybox.ref} sh -c ${shellQuote(put ?? "")} < ${file} >> ${log} 2>&1`,
    ];
  }
  if (part.kind === "volume") {
    const key = part.volumeKey ?? part.name;
    return [
      `snapshot_app_volume ${key} || return 1`,
      `docker run --rm -i --network none -v "$_volume":/data ${IMAGES.busybox.ref} sh -c ${shellQuote(put ?? "")} < ${file} >> ${log} 2>&1`,
    ];
  }
  if (part.kind === "gitea") {
    const dataVol =
      project === undefined
        ? `${GITEA_PROJECT}_${GITEA_VOLUMES.data}`
        : `${project.name}_${GITEA_VOLUMES.data}`;
    const configVol =
      project === undefined
        ? `${GITEA_PROJECT}_${GITEA_VOLUMES.config}`
        : `${project.name}_${GITEA_VOLUMES.config}`;
    const restoreBusybox = `docker run --rm -i --network none -v ${dataVol}:/var/lib/gitea -v ${configVol}:/etc/gitea ${IMAGES.busybox.ref} sh -c ${shellQuote(put ?? "")} < ${file} >> ${log} 2>&1`;
    if (project !== undefined) {
      // ADR 0034 restore drill: restore into throwaway volumes; in SQLite mode boot a throwaway
      // --network none Gitea container and probe /api/healthz (Postgres mode boots both together in gitea-db).
      const drillContainer = `${project.name}-gitea-drill`;
      return [
        `${restoreBusybox} || return 1`,
        'if [ ! -f .snapshots/"$2"/gitea-db.dump ]; then',
        `  _drill_rc=1`,
        `  docker rm -f ${drillContainer} >/dev/null 2>&1 || true`,
        `  docker run -d --name ${drillContainer} --network none -v ${dataVol}:/var/lib/gitea -v ${configVol}:/etc/gitea -e GITEA__security__INSTALL_LOCK=true -e GITEA__database__DB_TYPE=sqlite3 -e GITEA__database__PATH=/var/lib/gitea/data/gitea.db ${IMAGES.gitea.ref} >> ${log} 2>&1 &&`,
        `  { _i=0; while [ "$_i" -lt 30 ]; do if docker exec ${drillContainer} wget -q -O /dev/null http://127.0.0.1:3000/api/healthz >> ${log} 2>&1; then _drill_rc=0; break; fi; _i=$((_i+1)); sleep 2; done; }`,
        `  docker rm -f ${drillContainer} >/dev/null 2>&1 || true`,
        `  [ "$_drill_rc" -eq 0 ] || return 1`,
        "fi",
      ];
    }
    return [
      `docker compose -p ${GITEA_PROJECT} stop -t 120 gitea >> ${log} 2>&1 || return 1`,
      `${restoreBusybox} || { docker compose -p ${GITEA_PROJECT} start gitea >> ${log} 2>&1; return 1; }`,
      `docker compose -p ${GITEA_PROJECT} start gitea >> ${log} 2>&1`,
    ];
  }
  if (part.kind === "gitea-db") {
    if (project !== undefined) {
      // ADR 0034 restore drill: boot a throwaway Postgres + pinned Gitea on an isolated --internal
      // network (no outside access), load gitea-db.dump, probe Gitea's /api/healthz, then remove all.
      const drillNet = `${project.name}-gitea-net`;
      const drillDb = `${project.name}-gitea-db-drill`;
      const drillApp = `${project.name}-gitea-drill`;
      const dataVol = `${project.name}_${GITEA_VOLUMES.data}`;
      const configVol = `${project.name}_${GITEA_VOLUMES.config}`;
      return [
        "_drill_rc=1",
        "_drill_pw=\"$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \\n')\"",
        `docker rm -f ${drillApp} ${drillDb} >/dev/null 2>&1 || true`,
        `docker network rm ${drillNet} >/dev/null 2>&1 || true`,
        `docker network create --internal ${drillNet} >> ${log} 2>&1 || return 1`,
        `docker run -d --name ${drillDb} --network ${drillNet} --network-alias gitea-db -e POSTGRES_DB=gitea -e POSTGRES_USER=gitea -e POSTGRES_PASSWORD="$_drill_pw" ${IMAGES.postgres.ref} >> ${log} 2>&1 &&`,
        `{ _i=0; while [ "$_i" -lt 30 ]; do if docker exec ${drillDb} pg_isready -U gitea -d gitea >/dev/null 2>&1; then break; fi; _i=$((_i+1)); sleep 1; done; } &&`,
        `docker exec -i ${drillDb} pg_restore -U gitea -d gitea --no-owner --single-transaction < ${file} >> ${log} 2>&1 &&`,
        `docker run -d --name ${drillApp} --network ${drillNet} -v ${dataVol}:/var/lib/gitea -v ${configVol}:/etc/gitea -e GITEA__security__INSTALL_LOCK=true -e GITEA__database__DB_TYPE=postgres -e GITEA__database__HOST=gitea-db:5432 -e GITEA__database__NAME=gitea -e GITEA__database__USER=gitea -e GITEA__database__PASSWD="$_drill_pw" ${IMAGES.gitea.ref} >> ${log} 2>&1 &&`,
        `{ _i=0; while [ "$_i" -lt 30 ]; do if docker exec ${drillApp} wget -q -O /dev/null http://127.0.0.1:3000/api/healthz >> ${log} 2>&1; then _drill_rc=0; break; fi; _i=$((_i+1)); sleep 2; done; }`,
        `docker rm -f ${drillApp} ${drillDb} >/dev/null 2>&1 || true`,
        `docker network rm ${drillNet} >/dev/null 2>&1 || true`,
        '[ "$_drill_rc" -eq 0 ] || return 1',
      ];
    }
    return [
      `docker compose -p ${GITEA_PROJECT} stop -t 120 gitea >> ${log} 2>&1 || return 1`,
      `docker compose -p ${GITEA_PROJECT} exec -T gitea-db sh -c 'export PGPASSWORD="$POSTGRES_PASSWORD" && psql -X -q -U gitea -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS gitea WITH (FORCE)" -c "CREATE DATABASE gitea OWNER gitea" && pg_restore -U gitea -d gitea --no-owner --single-transaction' < ${file} >> ${log} 2>&1 || { docker compose -p ${GITEA_PROJECT} start gitea >> ${log} 2>&1; return 1; }`,
      `docker compose -p ${GITEA_PROJECT} start gitea >> ${log} 2>&1`,
    ];
  }
  if (!part.online) return [`snapshot_untar ${service} "$2" ${shellQuote(put ?? "")}`];
  const more = (later: boolean) => (later ? " || return 1" : "");
  return [
    ...(restore.stop
      ? [`${composeOf(project)} stop -t 120 ${service} >> ${log} 2>&1 || return 1`]
      : []),
    ...(put === undefined ? [] : [`${box("rw", service, put)} < ${file} || return 1`]),
    ...(restore.stop
      ? [
          `snapshot_start ${service}${more(restore.load !== undefined || restore.after !== undefined)}`,
        ]
      : []),
    ...(restore.load === undefined
      ? []
      : [
          // What the logins' load left out of the database goes to stderr too, for the user.
          ...(part.logins === true && project === undefined
            ? [`_noted="$(wc -c 2> /dev/null < ${log} || echo 0)"`]
            : []),
          `snapshot_run "$2" ro ${service} ${shellQuote(restore.load(`${MOUNT}/${part.file}`))}${more(restore.after !== undefined || part.logins === true)}`,
          ...(part.logins === true && project === undefined
            ? [
                `tail -c +$((_noted + 1)) ${log} | grep -E ${shellQuote(LOGINS_LOAD_NOTE)} >&2 || true`,
              ]
            : []),
        ]),
    ...(restore.after === undefined ? [] : [`${box("rw", service, restore.after)} < /dev/null`]),
  ];
}

/**
 * Before a restore empties a folder that a companion writes to: whoever restores stopped the plan's
 * companions, but not one that runs under a name the plan no longer has, after a deploy that failed
 * (#621).
 */
function otherWriterRefusal(plan: DeployPlan, part: SnapshotPart): string[] {
  if (part.kind !== "volume") return [];
  const key = part.volumeKey ?? part.name;
  const written = companionsOf(plan).some((companion) =>
    companion.volumes?.some(
      (mount) => mount.readOnly !== true && storageVolumeKey(mount.volume) === key,
    ),
  );
  if (!written) return [];
  return [
    `snapshot_app_volume ${key} || return 1`,
    '_writers="$(docker ps -q --no-trunc --filter "volume=$_volume" < /dev/null)" || return 1',
    "for _writer in $_writers; do",
    `  case " $(docker inspect --format '{{range .Mounts}}{{if .RW}}{{.Name}} {{end}}{{end}}' "$_writer") " in *" $_volume "*) ;; *) continue ;; esac`,
    `  printf ${printfFormat("The container %s still runs and writes to the folder of %s, so OpsCrew did not restore it. Stop it on the server with docker stop, then restore again.")} "$(docker inspect --format '{{.Name}}' "$_writer" | tr -d /)" ${part.name} >&2`,
    "  return 1",
    "done",
  ];
}

/** The volume parts on `server` a companion writes to: only their restore looks for other writers. */
function companionParts(plan: DeployPlan, server: string): SnapshotPart[] {
  return snapshotParts(plan, server).filter((part) => otherWriterRefusal(plan, part).length > 0);
}

/**
 * Before a restore or a rollback stops anything: `snapshot_alone <part>...` fails, and says why, when
 * a container that is none of `compose.yaml`'s services still writes to a folder a companion writes
 * to. A deploy that failed when it gave a companion another name leaves it that way: the stop would
 * not reach that container, and Compose has none under the new name to start again (#621).
 */
function snapshotAlone(plan: DeployPlan, parts: readonly SnapshotPart[]): string[] {
  if (parts.length === 0) return [];
  return shellFunction("snapshot_alone", [
    `  _alone_services=" $(docker compose --profile '*' config --services < /dev/null | tr '\\n' ' ')"`,
    '  case "$_alone_services" in *" app "*) ;; *) return 1 ;; esac',
    '  for _alone_part in "$@"; do',
    '    case "$_alone_part" in',
    ...parts.map((part) => `      ${part.name}) _alone_key=${part.volumeKey ?? part.name} ;;`),
    "      *) continue ;;",
    "    esac",
    '    snapshot_app_volume "$_alone_key" || continue',
    '    _alone_ids="$(docker ps -q --no-trunc --filter "volume=$_volume" < /dev/null)" || return 1',
    "    for _alone_id in $_alone_ids; do",
    `      case " $(docker inspect --format '{{range .Mounts}}{{if .RW}}{{.Name}} {{end}}{{end}}' "$_alone_id")" in *" $_volume "*) ;; *) continue ;; esac`,
    `      _alone_service="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$_alone_id")"`,
    '      case "$_alone_services" in *" ${_alone_service:--} "*) continue ;; esac',
    `      printf ${printfFormat(`The container %s writes to the folder of %s, but it is no companion in ${planFilePath(plan)}, so OpsCrew changed nothing: the app goes on as it is. This happens after a deploy that failed when it changed a companion's name. Deploy a version that starts, or give the companion its old name again and deploy, then try again.`)} "$(docker inspect --format '{{.Name}}' "$_alone_id" | tr -d /)" "$_alone_part" >&2`,
    "      return 1",
    "    done",
    "  done",
  ]);
}

/**
 * The line that runs {@link snapshotAlone} for `parts` (shell words) and then `failed`; none for a
 * plan whose companions write to no folder on `server`.
 */
export function aloneLines(
  plan: DeployPlan,
  server: string,
  parts: string,
  failed: string,
): string[] {
  return companionParts(plan, server).length === 0
    ? []
    : [`if ! snapshot_alone ${parts}; then ${failed}; fi`];
}

/** The folder in the app's folder of a `game-data` or `game-backups` part; never empty. */
function partFolder(part: SnapshotPart): string {
  if (part.folder === undefined || part.folder.length === 0) {
    throw new Error(`The snapshot part ${part.name} names no folder.`);
  }
  return part.folder;
}

/** The kept folder's copy: one tar of the folder `dir`, to stdout. */
export function filesTar(dir: string): string {
  return `tar -C ${dir} -cf - .`;
}

/** A named `storage.volumes` copy: one gzip-compressed tar of `dir`, to stdout (feature 069). */
export function volumeTar(dir: string): string {
  return `tar -C ${dir} -czf - .`;
}

/**
 * How each part is copied into `.snapshots/$2` and restored from there (024 plan.md 2., research
 * R7): the four databases as 019 dumps them; Valkey and Redis with `--rdb` from a one-off of their
 * own image; Dragonfly with `SAVE RDB`, copied out read-only; the SQLite volume with
 * {@link SQLITE_COPY} (exit 3 when it is empty: the part is skipped); the kept folder's volume
 * read-only, as one tar ({@link filesTar}) from busybox; the game's data folder likewise, bind-mounted
 * read-only (exit 3 while it does not exist yet); the game-server agent's world backups as
 * one tar of their folder, the deploy user's own, with the server's `tar` (exit 3 while the folder
 * does not exist yet); every other kind stopped alone, its
 * volumes tarred. An app's volume that does not exist yet (the deploy that adds SQLite or the kept
 * folder snapshots before the app first starts with it) has nothing to copy: exit 3, skipped. That
 * is the script's own 3, or SQLite's copy's: any other tool's (`mysqldump` ends with 3 for an error
 * of its own) is a failed copy, or a restore would drop a database it has no copy of (#571). Each
 * is restored as {@link partRestore} says ({@link serverRestore}), which fails without its volume.
 */
function partCommands(
  part: SnapshotPart,
  project?: RestoreProject,
  dir: string = SNAPSHOTS_DIR,
  log: string = SNAPSHOT_LOG,
  garageBucket?: string,
  app?: string,
): PartCommands {
  const file = `${dir}/"$2"/${part.file}`;
  if (part.kind === "mailcow") {
    return { take: mailcowTake(part.name, file, log), restore: ["return 1"] };
  }
  const restore = serverRestore(part, file, project, log);
  if (part.kind === "crypt-header") {
    const tmp = `${dir}/"$2"/${CRYPT_HEADER_PART}.bin.tmp`;
    const targetApp = app ?? "";
    return {
      take: [
        `sudo -n ${HEADER_SCRIPT} ${targetApp} > ${tmp} 2>> ${log} && gzip -c ${tmp} > ${file} 2>> ${log} && rm -f ${tmp} || { rm -f ${tmp} ${file}; return 1; }`,
      ],
      restore,
    };
  }
  if (part.kind === "storage-files") {
    const folder = partFolder(part);
    const meta = `${dir}/"$2"/${part.name}.meta`;
    return {
      take: [
        `[ -d ${folder} ] || return 3`,
        `_sf_used="$(du -sk ${folder} | awk '{print $1}')"`,
        `_sf_free="$(df -Pk ${dir} | awk 'NR == 2 {print $4}')"`,
        `_sf_need=$(( _sf_used + 1048576 ))`,
        'if [ "$_sf_free" -lt "$_sf_need" ]; then',
        `  printf ${printfFormat(`${folder} needs %s KiB free (its size plus 1 GiB) on the storage volume, but only %s KiB is free, so OpsCrew took no snapshot.`)} "$_sf_need" "$_sf_free" >&2`,
        "  return 2",
        "fi",
        `docker run --rm --network none -v ${folder}:/data:ro ${IMAGES.busybox.ref} sh -c ${shellQuote(filesTar("/data"))} < /dev/null > ${file} 2>> ${log} || return 1`,
        `_sf_stats="$(docker run --rm -i --network none ${IMAGES.busybox.ref} sh -c 'tar -tvf - | awk "substr(\\$1,1,1)==\\"-\\"{c++; s+=\\$3} END {print c+0, s+0}"' < ${file} 2>> ${log})" || return 1`,
        `_sf_count="$(printf '%s' "$_sf_stats" | awk '{print $1}')"`,
        `_sf_bytes="$(printf '%s' "$_sf_stats" | awk '{print $2}')"`,
        `_sf_sha="$(sha256sum ${file} | awk '{print $1}')"`,
        `printf ',"files":%s,"bytes":%s,"sha256":"%s"' "$_sf_count" "$_sf_bytes" "$_sf_sha" > ${meta}`,
      ],
      restore,
    };
  }
  if (part.kind === "sqlite") {
    const volume = `--network none -v "$_volume":/data`;
    return {
      take: [
        "snapshot_sqlite_volume || return 3",
        `docker run --rm ${volume} ${IMAGES.python.ref} ${pythonOneLine(SQLITE_COPY)} /data < /dev/null > ${file} 2>> ${log}`,
      ],
      restore,
    };
  }
  if (part.kind === "files") {
    return {
      take: [
        "snapshot_files_volume || return 3",
        `docker run --rm --network none -v "$_volume":/data:ro ${IMAGES.busybox.ref} sh -c ${shellQuote(filesTar("/data"))} < /dev/null > ${file} 2>> ${SNAPSHOT_LOG} || return 1`,
      ],
      restore,
    };
  }
  if (part.kind === "game-data") {
    const folder = partFolder(part);
    return {
      take: [
        `[ -d ${folder} ] || return 3`,
        `docker run --rm --network none -v "$PWD"/${folder}:/data:ro ${IMAGES.busybox.ref} sh -c ${shellQuote(filesTar("/data"))} < /dev/null > ${file} 2>> ${SNAPSHOT_LOG} || return 1`,
      ],
      restore,
    };
  }
  if (part.kind === "game-backups") {
    const folder = partFolder(part);
    return {
      take: [
        `[ -d ${folder} ] || return 3`,
        `${filesTar(folder)} < /dev/null > ${file} 2>> ${SNAPSHOT_LOG} || return 1`,
      ],
      restore,
    };
  }
  if (part.kind === "volume") {
    const key = part.volumeKey ?? part.name;
    return {
      take: [
        `snapshot_app_volume ${key} || return 3`,
        'mkdir -p .snapshots/"$2"/volumes',
        `docker run --rm --network none -v "$_volume":/data:ro ${IMAGES.busybox.ref} sh -c ${shellQuote(volumeTar("/data"))} < /dev/null > ${file} 2>> ${SNAPSHOT_LOG} || return 1`,
      ],
      restore,
    };
  }
  if (part.kind === "gitea") {
    const dataVol = `${GITEA_PROJECT}_${GITEA_VOLUMES.data}`;
    const configVol = `${GITEA_PROJECT}_${GITEA_VOLUMES.config}`;
    return {
      take: [
        `docker volume inspect ${dataVol} >/dev/null 2>&1 || return 3`,
        ...giteaCopy(
          file,
          `docker run --rm --network none -v ${dataVol}:/var/lib/gitea:ro -v ${configVol}:/etc/gitea:ro ${IMAGES.busybox.ref} tar -C / -cf - var/lib/gitea etc/gitea`,
        ),
      ],
      restore,
    };
  }
  if (part.kind === "gitea-db") {
    return {
      take: [
        `[ -n "$(docker compose -p ${GITEA_PROJECT} ps -q gitea-db 2>/dev/null)" ] || return 3`,
        ...giteaCopy(
          file,
          `docker compose -p ${GITEA_PROJECT} exec -T gitea-db sh -c 'export PGPASSWORD="$POSTGRES_PASSWORD" && pg_dump -U gitea -Fc gitea'`,
        ),
      ],
      restore,
    };
  }
  const { name: service, kind } = part;
  const run = (command: string) =>
    `snapshot_run "$2" rw ${service} ${shellQuote(`umask 077 && ${command}`)}`;
  const copy = onlineCopy(part, `${MOUNT}/${part.file}`);
  if (copy !== undefined) return { take: [`${run(copy)} || return 1`], restore };
  const dirs = dataDirs(serviceSpec(kind)).map(([, dir]) => dir);
  if (kind === "dragonfly") {
    const { cli } = REDIS_CLIENTS[kind];
    const saved = `${dirs[0] ?? "/data"}/${DRAGONFLY_SAVE}.rdb`;
    return {
      take: [
        `${run(`${redisLogin(kind)} && [ "$(${cli} -h ${service} SAVE RDB ${DRAGONFLY_SAVE})" = OK ]`)} || return 1`,
        `${box("ro", service, `cat ${saved}`)} < /dev/null > ${file} || return 1`,
        `${box("rw", service, `rm -f ${saved}`)} < /dev/null`,
      ],
      restore,
    };
  }
  const tarDirs = dirs.map((dir) => dir.replace(/^\//, "")).join(" ");
  if (kind === "garage" && garageBucket !== undefined) {
    const meta = `${dir}/"$2"/${service}.meta`;
    return {
      take: [
        `_g_info="$(docker compose exec -T ${service} /garage bucket info ${shellQuote(garageBucket)} < /dev/null 2>> ${log} || :)"`,
        `_g_objs="$(printf '%s\\n' "$_g_info" | awk -F': *' '$1 == "Objects" { print $2; exit }')"`,
        `_g_size="$(printf '%s\\n' "$_g_info" | awk -F': *' '$1 == "Size" { print $2; exit }')"`,
        `case "$_g_objs" in "" | *[!0-9]*) ;; *) if [ -n "$_g_size" ]; then printf ',"objects":%s,"objectSize":"%s"' "$_g_objs" "$_g_size" > ${meta}; fi ;; esac`,
        `snapshot_tar ${service} "$2" ${shellQuote(tarDirs)}`,
      ],
      restore,
    };
  }
  return { take: [`snapshot_tar ${service} "$2" ${shellQuote(tarDirs)}`], restore };
}

/**
 * What a part's copy ends with when the service it stopped did not start again, which it says: the
 * snapshot then always fails, never as "too full", so a release never goes on without that service
 * (#786). Like {@link TOO_LARGE} a code of the script's own, which no tool of a copy ends with.
 */
const STAYS_DOWN = 90;

/** What it ends with when the copy left the disk too full; the service runs again. */
const TOO_LARGE = 91;

/**
 * The lines of a copy to `file` while the service `name` is stopped, each a shell word or command:
 * `stop` stops it, `copy` writes its data to stdout, `start` starts it again, and `ran` says whether
 * it ran before. A copy that failed or left the disk too full goes before the service starts, which
 * needs the room itself. A cancelled run (its SSH session's HUP) or a kill between the stop and the
 * start still starts it: `part_take` runs in a subshell, so the traps end with it. No signal ends that
 * start, twice as one still ends a docker command under way (#621).
 */
function copyWhileStopped(o: {
  name: string;
  file: string;
  ran: string;
  stop: string;
  copy: string;
  start: string;
}): string[] {
  return [
    `_halted=${o.name}; _half=${o.file}; _copied=0`,
    o.ran,
    'if [ -n "$_ran" ]; then',
    `  trap 'trap "" HUP INT TERM; rm -f "$_half"; ${o.start} || ${o.start} || { snapshot_down; exit ${STAYS_DOWN}; }' EXIT`,
    "  trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM",
    "fi",
    `if ! ${o.stop} || ! ${o.copy} > "$_half"; then _copied=1; fi`,
    // Read while the copy is there: its own half may be what fills the disk.
    `snapshot_room || _copied=${TOO_LARGE}`,
    'if [ "$_copied" -ne 0 ]; then rm -f "$_half"; fi',
    `if [ -n "$_ran" ] && ! ${o.start}; then`,
    "  trap - EXIT HUP INT TERM",
    "  snapshot_down",
    `  return ${STAYS_DOWN}`,
    "fi",
    "trap - EXIT HUP INT TERM",
    'return "$_copied"',
  ];
}

/** The copy of one of Gitea's parts to `file` by `copy`, with Gitea stopped ({@link copyWhileStopped}). */
function giteaCopy(file: string, copy: string): string[] {
  const gitea = (command: string) =>
    `docker compose -p ${GITEA_PROJECT} ${command} gitea >> ${SNAPSHOT_LOG} 2>&1`;
  return copyWhileStopped({
    name: "gitea",
    file,
    ran: "_ran=1",
    stop: gitea("stop -t 120"),
    copy: `${copy} < /dev/null 2>> ${SNAPSHOT_LOG}`,
    start: gitea("start"),
  });
}

/**
 * The containers a copy stopped ({@link stoppedFunctions}), one `<id> <service> <restart policy>`
 * line each, until they run again.
 */
export const STOPPED_CONTAINERS = `${SNAPSHOTS_DIR}/stopped-containers`;

/** How long a companion may take to get healthy again after a copy, before the app starts anyway. */
const STARTS_AGAIN_SECONDS = 120;

/** The names of the plan's folders whose copy stops the app, as parts, in the plan's order. */
export function stoppedVolumeParts(plan: DeployPlan, server: string = APP_SERVER): string[] {
  return snapshotParts(plan, server)
    .filter((part) => part.stopsApp === true)
    .map((part) => part.name);
}

/**
 * The functions that copy the folders with `snapshot: "stopped"` (#617), for a plan with one:
 * - `snapshot_stopped <folder> <part>...`, in a subshell: every running container of the app's
 *   project that mounts one of them stops (the app's first, then the companions, each after those
 *   that need it; 120 seconds each, and one that can write there and that Docker had to kill fails
 *   the copy), each part is copied, and they start again: the companions in their order, each
 *   healthy, then the rest. Also when a copy fails or a signal ends it, once the unfinished copy is
 *   off the disk; when one doesn't start, that is named and the copy failed, whatever the disk (#786).
 *   Meanwhile their restart policy is `always`, so Docker starts them after a reboot
 *   too, and {@link STOPPED_CONTAINERS} lists them. It stops nothing when Docker doesn't say what
 *   uses the folders, or when their files may not fit on the disk beside the space that
 *   `snapshot_room` keeps free. Returns 0, 1 (a copy failed) or 2 (the disk is too full);
 * - `snapshot_stopped_start [left]`: starts what {@link STOPPED_CONTAINERS} lists and gives each its
 *   policy back; nothing without it. Each `take` runs it first with `left`, for a copy that was
 *   killed: only then an app that somebody stopped since, or a restore holds, stays stopped, and of
 *   one closed for maintenance only the companions start (`opscrew maintenance off` starts the
 *   rest). While an encrypted app's data is locked it starts nothing and keeps the list.
 */
function stoppedFunctions(plan: DeployPlan, folder: string): string[] {
  const companions = companionsInOrder(plan).map((companion) => companion.name);
  const list = STOPPED_CONTAINERS;
  const log = SNAPSHOT_LOG;
  const encrypted = plan.dataEncryption !== undefined;
  const state = `docker inspect --format '{{.State.Status}}:{{if .State.Health}}{{.State.Health.Status}}{{end}}'`;
  return [
    ...shellFunction("snapshot_stopped_one", [
      // $1: the container, $2: its service, $3: its restart policy.
      '  docker inspect "$1" > /dev/null 2>&1 || return 0',
      // Twice, as a signal the script ignores still ends a docker command that is under way (#621).
      `  if [ -z "$_keep_stopped" ] && ! { docker start "$1" || docker start "$1"; } >> ${log} 2>&1; then`,
      `    printf ${printfFormat(`%s did not start again after the copy of its folder. Its output is in %s/${SNAPSHOT_LOG}; start it with docker compose up -d %s in %s.`)} "$2" ${folder} "$2" ${folder} >&2`,
      "    return 1",
      "  fi",
      `  { docker update --restart "$3" "$1" || docker update --restart "$3" "$1"; } >> ${log} 2>&1 || true`,
    ]),
    ...shellFunction("snapshot_stopped_start", [
      `  [ -f ${list} ] || return 0`,
      ...(encrypted
        ? [
            `  if [ ! -f "\${OPSCREW_UNLOCKED_DIR:-${UNLOCKED_DIR}}/${plan.app.name}" ]; then`,
            `    echo ${shellQuote("The app's encrypted data is locked, so what stopped for the copy of its folder stays stopped. Run opscrew unlock, which opens the data and starts the app.")} >&2`,
            "    return 1",
            "  fi",
          ]
        : []),
      '  _keep_stopped=""; _keep_apps=""; _again=0',
      '  if [ "${1:-}" = left ]; then',
      // An encrypted app's own hold is for plans without encryption: this one goes on.
      `    if [ -f ${APP_MARKERS.stopped.file} ] || { ${encrypted ? otherHoldTest() : holdTest()}; }; then _keep_stopped=1; fi`,
      `    if ${closedTest()}; then _keep_apps=1; fi`,
      "  fi",
      ...companions.flatMap((name) => [
        "  while read -r _sid _sname _spolicy; do",
        `    [ "$_sname" = ${name} ] || continue`,
        '    snapshot_stopped_one "$_sid" "$_sname" "$_spolicy" < /dev/null || _again=1',
        `    _until=$(( $(date +%s) + ${STARTS_AGAIN_SECONDS} ))`,
        `    while [ -z "$_keep_stopped" ] && [ "$(date +%s)" -lt "$_until" ]; do`,
        `      case "$(${state} "$_sid" 2> /dev/null < /dev/null)" in running:starting | running:unhealthy) sleep 1 ;; *) break ;; esac`,
        "    done",
        `  done < ${list}`,
      ]),
      '  if [ -n "$_keep_apps" ]; then _keep_stopped=1; fi',
      "  while read -r _sid _sname _spolicy; do",
      ...(companions.length === 0
        ? []
        : [`    case "$_sname" in ${companions.join(" | ")}) continue ;; esac`]),
      '    snapshot_stopped_one "$_sid" "$_sname" "$_spolicy" < /dev/null || _again=1',
      `  done < ${list}`,
      `  if [ "$_again" -eq 0 ]; then rm -f ${list}; fi`,
      '  return "$_again"',
    ]),
    ...shellFunction("snapshot_stopped_writes", [
      // Whether the container $1 can write to one of the folders ($_st_volumes); yes if unknown.
      `  _st_writes=" $(docker inspect --format '{{range .Mounts}}{{if .RW}}{{.Name}} {{end}}{{end}}' "$1")" || return 0`,
      "  for _st_volume in $_st_volumes; do",
      '    case "$_st_writes" in *" $_st_volume "*) return 0 ;; esac',
      "  done",
      "  return 1",
    ]),
    ...shellFunction("snapshot_stopped_clean", [
      // Fails, saying so, when Docker had to kill the container $1, which can write to one of them.
      `  if [ "$(docker inspect --format '{{.State.ExitCode}}' "$1")" != 137 ] || ! snapshot_stopped_writes "$1"; then return 0; fi`,
      `  printf ${printfFormat("%s did not stop cleanly within 120 seconds: Docker killed it. Its program may ignore the stop signal, or need more time or memory. OpsCrew did not copy its files.")} "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$1")" >&2`,
      "  return 1",
    ]),
    "snapshot_stopped() (",
    "  umask 077",
    '  _st_to="$1"; shift',
    '  _st_ids=""; _st_apps=""; _st_companions=""; _st_volumes=""; _st_kb=0',
    '  for _st_part in "$@"; do',
    '    snapshot_app_volume "$_st_part" || continue',
    '    _st_volumes="$_st_volumes $_volume"',
    `    if ! _st_uses="$(docker ps -q --no-trunc --filter "volume=$_volume" --filter "label=com.docker.compose.project=${composeProjectShell(plan)}" 2>> ${log})"; then`,
    `      printf ${printfFormat("Docker did not say which containers use the folder of %s, so OpsCrew stopped and copied nothing.")} "$_st_part" >&2`,
    "      exit 1",
    "    fi",
    `    _st_size="$(docker run --rm --network none -v "$_volume":/data:ro ${IMAGES.busybox.ref} du -sk /data < /dev/null 2>> ${log} | awk 'NR == 1 { print $1 }')"`,
    '    case "$_st_size" in',
    '      "" | *[!0-9]*)',
    `        printf ${printfFormat("OpsCrew could not read how large the folder of %s is, so it stopped and copied nothing.")} "$_st_part" >&2`,
    "        exit 1 ;;",
    "    esac",
    "    _st_kb=$((_st_kb + _st_size))",
    "    for _st_id in $_st_uses; do",
    '      case " $_st_ids " in *" $_st_id "*) ;; *) _st_ids="$_st_ids $_st_id" ;; esac',
    "    done",
    "  done",
    // As much stays free as snapshot_room wants after each copy.
    `  if ! df -Pk . | awk -v need="$_st_kb" 'NR == 2 { keep = $2 / 10; if (keep < 1048576) keep = 1048576; exit !($4 - need >= keep) }'; then`,
    `    printf ${printfFormat("The copy of%s needs up to %s MB, and 1 GiB and 10%% of the disk must stay free beside it, so OpsCrew stopped and copied nothing.")} "$_st_volumes" "$(((_st_kb + 1023) / 1024))" >&2`,
    "    exit 2",
    "  fi",
    '  if [ -n "$_st_ids" ]; then',
    `    : > ${list}.new || exit 1`,
    "    for _st_id in $_st_ids; do",
    `      _st_name="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$_st_id")" || exit 1`,
    `      _st_policy="$(docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' "$_st_id")" || exit 1`,
    `      echo "$_st_id $_st_name \${_st_policy:-no}" >> ${list}.new || exit 1`,
    ...(companions.length === 0
      ? ['      _st_apps="$_st_apps $_st_id"']
      : [
          `      case "$_st_name" in ${companions.join(" | ")}) ;; *) _st_apps="$_st_apps $_st_id" ;; esac`,
        ]),
    "    done",
    ...[...companions].reverse().flatMap((name) => [
      // A companion stops after those that need it.
      `    _st_companions="$_st_companions $(awk '$2 == "${name}" { print $1 }' ${list}.new | tr '\\n' ' ')"`,
    ]),
    `    mv -f ${list}.new ${list} || exit 1`,
    // The unfinished copy goes first: the app must not start on a disk it fills. Then all is
    // stopped once more: a stop that a signal cut may still be on its way, and Docker would take a
    // start before it as one of a container that runs. From there no signal ends it before all run
    // again, which each wait's own limit bounds: a stopped app would stay down (#621).
    `    trap 'trap "" HUP INT TERM; rm -rf ${SNAPSHOTS_DIR}/"$_st_to"; { docker stop -t 120 $_st_ids || docker stop -t 120 $_st_ids; } >> ${log} 2>&1; snapshot_stopped_start || exit 1' EXIT`,
    "    trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM",
    `    docker update --restart always $_st_ids >> ${log} 2>&1 || exit 1`,
    `    if [ -n "$_st_apps" ]; then docker stop -t 120 $_st_apps >> ${log} 2>&1 || exit 1; fi`,
    '    for _st_id in $_st_apps; do snapshot_stopped_clean "$_st_id" || exit 1; done',
    "    for _st_id in $_st_companions; do",
    `      docker stop -t 120 "$_st_id" >> ${log} 2>&1 || exit 1`,
    '      snapshot_stopped_clean "$_st_id" || exit 1',
    "    done",
    "  fi",
    '  for _st_part in "$@"; do',
    "    _st_rc=0",
    '    part_take "$_st_part" "$_st_to" || _st_rc=$?',
    '    if [ "$_st_rc" -eq 3 ]; then',
    `      rm -f ${SNAPSHOTS_DIR}/"$_st_to"/"$(part_file "$_st_part")"`,
    '    elif [ "$_st_rc" -ne 0 ]; then',
    `      printf ${printfFormat("The copy of %s failed.")} "$_st_part" >&2`,
    "      snapshot_room || exit 2",
    "      exit 1",
    "    fi",
    "    snapshot_room || exit 2",
    "  done",
    '  if [ -n "$_st_ids" ]; then',
    "    trap '' HUP INT TERM",
    "    trap - EXIT",
    "    snapshot_stopped_start || exit 1",
    "  fi",
    ")",
  ];
}

/** A shell function `name` with `body`'s lines. */
function shellFunction(name: string, body: readonly string[]): string[] {
  return [`${name}() {`, ...body, "}"];
}

/**
 * The shell function `name` that sets `$_volume` to the app's volume `volume` (the SQLite
 * volume's, the kept folder's) of its Compose project (`project` when given), and fails when it
 * does not exist. It never makes one: Docker would give a new volume root as its owner, not the
 * app's user.
 */
function appVolumeFunction(
  plan: DeployPlan,
  name: string,
  volume: string,
  project: RestoreProject | undefined,
  encrypted: boolean,
): string[] {
  const owner = project === undefined ? composeProjectShell(plan) : project.name;
  const suffix = encrypted && project === undefined ? `crypt_${volume}` : volume;
  return shellFunction(name, [
    `  _volume="${owner}_${suffix}"`,
    '  docker volume inspect "$_volume" > /dev/null 2>&1',
  ]);
}

/**
 * Parameterized version of {@link appVolumeFunction} for named `storage.volumes` entries: sets
 * `$_volume` to `<owner>_$1` (or `<owner>_crypt_$1` when encrypted) and checks that Docker already
 * created the volume.
 */
function namedAppVolumeFunction(
  plan: DeployPlan,
  project: RestoreProject | undefined,
  encrypted: boolean,
): string[] {
  const owner = project === undefined ? composeProjectShell(plan) : project.name;
  const suffix = encrypted && project === undefined ? "crypt_$1" : "$1";
  return shellFunction("snapshot_app_volume", [
    `  _volume="${owner}_${suffix}"`,
    '  docker volume inspect "$_volume" > /dev/null 2>&1',
  ]);
}

/** A `case "$1"` over the parts, each branch `branch(part)`'s lines; `fallback` for any other. */
function partCase(
  parts: readonly SnapshotPart[],
  branch: (part: SnapshotPart) => readonly string[],
  fallback = "return 1",
): string[] {
  return [
    '  case "$1" in',
    ...parts.flatMap((part) => [
      `    ${part.name})`,
      ...branch(part).map((line) => `      ${line}`),
      "      ;;",
    ]),
    `    *) ${fallback} ;;`,
    "  esac",
  ];
}

/**
 * The snapshot functions of {@link SNAPSHOT_SCRIPT} on `server` (POSIX sh, in the app's folder,
 * which the script calls `folder`, `"$APPS_DIR"/<app>`); none without a part there
 * ({@link snapshotParts}). `SNAPSHOT_PARTS` and `SNAPSHOT_ONLINE` name the parts and those copied
 * while they run; the functions' own variables start with `_`, so they never change the start
 * script's:
 * - `part_file <part>`, `part_kind <part>`, `part_image <part>`: the part's file, kind and image
 *   (nothing for the SQLite volume and the kept folder's);
 * - `snapshot_room`: whether the folder's disk has 1 GiB and 10% free; otherwise it removes the
 *   partial snapshots and fails; `snapshot_leftovers`: removes those an earlier copy left, which may
 *   be what fills the disk, so a check for room comes after it;
 * - `snapshot_run <folder> <rw|ro> <service> <script>`: `script` in a one-off container of the
 *   service (its pinned image and env file, on its network, as the deploy user), with
 *   `.snapshots/<folder>` at `/snapshot`, its output appended to {@link SNAPSHOT_LOG};
 * - `snapshot_box <ro|rw> <service> <script>`: `script` in a busybox one-off with no network and
 *   the service's container's volumes, stdin and stdout passed, its errors appended to the log;
 * - `snapshot_stop <service>`: 023's clean stop: 120 seconds, then the container must have exited
 *   on its own (not killed: exit 137) or never started;
 * - `snapshot_start <service>`: its own container started again, once healthy (at once for one
 *   `SNAPSHOT_NO_WAIT` names: its health check may log in with values it gets only then);
 * - `snapshot_tar` and `snapshot_untar`: a stop-only service's copy (stopped cleanly alone, its
 *   volumes tarred, started again when it ran, also when a hangup or kill ends the copy, or a
 *   message how to start it, `snapshot_down`'s: {@link copyWhileStopped}) and restore (stopped,
 *   emptied, its folders untarred, started);
 * - `part_take <part> <folder>` (3: nothing to copy), `part_restore <part> <folder>`
 *   ({@link partCommands}), which touches nothing without the part's file, or with an empty one: no
 *   copy is ever empty;
 * - `snapshot_running` ({@link snapshotRunning}) and `snapshot_version` ({@link snapshotVersionFunction});
 * - `snapshot_about <id> <kind> <taken> <version> <folder> [<part>]...`: prints `about.json`, one
 *   line, as the store's contract has it (024 plan.md 1.): `version` the 64-hex digest or empty,
 *   each part's kind, file, size, image (a service's: the one it runs, or its pin) and, for a stop-only part,
 *   generation (where {@link SNAPSHOT_GENERATIONS} names one), or `skipped` for the parts not given;
 * - `snapshot_take <id> <kind> <version> [<part>]...`: empties the log, copies each part into
 *   `.snapshots/<id>.taking` (by hand) or `<id>.partial`, the disk checked before and after each,
 *   writes `taken` and then `about.json` (a part with nothing to copy skipped), and renames it
 *   `.snapshots/<id>`, replacing an earlier one; returns 1 when a copy failed or a service it stopped
 *   did not start again, whatever the disk, and 2 when the disk
 *   is too full, with no partial left: also when nothing can be written there, or a copy failed, for
 *   want of room, and never for want of room alone when no part is to be copied;
 *   A volume with `snapshot: "stopped"` is copied after the others ({@link stoppedFunctions});
 * - `snapshot_complete <id>`: whether `.snapshots/<id>` has `about.json` and each file it names;
 * - `snapshot_parts <id>`: the parts whose file `.snapshots/<id>` holds;
 *   {@link putBackPrefix} adds a SQLite volume that was empty;
 * - `snapshot_restore <id> [<part>]...`: restores each part (every one the snapshot holds by
 *   default) exactly, its output added to the log, and what a PostgreSQL's load left out of the
 *   database ({@link LOGINS_LOAD_NOTE}) to stderr too; returns 1 when one failed.
 * Every folder is 0700 and every file 0600.
 */
export function snapshotFunctions(plan: DeployPlan, server: string, folder: string): string[] {
  return Object.values(functionPieces(plan, server, folder, undefined)).flat();
}

/** In a snapshot's folder: the app's SQLite volume was asked for, and was empty (#571). */
const SQLITE_EMPTY = "sqlite.empty";

/**
 * What a script puts before `snapshot_restore` (or `sh snapshot.sh restore`) to put back the copy
 * taken just before (#571): the SQLite volume that was empty then is emptied, and the parts after it
 * go on. Never for a snapshot the user chose, where a part without a copy keeps its data. Nothing
 * for a plan without SQLite. A script from before this ignores it.
 */
export function putBackPrefix(plan: DeployPlan): string {
  return snapshotParts(plan).some((part) => part.kind === "sqlite") ? `${PUT_BACK} ` : "";
}

/** {@link putBackPrefix}'s variable, set. */
export const PUT_BACK = "SNAPSHOT_PUT_BACK=1";

/** The pieces of {@link restoreFunctions}, in {@link snapshotFunctions}' order. */
const RESTORE_PIECES = [
  "parts",
  "part_file",
  "snapshot_run",
  "snapshot_box",
  "snapshot_start",
  "snapshot_untar",
  "snapshot_sqlite_volume",
  "snapshot_files_volume",
  "snapshot_app_volume",
  "part_restore",
  "snapshot_complete",
  "snapshot_parts",
  "snapshot_restore",
] as const;

/**
 * The part restores of {@link SNAPSHOT_SCRIPT} on `server` aimed at `project`'s containers and
 * volumes instead of the app's ({@link RestoreProject}: a restore drill's copy), for a script in
 * the app's folder (`folder`, as {@link snapshotFunctions}): `SNAPSHOT_PARTS`, `part_file`,
 * `snapshot_complete`, `snapshot_parts`, `snapshot_restore` and the functions they call, each
 * `docker compose` with the project's name and file, the SQLite volume and the kept folder's
 * `<project>_sqlite` and `<project>_files`, their output appended to the project's log. They read
 * the snapshot only: on stdin, or mounted read-only. None of the functions that take, list or
 * remove snapshots. None without a part on `server`.
 */
export function restoreFunctions(
  plan: DeployPlan,
  server: string,
  folder: string,
  project: RestoreProject,
): string[] {
  const pieces = functionPieces(plan, server, folder, project);
  return RESTORE_PIECES.flatMap((name) => pieces[name] ?? []);
}

/**
 * The functions of {@link snapshotFunctions} by name, their restores in `project` when given
 * ({@link restoreFunctions}); none without a part on `server`.
 */
function functionPieces(
  plan: DeployPlan,
  server: string,
  folder: string,
  project: RestoreProject | undefined,
): Record<string, string[]> {
  const parts = snapshotParts(plan, server);
  if (parts.length === 0) return {};
  const storageRoot = storageFolder(plan, server)?.root;
  const isStorage = storageRoot !== undefined;
  // A part's copy may leave a `.meta` file with more to say about it in `about.json`.
  const hasMeta = isStorage || plan.mailServer !== undefined;
  const dir = storageSnapshotsDir(plan, server);
  const log = project?.log ?? `${dir}/snapshot.log`;
  const temp = `${dir}/*.partial ${dir}/*.taking`;
  const mountDir = snapshotsMountDir(dir, folder);
  const generations = `${dir}/generations`;
  const garageBucket =
    isStorage && plan.storage?.objectStorage?.provider === "garage"
      ? plan.storage.objectStorage.bucket
      : undefined;
  const commands = new Map(
    parts.map((part) => {
      const { take, restore } = partCommands(part, project, dir, log, garageBucket, plan.app.name);
      const refusal = project === undefined ? otherWriterRefusal(plan, part) : [];
      return [part.name, { take, restore: [...refusal, ...restore] }];
    }),
  );
  const names = (list: readonly SnapshotPart[]) => list.map((part) => part.name).join(" ");
  const stopped = parts.filter((part) => part.stopsApp === true).map((part) => part.name);
  const compose = composeOf(project);
  // A drill puts nothing back.
  const emptied = project === undefined ? parts.find((part) => part.kind === "sqlite") : undefined;
  const wasEmpty = (part: string, id: string) =>
    `[ -n "\${SNAPSHOT_PUT_BACK:-}" ] && [ "${part}" = ${emptied?.name} ] && [ -f ${dir}/"${id}"/${SQLITE_EMPTY} ]`;
  // On a disk with no room left even a folder can't be made: too full, not failed (#778, #786).
  const cannotWrite = "{ snapshot_room || return 2; return 1; }";
  const box = `docker run --rm -i --network none --volumes-from "$_box:$1" ${IMAGES.busybox.ref} sh -c "$3" 2>> ${log}`;
  return {
    parts: [
      `SNAPSHOT_PARTS=${shellQuote(names(parts))}`,
      `SNAPSHOT_ONLINE=${shellQuote(names(parts.filter((part) => part.online)))}`,
    ],
    part_file: shellFunction(
      "part_file",
      partCase(parts, (part) => [`echo ${part.file}`]),
    ),
    part_kind: shellFunction(
      "part_kind",
      partCase(parts, (part) => [`echo ${part.kind}`]),
    ),
    part_image: shellFunction(
      "part_image",
      partCase(parts, (part) => [
        part.image === undefined ? ":" : `echo ${shellQuote(part.image)}`,
      ]),
    ),
    snapshot_room: shellFunction("snapshot_room", [
      `  if df -Pk ${storageRoot ?? "."} | awk 'NR == 2 { exit !($4 >= 1048576 && $4 * 10 >= $2) }'; then return 0; fi`,
      `  rm -rf ${temp}`,
      "  return 1",
    ]),
    snapshot_leftovers: shellFunction("snapshot_leftovers", [`  rm -rf ${temp}`]),
    snapshot_run: shellFunction("snapshot_run", [
      `  (umask 077; ${compose} run --rm --no-deps -T --user "$(id -u):$(id -g)" -v ${mountDir}/"$1":${MOUNT}:"$2" --entrypoint sh "$3" -c "$4" < /dev/null >> ${log} 2>&1)`,
    ]),
    snapshot_box: shellFunction("snapshot_box", [
      `  _box="$(${compose} ps -aq "$2")"`,
      '  [ -n "$_box" ] || return 1',
      `  ${box}`,
    ]),
    snapshot_stop: shellFunction("snapshot_stop", [
      `  ${compose} stop -t 120 "$1" >> ${log} 2>&1 || return 1`,
      `  for _stopped in $(${compose} ps -aq "$1"); do`,
      `    case "$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$_stopped")" in`,
      '      "exited 137") return 1 ;;',
      '      "exited "* | "created "*) ;;',
      "      *) return 1 ;;",
      "    esac",
      "  done",
    ]),
    snapshot_start: shellFunction("snapshot_start", [
      // One SNAPSHOT_NO_WAIT names starts without waiting for its health check (T2514).
      '  case " ${SNAPSHOT_NO_WAIT:-} " in',
      `    *" $1 "*) ${compose} up -d --no-deps --no-recreate "$1" >> ${log} 2>&1 ;;`,
      `    *) ${compose} up -d --no-deps --no-recreate --wait "$1" >> ${log} 2>&1 ;;`,
      "  esac",
    ]),
    snapshot_tar: shellFunction("snapshot_tar", [
      ...copyWhileStopped({
        name: '"$1"',
        file: `${dir}/"$2"/"$1".tar`,
        ran: `_ran="$(${compose} ps -q "$1")"`,
        stop: "snapshot_stop_clean",
        copy: 'snapshot_box ro "$_halted" "tar -C / -cf - $3" < /dev/null',
        start: 'snapshot_start "$_halted"',
      }).map((line) => `  ${line}`),
    ]),
    snapshot_stop_clean: shellFunction("snapshot_stop_clean", [
      '  snapshot_stop "$_halted" && return 0',
      `  printf ${printfFormat("%s did not stop cleanly within 120 seconds (Docker killed it when the time ran out, or it ran out of memory), so OpsCrew did not copy its files.")} "$_halted" >&2`,
      "  return 1",
    ]),
    snapshot_down: shellFunction("snapshot_down", [
      ...(parts.some((part) => part.kind === "gitea")
        ? [
            '  if [ "$_halted" = gitea ]; then',
            `    printf ${printfFormat(`gitea did not start again after its copy. Its output is in %s/${SNAPSHOT_LOG}; start it with docker compose -p ${GITEA_PROJECT} start gitea.`)} ${folder} >&2`,
            "    return",
            "  fi",
          ]
        : []),
      `  printf ${printfFormat(`%s did not start again after its copy. Its output is in %s/${SNAPSHOT_LOG}; start it with docker compose up -d %s in %s.`)} "$_halted" ${folder} "$_halted" ${folder} >&2`,
    ]),
    snapshot_untar: shellFunction("snapshot_untar", [
      `  ${compose} stop -t 120 "$1" >> ${log} 2>&1 || return 1`,
      `  snapshot_box rw "$1" "$3" < ${dir}/"$2"/"$1".tar || return 1`,
      '  snapshot_start "$1"',
    ]),
    snapshot_sqlite_volume: parts.some((part) => part.kind === "sqlite")
      ? appVolumeFunction(
          plan,
          "snapshot_sqlite_volume",
          SQLITE_VOLUME,
          project,
          plan.dataEncryption !== undefined,
        )
      : [],
    snapshot_files_volume: parts.some((part) => part.kind === "files")
      ? appVolumeFunction(
          plan,
          "snapshot_files_volume",
          FILES_VOLUME,
          project,
          plan.dataEncryption !== undefined,
        )
      : [],
    // A stopped copy finds the kept folder's volume by this one too, by its part's name.
    snapshot_app_volume: parts.some(
      (part) => part.kind === "volume" || (part.kind === "files" && part.stopsApp === true),
    )
      ? namedAppVolumeFunction(plan, project, plan.dataEncryption !== undefined)
      : [],
    snapshot_alone: project === undefined ? snapshotAlone(plan, companionParts(plan, server)) : [],
    part_take: shellFunction(
      "part_take",
      partCase(parts, (part) => commands.get(part.name)?.take ?? []),
    ),
    part_restore: shellFunction("part_restore", [
      // Before a service stops, or its data is emptied or dropped (#571).
      ...(emptied === undefined
        ? []
        : [
            `  if ${wasEmpty("$1", "$2")}; then`,
            "    snapshot_sqlite_volume || return 0",
            `    docker run --rm --network none -v "$_volume":/data ${IMAGES.busybox.ref} sh -c 'find /data -mindepth 1 -delete' < /dev/null >> ${log} 2>&1`,
            "    return",
            "  fi",
          ]),
      `  if [ ! -s ${dir}/"$2"/"$(part_file "$1")" ]; then`,
      `    ${said("OpsCrew: the snapshot %s has no usable copy of %s (its file is missing or empty), so its data was not touched.")} "$2" "$1" >> ${log}`,
      "    return 1",
      "  fi",
      ...partCase(parts, (part) => commands.get(part.name)?.restore ?? []),
    ]),
    snapshot_running: snapshotRunning(),
    snapshot_version: snapshotVersionFunction(),
    snapshot_about: shellFunction("snapshot_about", [
      '  _about_version=""',
      '  if [ -n "$4" ]; then _about_version="sha256:$4"; fi',
      `  printf '{"id":"%s","kind":"%s","taken":"%s","version":"%s","services":[' "$1" "$2" "$3" "$_about_version"`,
      '  _about_folder="$5"',
      "  shift 5",
      '  _about_sep=""',
      "  for _about_part in $SNAPSHOT_PARTS; do",
      '    printf %s "$_about_sep"',
      '    _about_sep=","',
      '    case " $* " in',
      '      *" $_about_part "*)',
      '        _about_file="$(part_file "$_about_part")"',
      '        _about_image="$(part_image "$_about_part")"',
      // The image it runs, which before a move to another one is not its Compose file's (#766).
      '        if [ -n "$_about_image" ]; then',
      '          _about_runs="$(docker compose ps -aq "$_about_part" 2> /dev/null | head -n 1)"',
      '          _about_runs="$(docker inspect -f \'{{.Config.Image}}\' "$_about_runs" 2> /dev/null || true)"',
      '          case "$_about_runs" in *[!A-Za-z0-9._/:@-]*) ;; *?@sha256:*) _about_image="$_about_runs" ;; esac',
      "        fi",
      '        if [ -n "$_about_image" ]; then _about_image=",\\"image\\":\\"$_about_image\\""; fi',
      '        _about_generation=""',
      // Only a volume copy of a stop-only kind holds its logins (T2514).
      `        case " $SNAPSHOT_ONLINE " in *" $_about_part "*) ;; *) if [ -f ${generations} ]; then _about_generation="$(awk -v s="$_about_part" '$1 == s && $2 ~ /^[1-9][0-9]*$/ { g = $2 } END { if (g != "") print g }' ${generations})"; fi ;; esac`,
      '        if [ -n "$_about_generation" ]; then _about_generation=",\\"generation\\":$_about_generation"; fi',
      ...(hasMeta
        ? [
            '        _about_meta=""',
            '        if [ -f "$_about_folder/$_about_part.meta" ]; then _about_meta="$(cat "$_about_folder/$_about_part.meta")"; fi',
            `        printf '{"name":"%s","kind":"%s","file":"%s","size":%s%s%s%s}' "$_about_part" "$(part_kind "$_about_part")" "$_about_file" "$(wc -c < "$_about_folder/$_about_file" | tr -d ' ')" "$_about_image" "$_about_generation" "$_about_meta" ;;`,
          ]
        : [
            `        printf '{"name":"%s","kind":"%s","file":"%s","size":%s%s%s}' "$_about_part" "$(part_kind "$_about_part")" "$_about_file" "$(wc -c < "$_about_folder/$_about_file" | tr -d ' ')" "$_about_image" "$_about_generation" ;;`,
          ]),
      `      *) printf '{"name":"%s","kind":"%s","skipped":true}' "$_about_part" "$(part_kind "$_about_part")" ;;`,
      "    esac",
      "  done",
      `  printf ']}\\n'`,
    ]),
    snapshot_stopped:
      stopped.length > 0 && project === undefined ? stoppedFunctions(plan, folder) : [],
    snapshot_take: shellFunction("snapshot_take", [
      '  _take_id="$1"; _take_kind="$2"; _take_version="$3"; shift 3',
      ...snapshotVolumeCheck(plan, server),
      // T2405's store: Portainer's finisher claims the scheduled `*.partial` folders.
      '  _take_folder="$_take_id.partial"',
      '  if [ "$_take_kind" = manual ]; then _take_folder="$_take_id.taking"; fi',
      `  _take_in=${dir}/"$_take_folder"`,
      "  snapshot_leftovers || return 1",
      // With every part left out (Garage on a storage server, unless it is named) a snapshot adds
      // nothing, so a full disk there keeps no other server's part from a rollback.
      '  [ "$#" -eq 0 ] || snapshot_room || return 2',
      `  (umask 077 && mkdir -p ${dir} && mkdir "$_take_in" && : > ${log}) || ${cannotWrite}`,
      '  _take_done=""',
      ...(stopped.length > 0 ? ['  _take_stopped=""'] : []),
      '  for _take_part in "$@"; do',
      ...(stopped.length > 0
        ? [
            `    case "$_take_part" in ${stopped.join(" | ")}) _take_stopped="$_take_stopped $_take_part"; continue ;; esac`,
          ]
        : []),
      "    _take_rc=0",
      '    (umask 077; part_take "$_take_part" "$_take_folder") || _take_rc=$?',
      // 3: nothing to copy (an empty SQLite volume, or an app's volume not made yet), which the
      // snapshot lists as skipped.
      '    if [ "$_take_rc" -eq 3 ]; then',
      '      rm -f "$_take_in"/"$(part_file "$_take_part")"',
      ...(emptied === undefined
        ? []
        : [
            `      if [ "$_take_part" = ${emptied.name} ]; then (umask 077; : > "$_take_in"/${SQLITE_EMPTY}) || ${cannotWrite}; fi`,
          ]),
      ...(isStorage
        ? ['    elif [ "$_take_rc" -eq 2 ]; then', '      rm -rf "$_take_in"', "      return 2"]
        : []),
      '    elif [ "$_take_rc" -ne 0 ]; then',
      // A service that stays down was named, and is never a disk too full to copy.
      `      if [ "$_take_rc" -ne ${STAYS_DOWN} ]; then printf ${printfFormat("The copy of %s failed.")} "$_take_part" >&2; fi`,
      // Its own half may have filled the disk, so the room is read before that goes.
      '      case "$_take_rc" in',
      `        ${STAYS_DOWN}) _take_rc=1 ;;`,
      `        ${TOO_LARGE}) _take_rc=2 ;;`,
      "        *) _take_rc=1; snapshot_room || _take_rc=2 ;;",
      "      esac",
      '      rm -rf "$_take_in"',
      '      return "$_take_rc"',
      "    else",
      '      _take_done="$_take_done $_take_part"',
      "    fi",
      "    snapshot_room || return 2",
      "  done",
      ...(stopped.length > 0
        ? [
            '  if [ -n "$_take_stopped" ]; then',
            "    _take_rc=0",
            '    snapshot_stopped "$_take_folder" $_take_stopped || _take_rc=$?',
            '    if [ "$_take_rc" -ne 0 ]; then',
            '      rm -rf "$_take_in"',
            '      [ "$_take_rc" -eq 2 ] || _take_rc=1',
            '      return "$_take_rc"',
            "    fi",
            "    for _take_part in $_take_stopped; do",
            '      if [ -f "$_take_in"/"$(part_file "$_take_part")" ]; then _take_done="$_take_done $_take_part"; fi',
            "    done",
            "  fi",
          ]
        : []),
      '  _taken="$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
      `  (umask 077 && echo "$_taken" > "$_take_in"/taken && snapshot_about "$_take_id" "$_take_kind" "$_taken" "$_take_version" "$_take_in" $_take_done > "$_take_in"/about.json) || ${cannotWrite}`,
      ...(hasMeta ? ['  rm -f "$_take_in"/*.meta'] : []),
      `  rm -rf ${dir}/"$_take_id" && mv "$_take_in" ${dir}/"$_take_id"`,
    ]),
    snapshot_complete: shellFunction("snapshot_complete", [
      `  [ -f ${dir}/"$1"/about.json ] || return 1`,
      `  for _complete_file in $(grep -o '"file":"[^"]*"' ${dir}/"$1"/about.json | cut -d '"' -f 4); do`,
      `    [ -f ${dir}/"$1"/"$_complete_file" ] || return 1`,
      "  done",
    ]),
    snapshot_parts: shellFunction("snapshot_parts", [
      "  for _listed in $SNAPSHOT_PARTS; do",
      `    if [ -f ${dir}/"$1"/"$(part_file "$_listed")" ]; then echo "$_listed"; ${emptied === undefined ? "" : `elif ${wasEmpty("$_listed", "$1")}; then echo "$_listed"; `}fi`,
      "  done",
    ]),
    snapshot_restore: shellFunction("snapshot_restore", [
      '  _restore_id="$1"; shift',
      '  if [ "$#" -eq 0 ]; then set -- $(snapshot_parts "$_restore_id"); fi',
      '  for _restore_part in "$@"; do',
      '    part_restore "$_restore_part" "$_restore_id" || return 1',
      "  done",
    ]),
  };
}

/** What a too full disk also means when the app stops for a folder's copy, which is measured first. */
export function lessAfterCopy(plan: DeployPlan, server: string = APP_SERVER): string {
  return stoppedVolumeParts(plan, server).length === 0 ? "" : ", or would have after this copy";
}

/** The warning when the disk is too full for a snapshot; `%s` is the app's folder. */
function lowDisk(plan: DeployPlan): string {
  return `::warning::The disk that holds %s has less than 1 GiB or 10%% free${lessAfterCopy(plan)}, so OpsCrew takes no snapshot of the data this time, and a rollback can't restore it to this moment. Free some space, or keep fewer snapshots (deploy.keepSnapshots in ${planFilePath(plan)}).`;
}

/** FR-1922: a copy failed at a deploy; `%s` is the app's folder. */
function snapshotFailed(plan: DeployPlan): string {
  return `::error::The snapshot of the data before this release failed, so the new version was not started and the previous version keeps serving. The copies' output ${serverLogNote(plan, SNAPSHOT_LOG)} Fix its cause and push again, or set deploy.snapshots: false in ${planFilePath(plan)} to deploy without snapshots.`;
}

/**
 * The deploy's snapshot on the app's server (019 plan.md 12.4, FR-1921; 024 US7), after the
 * services' setup and before the release command, unless {@link movedImageSnapshotStep} took it: when it snapshots the data there
 * ({@link releaseSnapshotOn}) and `.env` names another image's digest (`$running`, the script's;
 * `$target` is `$1`'s), {@link SNAPSHOT_SCRIPT}'s `take release` copies the data under the running
 * version, then keeps only the newest `deploy.keepSnapshots` release snapshots. A failed copy stops
 * the deploy (FR-1922); too little disk warns, and the deploy goes on without a snapshot. `folder`
 * is the app's folder in the script.
 */
export function snapshotStep(plan: DeployPlan, folder: string): string[] {
  if (!releaseSnapshotOn(plan)) return [];
  const modeCond = canaryOnServer(plan)
    ? '{ [ "$MODE" = deploy ] || [ "$MODE" = canary ]; }'
    : '[ "$MODE" = deploy ]';
  const another = '[ -n "$running" ] && [ "$running" != "$target" ]';
  // Taken already when a service moved to another image, unless one couldn't be copied then
  // ({@link movedImageSnapshotStep}).
  const taken = "OpsCrew took a snapshot of the data before this release";
  const restores = `echo ${shellQuote(`${taken}: a rollback to the previous version can restore it.`)}`;
  const moves = movedImages(plan, APP_SERVER).length > 0;
  const due = !moves
    ? another
    : `{ { ${another}; } || [ -n "\${_again:-}" ]; } && [ -z "\${_snapshot_done:-}" ]`;
  return [
    `if ${modeCond} && ${due}; then`,
    `  ${SNAPSHOT_FUNCTIONS}`,
    "  snap=0",
    "  snapshot_cmd_take release > /dev/null || snap=$?",
    '  if [ "$snap" -eq 1 ]; then',
    `    printf ${printfFormat(snapshotFailed(plan))} ${folder}`,
    "    exit 1",
    "  fi",
    '  if [ "$snap" -eq 2 ]; then',
    `    printf ${printfFormat(lowDisk(plan))} ${folder}`,
    "  fi",
    '  if [ "$snap" -eq 0 ]; then',
    ...(moves
      ? [
          `    if ${another}; then ${restores}; else echo ${shellQuote(`${taken}. ${RESTORED_BY_HAND}`)}; fi`,
        ]
      : [`    ${restores}`]),
    "  fi",
    "fi",
  ];
}

/** The services on `server` whose data a release's snapshot copies: a stop-only one when it is named. */
function copiedServices(plan: DeployPlan, server: string): string[] {
  const named = snapshotStopOf(plan);
  const services = new Set(servicesOn(plan, server).map((service) => service.name));
  return snapshotParts(plan, server)
    .filter((part) => services.has(part.name) && (part.online || named.includes(part.name)))
    .map((part) => part.name);
}

/**
 * The lines that find which services Compose is about to recreate on another image (#766), of those
 * a release's snapshot copies on `server`: `$_moved` names each whose container, running or not, has
 * another image than its Compose file's, or whose images can't be read, or whose tag without a digest
 * names another build since the pull, and `$_absent` has
 * `--skip <service>` for each without a container, which has nothing to copy yet. Compose also names
 * the images of what a service depends on, so its own is looked for among them. None without such a
 * service.
 */
export function movedImages(plan: DeployPlan, server: string): string[] {
  const names = copiedServices(plan, server);
  if (names.length === 0) return [];
  return [
    '_moved=""; _absent=""; _again=""',
    `for _service in ${names.join(" ")}; do`,
    '  _id="$(docker compose ps -aq "$_service" 2> /dev/null | head -n 1)"',
    '  if [ -z "$_id" ]; then _absent="$_absent --skip $_service"; continue; fi',
    '  _runs="$(docker inspect -f \'{{.Config.Image}}\' "$_id" 2> /dev/null || true)"',
    '  _stays=""',
    '  if [ -n "$_runs" ] && docker compose config --images "$_service" 2> /dev/null | grep -qxF -e "$_runs"; then',
    '    case "$_runs" in',
    "      *@*) _stays=1 ;;",
    '      *) if _names="$(docker image inspect -f \'{{.Id}}\' "$_runs" 2> /dev/null)" && [ "$_names" = "$(docker inspect -f \'{{.Image}}\' "$_id" 2> /dev/null)" ]; then _stays=1; fi ;;',
    "    esac",
    "  fi",
    '  if [ -z "$_stays" ]; then _moved="$_moved $_service"; fi',
    "done",
  ];
}

/**
 * The lines that find which of the services {@link movedImages} found can be copied before they move:
 * one that is stopped or still starting is started first, on the image it has. One that isn't healthy
 * then, or that restarts, would fail the copy and with it the release that may repair it, as when the
 * user takes a broken image back (#773): it is warned about, named in `$_unfit`, added to `$_absent`,
 * and `$_again` is set, for a snapshot once it runs. `$_fit` is set when any can be copied, or may be:
 * one whose state can't be read moves only with its copy. Nothing here stops the deploy.
 */
export function fitServices(plan: DeployPlan, server: string, where: string): string[] {
  const warning = `::warning::%s on ${where} isn't healthy, so OpsCrew can't copy its data before this release starts it. The release goes on, since its image or settings may be what repairs the service, and the data stays where it is. OpsCrew takes the snapshot once it is healthy.`;
  return [
    '_fit=""; _unfit=""',
    `for _service in ${copiedServices(plan, server).join(" ")}; do`,
    '  case "$_absent " in *" --skip $_service "*) continue ;; esac',
    '  _id="$(docker compose ps -aq "$_service" 2> /dev/null | head -n 1)"',
    '  _state="$(docker inspect -f \'{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}\' "$_id" 2> /dev/null || true)"',
    '  case "$_state" in',
    '    "exited "* | "created "* | "running starting")',
    '      if docker compose up -d --no-deps --no-recreate --wait "$_service" > /dev/null 2>&1; then _state="running healthy"; fi ;;',
    "  esac",
    '  case "$_state" in',
    '    "" | "running " | "running healthy") _fit=1 ;;',
    "    *)",
    '      _unfit="$_unfit $_service"; _absent="$_absent --skip $_service"; _again=1',
    `      printf ${printfFormat(warning)} "$_service" ;;`,
    "  esac",
    "done",
  ];
}

/**
 * The lines that stop the deploy with `message` (its `%s` the app's folder) when a pgvector database
 * on `server` would move without its copy: its extension is updated next. One that isn't healthy
 * moves all the same: no copy of it can succeed, and another image is its way back.
 */
export function vectorStays(
  plan: DeployPlan,
  server: string,
  message: string,
  folder: string,
): string[] {
  const names = servicesOn(plan, server)
    .filter((service) => service.kind === "postgres" && postgresUsesVector(service))
    .map((service) => service.name);
  if (names.length === 0) return [];
  return [
    `for _service in ${names.join(" ")}; do`,
    '  case "$_unfit " in *" $_service "*) continue ;; esac',
    `  case "$_moved " in *" $_service "*) printf ${printfFormat(message)} ${folder} >&2; exit 1 ;; esac`,
    "done",
  ];
}

/** What a snapshot says that no rollback restores, since the app's version stays the same. */
export const RESTORED_BY_HAND =
  "The app's version stays the same, so a rollback doesn't restore it: use opscrew restore with its id from opscrew snapshot list.";

/**
 * The release's own snapshot, taken before Compose recreates a service with data on another image
 * (FR-12409, #336): in mode `deploy`, when one on the app's server moves ({@link movedImages}) and a
 * version of the app runs there. It has every service that can be copied ({@link fitServices}), and
 * {@link snapshotStep} then takes none, unless one couldn't: that step then takes the whole snapshot
 * again, once all are healthy. A failed copy stops the deploy with the old container running; too
 * little disk warns, and the deploy goes on, except for pgvector ({@link vectorStays}). `folder` is
 * the app's folder in the script.
 */
export function movedImageSnapshotStep(plan: DeployPlan, folder: string): string[] {
  if (!releaseSnapshotOn(plan)) return [];
  const find = movedImages(plan, APP_SERVER);
  if (find.length === 0) return [];
  const vectorFailed = `::error::OpsCrew could not take a snapshot before upgrading pgvector, so the database image was not changed and the previous version keeps serving. The copies' output ${serverLogNote(plan, SNAPSHOT_LOG)}`;
  const taken =
    "OpsCrew took a snapshot of the data before this release, which starts these services on another image:%s.";
  return [
    'if [ "$MODE" = deploy ]; then',
    ...find.map((line) => `  ${line}`),
    '  if [ -n "$_moved" ]; then',
    `    ${SNAPSHOT_FUNCTIONS}`,
    // Without a version of the app there, nothing was released yet.
    '    _released="$(snapshot_version)"',
    '    if [ -n "$_released" ]; then',
    ...fitServices(plan, APP_SERVER, "the app's server").map((line) => `      ${line}`),
    '      if [ -n "$_fit" ]; then',
    "        _before=0",
    "        snapshot_cmd_take release $_absent > /dev/null || _before=$?",
    ...indentIf(
      '        if [ "$_before" -ne 0 ]; then',
      vectorStays(plan, APP_SERVER, vectorFailed, folder),
    ),
    '        case "$_before" in',
    `          0) if [ "$_released" = "\${RUN_IMAGE##*@sha256:}" ]; then printf ${printfFormat(`${taken} ${RESTORED_BY_HAND}`)} "$_moved"; else printf ${printfFormat(`${taken} A rollback to the previous version can restore it.`)} "$_moved"; fi ;;`,
    `          2) _again=""; printf ${printfFormat(lowDisk(plan))} ${folder} ;;`,
    `          *) printf ${printfFormat(snapshotFailed(plan))} ${folder}; exit 1 ;;`,
    "        esac",
    '        if [ -z "$_again" ]; then _snapshot_done=1; fi',
    "      fi",
    "    fi",
    "  fi",
    "fi",
  ];
}

/** `lines` inside the `if` that `opening` starts, at its indentation; nothing without any. */
function indentIf(opening: string, lines: readonly string[]): string[] {
  const indent = opening.slice(0, opening.length - opening.trimStart().length);
  return lines.length === 0
    ? []
    : [opening, ...lines.map((line) => `${indent}  ${line}`), `${indent}fi`];
}

/** The minute of each hour at which the deploy user's crontab runs `take scheduled`. */
const SCHEDULE_MINUTE = 0;

/** The tag that ends the app's line in the deploy user's crontab. */
function scheduleTag(plan: DeployPlan): string {
  return `# opscrew-snapshots ${plan.app.name}`;
}

/** `snapshots.schedule.every` in hours: daily 24, weekly 168, `<n>h` n. */
export function scheduleHours(every: string): number {
  if (every === "daily") return 24;
  if (every === "weekly") return 168;
  return Number.parseInt(every, 10);
}

/**
 * The deploy's lines on `server` for scheduled snapshots (024 plan.md 3., D2), in a script whose
 * `$APPS_DIR` is the apps' folder; none on this computer. With `snapshots.schedule` and a part on
 * the server, the deploy user's crontab gets one line, tagged with the app's name, that runs
 * `take scheduled` each hour at minute {@link SCHEDULE_MINUTE} (the script takes a snapshot only
 * in the schedule's hours); otherwise an earlier line of the app goes. A server without
 * `crontab` stops the deploy when a schedule is on.
 */
export function snapshotScheduleLines(plan: DeployPlan, server: string): string[] {
  if (plan.target.provider === "localhost") return [];
  // The app's line ends with its tag: another app whose name starts with this one's keeps its own.
  // App names hold only letters, digits and hyphens, which a basic pattern reads as they are.
  const mine = shellQuote(` ${scheduleTag(plan)}$`);
  const schedule = snapshotScheduleOf(plan);
  if (schedule === undefined || snapshotParts(plan, server).length === 0) {
    return [
      `if crontab -l 2> /dev/null | grep -q ${mine}; then crontab -l | grep -v ${mine} | crontab -; fi`,
    ];
  }
  const where = server === APP_SERVER ? "This server" : `The server ${server}`;
  const line = `${SCHEDULE_MINUTE} * * * * sh %s/${plan.app.name}/${SNAPSHOT_SCRIPT} take scheduled > /dev/null 2>&1 %s\\n`;
  return [
    "if ! command -v crontab > /dev/null 2>&1; then",
    `  echo ${shellQuote(`::error::${where} has no crontab, which runs the scheduled snapshots (snapshots.schedule in ${planFilePath(plan)}). Install cron there (on Debian and Ubuntu: apt install cron) and push again, or turn the schedule off with opscrew snapshot schedule off.`)}`,
    "  exit 1",
    "fi",
    `_cron_line="$(printf ${shellQuote(line)} "$APPS_DIR" ${shellQuote(scheduleTag(plan))})"`,
    // A line that is there already is not written again: a full disk, which takes no crontab, stops
    // no deploy before its snapshot says so (#786).
    'if ! crontab -l 2> /dev/null | grep -qxF -e "$_cron_line"; then',
    `  { crontab -l 2> /dev/null | grep -v ${mine} || true; printf '%s\\n' "$_cron_line"; } | crontab -`,
    "fi",
  ];
}
