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

`gameServer.agent.enabled: true` is supported only on persistent single-container Linux servers
managed with Docker Compose (`deploy.strategy: "recreate"`, without `scaling` or extra
`app.servers`):

- any supported cloud VPS provider (see the [guide index](index.md) for the current provider list);
- a [server you already own](own-server.md).

It is refused on serverless targets (`cloudflare-workers`, `github-pages`), shared hosting
accounts (`hosting`), managed cloud targets (`aws`, `azure`, `gcp`), Portainer (`portainer`),
`localhost`, and preview environments. Setting `enabled: false` is accepted anywhere and removes
both the agent containers and the root-owned host bounds manifest cleanly.

## What the agent can do (target-enforced bounds)

Every bound is declared explicitly in `opscrew/plan.yaml` and installed by a SHA-256 hash-approved
host plan to a root-owned manifest at `/etc/opscrew/game-agent/<app>/bounds.json` (`root:root`,
mode `0644`, mounted `:ro` inside `opscrew-game-agent` with `create_host_path: false`). The CI
deploy workflow never uploads or modifies the bounds manifest, so changing any bound in the manifest
requires a fresh SHA-256 hash-approved host plan (the agent script `game-agent/game-agent.mjs` and
scoped proxy `game-agent/Caddyfile` ship with each deploy from the repository).

- **`allowedActions`** (non-empty subset):
  - `start`, `stop`, `restart`, `status`
  - `console-stream` (bounded redacted tail of container stdout/stderr logs, 1–500 lines)
  - `console-command` (single printable non-empty line up to 256 characters written to the game
    container's attached stdin, audited with redaction)
  - `config-edit` (requires non-empty `writableConfigs`)
  - `world-backup` (requires `worldDir` and `backupLimits`)
  - `game-update` (requires `worldDir`, `updateLimits` with `requireBackupFirst: true`, and
    `backupLimits`)
- **`dataDir`** (default `data`): a relative folder mounted under the fixed prefix
  `./game-data/<dataDir>:/game-data` on both the game service (`app`) and `opscrew-game-agent`
  (mounted `:ro` in `opscrew-game-agent` when `config-edit` is not allowed). Reserved runtime
  folder names (`game-agent`, `agent`, `edge`, `services`, `tls`, `opscrew`, `game-backups`,
  `backups`, `crontab`, `compose.yaml`) are blocked. All file reads and edits stay confined inside
  `/game-data` using `O_NOFOLLOW`, `realpath` containment checks, preserved POSIX file modes, and
  atomic temp-file renames.
- **`writableConfigs`**: relative paths inside `dataDir` with a flat `key=value` extension
  (`.properties`, `.ini`, `.cfg`, `.conf`, or `.txt`) and exact allowlisted non-secret key names
  (such as `motd`, `difficulty`, `max-players`). Structured formats (`.json`, `.yaml`, `.toml`,
  `.xml`), absolute paths, `..` traversal, Compose `$` interpolation, `.env`/`*.env`,
  keys/certificates (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `id_rsa`, `id_ed25519`,
  `authorized_keys`), `.netrc`, `.git/`, `secrets/`, `opscrew/*`, and secret-shaped key names
  (`PASSWORD`, `PASS`, `PW`, `PWD`, `SECRET`, `TOKEN`, `KEY`, `AUTH`, `CREDENTIAL`, `PRIVATE`,
  `SALT`, `WEBHOOK`, `DSN`, `COOKIE`, `SESSION`, `CERT`, or any name part ending in `PASS` or `PW`)
  are blocked by both `@opscrew/plan-schema` and `@opscrew/secops`.
- **`worldDir` and `backupLimits`**: backups are stored in an isolated sibling host folder
  `./game-backups/<backupLimits.dir>` mounted at `/game-backups` inside `opscrew-game-agent` alone
  (never mounted in `app`). `world-backup` copies `/game-data/<worldDir>` into a timestamped folder
  inside `/game-backups` after checking `minFreeDiskMb`, and prunes only the oldest `world-*`
  folders above `maxCount`.
- **`updateLimits`**: `game-update` requires `requireBackupFirst: true`, `minIntervalSeconds`
  (default `300`), `minFreeDiskMb` (default `1024`), and an optional `buildMarkerPath` inside
  `dataDir`. Concurrent updates are serialized with an in-flight lock. Each update stops the single
  game container so world files are quiescent, takes a `world-backup` (restarting and aborting if
  the backup fails), starts the container so its entrypoint applies the update, and records
  `backupId`, `buildBefore`, and `buildAfter` (from `buildMarkerPath` or `<image>@<startedAt>`) in
  the audit log.

At startup, `opscrew-game-agent` fails closed if `OPSCREW_GAME_BOUNDS_SHA256` is missing,
malformed, or does not match the SHA-256 digest of `/etc/opscrew/game-agent.bounds.json`.

## Outbound-only transport, scoped proxy, and redaction

- **Zero inbound listening ports:** `opscrew-game-agent` runs on its own isolated bridge network
  (`game-agent`) and opens one outbound `wss://` WebSocket (refusing `ws://`) authenticated by a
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
  the agent's runtime script `game-agent/game-agent.mjs` and proxy `game-agent/Caddyfile` ship with
  each deploy);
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
and uploads `game-agent/game-agent.mjs` and `game-agent/Caddyfile`) can alter the agent, proxy, or
game container directly and exceed these bounds.**
