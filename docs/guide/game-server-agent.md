# Game-server action agent: bounded day-to-day actions

Running a dedicated game server involves frequent day-to-day actions—restarting the process,
watching the live console, tweaking non-secret gameplay settings, taking a world backup, or running
the game's own update. Putting every single restart or MOTD edit through `plan -> policy ->
SHA-256 approval -> apply` does not fit interactive administration, while granting an unbounded
remote shell would violate OpsCrew's safety model.

OpsCrew solves this with an opt-in, **bounded standing approval** (`gameServer.agent` in
`opscrew/plan.yaml`, ADR 0043). When enabled, `opscrew provision` installs a small outbound-only
agent (`opscrew-game-agent`) beside your game container through a SHA-256 hash-approved plan. When
`gameServer.agent` is absent or `enabled: false`, nothing is installed and no game-server agent
runs.

## Where it runs

`gameServer.agent.enabled: true` is supported only on persistent Linux servers managed with Docker
Compose:

- a cloud VPS OpsCrew creates (Hetzner Cloud, DigitalOcean, Contabo, etc.);
- a [server you already own](own-server.md).

It is refused on serverless targets (`cloudflare-workers`, `github-pages`), shared hosting
accounts (`hosting`), managed cloud targets (`aws`, `azure`, `gcp`), Portainer (`portainer`),
`localhost`, and preview environments. Setting `enabled: false` is accepted anywhere and removes
any previously installed game-server agent cleanly on the next deploy.

## What the agent can do (target-enforced bounds)

Every bound is declared explicitly in `opscrew/plan.yaml` and rendered into a read-only manifest
(`game-agent.bounds.json`, mounted `:ro` inside `opscrew-game-agent`):

- **`allowedActions`** (non-empty subset):
  - `start`, `stop`, `restart`, `status`
  - `console-stream`, `console-command`
  - `config-edit` (requires non-empty `writableConfigs`)
  - `world-backup` (requires `worldDir` and `backupLimits`)
  - `game-update` (requires `worldDir`, `updateLimits` with `requireBackupFirst: true`, and
    `backupLimits`)
- **`dataDir`** (default `game-data`): a single relative folder shared between the game service
  (`app`) and `opscrew-game-agent` at `/game-data`. All file writes stay confined inside
  `/game-data` using `O_NOFOLLOW`, `realpath` containment checks, and atomic temp-file renames.
- **`writableConfigs`**: relative paths inside `dataDir` and exact allowlisted non-secret key names
  (such as `motd`, `difficulty`, `max-players`). Absolute paths, `..` traversal, Compose `$`
  interpolation, `.env`/`*.env`, keys/certificates (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`,
  `id_rsa`, `id_ed25519`, `authorized_keys`), `.netrc`, `.git/`, `secrets/`, `opscrew/*`, and
  secret-shaped key names (`PASSWORD`, `PASS`, `PW`, `PWD`, `SECRET`, `TOKEN`, `KEY`, `AUTH`,
  `CREDENTIAL`, `PRIVATE`, `SALT`, `WEBHOOK`, `DSN`, `COOKIE`, `SESSION`, `CERT`, or any name part
  ending in `PASS` or `PW`) are blocked by both `@opscrew/plan-schema` and `@opscrew/secops`.
- **`worldDir` and `backupLimits`**: `world-backup` copies `worldDir` into a new timestamped
  archive inside `backupLimits.dir` after checking `minFreeDiskMb`, and prunes only oldest archives
  inside `backupLimits.dir` above `maxCount`. `backupLimits.dir` is forbidden from overlapping
  `worldDir` or any `writableConfigs` path so pruning can never delete live world or config data.
- **`updateLimits`**: `game-update` requires `requireBackupFirst: true`, `minIntervalSeconds`
  (default `300`), and `minFreeDiskMb` (default `1024`). Every update takes a `world-backup` first,
  aborts without updating if the backup fails, restarts the single game container through the
  scoped Docker proxy so the container's own entrypoint performs the update, and records
  `backupId`, `buildBefore`, and `buildAfter` in the audit log.

At startup, `opscrew-game-agent` verifies the SHA-256 digest of `/etc/opscrew/game-agent.bounds.json`
against `OPSCREW_GAME_BOUNDS_SHA256` from the hash-approved Compose plan and refuses to start if
the manifest was altered out of band.

## Outbound-only transport, scoped proxy, and redaction

- **Zero inbound listening ports:** `opscrew-game-agent` runs on its own isolated bridge network
  (`game-agent`) and opens one outbound `wss://` WebSocket authenticated by a per-environment
  bearer token in `game-agent.env` (delivered with `umask 077` over stdin).
- **No raw Docker socket:** only `opscrew-game-agent-proxy` (running with `network_mode: none`)
  connects to `/var/run/docker.sock`. Its Caddyfile allows only the single approved game container
  (`<project>-app-1`) and only the HTTP methods matching `allowedActions`. Container listing
  (`GET /containers/json`), `exec`, `create`, `delete`, images, volumes, networks, and all other
  containers return `403`.
- **No `.env` or SSH key mounts:** `opscrew-game-agent` never mounts `.env`, `app.env`,
  `agent.env`, or SSH keys. To redact secrets before emitting any console line, reply, or audit
  entry, the agent loads secret values in memory from the single game container's inspected
  `Config.Env` plus its own bearer token and masks them alongside built-in secret patterns.
- **Redacted audit log:** every accepted or refused request is appended as a redacted JSONL line to
  `<appDir>/game-agent.audit.jsonl` using `O_APPEND | O_NOFOLLOW`.

## What stays outside the standing approval

Everything beyond the declared day-to-day actions still requires a full
`plan -> policy -> SHA-256 approval -> apply` cycle:

- creating, resizing, or destroying servers;
- opening or closing firewall ports;
- changing DNS records or reverse-proxy configuration;
- installing, upgrading, or removing `opscrew-game-agent`, or changing any bound in
  `game-agent.bounds.json` (which changes its SHA-256 digest);
- restoring a backup over live world data or wiping world data (requires `allowDestroy` and typed
  confirmation);
- modifying `app.env` or any secret value.

## Who on the server can exceed these bounds

The game-server action agent's bearer token is scoped to one app and one environment, so a leaked
token can trigger only the approved actions within the target's read-only bounds manifest.

However, **anything with `root` on the server, access to the `deploy` user, or access to the Docker
daemon—including a self-hosted deploy runner running repository code in the `docker` group on that
server—can alter the bounds manifest or the game container directly and exceed these bounds.**
Anyone who can merge changes into the repository's deploy workflow can also update the files pushed
on deploy unless branch protection and review gates require a newly hash-approved plan.
