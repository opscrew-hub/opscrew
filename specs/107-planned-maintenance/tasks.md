# Tasks: Close and open an app for planned maintenance (107)

One pull request, `claude/569-maintenance`. Paths without a package are under `packages/agents/src/`.

- [x] T10700 (lead) `spec.md`, `plan.md` and this file
- [x] T10701 The marker
  - **Owns:** `packages/core/src/holds.ts`, the controllers' and the agent's checks rendered from it
  - **Accept:** FR-10704, FR-10710; decision 2. Every reader of the table is tested against the new marker.
  - **Effort:** medium.
- [x] T10702 The page
  - **Owns:** `packages/iac-templates/src/edge/`, the proxy's mounts, the host step that installs them
  - **Accept:** FR-10702 step 1, FR-10711, FR-10712, SC-10701, SC-10703; decisions 3 and 5; serving the
    user's own page and falling back (FR-10713, decision 8). The Docker-gated test for each proxy, with
    both pages.
  - **Effort:** high.
- [x] T10703 The commands
  - **Owns:** `app-control/maintenance.ts`, `packages/cli/src/commands/maintenance.ts`, the MCP tool
  - **Accept:** FR-10701 to FR-10703, FR-10707, SC-10702; `maintenance page` and FR-10713's checks; copies on
    other servers and on servers created on demand.
  - **Effort:** high.
- [x] T10704 Deploys, rollbacks, promotions, restores and rotations while closed
  - **Owns:** `packages/iac-templates/src/workflow/`, `snapshot/`, `rotate/`, `promote/`
  - **Accept:** US1, US2; FR-10705, FR-10706.
  - **Effort:** high.
- [x] T10705 `status`, alerts and the guide
  - **Owns:** `status/`, `alerts/`, the uptime Worker, `docs/guide/maintenance.md`, a link from
    `start-stop.md`
  - **Accept:** FR-10708, FR-10709; the guide shows how to change the page. The JSON of both commands and of `status`, for the hosted dashboard.
  - **Effort:** medium.
- [ ] T10706 (Live, the founder, after the release) An app with a second web server and a worker: close,
  deploy a migration, restart the server, open. Its row goes on `docs/e2e-coverage.md`.
