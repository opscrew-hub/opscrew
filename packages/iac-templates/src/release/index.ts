// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * `opscrew/runtime/release.sh` (feature 123, D4): what a pipeline's deploy job does on the server,
 * for an environment no pipeline deploys (`environment.runner: none`). `opscrew release` runs it
 * there over SSH as the deploy user, in the files of the commit it releases, once the commit's image
 * is in the server's Docker.
 *
 * The deploy itself is {@link serverSteps}, the steps of every pipeline OpsCrew writes: the same
 * holds, pause, checks, snapshot and rollback. This file adds only what a pipeline does around them:
 * one release at a time, the check from outside, and the rollback when either fails.
 */
import { finishesAlone } from "@opscrew/core";
import { type DeployPlan, webProcessOf } from "@opscrew/plan-schema";
import { appDir } from "../edge";
import type { RuntimeContext } from "../runtime";
import { shellQuote } from "../runtime/services";
import { runtimeDir } from "../runtime-dir";
import type { RenderedFile } from "../types";
import { accessCheckLines, outsideAccessCheck } from "../workflow/access-check";
import { ROLLBACK_TARGET_FILE, serverSteps, unlessClosedPage } from "../workflow/pipeline-shell";
import { healthPath, planFilePath, provisionCommand } from "../workflow/shared";
import { LOCAL_IMAGE_FUNCTION, LOCAL_MARK, localImageBase } from "./local-image";

/** The script's name in the environment's runtime folder. */
export const RELEASE_SCRIPT = "release.sh";

/** In the app's folder on the server: held for a whole release, so a second one is refused. */
export const RELEASE_LOCK = ".release.lock";

/** What the steps report to each other, in the folder the script runs in. */
const REPORT = ".opscrew-release.env";

/** The exit code of a release that was refused because another one runs. */
export const RELEASE_BUSY_CODE = 75;

/** The script's path in the repository. */
export function releaseScriptPath(plan: DeployPlan): string {
  return `${runtimeDir(plan)}/${RELEASE_SCRIPT}`;
}

/**
 * The check from outside, as a pipeline's. A site with DNS alone is asked at this server's own
 * reverse proxy, since many networks don't lead a request from inside back in.
 */
function outsideCheck(plan: DeployPlan): string[] {
  const { domain, proxied } = plan.dns;
  if (webProcessOf(plan) === undefined || domain === undefined) return [];
  const url = `https://${domain}${healthPath(plan)}`;
  const resolve = proxied ? "" : ` --resolve ${domain}:443:127.0.0.1`;
  const ask = `curl -fsS${resolve} --max-time 30 --retry 5 --retry-delay 3 "${url}" > /dev/null`;
  return [
    "if ! command -v curl > /dev/null 2>&1; then",
    `  echo ${shellQuote(`This server has no curl, so ${url} was not asked. The server checked the new version itself.`)}`,
    'elif [ "$OUTCOME" = finished ]; then',
    ...accessCheckLines(plan, outsideAccessCheck(plan, domain), [
      unlessClosedPage(plan, url, ask, resolve),
    ]).map((line) => (line === "" ? "" : `  ${line}`)),
    "fi",
  ];
}

/** The release script of `plan`, an environment its user releases. */
export function renderReleaseScript(plan: DeployPlan, ctx: RuntimeContext): RenderedFile {
  const app = plan.app.name;
  const dir = runtimeDir(plan);
  const path = releaseScriptPath(plan);
  const server = serverSteps(plan, ctx, {
    onServer: true,
    // No registry has the image, so there is no login.
    registryUser: "",
    registryToken: "",
    files: false,
  });
  const before = [`APP_IMAGE="$APP_IMAGE_BASE${LOCAL_MARK}\${VERSION#sha256:}"`];
  const tag = 'docker tag "$VERSION" "$APP_IMAGE"';
  const check = outsideCheck(plan);
  const deploy = [
    ...server.toServer({
      before,
      guards: [tag],
      checks: server.deployChecks(REPORT),
      pulled: [],
      args: '"$APP_IMAGE"',
      report: REPORT,
    }),
    ...check,
    server.deployed('"$APP_IMAGE"'),
  ];
  const rollback = [
    ...server.toServer({
      before: [...before, 'TARGET_IMAGE="$APP_IMAGE"'],
      guards: [tag],
      checks: [
        ...server.deployChecks(REPORT),
        [
          'if [ "$RUNNING_IMAGE" = "$TARGET_IMAGE" ]; then',
          '  echo "The server already runs this version, so the rollback would change nothing." >&2',
          "  exit 1",
          "fi",
        ].join("\n"),
      ],
      pulled: [],
      args: '"$TARGET_IMAGE" rollback',
      report: REPORT,
    }),
    ...check,
    server.deployed('"$TARGET_IMAGE"'),
  ];
  const stop = (message: string) => `{ echo ${shellQuote(message)} >&2; exit 1; }`;
  const lock = `${appDir(plan)}/${RELEASE_LOCK}`;
  const body = [
    "set -eu",
    'MODE="${1:-}"',
    'VERSION="${2:-}"',
    `case "$MODE" in deploy | rollback) ;; *) ${stop(`Usage: sh ${path} deploy|rollback sha256:<the image's id>`)} ;; esac`,
    `_hex="\${VERSION#sha256:}"`,
    `case "$VERSION" in sha256:*) ;; *) _hex="" ;; esac`,
    'case "$_hex" in *[!0123456789abcdef]*) _hex="" ;; esac',
    `if [ "\${#_hex}" -ne 64 ]; then ${stop("The version is not an image's id (sha256: and 64 hexadecimal digits), so nothing changed.")}; fi`,
    `if [ "$(id -un)" != deploy ]; then ${stop("This script runs as the user deploy, who owns the app's files on the server. Nothing changed.")}; fi`,
    // The folder of the commit's files, whatever folder the script was started in.
    `cd "$(dirname "$0")/${dir
      .split("/")
      .map(() => "..")
      .join("/")}"`,
    `if [ ! -f ${shellQuote(`${dir}/compose.yaml`)} ]; then ${stop(`The files of the release are not beside this script (${dir}/compose.yaml is missing), so nothing changed.`)}; fi`,
    `if [ ! -d ${appDir(plan)} ]; then ${stop(`This server is not set up for ${app}. Run \`${provisionCommand(plan)}\` first. Nothing changed.`)}; fi`,
    `if ! command -v flock > /dev/null 2>&1; then ${stop("This server has no flock (in util-linux), which keeps two releases apart. Install it, then release again. Nothing changed.")}; fi`,
    `if ! { : >> ${lock}; } 2> /dev/null; then ${stop(`The deploy user can't write in ${appDir(plan)}: its disk is full, or the folder isn't that user's. Nothing changed.`)}; fi`,
    `exec 6> ${lock}`,
    `if ! flock -n 6; then echo ${shellQuote(`Another release of ${app} is running on the server, so this one changed nothing. Wait until it ends, then release again.`)} >&2; exit ${RELEASE_BUSY_CODE}; fi`,
    `if ! docker image inspect "$VERSION" > /dev/null 2>&1; then ${stop("The server's Docker doesn't have this version's image, so nothing changed.")}; fi`,
    `APP_IMAGE_BASE=${localImageBase(plan)}`,
    'refuse_value() { echo "The value of $1 is not one OpsCrew passes on to the server, so nothing changed." >&2; exit 1; }',
    LOCAL_IMAGE_FUNCTION,
    // Left by a release that was cut off, such as by a restart of the server.
    `rm -f ${ROLLBACK_TARGET_FILE} ${REPORT}`,
    // Not `if (…)`: the shell would then go on after a step that failed in there.
    "set +e",
    'if [ "$MODE" = deploy ]; then',
    "(",
    ...deploy,
    ")",
    "else",
    "(",
    ...rollback,
    ")",
    "fi",
    "_code=$?",
    'if [ "$_code" -ne 0 ]; then',
    "(",
    ...server.rollback({ guards: [] }),
    ")",
    "fi",
    `rm -f ${ROLLBACK_TARGET_FILE} ${REPORT}`,
    'exit "$_code"',
  ];
  const content = [
    "#!/bin/sh",
    `# Generated by OpsCrew from ${planFilePath(plan)}; \`opscrew provision\` regenerates it.`,
    `# Releases ${app} on its server, where no pipeline deploys it (environment.runner: none).`,
    "# `opscrew release` runs it there as the user deploy, in the files of the commit it releases,",
    "# once the commit's image is in the server's Docker:",
    `#   sh ${path} deploy sha256:<the image's id>`,
    `#   sh ${path} rollback sha256:<the image's id>`,
    "# A release that fails puts the version that ran before back, and the script then fails too.",
    "# Once it began, it goes on to its end, also when the connection to the server is lost.",
    "trap '' HUP",
    ...finishesAlone(body, { resultsMidway: true }),
    "",
  ].join("\n");
  return { path, content, kind: "runtime" };
}
