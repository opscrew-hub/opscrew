import { coldPostgresWriterCheck } from "@opscrew/connector-ssh-host";
import { shellQuote } from "@opscrew/iac-templates";
import type { StockConfig } from "./postgres-rebuild-config";
import { PG17_DATA_DIR } from "./postgres-rebuild-host";

// Only the isolated, labelled volume is temporary. The deploy login owns the retained archives.
export function privateWorkingCopy(window: string) {
  if (!/^[a-f0-9]{64}$/.test(window)) throw new Error("Invalid PostgreSQL working-copy identity.");
  const volume = "opscrew-pgclone-" + window;
  const name = "opscrew-frozen-" + window.slice(0, 20);
  const extractor = "opscrew-pgextract-" + window.slice(0, 20);
  const label = "dev.opscrew.postgres-cutover";
  const cleanup = [
    "cleanup_clone() {",
    `  volumes="$(docker volume ls -q)" || return 1; if ! printf '%s\\n' "$volumes" | grep -Fxq ${volume}; then return 0; fi`,
    `  test "$(docker volume inspect -f '{{index .Labels "${label}"}}' ${volume})" = ${window} || return 1`,
    `  ids="$(docker ps -aq --filter volume=${volume})" || return 1`,
    "  for id in $ids; do",
    `    if meta="$(docker inspect -f '{{.Name}} {{index .Config.Labels "${label}"}} {{.HostConfig.NetworkMode}} {{.HostConfig.RestartPolicy.Name}}' "$id")"; then`,
    `      case "$meta" in '/${name} ${window} none no'|'/${extractor} ${window} none no') ;; *) return 1;; esac`,
    '      docker rm -f "$id" >/dev/null || { remaining="$(docker ps -aq --no-trunc --filter "id=$id")" && test -z "$remaining" || return 1; }',
    '    else remaining="$(docker ps -aq --no-trunc --filter "id=$id")" && test -z "$remaining" || return 1; fi',
    "  done",
    `  docker volume rm ${volume} >/dev/null || return 1`,
    "}",
  ].join("\n");
  return { volume, cleanup, label, extractor };
}

export function privateColdCopy(o: {
  app: string;
  service: string;
  source: string;
  id: string;
  window: string;
  config: StockConfig;
  freeze: string;
  /** The source's own image. */
  image: string;
}) {
  const { app, service, source, id, window, config, freeze, image } = o;
  const { volume, label, extractor } = privateWorkingCopy(window);
  const flags = `--rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user ${config.uid}:${config.gid}`;
  const sourceMount = shellQuote(`type=bind,source=${source},target=${PG17_DATA_DIR},readonly`);
  const stock = `docker run ${flags} --mount ${sourceMount} -w ${PG17_DATA_DIR} --entrypoint sh ${shellQuote(image)} -ec`;
  const noWriters = `python3 -I -c ${shellQuote(coldPostgresWriterCheck)} ${shellQuote(app)} ${shellQuote(service)} source-only`;
  const assertStopped = [
    `test "$(docker inspect -f '{{.Id}} {{.State.Running}} {{.HostConfig.RestartPolicy.Name}}' ${id})" = ${shellQuote(id + " false no")}`,
    `test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Type}}:{{.Source}}{{end}}{{end}}' ${id})" = ${shellQuote("bind:" + source)}`,
    noWriters,
  ].join("\n");
  return [
    assertStopped,
    `control="$(${stock} 'test ! -e postmaster.pid && test "$(cat PG_VERSION)" = 17 && LC_ALL=C pg_controldata . | grep -Eq "^Database cluster state:[[:space:]]+shut down$" && sha256sum global/pg_control')"`,
    `printf '%s\\n' "$control" > "$work/source-control"`,
    `${stock} 'test -z "$(find . -type l -print -quit)" && exec tar -cf - .' > "$work/pristine.partial"`,
    'test -s "$work/pristine.partial" && chmod 600 "$work/pristine.partial" && sync -f "$work/pristine.partial"',
    'mv -T "$work/pristine.partial" "$work/pristine.tar"; sync -f "$work"',
    'sha256sum "$work/pristine.tar" > "$work/pristine.sha256"; sync -f "$work/pristine.sha256"',
    assertStopped,
    `test "$(${stock} 'sha256sum postgresql.auto.conf pg_hba.conf pg_ident.conf | sha256sum | cut -d " " -f 1')" = ${config.support} || { echo "The stopped PostgreSQL configuration differs from the approved window." >&2; exit 1; }`,
    freeze,
    `test "$(${stock} 'sha256sum global/pg_control')" = "$control" || { echo "The original cluster changed during the cold copy." >&2; exit 1; }`,
    `volumes="$(docker volume ls -q)"; if printf '%s\\n' "$volumes" | grep -Fxq ${volume}; then echo "The private working volume already exists." >&2; exit 1; fi`,
    `docker volume create --label ${shellQuote(label + "=" + window)} ${volume} >/dev/null`,
    `docker run -i ${flags} --name ${extractor} --label ${shellQuote(label + "=" + window)} --mount ${shellQuote("type=volume,source=" + volume + ",target=" + PG17_DATA_DIR)} -w ${PG17_DATA_DIR} --entrypoint sh ${shellQuote(image)} -ec 'test -z "$(ls -A)" && tar -xpf - && sync -f . && test "$(sha256sum postgresql.conf | cut -d " " -f 1)" = ${config.digest} && test "$(sha256sum global/pg_control)" = "$1"' sh "$control" < "$work/pristine.tar"`,
  ];
}
