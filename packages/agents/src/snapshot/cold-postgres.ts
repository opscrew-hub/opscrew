import { ColdRestoreIdentitySchema, coldPostgresWriterCheck } from "@opscrew/connector-ssh-host";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  EARLIER_PGVECTOR_PINS,
  extensionsCheck,
  IMAGES,
  LOGINS_LOAD_NOTE,
  loginsCheck,
  loginsLoad,
  shellQuote,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  PostgresDataGenerationSchema,
  postgresExtensions,
  postgresGenerationFolder,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { pgvectorImage, WITHOUT_TAG, withoutTag } from "../provision/postgres-rebuild-host";
import type { ScriptHost } from "./hosts";
import { requireSnapshotId } from "./store";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const failed = () =>
  new OpsCrewError(
    "PHASE_PRECONDITION",
    "Could not verify the replacement server, its reviewed database generation, or the chosen backup. Keep the app offline and inspect the restore plan.",
  );
export interface ColdPostgres {
  service: string;
  generation: string;
  compose: string;
  machine: string;
  /** The app's pgvector image when an earlier release pinned it; absent for this release's. */
  image?: string;
  archive?: string;
  fence?: z.infer<typeof ColdRestoreIdentitySchema> & {
    ready: boolean;
    authority: "admin" | "deploy";
  };
}

/** Read-only checks shared by planning and the deploy login's private restore. */
function privateLayout(root: string, old: string, generation: string): string {
  const parent = old.slice(0, old.lastIndexOf("/"));
  return [
    `root=${shellQuote(root)}; parent=${shellQuote(parent)}; uid="$(id -u)"; test "$uid" -gt 0`,
    'test "$(readlink -e /srv/data)" = /srv/data; test -z "$(find /srv/data -maxdepth 0 -perm /022 -print)"',
    'test "$(stat -c %u /srv/data)" = "$uid" || test "$(stat -c %u /srv/data)" = 0',
    'test ! -L "$root"; if [ -e "$root" ]; then test -d "$root"; test "$(stat -c %u:%a "$root")" = "$uid:700"; fi',
    'test ! -L "$folder"',
    'data_id="$(stat -c %d:%i:%u:%a /srv/data)"; parent_id=absent; marker_uid="$uid"; authority=deploy',
    'test ! -L "$parent"; if [ -e "$parent" ]; then test "$(readlink -e "$parent")" = "$parent"; test -d "$parent"; test -z "$(find "$parent" -maxdepth 0 -perm /022 -print)"; parent_id="$(stat -c %d:%i:%u:%a "$parent")"; marker_uid="$(stat -c %u "$parent")"; if [ "$marker_uid" = 0 ]; then authority=admin; else test "$marker_uid" = "$uid"; fi; else test "$(stat -c %u /srv/data)" = "$uid"; fi',
    'if [ "$authority" = deploy ] && [ ! -d "$root" ]; then test "$(stat -c %u /srv/data)" = "$uid"; fi',
    "fence=needed",
    'check_marker() { test -f "$old" && test ! -L "$old" && test "$(stat -c %u:%a:%h "$old")" = "$marker_uid:444:1" && ' +
      `printf '%s\\n' ${shellQuote(`opscrew:cold-generation:${generation}`)} | cmp -s - "$old"; }`,
  ].join("\n");
}
export const coldReceipt = (id: string, expected: ColdPostgres) =>
  sha256Hex(canonicalJson({ id, ...expected }));

/**
 * Stops unless the app's Compose file runs a pgvector image that OpsCrew pinned for this database, and
 * prints an earlier release's: the restore must use the image that opens the files afterwards.
 */
function imageCheck(service: string): string {
  const earlier = EARLIER_PGVECTOR_PINS.map((ref) => shellQuote(withoutTag(ref))).join("|");
  return [
    `image="$(docker compose config --images ${shellQuote(service)} | ${WITHOUT_TAG})"`,
    `case "$image" in ${shellQuote(withoutTag(IMAGES.pgvector.ref))}) ;; ${earlier}) printf 'image %s\\n' "$image" ;; *) exit 1 ;; esac`,
  ].join("; ");
}

const mountCheck = `import json, sys
s=json.load(sys.stdin)["services"][sys.argv[1]]
folder=sys.argv[2]
mounts={v["target"]:v for v in s["volumes"]}
for target,source,readonly in (("/var/lib/postgresql/data",folder,False),("/run/opscrew-migrated-pg-version",folder+"/PG_VERSION",True)):
    v=mounts[target]
    if v["type"]!="bind" or v["source"]!=source or bool(v.get("read_only",False))!=readonly or v.get("bind",{}).get("create_host_path",False):sys.exit(1)
`;

// Publish only complete bytes into a previously absent entry, as the deploy login.
const deployMarker = `import os, stat, sys, tempfile
parent, name, marker = sys.argv[1:]
fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
s = os.fstat(fd)
if os.getuid() == 0 or s.st_uid != os.getuid() or s.st_mode & 0o022: sys.exit(1)
with tempfile.NamedTemporaryFile(dir="/proc/self/fd/"+str(fd)) as file:
    file.write((marker+"\\n").encode("ascii"))
    file.flush()
    os.fchmod(file.fileno(), 0o444)
    os.fsync(file.fileno())
    os.link(file.name, name, dst_dir_fd=fd, follow_symlinks=False)
os.fsync(fd)
`;

// Linux RENAME_NOREPLACE also refuses an empty directory created concurrently.
const installPrivate = `import ctypes, os, sys
src, dst = map(os.fsencode, sys.argv[1:])
libc = ctypes.CDLL(None, use_errno=True)
if libc.renameat2(-100, src, -100, dst, 1) != 0: sys.exit(1)
`;

function location(plan: DeployPlan, name: string, id: string) {
  requireSnapshotId(id);
  const generation = PostgresDataGenerationSchema.parse(
    plan.deployment.postgresDataGenerations?.[name],
  );
  const folder = postgresGenerationFolder(plan.app.name, name, generation);
  const root = folder.slice(0, folder.lastIndexOf("/"));
  return {
    generation,
    folder,
    root,
    old: `/srv/data/${plan.app.name}/${name}`,
    archive: `.snapshots/${id}/${name}.dump`,
  };
}

/** With the migrated bind missing, ordinary Compose and its online restore refuse to start. */
export async function coldPostgresPlan(
  host: ScriptHost,
  plan: DeployPlan,
  name: string,
  id: string,
): Promise<ColdPostgres | undefined> {
  const { generation, folder, root, old, archive } = location(plan, name, id);
  const privateGeneration = generation.startsWith("private-");
  const writers = `python3 -I -c ${shellQuote(coldPostgresWriterCheck)} ${shellQuote(plan.app.name)} ${shellQuote(name)}`;
  const cmd = [
    "set -eu",
    `folder=${shellQuote(folder)}; old=${shellQuote(old)}; archive=${shellQuote(archive)}`,
    ...(privateGeneration ? [privateLayout(root, old, generation)] : []),
    'if [ -d "$folder" ] && [ ! -L "$folder" ]; then echo present; exit 0; fi',
    'test ! -e "$folder"; test ! -L "$folder"; test ! -L "$old"',
    `test ! -e "$old" || { test -f "$old" && test "$(cat "$old")" = ${shellQuote("opscrew:cold-generation:" + generation)}; }`,
    `test "$(readlink -f ${shellQuote(root)})" = ${shellQuote(root)}`,
    // Any service already accepting traffic disqualifies an empty-host restore.
    ...(privateGeneration ? [writers] : []),
    `running="$(docker ps -q --filter ${shellQuote("label=com.docker.compose.project=" + plan.app.name)})"; test -z "$running"`,
    `test -f ${shellQuote(name + ".env")}; test ! -L ${shellQuote(name + ".env")}; test -f compose.yaml; test ! -L compose.yaml`,
    imageCheck(name),
    `docker compose config --no-env-resolution --format json | python3 -I -c ${shellQuote(mountCheck)} ${shellQuote(name)} "$folder"`,
    'grep -Eq "^[0-9a-f]{32}$" /etc/machine-id; machine="$(sha256sum /etc/machine-id | cut -d " " -f 1)"; compose="$(sha256sum compose.yaml | cut -d " " -f 1)"',
    'a=absent; test ! -L "$archive"; if [ -e "$archive" ]; then test -f "$archive"; test "$(readlink -f "$archive")" = "$PWD/$archive"; a="$(sha256sum "$archive" | cut -d " " -f 1)"; fi',
    ...(privateGeneration
      ? [
          'test ! -e "$old" || check_marker',
          'if [ -d "$root" ] && check_marker; then fence=ready; fi',
          'printf "fence %s %s %s %s %s\\n" "$data_id" "$parent_id" "$uid" "$authority" "$fence"',
        ]
      : []),
    'printf "absent %s %s %s\\n" "$machine" "$compose" "$a"',
  ].join("\n");
  const reply = await host.run(cmd, 120000);
  if (reply.exitCode !== 0 || reply.timedOut) throw failed();
  if (reply.stdout.trim() === "present") return undefined;
  const lines = reply.stdout.trim().split(/\r?\n/);
  let image: string | undefined;
  if (lines[0]?.startsWith("image ")) {
    image = pgvectorImage((lines.shift() ?? "").slice("image ".length));
    if (image === undefined) throw failed();
  }
  let fence: ColdPostgres["fence"];
  if (privateGeneration) {
    const [tag, dataRoot, parent, uid, authority, state, ...extra] = (lines.shift() ?? "").split(
      " ",
    );
    const identity = ColdRestoreIdentitySchema.safeParse({ dataRoot, parent, uid });
    if (
      tag !== "fence" ||
      !identity.success ||
      extra.length ||
      (authority !== "admin" && authority !== "deploy") ||
      (state !== "ready" && state !== "needed")
    )
      throw failed();
    fence = { ...identity.data, authority, ready: state === "ready" };
  }
  if (lines.length !== 1) throw failed();
  const m = /^absent ([0-9a-f]{64}) ([0-9a-f]{64}) (absent|[0-9a-f]{64})$/.exec(lines[0] ?? "");
  if (!m?.[1] || !m[2] || !m[3]) throw failed();
  // The host projects only approved identities; no environment values reach the client.
  return {
    service: name,
    generation,
    machine: m[1],
    compose: m[2],
    ...(image === undefined ? {} : { image }),
    ...(fence ? { fence } : {}),
    ...(m[3] === "absent" ? {} : { archive: m[3] }),
  };
}

/** Restore only into a new private directory. The public service cannot see it until the atomic rename. */
export function coldPostgresScript(plan: DeployPlan, id: string, expected: ColdPostgres): string {
  const name = expected.service,
    { folder, generation, root, old, archive } = location(plan, name, id);
  if (generation !== expected.generation) throw failed();
  const privateGeneration = generation.startsWith("private-");
  const writers = `python3 -I -c ${shellQuote(coldPostgresWriterCheck)} ${shellQuote(plan.app.name)} ${shellQuote(name)}`;
  if (
    privateGeneration &&
    (!expected.fence || (expected.fence.authority === "admin" && !expected.fence.ready))
  )
    throw failed();
  hash.parse(expected.archive);
  hash.parse(expected.machine);
  hash.parse(expected.compose);
  const service = plan.services.find((s) => s.name === name && s.kind === "postgres");
  if (!service) throw failed();
  const image = pgvectorImage(expected.image ?? IMAGES.pgvector.ref);
  if (image === undefined) throw failed();
  const extensions = postgresExtensions(service);
  const token = coldReceipt(id, expected);
  const marker = "opscrew:cold-generation:" + generation;
  const load = loginsLoad({
    host: "localhost",
    file: "/restore/input.dump",
    setup: true,
    strict: true,
    extensions,
  });
  return [
    "set -eu",
    "umask 077",
    "exec 7>.start.lock; flock -n 7 || exit 1",
    `root=${shellQuote(root)}; folder=${shellQuote(folder)}; old=${shellQuote(old)}; archive="$PWD"/${shellQuote(archive)}`,
    ...(privateGeneration && expected.fence
      ? [
          privateLayout(root, old, generation),
          `test "$parent_id" = ${shellQuote(expected.fence.parent)}; test "$data_id" = ${shellQuote(expected.fence.dataRoot)}; test "$uid" = ${shellQuote(expected.fence.uid)}`,
          `test "$authority" = ${shellQuote(expected.fence.authority)}`,
          ...(expected.fence.authority === "admin" ? ['test -d "$root"; check_marker'] : []),
        ]
      : []),
    `test "$(sha256sum /etc/machine-id | cut -d ' ' -f 1)" = ${shellQuote(expected.machine)}; test "$(sha256sum compose.yaml | cut -d ' ' -f 1)" = ${shellQuote(expected.compose)}`,
    `test -f "$archive"; test "$(readlink -f "$archive")" = "$archive"; test "$(sha256sum "$archive" | cut -d ' ' -f 1)" = ${shellQuote(expected.archive as string)}`,
    'test "$(readlink -f "$root")" = "$root"; test ! -e "$folder"; test ! -L "$folder"; test ! -L "$old"',
    `test ! -e "$old" || { test -f "$old" && test "$(cat "$old")" = ${shellQuote(marker)}; }`,
    `running="$(docker ps -q --filter ${shellQuote("label=com.docker.compose.project=" + plan.app.name)})"; test -z "$running"`,
    ...(privateGeneration ? [writers] : []),
    ...(privateGeneration && expected.fence?.authority === "deploy"
      ? [
          'if [ "$parent_id" = absent ]; then mkdir -m 700 "$parent"; fi',
          'test -d "$parent"; test ! -L "$parent"; test "$(stat -c %u "$parent")" = "$uid"',
          `if [ ! -e "$old" ]; then python3 -I -c ${shellQuote(deployMarker)} "$parent" ${shellQuote(name)} ${shellQuote(marker)}; fi; check_marker`,
        ]
      : []),
    'mkdir -p -m 700 "$root"; work="$(mktemp -d "$root/.opscrew-cold-restore.XXXXXXXX")"; mkdir -m 700 "$work/data"',
    `docker image inspect -f '{{.Id}}' ${shellQuote(image)} >/dev/null 2>&1 || docker pull -q ${shellQuote(image)} >/dev/null`,
    `cid="$(docker create --network none --restart no --env-file ${shellQuote(name + ".env")} --label ${shellQuote("dev.opscrew.cold-restore=" + token)} --mount "type=bind,source=$work/data,target=/var/lib/postgresql/data" --mount "type=bind,source=$archive,target=/restore/input.dump,readonly" ${shellQuote(image)})"`,
    "trap 'docker stop -t 30 \"$cid\" >/dev/null 2>&1 && docker rm -v \"$cid\" >/dev/null 2>&1 || true' EXIT; trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM",
    'docker start "$cid" >/dev/null; n=0; until docker exec "$cid" pg_isready -q -h 127.0.0.1 -U app -d app; do n=$((n+1)); test "$n" -lt 120; sleep 1; done',
    // Its output can quote data: only what the load left out of the database is shown.
    `notes="$(docker exec "$cid" sh -ec ${shellQuote('export PGPASSWORD="$POSTGRES_PASSWORD"; ' + load + " && " + extensionsCheck(extensions) + " && " + loginsCheck())} 2>&1 >/dev/null)"`,
    `printf '%s\\n' "$notes" | grep -E ${shellQuote(LOGINS_LOAD_NOTE)} >&2 || true`,
    'docker stop -t 30 "$cid" >/dev/null; docker rm -v "$cid" >/dev/null; trap - EXIT HUP INT TERM',
    `test "$(sha256sum "$archive" | cut -d ' ' -f 1)" = ${shellQuote(expected.archive as string)}`,
    // An older Compose file must not initialize an empty stock cluster on this host.
    privateGeneration
      ? `${writers}\ncheck_marker`
      : `if [ ! -e "$old" ]; then (set -C; printf '%s\\n' ${shellQuote(marker)} > "$old"); fi; test "$(cat "$old")" = ${shellQuote(marker)}; sync -f "$old"`,
    privateGeneration
      ? `python3 -I -c ${shellQuote(installPrivate)} "$work/data" "$folder"; rmdir "$work"; sync -f "$root"`
      : 'test ! -e "$folder" && test ! -L "$folder"; mv -T "$work/data" "$folder"; sync -f "$root"',
    `printf 'restored %s\\n' ${shellQuote(token)}`,
  ].join("\n");
}
