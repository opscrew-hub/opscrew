import {
  CLOSED_MESSAGE,
  closedTest,
  HELD_MESSAGE,
  holdTest,
  OpsCrewError,
  sha256Hex,
} from "@opscrew/core";
import { appDir, IMAGES, maintenanceServers, shellQuote } from "@opscrew/iac-templates";
import { APP_SERVER, postgresGenerationFolder } from "@opscrew/plan-schema";
import { type RebuildInput, rebuildPaths } from "./postgres-rebuild";
import { inspectStockConfig, privateConfigFence } from "./postgres-rebuild-config";
import { privateWorkingCopy } from "./postgres-rebuild-copy";
import { sourceFence } from "./postgres-rebuild-fence";
import { finalCopyScript } from "./postgres-rebuild-final";
import { containerImage, releaseImage, sourceImage, withoutTag } from "./postgres-rebuild-host";
import { generationRecord } from "./postgres-rebuild-layout";
import { postgresSnapshotScripts } from "./postgres-rebuild-release";
import type { PendingPostgresRelease } from "./postgres-rebuild-stage";
import {
  type PostgresWindow,
  Window,
  windowCapacity,
  writerInventory,
} from "./postgres-rebuild-window";

type Writer = Pick<PostgresWindow["writers"][number], "service" | "id" | "policy" | "retries">;

const policy = (w: Writer) =>
  w.policy === "on-failure" && w.retries > 0 ? `on-failure:${w.retries}` : w.policy;

/**
 * The sh function `resume_writers`: each writer gets its restart policy back and starts. Not one of
 * `closes`, the web and workers, once `opscrew maintenance on` closed the app (107): a run that goes on
 * with an interrupted cutover may come after that.
 */
export function resumeWriters(writers: readonly Writer[], closes: readonly string[]): string[] {
  return [
    "resume_writers() {",
    ...writers.map((w) => {
      const start = `docker start ${w.id} >/dev/null || return 1`;
      return `docker update --restart ${shellQuote(policy(w))} ${w.id} >/dev/null || return 1; ${closes.includes(w.service) ? `${closedTest()} || ` : ""}${start}`;
    }),
    " return 0;",
    "}",
  ];
}

/** Durable phases. The forward marker is written and flushed before the first networked database start. */
export function cutoverScript(
  input: RebuildInput,
  pending: PendingPostgresRelease,
  approved: PostgresWindow,
  targetText: string,
  checkpoint: { record: string; recoveryOnly?: boolean },
): string {
  const window = Window.parse(approved);
  if (!/^[a-f0-9]{64}$/.test(checkpoint.record))
    throw new Error("Invalid PostgreSQL checkpoint digest.");
  const { plan, change, facts } = input;
  const service = change.service.name;
  const paths = rebuildPaths(plan, change.service, facts.layout);
  const config = window.config;
  const stock = sourceImage(facts);
  const replacement = releaseImage(targetText, service);
  if ((facts.layout === "private") !== Boolean(config))
    throw new Error("Unbound PostgreSQL source configuration.");
  const snapshot = postgresSnapshotScripts(plan, service, change.recorded);
  const sourceSnapshot = sha256Hex(snapshot.source),
    targetSnapshot = sha256Hex(snapshot.target);
  if (sourceSnapshot !== pending.snapshot.source || targetSnapshot !== pending.snapshot.target)
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The snapshot program differs from the approved staging release. Resume with the same OpsCrew version and plan that prepared the cutover.",
    );
  const generation = postgresGenerationFolder(
    plan.app.name,
    service,
    generationRecord(pending.rehearsal, facts.layout),
  );
  const journal = `${paths.candidate}/window-${window.hash}`;
  const work = `${paths.candidate}/cutover-${window.hash}`;
  const db = window.writers.find(
    (w) => w.service === service && (w.id === facts.container || window.previous !== undefined),
  );
  if (!db) throw new Error("Cutover excludes its source database.");
  const writers = window.writers.filter((w) => w !== db);
  const wait =
    'wait_db() { n=0; until docker exec "$1" pg_isready -q -h 127.0.0.1 -U app -d app; do n=$((n+1)); [ "$n" -lt 120 ] || return 1; sleep 1; done; }';
  const own = maintenanceServers(plan).find(({ name }) => name === APP_SERVER);
  const closes = [...(own?.web ? ["app"] : []), ...(own?.workers ?? [])];
  const active = { ...input, facts: { ...facts, container: db.id } };
  const freeze = finalCopyScript(active, pending.rehearsal, window.hash, replacement, config);
  const undo = config
    ? privateConfigFence(paths.source, window.hash, config, "restore", stock)
    : sourceFence(plan.app.name, service, db.id, window.hash, "restore");
  return [
    "set -eu",
    "umask 077",
    `cd ${shellQuote(appDir(plan))}`,
    "exec 7>.start.lock",
    "flock -n 7 || { echo 'Another operation owns the application lock.' >&2; exit 1; }",
    `if ${holdTest()}; then echo ${shellQuote(HELD_MESSAGE)} >&2; exit 1; fi`,
    `test "$(sha256sum .opscrew-postgres-release.json | cut -d ' ' -f 1)" = ${shellQuote(checkpoint.record)}`,
    `journal=${shellQuote(journal)}; work=${shellQuote(work)}; result=${shellQuote(generation)}; original=${shellQuote(paths.source)}`,
    ...(config
      ? []
      : [
          'parent="$(dirname "$original")"; test "$(readlink -f "$parent")" = "$parent" && test -x "$parent" && test -w "$parent" || exit 74',
        ]),
    `test "$(readlink -f ${shellQuote(paths.candidate)})" = ${shellQuote(paths.candidate)}`,
    '[ ! -L "$journal" ] && [ ! -L compose.yaml ] || exit 1',
    wait,
    `control_digest() { docker run --rm --network none --read-only --cap-drop ALL --cap-add DAC_OVERRIDE --mount "type=bind,source=$result,target=/cluster,readonly" --entrypoint sha256sum ${shellQuote(replacement)} /cluster/global/pg_control; }`,
    'state() { cat "$journal/state"; }',
    'advance() { printf "%s\\n" "$1" > "$journal/state.next"; mv "$journal/state.next" "$journal/state"; sync -f "$journal"; }',
    ...resumeWriters(writers, closes),
    // Before this marker no new networked PostgreSQL has started. Restoring the old one loses no writes.
    ...(config ? [privateWorkingCopy(window.hash).cleanup] : []),
    "recover() {",
    '  test "$(state)" = working || return 1',
    `  retained="$original"; if [ -f "$original" ]; then retained="${paths.source}.original-${window.hash}"; fi`,
    '  test -d "$retained" && test ! -L "$retained" && test "$(stat -c "%d:%i" "$retained")" = "$(cat "$journal/source-inode")" || return 1',
    `  system="$(docker run --rm --network none --read-only --cap-drop ALL --cap-add DAC_OVERRIDE --mount "type=bind,source=$retained,target=/cluster,readonly" --entrypoint pg_controldata ${shellQuote(stock)} -D /cluster | awk -F ': *' '/^Database system identifier:/ { print $2 }')" || return 1`,
    '  test -n "$system" && test "$system" = "$(cat "$journal/source-system")" || return 1',
    `  copies="$(docker ps -q --filter ${shellQuote("label=dev.opscrew.postgres-cutover=" + window.hash)})" || return 1`,
    `  for copy in $copies; do test "$(docker inspect -f '{{.HostConfig.NetworkMode}} {{.HostConfig.RestartPolicy.Name}}' "$copy")" = 'none no' && docker stop -t 30 "$copy" >/dev/null || return 1; done`,
    `  cur="$(sha256sum compose.yaml | cut -d ' ' -f 1)"; case "$cur" in ${pending.sourceCompose}|${pending.targetCompose}) ;; *) return 1;; esac`,
    `  test "$(sha256sum "$journal/source" | cut -d ' ' -f 1)" = ${shellQuote(pending.sourceCompose)} || return 1`,
    '  tmp="$(mktemp .opscrew-pg-compose.XXXXXXXX)" && cat "$journal/source" > "$tmp" && sync -f "$tmp" && mv -T "$tmp" compose.yaml && sync -f . || return 1',
    ...(config
      ? [
          // An interruption before the source stopped leaves it online. Verify its original file.
          `  if [ "$(docker inspect -f '{{.State.Running}}' ${db.id} 2>/dev/null || true)" = true ]; then`,
          `    observed="$( ( ${inspectStockConfig(db.id).join("\n")} ) )" || return 1`,
          `    test "$observed" = ${shellQuote(`config ${config.uid} ${config.gid} ${config.inode} ${config.digest} ${config.support}`)} || return 1`,
          "  else (",
          undo,
          "  ) >/dev/null || return 1; fi",
        ]
      : ['  if [ -f "$original" ]; then (', undo, "  ) >/dev/null || return 1; fi"]),
    // PostgreSQL owns the private generation. Keep its original parent so rename never
    // needs write permission on the database directory itself to update its ".." entry.
    config
      ? `  returned="$(dirname "$result")/returned-${window.hash}"`
      : '  returned="$work/returned-generation"',
    '  same_result() { test -d "$1" && test ! -L "$1" && test -f "$work/result.identity" && test ! -L "$work/result.identity" && test "$(stat -c "%d:%i" "$1")" = "$(cat "$work/result.identity")"; }',
    '  if [ -e "$result" ] || [ -L "$result" ]; then',
    '    same_result "$result" && test ! -e "$returned" && test ! -L "$returned" || return 1',
    '    mv -nT -- "$result" "$returned" && test ! -e "$result" && test ! -L "$result" || return 1',
    "  fi",
    '  if [ -e "$returned" ] || [ -L "$returned" ]; then',
    '    same_result "$returned" && sync -f "$(dirname "$returned")" || return 1',
    '  elif [ -f "$work/result.identity" ]; then',
    '    same_result "$work/new-generation" || return 1',
    "  fi",
    '  ids="$(docker ps -aq --no-trunc)" || return 1',
    `  if printf '%s\\n' "$ids" | grep -Fxq ${db.id}; then docker update --restart ${shellQuote(policy(db))} ${db.id} >/dev/null && docker start ${db.id} >/dev/null || return 1; else docker compose up -d --no-deps --pull never ${shellQuote(service)} >/dev/null 2>&1 || return 1; fi`,
    `  old="$(docker compose ps -q ${shellQuote(service)})"; test -n "$old" && test "$(${containerImage('"$old"')})" = ${shellQuote(withoutTag(stock))} && test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}' "$old")" = "$original" && wait_db "$old" || return 1`,
    ...(config ? ["  cleanup_clone || return 1"] : []),
    '  printf "%s\\n" "$old" > "$journal/recovered-source"; sync -f "$journal"; resume_writers || return 1; advance recovered',
    "}",
    "install_target() {",
    `  test "$(sha256sum "$journal/target" | cut -d ' ' -f 1)" = ${shellQuote(pending.targetCompose)} || return 1`,
    `  cur="$(sha256sum compose.yaml | cut -d ' ' -f 1)"; case "$cur" in ${pending.sourceCompose}|${pending.targetCompose}) ;; *) return 1;; esac`,
    '  tmp="$(mktemp .opscrew-pg-compose.XXXXXXXX)" && cat "$journal/target" > "$tmp" && sync -f "$tmp" && mv -T "$tmp" compose.yaml && sync -f . || return 1',
    "}",
    "recover_unstarted() {",
    '  test "$(state)" = forward || return 1',
    '  next="$(cat "$journal/prepared")" || return 1',
    `  test "$(docker inspect -f '{{.State.Status}} {{.State.Running}} {{.State.StartedAt}}' "$next")" = 'created false 0001-01-01T00:00:00Z' || return 1`,
    '  digest="$(control_digest)" && test "${digest%% *}" = "$(cat "$journal/pg-control")" || return 1',
    "  advance working && recover",
    "}",
    "forward() {",
    '  case "$(state)" in forward|live) ;; *) return 1;; esac',
    "  install_target || return 1",
    '  next="$(cat "$journal/prepared")" || return 1',
    `  test "$(docker compose ps -aq ${shellQuote(service)})" = "$next" || return 1`,
    '  docker start "$next" >/dev/null 2>&1 || { recover_unstarted; return $?; }',
    `  docker update --restart ${shellQuote(policy(db))} "$next" >/dev/null || return 1`,
    `  current="$(docker compose ps --status running -q ${shellQuote(service)})"; test -n "$current" || return 1`,
    `  test "$(docker inspect -f '{{.Config.Image}}' "$current")" = ${shellQuote(replacement)} || return 1`,
    `  test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Type}}:{{.Source}}{{end}}{{end}}' "$current")" = ${shellQuote("bind:" + generation)} || return 1`,
    '  wait_db "$current" || return 1',
    // No target network writes can be rolled back at this point. A retry must finish the same
    // checksum-bound snapshot program before restarting the writers or releasing the deploy pause.
    "  test -f snapshot.sh && test ! -L snapshot.sh || return 1",
    `  snap="$(sha256sum snapshot.sh | cut -d ' ' -f 1)"; case "$snap" in ${sourceSnapshot}|${targetSnapshot}) ;; *) return 1;; esac`,
    `  test "$(sha256sum "$journal/target-snapshot" | cut -d ' ' -f 1)" = ${targetSnapshot} || return 1`,
    '  tmp="$(mktemp .opscrew-pg-snapshot.XXXXXXXX)" && cat "$journal/target-snapshot" > "$tmp" && sync -f "$tmp" && mv -T "$tmp" snapshot.sh && sync -f . || return 1',
    "  resume_writers || return 1",
    "  advance live",
    "}",
    'if [ -d "$journal" ]; then',
    `  test "$(cat "$journal/identity")" = ${shellQuote(window.hash)} || exit 1`,
    '  case "$(state)" in working) recover;; forward|live) forward;; recovered) :;; *) echo "Incomplete cutover journal." >&2; exit 1;; esac',
    `  printf 'window %s %s\\n' ${shellQuote(window.hash)} "$(state)"; exit 0`,
    "fi",
    // Its end starts the writers again, which a closed app keeps stopped (107).
    `if ${closedTest()}; then echo ${shellQuote(CLOSED_MESSAGE)} >&2; exit 1; fi`,
    ...(checkpoint.recoveryOnly ? ["exit 1"] : []),
    `test "$(sha256sum compose.yaml | cut -d ' ' -f 1)" = ${shellQuote(pending.sourceCompose)}`,
    // The process can stop after saving the approved window and before creating a journal.
    // Recheck all writer IDs and restart policies under the lock before starting a new journal.
    `inventory="$( ( ${writerInventory(plan, service).join("\n")} ) )" || exit 1`,
    `test "$(printf '%s\\n' "$inventory" | LC_ALL=C sort)" = ${shellQuote(
      window.writers
        .map((w) => [w.service, w.id, w.policy, w.retries].join(" "))
        .sort()
        .join("\n"),
    )} || { echo "The approved database writers changed. Generate a fresh window before stopping any writer." >&2; exit 1; }`,
    'test ! -e "$work" && test ! -L "$work" && test ! -e "$result" && test ! -L "$result" || exit 1',
    ...(config
      ? [
          `observed="$( ( ${inspectStockConfig(db.id).join("\n")} ) )" && test "$observed" = ${shellQuote(`config ${config.uid} ${config.gid} ${config.inode} ${config.digest} ${config.support}`)} || exit 75`,
        ]
      : []),
    ...windowCapacity(active),
    'init="$(mktemp -d "$journal.init.XXXXXXXX")"',
    'cp compose.yaml "$init/source"',
    `test -f snapshot.sh && test ! -L snapshot.sh && test "$(sha256sum snapshot.sh | cut -d ' ' -f 1)" = ${sourceSnapshot}`,
    `printf %s ${shellQuote(Buffer.from(snapshot.target).toString("base64"))} | base64 -d > "$init/target-snapshot"`,
    `test "$(sha256sum "$init/target-snapshot" | cut -d ' ' -f 1)" = ${targetSnapshot}`,
    'stat -c "%d:%i" "$original" > "$init/source-inode"',
    `docker exec ${db.id} pg_controldata -D /var/lib/postgresql/data | awk -F ': *' '/^Database system identifier:/ { print $2 }' > "$init/source-system"`,
    'grep -Eq "^[0-9]{10,20}$" "$init/source-system"',
    `printf '%s\\n' ${shellQuote(window.hash)} > "$init/identity"`,
    `printf '%s' ${shellQuote(Buffer.from(targetText, "utf8").toString("base64"))} | base64 -d > "$init/target"`,
    `test "$(sha256sum "$init/target" | cut -d ' ' -f 1)" = ${shellQuote(pending.targetCompose)}`,
    'docker compose --project-directory "$PWD" -f "$init/target" config -q',
    `docker image inspect -f '{{.Id}}' ${shellQuote(replacement)} > /dev/null`,
    `docker image inspect -f '{{.Id}}' ${shellQuote(IMAGES.python.ref)} >/dev/null 2>&1 || docker pull -q ${shellQuote(IMAGES.python.ref)} >/dev/null`,
    'printf "%s\\n" working > "$init/state"; sync -f "$init"; mv -T "$init" "$journal"; sync -f "$journal"',
    'on_exit() { rc=$?; trap - EXIT HUP INT TERM; if [ "$rc" != 0 ] && [ "$(state)" = working ]; then recover || true; fi; exit "$rc"; }',
    "trap on_exit EXIT",
    "trap 'exit 129' HUP",
    "trap 'exit 130' INT",
    "trap 'exit 143' TERM",
    ...[...writers, db].map(
      (w) =>
        `docker update --restart no ${w.id} >/dev/null && docker stop -t 60 ${w.id} >/dev/null`,
    ),
    "(",
    freeze,
    ") >/dev/null",
    `test "$(sed -n '1p' "$work/verified")" = ${shellQuote(pending.rehearsal)} && test "$(sed -n '2p' "$work/verified")" = ${shellQuote(window.hash)}`,
    "install_target",
    `docker compose up --no-start --no-deps --no-build --pull never ${shellQuote(service)} >/dev/null 2>&1`,
    `next="$(docker compose ps -aq ${shellQuote(service)})"; test -n "$next"`,
    `test "$(docker inspect -f '{{.State.Status}} {{.State.Running}} {{.Config.Image}}' "$next")" = ${shellQuote("created false " + replacement)}`,
    `test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}' "$next")" = "$result"`,
    'docker update --restart no "$next" >/dev/null',
    'printf "%s\\n" "$next" > "$journal/prepared"; digest="$(control_digest)"; printf "%s\\n" "${digest%% *}" > "$journal/pg-control"; sync -f "$journal"',
    "advance forward",
    "forward",
    `printf 'window %s %s\\n' ${shellQuote(window.hash)} "$(state)"`,
  ].join("\n");
}
