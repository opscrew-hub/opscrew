// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * The app's image when its user releases it (`environment.runner: none`, feature 123): only the
 * server's Docker has it, so no registry gives it a digest, and its version is its id. It runs as
 * `localhost/opscrew/<app>:sha256-<64 hex of the id>`: a tag resolves in both of Docker's image
 * stores and keeps the image from `docker image prune`, and the version is read from it as from a
 * digest. The version that a pipeline deployed before the change stays `<name>@sha256:<hex>`, so a
 * script of such a plan reads both. For any other plan {@link versionedImage} and
 * {@link versionHex} are what they always were.
 */
import { type DeployPlan, releasedByUser } from "@opscrew/plan-schema";

type Released = Pick<DeployPlan, "environment">;

/** The name of the app's local image, without its tag. */
export function localImageBase(plan: Pick<DeployPlan, "app">): string {
  return `localhost/opscrew/${plan.app.name}`;
}

/** Between {@link localImageBase} and the 64 hex digits of the image's id. */
export const LOCAL_MARK = ":sha256-";

/** In the app's folder on the server: what releases keep there. */
export const RELEASE_HOME = ".release";

/** Beside it there, the ids of the images whose release succeeded, the last one first. */
export const RELEASED_IMAGES = `${RELEASE_HOME}/released`;

/** The patterns of a `case` that an image reference with a version matches. */
export function versionedImage(plan: Released): string {
  return releasedByUser(plan) ? `*@sha256:* | *${LOCAL_MARK}*` : "*@sha256:*";
}

/** The 64 hex digits of the version the shell variable `name` holds (`1`, `APP_IMAGE`). */
export function versionHex(plan: Released, name: string): string {
  return releasedByUser(plan) ? `\${${name}##*[@:]sha256[:-]}` : `\${${name}##*@sha256:}`;
}

/**
 * sed's text for what stands before those digits in the image that runs, for every plan: after a
 * return to a pipeline the image its first deploy replaces is still the user's own release, and
 * that deploy's snapshot needs its version too.
 */
export const VERSION_MARK = "[@:]sha256[:-]";

/**
 * `image_local NAME VALUE BASE` refuses anything but {@link localImageBase}'s image under its own
 * id: a tag that names another image than it says would run something nobody approved.
 */
export const LOCAL_IMAGE_FUNCTION = [
  "image_local() {",
  `  case "$2" in "$3"${LOCAL_MARK}*) ;; *) refuse_value "$1" ;; esac`,
  `  _hex="\${2#"$3"${LOCAL_MARK}}"`,
  '  case "$_hex" in "" | *[!0123456789abcdef]*) refuse_value "$1" ;; esac',
  '  if [ "${#_hex}" -ne 64 ]; then refuse_value "$1"; fi',
  '  if [ "$(docker image inspect --format \'{{.Id}}\' "$2" 2> /dev/null || true)" != "sha256:$_hex" ]; then refuse_value "$1"; fi',
  "}",
].join("\n");
