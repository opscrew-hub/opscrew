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
  message naming each feature and what to change. The refused features are: a kernel setting, `security.basicAuth`, Cloudflare origin TLS to the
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

## Addendum (2026-12-26, #619): release commands and one-time setups on a Swarm

A Swarm starts everything in a stack file at once, and Portainer deploys one file: the deploy
branch's. So a plan with a release command or a service's one-time setup is deployed in stages, each
its own commit of the deploy job, sent only once the stage before is done: the data services with
their setups, the release command, the new version. The refusals of the addendum above for these two
end here, with one exception below.

- **What is approved.** The stack plan still binds one template. The running form of the service
  `release` is in it as a comment (lines that start with `#release# `), so `stackSha256` covers the
  command and the login it gets. The deploy job makes the stage files from the approved template and
  the file the branch holds; it adds nothing of its own but the image, the version and the deploy's
  number. The approval text names the command and that it runs with the owner's login.
- **No new credential and no new right.** GitHub still can't reach Portainer's API. The job learns
  how far the stack is from the app's site: the file `/.well-known/opscrew-version` gets a second
  line with the deploy's number, the stage and the service it waits for, or for a failure the
  service and its exit code.
- **What reads Docker.** `swarm-status` stays a proxy that answers only GET, for paths named one by
  one: now also this app's data services, setups, `release` and the companions it needs, and their
  tasks. Only `stamp`
  reaches it, on a network with no way out. Docker's answers hold the services' variables, passwords
  included, so `stamp` keeps them in memory and takes only a run, a state, an exit code and an image
  out of them; a test looks for the owner's password in everything it writes, also when it can't
  read an answer.
- **The owner's password** is in the stack's variables in Portainer, as before. In the Swarm, the
  database's own service and its setup, `<service>-init`, hold it all the time, since they set it.
  `release` gets it while its command runs; after it, in the new version and after a failure,
  `release` is an idle container without it. Docker still keeps it for a while where only somebody
  with the manager's Docker can read it: in the service's previous settings (`PreviousSpec`), until
  the next update, and in the ended task, until Swarm drops it from its history. The app, its workers
  and its cron never get it.
- **Without a way for GitHub to the site** there are no stages to follow. Behind the user's own proxy
  the job looks first. A plan with a release command then stops before any change. One with only
  setups goes in one step, as does an app without a domain: the approval says so beforehand, and the
  run in a notice.
- **A run that is cut** can leave the running `release` on the branch. The next run never goes back to
  that file as it is: it puts the idle `release` in it first, so an old migration doesn't run again.
- **Failure.** The new version is never written to the branch. After a failed command the branch
  keeps the first stage, in which the app is as it was; after a failed setup it gets the file before
  back. Drift names a stack that rests between stages.
- **Refused:** a release command when the app has no site that GitHub can reach (no domain, or no web
  process). Without the state the job would have to guess when the command ended.

Rejected: the updater reporting the state (another stack, with a way out to the internet), a
Portainer API key in GitHub Actions (Portainer CE has no read-only role), and a one-shot container
that asks Docker's API to run the command (it would need write access to the manager's Docker).

## Addendum (2026-12-28, feature 113 T11309): scheduled snapshots and restore drills on a Portainer Swarm

- **Scheduled online snapshots and ADR 0034 restore drills in a separate static stack.** Provision
  installs or updates (and removes when turned off in `plan.yaml`, as well as unconditionally on
  `destroy`) a separate static (string-created, non-Git, non-webhook) stack
  `opscrew-<app>-snapshots` pinned to `node.id == <dataNodeId>` and bound into `StackPlan` by hash.
  Before creating, updating, or removing it, OpsCrew verifies that any existing stack with that
  name carries OpsCrew's managed marker (`# OpsCrew-Managed: swarm-snapshot-schedule`) and refuses
  to overwrite or remove a user-owned stack. It holds **no `PORTAINER_API_KEY`**, mounts **no
  Docker socket**, and publishes **no ports**. Its dump services join `<stack>_internal` as an
  `external` overlay network (so `<stack>_internal` stays non-`attachable`) and dump with each
  database's own client using secret-safe env/config credentials; scheduled drills run with
  `cap_drop: [ALL]` and `cap_add: [CHOWN, SETUID, SETGID]` on an isolated `drill_isolated`
  (`internal: true`) network mounting `<stack>_snapshots` read-only, boot an ephemeral local
  database on `/scratch`, restore the latest dump, verify table/collection counts, and wipe
  `/scratch` on every run. Because the scheduled stack has no Docker socket, any schedule that
  would have to stop a service (SQLite, `storage.files`, `deploy.snapshotStop`,
  `snapshots.schedule.stop`, or `storage.volumes[].snapshot: "stopped"`) stays refused on Portainer
  Swarm.
- **Manual `opscrew snapshot`, `opscrew restore`, and `opscrew restore --drill` remain refused on
  Portainer Swarm.** Portainer's Docker proxy runs one-off containers outside Swarm placement
  (cannot pin them to `dataNodeId` across a multi-node Swarm or attach them to the non-`attachable`
  `<stack>_internal` overlay network) and cannot lock out webhook deploys while scaling services to
  `0`. Users who need manual snapshots, restores, or drills on Docker Swarm use their own Swarm
  over SSH (ADR 0045), or a standalone Portainer host.


## Addendum (2026-12-30, Feature 113 T11327): Pull-request previews on a Portainer Swarm

Pull-request previews (`environment.previews`) run on a Docker Swarm in the user's Portainer through a
**preview gate** (ADR 0026, the amendment of 2026-12-30). This replaces the refusal of 2026-12-29.

- **Why not Portainer itself:** its stack webhook redeploys one stack that already exists, and
  creating a stack per pull request from CI would put a `PORTAINER_API_KEY` in GitHub, which
  Portainer can't limit to previews.
- **What OpsCrew creates:** one static stack, `opscrew-<app>-preview-gate` (string-created, no Git, no
  webhook), with the gate and the previews' own reverse proxy and tunnel, through a stack plan
  approved by its hash with `allowDestroy` and the typed `<app>-<env>`. The gate holds the manager's
  Docker socket and no Portainer credential. The pull requests' stacks are made by the gate, so
  Portainer lists them as created outside it.
- **Only a Swarm:** previews on a standalone Docker environment in Portainer stay refused. So does a
  Swarm that runs a production environment.
- **Private images are an opt-in** (`previews.privateImage`): GitHub can't send the gate a registry
  credential, so the app's image on GitHub Container Registry has to be public, or the user lets the
  gate keep a read-only package token of theirs.


## Addendum (2026-12-29, Feature 113 T11313): Dedicated Swarm add-on stacks and global monitoring agents

Add-ons (`observability.monitoring`, `observability.beszel`, `observability.grafanaCloud`,
`gitea`, and `headscale`) run on a Portainer Swarm as dedicated static (string-created, non-Git,
non-webhook) stacks (`opscrew-<addon>`), bound into `StackPlan` by hash and marked with
`# OpsCrew-Managed: swarm-addon`:

- **Global monitoring agents with allowlist Docker socket proxy.** Alloy and the Beszel agent
  render with `deploy.mode: global`, `node.platform.os == linux`, read-only `/proc` and `/sys`
  bind mounts, and no `network_mode: host`. No add-on service mounts `/var/run/docker.sock` (not
  even `:ro`); monitoring agents reach Docker strictly through the global allowlist proxy
  (`packages/iac-templates/src/addons/proxy.ts`) scoped to each agent's read-only API calls.
  Stateful hubs/UIs render with `replicas: 1`, `order: stop-first`, pinned to
  `node.id == <dataNodeId>`.
- **Shared-stack reuse, ownership, and safe teardown.** Each app stack labels `services.app` with
  `dev.opscrew.addon.<addon>: "true"`. A second app reuses an existing OpsCrew-managed
  `opscrew-<addon>` stack, OpsCrew refuses to overwrite or delete any user-owned or Git-backed
  stack of that name, and disabling an add-on or destroying an app keeps `opscrew-<addon>`
  whenever another app stack still carries `dev.opscrew.addon.<addon>`. Since 2026-12-30 the project
  that turned the add-on on owns its settings, as ADR 0045 says for the user's own Swarm.
- **Host bind-mount warning and `portainer` refusal.** Design and provision warn that host bind
  mounts (`/proc`, `/sys`, and the proxy's Docker socket mount) on Portainer Swarm require either
  an Admin API token or `AllowBindMountsForRegularUsers` enabled on the Portainer environment.
  The `portainer` add-on remains refused on `target.provider === "portainer"` because the app
  already runs in the user's Portainer.
