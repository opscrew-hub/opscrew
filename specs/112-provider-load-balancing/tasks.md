# Tasks: Load balancing that survives the front server (112)

Read `spec.md`, `plan.md`, `research.md` and ADR 0042 with its last amendment first. One pull request. Test first.

- [x] T11201 (shared: plan-schema) The combination is allowed for kept servers
  - **Owns:** `packages/plan-schema/src/{placement,controller-policies}.ts` and their tests
  - **Accept:** FR-11201, FR-11207. Each refusal that stays has its test and its reason.
  - **Effort:** medium.
- [x] T11202 The gate
  - **Owns:** `packages/iac-templates/src/runtime/**` and `src/workflow/switch.ts` (the proxy's files),
    `packages/providers/{hetzner,digitalocean}/{load-balancer,module}/**`, and their tests
  - **Depends:** T11201
  - **Accept:** FR-11202, D2, SC-11203. A container test shows 200 while in, 503 while out, and no answer to another
    source.
  - **Effort:** xhigh.
- [x] T11203 In, out and self-start
  - **Owns:** `packages/connectors/ssh-host/src/{autoscale,copy-control,plan}.ts` and new files beside them, and tests
  - **Depends:** T11202
  - **Accept:** FR-11203 to FR-11205, D3, D4, SC-11201, SC-11202. One test for each marker that forbids a self-start, and
    one for a program that comes back while a copy is starting.
  - **Effort:** xhigh.
- [x] T11204 Provision, design, status and the guide
  - **Owns:** `packages/agents/src/{provision,design,status}/**` (the parts for scaling), `docs/guide/scaling.md`,
    `docs/e2e-coverage.md`
  - **Depends:** T11203
  - **Accept:** FR-11204's status line, FR-11206, D7. The approval names the self-start.
  - **Effort:** high.

## Later, after the release

- [ ] T11205 (live, the founder) A real balancer on Hetzner and on DigitalOcean: the main server switched off, open
  connections when a copy leaves, and every target unhealthy
