# Tasks: Apps without a web process

**Input**: [spec.md](spec.md), [plan.md](plan.md) ("design N."), [research.md](research.md).

**Numbering**: T6801–T6899.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code. Secret-shaped values in
  tests come from `fakeSecret`.
- **Unchanged for a web app:** every existing snapshot and plan fixture stays byte for byte
  (SC-6801). A task that changes one reports it.
- **Scope:** build only what Accept asks; report anything else as a finding.
- **Shared files:** `packages/plan-schema/**` is shared (AGENTS.md). Only T6801 and T6802 edit it,
  and only the files they own. No task changes `packages/contracts` (its fields are already
  optional, research R2).
- **Never edit:** `tasks.md`, `specs/**`, root configuration, a `package.json`'s dependencies or
  the lockfile. No new dependency is needed.
- **No provider names** in code comments, messages or docs that are about every server: the
  registry is the one list.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`.
- **Worktrees:** each task in its own worktree from `main` (T6802 from T6801's branch; T6804 from
  T6803's); commit with the Co-Authored-By trailer.

## Wave 1: the schema and the readers (PR 1)

- [x] T6801 (shared: plan-schema) The field, its rules and the helper
  - **Owns:** `packages/plan-schema/src/health-check.ts` and `health-check.test.ts` (new),
    `packages/plan-schema/src/plan.ts`, `packages/plan-schema/src/declared.ts` and
    `declared.test.ts`, `packages/plan-schema/src/index.ts`,
    `packages/plan-schema/schemas/plan.schema.json` and `declared.schema.json` (generated),
    a fixture plan in `packages/plan-schema/src/__fixtures__/` (new file).
  - **Reads:** design 1; research R1, Q1, Q2, Q6; `placement.ts` (`onOneServer`, `TARGET_NAMES`),
    `components.ts` (`CommandLineSchema` use), `declared.ts` (`byDesign`, `asInPlan`).
  - **Depends:** none.
  - **Accept:**
    - tests first, one per rule: FR-6801's shape (`process`, `command` with a one-line command, a
      two-line command refused); FR-6802 (neither, both, `healthPath` without `port`); every
      refusal of FR-6803 with its message, one fixture per refused target kind and setting;
      `healthPath` filled with `/health` only when `port` is set;
    - `webProcessOf` and `requireWebProcess` (design 1) with tests;
    - FR-6805: a fragment with `healthCheck` parses; with `port`, `healthPath` or `maxBodyMb` it is
      refused with design 1's message;
    - `pnpm --filter @opscrew/plan-schema gen:schemas` output committed; the schema test that
      fails on a stale file passes;
    - every existing plan-schema test passes unchanged.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema`.
  - **Effort:** high.

- [x] T6802 Every reader through the helper
  - **Owns:** only the lines that read `app.port` or `app.healthPath` (or call `healthPath(plan)`)
    in `packages/iac-templates/src/**`, `packages/agents/src/**`,
    `packages/providers/*/src/**`, `packages/connectors/cloudflare/src/**`,
    `packages/cli/test/live/**`; `packages/iac-templates/src/workflow/shared.ts` (`healthPath`).
  - **Reads:** design 2; research R2; T6801's `requireWebProcess`.
  - **Depends:** T6801 (stacked on its branch, same pull request).
  - **Accept:**
    - every reader the type checker flags after T6801 calls `requireWebProcess(plan, "<what>")`
      (`<what>` names the feature in a few words, such as "the Portainer stack") or, where the
      plan is already narrowed, `webProcessOf`;
    - no behaviour, output or snapshot changes: the whole suite passes unchanged;
    - one test per package that a plan without a web process reaching one refused path (the
      Portainer stack, the hosting release, a managed-cloud render) throws `INTERNAL` with the
      message.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates --filter=@opscrew/agents --filter=@opscrew/connector-cloudflare --filter=./packages/providers/*`,
    then `pnpm check` once (the engine tests after the rest).
  - **Effort:** medium.

## Wave 2: the deploy path (PR 2)

- [x] T6803 The Compose file and the runtime files
  - **Owns:** `packages/iac-templates/src/runtime/{index,healthcheck,components}.ts` and their
    tests, a new `packages/iac-templates/src/runtime/no-web.test.ts`,
    `packages/iac-templates/src/render.ts` and `render.test.ts`,
    `packages/iac-templates/src/__fixtures__/plans.ts` (two fixtures: `process` and `command`).
  - **Reads:** design 3; research R3, R9, Q3; `oneOffStart`, `renderProcesses`.
  - **Depends:** T6802.
  - **Accept:**
    - FR-6806 and SC-6803 on both fixtures (snapshots of `compose.yaml` and the runtime file list);
    - the `command` health check for plain words, for a command that needs a shell, and through
      the Buildpacks launcher;
    - an extra server's Compose file of such a plan has no `app-proxy`;
    - a web fixture's files unchanged.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`.
  - **Effort:** high.

- [x] T6804 The start script, the rollback and the workflows
  - **Owns:** `packages/iac-templates/src/workflow/{switch,snapshot-script,index,gitlab,bitbucket-pipelines,azure-pipelines,forgejo-gitea,edge-check}.ts`
    and their tests, a new `packages/iac-templates/src/workflow/no-web.test.ts` and
    `no-web.docker.test.ts`, `packages/iac-templates/src/runbook/**`.
  - **Reads:** design 4–5; research R3, Q3; T6803's fixtures.
  - **Depends:** T6803.
  - **Accept:**
    - FR-6807, FR-6808 and FR-6809 as snapshots of the start, rollback and hold scripts and of each
      CI provider's file for both fixtures;
    - the Docker test (`OPSCREW_DOCKER_TESTS=1`) runs the start script on a throwaway Compose
      project with a small image: a process that keeps running passes; one that exits fails and
      the rollback starts the previous image; a command that fails the health check fails with
      its message; a site file left from a web deploy is removed and the edge reloads;
    - the runbook of such a plan names no URL.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`, and once
    `OPSCREW_DOCKER_TESTS=1 pnpm --filter @opscrew/iac-templates exec vitest run src/workflow/no-web.docker.test.ts`.
  - **Effort:** xhigh.

## Wave 3: verify, status and the server operations (PR 3)

- [x] T6805 verify, status, the waits and the refusals
  - **Owns:** `packages/agents/src/verify/{run,checks}.ts` and a new `verify/process.ts` with its
    test, `packages/agents/src/status/{components,run}.ts` and their tests,
    `packages/agents/src/retarget/server-ops.ts`, `retarget/run.ts`, `move/window.ts`,
    `replica/promote.ts`, `snapshot/drill-core.ts`, `packages/agents/src/dns/run.ts`, and their
    tests.
  - **Reads:** design 6–7; research R4, Q4, L3.
  - **Depends:** T6802 (in parallel with T6804).
  - **Accept:**
    - FR-6810 with a fake shell: running passes; exited, restarting and (with `command`) unhealthy
      fail with what to do; a restart count above 0 warns; the skipped checks give one reason; a
      pass sets `firstDeployAt` and no URL;
    - FR-6811's component lines (a snapshot), with and without `command`;
    - FR-6812: `waitAppReady` for both kinds and for a web app (unchanged), used by the move and
      the promotion; `retarget` and `dns` refuse with their messages before any change.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents`.
  - **Effort:** high.

## Wave 4: design and the interview (PR 4, after #140 merges)

- [x] T6806 Design writes a plan without a web process
  - **Owns:** `packages/agents/src/design/{plan,run,kept-edits,code-changes,sizing,serverless}.ts`
    and their tests, `packages/agents/src/declared/**`, `packages/agents/src/{aws,azure,gcp}/design.ts`,
    `packages/agents/src/environments/shared-parts.ts`, a new
    `packages/agents/src/design/no-web.test.ts`.
  - **Reads:** design 8; research R5, Q5, Q6; #140's `declaredForTarget`.
  - **Depends:** T6801, PR #140 merged.
  - **Accept:**
    - FR-6813's design part on three fixtures: a fragment with `healthCheck` (each kind), a
      previous plan with `healthCheck` (kept), and a repository whose facts say `appKind: worker`;
    - the override line for a fragment that turned off a detected port ("Used app.healthCheck from
      opscrew/declared.yaml; analyze found port 3000.");
    - a fragment with `healthCheck` on a refused target stops design with the reason (never "not
      used");
    - managed-cloud and server-less designs refuse it; a web repository's design unchanged.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents`.
  - **Effort:** xhigh.

- [x] T6807 The interview
  - **Owns:** `packages/agents/src/interview/{questions,run,own-server}.ts` and their tests.
  - **Reads:** design 8; research R5.
  - **Depends:** T6806.
  - **Accept:** for facts or a fragment without a web process, no `domain`, `dnsProvider` or own
    server serving question; the target question offers only FR-6803's targets and names why the
    others don't fit; a web app's questions unchanged.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents`.
  - **Effort:** medium.

## Wave 5: docs and the end (PR 5)

- [x] T6808 (lead) Docs
  - **Owns:** `docs/guide/apps-without-web.md` (new), `docs/guide/index.md`,
    `docs/guide/when-a-deploy-fails.md`, `docs/guide/declared-app.md`.
  - **Accept:** FR-6814; both checks with a declared and a plan example; the supported targets
    described without provider names; what is left out and why; never a secret in the command.

- [ ] T6809 (lead) Review, `/simplify` and the gate
  - **Accept:** `pnpm check` green; a live pass on one created server with a small bot image
    (process check, then a failing command check and its rollback), steps written in the pull
    request for the founder, its row in `docs/e2e-coverage.md`.
