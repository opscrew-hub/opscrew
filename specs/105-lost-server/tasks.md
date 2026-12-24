# Tasks: An app whose server is lost for good (105)

Starts once #545 is merged, since both change `retarget`. One pull request
(`claude/544-lost-server`). Every test starts at the command and uses the fakes in
`packages/agents/src/retarget/__fixtures__`. Paths without a package are under
`packages/agents/src/`.

- [x] T10500 (lead) `spec.md`, `plan.md` and this file
- [x] T10501 (shared: plan-schema) An own server or a Portainer that is lost, nothing to restore
  - **Owns:** `retarget/lost.ts` (new: the check, the sources, the first approval), `run.ts`,
    `start.ts`, `steps.ts`, `switch.ts`, `finish.ts`, `abort.ts`, `network.ts`, `session.ts`,
    `servers.ts`, `types.ts` and `texts.ts` beside it; `packages/cli/src/commands/retarget.ts`;
    `packages/plan-schema/src/plan.ts` (`retarget.lost`); the `lost` layout in
    `packages/iac-templates/src/infra/layouts.ts`
  - **Accept:** US1 and US3; FR-10501 to FR-10507; plan 2 and 3. A promoted app on an own server moves
    to a cloud server while the old side's fake throws on every call after the check. It refuses when
    SSH answers with the recorded host key, also when the login fails, and when the app answers; it
    goes on with another host key. The other servers' network plans lose the old peer. Abort before
    and after the create plan.
  - **Effort:** high.
- [x] T10502 A server OpsCrew created, the same provider too (after T10501)
  - **Owns:** the provider's part of `retarget/lost.ts`, `start.ts`, `steps.ts`, `sides/cloud.ts`,
    `provision/run.ts` (the guard), `packages/iac-templates/src/infra/layouts.test.ts`
  - **Accept:** FR-10501, FR-10508, SC-10503. Refused while the provider lists the server, also when it
    is switched off; goes on when it is deleted or cancelled; stops when the provider's API fails. A
    create plan that deletes a server, a volume or a snapshot, or creates no server, is refused.
    FR-10511 and decisions 9 to 11. The command that a stopped run prints repeats `--answers` and
    `--option`.
  - **Effort:** high.
- [x] T10503 Data from the off-server copy (after T10502)
  - **Owns:** `retarget/lost-restore.ts` (new), `retarget/window.ts`, `snapshot/restore.ts`,
    `snapshot/restore-offsite.ts`, `packages/cli/src/commands/retarget.ts` (`--restore`, `--key-file`)
  - **Accept:** US2; FR-10503, FR-10504. The database and the files are back before the app's first
    start. A broken-off restore leaves the app held, and the second run completes it. A wrong key, an
    incomplete copy and a missing one each stop before anything is created.
  - **Effort:** xhigh.
- [x] T10504 The Cloudflare move, lost extra servers, and the texts (after T10503)
  - **Owns:** `cloudflare-move/finish.ts`, `finish-point.ts`, `buckets.ts`; `provision/servers.ts`,
    `provision/own.ts`, `move/copies.ts`; `replica/promote.ts`; `retarget/finish.ts` and `abort.ts`
    (US6); the CLI's `cloudflare` and `provision` commands; the guides and texts in the plan's section 5
  - **Accept:** US4, US5 and US6; plan 4 and 5. The finish and then the move work with a server that
    never answers, with and without an R2 bucket. A lost worker server goes, and the rendered workflow has
    no step for it. A server that answers, or that still holds data in the plan, is refused.
    US6 (FR-10510, decision 12) and decision 13, each with the old side's fake throwing on every call.
    - From #555 (feature 100): an app with servers on demand can move too. `retarget --server-lost app`
      shows `planPoolDeletion`'s lines, with what they cost, and its hash in the first approval, runs
      `runPoolDeletion` before it creates anything, and goes on without them. `requireNoPoolServers`
      goes.
  - **Effort:** high.
- [ ] T10505 Live (founder, after the release): the steps are in `docs/e2e-coverage.md`
