# Tasks: Restore, restore drills and moves on AWS, Azure and Google Cloud (104)

Starts once #540 is merged. One pull request for T10401 to T10404 and T10408
(`claude/541-cloud-restore`), one for T10405 and T10406 (`claude/541-cloud-moves`).

- [x] T10400 (lead) `research.md`, `spec.md`, `plan.md` and this file
- [ ] T10401 The data task (built on the branch at `6be3bfb87`, not reviewed yet; plan.md has what was decided)
  - **Owns:** `packages/iac-templates/src/data-task/**`, the clouds' HCL and connectors in
    `packages/providers/{aws,azure,gcp}/src`, `packages/agents/src/shared/data-task.ts`, their tests
  - **Accept:** decision 1; FR-10405, FR-10406; SC-10403. A connector starts a job, waits for it and
    reads its counts. The scripts pass on real PostgreSQL and MySQL containers. An app without a
    managed database renders the same bytes. The approval for the next provision of an existing app
    names the task.
  - **Effort:** xhigh.
- [ ] T10408 The release command on the clouds (after T10401)
  - **Owns:** the deploy workflows and HCL in `packages/providers/{aws,azure,gcp}/src`,
    `packages/agents/src/shared/managed-values.ts` (the warning goes), their tests, the guides of
    the three clouds
  - **Accept:** decision 12; US5; FR-10412. Per cloud and kind of compute: it runs before the new
    version is live, a failure keeps the old version, and an app without one renders the same bytes.
    `design` no longer warns.
  - **Effort:** high.
- [ ] T10402 Drills, `snapshot delete` and `snapshot schedule` (after T10401)
  - **Owns:** `packages/agents/src/snapshot/cloud*.ts`,
    `packages/agents/src/{aws,azure,gcp}/operations.ts`, the commands and MCP tools that reach them, their tests, `docs/guide/snapshots.md`
  - **Accept:** decisions 7 and 8; US2, US3; FR-10408, FR-10411; SC-10402.
  - **Effort:** high.
- [ ] T10403 Restoring the database (after T10402)
  - **Owns:** `packages/agents/src/snapshot/cloud-restore*.ts`, the command's tests,
    `docs/guide/snapshots.md`
  - **Accept:** decisions 2 to 6; US1; FR-10401 to FR-10404; SC-10401. A test stops the run at each
    step and starts it again. `opscrew rotate database` refuses while a run
    is unfinished, since the data task's own user has the old password. The free space is worked
    out from the size the cloud reports, not from the last apply.
  - **Effort:** xhigh.
- [ ] T10404 Files (after T10401)
  - **Owns:** the buckets' HCL, `packages/agents/src/snapshot/cloud-files*.ts`, their tests, the
    guides of the three clouds
  - **Accept:** decision 9; US1.3; FR-10407. An existing bucket gets versioning without being
    replaced.
  - **Effort:** high.
- [ ] T10409 The same database versions on the clouds (before T10405)
  - **Owns:** the three clouds' database HCL, their extension lists and prices, how a deployed
    database's version is read, their tests, the guides of the three clouds
  - **Accept:** FR-10413. Tests: an app deployed by 0.2.17 on each cloud, with and without
    `requireTls`, plans no change of its version; a new one gets 17 or 8.4; the design's price is right.
  - **Effort:** high.
- [ ] T10405 Moving to a cloud (after T10403, T10404 and T10409)
  - **Owns:** `packages/agents/src/retarget/managed*.ts` and the places in `start.ts`, `run.ts`,
    `finish.ts` and `abort.ts` that choose it, their tests, `docs/guide/retarget.md`
  - **Accept:** decision 10; US4; FR-10409, FR-10410. Every refusal comes before anything is made.
  - **Effort:** xhigh.
- [ ] T10406 Moving from a cloud (after T10405)
  - **Owns:** the same files
  - **Accept:** decision 10; US4, to a server OpsCrew creates and to the user's own.
  - **Effort:** high.
- [ ] T10407 Live (founder, after the release): `docs/e2e-coverage.md` has the steps per cloud.
  On Azure, check first who owns the database it creates for PostgreSQL: `copy` renames it.
  On all three, check the marks a restored server gets and how soon it is listed.
  Files: on AWS, restore one uploaded in parts and check that its ETag matches the source's; on
  Azure, check that a deleted file's versions are listed (`include=versions`).
  On Azure, bring a deleted file back, then restore to the moment the run printed: the file goes.
  Run that undo once more: nothing changes. Check too that an old version still has its copy source.
  Also on Azure: undo a run a few minutes after it ended, and the approval names that run. Delete a
  replaced version by hand, then undo: it comes back. Take your own lifecycle rule away, then
  provision: the plan imports the policy.
  On each cloud, provision an app whose bucket has a lifecycle rule of the user's: the rule stays.
