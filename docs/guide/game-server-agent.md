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
`localhost`, and preview environments. A bare-metal LinuxGSM game can share its server with other
apps: see [Several games on one server](#several-games-on-one-server). Setting
`gameServer.agent.enabled: false` is accepted anywhere and removes the agent and root-owned host
bounds manifest cleanly.

When players lag though the CPU has room, run `npx opscrew advise` while they play: it says whether
the server drops the game's packets, or slows its CPU down between the game's steps, and proposes the
setting for it ([Tuning a server](tuning.md)).

### Docker 29.4.2

[Docker 29.4.2](https://github.com/moby/moby/releases/tag/docker-v29.4.2) stops 32-bit programs in
containers from using the network. SteamCMD is one, so a game in Docker may fail to install or
update. [29.4.3](https://github.com/moby/moby/releases/tag/docker-v29.4.3) fixes it. Don't go back
to an older version: 29.4.2 closed a security hole (CVE-2026-31431), and 29.4.3 closes it too.

When the server runs exactly 29.4.2 and the app is a game in Docker (`gameServer` in
`opscrew/plan.yaml`, or `game` in `opscrew/declared.yaml`, without the runtime `linuxgsm`):

| Where the game runs | What OpsCrew does |
|---|---|
| A server of yours, Docker from Docker's repository | The host plan of `opscrew provision` upgrades Docker, once you approve it. All containers on the server may restart, other apps' too. |
| A server OpsCrew created, a second app's server, a Docker Swarm | `opscrew provision` stops before any change and names the command to run on the server. |
| Your Portainer (a game without the action agent) | `opscrew provision` stops before any change. Update Docker on its host yourself. |

A container that keeps running through the upgrade gets the fix when it starts again: run
`opscrew restart`. `opscrew verify` warns about 29.4.2, except in your Portainer. For any other app
in Docker, OpsCrew only warns, because it can't tell whether an image has a 32-bit program. Native
LinuxGSM games run SteamCMD without Docker and aren't affected.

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
  Some games' files need a Steam login (see
  [Games whose files need a Steam login](#games-whose-files-need-a-steam-login)).
  On Ubuntu, the packages need its `universe` component: when your server's apt sources leave it
  off, the install stops before changing anything and asks you to run
  `sudo add-apt-repository universe`. OpsCrew never edits your apt sources itself.
- **Deployment:** systemd owns the game process and game ports. The deployment workflow checks
  the native service without building a game image or publishing the same ports in Compose.
  To change the installed game version, use LinuxGSM's update command as the game user.
  `opscrew provision` refuses an in-place conversion from Docker; use `opscrew game migrate` to
  move a Docker game and its world to bare-metal LinuxGSM (see
  [Moving a game server between Docker and native LinuxGSM](#moving-a-game-server-between-docker-and-native-linuxgsm)).
- **Supporting services on the game host:** any backing service (such as PostgreSQL, MariaDB, or
  Valkey) placed on the bare-metal LinuxGSM host runs in Docker Compose and is published on
  `127.0.0.1:<port>` only. A private-network address is added only when a device grant or standby
  asks for one. PostgreSQL with a PgBouncer pooler publishes only its pooler on `127.0.0.1:6432`,
  leaving PostgreSQL itself internal unless a device grant or standby needs it. The native game
  running as `gamesrv-<app>` under systemd (and any mod or plugin it loads) connects to
  `127.0.0.1:<port>` with the login in `/srv/apps/<app>/app.env` (readable only by `deploy`; copy
  the values into the game's or plugin's config by hand, and update them after `opscrew rotate`).
  Services on [servers of their own](#supporting-services-on-their-own-servers) are published on
  their server's private address over the private network instead.
- **Hardened systemd unit (`opscrew-gamesrv-<app>.service`):** runs as `gamesrv-<app>` (system user
  with `nologin` shell) using `Type=oneshot` + `RemainAfterExit=yes` with `NoNewPrivileges=true`,
  `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`, `ReadWritePaths=/srv/gamesrv/<app>`,
  `TasksMax=512`, and optional `MemoryMax=` / `CPUQuota=`. Because `PrivateTmp=true` isolates `/tmp`,
  tmux sockets live in `/srv/gamesrv/<app>/.tmux` (mode `0700`, owned by `gamesrv-<app>`, via
  `TMUX_TMPDIR`). Note: `Type=oneshot` with `RemainAfterExit=yes` does not auto-restart an
  unexpectedly crashed tmux game process (the unit stays `active`); use LinuxGSM's
  `./<serverScript> monitor` (e.g. via cron or a systemd timer) or the agent's `restart` action to
  recover a crashed server.
- **A script before each start:** the server can run one script of your repository, such as one that
  installs the game's mods, before the game starts (see
  [Running a script before each start](#running-a-script-before-each-start-linuxgsmstartscript)).
- **Minecraft Bedrock behind NAT (`mcbserver`):** OpsCrew keeps `server-public-ip` in
  `serverfiles/server.properties` up to date when the server is behind NAT (see
  [Minecraft Bedrock behind NAT](#minecraft-bedrock-behind-nat-mcbserver)).
- **Console:** bare-metal LinuxGSM sends console commands through the game's tmux session
  (`console: linuxgsm`, the default) or, for the games in
  [RCON on bare metal](#rcon-on-bare-metal), over the game's RCON (`console: rcon`). `attach` is
  refused with `runtime: linuxgsm`. Arma Reforger uses RCON on bare metal for player controls (see
  [RCON protocols and game controls](#rcon-protocols-and-game-controls-rconprotocol-rcondialect-and-controls)).
  The unit loads no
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
- **Switching back to Docker:** use `opscrew game migrate` to carry your world, configs and mods
  to Docker (see
  [Moving a game server between Docker and native LinuxGSM](#moving-a-game-server-between-docker-and-native-linuxgsm)).
  If you run `opscrew provision` directly instead, it removes the native service, its unit and the
  agent's files, starts Docker with an empty world, and leaves `/srv/gamesrv/<app>` and its user
  behind (its summary warns you before you approve).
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

## Games whose files need a Steam login

Steam gives most game servers' files to anyone. For these LinuxGSM games it gives them only to a
signed-in account, and for some of them the account must own the game: `acserver` (Assetto Corsa), `ahl2server` (Action: Source),
`arma3server`, `bfeserver` (Battlefront Eternal), `bsserver` (Blade Symphony), `dayzserver`,
`jk2server` and `jk3server` (Jedi Outcast and Jedi Academy), `kfserver` (Killing Floor),
`ndserver` (Nuclear Dawn), `pc2server` (Project Cars 2), `q4server` (Quake 4), `roserver` (Red
Orchestra), `rwrserver` (Running with Rifles), `sbserver` (Starbound), `terrariaserver` and
`twserver` (Teeworlds). On bare metal, OpsCrew gives LinuxGSM a Steam login for them. `opscrew design` says when
your game is one of them.

**Make a Steam account only for this server** and keep nothing else on it. Try it before you buy the
game for it: if the account must own the game, OpsCrew says so and stops. LinuxGSM passes the user name and the password to SteamCMD on SteamCMD's command
line. While SteamCMD runs, at an install and at every update, the server's other users can see both
in the list of processes. OpsCrew can't change that.

Set the login on your computer, once for each environment. Each command asks for the value without
showing it:

```bash
opscrew values set OPSCREW_GAME_STEAM_USER
opscrew values set OPSCREW_GAME_STEAM_PASSWORD
opscrew provision
```

`opscrew provision`, `opscrew dns`, `opscrew secure --close-public-ssh` and `--open-public-ssh`, and
`opscrew game migrate` to native LinuxGSM stop before they change anything while either value is
missing. A script can give both in the file `OPSCREW_APP_ENV_FILE` names.

- **Where the login is kept:** in OpsCrew's folder on your computer, readable only by you, in the
  [recovery copy](secrets-recovery.md), and on the server in LinuxGSM's own
  `/srv/gamesrv/<app>/lgsm/config-lgsm/<serverScript>/secrets-<serverScript>.cfg`, which only the
  game's user can read. It isn't sent to GitHub. The host plan says that the login is written, never
  what it is, and the agent can't be allowed to read or edit that file.
- **What the password may hold:** up to 128 characters, on one line. SteamCMD can't take a double
  quote, a `+` or `-` at the start, or a space at either end, so OpsCrew refuses those.
- **Changing it:** set the new value and run `opscrew provision` again. It compares the login on the
  server with yours, and its plan writes the new one. The game isn't installed again. `opscrew drift`
  says when the two differ.
- **Removing it:** `opscrew values unset` removes a value from your computer only. OpsCrew
  takes the login off the server when the game goes: with `opscrew destroy`, or when
  `opscrew provision` removes the native service. When the game's files stay, it deletes the login it
  wrote and the one SteamCMD remembers (`config/config.vdf` in Steam's folders). An update of
  the game that runs then stops first. LinuxGSM's logs may still hold the user name. To be sure no
  copy of the login works any more, sign the account out of all devices at Steam. A move with
  `opscrew game migrate` to Docker copies it with LinuxGSM's other settings, and `--finish` deletes
  the old files. Whoever had root on the server may have seen it, so change the account's password at
  Steam when you stop using the server.

### Steam Guard

When Steam asks for a Steam Guard code, the install ends with a message that says so. Run this in
your own terminal:

```bash
opscrew game steam-guard
```

It shows a host plan of its own. After you approve it, it asks for the code, sends it to the server on
standard input and logs the game's user in once. OpsCrew keeps the code nowhere, and SteamCMD remembers
the login in the game's folder. Then run `opscrew provision` again, which goes on with the install.

One failed update can log in up to three times, twice by LinuxGSM and once by OpsCrew to find the
reason, so Steam may send more than one email. Use the code from the newest one, and don't update
again before `opscrew game steam-guard` has worked.

Codes by email suit a server best. With Steam's mobile authenticator, Steam may ask for a new code
at later logins too, and then an update stops until you run the command again.

### What Steam's answers mean

The install, the agent's `game-update` and `opscrew game steam-guard` say which of these it was:

| Message | What to do |
|---|---|
| LinuxGSM has no Steam login | Set both values, then run `opscrew provision`. |
| The user name or the password is wrong | Set them again, then run `opscrew provision`. |
| Steam asks for a Steam Guard code | Run `opscrew game steam-guard`, then `opscrew provision` or the update again. |
| Too many attempts | Wait an hour, then try again. OpsCrew stops at the first refusal, because LinuxGSM would try ten more times. |
| The account doesn't own the game | Buy the game for that account, or set the login of one that owns it. |

An update that Steam refused counts for `updateLimits.minIntervalSeconds` too (5 minutes by default),
which also limits the logins. The message of a `game-update` says when the next one can start.

## A first password of your own

LinuxGSM sets a password that everybody can look up for seven games, and only warns about it. On
bare metal, OpsCrew has the server make a random one (32 letters and digits) before the game starts.
It does the same when the password is empty or missing: LinuxGSM then puts the words NOT SET in its
place for most of these games, and Project Zomboid takes `NOT` as the password.

| Game | Setting | What it opens |
|---|---|---|
| Project Zomboid (`pzserver`) | `adminpassword` | The account `admin`, with every right, on the port players use |
| Wurm Unlimited (`wurmserver`) | `adminpassword` | The game's admin commands |
| Rust (`rustserver`), Factorio (`fctrserver`), Insurgency: Sandstorm (`inssserver`) | `rconpassword` | The RCON console |
| Natural Selection 2 (`ns2server`), NS2: Combat (`ns2cserver`) | `httppassword` | The web page that controls the game (its user is `admin`) |

- **Where it is:** in `/srv/gamesrv/<app>/lgsm/config-lgsm/<serverScript>/secrets-<serverScript>.cfg`,
  which only the game's user and root can read. OpsCrew never sees or shows it. `opscrew provision`
  names the file and gives the command that shows it on your server. A copy of the game's folder,
  such as a snapshot, holds that file too.
- **Your own password:** change the value in that file and restart the game. A password you set in
  any of LinuxGSM's config files stays, but not an empty one. With
  [`gameServer.agent.rcon`](#the-rcon-password), RCON's password is the one that counts.
- **A game that is installed already** gets a new password with the next `opscrew provision`, if it
  still has the public one or none. The plan says so before you approve it, and a running game restarts.
- **After that, check who has rights in the game.** Somebody may have used the public password, and a
  new one takes no rights back. In Project Zomboid, look at the game's list of admins; in Wurm, at the
  players with game master (GM) power; in Rust, at `server/rustserver/cfg/users.cfg`; in Factorio, at
  `server-adminlist.json`; in Insurgency: Sandstorm, at `Admins.txt`; in Natural Selection 2, at
  `ServerAdmin.json`. Look at the ban list too.
- **Project Zomboid sets the password of `admin` again at every start.** A change made inside the
  game is lost at the next start, so change it in the file.
- **In the process list:** LinuxGSM passes the password to the game as a start parameter. Every user
  of the server can see it there while the game runs. OpsCrew can't change that.
- **In the logs:** a game may print its start parameters on its console. `opscrew logs` and
  `opscrew preview logs` hide a password or token among them before they show a line, for every
  game: one with `gameServer` in the
  plan, one that `opscrew/declared.yaml` declares, and one whose Dockerfile or companion uses
  LinuxGSM's image or sets `GAMESERVER`, whatever the game. The game's agent hides them before a
  line leaves the server, for a game with `gameServer` in the plan. The dashboard's read-only agent
  hides them in the lines of a game with `gameServer` in the plan and of every container that sets
  `GAMESERVER`, as LinuxGSM's image does, and in every failed deploy's output.
  The rest of that line goes with it.
  A password that OpsCrew doesn't know can show in the log when it is printed on a line of its own.
  LinuxGSM's own `details` command prints it, when you run it on the server yourself.

`opscrew verify` warns while a game has the public password, an empty one or the words LinuxGSM puts in
its place, and while it still runs with one of them. For a game in Docker, you set the password
yourself, and `verify` says when that is still to do or when it can't tell.

## Minecraft Bedrock behind NAT (`mcbserver`)

Since Bedrock 1.26.50, NetherNet signalling advertises only the host's own interface address unless
`server-public-ip` is set in `serverfiles/server.properties`.

1. **Forward the game ports on your router.** On a home server or behind a NAT router, forward both
   TCP and UDP port `19132` (or your configured `server-port`) to the server.
2. **When the address is renewed.** OpsCrew updates `server-public-ip` on every start or restart of
   `opscrew-gamesrv-<app>.service` (including the agent's `start`, `restart`, `game-update`, and
   server boot) when the server's public IPv4 or IPv6 address is not on one of its own interfaces.
   If the server later has that public address on its own interface, OpsCrew removes only the value
   it wrote. If the lookup fails or returns a non-public address, the game still starts, keeping
   OpsCrew's last written value (if any) and logging which line to set. A restart outside systemd
   (such as LinuxGSM's own `monitor`) keeps the last written value until the next service restart.
3. **Setting it by hand.** Any value you set in `serverfiles/server.properties` (directly or through
   `gameServer.agent`'s `config-edit`) stays untouched. If your LinuxGSM config (`common.cfg`,
   `secrets-common.cfg`, `mcbserver.cfg`, or `secrets-mcbserver.cfg`) sets `preexecutable`, OpsCrew
   leaves it unchanged, warns during `opscrew provision`, and you set `server-public-ip` by hand.
4. **Files on the server.** For `mcbserver` only, OpsCrew installs the root-owned helper
   `/usr/local/libexec/opscrew-linuxgsm-public-ip-<app>` (no network access of its own), clears
   LinuxGSM's cache `lgsm/tmp/publicip.json` in `ExecStartPre=-`, runs via LinuxGSM's
   `preexecutable` right after LinuxGSM refreshes that cache, and notes what it wrote in
   `/srv/gamesrv/<app>/.opscrew-public-ip`.

## Running a script before each start (`linuxgsm.startScript`)

A bare-metal LinuxGSM game can run one script of your repository before each start, for example to
install the game's mods. It is off until you name the script:

```yaml
# opscrew/declared.yaml
schemaVersion: 1
game:
  runtime: linuxgsm
  linuxgsm:
    serverScript: armarserver
    startScript:
      path: scripts/install-mods.sh   # from the repository's root
      files: [config/mods.txt]        # optional: up to 16 files the script reads
```

Run `opscrew design`, commit, then run `opscrew provision` and approve the plan, which shows the script's
SHA-256. The paths are the repository's own files: no links, no `..`, only letters, digits, `.`, `_`, `-` and
`/`, up to 100 characters. The script may hold up to 256 KiB, and all the files together 512 KiB; they must be UTF-8 text.
Let the script download anything larger.

**What needs an approval.** The server runs only the script you approved, byte for byte. When a deploy brings
another script, or another list of files, it warns you and changes nothing: the last approved script stays in use
with the files deployed with it, also for a restart or a reboot, until you run `opscrew provision` from that commit and
approve the new one. `opscrew status` says so meanwhile, and the dashboard gets `startScriptWaiting` (below). On a server
without an approved script yet, the game starts without one until then. The contents of the other files need no
approval: a push that deploys puts them on the server, and the game's next start uses them. Whoever can deploy the app can change
them, so let the script treat them as data and check what it reads.

**When it runs.** Before every start of the game's service: the agent's `start` and `restart`, the
start after a `game-update`, `systemctl start` and the start at boot. It never runs while the game runs. A deploy
doesn't run it and doesn't restart the game, so restart the game to use new files. A game started outside
its service, by hand or by LinuxGSM's `monitor` in a cron job of yours, starts without the script; use the
agent's `restart` or `systemctl restart opscrew-gamesrv-<app>.service` instead.

With [RCON on bare metal](#rcon-on-bare-metal), the agent writes RCON's settings before the script runs, never
beside it, also when its `restart` stops the game, writes them and starts it. So let the script leave the file with those
settings alone: replacing it takes RCON away from the game.

### What the script gets

The script runs as the game's user `gamesrv-<app>`, in the sandbox of the game's service (it can write only the
game's folder and `/tmp`), without root, OpsCrew's keys or the app's secrets. Its first line names the program that runs it,
such as `#!/bin/bash`. It gets no arguments and an empty standard input, starts in the game's folder, and has only
these variables:

| Variable | What it holds |
|---|---|
| `OPSCREW_GAME_HOME` | The game's folder, `/srv/gamesrv/<app>`. It is the working directory and `HOME` too. |
| `OPSCREW_GAME_FILES` | The installed game, `/srv/gamesrv/<app>/serverfiles`. |
| `OPSCREW_GAME_SCRIPT` | The name of the game's LinuxGSM script, such as `armarserver`. |
| `OPSCREW_RELEASE_FILES` | A folder with the script and its files at their paths in the repository, such as `$OPSCREW_RELEASE_FILES/config/mods.txt`. The script can't write there, and the folder goes when it ends. |
| `HOME`, `USER`, `SHELL`, `PATH`, `LANG` | The game's folder, `gamesrv-<app>`, `/bin/bash`, `/usr/local/bin:/usr/bin:/bin` and `C.UTF-8`. |

For a [game whose files need a Steam login](#games-whose-files-need-a-steam-login), the script may read that login,
because it runs as the game's user: DayZ and Arma 3, for example, get their Workshop items only with an account that
owns the game. The login is in `$OPSCREW_GAME_HOME/lgsm/config-lgsm/$OPSCREW_GAME_SCRIPT/secrets-$OPSCREW_GAME_SCRIPT.cfg`,
as the shell variables `steamuser` and `steampass`, and SteamCMD keeps the sign-in of `opscrew game steam-guard`
in the same home folder. That file's place and its two names stay as they are. Never print the password.

Exit with 0 when the game may start. With any other code the game doesn't start. Leave out 124 and 137, which
stand for the time limit, and 126 and 127, which the server uses when it can't run the script at all. The script has
30 minutes, then it is stopped. Keep downloads in the game's folder and go on where the last run stopped, so that a slow
site only takes a second start. Whatever the script leaves running is ended before the game starts.

Write it so that it can run at every start: when nothing changed, it should do nothing and end quickly. What it prints
goes to the service's log. Don't print secrets.

It shares the game's memory limit (`linuxgsm.memoryMb`), when the plan has one, and may run up to 512 processes. A script that uses up the
memory is stopped, and the game doesn't start.

### When a start fails

Nothing starts the game again by itself, so a failing script doesn't ask a download site again and
again. `opscrew status` shows what happened, `opscrew logs` the script's output, with secrets masked in both. For the
dashboard, a failed `start`, `restart` or `game-update` says the same in `error`, and `startScript` in that reply
and in each `status` reply has the details:

```json
{
  "state": "failed", "script": "scripts/install-mods.sh", "exitCode": 9,
  "startedAt": "2026-12-25T10:00:00Z", "endedAt": "2026-12-25T10:01:00Z",
  "lines": ["Downloading 12 mods", "The mod site answered 404"]
}
```

| `state` | What it means | What to do |
|---|---|---|
| `running` | The script runs; the service's `status` is `activating`. | Wait for it. |
| `ok` | It finished, and the game was started. | |
| `failed` | It ended with `exitCode`. `lines` holds up to 20 of its last lines. | Fix what they name, then start the game again. |
| `failed`, `reason` is `memory` | It ran out of memory. `memoryMb` is the game's limit, when that is what it used up. | Let it use less, or raise `linuxgsm.memoryMb`, then start the game again. |
| `timeout` | It ran longer than 30 minutes and was stopped. | Fix what holds it up, then start the game again. |
| `refused`, `reason` is `changed` | The deployed script isn't the approved one. | Run `opscrew provision` and approve it. |
| `refused`, `reason` is `no-release`, `missing-file` or `release` | The script or a file isn't on the server. | Run the deploy workflow, or `opscrew provision` when the plan changed. |
| `refused`, `reason` is `game-running` | The game already ran outside its service. | Stop that game on the server, then start it again. |
| `refused`, `reason` is `server` | The server couldn't prepare the script. | Check its free disk space. |
| `stopped`, `interrupted` | It was cut short by a stop of the service or of the server. | Start the game again. |

After a reboot of the server the game starts by itself, with its script. The agent answers meanwhile: `status` shows
`activating`, `stop` ends the script, and it refuses other changes until the game has started.

A start waits for the script, so the agent answers `start`, `restart` and `game-update` up to 30 minutes later than
without one. Ask for `status` to follow it. Meanwhile it refuses other changes, except `stop` while the script runs: that
ends the script and all it started within about 20 seconds, and the game stays stopped. The waiting `start` then answers with
`state` `stopped`. A `stop` during an update's backup or download is still refused.

When a deploy brought a script that waits for your approval, the replies to `status`, `start`, `restart` and
`game-update` also have `"startScriptWaiting": { "deployedAt": "2026-12-25T09:00:00Z" }`. It says nothing about the last start:
`startScript` does, and that start used the last approved script.

### Going back to an earlier release

Deploy the earlier commit again: revert the change and push, or run that commit's deploy workflow again. The
server then has that commit's files, and the next start uses them. When the earlier commit's script isn't the one
approved last, the deploy warns and the last approved script and its files stay, until you run `opscrew provision` from
that commit too. What the script already installed stays in the game's
folder, so let it remove what its files no longer name.

To stop using the script, remove `startScript`, run `opscrew design` and approve `opscrew provision`'s plan. Until you
approve it, the server goes on running the script before each start, and `opscrew status` and `opscrew drift` say so.

## Supporting services on their own servers

A bare-metal LinuxGSM game can use a database, cache or broker that runs on another server, so a
busy database doesn't take memory from the game. The game stays on its own server under systemd,
and only its services move. Arma Reforger with PostgreSQL on the server `data`:

```yaml
gameServer:
  runtime: linuxgsm
  linuxgsm: { serverScript: armarserver }
servers:
  - name: data
    target: { provider: hetzner, mode: vps-compose, location: nbg1, serverType: cx23, backups: true }
services:
  - kind: postgres
    server: data
    # … the rest as before
```

Run `npx opscrew design`, then `npx opscrew provision`. Each server gets its own plan to approve.
[A server of its own for a service](split-placement.md) covers prices, delays, your own servers and
removing one.

- **What the deploy does:** it updates the services on their servers first, then checks from the
  game's server that each one answers at its private address, then checks the game itself. A service
  the game's server can't reach fails the deploy, and the message names it. The running game isn't
  restarted.
- **The login:** the deploy writes it to `/srv/apps/<app>/app.env` on the game's server, readable
  only by `deploy`. Copy the values you need into the game's or the plugin's config yourself:
  OpsCrew never writes a service's login into a game file. `npx opscrew rotate db` changes the
  password and writes the new one to `app.env`. The old one stops working at once and OpsCrew
  doesn't restart the game, so copy the new value into that config and restart the game yourself.
- **After a reboot** of the game's server, the game starts after the private network. It doesn't
  wait for the database's server, so a plugin that can't reconnect needs a game restart once the
  database is back. On a [Tailscale or Headscale network](private-network.md) the game has no such
  order yet.
- **Who can reach the services:** the game, and every mod or plugin it loads, can reach each
  service at its private address, and can use any login you put in their config. Install only mods
  you trust with that data. Nothing else on the internet reaches the services.
- **The commands** cover both servers. `npx opscrew logs` reads the game's journal and
  `npx opscrew logs --service db` the database's lines. `status`, `verify`, `secure` and `drift`
  name the server in what they show.

### Restoring the database

`npx opscrew snapshot` takes a copy of the database on its server, and this puts one back:

```bash
npx opscrew restore <id> --allow-other-version
```

`--allow-other-version` is needed because a bare-metal game has no app version for the snapshot to
record. The game's own world isn't in this snapshot: the agent's
[`world-backup`](#what-the-agent-can-do-target-enforced-bounds) copies it.

- **The game stops meanwhile.** If it runs, OpsCrew stops it before the restore and starts it once
  the data is back, usually after a few minutes, longer for a large database. The approval says so
  before anything changes. A game that is already stopped stays stopped, and OpsCrew prints the
  command that starts it.
- **On a server of yours** OpsCrew needs its login to be root or to have passwordless `sudo` for this.
  Otherwise it refuses while the game runs, and prints the command to stop it yourself first.
- **If the restore fails,** OpsCrew puts the earlier data back and starts the game. If that fails too,
  the game stays stopped and deploys stay held. The message names the command that puts the data back,
  and that command also starts the game again.
  - Until that data is back, another restore doesn't start the game either: not one that fails, and
    not one of another service (`--only`). Each says what still has to go back, and with which
    command.
- **A deploy started during a restore** stops with an error and changes nothing. Run it again
  afterwards.
- **Don't start the game yourself** until the restore ends. With a service on another server, the
  agent refuses to start, restart or update the game meanwhile. With every service on the game's own
  server it doesn't, so leave those buttons in the dashboard alone.
- **A reboot of the game's server** doesn't start the game until the data is back, also when you
  stopped it yourself before the restore. `npx opscrew reboot` refuses until then. The exception is
  a server where OpsCrew's login can't become root: there the game starts at boot as usual, so
  don't reboot that server until the restore has ended.

### What isn't possible yet

OpsCrew refuses these before it changes anything:

- **Moving a service of a live game to another server.** A move stops the app's containers while it
  copies the data. A bare-metal game has none, so it would go on writing to the old copy. A service
  that never ran can go on any server.
- **Restore drills** (`npx opscrew restore --drill`) when all the data is on other servers. A drill
  runs on the game's server, which keeps none of it.
- **`npx opscrew retarget`** of a game with services on other servers. Moving both together isn't
  tested yet. The message names the game's folder and the services to back up before you move by
  hand.
- **GitLab CI, Azure Pipelines and Bitbucket Pipelines.** Their pipelines deploy to the app's server
  only, so the services on other servers would never be deployed. Use GitHub Actions, Forgejo or
  Gitea Actions.

## Several games on one server

One server can run several native LinuxGSM games, for example two Valheim worlds. Each game is an
app of its own: it has its own folder on your computer, its own `opscrew/declared.yaml`, its own
Linux user and files on the server, and its own agent. You add, change and remove one without
touching the others. A game can also run beside your other OpsCrew apps.

It works on two kinds of servers:

- **a server OpsCrew created** for your first app. The other games join it as
  [a second app](shared-server.md);
- **[a server of yours](own-server.md)**. None of the games needs a domain.

### Tell OpsCrew about the game's ports

Two games can't use the same port. OpsCrew moves the new game's ports for you, but it doesn't know
which ports each game uses, so you list them in the game's `opscrew/declared.yaml`. A game that
joins a server OpsCrew created must have all three of `memoryMb`, `diskGb` and `ports`. Design names
the one that is missing. Set them for every game that shares a server, so OpsCrew counts right.

Valheim uses two ports. LinuxGSM has a setting for the first one, `port`, and the game itself always
uses the next number for the second one:

```yaml
schemaVersion: 1
app:
  healthCheck: { kind: process }
  publicPorts:
    - { port: 2456, protocol: udp }
    - { port: 2457, protocol: udp }
game:
  runtime: linuxgsm
  linuxgsm:
    serverScript: vhserver
    memoryMb: 4096
    diskGb: 8
    ports:
      - { name: game, protocol: udp, default: 2456, set: [{ lgsm: port }] }
      - { name: query, protocol: udp, default: 2457, set: derived }
```

Arma Reforger keeps its ports in its own config file, and writes the first one in two places. Its
third port is for RCON, which only OpsCrew's agent uses:

```yaml
schemaVersion: 1
app:
  healthCheck: { kind: process }
  publicPorts:
    - { port: 2001, protocol: udp }
    - { port: 17777, protocol: udp }
game:
  runtime: linuxgsm
  linuxgsm:
    serverScript: armarserver
    memoryMb: 8192
    diskGb: 30
    ports:
      - name: game
        protocol: udp
        default: 2001
        set:
          - { file: armarserver_config.json, format: json, pointer: /bindPort }
          - { file: armarserver_config.json, format: json, pointer: /publicPort }
      - name: query
        protocol: udp
        default: 17777
        set: [{ file: armarserver_config.json, format: json, pointer: /a2s/port }]
      - { name: rcon, protocol: udp, default: 19999, set: agent, public: false }
  agent:
    enabled: true
    console: linuxgsm
    query: { protocol: a2s, port: 17777 }
    rcon:
      protocol: bercon
      dialect: arma-reforger
      port: 19999
      passwordVar: RCON_PASSWORD
    allowedActions: [status, restart, world-backup]
    worldDir: profile
    backupLimits: { dir: backups, maxCount: 5, minFreeDiskMb: 1024 }
    controls:
      - { id: players.list, version: 1, handler: players.list }
      - { id: players.kick, version: 1, handler: players.kick }
```

Without RCON, leave out the `rcon` port and the agent's `rcon` and `controls`.

After the first deploy of a new Arma Reforger game with RCON, restart the game once. It starts with
LinuxGSM's own RCON port and password, and takes yours only at its next start. Until then its RCON
can be on the port of another game on the server.

For each port:

- `default` is the port the game uses on its own. Always write the game's normal ports, also for a
  second game: here, in `app.publicPorts`, and in the agent's `query` and `rcon` when you set them.
  Design moves them together.
- `set` says where the port is written:
  - `{ lgsm: port }` is a LinuxGSM setting. Its name is `port` or ends with `port`;
  - `{ file, format, pointer }` is a field in the game's config file. `file` is its path inside the
    game's `serverfiles` folder;
  - `derived` means the game works this port out from another one, so OpsCrew writes nothing;
  - `agent` is for the port of the agent's `rcon`. The agent writes it into the game's config,
    together with [RCON's password](#the-rcon-password).
- `public: false` marks a port only the server itself uses, such as RCON. OpsCrew keeps it apart
  from the other games' ports and never opens it to the internet. Leave it out of `app.publicPorts`.
  The port of [an admin page](#a-games-admin-page) is one too, and opens only to the devices you
  choose.

### How OpsCrew picks the ports

`opscrew design` looks at the server and finds the ports that are in use. It then moves **all** the
new game's ports up by the same number: 0 when they are free, else 10, 20 and so on, up to 1000.
The second Valheim world gets 2466 and 2467. Design shows the ports, and writes the number in
`opscrew/plan.yaml` as `portOffset`. Your players connect to the new port, here 2466.

Once a game is installed, its ports stay the same, because your players know them. If another
program takes one of them, design stops and says which program it is.

Keep `ports` in `opscrew/declared.yaml` once the game is installed. If its ports were moved and you
remove the list, design stops: the firewall would open the wrong ports, and players couldn't
connect. Put the list back and run design again. If an older OpsCrew already let you remove it, put
it back too: design then reads from the server which ports the game uses, and keeps them. If the
server doesn't show them, because the game is stopped for example, design stops and says what to do.

Provision then writes the ports into the game's settings. When a port of an installed game changes,
**the game restarts**. The plan says so before you approve it. If the change fails halfway, the game
starts again; if it can't start, the error says that the game is stopped, and running the command
again starts it. OpsCrew never writes a port into LinuxGSM's `secrets-<serverScript>.cfg`: when that file
sets one, provision stops and names it, and you remove that line yourself. What OpsCrew does write
there are a [Steam login](#games-whose-files-need-a-steam-login), a
[first password](#a-first-password-of-your-own) and [RCON's password](#the-rcon-password).

### Is the server large enough?

Design and provision add up what everything needs, and stop before any change when it doesn't fit:

- **memory:** every app's and game's `memoryMb`, 64 MB for each game's agent, and 384 MB for the
  system. OpsCrew's web proxy counts only when one of the apps is a website;
- **disk:** the new game's `diskGb` and 10 GB for its updates and logs must be free. This is checked
  until the game is installed.

On a server OpsCrew created, the message names the cheapest larger size that holds everything, with
its price. You change the size from the first app's folder.

### Adding a second game to a server OpsCrew created

On this example's computer, the first game is in `/home/you/games/world1` and is already running.

1. Make a folder with its own GitHub repository for the second game, and write its
   `opscrew/declared.yaml` as above.
2. In that folder, run `npx opscrew interview`. Choose **A server you already have**, then
   **A server another of your OpsCrew apps runs on**, and give the first game's folder,
   `/home/you/games/world1`.
3. Run `npx opscrew design`, and check the ports, memory and disk it shows.
4. Run `npx opscrew provision`, and merge the pull request it opens. The second game now runs, but
   the cloud provider's firewall still keeps its ports closed.
5. **Go to the first game's folder** and run `npx opscrew design`, then `npx opscrew provision`. The
   firewall belongs to the first app, so only its plan can open the ports. Design adds them to
   `target.sharedPorts` in the first app's plan.

Until step 5 is done, `npx opscrew status` in the second game's folder says which ports are still
closed. If you forget it, the first app's next provision stops and tells you to run design.

### Adding a game to a server of yours

Follow steps 1 to 4, but in step 2 choose **A server you already have**, then **A server of yours
that OpsCrew reaches over SSH**. There is no step 5: provision opens the ports in the server's own
firewall. If your provider has a firewall in front of the server, open the ports there yourself.

### A game beside a website

A game can run beside a website when the website answers on the server's own address (DNS only). It
can't when the website is behind Cloudflare's proxy or a Cloudflare Tunnel: design or provision
stops and says so. Either can come first, also on a server OpsCrew created for the game: its ports 80
and 443 are open from the start, with nothing answering there until a website runs. A website that
joins a game is served with DNS only, and design says why. See
[A website beside a bot or a game](shared-server.md#a-website-beside-a-bot-or-a-game).

If the game was set up by an older OpsCrew, the server's notes about it may not say yet that it has no
website, and yours is refused. Run `npx opscrew provision` once in the game's folder. It asks you to
approve one small change, then you go on with the website.

### Removing a game

Run `npx opscrew destroy` in the game's folder. It stops that game, removes its service, agent and
helpers, and closes its ports in the server's own firewall. The other games go on running. Its
worlds stay on the server unless you add `--delete-data`.

On a server OpsCrew created, the cloud provider's firewall still lists the removed game's ports. Go
to the first app's folder and run `npx opscrew design`, then `npx opscrew provision`, to close them
there too. Destroy reminds you.

The first app of a server OpsCrew created can't be destroyed while other apps run there, because
that deletes the server.

### Who can reach what

Each game has its own Linux user and can't read another game's files. Each game's agent can do only
what you approved for that game.

But **every game's agent runs as the same login, `deploy`**, and so do the deploys of every app on
the server. That login can become root through Docker. So a person who can change one game's deploy
workflow, or has its deploy key, can reach every other game on the server: its worlds, its passwords
and its agent's token. Put games on one server only when the same people look after all of them.

## A game's admin page

Some games have a web page for their admins. OpsCrew opens it to your own devices over the
[private network](private-network.md#an-apps-own-admin-page), and never to the internet. List the
page in `opscrew/plan.yaml`, then open it to a device:

```yaml
adminPorts:
  - { name: dashboard, port: 8080 }
```

```bash
npx opscrew vpn grant laptop dashboard
```

When you list the game's ports under [`linuxgsm.ports`](#tell-opscrew-about-the-games-ports), the
page needs an entry there too, with `protocol: tcp` and `public: false`. When OpsCrew moves the
game's ports, it moves the page with them. In `adminPorts`, write the port the page has now, so the
moved one if the game's ports were already moved.

Turn the page on and set its login first. For a game LinuxGSM runs without Docker, change the file
in `/srv/gamesrv/<app>/serverfiles` on the server, then restart the game with
`systemctl restart opscrew-gamesrv-<app>.service` or the agent's `restart`. If the game puts the old
value back, [stop it before you change the file](#restarts-and-files-the-game-rewrites).

| Game | Port | Turn the page on | The first login |
|---|---|---|---|
| 7 Days to Die (`sdtdserver`) | 8080, `WebDashboardPort` | `WebDashboardEnabled` to `true` in `sdtdserver.xml` | Join the game and enter `createwebuser` in its console |
| Killing Floor 2 (`kf2server`) | 8080, `ListenPort` | `bEnabled=true` under `[IpDrv.WebServer]` in `KFGame/Config/kf2server/KFWeb.ini` | The user `Admin`, with `AdminPassword` under `[Engine.AccessControl]` in `KFGame/Config/kf2server/LinuxServer-KFGame.ini`. It is empty at first, so set it |
| Killing Floor (`kfserver`) | 8075, `ListenPort` | It is on (`bEnabled` in `System/kfserver.ini`) | `AdminName`, which is `admin`, and `AdminPassword` under `[Engine.AccessControl]` in the same file. LinuxGSM writes a random password there when it installs the game |
| Red Orchestra (`roserver`) | 8075, `ListenPort` | `bEnabled=True` in `system/roserver.ini` | `AdminName` and `AdminPassword` under `[Engine.AccessControl]` in the same file. Set both |
| Unreal Tournament 99 (`ut99server`) | 8076, `ListenPort` | It is on (`bEnabled` in `System/ut99server.ini`) | `AdminUsername` and `AdminPassword` under `[UTServerAdmin.UTServerAdmin]` in the same file. Both are `admin` at first, so **change the password** |

For the last four, `opscrew vpn grant` reads the password's line on the server. It stops while the
password is empty or the one the game ships with, and never shows it. For 7 Days to Die and every
other game it asks you.

**What we couldn't confirm.** The table comes from the settings files LinuxGSM's project keeps for
these games, and from community pages. We haven't tried any of these pages on a running server:

- **7 Days to Die:** that the dashboard speaks plain HTTP, whether the server's console or Telnet can
  make the first user too, and what a web user made by an ordinary player sees. A community wiki says
  the game lets every player use `createwebuser`. Check who may use it in the game's
  `serveradmin.xml`.
- **Killing Floor 2:** the folder of `KFWeb.ini`, that the user is `Admin`, and that nobody can sign
  in while the password is empty.
- **Red Orchestra:** the values the game ships with. Read the file before you rely on the table.
- **Killing Floor, Red Orchestra and Unreal Tournament 99:** how the page asks for the login. It may
  be your browser's own login window.

**Multi Theft Auto is not on the list.** Its admin page shares a port with the files its players
download, so that port has to stay open to everyone.

## Moving a game server between Docker and native LinuxGSM

`opscrew game migrate` moves one game server's saves, configs, mods, game build, identity and
credentials between Docker (`docker-linuxgsm`) and native LinuxGSM on the same server. Every server
change goes through a host plan approved by its SHA-256 hash. Two copies of one world never run at
the same time. The source's data stays untouched until you run `--finish`.

This command runs in your terminal only; no MCP tool runs it.

### Before you start

1. **Switch the runtime in your plan.** Set `game.runtime` in `opscrew/declared.yaml` and run
   `opscrew design`, or edit `gameServer.runtime` in `opscrew/plan.yaml`. When designing a bare-metal
   LinuxGSM plan, `opscrew design` automatically drops the Docker catalog's enabled `agent` worker
   (and keeps dropping it on repeated `opscrew design` runs while disabled workers stay and any
   other enabled worker is refused by name), drops `deploy.healthTimeoutSeconds` (recorded in the
   migration so `--abort` restores it), and rebases the agent's paths (`worldDir`, `writableConfigs`,
   `buildMarkerPath`, `appDataPath`, and `console`) for the target runtime. Workers
   (`processes.workers`) may differ between Docker and native (a native destination cannot keep
   enabled workers, and a Docker destination may add them). Cron jobs (`processes.cron`), release
   commands (`app.releaseCommand`), and preview seeds (`environment.previews.seed`) are not
   supported on native LinuxGSM and must be removed while on Docker with `opscrew provision` before
   switching. Do not change memory, ports, query settings, backup limits or actions in the same
   move; apply those with `opscrew provision` after `--finish`. Once switched in either direction,
   `opscrew game migrate` is the only command that applies it — `provision`, `rollback`, `snapshot`,
   `restore`, `rotate`, `retarget`, `promote`, `start`/`stop`/`restart`, `maintenance`, `render`,
   and `cloudflare move` all refuse until the move is finished (`opscrew destroy` still works once
   any recorded migration is cleared). Do not merge the runtime switch to your deploy branch before
   running `opscrew game migrate`, because OpsCrew reads the old runtime's settings from that
   branch. If you already merged it, set `game.runtime` back to the deployed runtime in
   `opscrew/declared.yaml`, run `opscrew design`, merge that change first, then switch again and
   run `opscrew game migrate` before merging.
2. **Keep A2S query enabled.** Both plans must set `gameServer.agent.query` (`protocol: a2s`,
   `port`), and the query port (and any game port A2S advertises) must be in `app.publicPorts`
   with `containerPort` equal to `port`.
3. **For a Docker destination, add a one-line `FROM` `Dockerfile`.** A Docker destination must build
   from your repository's own Dockerfile (`app.build.builder: own-dockerfile`) based on LinuxGSM's
   Docker image (`gameservermanagers/gameserver`), whose `GAMESERVER` matches your native
   `serverScript` and whose `LGSM_*` paths use `/data`. Replace `armar` with your game's
   `docker-linuxgsm` tag (for example `vh` for Valheim):

   ```dockerfile
   FROM gameservermanagers/gameserver:armar
   ```

   Commit the `Dockerfile`, then run `opscrew analyze` and `opscrew design`.
4. **For a native destination, a server of its own.** The move doesn't know the ports that OpsCrew
   shifts for several games on one server (`portOffset`), so it refuses a server with another OpsCrew
   app on it. Move the game to its own server first (`opscrew retarget --to <provider>`).
5. **Preview first.** Run `opscrew game migrate --plan-only` to check layouts, disk space, ports,
   estimated downtime and any refusals without changing anything.

### Moving from Docker to native LinuxGSM

1. Run `opscrew game migrate`. OpsCrew inspects the server, checks the running game over A2S from
   your computer, and prints the preview.
2. Approve the cutover plan and the `release` rollback plan together, each by its SHA-256 hash.
3. OpsCrew checks A2S again right before stopping the game. It then stops and removes the Docker
   containers that mount the game's data (and writes the move marker so a deploy cannot start
   them), creates and verifies the backup, installs native LinuxGSM seeded from that backup,
   installs the destination agent bounds, and starts the native service.
4. OpsCrew checks the native game on the server (unit active, no restart for 60 seconds, native
   process listening on every public port) and from your computer over A2S (same map, folder, game
   and max players, with an advertised game port in `app.publicPorts`). It polls every 10 seconds
   for up to 15 minutes.
5. When the check passes, OpsCrew records the move as `cut-over` and opens a pull request with the
   native deploy files. If the game has [RCON](#the-rcon-password), it first sets the GitHub secret
   `OPSCREW_GAME_RCON_PASSWORD`, because the native deploy needs it. The game keeps the password it
   had. The preview names the secret, never its value.
   [`rcon.commands`](#answers-from-a-linuxgsm-image-rconcommands) works only in Docker, so it doesn't
   move: console commands go through the game's own console again.
6. Merge that pull request and check that the game works as expected.
7. Run `opscrew game migrate --finish` to delete the old Docker data, backups and the move backup.

### Moving from native LinuxGSM to Docker

1. Run `opscrew game migrate`. OpsCrew inspects the server, checks the running game over A2S, and
   prints the preview.
2. Approve the `prepare` host plan by its SHA-256 hash. OpsCrew writes the empty move marker (the
   native game keeps running) and opens a pull request with the Docker deploy files, then stops.
   If your repository's deploy workflow is an older one that ignores the move marker, OpsCrew
   proposes the updated workflow first.
3. Merge the pull request. Its deploy builds and pulls your Docker image and creates the game
   container without starting it.
4. Run `opscrew game migrate` again. OpsCrew checks the pulled image's `GAMESERVER` and `LGSM_*`
   paths, takes a fresh A2S baseline, and asks you to approve the cutover, `settle`, and `release`
   rollback host plans together, each by its SHA-256 hash.
5. OpsCrew stops, disables and masks the native unit (and stops its agent), creates and verifies
   the backup, extracts it into `/srv/apps/<app>/game-data/<dataDir>` as the deploy user, installs
   the destination agent bounds, runs the deploy workflow to start the Docker game, and runs the
   on-server and outside A2S checks.
6. When the check passes, OpsCrew runs `settle` to remove the move marker and records the move as
   `cut-over`.
7. Check that the game works as expected, then run `opscrew game migrate --finish` to delete the
   native install, its user, its agent and the move backup.

If your connection drops during any step (or during a rollback), run `opscrew game migrate` again.
OpsCrew reads the server's state file, marks completed steps as in place, and asks for fresh
approvals for the remaining steps (an interrupted rollback finishes first). A lock on the server
stops two runs from overlapping.

While a migration is recorded, `provision`, `destroy`, `rollback`, `snapshot`, `restore`,
`snapshot drill`, `start`, `stop`, `restart`, `retarget` and `cloudflare move` refuse until you
finish or abort it. `opscrew status` shows the current step (and any aborted attempt's copy with
its size). `opscrew drift` reports the migration and proposes no change to the game's steps.

### What moves and what is skipped (layout map)

Both runtimes keep the whole game inside the LinuxGSM home: `/srv/apps/<app>/game-data/<dataDir>`
(mounted at `/data` in Docker) and `/srv/gamesrv/<app>` on native LinuxGSM. Everything persistent
lives there. OpsCrew carries the home minus what each runtime creates itself, and renames
LinuxGSM's config folder:

| What | Docker (`game-data/<dataDir>`) | Native (`/srv/gamesrv/<app>`) | The move |
|---|---|---|---|
| Instance configs (including `secrets-*`) | `config-lgsm/` | `lgsm/config-lgsm/` | Carried, renamed |
| Everything else (`serverfiles`, `.steam`, saves under `HOME`) | Same path | Same path | Carried as-is |
| LinuxGSM's own data | `data/` | `lgsm/data/` | Skipped (LinuxGSM fetches it again) |
| LinuxGSM's own backups | `backup/` | `lgsm/backup/` | Skipped (stays with source until `--finish`) |
| Logs | `log/` | `log/` | Skipped (destination creates fresh logs) |
| Docker machine id | `.machine-id` | None | Skipped (Docker makes its own; native uses the host's) |
| Launcher (`<serverScript>`), `linuxgsm.sh`, `lgsm/modules`, `lgsm/config-default`, `lgsm/lock`, `lgsm/tmp` | In `/app` | In home | Skipped (destination installs its own) |
| OpsCrew's own (`.tmux`, `game-backups`, `.opscrew-config-recovery`) | None in `game-data` | In home | Skipped (`.tmux` is recreated; backups and recovery copies stay with source until `--finish`) |

- **Symlinks:** relative symlinks stay as they are. Absolute symlinks pointing inside the old home
  are rewritten to the matching path in the new home (through the renames). Any symlink pointing
  outside the home is refused.
- **Steam files:** `.steam` and `serverfiles/steamapps` are carried as they are; SteamCMD updates
  their paths on the next game update.
- **Minecraft Bedrock public address:** if OpsCrew wrote `server-public-ip` in `server.properties`
  for a native Bedrock server behind NAT, that line stays in the carried file after moving to
  Docker and Docker does not update it if the server's public address changes later.

### Disk space and downtime estimate

- **Disk space needed:** the source stays untouched until `--finish`, so the server holds the
  source, the uncompressed tar backup, and the destination copy at the same time.
  - When `/srv/opscrew/game-migrations/<app>/<id>/` and the destination share a filesystem, the
    move needs **twice the carried set plus a reserve**.
  - When they are on different filesystems, each filesystem needs **once the carried set plus a
    reserve**.
  - The reserve is the agent's `minFreeDiskMb`, at least **1024 MB** (1 GB).
- **Downtime estimate:** two local copies of the carried set (estimated conservatively at
  **50 MB/s per pass**) plus up to **15 minutes** for the game to start and pass the checks. Moving
  from Docker to native LinuxGSM also downloads LinuxGSM during downtime (not included in the copy
  estimate). The preview always labels this figure as an estimate.

### Automatic rollback, `--abort`, `--discard`, `--finish` and flags

- **Automatic rollback:** if any step after stopping the source fails, or the post-move check fails
  (different map, folder, game or capacity; advertised port outside `app.publicPorts`; restart
  within 60 seconds; missing port listener; or 15-minute timeout), OpsCrew runs the pre-approved
  `release` rollback plan automatically without asking again. It stops the destination, verifies
  the public ports are free, puts the source's agent bounds back, restarts the source, and verifies
  the source answers A2S as before. Nothing is deleted. The plan returns to the source runtime, the
  attempt is marked `rolled-back`, and OpsCrew tells you where the destination copy sits so you can
  inspect it or remove it with `--discard`.
- **`opscrew game migrate --abort`:** rolls back to the source before `--finish`. Before the source
  is stopped (native to Docker, waiting for its pull request), it only removes the move marker and
  names the open pull request for you to close. After the destination is seeded, it tells you first
  whether the destination's world changed since the seed (any player progress there stays in the
  destination copy and is not merged back), runs `release` to restore the source, restores
  `gameServer` in `opscrew/plan.yaml`, and opens a pull request to put the source's deploy files
  back if needed. It keeps the destination copy.
- **`opscrew game migrate --discard`:** deletes an aborted or rolled-back attempt's destination
  copy and attempt folder. Requires `allowDestroy` and typing the app's name (`--confirm <app>` in
  non-interactive mode).
- **`opscrew game migrate --finish`:** deletes the old runtime's data, its containers (for a Docker
  source), LinuxGSM's and the agent's old backups there, and the move backup, then clears the
  migration record. Refuses until the destination's pull request is merged, while the destination
  is not running, or if the backup's SHA-256 differs from the recorded one. Lists every folder to
  delete with its size, and requires `allowDestroy` and typing the app's name (`--confirm <app>` in
  non-interactive mode).
- **Other flags:**
  - `--plan-only`: show the preview and exit without changing anything.
  - `--approve <hash>` (repeatable): approve each host plan in non-interactive mode. Every plan
    needs its own hash; there is no blanket flag.
  - `--confirm <app>`: confirm destructive `--finish` or `--discard` in non-interactive mode.
  - `--app` and `--env`: pick the app and environment.
  - `--finish`, `--abort` and `--discard` exclude each other.

### Refusals and what to do

Every refusal below stops before changing anything on the server, on GitHub, or in your working
copy:

| Refusal | What to do |
|---|---|
| Unsupported target (not a cloud VPS or standalone Linux server you own) | Move the app to a supported server with `opscrew retarget` first, or keep its current setup. |
| Another move in progress (`retarget`, `cloudflareMove`, or recorded `gameServer.migration`) | Finish or abort the other move first, or continue/finish/abort the recorded migration. |
| Encryption at rest (`dataEncryption`) enabled | Turn off `dataEncryption` and run `opscrew provision` first, or keep the current runtime. |
| Source and destination use the same runtime | Set the other `game.runtime` in `opscrew/declared.yaml` and run `opscrew design` (or update `gameServer.runtime` in `opscrew/plan.yaml`). |
| Plan changes more than the runtime (memory, ports, query, backup limits, actions, etc.) | Revert the extra changes so only the runtime (and, if needed, `processes.workers`) switches, finish the migration, then apply them with `opscrew provision`. |
| Native destination keeps enabled workers, cron jobs, `app.releaseCommand`, or `environment.previews.seed` | For non-catalog workers, remove them from `processes.workers` (or set `enabled: false`) in `opscrew/declared.yaml` and `opscrew/plan.yaml` (the Docker catalog's `agent` worker is dropped automatically by `opscrew design`). For cron jobs, `app.releaseCommand`, or `environment.previews.seed`, set `game.runtime` back to `docker`, remove them, run `opscrew design` and `opscrew provision`, then switch to `linuxgsm` and run `opscrew game migrate`. |
| Docker side has agent off, `appDataPath` other than `/data`, or `console` other than `linuxgsm` | Enable `gameServer.agent` with `appDataPath: /data` and `console: linuxgsm` (and run `opscrew provision` if changing the running Docker source). |
| Docker image missing `GAMESERVER` or standard `/data` `LGSM_*` paths | Use a standard `gameservermanagers/gameserver` (`docker-linuxgsm`) image. |
| Missing `serverScript` or mismatch with Docker image's `GAMESERVER` | Set the same LinuxGSM script name on both sides. |
| The native game's files [need a Steam login](#games-whose-files-need-a-steam-login) and a value is missing | Set `OPSCREW_GAME_STEAM_USER` and `OPSCREW_GAME_STEAM_PASSWORD` with `opscrew values set`. |
| Denied game (`hytserver`) | Hytale's saved credentials depend on `/etc/machine-id`. Keep its current runtime or start a fresh server. |
| Source folder missing, symlink, unreadable, missing `config-lgsm/<serverScript>/`, or empty `serverfiles/` | Verify the game is installed, has started at least once, and is readable by its runtime owner. |
| Docker destination missing `app.build.builder: own-dockerfile` or `Dockerfile` | Add the one-line `FROM` `Dockerfile` above, commit it, and run `opscrew analyze` and `opscrew design`. |
| Native game user has a crontab | Inspect it with `sudo crontab -u gamesrv-<app> -l` and remove or disable its jobs (`sudo crontab -u gamesrv-<app> -r`) so it cannot restart the game during the move. |
| `gameServer.agent.query` missing | Add `gameServer.agent.query: { protocol: a2s, port: <port> }` to both plans (and provision the source first). |
| Query port or advertised game port not in `app.publicPorts`, or `containerPort` differs from `port` | Update `app.publicPorts` so every port uses the same `containerPort` as `port` (or omits it) and includes the query and advertised ports, then run `opscrew provision`. |
| Source game stopped or does not answer A2S from your computer | Start the game with `opscrew start`, wait until it is online, and allow UDP to the query port in the firewall. |
| Native destination on a shared server (`target.shares` or other OpsCrew apps) | Move the app to a server of its own with `opscrew retarget --to <provider>` first, then run `opscrew game migrate` there. |
| Destination folder holds an earlier attempt's copy | Remove it with `opscrew game migrate --discard`, then try again. |
| Destination folder holds other files, or is a symlink | Move or back up the files away (or replace the symlink with a normal directory) so the folder is empty or absent. |
| Not enough free disk space | Free disk space on the server (or resize its disk) to cover the copies and reserve shown. |
| Carried symlinks leaving home, hard links, devices, FIFOs, sockets, layout collisions, or filenames with control characters | Remove, rename, or replace those entries inside the source home. |
| Carried text files (up to 1 MiB, outside `.steam` and `serverfiles/steamapps`) naming the old home's absolute path | Replace the old absolute path (`/data` or `/srv/gamesrv/<app>`) with a relative path or the destination path in the listed files. |
| Destination agent path (`worldDir`, `writableConfigs`, or `buildMarkerPath`) not in the carried set after renames | Update the path in `opscrew/plan.yaml`. Native agent paths start at `serverfiles`; Docker agent paths start at `/data`. |

### Security and trust-boundary disclosure

- **Root keeps a copy with the game's credentials until `--finish`:** during a move, OpsCrew reads
  the game's files as the source's owner and writes an uncompressed tar archive to
  `/srv/opscrew/game-migrations/<app>/<id>/` (`root:root`, mode `0700`, files `0600`). Credential
  files (`secrets-*.cfg` and passwords in game configs) travel inside that archive as bytes—scanned
  on the server only for the old home path; contents are never logged, stored elsewhere, or sent off
  the server. Only matching file names leave. Those files stay in that root-only folder (and in the
  destination, owned by its user) until `--finish` or `--discard`.
- **Automatic rollback runs without asking again:** you approve the `release` rollback host plan
  together with the cutover plan before the first change. If a step after stopping the source fails
  or the post-move check fails, OpsCrew runs that pre-approved rollback automatically without a
  second prompt. It stops the destination, restores the source, and deletes nothing.
- **Owners touch game files, not root:** source files are read as their owner and destination files
  are written as their owner through pipes. Root never follows a symlink inside a game folder.
- **What leaves the server:** only folder names, sizes, counts, modes, hashes, names of files
  holding the old absolute path, and four A2S fields (map, folder, game, max players). Never file
  contents, the server's display name, or secrets.
- **Who can exceed these bounds:** as with ADR 0043 D7, `root` can read the backup during the move,
  and the `deploy` user can read Docker-side files as today.

## Where the agent's address and token go

The agent reads two values, the dashboard's address (`wss://…`) and its own token. You store them
where the app's deploys read their settings, and the next deploy brings them to the server. The
address has the same name for every environment. The token's name has the environment's outside
prod: `OPSCREW_STAGING_GAME_AGENT_TOKEN` for `staging`.

| Deploys from | `OPSCREW_GAME_AGENT_URL` | `OPSCREW_GAME_AGENT_TOKEN` |
|---|---|---|
| GitHub Actions | a repository or environment variable | a repository or environment secret |
| Forgejo, Gitea | a repository Actions variable | a repository Actions secret |
| [GitLab CI/CD](gitlab.md#a-game-servers-agent) | a project CI/CD variable | a masked project CI/CD variable |
| [Azure Pipelines](azure-devops.md#a-game-servers-agent) | in OpsCrew's variable group | a secret variable in the same group |

When the app's [deploy secrets stay on your server](server-secrets.md#every-day), `npx opscrew values set`
takes both instead. On [Bitbucket Pipelines](bitbucket.md#a-game-servers-agent) one secured variable holds both,
`OPSCREW_GAME_AGENT_CONNECTION`: the address, a space and the token.

- **Without them** the agent runs but stands by: it connects to nothing. Store them, then deploy.
- **A new token** reaches the agent with the next deploy as well.
- **`gameServer.agent.enabled: false`:** the next deploy removes the agent and `game-agent.env`. Then
  remove the values yourself.
- **A bare-metal LinuxGSM game's agent** takes them from the same places on every platform. Its deploy
  is stricter: an address or token of another form stops it, and the agent's old credentials are
  removed from the server. A missing token removes them too, and the agent waits. The deploy also
  fails when the agent's service isn't running.
- **RCON's password on bare metal** is a third value, `OPSCREW_GAME_RCON_PASSWORD` (with the
  environment's name outside prod). `opscrew provision` stores it for you beside the other deploy
  secrets.
- **On Bitbucket, some bare-metal games can't have RCON** (`console: rcon`), and the plan is
  refused: those whose [console answers on the game's public
  port](#consoles-on-the-games-public-port), Call of Duty 4 (`cod4server`) among them, and those
  where RCON's password also makes a player an admin (ARK, Palworld). Anyone allowed to start a
  pipeline there can replace the password for that run, with one that then works from the internet.
  `console: linuxgsm` works for them. Satisfactory is allowed, since only the game can make its
  token.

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
- **`writableConfigs`**: each entry is either a legacy entry (`path` and `allowedKeys`, described
  here) or a typed entry (`path`, `format` and `fields`, see [Typed config
  edits](#typed-config-edits-format-and-fields)), never both. A legacy entry names a relative path
  inside `dataDir` with a flat `key=value` extension (`.properties`, `.ini`, `.cfg`, `.conf`, or
  `.txt`) and exact allowlisted non-secret key names (such as `motd`, `difficulty`, `max-players`).
  For legacy entries, structured formats (`.json`, `.yaml`, `.toml`, `.xml`) are blocked. For every
  entry, absolute paths, `..` traversal, Compose `$` interpolation, `.env`/`*.env`,
  keys/certificates (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `id_rsa`, `id_ed25519`,
  `authorized_keys`), `.netrc`, `.git/`, `secrets/`, `opscrew/*`, and secret-shaped key names
  (`PASSWORD`, `PASS`, `PW`, `PWD`, `SECRET`, `TOKEN`, `KEY`, `AUTH`, `CREDENTIAL`, `PRIVATE`,
  `SALT`, `WEBHOOK`, `DSN`, `COOKIE`, `SESSION`, `CERT`, or any name part ending in `PASS` or `PW`,
  except ordinary words such as `BYPASS`, `COMPASS` or `TRESPASS`) are blocked by both `@opscrew/plan-schema` and `@opscrew/secops`. Files LinuxGSM or the system
  reads can't be granted, nor named as `buildMarkerPath`: anything in an `lgsm`, `config-lgsm`,
  `tmux`, `environment.d`, `systemd`, `user-tmpfiles.d`, `.config/containers`, `pip`, `.pip`, `gnupg`
  or `.gnupg` folder, `pip.conf`, `secrets-*` files, and files whose name starts with `.` (in a LinuxGSM image the data folder is the game user's
  home). A game's config in a dot-folder, such as `.klei/DoNotStarveTogether/Cluster_1/cluster.ini`,
  is fine. A legacy entry's value is text or a number of up to 1024 characters on one line, with no
  control characters, `$`, `` ` `` or `;`, and no `\` at its end; in an `.ini` file it also follows
  the rules of INI values under [Formats](#formats).
- **`worldDir` and `backupLimits`**: backups are stored in an isolated sibling host folder
  `./game-backups/<backupLimits.dir>` mounted at `/game-backups` inside `opscrew-game-agent` alone
  (never mounted in `app`). `world-backup` copies `/game-data/<worldDir>` into a timestamped folder
  inside `/game-backups` after checking `minFreeDiskMb`, and prunes only the oldest backups
  above `maxCount`. A backup is a folder with the exact name the agent gives it
  (`world-<date and time>-<random ending>`): your own folders there, such as `world-before-mods`,
  are neither counted nor removed. A request can
  [keep its backup through rotation](#keeping-a-backup-through-rotation-pinseconds). [Snapshots](snapshots.md) hold this folder as `game-backups.tar`, so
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
  `buildAfter` (from `buildMarkerPath` or `<image>@<startedAt>`) in the audit log. When the build
  file still says the same as before the update, `buildAfter` is left out of both the reply and the
  audit entry — the update may still be running, and the next update's `buildBefore` shows the new
  build. The reply to `game-update` carries `buildBefore` and `buildAfter` only when a build marker
  path is configured (each one only when the marker's file could be read then).

## Keeping a backup through rotation (`pinSeconds`)

A client that watches a game after an update needs the backup taken before it, however many backups
follow. `world-backup` and `game-update` can pin the backup they take:

```json
{ "requestId": "r1", "action": "game-update", "pinSeconds": 3600 }
```

- **`pinSeconds`**: a whole number from 60 to 86400 (a day). The reply adds `pinnedUntil`, by the
  agent's clock. In Docker the time counts from the backup; on bare metal a `game-update` counts it
  from the end of the update.
- **One pin, within `maxCount`:** a pinned backup counts toward `backupLimits.maxCount`, and pruning
  removes the next oldest one instead, so the agent keeps no more copies than you approved. The
  newest backup is never pruned. With `maxCount: 1` a pin is refused before anything runs.
- **One backup at a time:** a second backup is refused while one runs. On bare metal that also holds
  when the agent restarts during an update, whose backup goes on without it. A `world-backup` then
  answers that another backup is still running. A `game-update` answers with its general error, and
  the game starts again if it was running. Try again when the first backup has finished. After a
  crash or a restart of the server during a backup, this answer can go on for up to an hour.
- **It ends by itself,** at `pinnedUntil`, or when a newer pinned backup replaces it. A backup that
  fails leaves the earlier pin in place.
- **Releasing it early:** `world-backup` with `releasePin` set to the `backupId`, and no other
  option, takes no backup and drops the pin. The reply says `released: true`, or `released: false`
  when that backup wasn't pinned (any more). This needs `world-backup` in the plan's
  `allowedActions`. Where a plan grants `game-update` without it, an update can still set a
  pin (on bare metal, with `config-edit`), but nothing can release it: it holds until it ends or a
  newer one replaces it.
- **If the server's clock is set back,** a pin close to the longest time can then end more than a day
  ahead. The agent takes such a pin as invalid, so the backup isn't protected until the clock has
  caught up.
- **If the pin can't be saved:** a `world-backup` fails, and a `game-update` in Docker fails before
  it asks for the update. On bare metal the update has run by then, so its reply has no
  `pinnedUntil`: check for it before you rely on the backup.
- **A failed `game-update`** still names its pinned backup (`backupId`, `pinnedUntil`), so you can
  release it.
- **On bare metal, a `game-update` can pin only when the plan also grants `world-backup` or
  `config-edit`,** whose helper sets the pin. Without either, the request is refused before the game
  stops.
- **The hello:** an agent that can pin announces `backupPin: { maxSeconds: 86400 }`. An older agent
  doesn't, and ignores both `pinSeconds` and `releasePin`: it takes an ordinary backup instead, even
  for a `releasePin`. Send them only to an agent that announces `backupPin`.
- **The record** is `.pin.json` beside the backups. If it is damaged, or names a backup that isn't
  there, nothing is pinned.
- **The audit log** records each pin set (`pinnedUntil`), replaced (`replacedPin`) and released
  (`releasePin`, `released`).

## Typed config edits (`format` and `fields`)

A legacy entry changes `key=value` lines and never reads them. A typed entry lets `config-edit`
read and change single settings in eleven [formats](#formats), from Arma Reforger's JSON to Source's
`server.cfg` and Velocity's TOML. You see a setting's current value before you change it, and the
agent changes only that value's bytes. Comments, order, spacing, line endings and every other
setting stay as they are.

This widens ADR 0043's standing approval. The amendments of 2026-12-16 and 2026-12-24 record it,
and [What typed edits widen](#what-typed-edits-widen) says what that means.

### Granting files and fields

The plan grants everything. Each typed entry names one file, its `format`, and the fields owners
may see or change. Arma Reforger on bare-metal LinuxGSM, in `opscrew/plan.yaml`:

```yaml
gameServer:
  runtime: linuxgsm
  linuxgsm:
    serverScript: armarserver
  agent:
    enabled: true
    console: linuxgsm
    allowedActions: [status, restart, config-edit]
    writableConfigs:
      - path: armarserver_config.json
        format: json
        fields:
          - { pointer: /game/name, type: string, maxLength: 64 }
          - { pointer: /game/maxPlayers, type: integer, min: 1, max: 128 }
          - { pointer: /game/visible, type: boolean }
          - { pointer: /game/gameProperties/disableThirdPerson, type: boolean }
          - { pointer: /bindPort, type: integer, min: 1, max: 65535, access: read }
```

ARK's `GameUserSettings.ini`, another entry of the same list, which the game writes back while it
runs:

```yaml
      - path: ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini
        format: ini
        requireStopped: true
        fields:
          - { pointer: /ServerSettings/DifficultyOffset, type: number, min: 0, max: 1 }
          - { pointer: /ServerSettings/ServerPVE, type: boolean, text: ["True", "False"] }
          - { pointer: /ServerSettings/RCONPort, type: integer, min: 1, max: 65535, access: read }
```

- **Where the path starts.** On bare-metal LinuxGSM, paths start in the game's `serverfiles`
  folder (`/srv/gamesrv/<app>/serverfiles`). In Docker they start in `dataDir`, like a legacy
  entry. A LinuxGSM Docker image keeps its files in `serverfiles` there, so the same Arma
  Reforger file is `serverfiles/armarserver_config.json` in Docker. For a bare-metal game,
  `opscrew/declared.yaml` refuses a path that begins with `serverfiles/`, `worldDir` and
  `buildMarkerPath` included, and names the path to write instead.
- **`root: home`** is for a bare-metal game that keeps its settings outside `serverfiles`, in its
  user's home folder (see [Files in the home folder](#files-in-the-home-folder)). Without it, or
  with `root: data`, the path starts as above.
- **Where the grants come from.** On bare-metal LinuxGSM,
  [`opscrew/declared.yaml`](declared-app.md#game) can grant files in one of two fields, never both.
  `game.writableConfigs` replaces only the plan's list and allows `config-edit`; the agent's other
  settings stay as they are in the plan. `game.agent.writableConfigs` is part of a complete agent,
  which replaces all of them. Design copies the entries into the plan unchanged. For Docker, typed
  entries come only from `opscrew/plan.yaml`. A game template or the dashboard may propose fields; only the plan you
  approve grants them.
- **What the approval shows.** The approval note and a line of the design summary list every
  typed file with its format and the fields owners may change, and say which files change only
  while the game is stopped. A file with `root: home` is listed with its full path on the server.
- **`format`** must fit the path's extension (see [Formats](#formats)).
- **`type`** and its limits:
  - `string` needs `maxLength`, 1 to 256 bytes of UTF-8, and may list up to 32 `enum` values of up
    to 64 characters each;
  - `integer` needs `min` and `max`, both whole numbers within ±(2^53 − 1);
  - `number` needs `min` and `max`;
  - `boolean` may give `text`, how the file spells true and false (by default `["true", "false"]`).
    The spelling must match exactly: ARK writes `True` and `False`, so its fields say so, in quotes
    so YAML keeps them as text. A game that writes `1` and `0` takes `["1", "0"]`. JSON, TOML and Lua
    have their own true and false, so their fields take no `text`.
- **`access`** is `read-write` (the default) or `read`. A `read` field shows its value and is
  never changed.
- **`requireStopped: true`** marks a file the game writes back while it runs or when it stops (see
  [Restarts and files the game rewrites](#restarts-and-files-the-game-rewrites)).
- **Limits:** at most 8 typed files per plan and 200 fields per file, and all of `writableConfigs`
  under 40 KiB as JSON. A typed entry has the same path rules as a legacy one (above).

### Finding a game's settings (`opscrew game settings`)

You don't have to know a game's files or write the fields by hand. This works for any game, also one no
template describes:

```bash
npx opscrew game settings
npx opscrew game settings ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini
npx opscrew game settings ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini \
  --allow ServerSettings/DifficultyOffset --allow ServerSettings/ServerPVE
```

1. **Without a file** it lists the files that could hold settings: at most 500, up to eight folders deep.
   For a bare-metal game it looks in the game user's home folder too and marks those files `--root home`.
   Pass that flag with them.
2. **With a file** it lists the settings in it: the name a grant uses, the type, and whether a plan may let
   owners change it or only see it. It never shows a value. Settings that are named or shaped like a
   secret are only counted, and so are lists and blocks. **A name without a value is only counted too**,
   because any stray word in a file, such as a password, looks the same. To grant one you know, name it:
   `--allow Server/Use_FakeIP`. It is granted as text. These count as names without a value:
   - in `unturned`, `miniyaml` and `properties` files, a name alone;
   - in `ini`, `keyvalue` and `properties` files, a name with only `=` signs after it, such as the end of
     a Base64 text (`abc==`), and `name=` when nothing in the file has a value. `MOTD=` beside other
     settings is listed.

   In `.properties`, `.cfg` and `.con` files a line of words can be a setting by the format's own rules:
   the first word is its name. So the list can show the first word of a text in such a file.

   For the names without a value:
   - **`--show-empty`** lists those names too, marked `no value`. Such a word can be part of a text that
     isn't a setting, so grant only the ones the game has. Names shaped like a secret stay hidden.
   - It needs a file whose format is certain: something in it is in a block, or you pass `--format`. A
     `.properties` file has no blocks, so it always needs `--format properties`.
   - `--allow-all` takes these names only together with `--show-empty`. A plan grants at most 200
     settings of one file, so for a longer list choose with `--allow`.
3. **`--allow <setting>`** (repeat it for more) or **`--allow-all`** adds the chosen settings to your
   configuration by name, with their types. Write a setting as the list does, without the pointer's leading
   `/`: Git Bash on Windows makes a folder of the `/`. The form with it works in other shells. There is no grant for a whole file: a setting that a game's
   update adds needs a new grant.

4. **`--as-text <setting>`** (repeat it for more) grants a setting as text, whatever its value looks like
   now. The command takes the type from the value in the file, so a server that happens to be called `1234`
   would be granted as a number, and could never get a word for a name. It also makes text of a setting that
   is already granted as a number or a switch: the `min` and `max`, or the switch's `text`, go with the old type,
   and the command says so. It works in `ini`, `properties`, `keyvalue`, `cvars`, `xml`, `unturned` and
   `miniyaml` files. In the other formats a value has a type of its own, so there it is refused for a number
   or a switch: a text in its place can change what the game reads.
5. **`--require-stopped`** marks the file as one [the game writes
   back](#restarts-and-files-the-game-rewrites): the agent then changes it only while the game is
   stopped. Give it with `--allow` or `--allow-all`, or alone for a file that is already granted. Running the
   command again without it leaves it as it is; `--no-require-stopped` takes it away.

```bash
npx opscrew game settings ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini \
  --allow ServerSettings/ServerPVE --as-text SessionSettings/SessionName --require-stopped
```

Nothing changes on the server until the next plan, which lists each setting for you to approve:

- **Bare-metal LinuxGSM:** the grant goes into `opscrew/declared.yaml`. Run `opscrew design`, then
  `opscrew provision`.
- **Docker:** it goes into `opscrew/plan.yaml`. Run `opscrew provision`. The game needs the agent
  (`gameServer.agent`) first, because its `dataDir` says where the files are.

**Names that aren't safe in a command.** A file or a setting can have a name that a shell would run, such
as `$(id)`, or read as something else, such as `{a,b}` or `list[1]`. The command never prints one in a
command to copy, nor a name so long that Windows can't run the line. Write such a setting into
`writableConfigs` by hand.

**What it does on the server.** It reads the file once, as the game's own user, in a small container that
has no network, can't write, and is removed at once. Nothing of the app or the game changes. The first time,
the server downloads the container's image, and the command says so. A file over 1 MiB, a link, or a file
that belongs to another user is refused, as the agent would refuse it.

**The limits it writes** are wide, because nobody described the game: text up to 256 bytes, and any
number the format keeps exactly. Narrow `maxLength`, `min` and `max` in the entry when you know better.

When a file fits several formats that read it differently, the command names them, and you choose with
`--format`. `unturned` and `miniyaml`, the formats of one game each, are found only where no other format
reads the file and at least one setting in it is in a block, so a plain list of words is never taken for
one. An OpenRA file whose blocks are nested by spaces may show as `yaml`: pass
`--format miniyaml` for it. `--json` prints the list for programs. In an AI assistant, the MCP tool
`opscrew_game_settings` gives the same list and never grants anything; names without a value are only
counted there.

### Files in the home folder

Some games write their settings in their user's home folder instead of the game's own: Euro Truck
Simulator 2 in `.local/share`, Project Zomboid in `Zomboid`, Don't Starve Together in `.klei`. On
bare-metal LinuxGSM that is `/srv/gamesrv/<app>`, and a typed entry with `root: home` grants one
exact file there:

```yaml
writableConfigs:
  - root: home
    path: .local/share/Euro Truck Simulator 2/server_config.sii
    format: sii
    fields:
      - { pointer: /server_config/max_players, type: integer, min: 1, max: 8 }
```

- **The path** is relative to `/srv/gamesrv/<app>`. Its folders' names may hold single spaces; the
  file's own name may not.
- **Refused:** `serverfiles` (leave `root` out for the game's data), `lgsm`, `config-lgsm`, `log`,
  `backups`, `game-backups` and every name at the top that starts with `opscrew` or `.opscrew`; any
  folder that starts with `.`, except inside `.config`, `.local/share` and `.klei`; the system's own
  settings, such as `.config/systemd`, `.config/environment.d`, `.config/tmux` and
  `.config/autostart`; and everything a path in the game's data refuses.
- **The same checks apply** as in the game's data: links, owner, size, atomic writes and the
  recovery copy.
- **Requests name the root.** Send `"root": "home"` beside `file` in every read, patch and rollback.
  Without it the agent looks for the path in the game's data and answers `not-granted`. A read
  reply and the action log carry `"root": "home"` for such a file, and no `root` for others.
- **Not for** `allowedKeys` entries, nor in Docker, where every path starts in `dataDir`.

### Formats

| `format` | Extensions | Written like | Games, for example |
|---|---|---|---|
| `json` | `.json`, `.eco`, `.config` | JSON | Arma Reforger, Eco, Starbound |
| `ini` | `.ini`, `.cfg`, `.conf` | `[Section]` headers and `Key=Value` lines | ARK, Palworld |
| `properties` | `.properties` | Java properties | Minecraft |
| `keyvalue` | `.properties`, `.ini`, `.cfg`, `.conf`, `.txt` | `key=value` lines, with `#`, `;` or `//` comments | Squad |
| `cvars` | `.cfg`, `.con` | `name value` or `set name "value"` lines | Source and GoldSrc games, Quake, Rust, FiveM, Battlefield |
| `xml` | `.xml`, `.conf` | XML | 7 Days to Die, Barotrauma, Multi Theft Auto |
| `yaml` | `.yml`, `.yaml`, `.txt` | YAML with nested keys | Spigot, Paper, Waterfall |
| `armacfg` | `.cfg` | `name = value;` lines and `class Name { … };` blocks | Arma 3, DayZ |
| `sii` | `.sii`, `.cfg` | `name: value` lines, in a `class : id { … }` block or in none | Euro Truck Simulator 2, American Truck Simulator, Project CARS |
| `toml` | `.toml` | TOML | Velocity |
| `lua` | `.lua`, `.cfg` | `Name = { key = value, … }` tables | Just Cause 2, Necesse |
| `unturned` | `.txt` | `Name Value` lines, and blocks in `{ }` with each brace on a line of its own | Unturned |
| `miniyaml` | `.yaml` | `Name: Value` lines, nested by tabs or by four spaces | OpenRA |

The agent reads a file as data. It never runs it, follows a line that names another file, or fills in
a variable.

**What it leaves alone.** In every format the agent edits single values that end on their own line. A
list, a table written on one line or a text over several lines stays as it is, and reading one gives
`invalid`. The whole file is refused with `unsupported-content` when it holds something the agent
can't place exactly:

- **JSON:** comments and trailing commas (JSONC, JSON5), or more than 200 objects and lists inside each
  other.
- **YAML:** anchors, aliases, tags, merge keys (`<<`), directives, a second document, a tab in the
  indentation, or children at uneven indentation. Two values that YAML refuses but SCP: Secret
  Laboratory writes only read as `invalid`: `::`, and a text that starts with `%`, each alone on its
  key's line.
- **XML:** a DOCTYPE, an entity the file defines itself, a processing instruction other than the
  first line, an encoding other than UTF-8, or tags that don't match.
- **`armacfg`:** a preprocessor line (`#include`, `#define`), or a setting or class with no `;`.
- **INI:** a section header right after a line that ends in `\`, inside a `{ }` that is still open, or
  after a `//` in one; a section name of more than 1,024 characters.
- **Lua:** anything but tables of plain values, such as a function, a calculation or a condition. A
  call on one line with plain values in it, such as `Vector3( 1, 2, 3 )`, only reads as `invalid`.
- **TOML:** a line that isn't TOML.
- **`unturned`:** what the game reads another way than it looks: a `{` or `[` on the name's own line, a blank
  or comment line between a name and its bracket, anything else on a bracket's line but a comment, and a
  line that ends in `\`, which joins the next one. A `//` starts a comment only at the start of a line or
  after a value in double quotes; in `Name some // text` it is part of the value.
- **`miniyaml`:** a line two levels deeper than the one before it, or indented by spaces that aren't fours, and
  a line that a blank or comment line cuts off from its block. OpenRA ends a block at a blank line that isn't
  indented. A `#` starts a comment anywhere, unless it is written `\#`.

**Unturned's file** is `Servers/<server id>/Config.txt` from Unturned 3.25.8.0. Before that
version, and on a server that still has its old `Config.json`, it is `Config_<Difficulty>Difficulty.txt` in the
same folder, such as `Config_NormalDifficulty.txt`. Grant the one that is there: once there is a `Config.txt`, the game reads
that one and no longer the other. The game rewrites the file at each start and keeps your values, and a
name without a value uses the game's own default.

INI values follow the same rules as the other formats. A key reads as `invalid` on or right after a
line that ends in `\`, in a `{ }` over several lines, anywhere after a `//` in an open `{`, on a line
with `=` or `[` after a `|`, and from a `|` before a `[` to the next section header (a `|` in a
comment line doesn't count). A key that also stands behind a `|` reads as `ambiguous`. A new value in an `.ini` file, typed or through `allowedKeys`, can't end in `\`, hold `{`
or `}`, or have `=` or `[` after a `|`.

Files a shell reads, such as LinuxGSM's own configs, can't be granted in any format.

**A `cvars` file can be overridden.** Two things win over what the file says, and the agent can't see
either:

- **A file run later.** `exec other.cfg` in the file makes the game run another file at that point.
  A setting in it, or in any file the game runs afterwards, replaces the one you granted. When the
  file has such a line, the read says `runsOtherFiles: true`. If a change seems to do nothing, look
  in the files it runs, or move the `exec` line above the setting by hand.
- **A start parameter.** A setting LinuxGSM or the image passes on the game's command line
  (`+sv_maxrate 0`, `-maxplayers 24`) usually wins over the file. Change it where the start
  parameters are set: LinuxGSM's config for that server on bare metal, the image's own
  variables or start command in Docker.

### Pointers

Every field is a JSON Pointer (RFC 6901) to one value: a string, a number or a boolean, never an
array, an object or a whole file.

- **JSON:** the member names from the top, 1 to 8 of them: `/game/maxPlayers`, or
  `/1/ExpRatio` in a file whose objects are named with numbers. A pointer never leads into an array:
  `/game/mods/0/name` reads as `invalid` and can't be changed, so Arma Reforger's `admins` and `mods`
  stay as they are.
- **YAML, TOML, Lua, `armacfg`, `unturned` and `miniyaml`:** the names from the top, 1 to 8 of them:
  `/world-settings/default/mob-spawn-range`, `/advanced/compression-threshold`,
  `/Server/MaxPlayers`, `/Missions/First/difficulty`, `/Browser/Desc_Hint`. In `unturned`, names match
  whatever their letter case. In `miniyaml` a name can't hold `:` or `#`.
- **`sii`:** `/<class>/<name>` (`/server_config/max_players`), or `/<name>` in a file without blocks,
  where the file may have the name in quotes.
- **XML:** the elements from the root, then the attribute as `@name`, or nothing more for the
  element's text. `[@attribute=value]` picks one element among several with the same name:
  `/ServerSettings/property[@name=ServerMaxPlayerCount]/@value`.
- **`cvars`:** exactly `/<setting>`, matched whatever its letter case. A name the game runs as a
  command (`exec`, `alias`, `map`, `say`, `kick` and others), with or without Rust's `global.` in
  front, can't be granted. OpsCrew's list of commands isn't complete: games and their plugins add
  their own, so check that each name you grant is a setting.
- **INI:** `/<section>/<key>`, or `/<key>` for a key before the first section. Section names match
  whatever their letter case, and a section that appears twice counts as one. A key may not start
  with `+`, `-`, `.` or `!`: those are Unreal's list lines, which stay in the file untouched.
- **One setting inside a packed INI value:** Palworld keeps all its settings in one line,
  `OptionSettings=(ServerName="…",AdminPassword="…",…)`. A third name picks one of them:
  `/~1Script~1Pal.PalGameWorldSettings/OptionSettings/ServerName`. The others, the passwords
  included, keep their bytes and are never returned. A setting that isn't in the value yet is
  `missing` and can't be added.
- **Properties and `key=value`:** exactly `/<key>`. A properties key may not start with `!`.
- **Escapes:** write `~1` for a `/` inside a name and `~0` for a `~`. ARK's section
  `[/Script/ShooterGame.ShooterGameMode]` is `/~1Script~1ShooterGame.ShooterGameMode`.
- **Every pointer** is at most 256 characters of printable ASCII, with no `"` or `\` and no empty
  name (`//`). In INI, properties and `key=value` files a key can't hold `=`, `:`, a space, `[`, `]`, `;` or `#`, and a
  section can't hold `]`.
- **No overlaps:** each pointer appears once per file, and none may be the start of another
  (`/game` and `/game/name`).

### Name checks

The plan's schema and OpsCrew's policy checks (SecOps) also check each field's name:

- **Secret-shaped names are refused everywhere,** even with `access: read`. Any part of the
  pointer counts, a section or parent included. The words are the same as for legacy keys
  (`PASSWORD`, `TOKEN`, `KEY`, `SECRET`, `SESSION`, and the others listed under `writableConfigs`
  above). In XML every element, attribute and `[@attribute=value]` value on the way counts. Three
  names of ARK's hold the word Session and are fine, spelled exactly like this: `SessionSettings`,
  `SessionName` (the server's name) and `GameSession` (whose `MaxPlayers` is the player limit).
  An INI section may also end in `GameSession` or `SaveSession` after the game's own name, such as
  `/Script/Mordhau.MordhauGameSession`, `TIGameSession` or `/Script/FactoryGame.FGSaveSession`; the keys in it are checked as everywhere.
  `SessionId`, `SessionKey` and every other such name stay refused.
- **Read-write fields may not name a port, an address, code, a location, loaded content, an admin, a
  moderator or a database.**
  Only the field's own key counts, never its section or parent. Its name is split at punctuation,
  capital letters and digits, and a field is kept to `access: read` when a part is one of:

  | Group | Name parts |
  |---|---|
  | Network endpoints | `PORT`, `IP`, `ADDRESS`, `BIND`, `HOST`, `URL`, `URI`, `ENDPOINT`, `RCON`, `QUERY` |
  | Code | `EXEC`, `CMD`, `COMMAND`, `SCRIPT`, `EXE`, `EXECUTABLE`, `DLL`, `LIBRARY`, `ARG`, `ARGS`, `ARGV`, and `OPTIONS` right after `LAUNCH`, `JAVA`, `JVM` or `STARTUP` |
  | Locations | `PATH`, `DIR`, `DIRECTORY`, `FOLDER`, `FILE`, `FILENAME`, `FS` (as in `fs_game`) |
  | Content loaded | `MOD`, `PLUGIN`, `ADDON`, `MODULE`, `WORKSHOP` |
  | Connections | `PROXY`, `DATABASE`, `CONNECTION` right before `STRING` |

  Each part counts in the plural too, such as `startupCommands`. A part ending in `port`, `host`,
  `address`, `url`, `path`, `dir`, `command`, `cmd`, `file`, `filename`, `exe`, `dll`, `args` or `script`
  counts as well, so `serverport` and `servercfgfile` are caught. For a name of digits only, the name
  above it counts: `/ports/1`, `/plugins/0`, `/adminIds/1`. Who is an admin or a moderator isn't a setting
  either: `admin` counts as a name's last word (`serverAdmins`), before a word for a list (`admin_ids`,
  `adminlist`) and for every name in such a list (`/admins/bob`), but not in `only_admins_can_pause`. `moderator` counts in the
  same way. Common words such as `Support`, `Teleport`, `Ghost`, `Profile` or `Transcript` don't count, and `hostname` stays editable. In `armacfg` the event handlers,
  which hold code, are kept to `access: read` too: `regularCheck`, `doubleIdDetected` and every name
  like `onUserConnected`. Arma Reforger's `/bindPort` and ARK's `/ServerSettings/RCONPort`
  can be granted only as `read`.
- **What SecOps says.** SecOps blocks a plan that breaks these rules, in four checks:
  `game-server-typed-config-entries` (the entry's shape, format and size),
  `game-server-typed-config-fields-valid` (pointers, types and limits),
  `game-server-typed-config-fields-non-secret` and `game-server-typed-config-fields-read-only`.
  Each names the entries or fields at fault and says what to drop, fix or make `access: read`.

**The name checks back up your review of the plan. They are not the security boundary.** A field
that names a location without saying so, such as Minecraft's `level-name`, passes them. The
boundary is the plan's explicit list of files and fields, with their types and limits, which you
approve by its hash. Ports and addresses stay plan-bound: the firewall opens only the plan's ports.

### The protocol

Typed requests are `config-edit` requests with an `op`: `read`, `patch` or `rollback`. They name
their file in `file`, never `path`. An agent from before typed edits reads only `path`, so it finds
no grant and refuses them, and it refuses to load a bounds manifest with typed entries
(`schemaVersion: 2`) at all.

**Read:**

```json
{ "requestId": "r-1", "action": "config-edit", "op": "read", "file": "armarserver_config.json" }
```

The reply lists every granted field of that file, in the plan's order, and nothing else from it
(shortened here):

```json
{
  "ok": true, "requestId": "r-1", "op": "read", "file": "armarserver_config.json",
  "format": "json", "adapter": "json@1", "revision": "r1.<64 hex digits>",
  "requireStopped": false, "running": true,
  "fields": [
    { "pointer": "/game/name", "type": "string", "access": "read-write", "state": "set", "value": "My server" },
    { "pointer": "/game/maxPlayers", "type": "integer", "access": "read-write", "state": "set", "value": 64 },
    { "pointer": "/bindPort", "type": "integer", "access": "read", "state": "set", "value": 2001 }
  ]
}
```

`"runsOtherFiles": true` is there only for a `cvars` file with an `exec` line (see
[Formats](#formats)), and `"root": "home"` only for a file in the [home
folder](#files-in-the-home-folder), whose requests name it too.

A file with more than 50 granted fields doesn't fit one reply, so its reads name the fields they want in
`pointers`, 1 to 50 different ones:

```json
{ "requestId": "r-1", "action": "config-edit", "op": "read", "file": "armarserver_config.json",
  "pointers": ["/game/maxPlayers", "/bindPort"] }
```

The reply has those fields in the order asked. The revision covers the whole file, so it is the same in
every part of an unchanged file. Without `pointers`, such a file answers `too-many-fields`. A smaller file
takes the list too.

A field's `state` is one of:

- `set`: the value is there and fits its type and limits. Only this state carries a `value`.
- `missing`: the file doesn't have it, or in `unturned` and `miniyaml` has the name without a value. A patch
  may add it (below).
- `invalid`: the value isn't of the field's type, or is outside its limits (too long, out of
  range, not in `enum`, or an integer past 2^53). A patch may overwrite it. In an INI file it is also
  a key on a line the agent leaves as it is ([above](#formats)), or a `|` before a `[` higher up.
- `ambiguous`: the field appears twice, so the agent can't tell which one the game reads. In JSON,
  that is a key repeated in any object along the pointer; in YAML, TOML, Lua, `armacfg`, `sii`, `unturned`
  and `miniyaml`, a name repeated in its block; in XML, two elements the pointer matches. In INI, it is the key twice
  in its section, again with other letter case, or present only with other letter case
  (`maxplayers` for a granted `MaxPlayers`). In `cvars`, it is also a setting on a line that holds
  several commands (`a 1; b 2`). Other fields of the file still work.
- `sensitive` and `redacted`: see [Hidden values](#hidden-values-sensitive-and-redacted).

The **revision** is a keyed hash of the file's bytes. The key is made at each agent start and kept
in memory only, so a revision changes whenever the file changes or the agent restarts.

**Patch:**

```json
{
  "requestId": "r-2", "action": "config-edit", "op": "patch", "file": "armarserver_config.json",
  "revision": "r1.<the revision you read>",
  "set": { "/game/maxPlayers": 48, "/game/gameProperties/disableThirdPerson": true }
}
```

```json
{
  "ok": true, "requestId": "r-2", "op": "patch", "revision": "r1.<the new revision>",
  "changed": ["/game/maxPlayers", "/game/gameProperties/disableThirdPerson"], "restartRequired": true
}
```

- `set` holds 1 to 50 granted read-write fields, each with a value of its type within its limits.
  A string may hold no control character or line break.
- The whole patch is refused when one field is refused. Nothing is half-written.
- A missing field is added when its parent is there: a member of its JSON object or Lua table, a line
  in its YAML mapping, INI section, TOML table or `armacfg`, `sii`, `unturned` or `miniyaml` block, or a line
  at the end of a flat file. A name without a value gets it on its own line. A missing INI section is added too, at the end of the file, but not when a header there names it
  another way (`[ Server ]`, `[Server] ; note`), which the game may read as the same section. A missing
  top-level `miniyaml` block is added the same way, for a setting directly in it: `/Server/Name` adds `Server:`
  with `Name` under it. Any
  other missing parent is refused, and so is a missing XML attribute or element: add it by hand once.
- A patch creates a file that isn't there (see [Files that aren't there yet](#files-that-arent-there-yet)).
- A patch that changes nothing writes nothing, and returns the same revision with `changed: []`.
- **What the agent keeps and refuses.** It keeps how a value is written: quotes stay, and a text a
  YAML, XML or Lua file would read as something else is quoted or escaped. It refuses a character its
  format can't hold there, so a value can never end early or start another setting. In `cvars` that
  is `"`, `;`, `//`, `\`, `%` and `$`, and a leading `#`; in `armacfg` and `sii`, `\`, `//` and `/*`, and in `sii` also `"`;
  in a packed INI value, `\`. A `miniyaml` value can't be empty. In `armacfg`, `sii`, Lua and TOML a number stays a number and a text
  a text.
- **INI, properties and `key=value`:** an INI value in double quotes stays in
  quotes. A properties value is escaped as Java reads it, with non-ASCII text as `\uXXXX`. An INI
  value may not hold `"`, `;` or `#`, or start or end with a space. A `key=value` value is at most
  1024 characters, may not start or end with a space, and may not hold `$`, `` ` `` or `;`, or end
  with `\`.

#### Files that aren't there yet

Some games never write the settings file they read, or start with an empty one. A read of a granted file that
isn't there gives every field as `missing`, with `"fileMissing": true` and a revision that stands for no
file. A patch against that revision creates the file:

- It holds only the settings of that patch, and the sections or blocks they are in.
- Its folder must exist, belong to the user the agent writes as, and be reached without a link. The agent
  creates no folder: without one, the read answers `missing-folder`. Start the game once so it makes the
  folder.
- It belongs to that same user, with the folder's permissions but no right to run it.
- A file that appears meanwhile is never replaced: the patch answers `stale-revision`.
- A rollback of that patch removes the file, only while it is still exactly what the agent wrote.

`json`, `xml`, `lua` and `sii` files need a structure around their settings, so a missing one answers
`missing-file`. In a file that is there, the agent adds a missing section only in the `ini`
format, and a missing top-level block only in `miniyaml`.

**Rollback** puts back the file as it was before the agent's last patch of it (see
[Recovery and rollback](#recovery-and-rollback)):

```json
{
  "requestId": "r-3", "action": "config-edit", "op": "rollback", "file": "armarserver_config.json",
  "revision": "r1.<the current revision>"
}
```

Its reply has the same shape as a patch's. `changed` lists the granted fields whose values the
rollback changed.

**Errors** are `{ "ok": false, "requestId", "op", "code", "error" }`, with `line` when a content
error concerns a line. The `error` is plain English and names the next step. It never holds any of
the file's content.

**Strict shapes.** A typed request carries only `requestId`, `action`, `op`, `file`, `root`, and the
`pointers`, `revision` and `set` its `op` takes. A request with `op` and also `path` or `updates`, or with
`file` or `set` but no `op`, is a `bad-request`. A legacy request (`path` and `updates`) works only
on legacy entries, and a typed request only on typed entries.

**The hello.** An agent serving typed grants announces them when it connects:
`config: { protocol: 1, formats: { json: 1, ini: 2, properties: 1, keyvalue: 1, cvars: 1, … }, readPointers: 50, newFiles: ["ini", …] }`,
with every format above. `readPointers` is the most fields a read may name; an agent that leaves it out
takes no `pointers`. `newFiles` has the formats whose missing file a patch creates; an agent that leaves it
out creates none. From version 2, `ini` adds missing sections. The numbers are each format reader's version, which every reply names too
(`"adapter": "json@1"`). A caller sends typed requests only to an agent that announces them, and
only for files whose format is in the list.

**The audit.** Every typed request, answered or refused, adds one entry to the agent's audit log:
the op, the file, the pointers, the reader's version, the outcome and its code, and whether a
restart is needed. It never holds a value.

### Refusal codes

| Code | What it means | What to do |
|---|---|---|
| `unsupported-format` | The agent has no reader for this format. | Apply the newest plan with an OpsCrew version that supports it. |
| `unsupported-content` | The file holds something its format's reader doesn't accept (a comment in JSON, an anchor in YAML, an INI line that is neither a section, a comment nor `key=value`, a granted key on a continued properties line; see [Formats](#formats)), or a field to add has no parent object or block. The reply gives the line. | Fix the file by hand at that line, then read it again. |
| `ambiguous` | A granted field appears more than once, in INI with other letter case, or in `cvars` on a line with several commands. | Remove the extra one by hand, then read the file again. |
| `not-granted` | The plan doesn't grant this file or field. | Use a granted one, or grant it in `writableConfigs` and apply the plan. |
| `read-only` | The plan grants this field `access: read`. | Change it by hand, or grant it read-write in a new plan. |
| `sensitive` | The stored value, or the new one, holds a secret-shaped setting or a known secret. | Change it by hand, or with a new plan. |
| `invalid-value` | A new value has the wrong type, is outside its limits, or holds a control character, a line break or a character its format can't write. | Send a value within the field's limits. |
| `stale-revision` | The file changed since you read it, or the agent restarted. | Read it again, then repeat the change. |
| `bad-request` | The request's shape is wrong (see Strict shapes above). | Fix the request, then send it again. |
| `missing-file` | The file doesn't exist, and its format can't start from nothing. | Start the game once so it writes its config, then try again. |
| `missing-folder` | The file doesn't exist, and its folder isn't there or belongs to another user. | Start the game once so it makes the folder, or make the folder belong to the user the agent writes as, then try again. |
| `path-escape` | The path leaves the folder it starts in, passes through a link, or names a file LinuxGSM or the system reads, or with `root: home` one that is no game's settings. | Make every folder on the way a real folder, or remove the entry from the plan. |
| `not-regular-file` | The file is a link, a folder or a pipe, or has another hard link. | Make it a plain file, then try again. |
| `owner-mismatch` | The agent may not open or write the file as its owner; the reply names the owner. | Make the file belong to the user the agent writes as, then try again. |
| `too-large` | The file is over 1 MiB, or has more than about 8,000 settings, 16,000 lines or 16,000 escapes such as `\n`. | Make it smaller by hand, then try again. |
| `too-many-fields` | The plan grants more than 50 fields of this file, and the read named none. | Name up to 50 of them in `pointers`, then read again. |
| `game-running` | The file is `requireStopped` and the game runs. | Stop the game, then try again. |
| `busy` | Another change is in progress. In Docker: a patch, a rollback or a `game-update`. On bare metal: any changing action (`start`, `stop`, `restart`, a console command, a legacy `config-edit`, `world-backup`, `game-update` or another patch or rollback), or four requests already running, which refuses a read too. | Try again when it ends. |
| `changed-during-write` | The game changed the file while the agent wrote it. Nothing was written. | Read it again, then repeat the change. |
| `changed-after-write` | The game changed the file right after the agent's write. The file is left as the game wrote it, and rollback is refused. | Read it again to see what it holds. |
| `write-failed` | The agent couldn't write the file (the disk may be full). It is as it was. | Free some space, then try again. |
| `no-recovery` | There's no change of the agent's to undo: no recovery copy, or the file changed since the agent wrote it. | Read the file, then set the values you want with a patch. |

A file that isn't UTF-8, holds a NUL or a lone carriage return, or has a line the reader can't
place is `unsupported-content`. A `write-failed` reply that says the agent wrote the file but
couldn't finish syncing it or keeping its recovery copy means the file did change: read it again
before another change.

One more case leaves the game's file under another name: the game wrote it while a rollback removed the file
a patch had created, and the agent couldn't put it back (a full disk, say). The `write-failed` reply gives
that name, which ends in `.tmp-` and 16 characters. Rename it by hand before the next change.

A reply with `ok: false` and no `code` means the agent couldn't answer at all. Read the file again
before another change, and see [Recovery and rollback](#recovery-and-rollback).

### Hidden values (`sensitive` and `redacted`)

The agent never sends a secret off the server, even from a granted field.

- **`sensitive`:** a string that holds a secret-shaped `name=` or `name:` assignment (Palworld's
  whole `OptionSettings` value with its `AdminPassword="…"`, say), an XML value whose element is named
  as a secret by another attribute, or a secret the agent knows: its own token and, in Docker, the values
  of the game container's environment. The read shows the state with no value. A patch to that
  field is refused, and so is a new value that would read as `sensitive`.
- **`redacted`:** a string OpsCrew's redactor would change, because it looks like a key or a
  token. The read shows the state with no value. A patch may still overwrite it.

The check for `sensitive` looks only at the text, so it has rare false positives: a message of the
day such as `Ask an admin for the password: see our forum` reads as `sensitive`, because of
`password:`. In Docker, any value of 8 characters or more in the game container's environment
counts as a known secret, so a field holding the same text reads as `sensitive` too. **A field
that reads as `sensitive` can only be changed by hand on the server, or with a new plan.** The
agent never shows or changes it.

### Recovery and rollback

- **One copy per file.** Before each patch, the agent keeps the file's previous bytes as its single
  recovery copy, with a small record: the old and new SHA-256, the time, the request id and the
  changed pointers, never a value. Each patch replaces the copy, so a rollback undoes the last
  patch only.
- **Writes are atomic.** The agent writes a temp file in the same folder, syncs it, checks that the
  file didn't change meanwhile, renames the temp file into place, syncs the folder and reads the
  file back. It keeps the file's mode and refuses to change its owner. A refusal or a failure
  before the rename leaves the file and the old recovery copy as they were, and removes the temp
  file.
- **Rollback** restores the copy only while the file is still exactly what the agent wrote. It
  then deletes the copy, so it works once: a second rollback is `no-recovery`. It never restores
  over a file the game or someone else changed since, and it never runs by itself.
- **Where the copies are:**
  - **Docker:** `./game-config-recovery/<dataDir>` in the app's folder on the server, mounted at
    `/game-config-recovery` in `opscrew-game-agent` alone, never in the game or its workers. The
    deploy and the restore drill create it with mode `0700`, as the deploy user, only when the plan
    has typed grants. Its files are `0600`.
  - **Bare-metal LinuxGSM:** `/srv/gamesrv/<app>/.opscrew-config-recovery`, beside `serverfiles`,
    so no grant can name it. The data helper creates it at the first patch, as `gamesrv-<app>`,
    with mode `0700` and files `0600`.
  - Each file's copy is `<hash>.copy` with its record `<hash>.record`, where `<hash>` is the
    SHA-256 of the file's path, and for a file with `root: home` of `home`, a NUL character and the
    path, so two files with the same path never share a copy.
- **When the grants or the agent go,** the folder stays where it is. Its copies are bytes of the
  same files, with the same owner, on the same disk, so they add no exposure. It goes when
  the folder holding it goes:
  - on a cloud server, with the server when it is deleted;
  - in Docker on a server you own, with the game's world and backups: `opscrew destroy` keeps it,
    and `opscrew destroy --delete-data` deletes it;
  - on bare-metal LinuxGSM, with the game's folder (`/srv/gamesrv/<app>`) under
    `opscrew destroy --delete-data`.
- **To delete it by hand,** once the typed grants or the agent are gone (while they remain, it
  holds your one-step undo):
  - Docker, as the deploy user in the app's folder: `rm -rf game-config-recovery/<dataDir>`;
  - bare-metal LinuxGSM: `sudo rm -rf /srv/gamesrv/<app>/.opscrew-config-recovery`.
- **When the bare-metal helper is stopped mid-write.** On bare metal the agent stops the data
  helper after 10 seconds. If that happens after the file's rename but before the recovery
  copy's and record's, the file may already hold the new values while the old copy and record stay.
  Rollback then answers `no-recovery`, because the file is not what that record says the agent
  wrote. The agent replies that the edit failed (`ok: false` with no `code`). **Read the file again
  before another change.** In Docker, an unexpected error gets the same kind of reply and the same
  advice.

### Restarts and files the game rewrites

- **An edit never restarts the game.** A change takes effect at the game's next start, unless the
  game reads it while it runs. A patch or rollback reply says `restartRequired: true` when the game
  is running and something changed. Then use `restart`, if the plan grants it.
- **`requireStopped: true`** is for a file the game writes back while it runs or when it stops,
  which would undo your change. ARK's `GameUserSettings.ini` is the known case. While the game
  runs, a patch or rollback of that file is refused with `game-running`; a read still works. Stop
  the game, patch, then start it. `opscrew game settings <file> --require-stopped` sets it for you.
- **How the agent knows the game runs.** In Docker, from the game container's state. On bare
  metal, from `systemctl is-active` on the game's unit, run without sudo: an active unit with no
  tasks left counts as stopped. A state the agent can't tell counts as running, so a
  `requireStopped` file is left alone.

### What typed edits widen

ADR 0043's amendments of 2026-12-16 and 2026-12-24 state it:

- **A leaked token** can now read the granted fields' values, read-only fields included, not only
  set allowlisted keys. It can also undo the agent's last write to a file. Values it sets are typed
  and bounded.
- **It can also bring a granted file, a missing section of an INI file, or a missing top-level block of a
  `miniyaml` file into being.** It can't choose the path, the section, the block or the setting: the plan
  names them.
- **In Docker,** the agent gets one more writable folder. It holds copies of config files, which
  may contain the game's secrets, and the game can't reach it. A tampered agent's reach is
  otherwise unchanged: it could already write the data folder.
- **Natively,** the data helper parses the files as the game user, so a parser fault reaches only
  what the game user can already change. The helper checks every request against the root-owned
  bounds.

On bare metal, the game runs as the same user as the recovery folder's owner, so the game could
change a copy. That is no new reach: it can already change the file itself. Root, the deploy user
with Docker access, and a deploy runner in the `docker` group can still exceed every bound (see
[Who on the server can exceed these bounds](#who-on-the-server-can-exceed-these-bounds)).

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
  capAdd: [CHOWN, SETUID, SETGID, DAC_OVERRIDE, FOWNER, KILL]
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

The image doesn't start without `SETUID`, `SETGID` and `DAC_OVERRIDE`. With `KILL` its entrypoint can
end an update that hangs at its own time limit; without it, only Docker's stop does, after longer.

The image's container stays up when its game never starts. To have a deploy fail then, and give an
install the time it needs, set `app.healthCheck: { kind: linuxgsm }` (see
[A game on LinuxGSM's image](apps-without-web.md#a-game-on-linuxgsms-image)).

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
  `delivery: "console"`. The reply can't carry the game's answer, unless the game has RCON and you
  set [`rcon.commands`](#answers-from-a-linuxgsm-image-rconcommands).
- **`rcon`**: for an image with RCON. The agent sends the line over the game's RCON, on a network
  only the game and the agent join (see [RCON](#rcon-console-rcon) below). The reply's
  `ok` means the game answered, the reply carries its answer, and the reply and the audit entry say
  `delivery: "rcon"`.

Which one an image takes:

- **An image with RCON:** `rcon`. Most native game server images have it, such as itzg's Minecraft
  server (`itzg/minecraft-server`, RCON on port 25575 with its password in `RCON_PASSWORD`), and
  the servers of Source-engine games, ARK, Palworld, Factorio, Conan Exiles, Project Zomboid and
  Squad. Palworld and Conan Exiles also need [`rcon.zeroId`](#palworld-conan-exiles-and-humanitz-rconzeroid).
- **A LinuxGSM image:** `linuxgsm`, with [`rcon.commands`](#answers-from-a-linuxgsm-image-rconcommands)
  when the game has RCON and you want its answers. (For a game LinuxGSM runs without Docker, see
  [RCON on bare metal](#rcon-on-bare-metal).)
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

This part is about Docker; [RCON on bare metal](#rcon-on-bare-metal) is below. It describes Source RCON
over TCP, the protocol when `rcon.protocol` is left out. For UDP games and for
controls such as kicking a player, see
[RCON protocols and game controls](#rcon-protocols-and-game-controls-rconprotocol-rcondialect-and-controls).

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

### Palworld, Conan Exiles and HumanitZ (`rcon.zeroId`)

A Source RCON answer normally has the number of the command it belongs to. These three games send 0 or
the login's number instead, so in Docker every command runs but its reply says that no answer came. For
them, set `zeroId: true`:

```yaml
rcon:
  port: 25575
  passwordVar: ADMIN_PASSWORD
  protocol: source
  zeroId: true
```

- **Only for these games.** Others, such as ARK, send messages nobody asked for with the number 0, and
  with `zeroId` one of them could pass for an answer. It is off unless you set it.
- **Where it works:** in Docker, with `protocol: source` or none, beside `console: rcon` or
  [`rcon.commands`](#answers-from-a-linuxgsm-image-rconcommands). With a `dialect` or on bare metal the
  plan is refused: there OpsCrew knows how the game answers. These games' player lists and kicks work
  only on [bare metal](#rcon-on-bare-metal).
- **What changes:** the agent opens a new connection for each command, waits up to 10 seconds for the
  answer and takes everything the game sends until a pause of 0.4 seconds, up to 16 KiB. A late answer
  to one command never counts as the next one's. The reply says `truncated: true` when the answer was
  longer, or was cut off before that pause.
- **Tried so far:** a real Palworld server in Docker answers this way. For Conan Exiles and HumanitZ it
  rests on programs made for them.

### Answers from a LinuxGSM image (`rcon.commands`)

With `console: linuxgsm` a command is typed into the game's console, and the reply only says that it
was typed. If the game in the image has RCON, `rcon.commands: true` sends each command over RCON
instead, and the reply carries the game's answer:

```yaml
gameServer:
  agent:
    enabled: true
    appDataPath: /data
    console: linuxgsm
    rcon:
      port: 27015
      passwordVar: RCON_PASSWORD
      commands: true
    allowedActions: [start, stop, restart, status, console-stream, console-command]
```

- **Which images it helps:** LinuxGSM images in Docker whose game speaks one of these protocols. For any
  other one, leave `commands` out. OpsCrew hasn't tried it on a live server yet.

  | `protocol` | Games |
  |---|---|
  | `source`, or left out | Source RCON over TCP: Source engine games, Minecraft, ARK and others. Palworld, Conan Exiles and HumanitZ also need [`zeroId: true`](#palworld-conan-exiles-and-humanitz-rconzeroid) |
  | `bercon` | BattlEye's RCON over UDP: Arma 3, DayZ |
  | `webrcon` | Rust, a WebSocket over TCP |
  | `telnet` | 7 Days to Die, its Telnet console over TCP |
  | `fivem` | FiveM, over UDP on the game's own port |

- **FiveM's console is on the port players use, so it's open to the internet.** It's off until
  `rcon_password` is set in `server.cfg`, so turning this on is what opens it: anyone can try passwords
  there, and only OpsCrew's 32 random characters protect it. The approval and the design summary say so. Set
  `rcon.port` to the game's own port, such as 30120. Your app's `app.env` can't list the variable. FiveM is
  the only game whose RCON may be on a public port in Docker. After several wrong passwords it gives no
  answer at all for a while, so a command that stays `unknown` can also mean a wrong password.
- **Rust and 7 Days to Die** take the password readable, so it stays on the private network. 7 Days to
  Die's Telnet listens beyond `127.0.0.1` only when it has a password: write the variable's value into
  `TelnetPassword`. For Rust, keep `rcon.web 1`. Rust says nothing about a wrong password and closes the
  connection. If it does so after the command was sent, the receipt is `unknown` and the agent sends
  nothing more until the game has started again.
- **The game must already use the password.** OpsCrew generates it and puts it in the variable
  `passwordVar` names, but a LinuxGSM image doesn't read that variable, and OpsCrew doesn't write the
  game's RCON settings in Docker. Have your app's own start script write the variable's value into the
  game's config as its RCON password before the game starts, and turn RCON on there, on the port in
  `rcon.port`. The game must listen on all its addresses, not only `127.0.0.1`.
- **A game whose RCON password is also its admin password,** such as ARK or Palworld: whoever knows it
  is an admin in the game. A declared app may list the variable in its own `app.env` here, with
  `secret: true`. OpsCrew still generates the value (32 characters), so you can't choose it, and
  the agent refuses one shorter than 24. To change it, run `opscrew rotate app:<variable>`. Palworld's developer has
  deprecated its RCON, so a later version of the game may drop it.
- **What stays the same:** everything else about `console: linuxgsm`, with its relay and the game's
  user. A command has the same limits (one printable line, at most 256 characters, 60 requests a
  minute), and the reply and the action log are masked the same way. The log keeps the answer's length,
  never its text.
- **What RCON adds** is described [above](#rcon-console-rcon): the private network, the generated
  password and the refusal of a plan that makes RCON's port public.
- **The whole answer comes back.** With Source RCON the agent joins the packets of an answer the game
  splits, until none arrives for 0.4 seconds. The reply holds at most 16 KiB; a longer answer is cut
  after it's masked, and the reply says `truncated: true`. If the game sends more than 64 KiB, the reply
  says only that the answer was too long and that the command may have run. A BattlEye answer over 16 KiB
  is left out, with the receipt `acknowledged`.
- **When RCON fails, the command fails.** If the agent can't reach RCON, the command isn't sent, and
  the reply says why. OpsCrew never types it into the console instead. If the connection breaks after
  the command was sent, the reply's `receipt` is `unknown` and says that it may have run: check the game
  before you send it again. [Receipts](#receipts-did-the-command-reach-the-game) explains the others.
- **No `dialect` is needed.** Add one only for [controls](#adding-controls-to-the-plan); a plan may have
  both, with a dialect that runs in Docker. A control drops players' addresses, but a console command's
  answer is the game's own text and can show them.
- **It's refused** with `console: rcon`, which already returns answers, with `attach`, and on bare
  metal. When the game moves to bare metal, `opscrew design` leaves `commands` out of the plan and says
  so. If `opscrew/declared.yaml` has it, remove it there first.

Turning it on or off changes the bounds manifest, so it needs a new host plan that you approve, then a
deploy.

### RCON on bare metal

A game that LinuxGSM runs without Docker can take console commands over its own RCON instead of the
tmux session. The reply then carries the game's answer, and `ok` means that the game answered or confirmed the
command.

> **No game here has been checked on a live server yet.** The settings come from LinuxGSM's own
> configs, the games' documentation and clients made for each game. Try `console-command` with a
> harmless command first.

```yaml
gameServer:
  runtime: linuxgsm
  linuxgsm: { serverScript: cssserver }
  agent:
    enabled: true
    console: rcon
    rcon:
      port: 27015
      passwordVar: RCON_PASSWORD
      protocol: source
    allowedActions: [start, stop, restart, status, console-command, world-backup]
    worldDir: cstrike/maps
    backupLimits: { dir: backups, maxCount: 3, minFreeDiskMb: 2048 }
```

In `opscrew/declared.yaml` the same goes in `game.agent`. RCON needs `world-backup` or `config-edit`,
because their helper writes the settings. Run `opscrew design`, `opscrew provision` and the deploy,
then restart the game. `console: linuxgsm` stays the default.

| Games (`serverScript`) | Protocol and port | What OpsCrew writes, in the game user's home folder |
|---|---|---|
| Source engine games: `ahl2server` `bb2server` `bmdmserver` `bsserver` `ccserver` `csgoserver` `cssserver` `dodsserver` `doiserver` `dysserver` `emserver` `fofserver` `gmodserver` `hl2dmserver` `hldmsserver` `insserver` `iosserver` `jbep3server` `l4d2server` `l4dserver` `mcvserver` `ndserver` `nmrihserver` `pvkiiserver` `sfcserver` `tf2server` `tf2cserver` `zmrserver` `zpsserver` | `source`, TCP on the game's port | `rcon_password` in the game's `cfg/<serverScript>.cfg` (`cfg/server.cfg` for `l4dserver`) |
| Counter-Strike 2 (`cs2server`) | `source`, TCP on the game's port | `rcon_password` in `serverfiles/game/csgo/cfg/cs2server.cfg` |
| Call of Duty 4 with CoD4x (`cod4server`) | `source`, TCP on the game's port | `rcon_password` in `serverfiles/main/cod4server.cfg`. The password also works over UDP on the port players use: see [Consoles on the game's public port](#consoles-on-the-games-public-port) |
| Minecraft: Java Edition and Paper (`mcserver`, `pmcserver`) * | `source`, its own TCP port | `serverfiles/server.properties` |
| Factorio (`fctrserver`), Insurgency: Sandstorm (`inssserver`) | `source`, its own TCP port | `lgsm/config-lgsm/<serverScript>/secrets-<serverScript>.cfg`. Every user of the server can read the password in the process list, because LinuxGSM passes it as a start parameter |
| Squad (`squadserver`), Squad 44 (`squad44server`) | `source`, its own TCP port, loopback only | `ServerConfig/Rcon.cfg` in the game's folder |
| Conan Exiles (`ceserver`) * | `source`, its own TCP port | `[RconPlugin]` in `ConanSandbox/Saved/Config/LinuxServer/Game.ini`. The game takes a setting at its default out of the file, so no `RconPort` there means 25575 |
| ARK: Survival Evolved (`arkserver`) * | `source`, its own TCP port | `[ServerSettings]` in `GameUserSettings.ini`. RCON's password is also the in-game admin password |
| Palworld (`pwserver`) * | `source`, its own TCP port | `PalWorldSettings.ini`. RCON's password is also the in-game admin password, and the developer has deprecated the game's RCON |
| Project Zomboid (`pzserver`) * | `source`, its own TCP port | `Zomboid/Server/pzserver.ini` |
| MORDHAU (`mhserver`) *, Operation: Harsh Doorstop (`ohdserver`) * | `source`, its own TCP port | The game's `Game.ini`, and for `ohdserver` its port in LinuxGSM's `secrets-ohdserver.cfg` too |
| Starbound (`sbserver`) * | `source`, its own TCP port, loopback only | `serverfiles/storage/starbound_server.config`. LinuxGSM's own config has RCON on with a password every install shares; OpsCrew's replaces it |
| Avorion (`avserver`) * | `source`, its own TCP port, loopback only | `[Networking]` in `serverfiles/galaxy/avserver/server.ini` |
| HumanitZ (`hzserver`) * | `source`, its own TCP port | `serverfiles/HumanitZServer/GameServerSettings.ini` |
| Eco (`ecoserver`) * | `source`, its own TCP port, set to loopback only | `serverfiles/Configs/Network.eco`. No source says that the game takes `127.0.0.1` for `RconIPAddress`; if RCON never listens, that is the first thing to look at |
| Arma 3 (`arma3server`) *, DayZ (`dayzserver`) * | `bercon`, its own UDP port, loopback only | `serverfiles/battleye/beserver_x64.cfg`. BattlEye doesn't document the folder, so this one is inferred. The publisher's own example for Arma 3 on Linux uses `battleye/launch` |
| Rust (`rustserver`) | `webrcon` (a WebSocket), its own TCP port, 28016 by default | `lgsm/config-lgsm/rustserver/secrets-rustserver.cfg`. Every user of the server can read the password in the process list |
| 7 Days to Die (`sdtdserver`) * | `telnet`, its own TCP port, 8081 by default | `TelnetEnabled`, `TelnetPort` and `TelnetPassword` in `serverfiles/sdtdserver.xml`. LinuxGSM stops the game through this console, so it stays on without RCON too, with a random password |

More games have their console on the port players use: see
[Consoles on the game's public port](#consoles-on-the-games-public-port).

**Games marked \*** may write their config themselves, also when they stop, so a change made while they
run would be lost. OpsCrew changes them only while they are stopped. With `start`, `stop` and `restart`
granted, a restart through the agent does it: stop, write, start. Otherwise stop the game, wait half a
minute and start it again.

**Before the first start** some config files don't exist yet. RCON stays `off` with the reason
`no-config` until the game has written its file. OpsCrew looks again every minute, and the game then
needs one more restart.

**Your own settings stay.** OpsCrew writes only RCON's own settings, never the rest of the file. It
changes nothing, and says so in the reason, when:

- `password-in-use`, for a console on the game's public port: the config already has an RCON password you
  set. Empty it to let OpsCrew set its own.
- `remote-log`: a GoldSrc game sends its log, with RCON's password in it, to another server
  (`logaddress` or `logaddress_add`). Remove that line and restart the game to use RCON.
- `log-unchecked`: OpsCrew couldn't read every config a GoldSrc game runs, so it can't tell whether one
  sends the log away. Look for an `exec` of a file that is a link, that the game's user can't read, that
  has an unusual name or that is over 1 MiB, or for more than 32 configs in all. Fix it and restart the game.
- `no-token`: Satisfactory's token isn't there yet, see below.
- `password-in-use`: ARK or Palworld already has an admin password you set. Empty it while the game is
  stopped to let OpsCrew set its own. One shape is replaced: `admin` and eight letters, digits or
  underscores, such as `adminAb3_9xYz`. LinuxGSM's install makes that password, and OpsCrew can't tell
  yours from it, so choose another shape for a password you want to keep.
- `config-unsafe`: a setting is there more than once in a way that isn't clear, the file is broken, or it
  is a link. Fix the file.

A Source engine game may run another config file (`exec`) that sets `rcon_password` again. OpsCrew
doesn't follow those files. Then the login is refused: remove that line.

**The port is closed to the internet.**

- **OpsCrew opens no port for RCON,** and the plan refuses its number among `app.publicPorts` for the
  same protocol. Players of a Source engine game need only the UDP port, so leave the TCP one out.
- **Some games listen on every address** of the server. There the server's firewall (ufw), which OpsCrew
  sets to refuse what no rule allows, keeps RCON private. When a rule of yours lets the internet reach the port,
  `opscrew provision` stops and names the rule. A rule for some source addresses, for the loopback
  address or for a private interface is fine. OpsCrew counts Docker's and VPN interfaces as private: names
  that start with `wg`, and `tailscale0`, `tun0`, `tap0` or ZeroTier's `zt…`. If yours leads to people you
  don't trust, limit the rule to some addresses yourself. When OpsCrew can't tell, as with a rule
  by an application profile's name, the plan has a note instead: read it. With `IPV6=no` in
  `/etc/default/ufw` nothing filters IPv6, and the plan says that too. Provision also stops on a server
  with another firewall, as for every app.
- **Two games on one server** need two RCON ports. For Source engine games these are the game ports. If
  you list the game's ports in `linuxgsm.ports`, add RCON's too: `{ name: rcon, protocol: tcp, default:
  27015, public: false, set: derived }` where it is the game's own number, and `set: agent` where it is
  RCON's own.

**Commands.** The agent looks up where the game listens, checks that the game's own user holds the port,
logs in and sends the line once. It never tries the tmux session instead. When a game gives no answer,
the receipt is `unknown`: the command may have run. Clients made for the games report this of Operation:
Harsh Doorstop's `AddBluforBots` and `AddOpforBots`, and of HumanitZ for a command it doesn't know. HumanitZ
takes about 3 seconds for each answer. See
[Receipts](#receipts-did-the-command-reach-the-game).

**Counter-Strike 2 answers RCON on LinuxGSM's own start line without `-usercon`** (verified in
LinuxGSM's container `ghcr.io/gameservermanagers/gameserver:cs2`; not tried on a server without
Docker). If nothing listens, restart the game first and check `rcon_password` in
`serverfiles/game/csgo/cfg/cs2server.cfg`. If it still does not answer, try adding `-usercon` as the
game's user in `lgsm/config-lgsm/cs2server/cs2server.cfg` in the game user's home folder:

```bash
startparameters="-dedicated -usercon -ip ${ip} -port ${port} -maxplayers ${maxplayers} -authkey ${wsapikey} +exec ${selfname}.cfg +sv_setsteamaccount ${gslt}"
```

That is LinuxGSM's own line with `-usercon` added. If your file already has a `startparameters` line, add
`-usercon` to yours instead. Then restart the game.

**If Arma 3 or DayZ never listens for RCON** (`rcon-not-listening` long after its start), look for the
folder where the game keeps its other BattlEye files. OpsCrew writes to `serverfiles/battleye`.

**Changing the password and turning RCON off** work as in [The RCON password](#the-rcon-password). A
rotated password reaches the game's config the same way, and the game uses it from its next start.

#### Consoles on the game's public port

In these games the remote console answers on the port players connect to. **No firewall rule can keep it
private: anyone on the internet can try passwords there,** and only the password protects it. OpsCrew allows
this for the games below alone, and only when the plan asks for `console: rcon`. The approval and the design
summary say so too.

LinuxGSM's install turns most of these consoles on by itself, with a password of `admin` and eight
characters. So the console may be open to the internet now, without OpsCrew. With `console: rcon`, OpsCrew
replaces that password with 32 random letters and digits.

**FiveM's console is the other way round:** it is off until `rcon_password` is set, so here OpsCrew opens it
to the internet. In `server.cfg` OpsCrew changes only that line; your licence key and the rest stay as they
are. After several wrong passwords FiveM gives an address no answer at all for a while, so a command that
stays `unknown` can also mean that the password is wrong.

| Games (`serverScript`) | `protocol` | How the game takes the password | Where OpsCrew writes it, in `serverfiles` |
|---|---|---|---|
| GoldSrc games: `ahlserver` `bbserver` `bdserver` `csserver` `csczserver` `cswonserver` `dmcserver` `dodserver` `hldmserver` `hlwonserver` `nsserver` `opforserver` `ricochetserver` `svenserver` `tfcserver` `tsserver` `vsserver` | `goldsrc`, UDP | Readable, in each command | `rcon_password` in `<game folder>/<serverScript>.cfg` |
| Quake 3 (`q3server`), ET: Legacy (`etlserver`), Wolfenstein: Enemy Territory (`wetserver`), Return to Castle Wolfenstein (`rtcwserver`), Jedi Knight II (`jk2server`), Jedi Academy (`jk3server`), Soldier of Fortune 2 (`sof2server`), Call of Duty (`codserver`), United Offensive (`coduoserver`) | `quake`, UDP | Readable, in each command | `rconpassword` in the config LinuxGSM starts the game with |
| Quake 2 (`q2server`), Warfork (`wfserver`), Call of Duty 2 (`cod2server`), World at War (`codwawserver`) | `quake`, UDP | Readable, in each command | `rcon_password` in the config LinuxGSM starts the game with |
| FiveM (`fivemserver`) | `fivem`, UDP | Readable, in each command | `rcon_password` in `server.cfg` |
| QuakeWorld (`qwserver`) | `quakeworld`, UDP | A hash of the password and the time, which works again for about a minute | `ktx/qwserver.cfg` |
| Xonotic (`xntserver`) | `darkplaces`, UDP | A hash that works once | `xntserver/data/server.cfg` |
| Satisfactory (`sfserver`) | `satisfactory`, HTTPS on TCP | A token, over an encrypted connection | Nothing: see below |

**Call of Duty 4 with CoD4x** (`cod4server`) belongs here too, though its `protocol` stays `source`. The
agent uses its RCON on TCP, a port OpsCrew doesn't open. But the game takes the same password over UDP on
the port players use, readable in each command. So everything below about the password holds for it. For a
password you set yourself it doesn't: OpsCrew replaces that one, as in the other games of the first table.

Set `rcon.port` to the game's own port, the one players connect to:

```yaml
    console: rcon
    rcon:
      port: 27015
      passwordVar: RCON_PASSWORD
      protocol: goldsrc
```

- **The agent uses the console only inside the server,** so no login with the password crosses a network.
  Don't use the password from another computer: most of these games would send it readable.
- **What a leaked password can do:** whoever has it can run any RCON command from anywhere on the
  internet. That means kicking and banning, changing the map and the settings, and stopping the game.
  [Rotate it](#the-rcon-password), then restart the game.
- **A leaked agent token** can do that too: one RCON command sets another password in the running game.
  After a leak, rotate the token and RCON's password, then restart the game.
- **A refused password** isn't sent again until the game has started again or a deploy delivers another, also
  when the agent itself restarts. The agent keeps a salted hash of it for that, never the password. A
  GoldSrc game bans an address after five wrong ones.
- **Commands stay `unknown`** when someone on the internet uses up the game's limit for them. The game then
  drops yours without a word, or QuakeWorld answers as it does to a wrong password. Xonotic does that too
  when a flood of requests pushes out the agent's login. The code is then `refused-or-limited`: the agent
  doesn't send the command again, and takes your next one. Check the game first.
- **GoldSrc games write each command with the password to their own log** on the server. Quake 2, Warfork
  and QuakeWorld print it in their console. The agent masks it in what it sends to the dashboard; the files
  on the server have it, so don't share them.
- **A GoldSrc game can send that log to another server.** Before each command, and after each start of the
  game, the agent reads the game's config, `autoexec.cfg`, `valve.rc` and the configs they run with `exec`,
  in the game's folder, in `serverfiles` and in `valve`: at most 32 files of at most 1 MiB each. While one
  of them sends the log away or can't be read, or there are more, RCON stays off. **It doesn't see
  everything.** These can send the log away too, so check them yourself:
  - a plugin (Metamod, AMX Mod X), and files the mod runs by its own code;
  - a map's own config;
  - files in the game's `_downloads` and `_addon` folders, such as `cstrike_downloads`;
  - LinuxGSM's start parameters, and a command typed in the game's console.
- **`cswonserver` and `hlwonserver`** are older servers (WON2). No source confirms that they speak this
  protocol.

**Satisfactory** has an HTTPS API of its own, always on, on TCP at the game's port. It takes a token that
only the game can make:

1. Add TCP at the game's port to `app.publicPorts` if it isn't there: players need it too. Set
   `rcon: { port: 7777, passwordVar: RCON_PASSWORD, protocol: satisfactory }`, then run `opscrew design`,
   `opscrew provision` and the deploy. The agent works without the token meanwhile, and the deploy warns.
2. In the game's own server console, run `server.GenerateAPIToken` and copy the token.
3. Run `opscrew values set RCON_PASSWORD --redeploy` and paste it (if an OpsCrew pull or merge
   request with other changes is still open on that branch, merge it to deploy the token, or pass
   `--redeploy-now`). On Azure Pipelines and Bitbucket run
   `opscrew provision` instead, which asks for it, then run the pipeline again.

Whoever has this token can use the whole API from anywhere: console commands, settings and passwords, saved
games, and stopping the server. If it leaks, run `server.InvalidateAPITokens`, which ends every token, and
repeat steps 2 and 3. OpsCrew can't rotate it for you.

#### Games without RCON on bare metal

| Games | Why |
|---|---|
| Quake Live | RCON over ZeroMQ |
| Project CARS, Natural Selection 2, Killing Floor, Red Orchestra, Unreal Tournament, Multi Theft Auto | A web page or web service |
| San Andreas Multiplayer, Soldat, Pavlov VR, Chivalry, Teeworlds, The Isle, SCP: Secret Laboratory, TeamSpeak 3, Quake 4 | A protocol of their own |
| Medal of Honor, Rising World, Colony Survival, Unreal Tournament 4 and a few more | No source confirms a protocol OpsCrew speaks |
| Minecraft: Bedrock Edition, Valheim, Terraria | No remote console |

`console: linuxgsm` works for them. Arma Reforger's RCON on bare metal is for controls, described next.

## RCON protocols and game controls (`rcon.protocol`, `rcon.dialect` and `controls`)

`allowedActions` says which actions the agent may run. **Controls** are smaller: each is one named
button with fixed limits, such as "kick this player" or "ban for at most a week". You approve each
one in the plan. A control that isn't in the plan never runs, and no control types free text into
the game's console.

Some controls run an action the plan already allows. Others moderate players through the game's
RCON, and for those the agent must know the game's RCON **protocol** (how messages travel) and its
**dialect** (which commands the game has and how it answers).

> **None of the moderation dialects has been tried on a live server with players.** Each dialect is
> built from the source code or official documentation of the specific server program LinuxGSM
> installs (named in the table below) and from fixtures written from them. For Minecraft Java, an
> empty real Mojang `server.jar` 26.4.1 server is also exercised in a container test (empty roster,
> offline-UUID command checks, and reading `banned-players.json`); no kick, ban, or successful
> unban has run against a real Minecraft player yet. The agent refuses any answer it doesn't
> recognize and then changes nothing, so on a real server a control may answer `ambiguous` until
> live transcripts confirm the formats. Try `players.list` first, on a server where that does no
> harm.

### What works where

| | In Docker | On bare metal (`runtime: linuxgsm`) |
|---|---|---|
| **`source`**: Source RCON over TCP | Supported for `console-command` with `console: rcon`, or with `console: linuxgsm` and [`rcon.commands`](#answers-from-a-linuxgsm-image-rconcommands), and moderation controls with `minecraft-java`, `cod4x`, `source-engine`, `cs2`, `squad`, `ark`, `sandstorm`, `factorio`, or `zomboid` | `console-command` with `console: rcon` for the games in [RCON on bare metal](#rcon-on-bare-metal), and controls with `minecraft-java` (`mcserver`, `pmcserver`), `cod4x` (`cod4server`), `source-engine` (`tf2server`, `cssserver`, `csgoserver`, `gmodserver`, `l4d2server`), `cs2` (`cs2server`), `squad` (`squadserver`, `squad44server`), `ark` (`arkserver`), `sandstorm` (`inssserver`), `factorio` (`fctrserver`), `zomboid` (`pzserver`), `conan` (`ceserver`), or `palworld` (`pwserver`) |
| **`bercon`**: BERCon over UDP | Built from documentation, not yet checked against a live server: `console-command` with `console: rcon` or `rcon.commands`, and controls with `arma-reforger` or `battleye` | Built from documentation, not yet checked against a live server: Arma Reforger (`serverScript: armarserver`) for controls (`arma-reforger`), while `console-command` keeps using its tmux session; Arma 3 (`arma3server`) and DayZ (`dayzserver`) for `console-command` with `console: rcon` and controls with `battleye` |
| **`quake`**: Quake RCON over UDP | Unsupported | `console-command` with `console: rcon` for the games in [RCON on bare metal](#rcon-on-bare-metal), and controls with `quake3` (`q3server`), `rtcw` (`rtcwserver`), `enemy-territory` (`etlserver`, `wetserver`), or `quake2` (`q2server`) |
| **`quakeworld`**: QuakeWorld RCON over UDP | Unsupported | `console-command` with `console: rcon`, and controls with `quakeworld` (`qwserver`) |
| **`webrcon`**: Rust WebSocket RCON over TCP | `console-command` with `console: linuxgsm` and `rcon.commands`, not yet checked against a live server | `console-command` with `console: rcon`, and controls with `rust` (`rustserver`) |
| **`telnet`**: 7 Days to Die's console over TCP | As `webrcon` | `console-command` with `console: rcon`, and controls with `seven-days` (`sdtdserver`) |
| **`fivem`**: FiveM's RCON over UDP | As `webrcon` | `console-command` with `console: rcon` (`fivemserver`), not yet checked against a live server |
| **`goldsrc`**: GoldSrc RCON over UDP | Unsupported | `console-command` with `console: rcon`, and controls with `goldsrc` (`ahlserver`, `bbserver`, `bdserver`, `csserver`, `csczserver`, `dmcserver`, `dodserver`, `hldmserver`, `nsserver`, `opforserver`, `ricochetserver`, `svenserver`, `tfcserver`, `tsserver`, `vsserver`; excludes WON2 `cswonserver`, `hlwonserver`) |
| **`darkplaces`**, **`satisfactory`** | Unsupported | `console-command` with `console: rcon`, for the games in [RCON on bare metal](#rcon-on-bare-metal), not yet checked against a live server |
| **econ** (Teeworlds) and others | Unsupported: OpsCrew has no adapter for them | Unsupported, for the same reason |

OpsCrew never guesses a protocol from the game, and never turns RCON on by itself: the plan or your
`opscrew/declared.yaml` names it. A combination that isn't in this table is refused when you plan,
by the security check, and again by the agent.

### Moderation dialects and which game has which control

No dialect ever places a player's name or free text on a console line, with two founder-approved
exceptions (ADR 0043, 2026-12-26 amendment): Minecraft Java's `bans.remove`, and games that have no
id form for moderation commands (where the caller still sends only the entry's 32-hex SHA-256 id,
the agent takes the exact raw name from the freshly read list, refuses without sending anything if
the name is `name-unsafe` or `name-shared`, and never removes, replaces or cuts any character).
Otherwise commands carry only fixed words, checked numbers and checked ids. Player IP addresses are
dropped on the server and never returned, logged, audited or quoted in an error. **None of these
dialects has been tried on a live server yet.**

| Dialect | Protocol & where it runs | Server program & version behind fixtures | `playerId` | Supported controls | Notes and what is left out |
|---|---|---|---|---|---|
| `arma-reforger` | `bercon` (UDP); Docker and `armarserver` | Bohemia Interactive RCON docs (synthetic R4 shapes, awaiting live T9110 capture) | Integer (`0..2147483647`) | `players.list`, `players.kick`, `players.ban` (60s–365d), `players.ban-permanent`, `bans.list` (paged), `bans.remove` (UUID + page) | `announce` unsupported. |
| `minecraft-java` | `source` (TCP); Docker, `mcserver`, `pmcserver` | Mojang `server.jar` 26.4.1 (container test checks an empty server only; no kick, ban, or successful unban ran against a real player) | UUID (36-char string) | `players.list` (`list uuids`), `players.kick`, `players.ban-permanent`, `bans.list` (reads `banned-players.json`, ≤ 1 MiB, up to 1,000 entries shown), `bans.remove` (by UUID via `banned-players.json`) | Kick and ban run `execute as <uuid> run kick/ban @s[type=player]` (no name on the line; works from **Minecraft Java 1.13+** with Brigadier's `execute as ... run`; older versions where the command is not known answer `ambiguous`, never success). No temporary `players.ban` (Minecraft has none). Under ADR 0043's one exception, `bans.remove` takes a UUID from the caller, reads the name itself from the full ≤ 1 MiB `banned-players.json` (requiring one unique UUID, one unique name matching `^[A-Za-z0-9_]{1,16}$` in full, never cleaned or cut), runs `pardon <name>` once, and re-reads the file (success only if the UUID is gone, otherwise `ambiguous`). Without `banned-players.json`, `bans.list` and `bans.remove` are not offered. Changed language or plugin text answers `ambiguous`. |
| `quake3` | `quake` (UDP); `q3server` (bare metal only) | id Software Quake III Arena 1.32c (`q3-1.32c`) | Slot integer (`0..1023`) | `players.list`, `players.kick` (`clientkick <num>` + confirmation `status`) | No bans in id's games. Answers on the game's public UDP port. |
| `rtcw` | `quake` (UDP); `rtcwserver` (bare metal only) | iortcw 1.51c (`rtcw-iortcw-1.51c`, `iowolfded.x86_64`) | Slot integer (`0..1023`) | `players.list`, `players.kick` (`clientkick <num>` + confirmation `status`) | No bans in id's games. Answers on the game's public UDP port. |
| `enemy-territory` | `quake` (UDP); `etlserver`, `wetserver` (bare metal only) | ET: Legacy v2.86.2 (`etlserver`) and id Software Wolfenstein: Enemy Territory 2.60b (`wetserver`) | Slot integer (`0..1023`) | `players.list` | No kick (moved to qagame) and no bans. Answers on the game's public UDP port. |
| `quake2` | `quake` (UDP); `q2server` (bare metal only) | id Software Quake 2 3.20 (`q2-3.20`) | Slot integer (`0..1023`) | `players.list`, `players.kick` (`kick <num>`) | No bans in id's games. Answers on the game's public UDP port. |
| `quakeworld` | `quakeworld` (UDP); `qwserver` (bare metal only) | MVDSV 1.11 (`qwserver-build`) | Userid integer (`0..2147483647`) | `players.list`, `players.kick` (`kick <userid>`) | No bans in id's games. Answers on the game's public UDP port. |
| `cod4x` | `source` (TCP); Docker and `cod4server` | CoD4x 21.2 (`cod4x-21.2`, `hl2rcon.c` / `sv_cmds.c` / `sapi.c`) | Slot integer (`0..63`) | `players.list`, `players.kick` (`kick <slot>`), `players.ban` (60s–30d), `players.ban-permanent`, `bans.remove` (`unban [U:u:a]`) | No `bans.list` command in CoD4x. Both `players.ban` and `players.ban-permanent` return the banned player's Steam3 id as `identityId` (`[U:1:<accountid>]` or `[U:32..39:<accountid>]`); keep it, because `bans.remove` requires that exact id (never a slot number). Refuses `sv_legacymode` as `ambiguous`. Tempban and permban pass the fixed word `Banned` as reason. Also takes the same password over UDP on the game's public port (refused on Bitbucket). |
| `rust` | `webrcon` (TCP); `rustserver` (bare metal only) | Facepunch Rust dedicated server (`playerlist`, `banlistex`, `kick`, `banid`, `unban`, `server.writecfg`; fixtures from `Facepunch/webrcon` and Paperboard) | SteamID64 (17-digit string) | `players.list` (`playerlist`), `players.kick` (`kick`, proven by `playerlist`), `players.ban-permanent` (`banid <id> "Player" "Banned"` + `server.writecfg`), `bans.list` (`banlistex`), `bans.remove` (`unban` + `server.writecfg`) | No timed `players.ban`. `banid` sends the fixed word `"Player"` (never the player's name); `banlistex` rows whose names contain quotes fail closed as `ambiguous`. Drops `Address` and all other fields. |
| `source-engine` | `source` (TCP); Docker, `tf2server`, `cssserver`, `csgoserver`, `gmodserver`, `l4d2server` | Valve Source dedicated server (TF2, CS: Source, CS:GO legacy build 1.38.8, Garry's Mod, Left 4 Dead 2; fixtures from `tf2_bot_detector`, SourceBans++, B3, IW4M-Admin, LANPilot, `l4d2-panel`, Paperboard, `serveme`) | Userid integer (`1..2147483647`) | `players.list` (`status`), `players.kick` (`kickid`, proven by `status`), `players.ban` (60s–365d, `banid`, proven by `listid`), `players.ban-permanent` (`banid 0` + `writeid`, proven by `listid`), `bans.list` (`listid`), `bans.remove` (`removeid` by list number + `writeid`, proven by `listid`) | Integers and fixed words only. Drops CS:GO's appended `L ...: rcon from` log lines and all player IPs; joins multi-packet replies via Valve's `SERVERDATA_RESPONSE_VALUE` sentinel; pads 12-byte commands (size byte `0x16`) for Garry's Mod. Permanent bans run `writeid` to write `banned_user.cfg` — add `exec banned_user.cfg` to `server.cfg` so permanent bans survive a server restart. `l4dserver` (Left 4 Dead 1) is not offered. |
| `cs2` | `source` (TCP); Docker and `cs2server` | Valve Counter-Strike 2 dedicated server (fixtures from GG-Core, Paperboard, `cs2-watch`, LANPilot) | Slot integer (`0..65534`) | `players.list` (`status`), `players.kick` (`kickid`, proven by a second `status`) | No ban handlers (CS2 removed `banid`/`listid`). Joins multi-packet `status` replies until `#end` with one command in flight per step; omits bots and `65535 [NoChan]` slots and drops all IPs. Answers RCON on LinuxGSM's own start line without `-usercon` (see [RCON on bare metal](#rcon-on-bare-metal) if nothing listens). |
| `squad` | `source` (TCP); Docker, `squadserver`, `squad44server` | Offworld Industries Squad & Squad 44 dedicated server (fixtures from SquadJS, Squad-RCON-PHP, PostScriptum-RCON-PHP) | Online id string (32-hex EOS id preferred, or 17-digit SteamID64) | `players.list` (`ListPlayers`), `players.kick` (`AdminKick`), `players.ban-permanent` (`AdminBan`) | Joins multi-packet `ListPlayers` replies until the `----- Recently Disconnected Players [Max of N] -----` header; disconnected players are never listed. Succeeds only on the `Kicked player ` / `Banned player ` answer prefixes. No ban list, unban, or timed ban over RCON. |
| `ark` | `source` (TCP); Docker and `arkserver` | Studio Wildcard ARK: Survival Evolved dedicated server (fixtures from ArkRcon, `arkmanager`) | SteamID64 (17-digit string) | `players.list` (`ListPlayers`), `players.kick` (`KickPlayer`), `players.ban-permanent` (`BanPlayer`) | Succeeds only on exact `<steamid64> Kicked` / `<steamid64> Banned` replies. Epic crossplay rows fail closed as `ambiguous`. No timed `players.ban`, `bans.list`, or `bans.remove` over RCON (there is no RCON ban list to pick from; unban directly on the game console with `UnbanPlayer <steamid64>`). |
| `sandstorm` | `source` (TCP); Docker and `inssserver` (not `insserver`) | New World Interactive Insurgency: Sandstorm dedicated server (fixtures from `sandstorm-admin-wrapper`, `sandpanel`, ISRT) | SteamID64 (17-digit string) | `players.list` (`listplayers`), `players.kick` (`kick`, proven by `listplayers`), `players.ban-permanent` (`permban`, proven by `Bans.json`), `bans.list` (`Insurgency/Config/Server/Bans.json`, ≤ 1 MiB, up to 1,000 entries), `bans.remove` (`unban`, proven by `Bans.json`) | No timed ban (`players.ban`). Bots (`None:INVALID`) are never listed or selectable; all IPs are dropped. Fails closed on `Invalid gamestate` during map changes and whenever `Bans.json` does not confirm a ban or unban. |
| `factorio` | `source` (TCP); Docker and `fctrserver` | Wube Factorio dedicated server 2.1.24 / 2.1.25 (fixtures from Paperboard, `factorio-admin-rcon`, LANPilot) | 32-hex SHA-256 name id | `players.list` (`/players online`), `players.kick` (`/kick`, proven by `/players online`), `players.ban-permanent` (`/ban`, proven by `server-banlist.json`), `bans.list` (`server-banlist.json`, ≤ 1 MiB, up to 1,000 entries), `bans.remove` (`/unban`, proven by `server-banlist.json`) | Acts on names only under ADR 0043's 2026-12-26 amendment: bare names without spaces (`^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$`), compared case-insensitively through OpsCrew's shared validator (`name-unsafe` / `name-shared` send nothing). Every command starts with a fixed `/` command; never chat or Lua. No timed ban. |
| `zomboid` | `source` (TCP); Docker and `pzserver` | The Indie Stone Project Zomboid dedicated server (fixtures from `zomboid-control-panel`) | 32-hex SHA-256 name id | `players.list` (`players`), `players.kick` (`kickuser`, proven by a second `players`) | Acts on names only under ADR 0043's 2026-12-26 amendment: double-quoted with no escape (`"`, `\`, `;`, leading `-`, control chars, slots/ids/selectors are `name-unsafe`), compared by case-insensitive substring (`name-shared` sends nothing). No ban handlers (no RCON ban list). |
| `goldsrc` | `goldsrc` (UDP); `ahlserver`, `bbserver`, `bdserver`, `csserver`, `csczserver`, `dmcserver`, `dodserver`, `hldmserver`, `nsserver`, `opforserver`, `ricochetserver`, `svenserver`, `tfcserver`, `tsserver`, `vsserver` (bare metal only) | Valve HLDS build 10211 (fixtures from ReHLDS `host_cmd.cpp` / `sv_main.cpp` / `common.cpp`, LANPilot CS 1.6) | Userid integer (`1..2147483647`) | `players.list` (`status`), `players.kick` (`kick #<id>`, proven by `status`), `players.ban` (60s–365d, `banid`, proven by `listid`), `players.ban-permanent` (`banid 0` + `writeid`, proven by `listid`), `bans.list` (`listid`), `bans.remove` (`removeid #<num>` + `writeid`, proven by `listid`) | Bare metal only (answers on the game's public UDP port; joins split UDP packets; never resends a refused password). Unbans strictly by `listid` entry number (`removeid #<num>`), never by `STEAM_` string (GoldSrc splits on `:`). Excludes WON2 (`cswonserver`, `hlwonserver`) and drops all IPs. |
| `battleye` | `bercon` (UDP); Docker, `arma3server`, `dayzserver` | BattlEye RCon for Arma 3 and DayZ (fixtures from `WoozyMasta/bercon`, `berconpy`) | 32-hex BattlEye GUID | `players.list` (`players`), `players.kick` (`kick <slot>`, proven by `players`), `players.ban` (60s–365d, `ban <slot> <min>`, proven by `bans`), `players.ban-permanent` (`ban <slot> 0` + `writeBans`, proven by `bans`), `bans.list` (`bans`, GUID bans only), `bans.remove` (`removeBan <num>` + `writeBans`, proven by `bans`) | Resolves slot and ban index fresh before every command; duplicate GUIDs or a shifted ban list fail closed as `ambiguous`. IP bans and all client IP addresses are dropped and cannot be listed or removed. |
| `conan` | `source` (TCP, `zeroId`); `ceserver` (bare metal only) | Funcom Conan Exiles dedicated server (fixtures from `conan-exiles-server-manager`, `PlaTs-Gaming-CE-Enhanced-RCON-Admin`) | Platform ID string (4–64 chars) | `players.list` (`listplayers`), `players.kick` (`kickplayer platformid`, proven by `listplayers`) | Uses bare-metal `source` with `zeroId: true` (server replies carry id 0 / login id). Any name containing `|` fails closed as `ambiguous`. No ban handlers (filled `listbans` format unproven). |
| `palworld` | `source` (TCP, `zeroId`); `pwserver` (bare metal only) | Pocketpair Palworld dedicated server (fixtures from `PalworldRcon`, `palworld-palbot`, official command docs) | SteamID64 (`[steam_]17 digits`) | `players.list` (`ShowPlayers`), `players.kick` (`KickPlayer`, proven by `ShowPlayers`) | Uses bare-metal `source` with `zeroId: true`. **Palworld's developer has deprecated RCON.** CSV rows split from the right so names with commas work; rows without a whole `playeruid`/`steamid` fail closed as `ambiguous`. No ban handlers. |
| `seven-days` | `telnet` (TCP); `sdtdserver` (bare metal only) | The Fun Pimps 7 Days to Die dedicated server (fixtures from `botman`, `Dishorde`, CSMM) | Entity id integer (`1..2147483647`) | `players.list` (`lp`), `players.kick` (`kick <entityId>`, proven by `lp`) | Bare metal only over Telnet (`maxAnswerBytes` enforced). Rows anchored around `id=` and `pos=(...)`, `Total of N in the game` checked against row count, interleaved log lines ignored, all IPs dropped. No ban handlers. |

### LinuxGSM's parsers that read RCON settings

LinuxGSM knows where these games keep an RCON port, password or switch. That says nothing about the
protocol, so "unverified" means nobody has checked it for OpsCrew yet. On bare metal OpsCrew uses
RCON for Arma Reforger and the games in [RCON on bare metal](#rcon-on-bare-metal). In Docker you can
use `source` where an image's own documentation says the game speaks Source RCON.

| LinuxGSM parser | Games | Protocol family |
|---|---|---|
| `armar` | Arma Reforger | `bercon`, from the game's documentation |
| `source` | Every Source and GoldSrc game | Source games: `source`. GoldSrc games: `goldsrc` |
| `ark` `fctr` `mc` `pz` `squad` | ARK: Survival Evolved, Factorio, Minecraft, Project Zomboid, Squad | `source` |
| `av` `eco` `hz` `inss` `mh` `ohd` `ps` `sb` | Avorion, Eco, HumanitZ, Insurgency: Sandstorm, MORDHAU, Operation: Harsh Doorstop, Squad 44, Starbound | `source`, from documentation or clients made for the game |
| `cod4` | Call of Duty 4 | `source` with CoD4x, the server LinuxGSM runs |
| `cod` `cod2` `coduo` `codwaw` `etl` `jk2` `jk3` `q2` `q3` `rtcw` `sof2` `wet` `wf` | Call of Duty 1, 2, United Offensive and World at War, ET: Legacy, Jedi Knight II and Jedi Academy, Quake 2 and 3, Return to Castle Wolfenstein, Soldier of Fortune 2, Wolfenstein: Enemy Territory, Warfork | `quake`, which sends the password with every command |
| `qw` `xnt` | QuakeWorld, Xonotic | `quakeworld` and `darkplaces` |
| `mohaa` | Medal of Honor: Allied Assault | Unverified; likely Quake's own RCON |
| `rust` | Rust | `webrcon` |
| `tw` | Teeworlds | Unverified; likely econ, a console over TCP. No adapter |
| `fivem` | FiveM | `fivem`: Quake's packets with FXServer's own answers |
| `cd` `cmw` `col` `q4` `ql` `rw` `samp` `ti` | Chivalry: Medieval Warfare, Colony Survival, Quake 4, Quake Live, Rising World, San Andreas Multiplayer, The Isle (`cd` serves no game in the pinned release) | Unverified |

For OpsCrew's developers: whenever the pinned LinuxGSM release (`LINUXGSM_RELEASE`) changes, run
the check below on that release's `lgsm/modules/info_game.sh`. It fails when a parser that reads
RCON settings has no row here.

```bash
node scripts/linuxgsm-rcon-audit.mjs <info_game.sh> docs/guide/game-server-agent.md
```

### Adding controls to the plan

This is Arma Reforger on bare metal. In Docker, leave out `runtime` and `linuxgsm`.

```yaml
gameServer:
  runtime: linuxgsm
  linuxgsm: { serverScript: armarserver }
  agent:
    enabled: true
    console: linuxgsm
    rcon:
      protocol: bercon          # left out means source
      dialect: arma-reforger
      port: 19999               # UDP for bercon, TCP for source; never one of app.publicPorts
      passwordVar: RCON_PASSWORD
    allowedActions: [status, restart, world-backup]
    worldDir: profile
    backupLimits: { dir: backups, maxCount: 5, minFreeDiskMb: 1024 }
    controls:
      - { id: gamesrv.restart-now, version: 1, handler: restart }
      - { id: players.list, version: 1, handler: players.list }
      - { id: players.kick, version: 1, handler: players.kick }
      - id: players.ban-temporary
        version: 1
        handler: players.ban
        params:
          durationSeconds: { type: integer, min: 300, max: 604800 }
```

- **`id`** is the control's name: two parts joined by a dot, such as `players.kick`. A plan has at
  most 32 controls, each with its own id.
- **`version`** is a whole number from 1 to 999. Raise it when you change what the control may do.
  The agent refuses a request that names another version, so an old button never runs with new
  limits.
- **`handler`** is one of those built into the agent. A template can't add one:
  - `start`, `stop`, `restart`, `status`, `console-stream`, `world-backup` and `game-update` run
    that action, and only when `allowedActions` has it too;
  - the dialect's handlers in the table above;
  - `test.ping` sends its arguments back and touches nothing, to test the connection.

  `console-command` and `config-edit` are never handlers.
- **`requires`** may name the `runtime`, `console` and `dialect` a control is made for. A plan that
  doesn't have them is refused.
- **`params`** narrows what a control takes, never widens it. Each parameter has a type: `string`
  (a `pattern` and a `maxLength` up to 128), `integer` (`min` and `max`), `boolean` or `enum`
  (`values`, at most 32). A name that looks like a password is refused.

The moderation handlers take these, always all of them (the exact `playerId`, `identityId` and
duration bounds come from the dialect in the table above):

| Handler | Arguments |
|---|---|
| `players.kick`, `players.ban-permanent` | `playerId` (integer or anchored string up to 64 characters), `playerName` (at most 64 characters) |
| `players.ban` | the same, and `durationSeconds` (up to the dialect's maximum: 365 days for `arma-reforger`, 30 days for `cod4x`) |
| `bans.list` | `page` (1 to 40) when paged (`arma-reforger`), or no arguments (`minecraft-java`) |
| `bans.remove` | `identityId` (the ban's id), and `page` (1 to 40) when paged (`arma-reforger`) |

**On bare metal, RCON needs `world-backup` or `config-edit` in `allowedActions`.** The helper that
writes RCON's settings into the game's config is the one those two actions install, and RCON adds
no sudo rule of its own. `opscrew provision` says so when both are missing. Controls that use no
RCON need neither.

The controls are part of the bounds manifest. Adding, changing or removing one needs a new host
plan that you approve by its hash, and the approval lists every control with its limits. A plan
without `controls` and without RCON, or a Docker plan with `console: rcon` alone, keeps the agent,
the manifest and the hash it had. Every agent with `controls` (in Docker and on bare metal) and
every bare-metal LinuxGSM game with `console: rcon` embeds the updated script (about 52 KB larger)
and gets a new script — and on bare metal a new host-plan approval — on the next deploy.

After `opscrew provision`, run the deploy: it brings the agent's new script in Docker, and the RCON
password on bare metal.

### Running a control

The dashboard sends one request per click over the agent's connection:

```json
{
  "requestId": "7c1e",
  "action": "control",
  "controlId": "players.kick",
  "controlVersion": 1,
  "args": { "playerId": 7, "playerName": "Alice" }
}
```

The agent's hello lists the controls it can run (`controls`, each with its id and version) and
RCON's `state`. A `status` reply carries RCON's state too.

**Before a kick or a ban the agent reads the roster again.** It acts only when exactly one player
has that number and that name. Numbers are used again when a player leaves, so this stops a kick
from hitting whoever joined next. The command itself holds only the number, never the name. Before
it removes a ban, it looks for the id on the page you named and the pages beside it.

One control runs at a time, and controls share the agent's limit of 60 requests a minute.

### Receipts: did the command reach the game?

Each reply that used RCON says so in `receipt`:

| Receipt | What it means | What to do |
|---|---|---|
| `none` | The command never left the agent | Fix what the error names, then try again |
| `unknown` | The command left, and no answer came in time. It may have run | Read the roster or the ban list before you try again |
| `acknowledged` | The game took the command and said nothing more | Read the roster or the ban list to see the result |
| `answered` | The game answered | Read the reply. `truncated: true` says that a part of it is missing |

**OpsCrew never sends a command twice**, not even when the connection drops. A second kick could
hit another player. After `unknown`, you look and decide.

### Refusals and what to do

A refused or failed control has `ok: false`, a `code` and an `error` in plain words. With the first
eleven, nothing was sent to the game. With `player-gone`, `player-changed`, `ban-gone`,
`name-unsafe` and `name-shared`, the agent read a list from the game, but sent nothing that changes
the game.

| Code | Why | What to do |
|---|---|---|
| `rate-limited` | More than 60 requests this minute | Wait a minute |
| `busy` | Another control or change is running | Try again when it ends |
| `not-granted` | The approved plan has no such control | Add it to the plan and apply it |
| `stale-version` | The server runs another version of the control | Reload the dashboard, and use that version |
| `no-handler` | The agent on the server can't run this control | Run the deploy to update the agent, or change the plan |
| `invalid-args` | An argument is missing, unknown or outside its limits | Correct it; the error names it |
| `restart-needed` | RCON's settings changed after the game started | Restart the game |
| `rcon-refused` | The game refused the password earlier | Restart the game |
| `rcon-off` | The plan has RCON, but it isn't ready on this server: the agent has no password yet, or couldn't write the game's config | Run the deploy. If it stays, check the game's config file and the agent's action log |
| `game-stopped` | The game isn't running | Start it |
| `audit-unavailable` | The agent can't write to its action log, most often because the disk is full | Free disk space on the server, then try again |
| `player-gone` | That number is no longer on the roster | Refresh the roster |
| `player-changed` | That number now belongs to another player | Refresh the roster and choose again |
| `ban-gone` | That id is not on the pages the agent read | Refresh the ban list; the ban may be on another page, or gone |
| `name-unsafe` | The player's or ban's name cannot be sent safely on this game's console line (for example, it holds quotes, `;`, backslashes, line breaks, control or direction characters, or looks like a slot, id or selector). Nothing is removed, replaced or cut, and nothing was sent | Use the game's console directly if the plan grants it |
| `name-shared` | More than one player on the roster or entry on the ban list matches that name under the game's rules (exact, without case, or by part), so nothing was sent | Refresh the list, or use the game's console directly if the plan grants it |
| `ambiguous` | The game's answer wasn't one the agent knows | See `receipt`. With `none`, nothing changed. With `answered`, the command was sent: check before you try again |
| `login-refused` | The game refused the password just now | Restart the game |
| `login-timeout` | The game didn't answer the login. 7 Days to Die does this with a wrong password too, after refusing a first one | Check that the game has finished starting and that its RCON is on; for 7 Days to Die the password too |
| `rcon-not-listening` | On bare metal: the game doesn't listen for RCON yet, so nothing was sent | Wait until the game has finished starting |
| `rcon-port-taken` | On bare metal: a program of another user holds RCON's port, so the password wasn't sent | Stop that program, then restart the game |
| `rcon-port-unknown` | On bare metal: the agent couldn't tell who holds RCON's port, so the password wasn't sent | Restart the agent's service (`opscrew-game-agent-<app>.service`) on the server |
| `unreachable` | Nothing listens on RCON's port. With a wrong password Rust closes the connection, which looks the same | Check that the game is running and uses the plan's port; for Rust the password too |
| `refused-or-limited` | QuakeWorld's one answer for a wrong password and for too many commands at once, or Xonotic's for a wrong password and for a login a flood pushed out. Anyone on the internet can cause it | It most likely didn't run: check, then try again; restart the game if it stays |
| `timeout-after-send`, `closed-after-send` | The command left, and no answer came back | It may have run: check before you try again |
| `command-failed` | Satisfactory answered that the command failed | Read the error, which has the game's reason |
| `malformed`, `oversized` | The game's answer was broken or too long | See `receipt`, as for `ambiguous` |
| `failed` | The control stopped before its end | Read the error; it says whether anything was sent |

Every request leaves its trace in the agent's action log. A control that runs has two lines: one
with `requested` before anything happens, then one with how it ended, its code and its receipt. A
refused one has a single line. If the first line can't be written, the control doesn't run. The lines
hold numbers and yes/no values, but only the length of names, ids and answers. With
this agent, a `console-command` over RCON is recorded the same way.

### The RCON password

- **OpsCrew makes it.** Design adds `passwordVar` to `app.env` as a generated secret, 32 letters and
  digits. Never set it yourself.
- **In Docker** the game reads it from its environment, and its image must copy it into the game's
  config. OpsCrew doesn't write that config or set the game's RCON permission: the image does.
- **On bare metal** `opscrew provision` stores it as the deploy secret
  `OPSCREW_GAME_RCON_PASSWORD` (`opscrew game migrate` does it for a game that moves from Docker),
  and the deploy gives it to the agent on standard input. The agent
  passes it, on standard input again, to its root-owned helper. As the game's user, the helper
  writes RCON's settings into the game's files: those in [the table](#rcon-on-bare-metal), or for
  Arma Reforger four settings in `armarserver_config.json`: the address `127.0.0.1`, the port, the
  password and the permission. It changes nothing else in the file. The permission is `monitor`
  when you grant only `players.list`, and `admin` as soon as a control needs it.
- **The game reads its config only when it starts.** OpsCrew never restarts it for this. Until you
  do, RCON's state is `restart-needed`.
- **After a refused password** the agent doesn't log in again until the game has restarted or a deploy
  delivers another password. On bare metal it first writes the four settings again, so a restart is
  enough, and it remembers the refusal when the agent itself restarts: it keeps a salted hash of the
  password for that, never the password.
- **To change it,** run `npx opscrew rotate app:RCON_PASSWORD`, with your variable's name. In
  Docker the game's container is created again with the new password. On bare metal the command
  replaces the deploy secret and runs the deploy, and you restart the game afterwards. Outside GitHub
  it starts the pipeline and doesn't wait for its end, so check there that it passes first.

**Turning RCON off.** On bare metal LinuxGSM's own config for Arma Reforger starts with RCON on and
with a password every install shares, so an empty password is the safe way to leave it. If the game
has `linuxgsm.ports`, remove the port with `set: agent` there too: it can't stay without `rcon`.

- **The agent stays, with `controls`:** remove `rcon` and the controls that use it. Keep the
  `controls` list, even empty (`controls: []`), and `world-backup` or `config-edit`. Apply the plan
  and run the deploy. The agent then empties the password, and RCON stays off from the game's next
  start.
- **In every other case** (`rcon` and `controls` removed together, neither of those two actions, or
  no agent at all) the game's config keeps RCON on the loopback address with its last password. To
  turn it off by hand, stop the game, open `/srv/gamesrv/<app>/serverfiles/armarserver_config.json`
  as the game's user, set `password` inside `rcon` to `""`, and start the game. `opscrew provision`
  reminds you of this with the plan it asks you to approve.

Either way, `opscrew provision` takes the password out of the agent's credentials file when it
installs the agent, so the agent stays connected.

### What RCON and controls widen

From [ADR 0043's 2026-12-17 amendments](../adr/0043-game-server-standing-approval.md):

- **A leaked agent token** can run the granted controls within their limits: kick and ban, and read
  players' names and ids when you grant the roster or the ban list. It can run nothing else.
- **Players' names and game ids leave the server** in replies to the dashboard. The agent keeps none
  of them.
- **On bare metal,** RCON's password is in the game's config and in the deploy user's
  `game-agent.env`. Whoever holds it on the server reaches RCON with its full permission, beyond the
  controls you granted: with `admin`, any kick, ban, restart or shutdown. Any program on the server
  can reach the loopback port. The firewall never opens it.
- **Another program on a bare-metal server could pose as the game's RCON** to collect the password.
  So before each login the agent checks that the game's own user holds the port, and sends nothing
  otherwise. What remains is the moment between that check and the login, and whatever runs as root
  or as the game's user.
- **With `console: rcon` on bare metal** ([RCON on bare metal](#rcon-on-bare-metal)), a leaked agent token
  can run any RCON command of the game, as it already can in the game's console. Whoever holds the password
  can do the same from any program on the server, and in ARK and Palworld become an admin in the game. For
  Factorio, Insurgency: Sandstorm and Rust, every user of the server can read it in the process list.
- **With a console on the game's public port** (see
  [Consoles on the game's public port](#consoles-on-the-games-public-port)), whoever holds the password, or
  Satisfactory's token, can use the console from anywhere on the internet, past the agent and its log. A
  leaked agent token can set another RCON password there, which works until the game's next start.
- **With `console: rcon` or `rcon.commands` in Docker,** the game's answers to console commands leave the
  server in replies to the dashboard. They can name players and their addresses. The secrets the agent
  knows are masked.
- **In Docker,** a tampered agent can reach any port of the game's container on their shared
  network, not only RCON's, and can read the game container's environment, the password included.
  UDP adds nothing to that. The app's other containers can reach RCON's port on the app's internal
  network, where the password guards it.
- **Root, the deploy user with Docker access,** and anyone who can change the bounds manifest or
  the deploy can go beyond every limit here (see
  [Who on the server can exceed these bounds](#who-on-the-server-can-exceed-these-bounds)).

## The times in a `status` reply

A `status` reply carries the server's own times, so a client can tell how long the game has run
without comparing its clock with the server's:

- **`at`**: the agent's clock when it answers, in RFC 3339 and UTC. Every `status` that worked has
  it.
- **`startedAt`**: when the running game started. In Docker it is the container's start, as Docker
  gives it. On bare-metal LinuxGSM it is the start of the game's own process, to the second, so it
  moves when a start script restarts a crashed game.

`startedAt` is left out when the game isn't running or the agent can't tell. On bare metal that is
also when the game runs as more than one process beside LinuxGSM's own (tmux, the console log's
writer and shells), or when the server hides other users' processes. Read a missing `startedAt` as
unknown, never as a fresh start. An older agent sends neither field.

### A bare-metal game that isn't running

On bare-metal LinuxGSM, `status` also tells how the game's systemd unit was left:

- **`exited` with `endedByItself: true`**: the unit is still up, but none of the game's processes is
  left. Nobody stopped the unit. That isn't necessarily a crash: a quit typed in the game's own
  console looks the same.
- **`exited` without it**: the unit is down, as after a stop through the agent or `systemctl`. An
  older agent never sends the field, so from one it says nothing.
- **`failed`**: the unit's last start or stop command failed. It stays until the next start that
  succeeds.

## Player counts from the game's local query port (`query`)

When `gameServer.agent.query` is set in `opscrew/plan.yaml`, the agent reads aggregate player
counts, capacity, bot count and the current map or scenario from the game's local UDP query port
while answering `status`. No password or RCON console is needed, and nothing runs on a timer.

This widens [ADR 0043](../adr/0043-game-server-standing-approval.md#amendment-2026-12-17-385-player-counts-from-the-games-local-query-port)'s
standing approval for Docker games. The amendment of 2026-12-17 records it, and
[What the local query widens](#what-the-local-query-widens) says what that means.

### Setting the query in the plan

`query` names a `protocol` (`a2s`, Valve's `A2S_INFO`, in v1) and the game's UDP `port`. It
requires `status` in `allowedActions`. OpsCrew never guesses a default port, because query ports
vary by game and config:

- **Native LinuxGSM (Arma Reforger):** check `.a2s.port` in the game's JSON config (or
  `opscrew/declared.yaml`'s `game.agent.query`, which `opscrew design` copies into `plan.yaml`):

  ```yaml
  gameServer:
    runtime: linuxgsm
    linuxgsm:
      serverScript: armarserver
    agent:
      enabled: true
      console: linuxgsm
      allowedActions: [status, start, stop, restart]
      query:
        protocol: a2s
        port: 17777
  ```

- **Docker (Source-engine game):** check the game's configured query port (some Source games answer
  A2S on their game port, others on a separate `queryport` — LinuxGSM's per-game `_default.cfg`
  lists `querytype="protocol-valve"` and the port variable):

  ```yaml
  gameServer:
    runtime: docker
    agent:
      enabled: true
      allowedActions: [status, start, stop, restart]
      query:
        protocol: a2s
        port: 27015
  ```

### Where the query goes and how the game must bind

- **Native LinuxGSM:** the agent sends UDP datagrams to `127.0.0.1:<port>` (IPv4 loopback) from its
  own process as `deploy`. No new sudo rule, helper script or systemd unit change is added.
- **Docker:** Compose creates an internal-only network, `game-query` (`internal: true`), that only
  `app` and `opscrew-game-agent` join (separate from `game-rcon`; a plan with both gets both). The
  agent sends to `app:<port>`.
- **Not a public port:** the query stays local to the server. OpsCrew does not publish the port,
  open a firewall rule, or add a proxy route for it.
- **Binding:** on native LinuxGSM, a game that binds its query socket to one public IP address
  only will not answer on loopback and reads `unavailable` — bind it to all addresses (`0.0.0.0`)
  or to loopback (`127.0.0.1`). In Docker, bind the game's query listener to all addresses
  (`0.0.0.0`) inside the container, because loopback inside the container is unreachable from the
  agent over `game-query`.

### The `status` reply and states

When `query` is configured, `status` keeps every field it already returned (`ok`, `status`, and
`image` in Docker) and adds an optional, versioned `query` object (`v: 1`):

```json
{
  "ok": true,
  "requestId": "r1",
  "status": "running",
  "at": "2026-12-17T10:00:02.000Z",
  "startedAt": "2026-12-17T08:30:00Z",
  "query": {
    "v": 1,
    "protocol": "a2s",
    "state": "ok",
    "sampledAt": "2026-12-17T10:00:00.000Z",
    "players": 0,
    "maxPlayers": 64,
    "bots": 0,
    "map": "Conflict: Everon"
  }
}
```

- **Zero is `0`, never missing:** an empty server returns `players: 0`, `bots: 0`, and its
  `maxPlayers`.
- **Every state and what to do:**
  - `ok`: the game answered within the limits; `players`, `maxPlayers`, `bots` and (when valid
    UTF-8, at most 128 characters, no control characters) `map` are included.
  - `stopped`: the game is not running, so nothing was sent. Start the game to get counts again.
  - `unavailable`: the game did not answer within 1.5 seconds or refused the UDP port. Check that
    the game has finished starting, that `query.port` matches its config, and that the game binds
    its query socket to `0.0.0.0` (or `127.0.0.1` on native LinuxGSM; in Docker, loopback inside
    the container is unreachable from the agent).
  - `malformed`: the game sent an oversized (> 1400 bytes), split, truncated, non-A2S or
    repeated-challenge reply. Verify the port speaks standard single-packet `A2S_INFO`.
  - `unsupported`: the bounds manifest names a protocol this agent does not speak (checked even
    when the game is stopped; nothing is sent). Update the agent or switch `query.protocol` to a
    supported protocol (`a2s`).
- A failed query never fails `status` or changes `ok`, `status` or `image`.
- The agent's `hello` carries `query: { v: 1, protocol: "a2s" }`, and the audit entry for `status`
  records only `query: "<state>"` (never player counts or the map).

### Limits and polling

- **Exchange deadline:** `1500 ms` (1.5 seconds) for the whole exchange, over one fresh connected
  UDP socket closed immediately on reply, error or deadline.
- **Packet bounds:** at most 2 datagrams sent per query (one `A2S_INFO` request plus at most one
  challenge round), and at most `1400` bytes per reply datagram.
- **Reuse window:** one query runs in flight at a time (concurrent `status` calls share it), and a
  result is reused for `10` seconds (at most **6 queries a minute** while running). A `stopped`
  result sends nothing and clears the kept result so the next `status` after a start reads fresh
  counts.
- **Polling guidance:** poll `status` no faster than every **30 seconds** so the agent's audit log
  (one line per `status`) does not grow unnecessarily.

### What never leaves the server

The agent sends only `A2S_INFO` (never `A2S_PLAYER` or `A2S_RULES`) and skips the server's name,
folder, game description and extra fields. **The server's name, its rules, player names and the raw
UDP reply never leave the server.**

### Compatibility and plans without `query`

- **Plans without `query`** get none of it: no `game-query` network, no query
  code in either agent script, and unchanged manifest and host-plan hashes. Adding or changing
  `query` updates the bounds manifest and host-plan hashes and requires a fresh SHA-256 approval.
- **Older agents** ignore `query` in the bounds manifest and keep answering `status` without
  counts. A query-mode script given bounds without `query` sends nothing and omits the `query`
  field.

### What the local query widens

From [ADR 0043 (2026-12-17 amendment)](../adr/0043-game-server-standing-approval.md#amendment-2026-12-17-385-player-counts-from-the-games-local-query-port):

> - **In Docker,** a tampered agent can reach any port of the game's container on `game-query`, not
>   only the query port. Docker can't limit a network to one port. This is the reach RCON's network
>   already gives for RCON plans.
> - **Natively,** nothing: the agent could already send network traffic.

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
   again for the same id. A failed update leaves the build unchanged; a new `game-update`, with a
   new id, tries again.
4. When there is no file, or the id was already applied, update nothing.
5. Start the game.

Run steps 1 to 4 only in the container that starts the game itself. The app's workers run the same
entrypoint with their own command and see `/opscrew-control` and `appDataPath` read-only: skip the
update there and run the worker's command.

To make `buildBefore` and `buildAfter` show the installed build, write it to the file
`updateLimits.buildMarkerPath` names, inside `dataDir`. The agent reads `buildAfter` as soon as the
container has started; when the file still says the same as before, `buildAfter` is left out of
both the reply and the audit entry (the update may still be running, and the next update's
`buildBefore` shows the new build). Without a marker, the audit records `<image>@<startedAt>`,
which changes at every start, and the reply to `game-update` leaves `buildBefore` and `buildAfter`
out.

At startup, `opscrew-game-agent` fails closed if `OPSCREW_GAME_BOUNDS_SHA256` is missing,
malformed, or does not match the SHA-256 digest of `/etc/opscrew/game-agent.bounds.json`.

## Outbound-only transport, scoped proxy, and redaction

- **Zero inbound listening ports:** `opscrew-game-agent` runs on its own isolated bridge network
  (`game-agent`, and with RCON also the private `game-rcon`, and with `query` also the
  private `game-query`, each shared with the game alone) and opens one outbound `wss://` WebSocket
  (refusing `ws://`) authenticated by a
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

With RCON in Docker, a tampered agent can also reach any port of the game's container on their
shared network, not only RCON's, use the game's full RCON console, and read the game container's
environment through its inspect (see [RCON](#rcon-console-rcon)). What controls and RCON on bare
metal add is in [What RCON and controls widen](#what-rcon-and-controls-widen). With `query` in Docker, a
tampered agent can likewise reach any port of the game's container on `game-query`, not only the
query port (see [What the local query widens](#what-the-local-query-widens)).
