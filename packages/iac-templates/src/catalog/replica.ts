/**
 * A PostgreSQL standby on a second server of the app's private network (057, plan 14.–18.): the
 * settings both servers' `<db>` run with, the `pg_hba.conf` OpsCrew renders for them, the
 * `replicator` login the primary's setup makes, and the rule the deploy starts the standby by.
 *
 * Both servers run the same service: a promoted standby becomes the primary without a recreate,
 * and the old primary's server already has the standby's rendering. What tells them apart is the
 * data folder: the standby's holds `standby.signal`, which the copy (`pg_basebackup -R`) writes.
 */
import { POSTGRES_LOGGING_OFF, POSTGRES_NO_TRANSACTION_LIMIT } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  type PlanService,
  poolerName,
  postgresPooler,
  type Replica,
} from "@opscrew/plan-schema";
import { standbysOn } from "../runtime/move";
import { privateAddress } from "../runtime/network";
import { shellQuote } from "../runtime/services";
import { planFilePath } from "../workflow/shared";
import type { ServiceInitStep } from "../workflow/switch";
import { SESSION_OPTIONS } from "./postgres-extensions";
import type { GeneratedSecret, ServiceConfigFile } from "./types";

/** The login a standby copies and streams with: replication only, no database rights. */
export const REPLICATOR = "replicator";

/** The generated secret of {@link REPLICATOR}'s password, kept with the database's others. */
export const REPLICATOR_SECRET: GeneratedSecret = { name: "replicator-password", format: "hex32" };

/** The database container's variable with {@link REPLICATOR}'s password, on both servers. */
export const REPLICATOR_PASSWORD_ENV = "OPSCREW_REPLICATOR_PASSWORD";

/** The most changes, in GB, the primary keeps for its standby when the plan gives none. */
export const DEFAULT_MAX_SLOT_WAL_KEEP_GB = 10;

/** Where the rendered `pg_hba.conf` is mounted in both servers' containers (`hba_file`). */
export const HBA_FILE = "/etc/opscrew/pg_hba.conf";

/** PostgreSQL's data folder in the image (the catalog's `dataDir`), where the copy writes. */
const DATA_DIR = "/var/lib/postgresql/data";

/**
 * The active lines of the `pg_hba.conf` the pinned image generates on a new data folder, in its
 * order: initdb's trust for the socket and the loopback addresses (also for replication), then the
 * line the image's entrypoint appends for every other address (`POSTGRES_HOST_AUTH_METHOD`).
 */
const IMAGE_HBA_RULES = [
  "local   all             all                                     trust",
  "host    all             all             127.0.0.1/32            trust",
  "host    all             all             ::1/128                 trust",
  "local   replication     all                                     trust",
  "host    replication     all             127.0.0.1/32            trust",
  "host    replication     all             ::1/128                 trust",
  "host all all all scram-sha-256",
];

/**
 * The command both servers' `<db>` run with a standby: replication on, the hints `pg_rewind` needs
 * later, the slot's cap (`maxSlotWalKeepGb`, else {@link DEFAULT_MAX_SLOT_WAL_KEEP_GB}), and
 * OpsCrew's {@link HBA_FILE}. `postgres` first, so the image's entrypoint still runs.
 */
export function replicaCommand(replica: Replica): string[] {
  const cap = replica.maxSlotWalKeepGb ?? DEFAULT_MAX_SLOT_WAL_KEEP_GB;
  return [
    "postgres",
    ...["-c", "wal_level=replica"],
    ...["-c", "wal_log_hints=on"],
    ...["-c", `max_slot_wal_keep_size=${cap}GB`],
    ...["-c", `hba_file=${HBA_FILE}`],
  ];
}

/**
 * The command of a database whose standby was on the app's server that is lost for good (105): the
 * plan has no standby for it any more, but its slot stays until `opscrew provision` drops it after
 * the move, and without a cap it would keep every change until the disk is full. Nothing for any
 * other database, which runs with the image's own command.
 */
export function lostStandbyCommand(
  plan: Pick<DeployPlan, "deployment" | "retarget">,
  service: Pick<PlanService, "name">,
): string[] | undefined {
  const record = plan.deployment.replicas?.[service.name];
  if (plan.retarget?.lost === undefined || record === undefined) return undefined;
  if (record.fencedAt !== undefined) return undefined;
  return ["postgres", "-c", `max_slot_wal_keep_size=${DEFAULT_MAX_SLOT_WAL_KEEP_GB}GB`];
}

/**
 * The `pg_hba.conf` of `service` and its standby, the same on both servers: the image's own rules,
 * then {@link REPLICATOR}'s replication login from each server's private address, the lower address
 * first. The order follows the addresses, not the roles, so a promotion, which swaps the primary's
 * and the standby's servers, leaves the file as it was and recreates neither container.
 */
export function hbaFile(
  plan: DeployPlan,
  service: PlanService,
  replica: Replica,
): ServiceConfigFile {
  const addresses = [service.server ?? APP_SERVER, replica.server]
    .map((server) => privateAddress(plan, server))
    .sort((a, b) => ipv4Number(a) - ipv4Number(b));
  return {
    name: "pg_hba.conf",
    target: HBA_FILE,
    content: [
      `# Generated by OpsCrew from ${planFilePath(plan)}; \`opscrew provision\` regenerates it.`,
      "# The image's own rules, then the standby's replication login from each server's private address.",
      ...IMAGE_HBA_RULES,
      ...addresses.map((address) => `host replication ${REPLICATOR} ${address}/32 scram-sha-256`),
      "",
    ].join("\n"),
  };
}

/** An IPv4 address (the network's, `z.ipv4()`) as a number, for its order. */
function ipv4Number(address: string): number {
  return address.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

/** psql as the image's superuser `app` over the container's socket, stopping at the first error. */
const PSQL = `${SESSION_OPTIONS} psql -X -q -v ON_ERROR_STOP=1 -U app -d app`;

/**
 * The primary's one-time setup step for its standby (plan 18.), over the container's socket: its
 * check passes once {@link REPLICATOR} logs in with the replication right and nothing more; its
 * run creates it with its password from {@link REPLICATOR_PASSWORD_ENV}, the statement kept out of
 * the server's log, and stops when a role of that name exists with other rights. `service` is the
 * database's service, which the refusal names.
 */
export function replicatorSetup(service: PlanService): ServiceInitStep {
  const check = `SELECT EXISTS (SELECT FROM pg_roles WHERE rolname = '${REPLICATOR}' AND rolcanlogin AND rolreplication AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls));`;
  const run = [
    POSTGRES_NO_TRANSACTION_LIMIT,
    "BEGIN;",
    ...POSTGRES_LOGGING_OFF,
    "DO $$",
    "BEGIN",
    `  IF EXISTS (SELECT FROM pg_roles WHERE rolname = '${REPLICATOR}') THEN RAISE EXCEPTION 'The role ${REPLICATOR} already exists in ${service.name} with other rights than OpsCrew gives it. Drop or rename it, then deploy again.'; END IF;`,
    "END $$;",
    `\\getenv password ${REPLICATOR_PASSWORD_ENV}`,
    `CREATE ROLE ${REPLICATOR} LOGIN REPLICATION NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD :'password';`,
    "COMMIT;",
  ];
  return {
    service: service.name,
    check: [
      "sh",
      "-c",
      `[ "$(printf '%s\\n' ${shellQuote(`${POSTGRES_NO_TRANSACTION_LIMIT}\n${check}`)} | ${PSQL} -At)" = t ]`,
    ],
    run: ["sh", "-c", `printf '%s\\n' ${shellQuote(run.join("\n"))} | ${PSQL}`],
  };
}

/**
 * The deploy's rule for the standbys on `server` (plan 14.), as POSIX sh lines in the app's folder
 * there, after its other services started: each standby's `<db>` (and its pooler) starts, with its
 * restart policy back on, only when its data folder holds `standby.signal`: a one-off of the same
 * image prints `copy` then, and `none` when that file is missing, and the standby stays stopped
 * with its restart off, so an empty folder never becomes a second primary and a fenced old primary
 * never comes back. Any other outcome is Compose's own failure (a pull, a full disk, an address in
 * use; Compose exits 1 for those too), so the step fails with its error and the standby stays as
 * it was. None without standbys.
 */
export function standbyStart(plan: DeployPlan, server: string): string[] {
  const where = server === APP_SERVER ? "the app's server" : `the server ${server}`;
  return standbysOn(plan, server).flatMap((service) => {
    const names = [service.name, ...(postgresPooler(service) ? [poolerName(service)] : [])].join(
      " ",
    );
    const stopped = `The standby ${service.name} on ${where} holds no copy of its primary (no standby.signal in its data folder), so OpsCrew keeps it stopped. opscrew provision copies it; after a promotion, npx opscrew db replica rebuild does.`;
    const unchecked = `OpsCrew could not check whether the standby ${service.name} on ${where} holds a copy of its primary: docker compose run failed or gave no answer (above), so OpsCrew left it as it was. Fix the cause (the image's pull, the server's disk), then run the deploy again.`;
    const check = `if [ -f ${DATA_DIR}/standby.signal ]; then echo copy; else echo none; fi`;
    return [
      `ids="$(docker compose ps -aq ${names})"`,
      // Only the one-off's answer on its standard output tells the folder: Compose exits 1 for its
      // own failures too (a pull, a full disk), which stop the step and change nothing.
      'run_log="$(mktemp)"',
      `answer="$(docker compose run --rm --no-deps -T --entrypoint sh ${service.name} -c ${shellQuote(check)} 2> "$run_log" < /dev/null)" && run_status=0 || run_status=$?`,
      'if [ "$run_status" -ne 0 ] || { [ "$answer" != copy ] && [ "$answer" != none ]; }; then',
      '  cat "$run_log" >&2',
      '  rm -f "$run_log"',
      `  echo ${shellQuote(unchecked)} >&2`,
      '  if [ "$run_status" -eq 0 ]; then run_status=1; fi',
      '  exit "$run_status"',
      "fi",
      'rm -f "$run_log"',
      'if [ "$answer" = copy ]; then',
      '  if [ -n "$ids" ]; then docker update --restart=unless-stopped $ids > /dev/null; fi',
      `  docker compose up -d --no-deps --wait ${names}`,
      // A standby that came up without its published port (the port repair never recreates one).
      `  if ! docker compose port ${service.name} 5432 > /dev/null 2>&1; then docker compose up -d --no-deps --force-recreate --wait ${names}; fi`,
      "else",
      `  echo ${shellQuote(stopped)}`,
      '  if [ -n "$ids" ]; then docker update --restart=no $ids > /dev/null; fi',
      `  docker compose stop ${names}`,
      "fi",
    ];
  });
}
