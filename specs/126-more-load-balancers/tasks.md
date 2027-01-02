# Tasks: load balancers of more providers (126)

Read `spec.md`, `plan.md` and `research.md` first, then 112's folder and ADR 0042. One pull request,
`claude/126-load-balancers`. Test first. Container tests run on GitHub, never on Windows.

- [ ] T12601 (shared: contracts) The facts a balancer declares
  - **Owns:** `packages/contracts/src/provider.ts`, the declaration schema and `gen:providers`, `packages/plan-schema/src/placement.ts`,
    `packages/agents/src/{design,provision}/**` and `packages/iac-templates/src/{load-balancer,infra}/**` where they assume a provider, with tests.
  - **Accept:** D1, D3. Hetzner and DigitalOcean render as before (SC-12605). A test adds a made-up provider with a balancer by
    its package alone (SC-12601). `research.md` gets, from official pages, the price and
    what joining a private network does to a running server (done: part 4). Where the certificate goes (D5) and how a server
    joins (D12) are fields, with the step that joins one server at a time (FR-12605, FR-12613).
  - **Effort:** high.
- [ ] T12602 Scaleway and OVHcloud
  - **Owns:** `packages/providers/{scaleway,ovhcloud}/**`, with tests.
  - **Depends:** T12601.
  - **Accept:** FR-12601, FR-12603 to FR-12605, D4, D5, D12. On OVHcloud a wrong interface file undoes itself, by a test. `tofu validate` and the plan tests pass for each module at its pinned provider
    version. Connector tests read each balancer's health from recorded answers in the documented form.
  - **Effort:** high.
- [ ] T12603 The check on the traffic port, Linode and UpCloud
  - **Owns:** `packages/iac-templates/src/runtime/health-gate.ts` and its callers, `packages/providers/{linode,upcloud}/**`, with tests.
  - **Depends:** T12602.
  - **Accept:** FR-12602, FR-12605, FR-12612, D2, D12, SC-12602 on a real kamal-proxy, also with an app that has its own host rules. The path answers 503 before
    the app's first release.
  - **Effort:** high.
- [ ] T12604 Canary releases behind a provider's balancer
  - **Owns:** `packages/plan-schema/src/placement.ts`, `packages/iac-templates/src/{runtime,workflow}/**`, `packages/agents/src/scaling/**`,
    `packages/connectors/ssh-host/src/canary.ts`, with tests.
  - **Depends:** T12603.
  - **Accept:** FR-12607, FR-12608, D6, D7, SC-12603 in containers with a balancer in front of two servers. Turning it on and off in the plan
    loses no request. The visitor's address and protocol reach the app as before.
  - **Effort:** xhigh.
- [ ] T12605 A lost main server behind the balancer
  - **Owns:** `packages/agents/src/retarget/**`, `packages/agents/src/provision/load-balancer.ts`, with tests.
  - **Depends:** T12601.
  - **Accept:** FR-12609 to FR-12611, D8, D9, SC-12604. Stopped after each step and run again. With autoscaling on, with a database on
    the lost server, and with one elsewhere.
  - **Effort:** xhigh.
- [ ] T12606 The guide, MCP, skills and ADR 0042's note
  - **Owns:** `docs/guide/**`, `docs/e2e-coverage.md`, `docs/e2e.md`, `plugin/skills/**`, `packages/mcp-server/src/**`, `docs/adr/0042-scaling-controllers.md`.
  - **Depends:** T12604, T12605.
  - **Accept:** FR-12606. One table with each provider's price, kind of check, source filter and what isn't documented.
  - **Effort:** medium.
- [ ] T12607 A live check at each provider (in the founder's queue: it costs money)
