# Implementation plan: `values set` and `values unset` with `--redeploy` and an open pull request (121)

See [research.md](research.md) for official documentation citations and the codebase audit.

## Workflow trigger audit across all 6 Git hosts

| Git host (`cicd.provider`) | `CICD_HOSTS.filtersPaths` | Current push trigger in rendered pipeline | Merging `opscrew/plan.yaml` alone deploys today? | Merging `opscrew/secrets.sops.json` deploys today? | Change in this feature |
|---|---|---|---|---|---|
| `github-actions` | `true` | `workflowStart` (`on.push.paths`: `[...pushPaths, recoveryCopyPath]`) + `changes` job (`deployRules`) | **No** (`!opscrew/**` drops it for root apps; sub-folder apps omit it; only `linuxGsmWorkflow` includes it) | Yes | Pass `planFilePath(plan)` in `reads` ONLY for targets `opscrew values` supports (non-localhost servers, Cloudflare Workers, GitHub Pages); check actual workflow via `workflowPushPaths` + `pushStartsRun` for older workflows |
| `forgejo-actions` | `true` | Adapts GitHub VPS inline workflow (`renderForgejoOrGiteaWorkflow`) | **No** (same root/sub-folder rule) | Yes | Inherited automatically from server `reads`; align `publishPlatformDeployment` to accept `branch` and populate `changed` |
| `gitea-actions` | `true` | Same as Forgejo | **No** (same root/sub-folder rule) | Yes | Same as Forgejo |
| `gitlab-ci` | `false` | `rules`: `$CI_COMMIT_BRANCH == "<branch>"` (no path filter) | **Yes** | Yes | No template change needed; merge into `base` already deploys once |
| `azure-pipelines` | `false` | `trigger: { branches: { include: [branch] } }` (no path filter) | **Yes** | Yes | No template change needed; merge into `base` already deploys once |
| `bitbucket-pipelines` | `false` | `pipelines.branches[branch]` (no path filter) | **Yes** | Yes | No template change needed; merge into `base` already deploys once |

### Scoping `planFilePath(plan)` and side-effect audit (B3)

- **Why `reads`, not `workflowStart`:** `opscrew values` refuses Portainer, own Docker Swarm,
  hosting accounts (cPanel/Plesk/DirectAdmin/SFTP), previews, `localhost`, mailcow, and managed
  clouds (`values/index.ts:107, 152`). Adding `planFilePath(plan)` to `reads` ONLY in:
  1. `packages/iac-templates/src/workflow/index.ts` (`deployWorkflow`, guarded by
     `plan.target.provider !== "localhost"`; `linuxGsmWorkflow` already includes `planFilePath(plan)`),
  2. `packages/iac-templates/src/workflow/cloudflare-workers.ts` (`reads`), and
  3. `packages/iac-templates/src/workflow/github-pages.ts` (`[...siteReads(plan), planFilePath(plan)]`)
  automatically covers GitHub Actions, Forgejo Actions, Gitea Actions, and `changes.ts`
  `deployRules(plan, reads)` (which consumes the same `reads` array) while keeping
  `recoveryCopyPath(plan)` last in `workflowStart` AND keeping Portainer, own Swarm, hosting, SFTP,
  preview, and localhost workflows **byte-identical**.
- **Root vs sub-folder apps (L7):** Passing `planFilePath(plan)` in `reads` places it in `always`
  inside `pushPaths` (`paths.ts:62`), which re-includes it after `!opscrew/**` and `cicd.skipPaths`
  for root apps and adds it to the include list for sub-folder apps. Other apps' plans, other
  environments' plans, `opscrew/infra/**`, and reports remain excluded.
- **Other commands that can open `plan.yaml`-only PRs:** Audited in [research.md](research.md) R3.4:
  - `onlyPlanRecords` (`publish.ts:1244, 1487`) already suppresses PRs when only plan metadata
    records (`deployment.firstDeployAt`, etc.) differ.
  - `values set` / `unset` without `--redeploy` (no recovery copy): deploying on merge is desired.
  - `provision` / `dns` / `addon`: usually also change runtime/infra/workflow; a rare `plan.yaml`-only
    merge doing one idempotent deploy is harmless.
  - `env set` / `design`: local-only; opens no PR.
  - `retarget` mid-move (`proposeRenderedDeployFiles`): commits only `workflow` and `runtime`
    files, not `plan.yaml` alone; final retarget PR deploys the finished state, and active moves
    are guarded by the workflow's move-hold marker.
  - `workflows update`: commits workflow + `plan.yaml` (already triggers deploy, documents `[skip ci]`).
- **077 rationale & `changes` job wording:** Amend `docs/guide/when-deploys-run.md` to list the
  environment's `plan.yaml` beside the recovery copy for server and site targets, and reword the
  `changes` job's `deploy-input` log/summary line in `packages/iac-templates/src/workflow/changes.ts`
  so it says the changed file triggers a deploy (not solely "the deploy reads it").

## Decisions

- **D1, flag name `--redeploy-now` and Steam-login parity (L2):**
  - Add `--redeploy-now` on both `opscrew values set` and `opscrew values unset`, and
    `redeployNow?: boolean` on MCP `opscrew_values_set`.
  - Implies redeploying on its own (combining `--redeploy --redeploy-now` is also accepted).
  - Checked in `checkValueChange` alongside `redeploy` (promoted-environment refusal) **and**
    added to `SteamLoginChange` / `checkSteamLoginChange` (`packages/agents/src/game-steam/login.ts`)
    and passed from `packages/cli/src/commands/values.ts:236-241` so Steam-login changes refuse
    `--redeploy-now` by name too.
- **D2, one shared recovery-copy predicate, base-aware `chooseDeployBranch`, and pre-flight
  `inspectOpenPullRequests` (B1, B2, L5):**
  - **Single recovery-copy predicate (`publish.ts`):** Extract and export
    `isRecoveryCopyPath(path: string, copy: string): boolean` returning
    `path === copy || path === SOPS_CONFIG_PATH || path === ".gitattributes"`, reused by BOTH
    `changeGroups` in `publish.ts` and `inspectOpenPullRequests` in `values/redeploy.ts`. No
    second list anywhere.
  - **Base-aware `chooseDeployBranch` (`publish.ts`):** When `findOpenPullRequest` returns an open
    PR whose `base` is defined and differs from `workflowBranch(plan, github.defaultBranch)` (for
    example a `staging` PR targeting `deploy/staging` while updating `prod` on `main`), log that
    the branch has an open PR into `open.base` and `continue` to the next free name in
    `appBranchNames(DEPLOY_SETUP_BRANCH, key)`.
  - **Remote prefix scan filtered strictly to `appBranchNames`:** Add
    `remoteBranchesWithPrefix(prefix, remote?)` on `GitClient` (`git ls-remote --heads <target>
    refs/heads/<prefix>*`, single round trip; falls back cleanly to `remoteBranchSha` when omitted
    on test fakes). `inspectOpenPullRequests` filters results strictly to
    `new Set(appBranchNames(DEPLOY_SETUP_BRANCH, plan.app.key))`, so another app's
    `opscrew/deploy-setup-<key>` branch is never matched.
  - **Consistent handling of unfetched commits and several open PRs:**
    - When `planWillChange || copyWillChange`, `chooseDeployBranch` runs first (before stdin prompt)
      and already stops with `PHASE_PRECONDITION` if the open PR targeting `base` has unfetched
      commits or is not checked out here. If checked out on one open PR targeting `base` while a
      second OpsCrew PR also targets `base`, `inspectOpenPullRequests` reports both so
      `decideRedeploy` waits and lists every open URL.
    - When `!planWillChange && !copyWillChange` (`chooseDeployBranch` skipped),
      `inspectOpenPullRequests` inspects every open OpsCrew PR targeting `base`. For each, it diffs
      `base` against the remote branch SHA (when present in local git) or `HEAD` (when checked out
      on it). If every changed path satisfies `isRecoveryCopyPath`, that PR does not count as
      waiting. If the diff cannot be read locally (unfetched remote commits / shallow clone), it
      counts conservatively as waiting with `unreadableReason: "unfetched"`, and the approval and
      final output state why OpsCrew waited and how to unblock (`git fetch origin <branch>`, merge
      `<url>`, or `--redeploy-now`).
- **D3, pure `decideRedeploy` + post-publish `valuesNextStepNote` (B4, L6, L9):**
  - Pre-prompt check order follows `FR-12100` unconditionally (does not rely on PR #719 being
    merged first, and cleanly builds on PR #719 once merged).
  - `decideRedeploy` computes `{ mode: "no-redeploy" | "wait-for-pr" | "deploy-now", forced,
    willMergeDeploy, waitingPrs, reasons }`.
  - **Merge-result workflow check (L6):** When `filtersPaths === true`, read `workflowPushPaths`
    from the working tree (which reflects the PR's workflow copy when on the PR branch); if an
    inspected PR's changed paths include `plan.cicd.workflowPath` itself, `willMergeDeploy` is
    `true` because OpsCrew deploy workflows always list themselves in `on.push.paths`.
  - **Wait-mode honesty (B4):**
    - Both approval text and final output say plainly that values are stored now, so the app gets
      them **at the merge or the next deploy of `<branch>`, whichever comes first**.
    - For `values unset`, approval text warns in **both** wait mode (and without `--redeploy`) AND
      `--redeploy-now` that removing `<names>` from the stored secrets now means any deploy of
      `<branch>` before the pull/merge request merges will run without `<names>`, which can break
      the running app if `<branch>` still reads them.
    - When this run publishes nothing (`!needsPublish`) while a waiting PR is open,
      `valuesNextStepNote` evaluates `willMergeDeploy` against the inspected waiting PR's `changed`
      paths rather than `published.changed` (which is absent).
  - When `mode === "wait-for-pr"`: skip `requireLabelledRelease` and skip workflow/pipeline
    dispatch completely.
  - When `mode === "deploy-now"`: dispatch immediately; when `forced === true` (`--redeploy-now`),
    approval explicitly states it deploys current `<branch>` without the pull/merge request. When a
    recovery-copy-only PR (or `--redeploy-now` PR) is also opened/updated, note `[skip ci]` in the
    merge commit message avoids a second deploy (portable across all 6 Git hosts; [research.md](research.md)
    R2).
- **D4, align `publishPlatformDeployment` with `publishDeploySetup`:**
  - Accept optional `branch?: DeployBranch` (from `chooseDeployBranch` via `platformRepository`)
    and populate `result.changed` after pushing, so Forgejo and Gitea get identical numbered branch
    selection, base-branch filtering, and `pushStartsRun` checks as GitHub.
- **D5, host-specific post-merge manual deploy hint in `PIPELINE_FACTS` (ADR 0039, L8):**
  - Add `manualDeployHint(plan, branch)` to `GitHostFacts`
    (`packages/iac-templates/src/workflow/git-host-facts.ts`):
    - `github-actions`: `` `gh workflow run ${posix.basename(plan.cicd.workflowPath)} --ref ${branch}` ``
      **or** **Run workflow** on `<branch>` in GitHub Actions (web UI).
    - `forgejo-actions` / `gitea-actions`: run `<workflowFile>` by hand on `<branch>` in
      `<Platform> Actions` (**Run workflow**).
    - `gitlab-ci` / `azure-pipelines` / `bitbucket-pipelines`: plain-English manual pipeline hint
      for completeness.
  - Zero `if (provider === ...)` branches in `packages/agents`, `packages/cli`, or
    `packages/mcp-server`.
- **D6, MCP parity (`L4`):**
  - Add `redeploy` and `redeployNow` to the "Inputs that are the user's choice ... ask, never
    guess" instruction line in `packages/mcp-server/src/server.ts`.
  - Update `requireDialogs` in `packages/mcp-server/src/tools/values.ts` to emit `--redeploy-now`
    when `redeployNow === true` (and `--redeploy` when only `redeploy === true`).

## Shared files

- `packages/connectors/github/src/git.ts`: additive `remoteBranchesWithPrefix` method on `GitClient`.
- `packages/iac-templates/src/markers/index.ts`: bump `TEMPLATE_REVISIONS` ONLY for the 4 affected
  templates (`gha-deploy`, `forgejo-gitea-deploy`, `gha-cloudflare-workers`, `gha-pages`).
- **No changes** to `packages/contracts`, `packages/plan-schema`, `packages/providers/registry`,
  root config, or `pnpm-lock.yaml`.

## Constitution check

- **I (Safety Gate):** Every mutation stays behind explicit approvals (`github-secrets`, `git-push`,
  `pull-request`); no standing approval is added or widened. `--redeploy-now` is opt-in and its
  approval states it deploys unmerged `<branch>`. `--yes` never silently deploys the old branch
  behind an open PR.
- **IV (Secrets Never Leak):** Secret values are registered with the redactor immediately on read
  and never appear in approval details, PR bodies, errors, stdout/stderr, or audit logs. Pre-prompt
  checks run before stdin secret entry (`FR-12100`).
- **VI (Contracts-First):** No contract changes needed; all cross-package imports stay on package
  roots.
- **VII (Test-First):** Every task writes failing tests first covering unit and CLI/MCP end-to-end
  command flows with fakes (no network).
- **IX (Plain Language and Honest UX):** Wait-mode approvals and outputs state honestly that values
  are stored immediately (taking effect at merge or the next deploy of `<branch>`, whichever comes
  first), warn on early `unset` removal in wait mode and `--redeploy-now`, explain unreadable PR
  diffs with concrete unblock steps, and end every run by stating when the app gets the values.
