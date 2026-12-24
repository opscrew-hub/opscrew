# Plan: Close and open an app for planned maintenance (107)

**Spec:** [spec.md](spec.md)

## What exists

- `packages/agents/src/app-control` (079): the order over servers, the created copies, the approval, the
  single-use hash, `.stopped`.
- `packages/core/src/holds.ts`: the one table of markers that stop OpsCrew's own scripts (ADR 0042).
- `packages/iac-templates/src/edge/locked.ts` (081): a 503 page from Caddy and nginx that switches within
  one request when a marker file appears or goes.
- A move's window (031) and the deploy's health check of a copy before it gets visitors.

## Decisions

1. **A command of its own, on 079's machinery.** `stop` keeps its meaning. `maintenance` reuses its order,
   shells and approval, without the data services.
2. **One new marker in the core's table:** `closed`, `.maintenance` in the app's folder on every server, with
   the time, the run's id and the reason. It stops the controllers, the copy command and `start`, `stop` and
   `restart`. Deploys go on, but in the closed way (FR-10705). It is not a hold: a restore or a rotation
   takes its hold beside it.
3. **The page follows `locked.ts`:** a marker file that the proxy looks at for each request. It must survive a
   restart of the server, so it isn't in `/run`. T10702 chooses the place, readable by the proxy and
   writable by the app's login without a new sudo rule. Caddy, nginx, OpenLiteSpeed and the user's own
   proxy each get the same answer.
4. **The marker comes first.** `on` writes it on the front server before anything stops, and `off` removes it
   last, so a cut always leaves the app closed (SC-10702).
5. **With a managed load balancer** each web server answers for itself, so the page is on each. Its health
   check there goes on getting 200 while the app is closed. Otherwise the load balancer would drop every
   server and show its own error.
6. **No standing approval.** Both commands are approved by hash each time. The safety model doesn't change.
7. **The deploy's bytes:** the scripts of every server app get the check of the new marker. That is one
   workflow change at the next `provision`, together with this release's others.
8. **The user's own page (FR-10713) goes with `on`, not with a deploy:** `on` puts it beside the marker's place
   on every server that answers visitors, before the marker, written to a temporary name and renamed. So an
   edit works at once, also when a deploy is what went wrong. The proxies serve it as a file, with 503 and
   the same headers, and fall back to the built-in page. `off` leaves the file; the next `on` replaces it,
   or removes it when the repository has none any more.

## Tests

The rendered scripts run under `sh` with fakes, cut at every step. A Docker-gated test restarts the real
proxies while closed and sends requests all the time, with a second app beside it (SC-10701, SC-10703).
