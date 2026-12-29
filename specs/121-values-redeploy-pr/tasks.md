# Tasks: `values set` and `values unset` with `--redeploy` and an open pull request (121)

Read [research.md](research.md), [spec.md](spec.md), and [plan.md](plan.md) first. One pull request
into `main` (rebased onto `main` after PR #719 lands). Test first. Keep `pnpm check` green.

## Wave 1: Workflow triggers & Git host facts

- [x] T12101 [P] [US1] Include `planFilePath(plan)` in `reads` of supported targets, reword `changes` job reason, and add `manualDeployHint` to `PIPELINE_FACTS`
  - **Owns:** `packages/iac-templates/src/workflow/index.ts`,
    `packages/iac-templates/src/workflow/cloudflare-workers.ts`,
    `packages/iac-templates/src/workflow/github-pages.ts`,
    `packages/iac-templates/src/workflow/changes.ts`,
    `packages/iac-templates/src/workflow/git-host-facts.ts`,
    `packages/iac-templates/src/markers/index.ts`,
    `packages/iac-templates/src/index.ts` (if needed for exports), and their tests + workflow
    snapshots (`packages/iac-templates/src/workflow/*.test.ts`,
    `packages/iac-templates/src/workflow/__snapshots__/**`,
    `packages/iac-templates/src/markers/__snapshots__/revisions.txt`).
  - **Reads:** `packages/iac-templates/src/workflow/paths.ts`,
    `packages/iac-templates/src/workflow/shared.ts`,
    `packages/iac-templates/src/workflow/forgejo-gitea.ts`.
  - **Depends:** none.
  - **Accept:** FR-12104, FR-12106, SC-12103, B3, D5, L7, L8.
    - Given a branch-following GitHub, Forgejo or Gitea deploy workflow for a supported target
      (non-localhost server, Cloudflare Workers, GitHub Pages), when rendered for either a root app
      or a sub-folder app, then `on.push.paths` contains `planFilePath(plan)` (after `!opscrew/**`
      and `cicd.skipPaths` for root apps, in the include list for sub-folder apps, with no duplicate
      on `linuxGsmWorkflow` and `recoveryCopyPath(plan)` remaining last) and `changes.ts`
      `deployRules` includes `planFilePath(plan)`.
    - Given a Portainer, own Docker Swarm, hosting panel, SFTP, preview, or `localhost` plan, when
      rendered, then its workflow output is **byte-identical** to before (only `gha-deploy`,
      `forgejo-gitea-deploy`, `gha-cloudflare-workers`, and `gha-pages` bump in
      `TEMPLATE_REVISIONS`).
    - Given a push that changes only `planFilePath(plan)`, then `pushStartsRun` is true and the
      `changes` job outputs `decision=deploy` with accurate wording covering deploy triggers
      (including `plan.yaml` and the recovery copy).
    - Given a push that changes another app's plan, another environment's plan, or
      `opscrew/infra/**`, then `on.push.paths` still skips it.
    - Given `PIPELINE_FACTS[provider].manualDeployHint(plan, branch)` for every `CicdProvider`,
      then GitHub names both `` `gh workflow run <file> --ref <branch>` `` and the web UI **Run
      workflow** button on `<branch>`, Forgejo/Gitea name the **Run workflow** action on `<branch>`,
      and GitLab/Azure/Bitbucket return valid strings with zero hardcoded host checks outside the
      table.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`
  - **Effort:** high.

- [x] T12102 [P] [US1] Remote prefix scan on `GitClient` and align `publishPlatformDeployment` branch + `changed` reporting
  - **Owns:** `packages/connectors/github/src/git.ts`,
    `packages/connectors/github/src/git.test.ts` (new),
    `packages/agents/src/provision/git-platform.ts`,
    `packages/agents/src/provision/git-platform.test.ts`.
  - **Reads:** `packages/agents/src/provision/publish.ts`,
    `packages/agents/src/provision/steps.ts`,
    `packages/connectors/github/src/git-publish.test.ts`.
  - **Depends:** none.
  - **Accept:** FR-12106, FR-12107, D2, D4, L3.
    - Given a remote with `opscrew/deploy-setup`, `opscrew/deploy-setup-2`, and
      `opscrew/deploy-setup-api`, when `git.remoteBranchesWithPrefix("opscrew/deploy-setup")` runs,
      then it returns their branch names and SHAs in one `ls-remote` call.
    - Given `publishPlatformDeployment` called with an explicit `branch?: DeployBranch`, when it
      commits and pushes, then it uses `branch.branch` and populates `published.changed` with the
      branch's changed paths relative to `base` (matching `publishDeploySetup`).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/connector-github --filter=@opscrew/agents`
  - **Effort:** medium.

## Wave 2: Base-aware branch selection, recovery-copy predicate, and core values engine

- [x] T12103 [US1] Share `isRecoveryCopyPath` + base-aware `chooseDeployBranch`, implement `inspectOpenPullRequests` / `decideRedeploy` / `valuesNextStepNote`, and wire `changeAppValues` / `changePlatformAppValues` / `checkSteamLoginChange`
  - **Owns:** `packages/agents/src/provision/publish.ts`,
    `packages/agents/src/provision/publish.test.ts`,
    `packages/agents/src/game-steam/login.ts`,
    `packages/agents/src/game-steam/game-steam.test.ts`,
    `packages/agents/src/values/redeploy.ts` (new),
    `packages/agents/src/values/redeploy.test.ts` (new),
    `packages/agents/src/values/index.ts`,
    `packages/agents/src/values/index.test.ts`,
    `packages/agents/src/index.ts`.
  - **Reads:** `packages/agents/src/provision/push-paths.ts`,
    `packages/agents/src/secrets/files.ts` (`copyPath`),
    `packages/agents/src/secrets/store.ts` (`SOPS_CONFIG_PATH`),
    `packages/agents/src/secrets/copy.ts` (`willWriteRecoveryCopy`),
    `packages/agents/src/shared/app-branches.ts` (`appBranchNames`),
    `packages/plan-schema/src/cicd-hosts.ts`,
    `packages/iac-templates/src/workflow/git-host-facts.ts`.
  - **Depends:** T12101, T12102.
  - **Accept:** FR-12101 through FR-12109, SC-12102, SC-12104, B1, B2, B4, D1–D5, L2, L3, L5, L6.
    - `publish.ts` exports `isRecoveryCopyPath(path, copy)` matching `copy`, `SOPS_CONFIG_PATH`,
      and `.gitattributes`, reused by both `changeGroups` and `values/redeploy.ts`.
    - Given an open OpsCrew PR targeting `deploy/staging` while updating `prod` (`main`), when
      `chooseDeployBranch` runs, then it skips that branch and picks the next free name in
      `appBranchNames`; when `inspectOpenPullRequests` runs, then it ignores the `deploy/staging`
      PR.
    - Given remote branches for another app (`opscrew/deploy-setup-api`), when
      `inspectOpenPullRequests` runs for the first app (`key: undefined`), then it filters strictly
      to `appBranchNames(DEPLOY_SETUP_BRANCH, key)` and ignores `opscrew/deploy-setup-api`.
    - Given an open OpsCrew PR targeting `main` whose diff vs `main` is only recovery-copy files
      (`opscrew/secrets.sops.json`, `opscrew/.sops.yaml`, and `.gitattributes`), when
      `decideRedeploy` runs for an existing variable with `--redeploy`, then `mode` is
      `"deploy-now"` (`forced: false`).
    - Given an open OpsCrew PR targeting `main` with `opscrew/plan.yaml` or runtime/code changes,
      OR with an unfetched remote commit, OR multiple open OpsCrew PRs into `main`, when
      `decideRedeploy` runs with `--redeploy`, then `mode` is `"wait-for-pr"`; for an unfetched PR,
      the approval and final output state why OpsCrew waited and how to unblock (`git fetch origin
      <branch>`, merge `<url>`, or `--redeploy-now`).
    - Given `planWillChange === true` (new name or removed declared name) and `--redeploy`, then
      `mode` is `"wait-for-pr"`, `requireLabelledRelease` is NOT called, no workflow/pipeline is
      dispatched, the approval and final output state plainly that values take effect at the merge
      or the next deploy of `<branch>`, whichever comes first, and `values unset` shows the
      early-removal warning in wait mode too.
    - Given `!needsPublish` (this run publishes nothing) while an open PR is waiting, then
      `valuesNextStepNote` evaluates `willMergeDeploy` against the inspected waiting PR's `changed`
      paths (not `published.changed`), treating a PR that modifies `plan.cicd.workflowPath` as
      deploying on merge.
    - Given `redeployNow: true` in a promoted environment or on a Steam login variable, then
      `checkValueChange` / `checkSteamLoginChange` refuses it by name.
    - Given `planWillChange === true` (or waiting PR) and `--redeploy-now`, then `mode` is
      `"deploy-now"` (`forced: true`), the approval text explicitly states it deploys current
      `<branch>` without the pull/merge request (and for `unset`, warns that removing `<names>`
      early can break the running app), and the deploy starts.
    - Given `changePlatformAppValues` on GitLab, Forgejo, Gitea, Azure DevOps, and Bitbucket, then
      every platform obeys the identical wait-vs-deploy rules with zero hardcoded host checks.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents`
  - **Effort:** xhigh.

## Wave 3: CLI, MCP, and end-to-end command tests

- [x] T12104 [US1] Wire CLI `values set` / `values unset` (FR-12100 pre-prompt order, `--redeploy`, `--redeploy-now`, `--plan-only`, `--yes`, no-`--redeploy` hint) and command-level tests
  - **Owns:** `packages/cli/src/commands/values.ts`,
    `packages/cli/src/commands/values.test.ts`.
  - **Reads:** `packages/agents/src/values/redeploy.ts`,
    `packages/agents/src/values/index.ts`,
    `packages/agents/src/game-steam/login.ts`,
    `packages/cli/src/ui/deploy.ts`.
  - **Depends:** T12103.
  - **Accept:** FR-12100 through FR-12109, SC-12101, SC-12102, SC-12104, L2, L5, L9.
    - Pre-prompt check order matches FR-12100: git/branch/PR errors stop before stdin secret prompt.
    - `--redeploy-now` is forwarded to both `checkSteamLoginChange` and `checkValueChange`.
    - Command tests starting from `run(ctx, "values", ...)` cover every scenario in SC-12101:
      new name with `--redeploy`, removed name with `--redeploy` (early-removal warning in wait
      mode), existing name with `--redeploy` (with and without recovery copy), open PR with
      non-recovery-copy changes, open PR with recovery copy alone (including `.gitattributes`),
      unfetched open PR (unblock hint), multiple open PRs, non-default deploy branch
      (`deploy/staging` PR ignored for `prod` on `main`), another app's deploy branch ignored,
      promoted environment, older workflow that skips `plan.yaml` (printing exact post-merge CLI
      command + web UI hint, both when published and when waiting without publishing),
      `--redeploy-now` (`set`, `unset`, Steam-login refusal), `--plan-only`, `--yes`, declined
      push/PR, no `--redeploy` hint after PR, and non-GitHub platforms (GitLab, Forgejo/Gitea,
      Azure DevOps, Bitbucket).
    - No test secret appears in stdout, stderr, audit log, approvals, plan, or PR body.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/cli`
  - **Effort:** xhigh.

- [x] T12105 [P] [US1] Wire MCP `opscrew_values_set` and `server.ts` hard rules (`redeploy`, `redeployNow`, `requireDialogs` fallback)
  - **Owns:** `packages/mcp-server/src/tools/values.ts`,
    `packages/mcp-server/src/tools/values.test.ts`,
    `packages/mcp-server/src/server.ts`.
  - **Reads:** `packages/agents/src/values/redeploy.ts`,
    `packages/agents/src/values/index.ts`.
  - **Depends:** T12103.
  - **Accept:** FR-12101, FR-12102, FR-12103, FR-12106, FR-12108, SC-12101, SC-12104, L4.
    - `packages/mcp-server/src/server.ts` includes `redeploy` and `redeployNow` in the "user's
      choice ... ask, never guess" list.
    - `requireDialogs` fallback command includes `--redeploy-now` when `redeployNow === true` (and
      `--redeploy` when only `redeploy === true`).
    - Given an open OpsCrew PR with waiting changes and `redeploy: true` (without `redeployNow`),
      `opscrew_values_set` stores the plain value, updates the PR if recovery copy changed, does NOT
      dispatch the old branch, states values take effect at merge or the next deploy of `<branch>`,
      and returns the PR link and `waitingForPr: true` (using the waiting PR's diff when nothing
      was published).
    - Given `redeployNow: true` with an open waiting PR, the dialog approval states it deploys
      current `<branch>` without the PR and dispatches on approval.
    - Given no waiting PR (or only recovery-copy PR, including `.gitattributes`) and
      `redeploy: true`, it deploys right away as today.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/mcp-server`
  - **Effort:** high.

## Wave 4: Guide and full verification

- [x] T12106 [US1] Update user guide pages
  - **Owns:** `docs/guide/environments.md`,
    `docs/guide/when-deploys-run.md`,
    `docs/guide/game-server-agent.md`,
    `docs/guide/snapshots.md`,
    `docs/guide/start-stop.md`.
  - **Reads:** `specs/121-values-redeploy-pr/spec.md`,
    `specs/121-values-redeploy-pr/research.md`,
    `packages/cli/src/commands/values.ts`.
  - **Depends:** T12104, T12105.
  - **Accept:** FR-12110, B3, B4.
    - `docs/guide/environments.md` ("When the app gets them") explains: when `--redeploy` waits for
      the pull/merge request vs deploys right away, that stored values take effect at the merge or
      the next deploy of the branch (whichever comes first), that an updated recovery copy alone
      does not block immediate redeploy, that merging the pull/merge request deploys once (or prints
      the exact command + Run workflow hint when an older workflow skips `plan.yaml`), and when to
      use `--redeploy-now` (including the early-removal caution for `values unset`).
    - `docs/guide/when-deploys-run.md` amends the 077 path list to include the environment's
      `plan.yaml` beside the recovery copy for server and site targets (and notes that Portainer,
      own Swarm, hosting, SFTP, and localhost workflows are unchanged).
    - Every other guide mention of `--redeploy` (`game-server-agent.md`, `snapshots.md`,
      `start-stop.md`) is checked and consistent with the new behaviour.
  - **Verify:** `pnpm check`
  - **Effort:** low.
