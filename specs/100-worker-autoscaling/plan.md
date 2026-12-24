# Plan: Workers that scale on their queue (100)

The lead's decisions of 2026-12-23 for T10002. No outside research was needed: everything builds on
the program ADR 0042 already installs, so there is no `research.md`.

## Decisions

1. **A copy is one worker on one named server.** It is the worker's Compose service there, with its
   `count` containers, exactly as `processes.workers[].servers` runs it today. The app's server
   `app` holds the first copy; the recipe's `copies` name the others in order.
   - Kept: the names are in the worker's `servers`.
   - On demand: the names are in no `servers[]` entry, and belong to this worker alone.
   - A name never serves both the web pool and a worker's, or two workers'.
2. **One controller, not a second one.** `opscrew-autoscale@<app>` gets a `workers` section in its
   recipe, its state file and its decision request. One run takes the app's lock once, and makes at
   most one change, web first, then workers in the plan's order. So the lock, the lease, the cap
   and the record are shared because they are the same ones.
   - A recipe may have only workers. It then skips every web and edge step.
   - A starving worker can't be passed over for ever: after a web change, the next run that may act
     looks at the workers first.
3. **The plan's fields:** `scaling.workerAutoscale`, with `poolMode`, `monthlyBudgetCap` and
   `workers`, each `{ worker, copies, minCopies, maxCopies, cooldownSeconds, backlog, monthlyShare,
   allowScaleInRemoval }`.
   - `backlog`: `{ command, unit: "jobs" | "seconds", scaleOutAbove, scaleInBelow,
     sustainedSeconds, timeoutSeconds }`.
   - With `scaling.autoscale` too, both caps and both pool modes must be equal.
   - The shares may add up to more than the cap. Each scale-out must fit both.
4. **The backlog command runs on `app`** through `docker compose run --rm --no-deps -T` of the
   worker's own service: its image, environment, network and memory limit.
   - **No new power:** the controller's user can already use Docker there. The command comes from
     the hashed recipe. Whoever can change the image can change what it does, as with any release;
     the approval's text says so.
   - **Limits:** `timeoutSeconds` 5 to 30, a container of a fixed name removed afterwards and before
     the next reading, and at most 64 bytes of output read. Standard error is dropped.
   - **Outside the lock:** readings are taken before the lock. If the running release changed
     meanwhile, the run ends without deciding.
   - **Memory:** design counts one more worker container on `app` for it.
5. **The copy command** gets `worker-status`, `worker-start` and `worker-stop`, each with one
   worker's name. The names allowed on a server are in its forced command
   (`opscrew-copy-control <app> --workers <names>`), so the copy itself refuses any other. Without
   them, the installed line stays byte for byte as today.
6. **Scale-in takes two runs, so a deploy never waits for a long job.**
   - The first run takes the copy off `.controllers/active-workers/<worker>`, records it as
     draining, sends the stop (Docker's own, with the worker's `stopGraceSeconds`) and returns.
   - Later runs see it stopped. Only then is it done, and an on-demand server deleted. While a copy
     drains, its worker gets no other change.
   - A server whose worker doesn't answer is never deleted; the run refuses and alerts.
7. **Deploys** read `active-workers` as they read `active-copies`: an inactive copy gets the new
   release's container created and not started. The app's own server passes the list to the workflow
   with the existing notice. Canary and rollback treat an inactive worker the same way.
8. **`minCopies: 0`** stops the copy on `app` too. The backlog command still runs, since it starts a
   container of its own.
   Starting the first copy ignores a cooldown that a stop left, so a job waits for one
   reading. A failed start still counts.
9. **On demand:** ADR 0042's amendment of 2026-12-23. A worker's created server runs that worker
   and nothing else: no web container, no proxy, no open port. The pool's entry gives its size.
10. **The database's connections:** design checks PostgreSQL behind PgBouncer, with the plan's
    `poolSize` or the default. It counts one direct connection for each worker container at its
    most copies, and says so. It checks no other database.
11. **Moves:** a server move, a service's move and a bucket's window refuse while the app has copies
    on other servers, as a restore does. Stopping the copies itself is later work.
12. **One hold, the copy's lock and the run line:** points 1 to 3 of that amendment, for the web,
    worker and crash-loop scripts alike.
13. **A pool has an id of its own** (review of #570, 2026-12-24). Names and the app's labels can be the same in
    another project of the user, so they never prove that OpsCrew made a server. The first `provision` makes a
    random id. It is in the approved plan, in this computer's record and in the program's recipe on `app`, and
    everything the pool creates carries it (a label, a tag, or a part of the name where a provider has
    neither). Only what carries the id is counted, used or deleted. What has the app's names without the id is
    named, and `provision` stops. With both the record and `app` lost, a new id is made and the old servers are
    named for the user to delete.

## Constitution check

- **Principle I:** the recipe names its copies, triggers, cooldowns, counts and cap, is approved by
  hash, and is enforced on the target. Version 1.17.1 clarifies that a worker's copies are
  stateless copies and that the app's own backlog figure is a metric trigger. The founder approved
  this on #502.
- **Principle IV:** the backlog command's output is never logged. A reading in the log is the number.
- **Principle IX:** the schema fields land with the installer that acts on them.

## Order

T10001 stands alone. Then one feature pull request with T10003 to T10007 for kept servers. The
architecture review of 2026-12-23 added T10013 to T10016, which also fix released behaviour, and
replaced T10008's design with T10017 to T10021. T10012 comes last.
