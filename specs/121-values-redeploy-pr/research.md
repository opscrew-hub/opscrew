# 121 research: `values set` / `unset --redeploy` with open PRs, push path filters, and `[skip ci]`

Compiled 2026-12-29 from official documentation and direct inspection of the codebase on `origin/main`
(commit `45296efe6`) plus open PR #719 (`origin/antigravity/717-values-set-git-ux`). No secrets,
accounts, or live endpoints appear here. Claims not verified directly in an official page are marked
**unverified**.

---

## R1. Push `paths` filters on GitHub Actions, Forgejo Actions, and Gitea Actions

Official sources:
- GitHub Docs, *Workflow syntax for GitHub Actions* (`on.push.paths` / `paths-ignore`):
  `https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax`
  (also cross-checked with [specs/077-deploy-only-what-changed/research.md](../077-deploy-only-what-changed/research.md) R1).
- Forgejo Docs, *Actions Reference — Workflows* (`on.push.paths` / `branches`):
  `https://forgejo.org/docs/latest/user/actions/reference/`
- Gitea Docs / Gitea Actions repository (`on.push.paths` / `paths-ignore`):
  `https://docs.gitea.com/usage/actions/overview` and Gitea Actions path-filter implementation.

Verified rules:
- **GitHub Actions:**
  - `on.push.paths` and `on.push.paths-ignore` are mutually exclusive on the same event.
  - Pattern order matters: a later matching pattern overrides an earlier one (positive after `!`
    re-includes the path; last matching pattern decides).
  - When both `branches` and `paths` are defined, **both** must match for the workflow to run.
  - OpsCrew's `pushPaths` (`packages/iac-templates/src/workflow/paths.ts`) generates:
    - **Root apps (`buildContext: "."`):** `["**", "!opscrew/**", "!deployWorkflows", "!PREVIEW_WORKFLOWS", ...otherAppDirs, ...skipPaths, ...always]`.
      Here `!opscrew/**` explicitly excludes `opscrew/plan.yaml` unless re-included in `always`
      (`reads`).
    - **Sub-folder apps (`buildContext: "<dir>"`):** `["<dir>/**", ...skipPaths, ...always]`.
      Here `opscrew/plan.yaml` is simply omitted (never matched) unless included in `always`
      (`reads`).
- **Forgejo Actions & Gitea Actions:**
  - Both implement GitHub-compatible `on.push.branches` + `on.push.paths` filtering (AND between
    `branches` and `paths`, OR across positive patterns in `paths`), evaluating changed files
    between the push's `before` and `after` SHAs.
  - OpsCrew adapts its GitHub server deploy workflow verbatim via `renderForgejoOrGiteaWorkflow`
    (`packages/iac-templates/src/workflow/forgejo-gitea.ts`), so both inherit the exact same
    `on.push.paths` array and `changes` job `deployRules`.
  - **Unverified edge detail:** Forgejo/Gitea's exact `!`-negation re-inclusion precedence when a
    positive entry follows `!opscrew/**` was not verified by a live push in this research (already
    noted in 077 R1 and covered by OpsCrew's existing `pushPaths` contract for `reads` and
    `recoveryCopyPath`). Passing `planFilePath(plan)` in `reads` uses the exact same mechanism
    already relied on by `opscrew/runtime/compose.yaml`, `opscrew/secrets.sops.json`, and
    `linuxGsmWorkflow` (`packages/iac-templates/src/workflow/index.ts:3122`).
- **GitLab CI, Azure Pipelines, Bitbucket Pipelines:**
  - Verified directly in `packages/iac-templates/src/workflow/{gitlab,azure-pipelines,bitbucket-pipelines}.ts`
    and `packages/plan-schema/src/cicd-hosts.ts` (`CICD_HOSTS[p].filtersPaths === false`):
    - **GitLab CI:** `deployRules` filters only on `$CI_COMMIT_BRANCH == "<branch>"` (no `changes:`
      rule). Every push/merge to `<branch>` starts a deploy.
    - **Azure Pipelines:** `trigger: { branches: { include: [branch] } }` (no `paths:` filter).
      Every push/merge to `<branch>` starts a deploy.
    - **Bitbucket Pipelines:** `pipelines.branches[branch]` (no `condition.changesets` filter).
      Every push/merge to `<branch>` starts a deploy.

---

## R2. Skipping a repeat CI deploy with `[skip ci]` across all 6 Git hosts

When `--redeploy` deploys right away (existing names only, no waiting PR) or `--redeploy-now`
deploys current `<branch>` immediately while still opening/updating a PR, merging that PR later
would run CI again unless the merge commit skips CI. Verified official `[skip ci]` support across
all 6 Git hosts:

| Git host | Official documentation | Supported commit-message tag | Notes |
|---|---|---|---|
| **GitHub Actions** | `https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-workflow-runs/skipping-workflow-runs` | `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]`, or trailer `skip-checks: true` | Applies to `push` and `pull_request` (not `workflow_dispatch`). |
| **GitLab CI** | `https://docs.gitlab.com/ci/pipelines/#skip-a-pipeline` | `[skip ci]`, `[ci skip]` (case-insensitive) | Also supports `-o ci.skip` push option. |
| **Forgejo Actions** | `https://forgejo.org/docs/latest/admin/config-cheat-sheet/#actions-actions` (`SKIP_WORKFLOW_STRINGS`) | `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]` (default `SKIP_WORKFLOW_STRINGS`) | Configurable per instance in `app.ini`. |
| **Gitea Actions** | Gitea Actions `SKIP_WORKFLOW_STRINGS` (`https://docs.gitea.com/administration/config-cheat-sheet#actions-actions`, since Gitea 1.21) | `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]` | Configurable per instance in `app.ini`. |
| **Azure Pipelines** | `https://learn.microsoft.com/en-us/azure/devops/pipelines/repos/azure-repos-git#skipping-ci-for-individual-commits` | `[skip ci]`, `[ci skip]`, `[skip azurepipelines]`, `[skip azp]`, `***NO_CI***`, `skip-checks: true` | Checked in the commit message/description of pushed commits (including merge commits). |
| **Bitbucket Pipelines** | `https://support.atlassian.com/bitbucket-cloud/docs/pipeline-start-conditions/` (`[skip ci]`) | `[skip ci]`, `[ci skip]` | Must appear within the **first 200 characters** of the commit message. |

**Result:** `[skip ci]` in the merge commit message (subject line, well within 200 characters) is the
single portable tag supported on all 6 Git hosts. OpsCrew already uses `[skip ci]` in
`packages/agents/src/provision/workflows-update.ts` and `docs/guide/workflow-updates.md`.

---

## R3. Codebase audit of recovery-copy files, branch selection, supported targets, and plan-only PRs

1. **Recovery-copy file group (`B1`):**
   - `packages/agents/src/provision/publish.ts:1297` defines the recovery-copy group as
     `path === copy || path === SOPS_CONFIG_PATH || path === ".gitattributes"`.
   - `packages/agents/src/provision/git-platform.ts:1134` lists the same three paths
     (`[copyPath(deps.paths), SOPS_CONFIG_PATH, ".gitattributes"]`).
   - `packages/agents/src/secrets/copy.ts:328` writes those exact three repository files on first
     recovery copy creation (`copyPath` from `packages/agents/src/secrets/files.ts`,
     `SOPS_CONFIG_PATH` from `packages/agents/src/secrets/store.ts`, and `.gitattributes`).
   - Reusing one exported predicate from `publish.ts` guarantees a first recovery-copy PR is never
     misclassified as a waiting non-recovery-copy change.
2. **Branch selection and multi-environment / multi-app isolation (`B2`):**
   - `appBranchNames(DEPLOY_SETUP_BRANCH, key)` (`packages/agents/src/shared/app-branches.ts:10`)
     generates app-scoped names: `opscrew/deploy-setup`, `opscrew/deploy-setup-2`, … for the first
     app (`key === undefined`), and `opscrew/deploy-setup-<key>`, `opscrew/deploy-setup-<key>_2`, …
     for a further app.
   - `chooseDeployBranch` (`packages/agents/src/provision/publish.ts:1007-1090`) calls
     `github.api.findOpenPullRequest(owner, repo, branch)` without checking `open.base !== base`.
     Filtering on `open.base !== undefined && open.base !== base` (continuing to the next free slot
     when an open PR targets another environment's branch) lets `prod` (`main`) and `staging`
     (`deploy/staging`) coexist cleanly without colliding or pushing prod files into staging's PR.
   - A raw `ls-remote ... refs/heads/opscrew/deploy-setup*` prefix scan matches another app's
     `opscrew/deploy-setup-<key>` branches, so callers MUST filter the scan strictly to
     `new Set(appBranchNames(DEPLOY_SETUP_BRANCH, plan.app.key))`.
3. **Targets supported by `opscrew values` (`B3`):**
   - `packages/agents/src/values/index.ts` refuses mailcow (`refuseMailServer`), managed clouds
     (`refuseOnCloud`: AWS, Azure, GCP including `ec2-compose`), and via `elsewhere(plan)`:
     previews, hosting accounts (cPanel/Plesk/DirectAdmin/SFTP), Portainer, own Docker Swarm, and
     `localhost`.
   - The path-filtered workflow renderers for targets `opscrew values` **actually supports** are:
     - `packages/iac-templates/src/workflow/index.ts` (`deployWorkflow` when
       `plan.target.provider !== "localhost"`, plus `linuxGsmWorkflow` which already includes
       `planFilePath(plan)` at line 3122) — and `renderForgejoOrGiteaWorkflow` which adapts it;
     - `packages/iac-templates/src/workflow/cloudflare-workers.ts` (`reads` at line 650);
     - `packages/iac-templates/src/workflow/github-pages.ts` (`pushPaths` at line 115).
   - Keeping `planFilePath(plan)` out of `workflowStart` leaves Portainer, own Swarm, hosting,
     SFTP, preview, and localhost workflows byte-identical.
4. **Audit of other commands that open `plan.yaml`-only PRs (`B3`):**
   - `onlyPlanRecords` (`packages/agents/src/provision/publish.ts:1244, 1487`) already suppresses PRs
     when only `opscrew/plan.yaml` metadata records (such as `deployment.firstDeployAt`) change.
   - `opscrew values set` / `unset` without `--redeploy` on a repo without a committed recovery
     copy: opens a `plan.yaml`-only PR — deploying on merge is the desired outcome (applies the
     newly stored/removed values).
   - `opscrew provision` / `opscrew dns` / `opscrew addon`: normally also updates runtime,
     infrastructure, or workflow files; when only `plan.yaml` changed beyond records, one
     idempotent deploy on merge is harmless.
   - `opscrew env set` / `opscrew design`: edits `opscrew/plan.yaml` locally only; opens no PR.
   - `opscrew retarget` mid-move (`proposeRenderedDeployFiles`,
     `packages/agents/src/retarget/steps.ts:816`): commits only `workflow` and `runtime` files, not
     `plan.yaml` alone; final retarget PR (`retarget/finish.ts`, `retarget/site-end.ts`) should
     deploy on merge, and active moves are guarded by the workflow's move-hold marker.
   - `opscrew workflows update`: commits workflow + `plan.yaml` (already triggers deploy and
     documents `[skip ci]`).
5. **Steam login & MCP wiring (`L2`, `L4`):**
   - `packages/cli/src/commands/values.ts:236-241` calls `checkSteamLoginChange`
     (`packages/agents/src/game-steam/login.ts:175`) separately from `checkValueChange`, so
     `--redeploy-now` must be passed into `checkSteamLoginChange` as well.
   - `packages/mcp-server/src/server.ts:48` lists inputs that are "the user's choice ... ask, never
     guess"; `redeploy` and `redeployNow` belong in that list, and `requireDialogs` in
     `packages/mcp-server/src/tools/values.ts:183` must include `--redeploy-now` in its fallback CLI
     command when `redeployNow === true`.
