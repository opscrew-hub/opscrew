// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * The build of a release on the app's own server (feature 123, D3): in a builder of its own, with a
 * limit on its memory, that goes with the build. The commit's own programs run there, so they get the
 * public build values and the build's secrets, and nothing else the server keeps for the app.
 *
 * These are lines of the release's run on the server (`run.ts`): `$run` is its folder, `$files` the
 * commit's files, and `stop` ends it with a message.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { IMAGES } from "../pins";
import { shellQuote } from "../runtime/services";
import { dockerfileSeal } from "../workflow/build";
import { releaseBuildValues } from "../workflow/deploy-values";
import { COMMIT_LABEL } from "../workflow/deployed-line";
import { MIN_MASKED_LENGTH } from "../workflow/encrypted-env";
import { imageScanLines, scanFromArchive } from "../workflow/image-scan";
import { buildValueLines } from "../workflow/pipeline-shell";
import { storedValues } from "../workflow/secret-store";
import { buildArch, DEPLOY_SECRETS } from "../workflow/shared";
import { LOCAL_MARK, localImageBase } from "./local-image";

/** What a build on the server gets when the user names no other amount (research R9). */
export const BUILD_MEMORY_MB = 2048;

/** The least a build can work with at all. */
export const MIN_BUILD_MEMORY_MB = 512;

/** What stays free for the app and the system beside a build. */
export const BUILD_RESERVE_MB = 512;

/** The free disk a build needs for its layers, its packages and the finished image. */
export const BUILD_DISK_MB = 5120;

/** The most minutes that Docker may take to start the builder where nobody is there to end it. */
const BUILDER_MINUTES = 10;

/** And the image's scan, which downloads its list of vulnerabilities first. */
const SCAN_MINUTES = 15;

/** The repository of {@link buildTag}'s names, which no release runs. */
export function buildRepository(plan: Pick<DeployPlan, "app">): string {
  return `localhost/opscrew-build/${plan.app.name}`;
}

/** The name the release `id` has for its image until the image has its own; no other build's. */
export function buildTag(plan: Pick<DeployPlan, "app">, id: string): string {
  if (!/^[a-z0-9]{8,64}$/.test(id)) throw new Error("A release's id has an unexpected form.");
  return `${buildRepository(plan)}:${id}`;
}

/** What a build on the server may use. */
export interface BuildLimits {
  /** In MB, or the shell's variable that holds it, in braces. */
  memoryMb: number | `\${${string}}`;
  /** The shell's variable with the most minutes it may take; absent: as long as it takes, as every step. */
  minutes?: string;
}

/** What a release's build makes of the plan, for whichever Docker runs it. */
export interface ReleaseBuild {
  /** The Dockerfile's path in the commit. */
  dockerfile: string;
  /** The build context's path in the commit, `.` for all of it. */
  context: string;
  /** The server's CPU, as a platform (`linux/arm64`). */
  platform: string;
  /** What is added to the end of the commit's Dockerfile; none when it is complete. */
  seal: string[];
  /** The label that says the commit. */
  label: string;
  /** Whether the plan asks for the image scan. */
  scan: boolean;
}

/** {@link ReleaseBuild} of `plan` at `commit`. */
export function releaseBuild(plan: DeployPlan, commit: string): ReleaseBuild {
  return {
    dockerfile: plan.app.dockerfile || "Dockerfile",
    context: plan.app.buildContext || ".",
    platform: `linux/${buildArch(plan)}`,
    seal: dockerfileSeal(plan),
    label: `${COMMIT_LABEL}=${commit}`,
    scan: plan.security.imageScan,
  };
}

/** What a release says where the plan turned the scan off. */
export const NOT_SCANNED =
  "The image was not scanned for known vulnerabilities: security.imageScan is off in opscrew/plan.yaml.";

/**
 * One line for the server: loads the image that arrives on stdin (as `docker save` wrote
 * {@link buildTag}), gives it the name its release runs, and prints its id there. Docker unpacks the
 * whole archive before it keeps an image, so a cut connection leaves none.
 */
export function loadImageCommand(plan: Pick<DeployPlan, "app">, id: string): string {
  const tag = buildTag(plan, id);
  return [
    "docker load > /dev/null",
    `id="$(docker image inspect --format '{{.Id}}' ${tag})"`,
    `docker tag "$id" "${localImageBase(plan)}${LOCAL_MARK}\${id#sha256:}"`,
    `docker image rm ${tag} > /dev/null`,
    'echo "$id"',
  ].join(" && ");
}

/** The name of the builder, and of the one container it runs in. */
function builderNames(plan: DeployPlan): { builder: string; container: string } {
  const builder = `opscrew-release-${plan.app.name}`;
  return { builder, container: `buildx_buildkit_${builder}0` };
}

/** Removes the builder with everything it kept; nothing when there is none. */
function removeBuilderLine(plan: DeployPlan): string {
  return `docker buildx rm --force ${builderNames(plan).builder} > /dev/null 2>&1 || true`;
}

/** Removes what a release that was cut off left in the server's Docker; nothing when there is none. */
export function removeBuildLines(plan: DeployPlan): string[] {
  const { container } = builderNames(plan);
  return [
    removeBuilderLine(plan),
    // Also without buildx's own note of the builder.
    `docker rm --force ${container} > /dev/null 2>&1 || true`,
    `docker volume rm ${container}_state > /dev/null 2>&1 || true`,
    `for _left in $(docker images --format '{{.Repository}}:{{.Tag}}' ${buildRepository(plan)} 2> /dev/null || true); do docker image rm "$_left" > /dev/null 2>&1 || true; done`,
  ];
}

/**
 * `hide_secrets` copies its input with each line of the build's secrets replaced, as the Git hosts do
 * in a pipeline's log; lines of a few characters stay, as there. The shell itself does it: no other
 * program shows a line as soon as it is there on every system, or keeps the values out of its
 * arguments.
 */
const HIDE_SECRETS = [
  "hide_secrets() {",
  // The longest first: a short one within a long one would leave the rest of it.
  `  _hidden="$(awk '{ sub(/\\r$/, "") } length($0) >= ${MIN_MASKED_LENGTH} { print length($0) "\\t" $0 }' "$BUILD_SECRETS_DIR"/* 2> /dev/null | sort -rn | cut -f 2-)"`,
  "  set -f",
  '  while IFS= read -r _line || [ -n "$_line" ]; do',
  '    IFS="$_newline"',
  "    for _secret in $_hidden; do",
  '      while :; do case "$_line" in *"$_secret"*) _line="${_line%%"$_secret"*}***${_line#*"$_secret"}" ;; *) break ;; esac; done',
  "    done",
  "    IFS=",
  `    printf '%s\\n' "$_line"`,
  "  done",
  "}",
  "_newline='",
  "'",
];

/**
 * The Dockerfile's and the context's real paths, `$_dockerfile` and `$_context`. A link in the commit
 * could lead the build to the app's own files on this server, so one that leaves the commit stops.
 */
export function buildPathLines(plan: Pick<DeployPlan, "app">): string[] {
  const dockerfile = plan.app.dockerfile || "Dockerfile";
  const context = plan.app.buildContext || ".";
  return [
    `_dockerfile="$(readlink -f ${shellQuote(dockerfile)} || true)"`,
    `_context="$(readlink -f ${shellQuote(context)} || true)"`,
    'for _path in "$_dockerfile" "$_context"; do',
    '  case "$_path/" in "$(readlink -f .)"/*) ;; *) stop "The Dockerfile or the build\'s folder is a link out of the commit, or is missing in it." ;; esac',
    "done",
    `if [ ! -f "$_dockerfile" ]; then stop ${shellQuote(`The commit has no ${dockerfile}.`)}; fi`,
  ];
}

/**
 * Builds the image of `run`'s commit within its limits and leaves it as `$IMAGE_ID`, under its
 * release's name. `run` has checked words, or the shell's variables that hold them.
 */
export function serverBuildLines(
  plan: DeployPlan,
  run: { id: string; commit: string },
  { memoryMb, minutes }: BuildLimits,
): string[] {
  const { platform, seal, label, scan } = releaseBuild(plan, run.commit);
  const { builder, container } = builderNames(plan);
  const tag = `${buildRepository(plan)}:${run.id}`;
  const secrets = storedValues(plan, releaseBuildValues(plan));
  const hasSecrets = releaseBuildValues(plan).length > 0 && secrets !== undefined;
  const need =
    typeof memoryMb === "number"
      ? memoryMb + BUILD_RESERVE_MB
      : `$((${memoryMb} + ${BUILD_RESERVE_MB}))`;
  // A signed release can't be given options: its limit is in the plan.
  const [more, elsewhere] =
    minutes === undefined
      ? [
          "Release again with a higher --build-memory, or with --build computer.",
          "Release again with --build computer.",
        ]
      : [
          "Raise environment.signedReleases.buildMemoryMb in opscrew/plan.yaml and run opscrew provision, or build on your computer: opscrew release --build computer.",
          "Sign it again later, or build on your computer: opscrew release --build computer.",
        ];
  const within = minutes === undefined ? "" : `timeout -k 30 "$((${minutes} * 60))" `;
  const create = `docker buildx create --name ${builder} --driver docker-container --driver-opt image=${IMAGES.buildkit.ref} --driver-opt memory=${memoryMb}m --driver-opt memory-swap=${memoryMb}m --driver-opt cpu-shares=512 --bootstrap > /dev/null`;
  const build = `${within}docker buildx build --builder ${builder} --platform ${platform} --pull --load --provenance=false --progress=plain -f "$_dockerfile" "$@" --label ${label} --tag ${tag} "$_context"`;
  const failed = [
    // The kernel ends the build's process, or the builder itself, which then can't be asked any more:
    // Docker's events tell of both.
    `_memory="$(docker exec ${container} cat /sys/fs/cgroup/memory.events 2> /dev/null || true)"`,
    `_ended="$(docker events --since "$_began" --until "$(($(date +%s) + 2))" --filter container=${container} --filter event=oom --filter event=die --format '{{.Action}}={{index .Actor.Attributes "exitCode"}}' 2> /dev/null || true)"`,
    'case "$_memory $_ended" in',
    `  *"oom_kill "[1-9]* | *"oom="* | *"die=137"*) stop "The build needs more than its ${memoryMb} MB of memory, and the limit kept the app safe from it. ${more}" ;;`,
    "esac",
    ...(minutes === undefined
      ? []
      : [
          `if [ "$(($(date +%s) - _began))" -ge "$((${minutes} * 60))" ]; then stop "The build took longer than ${minutes} minutes, the most it may take here, so it was ended."; fi`,
        ]),
    'stop "The image could not be built. The lines above say why."',
  ];
  return [
    `_free="$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo)"`,
    `if [ "\${_free:-0}" -lt ${need} ]; then stop "The server has only \${_free:-0} MB of memory free now, and the build needs ${need} MB (${memoryMb} MB for itself and ${BUILD_RESERVE_MB} MB for the app). ${elsewhere}"; fi`,
    ...buildPathLines(plan),
    ...(seal.length === 0
      ? []
      : [`printf '%s\\n' "" ${seal.map(shellQuote).join(" ")} >> "$_dockerfile"`]),
    'BUILD_SECRETS_DIR="$run/build"',
    'mkdir -m 700 "$BUILD_SECRETS_DIR"',
    ...(hasSecrets ? [secrets.take] : []),
    "set --",
    ...buildValueLines(
      { has: '[ -s "$run/values" ]', print: 'cat "$run/values"' },
      hasSecrets ? { has: "true", print: secrets.read(DEPLOY_SECRETS.buildSecrets) } : undefined,
    ),
    `echo "Building on the server, with at most ${memoryMb} MB of memory."`,
    '_began="$(date +%s)"',
    minutes === undefined
      ? create
      : `if ! timeout -k 30 ${BUILDER_MINUTES * 60} ${create}; then stop "Docker could not start the builder, or not within ${BUILDER_MINUTES} minutes, so nothing was built. Lines above may say why. Look at the server's Docker, then sign the release again."; fi`,
    // Buildx's own setting would start it again with the server.
    `docker update --restart=no ${container} > /dev/null`,
    ...(hasSecrets
      ? [
          ...HIDE_SECRETS,
          `{ if ${build}; then echo 0 > "$run/built"; else echo 1 > "$run/built"; fi; } 2>&1 | hide_secrets`,
          'if [ "$(cat "$run/built")" != 0 ]; then',
        ]
      : [`if ! ${build}; then`]),
    ...failed.map((line) => `  ${line}`),
    "fi",
    'rm -rf "$BUILD_SECRETS_DIR"',
    removeBuilderLine(plan),
    `IMAGE_ID="$(docker image inspect --format '{{.Id}}' ${tag})"`,
    `docker tag "$IMAGE_ID" "${localImageBase(plan)}${LOCAL_MARK}\${IMAGE_ID#sha256:}"`,
    // A second name would keep the image when a later release removes it by its id.
    `docker image rm ${tag} > /dev/null`,
    ...(scan
      ? [
          'SCAN_DIR="$run/scan"',
          ...imageScanLines(
            '"$IMAGE_ID"',
            minutes === undefined
              ? scanFromArchive(memoryMb)
              : `IMAGE="$IMAGE" SCAN_DIR="$SCAN_DIR" timeout -k 30 ${SCAN_MINUTES * 60} sh -c ${shellQuote(scanFromArchive("$1"))} sh "${memoryMb}"`,
          ),
          'rm -rf "$SCAN_DIR"',
        ]
      : [`echo ${shellQuote(NOT_SCANNED)}`]),
  ];
}
