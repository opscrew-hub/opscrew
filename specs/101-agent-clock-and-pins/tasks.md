# Tasks: The agents' clock, and a backup that rotation keeps (101)

- [x] T10101 `at` and `startedAt` in the status replies
  - **Owns:** `packages/server-agent/src/protocol.ts`, `packages/server-agent/src/session/**`, its
    generated bundle; the three game agent files under `packages/iac-templates/src/runtime/`; their
    tests and snapshots; `docs/guide/game-server-agent.md`, `docs/guide/dashboard*.md`
  - **Accept:** FR-10101 to FR-10103, and FR-10112. The clock is injected in tests.
  - **Effort:** medium.
- [x] T10102 The pinned backup (after T10101)
  - **Owns:** the game agent files, tests, snapshots and guide page of T10101
  - **Accept:** FR-10104 to FR-10111 and SC-10101 to SC-10103. One shared table of cases runs
    against both agents. A failed backup leaves the old pin in place.
  - **Effort:** medium.
