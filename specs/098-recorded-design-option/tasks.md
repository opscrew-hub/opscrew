# Tasks: The recorded design option (098)

One pull request, `claude/403-recorded-design-option`.

- [ ] T9801 (shared: plan-schema) `designOption` in the plan schema
  - **Owns:** `packages/plan-schema/**`
  - **Accept:** the field parses, is refused when empty, and is absent from an older plan after a
    round trip; `plan.schema.json` is regenerated and matches zod.
  - **Effort:** low.
- [ ] T9802 Record, reuse and stop
  - **Owns:** `packages/agents/src/design/**`, `packages/agents/src/{aws,azure,gcp}/design.ts` and
    their tests, `packages/cli/src/commands/design.ts` and the option picker with their tests,
    `packages/mcp-server/src/tools/design.ts` and its tests, and the snapshots the new field changes.
  - **Depends:** T9801.
  - **Accept:** FR-9801 to FR-9807, SC-9801 and SC-9802, one test per target kind and per stop.
    A retargeted or resized plan stops (FR-9804). `env add` and previews still use the
    recommendation and record it.
  - **Effort:** medium.
- [ ] T9803 The guide
  - **Owns:** `docs/guide/environments.md`, `docs/guide/actions-runs.md`, `docs/guide/sizing.md`
  - **Accept:** the page that explains `design` says what is recorded, what a run without a
    terminal does with it, and what to do when it stops.
  - **Effort:** low.
