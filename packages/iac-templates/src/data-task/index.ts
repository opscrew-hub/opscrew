/**
 * The data task (feature 104, plan.md decision 1): the program that one container runs inside a cloud
 * app's network to look at its managed database or to move data into it. The clouds' packages put it
 * in a task that starts only when OpsCrew starts it; `@opscrew/agents` reads what it prints.
 *
 * Its settings are variables. Only the first is a secret, and it comes from the cloud's store:
 *
 * - `DATA_PASSWORD`: the password of `DATA_USER`, on both databases of a copy;
 * - `DATA_JOB`: `look` says how far a run came and how large the databases are; `check` reads all of
 *   every database; `copy` puts `DATA_SOURCE_HOST`'s in the place of
 *   the live one; `dump` writes the live one to `DATA_FILE`, and `load` puts such a file in its place;
 *   after a copy or a load, `finish` drops what was kept for the way back, and `undo` goes back to it
 *   (its `back=no` says that there was nothing to go back to);
 * - `DATA_RUN`: whose copy or load it is; the same one again goes on where it was cut;
 * - `DATA_HOST`, `DATA_PORT`, `DATA_USER`, `DATA_NAME`: the live database;
 * - `DATA_SOURCE_HOST`, `DATA_SOURCE_PORT`: the one a copy reads;
 * - `DATA_DISK_BYTES`: the size of the live database's disk, which SQL can't tell;
 * - `DATA_SOURCE_BYTES`, `DATA_SHA256`: a loaded file's size as a database, and its checksum;
 * - `DATA_WAY`: `beside`, or `in-place` where the disk has no room for both (PostgreSQL alone);
 * - `DATA_OWNERS`: `drop` for data from a server with other users.
 *
 * Each line it prints for OpsCrew starts with {@link DATA_TASK_MARK}; the last is `done …` or
 * `failed job=… step=… reason=… app=in|out|unknown …`, where `app=out` means that the app can't reach
 * its database until another run ends well, and `app=unknown` that the task didn't get to see it.
 */
import { IMAGES } from "../pins";
import { DATA_TASK_MARK, stripShellComments } from "./common";
import { MONGODB_SCRIPT } from "./mongodb";
import { EMPTY_MYSQL_DUMP, MYSQL_SCRIPT } from "./mysql";
import { POSTGRES_ROLES_SCRIPT, POSTGRES_SCRIPT } from "./postgres";

export { DATA_TASK_MARK, EMPTY_MYSQL_DUMP };

export type DataTaskEngine = "postgres" | "mysql" | "mongodb";

/**
 * Brings the file of a load from the bucket, or takes a dump's there: `sh -c <this> - fetch|store`
 * in rclone's image, whose remote the cloud's package sets, with the folder in `DATA_REMOTE`.
 * PostgreSQL's image has no program that can write to a bucket.
 */
export const DATA_TASK_TRANSFER_SCRIPT = `set -u
case "$1-$DATA_JOB" in fetch-load | store-dump) ;; *) exit 0 ;; esac
case "$DATA_FILE" in "" | .* | *[!A-Za-z0-9._-]*) exit 1 ;; esac
file="$DATA_DIR/$DATA_FILE"
if [ "$1" = fetch ]; then set -- "$DATA_REMOTE/$DATA_FILE" "$file"; else set -- "$file" "$DATA_REMOTE/$DATA_FILE"; fi
error=$(rclone copyto --retries 3 "$1" "$2" 2>&1) && exit 0
word=$(printf %s "$error" | grep -oE 'AccessDenied|Forbidden|NoSuchBucket|NoSuchKey|not found|no space left' | head -n 1 | tr ' ' '-')
if [ "$DATA_JOB" = dump ]; then app=in; else app=unknown; fi
echo "${DATA_TASK_MARK} failed job=$DATA_JOB step=bucket reason=bucket app=$app answer=\${word:-error}"
exit 1
`;

/** An image by its digest alone, with its registry's name: not every cloud takes a tag beside it. */
function byDigest(ref: string): string {
  const [name = "", digest = ""] = ref.split("@");
  const bare = name.replace(/:[^:/]+$/, "");
  return `docker.io/${bare.includes("/") ? bare : `library/${bare}`}@${digest}`;
}

/** What runs the program that puts an app's files back inside its network, on Azure. */
export const FILES_TASK_IMAGE = byDigest(IMAGES.nodeAlpine.ref);

/** What the clouds' packages run for a database of `engine`. */
export function dataTask(engine: DataTaskEngine, options?: { readonly roles?: boolean }) {
  return {
    engine,
    // The catalog's own: its programs read the databases of older versions too.
    image: byDigest(IMAGES[engine].ref),
    // Without its comments, which count against what a cloud takes for a task's definition.
    script: stripShellComments(
      engine === "postgres"
        ? options?.roles === true
          ? POSTGRES_ROLES_SCRIPT
          : POSTGRES_SCRIPT
        : engine === "mysql"
          ? MYSQL_SCRIPT
          : MONGODB_SCRIPT,
    ),
    transferImage: byDigest(IMAGES.rclone.ref),
    transferScript: DATA_TASK_TRANSFER_SCRIPT,
  };
}
