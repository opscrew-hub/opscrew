# Specification: Workers that scale on their queue (100)

**Feature:** `100` · **Issue:** [#502](https://github.com/opscrew-hub/opscrew/issues/502)
· **Amends:** [ADR 0042](../../docs/adr/0042-scaling-controllers.md)

## Goal

An app whose load is mostly background jobs gets more worker copies while its queue is long, and
fewer once it is empty, without anyone at a computer and within bounds approved once by hash.

CPU and memory are poor signals here: workers that wait on slow APIs use little of either while the
backlog grows. So the app itself says how long its queue is.

## Decision

The founder approved this on 2026-12-23 (#502), servers created on demand included. It extends the
bounded scaling recipe of Principle I to workers. Nothing else about that recipe loosens.

## Functional requirements

### The recipe

- **FR-10001 (opt-in):** a worker scales only when the plan's recipe names it. The recipe holds its
  fewest and most copies, the cooldown, the backlog trigger, the pool mode, the copies' names, and
  its share of the environment's monthly cap.
- **FR-10002 (approval):** the recipe is installed by a host plan approved by its hash with the typed
  `<app>-<env>`, and with `allowDestroy` when scale-in may remove a server. Any change to it, the
  backlog command included, is a new plan and a new approval.
- **FR-10003 (who may not):** `single: true` workers, cron, one-off release commands and native
  game servers are refused, with the reason.
- **FR-10004 (at least one):** the fewest copies is at least 1 unless the recipe writes 0 out. With
  0, the plan says that jobs wait until the next reading starts a worker.

### The backlog

- **FR-10005 (the reading):** a declared command runs in the app's own image with the worker's
  environment, on the app's network, with a time limit and memory limit. It prints one non-negative
  number: the jobs that are ready, or the seconds the oldest ready job has waited. The recipe says
  which, for the messages only.
- **FR-10006 (a bad reading):** a non-zero exit, a timeout, or output that isn't exactly one such
  number is no reading. The controller changes nothing, and alerts once this outlasts the cooldown.
  The output itself is never logged, alerted or shown, since it can hold the app's data.
- **FR-10007 (sustained):** a threshold counts only once it has held for the recipe's time.

### Scaling

- **FR-10008 (out):** above the threshold, one copy is added per decision, up to the most copies, and
  only when the resulting monthly cost is known to fit the worker's share and the environment's cap.
- **FR-10009 (in):** below the lower threshold, the last added copy gets the worker's stop signal
  and its full grace period, so it finishes or releases its job. The run doesn't wait for it, so a
  deploy isn't held up. A copy still running after that is
  stopped as a deploy would stop it, and the record says so. A server is deleted only once its
  worker has stopped.
- **FR-10010 (pool modes):** `kept` starts and stops worker copies on servers the plan already has.
  `on-demand` creates and deletes worker servers through the pool root of ADR 0042's version 2, at
  providers that declare `controllerToken`.
- **FR-10011 (no web needed):** a pool with only worker copies needs no second web copy and no load
  balancer, and never touches the edge's upstreams.
- **FR-10012 (web and workers together):** the web autoscaler and the workers' share one lock, one
  cap and one record, so two decisions never spend the same money.
- **FR-10013 (deploys):** a deploy updates running and stopped copies to the same release. A copy
  started later always runs the current one.

### Records and limits

- **FR-10014:** each action and refusal goes to the target's `actions.log`, `opscrew status` and the
  audit log as ADR 0042 D9 describes, and alerts use the same two channels.
- **FR-10015 (isolation):** ADR 0042's isolation check and D4/D5 disclosures apply unchanged. A
  worker's copy command accepts only that worker of that app.
- **FR-10016 (unchanged plans):** a plan without a worker recipe renders byte for byte as before.

## PgBouncer's limits (their own pull request, first)

- **FR-10020:** `options.poolSize` and `options.maxClients` on a PostgreSQL service with
  `pooler: pgbouncer`. Absent, they are 20 and 100, and the rendered files don't change.
- **FR-10021:** they are refused without the pooler, and when `maxClients` is below `poolSize`.
- **FR-10022:** design refuses a `poolSize` that, with the direct connections it can count (the
  release, workers and their copies), leaves no room under PostgreSQL's `max_connections` minus its
  reserved ones. The message gives each number and what to change.

## Out of scope

Scaling by schedule, scaling the database, scale-to-zero of the web process, managed clouds (their
own autoscalers apply, ADR 0042 D11), and reading a queue without the app's command.

## Success criteria

- **SC-10001:** a backlog above the threshold for the sustained time adds exactly one copy, within
  the count and both budget limits, also when two runs overlap or one crashed midway.
- **SC-10002:** an empty queue removes it, and a job running at that moment completes.
- **SC-10003:** a failing command, a changed recipe file and a full budget each change nothing and
  raise the alert.
- **SC-10004:** existing plans, with and without the web autoscaler, render the same deploy files as
  before. An installed web autoscaler gets one update, with a new approval: its `ssh` calls no longer
  read the controller's standard input (`ssh -n`).
