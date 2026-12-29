# Implementation plan: `values set` and `values unset` with `--redeploy` and an open pull request (121)

## Workflow trigger audit across all 6 Git hosts

| Git host (`cicd.provider`) | `CICD_HOSTS.filtersPaths` | Current push trigger in rendered pipeline | Merging `opscrew/plan.yaml` alone deploys today? | Merging `opscrew/secrets.sops.json` deploys today? | Change in this feature |
|---|---|---|---|---|---|
| `github-actions` | `true` | `workflowStart` (`on.push.paths`: `[...pushPaths, recoveryCopyPath]`) + `changes` job (`deployRules`) | **No** (`!opscrew/**` drops it, except `linuxGsmWorkflow`) | Yes | Add `planFilePath(plan)` before `recoveryCopyPath(plan)` in `workflowStart` and `deployRules`; check actual workflow file via `workflowPushPaths` + `pushStartsRun` for older workflows |
| `forgejo-actions` | `true` | Adapts GitHub VPS inline workflow (`renderForgejoOrGiteaWorkflow`) | **No** (same `!opscrew/**` rule) | Yes | Inherited automatically from `workflowStart` + `deployRules`; align `publishPlatformDeployment` to populate `changed` so `workflowPushPaths` check works identically |
| `gitea-actions` | `true` | Same as Forgejo | **No** (same `!opscrew/**` rule) | Yes | Same as Forgejo |
| `gitlab-ci` | `false` | `rules`: `$CI_COMMIT_BRANCH == "<branch>"` (no path filter) | **Yes** | Yes | No template change needed; merge into `base` already deploys once |
| `azure-pipelines` | `false` | `trigger: { branches: { include: [branch] } }` (no path filter) | **Yes** | Yes | No template change needed; merge into `base` already deploys once |
| `bitbucket-pipelines` | `false` | `pipelines.branches[branch]` (no path filter) | **Yes** | Yes | No template change needed; merge into `base` already deploys once |

Notes:
- **Promoted environments** (`!followsBranch(plan)`) have no `on.push` trigger on GitHub Actions;
  `checkValueChange` already refuses `--redeploy` (and will refuse `--redeploy-now`). Without
  `--redeploy`, a PR into `defaultBranch` is followed by `opscrew promote --to <env>`.
- **Recovery copy stays last** in `workflowStart`'s `on.push.paths` (`[...dedupedPaths,
  planFilePath(plan), recoveryCopyPath(plan)]`), preserving feature 077 FR-7703 and existing
  invariants (`paths.test.ts`). Adding `planFilePath(plan)` scopes strictly to this app and
  environment's plan file, so `!opscrew/**` still skips `opscrew/infra/**`, reports, other apps'
  plans and other environments' plans. `onlyPlanRecords` in `publishDeploySetup` already prevents
  metadata-only plan edits from opening PRs.

## Decisions

- **D1, flag name `--redeploy-now`:** Pairs directly with `--redeploy` on both `opscrew values set`
  and `opscrew values unset` (and `redeployNow?: boolean` on MCP `opscrew_values_set`). Implies
  redeploying on its own so users don't have to pass both flags, while accepting
  `--redeploy --redeploy-now` cleanly. Checked in `checkValueChange` alongside `redeploy` so
  promoted-environment and Steam-login refusals match automatically.
- **D2, one shared pre-flight inspector (`packages/agents/src/values/redeploy.ts`):**
  - `inspectOpenPullRequests(deps, git, repo, plan)` inspects remote OpsCrew deploy-setup branches
    for `plan.app.key` targeting `base = workflowBranch(plan, repo.defaultBranch)`.
  - Add `remoteBranchesWithPrefix(prefix, remote?)` on `GitClient` (`git ls-remote --heads <target>
    refs/heads/<prefix>*`) so scanning all existing `opscrew/deploy-setup*` branches takes a single
    remote round trip (falling back cleanly to `remoteBranchSha` when a fake `GitClient` omits it).
  - Filter open PRs/MRs to `pr.base === base` (when `pr.base` is provided by the host/fake), so an
    open PR for `deploy/staging` never blocks `prod` on `main`.
  - For each matching open PR/MR, inspect its diff against `base` (`changesOf` from
    `lastFetchedTip(git, base) ?? base` to the remote branch SHA when present locally, or `HEAD`
    when checked out on that branch).
  - **Recovery-copy-only set:** `{ copyPath(deps.paths), SOPS_CONFIG_PATH }`. If the diff is known,
    non-empty, and every path is in this set, the PR does **not** count as a waiting change. If the
    diff is unknown (unfetched remote commit or shallow clone) or contains any other path (such as
    `opscrew/plan.yaml`, runtime, workflow, or app code), it counts as a waiting PR (fail-safe;
    requires no new `@opscrew/contracts` API method across the 6 Git platform clients).
- **D3, pure `decideRedeploy` + post-publish `valuesNextStepNote`:**
  - `decideRedeploy` computes `{ mode: "no-redeploy" | "wait-for-pr" | "deploy-now", forced,
    willMergeDeploy, waitingPrs, reasons }` before asking for secret values (building cleanly on
    PR #719's `#717` ordering: git/PR checks run before hidden stdin prompts).
  - `changeAppValues` and `changePlatformAppValues` take the resolved `RedeployPlan` (defaulting to
    a backward-compatible behaviour for direct unit callers when omitted, or updated cleanly across
    callers) and **no longer emit the "next deploy" hint prematurely** when the caller will publish
    afterwards.
  - When `mode === "wait-for-pr"`: skip `requireLabelledRelease` (no values-only dispatch occurs)
    and skip workflow/pipeline dispatch completely.
  - When `mode === "deploy-now"`: dispatch immediately (with `values_only: true` on GitHub server
    targets when no build value changed), with explicit approval wording when `forced === true`
    (naming `<base>`, stating it deploys without the pull/merge request, and warning on `values
    unset` that removing `<names>` early can break the running app if `<base>` still reads them).
  - After `publishDeploySetup` / `publishPlatformDeployment`, `valuesNextStepNote` re-evaluates
    `willMergeDeploy` against the actual `published.changed` paths + `workflowPushPaths` (when
    `CICD_HOSTS[provider].filtersPaths === true`) and produces the single authoritative final
    message for both CLI and MCP:
    - Wait-for-PR + merge deploys: `Merge this <changeRequestNoun> to deploy them: <prUrl>`
    - Wait-for-PR + merge won't deploy: `Merge this <changeRequestNoun>: <prUrl>` + why the current
      workflow on `<base>` skips those files + exact post-merge command from
      `PIPELINE_FACTS[provider].manualDeployHint(plan, base)` (plus `opscrew workflows update` hint
      when supported).
    - Multiple waiting PRs: lists every open URL.
    - Declined push or PR: clearly states no deploy started and what to push/merge (and run, if
      needed).
    - Deployed now + recovery-copy PR (or `--redeploy-now` PR): prints deploy run URL and PR URL,
      noting `[skip ci]` on merge avoids a repeat deploy.
    - No `--redeploy`: prints the PR merge instruction when a PR was opened/updated (or
      `opscrew promote` for promoted environments), or `nextDeployHint` when no PR exists.
- **D4, align `publishPlatformDeployment` with `publishDeploySetup`:**
  - Accept optional `branch?: DeployBranch` (from `chooseDeployBranch`, using `platformRepository`)
    so non-GitHub platforms use the chosen numbered branch and open-PR metadata instead of
    hardcoding `setupBranch(plan)`.
  - Populate `result.changed` after pushing (using the same `changesOf` diff against `base`), so
    Forgejo and Gitea get exact `pushStartsRun` evaluation on merged PR paths.
- **D5, host-specific post-merge deploy command in `PIPELINE_FACTS` (ADR 0039 / feature 119):**
  - Add `manualDeployHint(plan, branch)` to `GitHostFacts` (`packages/iac-templates/src/workflow/git-host-facts.ts`):
    - `github-actions`: `` `gh workflow run ${posix.basename(plan.cicd.workflowPath)} --ref ${branch}` ``
    - `forgejo-actions` / `gitea-actions`: `run ${posix.basename(plan.cicd.workflowPath)} by hand on ${branch} in ${platform} Actions (Run workflow)`
    - `gitlab-ci` / `azure-pipelines` / `bitbucket-pipelines`: plain-English manual pipeline hint
      for completeness (not hit by path filters since `filtersPaths` is `false`).
  - Zero `if (provider === ...)` branches in `packages/agents`, `packages/cli`, or
    `packages/mcp-server`.
- **D6, interaction with PR #719 (`#717`):**
  - PR #719 introduces `willWriteRecoveryCopy`, `planWillChange`, and checking `chooseDeployBranch`
    before prompting for secrets. Implementation tasks rebase on `main` once PR #719 merges (or
    carry forward the same pre-prompt check order): note that even when `!planWillChange &&
    !copyWillChange`, `--redeploy` (without `--redeploy-now`) still runs `inspectOpenPullRequests`
    so an already-open OpsCrew PR with waiting changes is never bypassed!

## Shared files

- `packages/connectors/github/src/git.ts`: additive `remoteBranchesWithPrefix` method on `GitClient`.
- `packages/iac-templates/src/markers/index.ts`: bump `TEMPLATE_REVISIONS` for the path-filtered
  workflow templates whose `on.push.paths` / `deployRules` output changes (`gha-deploy`,
  `forgejo-gitea-deploy`, `gha-cloudflare-workers`, `gha-pages`, `gha-portainer`, `gha-own-swarm`,
  `gha-hosting`, `gha-sftp`).
- **No changes** to `packages/contracts`, `packages/plan-schema`, `packages/providers/registry`,
  root config, or `pnpm-lock.yaml`.

## Constitution check

- **I (Safety Gate):** Every mutation stays behind explicit approvals (`github-secrets`, `git-push`,
  `pull-request`); no standing approval is added or widened. `--redeploy-now` is opt-in and its
  approval explicitly states that it deploys the unmerged `<branch>` (and warns on `values unset`).
  `--yes` never silently deploys the old branch behind an open PR.
- **IV (Secrets Never Leak):** Secret values are still registered with the redactor immediately on
  read and never appear in approval details, PR bodies, errors, stdout/stderr, or audit logs.
- **VI (Contracts-First):** No contract changes needed; all cross-package imports stay on package
  roots (`@opscrew/iac-templates`, `@opscrew/agents`, `@opscrew/plan-schema`).
- **VII (Test-First):** Every task writes failing tests first covering unit and CLI/MCP end-to-end
  command flows with fake GitHub/GitPlatform/Git collaborators (no network).
- **IX (Plain Language and Honest UX):** Every run explains before approval what will happen and
  ends by stating plainly when the app gets the values.
