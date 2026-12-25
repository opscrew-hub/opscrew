# Feature 110: Workers and scheduled jobs for apps on Azure, Google Cloud and AWS

**Status**: planned for 0.2.18. **Issue**: [#575](https://github.com/opscrew-hub/opscrew/issues/575).
**Input**: found with #540. An app with a queue worker or a nightly job runs whole on a server. On
the clouds only AWS runs workers, nobody runs jobs, and `design` can only say so.

## User stories

**US1 (P1): the workers run.** "My app has a queue worker. On Google Cloud it runs beside the web
process, from the same image, with the same settings, and I see what it costs before I approve."

**US2 (P1): the jobs run on time.** A command, or a route called with `CRON_SECRET`, runs on its
schedule in UTC, as on a server. `opscrew logs` shows what it wrote, and `status` how the last run
ended.

**US3 (P1): a design that can do it.** When a kind of compute can't run what the app has, `design`
picks one that can, or names it when the user chose the compute.

**US4 (P2): stop and start.** `opscrew stop`, `start` and `restart` work for an app on a cloud: web,
workers and schedules together, with the data untouched.

## Requirements

- **FR-11001** Each enabled worker runs from the app's image, with its settings, sign-in and private
  network, its own memory and its number of copies. A deploy updates it with the web process, and
  the old version gets its stop signal and time to finish.
- **FR-11002** A worker marked `single` never runs twice at once, also during a deploy.
- **FR-11003** Each enabled job runs on its schedule in UTC, a `command` in the app's image, a `route`
  with the same call and secret as on a server. A failed run isn't repeated on its own.
- **FR-11004** Two runs of one job don't pile up: a run may last until the next one is due, and is
  stopped then. `design` and the guide say so, since a server skips the later run instead.
- **FR-11005** A schedule that a cloud can't express is refused at design, with the job's name and
  what to write instead. It is never rounded.
- **FR-11006** Where a cloud gives a shorter time to stop than the plan asks for, `design` says
  which worker and how long it gets.
- **FR-11007** The price in `design` includes every worker copy, and each job by its schedule with
  the length of a run it assumes.
- **FR-11008** The next provision of an app that is already deployed names what it adds. An app
  without workers and jobs renders the same bytes.
- **FR-11009** A schedule may start its own job and nothing else, with an identity of its own. No
  login or secret is in a schedule, a job's definition or the Terraform state.
- **FR-11010** `status`, `logs`, `scan`'s and `drift`'s view of the app include workers and jobs.
- **FR-11011** `stop` keeps schedules from starting anything, and a deploy or provision of a stopped
  app doesn't start it without saying so.

## Success criteria

- **SC-11001** For each kind of compute, a test shows the rendered worker and job, or the refusal
  with the compute that can.
- **SC-11002** One table of schedules is translated for all targets and checked against the times a
  server would run them.
- **SC-11003** Workers and jobs on the three kinds of Compose server run in the container tests.
