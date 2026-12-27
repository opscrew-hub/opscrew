# Tasks: An own server's host key in a job (118)

One pull request, `claude2/118-host-key-in-jobs`. It ships in 0.2.18.

- [ ] T11801 The list and where it comes from
  - **Owns:** `packages/agents/src/shared/**`, `packages/agents/src/index.ts`,
    `packages/cli/src/commands/provision.ts` (`checkApproveFlags`, `addHostKeyOption`),
    `packages/cli/src/commands/retarget.ts` (its own check of the flag), and their tests.
  - **Accept:** FR-11801 and FR-11802. One parser for the flag and the variable, with one test per
    malformed entry; the flag wins over the variable. A plain `SHA256:…` behaves as today everywhere.
  - **Effort:** medium.
- [ ] T11802 Every connection to an own server uses it
  - **Owns:** `packages/agents/src/**` where a caller must pass the values on, with tests.
  - **Depends:** T11801.
  - **Accept:** FR-11803 to FR-11807, SC-11801 to SC-11803. No second place compares host keys. A mismatch,
    a failed login and the variable against a pinned key each leave both files byte-identical.
  - **Effort:** high.
- [ ] T11803 The guide
  - **Owns:** `docs/guide/own-server.md`, `docs/guide/actions-runs.md`, `docs/guide/environments.md`
  - **Depends:** T11802.
  - **Accept:** FR-11808. The example job runs only commands that exist, and says what still needs the
    recovery copy (research R6).
  - **Effort:** low.
- [ ] T11804 (live, the founder, after the release) A job on a hosted runner against an own server
  - **Accept:** `status` with the right fingerprint works and with a wrong one stops; the run is
    recorded in `docs/e2e-coverage.md`.
