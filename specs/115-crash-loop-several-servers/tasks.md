# Tasks: The crash-loop rollback for an app on several servers (115)

Read `spec.md`, `plan.md` and ADR 0042 with its last amendment first. One pull request, after 112's. Test first.

- [ ] T11501 Every copy can go back
  - **Owns:** `packages/iac-templates/src/workflow/**` (what a deploy leaves on a copy),
    `packages/connectors/ssh-host/src/copy-control.ts`, and their tests
  - **Depends:** 112 merged
  - **Accept:** D2, D3, D4. `rollback` refuses another digest, a missing image and a running deploy. First show with a
    test what a copy keeps today.
  - **Effort:** xhigh.
- [ ] T11502 The program
  - **Owns:** `packages/connectors/ssh-host/src/crash-loop.ts` and new files beside it, and their tests
  - **Depends:** T11501
  - **Accept:** FR-11501 to FR-11509, SC-11501 to SC-11504. The container test runs the real scripts.
  - **Effort:** xhigh.
- [ ] T11503 Provision, design, status and the guide
  - **Owns:** `packages/agents/src/provision/crash-loop.ts` and its caller, `packages/agents/src/{design,status}/**` (its lines),
    `docs/guide/{scaling,rollback}.md`, `docs/e2e-coverage.md`
  - **Depends:** T11502
  - **Accept:** the old refusal is gone; the approval lists the servers it may switch and what it never does; FR-11506's
    status.
  - **Effort:** high.

## Later, after the release

- [ ] T11504 (live, the founder) A crashing release on three real servers
