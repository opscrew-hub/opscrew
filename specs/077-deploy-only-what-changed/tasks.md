# Tasks: 077 Deploy only what changed

**Input**: [spec.md](spec.md), [plan.md](plan.md) ("design N." is the plan's Key Design Decision
N), [research.md](research.md). The plan's lead decisions are binding, and so are its corrections
to the research.

**Numbering**: T7701-T7799.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code.
- **Offline:** no task reaches GitHub, a registry or a server. The check step's shell is tested
  against a temporary Git repository and a fake `.env` (as `workflow/__fixtures__/sh.ts` does for
  other steps). T7714 is the only live step.
- **Unchanged elsewhere:** in wave 1, every snapshot and `markers/__snapshots__/revisions.txt`
  stays byte for byte (SC-7701). From wave 2 on, a task that changes a rendered output bumps its
  template revision in `TEMPLATE_REVISIONS` and records `revisions.txt` again, and says so in its
  report.
- **Scope:** build only what Accept asks for. Report anything else as a finding.
- **Shared files:** only T7701 edits `packages/plan-schema` (AGENTS.md: the issue comes first).
- **Never edit:** `tasks.md`, `specs/**`, root configuration, a `package.json`'s dependencies or the
  lockfile. No new dependency is needed.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites run at once.
- **Worktrees:** each task gets its own worktree from its dependency's branch. Commit with the
  Co-Authored-By trailer.

**Parallel lanes:**
- Wave 1: T7701, then T7702 and T7703 in parallel, with T7704 beside them.
- Wave 2: T7715 and T7705 in parallel; T7706 only if T7715 falls back to (a); then T7707, then
  T7708, with T7709 beside them.
- Wave 3: T7710, then T7711, with T7712 beside them.

## Wave 1: the plan's skip list (shared, its own pull request, merged first)

- [x] T7701 (shared: plan-schema) `cicd.skipPaths`
  - **Owns:**
    - in `packages/plan-schema/src/plan.ts`, only the `cicd` block and `checkCicd`;
    - a new `packages/plan-schema/src/skip-paths.test.ts`;
    - `packages/plan-schema/schemas/plan.schema.json` (generated).
  - **Reads:** design 1; FR-7701, FR-7702; `RepoPathSchema` and `cleanRepoPath` in `enums.ts`;
    `checkCicd`'s other refusals as the message style.
  - **Depends:** the `[077]` issue for the shared file (the lead opens it).
  - **Accept:**
    - `skipPaths: z.array(SkipPathSchema).max(100).optional()` in `cicd`, with TSDoc: GitHub
      `on.push.paths` patterns from the repository root, also for an app in a sub-folder, each
      written as `!<pattern>` before the deploy's own paths;
    - a test for each refusal (empty, leading `!`, leading `/`, `..` as a whole segment,
      101 entries), each message saying what to change. `docs/..md` and `a..b/c` are accepted,
      because neither holds a `..` segment;
    - accepted as written, never normalized: `docs/**`, `*.md`, `**/*.md`,
      `.github/ISSUE_TEMPLATE/**`, `.dockerignore`;
    - a non-empty list refused with `cicd.provider` `gitlab-ci`, `azure-pipelines` and
      `bitbucket-pipelines`, each message naming the platform and saying the list works only on
      GitHub Actions and Forgejo or Gitea Actions (the lead, Q3); accepted with GitHub, Forgejo and
      Gitea Actions. An empty list is accepted everywhere;
    - `plan.schema.json` regenerated, with `json-schema.test.ts` passing; every existing fixture
      parses as before.
  - **Verify:** `pnpm --filter @opscrew/plan-schema gen:schemas && pnpm turbo run typecheck --filter=@opscrew/plan-schema && pnpm --filter @opscrew/plan-schema exec vitest run src/skip-paths.test.ts src/json-schema.test.ts src/cicd.test.ts src/schemas.test.ts`.
  - **Effort:** medium.

- [x] T7702 The skip entries in every push filter
  - **Owns:** `packages/iac-templates/src/workflow/paths.ts` and `paths.test.ts`.
  - **Reads:** design 1; FR-7703, FR-7704, FR-7705; plan "What the code does today" (the callers);
    research R1.
  - **Depends:** T7701.
  - **Accept:**
    - for a root app, the `!<entry>` lines come after the other apps' folders and before
      `always`; for a sub-folder app, after `inFolder(own)` and before `always`. The recovery
      copy stays last. One test for each case, and one with `.github/ISSUE_TEMPLATE/**` and
      `.dockerignore` as entries;
    - SC-7702: with `skipPaths: ["**"]`, every `always` entry and the recovery copy come after the
      last negation, in the rendered workflow of each caller: servers, Portainer, Cloudflare
      Workers, GitHub Pages, a hosting panel, an SFTP-only host, a Forgejo workflow, a
      non-prod environment, and the preview's `pull_request.paths`;
    - each entry is written through `JSON.stringify`, so `!*.md` is quoted;
    - SC-7701: with the field missing and with `[]`, `revisions.test.ts` and every snapshot pass
      unchanged (no `-u`).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/paths.test.ts src/markers/revisions.test.ts src/workflow/preview.test.ts src/workflow/environments.test.ts`.
  - **Effort:** medium.

- [x] T7703 Design keeps the skip list, and a new environment starts with prod's
  - **Owns:** in `packages/agents/src/design/run.ts`, only the `cicd` object of
    `keepPlanSettings` and the `cicd` line of `environmentNames`; two tests in
    `packages/agents/src/design/run.test.ts`.
  - **Reads:** design 1; FR-7706; the "keeps the recorded version and the user's plan.yaml
    settings on later designs" test.
  - **Depends:** T7701 (in parallel with T7702).
  - **Accept:**
    - a plan written with `cicd.skipPaths: ["docs/**", "*.md"]` keeps it, in order, after a
      second `runDesign`;
    - a plan without it gets no `skipPaths` key, so its plan.yaml doesn't change;
    - (the lead, Q4) `opscrew env add`'s design of a new environment copies prod's
      `cicd.skipPaths` into the new plan; a later design of that environment keeps its own list,
      also after prod's changes (a test).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/design/run.test.ts`.
  - **Effort:** medium.

- [x] T7704 The guide's skip-list section
  - **Owns:** `docs/guide/when-deploys-run.md`.
  - **Reads:** FR-7707; research R1; the page as it is.
  - **Depends:** T7701 (beside T7702 and T7703).
  - **Accept:**
    - a "Skip paths that don't change your app" section with a YAML example of
      `cicd.skipPaths` listing `docs/**`, `specs/**`, `*.md` and `.github/ISSUE_TEMPLATE/**`;
    - it says that:
      - each entry is a GitHub path pattern from the repository root, also for an app in a
        folder;
      - `*` stays inside one folder and `**` crosses folders;
      - OpsCrew adds the `!`;
      - the deploy's own files still deploy;
      - a later `opscrew design` keeps the list;
      - each environment's plan has its own list, and `opscrew env add` starts it with prod's;
      - `opscrew provision` rewrites the workflow;
    - a warning that a path the app's image reads must not be listed (its change would wait for
      the next deploy), and that Markdown can be the app's public content (docs sites, blogs,
      CMS content);
    - a note that GitLab, Azure and Bitbucket pipelines don't take the list;
    - (the lead, Q5) a note that a docs-only push no longer rebuilds the image, so a floating base
      image tag (such as `node:22` without a digest) is refreshed only by the next code push or
      a run of the deploy workflow by hand;
    - the "Pushes with many files" section corrected from 300 to 3,000 files (GitHub Docs,
      workflow syntax, "Git diff comparisons", read 2026-12-09).
  - **Verify:** `pnpm lint && pnpm --filter opscrew exec vitest run src/shared-prose.test.ts`.
  - **Effort:** medium.

## Wave 2: changed since the running version, server targets (one pull request)

- [x] T7715 The running commit from the label's provenance (decides (b) or (a))
  - **Owns:** a new `packages/iac-templates/src/workflow/running-commit.ts` and
    `running-commit.test.ts`, a recorded fixture under
    `packages/iac-templates/src/workflow/__fixtures__/provenance/`. It writes the text of a new
    research section, "R5. The label's provenance", in its report, and the lead commits it to
    `research.md` (tasks never edit `specs/**`).
  - **Reads:** plan design 2 and "The lead's decisions" Q1; `labelJob` (`workflow/jobs.ts:305`);
    the seal and final builds (`workflow/build.ts:459-485`, `finalBuild`); research R4.
  - **Depends:** wave 1 merged (in parallel with T7705).
  - **Accept:**
    - **R5, official sources only** (Docker's buildx docs on provenance attestations and on
      `imagetools inspect --format`, and GitHub's docs on GHCR attestations), or a real
      `docker buildx imagetools inspect --format '{{json .Provenance}}'` output from an image
      OpsCrew built (no secret, account or address in it). It names the exact field that holds the
      source commit, for each builder (generated and own Dockerfile, Railpack, buildpacks with
      the seal) and for an image without the seal build, and says whether Forgejo's and Gitea's
      registries keep the attestation;
    - **(b) confirmed:** `readRunningCommit` renders the step that reads `<image>:opscrew-<env>`
      and prints the commit and the digest, tested with the recorded fixture through a fake
      `docker` on `PATH`. Every unknown case prints nothing: no label, no provenance, no
      revision, a malformed revision, a registry error. One test each. R5 ends "Decision: (b)",
      and T7706 is dropped;
    - **(b) not confirmed:** R5 says what is missing and ends "Decision: (a), `APP_COMMIT` in
      `.env`". T7706 runs, and T7709 writes the double-review cost into the guide;
    - the report holds R5 in full, so the lead can commit it and tick or drop T7706.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/running-commit.test.ts`.
  - **Effort:** high.

- [x] T7705 The `.dockerignore` matcher
  - **Owns:** a new `packages/iac-templates/src/workflow/ignore.ts` and `ignore.test.ts`.
  - **Reads:** design 3; FR-7710; research R2, R3.
  - **Depends:** wave 1 merged.
  - **Accept:**
    - `dockerIgnoreRules(text, context)` returns ordered `{ re, exclude }` rules rooted at the
      repository, or `undefined` when any line can't be translated exactly;
    - Docker's rules: `#` comments in column 1, blank lines, trimmed whitespace, `!` exceptions,
      leading and trailing `/` dropped, `filepath.Clean`, and a match also covering every path
      below it;
    - a table test that runs each rule's regular expression (as `awk` gets it, POSIX ERE) over
      sample paths: Docker's documented examples (`*/temp*`, `*/*/temp*`, `temp?`, `**/*.go`,
      `*.md` then `!README.md`), `cache` and `cache/` alike (Railpack's note), and a context of
      `.` and of `apps/web`;
    - `undefined` for `\` escapes, an unterminated `[`, and a class range whose ends are unclear;
    - `imageRules(plan, ignore, railpack)`: the context include, then the ignore file's rules,
      then the Dockerfile and the ignore file included again. Only the context include for
      buildpacks, for a Railpack app with `railpack.json`, and for `undefined`.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/ignore.test.ts`.
  - **Effort:** high.

- [ ] ~~T7706~~ Dropped: T7715 decided (b) (research R5, 2026-12-10). (only if T7715 decides (a)) The record: `APP_COMMIT` in `.env`
  - **Owns:**
    - in `packages/iac-templates/src/workflow/agent.ts`, `WRITE_ENV_WITH_IDS`;
    - in `packages/iac-templates/src/workflow/switch.ts`, `writeEnvKeepingExisting`,
      `WRITE_ENV`, `writeEnvFor` and the rollback's restore at `:3037-3040`;
    - in `packages/iac-templates/src/workflow/index.ts`, the deploy steps' `APP_COMMIT` env line
      and a `readCommit` beside `readRunning`;
    - their tests and the snapshots and `revisions.txt` lines they change (`deploy-steps` and
      `gha-deploy` revisions bumped).
  - **Reads:** design 2; FR-7708; research R4.
  - **Depends:** T7715's decision (a).
  - **Accept:**
    - shell tests on a fake `.env`: a built deploy writes `APP_COMMIT=<sha>` beside `APP_IMAGE`
      and keeps `OPSCREW_DEPLOY_UID`, `OPSCREW_DEPLOY_GID` and `OPSCREW_PRIVATE_IPV4`;
    - an empty or malformed `APP_COMMIT` drops the key;
    - `.env.previous` keeps the earlier one;
    - the start script's rollback restores `.env.previous`'s `APP_COMMIT`, or drops the key;
    - a rollback or move dispatch with a digest writes no `APP_COMMIT`;
    - the agent and non-agent variants, several servers, and localhost.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/switch.test.ts src/workflow/agent.test.ts src/workflow/rollback.test.ts src/workflow/servers.test.ts src/markers/revisions.test.ts`.
  - **Effort:** high.

- [x] T7707 The ignore file in the render context
  - **Owns:**
    - in `packages/iac-templates/src/types.ts`, only the new `buildIgnore` and `railpackConfig`
      fields of `RenderContext`;
    - `packages/agents/src/provision/render.ts` and `render.test.ts`;
    - in `agents/src/retarget/{session,site-session}.ts`, `agents/src/rollback/local.ts` and
      `agents/src/localhost/stack.ts`, only the lines that build the context, through one helper
      in `render.ts`.
  - **Reads:** design 3 ("The ignore file is read once"); FR-7710, FR-7711.
  - **Depends:** T7705.
  - **Accept:**
    - the helper reads `<Dockerfile>.dockerignore`, else `<context>/.dockerignore`, and
      `<context>/railpack.json`, through the injected fs, and gives the SHA-256 (or `absent`)
      and the text;
    - nothing for a serverless or hosting target;
    - every caller that renders a server workflow passes the same context, so a provision render
      and a retarget render of one plan give identical workflows (a test);
    - the ignore file's text never reaches a log or the reporter.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents --filter=@opscrew/iac-templates && pnpm --filter @opscrew/agents exec vitest run src/provision/render.test.ts src/retarget src/localhost`.
  - **Effort:** medium.

- [x] T7708 The `changes` job
  - **Owns:**
    - a new `packages/iac-templates/src/workflow/changes.ts` and `changes.test.ts`;
    - in `workflow/index.ts`, only the job list and the `build` job's `needs` and `if`;
    - in `workflow/build.ts`, `buildReads` (the ignore file added) and the build condition;
    - `workflow/jobs.ts` conditions where a job must be skipped after `skip`;
    - `markers/index.ts` `TEMPLATE_REVISIONS`, `revisions.txt` and the workflow snapshots it
      changes.
  - **Reads:** design 2, 3, 4; FR-7709-FR-7712; T7715's R5 decision; with (a), plan "Reaching
    the server" and `outgoingStep` (`index.ts:1599`) as the shape of a step that reads the
    running version.
  - **Depends:** T7715, T7707, and T7706 only under (a).
  - **Accept:**
    - **From T7715's report:** `readRunningCommit` has no registry login, so the `changes` job puts
      the same `GHCR_LOGIN` step before it that `labelJob` uses (Forgejo and Gitea through their
      existing `ghcr.io` substitution);
    - **From T7705's report (the lead, 2026-12-10):** the check step gives awk the image rules as
      data (a file or stdin), never through `awk -v` or the program text, because a `^` in a path
      is written `\^`; and it runs awk under a UTF-8 locale (`LC_ALL=C.UTF-8`, falling back to C
      with a note in the summary), so Docker's `?` matches one character, not one byte;
    - **The job:** on `push` only, after `branch`; checkout at depth 1; outputs `decision`,
      `image` and the running digest. With (b): the build job's runner, `contents: read` and
      `packages: read`, no `environment:`, the running commit from T7715's reader, and also in
      Portainer's workflow. With (a): the deploy job's runner, `environment:`, `connect` steps and
      `Reach`, and `contents: read`;
    - **The shell**, tested against a temporary Git repository and a fake `.env`. Each case below
      gives `deploy`, with its own `reason`:
      - no record, a malformed record, an unreachable registry or server (the read fails);
      - a commit the remote doesn't have;
      - a changed ignore file or `railpack.json`;
      - an image input changed: one case each for a context file, the Dockerfile, the ignore file
        and `!README.md` after `*.md`;
      - a deploy read changed: the compose file, the recovery copy, the workflow file;
    - The shell gives `skip` when only ignored files changed, and when the diff is empty;
    - **The graph** (SC-7704), a test over the parsed workflow:
      - after `skip`, `build`, `verify`, `deploy`, `label`, deploy tags, the outside check,
        retention and release records are all skipped;
      - after `deploy`, or after a failed `changes` job, the graph equals today's (only the new
        `needs`);
      - a `workflow_dispatch`, a promoted environment, a hosting account, Workers and Pages have
        no `changes` job, and neither has Portainer under (a) (snapshot).
    - **SC-7705:** the top-level permissions and every existing job's permissions are unchanged,
      and the new job holds only `contents: read` and, with (b), `packages: read` (a test);
    - **The summary:** the skip summary names the running commit, the count and up to 20 paths,
      and nothing else read from the registry or `.env`;
    - **`buildReads`:** it includes the ignore file for Dockerfile and Railpack builds.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/changes.test.ts src/workflow/job-graph.test.ts src/workflow/paths.test.ts src/workflow/runtime-workflow.test.ts src/workflow/tunnel-workflow.test.ts src/workflow/runner-machine.test.ts src/workflow/forgejo-gitea.test.ts src/markers/revisions.test.ts`.
  - **Effort:** xhigh.

- [x] T7709 The guide: changed since the running version
  - **Owns:** `docs/guide/when-deploys-run.md` (a new section after the skip list).
  - **Reads:** FR-7715; plan "Targets"; spec US2.
  - **Depends:** T7708's design (beside it).
  - **Accept:**
    - a "Pushes that change nothing your app uses" section: the server keeps the commit it runs;
      a push compares with it over what the image and the deploy read; `.dockerignore` decides
      for Dockerfile and Railpack builds; buildpacks and a `railpack.json` never skip;
    - every case that always deploys, each in one line;
    - the targets it covers and the ones that always deploy fully;
    - under (a) only: that an environment with required reviewers asks for review twice per run,
      once to read the running commit and once to deploy;
    - where to read why a run skipped (its summary);
    - how to force a deploy (run the workflow by hand).
  - **Verify:** `pnpm lint && pnpm --filter opscrew exec vitest run src/shared-prose.test.ts`.
  - **Effort:** medium.

## Wave 3: the values-only rollout (stacked on wave 2)

- [x] T7710 The `values_only` dispatch input
  - **Owns:**
    - in `packages/iac-templates/src/workflow/shared.ts`, `imageDispatch`, `DEPLOYS_DIGEST` and
      the image expression;
    - `workflow/changes.ts` and its test;
    - in `workflow/jobs.ts`, the deploy job's `APP_COMMIT` and its mode;
    - `TEMPLATE_REVISIONS`, `revisions.txt` and the snapshots it changes.
  - **Reads:** design 5; FR-7713; `ROLLBACK_INPUTS`, `CANARY_INPUTS`, the `verify` job.
  - **Depends:** T7708.
  - **Accept:**
    - `values_only` (boolean, default false) on a server workflow that follows a branch, and not
      on Portainer's or a promoted one's;
    - **with it, image `same`:** `changes` outputs the running digest (the label's with (b),
      `APP_IMAGE`'s with (a)) and commit. `build` is skipped, `verify` checks the digest as for a
      rollback, and `deploy` runs in `deploy` mode (with (a), with that `APP_COMMIT`), with the
      same health check and the same rollback (SC-7706, a job-graph test);
    - **with it, image `changed`, no record, a missing commit or a malformed digest:** a full
      build and deploy (one test each);
    - without it, a dispatch behaves as today.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/changes.test.ts src/workflow/job-graph.test.ts src/workflow/rollback.test.ts src/markers/revisions.test.ts`.
  - **Effort:** high.

- [x] T7711 `values set --redeploy` asks for the values-only rollout
  - **Owns:** `packages/agents/src/values/index.ts` and `index.test.ts`.
  - **Reads:** design 6; FR-7714; `isBuildValue`; the dispatch at `:470` and the other platforms'
    copy at `:570-632`.
  - **Depends:** T7710.
  - **Accept:**
    - **the dispatch:** `{ values_only: "true" }` on GitHub, and `{}` when a set or unset name
      is a build value;
    - **an older workflow:** a 422 refusal of the input leads to a second dispatch with `{}` and
      the "older workflow, run `opscrew provision`" line;
    - **the texts:** the approval text, and the "next deploy" hint in both copies, as design 6
      gives them;
    - **the hint no longer promises that a push deploys** (#290's review, N5): once wave 2
      ships, a push that changes nothing the app uses skips. "At its next deploy: a push to
      <branch>" becomes a push that changes the app, or `--redeploy` (one test per copy). Wave 3
      ships in the same release as wave 2;
    - **unchanged:** the other platforms' pipeline trigger and the promoted-environment refusal.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/values`.
  - **Effort:** medium.

- [x] T7712 The guide: the values-only rollout
  - **Owns:** `docs/guide/environments.md` (the "When the app gets them" item near line 279 only).
  - **Reads:** FR-7715; design 5, 6.
  - **Depends:** T7710's design (beside T7711).
  - **Accept:** `--redeploy` reuses the running image when the code hasn't changed since it was
    built, rolls out the values with the same health check and rollback, and builds a new image
    when the code or a build value changed. Server targets on GitHub only.
  - **Verify:** `pnpm lint && pnpm --filter opscrew exec vitest run src/shared-prose.test.ts`.
  - **Effort:** medium.

## Wave 3b: `workflows update` (stacked on wave 1, its own pull request, first after 078)

- [x] T7716 `opscrew workflows update`
  - **Owns:** in `packages/cli/src/commands/workflows.ts`, the `update` subcommand, and
    `workflows.test.ts`; a new `packages/agents/src/provision/workflows-update.ts` and its test;
    in `packages/agents/src/index.ts`, its export; (shared, approved by the lead in design 7) in
    `packages/plan-schema/src/plan.ts`, the optional `deployment.provisionedPlanSha256`, with
    `plan.schema.json` regenerated and `json-schema.test.ts` passing; in provision, the lines that
    write it on a successful run that isn't plan-only, beside `lastPlanHash`; in
    `provision/render.ts`, an offline render-context helper that `deploymentPreviewContext` is
    built on, and its test; `docs/guide/workflow-updates.md` (a new
    section) and, in `docs/guide/when-deploys-run.md`, the two "Run `npx opscrew provision`"
    lines, which name the new command.
  - **Reads:** plan design 7; FR-7716; provision's `repo-write` step and the code that renders its
    files; how `retarget` and `rollback/local.ts` render workflows without applying; what the
    last provision records about the plan it applied.
  - **Depends:** wave 1 (merged).
  - **Accept:**
    - **the record:** provision writes `provisionedPlanSha256` (a test), a plan-only run doesn't,
      and the hash ignores the records, `cicd.skipPaths` and `app.sharedPaths` (a test each);
    - **identical files:** for a server target with a GitHub workflow and with a Forgejo workflow,
      the update writes the same bytes provision writes for one plan (a test each);
    - **other targets:** Portainer, a hosting account, Workers and Pages refuse, naming
      `npx opscrew provision`;
    - **nothing else:** a test with every infrastructure, provider, SSH and GitHub-settings fake
      set to throw shows none is called; only the `repo-write` approval and the pull request run;
    - **the approval:** the same record, file states and `--yes` rules as provision's;
    - **the refusals:** never provisioned (no record); a plan changed outside `cicd.skipPaths` and
      `app.sharedPaths`; a managed cloud target. Each a plain message naming `npx opscrew
      provision`, with the refused exit code;
    - **nothing to do:** when every file is already current, it says so and opens no pull request;
    - **the pull request body:** says that merging it deploys the same code once, and that
      `[skip ci]` in the merge commit's message skips that run;
    - **the guide:** the command, what it touches and what it refuses.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/plan-schema --filter=@opscrew/agents --filter=opscrew && pnpm --filter @opscrew/plan-schema exec vitest run && pnpm --filter @opscrew/agents exec vitest run src/provision/workflows-update.test.ts src/provision/render.test.ts && pnpm --filter opscrew exec vitest run src/commands/workflows.test.ts src/shared-prose.test.ts && pnpm lint`.
  - **Effort:** high.

## Wave 3c: two rollback fixes found in #296's re-review (one pull request, before the gate)

Both bugs predate 077 but sit in the paths wave 3 now runs a values-only rollout through, so they
are 077's to fix (moved here from #298 and #299 under the found-bug rule in `AGENTS.md`).

- [x] T7717 A rollback leaves an inactive web copy stopped
  - **Owns:** in `packages/iac-templates/src/workflow/switch.ts`, the copy rollback's switch-back;
    its tests; `TEMPLATE_REVISIONS`, `revisions.txt` and the snapshots it changes.
  - **Reads:** ADR 0042 (edge autoscaling); `switchCopyApp`; #296's L3 (inactive copies marked
    switched).
  - **Accept:**
    - **the bug:** on a server with edge autoscaling, the rollback of an inactive copy
      (`MODE=inactive`) runs `up -d`, so a copy created stopped (`up --no-start`) starts and
      takes the memory the autoscaler expects to be free;
    - **the fix:** the rollback of an inactive copy recreates it on the values it goes back to and
      leaves it created and stopped (`up --no-start`); an active copy is rolled back as today;
    - **tests:** an inactive copy after a full rollback and after a values-only rollback is
      created and not started; an active one starts (the rendered script, one test each).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/iac-templates && pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/switch.test.ts src/workflow/rollback.test.ts src/markers/revisions.test.ts`.
  - **Effort:** high.

- [x] T7718 A step that fails before the start leaves the values as they were
  - **Owns:** in `packages/iac-templates/src/workflow/index.ts`, the upload step; in `switch.ts`,
    the copies' pre-pull and services steps (`appEnvWrite`); in `index.ts`, `rollbackStep` and its
    `if:` (widened by the lead, 2026-12-11); `AFFECTED_REVISIONS`; their tests; `TEMPLATE_REVISIONS`,
    `revisions.txt` and the snapshots it changes.
  - **Reads:** #296's `restore_values`; constitution IV; `SECURITY.md` (a private advisory
    tracks it).
  - **Accept:**
    - **the bug:** these steps write the new `app.env` and `mask.re`; when the step then fails
      before any start, no rollback runs, so the running containers keep the old values while
      `mask.re` lists only the new ones, and the next upload saves the never-run values as
      `app.env.previous`;
    - **the fix:** a failure after the write and before the start puts `app.env` and `mask.re`
      back as they were, the way `restore_values` does, on the app server and on each copy;
    - **tests:** a failure injected after the write leaves `app.env` byte-identical to before,
      and `mask.re` the union of the kept and current values (so the running containers' values
      and the new ones both stay masked), on the app server and on a copy; a step that succeeds
      writes them as today (#331's review, the lead, 2026-12-12).
    - **an earlier step that succeeded** (the lead, 2026-12-11): a pre-start step keeps its
      copy of the values on success; when a later step fails before the start, the rollback step
      puts the values back on every server that holds a copy. The guarded steps only keep; the
      rollback step is the one put-back. Each start and copy switch removes its own copy in the
      chain that marks the switch; a canary or move-waiting start keeps it, and a later run that
      fails before its keep only warns about it (accepted). A test: web-2's pre-pull succeeds,
      web-3's fails, both servers end with their old files;
    - **renamed step scripts** (#331's re-review, F1): the step ids rename moved step scripts, and
      the old file stays in users' repositories, so `workflows check` checks only the step scripts
      a workflow references (`workflowStepPaths`), plus every workflow file. Owns adds
      `packages/agents/src/workflows/check.ts` and its test;
    - **only this run's copy** (the lead, 2026-12-12): the kept copy carries its run
      (`$GITHUB_RUN_ID.${GITHUB_RUN_ATTEMPT:-1}`), and a rollback puts back only its own run's
      copy. Another run's copy is left alone, with a warning. Tests: a later run that fails before
      its start leaves an earlier run's copy alone, and so does a second attempt of the same run;
      a runner without `GITHUB_RUN_ATTEMPT` still uploads and rolls back;
    - **`AFFECTED_REVISIONS`** lists the templates before this fix (`gha-deploy` ≤ 6,
      `deploy-steps` ≤ 7, `forgejo-gitea-deploy` ≤ 8), for the advisory the release publishes.
      076 wave 3 and #283 took the revisions in between, and the wave's own fix rounds used some
      that never shipped, so the fix ships at 7, 8 and 9. The advisory's `id` in `affected.ts` is a
      placeholder (`opscrew-077-values-before-start`); the lead replaces it with the private
      advisory's GHSA id before the 0.2.15 release (#331's review, N2).
  - **Verify:** as T7717.
  - **Effort:** high.

## Wave 4: the gate and the live check

- [ ] T7713 (lead) Review, `/simplify` and the gate
  - **Accept:**
    - each wave is reviewed by an Opus reviewer before its pull request merges;
    - `/simplify` runs over the feature's diff;
    - `pnpm check` is green, then the iac-engine tests;
    - every snapshot and `revisions.txt` change is explained in its pull request.

- [ ] T7714 (Live, the founder's existing server) Docs push, code push, values push
  - **Needs:** the founder's existing server app on GitHub Actions, with no new paid resources.
    No secret or address goes in the pull request or the issue.
  - **Steps:**
    1. Wave 1: add `cicd.skipPaths: ["docs/**"]`, run `opscrew provision`, merge its pull
       request, and push a commit that changes only `docs/`. Expected: no run.
    2. Wave 2: push a commit that changes only a file the `.dockerignore` excludes. Expected: a
       run that skips, with its summary.
    3. Push a code change. Expected: a full deploy, and the next run's `changes` job reads the new
       commit (from the label, or `APP_COMMIT` under (a)).
    4. Wave 3: run `opscrew values set <a plain value> --redeploy`. Expected: no build job, the
       same digest, the new value live.
  - **Accept:** each step's result in `docs/e2e-coverage.md` ("N of M steps"), and fixes as new
    tasks.
