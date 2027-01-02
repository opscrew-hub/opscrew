# Declaring your app: `opscrew/declared.yaml`

By default, `npx opscrew analyze` inspects your repository to discover your app's port, health
route, environment variables, builder, workers, cron jobs, services and storage. When you already
know those facts, or when a tool or template generates an app definition for you, write them in
`opscrew/declared.yaml`.

OpsCrew reads the file during `analyze`, `interview` and `design`. It uses every value you
declared, lets detection fill what you left out, and prints one line for each detected value the
file overrode.

## Where the file lives

- **Primary app:** `opscrew/declared.yaml`
- **A further app** in a repository with [several apps](several-apps.md): `opscrew/apps/<key>/declared.yaml`

All [environments](environments.md) of an app share its `declared.yaml`, just as they share
`architecture.json`. Commit it with the rest of `opscrew/` so every re-design produces the same
plan.

## Example

```yaml
schemaVersion: 1

app:
  port: 8080
  healthPath: /healthz
  buildContext: .
  releaseCommand: npm run migrate
  memoryMb: 512
  maxBodyMb: 25
  env:
    - name: APP_MODE
      optional: true
    - name: WEBHOOK_SIGNING_KEY
      secret: true
  build:
    builder: railpack
    runtime:
      language: node
      version: "22"
    probe: bash

processes:
  workers:
    - name: mailer
      command: node dist/mailer.js
      count: 1
      memoryMb: 256
  cron:
    - name: cleanup
      schedule: "@daily"
      command: node dist/cleanup.js

services:
  - kind: postgres
    memoryMb: 512
  - kind: valkey
    name: cache
    options:
      mode: cache

storage:
  files:
    dir: uploads
```

## Every field

Only `schemaVersion: 1` is required. Every other field is optional and uses the same type and
validation rules as `opscrew/plan.yaml`.

### `app`

| Field | What it declares |
|---|---|
| `app.port` | Port the app listens on in its container. Declaring it skips the `port-config` code change. |
| `app.healthPath` | HTTP route that answers when the app is healthy (for example `/healthz`). Declaring it skips the `health-endpoint` code change. |
| `app.healthCheck` | Health check for an [app without a web process](apps-without-web.md): `{ kind: "process" }`, `{ kind: "command", command: "...", startPeriodSeconds?: 0..900 }` (default `startPeriodSeconds`: `60`) or `{ kind: "linuxgsm", installSeconds?: 300..7200 }` (default `installSeconds`: `1800`) for [a game on LinuxGSM's image](apps-without-web.md#a-game-on-linuxgsms-image). Replaces `app.port`, `app.healthPath` and `app.maxBodyMb` (cannot be combined with them). **Never put secrets in `command`.** |
| `app.healthTimeoutSeconds` | The longest a new version may take to pass its health check, 60 to 900 seconds, for an [app that starts slowly](zero-downtime.md#an-app-that-starts-slowly) (default: `60`, or `120` for a PHP app and with `healthCheck: { kind: linuxgsm }`, where it is how long the game may be down while LinuxGSM does nothing). Design copies it into `deploy.healthTimeoutSeconds` in `plan.yaml`; a value set there by hand stays while `declared.yaml` sets none. |
| `app.releaseTimeoutMinutes` | The longest `app.releaseCommand` may take, 5 to 300 minutes, for a [migration that needs longer](when-a-deploy-fails.md#a-release-command-that-needs-longer) (default: `60`, or `20` in your Portainer; at most `120` there and with GitLab, Forgejo or Gitea; at most, and by default, `45` on Amazon EKS, Google GKE and Azure AKS). Design copies it into `deploy.releaseTimeoutMinutes` in `plan.yaml`; a value set there by hand stays while `declared.yaml` sets none. |
| `app.single` | Set `true` when the web process must never run twice at once (for example an exclusive file lock or an in-process scheduler). Forces `deploy.strategy: recreate` (old container stopped before the new one starts), refuses extra web servers, load balancers, canaries, autoscaling, managed cloud computes that can overlap copies, hosting accounts and site hosts, and cannot be combined with `app.healthCheck`. See [An app whose web process must never run twice](zero-downtime.md#an-app-whose-web-process-must-never-run-twice-appsingle). |
| `app.streaming` | Set `true` when the app's answers never end, such as a radio stream. The policy checks then refuse a proxy, CDN or tunnel in front of the app. See [An app that streams](security.md#an-app-that-streams). |
| `app.buildContext` | Repository-relative folder the image is built from. |
| `app.dockerfile` | Repository-relative path to your own Dockerfile. |
| `app.releaseCommand` | Command run before each new version takes traffic (for example database migrations). |
| `app.dependsOn` | Names of the [companions](companions.md#a-release-command-that-needs-a-companion) the release command needs, for example the app's own database: they are up and healthy before it runs. Only companions this file or the plan declares; refused on targets without companions. |
| `app.memoryMb` | Memory limit of the web process, in MB. |
| `app.maxBodyMb` | Largest request body the reverse proxy accepts, in MB. |
| `app.capAdd` | Linux capabilities added back to the app's container after `cap_drop: [ALL]`, for an image that starts as root and drops to its own user (gosu, s6-overlay, LinuxGSM). Only the [companions'](companions.md) allowlist: `CHOWN`, `SETUID`, `SETGID`, `DAC_OVERRIDE`, `NET_BIND_SERVICE`, `FOWNER`, `FSETID`, `KILL`, each once; never `SYS_ADMIN`, `NET_ADMIN` or `ALL`. `no-new-privileges` stays. Design copies it into `plan.yaml`, where it is shown and approved with the plan; a value set by hand in `plan.yaml` stays while `declared.yaml` sets none. |
| `app.env[]` | Variables the app reads: `name` (required), plus optional `secret`, `optional`, `buildArg` and `buildSecret` (a secret [the build reads](builders.md#a-secret-the-build-reads), only with `secret: true`). Names only. **Never put secret values here.** |
| `app.build.builder` | Image builder: `generated-dockerfile`, `own-dockerfile`, `buildpacks` or `railpack`. Treated as your own choice (`chosen: user`) and checked against what that builder supports. |
| `app.build.runtime` | Runtime `{ language, version }` handed to the builder. |
| `app.build.probe` | Tool inside the image used to probe `healthPath`: `node`, `python`, `ruby`, `php`, `wget`, `bash` or `none`. |

### `processes`

| Field | What it declares |
|---|---|
| `processes.workers[]` | Background workers: `name` and `command` (required), plus optional `count`, `single` (scheduler running one copy), `stopGraceSeconds`, `memoryMb`, `enabled` (`false` turns off a detected worker) and `servers`. |
| `processes.cron[]` | Scheduled jobs: `name`, `schedule` (UTC cron expression or `@daily`, `@hourly`, ...), either `command` or `route` (GET with generated `CRON_SECRET`), and optional `enabled`. |

### `services[]`

Each entry declares a backing service OpsCrew runs for the app (see [Components](components.md)):

| Field | What it declares |
|---|---|
| `kind` | Catalog kind (`postgres`, `mysql`, `mariadb`, `mongodb`, `valkey`, `redis`, `dragonfly`, `rabbitmq`, `nats`, `kafka`, `redpanda`, `garage`, `opensearch`, `elasticsearch`, `meilisearch`, `typesense`, `clickhouse`, `neo4j`). |
| `name` | Compose service and data folder name (optional; defaults to `db` for PostgreSQL, or the mode or kind). |
| `options` | Kind-specific settings (for example `{ mode: "cache" }` on Valkey, or PostgreSQL extensions and pooler). |
| `enabled` | Set `false` to turn off a service detection found while keeping its entry. |
| `memoryMb` | Memory limit in MB (optional; defaults to the catalog minimum). |
| `server` | Extra server name when placing the service on a [server of its own](split-placement.md). |
| `variables` | Map connection fields (`url`, `host`, `port`, `database`, `user`, `password`, `replicaUrl`, `replicaHost`, `replicaPort`) to app-specific environment variable names (see below). |

Service `version`, `reason`, `licence`, `variable` and `replica` are filled by design from the
catalog and are not declared here.

#### Mapping service settings to app-specific variable names (`services[].variables`)

By default, OpsCrew hands a database or cache to your app under its standard variable names
(`DATABASE_URL`, `REDIS_URL`, and `DB_HOST` / `DB_PORT` / `DB_DATABASE` / `DB_USERNAME` /
`DB_PASSWORD` when your app reads them). Packaged and self-hosted apps often expect their own
prefixes instead — such as `WORDPRESS_DB_*`, `DB_POSTGRESDB_*` and `QUEUE_BULL_REDIS_*` (n8n), or
`KC_DB_URL_HOST` / `KC_DB_URL_PORT` / `KC_DB_URL_DATABASE` / `KC_DB_USERNAME` / `KC_DB_PASSWORD`
(Keycloak; Keycloak's `KC_DB_URL` takes a JDBC URL, so use its split `KC_DB_URL_*` fields).

Declare `variables` on the service (in `opscrew/declared.yaml` or directly in `opscrew/plan.yaml`)
to emit those exact names automatically:

```yaml
services:
  - kind: postgres
    name: db
    variables:
      host: DB_POSTGRESDB_HOST
      port: DB_POSTGRESDB_PORT
      database: DB_POSTGRESDB_DATABASE
      user: DB_POSTGRESDB_USER
      password: DB_POSTGRESDB_PASSWORD
  - kind: valkey
    name: queue
    options:
      mode: queue
    variables:
      host: QUEUE_BULL_REDIS_HOST
      port: QUEUE_BULL_REDIS_PORT
      password: QUEUE_BULL_REDIS_PASSWORD
```

Supported fields by service kind:

- **PostgreSQL:** `url`, `host`, `port`, `database`, `user`, `password`, `replicaUrl`, `replicaHost`, `replicaPort` (replica fields are emitted when a read replica is configured).
- **MySQL / MariaDB:** `url`, `host`, `port`, `database`, `user`, `password`.
- **Valkey / Redis / Dragonfly:** `url`, `host`, `port`, `password`.

When `variables` is set on a service, OpsCrew writes all mapped variable names alongside the
service's conventional names (with `variables` taking ownership of its declared names so earlier
services never shadow them), marks them as `derived` so provision never prompts for them, redacts
`url`, `password` and `replicaUrl` as secrets while keeping non-secret fields (`host`, `port`,
`database`, `user`) readable, and updates them cleanly across PostgreSQL's separate `app_owner` /
`app_runtime` logins, PgBouncer, extra servers, Portainer, and `opscrew rotate`. Client-exposed
prefixes (`NEXT_PUBLIC_`, `VITE_`, etc.) and `OPSCREW_*` / `COMPOSE_*` names are refused.

The mapping owns its name, so you can map a name your app already lists, for example in
`.env.example`: design marks it `derived` instead of asking you for it. If you gave that variable a
value before, design says that the service's value replaces it at the next provision. The replica
fields own their names only once the database has a read replica.

A variable has one value, so design stops, at its options already, and names both places when a
mapped name would get two:

- you also declare it under `app.env` in `opscrew/declared.yaml`: remove it there, since OpsCrew
  fills it;
- two services map it;
- OpsCrew generates that variable itself, such as Laravel's `APP_KEY` or `CRON_SECRET`.

### `storage`

| Field | What it declares |
|---|---|
| `storage.sqlite.dir` | Folder kept on a persistent volume for a SQLite database (forces the `recreate` deploy strategy). |
| `storage.files.dir` | Persistent folder kept across deploys for files the app writes. |
| `storage.files.snapshot` | How a snapshot copies that folder: `live` (while the app runs), `stopped` (for a database's files) or `none`. See [Folders a database writes to](snapshots.md#folders-a-database-writes-to). |
| `storage.volumes` | List of 1–16 named persistent volumes (`{ name, dir, purpose?, snapshot? }`), each mounted on its own collision-free Docker volume (`vol_<name>`). |

When you declare `storage.sqlite.dir`, OpsCrew mounts that folder on a persistent volume. On a
Laravel or Prisma app, `DB_DATABASE` or `DATABASE_URL` still points into your declared folder so
the database stays on the volume instead of inside the image. OpsCrew still checks that the folder
holds no application files (such as Laravel's `database/` migrations folder) and refuses plainly if
a volume mount would hide them.

When an app persists data across several folders — for example a document manager or self-hosted
suite with separate `data`, `media`, and `export` folders — declare them under `storage.volumes`
(either in `opscrew/declared.yaml` or directly in `opscrew/plan.yaml`):

```yaml
storage:
  volumes:
    - name: media
      dir: storage/media
      purpose: User uploads and generated thumbnails
    - name: export
      dir: storage/export
      purpose: Scheduled exports
```

Key rules for `storage.volumes`:

- **Names and keys:** each `name` is 1–31 lower-case letters, digits, or hyphens starting with a
  letter (`sqlite` and `files` are reserved). OpsCrew mounts each volume on the Compose/Portainer
  volume key `vol_<name>` (hyphens turned into underscores), scoped to the app's Compose project so
  multiple apps sharing a server never collide.
- **Paths and builders:** relative paths live under the app's working directory; absolute paths
  (such as `/var/vmail`) require `app.build.builder: own-dockerfile` with an absolute `WORKDIR`.
  Duplicate, nested, or overlapping paths across `storage.sqlite`, `storage.files`, and
  `storage.volumes` — or paths equal to or containing `WORKDIR` — are refused.
- **Targets, `localhost`, and previews:** supported on cloud servers, [your own server](own-server.md),
  [Portainer](portainer-target.md), [localhost](localhost.md), and [preview environments](previews.md)
  (each pull request gets its own isolated volumes). Refused on serverless/static hosts, shared
  hosting accounts, multi-server copies, and autoscaling.
- **Snapshots, drills, and moves:** `opscrew snapshot` archives each volume under
  `volumes/<name>.tar.gz` alongside `files.tar` and `sqlite.tar`, `opscrew restore --drill` verifies
  every entry in an isolated copy, and `opscrew retarget` copies every volume into the new target.
  `snapshot: stopped` stops the containers that use a volume while a snapshot copies it, for a
  database's files; `snapshot: none` leaves the volume out of every snapshot. See
  [Folders a database writes to](snapshots.md#folders-a-database-writes-to).

To run additional digest-pinned container images beside your app (sharing these volumes or exposing
their own ports), declare `companions` in `opscrew/declared.yaml` — see
[Companion services (multi-container apps)](companions.md).

### `game`

To connect an existing native LinuxGSM game to the dashboard or set up a new one, declare
its launcher and the actions the dashboard may request. Use a dedicated Linux server and
GitHub Actions. This example grants status and lifecycle controls only.

```yaml
schemaVersion: 1
game:
  runtime: linuxgsm
  linuxgsm:
    serverScript: valheimserver
  agent:
    enabled: true
    allowedActions: [status, start, stop, restart]
```

Run `opscrew design` and review `gameServer.agent` in the generated plan. List each action
explicitly. You can grant just `status` for read-only access. Add `console-stream` to read the
console or `console-command` to send commands through LinuxGSM's tmux session. The native
agent uses `console: linuxgsm` by default. For the games OpsCrew sets RCON up for, it also takes
`console: rcon` with `rcon` (see [RCON on bare metal](game-server-agent.md#rcon-on-bare-metal)). For
`config-edit`, specify the exact files and keys in
`writableConfigs`. Both `world-backup` and `game-update` require `worldDir` and `backupLimits`.
Updates also require `updateLimits` with `requireBackupFirst: true`.

Declaring `game.agent` replaces all prior bounds, so include every action you want to keep.
Omitting it keeps the existing plan's choice. A fresh plan has no agent by default.
Set `game.agent` to `{ enabled: false }` and rerun design to remove it. Installing, changing or
removing the agent requires approval of the resulting host plan by its SHA-256 hash. Root,
anyone who can change the service, sudo rules or bounds, and users with equivalent access
(including a deploy user in the Docker group) can exceed those limits. Keep dashboard
credentials out of the declaration. See [Game server action agent](game-server-agent.md).

To let the dashboard edit some config files without declaring the whole agent, set
`game.writableConfigs` instead. It takes the same entries as `game.agent.writableConfigs`:

```yaml
schemaVersion: 1
game:
  runtime: linuxgsm
  linuxgsm:
    serverScript: armarserver
  writableConfigs:
    - path: armarserver_config.json
      format: json
      fields:
        - { pointer: /game/name, type: string, maxLength: 64 }
```

- `opscrew game settings` finds a game's files and settings and writes these entries for you (see
  [Finding a game's settings](game-server-agent.md#finding-a-games-settings-opscrew-game-settings)).
- The list replaces the one in the plan at each design, so a file or field you remove here loses
  its grant. The agent's other settings stay as they are in the plan.
- Listing files also allows `config-edit`. If the plan has no agent, or one that is turned off,
  design creates one that allows only `status` and `config-edit`.
- `writableConfigs: []` removes the list and `config-edit`, and never creates an agent. If
  `config-edit` was the agent's only action, the agent keeps `status`, which only reads.
- Leaving the field out keeps the plan's agent as it is.
- `game.writableConfigs` and `game.agent` can't be set together, not even with
  `game.agent: { enabled: false }`.

For a native game, paths in `game.writableConfigs`, `game.buildMarkerPath` and `game.agent` start in
the game's `serverfiles` folder, so a path that begins with `serverfiles/` is refused. A typed file
with `root: home` starts in the game user's home folder instead: see
[Files in the home folder](game-server-agent.md#files-in-the-home-folder).

| Field | What it declares |
|---|---|
| `game.runtime` | `linuxgsm` for a native game or `docker` for a container. |
| `game.linuxgsm` | Native launcher settings, including the required `serverScript` and the optional [`startScript`](game-server-agent.md#running-a-script-before-each-start-linuxgsmstartscript). |
| `game.agent` | Optional native action agent. Enabling it requires a nonempty list of distinct `allowedActions`. |
| `game.writableConfigs` | Native only, and never beside `game.agent`: the config files and fields the dashboard may change, with the agent's other settings left to the plan. |
| `game.buildMarkerPath` | Relative path inside the game's data folder to the file recording its current build (for example `version.txt`; both `docker` and `linuxgsm`, never beside `game.agent`). A start-up script writes one line: the build. When the plan's action agent allows `game-update`, design writes it into `gameServer.agent.updateLimits.buildMarkerPath` and keeps every other bound; otherwise design notes it is not used and creates nothing. |
| `game.console` | The native agent uses `linuxgsm` for direct tmux access; for RCON on bare metal set `console: rcon` in `game.agent` instead. Docker games can use `attach` (stdin), `linuxgsm` (tmux through the console relay) or `rcon`. |
| `game.rcon` | In Docker: required with `console: rcon`, and used by controls with any console once it has a `dialect`. With `console: linuxgsm`, `commands: true` sends console commands over RCON, so their replies carry the game's answer (see [Answers from a LinuxGSM image](game-server-agent.md#answers-from-a-linuxgsm-image-rconcommands)). Palworld, Conan Exiles and HumanitZ need [`zeroId: true`](game-server-agent.md#palworld-conan-exiles-and-humanitz-rconzeroid). `port` is the port the game listens on for RCON inside its container (TCP, or UDP with `protocol: bercon`), and `passwordVar` the variable the game reads RCON's password from (such as `RCON_PASSWORD`). On bare metal set `game.agent.rcon` instead. See [RCON protocols and game controls](game-server-agent.md#rcon-protocols-and-game-controls-rconprotocol-rcondialect-and-controls). |

When `opscrew/plan.yaml` has `gameServer.agent`, design writes any declared console settings into
`gameServer.agent.console` and `gameServer.agent.rcon` there, replacing the plan's own like every
declared field, so a later change to `game` reaches the plan at the next design (a declared console
without `game.rcon` removes the plan's `rcon`). Console settings alone never enable an agent. See
[How a console command reaches the game](game-server-agent.md#how-a-console-command-reaches-the-game).

RCON's password is OpsCrew's: design adds `passwordVar` to the plan's `app.env` as a generated
secret, so `opscrew provision` generates it once and keeps it. Don't list that variable in
`app.env` here: design refuses a declared app that does, and plan.yaml stays as it was. The exception is
a Docker game with `commands: true`, which may list it with `secret: true` (see
[Answers from a LinuxGSM image](game-server-agent.md#answers-from-a-linuxgsm-image-rconcommands)). For Satisfactory,
design adds it as your own optional secret, because the game makes its console's token itself (see
[Consoles on the game's public port](game-server-agent.md#consoles-on-the-games-public-port)).

```yaml
schemaVersion: 1
game:
  console: rcon
  rcon:
    port: 25575
    passwordVar: RCON_PASSWORD
```

### `security`

One setting, for an app whose own paths hold a name that bots probe for: a file server that serves
`/remote.php/dav/files/ana/site/.env`, or a Git host with a repository named `phpmyadmin-docker`.

```yaml
schemaVersion: 1
security:
  probeRule: root
```

| Field | Meaning |
| --- | --- |
| `security.probeRule` | `root`: the probe rule of the edge in front of the app blocks `/.env`, `/.git`, `/wp-admin`, `/wp-login.php`, `/xmlrpc.php` and `/phpmyadmin` only at the start of the path. Without it, [Cloudflare](cloudflare.md), [Bunny.net](bunny.md) and [CloudFront](aws.md) block them anywhere in the path (`/.git` on Cloudflare only at the start), and [Fastly](fastly.md) and [Gcore](gcore.md) only at the start |

- **The start of the path stays as guarded as before.** A path a server may read as one of the six
  at the root, such as `//.env` or `/a/../.env`, is blocked wherever it was blocked without the
  setting. Behind [Bunny.net](bunny.md) that isn't confirmed for every form: its documentation doesn't
  say whether its rules see the path as it was sent. If they don't, one such as `/a//../.env` gets
  through.
- **What stays blocked below the start.** To be safe, a path with `/../`, a second slash at its start,
  an encoded dot (`%2E`) or a `%` of its own (sent as `%25`) is still checked as a whole. So a file
  `.env` in a folder named `100% done` can't be reached through the edge.
- **No list of paths.** The six are the same for every app; `security.wafCustomRules: false` in
  `opscrew/plan.yaml` turns the whole rule off, and is refused together with this setting.
- **Not for a WordPress site.** Its rule has [a form of its own](php-runtimes.md#the-edges-probe-rule),
  so design refuses the setting there.
- **In the plan too.** Design copies it to `security.probeRule` in `opscrew/plan.yaml` and a later
  design keeps it there. To go back, remove it from both files.
- **Where OpsCrew has no probe rule** (GitHub Pages, a hosting account, Azure, Google Cloud, or a
  site with only a `workers.dev` address), design says the setting is not used. With DNS-only records,
  or on AWS without CloudFront, it says that the setting changes nothing yet, and keeps it in the plan
  for when an edge is in front of the app.

## Precedence and how the phases use it

Precedence is **declared, then detected, then default**, field by field:

1. **`npx opscrew analyze`** validates `opscrew/declared.yaml` up front so mistakes fail early with
   the file name, field path and fix. It still writes pure detected facts to
   `opscrew/architecture.json`.
2. **`npx opscrew interview`** (and the MCP interview tools) lays `declared.yaml` over the detected
   facts before building its questions. It skips questions the file already answers, such as a
   worker's command or whether to keep a hosted service you declared for OpsCrew to run, and asks
   about data criticality when you declare a database.
3. **`npx opscrew design`** applies `declared.yaml` over detection and over edits kept from a
   previous `plan.yaml`. It prints one line for every detected value the file overrode:

   ```text
   Used app.port 8080 from opscrew/declared.yaml; analyze found 3000.
   ```

Key rules:

- **Lists merge by name:** `app.env`, `processes.workers`, `processes.cron` and `services` merge by
  name. A declared entry replaces the detected one of the same name, detected entries you omit stay,
  and `enabled: false` turns a detected entry off.
- **Secrets fail closed:** a variable is kept secret whenever **either** detection (including
  secret-shaped names) **or** `declared.yaml` marks it secret. Setting `secret: false` never unmarks
  a secret variable.
- **Release command and down migrations:** when `declared.yaml` sets `app.releaseCommand`, OpsCrew
  keeps `app.migrations` from the plan whose settings design keeps if its `releaseCommand` matches
  the declared command and it already has `app.migrations` (including hand-written migrations that
  match what detection would propose). Otherwise, it fills `app.migrations` from detection only when
  the declared command matches detection, and omits `app.migrations` when it differs so rollbacks
  never run a mismatched down-migration command.
- **Builder refusals:** if a declared `app.build.builder` cannot build the app, design refuses
  plainly and names `app.build.builder` in `opscrew/declared.yaml`.
- **Removing a field later:** design records nothing extra in `plan.yaml`. On servers, Portainer,
  localhost, server-less targets and hosting accounts, removing a field from `declared.yaml` keeps
  its last value in `opscrew/plan.yaml` as your own edit; to hand it back to detection, remove it
  from `plan.yaml` too and run `npx opscrew design` again. On AWS, Azure and Google Cloud,
  `app.port` and `app.healthPath` go back to detection on the next design run, because those targets
  rebuild both every time. A worker you remove from `declared.yaml` **keeps running on AWS**, as on a
  server: it stays in `processes.workers` of `plan.yaml`, and `design` names the workers it kept so.
  To stop one, remove it there too and run `npx opscrew design` again.

## How different targets handle unused parts

A `declared.yaml` written for an app works across every target without forcing you to edit it for
targets that cannot run every part:

- **Servers, Portainer and localhost:** every field applies (`game` only with the
  [game-server action agent](game-server-agent.md), which runs on a server).
- **Server-less targets** ([Cloudflare hosting](cloudflare-hosting.md),
  [GitHub Pages](github-pages.md)): `processes`, `services`, `storage`, `companions`, `game` and
  server-only `app` fields (`dockerfile`, `releaseCommand`, `memoryMb`, `maxBodyMb`, `capAdd`,
  `streaming`, `build`) are reported as not used there instead of being refused. On static sites
  (GitHub Pages and static Cloudflare hosting), `app.port` and `app.healthPath` are also reported as
  not used.
- **Hosting accounts** ([cPanel, Plesk, DirectAdmin or SFTP](hosting-accounts.md)): `processes`,
  `services`, `companions`, `game` and image-only `app` fields (`capAdd` among them) are
  reported as not used; `storage` and `releaseCommand` still apply.
- **Managed clouds** ([AWS](aws.md), [Azure](azure.md), [Google Cloud](gcp.md)): `app.port`,
  `app.healthPath`, `app.streaming`, `app.releaseCommand`, `app.env` and the PHP fields of
  `app.build` apply (`design` refuses a release command where the chosen compute can't run one). So do
  `processes.workers` on AWS
  and the PostgreSQL extensions of `services` on Azure. All other fields are reported as not used
  there.

`app.healthCheck` and `app.single` are never dropped as "not used": on any target or compute that
cannot keep their promise (site hosts, hosting accounts, and managed cloud computes other than
single-server Compose), `design` refuses plainly instead of silently ignoring them.

## What cannot be declared

`opscrew/declared.yaml` describes the app itself, never where or how it is deployed. Fields that
only design sets (such as `target`, `dns`, `cicd`, `cost`, `deploy`, `observability`,
the rest of `security`, `app.name`, `app.migrations` or `services[].version`) are refused with a plain message telling you
to remove them. Environment variable **values** never belong in `declared.yaml`; pass them through
`.env` or your secret store during `opscrew provision`.

## Validating with JSON Schema

Tools and editors can validate `opscrew/declared.yaml` without running OpsCrew using the generated
JSON Schema committed beside `plan.schema.json`:

- [`packages/plan-schema/schemas/declared.schema.json`](../../packages/plan-schema/schemas/declared.schema.json)
