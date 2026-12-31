/**
 * The standby's server commands (feature 057, plan.md design 3.): fixed texts built only from
 * checked names, each run as `deploy` in the app's folder through the remote shells the move uses.
 * SQL goes on standard input to `psql` as the image's `app` login over the container's socket,
 * bounded by `statement_timeout`, as advise's database check does. No text holds a password: the
 * copy reads `OPSCREW_REPLICATOR_PASSWORD` from the database's env file inside the container.
 */
import { OpsCrewError, POSTGRES_SESSION } from "@opscrew/core";
import { APPS_DIR, shellQuote } from "@opscrew/iac-templates";
import { AppNameSchema, inPrivateNetworks, poolerName } from "@opscrew/plan-schema";
import { z } from "zod";

/** A command for {@link RemoteExec.run}: its text, and the script on its standard input. */
export interface ServerCommand {
  command: string;
  input?: string;
}

/** The command that promotes a database's standby. */
export const PROMOTE_COMMAND = "npx opscrew db promote";

/** The command that copies a standby again, from scratch. */
export const REBUILD_COMMAND = "npx opscrew db replica rebuild";

/** A command as an approval shows it: its text, and the SQL on its standard input. */
export function shownCommand(command: ServerCommand): string[] {
  return [
    `  ${command.command}`,
    ...(command.input === undefined
      ? []
      : [
          "  with this SQL on its standard input:",
          ...command.input
            .trimEnd()
            .split("\n")
            .map((line) => `    ${line}`),
        ]),
  ];
}

/** The app and its PostgreSQL service, as every command names them. */
export interface ReplicaDatabase {
  /** The app's name: its folder `/srv/apps/<app>` and Compose project. */
  app: string;
  /** The PostgreSQL service's Compose name. */
  db: string;
}

/** What {@link copyStandby} copies, and from where. */
export interface StandbyCopy extends ReplicaDatabase {
  /** The standby's server (`app` or an extra server): its `application_name` on the primary. */
  server: string;
  /** The physical slot on the primary (`replicaSlot`). */
  slot: string;
  /** The primary's private address in the app's network. */
  primary: string;
}

const NAME = /^[a-z][a-z0-9-]*$/;
const SLOT = /^opscrew_[a-z0-9_]+$/;

/** Refuses a value that fails its check, saying which. */
function refuse(what: string): never {
  throw new OpsCrewError("INVALID_INPUT", `OpsCrew refused to build a replica command: ${what}.`, {
    hint: "Check the service's `replica` in opscrew/plan.yaml, then run the command again.",
  });
}

function checkDatabase({ app, db }: ReplicaDatabase): void {
  if (!AppNameSchema.safeParse(app).success) {
    refuse("the app's name must be lower-case letters, digits or hyphens");
  }
  if (!NAME.test(db)) refuse("the database's name must be lower-case letters, digits or hyphens");
}

function checkSlot(slot: string): void {
  if (!SLOT.test(slot)) {
    refuse("the replication slot must be opscrew_ and lower-case letters, digits or underscores");
  }
}

/** `cd` into the app's folder, the start of every command. */
function inAppFolder(app: string): string {
  return `cd ${shellQuote(`${APPS_DIR}/${app}`)}`;
}

/** A statement's limit for the commands that change something, in ms. */
const CHANGE_TIMEOUT_MS = 10_000;

/** The promotion's limit, in ms: above `pg_promote`'s own 60 seconds. */
const PROMOTE_TIMEOUT_MS = 90_000;

/**
 * `psql` in the database's container, its script on standard input: unaligned, tuples only, fields
 * split by a zero byte, stopping at the first error, the session bounded by `options`, which come
 * after {@link POSTGRES_SESSION}.
 */
export function psqlCommand(target: ReplicaDatabase, options: string): string {
  checkDatabase(target);
  return `${inAppFolder(target.app)} && docker compose exec -T -e ${shellQuote(`PGOPTIONS=${POSTGRES_SESSION} ${options}`)} ${shellQuote(target.db)} psql -X -q -At -z -v ON_ERROR_STOP=1 -U app -d app`;
}

function sql(target: ReplicaDatabase, timeoutMs: number, statements: string[]): ServerCommand {
  return {
    command: psqlCommand(target, `-c statement_timeout=${timeoutMs}`),
    input: `${statements.join("\n")}\n`,
  };
}

/** Fails the session (psql exits 3) when the database is still in recovery. */
export const NOT_IN_RECOVERY_CHECK =
  "DO $$BEGIN IF pg_is_in_recovery() THEN RAISE EXCEPTION 'the database is still a standby'; END IF; END$$;";

/**
 * On the primary: drops OpsCrew's slot `slot` when it exists and no standby uses it (a standby
 * removed, or a copy to try again). An active slot is left as it is.
 * @throws OpsCrewError `INVALID_INPUT` on a name or slot that fails its check.
 */
export function dropSlot(target: ReplicaDatabase & { slot: string }): ServerCommand {
  checkSlot(target.slot);
  return sql(target, CHANGE_TIMEOUT_MS, [
    `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '${target.slot}' AND NOT active;`,
  ]);
}

/**
 * The standby's copy: on the primary, {@link dropSlot} (a failed copy's slot); then on the
 * standby's server a one-off container of the database's own service that refuses a data folder
 * that is not empty ({@link clearStandby} empties it), runs `pg_basebackup` with the slot and
 * `-R` (it writes `standby.signal` and the connection), and the database started on the copy.
 * The password is read inside the container from its env file, never from a command line. The
 * start recreates the container, so a fenced one's restart policy is the rendered one again.
 * @throws OpsCrewError `INVALID_INPUT` on a name, slot or address that fails its check.
 */
export function copyStandby(copy: StandbyCopy): {
  onPrimary: ServerCommand;
  onStandby: ServerCommand;
} {
  checkDatabase(copy);
  if (!NAME.test(copy.server)) {
    refuse("the standby's server name must be lower-case letters, digits or hyphens");
  }
  checkSlot(copy.slot);
  if (!z.ipv4().safeParse(copy.primary).success || !inPrivateNetworks(copy.primary)) {
    refuse("the primary's address must be a private address inside 10.200.0.0/13");
  }
  const script = [
    `test -z "$(ls -A "$PGDATA")" || { echo "The data folder of ${copy.db} is not empty: clear it first." >&2; exit 3; }`,
    `PGPASSWORD="$OPSCREW_REPLICATOR_PASSWORD" pg_basebackup -h ${copy.primary} -U replicator -D "$PGDATA" -X stream -C -S ${copy.slot} -R --checkpoint=fast -d "application_name=${copy.server}"`,
  ].join("; ");
  const db = shellQuote(copy.db);
  return {
    onPrimary: dropSlot(copy),
    onStandby: {
      command: `${inAppFolder(copy.app)} && docker compose run --rm --no-deps --entrypoint sh ${db} -c ${shellQuote(script)} && docker compose up -d --force-recreate ${db}`,
    },
  };
}

/** What {@link standbyFolder} prints of the standby's data folder. */
export type StandbyFolder = "copy" | "empty" | "other";

/**
 * On the standby's server, read-only: what its data folder holds, in a one-off container of its
 * service (the folder is the `postgres` user's): `copy` when a finished copy left
 * `standby.signal`, `empty`, or `other` (a copy that failed part way, or data of another kind).
 * @throws OpsCrewError `INVALID_INPUT` on a name that fails its check.
 */
export function standbyFolder(target: ReplicaDatabase): ServerCommand {
  checkDatabase(target);
  const script =
    'if [ -f "$PGDATA/standby.signal" ]; then echo copy; elif [ -z "$(ls -A "$PGDATA")" ]; then echo empty; else echo other; fi';
  return {
    command: `${inAppFolder(target.app)} && docker compose run --rm --no-deps -T --entrypoint sh ${shellQuote(target.db)} -c ${shellQuote(script)}`,
  };
}

/**
 * On the standby's server: stops the database and deletes everything in its data folder, in a
 * one-off container of its service (the folder is the `postgres` user's). The rebuild's, run only
 * after its approval with `allowDestroy` and the server's name typed.
 * @throws OpsCrewError `INVALID_INPUT` on a name that fails its check.
 */
export function clearStandby(target: ReplicaDatabase): ServerCommand {
  checkDatabase(target);
  const db = shellQuote(target.db);
  return {
    command: `${inAppFolder(target.app)} && docker compose stop ${db} && docker compose run --rm --no-deps --entrypoint sh ${db} -c ${shellQuote('find "$PGDATA" -mindepth 1 -delete')}`,
  };
}

/**
 * On the old primary: turns the restart off on the database and its pooler (050), then stops both,
 * so neither starts again after a reboot. Containers that don't exist are left alone.
 * @throws OpsCrewError `INVALID_INPUT` on a name that fails its check.
 */
export function fence(target: ReplicaDatabase & { pooler: boolean }): ServerCommand {
  checkDatabase(target);
  const services = [target.db, ...(target.pooler ? [poolerName({ name: target.db })] : [])]
    .map(shellQuote)
    .join(" ");
  return {
    command: `${inAppFolder(target.app)} && ids="$(docker compose ps -aq ${services})" && if [ -n "$ids" ]; then docker update --restart=no $ids && docker stop $ids; fi`,
  };
}

/**
 * On the old primary, read-only: the restart policy of the database's container, which
 * {@link fence} sets to `no` first. Fails without a container.
 * @throws OpsCrewError `INVALID_INPUT` on a name that fails its check.
 */
export function restartPolicy(target: ReplicaDatabase): ServerCommand {
  checkDatabase(target);
  return {
    command: `${inAppFolder(target.app)} && docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$(docker compose ps -aq ${shellQuote(target.db)})"`,
  };
}

/**
 * On the standby: `pg_promote` waiting up to 60 seconds, then fails unless the database left
 * recovery ({@link NOT_IN_RECOVERY_CHECK}). On a database not in recovery it fails too.
 * @throws OpsCrewError `INVALID_INPUT` on a name that fails its check.
 */
export function promote(target: ReplicaDatabase): ServerCommand {
  return sql(target, PROMOTE_TIMEOUT_MS, [
    "SELECT pg_promote(wait => true, wait_seconds => 60);",
    NOT_IN_RECOVERY_CHECK,
  ]);
}

/**
 * On the new primary: takes a transaction id (a standby refuses that), then fails unless the
 * database is out of recovery ({@link NOT_IN_RECOVERY_CHECK}).
 * @throws OpsCrewError `INVALID_INPUT` on a name that fails its check.
 */
export function proveWrite(target: ReplicaDatabase): ServerCommand {
  return sql(target, CHANGE_TIMEOUT_MS, ["SELECT txid_current();", NOT_IN_RECOVERY_CHECK]);
}
