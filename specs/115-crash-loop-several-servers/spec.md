# Specification: The crash-loop rollback for an app on several servers (115)

**Feature:** `115` · **Target release:** 0.2.18 · **Origin:** the roadmap (the founder, 2026-12-26), #525, #529 ·
**Facts:** [112's research](../112-provider-load-balancing/research.md), part 5 · **Bounds:** ADR 0042, amendment of
2026-12-27, point 4

## Goal

When a new release keeps crashing, an app on several servers goes back to the last good one by itself, on every
server, once. When OpsCrew can't be sure that this is safe, it takes the crashing copy out of the load and
tells the owner.

## Functional requirements

- **FR-11501 (what it watches):** the restarts of each web copy on its own, against the threshold and window of the
  recipe. Restarts of workers don't trigger it.
- **FR-11502 (out of the load first):** the crashing copy leaves the load, unless it is the last healthy one.
- **FR-11503 (before any switch):** every web and worker server answers, runs the same release and has the same
  previous one with its image. The migration record is the same for both releases. The app's settings haven't
  changed since the previous release was good. Nothing else is running or holding the app. When any of these is
  not so, or not known, nothing is switched and the alert says which.
- **FR-11504 (the switch):** the main server first, then each web copy, then each worker server, one at a time. Each must
  be healthy before the next, and before it takes visitors again.
- **FR-11505 (once):** one rollback per release for the whole app. It is recorded before the first switch, so a restart
  of the program never starts a second one.
- **FR-11506 (half way):** when a server fails to switch, it stops there. That server stays out of the load,
  deploys stay paused, and the alert and `opscrew status` name which server runs which release.
- **FR-11507 (never):** a migration, a change to the database or a volume, a server made or deleted, any other release.
- **FR-11508 (both balancers):** it works with OpsCrew's own balancer and with a provider's (112).
- **FR-11509 (created copies):** they follow the main server's release, as today.

## Success criteria

- **SC-11501:** in the container test with three servers, a crashing release goes back everywhere, and at least one
  copy answers at every moment.
- **SC-11502:** each condition of FR-11503, broken on its own, leaves every server on its release.
- **SC-11503:** the program killed after any step leaves a state that the next run reports and doesn't repeat.
- **SC-11504:** an app on one server renders and behaves as before.
