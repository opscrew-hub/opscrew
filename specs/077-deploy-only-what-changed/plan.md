# Implementation Plan: 077 Deploy only what changed

**Feature**: `specs/077-deploy-only-what-changed/`
**Date**: 2026-12-09
**Related**: [research.md](research.md) R1-R4; ADR 0026 (previews) for the `pull_request.paths`
filter; feature 061 for the marker and template revisions.

## Technical Context

- **Packages:**
  - `@opscrew/plan-schema`: the field (shared file, issue first).
  - `@opscrew/iac-templates`: the push filter, the `.dockerignore` matcher, the `changes` job,
    the `.env` record and the dispatch input.
  - `@opscrew/agents`: design keeps the field; provision passes the ignore file to the renderer;
    `values set --redeploy`.
- **Guide pages:** `docs/guide/when-deploys-run.md` and `docs/guide/environments.md`.
- **Dependencies:** none new. The matcher is a small TypeScript module. The workflow evaluates
  its output with `awk`, `sed`, `git` and `sha256sum`, which every runner OpsCrew supports already
  has.

## Lead decisions (2026-12-09, binding)

1. **Wave 1 goes first** and is its own pull request (it changes `packages/plan-schema`).
   `cicd.skipPaths?: string[]` holds GitHub `on.push.paths` patterns from the repository root.
   The list has at most 100 entries. Each entry is non-empty, with no leading `!` or `/` and no
   `..` segment. Each entry renders as `!<pattern>` in `pushPaths`, before the re-includes. Every
   caller of `pushPaths` gets the entries. An empty or missing list renders today's bytes, with
   no revision bump. Design keeps the field. The guide documents it. The JSON schema is
   regenerated.
2. **Wave 2, server targets:**
   - **The record:** `APP_COMMIT=<sha>` beside `APP_IMAGE` in `.env` (R4 option 1).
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

## Constitution Check

- **I (safety gate):** no infrastructure, DNS or host change. A changed workflow reaches the user
  through `opscrew provision`'s pull request, as every regenerated workflow does. The `changes`
  job only reads `.env` on the server.
- **II (user owns everything):** the skip list, the rendered rules and the fingerprint are plain
  text in `opscrew/plan.yaml` and the workflow. The record is one line in the app's `.env`.
- **III (dual engine):** no HCL.
- **IV (secrets):** `APP_COMMIT` is a public commit id. The ignore file's text never goes into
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
  (`environmentNames`, `run.ts:1986`) starts from a fresh plan, so it doesn't get prod's list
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
- **The `.env` writers:**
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
  (`workflow/jobs.ts:296-330`). The build's provenance names the commit (`build.ts:475`). This is
  a second record of the running version that a job could read without the server (Q1).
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
| Several servers (`servers`) | yes | yes, read from the app's server | yes |
| Portainer | yes | no record: always deploys fully | no |
| Hosting account (panel, SFTP) | yes | no record: always deploys fully | no |
| Cloudflare Workers | yes | no record: always deploys fully | no |
| GitHub Pages | yes | no record: always deploys fully | no |
| Preview environment | yes (`pull_request.paths`) | not needed (each PR builds) | no |
| Promoted environment | no push trigger | dispatch only: unchanged | `--redeploy` already refused |
| Forgejo, Gitea Actions | yes (same renderer) | yes (no GitHub environment) | no (other platforms' values path) |
| GitLab, Azure, Bitbucket | refused (Q3) | no: always deploys fully | no |

No later wave of this feature covers the "no record" rows. Each would need its own record, as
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
  `bitbucket-pipelines` is refused: "…has no path filter for pushes, so OpsCrew can't skip
  these paths; remove cicd.skipPaths" (Q3).
- **`pushPaths`:** `skip = (plan.cicd.skipPaths ?? []).map((p) => \`!${p}\`)`. For a folder app,
  `[inFolder(own), ...skip, ...always]`. For a root app, the list goes after the `apart` entries
  and before `...always`. The `Set` keeps the first copy of a duplicate. A skip entry is always
  a negation and `always` holds only positive entries, so the order rule holds.
- **Design:** `keepPlanSettings` adds `skipPaths: previous.cicd.skipPaths` when it is defined.

### 2. The record (wave 2)

- **Writing it:** every `.env` writer above also writes `APP_COMMIT` when the step's
  `APP_COMMIT` variable is 40 hex digits, and drops the key otherwise. `writeEnvKeepingExisting`
  drops `APP_COMMIT=` with `APP_IMAGE=`.
- **The value:**
  - the deploy job sets `APP_COMMIT: ${{ github.sha }}` when the run built its image;
  - empty for a dispatch with a digest (a rollback or a move): the image's commit isn't checked
    there, so the next push deploys fully;
  - the running `APP_COMMIT` for a values-only rollout (design 6).
- **Rollback in the start script:** the rollback (`switch.ts:3040`) restores `APP_COMMIT` from
  `.env.previous` together with `APP_IMAGE`, or drops it when `.env.previous` has none.
- **Reading it:** `readCommit(dir)` sits beside `readRunning`:
  `sed -n "s/^APP_COMMIT=//p"`, then the job checks the value against `^[0-9a-f]{40}$`.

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
- **Setup:** it has the deploy job's runner, `environment:` (for the SSH secrets, Q1),
  `connect` steps and `Reach`, and `permissions: contents: read`.
- **Steps:**
  1. `actions/checkout` with the default depth 1.
  2. Read `APP_COMMIT` through `Reach`. When it isn't 40 hex digits, `decision=deploy`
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
- **Outputs:** `decision` (`skip` or `deploy`) and, for wave 3, `image`: `same` when no file
  matched the image rules, else `changed`.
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
- **With `image == same`:** the job outputs `digest` (the running `APP_IMAGE`, checked against
  `DIGEST_REF_PATTERN`) and `commit` (the running `APP_COMMIT`).
  - `DEPLOYS_DIGEST` and the image expression take `needs.changes.outputs.digest` where they take
    `inputs.digest` today, so `build` is skipped and `verify` checks that digest as it checks a
    rollback's.
  - The deploy job runs in `deploy` mode, not `rollback` mode, with `APP_COMMIT` from the output.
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

## Delivery Waves

- **Wave 1, the skip list (its own pull request, merged first):** T7701 (shared: plan-schema),
  T7702, T7703, T7704.
- **Wave 2, the running commit (one pull request):** T7705 and T7706 run in parallel, then T7707,
  then T7708, with T7709 beside them.
- **Wave 3, the values-only rollout (stacked on wave 2, its own pull request, or with wave 2 if
  the lead prefers):** T7710, then T7711, with T7712 beside them.
- **Wave 4:** T7713 (the lead: review, `/simplify`, gate) and T7714 (the live check).

## Open questions for the lead

- **Q1 (blocks T7708): how the `changes` job reaches `.env`.** The job needs the environment's SSH
  secrets, so it needs `environment:`. On an environment with required reviewers, GitHub then
  asks for review twice per run, once for `changes` and once for `deploy`, and records two
  deployments. Two other options:
  - (b) Read the commit of the `opscrew-<env>` label (`jobs.ts:296`) from its provenance
    (`docker buildx imagetools inspect --format '{{json .Provenance}}'`, `vcs:revision`, which
    is unverified) in a job with `packages: read` and no environment. That needs no server
    access, works for Portainer too, and stays right after a rollback, because the label follows
    the deployed image. But it replaces decision 2's `.env` record.
  - (c) Research GitHub's `environment.deployment: false` and whether protection rules still
    apply to it (unverified).
  The draft follows decision 2 with (a).
- **Q2: push runs that change only the deploy's own files.** A merged `values set` pull request
  (the recovery copy), a compose or proxy change: should the wave 3 digest reuse apply to these
  too? The roadmap's "one rule" suggests yes, and the cost is one condition in the `changes` job.
  The draft deploys them fully. The workflow file itself must stay a full deploy, because it
  holds the build's pins.
- **Q3: `skipPaths` with GitLab, Azure or Bitbucket.** The draft refuses it there (FR-7702). The
  alternative is to accept it and document that those pipelines ignore it.
- **Q4: a new environment and prod's list.** `opscrew env add` builds from a fresh plan, so the
  new environment has no skip list until the user adds one. Should it start with prod's? That
  takes one line in `environmentNames`. The draft leaves it out, and the guide says each
  environment's plan has its own list.
- **Q5: base images refresh less often.** A docs-only push used to rebuild, and so picked up a
  patched base image by chance. Fewer rebuilds mean a base image waits for the next code change
  or a Dependabot pin bump. The draft accepts this, because generated Dockerfiles mostly pin bases
  by digest (`docker/images.ts`), and Dependabot bumps those pins. A user's own Dockerfile with a
  floating tag loses those chance rebuilds. A scheduled rebuild would be a new feature.
