# Specification: Bare-metal LinuxGSM runtime as first choice for game servers (082)

**Issue:** #346 · **Target:** `0.2.16` · **Founder decision:** Mihailo (2026-12-14)

## Goal

Run Linux game servers **bare metal via direct, digest-pinned LinuxGSM** under a dedicated
unprivileged Linux user and hardened systemd service as the **first choice**, keeping Docker
containerization as an explicit opt-in second choice (e.g. native Docker images or Portainer).
Preserve OpsCrew's exact Terraform/OpenTofu firewall & DNS model, SHA-256 hash-bound approvals
(Constitution Principle I), secret redaction (Constitution Principle IV), and ADR 0043 bounded
game-server action agent protocol with zero breaking changes for `gamesrv`, `templates`, or
`opscrew-control-plane`.

## Functional requirements

- **FR-8201 (Schema & declared app):** `DeclaredAppSchema.game` and `plan.gameServer` accept
  `runtime?: "linuxgsm" | "docker"` (default `"docker"` for backwards compatibility). When
  `runtime === "linuxgsm"`, `linuxgsm` is required with `serverScript` (`/^[a-z][a-z0-9]{1,31}$/`),
  optional `aptPackages` (validated against `ALLOWED_LINUXGSM_APT_PACKAGES`), optional `memoryMb`
  (256–262144), and optional `cpuQuotaPercent` (10–6400). `console` must be `"linuxgsm"` (default)
  or `"rcon"` (never `"attach"`).
- **FR-8202 (Target & sharing bounds):** `runtime: "linuxgsm"` is permitted only on Linux server
  targets (cloud VPS or `own` server) and refused on `localhost`, `portainer`, `hosting`,
  `serverless`, managed clouds, and `shares` (single-app-per-server in v1).
- **FR-8203 (SecOps static rules):** `packages/secops` fails closed on invalid `serverScript`,
  non-allowlisted `aptPackages`, `console: "attach"` with `runtime: "linuxgsm"`, or missing
  `linuxgsm` config, while preserving all ADR 0043 D6 bounds checks.
- **FR-8204 (Pinned LinuxGSM & host step):** `@opscrew/connector-ssh-host` provides a hash-approved
  root-owned `linuxgsm` host step (`planLinuxGsm` / `DesiredHost.linuxgsm`) that creates unprivileged
  `gamesrv-<app>` (home `/srv/gamesrv/<app>`, mode `0750`, no general `sudo`), installs base +
  allowlisted apt dependencies (including i386 libraries for SteamCMD on amd64),
  downloads and SHA-256-verifies pinned `linuxgsm.sh` (`v26.6.0`),
  discloses possible EULA acceptance in the approved unattended install step, runs
  `auto-install` as the game user before first start, verifies game files, preserves existing
  installations and uses a root-owned pending marker to retry interrupted downloads. It
  installs hardened `opscrew-gamesrv-<app>.service` (with `NoNewPrivileges=true`,
  `ProtectSystem=strict`, `PrivateTmp=true`, `ReadWritePaths=/srv/gamesrv/<app>`, `MemoryMax=`,
  `TasksMax=`, `CPUQuota=`), and cleanly removes them on teardown.
- **FR-8205 (Bare-metal ADR 0043 action agent):** When `gameServer.runtime === "linuxgsm"` and
  `gameServer.agent.enabled`, install sibling systemd unit `opscrew-game-agent-<app>.service` and
  fixed-argument `/etc/sudoers.d/opscrew-game-agent-<app>` scoped strictly to `systemctl` on
  `opscrew-gamesrv-<app>.service` and `gamesrv-<app>` tmux/update commands. Direct tmux delivery
  returns `delivery: "console"` with no Docker console relay.
- **FR-8206 (Design, provision, status, snapshots & guide):** `design` copies `declared.game.runtime`
  and `declared.game.linuxgsm` into `plan.gameServer`, provisions the `linuxgsm` host step without
  requiring a Dockerfile/Docker Compose app container, surfaces status/systemd state in `opscrew status`,
  and documents bare-metal LinuxGSM vs opt-in Docker in `docs/guide/game-server-agent.md`.

## Success criteria

- **SC-8201:** Existing Docker game-server plans and declared apps parse and behave 100% unchanged.
- **SC-8202:** Universal "Custom LinuxGSM Game" `declared.yaml` (`game.runtime: "linuxgsm"`,
  `game.linuxgsm.serverScript`, dynamic `app.publicPorts`) validates cleanly against
  `schemas/declared.schema.json`.
- **SC-8203:** `linuxgsm` host step scripts pass `sh -n` and real-shell harness tests (install,
  idempotency, SHA-256 mismatch refusal, teardown).
- **SC-8204:** Zero WebSocket protocol changes required in `gamesrv` or `opscrew-control-plane`.
