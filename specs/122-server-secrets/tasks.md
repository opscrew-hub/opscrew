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
