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
- [x] T10003 The decision for workers
  - **Owns:** `packages/controllers/src/**`
  - **Accept:** plan decisions 2, 3 and 6: FR-10003, FR-10004, FR-10007 to FR-10009 and FR-10012 as a
    pure evaluator. Cases for a missing reading, a draining copy, a share and a cap that don't fit,
    and web and worker both due. The web decisions don't change.
  - **Effort:** high.
- [x] T10004 (shared: plan-schema) `scaling.workerAutoscale`
  - **Owns:** `packages/plan-schema/src/controller-policies.ts`, `plan.ts`, their tests and the
    generated schemas
  - **Accept:** decisions 1 and 3, with each refusal's message saying what to change.
    `poolMode: "on-demand"` is refused until T10008.
  - **Effort:** medium.
- [x] T10005 The copy command and deploys (after T10004)
  - **Owns:** `packages/connectors/ssh-host/src/copy-control.ts`,
    `packages/iac-templates/src/workflow/**`, their tests and snapshots
  - **Accept:** decisions 5 and 7, FR-10013 and SC-10004. A deploy, a canary and a rollback each
    keep an inactive worker stopped and on the right release.
  - **Effort:** high.
- [x] T10006 The controller's script and its install (after T10003 to T10005)
  - **Owns:** `packages/connectors/ssh-host/src/autoscale.ts`,
    `packages/agents/src/provision/autoscale.ts`, `packages/agents/src/drift/**` and
    `packages/agents/src/status/**` where they name the autoscaler, and their tests
  - **Accept:** decisions 2, 4, 6 and 8; FR-10001, FR-10002, FR-10005, FR-10006, FR-10011, FR-10014
    and FR-10015; SC-10001 to SC-10003. The script runs in tests against fake `docker` and `ssh`. A
    command that prints a secret leaves it in no log, alert or state file. A first job after the
    last copy stopped waits for one reading, not for the cooldown; the approval, design and the
    guide say the same.
  - **Effort:** xhigh.
- [x] T10007 Design, status and the guide (after T10006)
  - **Owns:** `packages/agents/src/design/scaling.ts` and the design call for it,
    `packages/cli/src/commands/status.ts`, their tests, `docs/guide/scaling.md`,
    `docs/guide/workers-and-cron.md`
  - **Accept:** decision 10 and the memory of decision 4. The guide has a backlog command for a
    common queue library and says who can exceed the bounds.
  - **Effort:** medium.

- [x] T10009 The server agent knows a planned stop (after T10006, its own pull request, for 0.2.18)
  - **Owns:** `packages/server-agent/src/session/**`, the agent's protocol and generated script, and
    their tests
  - **Accept:** a death within the service's own stop grace period plus a margin of its stop signal
    is no `container_event`, up to the longest grace period the plan allows. `status` gives, per
    service, how many of its containers run and whether autoscaling stopped it on purpose, in
    optional fields that older readers ignore. An app without scaling reports as before. The agent
    reads the controller's state through a read-only mount, and says that copies on other servers
    are unknown to it.
  - **Effort:** medium.

- [x] T10010 Verify, advise and the scheduled check know the scaling setups (after T10009, for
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
    - A copy on another release than `app` is named by `status` and `verify`. `drift` lists what is in
      the pool's project. For an app at a provider without `controllerToken`, `advise` prices a pool
      at one that has it; no move is needed.
    - A plan without scaling gives the same results and files as before.
  - **Effort:** high.

## Before 0.2.18: what the architecture review found

- [x] T10013 Moves refuse copies on other servers (its own pull request, first)
  - **Owns:** `packages/agents/src/{retarget,move,cloudflare-move}/**`, their tests,
    `docs/guide/{retarget,split-placement,cloudflare-move}.md`
  - **Accept:** decision 11. Nothing changes before the refusal, which says how to scale back. After
    a move, the scheduled check's secret names every server.
  - **Effort:** medium.
- [x] T10014 One hold and the copy's lock (after Wave 1)
  - **Owns:** `packages/core/src/holds.ts`,
    `packages/connectors/ssh-host/src/{autoscale,autoscale-workers,crash-loop,copy-control,app-control}.ts`,
    `packages/agents/src/{app-control,replica,rotate,snapshot}/**`,
    `packages/iac-templates/src/workflow/**` where they name a marker, and their tests
  - **Accept:** points 1 and 2 of the amendment. A test finds the same check in every rendered
    script. `opscrew stop` stops `app` first. A promotion holds the app and leaves idle copies
    stopped. `renderSerialCopyRollbackScript` and the copy command's `rollback`, which nothing uses, go.
    A copy without figures that blocks a scale-out alerts.
  - **Accept also (#517's review):** once the new recipe is in place, a server that no longer runs
    copies loses the controller's key line, web copies included
    (`planCopyControl({ enabled: false })`). A failed removal is said and tried again.
  - **Accept also (#517's fixes):** `opscrew restore` refuses while a copy that was told to stop still
    finishes its job, also on a server where the plan no longer has that worker. Today its check
    sees only the copies the plan has, and provision only names the copy and says to wait.
  - **Accept also (#520):** the window of `opscrew cloudflare move --finish` holds the controllers, so no
    autoscaler starts a copy while a bucket is copied. Without it, a copy that starts and ends between
    the window's looks isn't seen. The hold ends with the window, also when it rolls back.
  - **Effort:** high.
- [x] T10022 Publish a promotion made during a Cloudflare move (after T10014)
  - **Owns:** a new module in `packages/agents/src/provision/`, its call in `run.ts`, the texts in
    `packages/agents/src/{cloudflare-move,replica}/**`, `docs/guide/{cloudflare-move,databases}.md`
  - **Accept:** from #529's review. When the primary's server is lost after the switch of
    `opscrew cloudflare move`, `db promote` works, but neither `provision` nor `move --finish` can go
    on, so the deploys stay paused. `opscrew provision` then does only this, in this order: it
    publishes the promoted files after their approval, with no call to Cloudflare or a server
    provider; it stores every deploy secret the promotion changed, for every server, after a
    `github-secrets` approval; and it lets the deploys go on. Without the second step the next deploy
    writes the old primary's address back. `--plan-only` shows the same, a run that stops at any step
    goes on when run again, and `move --finish` works afterwards.
    Also `opscrew retarget` after the app's own server was lost with the primary on it: today it
    creates the server, then refuses its first deploy because of the promotion's pause, which the
    guide ends by hand. It ends that pause itself after the same checks as provision, or refuses
    before it creates or stores anything.
  - **Effort:** high.
- [x] T10015 A controller that doesn't run is seen (after T10014)
  - **Owns:** the controllers' scripts for the run line, `packages/agents/src/status/controllers.ts`,
    `packages/iac-templates/check/**`, their tests
  - **Accept:** point 3. `status` shows the last run, why it waited and a pause. A lasting refusal is
    logged when it starts and then once an hour.
  - **Effort:** medium.
- [x] T10016 The plan and the guides say what is built
  - **Owns:** `packages/plan-schema/src/{controller-policies,placement}.ts`,
    `packages/agents/src/provision/crash-loop.ts`, `packages/agents/src/design/scaling.ts`, their
    tests, `docs/guide/{scaling,rollback,start-stop}.md`
  - **Accept:** `on-demand` is refused for the web too until T10008. The crash-loop install refuses
    worker copies on other servers. Decision 10. Design warns when `scaleInBelow` is at least half
    of `scaleOutAbove`. The guide says CPU is per core, and to run `opscrew provision` after 0.2.18.
    `request_latency_ms`, accepted and then refused, goes from the schema.
  - **Effort:** medium.

## Wave 2: servers on demand

- [x] T10017 (shared: plan-schema, contracts) The pool in the plan (after T10016)
  - **Accept:** the amendment's points 7 to 9 and 12: provider, location and sizes, slots in the
    network, the most it can cost, and one function for all copies, which each command there uses.
    Pool copies are in neither `app.servers` nor `servers` today, so T10013's refusal of a move and
    `opscrew restore`'s check must use that function too.
  - **Effort:** high.
- [x] T10018 Hetzner's calls and probe (after T10017)
  - **Accept:** list, create, delete, price and probe as one contract in `packages/contracts`. Points 5
    and 13, DNS zones and Storage Boxes included. The OpenTofu pool root, its script, its
    passphrase and its own addresses (`infra/pool.ts`) are removed.
  - **Effort:** high.
- [x] T10019 The pool program (after T10018)
  - **Accept:** points 4 to 7 against a fake provider: a lost answer, a failed create, a failed
    delete, an outage, a wrong clock, every file on `app` lost, and a price that rose.
    Where started hours are billed whole, a slot gets no new server before the hour paid for its
    last one has ended; without that record it waits a full hour. Otherwise a slot that is replaced
    every 56 minutes pays about 797 hours a month, not the approved 744.
    What the controller expects to spend is the environment's fixed cost plus the created copies,
    rounded to cents. Today it counts `app`'s own server at the pool's price, so it can refuse a
    copy that was approved. A pool whose cap equals the most that design quotes starts every copy.
    The kept controller's calls to the removed `autoscale-pool-action.sh` are replaced, and `stop`'s
    guard reads this program's own record instead of `.controllers/pool/.provisioned-copies`, which
    nothing writes since T10018.
    From T10018's review: a created server that isn't ready after a set time is deleted (a failed
    first start leaves it off for good), and a price in another currency than the approved one is
    refused, as the pool's project can belong to another account than `HCLOUD_TOKEN`'s. A create
    that is refused, say for a size out of stock, waits longer before each next try.
  - **Effort:** xhigh.
- [x] T10020 A created copy (after T10019)
  - **Accept:** points 10 and 11. A deploy during a create, and a rotation, end with every copy on
    the right release and settings. From #533's review, each of these reaches created copies, or
    says why it needn't: `desiredAutoscaleOf`, `controlledCopies`, the edge's upstreams, a canary,
    `rollback`, `values set` and deploy secrets.
    - `opscrew db promote` works with created copies, also while the old primary's server is down:
      that is when it is needed. T10017 refuses it and names `provision`, which must reach that
      server.
    - After `opscrew rotate deploy-key`, no created copy accepts the old key: it is replaced, or
      the rotation refuses until it can be.
    - From #552's review: whatever starts a copy on a created server (deploy, start, restore,
      rotation) first has its name in `pool.wanted`, and reads `pool.slots` again after that.
      Otherwise the program may delete the server under it.
    - From #555: two created servers that died, with no other copy left to tell, are given up while
      the pool stays. The removal's `stop_created` uses `created-copies.sh stop-all`, and deletes
      that script too. `requireNoLeftPool` stays where `requireNoCreatedCopies` goes.
  - **Effort:** xhigh.
- [x] T10021 Removal, `destroy`, `status` and `drift` (after T10019)
  - **Accept:** points 15 and 16. A deletion that fails keeps the token and names what remains.
    `verify`, `secure`, `logs` and the resource figures count created copies, or say that they
    don't. The file that 0.2.17's `opscrew rotate controller-token` could write
    (`/etc/opscrew/controllers/<app>/controller-token`) is deleted. From #533's review: the plan alone can't say that a created server is gone.
    - A slot leaves the plan, and the pool's provider or location changes, only after the old list
      is empty. Else the old provider's server bills on where no list is read, and two servers can
      share a key and an address.
    - Until then a record on this computer makes restore, promotion, rotation, `stop` and moves
      refuse, also when the pool is already out of the plan and `provision` didn't run or failed.
    - From T10018's review: `status` calls an outage at the provider an isolation alert. A probe
      that couldn't be read is a note there, as in `drift`.
    - From T10020's design: when `app` is dead, the created servers can be deleted from this
      computer with the pool's token. `provision`, `destroy` and `opscrew retarget --server-lost app`
      (feature 105) use it. `retarget` names them and what they cost in its first approval, deletes
      them before it creates anything, and goes on without them. Today it refuses an app with
      created copies and names `provision`, which needs `app`.
    - From #552's review: taking the pool away starts no copy on a server that is about to be
      deleted, and "The servers on demand are being taken away" opens no alert. After a restart
      of `app`, the removal writes `remove 1` again with the present start.
    - From T10020 (#560): removal also deletes `.controllers/created*`, root's `slot-*`,
      `first-boot-*` and template files, and the keys of slots that left.
    - Left to others (#555): two created servers that died while the pool stays (T10020), and
      `retarget --server-lost app` with created servers (T10504 in feature 105).
  - **Effort:** high.
- [x] T10008 Web and worker servers on demand (after T10017 to T10021)
  - **Accept:** decision 9, FR-10010 and point 14. `on-demand` is accepted. The rehearsal also catches
    a read-only token, which the probe can't see at Hetzner, and `docs/guide/hetzner.md` says that
    OpsCrew also reaches `api.hetzner.com`. The live test at
    Hetzner comes after the release (the founder, 2026-12-23): its steps and cost are in the pull
    request, and `docs/e2e-coverage.md` says "Not tested live". Until then the rehearsal (point 14)
    proves on each user's own account that a server can be made and deleted. From #552's review: the
    install refuses when the pool's project already has servers with this app's labels but not the
    pool's own id (`plan.md`, point 13). Two projects with the same app name and environment
    would otherwise delete each other's.
    - From T10020 (#560): `provision` asks for the pool's credential (`planPoolCredential`) before
      its step and passes `controllerTokenProbed`; a pool in a preview environment is refused; and a
      first install asks for one approval of the pool's, the network's and the controller's plans,
      or its text says how many follow.
    - The whole-install tests cover workers on demand too, not only web copies.
  - **Effort:** high.

## Wave 3: servers on demand at every hourly provider (for 0.2.18; the founder, 2026-12-23)

Hetzner, Scaleway and the others below follow one contract (T10018).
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
  - **Accept:** `controllerToken`, with T10018's calls, its probe and the
    rehearsal. A token that reaches anything outside its pool is
    refused. The live tests come
    after the release (the founder, 2026-12-23): their steps and cost are in the pull request, and
    each provider gets its "Not tested live" row in `docs/e2e-coverage.md`, as usual. The probe is what protects the
    user until then, so any answer it doesn't expect stops the install. From #552's review: where names
    aren't unique and the list can lag, the package itself rules out a second server for a name.
    A provider whose first boot is a script, or that has no firewall outside the server, needs its
    own way to the same closed ports, or stays out (from T10020).
  - **Which (lead, 2026-12-24, from the documentation read while building):** Scaleway and OVHcloud,
    which have a boundary inside the user's account, and DigitalOcean with a team of its own for the
    pool. UpCloud and IONOS don't meet ADR 0042's point 13 and stay out (research.md, "T10012"). They,
    Linode, Vultr and Kamatera get no pool of their own: an app there uses a pool at a provider that has
    one (ADR 0042, 2026-12-23, point 8).
  - **The probe** also takes a real server outside the pool, found with the provisioning
    credential, and requires the controller's credential to be refused on it. An empty list proves
    nothing. It refuses an owner's or administrator's credential.
  - **Effort:** high.
