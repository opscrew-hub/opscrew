import type { RemoteExec } from "@opscrew/contracts";
import { HELD_MESSAGE, holdTest, OpsCrewError } from "@opscrew/core";
import {
  appDir,
  extensionsCheck,
  IMAGES,
  LOGINS_LOAD_NOTE,
  loginsCheck,
  loginsLoad,
  loginsLoadNotes,
  shellQuote,
} from "@opscrew/iac-templates";
import { AppNameSchema, postgresExtensions } from "@opscrew/plan-schema";
import { moveTimeoutMs } from "../retarget/server-ops";
import { type RebuildInput, rebuildPaths } from "./postgres-rebuild";
import { PG17_DATA_DIR } from "./postgres-rebuild-host";

/** Identifiers issued by Docker and the approval store, before they enter any command. */
const HEX = /^[0-9a-f]{64}$/;
const ARCHIVE = "/opscrew-archive/source.dump";

/**
 * Rehearse the restore using a consistent logical snapshot of the still-running source. All writes
 * are to a directory created exclusively for this attempt, to the isolated candidate container, or
 * to its fresh data folder. The source's mount, Compose settings and application are never changed.
 * The archive and receipt stay on the operator's server. No row or credential reaches this process.
 */
export function prepareScript(input: RebuildInput, hash: string): string {
  const { plan, change, facts } = input;
  const service = change.service.name;
  if (!HEX.test(hash) || !HEX.test(facts.container) || !/^sha256:[a-f0-9]{64}$/.test(facts.image)) {
    throw new Error("Invalid PostgreSQL rebuild identity.");
  }
  if (!AppNameSchema.safeParse(plan.app.name).success || !/^[a-z][a-z0-9-]*$/.test(service)) {
    throw new Error("Invalid PostgreSQL rebuild app or service name.");
  }
  const paths = rebuildPaths(plan, change.service, facts.layout);
  const extensions = postgresExtensions(change.service);
  const load = loginsLoad({
    host: "localhost",
    file: ARCHIVE,
    setup: true,
    extensions,
    strict: true,
  });
  const verify = `${extensionsCheck(extensions)} && ${loginsCheck()}`;
  // The reader and writer both re-open the archive, which must be an actual file.
  const source = shellQuote(facts.container);
  const image = shellQuote(IMAGES.pgvector.ref);
  const legacy = rebuildPaths(plan, change.service);
  const parent = paths.candidate.slice(0, paths.candidate.lastIndexOf("/"));
  return [
    "set -eu",
    "umask 077",
    "step=source-preflight",
    // The container ID, never a reusable name, authorizes stopping only this run's container.
    'cid=""',
    'on_exit() { status=$?; trap - EXIT HUP INT TERM; if [ -n "$cid" ]; then docker stop -t 30 "$cid" >/dev/null || true; fi; if [ "$status" != 0 ]; then printf "opscrew-rehearsal:%s\\n" "$step" >&2; fi; exit "$status"; }',
    "trap on_exit EXIT",
    "trap 'exit 129' HUP",
    "trap 'exit 130' INT",
    "trap 'exit 143' TERM",

    `cd ${shellQuote(appDir(plan))}`,
    "exec 7>.start.lock",
    "flock -n 7 || { echo 'Another deployment or snapshot owns the application lock.' >&2; exit 1; }",
    `if ${holdTest()}; then echo ${shellQuote(HELD_MESSAGE)} >&2; exit 1; fi`,
    `source_id=${source}`,
    `current="$(docker compose ps --status running -q ${shellQuote(service)})"`,
    '[ -n "$current" ] && [ "$(docker inspect -f \'{{.Id}}\' "$current")" = "$source_id" ] || { echo "The source container has changed. Generate a fresh plan." >&2; exit 1; }',
    `[ "$(docker inspect -f '{{.Image}}' "$source_id")" = ${shellQuote(facts.image)} ] || exit 1`,
    `[ "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "${PG17_DATA_DIR}"}}{{.Type}}:{{.Source}}{{end}}{{end}}' "$source_id")" = ${shellQuote(`bind:${paths.source}`)} ] || exit 1`,
    `[ "$(readlink -f ${shellQuote(parent)})" = ${shellQuote(parent)} ] || { echo 'The data directory resolves elsewhere.' >&2; exit 1; }`,
    `[ -f ${shellQuote(`${service}.env`)} ] && [ ! -L ${shellQuote(`${service}.env`)} ] || exit 1`,
    "step=storage-preflight",
    `candidate=${shellQuote(paths.candidate)}`,
    `archive=${shellQuote(paths.dump)}`,
    '[ ! -e "$candidate" ] && [ ! -L "$candidate" ] && [ ! -e "$archive" ] && [ ! -L "$archive" ] || { echo "The candidate or archive already exists. No existing copy was replaced." >&2; exit 1; }',
    `test -w ${shellQuote(parent)} && test -x ${shellQuote(parent)} || { echo 'opscrew-rehearsal:unwritable-path' >&2; exit 1; }`,
    ...(facts.layout === "private"
      ? [
          `test "$(readlink -f ${shellQuote(legacy.source)})" = ${shellQuote(legacy.source)} || exit 1`,
          `test "$(stat -c '%d:%i:%u:%a' ${shellQuote(parent)})" = ${shellQuote(facts.privateParent ?? "invalid")} || { echo 'opscrew-rehearsal:unwritable-path' >&2; exit 1; }`,
          `test ! -e ${shellQuote(legacy.candidate)} && test ! -L ${shellQuote(legacy.candidate)} && test ! -e ${shellQuote(legacy.dump)} && test ! -L ${shellQuote(legacy.dump)} || exit 1`,
        ]
      : []),
    // Pulling the targeted pinned image can fail with the source untouched.
    "step=image-pull",
    `docker pull --quiet ${image} >/dev/null`,
    "step=allocation",
    'mkdir -m 700 "$candidate"',
    'journal="$candidate/receipt"',
    `printf '%s\\n' ${shellQuote(hash)} "$source_id" > "$candidate/identity"`,
    `name=${shellQuote(`opscrew-pgrebuild-${hash.slice(0, 20)}`)}`,
    'printf "%s\\n" preparing > "$journal"',
    // noclobber keeps paths another program placed here, including a dangling symlink.
    "step=dump",
    '(set -C; docker exec "$source_id" pg_dump -U app --role=app -d app -Fc > "$archive")',
    "step=archive-check",
    'test -s "$archive"',
    'sync -f "$archive"',
    'docker exec -i "$source_id" pg_restore --list < "$archive" > /dev/null',
    'checksum="$(sha256sum "$archive" | cut -d " " -f 1)"',
    'printf "%s\\n" "$checksum" > "$candidate/archive.sha256"',
    "step=candidate-create",
    'mkdir -m 700 "$candidate/data"',
    `cid="$(docker create --name "$name" --label ${shellQuote(`dev.opscrew.postgres-rebuild=${hash}`)} --network none --restart no --env-file ${shellQuote(`${service}.env`)} --mount "type=bind,source=$candidate/data,target=${PG17_DATA_DIR}" --mount "type=bind,source=$archive,target=${ARCHIVE},readonly" ${image})"`,
    'printf "%s\\n" "$cid" > "$candidate/container"',
    "step=candidate-start",
    'docker start "$cid" >/dev/null',
    'tries=0; until docker exec "$cid" pg_isready -q -h 127.0.0.1 -U app -d app; do tries=$((tries + 1)); [ "$tries" -lt 120 ] || { echo "The candidate did not start." >&2; exit 1; }; sleep 1; done',
    "step=restore",
    // Its output can quote data: only what the load left out of the database is shown.
    `notes="$(docker exec "$cid" sh -c ${shellQuote(`export PGPASSWORD="$POSTGRES_PASSWORD" && ${load}`)} 2>&1 >/dev/null)" || { echo 'The isolated candidate could not restore the archive.' >&2; exit 1; }`,
    `printf '%s\\n' "$notes" | grep -E ${shellQuote(LOGINS_LOAD_NOTE)} >&2 || true`,
    "step=verify",
    `docker exec "$cid" sh -c ${shellQuote(verify)} >/dev/null 2>&1 || { echo 'The restored extension or login checks failed.' >&2; exit 1; }`,
    "step=receipt",
    'test "$checksum" = "$(sha256sum "$archive" | cut -d " " -f 1)"',
    'docker stop -t 30 "$cid" >/dev/null',
    'cid=""',
    'printf "%s\\n" prepared > "$candidate/receipt.next"; mv "$candidate/receipt.next" "$journal"; sync -f "$candidate"',
    `printf 'prepared %s %s\\n' ${shellQuote(hash)} "$checksum"`,
  ].join("\n");
}

const steps = {
  "source-preflight": "verifying the deployment lock and source container",
  "storage-preflight": "checking whether the candidate and archive paths are available",
  "image-pull": "pulling the pinned pgvector image",
  allocation: "creating the private candidate directory and identity record",
  dump: "dumping the live database",
  "archive-check": "validating the logical archive",
  "candidate-create": "creating the isolated PostgreSQL container",
  "candidate-start": "starting the isolated PostgreSQL container",
  restore: "restoring the archive into the isolated candidate",
  verify: "checking the restored roles and extensions",
  receipt: "verifying the final checksum and recording the receipt",
} as const;

/** Show only markers generated by the rehearsal shell. Docker and PostgreSQL errors can contain data. */
export function rehearsalFailure(stderr: string, timedOut?: boolean): string {
  const lines = new Set(stderr.split(/\r?\n/));
  if (lines.has("opscrew-rehearsal:unwritable-path"))
    return "The deploy login cannot write to the approved rehearsal folder's parent. Verify its owner and permissions, then generate a fresh plan.";
  const phases = Object.entries(steps).filter(([key]) => lines.has(`opscrew-rehearsal:${key}`));
  if (phases.length === 1)
    return `The isolated PostgreSQL rehearsal stopped while ${phases[0]![1]}.`;
  return timedOut
    ? "The isolated PostgreSQL rehearsal timed out before reporting a verified receipt."
    : "The isolated PostgreSQL rehearsal did not report a verified archive.";
}

/** Rehearses the restore, with each thing it left out of the database given to `leftOut`. */
export async function prepareRebuild(
  remote: RemoteExec,
  input: RebuildInput,
  hash: string,
  leftOut?: (note: string) => void,
): Promise<string> {
  const result = await remote.run("sh -s", {
    input: prepareScript(input, hash) + "\n",
    timeoutMs: Math.max(300_000, moveTimeoutMs(input.facts.sizeBytes) * 3),
  });
  const match = /^prepared ([0-9a-f]{64}) ([0-9a-f]{64})$/.exec(result.stdout.trim());
  if (result.timedOut || result.exitCode !== 0 || match?.[1] !== hash || !match[2]) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${rehearsalFailure(result.stderr, result.timedOut)} The source still serves the app.`,
      {
        hint: `Inspect the candidate receipt in ${rebuildPaths(input.plan, input.change.service, input.facts.layout).candidate} on the server. Generate a fresh read-only plan to check the slot. Retain existing artifacts and keep the source volume with its original image.`,
      },
    );
  }
  if (leftOut) loginsLoadNotes(result.stderr).forEach(leftOut);
  return match[2];
}

/** Read a previous rehearsal only when the receipt, stopped container and archive still agree. */
export async function preparedArchive(
  remote: RemoteExec,
  input: RebuildInput,
  hash: string,
): Promise<string> {
  const paths = rebuildPaths(input.plan, input.change.service, input.facts.layout);
  const source = input.facts.container;
  if (!HEX.test(hash) || !HEX.test(source)) throw new Error("Invalid PostgreSQL rebuild identity.");
  const script = [
    "set -eu",
    `p=${shellQuote(paths.candidate)}`,
    `archive=${shellQuote(paths.dump)}`,
    'uid="$(id -u)"',
    'test "$(readlink -f "$p")" = "$p" && test "$(stat -c "%u:%a" "$p")" = "$uid:700" || exit 1',
    'for f in "$p/receipt" "$p/identity" "$p/container" "$p/archive.sha256" "$archive"; do',
    '  test -f "$f" && test ! -L "$f" && test "$(stat -c "%u:%a:%h" "$f")" = "$uid:600:1" || exit 1',
    "done",
    'test "$(cat "$p/receipt")" = prepared',
    `test "$(cat "$p/identity")" = "$(printf '%s\\n' ${shellQuote(hash)} ${shellQuote(source)})"`,
    'cid="$(cat "$p/container")"; digest="$(cat "$p/archive.sha256")"',
    'for hex in "$cid" "$digest"; do test "${#hex}" = 64 || exit 1; case "$hex" in (*[!0-9a-f]*) exit 1;; esac; done',
    `test "$(docker inspect -f '{{.Id}} {{.State.Status}} {{.HostConfig.NetworkMode}} {{.Config.Image}} {{index .Config.Labels "dev.opscrew.postgres-rebuild"}}' "$cid")" = "$cid exited none ${IMAGES.pgvector.ref} ${hash}"`,
    `test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "${PG17_DATA_DIR}"}}{{.Type}}:{{.Source}}:{{.RW}}{{end}}{{end}}' "$cid")" = "bind:$p/data:true"`,
    `test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "${ARCHIVE}"}}{{.Type}}:{{.Source}}:{{.RW}}{{end}}{{end}}' "$cid")" = "bind:$archive:false"`,
    'test "$(sha256sum "$archive" | cut -d " " -f 1)" = "$digest"',
    'printf "%s\\n" "$digest"',
  ].join("\n");
  const result = await remote.run("sh -s", {
    input: script + "\n",
    timeoutMs: Math.max(120_000, moveTimeoutMs(input.facts.sizeBytes)),
  });
  const checksum = result.stdout.trim();
  if (result.timedOut || result.exitCode !== 0 || !HEX.test(checksum)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The previous PostgreSQL rehearsal could not be verified. Check the protected receipt, isolated container and archive on the server before continuing.",
    );
  }
  return checksum;
}
