import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  extensionsCheck,
  IMAGES,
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
  archive?: string;
}
export const coldReceipt = (id: string, expected: ColdPostgres) =>
  sha256Hex(canonicalJson({ id, ...expected }));

const mountCheck = `import json, sys
s=json.load(sys.stdin)["services"][sys.argv[1]]
folder=sys.argv[2]
mounts={v["target"]:v for v in s["volumes"]}
for target,source,readonly in (("/var/lib/postgresql/data",folder,False),("/run/opscrew-migrated-pg-version",folder+"/PG_VERSION",True)):
    v=mounts[target]
    if v["type"]!="bind" or v["source"]!=source or bool(v.get("read_only",False))!=readonly or v.get("bind",{}).get("create_host_path",False):sys.exit(1)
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
  const cmd = [
    "set -eu",
    `folder=${shellQuote(folder)}; old=${shellQuote(old)}; archive=${shellQuote(archive)}`,
    'if [ -d "$folder" ] && [ ! -L "$folder" ]; then echo present; exit 0; fi',
    'test ! -e "$folder" && test ! -L "$folder" && test ! -L "$old"',
    `test ! -e "$old" || { test -f "$old" && test "$(cat "$old")" = ${shellQuote("opscrew:cold-generation:" + generation)}; }`,
    `test "$(readlink -f ${shellQuote(root)})" = ${shellQuote(root)}`,
    // Any service already accepting traffic disqualifies an empty-host restore.
    `running="$(docker ps -q --filter ${shellQuote("label=com.docker.compose.project=" + plan.app.name)})"; test -z "$running"`,
    `test -f ${shellQuote(name + ".env")} && test ! -L ${shellQuote(name + ".env")} && test -f compose.yaml && test ! -L compose.yaml`,
    `test "$(docker compose config --images ${shellQuote(name)})" = ${shellQuote(IMAGES.pgvector.ref)}`,
    `docker compose config --no-env-resolution --format json | python3 -I -c ${shellQuote(mountCheck)} ${shellQuote(name)} "$folder"`,
    'grep -Eq "^[0-9a-f]{32}$" /etc/machine-id; machine="$(sha256sum /etc/machine-id | cut -d " " -f 1)"; compose="$(sha256sum compose.yaml | cut -d " " -f 1)"',
    'a=absent; if [ -e "$archive" ]; then test -f "$archive" && test "$(readlink -f "$archive")" = "$PWD/$archive"; a="$(sha256sum "$archive" | cut -d " " -f 1)"; fi',
    'printf "absent %s %s %s\\n" "$machine" "$compose" "$a"',
  ].join("\n");
  const reply = await host.run(cmd, 120000);
  if (reply.exitCode !== 0 || reply.timedOut) throw failed();
  if (reply.stdout.trim() === "present") return undefined;
  const m = /^absent ([0-9a-f]{64}) ([0-9a-f]{64}) (absent|[0-9a-f]{64})$/.exec(
    reply.stdout.trim(),
  );
  if (!m?.[1] || !m[2] || !m[3]) throw failed();
  // The host projects only approved identities; no environment values reach the client.
  return {
    service: name,
    generation,
    machine: m[1],
    compose: m[2],
    ...(m[3] === "absent" ? {} : { archive: m[3] }),
  };
}

/** Restore only into a new private directory. The public service cannot see it until the atomic rename. */
export function coldPostgresScript(plan: DeployPlan, id: string, expected: ColdPostgres): string {
  const name = expected.service,
    { folder, generation, root, old, archive } = location(plan, name, id);
  if (generation !== expected.generation) throw failed();
  hash.parse(expected.archive);
  hash.parse(expected.machine);
  hash.parse(expected.compose);
  const service = plan.services.find((s) => s.name === name && s.kind === "postgres");
  if (!service) throw failed();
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
    `test "$(sha256sum /etc/machine-id | cut -d ' ' -f 1)" = ${shellQuote(expected.machine)} && test "$(sha256sum compose.yaml | cut -d ' ' -f 1)" = ${shellQuote(expected.compose)}`,
    `test -f "$archive" && test "$(readlink -f "$archive")" = "$archive" && test "$(sha256sum "$archive" | cut -d ' ' -f 1)" = ${shellQuote(expected.archive as string)}`,
    'test "$(readlink -f "$root")" = "$root"; test ! -e "$folder" && test ! -L "$folder" && test ! -L "$old"',
    `test ! -e "$old" || { test -f "$old" && test "$(cat "$old")" = ${shellQuote(marker)}; }`,
    `running="$(docker ps -q --filter ${shellQuote("label=com.docker.compose.project=" + plan.app.name)})"; test -z "$running"`,
    'mkdir -p -m 700 "$root"; work="$(mktemp -d "$root/.opscrew-cold-restore.XXXXXXXX")"; mkdir -m 700 "$work/data"',
    `docker image inspect -f '{{.Id}}' ${shellQuote(IMAGES.pgvector.ref)} >/dev/null 2>&1 || docker pull -q ${shellQuote(IMAGES.pgvector.ref)} >/dev/null`,
    `cid="$(docker create --network none --restart no --env-file ${shellQuote(name + ".env")} --label ${shellQuote("dev.opscrew.cold-restore=" + token)} --mount "type=bind,source=$work/data,target=/var/lib/postgresql/data" --mount "type=bind,source=$archive,target=/restore/input.dump,readonly" ${shellQuote(IMAGES.pgvector.ref)})"`,
    "trap 'docker stop -t 30 \"$cid\" >/dev/null 2>&1 && docker rm -v \"$cid\" >/dev/null 2>&1 || true' EXIT; trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM",
    'docker start "$cid" >/dev/null; n=0; until docker exec "$cid" pg_isready -q -h 127.0.0.1 -U app -d app; do n=$((n+1)); test "$n" -lt 120; sleep 1; done',
    `docker exec "$cid" sh -ec ${shellQuote('export PGPASSWORD="$POSTGRES_PASSWORD"; ' + load + " && " + extensionsCheck(extensions) + " && " + loginsCheck())} >/dev/null 2>&1`,
    'docker stop -t 30 "$cid" >/dev/null && docker rm -v "$cid" >/dev/null; trap - EXIT HUP INT TERM',
    `test "$(sha256sum "$archive" | cut -d ' ' -f 1)" = ${shellQuote(expected.archive as string)}`,
    // An older Compose file must not initialize an empty stock cluster on this host.
    `if [ ! -e "$old" ]; then (set -C; printf '%s\\n' ${shellQuote(marker)} > "$old"); fi; test "$(cat "$old")" = ${shellQuote(marker)}; sync -f "$old"`,
    'test ! -e "$folder" && test ! -L "$folder"; mv -T "$work/data" "$folder"; sync -f "$root"',
    `printf 'restored %s\\n' ${shellQuote(token)}`,
  ].join("\n");
}
