# Tasks: Workers and scheduled jobs on the clouds (110)

One pull request, `claude/575-cloud-workers`.

- [x] T11000 (lead) `research.md`, `spec.md`, `plan.md` and this file
- [X] T11001 Schedules, `design`, and the three Compose servers
  - **Owns:** the schedule code and its table of tests in `packages/plan-schema`,
    `packages/agents/src/design/idle-processes.ts` and the clouds' `design.ts`, the Compose files of
    `packages/providers/{azure,gcp}/src` and AWS EC2's, their prices, tests and guides
  - **Accept:** decisions 1 to 3, 5; US1, US2 and US3 on these servers; FR-11005 to FR-11008; SC-11002,
    SC-11003. `design` names what a compute can't run until its own task below lands.
  - **Effort:** high.
- [X] T11002 Google Cloud Run (after T11001 and 104's T10408)
  - **Owns:** `packages/providers/gcp/src/**`, `packages/agents/src/gcp/**`, their tests, the guide
  - **Accept:** decisions 4 to 8, 10; FR-11001 to FR-11004, FR-11009, FR-11010; SC-11001.
  - **Effort:** high.
- [X] T11003 Azure Container Apps (after T11002)
  - **Owns:** `packages/providers/azure/src/**`, `packages/agents/src/azure/**`, their tests, the guide
  - **Accept:** as T11002, and decision 2.
  - **Effort:** high.
- [X] T11004 AWS: jobs on ECS, routes on Lambda and Lightsail (after T11003)
  - **Owns:** `packages/providers/aws/src/**`, `packages/agents/src/aws/**`, their tests, the guide
  - **Accept:** as T11002.
  - **Effort:** high.
- [X] T11005 Stop, start and restart on the clouds (after T11004 and #590)
  - **Owns:** `packages/agents/src/app-control/**`, the connectors' calls for it, their tests, the
    guides
  - **Accept:** decision 9; US4; FR-11011. Its first step is the official documentation of each
    cloud's way to stop, added to `research.md`.
    `opscrew logs` and `status` also show the workers and jobs on the Azure VM and Compute Engine
    (the rest of FR-11010, left out of T11001).
    A move of an app with workers or scheduled jobs to Google Cloud or Azure (feature 104, T10405)
    is no longer refused: `stopApp` and `startApp` stop and start them too, so the two sides never
    work on the same data.
    (Done here, after #618. Azure's deploys leave a stopped worker or job out, as Azure doesn't document
    what a change of one starts, so a move there ends with one more deploy. They start only
    after the switch, with a database too: before it a way back would drop what they did.)
  - **Effort:** high.
- [ ] T11006 Live (founder, after the release): `docs/e2e-coverage.md` has the steps per cloud
