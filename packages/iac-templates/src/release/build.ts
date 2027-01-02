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

/** The build's name for its image until the release has its own, in a repository no release runs. */
export function buildTag(plan: Pick<DeployPlan, "app">): string {
  return `localhost/opscrew-build/${plan.app.name}:latest`;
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
export function loadImageCommand(plan: Pick<DeployPlan, "app">): string {
  const tag = buildTag(plan);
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
export function removeBuilderLine(plan: DeployPlan): string {
  return `docker buildx rm --force ${builderNames(plan).builder} > /dev/null 2>&1 || true`;
}

/** Builds the commit's image within `memoryMb` and leaves it as `$IMAGE_ID`, under its release's name. */
export function serverBuildLines(plan: DeployPlan, commit: string, memoryMb: number): string[] {
  const { dockerfile, context, platform, seal, label, scan } = releaseBuild(plan, commit);
  const { builder, container } = builderNames(plan);
  const tag = buildTag(plan);
  const secrets = storedValues(plan, releaseBuildValues(plan));
  const hasSecrets = releaseBuildValues(plan).length > 0 && secrets !== undefined;
  const need = memoryMb + BUILD_RESERVE_MB;
  const failed = [
    // The kernel ends the build's process, or the builder itself, which then starts again and counts
    // from nothing: Docker's events tell of both.
    `_memory="$(docker exec ${container} cat /sys/fs/cgroup/memory.events 2> /dev/null || true)"`,
    `_ended="$(docker events --since "$_began" --until "$(($(date +%s) + 2))" --filter container=${container} --filter event=oom --filter event=die --format '{{.Action}}={{index .Actor.Attributes "exitCode"}}' 2> /dev/null || true)"`,
    'case "$_memory $_ended" in',
    `  *"oom_kill "[1-9]* | *"oom="* | *"die=137"*) stop "The build needs more than its ${memoryMb} MB of memory, and the limit kept the app safe from it. Release again with a higher --build-memory, or with --build computer." ;;`,
    "esac",
    'stop "The image could not be built. The lines above say why."',
  ];
  return [
    `_free="$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo)"`,
    `if [ "\${_free:-0}" -lt ${need} ]; then stop "The server has only \${_free:-0} MB of memory free now, and the build needs ${need} MB (${memoryMb} MB for itself and ${BUILD_RESERVE_MB} MB for the app). Release again with --build computer."; fi`,
    // A link in the commit could lead the build to the app's own files on this server.
    `_dockerfile="$(readlink -f ${shellQuote(dockerfile)} || true)"`,
    `_context="$(readlink -f ${shellQuote(context)} || true)"`,
    'for _path in "$_dockerfile" "$_context"; do',
    '  case "$_path/" in "$(readlink -f .)"/*) ;; *) stop "The Dockerfile or the build\'s folder is a link out of the commit, or is missing in it." ;; esac',
    "done",
    `if [ ! -f "$_dockerfile" ]; then stop ${shellQuote(`The commit has no ${dockerfile}.`)}; fi`,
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
    removeBuilderLine(plan),
    `echo "Building on the server, with at most ${memoryMb} MB of memory."`,
    '_began="$(date +%s)"',
    `docker buildx create --name ${builder} --driver docker-container --driver-opt image=${IMAGES.buildkit.ref} --driver-opt memory=${memoryMb}m --driver-opt memory-swap=${memoryMb}m --driver-opt cpu-shares=512 > /dev/null`,
    `if ! docker buildx build --builder ${builder} --platform ${platform} --pull --load --provenance=false --progress=plain -f "$_dockerfile" "$@" --label ${label} --tag ${tag} "$_context"; then`,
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
          ...imageScanLines('"$IMAGE_ID"', scanFromArchive(memoryMb)),
          'rm -rf "$SCAN_DIR"',
        ]
      : [`echo ${shellQuote(NOT_SCANNED)}`]),
  ];
}
