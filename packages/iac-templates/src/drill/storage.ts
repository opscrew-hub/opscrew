// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * Restore drills of a storage server (feature 076, T7618, ADR 0034 addendum D1–D5):
 * - Compose project `<app>-storage-drill` in `<root>/.drill/<id>/` on an `internal: true` network
 *   with no published ports;
 * - `sftp-links`: verifies `storage-files.tar` SHA-256 against `about.json`, extracts into
 *   `<root>/.drill/<id>/files`, verifies file count and total bytes, starts throwaway Caddy +
 *   verifier with a throwaway secret that never leaves the server, fetches the first sorted file
 *   over the internal network via a signed link (`OPSCREW-STORAGE-1` + `?exp=&kid=&sig=`), and
 *   compares its SHA-256 to the restored file;
 * - `s3`: restores Garage's uncompressed `<part>.tar` into `<root>/.drill/<id>/garage`, starts
 *   throwaway Garage (`db_engine = "sqlite"`) on an `internal: true` network, and checks
 *   `garage bucket info` against `about.json`'s recorded object count and size.
 */
import type { DeployPlan, ExtraServer, StorageServer } from "@opscrew/plan-schema";
import { VERIFIER_KEYS_DIR, VERIFIER_SCRIPT } from "@opscrew/server-agent";
import { composeFile } from "../addons/compose";
import { IMAGES } from "../pins";
import { memoryLimit, storageFolder } from "../runtime/components";
import { hardened, shellQuote } from "../runtime/services";
import { FILES_IN_CADDY, VERIFIER_PORT, VERIFIER_SERVICE } from "../storage/caddyfile";
import { STORAGE_CADDY_MEMORY_MB, VERIFIER_MEMORY_MB } from "../storage/compose";
import type { RenderedFile } from "../types";
import { said } from "../workflow/shared";
import { snapshotParts, snapshotVolumeCheck, storageSnapshotsDir } from "../workflow/snapshots";
import { approvalExpiry, readApproval, START_LOCK } from "../workflow/switch";
import { DRILL_APPROVAL_FILE, DRILL_LIMIT_SECONDS, DRILL_RECORD_PREFIX } from "./record";
import {
  DRILL_RECIPE_DIR,
  DRILL_RECIPE_SCHEDULE,
  DRILL_SLOT_AFTER_HOURS,
  drillScheduleHours,
  drillWatchdog,
} from "./script";

/** The Compose project and typed approval name for a storage server's drill (ADR 0034 D1/D4). */
export function storageDrillName(app: string): string {
  return `${app}-storage-drill`;
}

/** The storage server's drills log path (`<root>/.snapshots/drills.log`). */
export function storageDrillsLog(root: string): string {
  return `${root}/.snapshots/drills.log`;
}

/** The storage server's drill directory (`<root>/.drill`). */
export function storageDrillRoot(root: string): string {
  return `${root}/.drill`;
}

/** A storage server entry of `plan`. */
export type PlanStorageServerEntry = ExtraServer & { storage: StorageServer };

/** The snapshot part name drilled on `server` (`storage-files` server name or Garage service name). */
export function storageDrillPartName(plan: DeployPlan, server: string): string | undefined {
  const parts = snapshotParts(plan, server);
  return parts[0]?.name;
}

/** Memory budget (MB) required for a storage server's drill copy. */
export function storageDrillMemoryMb(kind: StorageServer["kind"]): number {
  return kind === "sftp-links" ? STORAGE_CADDY_MEMORY_MB + VERIFIER_MEMORY_MB : 64;
}

/**
 * Renders the throwaway Compose project `<app>-storage-drill` for a storage server's drill:
 * internal-only network (`internal: true`), no published ports, no external routes.
 */
export function renderStorageDrill(
  plan: DeployPlan,
  server: PlanStorageServerEntry,
  id: string,
): RenderedFile[] {
  const project = storageDrillName(plan.app.name);
  const net = "drill";
  if (server.storage.kind === "sftp-links") {
    const caddyfile = [
      "{",
      "\tauto_https off",
      "\tadmin off",
      "}",
      "",
      ":8080 {",
      `\tforward_auth ${VERIFIER_SERVICE}:${VERIFIER_PORT} {`,
      "\t\turi /verify",
      "\t\theader_up X-Forwarded-Method {method}",
      "\t\theader_up X-Forwarded-Uri {uri}",
      "\t}",
      `\troot * ${FILES_IN_CADDY}`,
      "\tfile_server",
      "}",
      "",
    ].join("\n");
    const compose = composeFile(
      [`Throwaway restore drill (${project}) for snapshot ${id}; internal network only.`],
      {
        name: project,
        services: {
          caddy: {
            image: IMAGES.caddy.ref,
            ...memoryLimit(STORAGE_CADDY_MEMORY_MB),
            volumes: [`./files:${FILES_IN_CADDY}:ro`, "./Caddyfile:/etc/caddy/Caddyfile:ro"],
            networks: [net],
            ...hardened({ noCapabilities: true }),
          },
          [VERIFIER_SERVICE]: {
            image: IMAGES.nodeAlpine.ref,
            command: ["node", "/opt/verifier.mjs"],
            volumes: ["./verifier.mjs:/opt/verifier.mjs:ro", `./keys:${VERIFIER_KEYS_DIR}:ro`],
            networks: [net],
            read_only: true,
            ...memoryLimit(VERIFIER_MEMORY_MB),
            ...hardened({ noCapabilities: true }),
          },
        },
        networks: { [net]: { internal: true } },
      },
    );
    return [
      { path: "compose.yaml", content: compose, kind: "runtime" },
      { path: "Caddyfile", content: caddyfile, kind: "runtime" },
      { path: "verifier.mjs", content: VERIFIER_SCRIPT, kind: "runtime" },
    ];
  }
  const compose = composeFile(
    [`Throwaway restore drill (${project}) for snapshot ${id}; internal network only.`],
    {
      name: project,
      services: {
        garage: {
          image: IMAGES.garage.ref,
          ...memoryLimit(64),
          volumes: ["./garage/var/lib/garage:/var/lib/garage", "./garage.toml:/etc/garage.toml:ro"],
          networks: [net],
          ...hardened({ noCapabilities: true }),
        },
      },
      networks: { [net]: { internal: true } },
    },
  );
  const garageToml = [
    'metadata_dir = "/var/lib/garage/meta"',
    'data_dir = "/var/lib/garage/data"',
    'db_engine = "sqlite"',
    "replication_factor = 1",
    'rpc_bind_addr = "127.0.0.1:3901"',
    'rpc_public_addr = "127.0.0.1:3901"',
    'rpc_secret = "0000000000000000000000000000000000000000000000000000000000000000"',
    "",
    "[s3_api]",
    's3_region = "garage"',
    'api_bind_addr = "0.0.0.0:3900"',
    'root_domain = ".s3.drill.local"',
    "",
  ].join("\n");
  return [
    { path: "compose.yaml", content: compose, kind: "runtime" },
    { path: "garage.toml", content: garageToml, kind: "runtime" },
  ];
}

/**
 * Renders `snapshot_cmd_drill()` for a storage server's `snapshot.sh` (T7618, ADR 0034 D1–D5):
 * keeps all bounds on the server (only `<app>-storage-drill` and `<root>/.drill/`, latest snapshot
 * on schedule, `internal: true` network verified, leftovers removed, skipped under start lock /
 * rotation / short space (`archive + 1 GiB`) / short memory, 30-minute watchdog).
 */
export function storageDrillCommand(plan: DeployPlan, serverName: string): string[] {
  const folder = storageFolder(plan, serverName);
  const server = plan.servers?.find(
    (s): s is PlanStorageServerEntry => s.name === serverName && s.storage !== undefined,
  );
  if (folder === undefined || server === undefined) return [];
  const root = folder.root;
  const snapshotsDir = storageSnapshotsDir(plan, serverName);
  const drillRoot = storageDrillRoot(root);
  const drillsLog = storageDrillsLog(root);
  const project = storageDrillName(plan.app.name);
  const partName = storageDrillPartName(plan, serverName) ?? serverName;
  const needMb = storageDrillMemoryMb(server.storage.kind);
  const isLinks = server.storage.kind === "sftp-links";
  const bucket = plan.storage?.objectStorage?.bucket ?? plan.app.name;
  const compose = `docker compose -p ${project} -f "$_drill_dir"/compose.yaml`;
  const timedOut = '"$_drill_dir"/timed-out';
  const log = '"$_drill_dir"/drill.log';
  const files = renderStorageDrill(plan, server, "drill");

  const writeFiles = files.flatMap((f) => [
    `  cat <<'OPSCREW_STORAGE_DRILL_EOF' > "$_drill_dir"/${f.path}`,
    ...f.content.trimEnd().split("\n"),
    "OPSCREW_STORAGE_DRILL_EOF",
  ]);

  const signJs = `const c=require("crypto"),fs=require("fs"),p=process.argv[1],e=process.argv[2],k=fs.readFileSync(0,"utf8").trim();const enc="/"+p.split("/").map(s=>encodeURIComponent(s).replace(/[!'()*]/g,ch=>"%"+ch.charCodeAt(0).toString(16).toUpperCase())).join("/");const sig=c.createHmac("sha256",Buffer.from(k,"hex")).update(["OPSCREW-STORAGE-1","GET",enc,e].join("\\n"),"utf8").digest("hex");console.log("http://caddy:8080"+enc+"?exp="+e+"&kid=k1&sig="+sig);`;

  const proofSteps: string[] = isLinks
    ? [
        // 1. Verify archive SHA-256 against about.json.
        `  _drill_archive=${snapshotsDir}/"$_drill_id"/storage-files.tar`,
        '  [ -f "$_drill_archive" ] || drill_finish not-restored storage-files',
        `  _drill_want_sha="$(sed -n 's/.*"sha256":"\\([0-9a-f]\\{64\\}\\)".*/\\1/p' ${snapshotsDir}/"$_drill_id"/about.json)"`,
        '  _drill_got_sha="$(sha256sum "$_drill_archive" | awk \'{print $1}\')"',
        '  if [ -n "$_drill_want_sha" ] && [ "$_drill_got_sha" != "$_drill_want_sha" ]; then drill_finish not-restored sha256; fi',
        // 2. Extract into <root>/.drill/<id>/files and check count & size.
        '  mkdir -p "$_drill_dir"/files "$_drill_dir"/keys || drill_finish failed files',
        `  docker run --rm -i --network none -v "$_drill_dir"/files:/data ${IMAGES.busybox.ref} sh -c 'tar -xpf - -C /data' < "$_drill_archive" >> ${log} 2>&1 || drill_finish not-restored extract`,
        '  _drill_stats="$(find "$_drill_dir"/files -type f -exec stat -c "%s" {} + 2> /dev/null | awk \'{c++; s+=$1} END {print c+0, s+0}\')"',
        '  _drill_count="$(printf "%s" "$_drill_stats" | awk \'{print $1}\')"',
        '  _drill_bytes="$(printf "%s" "$_drill_stats" | awk \'{print $2}\')"',
        `  _drill_want_count="$(sed -n 's/.*"files":\\([0-9][0-9]*\\).*/\\1/p' ${snapshotsDir}/"$_drill_id"/about.json)"`,
        `  _drill_want_bytes="$(sed -n 's/.*"bytes":\\([0-9][0-9]*\\).*/\\1/p' ${snapshotsDir}/"$_drill_id"/about.json)"`,
        '  if [ -n "$_drill_want_count" ] && [ "$_drill_count" != "$_drill_want_count" ]; then drill_finish not-restored count; fi',
        '  if [ -n "$_drill_want_bytes" ] && [ "$_drill_bytes" != "$_drill_want_bytes" ]; then drill_finish not-restored bytes; fi',
        `  _drill_parts="${partName}:$(wc -c < "$_drill_archive" | tr -d ' '):$(( $(date +%s) - _drill_t ))"`,
        // 3. Empty part passes on the archive and notes nothing was served.
        '  if [ "$_drill_count" -eq 0 ]; then',
        '    _drill_health="empty:0"',
        "    drill_finish healthy",
        "  fi",
        // 4. Non-empty: throwaway secret on server only, serve first sorted file through signed link.
        '  _drill_first="$(cd "$_drill_dir"/files && find . -type f | sed \'s|^\\./||\' | LC_ALL=C sort | head -n 1)"',
        "  _drill_secret=\"$(od -An -tx1 -N32 /dev/urandom | tr -d ' \\n')\"",
        '  [ "${#_drill_secret}" -eq 64 ] || drill_finish failed files',
        '  printf "k1 %s\\n" "$_drill_secret" > "$_drill_dir"/keys/links.keys',
        '  chmod 600 "$_drill_dir"/keys/links.keys',
        `  ${compose} up -d >> ${log} 2>&1 || drill_finish unhealthy start`,
        "  drill_cut_off || drill_finish failed network",
        "  _drill_exp=$(( $(date +%s) + 300 ))",
        `  _drill_url="$(printf '%s' "$_drill_secret" | docker exec -i "$(docker ps -q --filter label=com.docker.compose.project=${project} --filter label=com.docker.compose.service=${VERIFIER_SERVICE} | head -n 1)" node -e ${shellQuote(signJs)} "$_drill_first" "$_drill_exp" 2>> ${log})" || drill_finish unhealthy sign`,
        '  _drill_secret=""',
        `  docker run --rm --network ${project}_drill ${IMAGES.caddy.ref} wget -q -O - "$_drill_url" > "$_drill_dir"/fetched 2>> ${log} || drill_finish unhealthy serve`,
        '  _drill_fetched_sha="$(sha256sum "$_drill_dir"/fetched | awk \'{print $1}\')"',
        '  _drill_file_sha="$(sha256sum "$_drill_dir"/files/"$_drill_first" | awk \'{print $1}\')"',
        '  if [ "$_drill_fetched_sha" != "$_drill_file_sha" ]; then drill_finish unhealthy mismatch; fi',
        '  _drill_health="served:$(( $(date +%s) - _drill_t ))"',
        "  drill_finish healthy",
      ]
    : [
        // s3: restore uncompressed Garage archive (<part>.tar rooted at var/lib/garage/...) into
        // <root>/.drill/<id>/garage, start Garage, and check bucket object count and size.
        `  _drill_archive=${snapshotsDir}/"$_drill_id"/${partName}.tar`,
        `  [ -f "$_drill_archive" ] || drill_finish not-restored ${partName}`,
        '  mkdir -p "$_drill_dir"/garage || drill_finish failed files',
        `  docker run --rm -i --network none -v "$_drill_dir"/garage:/data ${IMAGES.busybox.ref} sh -c 'tar -xpf - -C /data' < "$_drill_archive" >> ${log} 2>&1 || drill_finish not-restored extract`,
        `  _drill_parts="${partName}:$(wc -c < "$_drill_archive" | tr -d ' '):$(( $(date +%s) - _drill_t ))"`,
        `  ${compose} up -d >> ${log} 2>&1 || drill_finish unhealthy start`,
        "  drill_cut_off || drill_finish failed network",
        `  _drill_info="$(${compose} exec -T garage /garage bucket info ${shellQuote(bucket)} 2>> ${log})" || drill_finish unhealthy garage`,
        '  _drill_objects="$(printf "%s\\n" "$_drill_info" | sed -n \'s/^Objects:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' | head -n 1)"',
        '  _drill_obj_size="$(printf "%s\\n" "$_drill_info" | sed -n \'s/^Size:[[:space:]]*//p\' | head -n 1 | sed \'s/[[:space:]]*$//\')"',
        `  _drill_want_objects="$(sed -n 's/.*"objects":\\([0-9][0-9]*\\).*/\\1/p' ${snapshotsDir}/"$_drill_id"/about.json)"`,
        `  _drill_want_obj_size="$(sed -n 's/.*"objectSize":"\\([^"]*\\)".*/\\1/p' ${snapshotsDir}/"$_drill_id"/about.json)"`,
        '  if [ -n "$_drill_want_objects" ] && [ "$_drill_objects" != "$_drill_want_objects" ]; then drill_finish unhealthy objects; fi',
        '  if [ -n "$_drill_want_obj_size" ] && [ "$_drill_obj_size" != "$_drill_want_obj_size" ]; then drill_finish unhealthy size; fi',
        '  _drill_health="verified:$(( $(date +%s) - _drill_t ))"',
        "  drill_finish healthy",
      ];

  const approval = [
    `  if [ ! -f ${DRILL_APPROVAL_FILE} ]; then`,
    `    echo ${shellQuote(`A drill needs its one-time approval here (${DRILL_APPROVAL_FILE}), which opscrew restore --drill writes once you approve it, so nothing was changed. Run opscrew restore --drill.`)} >&2`,
    "    exit 1",
    "  fi",
    ...readApproval(DRILL_APPROVAL_FILE).map((line) => `  ${line}`),
    '  if [ "$approved" != "${_drill_id:--}" ] || [ "$choice" != "$_drill_action" ] || [ "$kept" != "${_drill_only:--}" ]; then',
    `    echo ${shellQuote(`The one-time approval here (${DRILL_APPROVAL_FILE}) is for another drill, so OpsCrew removed it and changed nothing. Run opscrew restore --drill again.`)} >&2`,
    "    exit 1",
    "  fi",
    ...approvalExpiry([
      `echo ${shellQuote("The one-time approval of this drill expired before it started, so nothing was changed. Run opscrew restore --drill again.")} >&2`,
      "exit 1",
    ]).map((line) => `  ${line}`),
  ];

  // SC-7603: verify storage volume is mounted (when required) and carries this server's marker
  // before writing `<root>/.snapshots/drills.log` or reading `df -Pk <root>`.
  const volumeCheck = snapshotVolumeCheck(plan, serverName).map((line) =>
    line.replace("    return 1", "    exit 1"),
  );

  const lines: string[] = [
    '  _drill_kind=manual; _drill_id=""; _drill_only=""; _drill_action=drill',
    '  _drill_dir=""; _drill_watch=""; _drill_parts=""; _drill_health=""; _drill_tables=""',
    '  _drill_removal=""; _drill_cleaned=no; _drill_start="$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
    '  if [ "${1:-}" = scheduled ]; then',
    '    [ "$#" -eq 1 ] || { snapshot_usage; exit 1; }',
    "    shift",
    "    _drill_kind=scheduled",
    "  else",
    '    while [ "$#" -gt 0 ]; do',
    '      case "$1" in',
    "        --remove)",
    '          [ "$_drill_action" = drill ] && [ -z "$_drill_id" ] && [ -z "$_drill_only" ] || { snapshot_usage; exit 1; }',
    "          _drill_action=remove; shift ;;",
    "        --only)",
    '          [ "$#" -ge 2 ] && [ -n "${2:-}" ] && [ -z "$_drill_only" ] && [ "$_drill_action" = drill ] || { snapshot_usage; exit 1; }',
    `          if [ "$2" != ${shellQuote(partName)} ]; then echo ${shellQuote(`This storage server only holds ${partName}, so OpsCrew changed nothing.`)} >&2; exit 1; fi`,
    '          _drill_only="$2"; shift 2 ;;',
    "        --keep | -*)",
    "          snapshot_usage; exit 1 ;;",
    "        *)",
    '          [ -z "$_drill_id" ] && [ "$_drill_action" = drill ] || { snapshot_usage; exit 1; }',
    '          snapshot_id "$1" || exit 1',
    '          _drill_id="$1"; shift ;;',
    "      esac",
    "    done",
    "  fi",
    // SC-7603 volume mount + marker check before any write under `<root>`.
    ...volumeCheck,
    "  drill_record() {",
    '    _drill_end="$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
    '    _drill_line="$_drill_end $_drill_kind $1 id=${_drill_id:--} version=- start=$_drill_start parts=${_drill_parts:--} health=${_drill_health:--} tables=${_drill_tables:--} removal=${_drill_removal:--} cleaned=$_drill_cleaned reason=${2:--}"',
    `    mkdir -p ${snapshotsDir} && printf "%s\\n" "$_drill_line" >> ${drillsLog}`,
    `    printf "${DRILL_RECORD_PREFIX}%s\\n" "$_drill_line"`,
    "  }",
    "  drill_remove_all() {",
    `    for _drill_c in ${drillRoot}/*/compose.yaml; do`,
    '      [ -f "$_drill_c" ] || continue',
    `      docker compose -p ${project} -f "$_drill_c" down -v --remove-orphans > /dev/null 2>&1 || return 1`,
    "    done",
    `    _drill_left="$(docker ps -aq --filter label=com.docker.compose.project=${project} 2> /dev/null)"`,
    '    if [ -n "$_drill_left" ]; then docker rm -f $_drill_left > /dev/null 2>&1 || return 1; fi',
    `    rm -rf ${drillRoot}`,
    "  }",
    "  drill_left() {",
    `    [ -e ${drillRoot} ] && return 0`,
    `    [ -n "$(docker ps -aq --filter label=com.docker.compose.project=${project} 2> /dev/null)" ] && return 0`,
    "    return 1",
    "  }",
    "  drill_kill() {",
    `    _drill_left="$(docker ps -aq --filter label=com.docker.compose.project=${project} 2> /dev/null)"`,
    '    if [ -n "$_drill_left" ]; then docker rm -f $_drill_left > /dev/null 2>&1 || true; fi',
    "  }",
    "  drill_cut_off() {",
    `    _drill_net="$(docker network inspect ${project}_drill --format '{{.Internal}}' 2> /dev/null || true)"`,
    '    [ "$_drill_net" = true ]',
    "  }",
    "  drill_finish() {",
    '    trap "" HUP INT TERM',
    '    if [ -n "$_drill_watch" ]; then kill "$_drill_watch" 2> /dev/null || true; fi',
    '    _drill_res="$1"; _drill_why="${2:-}"',
    `    if [ -f ${timedOut} ]; then _drill_res=failed; _drill_why=timeout; fi`,
    "    if drill_remove_all; then _drill_removal=removed; else _drill_removal=failed; fi",
    '    drill_record "$_drill_res" "$_drill_why"',
    '    case "$_drill_res" in healthy) exit 0 ;; *) exit 2 ;; esac',
    "  }",
    '  drill_skip() { drill_record skipped "$1"; exit 0; }',
    // Lock check (non-blocking)
    `  exec 9> ${START_LOCK}`,
    "  if ! flock -n 9; then",
    '    if [ "$_drill_kind" = scheduled ]; then drill_skip locked; fi',
    `    ${said("Another deploy, snapshot or restore is running, so OpsCrew skipped this drill.")} >&2`,
    "    exit 1",
    "  fi",
    // Rotation hold check (passes prefix argument required by snapshot_rotation_held under set -u)
    '  if [ "$_drill_kind" = scheduled ]; then',
    "    if snapshot_rotation_held 'Skipping scheduled drill: ' > /dev/null 2>&1; then drill_skip rotation; fi",
    "  else",
    "    if snapshot_rotation_held 'OpsCrew skipped this drill: '; then exit 1; fi",
    "  fi",
    // Approval check for manual drills AND --remove (B1 + L1)
    '  if [ "$_drill_kind" = manual ]; then',
    ...approval,
    "  fi",
    '  if [ "$_drill_action" = remove ]; then',
    "    if ! drill_left; then echo 'drill-removal none'; exit 0; fi",
    "    if drill_remove_all; then echo 'drill-removal removed'; exit 0; fi",
    "    echo 'drill-removal failed'; exit 1",
    "  fi",
    // Scheduled slot check (using DRILL_SLOT_AFTER_HOURS)
    '  if [ "$_drill_kind" = scheduled ]; then',
    `    [ -f ${DRILL_RECIPE_DIR}/${DRILL_RECIPE_SCHEDULE} ] || exit 0`,
    `    _drill_every="$(cat ${DRILL_RECIPE_DIR}/${DRILL_RECIPE_SCHEDULE} 2> /dev/null || true)"`,
    "    _drill_hour=$(( $(date +%s) / 3600 ))",
    `    case "$_drill_every" in`,
    `      daily) _drill_period=${drillScheduleHours("daily")} ;;`,
    `      weekly) _drill_period=${drillScheduleHours("weekly")} ;;`,
    "      *) exit 0 ;;",
    "    esac",
    `    if [ $(( _drill_hour % _drill_period )) -ne ${DRILL_SLOT_AFTER_HOURS} ]; then exit 0; fi`,
    "  fi",
    // Clean leftovers from any crashed run
    "  if drill_left; then",
    "    if ! drill_remove_all; then drill_record failed leftovers; exit 2; fi",
    "    _drill_cleaned=yes",
    "  fi",
    // Pick latest complete snapshot
    '  if [ -z "$_drill_id" ]; then',
    `    _drill_id="$(for _drill_f in ${snapshotsDir}/*/about.json; do case "$_drill_f" in *.partial/* | *.taking/*) continue ;; esac; if [ "$_drill_kind" = scheduled ] && ! grep -qF '"kind":"scheduled"' "$_drill_f" 2> /dev/null; then continue; fi; _drill_f="\${_drill_f%/about.json}"; if [ -f "$_drill_f"/taken ]; then echo "$(cat "$_drill_f"/taken) \${_drill_f#${snapshotsDir}/}"; fi; done | sort -r | head -n 1 | cut -d ' ' -f 2)"`,
    "  fi",
    '  if [ "$_drill_kind" = scheduled ] && [ -z "$_drill_id" ]; then drill_skip none; fi',
    `  if [ -z "$_drill_id" ] || [ ! -f ${snapshotsDir}/"$_drill_id"/about.json ]; then`,
    `    ${said("There is no complete snapshot %s on the storage server to drill.")} "$_drill_id" >&2`,
    "    exit 1",
    "  fi",
    // Space check on volume (FR-7632): archive size + 1 GiB
    `  _drill_size="$(du -sk ${snapshotsDir}/"$_drill_id" | cut -f 1)"`,
    "  _drill_need_kb=$(( _drill_size + 1048576 ))",
    `  _drill_free_kb="$(df -Pk ${root} | awk 'NR == 2 {print $4}')"`,
    '  if [ "$_drill_free_kb" -lt "$_drill_need_kb" ]; then',
    `    printf "The storage volume needs %s KiB free (the archive plus 1 GiB) for the drill, but only %s KiB is free.\\n" "$_drill_need_kb" "$_drill_free_kb" >&2`,
    "    drill_skip disk",
    "  fi",
    // Memory check
    `  _drill_free_mb=""`,
    `  if [ -r /proc/meminfo ]; then _drill_free_mb="$(awk '/^MemAvailable:/ { a = $2 } /^MemFree:/ { f = $2 } END { if (a == "") a = f; if (a != "") print int(a / 1024) }' /proc/meminfo)"; fi`,
    `  if [ -n "$_drill_free_mb" ] && [ "$_drill_free_mb" -lt ${needMb} ]; then drill_skip memory; fi`,
    // Create drill dir & write compose/config files
    `  _drill_dir=${drillRoot}/"$_drill_id"`,
    "  trap 'drill_finish failed stopped' HUP INT TERM",
    '  mkdir -p "$_drill_dir" || drill_finish failed files',
    ...writeFiles,
    // 30-minute watchdog
    ...drillWatchdog("_drill_", timedOut, "drill_kill"),
    '  _drill_t="$(date +%s)"',
    ...proofSteps,
  ];

  return ["snapshot_cmd_drill() (", "  umask 077", ...lines, ")"].flatMap((line) =>
    line.split("\n"),
  );
}
