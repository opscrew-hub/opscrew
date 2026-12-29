# Specification: `values set` and `values unset` with `--redeploy` and an open pull request (121)

**Feature:** `121` · **Origin:** [#718](https://github.com/opscrew-hub/opscrew/issues/718) (the
founder, 2026-12-29) · **Facts:** [research.md](research.md) · **Updates:**
[048 app values](../048-app-values/spec.md),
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
2. Only afterwards do `publishDeploySetup` and `publishPlatformDeployment`
   (`packages/cli/src/commands/values.ts`, `packages/mcp-server/src/tools/values.ts`) push
   `opscrew/plan.yaml` (and the recovery copy) to OpsCrew's pull or merge request, leaving it open.
3. On GitHub Actions, Forgejo Actions and Gitea Actions, a workflow's `on.push.paths` filter
   excludes `opscrew/plan.yaml` for root apps (via `!opscrew/**`) and omits it for sub-folder apps
   (only `linuxGsmWorkflow` includes it), while re-including only the recovery copy
   (`opscrew/secrets.sops.json`). So when a pull request changes only `opscrew/plan.yaml` (for
   example in a public repository without a committed recovery copy, with a folder-only recovery
   copy, or `values unset` on Cloudflare Workers or GitHub Pages), merging it starts no deploy at
   all.
4. Without `--redeploy`, the "next deploy" hint is printed before the pull request is opened and
   never mentions that merging the pull request applies the values.

## Functional requirements

### Pre-prompt check order

- **FR-12100 (check before prompting for secrets):** `opscrew values set` and `opscrew values
  unset` MUST run all validation, Git, and open pull/merge request checks **before** prompting the
  user for a hidden secret value from stdin, in this exact order:
  1. Validate arguments (`NAME=value` refusal, `--from-file` parsing, `checkSteamLoginChange` or
     `checkValueChange`).
  2. Verify the Git repository (`requireGitRepo`) and set up the GitHub or Git platform client.
  3. Determine whether `opscrew/plan.yaml` (`planWillChange`) or the recovery copy
     (`copyWillChange`) will change, inspect open OpsCrew pull/merge requests targeting the
     environment's `workflowBranch` (`inspectOpenPullRequests`), choose the deploy branch
     (`chooseDeployBranch` whenever `planWillChange || copyWillChange`), read the workflow's
     `on.push.paths` (when `filtersPaths === true`), and compute the redeploy decision
     (`decideRedeploy`).
  4. Only after those checks pass, prompt for the secret value from standard input (if not supplied
     via `--from-file` or `unset`).

### When `--redeploy` waits vs deploys right away

- **FR-12101 (wait when a pull/merge request is needed):** With `--redeploy` (and without
  `--redeploy-now`), `opscrew values set` and `opscrew values unset` MUST NOT start a deploy of the
  current branch when either:
  1. `opscrew/plan.yaml` changes (a new variable name is added to `app.env`, or a declared name is
     removed from `app.env`), or
  2. One or more OpsCrew pull/merge requests targeting the environment's deploy branch
     (`workflowBranch`) are already open with waiting changes other than the recovery copy alone.

  Instead, OpsCrew stores the values, updates or opens the pull/merge request (when repository
  files changed), and tells the user plainly — both before approval and at the end with the link —
  that no deploy was started now and that the app gets the values **at the merge or the next deploy
  of `<branch>`, whichever comes first** (because the CI secrets are updated immediately). For
  example: `Merge this pull request to deploy them: <url>` (using the Git host's own noun, such as
  `merge request` on GitLab) together with a plain note that the values are already stored so any
  earlier deploy of `<branch>` will also pick them up.
  - For `values unset`, because the removed variable leaves `OPSCREW_APP_ENV` (or the site secret)
    immediately upon approval, the approval text in wait mode (and without `--redeploy`) MUST also
    warn that any deploy of `<branch>` before the pull/merge request is merged will run without
    `<names>`, which can break the running app if `<branch>` still reads them.
- **FR-12102 (deploy right away when nothing else is waiting):** With `--redeploy`, when only
  values of existing names change (`opscrew/plan.yaml` is unchanged) and no open OpsCrew
  pull/merge request targeting the environment's deploy branch has non-recovery-copy changes,
  OpsCrew deploys right away on the environment's branch as today (a values-only rollout on GitHub
  Actions server targets when no build value changed; a full deploy elsewhere).
  - An updated recovery copy alone — using the same recovery-copy file predicate as `publish.ts`
    (`copyPath`, `opscrew/.sops.yaml`, and `.gitattributes`), whether written by this run or
    already in an open OpsCrew pull/merge request — MUST NOT count as a waiting change.
  - When this run deploys right away and also updates the recovery copy in a pull/merge request,
    the output MUST state both the started deploy run and that the pull/merge request holds only
    the recovery copy, noting that putting `[skip ci]` in the merge commit message skips a second
    deploy (supported on all 6 Git hosts; see [research.md](research.md) R2).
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
  - For a native game's Steam login (`OPSCREW_GAME_STEAM_USER` / `OPSCREW_GAME_STEAM_PASSWORD`),
    `checkSteamLoginChange` refuses `--redeploy-now` just like `--redeploy`.
  - When nothing requires waiting (the `FR-12102` case), `--redeploy-now` behaves like
    `--redeploy`.

### Merging the pull/merge request deploys once

- **FR-12104 (path-filtered workflows for supported targets deploy on `plan.yaml` merge):**
  Generated GitHub Actions, Forgejo Actions and Gitea Actions deploy workflows for targets that
  `opscrew values` supports (cloud VPS and own servers excluding `localhost`, plus Cloudflare
  Workers and GitHub Pages) include the environment's plan file (`planFilePath(plan)`, e.g.
  `opscrew/plan.yaml` or `opscrew/envs/<env>/plan.yaml`) via their `reads` list — which adds it
  to `on.push.paths` (after `!opscrew/**` and `cicd.skipPaths` for root apps, and into the include
  list for sub-folder apps, with `recoveryCopyPath(plan)` remaining last) and to the `changes`
  job's `deployRules`. Merging a pull request that changes only `opscrew/plan.yaml` then deploys
  the new values once.
  - Workflows for targets where `opscrew values` is refused (Portainer, own Docker Swarm, hosting
    panels, SFTP, previews, and `localhost`) MUST remain byte-identical.
  - The `changes` job's log and summary wording (`changes.ts`) is updated so it accurately reflects
    paths that trigger a deploy (including the environment's plan file and recovery copy), and
    feature 077's rule in `docs/guide/when-deploys-run.md` is amended to match.
  - GitLab CI, Azure Pipelines and Bitbucket Pipelines have no push path filter (`filtersPaths:
    false`), so merging the pull/merge request into the deploy branch already starts a deploy once.
- **FR-12105 (when the merged workflow still can't auto-deploy on merge):** Before approval and
  after publishing on a path-filtered Git host (`filtersPaths: true`), OpsCrew checks the
  **merge-result** deploy workflow's `on.push.paths` (reading the working tree via
  `workflowPushPaths`, which reflects the PR's copy if the PR modifies it; and if an inspected
  waiting PR modifies `plan.cicd.workflowPath` itself, merging always triggers a deploy because the
  workflow lists itself in `on.push.paths`) against the files the pull/merge request changes
  (`published.changed` when this run published, or the inspected waiting PR's diff when this run
  published nothing).
  - When merging that pull/merge request will not start a deploy (for example an older workflow on
    the deploy branch that does not yet list `opscrew/plan.yaml` and a pull request with no
    recovery copy), OpsCrew says so plainly before approval and prints the pull/merge request link
    plus the exact post-merge command/action from `PIPELINE_FACTS[provider].manualDeployHint` —
    including both the CLI command (e.g. `gh workflow run <workflowFile> --ref <branch>` on GitHub)
    and the web UI (**Run workflow** on `<branch>` in `<Platform> Actions`), plus `opscrew
    workflows update` where applicable so future pull requests deploy on merge.

### All Git hosts, branches, environments, and interfaces

- **FR-12106 (all 6 Git hosts, zero hardcoded host checks):** `github-actions`, `gitlab-ci`,
  `forgejo-actions`, `gitea-actions`, `azure-pipelines` and `bitbucket-pipelines` MUST follow the
  exact same wait-vs-deploy rules, approval wording, and final output. Host differences (path
  filtering, change request noun, post-merge manual deploy hint) come only from `CICD_HOSTS`,
  `PIPELINE_FACTS` and `@opscrew/git-platforms`.
- **FR-12107 (non-default branches, promoted environments, several open PRs, and unreadable
  diffs):**
  - Both `chooseDeployBranch` (`publish.ts`) and `inspectOpenPullRequests` match open OpsCrew
    pull/merge requests against the environment's `workflowBranch` (`cicd.branch`, such as
    `deploy/staging`, or `defaultBranch` for promoted environments) and filter remote branch scans
    strictly to `appBranchNames(DEPLOY_SETUP_BRANCH, plan.app.key)` (never matching another app's
    `opscrew/deploy-setup-<key>` branch).
  - An open pull/merge request targeting a *different* branch (another environment) MUST NOT block
    this environment: `chooseDeployBranch` skips it and moves to the next free branch name in
    `appBranchNames`, and `inspectOpenPullRequests` ignores it.
  - When this run needs to publish (`planWillChange || copyWillChange`) and an open OpsCrew
    pull/merge request targeting `workflowBranch` has unfetched commits or is not checked out here,
    `chooseDeployBranch` stops before secrets are read or stored (unchanged from today), naming the
    open pull/merge request and how to check it out or merge it first.
  - When this run does **not** need to publish (`!planWillChange && !copyWillChange`, e.g. existing
    name with no recovery copy) and one or more OpsCrew pull/merge requests targeting
    `workflowBranch` are open:
    - If an open pull/merge request's diff cannot be read locally (unfetched remote commits or
      shallow clone), OpsCrew treats it conservatively as a waiting change (`wait-for-pr`), states
      plainly **why** it waited (could not inspect the files in `<url>` because `<branch>` is not
      fetched here), and tells the user how to unblock: merge `<url>`, run `git fetch origin
      <branch>` so OpsCrew can inspect it, or pass `--redeploy-now` to deploy current `<branch>`
      anyway.
    - If several OpsCrew pull/merge requests are open targeting `workflowBranch` (or a second open
      OpsCrew PR exists alongside the checked-out PR branch), OpsCrew does not deploy the old
      branch under `--redeploy` and lists every open pull/merge request URL in its approval and
      final output.
  - In a promoted environment (without `--redeploy`), when a pull/merge request is opened or
    updated, the final output says to merge it and then run `opscrew promote` for that environment.
- **FR-12108 (approval text, `--plan-only`, `--yes`, hint without `--redeploy`, and MCP):**
  - **Approval text:** Every `github-secrets` approval states accurately whether a deploy starts
    now (and whether it runs without the pull/merge request) or waits for merge (noting that values
    are stored immediately so any earlier deploy of `<branch>` picks them up, whether merging
    auto-deploys or needs a post-merge command, and for `values unset`, warning about early
    removal).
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
    `redeployNow` flag, `redeploy`/`redeployNow` listed under "Inputs that are the user's choice
    ... ask, never guess" in `packages/mcp-server/src/server.ts`, `--redeploy-now` reflected in the
    `requireDialogs` terminal fallback command, and final next-step text + structured data
    (`prUrl`, `runUrl`, `waitingForPr`, and `deployAfterMergeCommand` when applicable).
- **FR-12109 (crash-loop guard timing):** The values-only crash-loop check
  (`requireLabelledRelease`) runs only when OpsCrew is actually starting a values-only deploy now,
  so waiting for a pull/merge request does not fail on a check for a dispatch that will not happen.
- **FR-12110 (guide):** Update `docs/guide/environments.md` ("When the app gets them"),
  `docs/guide/when-deploys-run.md` (amending the 077 rule to include the environment's `plan.yaml`
  for server and site targets), and every other guide page that tells users to run `--redeploy`
  (`game-server-agent.md`, `snapshots.md`, `start-stop.md`) so the documentation matches this
  behaviour.

## Out of scope

- Changing `opscrew values` target support (Portainer, own Swarm, hosting accounts, localhost,
  managed clouds, previews).
- Adding a standalone `opscrew deploy` CLI command.
- Automatically merging pull/merge requests.

## Success criteria

- **SC-12101:** Starting from the CLI command (`opscrew values set` / `values unset`), tests verify
  every case: (a) a new variable name with `--redeploy`, (b) a removed variable name with
  `--redeploy` (including early-removal warning), (c) a changed value of an existing name with
  `--redeploy` (with and without a recovery copy), (d) an already-open OpsCrew pull/merge request
  with non-recovery-copy changes vs recovery copy alone (including `.gitattributes`), (e) multiple
  open OpsCrew pull/merge requests targeting the same branch, and an unfetched open PR (stating why
  it waited and how to unblock), (f) an open pull/merge request targeting a *different*
  environment's branch (ignored; next free branch chosen when publishing), plus another app's
  `opscrew/deploy-setup-<key>` branch ignored, (g) `--redeploy-now` (both `set` and `unset`, plus
  Steam-login refusal), (h) `--plan-only` and `--yes`, (i) no `--redeploy` hint, (j) promoted
  environment, (k) older workflow that won't trigger on merge (exact post-merge command + web UI
  hint printed, both when this run published and when an open waiting PR was inspected without
  publishing), and (l) non-GitHub platforms (GitLab, Forgejo, Gitea, Azure DevOps, Bitbucket) plus
  MCP `opscrew_values_set`.
- **SC-12102:** No case starts a deploy that the approval and output do not explain, and every
  successful run ends by saying plainly when the app gets the values (including "at the merge or
  the next deploy of `<branch>`, whichever comes first" in wait mode).
- **SC-12103:** Rendered GitHub, Forgejo and Gitea workflows for targets `opscrew values` supports
  trigger on a push changing only `planFilePath(plan)` (and pass the `changes` job) for both root
  and sub-folder apps, while still skipping docs, other apps' plans and other environments' plans;
  Portainer, own Swarm, hosting, SFTP, preview, and localhost workflows remain byte-identical.
- **SC-12104:** No secret value ever appears in any approval, output, error, audit entry, plan or
  pull/merge request.
