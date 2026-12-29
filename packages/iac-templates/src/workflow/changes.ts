// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell and GitHub Actions syntax, not JavaScript templates.
import { cleanRepoPath, type DeployPlan } from "@opscrew/plan-schema";
import { ACTIONS } from "../pins";
import { shellQuote } from "../runtime/services";
import { recoveryCopyPath } from "../runtime-dir";
import type { RenderContext } from "../types";
import { dockerfileIgnorePath, OWN_DOCKER_CONFIG, railpackConfigPath } from "./build";
import { dockerIgnoreRules, type IgnoreRule, imageRules } from "./ignore";
import { MAX_RUN_LENGTH } from "./long-runs";
import { readRunningCommit } from "./running-commit";
import {
  buildRunner,
  buildsOnRunner,
  DIGEST_REF_PATTERN,
  GHCR_LOGIN,
  job,
  planFilePath,
  provisionCommand,
  ROLLBACK_INPUTS,
  run,
  VALUES_ONLY_INPUT,
  valuesOnlyRollout,
} from "./shared";

/** The build files the render read from the repository (FR-7710, FR-7711). */
export type BuildFiles = Pick<RenderContext, "buildIgnore" | "railpackConfig">;

/** Every path of the repository: what a pattern the check can't translate counts as. */
const EVERY_PATH: IgnoreRule = { re: "^.*$", exclude: false };

/**
 * The files the deploy reads besides the image (FR-7709): the push filter's re-includes
 * (`pushPaths`' shared paths, `reads` and the workflow file) and the recovery copy, as include
 * rules. Their GitHub `*` and `**` read as Docker's do, each pattern also covers what lies below
 * it, and a pattern {@link dockerIgnoreRules} can't take as one plain rule counts as every path.
 */
function deployRules(plan: DeployPlan, reads: readonly string[]): IgnoreRule[] {
  const shared = (plan.app.sharedPaths ?? [])
    .map(cleanRepoPath)
    .map((path) => (path === "." ? "**" : path));
  return [...shared, ...reads, plan.cicd.workflowPath, recoveryCopyPath(plan)].map((pattern) => {
    const [rule, ...more] = dockerIgnoreRules(pattern, ".") ?? [];
    return rule?.exclude === true && more.length === 0 ? { ...rule, exclude: false } : EVERY_PATH;
  });
}

/**
 * The repository files the rules were rendered from, each with its SHA-256 or `absent`. Provision
 * reads a Dockerfile build's own ignore file ({@link dockerfileIgnorePath}) before the context's,
 * so when the render's ignore file is another one, the Dockerfile's was absent: a push that adds
 * it, which BuildKit then reads instead, changes the rules.
 */
function fingerprints(plan: DeployPlan, ctx: BuildFiles): { path: string; sha256: string }[] {
  const { buildIgnore, railpackConfig } = ctx;
  const sha256 = (file: { sha256: string } | { absent: true }) =>
    "absent" in file ? "absent" : file.sha256;
  const builder = plan.app.build?.builder;
  const own = dockerfileIgnorePath(plan);
  const files: { path: string; sha256: string }[] = [];
  if (buildIgnore !== undefined) {
    files.push({ path: buildIgnore.path, sha256: sha256(buildIgnore) });
    if (builder !== "railpack" && builder !== "buildpacks" && buildIgnore.path !== own) {
      files.push({ path: own, sha256: "absent" });
    }
  }
  if (railpackConfig !== undefined) {
    files.push({ path: railpackConfigPath(plan), sha256: sha256(railpackConfig) });
  }
  return files;
}

/**
 * True when a rule matches one character (Docker's `?`, a `[^...]` class) other than `[^/]*`: only
 * then does awk need a UTF-8 locale to match a character outside ASCII as one.
 */
const matchesOneCharacter = (rules: readonly IgnoreRule[]) =>
  rules.some((rule) => /\[\^(?!\/\]\*)/.test(rule.re));

/**
 * awk's program over the rules file (`<kind><sign> <expression>`: `i+`/`i-` the image reads or
 * leaves out the path, `d+` the deploy reads it) and then the changed paths. The last image rule
 * that matches a path decides whether the image reads it; any deploy rule makes the deploy read
 * it. It prints `image-input changed`, `deploy-input same` or `none same`, then the first path
 * that decided it; first `unreadable path` and the path when a path matches not even `^.*$` (not
 * valid UTF-8, under gawk's UTF-8 locale), as no rule can then match it.
 */
const DECIDE = [
  "NR == FNR { kind[++n] = substr($0, 1, 2); re[n] = substr($0, 4); next }",
  "{",
  '  if ($0 !~ /^.*$/ && odd == "") odd = $0',
  "  image = 0; deploy = 0",
  "  for (i = 1; i <= n; i++) if ($0 ~ re[i]) {",
  '    if (kind[i] == "d+") deploy = 1; else image = kind[i] == "i+"',
  "  }",
  '  if (image && read == "") read = $0',
  '  if (deploy && used == "") used = $0',
  "}",
  "END {",
  '  if (odd != "") print "unreadable path\\n" odd',
  '  else if (read != "") print "image-input changed\\n" read',
  '  else if (used != "") print "deploy-input same\\n" used',
  '  else print "none same"',
  "}",
];

/**
 * The check step's lines for a values-only rollout (design 5, FR-7713), once awk gave its verdict:
 * on a dispatch, when the image reads no changed path, it outputs `image=same` and the running
 * image's digest `$DIGEST` (`<name>@sha256:…`, {@link DIGEST_REF_PATTERN}) as `digest`, bare
 * (`sha256:…`, as the `digest` input), and ends the step without a `decision`: the run deploys that
 * digest, skipping nothing. A digest of another form deploys in full; any other verdict goes on to
 * the push's case, which deploys in full.
 */
function valuesOnly(): string[] {
  return [
    "# A values-only rollout (opscrew values set --redeploy) deploys the running image when the image",
    "# reads no changed path; what only the deploy reads deploys anyway.",
    'if [ "$GITHUB_EVENT_NAME" = workflow_dispatch ]; then',
    '  case "$verdict" in',
    "    'deploy-input same' | 'none same')",
    `      if ! printf '%s\\n' "$DIGEST" | grep -Eqx ${shellQuote(DIGEST_REF_PATTERN)}; then`,
    '        deploy no-digest "the registry gave no digest of the running version to roll the values out with."',
    "      fi",
    '      { echo "image=same"; echo "digest=${DIGEST#*@}"; } >> "$GITHUB_OUTPUT"',
    '      echo "This run rolls out the values with the running image $DIGEST: the image reads no file changed since $RUNNING."',
    "      exit 0 ;;",
    "  esac",
    "fi",
  ];
}

/**
 * The check step's script (POSIX shell, design 4): with `$RUNNING` the running commit and `$TOKEN`
 * the job's token, it fetches that commit at depth 1, compares the build files with the ones the
 * workflow was written with, lists the changed paths and gives awk `image` and `deploy` rules (as
 * data, in a file). It outputs `decision` (`skip` or `deploy`, with its `reason`) and, once the
 * rules decide, `image` (`same` or `changed`). Whatever it can't tell deploys. With `rollout`
 * ({@link valuesOnlyRollout}), a dispatch gives the running digest instead ({@link valuesOnly}).
 */
function checkScript(
  plan: DeployPlan,
  image: readonly IgnoreRule[],
  deploy: readonly IgnoreRule[],
  files: readonly { path: string; sha256: string }[],
  rollout: boolean,
  planTriggers: boolean,
): string[] {
  const rules = [
    ...image.map((rule) => `i${rule.exclude ? "-" : "+"} ${rule.re}`),
    ...deploy.map((rule) => `d+ ${rule.re}`),
  ];
  // The label stays where it was when the server's crash-loop rollback goes back from it (#557).
  const runs =
    plan.scaling?.crashLoopRollback === undefined
      ? "This environment runs the version built from"
      : "The last healthy deploy here was built from";
  const locale = matchesOneCharacter(image)
    ? [
        "# Docker's ? and [^...] match one character: awk needs a UTF-8 locale for that. Without one",
        "# (mawk, busybox), bytes match a path in ASCII as Docker does, and any other path deploys.",
        "locale=C",
        "if printf '\\303\\251\\n' | LC_ALL=C.UTF-8 awk '{ exit length($0) != 1 }' 2> /dev/null; then",
        "  locale=C.UTF-8",
        "elif LC_ALL=C grep -q '[^ -~]' \"$changed\"; then",
        "  deploy non-ascii \"a changed path has a character outside ASCII, which this runner's awk can't match as Docker does: it has no UTF-8 locale.\"",
        "fi",
      ]
    : ["locale=C"];
  return [
    "# Every case OpsCrew can't decide deploys: deploy <reason> <why> says so and ends the step.",
    "deploy() {",
    '  printf \'decision=deploy\\nreason=%s\\n\' "$1" >> "$GITHUB_OUTPUT"',
    '  echo "This run deploys: $2"',
    "  exit 0",
    "}",
    'if [ -z "$RUNNING" ]; then',
    '  deploy no-record "the registry has no record of the commit the running version was built from."',
    "fi",
    "# The job's token for this one fetch, never kept in the checkout's settings.",
    "auth=\"$(printf 'x-access-token:%s' \"$TOKEN\" | base64 | tr -d '\\n')\"",
    'echo "::add-mask::$auth"',
    'if ! GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.$GITHUB_SERVER_URL/.extraheader" GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $auth" git fetch -q --no-tags --depth=1 origin "$RUNNING"; then',
    '  deploy missing-commit "Git could not fetch $RUNNING, the commit the running version was built from: the repository no longer has it, or Git could not reach the repository."',
    "fi",
    ...(files.length === 0
      ? []
      : [
          "# The rules come from these files as this workflow was written: a change to one makes them stale.",
          "# Hashed without carriage returns, as the render does, so CRLF and LF checkouts agree.",
          "fingerprint() {",
          '  if [ ! -f "$1" ]; then echo absent',
          "  elif command -v sha256sum > /dev/null; then tr -d '\\r' < \"$1\" | sha256sum | cut -d ' ' -f 1",
          "  else tr -d '\\r' < \"$1\" | shasum -a 256 | cut -d ' ' -f 1",
          "  fi",
          "}",
          "stale() {",
          `  printf '%s changed since this workflow was written, so OpsCrew cannot tell what the image reads, and this run deploys in full. Run \`${provisionCommand(plan)}\`, which writes the workflow again.\\n' "$1" >> "$GITHUB_STEP_SUMMARY"`,
          '  deploy ignore-changed "$1 changed since this workflow was written."',
          "}",
          ...files.flatMap(({ path, sha256 }) => [
            `if [ "$(fingerprint ${shellQuote(path)})" != ${shellQuote(sha256)} ]; then stale ${shellQuote(path)}; fi`,
          ]),
        ]),
    'changed="$RUNNER_TEMP/opscrew-changed"',
    "# Without rename detection, a moved file lists both its paths.",
    'git -c core.quotePath=false diff --no-renames --name-only "$RUNNING" HEAD > "$changed"',
    'if grep -q \'^"\' "$changed"; then',
    '  deploy unusual-path "a changed path has a character git quotes, which OpsCrew does not compare."',
    "fi",
    "cat > \"$RUNNER_TEMP/opscrew-rules\" << 'RULES'",
    ...rules,
    "RULES",
    ...locale,
    'result="$(LC_ALL="$locale" awk \'',
    ...DECIDE.map((line) => `  ${line}`),
    '\' "$RUNNER_TEMP/opscrew-rules" "$changed")"',
    'verdict="$(printf \'%s\\n\' "$result" | sed -n 1p)"',
    'path="$(printf \'%s\\n\' "$result" | sed -n 2p)"',
    ...(rollout ? valuesOnly() : []),
    "# Only awk's none skips; anything else it prints, or nothing (an awk that failed), deploys.",
    'case "$verdict" in',
    "  'unreadable path')",
    "    deploy unreadable-path \"$path changed since $RUNNING, and its name is not valid UTF-8, so this runner's awk can't match it against the rules.\" ;;",
    "  'image-input changed')",
    '    echo "image=changed" >> "$GITHUB_OUTPUT"',
    '    deploy image-input "$path changed since $RUNNING, and the image reads it." ;;',
    "  'deploy-input same')",
    '    echo "image=same" >> "$GITHUB_OUTPUT"',
    planTriggers
      ? '    deploy deploy-input "$path changed since $RUNNING, which triggers a deploy (runtime, workflow, plan, or recovery copy)." ;;'
      : '    deploy deploy-input "$path changed since $RUNNING, and the deploy reads it." ;;',
    '  \'none same\') echo "image=same" >> "$GITHUB_OUTPUT" ;;',
    '  *) deploy unknown "awk gave no verdict OpsCrew knows, so it could not tell what the image and the deploy read." ;;',
    "esac",
    'count="$(wc -l < "$changed" | tr -d \' \')"',
    "{",
    "  echo '### Nothing to deploy'",
    "  echo",
    planTriggers
      ? `  printf '${runs} \`%s\`. Files changed since then: %s. None of them is read by the image or triggers a deploy, so this run builds and deploys nothing.\\n' "$RUNNING" "$count"`
      : `  printf '${runs} \`%s\`. Files changed since then: %s. Neither the image nor the deploy reads any of them, so this run builds and deploys nothing.\\n' "$RUNNING" "$count"`,
    '  if [ "$count" -gt 0 ]; then',
    "    echo",
    "    echo '```'",
    '    head -n 20 "$changed"',
    "    echo '```'",
    "  fi",
    '  if [ "$count" -gt 20 ]; then echo; echo "And $((count - 20)) more."; fi',
    '} >> "$GITHUB_STEP_SUMMARY"',
    "# Last: a step that fails before here builds and deploys.",
    'echo "decision=skip" >> "$GITHUB_OUTPUT"',
    planTriggers
      ? 'echo "::notice::Nothing to deploy: none of the files changed since $RUNNING is read by the image or triggers a deploy."'
      : 'echo "::notice::Nothing to deploy: none of the files changed since $RUNNING is read by the image or the deploy."',
  ];
}

/**
 * The `changes` job (design 4, FR-7709): on a push, and with {@link valuesOnlyRollout} on a
 * values-only rollout's dispatch (design 5), on the build job's runner with `contents: read` and
 * `packages: read` and no GitHub environment. It reads the commit the running version was built
 * from off the `opscrew-<env>` label's provenance ({@link readRunningCommit}, after the registry
 * login the label job uses) and compares the run's commit with it over what the image reads
 * ({@link imageRules}, from the build files in `ctx`) and what the deploy reads (`reads`, the push
 * filter's, and the recovery copy). Outputs `decision` (`skip` when neither reads a changed path;
 * `deploy`, or nothing when the job fails, otherwise), `image` (`same` or `changed`) and, in a
 * values-only rollout whose image reads no changed path, the running `digest`. An ignore file whose
 * rules would make the step longer than GitHub takes ({@link MAX_RUN_LENGTH}) counts as none: the
 * whole build context is read.
 */
export function changesJob(plan: DeployPlan, ctx: BuildFiles, reads: readonly string[]): string[] {
  const own = buildsOnRunner(plan);
  const rollout = valuesOnlyRollout(plan);
  const railpack = ctx.railpackConfig !== undefined && !("absent" in ctx.railpackConfig);
  const deploy = deployRules(plan, reads);
  const files = fingerprints(plan, ctx);
  const planTriggers = reads.includes(planFilePath(plan));
  const scriptFor = (ignore: BuildFiles["buildIgnore"]) =>
    checkScript(plan, imageRules(plan, ignore, railpack), deploy, files, rollout, planTriggers);
  const exact = scriptFor(ctx.buildIgnore);
  const script = `${exact.join("\n")}\n`.length <= MAX_RUN_LENGTH ? exact : scriptFor(undefined);
  return job({
    id: "changes",
    name: "Check what changed since the running version",
    if: rollout
      ? `\${{ github.event_name == 'push' || (inputs.${VALUES_ONLY_INPUT} && !inputs.${ROLLBACK_INPUTS.digest}) }}`
      : "${{ github.event_name == 'push' }}",
    runsOn: buildRunner(plan),
    shell: own ? "bash" : undefined,
    permissions: ["contents: read", "packages: read"],
    outputs: [
      "decision: ${{ steps.check.outputs.decision }}",
      "image: ${{ steps.check.outputs.image }}",
      ...(rollout ? ["digest: ${{ steps.check.outputs.digest }}"] : []),
    ],
    steps: [
      ...(own ? OWN_DOCKER_CONFIG : []),
      `- uses: ${ACTIONS.checkout}`,
      "  with:",
      "    persist-credentials: false",
      ...GHCR_LOGIN,
      ...readRunningCommit(plan),
      "- id: check",
      "  name: Compare the push with the running version",
      "  env:",
      "    RUNNING: ${{ steps.running.outputs.commit }}",
      ...(rollout ? ["    DIGEST: ${{ steps.running.outputs.digest }}"] : []),
      "    TOKEN: ${{ secrets.GITHUB_TOKEN }}",
      ...run(script),
    ],
  });
}
