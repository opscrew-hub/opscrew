# Implementation Plan: 076 A storage server of its own for an app's private files

**Feature**: `specs/076-storage-server/`
**Date**: 2026-12-10
**Related**: [research.md](research.md) R1-R9 and "Open points and the lead's decisions"; ADR 0029
and ADR 0041 (provider packages, the `loadBalancer` capability as the model); ADR 0034 (restore
drills); ADR 0011 (host plans); ADR 0035 D7 (why not the deploy user for SFTP); feature 018 (split
placement); feature 024 (snapshots and off-site copies); feature 025 (the monitoring server, the
precedent for an extra server that holds a stack installed by a host plan).

## Summary

An extra server marked `storage` holds the app's private files on a provider volume (or a folder
the user names on their own server). One kind per server: SFTP plus links a small verifier checks
for Caddy, or Garage behind Caddy. The volume is a provider module of its own, mounted by a new
host step that never reformats data. Snapshots, off-site copies and drills run on the storage
server with 024's and ADR 0034's mechanisms. One task per provider that has volumes adds its
module.

## Technical Context

- **Language/Version:** TypeScript strict ESM on Node.js `>=22.9`; the verifier is bundled for
  `node24` and runs on the pinned `node:24-alpine` image (`IMAGES.nodeAlpine`).
- **Primary dependencies:** none new. Node's built-ins for the verifier; esbuild, already a dev
  dependency of `@opscrew/server-agent`, bundles it. Caddy and Garage at their existing pins.
  OpenSSH's `internal-sftp` and the distribution's `blkid`, `lsblk`, `mkfs.ext4`, `resize2fs` and
  `chattr`, which Debian and Ubuntu ship.
- **Testing:** Vitest, offline. Docker tests (`OPSCREW_DOCKER_TESTS=1`) for Caddy with the verifier,
  Garage through Caddy with a real S3 client, sshd with the SFTP drop-in, the verifier's memory, and
  the snapshot and drill scripts. Both engines validate rendered roots with `OPSCREW_IT=1`. Host
  steps' shell is tested against fake tools on `PATH`.
- **Packages:**
  - `@opscrew/contracts`, `@opscrew/plan-schema`, `@opscrew/providers` (registry), and the root
    `scripts/gen-providers.ts` and `scripts/gen-provider-modules.ts`: **shared** (wave 1).
  - `@opscrew/server-agent`: the verifier, a second entry of its bundle generator.
  - `@opscrew/iac-templates`: the volume's root wiring, the storage edge's files, Garage on a
    storage server, the snapshot and drill scripts.
  - `@opscrew/connector-ssh-host`: the `data-volume` and `storage` host steps.
  - `@opscrew/agents`: design, provision, values, rotation, destroy, drift, status, secure,
    snapshots and drills; a new folder `src/storage-server/`.
  - `opscrew` (CLI): `rotate` names, `restore --drill --only` routing, the generated block of
    providers with volumes.
  - `@opscrew/provider-<id>` for hetzner, digitalocean, linode, vultr, scaleway, upcloud, ionos and
    ovhcloud: each its `volume/` module, declaration, price and guide page.
- **Guide pages:** a new `docs/guide/storage-server.md` and `docs/guide/signed-links.md`; rows in
  `snapshots.md`; a pointer in `split-placement.md`; each provider's page.
- **Scale:** one storage server per plan; volumes from the provider's minimum to its maximum (10 TB
  at Hetzner); a link lifetime of at most 15 minutes.

## The lead's decisions (research, 2026-12-10, binding)

1. **Attached volumes** at created storage servers (the founder); on a server the user owns, a
   folder or mount the user names.
2. **One kind per storage server**; the plan chooses it.
3. **No size threshold for the off-site copy:** design shows its size and cost in the approved plan.
4. **Links last at most 15 minutes, with 30 seconds of skew;** the guide advises 2 to 5 minutes.
5. **SFTP only over the private network** in 076.
6. **Docker tests prove** the seven points research couldn't settle from the docs (see "Docker-proved
   points" below; each is an Accept item in tasks.md).
7. **Destroy removes the volume** with the server, asking both typed names, and shows the volume and
   the newest off-site copy's date first (R9, "Keeping the volume", (a)).
8. **Providers with no volume refuse a created storage server** (R9 Q1).

## Constitution Check

- **I (safety gate):** every change is planned and approved by hash: the server, the volume, its
  resize and removal and the DNS records in the infrastructure plan; the mount, the SFTP user and
  the storage edge in host plans; the drill schedule in the drills host plan. Deleting or replacing
  a volume needs `allowDestroy` and `<app>-<server>-volume` typed, beside the server's own name.
  The scheduled drill stays inside ADR 0034 D5's standing approval with the same bounds; its row
  for a storage server is an addendum the lead writes (lead task L2), not a new standing approval.
  Writing the signing keys file is an approved step of provision and of `rotate`, over the deploy
  login, as the edge's origin token is written today.
- **II (user owns everything):** the volume module is vendored into the user's root like every
  provider module; the storage edge is a plain Compose project, Caddyfile and script on the server;
  the signing scheme is documented byte for byte so any app can sign links without OpsCrew.
- **III (dual engine):** the volume modules use resources of the providers already pinned, in the
  common dialect; `infra.test.ts` validates a root with a storage server at every provider that
  declares a volume, with both engines (`OPSCREW_IT=1`).
- **IV (secrets):** the signing secrets, the SFTP private key and Garage's keys are generated on
  this computer and kept with the generated values. The server gets the keys file (0600, from
  standard input) and the SFTP public key. Neither Caddy nor the verifier logs a query. Tests use
  `fakeSecret`; the guide's test vector uses the all-zero key, which isn't secret-shaped.
- **V (deterministic):** sizing, pricing, the scheme, the mount decisions and the drill's proof are
  plain code with tests.
- **VI (contracts first):** one contract change (the `volume` capability, wave 1, its own pull
  request), with an ADR 0029 addendum the lead writes (lead task L1).
- **VII (test first):** every task starts with failing tests; Docker and engine tests skip with a
  clear message without Docker or the binaries.
- **X (lean):** no new dependency and no new package. The verifier is about 150 lines of Node
  built-ins in an existing bundle generator.

## What the code does today (checked 2026-12-10)

- **Extra servers:** `ExtraServerSchema` (`plan-schema/src/plan.ts:312`) is `{ name, target }`;
  `checkPlacement` (`placement.ts:503`) refuses them off servers and checks names; a monitoring
  server already holds "only the monitoring stack" (`placement.ts:593`), the precedent for a
  server with a role and no services. `extraServerModules` (`iac-templates/src/infra/servers.ts:420`)
  renders each with `["web", "false"]` and the comment "no web traffic"; `ModuleCall`
  (`contracts/src/provider.ts:51`) has `prefix`, `extra` and `appTag`.
- **The load balancer capability** is the model: `declaration.json`'s `loadBalancer`
  (`CloudProviderDeclaration`, `provider.ts:625`), `offering.loadBalancer` (`:181`),
  `terraform.loadBalancerModule` (`:251`), the generator's zod (`scripts/gen-providers.ts:180`),
  the registry's parity (`registry/src/validate.ts:465-503`), the module embedded from the
  package's `load-balancer/` folder (`scripts/gen-provider-modules.ts:65`), and plan-schema reading
  `CLOUD_PROVIDER_DECLARATIONS` to refuse a provider without it (`placement.ts:825`).
- **Live prices:** `ProviderExtras` (`contracts/src/connector.ts:75`) already carries snapshot
  rates; Hetzner's catalog reads `GET /pricing`.
- **Host plans** run on created and owned servers (`provision/monitoring.ts`' `reachServer`;
  `connectExtraServer`, `shared/own-server.ts:499`). `HOST_STEP_IDS` (`ssh-host/src/types.ts:24`)
  has no volume or storage step. The `sshd` step writes `10-opscrew.conf`, runs `sshd -t` and
  keeps a dead-man switch; `sshd-docker.test.ts` is the Docker pattern.
- **The edge:** `caddyEdge` (`edge/index.ts`) is app-bound (it needs kamal-proxy). The origin token
  is written over the deploy login from standard input, under a lock, with a reload and a rollback
  (`rotate/edge-origin-token.ts:96-130`); that is the pattern for the keys file.
- **The server agent** is bundled by `server-agent/scripts/gen-bundle.ts` into
  `src/generated/bundle.ts` (`AGENT_SCRIPT`), with a staleness test; iac-templates imports it.
- **Garage** (`catalog/entries.ts:1641`): one node, `--single-node --default-bucket`, its endpoint
  `http://<service host>:3900` (`address`), `conventionalVariables(ctx, endpoint)`, rotation by
  `GARAGE_KEY`; design adds it when `storage.objectStorage.provider` is `garage`
  (`design/components.ts:1211`).
- **DNS:** the app's records come from the vendored `cloudflare-dns` module (`dnsModule`,
  `infra/cloudflare.ts:126`) with `caa_issuers`; `CAA_ISSUERS.caddy` exists.
- **Snapshots and drills:** `workflow/snapshot-script.ts` (the server's `snapshot.sh`), parts on
  other servers kept in their own `.snapshots`; the drill (`iac-templates/src/drill`,
  `agents/src/snapshot/drill.ts`) runs on the app's server only ("parts on other servers aren't
  drilled"); `restore --drill --only <service>` exists (`cli/src/commands/restore.ts`).
- **Removal:** `removalConfirmPhrase` (`provision/servers.ts:194`) and `destroy/servers.ts` ask a
  server's typed name and lift Hetzner's delete protection first.
- **Names:** app names reach 41 characters (`plan-schema/src/names.ts:5`), so research R4's
  `opscrew-sftp-<app>` can pass Linux's 32-character user name limit.

## Data model

### `servers[].storage` (plan-schema; shared)

```yaml
servers:
  - name: files
    target: { provider: hetzner, mode: vps-compose, location: nbg1, serverType: cx23 }
    storage:
      kind: sftp-links          # or s3
      hostname: storage.shop.example.com   # design fills storage.<dns.domain>
      volumeGb: 50              # a created server only
  - name: files                 # or, on a server the user owns:
    target: { provider: own, mode: vps-compose, arch: amd64 }
    storage:
      kind: sftp-links
      hostname: storage.shop.example.com
      dir: /mnt/files           # an own server only
      mount: true               # optional: dir must be a mount point
```

- `StorageServerSchema` in a new `plan-schema/src/storage-server.ts`, as an optional `storage` field
  of `ExtraServerSchema`; its cross-field rules run from `checkPlacement` (FR-7601-FR-7605):
  - `kind: z.enum(["sftp-links", "s3"])`; `hostname: FqdnSchema`;
  - `volumeGb: z.int().positive()` within the provider declaration's `volume.minGb`-`maxGb`, required
    with a cloud target and refused with `own`; a cloud provider without `volume` is refused (FR-7604)
    with the list of providers that declare one, read from `CLOUD_PROVIDER_DECLARATIONS`;
  - `dir` (absolute, cleaned, the forbidden prefixes of FR-7603) required with `own`; `mount:
    z.boolean().optional()` only with `own`;
  - at most one storage server; no service on it but, for `s3`, the Garage service of
    `storage.objectStorage` (`provider: garage`), which must be on it; not in `app.servers`, a
    worker's `servers`, a replica's server, the monitoring server or `network` as an outside member;
  - the hostname: inside `dns.zone`, not `dns.domain` or `www.<domain>`, not Gitea's, Headscale's or
    Portainer's hostname (the checks `checkServerAddon` makes for add-ons); `dns.domain` required.
- Design-time refusals (they need the previous plan, so they live in agents, not the schema): a
  lower `volumeGb`, a changed `kind`, `target.provider` or `target.location` once provisioned.

### The registry's `volume` capability (contracts, generator, registry; shared)

- **`declaration.json`:** `"volume": { "minGb": 10, "maxGb": 10240, "resize": "online" }`.
  `resize`: `online`, `stopped` or `unknown`. Research R9 Q2's `sameLocation` is dropped: the volume
  is always created at its server's location, so nothing would read it.
- **`CloudProviderDefinition.offering.volume`:** `{ perGbMonth, pricesAsOf, pricingSource, billing:
  "hourly" | "monthly" }` (`billing` for design's line, FR-7637).
- **`terraform.volumeModule`:** `{ name, files, arguments(call: ProviderVolumeCall) }`, with
  `ProviderVolumeCall = { prefix, server, module, serverModule }` (HCL names the provider turns into
  its arguments: `name`, `location`, `size_gb`, `labels`, `delete_protection`, and `server_id` where
  the attachment is on the volume's side).
- **`ModuleCall.volumeIds?: string`:** an HCL expression (`[module.volume_<server>.volume_id]`) for
  the server module call; providers that attach on the server's side (scaleway, upcloud, ovhcloud)
  pass it in `moduleArguments`, the others ignore it. So no server module needs a variable it
  doesn't use, and no shared code learns how a provider attaches.
- **`ProviderExtras.volumePerGbMonth?: Money`:** a live price where the provider's API has one
  (Hetzner's `GET /pricing`, `volume.price_per_gb_month`).
- **The module's outputs:** `volume_id` and `device_path`. `device_path` is always a string: the
  stable path the provider documents, or the `/dev/disk/by-id/` path its serial gives, confirmed by
  a live test where the docs don't say (R9 "not settled").
- **Registry parity** (as `loadBalancer`'s): a declared `volume` needs `offering.volume` and
  `terraform.volumeModule`, and either without the declaration is refused; `minGb <= maxGb`,
  positive integers; `pricesAsOf` a date, `pricingSource` an https URL without a query.

### On the storage server

```
/srv/storage/                      volume mount point, root:root 0755, chattr +i while empty (created servers)
  .opscrew-volume                  marker: "opscrew-volume 1 <app> <server>"
  <app>/                           root:root 0755, the SFTP chroot
    files/                         opscrew-sftp:opscrew-storage 0750, new files 0640 (sftp-links)
    garage/                        Garage's data (s3)
  .snapshots/                      deploy user 0700: archives, drills.log
  .drill/                          the drills' throwaway copies
/srv/storage-edge/                 the storage edge's Compose project `opscrew-storage` (root disk)
  compose.yaml  Caddyfile  verifier.mjs
  keys/links.keys                  deploy user 0600, written from standard input
/etc/ssh/sshd_config.d/20-opscrew-storage.conf
/etc/ssh/opscrew-storage/authorized_keys   root:root 0644: restrict,from="<range>" <public key>
```

On a server the user owns, `<dir>` takes `/srv/storage`'s place and is never made immutable.

### The app's values

| Kind | Name | Value | Secret |
|---|---|---|---|
| sftp-links | `STORAGE_URL` | `https://<hostname>` | no |
| sftp-links | `STORAGE_SIGNING_KEY_ID` | `k1`, `k2`, … (the next on each rotation) | no |
| sftp-links | `STORAGE_SIGNING_SECRET` | 64 lower-case hex characters (32 random bytes) | yes |
| sftp-links | `STORAGE_SFTP_HOST` | the storage server's private address | no |
| sftp-links | `STORAGE_SFTP_PORT` | the storage server's SSH port | no |
| sftp-links | `STORAGE_SFTP_USER` | `opscrew-sftp` | no |
| sftp-links | `STORAGE_SFTP_PRIVATE_KEY` | an Ed25519 key in OpenSSH format | yes |
| sftp-links | `STORAGE_SFTP_HOST_KEY` | the server's host key, `ssh-ed25519 AAAA…` | no |
| s3 | the catalog's `AWS_*` and bucket variables | `AWS_ENDPOINT_URL_S3=https://<hostname>` | the keys |

## Key Design Decisions

### 1. The registry and the plan (wave 1, shared)

As the data model above. The registry, generator and contracts change together in T7602 (one
capability, one review); plan-schema in T7603. With no provider declaring `volume` yet, every
generated file and `plan.schema.json` changes only by the new optional fields, and every existing
plan parses unchanged.

### 2. The volume in the infrastructure root (iac-templates)

- For the storage server, `extraServerModules` adds:
  - `web = true` (80, 443, 443/udp) with `http_allowed_cidrs` open to all: the name is DNS-only;
  - `volumeIds` in the `ModuleCall`;
  - the comment "the storage server: its files on the volume below".
- `module "volume_<server>"` from `terraform.volumeModule`, its `size_gb` from the root variable
  `<server>_volume_gb` in `terraform.tfvars.json`, `delete_protection` from the server's own
  variable.
- An output `storage_volume` with `volume_id`, `device_path` and `size_gb`.
- A second call of the vendored DNS records module for `hostname`: proxied off, no `www`,
  `CAA_ISSUERS.caddy`, at the storage server's addresses. With `dns.provider: none`, design and
  provision show the records to add, as for the app's.
- An own storage server renders no volume; its records come from `.opscrew/server.json`'s address,
  as the own root's do.
- `infra.test.ts`'s validated plans gain, for every provider whose declaration has `volume`, a
  storage server variant, derived from `CLOUD_PROVIDERS`. So each provider task's module is
  validated by both engines without editing the test.

### 3. The provider volume modules (one task each, wave 5)

Each provider package gains a `volume/` folder (embedded as `src/generated/volume-module.ts` by
`gen-provider-modules`), its `declaration.json` `volume`, `offering.volume` in `static-prices.ts`,
`terraform.volumeModule`, `samples` unchanged, its guide page's "Block storage" line, and, where
the attachment is on the server, the `volume_ids` variable in its server module.

| Provider | Attach | From R9 | To confirm live (the founder's account) |
|---|---|---|---|
| hetzner | `hcloud_volume_attachment` | min 10, max 10240, `online`, `linux_device`, no extra token scope, `delete_protection` | the static price (the live one is `GET /pricing`) |
| digitalocean | `digitalocean_volume_attachment` | min 1, max 16384, $0.10/GiB (2026-11-11), scopes `block_storage:*`, `block_storage_action:create` | the `scsi-0DO_` device path; `resize` (docs say unmount first: `unknown` until tested) |
| linode | `linode_id` on the volume | min 10, max 10240 (API), `stopped`, $0.10/GB, `volumes:read_write`, `filesystem_path` | re-attach on server replacement |
| vultr | `attached_to_instance`, `live = true` | min 1 (NVMe), max 10240 | price, device path, token scope, resize, re-attach |
| scaleway | `additional_volume_ids` on the server | min 5, max 15000 | price, device path, the IAM permission set, resize; that replacing the server doesn't delete the volume (an API terminate deletes attached volumes) |
| upcloud | `storage_devices` on the server | min 1, max 4096, no extra scope | price, device path (by serial), resize |
| ionos | `server_id` on the volume, `disc_virtio_hot_plug` on the server | none read | min, max, price, device path (`expose_serial`), resize, re-attach |
| ovhcloud | `volume_ids` on the instance | min 10, max 12000 | price, device path, that the project policy covers the volume API, resize |

- **Buildable against fakes:** each task's module is validated by both engines, its arguments are
  snapshot-tested, its connector's fakes (where the price or the token check reads the API) are
  extended, and its declaration passes the registry's conformance. A fact R9 couldn't settle is
  written from the provider's official page by the implementer, with the date and URL, or, for a
  device path or behaviour, as the documented expectation marked for the live check. A price with
  no official figure stops that provider's declaration: the task reports it and the lead decides.
- **Replacement keeps the volume** (FR-7609): each module task adds an engine plan test (with
  `OPSCREW_IT=1`) of a root whose server type changes to one that replaces the server, showing no
  delete or replace of the volume's resources.

### 4. Mounting: the `data-volume` host step (ssh-host)

Research R9 Q3 as written, with these choices:
- **Inputs (in the plan, so in its hash):** `device_path`, the planned size in bytes, the mount
  point, the marker text; on an own server, `dir` and `mount`.
- **Created server, in order, stopping on any failure:**
  1. `device_path` exists and resolves to a whole disk (`lsblk -no TYPE` is `disk`, no children,
     not mounted, not the root disk's), within 1 GiB of the planned size.
  2. `blkid -p -o value -s TYPE`: exit 2 means empty, then `mkfs.ext4 -L opscrew-data` without
     `-F`. Anything else: mount only ext4 labelled `opscrew-data`, else stop and describe what
     was found.
  3. Make `/srv/storage`, `chattr +i` it while empty, one fstab line by UUID with
     `defaults,nofail,x-systemd.device-timeout=30s 0 2`, `mount /srv/storage`, then write the marker
     (or check it says this app and server).
  4. A larger planned size than the file system: `resize2fs` on the device while mounted.
- **Own server:** check `dir` exists, every component up to `/` is root-owned and not writable by
  group or others (the chroot's rule), `mountpoint -q` when `mount: true`, at least 1 GiB free;
  write or check the marker. Nothing is formatted or mounted.
- **Read-only check** (drift, status): mounted, marker matches, size and use.
- **Why the device path and never a search:** a search for "the other disk" is how the wrong disk
  gets formatted; a provider whose path is unknown is confirmed live before it declares `volume`.

### 5. The storage edge (iac-templates renders, the `storage` host step installs)

- `iac-templates/src/storage/` renders `compose.yaml`, `Caddyfile` and `verifier.mjs` for the
  storage server, as `src/monitoring/` renders the monitoring stack that a host step installs.
- **Caddy** (`IMAGES.caddy`, 64 MB): ports 80, 443, 443/udp; `cap_drop: [ALL]`, `cap_add:
  [NET_BIND_SERVICE]`; `group_add: ["<gid of opscrew-storage>"]`; its data in a named volume;
  networks: the default (for ACME), `verify` (`internal: true`) for links, `opscrew-storage` for s3.
- **`sftp-links` site:**
  ```
  <hostname> {
    forward_auth verifier:8080 {
      uri /verify
      header_up X-Forwarded-Method {method}
      header_up X-Forwarded-Uri {uri}
    }
    header {
      Content-Security-Policy "sandbox"
      X-Content-Type-Options "nosniff"
      Referrer-Policy "no-referrer"
      Cache-Control "private"
    }
    root * /srv/files
    file_server
  }
  ```
  The files folder is a read-only bind with `create_host_path: false` (FR-7613). No `log` directive,
  so no access log.
- **`s3` site:** `reverse_proxy <garage service>:3900`, keeping `Host` (Caddy's default; proven by
  the Docker test), no `forward_auth`, no extra headers.
- **The verifier service** (`IMAGES.nodeAlpine`, `node /opt/verifier.mjs`): `read_only: true`,
  `cap_drop: [ALL]`, `user: "<deploy uid>:<deploy gid>"`, the keys file mounted read-only, network
  `verify` only, no published port, a `/healthz` health check, its memory limit from the Docker
  test.
- **The `opscrew-storage` group's gid** is in the host plan: the existing group's gid from
  inspection, else a free system gid inspection found. So the rendered Compose file is fully in the
  plan's hash.

### 6. The verifier (server-agent, second bundle entry)

- `server-agent/src/verifier/` (`main.ts`, `verify.ts`, `keys.ts`), bundled by `gen-bundle.ts` as a
  second entry into `src/generated/verifier.ts` (`VERIFIER_SCRIPT`), with its own staleness test;
  `@opscrew/server-agent`'s index exports it; iac-templates already depends on the package.
- **`verify.ts`** is pure: `verifyLink({ method, uri, now, keys })` returns `{ ok: true }` or
  `{ ok: false, reason }` per FR-7617-FR-7621, in this order: method, length, path form, query shape,
  `exp` and time, `kid` known and not past `until`, `sig` form, then the MAC with
  `crypto.timingSafeEqual` on the 32 raw bytes (re-read 2026-12-10 on Node's v24 docs: constant
  time, throws on unequal byte lengths, suitable for HMAC digests; the surrounding code must not add
  timing differences, so every refusal before the MAC depends only on the link's form, never on the
  secret).
- **`signLink`**, the reference signer, lives beside it and is used only by tests and by the
  guide's test vector test.
- **`keys.ts`** parses the keys file (FR-7622) and re-reads it when its mtime or size changes,
  checked at most once a second; a missing or malformed file means every link is refused.
- **`main.ts`:** `node:http` on `0.0.0.0:8080`, `GET /verify` (reads only the two forwarded
  headers), `GET /healthz`, everything else 404; `headersTimeout` 5 s and `requestTimeout` 10 s
  (it reads no body); one line per minute
  with counts by reason, never a path, query or key id.

### 7. SFTP (the `storage` host step, ssh-host)

- **One step, `storage`,** for both kinds, in this order: the group `opscrew-storage`; for
  `sftp-links` the user `opscrew-sftp` (primary group `opscrew-storage`, shell `/usr/sbin/nologin`,
  locked password, home `/`), the chroot folders, the SFTP user's `authorized_keys` and the
  drop-in; for `s3`, `<root>/<app>/garage`, made only on the mounted, marked volume; the
  `/srv/storage-edge` project files; `docker compose up -d`; a check that Caddy answers. ("The
  keys file" in this plan always means the links' `keys/links.keys`.)
- **The drop-in** `20-opscrew-storage.conf`:
  ```
  Match User opscrew-sftp
      ChrootDirectory /srv/storage/<app>
      ForceCommand internal-sftp -d /files -u 0027 -P <the list the Docker test settles>
      AuthorizedKeysFile /etc/ssh/opscrew-storage/authorized_keys
      AuthenticationMethods publickey
      PasswordAuthentication no
      AllowTcpForwarding no
      X11Forwarding no
      PermitTTY no
      PermitTunnel no
  ```
  `PermitTunnel no` (#295's review): the key's `restrict` doesn't cover tunnel devices, so an own
  server with a global `PermitTunnel yes` would let the SFTP key open one.
  Applied as the `sshd` step applies `10-opscrew.conf`: `sshd -t`, then a reload under the dead-man
  switch.
- **Private network only:** the key line is `restrict,from="<the network's range>" <public key>`.
  OpenSSH enforces it per key, so the SFTP user can't log in from a public address even where
  public SSH is open to the admin addresses. The `network` step's rule already admits SSH from the
  private network on every server, so no new rule is needed (T7607's decision below).
- **Refusals:** an own server whose sshd has `AllowUsers` or `AllowGroups` (inspection reports
  them) is refused with the line to add; a user `opscrew-sftp` or a `/srv/storage-edge` that another
  app's record owns is refused.
- **Why a fixed user name:** one app per storage server makes one name enough, and the per-app
  name of research R4 can pass the 32-character limit (app names reach 41).
- **Why `from=` and not a firewall rule:** a firewall rule can't tell users apart on port 22; the
  key option can, and it travels with the key.

### 8. The `s3` kind: Garage on the storage server

- **Design adds it:** `storage.objectStorage` with `provider: garage` (bucket from the app's name,
  as today) and the Garage service with `server: <storage server>`.
- **Endpoint:** the catalog's `address` gives `https://<hostname>` for a Garage on a storage server
  (FR-7625). One value serves the app's calls and its presigned links; a private-address endpoint
  would make presigned links unusable in a browser (they sign the host), so it is not offered.
- **Its data on the volume:** on a storage server, Garage's named volume is the local driver bound
  to `<root>/<app>/garage` (`driver_opts: { type: none, o: bind, device: … }`), so the snapshot code
  that copies a named volume is unchanged and a missing volume stops Garage from starting.
- **The edge reaches it** on the external network `opscrew-storage`, which the `storage` step
  creates; Garage's service on that server joins it.
- **The deploy's check:** before it changes anything on a storage server, the deploy checks the
  marker (and `mountpoint` where it applies) and stops with a plain message otherwise. This bumps
  the server deploy's template revision.

### 9. Values and secrets (agents)

- **Generated on this computer** with the other generated values: the next key id and its secret
  (`randomBytes(32)`), the SFTP key pair (made as the deploy key is), never printed.
- **Given to the app** through the path every generated value takes (GitHub secrets and variables
  through the provision's approved steps), the secret ones as secrets.
- **The keys file** is written over the deploy login from standard input, under a lock, mode 0600,
  as `installSnippetOnServer` writes the origin token; the verifier picks it up without a restart.
- **The host key** comes from the storage server's pinned host key (the known-hosts entry the join
  recorded).

### 10. Provision order

1. The infrastructure plan (approval by hash): the server, the volume, the DNS records; a removal
   asks its typed names (design 13).
2. The host plans, each by hash: the join's (as split placement), the network and its filter,
   `data-volume`, `storage`, `drills`.
3. The keys file (`sftp-links`), then the app's values.
4. The deploy-setup pull request, as today; for `s3`, the deploy then starts Garage on the
   storage server.
- With `--plan-only`, the host plans that need the server's address and the volume's device path
  wait for the apply, as the monitoring's do ("follow once every server exists").
- **A shrink is refused before the approval:** design compares `volumeGb` only with the previous
  plan. A volume grown in the provider's console shows up in the engine's plan as a smaller size,
  so provision reads the plan JSON and refuses any lower `size_gb` on a `module.volume_*`
  resource. The message gives the volume's size and says to raise `volumeGb` to it.

### 11. Rotation

- **`opscrew rotate storage-links`** (modelled on `rotateEdgeOriginToken`): stage the next key id
  and secret beside the generated values (so `--approve <hash>` reruns plan the same), write
  `<new>` then `<old>`, update the app's values and redeploy, wait for that deploy's health, then
  write `<new>` and `<old> <until>` with `until` = the health time plus 930 seconds. The verifier
  enforces `until`, so no command waits 15 minutes and a stopped run can't leave the old key valid
  for ever: a rerun resumes at the first step not done.
- **`opscrew rotate storage-sftp`:** the `storage` host plan with both public keys, the app's new
  private key and a redeploy, then the plan with the new key only.
- **Inventory:** both names in `credentialInventory` with what they change; the `s3` kind's key
  rotates as Garage's does today.

### 12. Snapshots (iac-templates script, agents)

- **The part's place:** on a storage server the snapshot script's folder is `<root>/.snapshots`, on
  the volume, outside the chroot.
- **`sftp-links`:** a new part kind, `storage-files`, named after the storage server. The archive
  `storage-files.tar` of `<root>/<app>/files` is taken by a container as root, as `game-data.tar`
  is, so owners and modes come back on restore. The record holds the file count, the total size
  and the archive's SHA-256.
- **Why no per-file hashes** (research R7 proposed a hash over every path, size and file hash):
  hashing the live folder separately from a live archive can disagree when a file changes between
  the two reads, a false failure; the archive's SHA-256 already covers every byte it holds, and the
  drill proves the files are served.
- **`s3`:** Garage's existing stop-copy-start part into `<root>/.snapshots`, plus `garage bucket
  info`'s object count and size taken just before the stop (the Docker test pins the fields).
- **Space** (FR-7632): before copying, free space on the volume at least the folder's size plus
  1 GiB, else nothing is taken and the message says how much is needed.
- **Off-site:** unchanged; the part is one more file of the snapshot.
- **Before each release** (#778, 2027-01-01): a storage server that runs no Compose service takes its
  part in its own step of the deploy job, before the app's server takes its part and switches. What
  the deploy does when one server's part works and another's fails:
  - **A failed copy on either server** stops the job before the release command and the switch, so the
    running version keeps serving. A part the other server already took stays: it is a true copy of
    the running version's data, and the next deploy replaces it.
  - **Too little disk on either server** is a warning, as on the app's own server, and the deploy goes
    on without that server's part, also when nothing at all can be written to the storage volume. An
    older snapshot of the same version on any extra server stays, as a failure never deletes data,
    with the file `older` in it, until a new copy takes its place. Without room for that file, the
    copy's `about.json` takes its name, so the copy is no longer whole.
  - **A rollback marks the same way** the copies of the version it leaves on the extra servers, before
    it changes any data. It copies the data again only where it changes it: after down migrations, the
    databases' copy is new and the files' is not.
  - **A storage server whose only part no release copies** (Garage, unless `deploy.snapshotStop` names
    it) takes its empty part also under 10% free, as long as a folder can still be made there, so it
    withholds no other server's.
  - **The rollback restores every server's part or none.** It offers the snapshot only when each
    server that holds a part has it complete and all are of one deploy: none is marked `older`, the
    app's server's part, taken last, isn't older than another's (beyond 5 minutes of clock
    difference), and all are within the longest the Git host lets one job run. Otherwise it names the
    server that lacks its part, or each part's time, and the `opscrew restore … --only` of what the
    servers hold.
  - **Why not stop the deploy on a full disk:** it would differ from the app's own server, where a full
    disk never blocks a fix from going out.

### 13. Drills

- **By hand:** `opscrew restore --drill --only <part>` with the storage part (its server's name for
  `sftp-links`, the Garage service's name for `s3`) opens the storage server's session and runs the
  drill there, through a drills host plan approved by hash with `allowDestroy` and
  `<app>-storage-drill`. Plain `restore --drill` keeps drilling the app's server and its report says
  how to drill the storage part.
- **`sftp-links` proof:** the archive's SHA-256, then extraction into `<root>/.drill/<id>/`, then the
  file count and size; then the Compose project `<app>-storage-drill` (the pinned Caddy and the
  verifier on one `internal: true` network, no published port) serves the first restored file by
  sorted path through a link signed on the server with a throwaway secret, fetched from a container
  on that network with the Caddy image's `wget`; its SHA-256 must equal the restored file's. A part
  with no files passes on the archive and says nothing was served.
- **`s3` proof:** a throwaway Garage on an `internal: true` network starts on the copied files, and
  `garage bucket info` reports the recorded object count and size. **Why not R7's S3 read-back:** it
  needs an S3 client on the server (a new script or image) for both the snapshot and the drill; the
  count and size match the depth of today's service drills ("answers and holds at least one table").
- **Outcomes** as ADR 0034 D6: the archive didn't restore; restored but not served (or Garage didn't
  start); restored and proven. A skip is never a failure.
- **On a schedule:** the storage server's deploy user gets the crontab line `snapshot.sh drill
  scheduled` from the drills host step, which provision adds to the storage server's host plans
  (design 10), with D5's bounds unchanged; the record is `<root>/.snapshots/drills.log`; `opscrew
  status` and the scheduled check read it from the storage server.
- **Who can exceed the bounds** (constitution I): the drills host plan for the storage server and
  design's summary say, as they do for the app's server, that root and the deploy user on the
  storage server can; the guide says it too (T7629).
- **Space** (FR-7632): a drill needs free space on the volume of at least the archive's size plus
  1 GiB, else it is skipped and says so.

### 14. Design: sizing and cost

- **Sizing:** the smallest type at the app's server's location with at least 2 GB that holds the
  storage edge (Caddy 64 MB plus the verifier's limit) or Garage (64 MB) plus the system's share
  (`SYSTEM_RESERVE_MB`, `agents/src/shared/memory.ts`). A type the user names is kept.
- **Cost lines:** the server's price; "storage volume, <n> GB" at `volumeGb x perGbMonth` (live
  where `ProviderExtras.volumePerGbMonth` has it, else the dated static price), billed hourly or
  monthly as the definition says, with "billed while detached"; the off-site line, the volume's
  size times the copies kept, priced where OpsCrew prices the off-site bucket. All count in the
  budget and total.
- **Snapshots on the volume:** design's summary says how much of the volume the files can use with
  the number of snapshots kept, the schedule's and the releases' (about `0.9 × volumeGb / (kept + 2)`: a new copy
  is written before the oldest goes, and 10% of the volume stays free; corrected for #778).
- **The resize note:** with `resize: stopped` or `unknown`, design and the plan say the grow stops
  the server.

### 15. Destroy and removal

- `removalConfirmPhrase` and `destroy` add `<app>-<server>-volume` whenever the saved plan deletes
  or replaces a resource of `module.volume_<server>`; the plan's summary lists the volume first,
  with its size and the newest off-site copy's date (or "no off-site copy").
- Hetzner's volume protection is lifted in the same lift plan as the server's.
- An own storage server: destroy's host undo removes the storage edge (with the keys file), the
  SFTP user and group, the drop-in, `authorized_keys` and the crontab line; `<dir>` stays unless
  `--delete-data`.

### 16. Status, drift, secure and the scheduled check

- **Status:** a "Storage server" block (FR-7639), read over the storage server's session.
- **Drift:** the volume's size, attachment and name from the plan JSON (the engine's), and the host
  check of design 4.
- **Secure:** a request from the storage server itself to `https://<hostname>/x` without a link
  gets 403; the drop-in `/etc/ssh/sshd_config.d/20-opscrew-storage.conf` (0644) matches what
  OpsCrew wrote (`storageSftpDropIn`); Garage's admin port is not listening. (The lead, 2026-12-12,
  #315 B4: `sshd -T` needs root to load the host keys and the check runs as `deploy` on a created
  server, so it reads the file, as the hardening checks already do.)
- **Scheduled check (017):** its disk alert covers the storage folder's file system; its drill
  check reads the storage server's record.

### 17. The guide

- `docs/guide/storage-server.md`: what it is, the plan, both kinds, the values, SFTP from the app,
  S3, volumes and their cost (with a generated list of the providers that declare `volume`, ADR
  0041 D9), growing, rotation, destroy, who can exceed the bounds, what can go wrong.
- `docs/guide/signed-links.md`: FR-7617-FR-7622 exactly, a step-by-step example, the test vector
  (the all-zero key, a fixed path and `exp`, the expected `sig`, checked by a test), and a shell
  (`openssl dgst -sha256 -mac HMAC -macopt hexkey:…`) and a Node.js signer.
- `docs/guide/snapshots.md`: the storage server's rows and drill; `split-placement.md`: a pointer.
- Each provider's page: its "Block storage" line (size range, price and date, resize, token scope).

## Smaller-solution choices (each with its reason)

| Choice | Instead of | Reason |
|---|---|---|
| The verifier as a second entry of `@opscrew/server-agent`'s generator | A new package `storage-verifier` | A new workspace package changes `pnpm-lock.yaml` (shared); the generator, esbuild and the staleness test already exist there |
| No zod in the verifier; hand-written checks over one regular expression | zod in the bundle | The input is two headers and three parameters; Node built-ins only keep the bundle small and its surface tiny |
| `until` on a key line, enforced by the verifier | The rotate command waiting 930 s before removing the old line | A stopped command would leave the old key valid for ever; the server enforces the bound and no command waits 15 minutes |
| The keys file re-read on change | Restarting the verifier on rotation | A restart refuses every link for a moment (Caddy fails closed) |
| One user, `opscrew-sftp` | `opscrew-sftp-<app>` (R4) | Linux limits names to 32 characters; one app per storage server |
| `from="<range>"` on the SFTP key | A firewall rule per user | A firewall can't tell users apart on port 22 |
| `device_path` always output, confirmed live where undocumented | A serial search in the mount step | A search can pick the wrong disk; one rule for every provider |
| `sameLocation` dropped from the declaration | Declaring it (R9 Q2) | Nothing reads it: the volume is always at its server's location |
| No per-file hashes in the snapshot record | R7's per-file manifest | The live folder and a live archive can disagree; the archive's hash covers every byte |
| The s3 drill proves start, object count and size | R7's S3 read-back | Needs an S3 client on the server for the snapshot and the drill; matches today's service drills |
| Garage's named volume bound to the volume's folder | A bind mount, with new snapshot code | The snapshot code that copies named volumes stays as it is |
| One public S3 endpoint | Public plus private endpoints | Presigned links must name the public host; one value is simpler |
| The storage edge in its own folder and project | Reusing `/srv/edge` and `caddyEdge` | The app edge needs kamal-proxy and app sites; a storage server has neither |
| `restore --drill --only <part>` for the storage part | Plain `--drill` drilling every server | One approval per drill, the existing flag, and a large volume's drill only when asked |
| Containers bound with `create_host_path: false` to fail closed | A health check of the mount in every container | Docker refuses to start them, with no code to keep in step |
| Fixed `STORAGE_*` names | Names the user maps (071's `variables`) | Out of scope; one name set |
| `STORAGE_SFTP_HOST_KEY` as the host key itself | Its fingerprint (R8) | Every SFTP library can check a key; not all take a fingerprint, and any fingerprint can be computed from the key |

## Shared files (AGENTS.md; each needs the lead's go-ahead on the `[076]` issue)

1. `packages/contracts/src/provider.ts`: `ProviderVolumeDeclaration`, `ProviderVolumePricing`,
   `ProviderVolumeModuleSpec`, `ProviderVolumeCall`, `ModuleCall.volumeIds`,
   `CloudProviderDeclaration.volume`, `offering.volume`, `terraform.volumeModule`. **Shared: needs
   the lead's go-ahead.**
2. `packages/contracts/src/connector.ts`: `ProviderExtras.volumePerGbMonth`. **Shared: needs the
   lead's go-ahead.**
3. `packages/contracts/src/generated/cloud-providers.ts`: regenerated by `pnpm gen:providers`
   (exempt in a provider's pull request; in wave 1 it changes only if the copy's shape does).
   **Shared: needs the lead's go-ahead** for wave 1.
4. `scripts/gen-providers.ts` (the declaration's zod) and `scripts/gen-provider-modules.ts` (embeds
   `volume/`): root scripts. **Shared: needs the lead's go-ahead.**
5. `packages/providers/registry/src/validate.ts` and its test: the parity checks. **Shared: needs the
   lead's go-ahead.**
6. `packages/plan-schema/src/storage-server.ts` (new), `plan.ts` (`ExtraServerSchema.storage`),
   `placement.ts` (the cross-field rules), `index.ts` (exports) and `schemas/plan.schema.json`
   (regenerated). **Shared: needs the lead's go-ahead.**
7. The provider catalogue (`opscrew providers --json`, `provider-catalogue.schema.json`): **not
   changed** in this plan (see question Q2). If the lead wants `capabilities.volume`, it is
   **shared: needs the lead's go-ahead**, and the dashboard's check (AGENTS.md, "Provider
   changes") is the lead's.
8. Not touched: the agents' provider wiring (`agents/src/providers`; design reads
   `ProviderExtras` as it already does), root configuration, `pnpm-lock.yaml` (no new package or
   dependency), `CLAUDE.md`. `AGENTS.md` gets only the lead's "Where things are" line (L3, in
   T7630).

## Lead tasks (not an implementer's)

- **L1 (T7601), ADR 0029 addendum D16 (the `volume` capability):** the declaration, the
  definition's price and module, the server-side `volumeIds`, `device_path`'s rule, and that a
  volume is its own module so a server replacement moves only the attachment (constitution VI: a
  contract change with an ADR).
- **L2 (T7616), ADR 0034 addendum:** D3 gains a row "a storage server: the archive restores intact
  and one file is served by a signed link from the copy (`sftp-links`); Garage starts on the copy and
  holds the recorded objects (`s3`)"; D4's typed name `<app>-storage-drill`; D1, D2 and D5's bounds
  unchanged and named as covering the storage server's drill.
- **L3 (in T7630), `AGENTS.md`:** a "Where things are" line for `packages/agents/src/storage-server`
  and the verifier in `packages/server-agent`.
- **L4, the `[076]` issue,** its labels, the go-ahead for the shared files, and these questions.
- **L5 (T7631), the live pass** (founder: it costs money) and the per-provider live confirmations.

## Docker-proved points (research, open point 6)

| Point | Proved in |
|---|---|
| The status Caddy gives when the verifier is down | T7605 |
| Whether `forward_auth` sends the request's other headers | T7605 |
| A token such as `%u` in `AuthorizedKeysFile` (the drop-in uses a literal path; the test records the answer) | T7607 |
| Caddy keeping `Host` for Garage | T7605 |
| The `sftp-server -P` list that stops symlinks (and hard links) | T7607 |
| The verifier's real memory | T7605 |
| An S3 client's reads through the Caddy path | T7605 |

## Risks

- **A provider's device path is wrong:** the mount step stops without formatting anything; the
  provider's live check finds it before users do.
- **Scaleway's terminate deletes attached volumes:** a server replacement could delete the volume.
  T7623's engine test must show it doesn't, or the module detaches first; otherwise Scaleway keeps
  no `volume` in 076.
- **Unknown resize behaviour** (`unknown`): the grow plan says it stops the server, which may be
  more cautious than needed until the live check.
- **Snapshots on the volume halve (or less) the usable space:** said in design and the guide; the
  off-site copy is the one that survives the volume.
- **Garage's single copy:** the volume and the snapshots are its redundancy, as the guide says
  today.
- **Large volumes:** a full archive per snapshot means long copies and large off-site uploads;
  design shows the size and cost.

## Test strategy

- **Verifier:** a table test per FR-7617-FR-7621 rule, a MAC call counter for SC-7602, the keys file
  parser and reload, the guide's test vector; the Docker test with Caddy for the points above.
- **Host steps:** shell tests with fake `lsblk`, `blkid`, `mkfs.ext4`, `mount`, `mountpoint`,
  `chattr`, `resize2fs` on `PATH` for every branch of design 4 (SC-7604); the sshd Docker test.
- **Infrastructure:** rendered root snapshots with a storage server; both engines' validation per
  provider (`OPSCREW_IT=1`); a replacement plan per provider module.
- **Agents:** fakes for the engine, the remote shell and GitHub; a search of every output for the
  generated values (SC-7606).
- **Snapshots and drills:** the script's shell tests and its Docker test, with a changed byte and a
  missing object (SC-7608).

## Delivery waves

- **Wave 1, shared (its own pull request, merged first):** T7601 (lead: ADR 0029 addendum), T7602
  (contracts, generators, registry), then T7603 (plan-schema).
- **Wave 2, on the server:** T7604 (verifier), then T7605 (storage edge); T7606 (`data-volume`)
  beside them; T7607 (`storage` step) after T7605.
- **Wave 3, infrastructure and agents:** T7608 (volume root wiring), T7609 (Garage on a storage
  server), T7610 (design), T7611 (values and secrets), then T7612 (provision), then T7613 (rotation),
  T7614 (destroy) and T7615 (status, drift, secure, check).
- **Wave 4, backups:** T7616 (lead: ADR 0034 addendum), T7617 (snapshots), then T7618 (drills).
- **Wave 5, provider volume modules:** T7619-T7626, one per provider, in parallel.
- **Wave 6, the guide:** T7627-T7629, each beside the code it documents.
- **Wave 7:** T7630 (lead: review, `/simplify`, gate, `AGENTS.md`) and T7631 (the live pass,
  founder).
- **Pull requests:** wave 1 alone (shared files). Waves 2-6 are one pull request (AGENTS.md); the
  lead may take wave 5 as its own, since each provider package stands alone.

## Questions for the lead

- **Q1, DNS providers:** the storage hostname's records reuse the app's records module. Cloudflare
  and `none` are covered by design 2. For `bunny`, `gcore` and `dnssrv`, T7608 checks whether their
  records path takes a second name. If one can't, should design refuse a storage server with that
  DNS provider in 076 (smaller), or should 076 add it?
- **Q2, the provider catalogue:** should `opscrew providers --json` gain `capabilities.volume` in 076
  (a catalogue change the dashboard must follow), or wait for the dashboard to offer storage
  servers? This plan leaves it out.
- **Q3, the S3 drill's depth:** design 13 proves start, object count and size, not R7's read-back of
  one object. Accept, or keep R7's read-back (a small SigV4 client bundled like the verifier)?
- **Q4, the snapshot record:** design 12 drops R7's per-file manifest for the archive's hash plus
  count and size. Accept?
- **Q5, the volume size default:** `volumeGb` is required (design never picks a size the user pays
  for). Should design fill a default instead (for example from `storage.objectStorage.expected` for
  `s3`)?
- **Q6, AWS SigV4 citation (research, open point 7):** the AWS page still fetches as a stub
  (2026-12-10); it is comparison only and changes no decision. Node's `timingSafeEqual` entry was
  re-read and matches R2. Should the lead's research commit note both?

## The lead's answers (2026-12-10, binding)

- **Q1:** refuse in 076. Design refuses a storage server whose DNS provider's records path can't
  take a second name (T7608 finds out which, and T7610 refuses with a plain message naming the DNS
  providers that work).
- **Q2:** no `capabilities.volume` in the provider catalogue in 076. When 076 ships, the lead tells
  the dashboard which providers have volumes, so its release can follow (T7630).
- **Q3:** accepted. The S3 drill proves start, object count and size. A read-back needs an S3
  client on the server, which is a new script for no new kind of failure.
- **Q4:** accepted. The archive's SHA-256 plus count and size, since a live per-file manifest can
  disagree with a live archive.
- **Q5:** `volumeGb` stays required. The interview asks for it and shows the price per GB-month,
  and design never picks a size the user pays for.
- **Q6:** research's open point 7 now says `timingSafeEqual` was re-read and matches R2, and the
  SigV4 page is comparison only.


## Wave 2: the lead's decisions on the implementation (2026-12-10)

T7604, the verifier (fc47e7c88):
- **Where the keys are:**
  - The keys file is at `/etc/opscrew/keys/links.keys` in the container (`VERIFIER_KEYS_DIR`).
  - Compose mounts the server's `keys/` folder there read-only, not the single file. The writer swaps the file in with `mv -f`, and a single-file bind mount would keep showing the old one.
  - The file is re-read when its mtime, size or inode changes, checked at most once a second.
- **The keys file's form:** one trailing LF is accepted. CRLF, tabs, double spaces, a repeated `kid` or an extra line refuse every link.
- **Refusal reasons:** `method`, `length`, `path`, `query`, `exp`, `expired`, `too-far`, `kid`, `unknown-key`, `key-expired`, `sig`, `mac` and `no-keys`.
  - The log line gives counts only, once a minute.
  - `length` checks the path, at most 2,048 characters.
- **Endpoints:** `/verify` and `/healthz` answer GET only. A query Caddy leaves on `/verify` is ignored. A missing or repeated forwarded header is refused.
- **The signed path is the raw path as sent.** Escapes other than those FR-7619 refuses are allowed, so `/%41` and `/A` name one file but need their own signatures. The guide (T7628) says so.
- **`signLink`** is exported from `@opscrew/server-agent`, so T7605's Docker test and the guide's test vector make real links.
- **The guide's test vector (T7628):**
  - key: 64 `0`s; `kid`: `k1`; path: `/invoices/2026/a.pdf`; `exp`: `1767225600`;
  - `sig`: `2f4687965d7df233133c5af3faf5c7a1bb6bb54eae395c945b265afcbd11ebc6`, the same from Node and from `openssl dgst -sha256 -mac HMAC`.

PR #294, wave 1 (T7602, T7603):
- **`offering.volume.pricesAsOf`:** an ISO date-time (`IsoDateTimeSchema`), as `offering.loadBalancer.pricesAsOf` is, not a bare date.
- **Workers:** disabled workers on the storage server are skipped like disabled services.
- **The volume's name:** the provider-side volume is named `<app>-<server>-volume`, the same name destroy asks to be typed.

T7607, the `storage` host step (97a116e11):
- **No network-filter change.** SSH to a server's own sshd goes through INPUT, where the `network`
  step's rule (`allow in on <wg> to any port 22`) already admits every network member. The filter
  acts only on Docker-published ports, so a rule there would do nothing. The key's
  `from="<the network's range>"` limits the SFTP login to the private network, and only the app's
  key opens it.
- **The key file is `/etc/ssh/opscrew-storage/authorized_keys`** (root:root 0644, folder 0755). sshd
  reads it as the SFTP user, and `/etc/opscrew` is 0700 and reset by every step: the Docker test
  shows the login refused there.
- **Ownership record:** `/etc/opscrew/storage.owner` names the app that owns `opscrew-sftp` and
  `/srv/storage-edge`.
- **The SFTP user's password is `*`:** sshd doesn't count it as locked, so the key works with
  `UsePAM no`; `passwd -S` still shows it locked.
- **Open point 6:** sshd accepts `%u` in `AuthorizedKeysFile` (the drop-in keeps the literal path).
  `sftp-server -Q requests` on the pinned ubuntu:24.04 (OpenSSH 9.6) names `symlink` and `hardlink`
  only, so the drop-in sets `-P symlink,hardlink`, and a client's symlink and hard link are refused.
- **For later tasks:** T7611's lock and temporary file go in `/srv/storage-edge/keys` (the deploy
  user's, 0700, the only folder there it can write); `<root>/<app>/garage` is root:root 0700 and
  the `opscrew-storage` network is made for `s3` only (T7609); a key rotation (T7613) needs the step
  to take a list of keys.
