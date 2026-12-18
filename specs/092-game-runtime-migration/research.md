# Research: Move a game server between Docker and native LinuxGSM (092)

**Date:** 2026-12-17 · **Issue:** #371 · **Sources:** the OpsCrew code at `origin/main`
(48fa1a812); LinuxGSM at the commit OpsCrew pins (`v26.6.0`,
`9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f`, `packages/iac-templates/src/pins.ts`); and
GameServerManagers' `docker-linuxgsm` image at `c1a0108d760a1e7b25051d07c2a5a763b2714f2b`
(2026-12-06). Nothing else.

The `linuxgsm.sh` fetched at the pinned commit has the pinned SHA-256
(`f0fa0f6e…411f6e`), so the lines quoted below are the ones OpsCrew runs.

## R1. What OpsCrew does today

- **Docker.** A game server runs as the `app` service of the app's Compose project.
  - Its data lives in `/srv/apps/<app>/game-data/<dataDir>` on the server, only when
    `gameServer.agent.enabled` is true (`gameDataVolumes`,
    `packages/iac-templates/src/runtime/game-agent.ts`). It is mounted at `appDataPath` in `app`
    (`/data` for a LinuxGSM image) and at `/game-data` in `opscrew-game-agent`.
  - The agent's world backups go to `/srv/apps/<app>/game-backups/<dir>`. The control folder is
    `game-control/<dataDir>`, and 089's recovery folder `game-config-recovery/<dataDir>`.
  - With `console: linuxgsm`, the game runs as the deploy user: LinuxGSM's `UID` and `GID` are set
    to the deploy user's ids (ADR 0043, 2026-12-10).
  - Snapshots copy `game-data` and `game-backups` (`snapshotParts`,
    `packages/iac-templates/src/workflow/snapshots.ts`).
  - Compose services use `restart: unless-stopped`.
- **Native LinuxGSM.** The `linuxgsm` host step (`packages/connectors/ssh-host/src/linuxgsm.ts`):
  - creates `gamesrv-<app>` with home `/srv/gamesrv/<app>` (mode `0750`) and `.tmux` (`0700`);
  - writes the pinned `linuxgsm.sh`, creates the `<serverScript>` launcher, and runs
    `auto-install` only when `serverfiles` has no game files;
  - refuses game files that have no launcher, so it never adopts another game's files;
  - runs the game through `opscrew-gamesrv-<app>.service` with `ProtectSystem=strict`,
    `ReadWritePaths=/srv/gamesrv/<app>` and `PrivateTmp=true`.
  - The native agent's data root is `serverfiles`, its backups `/srv/gamesrv/<app>/game-backups`
    (`native-game-agent.ts`), and 089's recovery folder `.opscrew-config-recovery`.
  - Snapshots skip the native game: `snapshotParts` reads the agent only when `linuxGsmOf(plan)` is
    undefined. No OpsCrew backup covers a native world.
- **Switching runtimes today.**
  - **Docker to native:** the `linuxgsm` step stops when a Docker `app` container of the app still
    exists: "In-place migration is unsupported."
  - **Native to Docker:** provision removes the native service and keeps
    `/srv/gamesrv/<app>`. Docker then starts with an empty world, and nothing says so before the
    approval.
  - **Retarget:** `opscrew retarget` does not copy a native world; its summary says so (#398).
- **Retarget's pieces this feature can reuse** (`packages/agents/src/retarget/`):
  - the move marker `.move.waiting` in the app's folder (`MOVE_WAITING`,
    `packages/iac-templates/src/workflow/switch.ts`). While it is empty, a deploy pulls the image
    and creates `app` without starting it (`docker compose up --no-start --no-deps app`). Once it
    says `copied`, the deploy starts the app. `markMove` in `server-ops.ts` writes it;
  - `markerWorkflowStop`, which refuses while GitHub's workflow is an earlier one that ignores the
    marker;
  - `proposeDeployFiles`, which opens a pull request with new deploy files and stops until it is
    merged;
  - `runDeployWorkflow`, which dispatches the deploy workflow and waits for its run;
  - the plan records a move in `opscrew/plan.yaml` (`retarget`, `cloudflareMove`), and `--finish`
    and `--abort` publish the final files in a pull request.
- **The firewall and DNS name ports, not runtimes.** `app.publicPorts` (feature 067) drives the
  cloud firewall, OpsCrew's nftables table (`server-firewall.ts`) and the ufw rules on a server the
  user owns. Docker publishes the ports itself; a native game binds them. DNS and the cloud
  firewall don't change with the runtime. On the server itself, Docker's published ports pass
  Docker's own chains and a native game's pass the host's input rules. Whether OpsCrew's rules treat
  both the same on every target is left to T9204's inspection (plan.md "Not settled here").
- **Other apps' ports.** The host plan already reports `public-port-conflict` when another
  container or listener holds a public port (`packages/connectors/ssh-host/src/plan.ts`).
- **Player counts (090).** The plan field `gameServer.agent.query` (`protocol: a2s`, `port`) is on
  `main` (T9002). The A2S codec lands in `packages/server-agent/src/game-query/` (T9003, T9004).
  `@opscrew/agents` does not depend on `@opscrew/server-agent` today.

## R2. Where LinuxGSM keeps things (pinned `linuxgsm.sh`, lines 31 to 49)

| Variable | Default | Override |
|---|---|---|
| `rootdir` | the launcher's folder | none |
| `lgsmdir` | `${rootdir}/lgsm` | none |
| `logdir` | `${rootdir}/log` | `LGSM_LOGDIR` |
| `serverfiles` | `${rootdir}/serverfiles` | `LGSM_SERVERFILES` |
| `datadir` | `${lgsmdir}/data` | `LGSM_DATADIR` |
| `configdir` | `${lgsmdir}/config-lgsm` | `LGSM_CONFIG` |
| `modulesdir`, `tmpdir`, `lockdir` | under `${lgsmdir}` | none |
| `steamcmddir` | `${HOME}/.steam/steamcmd` | none |

- **Instance configs** (lines 499 to 534) are in `${configdir}/<gameservername>/`: `_default.cfg`,
  `common.cfg`, `secrets-common.cfg`, `<selfname>.cfg` and `secrets-<selfname>.cfg`. All of them
  are bash that LinuxGSM sources. `_default.cfg` is copied again from `config-default` whenever it
  differs, so only the other four hold the owner's settings. The `secrets-*` files hold
  credentials, such as a Steam login or a game server token.
- **LinuxGSM's own backup** (`lgsm/modules/command_backup.sh`) tars all of `rootdir` except the lock
  and temp folders and the backup folder. It adds save folders outside `rootdir` for six games, and
  `savedir` and `servercfgdir`. Every one of them is under `${HOME}` or starts with
  `${serverfiles}`. It stops the game first by default (`stoponbackup="on"`).
- **Per-game examples** (`lgsm/config-default/config-lgsm/<game>/_default.cfg`):
  - `armarserver`: config `${serverfiles}/<selfname>_config.json`, profile
    `${serverfiles}/profiles/server`, `backupdir="${lgsmdir}/backup"`;
  - `vhserver` (Valheim): `savedir="$HOME/.config/unity3d/IronGate/Valheim"`;
  - `mcserver`: `server.properties` in `serverfiles`;
  - `pzserver`: `servercfgdir="${HOME}/Zomboid/Server"`.
- **Games.** `lgsm/data/serverlist.csv` lists 147 game servers at the pin.

## R3. The LinuxGSM Docker image (`docker-linuxgsm`, `Dockerfile` and entrypoints)

- **Paths.** `LGSM_LOGDIR=/data/log`, `LGSM_SERVERFILES=/data/serverfiles`,
  `LGSM_DATADIR=/data/data`, `LGSM_CONFIG=/data/config-lgsm`, `LGSM_BACKUPDIR=/data/backup`,
  `LGSM_COMPRESSEDMAPSDIR=/data/Maps-Compressed` (carried like any other folder in the home). The
  image sets `GAMESERVER` to the launcher's
  name. `linuxgsm.sh` and LinuxGSM's modules are in `/app`, from LinuxGSM's `master` branch when
  the image was built.
- **Home.** `entrypoint.sh` moves the `linuxgsm` user's home to `/data` (`usermod -d /data`),
  hands `/data` to `UID` and `GID` with `chown -R`, and sets `HOME=/data`.
- **Links.** `entrypoint-user.sh` links `/app/lgsm/config-lgsm`, `/app/serverfiles`, `/app/log`,
  `/app/lgsm/data` and `/app/lgsm/backup` to the folders under `/data`. The links are in `/app`, not
  in `/data`.
- **Install and update.** The entrypoint creates the launcher when it is missing. It runs
  `auto-install` only when `serverfiles` is empty. Otherwise it validates and updates when
  `VALIDATE_ON_START` and `UPDATE_ON_START` say so (defaults `false` and `true`), then starts the
  game. A cron job runs `update` every `UPDATE_CHECK` minutes (default 60).
- **Machine id.** The entrypoint keeps one machine id per install in `/data/.machine-id` and writes
  it to `/etc/machine-id`. Its comment says some games, Hytale for one, encrypt saved credentials
  against it. Natively the game sees the server's own `/etc/machine-id`.
- `LGSM_BACKUPDIR` is read by the image only. `linuxgsm.sh` at the pin takes `backupdir` from
  `_default.cfg` (`${lgsmdir}/backup`), which the entrypoint links to `/data/backup`.

## R4. The two layouts map onto each other

In both runtimes the LinuxGSM home is the game's `HOME`:

- **natively** `/srv/gamesrv/<app>` is both `rootdir` and the game user's home;
- **in Docker** `/data` is the home, and OpsCrew mounts `/srv/apps/<app>/game-data/<dataDir>`
  there.

So a save under `${HOME}` (Valheim's, Project Zomboid's) and everything in `serverfiles` sit at the
same relative path in both. Only three LinuxGSM folders differ:

| What | Docker (under `game-data/<dataDir>`) | Native (under `/srv/gamesrv/<app>`) | The move |
|---|---|---|---|
| Instance configs, with `secrets-*` | `config-lgsm/` | `lgsm/config-lgsm/` | carried, renamed |
| LinuxGSM's own data | `data/` | `lgsm/data/` | skipped: LinuxGSM fetches it again |
| LinuxGSM's own backups | `backup/` | `lgsm/backup/` | skipped (lead question) |
| Logs | `log/` | `log/` | skipped |
| Machine id | `.machine-id` | none | skipped |
| Launcher, `linuxgsm.sh`, `lgsm/modules`, `lgsm/config-default`, `lgsm/lock`, `lgsm/tmp` | in `/app` | in the home | skipped: the destination makes its own |
| OpsCrew's own | none in the folder | `.tmux`, `game-backups`, `.opscrew-config-recovery` | skipped |
| Everything else (`serverfiles`, `.steam`, saves under `HOME`) | same path | same path | carried |

- **Nothing persistent can live elsewhere.** Natively, `ProtectSystem=strict` with
  `ReadWritePaths=/srv/gamesrv/<app>` and `PrivateTmp=true` leaves the game no other writable
  place that survives a restart. In Docker, only the `/data` mount survives the container's
  removal. So "the home minus what is made again" holds every save, config, mod and game identity
  of a game, whichever game it is.
- **The game build moves too.** Carrying `serverfiles` whole keeps the game's build. The
  destination starts on the same build, without a download in the downtime window. Its own update
  (LinuxGSM's, or the image's `UPDATE_ON_START`) runs later, as it does today.
- **Links.** SteamCMD and LinuxGSM make links in the home, some with absolute targets inside it
  (in Docker they start with `/data/`). A link that points inside the old home is carried pointing
  to the same place in the new one. A link that leaves the home can't be carried.
- **Steam's own files** (`.steam`, `serverfiles/steamapps`) name the install folder. SteamCMD
  writes them again at its next update, so they are carried as they are.
- **What breaks the mapping:**
  - a machine id the game's saved data depends on (Hytale, `hytserver`, R3);
  - a text file, outside Steam's own files, that names the old home's absolute path, such as
    `/data/serverfiles/…` in a game's config. In its new place the game would write there, outside
    the folder that persists;
  - a link that leaves the home;
  - a Docker game whose `appDataPath` isn't `/data`, whose image isn't LinuxGSM's layout, or whose
    console isn't `linuxgsm`;
  - a native destination that would share its server with other apps (ADR 0043, "single app per
    server in v1"; feature 094 changes that later).
  The preview finds each of them before anything changes (spec FR-9211).

## R5. Copying safely on one server

- **Read as the owner, write as the new owner.** The source belongs to the deploy user (Docker,
  `console: linuxgsm`) or to `gamesrv-<app>` (native). Root writes the archive into its own folder;
  the files are read and written as the owners, through pipes, the way the `linuxgsm` step already
  writes `linuxgsm.sh` (`runuser … cat > …`). Root never follows a link inside a game's folder.
- **GNU tar** keeps modes and links, doesn't follow links by default, strips a leading `/`, and
  refuses members with `..` when extracting. `tar --diff` compares an archive with the files on
  disk: content, size, mode and time. `--transform` renames members as they are extracted.
- **Space.** The source stays until the user confirms. The archive and the destination copy are
  each about the size of the carried set. So the server needs about twice that size free, plus
  a reserve (the agent's `minFreeDiskMb`, at least 1024 MB), on the file systems they share.
- **Time.** Two local copies of the carried set and the game's start. The preview's estimate
  divides the size by a conservative 50 MB/s per copy, and adds the game's start timeout. It is
  labelled an estimate.

## R6. Holding the source stopped

- **Native:** `systemctl stop`, `disable` and `mask` on `opscrew-gamesrv-<app>.service`. A masked
  unit can't be started, also not by the native agent's fixed `systemctl start` rule. The agent's
  own unit stops too. `pgrep -u gamesrv-<app>` must then find nothing.
- **Docker:** `docker compose rm --stop --force` in the app's folder, for the services that mount
  the game's data folder: the game, its workers, the agent and its helpers. Other services, such as
  a database, keep running. The bind folders, the Compose file and `.env` stay. The move marker,
  empty, then keeps a deploy from starting the game (R1). A deploy can still create `app` without
  starting it; the finish removes it.
- **Ports.** After the stop, no process listens on the plan's public ports, and no container
  publishes them (`ss`, `docker ps`).

## R7. The check after the move

- **From the user's computer.** The CLI sends one A2S_INFO request to the server's public address
  on the plan's query port, with 090's codec, before the move and after it.
  - The answer before the move is the baseline: map, folder, game and capacity.
  - The answer after must match it. The server's name is never stored.
  - A2S_INFO's extra data carries the game port the server advertises. It must be one of
    `app.publicPorts`, with `containerPort` equal to `port`.
  - This also proves the firewall lets the game through.
- **On the server.** The unit or the container runs and keeps running, and a process of the
  destination listens on each public port.
- **Games that don't answer A2S** can't be checked this way. 090 speaks only `a2s` for now.

## R8. Docker images OpsCrew can check

- The destination image is the one the repository's Dockerfile builds. The plan doesn't record its
  base image (ADR 0043, 2026-12-10).
- The held deploy pulls it before the cutover (R1). `docker image inspect` then shows its
  environment: `GAMESERVER` and the `LGSM_*` paths of R3. Only those named variables are read. An
  image's own environment holds no secrets; the container's environment, which can, is never read.
- **Same game, same layout:** `GAMESERVER` must equal the plan's `linuxgsm.serverScript` on the
  other side, and the `LGSM_*` paths must equal R3's.

## R9. Sources

- `https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh`
- `…/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/lgsm/modules/command_backup.sh`
- `…/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/lgsm/config-default/config-lgsm/{armarserver,vhserver,mcserver,pzserver}/_default.cfg`
- `…/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/lgsm/data/serverlist.csv`
- `https://github.com/GameServerManagers/docker-linuxgsm` at
  `c1a0108d760a1e7b25051d07c2a5a763b2714f2b`: `Dockerfile`, `entrypoint.sh`,
  `entrypoint-user.sh`
- The issue's two links (LinuxGSM's multiple game servers page, and LinuxGSM's Arma Reforger page)
  were not needed: the first is about several instances on one machine (feature 094), and the
  second repeats R3.
