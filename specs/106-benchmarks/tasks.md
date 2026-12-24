# Tasks: Benchmark a server for its job, and tune it (106)

Two pull requests: `claude/566-benchmark` (T10601 to T10605), then `claude/566-tuning` (T10606 to
T10608), which stands on its own if the first is late. Paths without a package are under
`packages/agents/src/`.

- [x] T10600 (lead) `spec.md`, `plan.md`, `research.md` and this file
- [x] T10601 The look and the choice of tests
  - **Owns:** `benchmark/look.ts`, `benchmark/tests.ts` and their tests; the facts it needs in
    `packages/connectors/ssh-host/src/inspect.ts`
  - **Accept:** FR-10601 to FR-10603, FR-10618. The reading is fixed and read-only. Fixtures for 1, 2 and 4
    GB servers, bare metal, zram, several apps, a native game without Docker.
  - **Effort:** medium.
- [x] T10602 The runner on the server
  - **Owns:** `packages/connectors/ssh-host/src/benchmark.ts` (the plan, its hash, the unit, the guard, the
    removal), `packages/iac-templates/src/pins.ts` (the images and `oha`)
  - **Accept:** every test FR-10602 lists; FR-10619; FR-10604 to FR-10608, SC-10601, SC-10602; decisions 2 to 7. The Docker-gated test cuts the
    connection, stops the run, fills the memory and kills the runner.
    One Docker-gated run per kind of service. They may go in as several commits, databases and caches first. `sh -n` on every script.
  - **Effort:** xhigh.
- [x] T10603 The command and the report
  - **Owns:** `benchmark/run.ts`, `benchmark/report.ts`, `benchmark/meaning.ts`;
    `packages/cli/src/commands/benchmark.ts`; the MCP tool; the refusals of the other commands
    (FR-10608)
  - **Accept:** US1, US3; FR-10609, FR-10610, FR-10618, FR-10620, FR-10621, SC-10604. Each tool's output is parsed from its
    JSON or CSV with zod, from recorded output.
  - **Effort:** high.
- [x] T10604 The interview, `provision`, `advise` and `design`
  - **Owns:** `interview/questions.ts`, the end of `provision/`, `advise/rules/benchmark.ts`,
    `design/sizing.ts` (the sentence only)
  - **Accept:** FR-10611, FR-10617.
  - **Effort:** medium.
- [x] T10605 The guide for the benchmark, and the contract for the dashboard
  - **Owns:** `docs/guide/benchmark.md`, `contracts/commands.md` here, `plugin/skills` where a skill names
    the commands
  - **Accept:** what each figure means, what is removed, what a live app feels; the JSON of plan and report.
  - **Effort:** medium.
- [ ] T10606 (shared: plan-schema) Tuning in the plan and on the server
  - **Owns:** `packages/plan-schema/src/plan.ts` (`tuning`), the `sysctl` step and the new unit in
    `packages/connectors/ssh-host/src/`, `drift/host.ts`, `verify`
  - **Accept:** FR-10613, FR-10614, FR-10616, SC-10603; decision 10. A plan without `tuning` keeps its bytes
    and hash.
  - **Effort:** high.
- [ ] T10607 What to propose
  - **Owns:** `advise/rules/tuning.ts` with decision 9's table; `advise/apply.ts`
  - **Accept:** US2; FR-10612, FR-10615. One test per row with and without its evidence, and each conflict.
    Several apps on one server, seen from each app.
  - **Effort:** high.
- [ ] T10608 The guide for tuning
  - **Owns:** `docs/guide/tuning.md`, links from the game, radio and bot guides
  - **Accept:** each setting, why, its source, and how to undo it.
  - **Effort:** low.
- [x] T10610 `--no-wait` (asked for by the hosted dashboard on #566; after T10605)
  - **Owns:** the command in `packages/cli`, `packages/agents/src/benchmark/`, `docs/guide/benchmark.md`
  - **Accept:** `contracts/commands.md`, `--no-wait` and `opscrew-benchmark-started`; refused without `--approve`
    and with the other modes. A run whose server part didn't start is an error, never "started".
  - **Effort:** low.
- [ ] T10609 (Live, the founder, after the release) A web server, a game server and a radio server:
  benchmark, tuning, a second benchmark, undo
