# Tasks: Generated workflow security updates

**Input**: [spec.md](spec.md), [plan.md](plan.md) ("design N." for its Design sections),
[research.md](research.md). Issue #124.

**Numbering**: T6101–T6199.

**Rules for every task:**
- **Test first.** Secret-shaped values in tests come from `fakeSecret`.
- **Snapshots:** a marker changes every workflow snapshot's first line. Use the existing
  `pin-snapshots.ts` normalization for pins; a task that changes anything else in a snapshot reports
  it.
- **Scope:** build only what Accept asks; report anything else as a finding.
- **Never edit:** `tasks.md`, `specs/**`, root configuration, a `package.json`'s dependencies or
  the lockfile. No new dependency is needed.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`.
- **Worktrees:** each task in its own worktree from `main`; commit there with the Co-Authored-By
  trailer.
- **Exports:** a task adds root exports only where its Owns lists the package's `src/index.ts`.

## Wave 1

- [x] T6101 (lead) Contracts and the pins files
  - **Owns:** `packages/contracts/src/safety.ts`, `packages/contracts/src/managed-provider.ts`,
    `packages/core/src/approvals.ts` and their tests; `.github/workflows/opscrew-template-pins.yml`,
    `.github/dependabot.yml`.
  - **Accept:** design 5's optional `artifacts` on `ApprovalRequest`/`ApprovalRecord` and
    `artifacts`/`approvalId` on `AuditEntry`, copied into the record by `ApprovalGate.request`;
    design 4's optional `workflowTemplate`; design 8's two files with every `ACTIONS` pin.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/contracts --filter=@opscrew/core`.

- [x] T6102 The marker module
  - **Owns:** `packages/iac-templates/src/markers/**`, `packages/iac-templates/src/index.ts`.
  - **Reads:** design 1; `pins.ts`, `pins-carry.ts` (`keepNewerPins`, `ACTION_PIN`).
  - **Depends:** none.
  - **Accept:**
    - `markerLine`, `parseMarker`, `contentDigest`, `stampMarker`, `classifyCopy` and
      `TEMPLATE_REVISIONS` as design 1 says, exported from the root;
    - `contentDigest` is unchanged by a pin bump (an action's commit and tag, an image digest), by
      CRLF and by the marker line; it changes on any other edit;
    - `stampMarker` replaces an existing marker, keeps a shebang first, and uses `//` for `.mjs`/`.js`;
    - `classifyCopy` covers recognized, edited, unknown and newer, including a hand-edited marker.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`.
  - **Effort:** high.

## Wave 2

- [x] T6103 Renderers name their template, and the guard test
  - **Owns:** `packages/iac-templates/src/types.ts`, the renderers of research R1 in
    `packages/iac-templates/src/{workflow,check,hosting}/**`, a new
    `packages/iac-templates/src/markers/revisions.test.ts` and its recorded table.
  - **Depends:** T6102.
  - **Accept:** each workflow, deploy-step and check file a renderer returns has `template` from
    `TEMPLATE_REVISIONS` (design 2); the guard test fails with "bump TEMPLATE_REVISIONS.<id>" when
    a fixture's `contentDigest` changes without a revision change, and passes on a pin refresh. The
    Dependabot config has no `template`.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`.
  - **Effort:** high.

- [x] T6104 Core's pins follow the dormant workflow
  - **Owns:** `packages/iac-templates/src/pins.test.ts` (or a new `pins-workflow.test.ts`),
    `packages/iac-templates/scripts/update-pins.mjs` and its test.
  - **Depends:** T6101.
  - **Accept:** design 8's test (the dormant workflow's pins equal `ACTIONS`, with a plain message
    naming the differing action); `update-pins.mjs --from-workflow` rewrites `pins.ts` entries from
    the workflow's newer pins, with tags, and changes nothing else.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`.
  - **Effort:** medium.

## Wave 3

- [x] T6105 The write path classifies, stamps and records
  - **Owns:** `packages/agents/src/shared/files.ts`, a new `packages/agents/src/shared/line-diff.ts`,
    `packages/agents/src/provision/publish.ts`, `packages/agents/src/git-platform` publish code
    where it writes the commit audit entry, `packages/agents/src/drift/run.ts` and their tests.
  - **Depends:** T6101, T6103.
  - **Accept:** design 3: stamping with `deps.version`; one approval for created and recognized
    files; one approval per edited, unknown or newer file with its unified diff, declining keeps it
    byte for byte; `artifacts` on the approvals; the commit audit entry carries the artifacts and
    the `repo-write` approval's id; drift names edited files as "edited by hand". A second
    provision after a write writes nothing (SC-6104).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents`.
  - **Effort:** xhigh.

- [x] T6106 The managed-cloud workflows join the write path
  - **Owns:** `packages/agents/src/{aws,azure,gcp}/provision.ts`,
    `packages/providers/{aws,azure,gcp}/src/**` (their workflow renderers, definitions and tests), a
    new `packages/agents/src/providers/pins.test.ts`.
  - **Depends:** T6101, T6105.
  - **Accept:** design 4: the workflows go through `approveAndWriteRenderedFiles` and the
    deploy-setup pull request; every action is pinned `owner/name@<commit> # vX.Y.Z`; each provider
    sets `workflowTemplate` and guards its revision; the pins test fails when a provider pins an
    action differently from `ACTIONS`.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents --filter=@opscrew/provider-aws --filter=@opscrew/provider-azure --filter=@opscrew/provider-gcp`.
  - **Effort:** high.

## Wave 4

- [x] T6107 Verify and drift check what runs
  - **Owns:** `packages/agents/src/shared/workflow-digest.ts` (moved from
    `provision/postgres-rebuild-workflow.ts`, whose callers it updates), `packages/agents/src/verify/**`,
    `packages/agents/src/drift/**` and their tests.
  - **Depends:** T6105.
  - **Accept:** design 6, with a fake GitHub: match passes; a changed workflow is a finding naming
    the file; a pin bump passes; a fetch failure and the other platforms say "not checked".
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents`.
  - **Effort:** high.

- [x] T6108 `opscrew workflows check`
  - **Owns:** `packages/agents/src/workflows/**`, `packages/cli/src/commands/workflows.ts`, its
    registration, `packages/iac-templates/src/markers/affected.ts` and their tests.
  - **Depends:** T6105.
  - **Accept:** design 7: offline; states, template@revision and generator per file; an affected
    revision flagged with its fixed release and the provision repair; exit 1 when affected; `--json`;
    a fixture repository shows each state, and the check passes after a re-render.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents --filter=opscrew`.
  - **Effort:** high.

## Wave 5

- [x] T6109 (lead) Docs and release steps
  - **Owns:** `docs/guide/workflow-updates.md`, `docs/guide/index.md`, `docs/releasing.md`,
    `docs/e2e-coverage.md`.
  - **Accept:** FR-6109: the marker, the states, the check, the repair; when to bump a revision;
    how an advisory names `template@revisions` and adds an `AFFECTED_REVISIONS` entry; running
    `update-pins.mjs --from-workflow` after Dependabot's pull request.

- [x] T6110 (lead) Review, `/simplify` and the gate
  - **Accept:** a fresh Opus review of the whole feature; findings fixed; `pnpm check` green.
