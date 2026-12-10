# 077 research: deploy only what changed

Read 2026-12-09 from official sources only:
- GitHub Docs, workflow syntax: `https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax`
  (the "Git diff comparisons" and path filter sections; the page is 237k characters and I read the
  first 100k plus a middle part, so the "Filter pattern cheat sheet" section was not reached, see R1).
- Docker Docs, build context: `https://docs.docker.com/build/concepts/context/` (the `.dockerignore` section).
- Railpack's repository (`railwayapp/railpack`, main): `docs/src/content/docs/config/excluding-files.md` and
  `core/plan/dockerignore.go`, read through `raw.githubusercontent.com`. The docs page
  `railpack.com/config/file/` says nothing on ignore files.
- Cloud Native Buildpacks docs: `https://buildpacks.io/docs/reference/config/project-descriptor/` and
  `https://buildpacks.io/docs/for-app-developers/how-to/build-inputs/use-project-toml/`.

R4 is code reading only, in the worktree at `claude/077-deploy-changed`. Nothing was run, and no secret,
address or account appears here. A claim marked **unverified** was not found in a page I read.

---

## R1. The GitHub Actions push path filter (wave 1: the plan's skip list)

- **Decision:** the user's skip list is a list of repository paths in the plan. `pushPaths` writes each one
  as a `!<pattern>` entry in the `on.push.paths` list, after `"**"` and OpsCrew's own leave-outs and
  **before** the deploy's re-includes (`always`: shared paths, `reads`, the workflow file). A negation is
  then never able to remove a file the run reads. Only the root-folder case needs it: an app in a
  sub-folder has a positive list (`<folder>/**` plus `always`), where a skip entry goes right after the
  folder pattern and before `always`, the same position. The same list feeds the preview workflow's
  `pull_request.paths`, so a skipped path starts neither a deploy nor a preview.
- **Order rule (GitHub Docs):** "The order that you define `paths` patterns matters", and "A matching
  negative pattern (prefixed with `!`) after a positive match will exclude the path." So a later pattern
  overrides an earlier one in both directions: a positive pattern after a `!` brings the path back
  (OpsCrew relies on this already, `paths.ts:66-75`). The last matching pattern decides.
- **`paths` with `paths-ignore`:** "You cannot use both the `paths` and `paths-ignore` filters for the same
  event in a workflow." OpsCrew already uses `paths` with negations, so skip entries must be `!` entries
  inside `paths`, never a second `paths-ignore` key.
- **`branches` with `paths`:** "If you define both `branches`/`branches-ignore` and `paths`/`paths-ignore`,
  the workflow will only run when both filters are satisfied." The deploy has `branches: [<branch>]`
  (`shared.ts:809`), so both hold.
- **`*` and `**`:** the docs say the filters "accept glob patterns that use the `*` and `**` wildcard
  characters to match more than one path name", with the example `'**.js'` for any JavaScript file and
  `docs/**` for a folder. The detailed rule (`*` stops at `/`, `**` crosses folders) is stated in the
  "Filter pattern cheat sheet", which I did not read: **unverified** here. OpsCrew's code comment already
  relies on it (`paths.ts:78`, "GitHub's `*` stays out of folders") and `ROOT_FILES = ["*", "!*.md"]`
  (`paths.ts:84`) is shipped, tested behaviour; wave 1 must still reread the cheat sheet before it
  accepts user patterns that contain `?`, `+` or `[]`.
- **Leading slash and dotfiles:** not covered by the page text I read: **unverified**. Decision: the plan
  schema's skip entries are repository-relative paths with no leading `/` (use `cleanRepoPath`, as for
  `buildContext` and `sharedPaths`) and may name dotfiles and dot-folders like any other path (the
  workflow file itself, `.github/workflows/...`, is already matched by an explicit entry,
  `paths.ts:70`). A test with `.github/**` and `.dockerignore` in the skip list belongs to wave 1's tests, and
  a live push is the only proof.
- **Quoting:** a pattern that starts with `*` or `!` needs YAML quotes; the generator writes every entry
  through `JSON.stringify` (`shared.ts:812`), so this holds for user entries as well.
- **Tags and many commits (GitHub Docs):**
  - "Path filters are not evaluated for pushes of tags." (The deploy filters on `branches` only, so a tag
    push starts nothing.)
  - "If a push contains more than 1,000 commits, the workflow will **always** run."
  - "If generating the diff times out, the workflow will **always** run."
  - "If the generated diff contains more than 3,000 files" the workflow does not run unless a matching
    file is among the first 3,000 files; the page says this in terms of the files the diff returns.
    I could not confirm whether it then runs or not beyond that wording: **unverified**.
  - Pushes use a two-dot diff: "A two-dot diff compares the head and base SHAs directly with each other."
    For a new branch: "A two-dot diff against the parent of the ancestor of the deepest commit pushed."
  - A **force-push** is not mentioned on the page I read: **unverified**. Do not rely on the filter alone
    for a skip decision that must be right. This is why the roadmap's rule (compare with the source
    commit of the image running on the target, R4) is the guarantee, and the push filter is only the
    cheap first cut: a filter that runs the workflow when it should have skipped costs a build; one that
    skips when it should have run is prevented because the run, not the filter, decides from the
    running commit.
- **Consequence for the skip summary:** a skipped push never starts the workflow, so there is no run to
  carry "why it skipped". The reason can only be written by a run that starts and decides to skip (the
  commit comparison, R4), or a workflow-level job that always starts. The plan must say which push it
  covers: the filter skips silently (GitHub shows no run), the comparison job explains.

### Where the generator writes the filter today

- `packages/iac-templates/src/workflow/paths.ts:54-76`, `pushPaths(plan, reads, ctx)`: the one function
  every target's push filter comes from. For a sub-folder app: `[inFolder(own), ...always]` (`:62`). For
  an app at the repository root (`buildContext` `.`): `"**"`, `"!opscrew/**"`, every other deploy
  workflow (`:70`), every preview workflow (`:71`), other apps' folders (`:72`), then `...always` (`:73`),
  where `always = [...sharedPatterns, ...reads, plan.cicd.workflowPath]` (`:61`).
  Slot for the skip list: a new `skip` array placed between the `apart` entries (`:72`) and `...always`
  (`:73`) for the root case, and after `inFolder(own)` before `...always` for the folder case (`:62`). The
  user's negations stay before the deploy's re-includes, which therefore always win.
  Markdown is left in (the founder, 2026-12-09), so no default `!**/*.md` is added; the one exception is the
  existing `ROOT_FILES` `!*.md` (`:84`), which is about root files a workspace build reads, not skipping.
- `packages/iac-templates/src/workflow/shared.ts:792-826`, `workflowStart`: writes `on.push.branches` (`:809`)
  and `paths:` (`:811`-`:812`) as `[...paths, recoveryCopyPath(plan)]`. The recovery copy is appended
  last, so it too stays after the negations. A skip entry that covers it would not remove it.
- Callers of `pushPaths` (each passes what its run reads): `workflow/index.ts:2474` (servers; reads are
  `buildReads`, upload files, server compose files, moved steps), `workflow/portainer.ts:392`,
  `workflow/cloudflare-workers.ts:653`, `workflow/github-pages.ts:117`, `hosting/workflow.ts:307`
  (hosting accounts, panel and SFTP-only, with no reads), `workflow/preview.ts:496`
  (`pull_request.paths`, written at `preview.ts:514`). Forgejo and Gitea Actions get the same filter
  without a call of their own: `renderForgejoOrGiteaWorkflow` (`workflow/forgejo-gitea.ts:46`) adapts
  the server workflow. GitLab CI, Azure Pipelines and Bitbucket Pipelines have no push path filter.
  `buildReads(plan)` is at `workflow/build.ts:854`. (Corrected 2026-12-09: the first reading missed
  the hosting caller and the Forgejo and Gitea adaptation.)
- `RenderContext.otherAppDirs` is declared at `packages/iac-templates/src/types.ts:123`; a plan field for
  the skip list is read from the `DeployPlan` passed to `pushPaths` (no render context needed), but it
  adds a field to `packages/plan-schema` (a shared file: issue first, per `AGENTS.md`).
- **Marker and digest:** every generated file starts with a marker line
  (`packages/iac-templates/src/markers/index.ts:73`, `markerLine`; digest at `:102`, `contentDigest`, over
  the text without the marker line; classification at `:154`, `classifyCopy`). Changing `pushPaths`'s
  output changes the digest of every workflow it renders, and `markers/revisions.test.ts` fails when a
  template's output changes while its revision stays, so the revision and `__snapshots__/revisions.txt`
  must be bumped together with such a change. An unedited copy never shows as `edited` because of it:
  `classifyCopy` compares the copy's stored digest with that copy's own content (`:159`), not with a
  re-render, so a copy an older OpsCrew wrote stays `recognized`. (Corrected 2026-12-09: the first
  reading said an unedited workflow would show as `edited`.) A plan with an empty skip list must render
  byte-identical output, so no fixture's digest changes and the revision needs no bump: wave 1 keeps
  the list optional and absent from the output when empty.
- **Demo and environment workflows:** the same renderer produces them. There is no `deploy/demo` string in
  `packages/iac-templates/src` or `packages/plan-schema/src`; an environment is a `DeployPlan` whose
  `plan.environment.name` is not `prod` and whose `plan.cicd.branch` is the branch it follows
  (`plan-schema/src/plan.ts:3000` defaults it to `main`). It renders to its own file through
  `workflowPathFor(app, env, provider)` (`plan-schema/src/apps.ts:45`, `-<env>` suffix at `:65`) with the
  same `workflowStart` and `pushPaths`. A skip list on the app therefore applies to every environment
  that renders the app; a per-environment list is not needed by the roadmap and is left out.
  A promoted environment has no push trigger at all (`shared.ts:802`, `promoted(plan)`).
  Other CI providers (GitLab `gitlab.ts:386`, Azure, Bitbucket, Forgejo/Gitea) have their own filter
  syntax; this research covers GitHub Actions only, and Forgejo/Gitea Actions are **unverified** for the
  negation order (they claim to follow GitHub's syntax, `paths.ts:28-35` already treats the file
  names alike, but I read no Forgejo or Gitea page).
- **Alternatives rejected:**
  - `paths-ignore`: cannot be combined with `paths`, and OpsCrew needs `paths` for the re-includes.
  - Computing the skip in a first job (`git diff --name-only`) instead of a filter: costs a run per push
    and a runner start; kept only as the second layer in R4's comparison.
  - A default skip list (docs, tests): the founder decided against skipping Markdown, and tests can be
    the build's input for some stacks; the user's list only.

## R2. What a Dockerfile build's image provably doesn't contain (later wave)

- **Decision:** for an app built from a Dockerfile, a path that the build context's `.dockerignore`
  excludes is "provably not in the image" and joins the skip list automatically, after reading the file by
  Docker's own rules (below). Parse it with a matcher that follows Docker's semantics, not a hand-made
  glob. `moby/patternmatcher` (the library BuildKit and Railpack use, R3) is Go; in TypeScript the
  wave must write or vendor a small matcher and prove it against Docker's documented cases. Where the
  file uses anything the matcher cannot decide, treat the path as not excluded (it deploys).
- **Syntax (Docker Docs):**
  - "The `.dockerignore` file is a newline-separated list of patterns similar to the file globs of Unix shells."
  - Matching follows Go's `filepath.Match` rules; "Docker also supports a special wildcard string `**`
    that matches any number of directories (including zero)."
  - "Leading and trailing slashes in ignore patterns are disregarded."
  - A `#` in column 1 starts a comment.
  - "You can prepend lines with a `!` (exclamation mark) to make exceptions to exclusions", and "the last
    line of the `.dockerignore` that matches a particular file determines whether it's included or
    excluded". So the order rule is the same as GitHub's `paths`: last match wins.
  - Patterns are relative to the context root (the examples exclude "in any immediate subdirectory of the
    root" with `*/temp*`).
- **As the exclude list of the build context:** excluded files are removed before the context is sent, so
  "you can't copy the files into the image using `ADD`, `COPY`, or bind mounts." That is the proof: a file
  the context leaves out cannot be in any layer by `COPY`. (It could still reach an image through a
  `RUN` that fetches it from elsewhere; that is not a file of the repository.)
- **The Dockerfile and `.dockerignore` themselves:** "You can use the `.dockerignore` file to exclude the
  `Dockerfile` and `.dockerignore` files. ... These files are still sent to the builder as they're needed
  for running the build." So a pattern that matches the Dockerfile does not mean a Dockerfile change is
  harmless: the Dockerfile and the `.dockerignore` stay in the deploy's re-include list regardless of
  the patterns (a changed `.dockerignore` can change what the image holds).
- **Per-Dockerfile ignore file:** "If you use multiple Dockerfiles, you can use different ignore-files for
  each Dockerfile": `<name>.Dockerfile.dockerignore` next to the Dockerfile; it "takes precedence over the
  `.dockerignore` file at the root of the build context". The wave must read the one for the Dockerfile the
  plan builds with, else the root file. (Whether OpsCrew's builder passes `-f`, see `build.ts`, decides
  which file Docker uses; read it in the plan.)
- **Not covered:** a `COPY --from` of another context, additional named build contexts (`--build-context`)
  and a Dockerfile `ADD <git url>` take files from places the `.dockerignore` does not govern: an app that
  uses them gets no automatic skip (**unverified** whether Docker applies a context's ignore file to a
  named local context; do not rely on it).

## R3. Railpack and Cloud Native Buildpacks

- **Railpack: honours `.dockerignore`.**
  - **Decision:** treat a Railpack build like a Dockerfile build for the skip list: the app's
    `.dockerignore` (in the build directory) is the list of files the image provably does not read.
  - Source: `docs/src/content/docs/config/excluding-files.md` ("Railpack supports the standard
    `.dockerignore` file syntax to exclude files from your build"; it "parses it and passes all patterns
    (including negations) to BuildKit in a single `exclude` list", so BuildKit's own matcher handles
    `!`). `core/plan/dockerignore.go` reads `.dockerignore` from the app directory through
    `github.com/moby/patternmatcher/ignorefile` and returns the patterns; with no file there are no
    excludes.
  - One difference from the Docker doc: "Unlike `.gitignore`, `cache/` and `cache` are equivalent and can
    exclude either a file or a directory."
  - The same page says an `exclude` array in `railpack.json` also works, and to "Pick one of those
    approaches". A `railpack.json` exclude list is a second source of excluded files; the wave reads
    `.dockerignore` only at first and treats a `railpack.json` with an `exclude` as "no automatic skip"
    until it parses that too.
  - Railpack **plans** from the files too: its detection (providers, the Node version, a lockfile)
    reads files, and the docs do not say whether detection sees the excluded files. The example
    `core/__snapshots__/TestGenerateBuildPlanForExamples_dockerignore-planner_1.snap.json` exists in the
    repository (name only; I did not read it). Whether an excluded file changes the plan is
    **unverified**; skipping a file that detection reads can only make the image differ without a rebuild,
    so keep every file in `buildReads` (`build.ts:854`: Dockerfile, lockfiles, manifests) in the
    re-include list, as today.
  - Does OpsCrew build with Railpack? The generator's build steps decide (`workflow/build.ts`); wave
    planning checks which builders the plan supports before it promises Railpack in the summary.
- **Cloud Native Buildpacks (Paketo and others): no `.dockerignore`.**
  - **Decision:** no automatic skip for a buildpacks build. The user's own plan skip list (R1) is all
    there is. Do not read `.dockerignore` for a `pack` build.
  - The project descriptor (`project.toml`, `build.include` / `build.exclude`) lists "what files should be
    included/excluded in the build"; "Note the `include` and `exclude` sections in the below `project.toml`
    file use `gitignore` syntax. So `"/README.md"` excludes the `README` file at the root of the app."
    `include` is "A list of files to include in the build, while excluding everything else." and
    `exclude` "A list of files to exclude from the build, while including everything else." They are
    alternatives: "If `include` and `exclude` are both present, the lifecycle will error out."
  - Neither page mentions `.dockerignore`: whether `pack` honours it is **unverified**, and the
    descriptor's syntax is gitignore, not Docker's (a trailing-slash and a `!` behave differently), so a
    shared matcher between R2 and a `project.toml` is a trap. If a later wave wants buildpack
    exclusion, it reads `project.toml` `build.exclude` with a gitignore matcher and refuses
    (no skip) when `include` is set.
  - Paketo's own docs were not fetched (the roadmap asks about them; I stayed to the two CNB pages and
    do not claim anything of Paketo builders beyond the lifecycle's descriptor behaviour above).
- **Alternatives rejected:** one matcher for all builders (the three syntaxes differ); skipping on the
  `.gitignore` (files in Git are what the user pushes, and an ignored file is not in the repository, so
  the question never arises).

## R4. A values-only rollout: what the target records today

Code reading only (`packages/agents/src/values/index.ts`, `packages/iac-templates/src/workflow/*`).

- **How `values set --redeploy` works now:** `values/index.ts:429-476` (the server case) writes the
  secrets and `opscrew/` values (`:442-449`), then "starts the deploy workflow on its branch"
  (`names.redeploy`, `:435`, the dispatch at `:470` through `github.api.dispatchWorkflow(owner, repo,
  workflowFile, branch, {})`), with empty inputs. The dispatched run goes down the whole pipeline: build,
  seal, scan, push, deploy. The block at `:570`-`:632` is not a second copy of this flow: it is the
  other git platforms' path, which starts their pipeline through `setup.client.triggerPipeline`
  (corrected 2026-12-09). Values live in the platform's secrets and variables, so a dispatch with no
  repository change still changes what the app gets. `--redeploy` is refused
  for an environment that follows another's image (`followsBranch`, `:163-166`).
- **Where the running image is recorded on a server:** in a file on the target. The deploy writes
  `APP_IMAGE=<name>@<digest>` into `.env` in the app's folder together with the deploy user's ids
  (`workflow/agent.ts:56-59`, `WRITE_ENV_WITH_IDS`, with the agent). The other writers are in
  `workflow/switch.ts`: `writeEnvKeepingExisting` (`:209`), `WRITE_ENV` (`:236`) and `writeEnvFor`, and the
  start script's rollback reads `.env.previous` back (`:3037`-`:3040`) (corrected 2026-12-09: the first
  reading named only `agent.ts`). Before replacing it the step saves the old one:
  `.env` is copied to `.env.previous` and the old `APP_IMAGE` is read back
  (`workflow/index.ts:886`, `SAVE_PREVIOUS`; `:892`, the agent variant; `:906`, a read of
  `${dir}/.env`'s `APP_IMAGE`). That is the digest a values-only rollout reuses: read `APP_IMAGE` from
  `.env`, upload the new environment and compose, and roll out with that digest. Rollback is by the same
  `.env.previous`.
- **Where the digest comes from:** the build job pushes the image and records `<name>@<digest>` as its
  `ref` (`workflow/build.ts:775-790`, "Records the final digest"; the output is `image`,
  `workflow/shared.ts:451`-`:454`). The commit tag `<name>:<commit>` (`<commit>-<env>` outside prod,
  `environmentTag`, `shared.ts:369`) is pushed with it, so the registry holds a commit-to-digest tag.
  A dispatch can already take a digest and a commit tag (`imageDispatch`, `shared.ts:784`; promote and
  rollback use it, `shared.ts:618-624`), a ready input for "deploy this digest": the values-only rollout
  can be that existing path with the running digest and no build jobs.
- **Source commit of the running image: not recorded on the target, but recorded in the registry.**
  No `.env` key or file on the server holds the commit, and no OCI `image.revision` or `image.source`
  label is set (a grep for `org.opencontainers` finds no file). The registry has two records, though
  (corrected 2026-12-09; the first reading missed both):
  - after each healthy deploy the `label` job tags the running image `opscrew-<env>` (and the one
    before it `opscrew-<env>-previous`, `workflow/jobs.ts:296-330`), in every workflow that runs
    `afterDeployJobs`, Portainer's included; a rollback's deploy moves the label too;
  - the build's provenance (mode=max) names the commit: the seal build keeps the checkout as its
    context "so the provenance names its repository and commit" (`workflow/build.ts:475`). Whether
    buildx writes it as `vcs:revision` and how `docker buildx imagetools inspect --format` shows it
    is **unverified** (lead's Q1 task in tasks.md).
  So "the source commit of the image running on the target" can come from:
  0. the `opscrew-<env>` label's provenance, read with `packages: read` in a job without the GitHub
     environment (the lead's preferred option, 2026-12-09, once the field is confirmed);
  1. writing `APP_COMMIT=<sha>` next to `APP_IMAGE` in `.env` at deploy (one line in
     `WRITE_ENV_WITH_IDS` and its variants, plus `.env.previous` handling), the smaller solution: the
     decision reads it through the same read as `:906`;
  2. looking up which tag points at the running digest in the registry (an API call per run; tags move
     and a digest can carry several).
  The first reading recommended 1; the lead chose 0 first, with 1 as the fallback (plan.md Q1). For targets other than a server (Portainer stacks,
  hosting accounts, Cloudflare Workers, GitHub Pages) where the running version is not in an `.env`,
  each target needs its own record (a stack variable, a file on the hosting account, a Workers
  var or a Pages deployment's commit message). Reading those targets was not done here; **plan.md must
  list them one by one** and give a target without a record the full deploy (the roadmap's rule: when in
  doubt, deploy).
- **One more place to tell the pipeline apart:** `markers`-style provenance exists for generated files
  (`markers/index.ts:73`), not for deployed images; the "what is running" records are `.env` on the
  server and the `opscrew-<env>` label in the registry (above).
- **Cases to keep (from the roadmap):** a failed or cancelled run leaves the old `.env` and so the old
  commit; the next run compares against it, which is exactly the "changed since the running version" rule.
  A new environment, or one whose `.env` has no `APP_COMMIT`, always deploys fully.

## R5. The label's provenance (T7715, 2026-12-10)

Sources:
- Docker Docs: "SLSA definitions" (`docs.docker.com/build/metadata/attestations/slsa-definitions/`), "Provenance attestations" (`…/attestations/slsa-provenance/`), "Attestations" (`…/metadata/attestations/`), "Build variables" (`…/build/building/variables/`) and the `imagetools inspect` reference;
- GitHub Docs: "Working with the Container registry" and "Using artifact attestations";
- Gitea's and Forgejo's (v17) container registry pages;
- feature 012's R8 (GitHub runners, GHCR);
- outputs recorded on 2026-12-10.

- **The field:** `SLSA.runDetails.metadata.buildkit_metadata.vcs.revision` in `docker buildx imagetools inspect <image> --format '{{json .Provenance}}'`. In SLSA v0.2 it's `metadata."https://mobyproject.org/buildkit@v1#metadata".vcs`.
  - Docker's SLSA definitions say this object is present in mode=min and mode=max.
  - For a local folder as the build context, the build client fills it from its `vcs:source` and `vcs:revision` options. Buildx does this from the checkout's Git repository unless `BUILDX_GIT_INFO=0`, which OpsCrew never sets.
  - v1 is the default provenance version.
  - The request's `args` also hold a `"vcs:revision"` key; the reader doesn't use it.
- **Output format:** `{{json .Provenance}}` is `{"SLSA": {…}}` for an image built for one platform, indented. An image without provenance gives `{}`, and a missing tag makes the command exit 1 ("not found").
- **Per builder** (recorded with buildx v0.39.0 / BuildKit v0.35.1 and `finalBuild`'s options, provenance mode=max plus an SBOM; fixtures under `workflow/__fixtures__/provenance/`):
  - **The seal build** (the checkout `.` as context, the Dockerfile in `$RUNNER_TEMP`): `vcs` is `{ "localdir:context": ".", "revision": <commit>, "source": <origin URL> }`. Every sealed build ends in it: Railpack, Buildpacks (`.git` is moved back before the seal), and the user's own Dockerfile when the seal is used.
  - **No seal** (a generated or own Dockerfile built with `context: <buildContext>`, a sub-folder included): `vcs` is `{ "localdir:context", "localdir:dockerfile", "revision", "source" }`, with the same commit. Buildx finds the repository root above the context.
  - **Uncommitted files** don't change the revision. Buildx adds `-dirty` only with `BUILDX_GIT_CHECK_DIRTY=1`, which OpsCrew never sets; the reader treats such a value as unknown.
- **On GitHub runners and GHCR** (012 R8, `ubuntu-24.04` runs):
  - The provenance is SLSA v1. With `provenance-add-gha=false` it keeps `vcs.source` and `vcs.revision`, because the job checks out the code.
  - GHCR keeps the attestation manifest, shown as an untagged version. 012's live runs on 2026-10-19 passed "the provenance names the repository and the commit" for the generated Dockerfile, Buildpacks and Railpack.
  - GitHub's own docs don't describe BuildKit attestation manifests in GHCR.
- **The label keeps it:** `imagetools create --tag <name>:opscrew-<env> <name>@<digest>` keeps the index digest and its attestation manifest (015 R2 on GHCR; recorded again with the same digest and byte-identical provenance).
- **Forgejo and Gitea:** their docs say only "follows the OCI specs" and don't mention attestations. Tested locally with Gitea 28.4.0, Forgejo 13.0.5 and Forgejo 17.0.2, both keep it:
  - a copy of the seal build's index under the label tag kept its digest;
  - the index listed the attestation manifest (`unknown/unknown`, `vnd.docker.reference.type: attestation-manifest`);
  - `{{json .Provenance}}` read back byte for byte, revision included.
- **Trust:** Docker's docs say BuildKit doesn't verify the `vcs` values ("should only be used as a metadata hint"). Only someone who can push to the package can write the label, and they could push any image. A wrong value can only skip a deploy, never deploy an image, and anything unknown means a full deploy.
- **The reader:** one `imagetools inspect` of `<image>:opscrew-<env>` with `--format '{{.Manifest.Digest}}{{"\n"}}{{json .Provenance}}'`, so the digest and the provenance belong to the same image. It needs `packages: read` and a registry login, and no `environment:`.
- **Decision: (b).** The `changes` job reads the running commit from the `opscrew-<env>` label's provenance. T7706 is dropped, and Forgejo and Gitea Actions get the running-commit check too.
