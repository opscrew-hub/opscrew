# Tasks: Workers that scale on their queue (100)

## Wave 0: PgBouncer's limits (its own pull request, `claude/502-pgbouncer-limits`)

- [ ] T10001 (shared: plan-schema) `poolSize` and `maxClients`
  - **Owns:** `packages/plan-schema/src/components.ts`, its tests and the generated schemas;
    `packages/iac-templates/src/catalog/pooler.ts` and its tests; `packages/agents/src/design/scaling.ts`,
    the design call that checks it, and their tests; `docs/guide/scaling.md`, `docs/guide/databases.md`
  - **Accept:** FR-10020 to FR-10022. A snapshot proves that a plan without the options renders the
    same bytes. Both limits reach a server's and a Portainer's pooler alike.
  - **Effort:** medium.

## The next waves

- [ ] T10002 (lead) `plan.md`, `research.md`, and the amendments to ADR 0042 and Principle I
  - **Accept:** the plan settles how a worker copy is placed and named on a kept server, how the
    backlog command runs without the controller gaining a new power, how the shared lock and cap
    work beside the web recipe, and how an on-demand worker server joins. The remaining tasks are
    then written here.
