# Companion services (multi-container apps)

Some self-hosted applications run several containers from distinct images beside the main app — for
example an email suite (`postfix`, `dovecot`, `rspamd`, `clamd`), a photo manager with a machine
learning sidecar (`immich-machine-learning`), or a document manager with conversion engines
(`gotenberg`, `tika`).

Declare up to 24 companion containers under `companions` in
[`opscrew/declared.yaml`](declared-app.md) or directly in `opscrew/plan.yaml`. OpsCrew renders them
inside the app's Compose project or Portainer stack with the same hardening, memory accounting,
secret separation, firewall rules, and day-2 lifecycle checks as the rest of your deployment.

## Declaring companions

```yaml
# opscrew/declared.yaml
schemaVersion: 1
storage:
  volumes:
    - name: vmail
      dir: vmail
      purpose: Mailboxes shared by webmail, Postfix, and Dovecot
    - name: dkim
      dir: dkim
      purpose: DKIM signing keys

companions:
  - name: rspamd
    image:
      repository: mailcow/rspamd
      tag: "1.99"
      digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    memoryMb: 256
    user: "1000:1000"
    readOnlyRoot: true
    tmpfs:
      - /tmp
      - /run
    env:
      LOG_LEVEL: info
    healthCheck:
      command: ["CMD", "rspamadm", "control", "stat"]

  - name: postfix
    image:
      repository: mailcow/postfix
      tag: "1.76"
      digest: "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
    memoryMb: 256
    entrypoint: ["/usr/local/bin/start.sh"]
    command: ["postfix", "start-fg"]
    env:
      MYHOSTNAME: mail.example.com
    envFrom:
      - MAIL_RELAY_PASS
    volumes:
      - volume: vmail
        target: /var/vmail
      - volume: dkim
        target: /etc/dkim
        readOnly: true
    dependsOn:
      - db
      - rspamd
    publicPorts:
      - port: 25
        protocol: tcp
        purpose: SMTP
      - port: 587
        protocol: tcp
        purpose: Submission
    capAdd:
      - NET_BIND_SERVICE
```

## Rules and security guarantees

- **Immutable digest pinning:** every companion image must specify `repository`, `tag`, and a
  `sha256:<64 hex digits>` `digest`. Floating tags without a digest are refused.
- **No secrets in `plan.yaml` or Git:** `companions[].env` accepts non-secret configuration only;
  keys matching secret patterns (`*_SECRET`, `*_PASSWORD`, `*_TOKEN`, `*_API_KEY`, `DATABASE_URL`,
  and similar) and reserved keys (`OPSCREW_*`, `COMPOSE_*`, `DOCKER_HOST`, `LD_PRELOAD`,
  `LD_LIBRARY_PATH`, `PATH`) are refused. Pass secret values via `envFrom` referencing declared
  `app.env` entries stored with `opscrew values set`.
  - Companions without `envFrom` receive no secret env file at all.
  - Every companion with `envFrom` receives **only** the variables it lists on every target — never
    the rest of `app.env`: on servers and `localhost`, OpsCrew writes a per-companion `0600`
    `companion-<name>.env` file holding only those keys (updated on deploy and `opscrew rotate`,
    which recreates only companions with `envFrom`); on Portainer, each companion receives only the
    explicit `${VAR}` references listed in its `envFrom`.
- **Hardened by default:** every companion runs with `security_opt: ["no-new-privileges:true"]`,
  `cap_drop: ["ALL"]`, bounded `json-file` logs (`10m`, 3 files), explicit `mem_limit` /
  `memswap_limit`, `restart: unless-stopped`, and only the app's isolated Docker network.
  `privileged`, `network_mode: host`, `pid: host`, and `/var/run/docker.sock` mounts are impossible.
- **Allowlisted capabilities and `user`:** if an image needs minimal Linux capabilities (for
  example binding port 25 or adjusting ownership at boot), `capAdd` accepts only the allowlist
  `CHOWN`, `SETUID`, `SETGID`, `DAC_OVERRIDE`, `NET_BIND_SERVICE`, `FOWNER`, `FSETID`, and `KILL`.
  Use numeric `user` (such as `"1000:1000"`) when you want a companion to run as a specific non-root
  UID/GID to match files on shared `storage.volumes`. Note that granting `DAC_OVERRIDE` lets a root
  companion bypass file ownership and permission checks on any volume mounted read-write, so prefer
  setting `user` or mounting shared volumes `readOnly: true` whenever possible.
- **Exec-form commands and health checks:** `entrypoint`, `command`, and `healthCheck.command` must
  be exec-form `string[]` argument lists (never shell strings or `CMD-SHELL`).
- **Shared volumes:** `volumes` entries reference named volumes declared in
  [`storage.volumes`](declared-app.md#storage) and mount them at safe absolute container paths (no
  `..`, never `/`, `/etc`, `/proc`, `/sys`, `/dev`, `/var/run`, or `/run/docker.sock`).
- **Acyclic dependencies:** `dependsOn` may name enabled backing services (`services`) or other
  enabled `companions`. Cycles and references to disabled components are refused.
- **Public ports:** companions on a cloud server or [your own server](own-server.md) may declare
  [`publicPorts`](public-ports.md). OpsCrew checks global uniqueness across `app.publicPorts`, all
  companions, SSH, web ports, and WireGuard (up to 32 ports total), switches `deploy.strategy` to
  `recreate`, and opens the combined ports across every cloud provider firewall, on-server
  `nftables`, and own-server `ufw`.

## An app that brings its own database

Many images come with a compose file that runs their own [PostgreSQL](https://www.postgresql.org/), MySQL or Redis. One of OpsCrew's
own [components](components.md) is the better choice when the app takes a database address: a
snapshot dumps it while it runs. When the app needs its own image, declare it as a companion:

```yaml
storage:
  volumes:
    - name: pgdata
      dir: pgdata
      purpose: The database's files
      snapshot: stopped
    - name: thumbnails
      dir: thumbnails
      purpose: Made again when they are missing
      snapshot: none

companions:
  - name: database
    image:
      repository: postgres
      tag: "17-bookworm"
      digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    memoryMb: 512
    shmSizeMb: 256
    user: "999:999"
    env:
      PGDATA: /data/pg
    envFrom:
      - POSTGRES_PASSWORD
    volumes:
      - volume: pgdata
        target: /data
    healthCheck:
      command: ["pg_isready", "-h", "127.0.0.1", "-U", "postgres"]
```

- **`storage.volumes[].snapshot`** says how a [snapshot](snapshots.md#folders-a-database-writes-to)
  copies the folder: `live` (the default), `stopped`, or `none`. Copying a database's files while
  it writes can give a copy that doesn't open, so use `stopped` for them. `npx opscrew design` and
  `npx opscrew advise` name a companion that is a known database server and whose folder is copied
  `live`.
- **`companions[].shmSizeMb`** is the companion's shared memory (`/dev/shm`, Compose's
  `shm_size`), from 64 to 4096 and at most its `memoryMb`, because it counts toward the
  container's memory. Without it Docker gives 64 MB, too little for some PostgreSQL queries.
- **A new folder gets the companion's user.** Docker makes a new folder for root, so a companion
  with a `user` could not write to it. Before the companions start, OpsCrew gives each folder that
  is still **empty** the `user` of the companion that mounts it read-write (a database's first).
  A folder with anything in it never changes its owner, nor does an empty one that the app's image
  gave to another user than root, unless the companion is a known database server.
- **Slow first starts:** when the app waits for its database or its migrations longer than a
  minute, give each new version more time with
  [`deploy.healthTimeoutSeconds`](zero-downtime.md#an-app-that-starts-slowly).

### A release command that needs a companion

A deploy runs `app.releaseCommand` before it starts or updates the companions. On a first deploy the
app's own database isn't there yet, so a migration would fail. Name the companions the command needs:

```yaml
app:
  releaseCommand: npm run migrate
  dependsOn:
    - database
```

- **Before the command,** these companions, and the ones they depend on themselves, are up and
  healthy (one without a `healthCheck`: running). OpsCrew starts only those that are missing or
  stopped. One that already runs stays as it is: if you changed it, for example to a new image, it is
  replaced after the command, as without this setting.
- **When one isn't up in time,** the deploy stops before the command, names it, and the previous
  version goes on.
- **When the command fails,** the previous version goes on, and the companions go on running, also
  after a first deploy. The next deploy uses them. Those that no finished deploy has started yet are
  made again when you changed them, so a fix to a wrong setting takes effect.
- **When the command needs the changed companion,** for example a newer version of the database,
  deploy the companion's change first, then the migration.
- **On Portainer,** Compose updates the whole stack at once: a companion you changed is replaced
  before the command, and so is the app's container, which then waits for the command. The app is
  down meanwhile. When the command fails, OpsCrew writes the previous version back, and that one
  starts again.
- **On a [Docker Swarm](docker-swarm.md#migrations-and-one-time-setups),** in your Portainer or your
  own, a companion that a version uses stays as it is until the command is done, as on a server. The
  missing ones start together, not one after the other: Swarm starts one again that needs another
  until that one is up.
- **Without `app.releaseCommand`** the setting changes nothing: the companions are always up before
  the new version starts on a server and on your computer. On Portainer the app itself does not wait
  for them.

### Giving a companion another name

Two companions that write to one folder must never run at the same time: two database servers on one
folder damage its data. That can happen when you rename a companion that keeps its folder, or when
two companions swap folders.

- **On a server and on your computer,** the deploy first stops the old one, then starts the new one.
  The app has no database for that moment. When the deploy fails, OpsCrew stops the new one and
  starts the old one again.
- **After such a failed deploy,** the old companion still uses the folder, so these stop before they
  change anything: a restore, a rollback that changes data, `opscrew rotate` when a companion reads
  the app's settings, and `opscrew retarget`. Deploy a version that starts, or give the companion
  its old name again and deploy, then try again.
- **With `app.dependsOn`,** the deploy stops before the release command and changes nothing. Change
  the name in a deploy of its own: take `app.releaseCommand` and `app.dependsOn` out, deploy, then
  put both back.
- **On Portainer,** OpsCrew can't stop the old one first, and Portainer doesn't remove it: it goes
  on running beside the new one. Keep the companion's name there. If you must change it, stop the
  app's stack in Portainer first, remove the old companion's container under **Containers**, and
  only then merge the change.
- **On a Docker Swarm,** the new one would start while the old one still stops, so the deploy stops
  before it changes anything. Keep the companion's name, or stop the old one first:
  - in your Portainer, with two deploys: one without the companion and without `app.releaseCommand`
    and `app.dependsOn`, then one with the new name;
  - on your own Swarm, with `docker service scale opscrew-<app>_<old name>=0` on the manager, then
    `npx opscrew provision`.

  Either way the app is without the companion until the new one is up.

## Supported targets

Companions run on:

- Cloud servers OpsCrew creates (all supported VPS providers),
- [Your own Linux server](own-server.md),
- [Portainer](portainer-target.md) (without companion `publicPorts`),
- [`localhost`](localhost.md) (local Docker Compose).

They work alongside both standard web apps and [apps without a web process](apps-without-web.md).
Companions are refused on serverless hosts (`cloudflare-workers`, `github-pages`), shared hosting
accounts, managed clouds (`aws`, `azure`, `gcp`), multi-server copies (`app.servers`,
`workers[].servers`), [autoscaling](scaling.md), and [preview environments](previews.md).

## Day-2 operations

- **Sizing:** `opscrew design` sums every enabled companion's `memoryMb` into server sizing and
  own-server fit checks, preserves hand-written `companions` across re-designs, and shares them
  across promoted environments.
- **Deploys & rotation:** deploys start and update enabled companions with
  `docker compose up -d --wait`, wait for companion health checks before switching `app`, and remove
  companions you disable or delete. The companions that [`app.dependsOn`](#a-release-command-that-needs-a-companion)
  names are up before the release command. `opscrew rotate` recreates companions that use `envFrom`.
- **Status, verify, and logs:**
  - `opscrew status` lists every enabled companion and its Docker health status (`healthy`,
    `unhealthy`, `starting`).
  - `opscrew verify` inspects every companion container over SSH and probes any declared TCP
    `publicPorts`.
  - `opscrew logs --part <companion>` streams logs for a single companion (with secrets masked).
- **Snapshots, restores, and moves:** `opscrew snapshot` archives every `storage.volumes` entry
  mounted by your app and companions (`volumes/<name>.tar.gz`), except those with
  `snapshot: none`. A [restore drill](snapshots.md#restore-drills) starts the companions on the
  restored folders, in the order of their `dependsOn`, before the app. During `opscrew restore` and
  `opscrew retarget`, OpsCrew stops companion containers alongside `app`, workers, and `cron` before
  restoring or copying volume data, then starts them again afterwards.
