# Tasks: `values set` and `values unset` with `--redeploy` and an open pull request (121)

Read [spec.md](spec.md) and [plan.md](plan.md) first. One pull request into `main` (rebased onto
`main` after PR #719 lands). Test first. Keep `pnpm check` green.

## Wave 1: Workflow triggers & Git host facts

- [ ] T12101 [P] [US1] Include `planFilePath(plan)` in path-filtered deploy workflows and add `manualDeployHint` to `PIPELINE_FACTS`
  - **Owns:** `packages/iac-templates/src/workflow/shared.ts`,
    `packages/iac-templates/src/workflow/changes.ts`,
    `packages/iac-templates/src/workflow/git-host-facts.ts`,
    `packages/iac-templates/src/markers/index.ts`,
    `packages/iac-templates/src/index.ts` (if needed for exports), and their tests + workflow
    snapshots (`packages/iac-templates/src/workflow/*.test.ts`,
    `packages/iac-templates/src/workflow/__snapshots__/**`).
  - **Reads:** `packages/iac-templates/src/workflow/paths.ts`,
    `packages/iac-templates/src/workflow/index.ts`,
    `packages/iac-templates/src/workflow/forgejo-gitea.ts`.
  - **Depends:** none.
  - **Accept:** FR-12104, FR-12106, SC-12103, D5.
    - Given a branch-following GitHub, Forgejo or Gitea deploy workflow, when rendered, then
      `on.push.paths` contains `planFilePath(plan)` right before `recoveryCopyPath(plan)` (no
      duplicate on `linuxGsmWorkflow`, `recoveryCopyPath(plan)` stays last) and `changes.ts`
      `deployRules` includes `planFilePath(plan)`.
    - Given a push that changes only `planFilePath(plan)`, then `pushStartsRun` is true and the
      `changes` job outputs `deploy-input same` / `decision=deploy`.
    - Given a push that changes another app's plan, another environment's plan, or `opscrew/infra/**`,
      then `on.push.paths` still skips it.
    - Given `PIPELINE_FACTS[provider].manualDeployHint(plan, branch)` for every `CicdProvider`,
      then GitHub returns `gh workflow run <file> --ref <branch>`, Forgejo/Gitea return the
      platform's Run workflow instruction, and GitLab/Azure/Bitbucket return valid strings with zero
      hardcoded host checks outside the table.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`
  - **Effort:** high.

- [ ] T12102 [P] [US1] Remote prefix scan on `GitClient` and align `publishPlatformDeployment` branch + `changed` reporting
  - **Owns:** `packages/connectors/github/src/git.ts`,
    `packages/connectors/github/src/git.test.ts`,
    `packages/agents/src/provision/git-platform.ts`,
    `packages/agents/src/provision/git-platform.test.ts`.
  - **Reads:** `packages/agents/src/provision/publish.ts`,
    `packages/agents/src/provision/steps.ts`.
  - **Depends:** none.
  - **Accept:** FR-12106, FR-12107, D2, D4.
    - Given a remote with `opscrew/deploy-setup` and `opscrew/deploy-setup-2`, when
      `git.remoteBranchesWithPrefix("opscrew/deploy-setup")` runs, then it returns both branches and
      their SHAs in one `ls-remote` call.
    - Given `publishPlatformDeployment` called with an explicit `branch?: DeployBranch`, when it
      commits and pushes, then it uses `branch.branch` and populates `published.changed` with the
      branch's changed paths relative to `base` (matching `publishDeploySetup`).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/connector-github --filter=@opscrew/agents`
  - **Effort:** medium.

## Wave 2: Core redeploy decision, values engine, and approval/next-step wording

- [ ] T12103 [US1] Implement `inspectOpenPullRequests`, `decideRedeploy`, `valuesNextStepNote`, and wire `changeAppValues` / `changePlatformAppValues`
  - **Owns:** `packages/agents/src/values/redeploy.ts` (new),
    `packages/agents/src/values/redeploy.test.ts` (new),
    `packages/agents/src/values/index.ts`,
    `packages/agents/src/values/index.test.ts`,
    `packages/agents/src/index.ts`.
  - **Reads:** `packages/agents/src/provision/publish.ts`,
    `packages/agents/src/provision/push-paths.ts`,
    `packages/agents/src/secrets/copy.ts`,
    `packages/plan-schema/src/cicd-hosts.ts`,
    `packages/iac-templates/src/workflow/git-host-facts.ts`.
  - **Depends:** T12101, T12102.
  - **Accept:** FR-12101 through FR-12109, SC-12102, SC-12104, D1–D5.
    - Given `redeployNow: true` in a promoted environment, when `checkValueChange` runs, then it
      refuses with the same promoted-environment error as `redeploy: true`.
    - Given an open OpsCrew PR targeting `deploy/staging` while updating `prod` (`main`), when
      `inspectOpenPullRequests` runs, then it ignores the `deploy/staging` PR.
    - Given an open OpsCrew PR targeting `main` whose diff vs `main` is only
      `opscrew/secrets.sops.json` (or `opscrew/.sops.yaml`), when `decideRedeploy` runs for an
      existing variable with `--redeploy`, then `mode` is `"deploy-now"` (`forced: false`).
    - Given an open OpsCrew PR targeting `main` with `opscrew/plan.yaml` or runtime/code changes,
      OR with an unfetched remote commit, OR multiple open OpsCrew PRs into `main`, when
      `decideRedeploy` runs with `--redeploy`, then `mode` is `"wait-for-pr"`.
    - Given `planWillChange === true` (new name or removed declared name) and `--redeploy`, then
      `mode` is `"wait-for-pr"`, `requireLabelledRelease` is NOT called, no workflow/pipeline is
      dispatched, and the approval text states it does not deploy `<branch>` now and whether merging
      deploys or needs the exact post-merge command.
    - Given `planWillChange === true` (or waiting PR) and `--redeploy-now`, then `mode` is
      `"deploy-now"` (`forced: true`), the approval text explicitly states it deploys current
      `<branch>` without the pull/merge request (and for `unset`, warns that removing `<names>`
      early can break the running app), and the deploy starts.
    - Given `changePlatformAppValues` on GitLab, Forgejo, Gitea, Azure DevOps, and Bitbucket, then
      every platform obeys the identical wait-vs-deploy rules with zero hardcoded host checks.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents`
  - **Effort:** xhigh.

## Wave 3: CLI, MCP, and end-to-end command tests

- [ ] T12104 [US1] Wire CLI `values set` / `values unset` (`--redeploy`, `--redeploy-now`, `--plan-only`, `--yes`, no-`--redeploy` hint) and command-level tests
  - **Owns:** `packages/cli/src/commands/values.ts`,
    `packages/cli/src/commands/values.test.ts`.
  - **Reads:** `packages/agents/src/values/redeploy.ts`,
    `packages/agents/src/values/index.ts`,
    `packages/cli/src/ui/deploy.ts`.
  - **Depends:** T12103.
  - **Accept:** FR-12101 through FR-12109, SC-12101, SC-12102, SC-12104.
    - Command tests starting from `run(ctx, "values", ...)` cover every scenario in SC-12101:
      new name with `--redeploy`, removed name with `--redeploy`, existing name with `--redeploy`
      (with and without recovery copy), open PR with non-recovery-copy changes, open PR with
      recovery copy alone, multiple open PRs, non-default deploy branch (`deploy/staging`),
      promoted environment, older workflow that skips `plan.yaml` (printing exact post-merge
      command), `--redeploy-now` (both `set` and `unset` with early-removal warning), `--plan-only`,
      `--yes`, declined push/PR, no `--redeploy` hint after PR, and non-GitHub platforms (GitLab,
      Forgejo/Gitea, Azure DevOps, Bitbucket).
    - No test secret appears in stdout, stderr, audit log, approvals, plan, or PR body.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/cli`
  - **Effort:** xhigh.

- [ ] T12105 [P] [US1] Wire MCP `opscrew_values_set` with open-PR check, `redeployNow`, and post-publish wording
  - **Owns:** `packages/mcp-server/src/tools/values.ts`,
    `packages/mcp-server/src/tools/values.test.ts`.
  - **Reads:** `packages/agents/src/values/redeploy.ts`,
    `packages/agents/src/values/index.ts`.
  - **Depends:** T12103.
  - **Accept:** FR-12101, FR-12102, FR-12103, FR-12106, FR-12108, SC-12101, SC-12104.
    - Given an open OpsCrew PR with waiting changes and `redeploy: true` (without `redeployNow`),
      `opscrew_values_set` stores the plain value, updates the PR if recovery copy changed, does NOT
      dispatch the old branch, and returns the PR link and `waitingForPr: true`.
    - Given `redeployNow: true` with an open waiting PR, the dialog approval states it deploys
      current `<branch>` without the PR and dispatches on approval.
    - Given no waiting PR (or only recovery-copy PR) and `redeploy: true`, it deploys right away as
      today.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/mcp-server`
  - **Effort:** high.

## Wave 4: Guide and full verification

- [ ] T12106 [US1] Update user guide pages
  - **Owns:** `docs/guide/environments.md`,
    `docs/guide/when-deploys-run.md`,
    `docs/guide/game-server-agent.md`,
    `docs/guide/snapshots.md`,
    `docs/guide/start-stop.md`.
  - **Reads:** `specs/121-values-redeploy-pr/spec.md`,
    `packages/cli/src/commands/values.ts`.
  - **Depends:** T12104, T12105.
  - **Accept:** FR-12110.
    - `docs/guide/environments.md` ("When the app gets them") explains: when `--redeploy` waits for
      the pull/merge request vs deploys right away, that an updated recovery copy alone does not
      block immediate redeploy, that merging the pull/merge request deploys once (or prints the
      exact command when an older workflow skips `plan.yaml`), and when to use `--redeploy-now`
      (including the early-removal caution for `values unset`).
    - `docs/guide/when-deploys-run.md` lists the environment's `plan.yaml` beside the recovery copy
      among paths a deploy reads.
    - Every other guide mention of `--redeploy` (`game-server-agent.md`, `snapshots.md`,
      `start-stop.md`) is checked and consistent with the new behaviour.
  - **Verify:** `pnpm check`
  - **Effort:** low.
