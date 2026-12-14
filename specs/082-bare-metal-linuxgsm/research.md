# Research: Bare-metal LinuxGSM runtime as first choice for game servers (082)

**Date:** 2026-12-14 · **Issue:** #346 · **Target:** `0.2.16`

## Official sources consulted

1. **GameServerManagers/LinuxGSM** (`https://github.com/GameServerManagers/LinuxGSM`):
   - Latest release tag verified via GitHub API (2026-12-14): **`v26.6.0`**, commit
     `9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f`.
   - `linuxgsm.sh` exact SHA-256 at `9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f`:
     `f0fa0f6e60c6d8fb296f4e50fe88ab441d7dd5ff930abaf1487a055961411f6e` (22,214 bytes).
   - LinuxGSM strictly refuses to run as `root` and runs each game server under a dedicated
     unprivileged user inside a `tmux` session (`./<serverScript> start|stop|restart|update|details`).
2. **LinuxGSM documentation** (`https://docs.linuxgsm.com/`):
   - Debian/Ubuntu core dependencies: `dpkg --add-architecture i386`, then `curl`, `wget`, `file`,
     `tar`, `bzip2`, `gzip`, `unzip`, `bsdmainutils`, `python3`, `util-linux`, `ca-certificates`,
     `binutils`, `bc`, `jq`, `tmux`, `netcat-openbsd` (or `netcat-traditional`), `lib32gcc-s1`,
     `lib32stdc++6`, `steamcmd` (non-interactive Steam license acceptance when installed).
   - Game-specific optional runtime packages include `libsdl2-2.0-0`, `libsdl2-2.0-0:i386`,
     `libgdiplus`, `xvfb`, `wine64`, `openjdk-21-jre-headless`, `openjdk-17-jre-headless`,
     `dotnet-runtime-8.0`, `lib32z1`, `lib32tinfo6`, `libcurl4`, `libcurl4:i386`, `libpulse0`,
     `libatomic1`, `libtinfo6`, `cpio`, `xz-utils`.
   - `tmux` ≥ 1.6 is used for console sessions (`send-keys -l <cmd>` + `Enter`, `capture-pane`).
3. **systemd.service / systemd.resource-control** (`https://www.freedesktop.org/software/systemd/man/`):
   - Hardened `Type=forking` unit with `RemainAfterExit=yes`, `User=gamesrv-<app>`,
     `Group=gamesrv-<app>`, `WorkingDirectory=/srv/gamesrv/<app>`, `NoNewPrivileges=true`,
     `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`,
     `ReadWritePaths=/srv/gamesrv/<app>`, `MemoryMax=<mb>M`, `TasksMax=512`, and optional
     `CPUQuota=<pct>%`.

## Key findings & decisions

- **R1. Pinned LinuxGSM install (supply-chain pinning):** Never run unpinned `curl https://linuxgsm.sh/ | bash`.
  Pin `GameServerManagers/LinuxGSM` at commit `9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f` (`v26.6.0`)
  with exact SHA-256 `f0fa0f6e60c6d8fb296f4e50fe88ab441d7dd5ff930abaf1487a055961411f6e` in
  `packages/iac-templates/src/pins.ts` and verify the downloaded `linuxgsm.sh` before executing.
- **R2. Backwards-compatible `runtime` discriminator:** Existing Docker game-server plans omit
  `runtime` and default to `"docker"`. New bare-metal game servers set `runtime: "linuxgsm"` and
  `linuxgsm: { serverScript, aptPackages?, memoryMb?, cpuQuotaPercent? }`.
- **R3. Strict static `aptPackages` allowlist:** Templates (including the universal "Custom LinuxGSM
  Game" template) may only request packages from a curated Debian/Ubuntu runtime allowlist validated
  in `plan-schema` and `secops` — preventing arbitrary package injection or flag smuggling.
- **R4. Single-app-per-server in v1:** Bare-metal LinuxGSM is refused alongside `shares` (ADR 0035)
  and on non-Linux-server targets (`localhost`, `portainer`, `hosting`, `serverless`, managed clouds)
  so multiarch/SteamCMD libraries, UDP ports, and cgroup limits belong cleanly to one server.
- **R5. Zero WebSocket protocol changes (ADR 0043):** The outbound-only `opscrew-game-agent-<app>.service`
  enforces the same root-owned `/etc/opscrew/game-agent/<app>/bounds.json` and sends the same
  WebSocket messages (`delivery: "console" | "rcon" | "unconfirmed"`). On bare metal it dispatches
  `start`/`stop`/`restart`/`status` via fixed-argument `systemctl`, `game-update` via
  `sudo -u gamesrv-<app> /srv/gamesrv/<app>/<serverScript> update`, and `console-command` directly
  via `sudo -u gamesrv-<app> tmux send-keys -l` (or loopback RCON), eliminating the Docker console
  relay.
