# Close and open an app for planned maintenance (107)

**Issue:** [#569](https://github.com/opscrew-hub/opscrew/issues/569) · **For:** 0.2.18

## Why

Before a restore or a risky migration, all visitors and all workers must stay away while the database
runs. `opscrew stop` (feature 079) stops the app on all its servers, but also its databases, visitors see
the proxy's plain error, and the next deploy opens the app again.

## User stories

- **US1. A risky migration.** The user closes the app. Visitors get a page, workers finish their jobs and
  stop, the database runs. A deploy runs the migration and the app stays closed. The user looks, then
  opens it.
- **US2. Something is wrong.** The new version doesn't answer. Opening refuses, says which copy, and
  visitors still get the page. The user rolls back, still closed, then opens.
- **US3. A server doesn't answer.** Closing fails and names it. The app stays closed.

## Requirements

- **FR-10701:** `opscrew maintenance on [--reason <text>]` and `off`, for a whole environment. Each shows a
  plan first and is approved by its single-use hash, as `stop` and `start` are. `on` also asks for the
  app's name. Both work in scripts, in GitHub Actions and in the MCP server, with `--plan-only`.
- **FR-10702 Closing, in this order:**
  1. the front server answers every request, on every host and path of the app, with 503, `Retry-After`,
     `Cache-Control: no-store` and a small page without outside files. It needs neither the app nor the
     database. One exception: behind a load balancer, the exact path its health check asks for answers
     200 with the same page, because the check can't be told apart from visitors (review of #579);
  2. the web copies get the time the plan gives them to finish open requests, then stop;
  3. workers and cron stop on every server, servers created on demand included, by `SIGTERM` and their own
     grace time;
  4. OpsCrew says what is stopped on each server.
  Databases, caches and queues go on running.
- **FR-10703:** A step that fails, or a server that can't be reached, leaves the app closed. The error names
  the server and what still runs there. Running `on` again finishes the rest.
- **FR-10704:** Nothing opens the app but `off`: no restart of the proxy or a server, no restart policy, no
  autoscaler, no crash-loop rollback, no scheduled check, no deploy.
- **FR-10705:** A deploy, a rollback and a promotion run while the app is closed, with the release command,
  and check the new version directly on each server. The app stays closed, workers and cron stay stopped,
  and the run says so. A canary is refused.
- **FR-10706:** Restores, snapshots and rotations work while closed, and leave it closed.
- **FR-10707 Opening, in this order:** the web copies start and each one's health is checked directly;
  then the workers and cron; then the front server opens. A copy that isn't healthy stops this before
  anything opens, and names the copy. `off --allow-unhealthy` doesn't exist.
- **FR-10708:** `status` says that the app is closed, since when, and why. The reason is the user's text: at
  most 200 characters, only for OpsCrew's own output, never on the page.
- **FR-10709:** The scheduled check, the uptime Worker and the server's reports raise no downtime alert while
  the app is closed, and say that it is.
- **FR-10710:** `stop`, `start` and `restart` refuse while the app is closed and name `maintenance off`.
  `destroy` goes on.
- **FR-10711:** It works on servers OpsCrew created, the user's own servers with OpsCrew's proxy or their
  own, a home server and shared servers, where the other apps aren't touched. With a managed load balancer
  the page is shown too. Elsewhere it is refused before any change, with what to do instead.
- **FR-10712:** An app provisioned earlier needs one `opscrew provision` first. `on` says so before it changes
  anything. An app that never uses this keeps its containers, and its public answers don't change.
- **FR-10713 The user's own page** (Mihailo, 2026-12-24): `opscrew maintenance page` writes the built-in page
  to `opscrew/maintenance.html` in the repository (an app of its own folder: that app's `opscrew` folder),
  for the user to edit and commit. It asks nothing of the server and never overwrites a file that is there.
  - `on` uses that file when it exists, else the built-in page, and its plan says which one. No deploy or
    `provision` is needed after an edit, and `on` for an app that is closed already replaces the page.
  - The file's content is part of what the user approves, by its hash. It is sent as it is, as a static
    file: the proxy runs no template in it.
  - It is one HTML file of at most 512 KiB, UTF-8, styles and images inside it. `on` refuses, before any
    change, a larger or empty file, one that is a link or leads outside the repository, and one in which
    OpsCrew's scan finds a secret. It warns when the page loads something from the app's own address, since
    that gets the same 503 while the app is closed.
  - OpsCrew never changes or deletes the file: not at `provision`, `render` or `drift`.
  - When a server doesn't have the page, it answers with the built-in one, never with an error of the proxy.

## Success criteria

- **SC-10701:** From the first step of `on` to the end of `off`, no request reaches the app and no worker
  takes a job, also through a restart of the proxy, Docker and the server.
- **SC-10702:** Cutting `on` or `off` at any step leaves the app closed, and the same command finishes it.
- **SC-10703:** Another app on the same server answers all the time.

## Not in this feature

- Opening by itself at a set time; a page for each language or environment.
- Letting chosen visitors through while closed.
- Clouds without a server, Cloudflare hosting, GitHub Pages, shared hosting, Swarm and Portainer.
- One service only: `opscrew stop --service` does that.
