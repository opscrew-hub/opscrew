# Implementation Plan: 077 Deploy only what changed

**Feature**: `specs/077-deploy-only-what-changed/`
**Date**: 2026-12-09
**Related**: [research.md](research.md) R1-R4; ADR 0026 (previews) for the `pull_request.paths`
filter; feature 061 for the marker and template revisions.

## Technical Context

- **Packages:**
  - `@opscrew/plan-schema`: the field (shared file, issue first).
  - `@opscrew/iac-templates`: the push filter, the `.dockerignore` matcher, the `changes` job
    with its reader of the running commit, and the dispatch input.
  - `@opscrew/agents`: design keeps the field; provision passes the ignore file to the renderer;
    `values set --redeploy`.
- **Guide pages:** `docs/guide/when-deploys-run.md` and `docs/guide/environments.md`.
- **Dependencies:** none new. The matcher is a small TypeScript module. The workflow evaluates
  its output with `awk`, `sed`, `git` and `sha256sum`, which every runner OpsCrew supports already
  has. The label's provenance is read with `docker buildx imagetools inspect`, which the `label`
  job already runs.

## Lead decisions (2026-12-09, binding)

1. **Wave 1 goes first** and is its own pull request (it changes `packages/plan-schema`).
   `cicd.skipPaths?: string[]` holds GitHub `on.push.paths` patterns from the repository root.
   The list has at most 100 entries. Each entry is non-empty, with no leading `!` or `/` and no
   `..` segment. Each entry renders as `!<pattern>` in `pushPaths`, before the re-includes. Every
   caller of `pushPaths` gets the entries. An empty or missing list renders today's bytes, with
   no revision bump. Design keeps the field. The guide documents it. The JSON schema is
   regenerated.
2. **Wave 2, server targets:**
   - **The record:** `APP_COMMIT=<sha>` beside `APP_IMAGE` in `.env` (R4 option 1). Superseded
     by the decision on Q1 below: the label's provenance first, with this as the fallback.
   - **The rule:** compare the running commit with the head over the files the image reads.
     Unknown means deploy.
   - **Image inputs:** for Dockerfile builds, everything but what `.dockerignore` leaves out. The
     Dockerfile and the ignore file always count. The TypeScript matcher's result is rendered as
     a list the workflow checks.
   - **Builders:** Railpack uses `.dockerignore`, but a `railpack.json` with `exclude` means no
     automatic skip. Buildpacks get no automatic skip.
   - **Other targets** always deploy fully.
3. **Wave 3:** `values set --redeploy` reuses `APP_IMAGE`'s digest when no image input changed.
   Server targets only.
4. **Wave 4:** review, `/simplify`, the gate, and a cheap live check on the founder's existing
   server.
5. **Safety:** nothing applies infrastructure. A skip never skips a security step for code that
   deploys. The workflow's permissions don't grow.
6. **Size:** no interview question, no new command, and no wildcard parsing beyond what's needed.

### The lead's decisions on the draft's questions (2026-12-09)

- **Q1, the record:** (b) first. The `changes` job reads the running commit from the
  `opscrew-<env>` label's provenance, with `packages: read` and no `environment:`. That avoids a
  second review on a protected environment and covers Portainer. `vcs:revision` is unverified, so
  T7715 runs first: it confirms the field from Docker's and GitHub's official docs, or from a
  real `docker buildx imagetools inspect` output format, and builds the reader against a recorded
  fixture.
  - **(b) confirmed:** T7706 (`APP_COMMIT` in `.env`) is dropped.
  - **(b) not confirmed:** fall back to (a), `APP_COMMIT` in `.env` read by a job with
    `environment:`. The guide then says that an environment with required reviewers asks for
    review twice per run. T7715's Accept records which one holds.
- **Q2, push runs that change only the deploy's own files:** deploy fully.
- **Q3, `skipPaths` on GitLab, Azure or Bitbucket:** refused, with a plain message that names the
  platform and says the list works only on GitHub Actions and Forgejo or Gitea Actions.
- **Q4, a new environment:** `opscrew env add` copies prod's `skipPaths` into the new
  environment's plan (T7703, with a test).
- **Q5, base images refresh less often:** accepted. The guide's skip-list section says that a
  docs-only push no longer rebuilds, so a floating base tag is refreshed only by the next code
  push or a run of the deploy workflow by hand.

## Constitution Check

- **I (safety gate):** no infrastructure, DNS or host change. A changed workflow reaches the user
  through `opscrew provision`'s pull request, as every regenerated workflow does. The `changes`
  job only reads: the registry's label (b), or `.env` on the server under the fallback (a).
- **II (user owns everything):** the skip list, the rendered rules and the fingerprint are plain
  text in `opscrew/plan.yaml` and the workflow. The record is the label already in the user's
  registry, or (fallback) one line in the app's `.env`.
- **III (dual engine):** no HCL.
- **IV (secrets):** the running commit is a public commit id; the label read uses the job's own
  `GITHUB_TOKEN` with `packages: read`, as the `label` job logs in today. The ignore file's text never goes into
  the workflow: only the translated patterns and the file's SHA-256 do. No value is printed.
- **V (deterministic):** the matcher, the translation and the decision are plain code, tested
  against Docker's documented cases.
- **VI (contracts first):** one additive plan-schema field (T7701), reviewed alone in wave 1's
  pull request. `RenderContext` is `@opscrew/iac-templates`' own type, not a contract.

## What the code does today (checked, research corrections included)

- **Callers of `pushPaths`** (`workflow/paths.ts:54`):
  - servers: `workflow/index.ts:2474`;
  - Portainer: `workflow/portainer.ts:392`;
  - Cloudflare Workers: `workflow/cloudflare-workers.ts:653`;
  - GitHub Pages: `workflow/github-pages.ts:117`;
  - hosting accounts, panel and SFTP, with no reads: `hosting/workflow.ts:307` (research missed
    this one);
  - the preview's `pull_request.paths`: `workflow/preview.ts:496`. The preview uses
    `pushPaths`, so it gets the list with no extra code.
  - **Forgejo and Gitea Actions** adapt the server workflow (`workflow/forgejo-gitea.ts:46`), so
    they get the list too.
  - **GitLab CI, Azure Pipelines and Bitbucket Pipelines** have no push path filter (Azure's
    trigger has branches only, `azure-pipelines.ts:379`).
- **Design** rebuilds `cicd` in `keepPlanSettings` (`agents/src/design/run.ts:2575`). It takes
  `...fresh.cicd` plus the platform, `workflowPath`, `branch`, `imageRetention` and `deployTags`,
  so today a later design drops any other field. T7703 adds `skipPaths` there. A new environment
  (`environmentNames`, `run.ts:1986`, called with `prodPlan` at `:1511`) starts from a fresh plan
  and takes only prod's git platform (`gitPlatformOf`); T7703 also takes prod's `skipPaths` there
  (Q4).
- **JSON schema:** `pnpm --filter @opscrew/plan-schema gen:schemas` writes
  `packages/plan-schema/schemas/plan.schema.json`. `pnpm gen:providers` runs it too
  (`scripts/gen-providers.ts:39`), and `src/json-schema.test.ts` fails when the file is stale.
- **Markers:** `classifyCopy` (`markers/index.ts:154`) compares a copy's stored digest with that
  copy's own content. An unedited copy written by an older OpsCrew therefore stays `recognized`
  whatever OpsCrew renders now. The revision bump is required by `markers/revisions.test.ts`: an
  output whose digest changes while its template revision stays the same fails that test. Wave 1
  changes no fixture's output, so it needs no bump. Waves 2 and 3 change every server workflow
  and deploy-steps output, so they bump `gha-deploy` and `deploy-steps` and record
  `revisions.txt` again.
- **The `.env` writers** (needed only under the fallback (a)):
  - `WRITE_ENV_WITH_IDS` (`workflow/agent.ts:59`);
  - `writeEnvKeepingExisting`, `WRITE_ENV` and `writeEnvFor` (`workflow/switch.ts:209-245`);
  - the rollback, which reads `.env.previous` (`switch.ts:3037-3040`);
  - `SAVE_PREVIOUS` and `SAVE_PREVIOUS_AGENT` (`workflow/index.ts:886-892`), which copy `.env`
    whole.
- **Reaching the server:** the deploy job's `Reach` has two variants, over SSH
  (`index.ts:1398-1415`) and on the runner's own machine for a server or localhost runner
  (`index.ts:2100-2110`). Each comes with its `connect` steps (SSH and the tunnel) and
  `readRunning`.
- **The deploy-a-digest path:** a dispatch with `inputs.digest` skips `build` and runs `verify`
  (`DEPLOYS_DIGEST`, `shared.ts:494`; `imageDispatch`, `shared.ts:~600`). Its at most 5 inputs
  leave room for one more.
- **Labels:** after a healthy deploy, the `label` job tags the running image `opscrew-<env>`
  (`workflow/jobs.ts:296-330`), in every workflow that runs `afterDeployJobs` (servers and
  Portainer, `portainer.ts:403`); a rollback's deploy moves it too. The build's provenance names
  the commit (`build.ts:475`). This is the record (b) reads, with no server access (Q1).
- **Values:**
  - `values set --redeploy` on GitHub dispatches with `{}` (`agents/src/values/index.ts:470`).
  - The block at `:570-:632` is the other git platforms' copy (`triggerPipeline`), not a second
    GitHub flow as R4 says. It stays a full deploy.
  - Values live in GitHub secrets and variables. A dispatch with no repository change therefore
    must not skip: wave 2 compares only on `push`.
  - Build values (`isBuildValue`, exported from `@opscrew/iac-templates`) change the image.

## Targets

| Target | Skip list (wave 1) | Running commit (wave 2) | Values-only (wave 3) |
| --- | --- | --- | --- |
| Cloud server, own server, home, created own server | yes | yes | yes |
| Localhost | yes | yes (the runner's own machine) | yes |
| Several servers (`servers`) | yes | yes (the label; with (a), the app's server) | yes |
| Portainer | yes | yes with (b), the label; with (a), no record: always deploys fully | no |
| Hosting account (panel, SFTP) | yes | no record: always deploys fully | no |
| Cloudflare Workers | yes | no record: always deploys fully | no |
| GitHub Pages | yes | no record: always deploys fully | no |
| Preview environment | yes (`pull_request.paths`) | not needed (each PR builds) | no |
| Promoted environment | no push trigger | dispatch only: unchanged | `--redeploy` already refused |
| Forgejo, Gitea Actions | yes (same renderer) | yes if T7715 confirms their registry keeps the provenance; with (a), yes | no (other platforms' values path) |
| GitLab, Azure, Bitbucket | refused (Q3) | no: always deploys fully | no |

No later wave of this feature covers the hosting, Workers and Pages rows. Each would need its own record, as
R4 lists: a stack variable, a file on the hosting account, a Workers variable, or a Pages
deployment's commit. They go to the roadmap if the founder wants them.

## Key Design Decisions

### 1. The skip list (wave 1)

- **Schema:** `SkipPathSchema = z.string().min(1)` with refinements whose messages name the fix:
  - a leading `!`: "leave out the `!`: OpsCrew adds it";
  - a leading `/`: "write it from the repository root without the leading `/`";
  - a `..` segment: "a path inside the repository can't contain `..`";
  - more than 100 entries: "list at most 100 paths; a folder pattern such as `docs/**` covers
    everything in it".
  - The entries are not run through `cleanRepoPath`, because `posix.normalize` would rewrite
    patterns such as `a/**/../b`. They are rendered exactly as written.
- **`checkCicd`:** a non-empty list with `gitlab-ci`, `azure-pipelines` or
  `bitbucket-pipelines` is refused, naming the platform: for example "can't be used with
  cicd.provider "gitlab-ci": GitLab CI pipelines don't filter pushes by path, so OpsCrew can't
  skip these paths there. cicd.skipPaths works only on GitHub Actions and Forgejo or Gitea
  Actions; remove it" (Q3).
- **`pushPaths`:** `skip = (plan.cicd.skipPaths ?? []).map((p) => \`!${p}\`)`. For a folder app,
  `[inFolder(own), ...skip, ...always]`. For a root app, the list goes after the `apart` entries
  and before `...always`. The `Set` keeps the first copy of a duplicate. A skip entry is always
  a negation and `always` holds only positive entries, so the order rule holds.
- **Design:** `keepPlanSettings` adds `skipPaths: previous.cicd.skipPaths` when it is defined.
  `environmentNames` takes `prodPlan.cicd.skipPaths` beside `gitPlatformOf(prodPlan)`, so
  `opscrew env add` starts the new environment with prod's list; later designs keep that
  environment's own list (Q4).

### 2. The record (wave 2)

**(b) first: the label's provenance (T7715 confirms it).**
- **Reading it:** `docker buildx imagetools inspect "<image>:opscrew-<env>" --format …` with the
  field T7715 confirms (expected: the provenance's `vcs:revision` build attribute). The value must
  be 40 hex digits. The job also outputs the label's digest, for wave 3.
- **Unknown:** no label (a first deploy, or an environment last deployed by an older OpsCrew), a
  label without provenance, no or a malformed revision, or a registry error: `decision=deploy`.
- **Why it is right:** the label moves only after a healthy deploy, so a failed or cancelled run
  leaves the old one, and a rollback's deploy moves it to the image it rolled back to. A
  crash-loop rollback (feature 058) does not move it; the next push then compares with the
  release the label names, so code changed since then still deploys.
- **No change on the server, and no `environment:`:** the job holds `contents: read` and
  `packages: read`, and logs in to the registry as the `label` job does.

**(a) fallback, only if T7715 can't confirm (b): `APP_COMMIT` in `.env` (T7706).**
- **Writing it:** every `.env` writer above also writes `APP_COMMIT` when the step's
  `APP_COMMIT` variable is 40 hex digits, and drops the key otherwise. `writeEnvKeepingExisting`
  drops `APP_COMMIT=` with `APP_IMAGE=`.
- **The value:** `${{ github.sha }}` when the run built its image; empty for a dispatch with a
  digest (a rollback or a move), so the next push deploys fully; the running `APP_COMMIT` for a
  values-only rollout.
- **Rollback in the start script:** the rollback (`switch.ts:3040`) restores `APP_COMMIT` from
  `.env.previous` together with `APP_IMAGE`, or drops it when `.env.previous` has none.
- **Reading it:** `readCommit(dir)` beside `readRunning`, through the deploy job's `Reach`; the
  job then needs `environment:` and the `connect` steps, and an environment with required
  reviewers asks for review twice per run (the guide says so).

### 3. Image inputs and the matcher (wave 2)

- **`workflow/ignore.ts` (new):**
  - `dockerIgnoreRules(text, context)` returns the ordered rules
    `{ re: string; exclude: boolean }[]`, rooted at the repository. It returns `undefined` when
    any line can't be translated exactly.
  - It follows Docker's rules (R2): a `#` in column 1 starts a comment, blank lines are skipped,
    surrounding whitespace is trimmed, a leading `!` makes an exception, and leading and trailing
    slashes are dropped. Each pattern is cleaned like `filepath.Clean`.
  - Translation: `*` becomes `[^/]*`, `?` becomes `[^/]`, a `**` segment becomes `(.*/)?` or `.*`,
    and a simple `[...]` class (`^` negation) stays a class. A pattern also matches every path
    under a match, as `MatchesOrParentMatches` does, so it ends `(/.*)?$`.
  - `\` escapes, ranges whose ends are unclear and an unterminated `[` all return `undefined`.
  - The tests cover Docker's documented examples (`*/temp*`, `*/*/temp*`, `temp?`, `**/*.go`,
    `!README.md` after `*.md`) and each `undefined` case.
- **`imageRules(plan, ignore)`:**
  - The context prefix is `cleanRepoPath(app.buildContext)`.
  - The rules are: include `<context>/` (everything), then the ignore file's rules, then include
    the Dockerfile and the ignore file again.
  - Railpack with a `railpack.json` in the context, buildpacks, or `undefined` from the matcher
    leave only the context include.
- **The deploy's own reads:** the push filter's positive re-includes and the recovery copy
  (`pushPaths`'s `always` plus `recoveryCopyPath`) are rendered as include rules too, with
  GitHub's `*` and `**` translated the same way. A changed file that matches them always deploys.
  No other GitHub syntax needs translating: these entries are OpsCrew's own, with no `?` or `[`.
  User skip entries are not evaluated in the check, because the filter has already used them.
- **The ignore file is read once, at render time.** `RenderContext.buildIgnore?: { path: string;
  sha256: string; text: string } | { path: string; absent: true }` holds it, and likewise
  `railpackConfig?: { sha256 } | { absent: true }`. Provision fills them from the repository
  through the injected fs (`agents/src/provision/render.ts`, beside `otherAppDirs`), as do the
  other callers that render the server workflow (retarget's sessions, `rollback/local.ts`,
  `localhost/stack.ts`). This keeps drift and retarget renders identical. Only the rules and the
  SHA-256 reach the workflow.
- **Wave 2 also adds the ignore file to `buildReads`** for Dockerfile and Railpack builds, so a
  user skip entry such as `!.*` can't hide a change to it from the push filter.

### 4. The `changes` job (wave 2)

- **When it runs:** first after `branch`, only on `push` events of an environment that follows
  its branch. Otherwise its output is empty.
- **Setup, (b):** the build job's runner, `permissions: contents: read` and `packages: read`, no
  `environment:`. **Under (a):** the deploy job's runner, `environment:`, `connect` steps and
  `Reach`, and `contents: read`.
- **Steps:**
  1. `actions/checkout` with the default depth 1.
  2. Read the running commit (design 2). When it isn't 40 hex digits, `decision=deploy`
     (`reason=no-record`).
  3. `git fetch --no-tags --depth=1 origin "$running"`. When that fails, `decision=deploy`
     (`reason=missing-commit`).
  4. `git diff --name-only "$running" HEAD` into a file.
  5. Check the ignore file's and `railpack.json`'s SHA-256 at HEAD against the rendered ones.
     When they differ, `decision=deploy` (`reason=ignore-changed`).
  6. `awk` reads the rendered rules in order, and for each changed file the last rule that
     matches decides. When any file is included, `decision=deploy`. When none is, or the diff is
     empty, `decision=skip`.
  7. On `skip`, write the summary (FR-7712) and a `::notice::`.
- **Outputs:** `decision` (`skip` or `deploy`) and, for wave 3, `image` (`same` when no file
  matched the image rules, else `changed`) and the running digest.
- **Fail open:** `build` gets `needs: [branch, changes]` and
  `if: … && needs.changes.outputs.decision != 'skip'`, together with the condition's existing
  `!cancelled()`. A failed or skipped `changes` job leaves the output empty, so the build runs.
  The jobs after `deploy` (label, deploy tags, outside check, retention, release records) already
  depend on the deploy's success. T7708's job-graph test checks that each of them is skipped
  after a `skip`.

### 5. The dispatch input (wave 3)

- `imageDispatch(promotion, canary, valuesOnly)` adds `values_only` (boolean, default false,
  "`opscrew values set --redeploy` sets it") for a server workflow that follows a branch. Portainer
  and promoted workflows don't get it.
- **The `changes` job also runs on `workflow_dispatch`** with `inputs.values_only` and no
  `inputs.digest`. There it only computes `image`.
- **With `image == same`:** the job outputs `digest` (the label's digest with (b), or the running
  `APP_IMAGE` with (a), checked against `DIGEST_REF_PATTERN`) and `commit` (the running commit).
  - `DEPLOYS_DIGEST` and the image expression take `needs.changes.outputs.digest` where they take
    `inputs.digest` today, so `build` is skipped and `verify` checks that digest as it checks a
    rollback's.
  - The deploy job runs in `deploy` mode, not `rollback` mode (with (a), with `APP_COMMIT` from
    the output). The `label` job then re-tags the same digest, which leaves the record as it was.
- **With `image == changed`, or anything unknown:** no `digest` output, so a full build and
  deploy.

### 6. `values set --redeploy` (wave 3)

- **Dispatch:** at `values/index.ts:470`, dispatch with `{ values_only: "true" }` unless a set or
  unset name is a build value (`isBuildValue`). A build value gets `{}`, a full build.
- **An older workflow:** when GitHub refuses the dispatch because the workflow has no
  `values_only` input (422, "Unexpected inputs"), dispatch again with `{}`. The reporter says
  that the workflow is older than this OpsCrew and that `opscrew provision` updates it.
- **The texts:**
  - The approval text says "rolls out the new values with the image the server runs, or builds
    a new one if the code changed since".
  - The "next deploy" hint (`:464`) now reads "at its next deploy: a push that changes the app,
    or `opscrew values set … --redeploy`", because a docs-only push no longer deploys.
  - The other platforms' copy (`:632`) gets the same hint text and keeps its full pipeline.

### 7. `opscrew workflows update` (the lead, 2026-12-10)

A user who changes `cicd.skipPaths` or `app.sharedPaths` today runs `opscrew provision`, which
plans and may apply infrastructure. A production owner may not want that just to rewrite a path
filter, so a second subcommand beside `workflows check` writes the pipeline files alone.

- **Command:** `npx opscrew workflows update [--env <name>] [--yes]`, prod by default.
- **What it writes:** the files provision's `repo-write` step writes for that environment (the
  deploy workflow or pipeline file and the marked scripts it runs), rendered by the same code
  provision calls, so both give identical files (a test). Nothing else: no plan or apply, no
  provider, registrar or Cloudflare call, no SSH, no GitHub secret, variable or environment.
- **Approval:** the same `repo-write` approval, file states and pull request as provision (the
  markers' `edited`, `unknown` and `newer` rules unchanged).
- **Refusals:** an environment never provisioned; a plan that changed since the last provision in
  anything but `cicd.skipPaths` and `app.sharedPaths` (compared with what the last provision
  recorded); a managed cloud target (its workflow has no path filter). Each names `npx opscrew
  provision`.
- **The record** (the lead, 2026-12-10, after T7716's agent found provision records nothing that
  can be compared): on a successful run that isn't plan-only, provision writes
  `deployment.provisionedPlanSha256` into the environment's plan, the SHA-256 of the plan with
  its records removed (`publish.ts`'s `withoutRecords`) and without `cicd.skipPaths` and
  `app.sharedPaths`. It's committed with the plan, so it travels with the repository. The update
  hashes the current plan the same way. A plan provisioned before this has no record and refuses
  until its next `opscrew provision`. A new optional field in `plan-schema`, approved here by the
  lead; comparing with git history was rejected (an unmerged provision pull request or a hand
  edit gives the wrong baseline).
- **Offline render:** server workflows never read Cloudflare ids, so the update builds its render
  context without `setupCloudflare` or GitHub calls: the zone from the plan, the server agent from
  the committed files. One helper in `provision/render.ts`, which provision's own context is
  built on, so the two can't drift.
- **Targets in 0.2.15:** servers, with GitHub or Forgejo/Gitea workflows. Portainer, hosting
  accounts, Workers and Pages build their contexts inline in their own flows; each would need its
  own helper pulled out, so they refuse with "run `npx opscrew provision`" until a later task.
- **After the merge:** the workflow file is in the push filter, so merging its pull request
  starts one deploy of the same code. The pull request body says so, and that a `[skip ci]` in
  the merge commit's message skips it.

## Delivery Waves

- **Wave 1, the skip list (its own pull request, merged first):** T7701 (shared: plan-schema),
  T7702, T7703, T7704.
- **Wave 2, the running commit (one pull request):** T7715 (the provenance read) and T7705 run in
  parallel; T7706 only if T7715 falls back to (a); then T7707, then T7708, with T7709 beside them.
- **Wave 3, the values-only rollout (stacked on wave 2, its own pull request, or with wave 2 if
  the lead prefers):** T7710, then T7711, with T7712 beside them.
- **Wave 3b, `workflows update` (stacked on wave 1, its own pull request, first after 078):**
  T7716.
- **Wave 4:** T7713 (the lead: review, `/simplify`, gate) and T7714 (the live check).

## Questions

The draft's Q1-Q5 are decided (see "The lead's decisions on the draft's questions"). None is
open; T7715 settles whether the record is (b) or (a).

## Wave 3: the lead's decisions on the implementation (2026-12-10)

- **Conditions:**
  - `DEPLOYS_DIGEST` is unchanged, because it also lets a run deploy while the environment is paused, and a values-only rollout waits like a push.
  - The build and verify conditions use new `GIVES_DIGEST` and `DIGEST_TO_VERIFY` (`workflow/shared.ts`).
  - `verify` needs `changes`, has a `!cancelled()` check, and checks `inputs.digest || needs.changes.outputs.digest`.
- **Where the input exists:** only a GitHub Actions server workflow that follows its branch, localhost included, has `values_only`.
  - Portainer and Forgejo/Gitea share a server's build and verify conditions, with an empty values-only part.
  - Their unused `changes.outputs.digest` is removed, which bumps their revisions.
- **Outputs and reasons:**
  - No `commit` output: under (b), verify works the commit out from the build run, and the label job re-tags the same digest.
  - A values-only `changes` job outputs no `decision`, so it never skips.
  - A digest that doesn't match `DIGEST_REF_PATTERN` deploys in full, with reason `no-digest`.
- **`values set --redeploy`:**
  - Only servers ask for `values_only`; sites (Workers, Pages) dispatch `{}`.
  - The fallback matches the connector's "Unexpected inputs" message, re-throws any other refusal, and names `opscrew provision` (as T7711's Accept says): `workflows update` refuses a plan an older OpsCrew wrote, and a workflow without `values_only` is exactly that (re-review L1).
- **The rollback acts only on this run's switch (re-review B1–B3):** the upload step clears `.start.switched` on every server before any start, and `BEFORE_SWITCH_BACK` checks the marker first, so a copy server whose own start never ran keeps its image. After `restore_values`, the rollback writes `mask.re` again, so the old values stay masked.
- **Rollback (before the review):** a failed values-only rollout restores the previous values, `.env.previous` and `app.env`'s previous copy, as SC-7706 requires. A full redeploy restores `app.env` too.
