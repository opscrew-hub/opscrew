# Tasks: More kinds of encrypted repository files in deploys (127)

Read `spec.md`, `plan.md` and `research.md` first, then 116's. One pull request, `claude/127-encrypted-files`. Test first.
Fixtures use values and keys made in the test, never a secret-shaped literal. Container tests run on GitHub.

## Wave 1: the values of the app, from any of the five tools

- [x] T12701 (shared: plan-schema) The table of tools, and the setting for all five
  - **Owns:** `packages/core/src/encrypted-files/**`, `packages/plan-schema/src/encrypted-env.ts`,
    `packages/agents/src/design/encrypted-env.ts`, with tests.
  - **Accept:** FR-12701, FR-12705's half in `design`, D10. Every refusal of 116 has a test for each tool.
  - **Effort:** high.
- [x] T12702 The reader
  - **Owns:** `packages/core/src/encrypted-files/read/**`, the script's generator in `packages/iac-templates/src/runtime/`, with
    tests.
  - **Depends:** T12701.
  - **Accept:** D1, D2, FR-12702, SC-12702, SC-12703. A container test decrypts files that the real pinned dotenvx, git-crypt
    and age made, on amd64. Each damaged input fails without printing a part of the plain text.
  - **Effort:** xhigh.
- [x] T12703 The keys on the runner
  - **Owns:** `packages/connectors/ssh-host/src/**` (the step), `packages/agents/src/runners/**`,
    `packages/agents/src/provision/secrets.ts`, with tests.
  - **Depends:** T12702.
  - **Accept:** FR-12703, FR-12706, D3, D5, D6. The plan, its hash, the audit log and every printed line are searched for the
    key in a test. A key that doesn't open the committed file is refused before the approval.
  - **Effort:** xhigh.
- [x] T12704 The deploy and the rollback
  - **Owns:** `packages/iac-templates/src/workflow/**`, with tests and snapshots.
  - **Depends:** T12702, T12703.
  - **Accept:** FR-12704, SC-12701, SC-12706. The real script of each Git host's pipeline that has 116's setting today. Every
    step stays within GitHub's limit.
  - **Effort:** xhigh.

## Wave 2: files that aren't dotenv

- [x] T12705 (shared: plan-schema) The list of files, and the app reads them
  - **Owns:** `packages/plan-schema/src/encrypted-files.ts`, `packages/iac-templates/src/{runtime,workflow}/**`,
    `packages/cli/src/commands/env.ts`, with tests.
  - **Depends:** T12704.
  - **Accept:** FR-12707 to FR-12709, D4, D8, SC-12704. Extra servers, workers, a read-only root, a rollback, and a deploy
    cut off halfway. A path that would hide the app's own files or a mounted volume is refused.
  - **Effort:** xhigh.

## Wave 3: values the image's build needs

- [x] T12706 Build secrets from the encrypted file
  - **Owns:** `packages/iac-templates/src/workflow/build.ts`, `pipeline-shell.ts`, and the builders' Dockerfiles where they mount a
    build secret, with tests.
  - **Depends:** T12704.
  - **Accept:** FR-12710 to FR-12712, D9, SC-12705. A container test looks for the value in every layer, in the history and
    in the provenance.
  - **Effort:** high.

## The rest

- [x] T12707 `status`, `values`, `secure`, `drift` and the guide
  - **Owns:** `packages/agents/src/{status,values,drift}/**`, `packages/mcp-server/src/tools/values.ts`,
    `docs/guide/encrypted-files.md`, `docs/e2e-coverage.md`, `docs/e2e.md`. Left-over texts that name one tool:
    `packages/agents/src/environments/set.ts`, `packages/plan-schema/src/encrypted-env.ts`,
    `packages/agents/src/values/index.ts`, `packages/agents/src/runners/status.ts`.
  - **Depends:** T12705, T12706.
  - **Accept:** FR-12705, FR-12706 and FR-12712 as the user reads them. The guide has the steps for each tool and the
    difference between a runner's own key and a shared one. `status` shows the public half of the GnuPG key a runner
    made, with the command that adds it, as it does an age key's. The guide explains `OPSCREW_APP_ENV_KEY_FILE`: what
    it names for each tool, and that `provision` checks the key against the file.
  - **Effort:** medium.
- [ ] T12708 (live, the founder, after the release) A deploy from a dotenvx file and a git-crypt file on a real runner
  - **Accept:** SC-12701 and SC-12704 on a real server; the result goes in `docs/e2e-coverage.md`.
