// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import { holdReasonCase, type NotDeployedReason } from "@opscrew/core";
import { appCopyServers, type DeployPlan, isCloudTarget, linuxGsmOf } from "@opscrew/plan-schema";
import { versionHex } from "../release/local-image";
import { shellQuote } from "../runtime/services";
import { CANARY_INPUTS, canaryOnServer, environmentName, imageOutput, run } from "./shared";

/**
 * The deploy's one fixed line in its log, for whoever reads the run (#509):
 * `opscrew-deployed: <environment> <commit> <digest>` for each server the run put the image live
 * on, or `opscrew-deployed: <environment> none <reason>` when it put nothing live. A failed deploy
 * prints none.
 */
const PREFIX = "opscrew-deployed:";

/** The image label the pipelines build with, which says the image's commit. */
export const COMMIT_LABEL = "dev.opscrew.commit";

/**
 * Whether the plan's deploy prints the line: an app deployed as an image to a server (or this
 * computer), not a native game, a Portainer, a hosting account or a managed cloud.
 */
export function saysDeployed(plan: DeployPlan): boolean {
  const { provider } = plan.target;
  return (
    linuxGsmOf(plan) === undefined &&
    (isCloudTarget(plan.target) || provider === "own" || provider === "localhost")
  );
}

/** `line` once for each server that runs the app. */
function perServer(plan: DeployPlan, line: string): string[] {
  return Array(1 + appCopyServers(plan).length).fill(line);
}

/** The sh command that prints that this run put nothing live, and why. */
export function sayNotDeployed(plan: DeployPlan, reason: NotDeployedReason): string {
  const line = shellQuote(`${PREFIX} ${environmentName(plan)} none ${reason}`);
  return `printf '%s\\n' ${perServer(plan, line).join(" ")}`;
}

/** {@link sayNotDeployed} with the word of the hold in the shell variable `held`. */
export function sayHeld(plan: DeployPlan, held: string): string {
  return holdReasonCase(held, (reason) => sayNotDeployed(plan, reason));
}

/**
 * GitHub's: `command`'s output goes into the run's summary too. The line in the log is enough, so a
 * summary that can't be written never fails the step.
 */
export function inSummary(command: string): string {
  return `${command} | tee -a "$GITHUB_STEP_SUMMARY" || true`;
}

/** GitHub's: copies the line that a script on the server printed into `file` to the summary. */
export function summaryFrom(plan: DeployPlan, file: string): string {
  const reasons: readonly NotDeployedReason[] = ["waiting", "paused", "held"];
  const lines = reasons.map(
    (reason) => `-e ${shellQuote(`${PREFIX} ${environmentName(plan)} none ${reason}`)}`,
  );
  return `grep -xF ${lines.join(" ")} ${file} >> "$GITHUB_STEP_SUMMARY" || true`;
}

/**
 * GitHub's, Forgejo's and Gitea's step after the health check: the line for each server. The commit
 * is the one in the image's commit tag, which its build or its provenance check gave the job.
 * `started` is the health step's condition: before a move's switch the start step already said
 * that the move holds the app. A canary run prints none: the version that ran still serves.
 */
export function deployedStep(plan: DeployPlan, started: string): string[] {
  if (!saysDeployed(plan)) return [];
  const canary = canaryOnServer(plan) ? ` && inputs.${CANARY_INPUTS.mode} != 'canary'` : "";
  const line = `"${PREFIX} ${environmentName(plan)} $commit $digest"`;
  return [
    "- name: Say what was deployed",
    `  if: ${started}${canary}`,
    "  env:",
    `    IMAGE: ${imageOutput(plan, "image")}`,
    `    TAG: ${imageOutput(plan, "tag")}`,
    ...run([
      "set -euo pipefail",
      "# The commit tag is <commit>, or <commit>-<env> outside prod.",
      'commit="${TAG##*:}"',
      'commit="${commit%%-*}"',
      'if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then commit=-; fi',
      'digest="${IMAGE##*@}"',
      'if [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then digest=-; fi',
      inSummary(`printf '%s\\n' ${perServer(plan, line).join(" ")}`),
    ]),
  ];
}

/**
 * The other pipelines' lines after the start script (POSIX sh): nothing unless it finished
 * (`$OUTCOME`). The commit is what the image's {@link COMMIT_LABEL} says, which `readLabel` prints;
 * `image` is the shell word of the image the job deployed. A move's copied data never gets here:
 * `opscrew retarget` works only with a repository on GitHub.
 */
export function pipelineDeployedLines(
  plan: DeployPlan,
  o: { image: string; readLabel: string },
): string {
  const hex = "*[!0123456789abcdef]*";
  return [
    'if [ "$OUTCOME" = finished ]; then',
    `  DEPLOYED_COMMIT="$( ${o.readLabel} 2> /dev/null || true)"`,
    `  case "$DEPLOYED_COMMIT" in ${hex}) DEPLOYED_COMMIT=- ;; esac`,
    '  if [ "${#DEPLOYED_COMMIT}" -ne 40 ]; then DEPLOYED_COMMIT=-; fi',
    `  DEPLOYED_DIGEST=${o.image}`,
    `  DEPLOYED_DIGEST="${versionHex(plan, "DEPLOYED_DIGEST")}"`,
    `  case "$DEPLOYED_DIGEST" in ${hex}) DEPLOYED_DIGEST=- ;; esac`,
    '  if [ "${#DEPLOYED_DIGEST}" -eq 64 ]; then DEPLOYED_DIGEST="sha256:$DEPLOYED_DIGEST"; else DEPLOYED_DIGEST=-; fi',
    `  echo "${PREFIX} ${environmentName(plan)} $DEPLOYED_COMMIT $DEPLOYED_DIGEST"`,
    "fi",
  ].join("\n");
}
