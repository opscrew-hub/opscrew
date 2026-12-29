# Specification: `values set` and `values unset` with `--redeploy` and an open pull request (121)

**Feature:** `121` · **Origin:** [#718](https://github.com/opscrew-hub/opscrew/issues/718) (the
founder, 2026-12-29) · **Updates:** [048 app values](../048-app-values/spec.md),
[077 deploy only what changed](../077-deploy-only-what-changed/spec.md)

## Goal

When `opscrew values set` or `opscrew values unset` needs a pull or merge request (a variable name
is added or removed in `opscrew/plan.yaml`, or an OpsCrew pull or merge request for that
environment is already open with other changes), `--redeploy` stores the values and updates that
pull or merge request without deploying the old branch behind its back. Merging that request then
deploys the new values once. When only values of existing names change and no other changes are
waiting, `--redeploy` deploys right away as today. Someone who explicitly needs the new values live
on the current branch before the merge can ask for `--redeploy-now`.

## What happens today

1. `changeAppValues` (`packages/agents/src/values/index.ts`) and `changePlatformAppValues` store
   the secrets and immediately start the deploy workflow on the environment's branch (for example
   `main`).
2. Only afterwards do `publishDeploySetup` and `publishPlatformDeployment` (`packages/cli/src/commands/values.ts`,
   `packages/mcp-server/src/tools/values.ts`) push `opscrew/plan.yaml` (and the recovery copy) to
   OpsCrew's pull or merge request, leaving it open.
3. On GitHub Actions, Forgejo Actions and Gitea Actions, a workflow's `on.push.paths` filter
   excludes `opscrew/**` and re-includes the recovery copy (`opscrew/secrets.sops.json`), not
   `opscrew/plan.yaml` (except native LinuxGSM workflows). So when a pull request changes only
   `opscrew/plan.yaml` (for example in a public repository without a committed recovery copy, with
   a folder-only recovery copy, or `values unset` on Cloudflare Workers or GitHub Pages), merging
   it starts no deploy at all.
4. Without `--redeploy`, the "next deploy" hint is printed before the pull request is opened and
   never mentions that merging the pull request applies the values.

## Functional requirements

### When `--redeploy` waits vs deploys right away

- **FR-12101 (wait when a pull/merge request is needed):** With `--redeploy` (and without
  `--redeploy-now`), `opscrew values set` and `opscrew values unset` MUST NOT start a deploy of the
  current branch when either:
  1. `opscrew/plan.yaml` changes (a new variable name is added to `app.env`, or a declared name is
     removed from `app.env`), or
  2. One or more OpsCrew pull/merge requests targeting the environment's deploy branch
     (`workflowBranch`) are already open with waiting changes other than the recovery copy alone.

  Instead, OpsCrew stores the values, updates or opens the pull/merge request (when repository
  files changed), and ends with the link and a plain statement of when the app gets the values —
  for example: `Merge this pull request to deploy them: <url>` (using the Git host's own noun, such
  as `merge request` on GitLab).
- **FR-12102 (deploy right away when nothing else is waiting):** With `--redeploy`, when only
  values of existing names change (`opscrew/plan.yaml` is unchanged) and no open OpsCrew
  pull/merge request targeting the environment's deploy branch has non-recovery-copy changes,
  OpsCrew deploys right away on the environment's branch as today (a values-only rollout on GitHub
  Actions server targets when no build value changed; a full deploy elsewhere).
  - An updated recovery copy (`copyPath`, e.g. `opscrew/secrets.sops.json`, and `opscrew/.sops.yaml`)
    alone — whether written by this run or already in an open OpsCrew pull/merge request — MUST NOT
    count as a waiting change.
  - When this run deploys right away and also updates the recovery copy in a pull/merge request,
    the output MUST state both the started deploy run and that the pull/merge request holds only
    the recovery copy (noting `[skip ci]` on merge avoids a second deploy).
- **FR-12103 (explicit `--redeploy-now`):** `opscrew values set` and `opscrew values unset` accept
  `--redeploy-now` (and MCP `opscrew_values_set` accepts `redeployNow: true`, dialog-gated).
  - `--redeploy-now` implies redeploying on its own (combining `--redeploy --redeploy-now` is also
    accepted).
  - When a pull/merge request is needed (`FR-12101`), `--redeploy-now` starts the deploy on the
    environment's current deploy branch anyway, in addition to opening/updating the pull/merge
    request.
  - Before approval, the approval text MUST state plainly that it deploys the current `<branch>`
    right away **without** the pull/merge request. For `values unset --redeploy-now`, it MUST also
    warn that removing `<names>` before the pull/merge request is merged can break the running app
    if `<branch>` still reads them.
  - In a promoted environment, `--redeploy-now` is refused with the same message as `--redeploy`.
  - When nothing requires waiting (the `FR-12102` case), `--redeploy-now` behaves like
    `--redeploy`.

### Merging the pull/merge request deploys once

- **FR-12104 (path-filtered workflows deploy on `plan.yaml` merge):** Generated GitHub Actions,
  Forgejo Actions and Gitea Actions deploy workflows include the environment's plan file
  (`planFilePath(plan)`, e.g. `opscrew/plan.yaml` or `opscrew/envs/<env>/plan.yaml`) in
  `on.push.paths` (right before `recoveryCopyPath(plan)`, deduplicated so `recoveryCopyPath(plan)`
  stays last) and in the `changes` job's `deployRules`, so merging a pull request that changes only
  `opscrew/plan.yaml` deploys the new values once.
  - GitLab CI, Azure Pipelines and Bitbucket Pipelines have no push path filter (`filtersPaths:
    false`), so merging the pull/merge request into the deploy branch already starts a deploy once.
- **FR-12105 (when the existing workflow on the branch can't auto-deploy on merge):** Before
  approval and after publishing on a path-filtered Git host (`filtersPaths: true`), OpsCrew checks
  the repository's actual deploy workflow (`on.push.paths`) against the files the pull/merge
  request changes. When merging that pull/merge request will not start a deploy (for example an
  older workflow on the deploy branch that does not yet list `opscrew/plan.yaml` and a pull request
  with no recovery copy), OpsCrew says so plainly before approval and prints the pull/merge request
  link plus the exact command or action to run after merging (supplied per Git host from its
  pipeline facts table — e.g. `gh workflow run <workflowFile> --ref <branch>` on GitHub, and
  `opscrew workflows update` where applicable so future pull requests deploy on merge).

### All Git hosts, branches, environments, and interfaces

- **FR-12106 (all 6 Git hosts, zero hardcoded host checks):** `github-actions`, `gitlab-ci`,
  `forgejo-actions`, `gitea-actions`, `azure-pipelines` and `bitbucket-pipelines` MUST follow the
  exact same wait-vs-deploy rules, approval wording, and final output. Host differences (path
  filtering, change request noun, post-merge manual deploy hint) come only from `CICD_HOSTS`,
  `PIPELINE_FACTS` and `@opscrew/git-platforms`.
- **FR-12107 (non-default branches, promoted environments, and several open PRs):**
  - Open OpsCrew pull/merge requests are matched against the environment's `workflowBranch`
    (`cicd.branch`, such as `deploy/staging`, or `defaultBranch` for promoted environments). An
    open pull/merge request targeting a different branch (another environment) MUST NOT block this
    environment.
  - When several OpsCrew pull/merge requests are open into the environment's `workflowBranch` (or
    an open pull/merge request's commits are not fetched locally so its diff cannot be inspected),
    OpsCrew treats them conservatively as waiting changes: it MUST NOT deploy the old branch under
    `--redeploy`, and lists every open pull/merge request URL in its approval and final output.
  - In a promoted environment (without `--redeploy`), when a pull/merge request is opened or
    updated, the final output says to merge it and then run `opscrew promote` for that environment.
- **FR-12108 (approval text, `--plan-only`, `--yes`, hint without `--redeploy`, and MCP):**
  - **Approval text:** Every `github-secrets` approval states accurately whether a deploy starts
    now (and whether it runs without the pull/merge request) or waits for merge (and whether
    merging deploys automatically or needs a post-merge command).
  - **`--plan-only`:** Prints that exact approval text and changes nothing (no secrets, no git
    writes, no workflow dispatch).
  - **`--yes` in scripts:** Still waits for the pull/merge request when `--redeploy` is passed and
    a pull/merge request is needed; deploying the old branch in a script requires `--redeploy-now`
    explicitly.
  - **Without `--redeploy`:** The final "when the app gets them" message is emitted after
    publishing, so when a pull/merge request is opened or updated it names that link and says
    whether merging deploys the values (or prints the post-merge command / `opscrew promote`),
    instead of printing a misleading pre-PR hint.
  - **Declined push or pull/merge request:** If the user declines pushing or opening the
    pull/merge request after storing secrets, the output still states plainly that no deploy was
    started and what to push/merge (and run, if needed) so the app gets the values.
  - **MCP `opscrew_values_set`:** Applies the same open-PR detection, approval wording, optional
    `redeployNow` flag, and final next-step text and structured data (`prUrl`, `runUrl`,
    `waitingForPr`, and `deployAfterMergeCommand` when applicable).
- **FR-12109 (crash-loop guard timing):** The values-only crash-loop check
  (`requireLabelledRelease`) runs only when OpsCrew is actually starting a values-only deploy now,
  so waiting for a pull/merge request does not fail on a check for a dispatch that will not happen.
- **FR-12110 (guide):** Update `docs/guide/environments.md` ("When the app gets them"),
  `docs/guide/when-deploys-run.md` (documenting the environment's `plan.yaml` in the watched
  paths), and every other guide page that tells users to run `--redeploy` (`game-server-agent.md`,
  `snapshots.md`, `start-stop.md`) so the documentation matches this behaviour.

## Out of scope

- Changing `opscrew values` target support (Portainer, own Swarm, hosting accounts, localhost,
  managed clouds, previews).
- Adding a standalone `opscrew deploy` CLI command.
- Automatically merging pull/merge requests.

## Success criteria

- **SC-12101:** Starting from the CLI command (`opscrew values set` / `values unset`), tests verify
  every case: (a) a new variable name with `--redeploy`, (b) a removed variable name with
  `--redeploy`, (c) a changed value of an existing name with `--redeploy` (with and without a
  recovery copy), (d) an already-open OpsCrew pull/merge request with non-recovery-copy changes vs
  recovery copy alone, (e) multiple open OpsCrew pull/merge requests targeting the same branch,
  (f) an open pull/merge request targeting a *different* environment's branch, (g) `--redeploy-now`
  (including `values unset --redeploy-now`), (h) `--plan-only` and `--yes`, (i) no `--redeploy`
  hint, (j) promoted environment, (k) older workflow that won't trigger on merge (exact post-merge
  command printed), and (l) non-GitHub platforms (GitLab, Forgejo, Gitea, Azure DevOps, Bitbucket)
  plus MCP `opscrew_values_set`.
- **SC-12102:** No case starts a deploy that the approval and output do not explain, and every
  successful run ends by saying when the app gets the values.
- **SC-12103:** Rendered GitHub, Forgejo and Gitea workflows trigger on a push changing only
  `planFilePath(plan)` (and pass the `changes` job), while still skipping docs, other apps' plans
  and other environments' plans.
- **SC-12104:** No secret value ever appears in any approval, output, error, audit entry, plan or
  pull/merge request.
