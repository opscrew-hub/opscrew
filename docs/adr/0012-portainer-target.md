# ADR 0012: An existing Portainer as a deploy target

- Status: accepted
- Date: 2026-10-15
- Decision makers: founder, lead

## Context

People who run Portainer CE, often on a NAS, cannot use 009's own-server target: it needs SSH and
Ubuntu or Debian, and it changes the host. They manage everything through Portainer and want OpsCrew
to deploy into it without exposing Portainer to the internet. A live test of Portainer CE 2.45.2
showed that its scheduled Git polling never runs, that stack webhooks work on CE, that a new stack
can take over an outside Compose project with the same name, and that only admins can add registry
entries.

## Decision

- A deploy target `portainer`: OpsCrew changes Portainer only through its API, through a typed
  Portainer adapter, behind an approval of the new kind `stack-apply` bound to the stack plan's
  SHA-256 hash (constitution 1.4.0). It never uses SSH and never changes the host.
- Portainer is reached over HTTPS with its certificate pinned on first use (plain HTTP only for
  localhost); the access token comes from `PORTAINER_API_KEY` and is never stored.
- The app is a Git stack built from an `opscrew-deploy` branch the deploy workflow writes with the
  image digest. Redeploys: by default a tiny updater stack calls the stack's webhook once a minute
  over the local network; as an option the workflow calls it through Cloudflare Access.
- Visitors: a Cloudflare Tunnel in the app stack (default), the user's own reverse proxy, or Caddy on
  80/443.
- Every stack is named `opscrew-<app>…`; only what OpsCrew recorded is changed or removed; data
  volumes are deleted only with the typed app name.

## Consequences

- Provision for `portainer` has up to two approvals (IaC and stack plan); scripts pass both hashes.
- A limited token works but may need a one-time registry entry added by an admin.
- OpsCrew does not harden the host; secure checks only the app and says so.
- Portainer versions before 2.45, Swarm, Kubernetes and Edge environments are refused for now.

## Addendum (2026-12-11, feature 075): Swarm environments

Portainer's Swarm environments are no longer refused when the environment's Swarm has one manager.
The standalone path above is unchanged.

- **The stack plan binds the Swarm.** A Swarm stack plan carries the Swarm's cluster id
  (`swarmId`) and a `swarm-configs` change that lists each config's name and SHA-256. Both are
  inside `stackPlanHash`, so an approval covers that Swarm and those files. Apply refuses a plan
  made for another Swarm. It checks every config's content against its bound SHA-256 before any
  call, and it creates the configs before the stack. Only a setup plan creates configs: a teardown
  or drill plan is refused before that point.
- **Configs are named by their content.** Swarm configs can't be changed in place, so each settings
  file (the Caddyfile, the crontab, a service's files) is a config named
  `opscrew-<app>-<key>-<12 hex of its SHA-256>`. A changed file is a new config. A config of a
  planned name with other content is a finding, never overwritten. Portainer's stacks have no
  folder, so the configs are `external` there and OpsCrew creates them first.
- **Data is pinned by node id, and Swarms with one manager only for now.** Every service that keeps
  data on its node runs one replica, updates `stop-first`, and is pinned with
  `node.id == <id>` (the node OpsCrew inspected, bound into the plan). It is never pinned by role
  or hostname: a second manager, or a renamed node, would start the database on an empty volume.
  A Swarm with more than one manager, or a manager that reports no node id, is a blocking finding.
  That way Portainer's facts can't come from another manager between plans. The node recorded at
  the first deploy is the only one a later plan may use; moving data is a deliberate step.
- **Refused, never dropped.** A plan feature a Swarm stack can't carry yet is refused, in one
  message naming each feature and what to change. The refused features are: a release command, a
  service's one-time setup, a kernel setting, `security.basicAuth`, Cloudflare origin TLS to the
  stack's Caddy, snapshots, variables with reserved prefixes, and an image that isn't a GHCR image
  pinned by digest. Leaving any of them out would deploy something other than what was approved;
  leaving out basic auth would open the app.
- **Old configs are removed only once nothing uses them.** Neither `docker stack deploy --prune`
  nor Portainer's `Prune` removes configs, and a config a running service still uses can't be
  removed. A rolling update can still be running the old task when the stack update returns.
  So after a successful update, OpsCrew removes the app's `opscrew-<app>-` configs that no service
  uses any more, and on destroy it removes them all. Both steps are in the plan.

Consequences: the refusals above stay until each feature has a Swarm form. Swarms with several
managers wait for a way to bind the plan to the cluster rather than to one manager. The user's own
Swarm over SSH needs a second host-plan type, with its own ADR (T7513).
