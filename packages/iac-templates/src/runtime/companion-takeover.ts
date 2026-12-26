// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * No two companions write to one folder at the same time (#621). A companion that gets another name
 * and keeps its folder, or two that swap folders, are new containers to Compose, which starts them
 * while the old ones still run: two database servers on one folder damage its data, and their own
 * locks don't work between containers.
 * - Before the release command nothing may stop, as the version that runs goes on when the command
 *   fails: the deploy stops there and says how to go on ({@link takeoverRefusal}).
 * - In the deploy's own step the old one stops first ({@link takeoverLines}). It stays, stopped,
 *   until the next deploy, and starts again in the new one's place when this deploy fails
 *   ({@link takenBackLines}).
 * - A Docker Swarm starts the new one while the old one still stops, so a deploy there refuses
 *   first: `requireNoOldSwarmCompanion` (agents) on the user's own, `renamedCompanionLines` in
 *   Portainer.
 */
import { companionsOf, type DeployPlan, storageVolumeKey } from "@opscrew/plan-schema";
import { planFilePath } from "../workflow/shared";
import { composeProjectShell } from "./companion-folders";
import { cryptVolumeName } from "./crypt-paths";
import { shellQuote } from "./services";

/**
 * In the app's folder: the containers this deploy stopped, `<id> <service> <new companion>
 * <volume> <folder>` each, until it finished.
 */
export const COMPANIONS_OLD = ".companions.old";

/** The same of the last deploy that finished, for a check after it that fails. */
export const COMPANIONS_REPLACED = ".companions.replaced";

/** What a copy that was killed left stopped, which the next copy starts (STOPPED_CONTAINERS). */
const LEFT_STOPPED = ".snapshots/stopped-containers";

/** How long an old companion may take to stop. */
const STOP_SECONDS = 120;

/** `printf` of `text`, which has a `%s` for each of `values` (shell words). */
const say = (text: string, ...values: string[]) =>
  `printf ${shellQuote(`${text}\\n`)} ${values.join(" ")}`;

interface WrittenFolder {
  /** As the plan names it. */
  name: string;
  /** Its Compose volume key. */
  key: string;
  /** Its Docker volume, as a shell word. */
  volume: string;
  /** The companions that write to it, in the plan's order. */
  writers: string[];
}

/** The folders the plan's companions write to. */
export function writtenFolders(plan: DeployPlan): WrittenFolder[] {
  const folders = new Map<string, WrittenFolder>();
  for (const companion of companionsOf(plan)) {
    for (const mount of companion.volumes ?? []) {
      if (mount.readOnly === true) continue;
      const key = storageVolumeKey(mount.volume);
      const volume =
        plan.dataEncryption === undefined
          ? `"${composeProjectShell(plan)}_${key}"`
          : cryptVolumeName(plan.app.name, key);
      const folder = folders.get(key) ?? { name: mount.volume, key, volume, writers: [] };
      if (!folder.writers.includes(companion.name)) folder.writers.push(companion.name);
      folders.set(key, folder);
    }
  }
  return [...folders.values()];
}

/** Whether the plan has a companion that writes to a folder, and so all of this. */
export function companionsWrite(plan: DeployPlan): boolean {
  return writtenFolders(plan).length > 0;
}

/**
 * What finds the old companions (POSIX sh, in the app's folder). The app itself, its workers, jobs
 * and release command run the app's image and mount every folder: they are no companions, under
 * whatever name an earlier version had them.
 */
function oldWriterFunctions(plan: DeployPlan): string[] {
  return [
    "image_name() { printf '%s\\n' \"${1%%@*}\" | sed 's#:[^/:]*$##'; }",
    // $1: a volume. "<id> <service>" of each companion that runs and writes to it, or that the next
    // copy of the folders starts.
    "folder_writers() {",
    '  _fw_app=" "',
    "  for _fw_ref in \"${APP_IMAGE:-}\" $(sed -n 's/^APP_IMAGE=//p' .env .env.previous 2> /dev/null); do",
    '    if [ -n "$_fw_ref" ]; then _fw_app="$_fw_app$(image_name "$_fw_ref") "; fi',
    "  done",
    `  _fw_ids="$(docker ps -aq --no-trunc --filter "volume=$1" --filter "label=com.docker.compose.project=${composeProjectShell(plan)}" --filter label=com.docker.compose.oneoff=False < /dev/null)" || return 1`,
    "  for _fw_id in $_fw_ids; do",
    `    _fw_state="$(docker inspect --format '{{.State.Status}}' "$_fw_id" 2> /dev/null)" || continue`,
    '    case "$_fw_state" in',
    "      running | restarting | paused) ;;",
    `      *) grep -qs "^$_fw_id " ${LEFT_STOPPED} || continue ;;`,
    "    esac",
    `    _fw_mounts=" $(docker inspect --format '{{range .Mounts}}{{if .RW}}{{.Name}} {{end}}{{end}}' "$_fw_id")" || return 1`,
    '    case "$_fw_mounts" in *" $1 "*) ;; *) continue ;; esac',
    `    _fw_image="$(docker inspect --format '{{.Config.Image}}' "$_fw_id")" || return 1`,
    '    case "$_fw_app" in *" $(image_name "$_fw_image") "*) continue ;; esac',
    `    _fw_service="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$_fw_id")" || return 1`,
    '    case "$_fw_service" in opscrew-*) continue ;; esac',
    '    echo "$_fw_id $_fw_service"',
    "  done",
    "}",
    // $1: the folder's name, $2: its volume, $3: the companions of this plan that write to it. The
    // others that still do, as COMPANIONS_OLD has them.
    "old_writers() {",
    '  _ow_all="$(folder_writers "$2")" || return 1',
    "  printf '%s\\n' \"$_ow_all\" | while read -r _ow_id _ow_service; do",
    '    case " $3 " in *" ${_ow_service:-${3%% *}} "*) continue ;; esac',
    '    echo "$_ow_id $_ow_service ${3%% *} $2 $1"',
    "  done",
    "}",
  ];
}

/** The functions of the lines below (POSIX sh, in the app's folder). */
export function takeoverFunctions(plan: DeployPlan): string[] {
  if (!companionsWrite(plan)) return [];
  return [
    ...oldWriterFunctions(plan),
    // $1: COMPANIONS_OLD or COMPANIONS_REPLACED. Fails when an old companion doesn't run again.
    "companions_back() {",
    '  if [ ! -s "$1" ]; then return 0; fi',
    // The switch back must not take them for leftovers.
    '  _keep_old=1; _old_ids="${_old_ids:-}"',
    "  _cb_failed=0",
    "  while read -r _cb_id _cb_service _cb_new _cb_volume _cb_folder; do",
    '    docker inspect "$_cb_id" > /dev/null 2>&1 < /dev/null || continue',
    '    _old_ids="$_old_ids $_cb_id"',
    '    if ! _cb_now="$(folder_writers "$_cb_volume" < /dev/null)"; then _cb_failed=1; continue; fi',
    "    _cb_free=1",
    `    for _cb_other in $(printf '%s\\n' "$_cb_now" | cut -d ' ' -f 1); do`,
    '      if grep -q "^$_cb_other " "$1"; then continue; fi',
    `      { docker stop -t ${STOP_SECONDS} "$_cb_other" && docker rm "$_cb_other"; } > /dev/null < /dev/null || _cb_free=0`,
    "    done",
    '    if [ "$_cb_free" = 1 ] && docker start "$_cb_id" > /dev/null < /dev/null; then',
    `      ${say("The companion %s writes to the folder %s again, as before this deploy, in the place of %s.", '"$_cb_service"', '"$_cb_folder"', '"$_cb_new"')} >&2`,
    "    else",
    "      _cb_failed=1",
    `      ${say("::error::OpsCrew could not start the companion %s again on the folder %s in the place of %s. The reason is above. On the server, check with docker ps that no other container uses the folder, then run docker start %s.", '"$_cb_service"', '"$_cb_folder"', '"$_cb_new"', '"$_cb_id"')} >&2`,
    "    fi",
    '  done < "$1"',
    '  if [ "$_cb_failed" = 0 ]; then rm -f "$1"; fi',
    '  return "$_cb_failed"',
    "}",
    // What `--remove-orphans` does, but for the old companions.
    "other_leftovers() {",
    `  _ol_services=" $(docker compose --profile '*' config --services 2> /dev/null < /dev/null | tr '\\n' ' ')"`,
    '  case "$_ol_services" in *" app "*) ;; *) return 0 ;; esac',
    `  docker ps -a --no-trunc --filter "label=com.docker.compose.project=${composeProjectShell(plan)}" --filter label=com.docker.compose.oneoff=False --format '{{.ID}} {{.Label "com.docker.compose.service"}}' < /dev/null | while read -r _ol_id _ol_service; do`,
    '    case "$_ol_services" in *" $_ol_service "*) continue ;; esac',
    '    case " ${_old_ids:-} " in *" $_ol_id "*) continue ;; esac',
    `    if grep -qs "^$_ol_id " ${COMPANIONS_OLD} ${COMPANIONS_REPLACED}; then continue; fi`,
    '    docker stop "$_ol_id" > /dev/null < /dev/null && docker rm "$_ol_id" > /dev/null < /dev/null || true',
    "  done",
    "}",
  ];
}

/** Takes the old companions of the last deploy that finished away: this one has nothing to go back to there. */
export function forgetReplacedLines(plan: DeployPlan): string[] {
  if (!companionsWrite(plan)) return [];
  return [
    `if [ -f ${COMPANIONS_REPLACED} ]; then`,
    `  for _old in $(cut -d ' ' -f 1 ${COMPANIONS_REPLACED}); do`,
    // One that runs again is no leftover.
    `    if [ "$(docker inspect --format '{{.State.Running}}' "$_old" 2> /dev/null)" = false ]; then docker rm "$_old" > /dev/null; fi`,
    "  done",
    `  rm -f ${COMPANIONS_REPLACED}`,
    "fi",
  ];
}

const asks = ({ name, volume, writers }: WrittenFolder) =>
  `old_writers ${name} ${volume} ${shellQuote(writers.join(" "))}`;

/**
 * Before the release command: stops the deploy when a companion of `names` that would start there
 * for the first time writes to a folder where an old one still runs. `kept` is the shell test that
 * a companion's container (`$_companion`) runs and stays as it is.
 */
export function takeoverRefusal(
  plan: DeployPlan,
  names: readonly string[],
  kept: string,
): string[] {
  return writtenFolders(plan).flatMap((folder) => {
    const starts = folder.writers.filter((name) => names.includes(name));
    if (starts.length === 0) return [];
    const file = planFilePath(plan);
    return [
      `for _companion in ${starts.join(" ")}; do`,
      `  if ${kept}; then continue; fi`,
      `  if ! _olds="$(${asks(folder)})"; then`,
      `    echo ${shellQuote("::error::Docker did not say which companions run, so OpsCrew started none, and the release command did not run. The reason is above. Deploy again once Docker works.")}`,
      "    exit 1",
      "  fi",
      '  if [ -z "$_olds" ]; then continue; fi',
      `  _old="$(printf '%s\\n' "$_olds" | cut -d ' ' -f 2 | tr '\\n' ' ')"; _old="\${_old% }"`,
      `  ${say(
        `::error::The companion %s writes to the folder ${folder.name}, where %s of the version before still runs. Two at once can damage the data, so OpsCrew started nothing: the release command did not run, and the version before goes on. Keep the old companion's name and folder in ${file}. Or change them in a deploy of its own: take app.releaseCommand and app.dependsOn out, deploy (it stops %s before it starts %s), then put both back.`,
        '"$_companion"',
        '"$_old"',
        '"$_old"',
        '"$_companion"',
      )}`,
      "  exit 1",
      "done",
    ];
  });
}

/** In the deploy's own step, before Compose makes or starts a companion: the old ones stop. */
export function takeoverLines(plan: DeployPlan): string[] {
  const folders = writtenFolders(plan);
  if (folders.length === 0) return [];
  return [
    `if ! { ${folders.map(asks).join(" && ")}; } > ${COMPANIONS_OLD}.new; then`,
    `  echo ${shellQuote("::error::Docker did not say which companions run, so OpsCrew changed none, and the new version was not started. The reason is above. Deploy again once Docker works.")}`,
    "  exit 1",
    "fi",
    `if [ -s ${COMPANIONS_OLD}.new ]; then`,
    // A deploy that failed and was not taken back left its own: those ran with the version that a
    // failure goes back to.
    `  touch ${COMPANIONS_OLD}`,
    "  while read -r _old _old_service _old_new _old_volume _old_folder; do",
    `    if ! grep -q " $_old_volume " ${COMPANIONS_OLD}; then echo "$_old $_old_service $_old_new $_old_volume $_old_folder" >> ${COMPANIONS_OLD}.add; fi`,
    `  done < ${COMPANIONS_OLD}.new`,
    `  if [ -f ${COMPANIONS_OLD}.add ]; then cat ${COMPANIONS_OLD}.add >> ${COMPANIONS_OLD}; rm -f ${COMPANIONS_OLD}.add; fi`,
    "  while read -r _old _old_service _old_new _old_volume _old_folder; do",
    `    ${say("The companion %s stops before %s starts on its folder %s.", '"$_old_service"', '"$_old_new"', '"$_old_folder"')}`,
    `    if ! docker stop -t ${STOP_SECONDS} "$_old" > /dev/null < /dev/null; then`,
    `      ${say("::error::The companion %s did not stop, so %s was not started on its folder %s, and neither was the new version. The reason is above.", '"$_old_service"', '"$_old_new"', '"$_old_folder"')}`,
    `      companions_back ${COMPANIONS_OLD} || true`,
    "      exit 1",
    "    fi",
    `  done < ${COMPANIONS_OLD}.new`,
    "fi",
    `rm -f ${COMPANIONS_OLD}.new`,
    `if [ -f ${COMPANIONS_OLD} ]; then _keep_old=1; fi`,
  ];
}

/** What a deploy whose companions did not start runs before it stops. */
export function takenBackLines(plan: DeployPlan): string[] {
  return companionsWrite(plan) ? [`companions_back ${COMPANIONS_OLD} || true`] : [];
}

/** At the end of a deploy that finished: the old companions stay, stopped, for the check after it. */
export function takeoverDone(plan: DeployPlan): string[] {
  return companionsWrite(plan)
    ? [`if [ -f ${COMPANIONS_OLD} ]; then mv -f ${COMPANIONS_OLD} ${COMPANIONS_REPLACED}; fi`]
    : [];
}

/** An old companion that still writes to a folder the plan gives to `companion`. */
export interface OldCompanion {
  /** Its Compose service: the name it had. */
  service: string;
  companion: string;
  /** The folder, as the plan names it. */
  folder: string;
}

/** What is wrong there, and the way out of it, in plain words (a name may be a shell's `%s`). */
export function oldCompanionText(
  plan: DeployPlan,
  { service, companion, folder }: OldCompanion,
): { problem: string; wayOut: string } {
  return {
    problem: `the container of the companion ${service} still writes to the folder ${folder}, which ${planFilePath(plan)} now gives to the companion ${companion}. Two at once can damage the data`,
    wayOut: `This happens after a deploy that failed when it changed a companion's name. Deploy a version that starts, or give ${companion} its old name ${service} again and deploy`,
  };
}

/**
 * How to stop an old companion's `container` (its name or id, or a shell's conversion), in plain
 * words. The way out where no deploy is one: in the middle of a rotation or of a move.
 */
export function stopOldCompanionText(container: string): string {
  return `Stop the old container with \`docker stop -t ${STOP_SECONDS} ${container}\``;
}

/** An old companion with its container, by name (its id when Docker gives none). */
export interface OldCompanionContainer extends OldCompanion {
  container: string;
}

/** A container of the app's Compose project, as Docker lists it. */
export interface ProjectContainerFacts {
  /** Its name, or its id. */
  container: string;
  service: string;
  image: string;
  running: boolean;
  /** The Docker volumes it writes to. */
  writes: readonly string[];
}

/** An image's name without its tag and digest, as `image_name` has it. */
const imageName = (image: string) => image.replace(/@.*$/, "").replace(/:[^/:]*$/, "");

/**
 * What `old_writers` finds, for code that reads Docker itself: the old companions among
 * `containers` (the Compose project `project`'s) that still write to a folder a companion of the
 * plan writes to.
 */
export function oldCompanions(
  plan: DeployPlan,
  project: string,
  containers: readonly ProjectContainerFacts[],
): OldCompanionContainer[] {
  const app = new Set(
    containers.filter(({ service }) => service === "app").map(({ image }) => imageName(image)),
  );
  return writtenFolders(plan).flatMap(({ name, key, writers }) => {
    const volume =
      plan.dataEncryption === undefined ? `${project}_${key}` : cryptVolumeName(plan.app.name, key);
    return containers
      .filter(
        ({ service, image, running, writes }) =>
          running &&
          writes.includes(volume) &&
          !writers.includes(service) &&
          !service.startsWith("opscrew-") &&
          !app.has(imageName(image)),
      )
      .map(({ container, service }) => ({
        container,
        service,
        companion: writers[0] as string,
        folder: name,
      }));
  });
}

/**
 * Sets `$_olds` to the old companions that still write to a folder of the plan's companions, a line
 * each as `old_writers` prints it, and runs `failed` when Docker doesn't say. Read-only.
 */
export function oldCompanionLines(plan: DeployPlan, failed: readonly string[]): string[] {
  const folders = writtenFolders(plan);
  if (folders.length === 0) return [];
  return [
    ...oldWriterFunctions(plan),
    `if ! _olds="$(${folders.map(asks).join(" && ")})"; then`,
    ...failed.map((line) => `  ${line}`),
    "fi",
  ];
}

/** Runs `line` for each of `$_olds`, with `$_old` (its id), `$_old_service`, `$_old_new` and `$_old_folder` set. */
export function eachOldCompanion(line: string): string {
  return `printf '%s\\n' "$_olds" | while read -r _old _old_service _old_new _old_volume _old_folder; do ${line}; done`;
}
