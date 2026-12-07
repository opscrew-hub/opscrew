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
  companions you disable or delete. `opscrew rotate` recreates companions that use `envFrom`.
- **Status, verify, and logs:**
  - `opscrew status` lists every enabled companion and its Docker health status (`healthy`,
    `unhealthy`, `starting`).
  - `opscrew verify` inspects every companion container over SSH and probes any declared TCP
    `publicPorts`.
  - `opscrew logs --part <companion>` streams logs for a single companion (with secrets masked).
- **Snapshots, restores, and moves:** `opscrew snapshot` archives every `storage.volumes` entry
  mounted by your app and companions (`volumes/<name>.tar.gz`). During `opscrew restore` and
  `opscrew retarget`, OpsCrew stops companion containers alongside `app`, workers, and `cron` before
  restoring or copying volume data, then starts them again afterwards.
