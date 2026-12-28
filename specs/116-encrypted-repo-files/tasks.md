# Tasks: Repositories that keep their sensitive files encrypted (116)

Read `spec.md`, `plan.md` and `research.md` first. One pull request per wave. Test first. Fixtures use values made
in the test, never a secret-shaped literal.

## Wave 1: nothing goes wrong unseen

- [x] T11601 The recogniser
  - **Owns:** `packages/core/src/encrypted-files/**`, `packages/core/src/index.ts`
  - **Accept:** FR-11601, D1, D2. For each tool: a real file's shape, a partly plain one, and a damaged one. A git-crypt
    blob is told from an ordinary binary by its first bytes.
  - **Effort:** high.
- [x] T11602 `scan`
  - **Owns:** `packages/secops/src/{scan,rules,external}/**`
  - **Depends:** T11601
  - **Accept:** FR-11602, SC-11601's half. Findings of external scanners on ciphertext are dropped the same way. No
    existing finding on a plain file is lost.
  - **Effort:** high.
- [x] T11603 `analyze`, `design`, `provision`
  - **Owns:** `packages/detect/src/**`, `packages/agents/src/provision/secrets.ts` and its tests
  - **Depends:** T11601
  - **Accept:** FR-11603, FR-11604.
  - **Effort:** high.
- [x] T11604 `publish`
  - **Owns:** `packages/agents/src/publish/**`
  - **Depends:** T11601
  - **Accept:** FR-11605, SC-11601's other half, over the whole history that is sent.
  - **Effort:** high.
- [x] T11605 Opened files stay away from models and images
  - **Owns:** `packages/core/src/policy.ts`, `packages/agents/src/{analyze,adapt}/**` (what they pass to it),
    `packages/agents/src/design/dockerignore.ts`, `packages/iac-templates/src/docker/**`, and their tests
  - **Depends:** T11601
  - **Accept:** FR-11606, D3, SC-11603.
  - **Effort:** high.
- [x] T11606 The guide: a page on encrypted files, and links from `security.md` and `publish.md`
  - **Depends:** T11602 to T11605
  - **Effort:** medium.

## Wave 2: deploys with SOPS and age

- [ ] T11607 (shared: plan-schema) The setting and its refusals
  - **Accept:** FR-11607, FR-11611's summary line.
  - **Effort:** high.
- [ ] T11608 The runner's key and `sops`
  - **Owns:** `packages/connectors/ssh-host/src/**` (the step), `packages/agents/src/runners/**`
  - **Depends:** T11607
  - **Accept:** FR-11608, D5, D7. A second run keeps the key. The private half never appears in an output.
  - **Effort:** xhigh.
- [ ] T11609 The deploy job
  - **Owns:** `packages/iac-templates/src/workflow/**`
  - **Depends:** T11608
  - **Accept:** FR-11609, D6, D8, SC-11602, SC-11603. A container test runs the real script with a real `sops`.
    A rollback uses the encrypted file of the version it goes back to.
  - **Effort:** xhigh.
- [ ] T11610 `values`, `provision`, status and the guide
  - **Depends:** T11609
  - **Accept:** FR-11610, FR-11611. `docs/e2e-coverage.md` gets the live test's row.
  - **Effort:** high.

## Later, after the release

- [ ] T11611 (live, the founder) A deploy from an encrypted file on a runner of the user's own
