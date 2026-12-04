# Tasks: A declared app as input to the setup

**Input**: [spec.md](spec.md), [plan.md](plan.md) ("design N."), [research.md](research.md).

**Numbering**: T6601–T6699.

**Rules for every task:**
- **Test first.** Secret-shaped values in tests come from `fakeSecret`.
- **Unchanged without a fragment:** every existing snapshot stays byte for byte (SC-6602).
- **Scope:** build only what Accept asks; report anything else as a finding.
- **Never edit:** `tasks.md`, `specs/**`, root configuration, a `package.json`'s dependencies or
  the lockfile. No new dependency is needed.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`.
- **Worktrees:** each task in its own worktree from `main`; commit with the Co-Authored-By trailer.

## Wave 1

- [x] T6601 The schema, the artefact and the path
  - **Owns:** `packages/plan-schema/src/declared.ts` and its test, `packages/plan-schema/src/artifacts.ts`
    (or wherever `ARTIFACT_KINDS` and `ARTIFACT_HINTS` live), `packages/plan-schema/src/json-schema.ts`,
    `packages/plan-schema/src/index.ts`, `packages/plan-schema/schemas/declared.schema.json`
    (generated), `packages/core/src/paths.ts` and its test.
  - **Reads:** design 1–2; research R3, Q2, Q6, Q7.
  - **Accept:** FR-6601, FR-6602; a fixture fragment with every field parses; an unknown field, a
    wrong type and `target` each fail with their messages; `ProjectFiles.declared` and the further
    app's path.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema --filter=@opscrew/core`.
  - **Effort:** high.

## Wave 2

- [x] T6602 The merge
  - **Owns:** `packages/agents/src/declared/**`.
  - **Depends:** T6601.
  - **Accept:** design 3's three functions with unit tests for each field, the list merge, the
    secret OR, `enabled: false`, the builder's `chosen: user`, and the override lines.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents`.
  - **Effort:** xhigh.

- [x] T6603 The interview and analyse read the fragment
  - **Owns:** `packages/agents/src/interview/**`, `packages/agents/src/analyze/**` and their tests.
  - **Depends:** T6602.
  - **Accept:** FR-6606; analyse refuses an invalid fragment early; with no fragment, nothing
    changes.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents`.
  - **Effort:** high.

## Wave 3

- [x] T6604 Design and the managed clouds
  - **Owns:** `packages/agents/src/design/**`, `packages/agents/src/{aws,azure,gcp}/design.ts` and
    their tests.
  - **Depends:** T6602.
  - **Accept:** FR-6605, FR-6607, User Story 1's scenarios, SC-6601 and SC-6603 on a fixture
    repository; the declared health route and port stop their code changes.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents`.
  - **Effort:** xhigh.

## Wave 4

- [x] T6605 (lead) Docs
  - **Owns:** `docs/guide/declared-app.md`, `docs/guide/index.md`.
  - **Accept:** FR-6608.

- [ ] T6606 (lead) Review, `/simplify` and the gate
