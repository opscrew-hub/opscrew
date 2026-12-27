# ADR 0043: Bounded standing approval for day-to-day game server actions

**Status**: Accepted (2026-12-04, issue #162, for 0.2.14). The founder approved the direction on
2026-12-04, moved it into 0.2.14, and confirmed the constitution 1.14.0 wording. Follows the
standing-approval pattern of ADR 0026 (preview environments), ADR 0033 (home address updater),
ADR 0034 (restore drills) and ADR 0042 (scaling controllers), and reuses the outbound-only
WebSocket transport of ADR 0036 (server agent).

## Context

The hosted dashboard is adding a module that runs dedicated game servers on a user's own server.
Day-to-day game operations happen many times a day and need sub-second responses:

- starting, stopping, restarting and reading the status of the game process;
- streaming the live console and sending an in-game console command;
- editing allowlisted non-secret game configuration keys (for example MOTD, difficulty, max
  players);
- running the game's own update;
- taking a world backup.

Putting each of those through `plan -> policy -> SHA-256 approval -> apply` does not fit
interactive game administration, yet running arbitrary commands from the dashboard without bounds
would break Constitution Principle I.

## Decision

### D1. Installed only by a hash-approved plan

- A project owner opts in per app and environment through `opscrew/plan.yaml`
  (`gameServer.agent`), installed by `opscrew provision` through the server's host plan or Compose
  plan approved by its SHA-256 hash.
- When `gameServer.agent` is absent or disabled, nothing is installed and no game-action agent runs.
- Removing the agent or changing any bound (`allowedActions`, `writableConfigs`, update or backup
  limits) requires a new plan and a new hash-bound approval.

### D2. Outbound-only, read-mostly agent with target-enforced bounds

- The agent runs beside the game container in the app's Compose project with **no inbound listening
  port**. It opens one outbound WebSocket (`wss://`) authenticated by a per-environment bearer
  token, matching ADR 0036's transport, backoff and rate-limiting rules.
- The installing plan writes an immutable bounds manifest (`game-agent.bounds.json`, mounted
  read-only `:ro` into the agent container) naming:
  - `app` and `environment`;
  - `allowedActions`: a non-empty subset of `start`, `stop`, `restart`, `status`,
    `console-stream`, `console-command`, `config-edit`, `game-update`, `world-backup`;
  - `writableConfigs`: relative paths under the game data root and the exact allowlisted key names
    permitted per file (required when `config-edit` is allowed);
  - `updateLimits`: `requireBackupFirst: true` (mandatory), `minIntervalSeconds`, and
    `minFreeDiskMb`;
  - `backupLimits`: relative `dir`, `maxCount`, and `minFreeDiskMb`.
- **Target enforcement:** the agent checks every request against its read-only bounds manifest
  before acting and refuses anything outside those bounds regardless of what the dashboard sends.
- **No raw Docker socket:** the agent reaches only the single approved game service through a
  scoped proxy (start/stop/restart/inspect/logs/attach on that service alone) and mounts only the
  approved game config and backup paths. It never sees `.env`, `agent.env`, SSH keys or another
  app's containers or volumes.

### D3. Update safety and world-backup guarantees

- A `game-update` MUST take a `world-backup` first, verify enough free disk (`minFreeDiskMb`),
  abort without updating if the backup fails, and record `backupId`, `buildBefore` and
  `buildAfter` in the audit log.
- `world-backup` writes a new archive inside the approved backup folder and refuses to overwrite or
  wipe live world data. Restoring a backup over live world data or deleting world data stays
  outside the standing approval (requires a hash-approved plan with `allowDestroy` and typed
  confirmation).

### D4. Redacted audit log on the target

- Every action (accepted or refused) appends a JSONL entry to `<appDir>/game-agent.audit.jsonl`
  with timestamp, request id, action, target path/key (never values of secret-named fields),
  outcome, and for `game-update` the backup id and before/after build identifiers.
- Every console line, config reply and audit entry passes through the shared redactor loaded with
  the app's secrets and the agent's token (Constitution IV).
- `opscrew status` summarizes the agent's state and recent audited actions.

### D5. What stays outside the standing approval

Everything beyond the declared day-to-day actions stays `plan -> policy -> SHA-256 approval ->
apply`:

- creating, resizing or destroying servers;
- opening or closing firewall ports (coming in feature 067);
- DNS records and proxy configuration;
- installing, upgrading or removing the agent, or changing any bound;
- wiping world data, restoring a backup over live data, or changing `app.env` secrets.

### D6. SecOps static rules on the bounds

`packages/secops` blocks any plan whose `gameServer.agent` bounds violate:

- any writable config path that is absolute (`/...`), contains `..` traversal, or targets env/key
  files (`.env`, `*.env`, `*.pem`, `*.key`, `secrets.*`, `opscrew/*`);
- any allowlisted config key matching secret-shaped names (`PASSWORD`, `PASS`, `SECRET`, `TOKEN`,
  `KEY`, `AUTH`, `CREDENTIAL`, `PRIVATE`, `RCON_PASSWORD`, `ADMIN_PASSWORD`, `API_KEY`);
- `game-update` allowed without `requireBackupFirst: true`;
- `config-edit` allowed with an empty `writableConfigs` list, or `allowedActions` empty.

### D7. Who can exceed the bounds (Constitution I disclosure)

- The agent's bearer token is scoped to one app and one environment on the dashboard, so a leaked
  token can trigger only the approved actions within the target's read-only bounds.
- Anything with root on the server, or access to the deploy user / Docker daemon (including a
  self-hosted deploy runner running repository code in the `docker` group on that server), can
  alter the bounds manifest or the game container directly and exceed the bounds.
- The plan, design summary and guide MUST state this plainly.

## Consequences

- Game server administration answers in under a second without weakening Principle I's hash-bound
  boundary for infrastructure, ports, secrets or destructive wipes.
- Public UDP/TCP game ports remain outside this ADR and arrive with feature 067.

## Amendment (2026-12-07): the control folder through which `game-update` asks for the update

Issue #246. This is how the agent carries out D3's approved action, "running the game's own
update"; it grants no new write access to game data.

- **The folder.** With `game-update` in `allowedActions`, Compose mounts `./game-control/<dataDir>`
  from the app's folder read-write at `/game-control` in `opscrew-game-agent` alone, and read-only
  at `/opscrew-control` in the game's `app` service. Without `game-update`, neither mount exists.
  The deploy creates the folder as the deploy user.
- **The app's workers (2026-12-09, #271).** With the agent enabled, the app's workers on the app's
  own server also mount `./game-data/<dataDir>` read-only at `appDataPath`, and with `game-update`
  `./game-control/<dataDir>` read-only at `/opscrew-control`, so a template can run a read-only
  reader of the game's files as a worker. This changes no bound and no hash: the workers run the
  same image with the same environment as `app`, with less access (no `capAdd`, nothing
  writable). Workers placed on other servers get neither mount.
- **The request.** After the world backup succeeds and before the game starts again, the agent
  writes `update-request` there atomically (a temporary file renamed into place): one line, the
  action's request id (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, refused otherwise before anything
  stops). The audit entry records it as `updateRequestId`. A failed backup writes no request.
- **The game's side.** The game image's entrypoint compares the id with the last one it applied,
  kept in its own data, and runs its own update once for each new id. The guide
  (`docs/guide/game-server-agent.md`) states the contract for image authors.
- **What stays.** The agent's `/game-data` mount stays read-only unless `config-edit` is allowed,
  and `requireBackupFirst`, the in-flight lock, `minIntervalSeconds`, `minFreeDiskMb`, the restart
  after a failed backup and the before and after build ids are unchanged.

## Amendment (2026-12-07, #259): the game's capabilities and the world in snapshots

Two decisions on how the game's container runs and how its world is kept (decided by the core's
lead). Neither changes an approval or a plan-hash rule: both are fields of the plan, approved
with it as before.

- **Capabilities.** The game's `app` container still drops every Linux capability and keeps
  `no-new-privileges`. Through `app.capAdd` it may add back only the capabilities the companions'
  allowlist names (`CHOWN`, `SETUID`, `SETGID`, `DAC_OVERRIDE`, `NET_BIND_SERVICE`, `FOWNER`,
  `FSETID`, `KILL`), for an image that starts as root and drops to its own user; SecOps blocks any
  other.
- **The world in snapshots.** Snapshots copy and restore the game's shared data folder
  (`game-data`), and a game drill's cleanup removes its copy, through the digest-pinned busybox
  image running as root with no network, with only that folder (or `.drill`) bind-mounted. A
  restore, or a rollback that restores the snapshot, stops `opscrew-game-agent` with the app and
  starts it again with the app, so the agent never starts the game or copies its world while the
  data is put back.

## Amendment (2026-12-10): console commands on LinuxGSM images, through the game's tmux socket

**Context.** `console-command` writes to the game container's stdin through the scoped proxy's
attach. On LinuxGSM images, PID 1 is a bash entrypoint that runs the game in a tmux session as the
`linuxgsm` user (uid 1000), and nothing reads the container's stdin. So a command never reaches the
game, while the agent reports `ok`. A save sent before a world backup is lost, and the backup
copies an unsaved world. Sources: GameServerManagers' `docker-linuxgsm` Dockerfile and
`entrypoint.sh`, and LinuxGSM's `command_send.sh`.

**Decision (the founder, 2026-12-10).**
- **The plan says which delivery a game uses.** The game settings get `console: "attach" |
  "linuxgsm"` (`gameServer.agent.console`), `attach` by default. It is set explicitly (by the
  dashboard's catalog template or the user): the game's image is built from the repository's
  Dockerfile, and the plan doesn't record its base image.
- **LinuxGSM: the game's tmux socket, shared.** For `linuxgsm`, the Compose file mounts tmux's
  default socket folder (`/tmp/tmux-<uid>`, the game's uid) in the game container from a small volume shared only
  with the console relay below. `TMUX_TMPDIR` isn't used, because LinuxGSM's update job runs
  without the container's environment and would miss a moved socket. The console relay (below)
  runs as the game's uid and types the command into the game's tmux session (`send-keys -l
  <command>`, then Enter), the same way LinuxGSM's own `send` does. The agent keeps its deploy uid.
- **A declared console wins.** When the declared settings set `game.console`, it replaces
  `gameServer.agent.console` in `opscrew/plan.yaml`.
- **What is unchanged:**
  - the scoped proxy: no exec, no new Docker API path;
  - the bounds manifest, which still lists `console-command` as an allowed action;
  - the redaction and the audit entry.
- **`ok` means the command was typed into the game's console:** the session existed and the keys
  were sent. It doesn't say whether the game understood the command.
- **For `attach`,** the reply carries `delivery: "unconfirmed"`.
- **A failed delivery is an error, never `ok`:** no session, or a socket that's missing.

**What this widens (D7's disclosure).** A tampered agent can use the tmux socket to run commands
as the game's own unprivileged user inside the game container. It can't run them as root, on the
host, or in another container. The agent script still sends only `send-keys`, and the plan, the
design summary and the guide say this plainly.

**Rejected.** Docker exec through the scoped proxy: the proxy can't check an exec's request body
(`Cmd`, `User`, `Privileged`), and `POST /exec/<id>/start` isn't tied to a container. So a
tampered agent could run anything as root, which can reach the host.

### How the command reaches tmux (the lead, 2026-12-10)

The agent's container (`node:24-alpine`, non-root, read-only root) has no tmux client. Adding one
would need an image OpsCrew publishes, or a build on the server. And a tmux client only talks to a
server of the same uid and a matching tmux version. So the socket goes to a **console relay**
instead of the agent:

- **The relay:** a small service in the app's Compose project for `console: linuxgsm` only. It
  starts from the game's own pinned image, runs as the game's user, and gets no network. It mounts
  only the shared tmux folder and a folder shared with the agent.
  - It reads one command per line from a named pipe in that folder.
  - It runs `tmux send-keys -t <session> -l "$line"`, then `send-keys Enter`, with the line passed
    as a single argument, never evaluated.
  - It writes `<request id> <exit code>` to a reply file.
  - Its tmux is the game's own binary, so the versions always match.
- **The agent:** keeps its deploy uid, its mounts and the scoped proxy as they are.
  - It refuses a command that holds a newline or a control character.
  - It writes the request id and the command to the pipe and waits for the relay's reply.
  - `ok` means exit 0. No reply within the timeout is an error.
- **The reach:** the relay, not the agent, holds the tmux socket. A tampered agent can only type
  one line into the game's console. A tampered relay has the same reach the amendment above
  discloses: commands as the game's user, inside the game container. The relay's script is
  rendered by OpsCrew and mounted read-only, like the agent's.
- **The game is not trusted either.** The game owns the tmux folder, so it can put its own server
  there, and a tmux client runs what its server tells it to. The relay's folder shared with the
  agent is therefore untrusted: the agent opens the reply file without following links and
  without blocking, and reads it only when it is a plain file. A tampered game can spoof or stall
  its own console replies and nothing more.

### Whose files they are (the lead, 2026-12-10)

`config-edit` failed on LinuxGSM images: the game's files belong to the image's `linuxgsm` user
(uid 1000, mode 644), and the agent runs as the deploy user, so it couldn't write them, and a
writable folder would have handed each edited file to the deploy user.

- **The game runs as the deploy user.** With `console: linuxgsm`, the app gets LinuxGSM's own
  documented `UID` and `GID` settings, set to the deploy user's ids; its entrypoint applies them
  (`usermod`, `groupmod`, `chown -R /data`) at each start. The game, the console relay and the
  agent then share one uid, each in its own container. On servers where the deploy user is uid
  1000, nothing changes.
- **The tmux folder follows:** `/tmp/tmux-<deploy uid>`, its tmpfs volumes owned by the deploy
  ids. With `console: linuxgsm`, `appDataPath` stays apart from all of `/tmp`.
- **An edit keeps the file's owner, group and mode.** When the file belongs to another uid or gid,
  nothing is written and the error names the owner.
- **The reach is unchanged.** The agent could already change the allowlisted configs; a tampered
  agent writing other game files can at most run code as the game's user inside the game
  container, which the disclosure above already states. Nothing runs as root, and the proxy,
  the bounds and the disclosure are unchanged.
- **`attach` images:** `config-edit` works only when the game's files belong to the deploy user;
  OpsCrew can't set an unknown image's user. Otherwise the edit is refused with the owner named.

## Amendment (2026-12-11): console commands over RCON

**Context.** Native game images (itzg's Minecraft server, Source-engine games, ARK, Palworld,
Factorio, Conan Exiles, Project Zomboid, Squad) don't run LinuxGSM's tmux session, and many don't
read the container's stdin, so neither `attach` nor `linuxgsm` reaches their console. They expose
RCON instead: a TCP protocol with a password, which answers each command.

**Decision (the founder's go-ahead to follow the lead's recommendation, 2026-12-11).**
- **A third delivery:** `console: "rcon"`, with `rcon: { port, passwordVar }` in the game
  settings (`gameServer.agent.rcon`, declared as `game.rcon`). `rcon` is required exactly when
  `console` is `rcon`. Both values go into the bounds manifest only when set, so existing plans
  keep their hashes.
- **The password is OpsCrew's.** Design adds `passwordVar` to `app.env` as a generated secret
  (`source: generated`, at least 24 characters). A template that declares the same variable itself
  is refused. The game reads it from its environment like any setting; no new secret store.
- **The agent's reach is one private network.** A new Compose network, `internal: true`, holds only the
  app and `opscrew-game-agent`. Per command, the agent opens one TCP connection to `app:<port>`,
  authenticates, sends the command, reads the reply (capped in size, 5-second timeout) and closes.
  The agent keeps no inbound port, and the scoped proxy gains no route; with `rcon` it drops
  attach, and the app no longer needs `stdin_open`. The network is the agent's way in, not a
  fence around RCON: the game listens on all its networks, so the app's other services on its
  `internal` network reach the port too, behind the generated password.
- **The agent reads the password** from the game container's inspect, the same read redaction
  already makes. A missing variable fails closed. The password is redacted from every reply and
  audit entry.
- **`ok` means the game answered.** The reply goes back redacted, with `delivery: "rcon"`. A
  refused login, a timeout or an oversized packet is an error, never `ok`.
- **The audit entry** holds the redacted command, `delivery: "rcon"`, the outcome and the reply's
  length, never the reply text.
- **SecOps blocks:**
  - an RCON port that is also a public port;
  - a `passwordVar` that isn't a generated secret in `app.env`;
  - a password shorter than 24 characters.
- **The bounds on a command are unchanged:** one printable line, at most 256 characters, no
  control characters, 60 a minute.

**What this widens (D7's disclosure).**
- **Another port:** a tampered agent can reach any port of the game's container on that private
  network, not only RCON's. Docker can't limit a network to one port.
- **The full console:** it gets the game's full RCON console, which is the reach
  `console-command` already gives.
- **The environment:** D2's "never sees `app.env`" holds for the files only. Through inspect, the
  agent can read the game container's environment, as redaction already required.

The plan, the design summary and the guide say this plainly.

**Rejected.**
- **Docker exec of `rcon-cli`:** rejected for the same reason as in the 2026-12-10 amendment (the
  proxy can't bound an exec), and it uses RCON underneath anyway.
- **A relay per image:** each would be shell code tied to one image's internals.
- **Images with no console and no RCON** (Valheim's dedicated server) leave `console-command` out
  of `allowedActions`.

## Amendment (2026-12-14, #346): bare-metal LinuxGSM runtime as first choice

**Context.** Running dedicated game servers directly on Linux via LinuxGSM avoids Docker UDP/32-bit
SteamCMD friction and unlocks a universal template covering ~130 LinuxGSM games without waiting on
per-game container images. Docker remains available as an explicit opt-in second choice.

**Decision (the founder, 2026-12-14).**
- **Runtime choice in the plan:** `gameServer.runtime` (and `declared.yaml`'s `game.runtime`) takes
  `"linuxgsm" | "docker"`, defaulting to `"docker"` when absent so existing plans keep their hashes.
  When `runtime` is `"linuxgsm"`, `linuxgsm: { serverScript, aptPackages?, memoryMb?,
  cpuQuotaPercent? }` names the LinuxGSM script (strict `/^[a-z][a-z0-9]{1,31}$/`) and optional
  allowlisted Debian/Ubuntu runtime packages.
- **Updating the pinned LinuxGSM release and `aptPackages` allowlist:** `ALLOWED_LINUXGSM_APT_PACKAGES`
  (`packages/plan-schema/src/game-server.ts`) is intentionally a curated static allowlist (never
  auto-populated at runtime). Whenever `LINUXGSM_RELEASE` (`packages/iac-templates/src/pins.ts`) is
  bumped to a newer LinuxGSM version: (1) compare its Ubuntu dependency CSVs (including 26.04)
  against `ALLOWED_LINUXGSM_APT_PACKAGES`, `LINUXGSM_BASE_APT_PACKAGES` and the SteamCMD libraries.
  Recheck `NON_STEAM_SERVERS` against the launchers whose default configurations omit `appid`.
  (2) Review and add any
  new legitimate runtime packages to `ALLOWED_LINUXGSM_APT_PACKAGES`, and (3) run
  `pnpm --filter @opscrew/plan-schema gen:schemas` to update `declared.schema.json` and
  `plan.schema.json` before releasing Core and syncing Control Plane / `templates` / `gamesrv`.
- **Dedicated unprivileged user and hardened systemd unit:** a hash-approved root-owned host step
  (`linuxgsm`) creates `gamesrv-<app>` (home `/srv/gamesrv/<app>`, mode `0750`, no general `sudo`),
  installs base and allowlisted apt dependencies. SteamCMD games include 32-bit libraries by
  default. Any i386 dependency requires amd64 before enabling i386. The step downloads
  `linuxgsm.sh` pinned by commit SHA and SHA-256 digest and
  installs `opscrew-gamesrv-<app>.service` (`NoNewPrivileges=true`, `ProtectSystem=strict`,
  `ProtectHome=true`, `PrivateTmp=true`, `ReadWritePaths=/srv/gamesrv/<app>`,
  `Environment=TMUX_TMPDIR=/srv/gamesrv/<app>/.tmux`, cgroup `MemoryMax=`, `TasksMax=`,
  `CPUQuota=`). Single-app-per-server in v1 (refused with `shares`).
- **First install (issues #367 and #368):** only systemd runs the game. The host plan binds
  the dependency list and unattended install mode, and discloses that LinuxGSM may accept a
  game's EULA. Before startup the unprivileged game user runs `auto-install` for a fresh
  or interrupted installation. The root-owned `/etc/opscrew/gamesrv/<app>.installing` marker
  identifies an interrupted download of this launcher. Clear it only after success and a
  non-empty game file. Preserve existing installations and refuse in-place conversion from a
  Docker deployment. There is no automatic container removal or game data migration.
- **Native agent installation and credentials (#381):** opting in adds `nodejs`, `node-ws` and
  `sudo` to the approved host step. The GitHub Actions workflow passes the connection settings
  over SSH on standard input. The agent runs as `deploy` and reads them from
  `/srv/apps/<app>/game-agent.env`. Keep the token out of the plan, command line and logs.
  The root-owned helpers `opscrew-linuxgsm-data-<app>` and `opscrew-linuxgsm-tail-<app>`
  in `/usr/local/libexec` run as `gamesrv-<app>` with no command-line arguments. The first
  handles approved config edits and world backups. The second reads a bounded tmux console
  tail. Grant only the helpers required by the approved actions.
- **Action agent bounds, tmux socket and RCON secret delivery:** `opscrew-game-agent-<app>.service`
  remains outbound-only (`wss://`, no inbound port), reads the same root-owned
  `/etc/opscrew/game-agent/<app>/bounds.json` read-only, emits the exact same WebSocket protocol
  (`delivery: "console" | "rcon" | "unconfirmed"`), and dispatches `start`/`stop`/`restart`/`status`
  via fixed-argument `systemctl`, `game-update` via a root-owned no-arg wrapper
  `/usr/local/libexec/opscrew-linuxgsm-update-<app> ""` (a separate bounded systemd unit
  stops the game if running, backs up the world, runs LinuxGSM `update` as `gamesrv-<app>`
  and restores the prior running state), and `console-command` via a root-owned stdin-only
  helper `/usr/local/libexec/opscrew-linuxgsm-send-<app> ""` targeting LinuxGSM's named tmux socket
  under `/srv/gamesrv/<app>/.tmux/tmux-$(id -u)/`
  (`delivery: "console"`, no Docker console relay; `.tmux` is mode `0700` owned by `gamesrv-<app>`,
  keeping `PrivateTmp=true` intact). When `console` is `"rcon"`, the generated RCON password is
  written to `/etc/opscrew/gamesrv/<app>.env` (mode `0640`, owned by `root:gamesrv-<app>`, inside
  a root-owned directory so the game process cannot rewrite or symlink its own unit's environment
  file) and loaded via `EnvironmentFile=` — never placed in a systemd `Environment=` line (which
  `systemctl show` exposes; Constitution IV). Note: the SHA-256 pin covers `linuxgsm.sh`; LinuxGSM's
  own runtime modules fetched during `./<serverScript>` or `update` come from upstream LinuxGSM.
- **Read-only journal access for `opscrew logs` (#376):** on a created server, `deploy` is not in
  `systemd-journal`, so `journalctl -u opscrew-gamesrv-<app>.service` returns no system entries.
  The `linuxgsm` host step installs a root-owned helper
  `/usr/local/libexec/opscrew-linuxgsm-journal-<app>` (`0755`, `root:root`) that validates `-n`,
  `--since @<epoch>`, and `-f` and runs only `journalctl -u opscrew-gamesrv-<app>.service --utc
  --output=short-iso-precise --no-pager`, plus a `visudo`-checked drop-in
  `/etc/sudoers.d/opscrew-linuxgsm-journal-<app>` (`0440`) allowing `deploy` to run that helper
  as root. `deploy` is never added to `systemd-journal`, so it cannot read other units' journals.
- **Disclosure (D7):** root and anything able to edit systemd units, sudoers rules, or
  `/etc/opscrew/game-agent/<app>/bounds.json` (including the `deploy` user if in the `docker`
  group) can exceed these bounds. The plan, design summary and guide state this plainly.

## Amendment (2026-12-16, #398): removal, drift and console on bare-metal LinuxGSM

This changes the bare-metal amendment above where they differ.

- **Console:** bare-metal LinuxGSM takes only `console: "linuxgsm"`. The plan schema and SecOps
  refuse `"rcon"` and `"attach"` with `runtime: "linuxgsm"`, so no RCON password is generated for a
  bare-metal game, and the unit has no `EnvironmentFile=`. The `linuxgsm` step deletes the empty
  `/etc/opscrew/gamesrv/<app>.env` older versions created, on install and on removal. A game
  reached over RCON uses `runtime: "docker"`.
- **The agent's files:** the sudoers rule and the update and send helpers belong to the native
  agent's own step (`game-agent`). The `linuxgsm` step only deletes the ones an older version
  installed beside it.
- **Install checks:** inspection reports the owner, group and mode of the game home and its
  `.tmux` folder, and the step changes when they differ. The game user reads and hashes
  `linuxgsm.sh` (a regular file of at most 1 MiB, within 15 seconds; any other file has no hash,
  which the step repairs), and the step runs its commands as the game user with `runuser`. On
  Ubuntu, the install first checks that the apt sources enable the `universe` component, reading
  one-line and deb822 sources per entry, and never edits them.
- **Removal:** the main host inspection lists each app's `opscrew-gamesrv-<app>.service` and
  `/srv/gamesrv/<app>`, plus a leftover environment file, a root-owned journal helper or its
  sudoers rule, and the `gamesrv-*` users. `opscrew destroy` adds a `linuxgsm` removal step to its
  teardown plan whenever the unit, such an environment file or journal file is there: it stops and
  removes the service, its unit, the journal helper and its sudoers rule and the agent's files,
  fails when the service still runs, and keeps the game's files and user. With `--delete-data` it
  also stops the game user's processes and deletes its crontab, its files in `/tmp`, `/var/tmp`
  and `/dev/shm` (without following links), the game folder (on its own file system only; a disk
  mounted in it stops the removal with a message before the user is deleted) and the user, and the
  destroy's data warning names them first.
  `--undo-host` removes, keeping files, any game service still on the server. `opscrew retarget`
  away from a server the user owns stops the service there and keeps the game's files. Before any
  move of an app with a LinuxGSM game server, the move's summary says the world is not copied and
  names the folder to back up first; away from a cloud server, it says finishing the move deletes
  the server with the world. Provision removes the service of a Docker game server when the
  committed plan had `runtime: "linuxgsm"` or when it finds the service or the agent's files on
  the server.
- **Drift:** `opscrew drift` inspects the game server read-only and reports each change the
  `linuxgsm` and native `game-agent` steps would make, including a service left on a Docker game
  server's server. The inspection reports the journal helper's and its sudoers rule's owner and
  mode, which the step's check compares with `0:0:755` and `0:0:440`.

## Amendment (2026-12-16, #392): reading and editing structured game configs

**Context.** `config-edit` changes only `key=value` files, by key name, and never reads them. Many
games keep their settings in JSON (Arma Reforger), INI sections (ARK) or Java properties
(Minecraft), and an owner needs to see a setting before changing it.

**Decision (the founder, 2026-12-16).**
- **The plan still grants everything.** A `writableConfigs` entry may name a `format` (`json`,
  `ini`, `properties` or `keyvalue`) and `fields` instead of `allowedKeys`. Each field is a JSON
  Pointer to one scalar value, never an array, an object or a whole file. It has a type
  (`string`, `integer`, `number` or `boolean`) with its limits, and says whether owners may change
  it or only read it. A file the game rewrites while it runs may be marked `requireStopped`. The
  bounds manifest carries all of this and the plan's hash binds it. The approval prompt and the
  design summary list every typed file with its read-write fields. Catalog metadata, the
  dashboard and a request may propose fields; none of them grants anything.
- **Bounded reads.** `config-edit` may return the current values of a granted file's granted
  fields, with an opaque revision: a keyed hash that changes whenever the agent restarts. It
  never returns the file, another field, a comment or a recovery copy. A value that holds a
  secret-shaped assignment or a known secret, or that redaction would change, is reported without
  its value.
- **Typed patches against a revision.** A patch names the revision it read and sets granted
  read-write fields to values within their limits. It may also add a granted field that is
  missing when its parent object or section exists, and nothing else. The agent refuses a stale
  revision. It changes only the bytes of the changed values and the one added member or line, so
  unknown fields, comments, order and formatting stay.
- **Safe writes.** The write runs as the file's owner: in Docker the deploy user; natively the
  game user, through the data helper. It writes a temporary file in the same folder, syncs it,
  checks that the file didn't change meanwhile, renames it into place and syncs the folder.
  Before each patch the agent keeps the previous bytes as one recovery copy where no grant can
  name it. In Docker that is a new folder, `./game-config-recovery/<dataDir>`, mounted only in
  `opscrew-game-agent`, never in the game or its workers. Natively it is a folder in the game
  user's home, outside the game's data root, which the game user can also change.
- **Rollback.** The agent may put back its own recovery copy of a config file, only while the file
  is still exactly what the agent wrote, and it then removes that copy. This is not D5's restore
  over live data: it covers one config file the agent itself just changed, never world data.
- **Refusals.** The agent refuses:
  - unsupported formats and mixed content;
  - scripts and sourced files, including LinuxGSM's own configs (never parsed as data, never
    evaluated);
  - path escapes, links, and files with more than one link;
  - secret-shaped fields;
  - a new value that holds a secret-shaped assignment or a known secret;
  - writes to fields whose names mark ports, addresses, hosts, URLs, commands, mods or file
    locations (a name check that backs up the owner's review, not a boundary);
  - stale revisions;
  - files of another owner;
  - `requireStopped` files while the game runs.
- **Restarts.** A change takes effect at the game's next start, unless the game reads it live. An
  edit never restarts the game. The reply says whether a restart is needed, and the owner uses
  `restart` if the plan grants it.
- **Older agents.** A manifest with typed entries has schema version 2, which older agents refuse
  to load. Agents announce the capability in their hello. A typed request names its file in a
  field older agents don't read, so they find no grant and refuse it.
- **Unchanged.** `allowedKeys` entries, their requests, the bytes they write and their bounds
  manifest; the agent scripts of plans without typed entries, byte for byte, and so the hashes of
  their host plans; the actions list; the proxy; nothing runs as root; no new sudo rule. Audit
  entries for typed edits name the file and the fields, never a value.

**What this widens (D7's disclosure).**
- **A leaked token** can now read the granted fields' values, read-only fields included, not only
  set allowlisted keys. It can also undo the agent's last write to a file. Values it sets are
  typed and bounded.
- **In Docker,** the agent gets one more writable folder. It holds copies of config files, which
  may contain the game's secrets, and the game can't reach it. A tampered agent's reach is
  otherwise unchanged: it could already write the data folder.
- **Natively,** the data helper parses the files as the game user, so a parser fault reaches only
  what the game user can already change. The helper checks every request against the root-owned
  bounds.
- The plan, the design summary and the guide say this plainly.

## Amendment (2026-12-17, #385): player counts from the game's local query port

**Context.** Owners want to see how many players are on, the capacity and the map. Most dedicated
game servers answer a small read-only UDP query for server browsers. Arma Reforger answers
Valve's A2S_INFO on its configured query port with its counts and scenario, with no password.

**Decision.**
- **The plan names the query.** `gameServer.agent.query: { protocol, port }`, with `protocol`
  only `a2s` for now and a port the plan must give. It needs `status`. The bounds manifest
  carries it only when set, and the plan's hash binds it. The catalog and the dashboard may
  propose it; neither grants it.
- **Part of `status`.** While answering `status` for a running game, the agent may send Valve's
  A2S_INFO request to the game, and answer one challenge. It never sends A2S_PLAYER, A2S_RULES or
  anything else. Nothing runs on a timer.
- **Where.** Natively, the loopback address and the approved port, from the agent's own process:
  no sudo rule, helper or unit change. In Docker, the game's service on the approved port, over a
  new network, `game-query`, with no way out, that only the game and the agent join. The request
  never names a host, a port or a protocol.
- **Bounds on the target.** At most two datagrams per query, one query at a time, a result kept
  10 seconds, 1.5 seconds for the whole exchange, at most 1400 bytes a datagram, and a fixed,
  bounded parse. A protocol the agent doesn't speak sends nothing.
- **What it returns.** Online players, capacity, bots, the map or scenario, the time and a state.
  Never the server's name, its rules, player names or the raw reply. A failed query never changes
  the rest of `status`. The audit entry records the state only.
- **Unchanged.** The actions list, the proxy, the public ports, the firewall, and every plan
  without a query, byte for byte, with the hashes of their host plans.

**What this widens (D7's disclosure).**
- **In Docker,** a tampered agent can reach any port of the game's container on `game-query`, not
  only the query port. Docker can't limit a network to one port. This is the reach RCON's network
  already gives for RCON plans.
- **Natively,** nothing: the agent could already send network traffic.
- The plan, the design summary and the guide say this plainly.

The founder confirmed this amendment on 2026-12-17, for native and Docker runtimes alike.

## Amendment (2026-12-17, #391): typed controls over the approved actions

Decided by the core's lead (2026-12-16, #391). It changes no approval: every control runs an
action the plan already grants, or nothing at all.

- **The plan lists controls.** `gameServer.agent.controls` holds up to 32 entries, each a stable
  namespaced id, a version, a handler and optional typed parameters. The bounds manifest carries
  them and the plan's hash binds them. A new version or new parameters need a new plan.
- **Handlers are built into the agent.** For this amendment they are `start`, `stop`, `restart`,
  `status`, `console-stream`, `world-backup`, `game-update` (each also in `allowedActions`) and
  `test.ping`, which reads and writes nothing. `console-command` and `config-edit` are never
  handlers. A template supplies no code, command string or shell fragment.
- **Parameters** are `string` (an anchored pattern and at most 128 characters), `integer`,
  `boolean` or `enum`. Their names are checked against the redactor's secret-name rules when the
  plan is made. Values never reach a shell or a console line by interpolation.
- **The agent refuses** an id it wasn't granted, another version, a handler it doesn't have, and
  invalid arguments. Controls share the per-action rate limit and run one at a time.
- **Receipts.** A reply that used RCON says whether the command was not sent, may have run, was
  acknowledged or was answered. Once a command has left, the agent never sends it again, through
  RCON or another transport.
- **The audit entry** names the control's id, version and outcome; argument values only for
  integers, booleans and enums, strings by length.
- **Older agents.** A manifest with controls has schema version 3, which older agents refuse.
- **Unchanged.** The actions list; plans without controls, byte for byte, and their hashes; the
  proxy; no new sudo rule.
- **New handler kinds.** A handler that does something on the server the agent can't do today
  changes this approval: it needs its own amendment, confirmed by the founder, before a plan can
  name it.

## Amendment (2026-12-17, #383 and #391): RCON protocols, Arma Reforger's RCON on bare metal, and player moderation

**Context.** The agent spoke only Source RCON over TCP, in Docker. Arma Reforger's RCON runs over
UDP, and the native agent had no RCON. Owners need to remove disruptive players without free-form
console commands.

**Decision (the founder, 2026-12-17).**
- **Protocols by name.** `rcon.protocol` is `source` (TCP, the default) or `bercon` (UDP), and
  `rcon.dialect` names the game's command set (`arma-reforger`). The agent picks its adapter only
  from these; an incompatible combination fails closed. In Docker both protocols use the private
  `game-rcon` network.
- **Arma Reforger on bare metal.** With `dialect: arma-reforger` and the `armarserver` script, the
  plan may name `rcon` with `runtime: "linuxgsm"`; the console stays `linuxgsm`. OpsCrew generates
  the password. The deploy passes it to the agent on standard input. The data helper writes four
  fields of the game's config as the game user: the loopback address, the approved port, the
  password, and the permission (`monitor` when only the roster is granted, `admin` otherwise). The
  agent never restarts the game for it. With RCON removed from the plan, the helper blanks the
  password, which keeps RCON off.
- **Moderation controls.** These handlers may be granted, each through its own control: reading
  the roster, kicking, banning for a duration within the plan's limits, banning permanently,
  reading the ban list, unbanning. Before a kick or a ban the agent reads the roster and needs
  exactly one player with the given id and name; before an unban it needs the id on the ban list.
  The console line holds only fixed words, integers and checked ids, never a name or free text.
- **Audit.** Player ids as integers; names and identity ids by length.

**What this widens (D7's disclosure).**
- **A leaked token** can kick and ban within the granted controls and limits, and read players'
  names and ids when the roster or the ban list is granted.
- **Players' names and game ids** leave the server in replies to the dashboard. The agent keeps
  none of them.
- **Natively,** the RCON password is in the game's config and in the deploy user's
  `game-agent.env`. Whoever holds it on the server reaches RCON at its permission, beyond the
  grants: with `admin`, any kick, ban, restart or shutdown. Any local process can reach the
  loopback port.
- **In Docker,** UDP adds no reach: the agent already reached every port of the game's container
  on that network.
- The plan, the design summary and the guide say this plainly.

The founder confirmed this amendment on 2026-12-17, with a permanent ban as its own grant and players' names and ids allowed in replies to the dashboard.

## Amendment (2026-12-17, #370): supporting services on separate servers for bare-metal LinuxGSM

**Context.** A native game may need a private database for itself or its plugins. #369 refused
services on extra servers for bare-metal LinuxGSM, so the deploy wouldn't skip them silently.

**Decision (the lead, 2026-12-17; recorded here on 2026-12-24).**
- **The game stays on its host** under systemd, alone or beside other apps' games (feature 094). Its
  services may run on extra servers, as ADR 0022 places them: each server set up by its own host
  plans approved by their hashes, joined by the app's private network, each service published only
  on its server's private address. The deploy workflow updates them before it checks the game, and
  checks that the game host reaches each of them. A service that stays on the game host is published
  on `127.0.0.1` only (#423).
- **The game's login** to its services is in `app.env` on the game host (deploy, mode 0600), as for
  any app. The owner copies it into the game's config. OpsCrew writes no service's login into a game
  file.
- **After a reboot** the game's unit starts after WireGuard's interfaces (`Wants=` and `After=
  wg-quick.target`), only when a service runs on another server. On a mesh-only network (Tailscale
  or Headscale) there are no such interfaces, and the unit gets no ordering after the mesh.
- **A restore** of the game's data stops the game's unit first and starts it again once the data is
  back, only when it ran. That is part of the restore's own hash-approved plan, which names the unit,
  and it uses the way OpsCrew already becomes root on that server: no standing permission and no new
  sudo rule. When the data may be partly changed, the game stays stopped.
- **The agent during a restore.** With a service on another server, the agent refuses `start`,
  `restart` and `game-update` while OpsCrew's hold is in the app's folder. With every service on the
  game host the agent's script is unchanged, so its owner must not start the game from the dashboard
  during a restore.
- **A start by systemd during a restore.** Before a restore, OpsCrew stops the game if it runs, and first puts one file beside
  the unit, `/etc/systemd/system/<unit>.d/opscrew-restore.conf`, owned by root. While the restore's hold is in
  the app's folder, systemd then doesn't start the game, at boot or otherwise. The file can only prevent a
  start. The restore writes it and removes it, within its own approval and as root in the way named above. It
  can outlive a restore that its user ended by hand; without the hold it does nothing, and the next install that changes something,
  restore or removal of the game deletes it. The server's inspection accepts this file and no other beside the
  unit. A login that can't become root writes no file, and a reboot then starts the game; the guide says so.
- **Refused before any change:** moving a live game's service between servers, and retarget of a
  native game with extra servers.
- **Unchanged:** the agent's bounds and reach, and its script but for the refusal above; the game host's public ports; the
  approval kinds.

**What it reaches (D7's disclosure).** The game and any mod or plugin it loads reach each service at
its private address with the login the owner gives it, as an app's container does in ADR 0022. The
design summary and the guide say so.

## Amendment (2026-12-18, #371): moving a game between Docker and native LinuxGSM

**Context.** The bare-metal amendment (2026-12-14) refuses in-place conversion from Docker, with
no automatic container removal or game data migration. An owner who changes a game's runtime
starts an empty world, or copies the old one by hand as root.

**Decision (the founder, 2026-12-18).**
- **Provision is unchanged.** It still refuses an in-place conversion from Docker, and still never
  moves game data. A fresh install is as before.
- **An explicit migration.** `opscrew game migrate` may move one app's game between Docker with a
  LinuxGSM image and native LinuxGSM, on the server it runs on. Each change is a host plan
  approved by its hash. The params bind the app, the environment, both runtimes, their folders,
  the server script, the image's digest and the public ports.
- **The order.**
  1. It stops the source and holds it stopped: a masked unit, or removed containers and a move
     marker. Two copies of one world never run.
  2. It writes a root-only backup of the carried files, and verifies it against the held source
     before it writes the destination.
  3. It lays the files into the destination as the destination's owner. It carries only
     LinuxGSM's home, minus what each runtime makes again.
  4. It starts the destination and checks it on the server and from outside.
- **Automatic rollback.** The owner approves the rollback's host plan with the cutover's, before
  the first change. When a step after the stop fails, or the check fails, the rollback runs
  without asking again:
  - it stops the destination;
  - it checks that the destination's ports are free;
  - it puts the source's bounds back;
  - it starts the source.

  It deletes nothing.
- **Deletion.** The old runtime's data, its containers, its backups and the move's backup go only
  by a separate plan. That plan needs `allowDestroy` and the app's name typed. It runs only while
  the backup's recorded SHA-256 matches and the new game runs.
- **The agent.** The source's agent stops with the source. The cutover's plan installs the
  destination's bounds, as any change of bounds is installed. The rollback installs the source's
  again. No bound widens.
- **Credentials.** The game's own credential files are copied as bytes. They are never read,
  parsed, logged or sent. They stay on the server, in the root-only backup and the destination,
  until the finish or a discard.
- **Unchanged:**
  - the actions and their bounds;
  - no new sudo rule;
  - nothing runs inside the game's processes;
  - where a native game may share a server is set by the other amendments (feature 094, #424).

**What this widens (D7's disclosure).**
- During a move, root reads the game's files and keeps a copy of them, credentials included, in
  a root-only folder until the finish.
- The rollback runs without a second approval, inside the plan the owner approved.
- The guide and the approval prompt say this plainly.

The founder confirmed this amendment on 2026-12-18, with the command name `opscrew game migrate`.

## Amendment (2026-12-18, #424): several native games on one server

**Context.** Owners run two or three small game servers on one machine. Each native game already
has its own Linux user, home, LinuxGSM installation, units, helpers, sudoers file, bounds,
credentials and backups, all named after its app. What kept them apart was the refusal in the
2026-12-14 amendment, the games' clashing default ports and no check of the server's size.

**Decision.**
- **Several native games per server.** This replaces "Single-app-per-server in v1 (refused with
  `shares`)". A native game may be a second app on a server OpsCrew created (ADR 0035), the first
  app others join, or one of several apps on the user's own server. Each stays its own app and
  environment, with everything listed above its own.
- **The standing approval stays per game.** Each agent reads only its own root-owned bounds. A
  request never names an app. No bound is shared or added up across games.
- **Ports stay outside the standing approval** (D5). The plan names each port, where it is set,
  and one offset. The root-owned `linuxgsm` host step writes them as the game user, under the host
  plan's hash. The agent never changes a port: a `writableConfigs` grant may not name one.
- **Firewalls stay outside it too.** Each game's host step opens only its own ports in ufw, tagged
  with its name, and removes only its own. The cloud firewall and the server's own firewall open a
  second app's ports only through the first app's approved plan.
- **Removal and updates stay per game.** Removing one game removes nothing of another's. Each
  game's pre-update world backup goes into its own home, within its own limits.
- **The origin-IP rule stays.** A public game never shares a server with an app behind
  Cloudflare's proxy or a tunnel.

**What this widens (D7's disclosure).** Every game's agent runs as `deploy`. A tampered agent of
one game can read the other games' agent credentials and run their helpers through sudo, each
within that game's bounds. `deploy` already becomes root through Docker (D7), so this adds no
reach. The design summary, the host plan's approval and the guide say so for every shared server.

The founder confirmed this amendment on 2026-12-18.

## Amendment (2026-12-23, #503): a backup kept through rotation

A client that checks a game after an update needs the backup taken before it. Pruning by count
alone could remove it during the check.

- **What changes:** a `world-backup` or `game-update` request may pin the backup it takes, for at
  most 86400 seconds by the agent's clock. Pruning skips a pinned copy and removes the next oldest.
- **What doesn't:** the pinned copy counts within the approved `maxCount`, so an agent never keeps
  more copies than the plan approved. `minFreeDiskMb`, the backup before every update and the ban
  on restoring over live data are unchanged. With `maxCount` 1 a pin is refused.
- **Its limits:** one pin per agent. It ends by itself, by a release, or when a newer one replaces
  it. Each change is in the action log.
- **No new power:** it is an option of two actions a plan already approves, and it deletes nothing
  those actions couldn't delete before.

The lead decided this amendment on 2026-12-23; it loosens no approved bound.

## Amendment (2026-12-24, #565): the config editor covers every catalog game

**Context.** The 2026-12-16 amendment allows four file formats inside the game's data folder. Of the
148 LinuxGSM games in the catalog, 73 keep their settings in a Source or Quake style `server.cfg`,
and others in XML, YAML or a format of their own, or in the game user's home.

**Decision (the founder, 2026-12-24).**
- **More formats.** A typed `writableConfigs` entry may also name `cvars`, `xml`, `yaml`, `armacfg`,
  `sii`, `toml` or `lua`. Every rule of the 2026-12-16 amendment stays: the plan grants each file
  and field, reads return only granted fields, patches change only the granted values' bytes, and
  content the adapter can't place exactly is refused.
- **Source and Quake style `server.cfg`.** The game runs this file as console commands. The agent
  may edit it as data only: one granted setting alone on its line, with a value that can't end its
  quotes, start another command or a comment, or expand a variable. Names of console commands can't
  be granted. LinuxGSM's own configs and every file a shell reads stay refused.
- **One member of a packed value.** A field may name one member of a value that packs many settings
  (Palworld's `OptionSettings`). Its secret members can't be granted, are never returned, and keep
  their bytes.
- **One exact file outside the game's data folder,** native only. A plan may grant one named file in
  the game user's own home, such as Project Zomboid's `Zomboid/Server/pzserver.ini`. The folder
  around it isn't opened. LinuxGSM's folders, logs, backups, OpsCrew's own folders and the home's
  shell, SSH and system files can't be granted. The approval shows the file's full path.
- **Session names.** `SessionName`, `SessionSettings` and `GameSession` no longer count as
  secret-shaped; every other name with Session in it still does.

**What this widens (D7's disclosure).** A leaked token can read and set the granted fields in more
files, one of them outside the data folder. The helper already runs as the game user, who owns those
files; no new user, sudo rule or folder is added.

The founder confirmed this amendment on 2026-12-24.

## Amendment (2026-12-24, #565): settings files that are empty or missing, and two more formats

**Context.** 136 of the catalog's 148 games have an editor. Five more can't get one under the rules above.
Unreal servers such as Insurgency: Sandstorm start with an empty `Game.ini`, so a granted setting has no
section to go into. The Front never makes the file it reads. Unturned and OpenRA use formats of their own.
The 2026-12-16 amendment lets the agent add a missing setting only when its parent exists, "and nothing
else".

**Decision (the founder, 2026-12-24).** A typed patch may also:
- **add a missing INI section** at the end of the file, together with the granted setting it is setting. The
  section's name is the one in the setting's approved pointer;
- **create a missing file** at its granted path, holding only the granted settings of that patch. Its folder
  must exist and belong to the game's user (in Docker, the deploy user). The agent creates no folder, and it
  never replaces a file that appears meanwhile;
- **name two more formats:** `unturned` (Unturned's `Config.txt`) and `miniyaml` (OpenRA's `settings.yaml`).

Every other rule stays: each setting is granted by name in a plan approved by its hash, secret-shaped names
and values are refused, and links, foreign owners and every refused path fail as before. A rollback of a
patch that created a file removes that file, only while it is still exactly what the agent wrote.

**What this widens (D7's disclosure).** A leaked token can bring a granted file or section into being. It
can't choose the path, the section or the setting.

The founder confirmed this amendment on 2026-12-24.

**Clarification (2026-12-24, confirmed by the founder the same day).** For `miniyaml`, a missing top-level
block (OpenRA's `Server`) counts like a missing INI section: the agent adds it at the end of the file together
with the granted setting directly in it, also when the file is empty. The block's name is the one in the
setting's approved pointer. The agent adds no deeper blocks, and none in the other formats.

## Amendment (2026-12-25, #600): RCON for LinuxGSM's games on bare metal

**Context.** Since the 2026-12-16 amendment (#398) bare metal takes console commands only through the
game's tmux session, which can't say whether the game read them. The 2026-12-17 amendment brought RCON
there for Arma Reforger's controls. Many other games LinuxGSM runs speak the same two protocols, but
nothing set their RCON up on the server.

**Decision (the lead, 2026-12-25).** For the games in `LINUXGSM_RCON_GAMES` (`packages/plan-schema`),
a native plan may set `console: rcon` with `rcon: { port, passwordVar, protocol }`. `linuxgsm` stays the
default, and nothing picks RCON by itself.
- **The table names the files.** Each entry has the protocol, the settings files and the names of the
  settings that turn RCON on and hold its password, port and address. The root-owned bounds carry only the
  plan's own game's entry, and the plan's hash binds it. No request names a file, a setting or a port.
- **What is written, and by whom.** The data helper, as the game's user, writes those settings and leaves
  every other byte. It refuses links, files of another owner, and a file where a setting isn't clear. It
  needs `world-backup` or `config-edit`, as before, and no new sudo rule. All files are in `serverfiles`,
  except Project Zomboid's one server file and LinuxGSM's own `secrets-<script>.cfg` of three games, each
  named exactly. In LinuxGSM's file, which its shell reads, OpsCrew keeps one block of its own with a
  password of letters and digits and a port.
- **A game that writes its own config** (Minecraft too, which stores its properties while it runs) is changed only while it is stopped, since it would overwrite a
  change made while it runs. With `stop` and `start` granted, an owner's `restart` stops the game, writes
  and starts it. The agent never starts, stops or restarts a game on its own.
- **An admin password.** In ARK and Palworld RCON's password is also the in-game admin password. One that
  OpsCrew didn't write stays, and RCON stays off until the owner empties it. The one exception is a
  password of the shape LinuxGSM's install makes (`admin` and eight letters, digits or underscores),
  whoever set it: nothing tells the two apart, and without this a default install could never use RCON.
  The approval and the guide say so.
- **The port.** On its own TCP or UDP port, or, for Source engine games and CoD4x, on TCP at the number of
  the game's UDP port. OpsCrew opens no port for it. The plan refuses RCON's port among the public ones of
  its transport, and another app's port on the same server. RCON is bound to the loopback address where the
  game has a setting for it. Elsewhere the server's firewall is what closes it, and provision stops while a
  rule in the server's ufw lets the internet reach it: only a rule for some source addresses, for the
  loopback address or for a private interface (Docker's or a VPN's, told by its name) doesn't. It also stops when ufw leaves IPv6 unfiltered and the
  game already listens there. Where it can't tell (a rule by an application profile's name, or unfiltered
  IPv6 with nothing listening yet), the plan says so in a note.
- **A command.** The agent finds the address in the kernel's list of listeners and sends the password only
  when the game's own user holds the port. It logs in once and sends the command once. `ok` means that the
  game answered or confirmed it. It never falls back to the tmux session, and no answer means that the command may have run.
- **RCON out of the plan.** With `controls` kept, the agent takes its settings back: it turns RCON off and
  empties the password, or, where an empty one doesn't turn it off, leaves a random one that it keeps
  nowhere. Otherwise provision says how to do it by hand.
- **Other protocols** (Rust, Telnet, GoldSrc, Quake and the rest) stay refused, with the reason in the error.
- **Unchanged.** The actions list, the sudo rules, the proxy, the public ports, moderation (Arma Reforger's
  dialect alone), and every plan without `console: rcon` natively. Two exceptions: a plan with `controls` and
  no RCON for a game in the table gets a new script and manifest, so that the agent can take RCON back. No
  release has that kind of plan yet. And Docker games with an agent get a new agent script, which builds
  RCON's reply in one place, so their plan's hash changes once. Their bounds, actions and rights stay.

**What this widens (D7's disclosure).**
- **A leaked agent token** can run any RCON command of the game. `console-command` through the tmux session
  already gave it the game's console. The replies mask RCON's password: whole, and any part of it where an
  answer ends.
- **The password** is in the game's config, which the game's user can read, and in the deploy user's
  `game-agent.env`. Whoever holds it can run any RCON command from any program on the server, and from
  outside it if someone opens the port. In ARK and Palworld it also makes a player an admin.
- **In the process list.** LinuxGSM passes RCON's password to Factorio and Insurgency: Sandstorm as a start
  parameter, so every user of the server can read it while the game runs.
- **Another program on the server** that takes the port between the agent's check and its login gets the
  password.
- The plan, the design summary and the guide say this plainly.

No entry has been checked on a live server yet. Each one names its evidence, and the approval and the guide
say so. This is the same bounded permission the 2026-12-17 amendment gave Arma Reforger, for more games. It
loosens no other bound.

## Amendment (2026-12-25, #609): a script of the repository before each native start

**Context.** Some games need files of their own fetched before they start: their mods, for the most
part. In Docker, the image's entrypoint does that at each start. On bare-metal LinuxGSM nothing of a
release reached the server, so nothing there could.

**Decision (the core's lead, 2026-12-25, #609; approved by the founder the same day).** A native game's plan may name one script of its
repository and up to 16 files the script reads (`gameServer.linuxgsm.startScript`), and the server runs that
script before each start of the game. Without the setting, a game's host plan, its hash, its unit and its
agent stay as they were.

- **What may run: exactly the approved bytes.** `opscrew provision` puts the SHA-256 of the script, as the
  commit has it, in the host plan. The hash-approved step writes it, with the script's path and the names of
  its files, into a root-owned helper. The game's unit runs that helper first (`ExecStartPre`), so
  every start goes through it: the agent's `start` and `restart`, the one after an update, `systemctl`'s and
  the one at boot. The helper has the deployed files unpacked into a scratch file, copies that into a folder only root can write,
  compares the copied script with the approved SHA-256 and runs that copy. No process of the game's user or the
  deploy user ever has the copy open for writing.
- **What remains.** Where the kernel lets a user trace its own processes (Yama's `ptrace_scope` 0), another
  process of the game's user can take over the running script, as it can any process of that user. It then has the game user's
  rights and no more: it gets nothing it didn't have before, but what the script does is then its choice, and the
  record can still say `ok`.
- **As what.** As the game's user, in the game's own unit and so in its sandbox and its memory, CPU and task
  limits, with no capability and no way to get one, with an environment of its own that holds no token, password or
  key, and nothing on its standard input. Root runs only the helper around it.
- **When not.** The game doesn't start when the script or a file is missing, when the script differs, when
  it fails or runs longer than 30 minutes, or while the game already runs outside its unit. The helper
  ends what the script left running. Nothing starts the game again by itself, so a failure doesn't come back to a download
  site in a loop.
- **What the server records:** the script's name, times, exit code and, after a failure, its last 20 lines,
  in a file the deploy user may read. The agent and `opscrew status` mask secrets in them.

**How the files get there.** The deploy workflow uploads the script and its files as one archive into the
app's folder and replaces the last one in one step. It runs nothing. It does so only when the script and the
names of its files are the approved ones. Otherwise the last approved script and its files stay as they are,
all of them together, and the deploy leaves a note that a release waits for an approval, and warns. So a crash, a
reboot or a restart meanwhile goes on with the last approved set. The approved host plan then carries the
new archive, and has it there whole before it changes the helper. Cut off in the moment between the helper and
the archive's last step, the server refuses starts until the next `provision`. Deploying an earlier commit with the approved script
brings that commit's files back.

**After a boot.** The game's service then starts by itself, with its script. The agent doesn't wait for it, so that
`status` and `stop` work. Until the game has started, the agent refuses every other change and writes no RCON settings.

**Stopping it.** The agent's `stop` ends a script that runs, though it refuses every other change during a
start: systemd cancels the start, the helper ends the script and all it started, and the game stays stopped.

**With RCON's settings (#600, #601).** The agent writes them before it asks for a start. While one runs it writes
nothing of its own and doesn't look at a GoldSrc game's configs either, so they and the script don't work on the game's files at once. A `restart` that stops, writes
and starts runs the script once, at that start.

**What this widens (D7's disclosure).**
- **A stolen agent token** can make the approved script run, by a `start`, `restart` or `game-update` the
  plan grants. It can't choose the script, its arguments, its environment or its files.
- **A pushed commit** that is deployed can change the files the script reads without a new approval, and so what the approved
  script does with them: which mods it installs, for example. A changed script never runs until someone approves it with
  `opscrew provision`: the last approved one goes on running, with the files deployed with it.
- **The script itself** can do what the game can: read and change all of the game's files, its world and
  settings included, and use the network. What it downloads runs with the game. The approval says so.
- **Root, and the deploy user through the `docker` group,** can still exceed these bounds, as D7 says.

## Amendment (2026-12-25, #601): consoles on the players' port, and three more protocols

**Context.** The #600 amendment left out every game whose remote console isn't Source RCON or BattlEye's.
Two of them, Rust and 7 Days to Die, have a console port of their own. The GoldSrc and Quake families and
Satisfactory answer on the very port players connect to. The rule that refuses RCON on a public port kept
those out, although LinuxGSM's install turns most of these consoles on already, with a password of `admin`
and eight characters.

**Decision (the founder, 2026-12-25).** RCON on a port that is also public is allowed, as an exception by
name, where it is usual for the game and secure enough. `LINUXGSM_RCON_GAMES` marks these games with
`port: public`. Every other game keeps the rule, in the plan's schema and in SecOps.
- **Newly allowed on the game's public port** (33 games):
  - GoldSrc, UDP, password readable in each command: `ahlserver`, `bbserver`, `bdserver`, `csserver`,
    `csczserver`, `cswonserver`, `dmcserver`, `dodserver`, `hldmserver`, `hlwonserver`, `nsserver`,
    `opforserver`, `ricochetserver`, `svenserver`, `tfcserver`, `tsserver`, `vsserver`. No source confirms
    the two WON2 ones, `cswonserver` and `hlwonserver`.
  - Quake's family, UDP, password readable in each command: `q2server`, `q3server`, `etlserver`,
    `wetserver`, `rtcwserver`, `jk2server`, `jk3server`, `sof2server`, `wfserver`, `codserver`,
    `coduoserver`, `cod2server`, `codwawserver`.
  - QuakeWorld (`qwserver`), UDP: a hash of the password and the time, which can be sent again within about
    a minute. Xonotic (`xntserver`), UDP: a hash with a challenge, which works once.
  - Satisfactory (`sfserver`), TCP: the game's own HTTPS API with a token.
- **Added 2026-12-26 (#637):** `cod4server` belongs on this list too, UDP with the password readable in each command, because CoD4x also answers `rcon` on the game's public port; the agent uses its TCP port.
- **Added 2026-12-27 (#666, the founder's decision):** FiveM (`fivemserver`), UDP with the password readable in
  each command, in Quake's packets with FXServer's own answers. Unlike the others it is off until a password
  is set, so it is OpsCrew that opens it, and the approval says so.
- **Not public** (2 games): Rust (`rustserver`, a WebSocket) and 7 Days to Die (`sdtdserver`, Telnet) take
  the password readable on a port of their own. #600's rules hold for them: the plan refuses the port among
  the public ones, and provision stops when it can tell that the firewall lets the internet reach it.
- **Only when asked.** Nothing picks RCON by itself. For a game above without `console: rcon`, OpsCrew
  neither turns the console on nor off, and says nothing about the one LinuxGSM's install turned on.
- **The password** is 32 random letters and digits that OpsCrew generates. It is stored as a GitHub secret,
  and reaches the server over the deploy's SSH connection. No login with it ever leaves the server: the
  agent talks to the game only inside the server, after it has checked that the game's own user holds the port.
- **A password somebody set stays** and RCON stays off, except one of LinuxGSM's own form (`admin` and
  eight letters, digits or underscores), which OpsCrew replaces. In Rust and 7 Days to Die, whose password
  has no other use, OpsCrew's own replaces it, as in #600's other games.
- **A refused password isn't sent again** until the game has started again or another password arrives, also
  after the agent restarts, and for #600's games and Arma Reforger too: the agent keeps a salted hash of it and the game's
  start in a file of its own (`game-agent.rcon-refused`, mode 0600), never the password. GoldSrc bans an address after
  five, Rust for five minutes.
- **Two games give one answer for a wrong password and for something outsiders can cause:** QuakeWorld for
  too many commands at once, Xonotic for a challenge that a flood of requests pushed out. There the command
  counts as unconfirmed, the agent doesn't send it again, and a later command is sent, since otherwise anyone
  on the internet could lock the console.
- **GoldSrc logs each command with its password.** Before each command, and after each start of the game, the
  agent reads the game's config, `autoexec.cfg`, `valve.rc` and the configs they run, inside
  `serverfiles`, at most 32 files of 1 MiB. RCON stays off while one of them sends that log to another
  server (`logaddress`, `logaddress_add`) or can't be read safely, and after that until the game has started
  again. **It can't see** what a plugin, the mod's own files, a map's own config, the game's `_downloads` and
  `_addon` folders, a start parameter or a command in the game's console sends away: the approval and the
  guide leave those to the owner by name.
- **7 Days to Die's console stays on** without RCON too, with a random password that OpsCrew keeps nowhere:
  LinuxGSM stops the game through it.
- **Satisfactory's token** is made by the game's owner in its console (`server.GenerateAPIToken`) and stored
  with `opscrew values set`. OpsCrew neither makes, rotates nor revokes it, and writes nothing into the
  game's files. Until it is there the agent runs without RCON. The game signs its certificate itself, so the
  agent checks who holds the port and not the certificate.
- **Still refused,** each with its reason: Quake Live, Teeworlds, TeamSpeak 3, Project CARS, the
  Unreal Tournaments and the others in the guide's list.

**What this widens (D7's disclosure).**
- **The password, for the first time, works from the internet.** Whoever holds it, from the game's config,
  the deploy user's `game-agent.env`, GitHub or the game's log, can use the console of a game on the first
  list from anywhere, not only from the server: kick and ban players, change the map and the settings, run
  the game's other config files, and stop the game.
- **Satisfactory's token** does more. It works for the whole API from anywhere: console commands, new
  settings and passwords, loading and deleting saved games, and stopping the server.
  `server.InvalidateAPITokens` ends every token.
- **Anyone on the internet can guess.** The port can't be closed without closing the game. 32 random
  characters make a guess hopeless; attempts can use up some games' limits, so that commands stay unconfirmed.
- **A leaked agent token** already gave any console command. With one of these games it can also set another
  RCON password in the running game and then reach the console directly from the internet, past the agent's
  log, until the game's next start reads OpsCrew's again.
- **A password used from another computer** would cross the internet readable, or in a form that can be sent
  again. The approval and the guide say not to.
- **Rust's password** is a start parameter, so every user of the server can read it in the process list.
- The plan, the design summary, SecOps and the guide say plainly that the console is on the public port.

No entry has been checked on a live server yet. This amendment loosens no other bound.

## Amendment (2026-12-26, #634): moderation for more games

Decided by the core's lead, within what the founder approved on 2026-12-17: the same handlers, each granted
through its own control, for more games than Arma Reforger.

- **New dialects** for Minecraft Java, Quake III and its relatives, Quake 2, QuakeWorld and CoD4x, and Rust's
  roster. Each names its transport, its LinuxGSM scripts, its handlers and the form of its ids.
- **Ids may be strings,** such as a UUID or a SteamID64, checked by the dialect's own anchored pattern.
- **Unchanged:** the console line holds only fixed words, integers and checked ids, never a name or free
  text, with the two exceptions below; the roster is read right before a kick or a ban; one attempt; an
  unknown answer is `ambiguous`.
- **One exception, for Minecraft's unban** (the founder, 2026-12-26). Its `pardon` command needs the
  player's name, so the agent may put a name on that one line, only when all of this holds:
  - the control is `bans.remove` with the Minecraft dialect; no other control or game may do it;
  - the caller picks the ban by UUID, and the agent takes the name itself from the server's own
    `banned-players.json`, where exactly one entry has that UUID and no other entry has that name;
  - the name matches `^[A-Za-z0-9_]{1,16}$` in full. Any other name is refused, never cleaned or cut to fit.

  The agent then reads the file again: it is a success only if that UUID is gone, otherwise `ambiguous`.
- **Games that act only on names** (the founder, 2026-12-26: support them, made secure). A dialect may put a
  player's name on the line of `players.kick`, `players.ban…` or `bans.remove`, only when all of this holds:
  - the game has no form of that command that takes an id; where it has one, the id is used;
  - the caller picks an entry of the list and never sends the text for the line. The agent reads the roster
    or the ban list right before, and takes the name from there. Exactly one entry has that name, compared
    as the game compares it, so also without regard to case, or as a part of a name, where the game does;
  - the raw name, before any cleaning, matches the dialect's own anchored list of allowed characters in
    full. The list has only characters that the game's own parser takes literally in that place, shown from
    its code or a client made for it at a fixed commit;
  - **quoting and escaping:** where the game's quotes or escapes are shown the same way, the agent uses them,
    so that a space, a `;` or a quote in a name reaches the game as part of the name. The game must get back
    exactly the name on its list. Without such evidence these characters stay off the list. Line breaks,
    control and direction characters are never sent, in any game;
  - a name the game could still read as something else, such as a slot's number, an id or a selector, is
    refused;
  - any other name is refused. Nothing is ever removed, replaced or cut to make it fit, because the result
    could be another player's name. The answer says that this player's name
    can't be sent safely and nothing was sent;
  - the agent reads the list again afterwards: it is a success only if that player is gone (or the ban is
    there, or gone), otherwise `ambiguous`.

  Minecraft's unban above keeps its own, stricter rule. A player can dodge these commands with an odd name;
  the list still shows them, and the game's own console stays open to whoever the plan grants it.
- **Players' addresses,** which some of these games print beside each player, never leave the server.
- **What this widens:** a leaked agent token can do in these games what it already could in Arma Reforger,
  within the controls the plan grants. Where the plan grants `console-command`, it could already.

None of the dialects has been tried on a live server.

## Amendment (2026-12-26, #666): answers from a LinuxGSM image over RCON

**Context.** With `console: linuxgsm` a command is typed into the game's tmux session, so the reply can't
carry what the game answered. The 2026-12-11 amendment took `rcon` exactly when `console` is `rcon`.

**Decision (the core's lead, 2026-12-26).** `rcon` also takes `commands: true`, only with
`console: linuxgsm` in Docker. The agent then sends `console-command` over RCON (`source` or `bercon`), and
the reply carries the answer.

- **Only by an approved plan.** The field is in the bounds manifest. An agent whose bounds lack it keeps
  using tmux; one that finds it with another console refuses to start. Plans without it keep their hashes.
- **The limits on a command are unchanged,** and so are the masking and the audit entry, which holds the
  answer's length and never its text.
- **No fallback.** When RCON fails, the command fails. It is never typed into tmux afterwards, and a
  connection that breaks after sending answers that the command may have run.
- **Rust and 7 Days to Die (added 2026-12-27):** with `commands`, `protocol` may also be `webrcon` or
  `telnet`. The Docker agent then carries the bare-metal agent's client and speaks that protocol alone. The
  password goes readable, on the private network only.
- **FiveM (the founder's decision, 2026-12-27):** `protocol` may also be `fivem`, the one console that may
  answer on a public port in Docker, because FiveM has it on the port players use. It is off until a password
  is set, so this setting opens it, and the approval says so. The password is OpsCrew's own 32 characters,
  never one the app declares, and the agent sends it only on the private network. Every other public RCON port
  in Docker stays refused.
- **RCON's rules are the 2026-12-11 amendment's:** the private network, the generated password, and SecOps's
  refusal of a public RCON port. The schema and SecOps refuse the field with any other console and on bare
  metal, and a move there leaves it out.

**What this widens.** Only what `console: rcon` already does, now for these images: a tampered agent reaches
any port of the game's container on the private network, and the game's answers leave the server in replies
to the dashboard. They can name players and their addresses; the secrets the agent knows are masked. The
approval says so. No bound of another plan changes.

It has not been tried on a live server.
