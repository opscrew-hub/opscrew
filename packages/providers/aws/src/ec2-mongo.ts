/**
 * The shell programs of `ec2-ebs-mongodb` (feature 114, Wave 4, T11413): MongoDB in a container on a
 * private machine of its own, which OpsCrew reaches with SSM Run Command.
 *
 * There is no root password anywhere. The container's first start makes one administrator,
 * `CN=opscrew-local-admin`, who signs in with a client certificate that only the database machine
 * has; that also closes MongoDB's localhost exception. All programs here sign in as that one.
 *
 * The server is a replica set of one member, as on a server of the user's own, because transactions
 * need one. The member goes by a name that only its own container knows, so neither a restart nor a
 * new machine with another address makes it a stranger to its own set; clients therefore connect
 * with `directConnection=true` instead of asking the set for addresses.
 */
import {
  kernelNumber,
  MONGODB_REFUSED_KERNELS,
  MONGODB_REFUSED_KERNELS_TEXT,
  MONGODB_REPLICA_SET,
  mongodbInitiate,
} from "@opscrew/plan-schema";
import { AwsProviderError } from "./connector";
import { ALONE, DATA_TASK_MARK, quoted } from "./ec2-data-job";

/** The app's login, and its rights: on its own database alone. */
const APP_USER = "opscrew";
const rolesJs = (database: string) =>
  `[{ role: "readWrite", db: "${database}" }, { role: "dbAdmin", db: "${database}" }]`;

const CERTIFICATES = "/etc/opscrew-tls";
const MEMBER = "opscrew-db";
/** Where the image looks for what its first start runs. */
export const MONGO_SETUP_FILE = "/docker-entrypoint-initdb.d/01-local-admin.js";
/** What `docker run` gets for it, and what its `mongod` gets. */
export const MONGO_RUN_OPTIONS = `--add-host ${MEMBER}:127.0.0.1`;
export const MONGO_SERVER_OPTIONS = `--replSet ${MONGODB_REPLICA_SET} --keyFile ${CERTIFICATES}/keyfile`;
/**
 * What the container's first start does, before anyone else can connect. The image starts its setup
 * server as a member too, so there is no administrator before there is a set. It goes on where an
 * earlier start of it was cut ({@link mongoFinishSetup}).
 */
export const MONGO_SETUP_JS = [
  `if (db.hello().setName === undefined) ${mongodbInitiate(`${MEMBER}:27017`)};`,
  "for (let i = 0; i < 120 && !db.hello().isWritablePrimary; i++) sleep(500);",
  'const made = db.getSiblingDB("$external").runCommand({',
  '  createUser: "CN=opscrew-local-admin",',
  '  roles: [{ role: "root", db: "admin" }]',
  "});",
  "if (made.ok !== 1) throw new Error(made.errmsg);",
].join("\n");
/**
 * A restored disk's server, alone: it reads the disk as the set's member left it. A member's last
 * writes are only in its oplog until the next checkpoint, up to a minute later, and a server that
 * starts without its set skips them unless it is told to read them; it takes no writes then.
 */
export const MONGO_COPY_OPTIONS =
  "--noauth --setParameter ttlMonitorEnabled=false --setParameter recoverFromOplogAsStandalone=true";
const X509 = "--authenticationDatabase '$external' --authenticationMechanism MONGODB-X509";
/** How mongosh signs in as the administrator, and how MongoDB's tools do, which have older names. */
const SHELL_LOGIN = `--tls --tlsCAFile ${CERTIFICATES}/ca.crt --tlsCertificateKeyFile ${CERTIFICATES}/admin.pem --tlsAllowInvalidHostnames ${X509}`;
const TOOLS_LOGIN = `--ssl --sslCAFile ${CERTIFICATES}/ca.crt --sslPEMKeyFile ${CERTIFICATES}/admin.pem --sslAllowInvalidHostnames ${X509}`;

/**
 * Stops where MongoDB would refuse to start, before anything is set up. MongoDB reads Ubuntu's 7.0
 * kernels by the version they come from, in `/proc/version_signature`, so this does too.
 * `OPSCREW_KERNEL_RELEASE` and `OPSCREW_VERSION_SIGNATURE` stand in for the machine's in tests.
 *
 * A machine's first-boot program runs once, so a restart alone wouldn't set the database up:
 * `cloud-init clean` makes it run again.
 */
export const MONGO_KERNEL_CHECK_SH = [
  'KREL="${OPSCREW_KERNEL_RELEASE:-$(uname -r)}"',
  'KVER="$KREL"',
  'case "$KREL" in 7.0.*)',
  '  KSIG="${OPSCREW_VERSION_SIGNATURE-$(cat /proc/version_signature 2>/dev/null || true)}"',
  '  case "$KSIG" in "Ubuntu "*) KVER="${KSIG##* }" ;; esac ;;',
  "esac",
  `KNUM="$(printf '%s\\n' "$KVER" | sed -nE 's/^[[:space:]]*([0-9]+)[.]([0-9]+)[.]([0-9]+).*/\\1 \\2 \\3/p' | awk '{ print $1 * 1000000 + $2 * 1000 + $3 }')"`,
  `if [ -n "$KNUM" ] && [ "$KNUM" -ge ${kernelNumber(MONGODB_REFUSED_KERNELS.first)} ] && [ "$KNUM" -le ${kernelNumber(MONGODB_REFUSED_KERNELS.last)} ]; then`,
  `  echo "The database machine runs the Linux kernel $KREL. MongoDB doesn't start on ${MONGODB_REFUSED_KERNELS_TEXT}, so the database isn't set up. Open the machine in AWS Session Manager and run: sudo apt-get update && sudo apt-get -y full-upgrade && sudo cloud-init clean --reboot. It restarts on the newer kernel and sets the database up; then run opscrew provision again." >&2`,
  "  exit 1",
  "fi",
].join("\n");

/**
 * Whether the container's MongoDB is up for good and takes writes: the administrator signs in, and
 * signing in is asked for. The entrypoint's own first server answers too, but asks nobody to sign
 * in.
 */
export const mongoReadyCheck = (container: string) =>
  `docker exec ${container} mongosh --quiet ${SHELL_LOGIN} --eval 'quit(db.adminCommand({ getCmdLineOpts: 1 }).parsed.security?.authorization === "enabled" && db.hello().isWritablePrimary ? 0 : 1)' >/dev/null 2>&1`;

/**
 * Finishes a first start that was cut before there was an administrator. The image runs its setup
 * only on an empty disk, so the server is up by now, asks everyone to sign in and knows nobody. As
 * long as it has no user, MongoDB lets a client in its own container, and no other, make the first
 * one and the set. Does nothing while the image's own setup is still at work, whose server asks
 * nobody to sign in, and nothing once there is an administrator.
 */
export const mongoFinishSetup = (container: string) =>
  `docker exec ${container} mongosh --quiet --tls --tlsCAFile ${CERTIFICATES}/ca.crt --tlsAllowInvalidHostnames --eval '${[
    "const refused = (command) => { try { db.adminCommand(command); } catch (error) { return error.code === 13; } return false; };",
    "if (!refused({ getCmdLineOpts: 1 }) || refused({ replSetGetStatus: 1 })) quit(1);",
    `load("${MONGO_SETUP_FILE}");`,
  ].join(" ")}' >/dev/null 2>&1`;

/** What the user can do when the server's first start doesn't end. */
export const MONGO_NOT_READY =
  "Open the machine in AWS Session Manager and look at: sudo docker logs --tail 50 opscrew-db. To run the setup again, which goes on where it stopped and deletes no data: sudo cloud-init clean --reboot. Then run opscrew provision again.";

/**
 * Makes the app's login with the password in `NEW_PW`, or gives it that password. Its rights are
 * set only when it is made: a restore that hasn't ended may have taken them, and only that one gives
 * them back.
 */
export const mongoPasswordCommand = (container: string, database: string) =>
  [
    `docker exec -i -e NEW_PW -e DB_USER ${container} mongosh --quiet ${SHELL_LOGIN} --eval '`,
    'const admin = db.getSiblingDB("admin");',
    "const user = process.env.DB_USER;",
    "const pwd = process.env.NEW_PW;",
    `if (admin.getUser(user) === null) admin.createUser({ user, pwd, roles: ${rolesJs(database)} });`,
    "else admin.updateUser(user, { pwd });",
    "' >/dev/null",
  ].join("\n");

/** What every program below starts with: `$1` of `admin` and `copied` is JavaScript. */
function start(input: {
  readonly job: string;
  readonly run: string;
  readonly database: string;
  readonly container: string;
}): string {
  const { job, run, database, container } = input;
  return `set -euo pipefail
export DATA_RUN=${quoted(run)} DATA_AT=-
STEP=look
COPY_CTR=
admin() { docker exec -e DATA_RUN -e DATA_AT ${container} mongosh --quiet ${SHELL_LOGIN} --eval "$JS$1"; }
copied() { docker exec "$COPY_CTR" mongosh --quiet --eval "$JS$1"; }
JS='
const app = db.getSiblingDB("${database}");
const users = db.getSiblingDB("admin");
const kept = app.getCollection("_opscrew_restore_state");
const reaches = () => {
  const user = users.getUser("${APP_USER}");
  if (user === null) throw new Error("the app has no login yet");
  return user.roles.some((one) => one.role === "readWrite" && one.db === "${database}") ? "in" : "out";
};
const open = (roles, wanted) => {
  users.updateUser("${APP_USER}", { roles });
  if (reaches() !== wanted) throw new Error("the rights of the app did not change");
};
const state = () => {
  const doc = kept.findOne({ _id: "opscrew" });
  return doc === null ? "- -" : doc.run + " " + doc.at;
};
'
# Stops with the word $1. Whether the app reaches its database is asked, never supposed.
fail() {
  APP="$(admin 'print(reaches());' 2>/dev/null | tail -n 1)" || APP=unknown
  case "$APP" in in | out) ;; *) APP=unknown ;; esac
  echo "${DATA_TASK_MARK} failed job=${job} step=$STEP reason=$1 app=$APP"
  exit 1
}
# "<a collection's name, hashed> <its documents>" for each, as $1 (admin or copied) finds them, and
# "expiring" behind it where MongoDB deletes documents by their age.
counts() {
  "$1" '
  const crypto = require("node:crypto");
  for (const { name, options } of app.getCollectionInfos({ type: { $in: ["collection", "timeseries"] } })) {
    if (name.startsWith("system.") || name === kept.getName()) continue;
    const expires = [options, ...app.getCollection(name).getIndexes()].some((one) => one?.expireAfterSeconds !== undefined);
    print(crypto.createHash("sha256").update(name).digest("hex") + " " + app.getCollection(name).countDocuments({}) + (expires ? " expiring" : ""));
  }' | sort
}
# Without how many of those there are: one that has expired goes at any time.
lasting() { printf '%s\\n' "$1" | sed 's/ [0-9]* expiring$/ expiring/'; }
totals() { printf '%s\\n' "$1" | awk 'NF { n++; rows += $2 } END { printf "tables=%d rows=%.0f", n, rows }'; }
WAS="$(admin 'print(state());' | tail -n 1)" || fail error
case "$WAS" in "- -" | *" emptied" | *" ready") ;; *) fail error ;; esac`;
}

const OPEN_APP = (database: string) => `admin 'open(${rolesJs(database)}, "in");' >/dev/null`;

/**
 * One job of the data task. MongoDB can't rename a database, so a copy takes the app's rights away,
 * empties its database, loads the copy's data in its place, compares both, and only then gives the
 * rights back: after a load that failed the app stays out until the same run, started again, has
 * ended it. How far a run came is in the collection `_opscrew_restore_state`, as in the data task for
 * MongoDB Atlas (`packages/iac-templates/src/data-task/mongodb.ts`).
 *
 * `findCopy` sets `COPY_CTR` to the restored copy's container; `undefined` when the job names none.
 */
export function mongoDataTaskScript(input: {
  readonly job: string;
  readonly run: string;
  readonly database: string;
  /** The live container, quoted for a shell. */
  readonly container: string;
  readonly findCopy: string | undefined;
}): string {
  const { job, database, findCopy } = input;
  const begin = start(input);
  const say = (text: string) => `echo "${DATA_TASK_MARK} ${text}"`;
  switch (job) {
    case "look":
      return `${begin}
APP="$(admin 'print(reaches());' | tail -n 1)" || fail error
BYTES="$(admin 'const s = app.stats(1); print(Math.round((s.dataSize || 0) + (s.indexSize || 0)));' | tail -n 1)" || fail error
case "$WAS" in
  "- -") ${say("done job=look run=- at=- app=$APP back=yes free=yes bytes=$BYTES others=0")} ;;
  *" emptied") ${say("done job=look run=${WAS% *} at=part app=$APP back=no free=yes bytes=$BYTES others=0")} ;;
  *) ${say("done job=look run=${WAS% *} at=loaded app=$APP back=no free=no bytes=$BYTES others=0")} ;;
esac`;
    case "check":
      return findCopy === undefined
        ? `${begin}
case "$WAS" in *" emptied") fail unfinished ;; esac
STEP=read
READ="$(counts admin)" || fail error
docker exec ${input.container} mongodump ${TOOLS_LOGIN} --db=${database} --archive --quiet >/dev/null || fail error
${say(`count of=live database=${database} $(totals "$READ")`)}
${say('done job=check databases=1 $(totals "$READ")')}`
        : `${begin}
STEP=read
${findCopy}
WAS="$(copied 'print(state());' | tail -n 1)" || fail error
case "$WAS" in *" emptied") fail unfinished ;; esac
READ="$(counts copied)" || fail error
docker exec "$COPY_CTR" mongodump --db=${database} --archive --quiet >/dev/null || fail error
${say(`count of=live database=${database} $(totals "$READ")`)}
${say('done job=check databases=1 $(totals "$READ")')}`;
    case "copy":
      return `${begin}
${ALONE}
case "$WAS" in
  "$DATA_RUN ready")
    # An earlier start of this run loaded all of it.
    STEP=open
    ${OPEN_APP(database)} || fail permission
    NOW="$(counts admin)" || fail error
    ${say('done job=copy $(totals "$NOW")')}
    exit 0 ;;
  *" ready") fail other-run ;;
esac
STEP=source
${findCopy ?? "fail unreachable"}
case "$(copied 'print(state());' | tail -n 1)" in "- -" | *" ready") ;; *" emptied") fail unfinished-source ;; *) fail error ;; esac
BYTES="$(copied 'const s = app.stats(1); print(Math.round((s.dataSize || 0) + (s.indexSize || 0)));' | tail -n 1)" || fail error
SOURCE="$(counts copied)" || fail error
[ -n "$SOURCE" ] || fail no-database
${say('count of=source $(totals "$SOURCE") bytes=$BYTES')}
# Reads all of it once before the app's own goes.
STEP=read
docker exec "$COPY_CTR" mongodump --db=${database} --archive --quiet >/dev/null || fail error
STEP=lock
if ! admin 'open([], "out");' >/dev/null; then
  # The app's data is whole, unless an earlier run emptied it.
  [ "$WAS" != "- -" ] || ${OPEN_APP(database)} || true
  fail permission
fi
STEP=load
${say("step load")}
export DATA_AT=emptied
if ! admin 'kept.replaceOne({ _id: "opscrew" }, { run: process.env.DATA_RUN, at: process.env.DATA_AT }, { upsert: true, writeConcern: { w: 1, j: true } });' >/dev/null; then
  [ "$WAS" != "- -" ] || ${OPEN_APP(database)} || true
  fail error
fi
# All of it: --drop only replaces the collections that the copy has too.
admin 'for (const { name } of app.getCollectionInfos()) if (!name.startsWith("system.") && name !== kept.getName()) app.getCollection(name).drop();' >/dev/null || fail error
docker exec "$COPY_CTR" mongodump --db=${database} --archive --quiet | docker exec -i ${input.container} mongorestore ${TOOLS_LOGIN} --drop --archive --quiet --nsInclude=${quoted(`${database}.*`)} --nsExclude=${database}._opscrew_restore_state || fail error
STEP=compare
NOW="$(counts admin)" || fail error
[ "$(lasting "$NOW")" = "$(lasting "$SOURCE")" ] || fail other-counts
STEP=open
export DATA_AT=ready
admin 'kept.updateOne({ _id: "opscrew" }, { $set: { at: process.env.DATA_AT } }, { writeConcern: { w: 1, j: true } });' >/dev/null || fail error
${OPEN_APP(database)} || fail permission
${say('count of=live $(totals "$NOW")')}
${say('done job=copy $(totals "$NOW")')}`;
    case "finish":
      return `${begin}
${ALONE}
STEP=finish
case "$WAS" in
  "- -") ;;
  "$DATA_RUN ready")
    ${OPEN_APP(database)} || fail permission
    admin 'kept.drop();' >/dev/null || fail error ;;
  "$DATA_RUN "*) fail unfinished ;;
  *) fail other-run ;;
esac
${say("done job=finish")}`;
    case "undo":
      return `${begin}
${ALONE}
STEP=undo
case "$WAS" in
  # A run that was cut before it changed any data may have closed the database.
  "- -") ${OPEN_APP(database)} || fail permission ;;
  "$DATA_RUN "*) fail no-way-back ;;
  *) fail other-run ;;
esac
${say("done job=undo back=no")}`;
    default:
      throw new AwsProviderError("INVALID_INPUT", `Unsupported ec2-ebs data job "${job}".`);
  }
}
