// biome-ignore-all lint/suspicious/noTemplateCurlyInString: GitHub Actions and shell syntax, not JS templates.
/**
 * The GitHub workflow of a Docker Swarm's pull-request previews (feature 113, ADR 0026): it builds
 * each pull request from a branch of the repository and asks for its preview with nothing but the
 * number and the image's digest. The user's own Swarm is asked over SSH, whose key runs only the
 * preview helper; a Swarm in the user's Portainer through its preview gate (`preview-gate.ts`),
 * which runs the same helper, so both answer alike.
 */
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, previewWorkflowPathFor } from "@opscrew/plan-schema";
import { ACTIONS } from "../pins";
import type { RenderContext, RenderedFile } from "../types";
import { buildJob, buildReads } from "../workflow/build";
import { onForge } from "../workflow/forgejo-gitea";
import { checkSshPort, sshKeySetup, sshOptsLine } from "../workflow/index";
import { pushPaths } from "../workflow/paths";
import {
  afterRemovalSteps,
  PREVIEW_ARTIFACT_FILE,
  type PreviewWords,
  previewArtifactName,
  reportJob,
} from "../workflow/preview";
import {
  CHECK_IMAGE,
  DEPLOY_SECRETS,
  deploySecretName,
  githubEnvironment,
  job,
  opscrew,
  PREVIEW_GATE_SECRET,
  planFilePath,
  provisionCommand,
  run,
  secret,
} from "../workflow/shared";
import { templateOf } from "../workflow/template";
import {
  hasPreviewGate,
  previewGateMinutes,
  previewGateStackName,
  previewGateUrl,
} from "./preview-gate";
import { checkSshUser, SWARM_PREVIEW_HELPER_PATH, swarmPreviewStackPrefix } from "./previews";

const OWN_PULL =
  "github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]'";
const READY = `${OWN_PULL} && github.event.action != 'closed' && !github.event.pull_request.draft`;
const NUMBER = "${{ github.event.pull_request.number }}";
const HEAD_COMMIT = "${{ github.event.pull_request.head.sha }}";

/** Why the preview helper refuses, for the pull request's comment. */
const REFUSED = {
  tampered: "the recipe there is not the one you approved",
  swarm: "its Docker Swarm is not the one you approved the previews for",
  memory: "the preview would take more memory than the recipe allows",
  label: "a stack of that name there is not one of OpsCrew's previews",
};

/** How the workflow asks for a preview. Its scripts leave the answer in `out`, its code in `code`. */
interface Way extends PreviewWords {
  /** What the workflow's header says of it. */
  about: string[];
  /** The steps before it can ask. */
  setup: string[];
  /** The permissions of the job that starts a preview. */
  permissions: string[];
  /** The `env:` lines of the step that starts a preview, and of the one that removes it. */
  up: string[];
  down: string[];
  /** Asks for the preview, once `NUMBER` and `DIGEST` are set. */
  askUp: string[];
  askDown: string[];
}

/** The user's own Swarm: a key whose forced command is the preview helper. */
function overSsh(plan: DeployPlan, ctx: RenderContext, sshUser: string): Way {
  checkSshPort(ctx.sshPort);
  const host = `    HOST: ${secret(plan, DEPLOY_SECRETS.host)}`;
  const connect = [sshOptsLine(ctx.sshPort, false, false), "code=0"];
  return {
    who: "Swarm manager",
    unreachable: `OpsCrew could not reach your Docker Swarm's manager over SSH, so nothing changed. Check that it runs (\`${opscrew(plan, "preview list")}\`), then re-run this workflow.`,
    refused: REFUSED,
    removesAgain: "every hour",
    about: [
      `# Builds each pull request from a branch of this repository and asks your Docker Swarm manager`,
      `# to deploy an isolated stack (${swarmPreviewStackPrefix(plan.app.name)}<number>) via the forced command`,
      `# ${SWARM_PREVIEW_HELPER_PATH} ${plan.app.name}. The manager verifies the SHA-256 recipe and accepts`,
      `# only a PR number and a sha256 image digest. \`${opscrew(plan, "preview list")}\` lists active previews.`,
    ],
    setup: sshKeySetup(plan, false),
    // The helper pulls a private image with this job's own token.
    permissions: ["contents: read", "packages: read"],
    up: [host, "    REGISTRY_TOKEN: ${{ secrets.GITHUB_TOKEN }}"],
    down: [host],
    askUp: [
      ...connect,
      // Sends ONLY the PR number and sha256 digest; the forced command renders the stack itself.
      `out="$(printf '%s\\n' "$REGISTRY_TOKEN" | ssh "\${ssh_opts[@]}" "${sshUser}@\${HOST}" "up $NUMBER $DIGEST")" || code=$?`,
      "unset REGISTRY_TOKEN",
    ],
    askDown: [
      ...connect,
      `out="$(ssh "\${ssh_opts[@]}" "${sshUser}@\${HOST}" "down $NUMBER" < /dev/null)" || code=$?`,
    ],
  };
}

/**
 * How often a request asks again, about 30 seconds apart, while the gate says it is busy (its 503 and
 * 429): 10 minutes at most, which the job's time limit has room for beside the longest request.
 */
const BUSY_TRIES = 20;

/**
 * A Swarm in the user's Portainer: one HTTPS request to the preview gate, whose token is all GitHub
 * has. The gate answers with the helper's words and `exit <code>`, after an empty line every few
 * seconds while it works. A request without a whole answer is sent again: the gate ends the same
 * way for the same request, and the later one ends the wait of the one before. One the gate has no
 * place for, as when many pull requests are closed at once, waits its turn ({@link BUSY_TRIES}).
 */
function throughGate(plan: DeployPlan): Way {
  const url = previewGateUrl(plan);
  const token = [`    GATE_TOKEN: ${secret(plan, PREVIEW_GATE_SECRET)}`, `    GATE: ${url}`];
  const ask = [
    "ask() {",
    "  local try=1 busy=0 status last",
    "  while :; do",
    '    : > "$RUNNER_TEMP/gate"',
    "    # The token is in a file only this shell has, never on a command line.",
    `    status="$(printf '%s\\n' "$1" | curl -sS --proto '=https' --connect-timeout 20 --max-time ${previewGateMinutes(plan) * 60 + 120} --max-filesize 1048576 -H @<(printf 'Authorization: Bearer %s\\n' "$GATE_TOKEN") -H 'Content-Type: text/plain' --data-binary @- -o "$RUNNER_TEMP/gate" -w '%{http_code}' "$GATE")" || true`,
    `    out="$(tr -d '\\r' < "$RUNNER_TEMP/gate" | grep -v '^$' || true)"`,
    "    last=\"${out##*$'\\n'}\"",
    '    if [[ "$status" == 200 && "$last" =~ ^exit\\ ([0-9]{1,3})$ ]]; then',
    '      code="${BASH_REMATCH[1]}"',
    "      out=\"${out%$'\\n'*}\"",
    "      return 0",
    "    fi",
    `    if [[ ( "$status" == 503 || "$status" == 429 ) && "$busy" -lt ${BUSY_TRIES} ]]; then`,
    "      busy=$((busy + 1))",
    '      echo "The preview gate is busy with other pull requests (HTTP $status). Asking again in half a minute."',
    "      sleep $((25 + RANDOM % 11))",
    "      continue",
    "    fi",
    '    echo "The preview gate gave no whole answer (HTTP $status)."',
    '    if [[ "$status" == 4?? || "$try" -eq 3 ]]; then break; fi',
    "    try=$((try + 1))",
    "    sleep 10",
    "  done",
    "  code=255",
    "  out=",
    '  if [[ "$status" == 401 ]]; then',
    `    echo "::error::The preview gate refused the token in ${deploySecretName(plan, PREVIEW_GATE_SECRET)}. \\\`${provisionCommand(plan)}\\\` sets it again."`,
    "  fi",
    "}",
  ];
  return {
    who: "preview gate",
    unreachable: `The preview gate gave no whole answer, so OpsCrew does not know whether the preview changed. Look at the stack ${previewGateStackName(plan.app.name)} in your Portainer, then re-run this workflow.`,
    refused: REFUSED,
    removesAgain: "every hour",
    about: [
      "# Builds each pull request from a branch of this repository and asks the preview gate in your",
      `# Portainer to run it as a stack of its own (${swarmPreviewStackPrefix(plan.app.name)}<number>). The gate`,
      "# builds that stack from the recipe you approved, and accepts only a pull request's number and an",
      "# image's sha256 digest. GitHub has a token for the gate, and none for Portainer or Docker.",
      `# \`${opscrew(plan, "preview list")}\` lists the previews.`,
    ],
    setup: [],
    permissions: [],
    up: token,
    down: token,
    askUp: [...ask, 'ask "up $NUMBER $DIGEST"'],
    askDown: [...ask, 'ask "down $NUMBER"'],
  };
}

/**
 * Renders `.github/workflows/opscrew-preview[-<key>].yml` for the previews of a Docker Swarm. Of the
 * built image only the `sha256:<64 hex>` digest goes on, with the pull request's number; `sshUser` is
 * the login of the user's own Swarm.
 */
export function renderSwarmPreviewWorkflow(
  plan: DeployPlan,
  ctx: RenderContext,
  options: { sshUser?: string } = {},
): RenderedFile {
  const previews = plan.environment?.previews;
  if (previews === undefined) {
    throw new OpsCrewError(
      "INTERNAL",
      `OpsCrew rendered a Swarm preview workflow for ${planFilePath(plan)}, which has no previews.`,
    );
  }
  if (onForge(plan)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "OpsCrew's previews on a Docker Swarm work only for a repository on GitHub.",
      { hint: "Remove environment.previews from the environment's plan." },
    );
  }
  const way = hasPreviewGate(plan)
    ? throughGate(plan)
    : overSsh(plan, ctx, checkSshUser(options.sshUser));
  const path = previewWorkflowPathFor(plan.app.key);
  const key = plan.app.key;
  const paths = pushPaths(
    { ...plan, cicd: { ...plan.cicd, workflowPath: path } },
    buildReads(plan),
    ctx,
  );
  const environment = githubEnvironment(plan);
  const zoneEsc = previews.domain.replaceAll(".", "\\.");
  const readSwarmAnswer = (request: "up" | "down"): string[] => {
    const refused =
      "2 refused (request|option|path|command|number|digest|token|tampered|prefix|swarm|memory|label)|6 busy [0-9]{1,6}";
    const exact =
      request === "up"
        ? `[[ "$answer" =~ ^(0\\ running|5\\ seed-failed)\\ pr-${NUMBER}-[a-z0-9]{10}\\.${zoneEsc}$ ]]`
        : `[[ "$answer" == "0 removed $NUMBER" || "$answer" == "7 removing $NUMBER" ]]`;
    return [
      "state=error",
      "detail=",
      "last=\"${out##*$'\\n'}\"",
      request === "up"
        ? `known='^(${refused}|3 cap [0-9]{1,2}/[0-9]{1,2}|4 failed (pull|release|start|edge|remove|docker))$'`
        : `known='^(${refused}|4 failed (remove|docker))$'`,
      'if [[ "$code" -eq 255 ]]; then',
      "  state=unreachable",
      "elif [[ \"$last\" == 'opscrew-swarm-preview: '* ]]; then",
      '  answer="$code ${last#opscrew-swarm-preview: }"',
      `  if ${exact} || [[ "$answer" =~ $known ]]; then`,
      '    answer="${answer#* }"',
      '    state="${answer%% *}"',
      '    detail="${answer#* }"',
      "  fi",
      "fi",
      '{ echo "state=$state"; echo "detail=$detail"; } >> "$GITHUB_OUTPUT"',
      `echo "The ${way.who} answered: $state $detail"`,
    ];
  };

  // A little more than the longest request; the job's other steps take seconds.
  const timeoutMinutes = previewGateMinutes(plan) + 15;
  const deployJobLines = job({
    id: "deploy",
    name: "Start or update the Swarm preview",
    timeoutMinutes,
    needs: "build",
    if: `\${{ ${READY} }}`,
    ...(environment === undefined
      ? {}
      : { environment: { name: environment, url: "${{ steps.up.outputs.url }}" } }),
    permissions: way.permissions,
    outputs: [
      "state: ${{ steps.up.outputs.state }}",
      "detail: ${{ steps.up.outputs.detail }}",
      "url: ${{ steps.up.outputs.url }}",
    ],
    steps: [
      ...way.setup,
      "- id: up",
      `  name: Ask the ${way.who} to deploy the PR preview stack`,
      "  env:",
      ...way.up,
      "    IMAGE: ${{ needs.build.outputs.image }}",
      `    NUMBER: ${NUMBER}`,
      `    SEE: ${opscrew(plan, "preview logs")} <number>`,
      ...run([
        "set -uo pipefail",
        ...CHECK_IMAGE,
        'DIGEST="${IMAGE#*@}"',
        'if [[ ! "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]; then echo "::error::Expected a sha256 image digest"; exit 1; fi',
        ...way.askUp,
        ...readSwarmAnswer("up"),
        "url=",
        // A preview whose seed failed runs too, only without its test data.
        'if [[ "$state" == running || "$state" == seed-failed ]]; then',
        '  url="https://$detail"',
        "fi",
        'echo "url=$url" >> "$GITHUB_OUTPUT"',
        'if [[ "$state" == seed-failed ]]; then echo "::warning::The preview runs, but its seed command failed. See its log with: ${SEE}"; fi',
      ]),
      "- name: Stop unless the preview runs",
      "  if: steps.up.outputs.url == ''",
      "  env:",
      "    STATE: ${{ steps.up.outputs.state }}",
      "    DETAIL: ${{ steps.up.outputs.detail }}",
      ...run([
        'echo "::error::The Swarm preview did not start ($STATE $DETAIL); the pull request\'s comment says why."',
        "exit 1",
      ]),
      "- name: Write preview metadata artifact",
      "  if: steps.up.outputs.url != ''",
      "  env:",
      "    PREVIEW_URL: ${{ steps.up.outputs.url }}",
      "    PREVIEW_STATE: ${{ steps.up.outputs.state }}",
      `    PREVIEW_PR: ${NUMBER}`,
      `    PREVIEW_COMMIT: ${HEAD_COMMIT}`,
      `    PREVIEW_APP: ${plan.app.name}`,
      ...run([
        "set -euo pipefail",
        `node -e 'const fs=require("node:fs");fs.writeFileSync(process.env.RUNNER_TEMP+"/${PREVIEW_ARTIFACT_FILE}",JSON.stringify({url:process.env.PREVIEW_URL,state:process.env.PREVIEW_STATE,pr:Number(process.env.PREVIEW_PR),commit:process.env.PREVIEW_COMMIT,app:process.env.PREVIEW_APP},null,2)+"\\n");'`,
      ]),
      "- name: Publish preview URL artifact",
      "  if: steps.up.outputs.url != ''",
      `  uses: ${ACTIONS.uploadArtifact}`,
      "  with:",
      `    name: ${previewArtifactName(plan.app.key)}`,
      `    path: \${{ runner.temp }}/${PREVIEW_ARTIFACT_FILE}`,
      `    retention-days: ${previews.lifetimeDays}`,
      "    if-no-files-found: error",
    ],
  });

  const removeJobLines = job({
    id: "remove",
    name: "Remove the Swarm preview",
    timeoutMinutes,
    if: `\${{ ${OWN_PULL} && github.event.action == 'closed' }}`,
    ...(environment === undefined ? {} : { environment: { name: environment, deployment: false } }),
    permissions: ["deployments: write", "packages: write", "pull-requests: write"],
    steps: [
      ...way.setup,
      "- id: down",
      `  name: Ask the ${way.who} to remove the PR preview stack`,
      "  env:",
      ...way.down,
      `    NUMBER: ${NUMBER}`,
      ...run(["set -uo pipefail", ...way.askDown, ...readSwarmAnswer("down")]),
      ...afterRemovalSteps(plan, previews, way),
      // `removing`: the deploy that still runs for the pull request removes the preview at its end.
      "- name: Stop unless the preview is removed",
      "  if: steps.down.outputs.state != 'removed' && steps.down.outputs.state != 'removing'",
      "  env:",
      "    STATE: ${{ steps.down.outputs.state }}",
      "    DETAIL: ${{ steps.down.outputs.detail }}",
      ...run([
        `echo "::error::The ${way.who} did not confirm the preview removal ($STATE $DETAIL)."`,
        "exit 1",
      ]),
    ],
  });

  const skippedJobLines = job({
    id: "skipped",
    name: "Say why there is no preview",
    if: `\${{ !(${OWN_PULL}) && github.event.action != 'closed' }}`,
    permissions: [],
    steps: [
      "- name: Say why there is no preview",
      ...run([
        "set -euo pipefail",
        'echo "No preview for this pull request: OpsCrew makes previews only of pull requests from branches of this repository, never from forks or Dependabot, whose runs get no secrets." >> "$GITHUB_STEP_SUMMARY"',
      ]),
    ],
  });

  const lines = [
    `# Generated by OpsCrew from ${planFilePath(plan)}; \`${provisionCommand(plan)}\` regenerates it.`,
    ...way.about,
    `name: OpsCrew Swarm preview${key === undefined ? "" : ` ${key}`}`,
    "",
    "on:",
    "  pull_request:",
    "    types: [opened, synchronize, reopened, ready_for_review, closed]",
    "    paths:",
    ...paths.map((p) => `      - ${JSON.stringify(p)}`),
    "",
    "permissions:",
    "  contents: read",
    "",
    "concurrency:",
    `  group: opscrew-preview${key === undefined ? "" : `-${key}`}-${NUMBER}`,
    "  cancel-in-progress: true",
    "",
    "jobs:",
    ...skippedJobLines,
    "",
    ...buildJob(plan, `\${{ ${READY} }}`),
    "",
    ...deployJobLines,
    "",
    ...reportJob(plan, previews, way),
    "",
    ...removeJobLines,
    "",
  ];
  return { path, content: lines.join("\n"), kind: "workflow", template: templateOf("gha-preview") };
}
