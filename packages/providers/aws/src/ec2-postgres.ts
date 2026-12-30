/**
 * The data jobs of `ec2-ebs-postgres` (feature 114). They are the program that OpsCrew's data task
 * runs at every cloud (`packages/iac-templates/src/data-task/postgres.ts`), which the caller gives:
 * here it runs in the database's own container. A restored copy has no network, so the program
 * reaches it through its socket, in a folder that both containers have.
 */
import { gzipSync } from "node:zlib";
import { AwsProviderError } from "./connector";
import { ALONE, DATA_TASK_MARK, quoted } from "./ec2-data-job";
import { EC2_DB_POSTGRES_ADMIN, EC2_DB_POSTGRES_OWNER, EC2_DB_POSTGRES_RUNTIME } from "./ec2-db";

/** Where PostgreSQL's image has its socket. */
const SOCKET = "/var/run/postgresql";
/** The folder with the copies' sockets, in the folder `data` of the live database's disk. */
const COPIES = ".opscrew-copy";

/** The folder on the machine that a copy's container has its socket in; `dataDir` is the live one. */
export const postgresCopySocketDir = (dataDir: string, slug: string) =>
  `${dataDir}/${COPIES}/${slug}`;

/** One job of the data task; `findCopy` sets `COPY_CTR` to a copy's container, empty for none. */
export function postgresDataTaskScript(input: {
  readonly job: string;
  readonly run: string;
  readonly database: string;
  /** The live container, quoted for a shell. */
  readonly container: string;
  readonly program: string | undefined;
  readonly copy: { readonly find: string; readonly slug: string } | undefined;
  readonly way: string | undefined;
  readonly diskBytes: string | undefined;
}): string {
  const { job, run, copy, program } = input;
  if (program === undefined) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "OpsCrew's AWS package is newer than OpsCrew itself: update both to one version.",
    );
  }
  if (!["look", "check", "copy", "finish", "undo", "open"].includes(job)) {
    throw new AwsProviderError("INVALID_INPUT", `Unsupported ec2-ebs data job "${job}".`);
  }
  const variables = {
    DATA_JOB: job,
    DATA_RUN: run,
    DATA_HOST: SOCKET,
    DATA_PORT: "5432",
    DATA_USER: EC2_DB_POSTGRES_ADMIN,
    DATA_NAME: input.database,
    DATA_OWNER_USER: EC2_DB_POSTGRES_OWNER,
    DATA_APP_USER: EC2_DB_POSTGRES_RUNTIME,
    // The socket asks for none, and the program for something.
    DATA_PASSWORD: "none",
    ...(job === "copy"
      ? { DATA_DISK_BYTES: input.diskBytes ?? "", DATA_WAY: input.way ?? "beside" }
      : {}),
  };
  const flags = Object.entries(variables).map(([name, value]) => `-e ${name}=${quoted(value)}`);
  const lines = [
    "set -euo pipefail",
    `fail() { echo "${DATA_TASK_MARK} failed job=${job} step=start reason=$1 app=unknown"; exit 1; }`,
    ...(job === "look" || job === "check" ? [] : [ALONE]),
    `CTR=${input.container}`,
    // A run that had loaded all of it ends without the copy; any other says that it isn't there.
    "SOURCE=gone.invalid",
  ];
  if (copy !== undefined) {
    lines.push(copy.find);
    lines.push(
      job === "check"
        ? '[ -n "$COPY_CTR" ] || fail unreachable\nCTR="$COPY_CTR"'
        : `[ -z "$COPY_CTR" ] || SOURCE=/var/lib/postgresql/data/${COPIES}/${copy.slug}`,
    );
  }
  // Systems Manager takes a limited length.
  const packed = gzipSync(program, { level: 9 }).toString("base64");
  return [
    ...lines,
    `PROGRAM="$(echo ${packed} | base64 -d | gunzip)"`,
    `docker exec ${flags.join(" ")} -e DATA_SOURCE_HOST="$SOURCE" -e DATA_SOURCE_PORT=5432 "$CTR" sh -c "$PROGRAM"`,
  ].join("\n");
}
