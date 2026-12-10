# Feature Specification: Deploy only what changed

**Feature Branch**: `claude/077-deploy-changed` (feature directory `specs/077-deploy-only-what-changed`)
**Created**: 2026-12-09
**Status**: Research done; specification, plan and tasks drafted for the lead's review
**Input**: `specs/roadmap.md` ("`077` Deploy only what changed", the founder, 2026-12-09: wave 1,
the plan's skip list, goes first, ahead of feature 078). Research: [research.md](research.md);
the lead's decisions in [plan.md](plan.md) are binding.

## Why

An app whose folder is the repository root deploys on every push that isn't under `opscrew/`,
because its push filter starts from `**`. A commit that changes only the docs, the specs or an
issue template builds, seals, scans and pushes a new image and rolls it out. `opscrew values set
--redeploy` runs that same full pipeline for a change of values alone.

This feature adds one rule, **changed since the running version**, in three steps:
1. **The user's skip list** (`cicd.skipPaths`): paths whose changes never start a deploy.
2. **The running commit:** the next push reads the commit of the image the environment runs (from
   the `opscrew-<env>` label's provenance in the registry, or, as the fallback, an `APP_COMMIT` line
   the deploy writes in the server's `.env`). It compares the branch head with that commit over the
   files the image and the deploy read. When none of them
   changed, the run skips the build and the rollout and says why.
3. **The values-only rollout:** `values set --redeploy` with no image input changed reuses the
   running image's digest and rolls out the new values with the usual health check and rollback.

When OpsCrew can't tell, it deploys. Skipping is never the default.

## Scope

**In:**
- `cicd.skipPaths` in every GitHub Actions, Forgejo Actions and Gitea Actions workflow that has a
  push or pull-request path filter.
- The running-commit comparison for server targets (cloud servers, own servers, home and created
  ones included, and localhost), and for Portainer when the label's provenance is the record
  (plan.md Q1).
- The values-only rollout for the same targets on GitHub Actions.

**Out:**
- A record of the running version for hosting accounts, Cloudflare Workers and GitHub Pages (and
  for Portainer under the `.env` fallback). They always deploy fully (plan.md, "Targets").
- GitLab CI, Azure Pipelines and Bitbucket Pipelines. None of them has a push path filter today.
- An interview question for `skipPaths`, a new CLI command, a default skip list (Markdown stays
  in, as the founder decided on 2026-12-09), skipping for buildpacks builds, reading
  `railpack.json`'s `exclude`, and a scheduled rebuild.

---

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A docs-only push doesn't deploy (Priority: P1, wave 1)

**Why this priority**: The founder asked for it first. It's the cheapest saving and needs no
change on the server.

**Independent Test**: Render the workflows of every target with and without a skip list and
compare the `paths` lists. A live push on the founder's existing server (T7714).

**Acceptance Scenarios**:

1. **Given** `cicd.skipPaths: ["docs/**", "specs/**", "*.md", ".github/ISSUE_TEMPLATE/**"]` and
   an app at the repository root, **When** the user runs `opscrew provision`, **Then** the deploy
   workflow's `on.push.paths` holds `"!docs/**"`, `"!specs/**"`, `"!*.md"` and
   `"!.github/ISSUE_TEMPLATE/**"` after the other apps' folders. The deploy's own re-includes come
   after them: shared paths, the Dockerfile, OpsCrew's files for the run, the workflow file and
   the recovery copy.
2. **Given** that plan, **When** the user pushes a commit that changes only `docs/guide.md`,
   **Then** GitHub starts no deploy run.
3. **Given** an app in `apps/web` with the same list, **Then** the entries come after
   `apps/web/**` and before the re-includes. A change to `apps/web/README.md` starts no run when
   the list has `**/*.md`. A change to a path the deploy re-includes always starts one.
4. **When** the user runs `opscrew design` again, **Then** `cicd.skipPaths` is kept as written.
5. **Given** a plan without `cicd.skipPaths`, or with an empty list, **Then** every generated
   file is byte for byte what it is today.

### User Story 2 - A push that changes nothing the app reads skips its deploy (Priority: P1, wave 2)

**Independent Test**: Tests on the rendered workflow, plus the check step's shell run against
a temporary Git repository and a fake `.env`. The live pass (T7714).

**Acceptance Scenarios**:

1. **Given** a server app at the root with `.dockerignore` listing `docs`, **When** a push
   changes only `docs/a.md`, **Then** the run reads the running commit, finds that no
   changed file is read by the image or the deploy, and skips the build, seal, scan, push and
   deploy jobs. Its summary names the running commit and says why.
2. **When** a push changes `src/index.ts`, `Dockerfile`, `.dockerignore`, the compose file, the
   workflow file or the recovery copy, **Then** the run deploys fully.
3. **Given** a skipped push and then a push that changes the code, **Then** the second run's
   comparison covers both commits since the running one, and it deploys.
4. **Given** no record of the running commit (no `opscrew-<env>` label, or no commit in its
   provenance; with the fallback, no `APP_COMMIT`), an unreadable one, one that isn't 40 hex
   digits, a commit the repository no longer has (after a force-push), a registry or server the
   check can't reach, or an ignore file that differs from the one provision read, **Then** the run
   deploys fully.
5. **When** the workflow is started by hand, by a rollback or by a promotion, **Then** it behaves
   as today, without the comparison.

### User Story 3 - A values change rolls out without a new image (Priority: P2, wave 3)

**Acceptance Scenarios**:

1. **Given** no image input changed since the running commit, **When** the user runs `opscrew
   values set API_URL=… --redeploy`, **Then** the run deploys the digest the environment runs, with
   no build, seal, scan or push. It uploads the new environment, starts the new containers beside
   the old ones, and runs the same health check and rollback.
2. **Given** an image input changed since the running commit, or a changed value that the build
   reads (a build value), **Then** the run deploys fully.
3. **Given** a workflow written before this feature, which has no `values_only` input, **When**
   `--redeploy` dispatches it, **Then** OpsCrew starts it again without the input, as a full
   deploy, and says so.

### Edge Cases

- A skip entry that also matches a re-included path (`!**`, `!Dockerfile`): the re-include still
  starts the run, because it comes later in the list.
- A push of more than 1,000 commits, or a diff GitHub can't compute in time: GitHub starts the
  run anyway. The comparison then decides.
- A push whose diff has more than 3,000 files: GitHub may start no run. This is unchanged from
  today, and the guide tells the user to run the workflow by hand.
- A tag push: path filters don't apply, and the deploy filters on branches, so nothing starts.
- A preview environment: wave 1's skip list filters its `pull_request.paths`. Waves 2 and 3
  don't touch it, because every pull request builds its own image.
- A promoted environment has no push trigger, so the skip list and the comparison never apply.
- Several servers: the label names the app's image, whatever server runs it. With the fallback,
  the comparison reads the app's server (`APP_SERVER`), which every deploy updates.
- A crash-loop rollback (feature 058) changes the running version without moving the label. The
  next push then compares with the release the label names, so code changed since then still
  deploys.
- A push of files that only the deploy reads (the recovery copy from a merged `values set` pull
  request, the compose file, the proxy configuration): a full deploy (the lead, Q2).
- A canary start (`mode: canary`) is a dispatch, so it always deploys fully.

---

## Functional Requirements

- **FR-7701 (The field):** `cicd.skipPaths?: string[]` in `opscrew/plan.yaml`: GitHub
  `on.push.paths` glob patterns from the repository root, also for an app in a sub-folder.
- **FR-7702 (Validation):** at most 100 entries. Each entry is non-empty and has no leading `!`,
  no leading `/` and no `..` segment. Each refusal is plain English and says what to change.
  With `cicd.provider` `gitlab-ci`, `azure-pipelines` or `bitbucket-pipelines`, a non-empty list
  is refused with a message that names the platform and says the list works only on GitHub
  Actions and Forgejo or Gitea Actions (the lead, Q3).
- **FR-7703 (Rendering):** `pushPaths` appends each entry as `!<entry>`. For a root app, the
  entries go after the other apps' folders and before `always`. For a sub-folder app, they go
  after `inFolder(own)` and before `always`. The recovery copy stays last (`workflowStart`).
- **FR-7704 (Every workflow):** every caller of `pushPaths` gets the entries, for every
  environment the plan renders: servers, Portainer, Cloudflare Workers, GitHub Pages, hosting
  accounts (panel and SFTP), the Forgejo and Gitea adaptation, and the preview workflow's
  `pull_request.paths`.
- **FR-7705 (No change without a list):** an empty or missing list renders exactly today's output,
  so no template revision bump is needed in wave 1.
- **FR-7706 (Design keeps it):** a later `opscrew design` keeps `cicd.skipPaths`, and `opscrew
  env add` copies prod's list into the new environment's plan (the lead, Q4).
- **FR-7707 (Guide):** `docs/guide/when-deploys-run.md` gets a skip-list section with the example
  list. It warns that a path the image reads must not be listed, and that Markdown can be the
  app's public content. It also says that a docs-only push no longer rebuilds, so a floating base
  image tag is refreshed only by the next code push or a run of the deploy workflow by hand (the
  lead, Q5).
- **FR-7708 (The record):** first choice: the `opscrew-<env>` label the `label` job already sets
  after each healthy deploy, whose image provenance names the commit it was built from (T7715
  confirms the field). Fallback, only if T7715 can't confirm it: every server deploy that builds or
  reuses an image writes `APP_COMMIT=<40-hex sha>` beside `APP_IMAGE` in the app's `.env`, a
  deploy whose commit is unknown (a rollback or a move's dispatch with a digest) writes none, and
  `.env.previous` keeps the previous one.
- **FR-7709 (The comparison):** on a push, a `changes` job runs before the build. It reads the
  running commit (FR-7708), fetches that commit and diffs it against the head. It marks the
  run `skip` only when every changed file is neither an image input (FR-7710) nor a file the
  deploy reads (the push filter's re-includes and the recovery copy). In every other case,
  including a failure of the job itself, the run deploys fully.
- **FR-7710 (Image inputs):**
  - **Dockerfile builds (generated or own):** every file in the build context except what its
    ignore file excludes, by Docker's rules. The ignore file is `<Dockerfile>.dockerignore` when
    it exists, else `<context>/.dockerignore`. The Dockerfile and the ignore file always count.
  - **Railpack:** the same with `<context>/.dockerignore`. A `railpack.json` in the context means
    no exclusions.
  - **Buildpacks:** no exclusions.
  - **Undecidable files:** a pattern the matcher can't translate exactly turns the exclusions off
    for that app.
- **FR-7711 (Fingerprint):** the workflow holds the SHA-256 of the ignore file it was rendered
  with, or a mark that there was none, and the same for `railpack.json`. When the head's file
  differs, the run deploys fully, and the summary says to run `opscrew provision`.
- **FR-7712 (Summary):** a skipped run writes to its summary the running commit, how many files
  changed, up to 20 of their paths, and that none of them is read by the image or the deploy.
- **FR-7713 (Values-only rollout):** the server deploy workflow gets a boolean dispatch input,
  `values_only`. With it, when no image input changed since the running commit, the run deploys
  the running digest (the label's, or with the fallback `APP_IMAGE`'s) through the existing
  deploy-a-digest path, with no build, seal, scan
  or push. Otherwise it runs a full deploy.
- **FR-7714 (`values set --redeploy`):** dispatches with `values_only: true` unless a changed or
  removed value is a build value (`isBuildValue`). On a workflow that refuses the input, it
  dispatches again without it. The approval text and the "next deploy" hint say what happens.
- **FR-7715 (Guide, waves 2-3):** `when-deploys-run.md` explains the comparison, the cases that
  always deploy and the targets it covers. `environments.md` explains the values-only rollout.
- **FR-7716 (`opscrew workflows update`):** writes again only the pipeline files the last
  `opscrew provision` wrote into the repository for an environment, from the current plan, through
  the same `repo-write` approval and pull request. It changes no infrastructure, no server, no DNS
  and no GitHub secret, variable or environment. It refuses when the environment was never
  provisioned, or when the plan changed since then in anything but `cicd.skipPaths` and
  `app.sharedPaths`, and names `opscrew provision` instead. Provision records what it applied as
  `deployment.provisionedPlanSha256` in the plan. In 0.2.15 it covers server targets (GitHub and
  Forgejo or Gitea workflows); other targets refuse and name `opscrew provision`.

## Success Criteria

- **SC-7701:** With no or an empty `cicd.skipPaths`, every snapshot and
  `markers/__snapshots__/revisions.txt` is unchanged (wave 1).
- **SC-7702:** No skip entry removes a re-include: for every target, a test with
  `skipPaths: ["**"]` still finds every `always` entry and the recovery copy after the last
  negation.
- **SC-7703:** Each unknown case in US2 4 and 5 leads to a full deploy, with one test each.
- **SC-7704:** A skipped run runs no build, seal, scan, push or deploy job. A run that deploys
  runs the same security steps and jobs as today (a job-graph test over the rendered workflow).
- **SC-7705:** The workflow's top-level permissions stay `contents: read`. The new job holds no
  more than `contents: read` and `packages: read` (no `environment:` with the label record), and
  no existing job's permissions change.
- **SC-7706:** A values-only run deploys the running digest with no `build` job, and with the
  same health check and rollback steps as a full deploy.
- **SC-7707:** The live check on the founder's existing server: a docs-only push deploys nothing,
  a code push deploys, and `values set --redeploy` reuses the digest. Recorded in
  `docs/e2e-coverage.md`.

## Security & Trust Boundaries

- **No infrastructure applies:** nothing here changes infrastructure, DNS or a server's setup.
  The workflow changes reach the user through `opscrew provision`'s usual pull request.
- **Fail open toward deploying:** a missing, malformed or unreachable record, a missing commit, a
  changed ignore file, an untranslatable pattern or a failed check all lead to a full deploy.
- **No skipped security step:** a run that deploys a new image builds, seals, scans and pushes it
  as today. The values-only rollout deploys only a digest the server already runs, so its
  provenance and the scan from its own build still hold.
- **Permissions unchanged:** with the label record, the new job reads the registry with
  `packages: read`, which other jobs of the workflow already exceed (`packages: write`), and holds
  no environment secret, so it adds no second review on a protected environment. With the
  fallback, it reads `.env` with the SSH login the deploy job already uses, runs only `sed` on it,
  and changes nothing on the server; it then needs the GitHub environment, so an environment with
  required reviewers asks for review twice per run, and the guide says so.
- **The user's list can stop deploys:** a skip entry that matches files the image reads delays
  their deploy until the next change the filter lets through. The guide warns about this, and
  the comparison in wave 2 then deploys everything since the running commit.
- **Constitution I and IV:** unchanged. No secret enters the record, the summary or a fixture.
  The running commit is a public commit id.
