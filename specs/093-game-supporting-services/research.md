# Research: Supporting services on separate servers for native LinuxGSM games (093)

**Date:** 2026-12-17 · **Issue:** #370 · **Sources:** the OpsCrew code at `origin/main`
(48fa1a812), its ADRs 0022, 0035 and 0043, the systemd manual (freedesktop.org) and the WireGuard
tools' own repository. Nothing else.

## R1. What #369 refuses today, and where

- **The refusal is in two places, not in the schema.**
  - `packages/agents/src/provision/run.ts` (about line 683): a plan with `gameServer.runtime:
    linuxgsm` and any `servers` entry stops at the start of provision, before any change:
    "Bare-metal LinuxGSM cannot deploy services on extra servers."
  - `packages/iac-templates/src/workflow/index.ts` (`renderWorkflowFiles`, about line 2406): the
    same plan throws while rendering the workflow.
  - Tests: `provision/own.test.ts` ("refuses LinuxGSM with supporting services on extra servers
    before any apply") and `workflow/linuxgsm.test.ts` ("refuses extra servers rather than silently
    ignoring their services").
- **The plan schema accepts the layout.** `checkGameServer` in `packages/plan-schema/src/plan.ts`
  refuses `app.servers` (copies of the app), `scaling`, previews, `shares` and any strategy but
  `recreate` for a native game. It says nothing about `servers` or `services[].server`.
- **SecOps** (`packages/secops/src/policies/game-server.ts`, `game-server-linuxgsm-single-copy`)
  also checks `app.servers` only.
- **Design** places services on extra servers from `opscrew/plan.yaml` edits
  (`packages/agents/src/design/placement.ts`). It has no native-game rule there.

So the feature removes two refusals and makes the code behind them handle the layout. No shared
file needs to change.

## R2. How split placement works for a Docker app (ADR 0022)

- **The plan:** `servers` lists the extra servers; `services[].server` names where a service runs;
  `network` holds the private network (range, port, members' private addresses and public keys).
  The app's own server is `app` and is never in `servers`.
- **The network:** WireGuard, one interface per app and environment (`wg-opscrew<n>`), brought up by
  `wg-quick@<if>.service`. A drop-in makes Docker want the interface and start after it, never
  require it (`packages/connectors/ssh-host/src/network.ts`, header).
- **Publishing:** a service on an extra server is published only on that server's private address
  (`publishedAddress` in `packages/iac-templates/src/runtime/network.ts`). A filter in
  `DOCKER-USER` admits only the app's servers and the devices granted access.
- **Setup:** each extra server gets its own host plans (setup on an own server, the network), each
  approved by its own hash, in provision's step "7d".
- **The deploy:** `extraServerSteps` (`workflow/index.ts`, about line 1786) runs for each server
  with something to run, before the app's own upload. Over SSH as `deploy`, it copies that server's
  Compose file (`renderServerCompose`), its services' settings and env files, the masking file,
  `snapshot.sh`, then pulls, starts and waits for health, repairs a published port, runs the
  services' one-time setup and installs the scheduled snapshots' crontab line. A server that holds
  part of the release snapshot also gets the image, the mode and the running version.
- **Secrets:** `deploySecretNamesFor` adds each extra server's deploy secrets (host, unless public
  SSH is closed, and known hosts; the SSH key too for a deploy in place) and every enabled
  service's env secret. Each server's step writes only its own services' env files.
- **Commands:** `status`, `logs --service`, `drift`, `secure`, `verify`, the scheduled check and
  `destroy` each cover every server (docs/guide/split-placement.md).
- **A live service's move** between servers (design's `designMove` in `design/moves.ts`) stops the
  app, copies Postgres's data and switches. Its "app stops" step stops containers.
- **CI providers:** GitLab CI, Azure Pipelines and Bitbucket Pipelines refuse `servers` in the
  schema (`checkSshPipeline`). GitHub Actions and Forgejo or Gitea Actions render the server steps
  (`renderVpsFiles`; Forgejo inlines it).

## R3. The native workflow today

- `linuxGsmWorkflow` (`workflow/index.ts`, about line 2633) renders a job named "Check the LinuxGSM
  service". The host plan installs and starts the game; the workflow never restarts or reinstalls
  it.
- **With supporting services on the game host** (`hasSupportingServices`: a companion or a service
  on `app`), it checks out the repository, uploads the Compose file and env files (`app.env`
  among them), runs `docker compose up -d` and installs the snapshot crontab line
  (`workflow/linuxgsm.ts`, `linuxGsmCheckScript`).
- **Its secrets** (`deploySecretNamesFor`, native branch): the connection, `app.env` only with
  supporting services, the env secrets of services on `app` only, off-site and data-key secrets.
- **No release:** no image, no release snapshot, no rollback. Git can't roll the world back.
- **No extra server steps.** That is the gap #369 closed with a refusal.

## R4. How a native game reaches a service

- **The game runs on the host,** as `gamesrv-<app>`, under `opscrew-gamesrv-<app>.service`. The
  unit loads no environment file (ADR 0043, #398 amendment). Nothing hands the game a login today.
- **A service on the game host is not published on the host.** `publishedAddress` returns nothing
  for a service on `app` unless a device's grant or a standby asks for it. The service sits on the
  Compose `internal` network only. A process on the host could reach the container's bridge
  address, but that address isn't stable or documented. This is a gap of the single-host case
  (082), outside this feature (spec "Open questions for the lead", Q6).
- **A service on another server is published on that server's private address.** The game host is
  the network's `app` member, so the filter admits it. A process on the game host, the game
  included, reaches `<private address>:<port>` over WireGuard. This layout works for a native game
  without new publishing rules.
- **The login.** For a Docker app, `app.env` holds the app's connection values, with the service's
  private address, and the app's container reads it. A native game reads no env file. The owner
  puts the login into the game's or plugin's config by hand. Feature 089's config editor refuses
  secret-shaped fields by design (FR-8905), and ADR 0043 D5 keeps secrets outside the standing
  approval.

## R5. The game's unit and the private network after a reboot

- **The unit** (`renderLinuxGsmUnit` in `packages/connectors/ssh-host/src/linuxgsm.ts`, about line
  282) orders the game `After=network-online.target` and `Wants=network-online.target`. It sets
  no network sandboxing (`PrivateNetwork=`, `IPAddressDeny=`, `RestrictAddressFamilies=`), so the
  game can use the WireGuard interface.
- **WireGuard's own unit** (WireGuard/wireguard-tools, `src/systemd/wg-quick@.service`) is also
  `After=network-online.target`. It has `Before=wg-quick.target`, `PartOf=wg-quick.target` and
  `WantedBy=multi-user.target wg-quick.target`. `wg-quick.target` ships in the same folder (since
  2020-05-01). So without an ordering of its own, the game can start before the interface is up,
  and a plugin that connects once at start fails.
- **systemd's rules** (systemd.unit(5)):
  - `Wants=`: "if the listed units fail to start or cannot be added to the transaction, this has no
    impact on the validity of the transaction as a whole, and this unit will still be started."
  - `After=` configures ordering only, "independent of and orthogonal to the requirement
    dependencies".
  - `Requires=`: with `After=`, the unit is not started when the other fails, and it is stopped
    when the other is stopped. That would stop the game when the network fails.
- **So** `Wants=wg-quick.target` plus `After=wg-quick.target` starts the game after every enabled
  WireGuard interface (OpsCrew's network step enables `wg-quick@<if>`, `facts.ts` line 261), and a
  failed interface doesn't stop the game. The unit needs no interface name, which the network step
  picks per server when the plan's port is taken (docs/guide/split-placement.md, "WireGuard's port
  is taken").
- **Applying a changed unit** runs `systemctl daemon-reload` and `systemctl enable --now` (about
  line 1350). `enable --now` doesn't restart a running game.
- **Limiting the game's reach** (Later): systemd.resource-control(5)'s `IPAddressAllow=` and
  `IPAddressDeny=` filter "IP packets sent and received over `AF_INET` and `AF_INET6` sockets" of
  the unit's processes, but "might not be supported on some systems", in which case they "have no
  effect". A game needs the internet too (Steam, server lists), so an allow list is a game-by-game
  choice. Not in this feature.

## R6. Moves, retarget, restores

- **A live move** stops the app's containers during its window (R2). A native game has no
  container, so the window would leave the game writing to the old copy. #370 asks for no data
  migration ("No game replication or automatic data migration is requested").
- **Retarget** with extra servers is generic for Docker apps (the new app server joins the
  network). For a native game it also installs LinuxGSM on the new side with a fresh world
  (`retarget/start.ts`, about line 765). The combination is untested.
- **Restores:** `packages/agents/src/snapshot` has no native-game branch. A restore of a service
  holds the app's containers; a native game keeps running. That is true on one host today too.

## R7. Neighbours

- **ADR 0035 (shares):** a native game host is never shared (`checkGameServer`, design and
  `shares/first-app.ts`). Its D6 also refuses a private network on a server holding a second app.
  This feature keeps both. An extra server is the game's own.
- **092 (#371)** moves a game between Docker and native. **094** puts several native games on one
  machine. This feature keeps one game per host and changes no runtime switch.
- **089 to 091** change the native agent's scripts and the data helper. This feature changes none
  of them. It changes the LinuxGSM unit's ordering lines only for plans with a service on another
  server.

## R8. Approvals

- **Every change is already a hash-approved plan:** each server's host plans, the infrastructure
  plan for created servers, the LinuxGSM host plan on the game host. The deploy workflow runs the
  same steps as for a Docker app's extra servers.
- **The standing approval doesn't change.** The agent's bounds, actions and reach stay as they are.
  It runs on the game host and is given nothing for the other servers. ADR 0043 D5 already keeps
  servers, firewall ports and secrets outside it.
- **The new reach is ADR 0022's:** the game and anything it loads reach each service at its private
  address, as an app's container does. The guide and the design summary say so.
- **So nothing needs the founder's confirmation** except the live pass, which costs money.
