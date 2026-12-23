# Tasks: Workers that scale on their queue (100)

## Wave 0: PgBouncer's limits (its own pull request, `claude/502-pgbouncer-limits`)

- [x] T10001 (shared: plan-schema) `poolSize` and `maxClients`
  - **Owns:** `packages/plan-schema/src/components.ts`, its tests and the generated schemas;
    `packages/iac-templates/src/catalog/pooler.ts` and its tests; `packages/agents/src/design/scaling.ts`,
    the design call that checks it, and their tests; `docs/guide/scaling.md`, `docs/guide/databases.md`
  - **Accept:** FR-10020 to FR-10022. A snapshot proves that a plan without the options renders the
    same bytes. Both limits reach a server's and a Portainer's pooler alike.
  - **Effort:** medium.

## Wave 1: kept servers (one pull request, `claude/502-worker-autoscaling`)

- [x] T10002 (lead) `plan.md` and the amendments to ADR 0042 and Principle I
- [ ] T10003 The decision for workers
  - **Owns:** `packages/controllers/src/**`
  - **Accept:** plan decisions 2, 3 and 6: FR-10003, FR-10004, FR-10007 to FR-10009 and FR-10012 as a
    pure evaluator. Cases for a missing reading, a draining copy, a share and a cap that don't fit,
    and web and worker both due. The web decisions don't change.
  - **Effort:** high.
- [ ] T10004 (shared: plan-schema) `scaling.workerAutoscale`
  - **Owns:** `packages/plan-schema/src/controller-policies.ts`, `plan.ts`, their tests and the
    generated schemas
  - **Accept:** decisions 1 and 3, with each refusal's message saying what to change.
    `poolMode: "on-demand"` is refused until T10008.
  - **Effort:** medium.
- [ ] T10005 The copy command and deploys (after T10004)
  - **Owns:** `packages/connectors/ssh-host/src/copy-control.ts`,
    `packages/iac-templates/src/workflow/**`, their tests and snapshots
  - **Accept:** decisions 5 and 7, FR-10013 and SC-10004. A deploy, a canary and a rollback each
    keep an inactive worker stopped and on the right release.
  - **Effort:** high.
- [ ] T10006 The controller's script and its install (after T10003 to T10005)
  - **Owns:** `packages/connectors/ssh-host/src/autoscale.ts`,
    `packages/agents/src/provision/autoscale.ts`, `packages/agents/src/drift/**` and
    `packages/agents/src/status/**` where they name the autoscaler, and their tests
  - **Accept:** decisions 2, 4, 6 and 8; FR-10001, FR-10002, FR-10005, FR-10006, FR-10011, FR-10014
    and FR-10015; SC-10001 to SC-10003. The script runs in tests against fake `docker` and `ssh`. A
    command that prints a secret leaves it in no log, alert or state file.
  - **Effort:** xhigh.
- [ ] T10007 Design, status and the guide (after T10006)
  - **Owns:** `packages/agents/src/design/scaling.ts` and the design call for it,
    `packages/cli/src/commands/status.ts`, their tests, `docs/guide/scaling.md`,
    `docs/guide/workers-and-cron.md`
  - **Accept:** decision 10 and the memory of decision 4. The guide has a backlog command for a
    common queue library and says who can exceed the bounds.
  - **Effort:** medium.

- [ ] T10009 The server agent knows a planned stop (after T10006, its own pull request, for 0.2.18)
  - **Owns:** `packages/server-agent/src/session/**`, the agent's protocol and generated script, and
    their tests
  - **Accept:** a death within the service's own stop grace period plus a margin of its stop signal
    is no `container_event`, up to the longest grace period the plan allows. `status` gives, per
    service, how many of its containers run and whether autoscaling stopped it on purpose, in
    optional fields that older readers ignore. An app without scaling reports as before.
  - **Effort:** medium.

- [ ] T10010 Verify, advise and the scheduled check know the scaling setups (after T10009, for
  0.2.18; the founder, 2026-12-23: the released ones included)
  - **Owns:** `packages/agents/src/{verify,advise,secure}/**`,
    `packages/iac-templates/src/check/**`, `packages/iac-templates/check/**`, their tests, and
    `docs/guide/{advise,scaling}.md`
  - **Accept:**
    - `verify` doesn't fail for a web or worker copy that autoscaling keeps stopped. It still fails
      for one that should run.
    - `advise` never bases a proposal on an idle copy's low use. It says when autoscaling stayed at
      its most copies, never scaled or keeps refusing, and when a canary has been left running.
    - `advise` covers the whole way from one larger server to several (the founder, 2026-12-23).
      Today it proposes a second web server for a single-server app under load, and nothing after.
      - With both a larger server and a second one possible, it compares them: the price of each,
        and which it recommends and why.
      - It covers workers too: another copy of a worker, or a server of its own for it, when the
        workers are what fills the server.
      - With several copies already: one more when all are under load, one fewer when all are idle
        over the history, and autoscaling when the load rises and falls through the day.
      - Autoscaling is proposed to save money, so only with on-demand servers and only when the
        history's hours under load make it cheaper than keeping the servers (the founder,
        2026-12-23). It gives the expected monthly price, the most it can cost and the price of
        keeping them.
      - It lists only providers that bill by the hour and where OpsCrew can make servers on demand
        (`controllerToken` in the declaration). For an app at another provider it names those, with
        the price and what the move takes. The user can still choose any provider and any mode;
        nothing is refused because of this advice.
      - Where on-demand isn't possible, it proposes another copy when the load needs one, and never
        autoscaling on kept servers as a saving. No code names a provider.
      - Each names what stands in the way first (SQLite, local files, companions), as today.
    - The scheduled check alerts on a standby that stopped or fell far behind, in the same words as
      `advise`, and still on every controller's open alerts.
    - Servers a controller creates on demand: `status` and `advise` say how many run and what they
      cost. `secure` and the disk check either cover them or say plainly that they don't.
    - Load balancers and ECS autoscaling: a test shows that `drift` names a changed setting.
    - A plan without scaling gives the same results and files as before.
  - **Effort:** high.

## Wave 2: servers on demand (its own pull request)

- [ ] T10008 Worker servers created and deleted by the controller (after Wave 1)
  - **Owns:** `packages/connectors/ssh-host/src/autoscale-pool.ts`,
    `packages/agents/src/provision/autoscale-pool.ts`, `packages/iac-templates/src/infra/pool.ts`,
    the refusal in plan-schema, and their tests
  - **Accept:** decision 9 and FR-10010. A server is deleted only after its worker is seen stopped.
    The live test's steps and cost are in the pull request, for the founder to run.
  - **Effort:** xhigh.

## Wave 3: servers on demand at every hourly provider (for 0.2.18; the founder, 2026-12-23)

Today only Hetzner declares `controllerToken`. DigitalOcean, IONOS, Kamatera, Linode, OVHcloud
(public cloud), Scaleway, UpCloud and Vultr also bill by the hour with no setup fee.

- [x] T10011 Research each of the eight, from its official documentation
  - **Owns:** `specs/100-worker-autoscaling/research.md`
  - **Accept:** for each: whether an API credential can be held to one project (or an equal
    boundary) that has only the pool; how OpsCrew can test that without changing anything; how
    servers there reach the app's private network; what is billed and until when; and how a
    deletion is confirmed. A provider without such a boundary is named with what it offers instead.
  - **Effort:** medium.
- [ ] T10012 Add on-demand servers for each provider T10011 clears (after T10008 and T10011)
  - **Owns:** those packages under `packages/providers/`, their tests, `docs/guide/scaling.md` and
    `docs/e2e-coverage.md`
  - **Accept:** ADR 0042 D3 and D5 hold unchanged: `controllerToken`, the token's probe and the
    pool's resources, as Hetzner has them. A token that reaches anything outside its pool is
    refused. The live tests come
    after the release (the founder, 2026-12-23): their steps and cost are in the pull request, and
    each provider gets its "Not tested live" row in `docs/e2e-coverage.md`, as usual. The probe is what protects the
    user until then, so any answer it doesn't expect stops the install.
  - **Order (research.md):** Scaleway, OVHcloud and UpCloud, which have a boundary inside the user's
    account; then DigitalOcean with a team of its own for the pool, and IONOS with a data centre of
    its own. Linode and Vultr need a second account for the pool: decided after the architecture
    review. Kamatera documents no way to limit a key, so it stays out.
  - **The probe** also takes a real server outside the pool, found with the provisioning
    credential, and requires the controller's credential to be refused on it. An empty list proves
    nothing. It refuses an owner's or administrator's credential.
  - **Effort:** high.
