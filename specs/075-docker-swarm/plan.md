# Implementation plan: 075, Docker Swarm and Swarm environments in Portainer

**Spec:** [spec.md](spec.md) · **Research:** [research.md](research.md) · **Tasks:** [tasks.md](tasks.md)

## Summary

Three building blocks are built (#257): the Swarm stack renderer in `@opscrew/iac-templates`, Swarm
environments in `@opscrew/connector-portainer`, and a Swarm host plan in
`@opscrew/connector-ssh-host`. Nothing calls them yet. 0.2.15 wires Portainer's Swarm environments
through the agents (waves 3 and 4). The user's own Swarm over SSH is wired in the next release,
with an ADR for its second host-plan type.

## Design as built

### 1. The stack (`packages/iac-templates/src/swarm/stack.ts`)
- **`renderSwarmStack(plan, ctx, { configs, dataNodeId, image?, replicas?, web?, outputPath? })`**
  returns `{ stack, configs }`. `configs: "file"` writes the settings files next to the stack
  (own Swarm); `"external"` names Swarm configs OpsCrew creates first (Portainer, whose stacks have
  no folder).
- **Config names** are `opscrew-<app>-<key>` shortened to fit Swarm's limit, plus 12 hex of the
  content's SHA-256. A changed file is a new config, because Swarm configs can't be changed in
  place.
- **Networks:** `edge` (overlay, with a way out) and `internal` (overlay, `internal: true`).
  Backing services sit only on `internal`, and the app, workers, cron and companions on both.
- **Data pinning:** `node.id == <dataNodeId>` on every service with node-local data, with one
  replica and `stop-first`. The id comes from `docker info` → `Swarm.NodeID` of the node inspected,
  and the plan binds it.
- **Refusals** (FR-7509): `unsupported(plan, ctx, web, image)` collects every feature the stack
  can't carry, and the render throws one `PHASE_PRECONDITION` naming each one and its fix.
- **`swarmStackEnvKeys(content)`** reads the `${VAR}` names from the rendered stack (`$$` escapes
  skipped). Plans compare them with the values they pass.

### 2. Portainer (`packages/connectors/portainer/src/`)
- **`client.ts`:** `swarmInfo`, `listSwarmServices`, `listSwarmConfigs`, `createSwarmConfig`,
  `createSwarmGitStack` and `createSwarmStringStack`, plus `prune` on stack updates.
- **`inspect.ts`, `facts.ts`, `findings.ts`:** `allowSwarm` reads the Swarm (FR-7510), each list
  with an access label so a refused read is a finding.
- **`plan.ts`, `apply.ts`:** `StackPlan.swarmId`, and the `swarm-configs` change (name → SHA-256),
  both in `stackPlanHash`. Apply checks each config's content against its hash before any call,
  creates the configs, then the stack.

### 3. The own-Swarm host plan (`packages/connectors/ssh-host/src/swarm.ts`)
- **`SWARM_INSPECT_SCRIPT` and `inspectSwarmHost`** read the node's state, its role, the cluster
  id, the node id, the stacks, and the services with their ports.
- **`planSwarmDeploy`** builds `SwarmHostPlan`, version 1, hashed by `swarmPlanHash`. It binds the
  cluster id, the node id, the stack content, the config files' SHA-256 and the variable names.
  `planSwarmRemove` removes a stack.
- **`applySwarmPlan`** starts every changing script with the guard: an active manager, of the
  plan's cluster (exit 3 becomes a plain refusal). Values go on stdin (`encodeEnvStdin`), and
  hijacking names are refused at plan and at apply.
- **The ssh-host copy of the `${VAR}` scan:** ssh-host can't depend on iac-templates, so it keeps
  the same regex and `$$` handling.

## The lead's decisions (2026-12-10 and 2026-12-11)

- **Pin by node id, not by role** (finding 2 of the first review): refusing more than one manager
  holds only at deploy time, while a pin by id holds when a manager is added later. 0.2.15
  additionally refuses a Portainer Swarm with more than one manager (the roadmap's scope), so
  Portainer's facts can't come from a different manager between plans.
- **Settings files are configs, never inline content:** `docker stack deploy` rejects inline
  `content:` in Compose 3.8 files (`docker stack config` fails 4 of the 10 test cases with it).
- **Refuse, never drop:** a plan feature the stack can't carry is refused. Dropping
  `security.basicAuth` would leave the app open.
- **The pin must not move between plans:** the review's L1. The connector checks only the node it
  inspected this time, so the wiring (T7506) records the data node at the first deploy, refuses a
  plan whose node differs, and says how to move the data on purpose.
- **Configs pile up:** `--prune` and Portainer's `Prune` remove services, not configs. After a
  successful update, OpsCrew removes the app's `opscrew-<app>-` configs that no service uses any
  more, and on destroy it removes them all (T7506).
- **The Portainer plan binds the Git stack content** it deploys, since that is what names the
  bound configs, the pinned node and the variables (T7506).
- **The target field:** `target.swarm: true` on the Portainer target, optional and absent for a
  standalone environment (T7505). The lead gives the go-ahead for this shared-file change here.

### Wave 4 decisions (2026-12-11)

- **The updater and webhook connector stacks run on the manager** (T7511): on a Swarm they reach
  Portainer through `host.docker.internal`, so they are placed with `node.role == manager`. 0.2.15
  refuses a Swarm with more than one manager, so that is Portainer's host. The rule "pin by id,
  never by role" is about data.
- **A Cloudflare move of a Swarm app is refused** (T7511): `renderNextConnectorStacks` throws a
  plain-English refusal with `target.swarm`, since the app's next tunnel connector is a standalone
  stack joining the app's network. The move calls it before changing anything; T7506's review
  checks that.
- **Neither overlay network is `attachable`** (FR-7505): services from other stacks join an overlay
  without it, and `attachable` only admits plain containers. T7511 removes it from `edge`.
- **Design learns of a Swarm from the interview** (T7506's report): the interview already reads
  the environment's Docker info, so it records `swarm: true` in `server.json` for a Portainer Swarm
  environment (with the manager's architecture) instead of refusing it, and design copies it into
  `target.swarm`. Design makes no Portainer call of its own, so its callers (environments, retarget,
  the MCP server) need no client.
- **No snapshots on a Swarm:** FR-7509 refuses them, so design sets `deploy.snapshots: false` and
  proposes no `snapshots` with `target.swarm`, and says why (the data stays on its node).
- **Every Portainer read passes `allowSwarm` from the plan:** `inspectAudited` passes
  `allowSwarm: input.target.swarm === true`, so provision, drift and destroy inspect a Swarm.
- **The Git stack content is bound by its SHA-256** (T7514): the plan's desired stack carries the
  SHA-256 of the stack file provision commits, apply is handed the same content and refuses a
  mismatch before any call.
- **Old configs:** the plan's `swarm-configs` change gets a `remove` action (T7514). An update
  plan lists the app's `opscrew-<app>-` configs outside the new stack's set, and apply removes them
  after the stack update; one Docker still reports in use is left for the next run and said so,
  never an error. A teardown plan removes all of them after the stack.
  Configs are labelled `opscrew.app=<app>` at creation, and removal takes only configs with that
  exact label and the app's prefix: a prefix alone matches another app (`shop` and `shop-api`).
- **Swarm volumes are the app's own:** the connector recognises volumes labelled
  `com.docker.stack.namespace=<stack>` as the stack's, so destroy removes them like Compose ones.
- **The Swarm stack serves `/.well-known/opscrew-version`** like the standalone stack (T7515), or
  the deploy workflow's version wait would time out and roll back; and the placeholder stack has a
  Swarm variant that `docker stack deploy` accepts.
- **A failed Swarm rollout is never reported as deployed** (T7516): with start-first updates, old
  tasks keep answering the health route after Swarm keeps or restores them, while the stamp already
  serves the new version. A `swarm-status` service in the app's stack (the read-only Docker proxy
  pattern of ADR 0036: Caddy on a unix socket in a shared volume, GET/HEAD only, 403 for the rest)
  answers exactly two reads about this app: `/services/<stack>_app` and `/tasks` filtered to that
  service's running tasks. Only it mounts the Docker socket; it has no ports and its only network
  is `status` (overlay, `internal`), shared with the stamp alone; it runs on the data node, which
  is the manager in 0.2.15. The stamp writes the version only when the service's image is the new
  one, `UpdateStatus` is `completed` (or absent on a create) and every running task runs it; it
  writes `failed <state>` when, after seeing the new spec, the state turns `paused` or
  `rollback_*`. The workflow's wait fails at once on `failed`, and its rollback runs. No new
  credential reaches CI. Rejected: the updater (another stack, with a way out), a Portainer API key
  in CI (Portainer CE has no read-only role), and the app reporting its own version (app changes).

## Release commands and one-time setups (#619)

The evidence is `research.md`, R5. The lead approved this design on 2026-12-26, with the decisions
below.

### The deploy in stages

One mechanism for both paths. Something outside the Swarm sends up to three stack files, each only
once the one before is done:

- **`before`:** the data services with the plan's settings, their setups, and an idle `release`. The
  app, its workers and its cron are as they run now; on the first deploy they aren't there.
- **`release`:** the release command in `release`. Left out without a release command, and on a
  rollback, which skips both stages.
- **The new version:** the whole new file, with the idle `release` again.

When the command fails, the first stage is sent again: the old version never stopped, and the stack
is at rest. A plan with neither a command nor a setup is one deploy, and renders the same bytes as
before.

- **`release`:** one replica, `restart_policy: { condition: none, max_attempts: 1 }`,
  `order: stop-first`, the app's image, its variables with the owner's login, and `OPSCREW_RUN`, the
  deploy's own number. Swarm runs it once per number and never two at once. It is pinned to the data
  node when the app has a files or SQLite volume.
- **Idle:** the pinned curl image running `/bin/true`, with `OPSCREW_RELEASE: skip`. It holds no
  password, and no later settings change can run the command again.
- **`<service>-init`:** the service's image; waits for the service over the network, then runs each
  step's check and, when that says so, the step, with up to three tries. It may run again at any
  time, and does at each deploy.
- **The first stage is done** when every data service runs its new version and every setup is
  `complete`.

### Who sends the stages

- **Portainer:** the deploy job, as today, by commits to the deploy branch, which hold the whole file
  each time, since Portainer removes what the file doesn't name. The job makes a stage's file from
  the branch's and the new one with an awk program (`workflow/portainer-stages.ts`). The running form
  of `release` is a comment at the end of the approved template (`#release# `), so there is no second
  file, the plan's hash covers it, and drift compares what it compared. The number is the workflow
  run's id and attempt; a rerun with nothing new keeps the branch's own and deploys nothing.
- **How the job learns the state:** from the site. `swarm-status` passes a few more reads and `stamp`
  writes a second line into the file at `/.well-known/opscrew-version` (`swarm/stage-state.ts`).
  `docker stack deploy` updates the services in no fixed order, so "ready" needs 30 seconds without a
  change. In `cloudflare` mode the webhook is called again until Portainer takes it, at most as long
  as the stage may take, as Portainer answers 409 while it deploys and forgets the call.
- **A site GitHub can't reach at the time of a deploy:** with a release command the job stops before
  it writes anything; with setups alone it deploys the new version at once, beside them.
- **The user's own Swarm:** `opscrew provision`, in one approved apply (`agents/src/own/swarm-stages.ts`).
  The first two files are partial and go without `--prune`; the full one goes with it. It reads the
  state over SSH and repeats a deploy that Swarm refuses with `update out of sequence`, at most five
  times. The number is the highest one on the Swarm plus one, so the plan's hash covers all three
  files. A state with another number stops it.

### When the release command fails

- **Portainer:** the workflow fails, names the exit code, and says where the output is: Portainer,
  Stacks, `opscrew-<app>`, the service `release`, Logs; or `opscrew logs --service release`.
- **The user's own Swarm:** provision stops with the exit code and the command's last lines, redacted.

### Two logins

A new app on a Swarm gets PostgreSQL's two logins, as on a server. An app with one login keeps it
and is told how to switch.

### The own Swarm's app image

The own Swarm deployed no app image before (R5), so this comes first:

- **Build:** the environment's workflow builds, scans and pushes the image and tags it
  `opscrew-<environment>.next`. It has no deploy job, no GitHub environment and no login to the
  Swarm; the only secrets it reads are the build's own values. The dot keeps the tag apart from every
  environment's own label, and other environments' retention leaves it alone.
- **Deploy:** `opscrew provision` reads that tag's digest and puts it in the stack file, so the
  plan's hash covers it, and the approval names it. Before the first image it writes the workflow,
  opens the pull request and changes nothing on the Swarm.
- **A private image:** the nodes pull it with the manager's own Docker login, which
  `--with-registry-auth` hands on. OpsCrew stores none: provision asks the manager to read the image
  (`docker manifest inspect`) and stops before the approval, with the command, when it can't.
- **Left out for now, each refused before any change:** a repository off GitHub, and promotion to or
  from an own Swarm (GitHub doesn't know which version the Swarm runs). For the same reason the
  workflow applies no image retention to that environment.

### The lead's decisions (2026-12-26)

1. **The own Swarm's image** as above, in this issue.
2. **A site GitHub can't reach** on Portainer (no web, no domain, or a domain only the user's network
   resolves): the workflow can't learn the state, so design refuses a release command there, with the
   way out in the text. A standalone Portainer stack is not affected.
3. **`swarm-status`'s new reads** are named one by one, for this app's services and tasks only. Only
   `stamp` can ask, on the internal network. It never writes an answer to disk, a log or an error,
   only the run, the state and the exit code; a test looks for the owner's password in everything
   `stamp` and the site emit, also when parsing fails.
4. **Time:** the release command on Portainer has at least 20 minutes, the figure #622 uses for Portainer's release
   commands. The repeats on 409 and on `update out of sequence` are bounded.

`opscrew logs` for a Swarm's services came with #626.

## Delivery waves

- **Wave 1:** research and spec (T7501), done.
- **Wave 2:** the building blocks: T7502, T7503, T7504 and T7509, in #257, with the two review
  rounds' fixes.
- **Wave 3 (0.2.15):**
  - T7505: `target.swarm` in plan-schema;
  - T7510: the ADR 0012 addendum on Swarm stack plans and configs.
- **Wave 4 (0.2.15):**
  - T7506: the agents' wiring;
  - T7511: the Swarm variants of the updater and webhook stacks;
  - T7508: the guide;
  - T7512: the live pass.
- **Next release:** T7507, the own Swarm's wiring, and T7513, its ADR (a second host-plan type).

## Safety (constitution I and IV)

- Every change goes through a plan bound by SHA-256: Portainer's stack plan, or the Swarm host
  plan. Nothing is applied that the plan doesn't name.
- Values never appear in a stack, a plan, a log line or an audit entry. The stack holds `${VAR}`
  only, and values travel in Portainer's `Env` or on stdin.
- Tests use `FakePortainer` and a stubbed `docker` in a real shell. Only the
  `OPSCREW_DOCKER_TESTS=1` test runs Docker, with `docker stack config` and no Swarm change.
