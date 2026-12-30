/**
 * What the data jobs on an `ec2-ebs-*` database machine share (feature 114): the word their lines
 * start with, and that two of them never change the database at once.
 */

/** The first word of each line a job prints for OpsCrew, as in `@opscrew/iac-templates`. */
export const DATA_TASK_MARK = "opscrew-data";

const LOCK = '"${EC2_DB_LOCK_FILE:-/run/lock/opscrew-db-task}"';

/** Stops when another job is at work, even one whose wait was given up. Needs a `fail`. */
export const ALONE = `exec 9>${LOCK}
flock -n 9 || fail other-job`;

/** Prints `busy` while a job that changes the database is at work. */
export const BUSY = `[ ! -e ${LOCK} ] || flock -n ${LOCK} true || echo busy`;

export const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
