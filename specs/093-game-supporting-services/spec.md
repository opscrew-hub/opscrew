# Specification: Supporting services on separate servers for native LinuxGSM games (093)

**Issue:** #370 · **Roadmap:** "Game server follow-ups", feature 093 · **Target:** 0.2.18 (the
founder, 2026-12-17) · **Approval:** no standing approval or safety rule changes; the lead records
a note in ADR 0043 (plan.md "The ADR 0043 note")

## Why

A game owner may want one LinuxGSM server and a private database on another server, for the game or
its plugins. Today OpsCrew refuses that layout before any change (#369, L6), so the database is
never skipped silently. The game and its services can only share one host.

OpsCrew already places a Docker app's services on servers of their own, joined by a private
WireGuard network (ADR 0022). This feature lets a native game use the same placement. The game stays
alone on its host under systemd. Its services run on their own servers, set up and deployed the way
a Docker app's are.

A service on another server is published on that server's private address, which the game host
reaches. So this layout gives a native game a stable address for its database. On one host, a
service isn't published on the host at all (research.md R4).

## Scope

**In (0.2.18):**
- **Placement:** a native game's `services` may name an extra server (`services[].server`, with
  `servers` and `network`), on servers OpsCrew creates and on servers the user owns, as for a Docker
  app. The game stays on the app's server. Tests cover both servers at Hetzner and both owned.
- **The deploy:** the native workflow runs the extra servers' steps (services, settings, env files,
  health, scheduled snapshots) before it checks the game. GitHub Actions, and Forgejo or Gitea
  Actions.
- **Secrets per server:** each server gets only its own services' env files. The game host gets the
  game's login in `app.env`, as on one host (plan.md D4).
- **Reach:** the deploy checks that the game host reaches each remote service's port on its private
  address.
- **After a reboot:** the game starts after the private network.
- **Commands:** `status`, `verify`, `secure`, `drift`, `logs --service`, `snapshot` and `destroy`
  cover every server of a native game.
- **Refused before any change, with a plain message:** moving a live game's service between servers,
  and `retarget` of a native game with extra servers.
- **Design summary, runbook, guide,** and the lead's note in ADR 0043.

**Out:**
- **The game on more than one server.** One game process, one host. No replication (#370).
- **Automatic data migration** of a live game's service (#370).
- **Writing the login into the game's or a plugin's config.** The owner does that by hand. Feature
  089's editor refuses secret-shaped fields, and ADR 0043 D5 keeps secrets outside the standing
  approval.
- **GitLab CI, Azure Pipelines and Bitbucket Pipelines:** their schema rule refuses `servers` for
  every app, games included. Unchanged.
- **Moving a game between Docker and native** (092, #371), **several native games on one machine**
  (094), **duplicate deployments** (#367).
- **The single-host gap** (research.md R4): a service on the game host isn't reachable from the game
  at a stable address. Open question Q6.

### Later

- **Moving a live game's service between servers,** with the game stopped through its unit during
  the move's window.
- **Retarget** of a native game with extra servers.
- **The login delivered into the game's config,** through a hash-approved plan and the data helper,
  as feature 091 does for the RCON password. It needs an ADR 0043 amendment the founder confirms.
- **Restores that stop the native game** while a service's snapshot goes back.
- **The game's unit ordered after a mesh network** (056, Tailscale or Headscale). In v1 only
  WireGuard gets the ordering.
- **Limiting the game's network reach** to the private addresses it needs (`IPAddressAllow=`,
  research.md R5).
- **A live test in containers** of two linked servers. v1 tests offline and in the founder's live
  pass.

## User Scenarios & Testing

### User Story 1 - Arma Reforger with PostgreSQL on its own server, on Hetzner (Priority: P1)

An owner runs Arma Reforger (`armarserver`) natively on a Hetzner server. They add a server `data`
to `opscrew/plan.yaml` and set `server: data` on the `db` service.

**Acceptance:**
1. **Given** the plan, **when** the owner runs `opscrew design`, **then** the summary shows both
   servers with their prices, the delay estimate, the address and port the game uses for `db`, and
   that the game and anything it loads reach `db` there.
2. **When** they run `opscrew provision`, **then** each server's host plans and the LinuxGSM host
   plan are shown and approved by their own hashes. Nothing applies before its approval.
3. **When** the deploy workflow runs, **then** it starts `db` on `data`, waits until it is healthy,
   checks from the game host that `db`'s port answers on `data`'s private address, then checks the
   game service.
4. **And** `data` received `db`'s env file and no other secret file. The game host received no
   service's env file; it received `app.env`, with the game's login to `db` at `data`'s private
   address.

### User Story 2 - Minecraft with MariaDB, on servers the owner already has (Priority: P1)

An owner runs Minecraft (`mcserver`) natively on a server they own and puts MariaDB `mysql` on a
second server they own.

**Acceptance:**
1. **Given** both servers have public addresses, **when** they run `opscrew provision`, **then** the
   second server gets the setup and network host plans, each approved by its hash, and the game
   host gets its network host plan and the LinuxGSM host plan.
2. **When** the workflow runs, **then** MariaDB starts on the second server and answers only on its
   private address.
3. **When** the owner runs `opscrew secure`, **then** it names each server and confirms MariaDB
   answers only on the private network.

### User Story 3 - The game comes back after a reboot (Priority: P1)

**Acceptance:**
1. **Given** a native game with a service on another server, **then** the game's unit wants
   `wg-quick.target` and starts after it, beside `network-online.target`.
2. **Given** the private network fails to start, **then** the game still starts.
3. **Given** a native game whose services all run on the game host, **then** its unit and the
   LinuxGSM host plan's hash are byte for byte as before.

### User Story 4 - A live service doesn't move silently (Priority: P1)

A game is deployed with PostgreSQL on its own host. The owner sets `server: data` on `db`.

**Acceptance:**
1. **When** they run `opscrew design`, **then** design stops before writing `plan.yaml`. The message
   says OpsCrew can't move a live game's service between servers yet, and how to proceed.
2. **When** a plan with a `move` reaches provision anyway, **then** provision stops before any
   change.
3. **Given** a new service that never ran, **then** it may be placed on any server.

### User Story 5 - Removing everything (Priority: P1)

**Acceptance:**
1. **When** the owner runs `opscrew destroy`, **then** it lists every server and asks for each
   created server's name before deleting it.
2. **On a server they own,** it removes only what OpsCrew installed: the services, the network's
   interface, its firewall rules and its records. The game's files and user stay unless
   `--delete-data` is given.
3. **When** they take an extra server out of `servers` once nothing runs there, **then**
   `opscrew provision` asks them to type its name before deleting it, as for a Docker app.

### User Story 6 - Existing layouts keep working (Priority: P1)

**Acceptance:**
1. **A native game on one host,** with or without supporting services, renders as before, byte for
   byte: the workflow, its step files, Compose, the host steps and every hash.
2. **A Docker app with extra servers** renders as before, byte for byte.
3. **A Docker game server** is untouched.

### Edge Cases

- **Every service on another server:** nothing runs in Compose on the game host. The workflow writes
  `app.env` there and runs no `docker compose` on it.
- **Some services on the game host, others elsewhere:** the game host's services deploy as today,
  after the extra servers' steps.
- **The reach check fails** (the link is down, a firewall in front of a server blocks the network's
  UDP port): the job stops with the service's name, its server and `opscrew status` to see the link.
  It prints no address that isn't already in the plan, and no secret.
- **A pooler** (feature 050) in front of PostgreSQL: the check and the login use the pooler's port.
- **Public SSH closed:** the workflow reaches the extra servers at their private addresses, as for a
  Docker app.
- **The server's runner** (`environment.runner: server`) on the game host: it reaches the extra
  servers over the private network, with the deploy key during the job, as for a Docker app.
- **The network's port is taken** on a server the owner has: the network step picks another, as
  today. The game's ordering doesn't depend on the interface's name.
- **A mesh-only network** (056): the deploy works as for a Docker app. The game's unit gets no
  ordering after the mesh in v1 (Later).
- **`opscrew rotate`** of a service's login updates `app.env` at the next deploy. The copy the owner
  put into the game's config doesn't change; the guide says to update it by hand.
- **A restore** of a service doesn't stop a native game, as on one host today. The guide says to
  stop the game first.
- **GitLab CI, Azure Pipelines, Bitbucket Pipelines:** the schema refuses `servers`, as for every
  app.
- **Moving the game to Docker** (092) or **switching a live Docker game to native:** design's
  existing refusals stand.

## Requirements

### Placement (`packages/agents`, `packages/iac-templates`)

- **FR-9301:** A plan with `gameServer.runtime: linuxgsm` may have `servers`, `network` and
  `services[].server`, as ADR 0022 places them. Provision and the workflow renderer no longer refuse
  it (#369's refusal at `provision/run.ts` and `workflow/index.ts` goes).
- **FR-9302:** The game stays on the app's server. Every existing native refusal stays:
  `app.servers`, `scaling`, previews, `shares`, workers, cron jobs, a release command, a strategy
  other than `recreate`, `console` other than `linuxgsm`. Companions stay on the game host.
- **FR-9303:** **No live moves.** Design refuses a change of a deployed service's server for a
  native game (a `move`), before writing `plan.yaml`. Provision refuses a native plan that carries a
  `move`, before any change. Each message says what to do: keep `services[].server` as it was; a
  service that never ran may go on any server.
- **FR-9304:** **No retarget.** `opscrew retarget` of a native game with extra servers stops before
  any change and says so.

### The deploy (`packages/iac-templates`)

- **FR-9310:** The native workflow runs `extraServerSteps` for each extra server with something to
  run, in plan order, before any step on the game host. The steps are the Docker app's: the
  server's Compose file, settings folders, env files, masking file, `snapshot.sh`, pull, start and
  wait for health, the published-port repair, the services' one-time setup and the snapshot
  crontab line. No server holds part of a release snapshot: a native game has no release. A failure
  stops the job before the game host's steps.
- **FR-9311:** **Secrets.** The workflow also reads each extra server's deploy secrets (its host,
  unless public SSH is closed, and its known hosts; the SSH key for a deploy in place) and the env
  secret of each service on an extra server. Each server's step writes only its own services' env
  files.
- **FR-9312:** **The game's login** (plan.md D4). When the plan has an enabled service on any
  server, the workflow writes `app.env` into the app's folder on the game host, owned by `deploy`,
  mode 0600, as it does today for a service on the game host. It holds the app's connection values,
  each at its service's private address, and never a service's own env file. With nothing to run in
  Compose there, no `docker compose` runs on the game host.
- **FR-9313:** **Reach.** The check step on the game host first checks each enabled service on
  another server with `nc -z -w 5 <private address> <port>`, the port being the one the login uses
  (its pooler's when it has one). `netcat-openbsd` is a LinuxGSM base package. A failure stops the
  job with a plain message naming the service and its server and saying to run `opscrew status`.
- **FR-9314:** **The push filter** adds each extra server's Compose file and its services' settings
  folders, as for a Docker app.
- **FR-9315:** `gha-deploy` in `TEMPLATE_REVISIONS` goes up by one, and `deploy-steps` too when the
  moved step files change.
- **FR-9316:** Forgejo and Gitea Actions get the same steps, through `renderVpsFiles`.

### The game host (`packages/connectors/ssh-host`, `packages/agents`)

- **FR-9320:** **Ordering.** When an enabled service runs on another server and the plan's network
  is WireGuard, the game's unit adds `Wants=wg-quick.target` and `After=wg-quick.target`. Never
  `Requires=`. Without that, the unit and the LinuxGSM host plan's hash stay byte for byte. Applying
  a unit that changed only by these lines reloads systemd and doesn't restart a running game; the
  step's description says so.
- **FR-9321:** **The network.** The game host joins the private network through its own network
  host plan, approved by its hash, as an app's server does. No service is published on the game
  host's private address unless a device's grant asks for it. No public port is added: the game's
  ports (067), SSH and the network's UDP port are all already in the plan.
- **FR-9322:** **The agent doesn't change.** Its bounds, actions, hello, manifest version and both
  scripts render byte for byte. It is given nothing for the other servers.

### Commands across servers (`packages/agents`)

- **FR-9330:** `opscrew status` shows the game's LinuxGSM line on the game host, each extra server
  with its containers, and the private network's links with their last handshake and round trip.
- **FR-9331:** `opscrew verify`, `secure`, `drift` and `logs --service <name>` name each server.
  `secure` checks that each service on another server answers only on the private network.
- **FR-9332:** `opscrew destroy` lists every server and asks for each created server's name before
  it deletes it. On a server the user owns it removes only OpsCrew's parts. The game host's
  LinuxGSM removal works as today. `--delete-data` names the game's files and each service's data
  before it deletes them.
- **FR-9333:** `opscrew snapshot`, the scheduled snapshots and their off-site copies cover the
  services on other servers, as for a Docker app. The game's world backups don't change.

### Design, runbook, guide

- **FR-9340:** **The design summary** of a native game with a service on another server adds, per
  such service, one line: its server, the private address and port the game uses, and that the game
  and any mod or plugin it loads reach it there with the login in `app.env` on the game host. The
  existing per-server price and delay lines stay. Without such a service, the summary is unchanged.
- **FR-9341:** **The runbook's "Bare-metal LinuxGSM" section** says which services run on which
  server, that the workflow deploys them there, where the game's login is, and to update the game's
  config by hand after `opscrew rotate`. Unchanged without such a service.
- **FR-9342:** **The guide** (`docs/guide/game-server-agent.md`, `docs/guide/split-placement.md`)
  documents the layout, the login, the reach, the ordering, what is refused and why, restores, and
  the disclosure.

### The record

- **FR-9350:** The lead records the ADR 0043 note (plan.md) before the feature's pull request
  merges. It widens no approval, so nothing waits on the founder.

## Success Criteria

- **SC-9301:** Every existing fixture renders as before, byte for byte: native games on one host
  (with and without services), Docker apps with extra servers, Docker game servers. That covers the
  workflow, its step files, Compose files, the LinuxGSM and game-agent host steps, and every hash.
- **SC-9302:** Two layouts, each with both launchers (`armarserver` with PostgreSQL, `mcserver` with
  MariaDB): the game host and the extra server both at Hetzner, and both servers the owner's own.
  For each, provision against fakes shows every host plan with its own hash and applies none before
  its approval. The workflow has the extra server's steps before the game check, the reach check and
  the secrets of FR-9311.
- **SC-9303:** No secret leaks: a service's env secret appears only in its own server's step. No
  fixture secret appears in the reporter's text, the audit log, a committed file, a commit message
  or a pull request body.
- **SC-9304:** Every refusal (FR-9303, FR-9304, and the schema's for GitLab, Azure and Bitbucket)
  happens before any change: no host apply, no provider call, no file written.
- **SC-9305:** `opscrew destroy` of each layout names both servers and needs each created server's
  typed name. On owned servers, without `--delete-data`, the game's files and user stay.

## Security & Trust Boundaries

- **Every change goes through a plan approved by its hash:** the infrastructure plan for created
  servers, each server's host plans (setup, network), the LinuxGSM host plan. The workflow runs the
  same steps as for a Docker app's extra servers.
- **Private traffic only.** A service on another server listens only on that server's private
  address. The filter admits only the app's servers and devices granted access. No public port is
  added beyond the plan's.
- **Secrets per server.** A service's own env file reaches only its server. The game's login
  reaches the game host in `app.env` (deploy, 0600), which the game user can't read. No secret goes
  into a log, the audit log, the plan, a report or a fixture.
- **What the game reaches.** The game and any mod or plugin it loads, running as `gamesrv-<app>`,
  reach each service at its private address with the login the owner gives it. That is the reach
  an app's container has in ADR 0022.
- **The agent.** Its bounds and reach are unchanged. Natively it runs as `deploy`, which owns
  `app.env`, as on one host today. Root, the deploy user with Docker access, and a deploy runner in
  the `docker` group can still exceed every bound (ADR 0043 D7).
- **The server's runner** on the game host holds the deploy key that reaches the other servers
  during each job, as for a Docker app (ADR 0022).

## Needs the founder

1. **No change to a standing approval, the constitution or the safety model.** Every change stays a
   plan approved by its hash. The agent's bounds don't change. The game's new reach is ADR 0022's
   reach for an app. So there is no wording for the founder to confirm. If the founder reads the
   game's reach as a change, the disclosure to confirm is the last bullet of plan.md "The ADR 0043
   note".
2. **The live pass costs money.** Two small servers at Hetzner for about an hour (the cloud
   layout), and two servers the founder already has (the own-server layout). The steps go in the
   pull request for the founder to run (T9308).

## Questions for the lead (answered 2026-12-17: each as recommended)

1. **The game's login (D4).** Write `app.env` on the game host whenever the plan has a service,
   wherever it runs? Recommendation: yes. It is where the app's login lives for every app OpsCrew
   deploys, and on a native game host with a service today. The alternative keeps every secret off
   the game host when nothing runs there in Compose, but then the owner has no place to read the
   login but this computer's generated values.
2. **The ADR record.** A note in ADR 0043 (recommended), in ADR 0022, or none?
3. **The issue.** Retitle #370 to `[093] Deploy supporting services on separate servers for native
   LinuxGSM games`, add a `feature/093` label (it doesn't exist yet) and drop `core`?
   Recommendation: yes, one issue per feature.
4. **The ordering (D5).** `wg-quick.target` (recommended, no interface name in the unit), a drop-in
   per interface written by the network step, or no ordering?
5. **Refusals in v1 (D7).** Refuse live moves and retarget now (recommended), or build the game's
   stop into the move window in this feature?
6. **The single-host gap** (research.md R4). A service on the game host isn't published on the host,
   so the game has no stable address for it. Recommendation: a separate `bug` issue with
   `feature/082`, fixed by publishing a native game host's services on the loopback address only.
   Outside 093, which keeps single-host plans byte for byte.
