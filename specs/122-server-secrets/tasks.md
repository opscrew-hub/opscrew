# Tasks: Deploy secrets that stay on the app's own server (122)

One pull request, `claude/122-server-secrets`, for 0.2.19. Part A is T12201 to T12203, part B the rest.

**The lead's decisions (2027-01-01):** D1 to D9 of [plan.md](plan.md) as recommended. 122 is merged first. It is released
without 123 only with "What it stops, and what it doesn't" (spec) shown in the plan's approval, design's summary and the
guide. `runner: none` belongs to 123: nothing here offers it.

- [x] T12201 The setting and its refusals
  - **Owns:** `packages/plan-schema/src/**` (the new value of `environment.secrets`, approved by the lead; its JSON schema),
    `packages/agents/src/**` and `packages/cli/src/commands/env*.ts` where the setting is read, set or refused, with tests.
  - **Accept:** FR-12201 (with `runner: server` only), FR-12202, SC-12204. One function decides whether a plan may use it, and
    every command that renders or writes asks it. One test per refusal, each message naming the way out. Whether a Git
    host can have a server runner comes from its own definition, never from its id.
  - **Effort:** medium.
- [x] T12202 The store and its host plan step
  - **Owns:** `packages/connectors/ssh-host/src/**`, `packages/agents/src/provision/**`, with tests.
  - **Depends:** T12201.
  - **Accept:** FR-12203, FR-12204, SC-12203, D1, D3. A write that stops halfway leaves the old set whole. The plan's hash covers
    the names and the version id, and nothing computed from a value.
  - **Effort:** high.
- [x] T12203 The deploy reads the store
  - **Owns:** `packages/iac-templates/src/**` with tests and snapshots.
  - **Depends:** T12202.
  - **Accept:** FR-12205, FR-12206, SC-12201, D2. The test reads the rendered text of GitHub, GitLab, Forgejo and Gitea pipelines
    (the web app, an app without a web process, a native game) and finds no secret beyond FR-12206's. A missing, damaged
    or incomplete store stops the job before anything changes. A rollback works. The job leaves the version id it read.
  - **Effort:** high.
- [x] T12204 Every writer
  - **Owns:** `packages/agents/src/**` (research R3's list), with tests.
  - **Depends:** T12202.
  - **Accept:** FR-12207, FR-12209, FR-12212, D4. A test lists every caller that writes to a Git host and fails when a new one
    bypasses the seam.
  - **Effort:** high.
- [x] T12205 The agents' tokens
  - **Owns:** `packages/agents/src/**`, `packages/cli/src/**`, with tests.
  - **Depends:** T12204.
  - **Accept:** FR-12208, D8. No value is ever a command-line argument.
  - **Effort:** medium.
- [x] T12206 Moving over and back, and where a secret is
  - **Owns:** `packages/agents/src/**`, `packages/cli/src/**`, with tests.
  - **Depends:** T12203, T12204.
  - **Accept:** FR-12210, FR-12211, FR-12213, SC-12202, D7, D9. Until a deploy has read the store, both the old and the new
    pipeline work.
  - **Effort:** high.
- [x] T12207 The guide
  - **Owns:** `docs/guide/**`, `docs/e2e-coverage.md`.
  - **Depends:** T12206.
  - **Accept:** the page says first what the setting stops and what it doesn't, then how to turn it on, move back and recover a lost
    server.
  - **Effort:** low.
- [ ] T12208 (live, the founder, after the release) A move on a real server with a real Git host
  - **Accept:** the host holds none of the values; a deploy, a values change, a rotation and a rollback work; recorded in
    `docs/e2e-coverage.md`.

## Moves (#774)

One pull request, `claude/774-retarget-server-secrets`. Design: "Moves (#774)" in [plan.md](plan.md). In order, each on the
one before, except T12213, which needs only T12209. Run Vitest with `--maxWorkers=2`, and a test of shell scripts on Linux.

- [x] T12209 A store per side
  - **Owns:** `packages/agents/src/provision/server-secrets*.ts`, `packages/agents/src/shared/secret-dates*.ts`,
    `packages/agents/src/status/server-secrets*.ts`, `packages/agents/src/testing/server-secrets.ts`.
  - **Accept:** D12, and D13's checks as one function that both commands call. The writer works on a shell it is given; without
    one it does what it does today. The old server's version id is kept aside, put back or dropped, and goes through the
    recovery copy. A write cut off before its id was kept is still this computer's. `status` during a move doesn't call
    the old server's set another computer's.
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/provision/server-secrets src/shared/secret-dates src/status`
    and `pnpm turbo run typecheck --filter=@opscrew/agents`.
  - **Effort:** medium.
- [x] T12210 The runner follows the move
  - **Owns:** `packages/connectors/github/src/**` (add and remove a runner's label), `packages/agents/src/runners/**`,
    `packages/agents/src/provision/own*.ts` (a host plan without the runner), `packages/agents/src/retarget/**`.
  - **Accept:** D10, D11, D16, D17, for every app with `runner: server`. A fake GitHub that gives a job to a runner with the
    label shows after each step, and after a stop at each step, which server a push deploys to, and never two. Moves
    between a provider's server and the user's own, both ways; an abort after each part of the deploy step; a second run
    changes nothing. An app with `runner: github` moves as before, byte for byte in its plans and approvals.
  - **Verify:** `pnpm --filter @opscrew/connector-github exec vitest run --maxWorkers=2`,
    `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/runners src/retarget src/provision/own` and
    `pnpm turbo run typecheck --filter=@opscrew/agents --filter=@opscrew/connector-github`.
  - **Effort:** high.
- [x] T12211 `retarget` with the secrets on the server
  - **Owns:** `packages/agents/src/retarget/**`, `packages/agents/src/provision/server-secrets*.ts`.
  - **Accept:** D13, D14, the table's steps and failures, and the refused cases with their way out. In each phase a fake GitHub holds
    no secret but the scheduled check's, and the old server's store is byte for byte as it was until the finish. After an
    abort, `provision` finds its own store and changes nothing. No value in a plan, approval, log or audit entry. The
    off-server copies' login is in the new store, and stays at GitHub for an app that keeps its secrets there.
    The failing test for that login comes first; if it passes on today's code, say so and drop the claim from plan.md.
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/retarget src/provision/server-secrets` and
    `pnpm turbo run typecheck --filter=@opscrew/agents`.
  - **Effort:** high.
- [x] T12212 `retarget --server-lost`
  - **Owns:** `packages/agents/src/retarget/**`.
  - **Accept:** D15, with the secrets on the server and at GitHub. It also works when GitHub no longer lists the lost runner, when the
    machine was set up anew at the same address, and when the old server dies in the middle of a move. Missing values,
    an agent's token among them, are named before anything changes. An abort leaves the plan and the kept version id as
    they were.
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/retarget` and
    `pnpm turbo run typecheck --filter=@opscrew/agents`.
  - **Effort:** medium.
- [x] T12213 `cloudflare move` with the secrets on the server
  - **Owns:** `packages/agents/src/cloudflare-move/**`, `packages/agents/src/provision/server-secrets-writers.test.ts`.
  - **Depends:** T12209.
  - **Accept:** D18 to D22. A run killed right before and right after the store's write recovers to the right account. A
    value set after the last deploy survives the finish. A script approves the store's plan by its hash before the
    window. GitHub gets no secret in any phase. An app with its secrets at GitHub moves as before.
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run --maxWorkers=2 src/cloudflare-move src/provision/server-secrets-writers.test.ts`
    and `pnpm turbo run typecheck --filter=@opscrew/agents`.
  - **Effort:** high.
- [x] T12214 The guide
  - **Owns:** `docs/guide/server-secrets.md`, `docs/guide/retarget.md`, `docs/guide/cloudflare-move.md`, `docs/guide/runners.md`,
    `docs/e2e-coverage.md`.
  - **Depends:** T12210 to T12213.
  - **Accept:** the pages no longer send the user through the Git host, except to Portainer and a managed cloud. They say where
    pushes go during a move, that they may wait, what an abort leaves, and what to do with a lost server.
  - **Verify:** `pnpm lint`.
  - **Effort:** low.
- [ ] T12215 (live, the founder, after the release) A move on real servers
  - **Accept:** a move to a new server, one abort and one `--server-lost`, each with GitHub holding no secret and each push on the
    right server; a label taken off stays off after the runner restarts; a `cloudflare move`. Recorded in
    `docs/e2e-coverage.md`.
