# ADR 0042: Scaling controllers: a bounded autoscaler and a one-time crash-loop rollback, run on the app's own server

**Status**: Accepted (2026-12-04, feature 058 Wave B). The core's lead settled the open points at
the end; two product questions wait for the founder. It follows the standing approvals of ADR 0026, 0033 and 0034 and builds on
[ADR 0039 (scaling across servers)](0039-scaling-across-servers.md), ADR 0023 and ADR 0028. The
founder approved the two bounded operations on 2026-11-30 (#84), and constitution 1.13.0,
Principle I, holds their limits. Pull request #137 holds the pure policy library this ADR's
controllers run.

## Context

Feature 058's Wave B adds two programs that change a running app without asking each time:

- **an autoscaler,** which adds and removes stateless copies of the web service within an approved
  recipe;
- **a crash-loop rollback,** which sends a release that passes its health check and then keeps
  restarting back to the previous release, once.

Pull request #137 builds only their decisions: `packages/plan-schema/src/controller-policies.ts`
(the policies) and `packages/agents/src/scaling` (`evaluateAutoscaleDecision`,
`evaluateCrashLoopRollback`). They are pure functions:

- They validate every input with zod.
- They take a lease and controller state.
- They return idempotent targets: `targetCopies`, `targetStatelessCopies`, and `ensureCopy` or
  `removeCopy` of a named copy from the plan's `app.servers`.
- A crash-loop decision disarms the controller after one rollback and asks for 019's deploy pause.
- It takes its target only from the declared previous-release source.

Nothing installs, runs, holds a credential or alerts yet. The lead's review of #137 left five points
to this ADR: where the controllers run, their credential and its isolation probe, how copies are
created, the alert channel, and the host plans that install and remove them.

These facts shape the decision:

1. **State.** OpenTofu's state lives on the user's computer, in `.opscrew/<...>/tfstate`. With
   OpenTofu it is encrypted (`TF_ENCRYPTION`, Principle III), with the passphrase in
   `~/.opscrew/projects/<project>/.../state_passphrase` (ADR 0010, `agents/src/shared/engine.ts`).
   Nothing on a server can create or delete a server in that state today.
2. **019's rollback runs through GitHub.** It is a workflow dispatch with the digest, plus the
   repository variable `OPSCREW_DEPLOY_PAUSED` (ADR 0023). Both need a GitHub credential, and
   GitHub can't limit dispatching workflows or writing variables to one environment. A program on
   a server that held one could deploy any digest to any environment of the repository.
3. **The server already keeps most of what a rollback needs.**
   - `.env` and `.env.previous` in the app's folder hold the running and previous `APP_IMAGE`.
   - `.start.outcome` holds the last switch's outcome.
   - `.schema/<hex>` holds each version's migration record (ADR 0028 D9, for eight tools).
   - `.start.lock` is the lock that deploys, snapshots and drills already share.
   - The start script itself is streamed to the server by each workflow run and not kept.
4. **Copies (ADR 0039).**
   - A copy is a named server in `plan.servers` and `app.servers`, created by `provision`'s
     approved IaC plan.
   - The front server `app` balances across its own kamal-proxy and each copy's app-proxy on the
     copy's WireGuard address, with health checks.
   - Deploys roll the copies one at a time, `app` first.
5. **Alerts.**
   - Feature 017's scheduled check reads each server through the check key's forced command
     (`CHECK_KEY_COMMAND`), opens a GitHub issue, and can post to a webhook.
   - Feature 046's server report (`uptime-report` host step) sends signed statuses to the user's
     Worker every 5 minutes, which posts status changes to the same webhook.
   - ADR 0034's drills use exactly this path: the drill records on the server, and the check
     alerts.
6. **Providers bill differently.**
   - The provider definition says how (`offering.billing`: hourly, or monthly prepaid; removal by
     deletion or by cancellation at the end of the term).
   - The founder's roadmap entry decides what a copy is for each kind:
     - where billing is hourly, created when needed and deleted when not;
     - where it is monthly, servers the user keeps;
     - on the user's own servers, the ones the user lists.

## Decision

### D1. Both controllers run on the app's primary server, `app`, as a program a host plan installs

- **The pattern is the address updater's (0033) and the uptime report's (046):**
  - a readable script;
  - two systemd template units per controller, `opscrew-crash-loop@<app>` and
    `opscrew-autoscale@<app>`, each a service and a timer;
  - a recipe file;
  - all installed by a host plan approved by its hash through `ApprovalGate`.
- **The units run as the deploy user,** the user that deploys and the check key's command already
  run as. They need its Docker access and its app folder, nothing more.
- **The crash-loop controller is a local decision.**
  - It reads restart counts and the previous digest on the server where they are.
  - It rolls back without a network call outside the app's own servers.
  - Its timer runs every 30 seconds and returns at once outside a release's observation window.
- **The autoscaler runs on `app` too,** because `app` is the front server.
  - It already reaches every copy over WireGuard.
  - Its proxy is the one that sends requests to the copies.
  - Its timer runs every 60 seconds, which matches the default trigger duration
    (`sustainedSeconds` 60) and the shortest cooldown the policy allows (`cooldownSeconds` 60).
- **The two are split into separate units and recipes,** so either can be installed alone. The
  crash-loop rollback is useful on an app with one server and no copies at all.
- **Not in CI.** A scheduled workflow is editable by anyone who can push to the repository, so
  bounds checked there are no bounds (ADR 0026's context). It runs at most every 5 minutes, late
  when GitHub is busy, and costs minutes in a private repository.
- **Not in the server agent (0036).** The agent is read-only by construction (a socket proxy that
  passes only reads, no command message), and only installed with a dashboard token. Giving it
  writes would break the property that the dashboard relies on. The agent may show the
  controllers' records later, read from their files like a deploy's progress.
- **Not on the user's computer** (not always on), **nor in a hosted service** (Principle II: no
  hidden state in an OpsCrew service).

### D2. The program: a POSIX script for facts and actions, and the #137 library for decisions

- **The decisions are #137's evaluators, as they are,** bundled into one Node script with esbuild,
  the way the server agent is (`packages/server-agent/scripts/gen-bundle.ts`).
  - The script runs in the pinned Node image the agent uses, through
    `docker run --rm --network none --read-only`, with no Docker socket and no mount but its input.
  - It reads one JSON document of facts on standard input and prints the evaluator's decision.
  - It can't act at all.
- **The facts and the actions are the script's,** a readable POSIX script like 0033's and 0034's.
  It gathers the facts, runs the decision, checks the decision again against the recipe, and then
  runs only one of a fixed set of actions:
  - start a copy;
  - drain and stop a copy;
  - re-render the front's upstreams;
  - run the rollback switch.
- **A decision the script doesn't expect** (an action outside the set, a copy outside the recipe,
  a digest other than the recorded previous one) is refused, recorded and alerted. The decision
  program is a second check, never the only one.
- **Where the bundle lives** is `@opscrew/controllers` (decided point 1). The evaluators import only contracts, core,
  plan-schema and zod, so they can move as they are.

### D3. What a copy is: a kept pool first, created servers in a later amendment

**Version 1, the one this ADR settles: a kept pool.**

- **The copies are the servers already in `app.servers`,** created, hardened, meshed and deployed
  by `provision` and the deploy workflow exactly as in ADR 0039.
- **The autoscaler only starts and stops the app's web container on them** and takes them in and
  out of the front's rotation. It never creates, resizes or deletes a server, a volume or a record.
- **The recipe's `statelessCopies` are a subset of `app.servers` that host no service and no
  replica,** which `checkAutoscalePolicyForPlan` already enforces.
- **What version 1 does:**
  - On a sustained trigger, it starts the next copy in the recipe's order on the release the deploy
    left on it, waits for its health check, and adds it to the front's upstreams.
  - On cool metrics (every trigger reported and below its scale-in threshold), it takes the last
    started copy out of the upstreams, waits the plan's `deploy.drainSeconds`, and stops its
    container. Scale-in only happens with `allowScaleInRemoval`.
  - It keeps between `minCopies` and `maxCopies` web copies serving, `app` counted.
  - It works on the `edge` load balancer (0039 D3). It refuses the `provider` and `cloudflare`
    kinds of #135, whose members are resources in OpenTofu's state that only a credential can
    change.
- **What version 1 doesn't do:**
  - It saves no money. Each kept server is billed whether its container runs or not, and design
    says so plainly. Running every copy all the time costs the same.
  - Its use is a server shared with nothing else but capacity held back. It is also the base
    version 2 adds creation to: the lease, the drain, the upstreams, the records and the alerts.
  - It never scales a worker. Workers have no request trigger, and a stopped worker's queue
    waits. Workers' copies stay as ADR 0039 runs them.
  - It scales only on `cpu_percent` and `memory_percent`, read with `docker stats` on each web
    server. A recipe with `request_latency_ms` is refused at install until a front proxy metric
    is chosen (decided point 4). Since #525 the plan's schema refuses it, so none reaches the
    install (amended 2026-12-23).
- **Version 2, created servers,** comes as an amendment to this ADR before anyone builds it. The
  copy becomes a server the controller creates and destroys at a provider whose servers bill by
  the hour. Its prerequisites:
  - **Billing:** the provider bills hourly with no setup fee, read from its definition. A monthly
    prepaid server is a purchase the controller may not make, and a server cancelled at the end
    of its term keeps billing.
  - **State:** a root of its own for the pool, `infra/pool`, vendored like every root. Its state
    lives on `app`, encrypted with a passphrase of its own that no other root shares. That needs
    OpenTofu on the target, since state encryption is OpenTofu's only (Principle III). The user's
    main root no longer holds those servers, or each `provision` would undo the controller's work.
    `destroy` reads the pool's state from `app` and destroys the pool first.
  - **The mesh:** a WireGuard address and key for every name in the pool, assigned at install and
    already a peer on every other server, so a new copy joins without changing another server.
  - **The image:** a created copy gets the running image from `app` over WireGuard
    (`docker save` piped to `docker load`), so no registry credential is on any server.
  - **The credential:** D5.
  - **Removal:** destroying a pool server is a delete. The recipe that allows scale-in is
    installed with `allowDestroy` and the typed phrase (D10).

### D4. Version 1 credentials, and the isolation check

Version 1 holds no cloud, registry or GitHub credential. Its reach is:

- **On `app`:** the deploy user's Docker access and app folder. That is root on that server in
  practice (the docker group), which is why the server must run nothing else.
- **On each copy:** a copy-control key, generated on `app` at install. Its private half is in
  `/srv/apps/<app>/.controllers/` (0600, the deploy user's), and the host plan holds its SHA-256
  only.
  - Each copy server's `authorized_keys` lets it run only OpsCrew's copy command for this app
    (`restrict,command="..."`, as 0026 D3 and the check key do).
  - That command accepts `status`, `stats`, `start`, `stop` and `rollback <digest>`, with strictly
    checked arguments.
  - It acts only on this app's web service in this app's folder, starts only the image in that
    copy's `.env`, and rolls back only to the digest in that copy's `.env.previous`.
  - It never touches a volume, a database or another app.

**The isolation check runs at install, with the host plan's inspection, and again in every change
plan.** The plan is refused, with what to change, when any of these fails:

- `app`, or any server in `statelessCopies`, runs something of another app or environment:
  - another app (the host plan's `otherApps` is not empty, so ADR 0035's shared servers are
    refused);
  - another environment (a preview server, or previews placed on this environment's server by
    0026's opt-in);
  - another app's runner.
- The environment is a preview environment.
- The target is not a server: Portainer, a hosting account, this computer and the server-less
  hosts are out of scope. A home server (0033) may have the crash-loop rollback but no autoscaler,
  since 0033 D1 refuses several servers.
- The copy-control key's public half is anywhere but this app's copies, with the forced command.

So the constitution's "if the provider cannot enforce that isolation, the standing approval MUST
be refused" is met in version 1 by the servers, not a provider: a server shared with another app
or environment is refused.

**What the plan, design's summary and the guide say** (the constitution requires all three), in
these words or close to them:

> The crash-loop rollback (and the autoscaler) run on your server `app` as its deploy user. They
> hold no cloud, GitHub or registry credential. On `app` they can use Docker, which reaches every
> container and file on that server; with copies, a key on `app` lets them run only OpsCrew's copy
> command for this app on each copy. They can reach this app's containers in this environment on
> these servers, and nothing of another app or environment. Anyone with root on these servers, or
> in their docker group, can use that access beyond the recipe's limits. That includes the deploy
> runner, so anyone who can push to the branch that deploys, edit the deploy workflow or read the
> deploy key in the repository's secrets.

### D5. Version 2's cloud credential: a declared capability and an isolation probe

This is for the amendment. It is settled here so version 1 builds nothing that blocks it.

- **The capability is optional, in the provider's `declaration.json`,** beside #135's
  `loadBalancer`, for example `"controllerToken": { "isolation": "project" }`.
  - It means the provider can issue a token that reaches only one project or account part, which
    then holds only the pool's servers.
  - A provider without it can't host created copies: design says so and offers the kept pool.
  - `pnpm gen:providers` writes it like the other declared facts.
  - Shared prose never names which providers have it. The registry is the one list, and the guide
    shows it in a generated block.
- **The probe is a function in the provider's connector,** `probeControllerToken`, which the
  registry requires when the capability is declared. Read-only, like the address updater's token
  check (`agents/src/home/token.ts`), it checks that:
  - the token works;
  - it is not OpsCrew's own provisioning token;
  - it can create a server in the pool's scope;
  - every server, volume, network, firewall, key, snapshot, image and load balancer it can list
    is the pool's own (by the pool's names and labels).

  Anything else it can see refuses the approval, naming what it reached.
- **Where it's held:** on `app`, 0600 root, handed to the controller's unit through
  `LoadCredential=` and to the engine on standard input. It is never in the repository, GitHub,
  the plan or a log. The host plan holds its SHA-256 only.
  `opscrew rotate controller-token` replaces it.
- **Who can exceed the cap with it:** anyone with root on `app` or in its docker group can create
  servers with it up to what the provider's project allows, beyond the monthly cap. The plan, the
  summary and the guide say so, and the guide says to set the provider's own server limit or
  spending alert for that project where it has one.

### D6. Bounds are enforced on the target, across concurrent and retried runs

- **The recipe is a file on `app`,** `/srv/apps/<app>/.controllers/<controller>.json`.
  - It holds the policy as plan-schema parses it, the price table (D8) and the environment's name.
  - Its SHA-256 is written into the unit by the host step.
  - The script refuses to run, records `recipe-changed` and alerts, when the file's hash differs.
  - `opscrew status` compares the installed hash with the last approved one.
- **The lock** is the app's `.start.lock` (`flock -n`), the one deploys, snapshots and drills
  hold.
  - A run that can't take it does nothing and writes nothing to `actions.log`; its run line says
    `busy` (amendment of 2026-12-23).
  - A deploy that finds a controller holding it waits, as it waits for a snapshot.
  - A canary rollout in progress (#136) is skipped the same way.
- **The lease is a record on the target,** in the controller's state file
  (`/srv/apps/<app>/.controllers/<controller>.state.json`), written under the lock. The caller's
  word never counts.
  1. With no lease, or an expired one, the run writes its own: the systemd invocation id as
     `holder`, and an expiry at the action's time limit.
  2. It calls the evaluator with that lease.
  3. When the evaluator returns an action, the run writes `lastScaleAtMs` first, then acts.
  4. A run that crashed mid-action leaves both. The next runs get the library's `cooldown` until
     the lease expires, and the cooldown counts from the attempt, not from a success that never
     came.
- **The state is observed, not remembered.** `activeStatelessCopies` comes from each copy's
  `status` (its container running and its address in the front's upstreams), every run.
  - Every action is idempotent: `start` on a running copy and `stop` on a stopped one change
    nothing.
  - A retried decision converges on the same `targetStatelessCopies`.
  - A copy that doesn't answer makes the run refuse (`refused-state`). It is recorded, and alerted
    once it persists past the cooldown.
- **The copies enforce their own part** through the copy command (D4). A changed script on `app`
  still can't make a copy run another image, roll back to another digest, or touch another app.

### D7. The crash-loop rollback

- **Not built for several servers:** the install refuses a plan with web or worker copies on other
  servers.
- **The deploy records each release on the server,** in a small `.release` record written at the
  switch, with the previous one kept as `.release.previous`. It holds:
  - the digest;
  - when the switch finished;
  - its outcome;
  - whether the release command ran;
  - the migration record's hex (0028 D9), or none.

  The deploy also keeps the start script it ran as `.controllers/start.sh`, so the rollback runs
  the same switch the deploy would.
- **The library's inputs map to those files:**
  - `releaseDigest`, `deployedAtMs` and `initialHealthCheckPassed` come from `.release`;
  - `restartCount` is the sum of Docker's `RestartCount` over this release's web containers, which
    run with `restart: unless-stopped`;
  - `releaseMarkers` come from the two records;
  - the target comes from `recordedDigestImage`, which is `.env.previous`'s `APP_IMAGE`, given
    only when that image is present on the server (`docker image inspect`).
- **Only the `recorded-digest` source on a server.** `opscrew-<env>-previous` (ADR 0023 D4) needs a
  registry read from the server, which would put a registry credential there. Design writes
  `recorded-digest`, and the install refuses `opscrew-previous-tag` on a server target. In the
  usual case both name the same release: the deployment before the running one.
- **Schema compatibility** (decided point 2): the release is compatible when the tool's migration
  record is the same for the running and the previous release, and is otherwise unknown, which
  stops with an alert.
- **On `rollback-once`, the script:**
  1. With copies, takes each copy whose container crossed the threshold out of the upstreams
     first, so the others serve.
  2. Runs `.controllers/start.sh <digest> rollback` on `app`, the 019 switch without the release
     command or a database step. Then it runs the copy command's `rollback <digest>` on each copy,
     one at a time, as a deploy rolls.
  3. Writes the pause and the disarmed state (`nextState`).
  4. Records the action and alerts.

  Servers, volumes and the database are never touched (`keepServers`, `keepDataVolumes`,
  `databaseStep: "keep"`).
- **The pause is on the target,** `.controllers/paused`, naming the digests and the time.
  - The deploy's server step refuses while it exists. The run fails with a plain message: deploys
    are paused after an automatic rollback, and `npx opscrew rollback --env <env> --resume` ends
    it.
  - The next OpsCrew command that reads the server offers to set 019's `OPSCREW_DEPLOY_PAUSED` too
    (a `github-settings` approval), so pushes stop starting runs that fail.
  - `opscrew rollback --resume` clears both and re-arms the controller, with a host plan step
    approved by its hash. Re-arming changes no bound, so it needs no typed phrase.
- **Without an alert path, no install.** The environment must have 017's check with its key on the
  server, or 046's server reports; otherwise the plan is refused, since the constitution requires
  an alert after a rollback and when compatibility can't be established.

### D8. The autoscaler

- **Metrics:**
  - `cpu_percent` and `memory_percent` of the web container on each active web server, averaged.
  - The script keeps the last samples in the state file and gives the library each value with the
    seconds it has stayed past its threshold (`sustainedSeconds`).
  - A copy that reports nothing makes that metric unreported, so scale-in waits, as the library
    already requires.
- **Scale-out:**
  1. The copy command's `start` on `ensureCopy`.
  2. Wait for the copy's health check through its app-proxy, within the deploy's timeout.
  3. Add the copy to `.controllers/active-copies`.
  4. `start.sh upstreams`, a new mode of the deploy's own start script, re-renders the front's
     upstream list from that file and reloads the edge, with the deploy's put-back-on-failure. The
     controller never edits a proxy file itself.
- **Scale-in:**
  1. Remove `removeCopy` from `active-copies`, then `start.sh upstreams`.
  2. Wait `deploy.drainSeconds` and two of the front's health check intervals.
  3. The copy command's `stop`.

  These are the library's `drain-copy`, `verify-drained` and `remove-copy`.
- **Deploys and inactive copies:** the deploy still rolls every server in `app.servers`. On a copy
  that isn't in `active-copies`, it pulls and creates the new release's container without starting
  it, so a later `start` runs the current release. The upstreams the deploy renders come from
  `active-copies` too.
- **The budget, fed to the library as it is:**
  - `fixedMonthlyCost` is the monthly price of every server and add-on of the environment outside
    the web servers.
  - `unitMonthlyCost` is the dearest web server's price, with its `provider` and `serverType`.
  - Prices come from the provider's catalogue at design, are written into the recipe with their
    date, and are bound by its hash.
  - The install refuses unless the whole kept pool's real bill (every server, running or not) fits
    the cap. That is the number a kept pool costs.
  - Own servers are priced with `billing: "kept"` (decided point 3), since the library refuses a unit
    price of 0.

### D9. Records, the audit log, alerts and `opscrew status`

- **Every action and refusal is a line on the target,** in `/srv/apps/<app>/.controllers/actions.log`
  (JSON lines, append-only, the deploy user's, 0640). Each line holds:
  - the time, the controller and the recipe's hash;
  - the decision's `action` and `reason`;
  - the copy names, or the `from` and `to` digests;
  - the lease holder.

  No-ops are not logged, as in the library's `record*Audit`. No address, secret or log line of the
  app goes in.
- **The audit log:** `opscrew status` reads the new lines over its existing read path and appends
  each one once, by its time and holder, to the user's audit log through `recordAutoscaleAudit`
  and `recordCrashLoopAudit`, marked as the target's. The target's log stays the record of what
  happened while no one was at a computer.
- **Alerts go through the two existing channels, with no new secret on the server:**
  - **017's check:** the check key's command gains a fixed read of each app's last alerting line
    (like its drill read), and `check.mjs` opens an issue for it and posts to the webhook.
  - **046's server report:** it gains a `controller` status, and the Worker posts its changes.
  - **What alerts:** every crash-loop result that carries `alertOwner` (a rollback, a stop for an
    unknown schema or an invalid target, a disarmed controller seeing a new crash loop), a changed
    recipe file, an unreachable copy, and a scale-out refused by the budget while a trigger stays
    hot. A scale-out or scale-in alone doesn't alert; `status` shows it.
  - **The delay:** the check's interval (60 minutes by default in a private repository), or 5
    minutes with 046's reports. The guide says so. Point 5 is the founder's.
  - **Not a webhook on the server:** the webhook is the repository's, shared by every environment,
    so a copy on one environment's server could post as any of them.
- **`opscrew status` shows, per controller:**
  - armed, disarmed or paused;
  - the installed recipe hash against the approved one;
  - the active copies and the cooldown left;
  - the last five actions;
  - the open alert.

### D10. The host plans that install, change and remove them

- **Three new host step ids:**
  - `crash-loop` and `autoscale` on `app`: script, units, recipe, the decision bundle, and the
    copy-control key when there are copies;
  - `copy-control` on each copy: the copy command and its `authorized_keys` line.

  `planController` plans them from `DesiredHost`, and a teardown or an undo removes them, as
  `planUptimeReport` does.
- **The hash covers every bound:**
  - the recipe's whole policy;
  - the price table and its date;
  - the timer intervals;
  - the script and bundle versions and their SHA-256;
  - the copy-control key's SHA-256;
  - the server names.

  Any change is a new plan, a new hash and a new approval.
- **The approval** is `kind: "host-apply"` with `planHash` and `confirmPhrase: "<app>-<env>"`:
  - **For the autoscaler:** with `allowDestroy` whenever `allowScaleInRemoval` is true, since the
    constitution makes "permission to remove a copy or its dedicated server" a destructive approval
    at install. The details say it removes copies within the recipe without asking again.
  - **For the crash-loop rollback:** without `allowDestroy`. It replaces the crashing container
    with the previous release and keeps every server, volume and the database, so nothing it does
    deletes data.
  - **For both:** the details carry D4's text and list every bound. `--approve <hash>` works in
    scripts, and `--yes` never grants it.
- **Changing a bound** (`opscrew design`, then `opscrew provision`) shows the old and new recipe
  side by side in a new host plan. The installed controller keeps the old bounds until the new
  plan is applied.
- **Removal** is a `setup` plan with the step's `remove: true`, or the teardown of `destroy`, with
  the same typed phrase.
  - It stops and deletes the units, scripts, recipe, key and copy commands, and keeps
    `actions.log`.
  - Removing the autoscaler starts every stopped copy and puts it back in the upstreams, which
    returns the app to ADR 0039's manual copies, with no change in cost.
  - It needs no `allowDestroy`, since it removes no copy.

### D11. Managed clouds keep their own autoscalers

- **On a managed cloud (ADR 0040), the cloud's own autoscaler is the controller.** The roadmap
  puts ECS services' target tracking (Application Auto Scaling) in this phase, as the lead's own
  part. The cloud's container platforms that already scale between a fewest and a most do the
  same.
  - These are resources in OpenTofu's state, approved with `iac-apply` by hash. The cloud enforces
    the fewest and most tasks and the cooldowns on the target, and OpsCrew holds no credential at
    run time.
  - This ADR's program doesn't run there.
- **The constitution's clause still applies to that recipe,** read this way:
  - **The plan:** the plan names the service, the triggers, the cooldowns, the fewest and most, and
    the cap.
  - **The cap:** design refuses when the fixed cost plus the most tasks at their price exceeds the
    cap, since the cloud can't refuse a scale-out on cost.
  - **Scale-in:** the approval has the typed phrase and `allowDestroy` when scale-in is on.
  - **Who can exceed:** the plan names who can change the bounds: whoever can change the scalable
    target or the service's desired count in the account. The deploy role holds no
    `application-autoscaling` permission, which SecOps' static checks test. It does hold
    `ecs:UpdateService` on the service, which a deploy needs and which IAM cannot narrow to the
    task definition, so it can also set the desired count past the most tasks. Amended
    2026-12-04 (#155): the plan, design's summary and the guide say so in plain words, as the
    constitution asks. That means anyone who can push to the deploy branch, edit the deploy
    workflow or use its GitHub environment can exceed the bounds and the cap. They never claim
    the autoscaler pulls such a count back: it does so only on a scale-in alarm, and not at all
    with scale-in off.
- **The crash-loop counterpart there** is the platform's deployment rollback where it has one.
  Whether it counts, since it acts during the deployment rather than after the health check
  passed, is the lead's call in that part.

### D12. The plan fields come with their installers

`scaling.autoscale` and `scaling.crashLoopRollback` join `DeployPlanSchema` in the pull request that
installs each controller, not before (Principle IX: a plan never accepts a field nothing acts on).
Design writes `previousReleaseSource: recorded-digest` on server targets.

## How the constitution's requirements are met

| Principle I, 1.13.0 | Where |
|---|---|
| The recipe's plan names the stateless copies, triggers, cooldowns, min and max, and the monthly cap | D10: the recipe in the host plan, all of it under the hash; #137's `AutoscalePolicySchema` |
| Enforce the bounds, including across concurrent or retried decisions | D6: the lock, the lease and `lastScaleAtMs` written before acting, observed state, idempotent actions, the copy command's own checks |
| Refuse to scale out unless the cost is known to fit the cap | D8: the hashed price table, the library's `refused-budget`, the install's full-pool check |
| Drain a copy before removing it | D8: out of the upstreams, `drainSeconds` and health intervals, then `stop` |
| Removing a copy or its server needs the destructive approval at install | D10: `allowDestroy` and `<app>-<env>` when `allowScaleInRemoval` is true; D3 for version 2's deletes |
| Crash-loop plan: threshold, window, how the previous release is found | D7, D10: `CrashLoopRollbackPolicySchema` in the recipe; `recorded-digest` |
| Roll back once per release; keep servers and volumes | D7: `rollback-once`, `disarmController`, `rolledBackReleases`; the switch without a database step |
| Stop and alert when schema compatibility can't be established | D7: `.release` markers, `stop-schema-unknown`; D9: the alert |
| Alert after a rollback | D7: no install without an alert path; D9 |
| Database restores and schema changes are outside both | D7: `databaseStep: "keep"`, no release command |
| The credential is isolated to the app and environment, or the approval is refused | D4: the isolation check refuses shared servers; D5: the capability and probe for version 2 |
| Scope enforced on the target; actions in the audit log; new plan for changed bounds | D1, D6, D9, D10 |
| Plan, design summary and guide say where the credential is, what it reaches, who can exceed | D4's text in all three; D5 for version 2 |

## Consequences

- **The crash-loop rollback works on any app on its own servers,** with or without copies, at no
  cost. It is the part most users get value from first.
- **Version 1's autoscaler costs nothing new and saves nothing.** Design must say so before the
  user turns it on, or it reads as a cost feature it isn't.
- **The deploy workflow changes once:**
  - the `.release` record;
  - the kept `start.sh`, with an `upstreams` mode;
  - the refusal while paused;
  - inactive copies updated without starting.

  Every server environment needs `opscrew provision` and its pull request before installing
  either controller, and the install says so until then.
- **A program with Docker access on `app`,** run every 30 or 60 seconds. Each decision starts a
  short Node container: about a second of CPU a minute.
- **Two records of the same action,** on the target and, once read, in the user's audit log.
- **No new secret anywhere in version 1.** Version 2 adds one cloud token per environment, on its
  `app`, and the state of the pool's root there.

## Alternatives considered

- **The controllers in a scheduled CI job:** editable by anyone who can push, at most every 5
  minutes and late when GitHub is busy, minutes in private repositories, and a credential reachable
  by the repository's admins. ADR 0026 rejected bounds checked in a workflow for the same reason.
- **The server agent:** read-only by design and optional; making it write would change what the
  dashboard's users were told it can do.
- **The whole controller in Node with a filtered Docker socket:** a rollback creates containers
  with a full configuration, which no path filter can limit. The POSIX script with fixed actions,
  plus a decision container with no socket, keeps the library as it is and the powers small.
- **019's rollback through GitHub from the server:** it needs a GitHub token that can dispatch any
  environment's deploy and write every variable, which the constitution's isolation forbids.
- **Copies created through OpenTofu from day one:** it needs the pool's own root and state on the
  server, static mesh peers, image transfer and a provider token with a probe. That is version 2,
  and none of it is needed to meet the constitution with kept servers.
- **A webhook URL on the server for faster alerts:** the webhook is shared by every environment of
  the repository.
- **The previous release from the registry's `opscrew-<env>-previous` tag:** a registry read
  credential on the server, for a value the server already has.

## Follow-up pull requests

Each is reviewable alone and tested with fakes only: fake `docker`, `flock`, `ssh` and `systemctl`
on `PATH` for the scripts, as the address updater's script tests do; fake hosts for the host plans;
fixture logs for `status` and the check. Docker-backed tests run only with `OPSCREW_DOCKER_TESTS=1`.
None needs a live server.

1. **Library follow-ups** (plan-schema, agents, and `@opscrew/controllers`).
   - The `billing` pricing input (decided point 3) and the migration-record compatibility (point 2).
   - A pure `controllerInstallIssues(plan, facts)` for D4's isolation check and D7's and D8's
     refusals: shared server, previews, target kind, load balancer kind, unmeasured metric, no
     alert path, `opscrew-previous-tag` on a server, the full pool over the cap.
   - Tests: a table of plans and facts, each refusal's message.
2. **The deploy's records and the pause** (iac-templates workflow).
   - `.release` and `.release.previous`, the kept `start.sh`, and the deploy step's refusal while
     `.controllers/paused` exists.
   - Tests: script snapshots, and the workflow tests that already run the start script against a
     fake Docker.
3. **The crash-loop controller on one server.**
   - The decision bundle and its generator, with a test that the committed bundle is current, as
     `server-agent`'s `bundle.test.ts` does.
   - The `crash-loop` host step, its units and script.
   - `scaling.crashLoopRollback` in the plan, provision's plan and `ApprovalGate` request (typed
     phrase, no `allowDestroy`), and `rollback --resume` re-arming.
   - Tests:
     - the script against fixture app folders for each library outcome;
     - the hash changing with every bound;
     - the refusal of a changed recipe;
     - the lock and lease across two concurrent runs and a crashed one.
4. **Records, alerts and status.**
   - `actions.log` read by `status` and copied once into the audit log.
   - The check key command's new read, `check.mjs`'s issue, the uptime report's `controller`
     status and the Worker's text.
   - `docs/guide/rollback.md`'s section with D4's text.
   - Tests: fixture logs, the check's snapshot tests, the Worker against its fake KV and fetch.
5. **Copy control.**
   - The `copy-control` step and command on copies.
   - The crash-loop rollback across copies (take the crashing copy out, then roll one at a time).
     **Not built:** it is `115` in [the roadmap](../../specs/roadmap.md).
   - Tests: the command's argument checks (another app, another digest, a path), and the serial
     rollback against fake hosts.
6. **The autoscaler, version 1.**
   - `scaling.autoscale` in the plan, the `autoscale` step, metrics and samples, `active-copies`,
     `start.sh upstreams`, and the deploy updating inactive copies without starting them.
   - The budget feed, the `allowDestroy` rule, and `docs/guide/scaling.md` with D4's text and the
     plain "saves no money" line.
   - Tests:
     - each library decision driven end to end through the script with fake copies;
     - a copy that doesn't answer;
     - drain order;
     - a lease left by a crashed run;
     - removal starting every copy again.
7. **Version 2,** after its amendment:
   - the declaration capability and `probeControllerToken`, registry validation and generated
     prose;
   - the pool's root and its state on the target;
   - the static mesh peers and image transfer;
   - the token's storage and rotation.

   Tests use each provider's fake API, and the probe's refusal is tested for every resource kind.

## Decisions on the open points

The core's lead settled points 1 to 4 and 7 on 2026-12-04. Points 5 and 6 were signed off on
2026-12-06 (founder & engineering lead).

1. **Where the bundle is built:** a new package, `@opscrew/controllers`, below iac-templates like
   `server-agent`. It receives #137's evaluators as they are, the decision program's entry and the
   bundle generator. The lead adds the package and refreshes the lockfile.
2. **Schema compatibility:** relaxed. A release is compatible when the tool's migration record
   (0028 D9) is the same for the running and the previous release, whatever the release command
   did, since the rollback runs no release command. Tools without records stay unknown, so the
   controller stops and alerts. This is a one-field change to the library.
3. **Kept-pool pricing:** option A. The pricing input is `billing: "per-copy"` (today's rule) or
   `billing: "kept"` with a constant monthly total. Only the hashed recipe sets it, never the run.
4. **A latency trigger:** version 1 refuses `request_latency_ms`. A metric source for each front
   proxy is research for a later change.
5. **Alert delay (accepted, 2026-12-06):** accept the delay for the default path, disclose it
   plainly in `docs/guide/scaling.md` and the install plan's approval details, and recommend 046
   (push/managed alerts) where the DNS and hosting setup allow it.
6. **What ships as "autoscaling" first (accepted, 2026-12-06):** pull requests 1 to 5 (crash-loop
   rollback and copy control) and pull request 6 (version 1 kept-pool autoscaling) both ship.
   The crash-loop rollback ships for an app on one server only; the one on several servers is
   `115` in [the roadmap](../../specs/roadmap.md).
   Version 1 is clearly labeled as a fixed kept-pool controller (warm copies stopped/started, fixed
   monthly server cost) and establishes the verified loop, lock, lease, drain, and audit foundation
   for Version 2 (on-demand cloud pool, PR 7).
7. **The audit log:** the target's append-only `actions.log`, copied once into the user's audit log
   when `status` reads it, is the controllers' audit record. The address updater (0033) and the
   restore drill (0034) record their changes the same way, on the target, and `opscrew status`
   shows them. No program on a server can write to the user's computer at the moment it acts.

No other point needs the approval model changed. Every install, change and removal is a host plan
approved by its hash with the typed `<app>-<env>`, and `allowDestroy` where the constitution asks
for it.

## Amendment: Version 2 — On-demand cloud pool (2026-12-06, #194; accepted 2026-12-06, founder & engineering lead)

**Never installable; see the amendment of 2026-12-23 on created servers.**

This amendment settles **Version 2 (on-demand cloud pool)** of the autoscaling controller (D3/D5
amendment signed off 2026-12-06), building directly on Version 1's loop, lock, lease, drain, and
audit model (Follow-up PR 6).

1. **Provider eligibility (`controllerToken` capability + hourly billing):**
   - A cloud server provider opts into on-demand autoscaling pools by declaring optional
     `controllerToken: { isolation: "project", envVar: "<ENV_VAR>" }` in its `declaration.json`.
   - The provider registry (`@opscrew/providers`) refuses any declaration with `controllerToken`
     unless:
     - `offering.billing.model === "hourly"` and `offering.billing.setupFee === false`;
     - `offering.removal.kind === "delete"` (no term-end cancellation that keeps billing);
     - the provider's connector implements `probeControllerToken`.
   - Shared prose never hardcodes which providers support it; the registry is the single source of
     truth.

2. **Read-only isolation probe (`probeControllerToken`, Constitution Principle I):**
   - Runs at install, on every `opscrew rotate controller-token` before any plan is approved, and
     read-only during `opscrew status` and `opscrew drift` when the controller token is available in
     the operator's environment.
   - Verifies that:
     - the token authenticates against the provider API;
     - the token is **not** identical to OpsCrew's own provisioning token;
     - (since 2026-12-24 by the pool's own random id, never by labels or names alone: feature 100's
       `plan.md`, point 13)
     - every server, volume, network, firewall, SSH key, snapshot, custom image, load balancer,
       primary IP, floating IP, certificate, and placement group visible to the token belongs
       strictly to this app's pool (matching pool labels `managed-by=opscrew` and
       `opscrew-pool=<app>`, and for servers, a name in the approved `statelessCopies` pool).
   - Any resource outside this app's pool refuses installation/rotation (and surfaces as drift in
     `status`/`drift`), naming every foreign resource's kind, id, and name.

3. **On-server pool root & encrypted OpenTofu state (`/srv/apps/<app>/.controllers/pool/`):**
   - Each pool environment uses a vendored OpenTofu root rendered by `@opscrew/iac-templates`
     (`renderPoolInfraRoot`) using the provider's server module with `for_each = var.active_copies`
     and OpenTofu native state encryption (`pbkdf2` + `aes_gcm`, `enforced = true`).
   - The pool state lives on `app` at `/srv/apps/<app>/.controllers/pool/terraform.tfstate`,
     encrypted with a dedicated pool-only passphrase stored strictly root-owned `0600` at
     `/etc/opscrew/controllers/<app>/pool-state.passphrase` (never shared with the user's main
     OpenTofu root passphrase).
   - Pool copy names are not managed by the user's main OpenTofu root, so subsequent
     `opscrew provision` runs never undo the controller's scaling state.
   - `opscrew destroy` destroys the pool root on `app` first before tearing down `app`.

4. **Static WireGuard mesh peers & registry-free image transfer:**
   - Every copy slot in `statelessCopies` receives a pre-assigned static WireGuard keypair and
     deterministic private address at install time, registered as a static peer on `app` and all
     persistent servers. Creating or destroying a pool copy never modifies WireGuard configuration
     on any other server.
   - Newly booted pool copies receive the running release image directly from `app` over WireGuard
     (`docker save "$RUNNING_IMAGE" | ssh ... "docker load"`), keeping container registry
     credentials completely off every server.

5. **Scoped credential storage, rotation, and blast-radius disclosure (D5):**
   - The pool controller token arrives strictly on stdin at host-plan apply time, is verified
     against `controllerTokenSha256` in the approved plan, and is stored strictly root-owned `0600`
     at `/etc/opscrew/controllers/<app>/controller-token` (passed to the bounded root pool helper
     via systemd `LoadCredential=`). It is never written to git, GitHub, plans, or logs.
   - `opscrew rotate controller-token` probes the replacement token with `probeControllerToken` and
     replaces `/etc/opscrew/controllers/<app>/controller-token` via a hash-approved host plan.
   - Plan approval details, design summaries, and `docs/guide/scaling.md` explicitly disclose that
     anyone with root on `app` or in its `docker` group can use the pool token to create servers up
     to the provider project's quota beyond the monthly cap, and recommend setting a provider
     project server limit or spending alert.


## Amendment: workers that scale on their queue (2026-12-23, #502; approved by the founder, 2026-12-23)

D3 said the autoscaler never scales a worker, since a worker has no request trigger. The app itself
can say how long its queue is, so that reason no longer holds. Details are in
[specs/100-worker-autoscaling/plan.md](../../specs/100-worker-autoscaling/plan.md).

1. **The same controller.** The recipe gets a `workers` section. Web and workers share one unit,
   lock, lease, cap and `actions.log`, and one run makes at most one change.
2. **What scales:** a worker's service on a named server, between its fewest and most copies. A
   `single` worker, cron, release commands and native games never do.
3. **The trigger** is a command of the recipe, run in the app's image with the worker's environment
   on `app`. It prints one number. Anything else is no reading: nothing changes, and it alerts once
   this outlasts the cooldown. Its output is never logged.
4. **The copy command** accepts `worker-status`, `worker-start` and `worker-stop` for the workers
   named in that server's forced command, and no others.
5. **Scale-in** sends the worker's stop signal and lets a later run see it stopped, so a long job
   never holds the deploy's lock. A created server is deleted only after that.
6. **The budget** has the environment's cap, unchanged, and a share for each worker. A scale-out
   must fit both.
7. **Created servers** follow version 2 above: the same pool root, token, isolation probe and
   eligible providers. They run no web container and open no port.
8. **Who can exceed the bounds** is as D4 and D5 say. In addition, whoever can change the app's
   image can change what the backlog command prints, and so when it scales, but not past the
   counts or the budget. The plan, design's summary and the guide say so.

## Amendment: one hold, and created servers without OpenTofu (2026-12-23, #502)

Version 2 shipped in 0.2.17 as code and a guide section, but no command installs it. Its only
record of the created servers is on `app`: losing a file there deletes servers that serve, or
leaves servers that cost money and that nothing knows. This replaces points 3 and 4 of version 2,
the state, mesh and image of D3, and point 7 of the workers' amendment. Points 1, 2 and 5 stay, as
changed here: `probeControllerToken` is now `ServerPoolApi.probe`, which a connector gives through
`serverPool`, and a provider's `envVar` is now `envVars`, since some need several values. Creating servers through the provider's API is no longer a rejected alternative:
with the pool's state on `app`, `provision` didn't know those servers either.

1. **One hold.** `.snapshots/.held` says who holds the app: empty for a restore, else
   `rotation <hash>`, `move <id>` or `promotion <id>`; or `encryption <time>` after the data was moved
   into its encrypted volume (feature 081), until the first deploy of the encrypted plan. That one
   stops deploys, the controllers and the copy command, but not the unlock or a start of the
   containers that are there: they use the volume already.
   - One table in `@opscrew/core` lists every marker and what it stops. The check rendered from it
     is in every script that starts, stops or deploys a container, right after the lock.
   - Whoever stops the app to change its data writes the hold first, on `app` and on every server
     where it stops something, and removes it last.
   - The controllers also wait while the app is stopped, its data is locked, its deploys are
     paused or a canary runs. They read a canary from its container and kamal-proxy, and wait too when
     Docker can't say (#605).
2. **The copy command takes its server's lock** for every start and stop, and answers 75 while a
   deploy or a hold has it. The controller puts the copy back and tries again at its next run,
   without spending the cooldown. A web `start` names the release `app` runs; no other starts.
3. **Every run leaves a mark:** `.controllers/<controller>.run` holds one line, the time and `ok` or
   why it waited. `status` and the scheduled check alert when it is over 10 minutes old, or gives
   the same reason for over 30, except for an app stopped on purpose.
4. **Created servers have their own program,** `opscrew-pool@<app>`, with its own timer. It never
   takes the app's lock.
   - The controller writes the names it wants to `.controllers/pool.wanted`, and treats a created
     server that is ready as a kept one.
   - The program is a typed adapter in the decision program's image, with network access. It runs
     as the deploy user and gets the token through `LoadCredential=`. It checks its recipe by the
     hash in the root-owned drop-in, and refuses a name, a count or a price outside it.
   - While a server is made or deleted, that worker, or the web, gets no other change.
5. **The provider's list is the state.** Each run lists everything that carries the pool's own random id
   (2026-12-24; until then the pool's labels). Nothing without it is counted, used or deleted.
   - The program looks for a name before it creates it, and creates one server at a time.
   - It labels the address and disks that come with a server.
   - It deletes what isn't wanted, every run, until the list shows nothing of it: server,
     addresses and disks.
   - Anything unwanted, unfinished or failing for 10 minutes alerts.
6. **A server is deleted** only after its copy is seen stopped. Where started hours are billed
   whole, that waits for the last five minutes of the paid hour, by the provider's own times.
   Until then it is a spare that the next scale-out takes first. One exception (T10020): a copy
   that isn't on the current release and settings, and whose server hasn't answered for three
   minutes, is given up and deleted at once. It holds nothing, and for a worker nothing else ends
   its jobs. While `app`'s own tunnel is down no server counts as silent.
7. **The most it can cost** is checked at install: the environment's fixed cost, plus each slot's
   hourly price for 744 hours. A monthly maximum belongs to one server, so a slot that gets new
   ones can pass it. Where started hours are billed whole, a slot waits for its last server's paid
   hour to end before it gets another. The cap is in the currency of the pool's prices; the approval
   names the exchange rate used for the rest of the environment. Before each create, where the provider's API gives the price, the program
   refuses one it can't read or that is above the approved one.
8. **The pool names its own provider, location and server types.** They need not be the app's.
9. **Network:** each slot is a member of the app's own network from the install, with a key made on
   `app`, and a peer of every server its copy needs. The copy opens the tunnel, so its firewall
   lets no new connection in.
10. **A new copy** is set up at first boot like every server OpsCrew creates. Its containers can't
    reach the provider's metadata address, since the first-boot data holds the slot's key. The
    controller then sends the compose file, the settings that each deploy and rotation writes on
    `app` for this, and the image, through a forced command only created copies have. It accepts
    the server's SSH key over the tunnel, and forgets it with the server.
11. **Releases:** `app` compares the image, the compose file and the settings each created copy was
    last healthy on with its own. One that differs is brought up to date in place, one at a time, as
    kept copies are, or gets no traffic and no jobs. The deploy's last step asks `app` for this and
    never fails for it; the controller's next run finishes what was cut off. The workflow never
    opens a connection to a created server (T10020).
12. **Every command counts them.** One function gives the app's copies on other servers, kept and
    created. Restore, database rollback, moves, promotion, rotation, stop, start, the crash-loop
    install and PgBouncer use it.
13. **The token's probe** passes only when:
    - everything the token lists is the pool's, for every kind the provider's API has;
    - OpsCrew's own credential can read something outside the pool, the pool's token gets 403 or
      404 for it, and the pool's token can read the pool's own list;
    - the account or project is the pool's, where the API names it;
    - it is not an owner's or administrator's, and can't make users or credentials.

    With nothing outside the pool to try, only a token the provider itself binds to one project
    passes. Any answer the probe doesn't expect refuses the install.
14. **The rehearsal:** the install makes one created copy, starts the app there, checks it, deletes
    it and waits until the list is empty, while the user watches. The approval says what it costs.
    If it fails, autoscaling stays off and the install names what is left at the provider.
15. **Removal and `destroy`** ask for no servers, wait until the list is empty, and only then remove
    the token. Otherwise they keep it and name what remains.
16. **If `app` is lost,** created servers cost money until `provision`, `drift` or `destroy` runs with
    the token, or the user deletes them. The approval and the guide say so.

## Amendment: a provider's load balancer, and the rollback on several servers (2026-12-27, features 112 and 115; points 2 and 4 approved by the founder, 2026-12-27)

D3 refused the autoscaler behind a provider's load balancer, and D7 refused the crash-loop rollback with
copies on other servers. This amendment allows both within the bounds below. The facts are in
[112's research](../../specs/112-provider-load-balancing/research.md).

1. **Membership by health check.** With `scaling.loadBalancer.kind: provider` the autoscaler may run on
   servers that are kept. Every kept web server stays a target of the balancer for good, and no program
   holds a credential that can change the balancer. A copy joins when its server's gate passes the app's
   health check on, and leaves when the gate answers 503. It is stopped only after the balancer's checks
   had time to see that, plus the drain time.
2. **A copy may start itself.** A kept copy that hasn't heard from the controller for 10 minutes starts this
   app's web service on the release it holds, and lets itself into the load. It doesn't while the app is
   held, stopped, locked, paused or in a canary. It never stops, deletes or changes anything else. This
   stays within the recipe's most copies and its approved monthly cost, and it is recorded.
3. **Servers on demand stay refused** behind a provider's balancer. Created servers live in a project of
   their own that the balancer can't reach, and the programs would need a server of their own that holds
   the pool's token and the app's settings. The founder decides that separately.
4. **Rollback on several servers.** Once per release, when a web copy crosses the approved restart threshold
   within the window, the controller may take that copy out of the load, and switch every web and worker
   copy of this app in this environment back to the previous release, one server at a time.
   - It switches only when every server answers, runs the same release and holds the same previous one, and
     the database's migration record is the same for both releases. Otherwise it does no more than take the
     crashing copy out, and alerts.
   - It never takes the last healthy copy out, never touches a volume or the database, never creates or
     deletes a server, never chooses another release and never tries a second time.
   - A copy's command accepts `rollback` only to the previous release that its own server recorded.
   - When a server fails to switch, it stops there: that server stays out of the load, deploys stay paused, and the
     alert names which server runs which release.
5. **Approval.** Installing any of this is a new host plan, approved by its hash with `<app>-<env>`, and with
   `allowDestroy` as before when scale-in may remove a copy. Controllers installed before keep their old
   bounds until then.

**Note (2027-01-02, feature 126).** Nothing above changes, and no new standing approval comes with it:

- **The gate may be a path.** Where a provider's balancer can't check a port of its own, the gate answers a
  path of OpsCrew's own on the traffic port (point 1). It says only whether the server is in: 200 or 503.
- **Canary releases** work behind a provider's balancer. Each web server splits its visitors itself, so a
  share, a promote and an abort stay host plans approved by hash, and need no key to the balancer. The
  controllers and a copy's own start wait while a canary runs, as before.
- **A lost main server** behind such a balancer is replaced by `opscrew retarget --server-lost app`, with a
  plan approved by hash. Without that, no deploy runs while the main server is gone.

## Amendment: Bounded autoscaling on a Docker Swarm (2026-12-28, feature 113; approved by the founder, 2026-12-28)

D4 placed Portainer and Docker Swarm outside version 1's scope because version 1 starts and stops
Docker Compose containers on named `app.servers`. A Docker Swarm manages copies natively through
`deploy.replicas` on its services, without named extra servers. This amendment extends the
bounded autoscaling controller to a user's own Docker Swarm (ADR 0045) and a Swarm environment
in Portainer (ADR 0012 addendum), keeping every Principle I guarantee intact.

1. **Why neither a Portainer API token nor the app's Git stack may scale services.**
   - Docker Engine / Swarm has no per-service RBAC, and Portainer's Docker proxy
     (`POST /endpoints/{id}/docker/services/{id}/update`) allows any caller who can scale a
     service to overwrite its image, command, environment, secrets, ports, or arbitrary replica
     counts. A Portainer API token therefore cannot enforce a recipe's bounds and is NEVER given
     to the autoscaler.
   - Placing a container that mounts `/var/run/docker.sock` inside a Git-deployed or
     webhook-updatable app stack would let anyone who can push to the deploy branch rewrite the
     stack YAML and gain Swarm manager authority. That is forbidden.
2. **Where the Swarm autoscaler runs (target-enforced scale-gate).**
   - **Own Swarm (SSH):** a local systemd service and timer (`opscrew-swarm-autoscale@<app>`) on
     the Swarm manager (`dataNodeId`), installed by a hash-approved `SwarmHostPlan`, with a
     root-owned recipe file and root-owned SHA-256 drop-in (matching D1 and D6). Where triggered
     remotely, a forced-command SSH key (`restrict,command="/usr/local/libexec/opscrew-swarm-scale <app>"`)
     runs only that helper. It holds no cloud, registry, or GitHub credential.
   - **Portainer Swarm:** a **separate static (string-created, non-Git, non-webhook) stack**
     `opscrew-<app>-scaler`, pinned to `node.id == <dataNodeId>` and `node.role == manager`,
     running `read_only: true` with `cap_drop: ["ALL"]`, no published ports, an `internal: true`
     network, and an immutable content-hashed Swarm `config` recipe bound into `stackPlanHash`.
     It holds **no `PORTAINER_API_KEY`** and no external credential.
3. **Strict replicas-only mutation and concurrency.**
   - Every run checks the recipe's SHA-256, acquires the exclusive lock and on-target lease,
     writes `lastScaleAtMs` before acting, inspects `GET /services/<stack>_<svc>`, asserts
     `Spec.Labels["com.docker.stack.namespace"] === "opscrew-<app>"`, allowlisted service name,
     `Spec.Mode.Replicated !== null`, and `minCopies <= target <= maxCopies`, and sends
     `POST /services/{id}/update?version=<Service.Version.Index>` changing **only**
     `Spec.Mode.Replicated.Replicas` (retrying once on HTTP 409 after re-inspecting).
   - It never modifies images, commands, env, secrets, ports, placements, or services outside
     `opscrew-<app>`.
   - Single-instance services (`app.single`, `worker.single`, `cron`, `recreate`, local volumes,
     `mode: host` public ports) are refused.
4. **Metrics and worker backlogs.**
   - On multi-node Swarms (`Swarm.Nodes > 1`), a read-only `deploy.mode: global`
     (`node.platform.os == linux`) metrics collector on an `internal: true` overlay network
     exposes container CPU/memory stats across all nodes (scraped via `tasks.<collector>` and
     filtered to `com.docker.stack.namespace == opscrew-<app>`). Single-node Swarms read local
     manager stats directly.
   - Worker backlog commands (feature 100) run in a short-lived `--read-only --cap-drop ALL`
     container of the app's currently running digest attached to `<stack>_internal` with a
     5–30 s timeout and 64-byte output cap; raw output is never logged.
5. **Deploys and draining.**
   - On Own Swarm, `opscrew provision` holds `.swarm.lock`, reads current live replicas (clamped
     to `[minCopies, maxCopies]`), and passes them into `docker stack deploy` so deploys preserve
     autoscaled counts.
   - On Portainer Swarm, the scale-gate yields while `UpdateStatus.State === "updating"` and
     reconciles once the rolling update finishes; the guide and design summary state plainly that
     Portainer Git redeploys briefly reset to the stack YAML baseline (`minCopies`) until the
     next evaluation tick.
   - Scale-in relies on SwarmKit endpoint removal plus `stop_grace_period` (`deploy.drainSeconds`
     for web; `stopGraceSeconds` for workers).
6. **Budget, approval, records, and alerts.**
   - Swarm autoscaling runs with `billing: "kept"` (scaling containers on existing Swarm nodes
     changes no server bill; adding Swarm nodes on demand is out of scope).
   - Installing or changing any bound requires a hash-approved `SwarmHostPlan` or `StackPlan`
     with typed `<app>-<env>`, and `allowDestroy: true` whenever `allowScaleInRemoval` is true.
   - Actions and refusals append to `actions.log`, are copied once into the user's audit log by
     `opscrew status`, and alert through the existing check/report channels.
7. **Isolation and mandatory disclosure.**
   - A Swarm that also runs other stacks is allowed (constitution, Principle I), with the disclosure
     below.
   - The plan, design summary, and guide state plainly:
     > The Swarm autoscaler runs on your Swarm manager (`dataNodeId`) as [a local systemd service /
     > a separate static non-Git Portainer stack `opscrew-<app>-scaler`]. It holds no Portainer,
     > cloud, GitHub, or registry credential, checks its hashed recipe on every run, and changes
     > only the replica counts of `opscrew-<app>`'s allowlisted services within `[min, max]`.
     > Because Docker Swarm has no per-service access control, the scale-gate uses the manager's
     > Docker socket (`/var/run/docker.sock`); anyone with root on the Swarm manager, in its
     > `docker` group, or with Portainer administrator access can exceed the recipe's limits or
     > reach other stacks on the Swarm. With worker queue triggers, whoever can change the app's
     > image can change what the backlog command prints, and so when it scales, but never past
     > the approved counts.

## Amendment: a rotation's hold keeps deploys away on every Git host (2027-01-02, #775)

GitHub's workflow reads the variable `OPSCREW_DEPLOY_PAUSED`, so a rotation there pauses deploys
before they start. The other Git hosts' pipelines have no such pause.

1. **The hold is the pause.** For a repository on another Git host, a rotation takes the hold of the
   amendment of 2026-12-23 (`rotation <plan hash>`) on each server its plan changes, before it
   replaces anything at the Git host. No marker and no pause file is added. The pipelines of GitLab,
   Azure DevOps and Bitbucket now check the hold before they write to a server, as GitHub's, Forgejo's
   and Gitea's do; a rotation refuses an older one of theirs before it changes anything.
2. **Order:** no deploy may run when the rotation starts, and it looks again once it has the hold.
   Only then does it replace the deploy secrets, and it waits for any deploy that may have read the
   old ones before it changes a server. Each server's last step ends that server's hold.
3. **What the user sees:** a deploy that starts meanwhile fails at the hold, changes nothing and has to
   be run again. On GitHub it is skipped. A rotation that stopped keeps its hold until it is
   continued or undone.
4. **On GitHub both apply:** the variable stays the pause, and the rotation takes the hold on each
   server as well, once no deploy runs. A deploy that read the variable before it was set meets the
   hold.
5. **Two credentials no server keeps the values of** (the tunnel's access token and the edge's origin
   token) hold the app on its own server under their name, `rotation access-token` or
   `rotation edge-origin-token`, on every host; on GitHub beside the variable, as in point 4. They only
   go forward: the same command finishes one that stopped, and there is no undo. The edge's token is
   finished on the computer that began it, since only that one has the new token: another would make a
   third, and the app would refuse what the edge sends. A storage server's keys take no hold,
   since a deploy has to prove them: none may run before its secrets change, nor when the old key goes.
