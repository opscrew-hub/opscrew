// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and awk syntax, not JavaScript templates.
/**
 * A Portainer Swarm's deploy in stages (#619), for a plan with a one-time setup or a release command.
 * Portainer deploys the one file of the deploy branch and removes what that file doesn't name, and
 * Swarm starts everything in it at once. So the deploy job commits up to three files in turn, each
 * only once the stack's `stamp` says that the one before is done (`swarm/stage-state.ts`):
 * 1. the new data services with their setups, the companions the release command needs that the
 *    branch doesn't have yet (`app.dependsOn`), everything else as it runs now;
 * 2. the same with the release command;
 * 3. the new version (the workflow's own `write` step).
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import {
  PORTAINER_IMAGE_PLACEHOLDER,
  PORTAINER_RUN_PLACEHOLDER,
  PORTAINER_VERSION_PLACEHOLDER,
  portainerStackName,
} from "../portainer-target/stack";
import { PORTAINER_RELEASE_MINUTES } from "../release-task/limit";
import { COMPANION_FOLDERS_SERVICE } from "../runtime/companion-folders";
import { writtenFolders } from "../runtime/companion-takeover";
import { releaseCompanionsStay } from "../runtime/release-companions";
import { SWARM_NEW_COMPANION, SWARM_RELEASE_SERVICE } from "../swarm/one-shot";
import { isOwnSwarmPlan, onSwarm } from "../swarm/own";
import {
  SWARM_RELEASE_MARK,
  SWARM_STATUS_SERVICE,
  swarmBeforeMinutes,
  swarmDataServices,
  swarmOneShots,
  swarmReleaseCompanions,
} from "../swarm/stack";
import { appFlag, DIGEST_REF_PATTERN, planFilePath, provisionCommand, run } from "./shared";

/** The seconds between two looks at the site. */
const LOOK_SECONDS = 10;
/** What the wait for the release command adds: its image's pull, and the updater's minute. */
const RELEASE_START_MINUTES = 5;
/** How long Portainer may refuse a redeploy because it still finishes the one before. */
const BUSY_MINUTES = 5;

/** What the first line of a stack file says that only a deploy in progress, or a cut one, leaves. */
export const PORTAINER_STAGE_MARK = "# A deploy in stages, before the app's new version:";

/** Whether `plan`'s deploy workflow makes the stack's one-time setups and release command wait. */
export function deploysInStages(plan: DeployPlan): boolean {
  return onSwarm(plan) && !isOwnSwarmPlan(plan) && swarmOneShots(plan).length > 0;
}

/**
 * Makes the file of a stage from the new stack file (`file=1`), the one the branch holds (`file=2`)
 * and, for the release command, its service (`file=3`), all as OpsCrew writes them: a service is
 * two spaces in, what it has is further in. The services in `first` come from the new file, the
 * branch's other ones stay as they are, and those in `needed` are added when the branch has none.
 * One in `companions` is also taken from the new file when the branch marks it as one that no
 * finished deploy has used yet, and gets that mark ({@link SWARM_NEW_COMPANION}).
 * A new service of no such kind waits for the new version. `stamp` goes on with the version that
 * runs.
 */
export const STAGE_AWK = String.raw`
function key(line) { sub(/^ +/, "", line); sub(/:.*$/, "", line); gsub(/"/, "", line); return line }
function held(name,   i, n, lines, out) {
  if (name != "stamp" || !("OPSCREW_APP_IMAGE" in running)) return block[1, "services", name]
  n = split(block[1, "services", name], lines, "\n")
  for (i = 1; i < n; i++) out = out ((key(lines[i]) in running) ? running[key(lines[i])] : lines[i]) "\n"
  return out
}
function fresh(name,   text) {
  text = block[1, "services", name]
  sub(/\n    deploy:\n/, "\n    deploy:\n      labels:\n        ${SWARM_NEW_COMPANION}: \"true\"\n", text)
  return text
}
function part(top, name) {
  if (top != "services") {
    if ((1, top, name) in block && (top != "configs" || !((2, top, name) in block) || index(started, "source: " name "\n"))) return block[1, top, name]
    return block[2, top, name]
  }
  if ((3, top, name) in block) return block[3, top, name]
  if (index(first, " " name " ")) return held(name)
  if (index(companions, " " name " ") && (!((2, top, name) in block) || index(block[2, top, name], "        ${SWARM_NEW_COMPANION}: "))) return fresh(name)
  if ((2, top, name) in block) return block[2, top, name]
  return index(needed, " " name " ") ? block[1, top, name] : ""
}
function write(top,   i, name, text) {
  for (i = 1; i <= count[1, top]; i++) text = text part(top, names[1, top, i])
  for (i = 1; i <= count[2, top]; i++) if (!((1, top, names[2, top, i]) in block)) text = text block[2, top, names[2, top, i]]
  if (text != "") printf "%s:\n%s", top, text
}
/^#/ { next }
/^[^ ]/ { top = key($0); name = ""; if (file == 1 && $0 !~ /:$/) print; next }
/^  [^ ]/ {
  name = key($0)
  if (!((file, top, name) in block)) names[file, top, ++count[file, top]] = name
}
name != "" { block[file, top, name] = block[file, top, name] $0 "\n" }
file == 2 && name == "stamp" && /^ +OPSCREW_APP_(IMAGE|VERSION): / { running[key($0)] = $0 }
END {
  for (i = 1; i <= count[1, "services"]; i++) if (index(first, " " names[1, "services", i] " ")) started = started block[1, "services", names[1, "services", i]]
  write("services"); write("networks"); write("volumes"); write("configs")
}`;

/**
 * The stack file to go back to: the one the branch holds (`file=2`), with `release` at rest as the
 * new stack file (`file=1`) has it, when a run that was cut left the release command in it. Else
 * going back would run that command again, perhaps after a newer one.
 */
const REST_AWK = String.raw`
function flush() {
  if (block ~ /\n +OPSCREW_RELEASE: run\n/) block = idle
  printf "%s", block
  block = ""
}
/^[^ #]/ { services = /^services:/; release = 0 }
/^  [^ ]/ { release = services && $1 == "release:" }
file == 1 { if (release) idle = idle $0 "\n"; next }
release { block = block $0 "\n"; next }
{ flush(); print }
END { flush() }`;

/**
 * Reads the site's version file: `state` is its second line, empty when it can't be read, and
 * `answered` whether it could be since the wait began.
 */
const LOOK = [
  'seen="$(curl -fs --max-time 10 "$VERSION_URL")" && answered=true || seen=""',
  `state="$(sed -n 2p <<< "$seen")"`,
];

/** Commits `$1` as the deploy branch's file on top of `$2` (nothing for a first commit). */
function commitFunction(branch: string): string[] {
  return [
    "commit() {",
    "  local tree parent=()",
    '  [[ -z "$2" ]] || parent=(-p "$2")',
    '  tree="$(printf \'100644 blob %s\\tcompose.yaml\\n\' "$(git hash-object -w "$1")" | git mktree)" || return 1',
    '  deployed="$(git commit-tree "$tree" "${parent[@]}" -m "$3" -m "Written by the OpsCrew deploy workflow.")" || return 1',
    `  git push origin "$deployed:refs/heads/${branch}" || return 1`,
    '  echo "deployed=$deployed" >> "$GITHUB_OUTPUT"',
    "}",
  ];
}

/** What a stage's step needs of the workflow around it (`renderPortainerWorkflow`). */
export interface StagedDeploy {
  branch: string;
  template: string;
  /** `IMAGE: …`, as the other steps get it. */
  image: string;
  /** `MODE: …`: `rollback`, or `deploy`. */
  mode: string;
  /** The version file's address, `undefined` when the plan has no site GitHub can reach. */
  versionUrl: string | undefined;
  /** Whether the `probe` step says if GitHub reaches the site. */
  probe: boolean;
  /** The commit identity (`GIT_*`). */
  identity: readonly string[];
  /** In redeploy mode `cloudflare`: the webhook call and its secrets. */
  webhook?: { call: readonly string[]; env: readonly string[] };
}

/** `if:` of the steps that only a deploy in stages has. */
const STAGED = "steps.before.outputs.staged == 'true'";

const indent = (lines: readonly string[]) => lines.map((line) => (line === "" ? "" : `  ${line}`));

/**
 * `ask`, which has Portainer deploy the branch, and stops when that can't work; without a webhook
 * the updater does it by itself. `code` is `2xx` once Portainer took it: while it still finishes a
 * deploy it answers 409 and forgets the call, so the caller asks again.
 */
export function askPortainer(plan: DeployPlan, call: readonly string[] | undefined): string[] {
  if (call === undefined) return [];
  return [
    "code=000",
    "ask() {",
    ...indent(call),
    '  case "$code" in',
    "    401|403)",
    // During a move to another Cloudflare account provision is refused; the move sets them.
    '      if [[ -n "$ACCESS_CLIENT_ID_NEW" ]]; then',
    `        echo "::error::Cloudflare Access refused the deploy workflow's service token in both Cloudflare accounts, the one the app moves from and the one it moves to (HTTP $code). Run \\\`opscrew cloudflare move${appFlag(plan)}\\\` again to set the new account's, then run the workflow again."`,
    "      else",
    `        echo "::error::Cloudflare Access refused the deploy workflow's service token (HTTP $code). Run \\\`${provisionCommand(plan)}\\\` again to set the deploy secrets."`,
    "      fi",
    "      return 1 ;;",
    "    404)",
    `      echo "::error::Portainer does not know this stack's webhook (HTTP 404). Run \\\`${provisionCommand(plan)}\\\` again to repair the stack's redeploy setting."`,
    "      return 1 ;;",
    "  esac",
    "}",
  ];
}

/** Asks Portainer until it takes the redeploy, at most {@link BUSY_MINUTES}; never fails for 409. */
export const ASK_UNTIL_TAKEN = [
  `for try in $(seq 1 ${(BUSY_MINUTES * 60) / LOOK_SECONDS}); do`,
  "  ask || exit 1",
  '  [[ "$code" != 2[0-9][0-9] ]] || break',
  `  sleep ${LOOK_SECONDS}`,
  "done",
];

/** Where a user finds what a service of the stack wrote. */
function outputOf(plan: DeployPlan, service: string): string {
  return `\\\`opscrew logs --service ${service}\\\` shows its output, as does Portainer under Stacks → ${portainerStackName(plan)} → ${service} → Logs.`;
}

/**
 * The companions of the stack file on its input that write to a folder: `<service> <volume>` each.
 * The app's own containers write to every folder too. They run the image `new` or, in a file from
 * before the repository got another name on GitHub, the one its service `app` has.
 */
const WRITERS_AWK = `
/^[^ #]/ { services = /^services:/ }
/^  [^ ]/ { name = $1; sub(/:$/, "", name); image = "" }
services && $1 == "image:" { image = $2; sub(/@.*/, "", image); if (name == "app") app = image }
services && /^      - "?vol_[^:]*:/ {
  mount = $2; gsub(/"/, "", mount)
  if (mount !~ /:ro$/ && name != "${COMPANION_FOLDERS_SERVICE}") { split(mount, part, ":"); images[++n] = image; writers[n] = name " " part[1] }
}
END { for (i = 1; i <= n; i++) if (images[i] != new && images[i] != app) print writers[i] }`;

/**
 * Stops a deploy to a Swarm, before it writes anything, when a companion of `plan` writes to a
 * folder that another one of the stack file `file` (a bash word), which the branch holds, still
 * writes to (#621): Swarm starts the new one while the old one stops, and two database servers on
 * one folder damage its data. Nothing here can stop the old one first.
 */
export function renamedCompanionLines(plan: DeployPlan, file: string): string[] {
  const folders = onSwarm(plan) ? writtenFolders(plan) : [];
  if (folders.length === 0) return [];
  return [
    "while read -r old volume; do",
    '  case "$volume" in',
    ...folders.map(
      ({ name, key, writers }) =>
        `    ${key}) folder=${name}; writers=" ${writers.join(" ")} "; new=${writers[0]} ;;`,
    ),
    "    *) continue ;;",
    "  esac",
    '  if [[ "$writers" == *" $old "* ]]; then continue; fi',
    `  echo "::error::The companion $new writes to the folder $folder, where $old of the version before still runs. Docker Swarm would start $new while $old still stops, and two at once can damage the data, so OpsCrew deployed nothing and the version before goes on. Keep the old companion's name and folder in ${planFilePath(plan)}. Or change them in two deploys: the first without $old and $new, and without app.releaseCommand and app.dependsOn, the second with $new."`,
    "  exit 1",
    `done <<< "$(awk -v new="\${IMAGE%@*}" '`,
    ...WRITERS_AWK.trim().split("\n"),
    `' ${file})"`,
  ];
}

/**
 * The step `before`, the first that writes: decides this deploy's run (`OPSCREW_RUN`, the branch's
 * own when the branch already holds this very version, so nothing is deployed again) and, unless
 * it is a rollback or GitHub can't reach the site, commits the first stage.
 */
function beforeScript(plan: DeployPlan, o: StagedDeploy): string[] {
  const oneShots = swarmOneShots(plan);
  const companions = swarmReleaseCompanions(plan);
  const first = [
    ...swarmDataServices(plan),
    ...oneShots,
    ...(companions.length === 0 ? [] : [COMPANION_FOLDERS_SERVICE]),
    "stamp",
    SWARM_STATUS_SERVICE,
  ];
  const release = plan.app.releaseCommand !== undefined;
  const oneStep = (why: string) =>
    `  echo "::notice::${why}, so this workflow can't learn when the one-time setups (${oneShots.join(", ")}) are done. It deploys in one step: the new version starts beside them, may restart until they are done, and also starts when one fails."`;
  return [
    "set -euo pipefail",
    `if [[ ! "$IMAGE" =~ ${DIGEST_REF_PATTERN} ]]; then`,
    '  echo "::error::The build job did not report the image digest; re-run the workflow."',
    "  exit 1",
    "fi",
    `if [[ ! -f ${o.template} ]] || ! grep -qF ${PORTAINER_IMAGE_PLACEHOLDER} ${o.template}; then`,
    `  echo "::error::${o.template} does not mark the app's image (${PORTAINER_IMAGE_PLACEHOLDER}); run \\\`${provisionCommand(plan)}\\\` to write it again."`,
    "  exit 1",
    "fi",
    'digest="${IMAGE##*@sha256:}"',
    "fill() {",
    `  sed -e "s|${PORTAINER_IMAGE_PLACEHOLDER}|$IMAGE|g" -e "s|${PORTAINER_VERSION_PLACEHOLDER}|\${digest:0:12}|g" -e "s|${PORTAINER_RUN_PLACEHOLDER}|$1|g" ${o.template}`,
    "}",
    'run="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"',
    'previous=""',
    'previous_image=""',
    ': > "$RUNNER_TEMP/previous.yaml"',
    `if [[ -n "$(git ls-remote origin refs/heads/${o.branch})" ]]; then`,
    `  git fetch --no-tags --depth=1 origin +refs/heads/${o.branch}:refs/remotes/origin/${o.branch}`,
    `  previous="$(git rev-parse refs/remotes/origin/${o.branch})"`,
    '  git show "$previous:compose.yaml" > "$RUNNER_TEMP/previous.yaml"',
    '  held="$(sed -n \'s/^ *OPSCREW_RUN: "\\{0,1\\}\\([0-9a-f-]*\\)"\\{0,1\\}$/\\1/p\' "$RUNNER_TEMP/previous.yaml" | head -n 1)"',
    '  if [[ -n "$held" && "$(fill "$held")" == "$(cat "$RUNNER_TEMP/previous.yaml")" ]]; then run="$held"; fi',
    // What a failure goes back to, and the image that runs: `app`'s own, never one that only a stage
    // or its stamp names.
    `  cat > "$RUNNER_TEMP/rest.awk" <<'AWK'`,
    ...REST_AWK.trim().split("\n"),
    "AWK",
    '  fill "$run" | awk -f "$RUNNER_TEMP/rest.awk" file=1 - file=2 "$RUNNER_TEMP/previous.yaml" > "$RUNNER_TEMP/resting.yaml"',
    '  mv "$RUNNER_TEMP/resting.yaml" "$RUNNER_TEMP/previous.yaml"',
    ...renamedCompanionLines(plan, '"$RUNNER_TEMP/previous.yaml"').map((line) => `  ${line}`),
    `  previous_image="$(awk '/^[^ #]/ { s = /^services:/ } /^  [^ ]/ { a = s && $1 == "app:" } a && $1 == "image:" { print $2 }' "$RUNNER_TEMP/previous.yaml" | grep -o "\${IMAGE%@*}@sha256:[0-9a-f]\\{64\\}" | head -n 1 || true)"`,
    "fi",
    "{",
    '  echo "run=$run"',
    '  echo "previous=$previous"',
    '  echo "previous_image=$previous_image"',
    '} >> "$GITHUB_OUTPUT"',
    'if [[ "$run" == "${held:-}" || "$MODE" == rollback ]]; then exit 0; fi',
    ...(o.probe
      ? [
          'if [[ "$REACHABLE" != true ]]; then',
          ...(release
            ? [
                `  echo "::error::GitHub cannot reach the site at ${plan.dns.domain}, which is how this workflow learns that the release command has ended, so it deployed nothing. Make the site answer on the internet, or run the migrations in the app's start command instead of app.releaseCommand."`,
                "  exit 1",
              ]
            : [oneStep(`GitHub cannot reach the site at ${plan.dns.domain}`), "  exit 0"]),
          "fi",
        ]
      : []),
    ...(o.versionUrl === undefined
      ? [oneStep(`${planFilePath(plan)} has no domain`).trim()]
      : [
          'fill "$run" > "$RUNNER_TEMP/new.yaml"',
          `cat > "$RUNNER_TEMP/stage.awk" <<'AWK'`,
          ...STAGE_AWK.trim().split("\n"),
          "AWK",
          // The release command's service, as the comment at the template's end holds it.
          `{ echo "services:"; sed -n 's/^${SWARM_RELEASE_MARK}//p' "$RUNNER_TEMP/new.yaml"; } > "$RUNNER_TEMP/release-service.yaml"`,
          "stage() {",
          `  echo "${PORTAINER_STAGE_MARK} $1."`,
          `  awk -v first=" ${first.join(" ")} " -v needed=" caddy cloudflared "${companions.length === 0 ? "" : ` -v companions=" ${companions.join(" ")} "`} -f "$RUNNER_TEMP/stage.awk" file=1 "$RUNNER_TEMP/new.yaml" file=2 "$RUNNER_TEMP/previous.yaml" file=3 "$2"`,
          "}",
          'stage "the data services and their one-time setups" /dev/null > "$RUNNER_TEMP/before.yaml"',
          ...(release
            ? [
                'stage "the release command" "$RUNNER_TEMP/release-service.yaml" > "$RUNNER_TEMP/release.yaml"',
              ]
            : []),
          ...o.identity,
          ...commitFunction(o.branch),
          'commit "$RUNNER_TEMP/before.yaml" "$previous" "Prepare $IMAGE: the data services and their one-time setups"',
          'echo "staged=true" >> "$GITHUB_OUTPUT"',
        ]),
  ];
}

/** Waits until the site says the stage is `done`, asking Portainer until it took the redeploy. */
function waitScript(
  plan: DeployPlan,
  o: StagedDeploy,
  wait: { done: string; minutes: number; failed: readonly string[]; late: readonly string[] },
): string[] {
  const stack = portainerStackName(plan);
  return [
    "set -euo pipefail",
    'state=""',
    "answered=false",
    ...askPortainer(plan, o.webhook?.call),
    `for attempt in $(seq 1 ${(wait.minutes * 60) / LOOK_SECONDS}); do`,
    ...(o.webhook === undefined
      ? []
      : ['  if [[ "$code" != 2[0-9][0-9] ]]; then ask || exit 1; fi']),
    ...LOOK.map((line) => `  ${line}`),
    '  case "$state" in',
    `    "$RUN ${wait.done}") exit 0 ;;`,
    '    "$RUN failed "*)',
    '      read -r service why <<< "${state#"$RUN failed "}"',
    ...wait.failed.map((line) => `      ${line}`),
    "      exit 1 ;;",
    "  esac",
    `  sleep ${LOOK_SECONDS}`,
    "done",
    // Three reasons, as what helps differs: GitHub's way to the site, Portainer, the stage itself.
    'if [[ "$answered" != true ]]; then',
    `  echo "::error::GitHub could not read $VERSION_URL for ${wait.minutes} minutes, which is how this workflow learns how far the deploy is, so it did not start the new version. Check that ${plan.dns.domain} answers on the internet, and in Portainer that the stack ${stack} runs, then run the workflow again."`,
    'elif [[ "$state" != "$RUN "* ]]; then',
    `  echo "::error::Portainer did not deploy this step within ${wait.minutes} minutes, so the new version was not started: the site still answers from the deploy before. Portainer shows why under Stacks → ${stack}. Then run the workflow again."`,
    "else",
    ...wait.late.map((line) => `  ${line}`),
    "fi",
    "exit 1",
  ];
}

/** The steps before the app's new version; the workflow's own `write` step comes after them. */
export function stageSteps(plan: DeployPlan, o: StagedDeploy): string[] {
  const release = plan.app.releaseCommand !== undefined;
  const stack = portainerStackName(plan);
  const before = swarmBeforeMinutes(plan);
  const companions = swarmReleaseCompanions(plan);
  const first =
    companions.length === 0
      ? "The data services and their one-time setups"
      : `The data services, their one-time setups and the companions app.dependsOn names (${companions.join(", ")})`;
  const changed =
    companions.length === 0
      ? ""
      : " A companion that ran before is changed only after the release command: when this version brings its fix, deploy once without app.releaseCommand and app.dependsOn first.";
  const wait = [
    "  env:",
    `    VERSION_URL: ${o.versionUrl}`,
    "    RUN: ${{ steps.before.outputs.run }}",
    ...(o.webhook?.env ?? []),
  ];
  const steps = [
    "- id: before",
    "  name: Write the data services and their one-time setups first",
    "  env:",
    o.image,
    o.mode,
    ...(o.probe ? ["    REACHABLE: ${{ steps.probe.outputs.reachable }}"] : []),
    ...run(beforeScript(plan, o)),
  ];
  if (o.versionUrl === undefined) return steps;
  steps.push(
    "- id: ready",
    "  name: Wait until the data services run and their one-time setups are done",
    `  if: ${STAGED}`,
    ...wait,
    ...run(
      waitScript(plan, o, {
        done: "ready",
        minutes: before,
        failed: [
          'if [[ "$service" == *-init ]]; then',
          `  echo "::error::The one-time setup of \${service%-init} failed (exit code $why), so the new version was not started. \\\`opscrew logs --service $service\\\` shows its output, as does Portainer under Stacks → ${stack} → $service → Logs. Fix what it names, then run the workflow again: the setup is safe to repeat."`,
          "else",
          `  echo "::error::Docker Swarm could not update $service (update state: $why), so the new version was not started. Portainer shows why under Stacks → ${stack} → $service."`,
          "fi",
        ],
        late: [
          // The stamp names the service it waits for.
          'on="${state#"$RUN waiting"}"',
          `echo "::error::${first} were not done after ${before} minutes\${on:+ (still waiting for$on)}, so the new version was not started. Portainer shows why under Stacks → ${stack}.${changed}"`,
        ],
      }),
    ),
  );
  if (release) {
    steps.push(
      "- id: release",
      "  name: Start the release command",
      `  if: ${STAGED}`,
      "  env:",
      o.image,
      "    PARENT: ${{ steps.before.outputs.deployed }}",
      ...run([
        "set -euo pipefail",
        ...o.identity,
        ...commitFunction(o.branch),
        'commit "$RUNNER_TEMP/release.yaml" "$PARENT" "Prepare $IMAGE: the release command"',
      ]),
      "- id: released",
      "  name: Wait until the release command has ended",
      `  if: ${STAGED}`,
      ...wait,
      ...run(
        waitScript(plan, o, {
          done: "released",
          minutes: PORTAINER_RELEASE_MINUTES + RELEASE_START_MINUTES,
          failed: [
            // `timeout -s KILL` in the container (`limitedRelease`), or a command out of memory.
            'late=""',
            `if [[ "$why" == 137 ]]; then late=" It was killed: by its limit of ${PORTAINER_RELEASE_MINUTES} minutes when its output says so, else most likely because it ran out of memory."; fi`,
            `echo "::error::The release command (app.releaseCommand) failed (exit code $why), so the new version was not started.$late ${outputOf(plan, SWARM_RELEASE_SERVICE)} A migration that stopped partway may have made some of its changes already.${releaseCompanionsStay(plan)}"`,
          ],
          late: [
            `echo "::error::The release command (app.releaseCommand) didn't finish within ${PORTAINER_RELEASE_MINUTES} minutes, so OpsCrew stops it, and the new version was not started. Check that it exits when its work is done. ${outputOf(plan, SWARM_RELEASE_SERVICE)}${releaseCompanionsStay(plan)}"`,
          ],
        }),
      ),
    );
  }
  return steps;
}

/**
 * The step after a stage failed or the run was cancelled in one: the branch gets a file at rest
 * again, without the release command and its password. Once the data services were ready that is
 * the first stage, which keeps the app that runs; else the version before, when there was one
 * ({@link REST_AWK}).
 */
export function restStep(plan: DeployPlan, o: StagedDeploy): string[] {
  if (o.versionUrl === undefined) return [];
  const parent =
    plan.app.releaseCommand === undefined
      ? "${{ steps.before.outputs.deployed }}"
      : "${{ steps.release.outputs.deployed || steps.before.outputs.deployed }}";
  return [
    "- name: Put the stack back to rest",
    `  if: (failure() || cancelled()) && ${STAGED} && steps.write.outputs.changed != 'true'`,
    "  env:",
    "    READY: ${{ steps.ready.outcome }}",
    "    PREVIOUS: ${{ steps.before.outputs.previous }}",
    `    PARENT: ${parent}`,
    ...(o.webhook?.env ?? []),
    ...run([
      "set -euo pipefail",
      ...o.identity,
      ...commitFunction(o.branch),
      'file="$RUNNER_TEMP/before.yaml"',
      'if [[ "$READY" != success && -n "$PREVIOUS" ]]; then file="$RUNNER_TEMP/previous.yaml"; fi',
      'if ! commit "$file" "$PARENT" "Stop before the new version"; then',
      `  echo "::error::OpsCrew could not write the stack file without the release command back to the ${o.branch} branch. Run the workflow again."`,
      "  exit 1",
      "fi",
      ...(o.webhook === undefined
        ? []
        : [
            ...askPortainer(plan, o.webhook.call),
            ...ASK_UNTIL_TAKEN,
            'if [[ "$code" != 2[0-9][0-9] ]]; then',
            `  echo "::error::Portainer did not confirm the redeploy (HTTP \${code:-none}). Redeploy the stack ${portainerStackName(plan)} in Portainer, so that nothing of the stopped deploy goes on."`,
            "  exit 1",
            "fi",
          ]),
      'if [[ -n "$PREVIOUS" ]]; then echo "The version that ran before goes on running."; fi',
    ]),
  ];
}
