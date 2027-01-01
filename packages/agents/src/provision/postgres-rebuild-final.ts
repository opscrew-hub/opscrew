import {
  appDir,
  extensionsCheck,
  LOGINS_LOAD_NOTE,
  loginsCheck,
  loginsLoad,
  shellQuote,
} from "@opscrew/iac-templates";
import { postgresExtensions, postgresGenerationFolder } from "@opscrew/plan-schema";
import { type RebuildInput, rebuildPaths } from "./postgres-rebuild";
import { privateConfigFence, type StockConfig } from "./postgres-rebuild-config";
import { privateColdCopy, privateWorkingCopy } from "./postgres-rebuild-copy";
import { databaseFingerprint } from "./postgres-rebuild-data";
import { sourceFence } from "./postgres-rebuild-fence";
import {
  approvedCatalog,
  PG17_DATA_DIR,
  rebuildCatalogQueries,
  sourceImage,
} from "./postgres-rebuild-host";
import { generationRecord } from "./postgres-rebuild-layout";

/**
 * Build the final generation from the stopped source. The original is mounted read-only into a
 * copy helper. Only the isolated working copy ever runs PostgreSQL. This function leaves both
 * working containers stopped. The caller holds the deployment lock throughout the cutover.
 */
export function finalCopyScript(
  input: RebuildInput,
  rehearsal: string,
  approved: string,
  /** The release's pgvector image (`releaseImage`), which goes live on the files made here. */
  image: string,
  config?: StockConfig,
): string {
  const { plan, change, facts } = input;
  if (
    ![rehearsal, approved].every((value) => /^[0-9a-f]{64}$/.test(value)) ||
    rehearsal === approved
  ) {
    throw new Error("Invalid final or rehearsal approval hash.");
  }
  const name = change.service.name;
  const paths = rebuildPaths(plan, change.service, facts.layout);
  if ((facts.layout === "private") !== Boolean(config))
    throw new Error("Unbound PostgreSQL source configuration.");
  const stock = sourceImage(facts);
  const freeze = config
    ? privateConfigFence(paths.source, approved, config, "retire", stock)
    : sourceFence(plan.app.name, name, facts.container, approved, "retire");
  const finalFolder = postgresGenerationFolder(
    plan.app.name,
    name,
    generationRecord(rehearsal, facts.layout),
  );
  const old = `${paths.source}.original-${approved}`;
  const env = shellQuote(`${name}.env`);
  const archive = "/opscrew-archive/final.dump";
  const extensions = postgresExtensions(change.service);
  const load = loginsLoad({
    host: "localhost",
    file: archive,
    setup: true,
    extensions,
    strict: true,
  });
  return [
    "set -eu",
    "umask 077",
    `cd ${shellQuote(appDir(plan))}`,
    `result=${shellQuote(finalFolder)}`,
    `work=${shellQuote(`${paths.candidate}/cutover-${approved}`)}`,
    `test -f ${env} && test ! -L ${env}`,
    'test ! -e "$work" && test ! -L "$work" && test ! -e "$result" && test ! -L "$result" || exit 1',
    // A stopped, restart-disabled source and an intact rehearsal are prerequisites.
    ...(config ? [] : [freeze]),
    'mkdir -m 700 "$work" "$work/frozen" "$work/new-generation"',
    'stat -c "%d:%i" "$work/new-generation" > "$work/result.identity"; sync -f "$work"',
    'mv -T "$work/new-generation" "$result"; sync -f "$work"',
    'frozen=""; final=""',
    'finish() { status=$?; trap - EXIT; if [ -n "$final" ]; then docker stop -t 30 "$final" >/dev/null || true; fi; if [ -n "$frozen" ]; then docker stop -t 30 "$frozen" >/dev/null || true; fi; exit "$status"; }',
    "trap finish EXIT",
    "trap 'exit 129' HUP",
    "trap 'exit 130' INT",
    "trap 'exit 143' TERM",
    // The original cluster never starts here. Refuse out-of-tree WAL or tablespace links.
    ...(config
      ? privateColdCopy({
          app: plan.app.name,
          service: name,
          source: paths.source,
          id: facts.container,
          window: approved,
          config,
          freeze,
          image: stock,
        })
      : [
          `docker run --rm --network none --read-only --mount ${shellQuote(`type=bind,source=${old},target=/original,readonly`)} --mount "type=bind,source=$work/frozen,target=/copy" --entrypoint sh ${shellQuote(stock)} -ec 'test -z "$(find /original -type l -print -quit)" && cp -a /original/. /copy/'`,
        ]),
    `frozen="$(docker create --network none --restart no --name ${shellQuote(`opscrew-frozen-${approved.slice(0, 20)}`)} --label ${shellQuote(`dev.opscrew.postgres-cutover=${approved}`)} --env-file ${env} --mount "${config ? `type=volume,source=${privateWorkingCopy(approved).volume}` : "type=bind,source=$work/frozen"},target=${PG17_DATA_DIR}" ${shellQuote(stock)})"`,
    'printf "%s\\n" "$frozen" > "$work/source-container"',
    'ready() { tries=0; until docker exec "$1" pg_isready -q -h 127.0.0.1 -U app -d app; do tries=$((tries + 1)); test "$tries" -lt 120 || return 1; sleep 1; done; }',
    'docker start "$frozen" > /dev/null; ready "$frozen"',
    '(id="$frozen";',
    ...rebuildCatalogQueries(),
    ') > "$work/frozen.catalog"',
    `test "$(sed -e '/^sizeBytes=/d' -e '/^client=/d' "$work/frozen.catalog" | LC_ALL=C sort | sha256sum | cut -d ' ' -f 1)" = ${shellQuote(approvedCatalog(facts))} || { echo 'The frozen source no longer matches the approved database catalog.' >&2; exit 1; }`,
    '(set -C; docker exec "$frozen" pg_dump -U app --role=app -d app -Fc > "$work/final.dump")',
    'test -s "$work/final.dump"; docker exec -i "$frozen" pg_restore --list < "$work/final.dump" > /dev/null',
    'sync -f "$work/final.dump"',
    'archive_digest="$(sha256sum "$work/final.dump" | cut -d " " -f 1)"',
    `source_digest="$(${databaseFingerprint('"$frozen"')}\n)"`,
    'docker stop -t 30 "$frozen" > /dev/null; frozen=""',
    ...(config ? [privateWorkingCopy(approved).cleanup, "cleanup_clone"] : []),
    `final="$(docker create --network none --restart no --name ${shellQuote(`opscrew-final-${approved.slice(0, 20)}`)} --label ${shellQuote(`dev.opscrew.postgres-cutover=${approved}`)} --env-file ${env} --mount "type=bind,source=$result,target=${PG17_DATA_DIR}" --mount "type=bind,source=$work/final.dump,target=${archive},readonly" ${shellQuote(image)})"`,
    'printf "%s\\n" "$final" > "$work/target-container"',
    'docker start "$final" > /dev/null; ready "$final"',
    // Its output can quote data: only what the load left out of the database is shown.
    `notes="$(docker exec "$final" sh -c ${shellQuote(`export PGPASSWORD="$POSTGRES_PASSWORD" && ${load}`)} 2>&1 >/dev/null)" || { echo 'Final PostgreSQL restore failed.' >&2; exit 1; }`,
    `printf '%s\\n' "$notes" | grep -E ${shellQuote(LOGINS_LOAD_NOTE)} >&2 || true`,
    `docker exec "$final" sh -c ${shellQuote(`${extensionsCheck(extensions)} && ${loginsCheck()}`)} >/dev/null 2>&1 || { echo 'Final verification of roles or extensions failed.' >&2; exit 1; }`,
    `target_digest="$(${databaseFingerprint('"$final"')}\n)"`,
    'test "$source_digest" = "$target_digest" || { echo "The restored database contents differ from the frozen source." >&2; exit 1; }',
    'test "$archive_digest" = "$(sha256sum "$work/final.dump" | cut -d " " -f 1)"',
    'docker stop -t 30 "$final" >/dev/null; final=""',
    `printf '%s\\n' ${shellQuote(rehearsal)} ${shellQuote(approved)} "$archive_digest" "$source_digest" > "$work/verified.next"`,
    'mv "$work/verified.next" "$work/verified"; sync -f "$work"',
    `printf 'verified %s %s %s\\n' ${shellQuote(approved)} "$archive_digest" "$source_digest"`,
  ].join("\n");
}
