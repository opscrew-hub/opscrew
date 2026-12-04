# Tasks: Bug reporting in every plugin

**Input**: [spec.md](spec.md), [plan.md](plan.md), [research.md](research.md). Issue #123.

**Numbering**: T6001–T6099.

**Rules:** test first; build only what Accept asks; never edit `tasks.md`, `specs/**`, root
configuration or the lockfile; temp files under `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`; commit with
the Co-Authored-By trailer.

- [x] T6001 The skill, the annotation and the validator
  - **Owns:** `plugin/skills/opscrew-deploy/references/bug-reporting.md`,
    `plugin/skills/opscrew-deploy/SKILL.md`, `plugin/validate.mjs` and its test,
    `packages/mcp-server/src/tools/bug-report.ts` and its test.
  - **Reads:** plan design 1–3; research D1–D4.
  - **Accept:** design 1–3; `node plugin/validate.mjs` passes; the validator's test shows a gated
    skill failing.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/mcp-server && node plugin/validate.mjs`.
  - **Effort:** medium.

- [x] T6002 (lead) Docs
  - **Owns:** `docs/guide/bug-reports.md`, `docs/guide/index.md`, `docs/guide/antigravity-plugin.md`,
    `plugin/README.md`.
  - **Accept:** FR-6005.

- [ ] T6003 (lead) Local checks and the pull request
  - **Accept:** SC-6001 in Claude Code; Codex by hand or listed for the founder; a fresh review;
    `pnpm check` green after rebasing onto `main` with #110 merged.
