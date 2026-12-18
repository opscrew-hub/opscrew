# Game-server action agent: bounded day-to-day actions

Running a dedicated game server involves frequent day-to-day actions—restarting the process,
watching the live console, tweaking non-secret gameplay settings, taking a world backup, or running
the game's own update. Putting every single restart or MOTD edit through `plan -> policy ->
SHA-256 approval -> apply` does not fit interactive administration, while granting an unbounded
remote shell would violate OpsCrew's safety model.

OpsCrew solves this with an opt-in, **bounded standing approval** (`gameServer.agent` in
`opscrew/plan.yaml`, ADR 0043). When enabled, `opscrew provision` installs the agent's root-owned
bounds manifest through a SHA-256 hash-approved host plan and runs a small outbound-only agent
(`opscrew-game-agent`) beside your game container. When `gameServer.agent` is absent or
`enabled: false`, nothing is installed and no game-server agent runs.

## Where it runs

OpsCrew supports two game-server runtimes on persistent Linux servers (`gameServer.runtime` in
`opscrew/plan.yaml`, or `game.runtime` in [`opscrew/declared.yaml`](declared-app.md)):

1. **Bare-metal LinuxGSM (`runtime: "linuxgsm"`, first choice for LinuxGSM games):** runs the game
   directly on Linux via [LinuxGSM](https://linuxgsm.com/) under a dedicated unprivileged user
   (`gamesrv-<app>`, home `/srv/gamesrv/<app>`, mode `0750`) and a hardened systemd unit
   (`opscrew-gamesrv-<app>.service`), avoiding Docker UDP/32-bit SteamCMD friction and covering
   ~130 LinuxGSM-supported games without per-game container images.
2. **Docker Compose (`runtime: "docker"`, opt-in second choice and default when `runtime` is
   omitted):** runs the game inside a single Docker container (`deploy.strategy: "recreate"`),
   preserving backward compatibility for existing plans and custom Docker game images.

Both runtimes require a single-copy Linux server (`deploy.strategy: "recreate"`, without `scaling`
or extra `app.servers`) on:

- any supported cloud VPS provider (see the [guide index](index.md) for the current provider list);
- a [server you already own](own-server.md).

They are refused on serverless targets (`cloudflare-workers`, `github-pages`), shared hosting
accounts (`hosting`), managed cloud targets (`aws`, `azure`, `gcp`), Portainer (`portainer`),
`localhost`, and preview environments. Bare-metal LinuxGSM is additionally single-app-per-server
(refused when combined with `shares`). Setting `gameServer.agent.enabled: false` is accepted
anywhere and removes the agent and root-owned host bounds manifest cleanly.

## Bare-metal LinuxGSM runtime (`gameServer.runtime: "linuxgsm"`)

When `gameServer.runtime: "linuxgsm"` is declared (in `opscrew/declared.yaml` or `opscrew/plan.yaml`),
`opscrew provision` installs the runtime through a SHA-256 hash-approved root-owned host step
(`linuxgsm`, ADR 0043):

```yaml
# opscrew/declared.yaml
schemaVersion: 1
game:
  runtime: linuxgsm
  linuxgsm:
    serverScript: valheimserver   # strict /^[a-z][a-z0-9]{1,31}$/
    aptPackages: [libpulse0]      # optional allowlisted Debian/Ubuntu packages
    memoryMb: 4096                # optional systemd MemoryMax
    cpuQuotaPercent: 200          # optional systemd CPUQuota
  console: linuxgsm               # always "linuxgsm" (tmux) on bare metal
```

- **Pinned `linuxgsm.sh` download:** `linuxgsm.sh` is downloaded into a root-only temporary
  directory from a commit-pinned `GameServerManagers/LinuxGSM` URL and verified against its pinned
  SHA-256 digest before execution. Note: the SHA-256 pin covers the `linuxgsm.sh` bootstrap script
  itself; LinuxGSM's own runtime modules fetched when running `./<serverScript>` or `update` come
  from upstream LinuxGSM at runtime.
- **First install:** review the game's licence terms before approving the LinuxGSM host step.
  On a fresh server, OpsCrew runs `./<serverScript> auto-install` as `gamesrv-<app>` before
  starting the service. For games with a licence prompt, LinuxGSM can accept the terms on your
  behalf. Allow enough disk space and time for the game download. If the download fails, preview
  provisioning again and review the retry. OpsCrew preserves existing installations on reruns.
  On Ubuntu, the packages need its `universe` component: when your server's apt sources leave it
  off, the install stops before changing anything and asks you to run
  `sudo add-apt-repository universe`. OpsCrew never edits your apt sources itself.
- **Deployment:** systemd owns the game process and game ports. The deployment workflow checks
  the native service without building a game image or publishing the same ports in Compose.
  To change the installed game version, use LinuxGSM's update command as the game user.
  Keep supporting services on the same host. OpsCrew refuses an in-place migration from
  Docker. Back up the game and use a fresh dedicated host to switch runtimes.
- **Hardened systemd unit (`opscrew-gamesrv-<app>.service`):** runs as `gamesrv-<app>` (system user
  with `nologin` shell) using `Type=oneshot` + `RemainAfterExit=yes` with `NoNewPrivileges=true`,
  `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`, `ReadWritePaths=/srv/gamesrv/<app>`,
  `TasksMax=512`, and optional `MemoryMax=` / `CPUQuota=`. Because `PrivateTmp=true` isolates `/tmp`,
  tmux sockets live in `/srv/gamesrv/<app>/.tmux` (mode `0700`, owned by `gamesrv-<app>`, via
  `TMUX_TMPDIR`). Note: `Type=oneshot` with `RemainAfterExit=yes` does not auto-restart an
  unexpectedly crashed tmux game process (the unit stays `active`); use LinuxGSM's
  `./<serverScript> monitor` (e.g. via cron or a systemd timer) or the agent's `restart` action to
  recover a crashed server.
- **Console:** bare-metal LinuxGSM sends console commands through the game's tmux session, so
  `console` must be `linuxgsm` there. `console: rcon` (and `attach`) is refused with
  `runtime: linuxgsm`; use `runtime: docker` for a game you reach over RCON. The unit loads no
  environment file, and provision deletes the empty `/etc/opscrew/gamesrv/<app>.env` older
  versions created.
- **Fixed-argument sudoers (zero wildcards, `visudo -cf` enforced):** when `gameServer.agent.enabled: true`,
  OpsCrew installs `/etc/sudoers.d/opscrew-game-agent-<app>` (`root:root`, mode `0440`, failing
  closed if `visudo` is absent or rejects the file) permitting only
  `systemctl start|stop|restart|is-active opscrew-gamesrv-<app>.service`,
  the root-owned no-arg update wrapper `/usr/local/libexec/opscrew-linuxgsm-update-<app> ""` (stops
  the unit, runs LinuxGSM `update` as `gamesrv-<app>`, and starts the unit again so systemd
  sandboxing, `TMUX_TMPDIR`, and cgroup limits remain intact), and (with
  `console: "linuxgsm"`)
  the root-owned stdin-only tmux send helper `/usr/local/libexec/opscrew-linuxgsm-send-<app> ""`
  (explicit empty-argument marker; locates LinuxGSM's named socket under `$TMUX_TMPDIR/tmux-$(id -u)/`
  and targets `=<serverScript>`).
- **Drift:** `opscrew drift` reads the game server read-only and lists what provision would put
  back: a missing user, a game folder or tmux folder with another owner or mode, a changed
  unit, a `linuxgsm.sh` that changed, isn't a regular file or is over 1 MiB, a journal helper or
  its sudoers rule (which `opscrew logs` uses) that is missing, changed, or not root's with its
  mode, a service that doesn't start at boot or failed, the agent's files, and a bare-metal
  service still on the server of a game you moved to `runtime: docker`.
- **Switching back to Docker:** provision removes the service, its unit and the agent's files
  when the committed plan had `runtime: linuxgsm`, or when it finds them on the server of a Docker
  game server. The game's files in `/srv/gamesrv/<app>` and its user stay.
- **Removing the app from a server you own:** `opscrew destroy` stops and removes the service, its
  unit and the agent's files, and stops with a message when the service still runs afterwards. The
  game's files in `/srv/gamesrv/<app>` and the user `gamesrv-<app>` stay, and "What remains" says
  how to delete them, unless you pass `--delete-data`: then the destroy stops the user's
  processes, deletes its crontab, its files in `/tmp`, `/var/tmp` and `/dev/shm`, its game folder
  and the user too. A disk mounted in the game folder stops the destroy with a message, before the
  user goes: unmount it and run the command again. `opscrew destroy --undo-host` also stops a
  service an earlier destroy left on the server, keeping its files. `opscrew retarget` away from
  the server stops the service there and keeps the game's files.
- **Removing a Docker game server from a server you own:** `opscrew destroy` keeps the game's
  world, backups and config recovery copies and the agent's action log in the app's folder
  (`game-data/`, `game-backups/`, `game-config-recovery/` and `game-agent.audit.jsonl` in
  `/srv/apps/<app>`) and names them in its summary; `--delete-data` deletes them with the rest of
  the app's data.
- **Moving the app:** `opscrew retarget` does not copy a LinuxGSM game's world: the game starts
  with a fresh world on the new side. The move's summary says so before you confirm it, and names
  the folder to back up first (`/srv/gamesrv/<app>` on the old side). Away from a cloud server,
  `opscrew retarget --finish` deletes the server with the world on it. A game in Docker can't move
  yet: `opscrew retarget` stops before any change, because the agent's folders in
  `/srv/apps/<app>` would not be copied (see
  [What can't move yet](retarget.md#what-cant-move-yet)).
- **Security disclosure (Constitution I / ADR 0043 D7):** `root` and anything able to edit systemd
  units, `/etc/sudoers.d/`, or `/etc/opscrew/game-agent/<app>/bounds.json` (including the `deploy`
  user if in the `docker` group) can exceed these bounds.

## What the agent can do (target-enforced bounds)

Every bound is declared explicitly in `opscrew/plan.yaml` and installed by a SHA-256 hash-approved
host plan to a root-owned manifest at `/etc/opscrew/game-agent/<app>/bounds.json` (`root:root`,
mode `0644`, mounted `:ro` inside `opscrew-game-agent` with `create_host_path: false`). The CI
deploy workflow never uploads or modifies the bounds manifest, so changing any bound in the manifest
requires a fresh SHA-256 hash-approved host plan (the agent script `game-agent/game-agent.mjs`, the
scoped proxy `game-agent/Caddyfile` and, with `console: linuxgsm`, the console relay's script
`game-agent/console-relay.sh` ship with each deploy from the repository).

- **`allowedActions`** (non-empty subset):
  - `start`, `stop`, `restart`, `status`
  - `console-stream` (bounded redacted tail of container stdout/stderr logs, 1–500 lines)
  - `console-command` (single printable non-empty line up to 256 characters, audited with
    redaction), which reaches the game as `console` says (see
    [How a console command reaches the game](#how-a-console-command-reaches-the-game))
  - `config-edit` (requires non-empty `writableConfigs`)
  - `world-backup` (requires `worldDir` and `backupLimits`)
  - `game-update` (requires `worldDir`, `updateLimits` with `requireBackupFirst: true`, and
    `backupLimits`)
- **`dataDir`** (default `data`): a relative folder under the fixed prefix `./game-data/`,
  mounted at `appDataPath` in the game service (`app`) and at `/game-data` in
  `opscrew-game-agent` (`:ro` there when `config-edit` is not allowed). The app's workers on its
  own server mount it read-only at `appDataPath` too, and with `game-update` the agent's control
  folder read-only at `/opscrew-control`, so a reader of the game's files (lock files, the console
  log) can run as a worker of the app's image; workers placed on other servers get neither.
  Reserved runtime folder names (`game-agent`, `agent`, `edge`, `services`, `tls`, `opscrew`, `game-backups`,
  `game-control`, `backups`, `crontab`, `compose.yaml`) are blocked. All file reads and edits stay
  confined inside `/game-data` using `O_NOFOLLOW`, `realpath` containment checks, preserved
  POSIX file modes, and atomic temp-file renames.
- **`writableConfigs`**: relative paths inside `dataDir` with a flat `key=value` extension
  (`.properties`, `.ini`, `.cfg`, `.conf`, or `.txt`) and exact allowlisted non-secret key names
  (such as `motd`, `difficulty`, `max-players`). Structured formats (`.json`, `.yaml`, `.toml`,
  `.xml`), absolute paths, `..` traversal, Compose `$` interpolation, `.env`/`*.env`,
  keys/certificates (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `id_rsa`, `id_ed25519`,
  `authorized_keys`), `.netrc`, `.git/`, `secrets/`, `opscrew/*`, and secret-shaped key names
  (`PASSWORD`, `PASS`, `PW`, `PWD`, `SECRET`, `TOKEN`, `KEY`, `AUTH`, `CREDENTIAL`, `PRIVATE`,
  `SALT`, `WEBHOOK`, `DSN`, `COOKIE`, `SESSION`, `CERT`, or any name part ending in `PASS` or `PW`)
  are blocked by both `@opscrew/plan-schema` and `@opscrew/secops`.
  Files LinuxGSM or the system reads can't be granted, nor named as `buildMarkerPath`: anything in
  an `lgsm`, `config-lgsm`, `tmux`, `environment.d`, `systemd`, `pip`, `.pip`, `gnupg` or
  `.gnupg` folder, `secrets-*` files, and files whose name starts with `.` (in a LinuxGSM image the
  data folder is the game user's home).
  A game's config in a dot-folder, such as `.klei/DoNotStarveTogether/Cluster_1/cluster.ini`, is
  fine. An edited value is text or a number of up to 1024 characters on one line, with no control
  characters, `$`, `` ` `` or `;`, and no `\` at its end.
- **`worldDir` and `backupLimits`**: backups are stored in an isolated sibling host folder
  `./game-backups/<backupLimits.dir>` mounted at `/game-backups` inside `opscrew-game-agent` alone
  (never mounted in `app`). `world-backup` copies `/game-data/<worldDir>` into a timestamped folder
  inside `/game-backups` after checking `minFreeDiskMb`, and prunes only the oldest `world-*`
  folders above `maxCount`. [Snapshots](snapshots.md) hold this folder as `game-backups.tar`, so
  the encrypted off-server copy (`snapshots.offsite`) takes the world backups off the server too;
  a restore puts the folder back exactly, and a restore drill restores it into the drill's own
  folder, never over the live one.
- **`updateLimits`**: `game-update` requires `requireBackupFirst: true`, `minIntervalSeconds`
  (default `300`), `minFreeDiskMb` (default `1024`), and an optional `buildMarkerPath` inside
  `dataDir`. Concurrent updates are serialized with an in-flight lock. Each update stops the single
  game container so world files are quiescent, takes a `world-backup` (restarting and aborting if
  the backup fails), asks the game for its own update through the agent's control folder (see
  [The game's own update](#the-games-own-update-for-game-image-authors)), starts the container so
  its entrypoint runs the update, and records `backupId`, `updateRequestId`, `buildBefore`, and
  `buildAfter` (from `buildMarkerPath` or `<image>@<startedAt>`) in the audit log. The reply to
  `game-update` carries `buildBefore` and `buildAfter` only when a build marker path is configured
  (each one only when the marker's file could be read then).

## Images that keep their data elsewhere or start as root

Two optional fields let an image such as a [LinuxGSM](https://linuxgsm.com/) game image run
unchanged:

- **`gameServer.agent.appDataPath`** (default `/game-data`): the absolute folder inside the game's
  container at which `./game-data/<dataDir>` is mounted. The agent still sees the same folder at
  `/game-data`, so `worldDir`, `writableConfigs` and `buildMarkerPath` stay relative to it. It
  must be an absolute path without `..`, not `/` or a system path (`/etc`, `/proc`, `/sys`,
  `/dev`, `/var/run`), apart from `/opscrew-control` and, with `console: linuxgsm`, apart from
  `/tmp`, which holds the game's tmux folder. A plan is refused when one of the app's
  storage folders (`storage.sqlite`, `storage.files` or `storage.volumes`) is that same folder,
  inside it or around it: the shared game-data folder already keeps the game's data there.
- **`app.capAdd`**: Linux capabilities added back to the app's container, declared in
  [`opscrew/declared.yaml`](declared-app.md) (design copies it into `opscrew/plan.yaml`) or set in
  `plan.yaml` itself. The app still drops every capability first (`cap_drop: [ALL]`) and keeps
  `no-new-privileges`; only the companions' allowlist is accepted (`CHOWN`, `SETUID`, `SETGID`,
  `DAC_OVERRIDE`, `NET_BIND_SERVICE`, `FOWNER`, `FSETID`, `KILL`), and SecOps blocks any other. It
  works wherever the app runs as a Compose service (a server, Portainer, this computer). On
  serverless targets, hosting accounts and managed clouds `plan.yaml` refuses it, and design
  reports a declared one as not used there.

A LinuxGSM image starts as root, hands `/data` to its own user with `chown` and drops to that
user with `gosu`. In `opscrew/plan.yaml` (`gameServer` is set there, never in
`opscrew/declared.yaml`; `app.capAdd` alone may go in either):

```yaml
app:
  capAdd: [CHOWN, SETUID, SETGID, DAC_OVERRIDE, FOWNER]
gameServer:
  agent:
    enabled: true
    appDataPath: /data
    worldDir: serverfiles/world
    console: linuxgsm
    allowedActions: [start, stop, restart, status, console-stream, console-command, world-backup]
    backupLimits:
      dir: worlds
```

Its console commands go through the console relay (`console: linuxgsm`, see
[How a console command reaches the game](#how-a-console-command-reaches-the-game)).

`console: linuxgsm` also sets LinuxGSM's `UID` and `GID` variables in the app's containers to the
deploy user's UID and GID, whatever the actions. At each start the image's entrypoint hands `/data`
to them and runs the game as them, so the game's files belong to the deploy user. The agent runs as
the deploy user, so `config-edit` edits a config file as its owner: the file keeps its owner, group
and mode. The image's own default user (UID 1000) is the deploy user only when that user has UID
1000 (likely on a server OpsCrew created, rarely on your own); otherwise, without this, the agent
could not write the game's folders.

`config-edit` never changes a file's owner or group. When the agent's new copy of a file would
belong to another UID or GID than the file it replaces (the game's files belong to another user,
for example because the game has not started again since `console: linuxgsm` was set), it leaves
the file as it is, and the reply says whom the file belongs to. It also refuses anything in a
config file's place that isn't a regular file, such as a named pipe, without waiting on it. With
`attach` (an image OpsCrew can't set the user of), `config-edit` works only when the game's files
already belong to the deploy user.

The app's workers run the same image and entrypoint with their own command, but get no `capAdd`
(they keep `cap_drop: [ALL]`) and the game's folders read-only. So the entrypoint must hand a
worker's command straight to `exec "$@"`, with no `chown` or `gosu`; a reader in a worker can read
only the files the game leaves readable to its user or to others.

[Snapshots](snapshots.md) hold the shared data folder, the game's world, as `game-data.tar`
whenever the agent runs. A container copies it and puts it back as root, so the files the game
wrote as its own user keep their owners. A restore drill puts it into the drill's own folder,
never over the live one, and removes the copy as root when it ends.

## How a console command reaches the game

`gameServer.agent.console` says how `console-command` reaches the game. It matters only when
`allowedActions` has `console-command`:

- **`attach`** (when `console` is left out): the agent writes the line to the game container's
  stdin through Docker's attach call, and Compose keeps that stdin open (`stdin_open: true`). It
  suits a game that reads its console from stdin. Docker tells only whether its attach call
  succeeded, never whether the game read the line, so the reply's `ok` means just that, and the
  reply and the audit entry say `delivery: "unconfirmed"`.
- **`linuxgsm`**: for a [LinuxGSM](https://linuxgsm.com/) image, which runs the game in a tmux
  session and reads nothing from stdin. The line goes through OpsCrew's console relay, below. The
  reply's `ok` means the game's tmux session took the line, and the reply and the audit entry say
  `delivery: "console"`.
- **`rcon`**: for an image with RCON. The agent sends the line over the game's RCON, on a network
  only the game and the agent join (see [RCON](#rcon-console-rcon) below). The reply's
  `ok` means the game answered, the reply carries its answer, and the reply and the audit entry say
  `delivery: "rcon"`.

Which one an image takes:

- **An image with RCON:** `rcon`. Most native game server images have it, such as itzg's Minecraft
  server (`itzg/minecraft-server`, RCON on port 25575 with its password in `RCON_PASSWORD`), and
  the servers of Source-engine games, ARK, Palworld, Factorio, Conan Exiles, Project Zomboid and
  Squad.
- **A LinuxGSM image:** `linuxgsm`.
- **An image that reads its console from stdin,** with neither: `attach`.
- **An image with neither** (Valheim's dedicated server, for example): leave `console-command` out
  of `allowedActions`. Every other action still works.

OpsCrew never guesses it from the image. Set it in `opscrew/plan.yaml`, or declare it in
`opscrew/declared.yaml` as `game.console`, with `game.rcon` for `rcon` (see
[Declaring your app](declared-app.md#game)). A declared one wins, like every declared field: when
`plan.yaml` has `gameServer.agent`, design writes it into `gameServer.agent.console` (and `rcon`)
there. Without a declared one, `plan.yaml`'s own stays.

Unless it is `attach`, the console is part of the bounds manifest (`console`, and with `rcon` the
port and the variable as `rcon`), and the agent takes the delivery from there: switching it needs a
new hash-approved host plan. A plan with `attach`, written or left out, keeps the manifest it had.

### The console relay (`console: linuxgsm`)

- **The relay** (`opscrew-console-relay`) runs the game's own image and digest, so its tmux matches
  the game's, as the game's user (the deploy user's UID and GID, which `console: linuxgsm` gives
  the game, see [above](#images-that-keep-their-data-elsewhere-or-start-as-root)), with no network,
  a read-only root, no capabilities, no env file and the image's health check off. It runs
  OpsCrew's script `game-agent/console-relay.sh`, mounted read-only, instead of the image's
  entrypoint.
- **The game's tmux folder** (`/tmp/tmux-<the deploy user's UID>`, tmux's own default for that
  user) is a volume in memory that only `app` and the relay mount, so the image's own commands,
  its update cron job included, still find the game's session.
- **The pipe:** the relay and the agent share a second volume in memory, mounted at
  `/game-console` in the agent, which runs as the deploy user too. It holds the relay's named pipe
  `console.pipe`, which the agent may write, and its answer `reply`, which the agent may read. The
  agent and the relay share a UID, so the agent owns this folder as well. That widens nothing: the
  relay writes only `<hex id> <digits>` there, and its only other writable mount is the game's
  tmux folder, which the agent never mounts. Both volumes are mounted `noexec,nosuid,nodev`.
- **A command:** the agent refuses a line with a control character (a newline included) and writes
  `<id> <line>` to the pipe, one command at a time. The relay types the line into the session
  `$GAMESERVER` (LinuxGSM's name for it, on the socket `/tmp/tmux-<UID>/$GAMESERVER-*`) as one
  literal argument of `tmux send-keys -l`, never through a shell, presses Enter, and writes
  `<id> <exit status>` to `reply`. A trailing `;`, which tmux would read as the end of its
  command, goes as `\;`, which tmux types as `;`.
- **The answer:** exit 0 is `ok: true`. Any other is `ok: false` with the relay's exit status
  (`exit` in the audit entry; 3 means the game's tmux session is not running). A relay that is not
  running, or gives no answer within 5 seconds, is an error that says so.
- **Untrusted answers:** the agent treats the pipe folder as untrusted, because the game controls
  the tmux server the relay connects to. It reads `reply` only when it is a regular file, never
  waiting on a pipe or a device in its place, so a tampered game can only spoof or stall its own
  console replies.
- **No attach:** the agent's proxy gets no attach route, and `app` no `stdin_open`.

The relay works only while the game runs as the deploy user. An image that ignores LinuxGSM's
`UID` and `GID` variables keeps its session in another user's tmux folder, out of the relay's
reach, and the relay answers 3.

What a tampered relay could do is part of the disclosure the approval shows, and so of the bounds
manifest's SHA-256 digest: switching `console` needs a new hash-approved host plan. A tampered agent
can only type one line at a time into the game's console, but a tampered relay can run commands as
the game's own user inside the game's container, though not as root, on the host or in another
container.

### RCON (`console: rcon`)

```yaml
gameServer:
  agent:
    enabled: true
    console: rcon
    rcon:
      port: 25575
      passwordVar: RCON_PASSWORD
    allowedActions: [start, stop, restart, status, console-stream, console-command]
```

- **The password is OpsCrew's.** Design adds `passwordVar` to `app.env` as a generated secret
  (`source: generated`, `secret: true`), so `opscrew provision` generates it (32 characters) once
  and keeps it at every later run, and the game reads it from its environment like any other
  setting. After setting `rcon` in `plan.yaml` by hand, run `opscrew design` so it does. A declared
  app that lists the variable in its own `app.env` is refused. The image must take RCON's password
  from that variable (itzg's Minecraft server reads `RCON_PASSWORD`).
- **A private network.** Compose puts `app` and `opscrew-game-agent` alone on a network of their
  own, `game-rcon`, with `internal: true`, so nothing on it reaches out. The game listens on all
  its networks, so the app's other services on its internal network (the proxy, a database,
  companions) can reach RCON's port too; the generated password is what guards it there, as it
  does for any game with RCON. RCON's port is not published: SecOps blocks a plan whose `app.publicPorts` has it as a TCP port, on either side of a
  mapping. A UDP port of the same number, which Source games use for the game itself, is fine.
- **One connection per command.** The agent reads the password from the game container's inspect
  (the same read redaction makes), connects to `app:<port>`, logs in, sends the line, reads the one
  packet that answers it (Valve's Source RCON framing, at most 4 KiB of text) and closes, all
  within 5 seconds. It still listens on no port, and its scoped proxy gets no new route.
- **The answer.** `ok: true` means the game answered. The reply carries the answer, redacted (the
  password too, should the game echo it), and says `delivery: "rcon"`. A refused password, no
  answer within 5 seconds, a malformed or oversized packet, or a connection closed before the
  answer is `ok: false` with the reason. An answer the game splits into several packets comes back
  as its first.
- **It fails closed.** When the game's container has no such variable, or a password shorter than
  24 characters (one set by hand in the values file), the agent connects to nothing and the error
  says what to fix. SecOps blocks a plan whose `passwordVar` isn't a generated secret in `app.env`.
- **The audit entry** holds the redacted command, `delivery: "rcon"`, the outcome and the answer's
  length (`replyLength`), never its text.
- **No attach:** the agent's proxy gets no attach route, and `app` no `stdin_open`.
- **The bounds on a command stay:** one printable line, at most 256 characters, no control
  characters, 60 requests a minute.

What this reaches is part of the disclosure the approval shows, and so of the bounds manifest's
SHA-256 digest. A tampered agent can reach any port of the game's container on that network, not
only RCON's, since Docker can't limit a network to one port. It gets the game's full RCON console,
the reach `console-command` already gives. And through the game container's inspect it can read
the game's environment, RCON's password included, as redaction already requires; it still mounts
none of the app's env files.

## The game's own update (for game image authors)

OpsCrew never runs a game's updater itself: `game-update` asks the game's own entrypoint to run
it. A game image supports `game-update` by following this contract.

**The control folder.** With `game-update` in `allowedActions`, the deploy creates
`./game-control/<dataDir>` in the app's folder on the server and mounts it:

| Where | Path | Access |
|---|---|---|
| `opscrew-game-agent` | `/game-control` | read-write (the only folder `game-update` writes) |
| the game's `app` container | `/opscrew-control` | read-only |
| the app's workers on its own server | `/opscrew-control` | read-only |

Without `game-update`, none of these mounts exist. The agent's `/game-data` mount stays read-only unless
`config-edit` is allowed: asking for an update gives it no write access to world data.

**The request file.** `/opscrew-control/update-request` holds one line: the request id, then a
newline. An id is 1 to 128 characters of letters, digits, `.`, `_` and `-`, starting with a letter
or a digit (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`); the agent refuses any other before it stops the
game. The file is absent until the first `game-update`. The agent writes a temporary file in the
same folder (`update-request.tmp-<random>`) and renames it into place, so the entrypoint never
reads half a line; the entrypoint reads `update-request` alone and ignores any other file there.

**When it is written.** `game-update` runs in this order:

1. its checks: the bounds, the request id, the control folder (present and not a link), the
   in-flight lock, `minIntervalSeconds`, and `minFreeDiskMb` on `/game-data`;
2. the game container stops;
3. the world backup is taken. If it fails, or writing the request fails, the agent starts the game
   again (only if it was running), writes no request and refuses the update;
4. `update-request` gets the new id;
5. the game container starts again. If that start fails, the request stays, so the game updates at
   its next start; the backup is already taken, and the audit shows the update as refused.

So when the entrypoint finds a new id, the world backup is already taken: it does not need to back
up the world itself.

**What the entrypoint does at each start:**

1. Read `/opscrew-control/update-request` when it exists, without its trailing newline, and treat it
   as data: check it against `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` and ignore it otherwise. Never
   pass it through `eval` or an unquoted shell expansion.
2. Compare it with the last id it applied, which it keeps in its own data under `/game-data` (for
   example `/game-data/.opscrew-update-applied`), never in `/opscrew-control`, which is read-only.
3. When the id is new, run the game's own update (for example SteamCMD's `app_update`) once, then
   record the id as applied, whether the update succeeded or failed, so a restart never runs it
   again for the same id. A failed update shows as the same `buildBefore` and `buildAfter`; a new
   `game-update`, with a new id, tries again.
4. When there is no file, or the id was already applied, update nothing.
5. Start the game.

Run steps 1 to 4 only in the container that starts the game itself. The app's workers run the same
entrypoint with their own command and see `/opscrew-control` and `appDataPath` read-only: skip the
update there and run the worker's command.

To make `buildBefore` and `buildAfter` show the installed build, write it to the file
`updateLimits.buildMarkerPath` names, inside `dataDir`. The agent reads `buildAfter` as soon as the
container has started; an update still running then shows its new build at the next update's
`buildBefore`. Without a marker, the audit records `<image>@<startedAt>`, which changes at every
start, and the reply to `game-update` leaves `buildBefore` and `buildAfter` out.

At startup, `opscrew-game-agent` fails closed if `OPSCREW_GAME_BOUNDS_SHA256` is missing,
malformed, or does not match the SHA-256 digest of `/etc/opscrew/game-agent.bounds.json`.

## Outbound-only transport, scoped proxy, and redaction

- **Zero inbound listening ports:** `opscrew-game-agent` runs on its own isolated bridge network
  (`game-agent`, and with `console: rcon` also the private `game-rcon`, which it shares with the
  game alone) and opens one outbound `wss://` WebSocket (refusing `ws://`) authenticated by a
  per-environment bearer token in `game-agent.env` (delivered with `umask 077` over stdin). Inbound
  requests are rate-limited and message sizes are bounded.
- **No raw Docker socket:** only `opscrew-game-agent-proxy` (running with `network_mode: none`)
  connects to `/var/run/docker.sock`. Its Caddyfile allows only the single approved game container
  (`<project>-app-1`) and only the HTTP methods matching `allowedActions`. Container listing
  (`GET /containers/json`), `exec`, `create`, `delete`, images, volumes, networks, and all other
  containers return `403`.
- **No `.env` or SSH key mounts:** `opscrew-game-agent` never mounts `.env`, `app.env`,
  `agent.env`, or SSH keys. To redact secrets before emitting any console line, reply, or audit
  entry, the agent loads secret values in memory from the single game container's inspected
  `Config.Env` plus its own bearer token and masks both literal and JSON-escaped forms recursively
  alongside built-in secret patterns.
- **Redacted audit log:** every accepted or refused request is appended as a bounded, redacted
  JSONL line to `<appDir>/game-agent.audit.jsonl` using `O_APPEND | O_NOFOLLOW`.

## What stays outside the standing approval

Everything beyond the declared day-to-day actions still requires a full
`plan -> policy -> SHA-256 approval -> apply` cycle:

- creating, resizing, or destroying servers;
- opening or closing firewall ports;
- changing DNS records or reverse-proxy configuration;
- installing, updating, or removing the root-owned bounds manifest at
  `/etc/opscrew/game-agent/<app>/bounds.json` (which changes its SHA-256 digest and host plan hash;
  the agent's runtime script `game-agent/game-agent.mjs`, proxy `game-agent/Caddyfile` and console
  relay's script `game-agent/console-relay.sh` ship with each deploy);
- restoring a backup over live world data or wiping world data (requires `allowDestroy` and typed
  confirmation);
- modifying `app.env` or any secret value.

## Who on the server can exceed these bounds

The game-server action agent's bearer token is scoped to one app and one environment, so a leaked
token can trigger only the approved actions within the target's root-owned read-only bounds
manifest.

However, **anything with `root` on the server, access to the `deploy` user, access to the Docker
daemon—including a self-hosted deploy runner running repository code in the `docker` group on that
server—or anyone who can push to the deploy branch (whose CI workflow deploys as the `deploy` user
and uploads `game-agent/game-agent.mjs`, `game-agent/Caddyfile` and, with `console: linuxgsm`,
`game-agent/console-relay.sh`) can alter the agent, proxy, console relay, or game container directly
and exceed these bounds.**

With `console: rcon`, a tampered agent can also reach any port of the game's container on their
shared network, not only RCON's, use the game's full RCON console, and read the game container's
environment through its inspect (see [RCON](#rcon-console-rcon)).
