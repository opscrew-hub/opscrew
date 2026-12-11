# Feature Specification: A storage server of its own for an app's private files

**Feature Branch**: `claude/076-storage-server` (feature directory `specs/076-storage-server`)
**Created**: 2026-12-10
**Status**: Research done; specification, plan and tasks drafted for the lead's review
**Input**: `specs/roadmap.md` ("`076` A storage server of its own for an app's private files", the
founder, 2026-12-08; after 074, 078 and 077). Research: [research.md](research.md) R1-R9 and "Open
points and the lead's decisions"; the decisions in [plan.md](plan.md) are binding once the lead
approves them.

## Why

An app that keeps private files (invoices, uploads, exports) today has two choices: a provider's
bucket (R2 and the like), or Garage as a component on the app's own server, where the files share
the app server's disk and are lost with it. An extra server ([split placement](../../docs/guide/split-placement.md))
serves no web traffic and holds only services, and a restore drill covers only the app's server.

This feature gives an app a small server of its own for its files, created by OpsCrew or one the
user already has, never the app's production server. On a server OpsCrew creates, the files live
on a provider volume attached to it (the founder, 2026-12-10), so the storage can grow without
changing the server. The plan chooses one of two kinds:
1. **SFTP and signed links:** the app uploads over SFTP, and visitors download through links the
   app signs, which expire within minutes.
2. **S3-compatible:** Garage behind the same kind of TLS subdomain.

Snapshots, off-site copies and restore drills cover the storage server as they cover the app's
server.

## Scope

**In:**
- One storage server per environment's plan, created at a provider that has attached volumes or
  owned by the user, joined like split placement's servers.
- The volume at a created storage server: its size and price in design, its own lines in the
  approved plan, mounting it without ever reformatting data, growing it, keeping it when the server
  is replaced, and removing it only with its own typed name.
- The two kinds, one per server: SFTP with signed links, or S3-compatible.
- The values the app gets, and rotating the signing secret, the SFTP key and the S3 key.
- Snapshots on the storage server, the off-site copy, and restore drills by hand and on a schedule.
- `opscrew status`, `drift`, `secure` and `destroy` covering the storage server.
- The guide: the storage server, the signing scheme exactly, SFTP, S3, backups and drills, and the
  volumes with their cost.
- One volume module per provider that has attachable volumes (8 of the 12; research R9).

**Out:**
- Both kinds on one server, or two storage servers for one app (the lead, decision 2: a later
  feature, if asked).
- SFTP from the internet or from the user's devices over the device VPN (the lead, decision 5: a
  later extension, if asked). SFTP is reached only over the app's private network.
- A storage hostname behind Cloudflare's proxy (the origin-certificate path). The name is DNS-only
  in 076.
- Volumes at Contabo, netcup, Kamatera and Proxmox VE: a created storage server is refused there,
  and a server the user owns at that provider is offered instead (research R9 Q1).
- Provider volume snapshots (research R9 Q5); 024's snapshots are the backup.
- MinIO (research R5: the repository is archived and publishes no builds).
- Moving a storage server's data to another server, provider or location.
- An interview question, an `addon` command, MCP tools or plugin skill text for the storage server.
  The user adds it to `opscrew/plan.yaml`, as split placement's servers are added.
- Mapping the `STORAGE_*` values to other variable names.
- Portainer, this computer, hosting accounts, Cloudflare's hosting, GitHub Pages and managed
  clouds as a storage server's target (split placement already refuses them).

---

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Private files over SFTP, served by expiring links (Priority: P1)

The user adds a storage server of kind `sftp-links` to the plan. The app uploads files over SFTP
with its own key and gives visitors links it signs with a shared secret. The storage server serves
a file only for a valid, unexpired link.

**Why this priority**: It is the roadmap's main case and needs nothing the app doesn't already
have: an SFTP client and HMAC-SHA256.

**Independent Test**: The verifier's unit tests over the scheme; Docker tests of Caddy with the
verifier and of the SFTP login; a provision against fakes that renders the plans, values and files.

**Acceptance Scenarios**:

1. **Given** a plan with
   `servers: [{ name: files, target: { provider: hetzner, … }, storage: { kind: sftp-links, volumeGb: 50 } }]`,
   **When** the user runs `opscrew design`, **Then** design fills the server's location, type and
   `storage.hostname` (`storage.<the plan's domain>`) and shows the server's price, the volume's
   price and the total.
2. **When** the user runs `opscrew provision` and approves each plan by its hash, **Then** the
   server and its volume are created, the volume is mounted, the SFTP user, the storage edge and
   the DNS records are set up, and the app gets `STORAGE_URL`, `STORAGE_SIGNING_KEY_ID`,
   `STORAGE_SIGNING_SECRET`, `STORAGE_SFTP_HOST`, `STORAGE_SFTP_PORT`, `STORAGE_SFTP_USER`,
   `STORAGE_SFTP_PRIVATE_KEY` and `STORAGE_SFTP_HOST_KEY`.
3. **Given** that, **When** the app uploads `invoices/2026/a.pdf` over SFTP from the app's server,
   **Then** the file is readable at once through a link to `/invoices/2026/a.pdf` that the app
   signs as the guide describes.
4. **When** a visitor opens a link that expired more than 30 seconds ago, that expires more than 15
   minutes ahead, whose signature or path was changed, or that uses a method other than GET or
   HEAD, **Then** the storage server answers 403 and serves nothing.
5. **When** anyone tries the SFTP login from the internet, with a password, or with a key other
   than the app's, **Then** it is refused; from the app's server with the app's key, it lands in
   the app's folder and can't leave it, open a shell, forward a port or make a symlink.

### User Story 2 - A volume that grows, and that only goes with an explicit yes (Priority: P1)

**Why this priority**: The founder chose attached volumes so storage can grow without a new
server; losing the volume is losing every file.

**Independent Test**: Rendered infrastructure with a storage server (snapshots and both engines'
validation per provider); the host step's shell against fake disk tools; destroy and provision
removal tests on fakes.

**Acceptance Scenarios**:

1. **Given** a created storage server, **When** provision plans it, **Then** the volume is its own
   line in the plan, beside the server's, with its size, and design showed its monthly price.
2. **Given** a new, empty volume, **When** the volume step runs, **Then** it formats it once, mounts
   it at the storage folder by its file system's id and marks it as OpsCrew's. **Given** a volume
   that already holds a file system or a partition table, **Then** it never formats it: it mounts
   only OpsCrew's own and otherwise stops and says what it found.
3. **When** the user raises `volumeGb`, **Then** provision plans the larger size and grows the file
   system after the apply; the files stay. **When** the user lowers it, **Then** design refuses
   before any change, because providers only grow volumes.
4. **When** the server is replaced (a new server type that the provider can't resize in place),
   **Then** the volume is detached from the old server and attached to the new one, and mounted
   again without being formatted.
5. **When** a plan would delete or replace the volume (removing the storage server, `opscrew
   destroy`), **Then** the plan lists the volume as its own line with the date of the newest
   off-site copy, and the apply needs `allowDestroy` and the typed name `<app>-<server>-volume` in
   addition to the server's own typed name.
6. **Given** a provider without attachable volumes, **When** design or provision reads a created
   storage server there, **Then** it refuses before any change, names the providers that have
   volumes and offers a server the user owns instead.

### User Story 3 - S3-compatible storage on the storage server (Priority: P2)

**Why this priority**: Many apps already speak S3. It reuses the catalog's Garage, so it is a
smaller step once the server, the volume and the edge exist.

**Independent Test**: A Docker test with a real S3 client through Caddy to Garage; rendered files
and values against fakes.

**Acceptance Scenarios**:

1. **Given** `storage: { kind: s3, … }`, **When** design runs, **Then** the plan holds Garage as a
   service on that server and the bucket in `storage.objectStorage` (`provider: garage`).
2. **When** provision and the deploy have run, **Then** the app gets the catalog's S3 values with
   `AWS_ENDPOINT_URL_S3=https://<storage hostname>`, and an S3 client puts, lists, gets and makes
   presigned GET links through that endpoint (path-style).
3. **Then** Garage keeps its data on the volume, its admin API is not enabled, and nothing but S3
   on HTTPS is reachable from the internet.

### User Story 4 - Snapshots and off-site copies of the storage server (Priority: P2)

**Acceptance Scenarios**:

1. **Given** a storage server of kind `sftp-links`, **When** the user runs `opscrew snapshot`,
   **Then** the snapshot holds the app's files as one archive taken live, kept on the volume
   outside the served folder, with the file count, total size and the archive's SHA-256 in its
   record. The signing secrets are not in it.
2. **Given** kind `s3`, **Then** Garage stops alone for its copy and starts again, as every other
   service with data does, and the snapshot records the bucket's object count and size.
3. **Given** an off-site copy configured, **Then** the storage server's part is encrypted on the
   server and uploaded like every other part.
4. **Given** too little free space on the volume for the archive, **Then** the snapshot takes
   nothing and says how much space it needs.

### User Story 5 - Restore drills of the storage server (Priority: P2)

**Acceptance Scenarios**:

1. **When** the user runs `opscrew restore --drill --only <the storage part>`, **Then** the drill
   runs on the storage server, restores the latest snapshot's part into a throwaway folder with no
   outside network, and proves it: for `sftp-links`, the archive's hash, file count and size match,
   and one restored file is served through a throwaway Caddy and verifier by a link signed with a
   throwaway secret, with the same SHA-256 as the restored file; for `s3`, a throwaway Garage starts
   on the copied files and reports the recorded object count and size.
2. **Then** the approval names the drill as a removal and asks for the typed name
   `<app>-storage-drill`; the drill removes what it made and records its outcome.
3. **When** the user turns drills on a schedule on, **Then** provision installs the storage
   server's drill under the same bounds as every scheduled drill (ADR 0034 D5), and `opscrew
   status` and the scheduled check read its record.

### User Story 6 - A server the user owns as the storage server (Priority: P3)

**Acceptance Scenarios**:

1. **Given** `target: { provider: own, … }` and `storage: { kind: sftp-links, dir: /mnt/files,
   mount: true }`, **When** provision runs its host plans, **Then** the folder is checked (it
   exists, it and every folder above it belong to root and nobody else can write to them, it has
   free space, and with `mount: true` it is a mount point), never formatted, and used as the
   storage folder.
2. **When** any of these checks fails, **Then** the host plan stops before any change and says
   what to fix.
3. **When** the app is destroyed, **Then** OpsCrew removes what it installed and keeps the files
   unless the user adds `--delete-data`.

### User Story 7 - Rotating the storage credentials without breaking links (Priority: P3)

**Acceptance Scenarios**:

1. **When** the user runs `opscrew rotate storage-links`, **Then** the server first accepts the new
   key id beside the old one, the app gets the new values and redeploys, and the old key is
   refused 930 seconds after that redeploy is healthy. A link the app signed with the old key
   before the switch keeps working until it expires.
2. **When** the user runs `opscrew rotate storage-sftp`, **Then** the new public key is added, the
   app gets the new private key and redeploys, and the old key is then removed.
3. **When** the user rotates the S3 kind's key, **Then** Garage's key rotation works as it does on
   the app's server today.

### Edge Cases

- **The volume isn't there at boot** (detached, slow to appear): the server boots, nothing is
  served and nothing is written to the root disk. The containers that read or write the files
  can't start without the storage folder, SFTP logins fail, and `opscrew status` names the cause.
- **A volume that holds another file system or a partition table:** mounted only when it is
  OpsCrew's own (ext4 labelled `opscrew-data`); otherwise the step stops and describes it.
- **A volume the provider resized in its console:** drift shows the size change. When the plan's
  size is larger, the next provision grows it to that size. When it is smaller, provision refuses
  before the approval and says to raise `volumeGb` to at least the volume's size. Only provision
  can see the volume's real size; design can't.
- **Changing the kind** of a storage server that holds data, or its provider or location: refused
  at design. Its volume can't follow it, so the guide says to add a new storage server and copy
  the files.
- **A second storage server in one plan:** refused, naming the first.
- **A storage server that also runs services, web copies, worker copies, a replica or the
  monitoring stack:** refused. The `s3` kind runs exactly its one Garage service.
- **A plan without a domain:** refused; the storage hostname needs one.
- **A hostname equal to the app's domain, its `www`, an add-on's hostname, or outside the zone:**
  refused, as for Gitea's and Headscale's hostnames.
- **DNS not managed by OpsCrew** (`dns.provider: none`): design shows the A and AAAA records to
  add, as it does for the app's own records; the certificate follows once they resolve.
- **The verifier is down:** Caddy gets no 2xx from it, so the file isn't served (fail closed). The
  exact status is pinned by a Docker test.
- **A link to a folder:** no listing and no index file; the verifier also refuses a trailing `/`.
- **A file that is a web page** (`.html`, `.svg`): served with a sandboxing policy, `nosniff` and no
  referrer, so it can't act as the storage hostname or leak the link.
- **A path written another way** (`//`, `/./`, `%2F`, lower-case `%2f`, a trailing `/`, a `..`
  segment, a control byte): refused before any MAC work, so Caddy and the verifier never disagree
  on the file.
- **Link lifetime:** the app may sign for up to 15 minutes; the guide advises 2 to 5. A link that
  claims more is refused, whatever its signature.
- **The volume is full:** uploads fail, and the scheduled check's disk alert covers the storage
  folder.
- **Snapshots on the volume:** each kept snapshot is a full archive on the same volume, so design
  and the guide say how much of the volume the files can use for the number of snapshots kept.
- **A user-owned server with `AllowUsers` or `AllowGroups`:** the host plan refuses and names the
  line to add for the SFTP user.
- **Another app's storage already on a user-owned server:** refused; one app per storage server.
- **A server replacement at a provider whose docs don't say how its volume re-attaches** (Linode,
  Vultr, IONOS): the provider's module test proves it with an engine before that provider ships.
- **A scheduled `opscrew destroy`:** removes the volume with the server, after both typed names
  (the lead's decision on R9's open point). A detached volume would still be billed.

---

## Functional Requirements

### The plan

- **FR-7601 (The field):** `servers[].storage` marks an extra server as the app's storage server:
  `kind` (`sftp-links` or `s3`), `hostname`, and either `volumeGb` (a server OpsCrew creates) or
  `dir` with an optional `mount` (a server the user owns).
- **FR-7602 (One, and only storage):** at most one storage server per plan. It runs no service but,
  for `s3`, the one Garage service of `storage.objectStorage`; no web copy, worker copy, replica,
  monitoring stack or outside network member. `s3` requires `storage.objectStorage.provider:
  garage` and that Garage on the storage server; `sftp-links` allows no Garage there.
- **FR-7603 (The volume's size):** `volumeGb` is required on a created storage server and refused on
  a server the user owns: a whole number from the provider's declared minimum to its maximum. `dir`
  (required) and `mount` (optional) are allowed only on a server the user owns; `dir` is an
  absolute path, not `/`, with no `..` segment. It is neither inside nor a parent of `/srv/apps`,
  `/srv/edge`, `/srv/data`, `/srv/storage-edge`, `/proc`, `/sys`, `/dev`, `/run`, `/boot` and
  `/etc`, so `/srv` itself is refused (the off-site copy archives `dir`, and the destroy undo keeps
  it; PR #294's review, B2).
- **FR-7604 (Providers with no volume):** a created storage server at a provider whose declaration
  has no volume is refused, naming the providers that have one and offering a server the user owns
  there.
- **FR-7605 (The hostname):** a DNS name inside the plan's zone, not the app's domain, its `www`, or
  another hostname of the plan. Design fills `storage.<dns.domain>` when it is absent; a plan
  without `dns.domain` is refused.
- **FR-7606 (Design keeps it, and refuses what it can't do):** a later design keeps `storage` as
  written. Lowering `volumeGb`, changing `kind`, `target.provider` or `target.location` of a
  provisioned storage server are refused before any change, each with what to do instead.

### The server and its volume

- **FR-7607 (The join):** the storage server is joined as split placement's servers are (deploy
  login, Docker, SSH and firewall hardening, the private network, the server agent, its record),
  with ports 80 and 443 open to the internet and its SSH port public only to the admin addresses,
  as today.
- **FR-7608 (Sizing):** design picks the smallest type at the app's server's location with at
  least 2 GB of memory that holds the storage edge (or Garage) and the system's share; the user may
  name another.
- **FR-7609 (The volume in the infrastructure plan):** a created storage server gets one volume of
  `volumeGb` at its location, as its own module and plan line, attached to it. Replacing the server
  moves only the attachment. At Hetzner the volume's delete protection follows the server's and is
  lifted when the server's is.
- **FR-7610 (Mounting, never reformatting):** a host step, approved by hash, finds the volume by the
  path its provider documents, checks it is a whole, unmounted disk of the planned size, formats it
  as ext4 labelled `opscrew-data` only when `blkid` finds nothing on it, mounts it at
  `/srv/storage` by UUID with `nofail`, makes the empty mount point immutable, and writes a marker
  on the volume. It never passes a force flag, never guesses a disk and never touches the root
  disk's.
- **FR-7611 (Growing):** a larger `volumeGb` is planned as an in-place resize; the step then grows
  the file system while mounted. Where the provider's declaration says a resize needs the server
  stopped, or doesn't say, the plan says so before the approval.
- **FR-7612 (A user-owned folder):** on a server the user owns, the same step only checks `dir`
  (FR-7603, User Story 6) and writes the marker.
- **FR-7613 (Fail closed without the volume):** every container that reads or writes the storage
  folder mounts a path under it that Docker must not create, so it can't start while the volume is
  missing.

### SFTP and signed links (`sftp-links`)

- **FR-7614 (The SFTP user):** one key-only user, `opscrew-sftp`, with no password and no shell,
  chrooted to the app's storage folder and starting in `/files`, through OpenSSH's in-process SFTP
  server with the umask `0027`. It can't open a TTY, forward ports or X11, or make symlinks or hard
  links. Its key sits in a root-owned file outside the chroot and is limited to the private
  network's addresses. The settings live in one drop-in of their own, checked with `sshd -t` and
  applied under the same safety switch as OpsCrew's sshd step.
- **FR-7615 (The storage edge):** a Compose project of OpsCrew's on the storage server: the pinned
  Caddy, with TLS from its own ACME on `hostname`, one route that asks the verifier and then serves
  the files folder read-only, no directory listing, no access log, and these headers on every file:
  `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff`, `Referrer-Policy:
  no-referrer` and `Cache-Control: private`.
- **FR-7616 (The verifier):** a small OpsCrew program on the pinned Node image, on an internal
  network with no published port, read-only, with no capabilities and a memory limit set from a
  Docker test's measurement. It answers 204 for a valid link and 403 otherwise, and logs no path,
  query or secret.
- **FR-7617 (The link):** `https://<hostname>/<path>?exp=<unix seconds>&kid=<key id>&sig=<64 hex>`.
  - The query holds exactly `exp`, `kid` and `sig`, each once, in any order.
  - `exp` is 1 to 12 decimal digits; `kid` is 1 to 8 of `a-z0-9`; `sig` is exactly 64 lower-case hex
    characters.
- **FR-7618 (The signed string):** the UTF-8 bytes of four lines joined by LF, with no trailing LF:
  `OPSCREW-STORAGE-1`, `GET`, the raw request path exactly as in the link (from the first `/` to
  before `?`), and `exp` as written. `sig` is the lower-case hex of HMAC-SHA256 under the secret
  that `kid` names, the secret being the 32 bytes its 64 hex characters encode. HEAD is checked as
  GET; any other method is refused.
- **FR-7619 (The path form):** `/` then one or more segments separated by single `/`. Each segment
  is one or more of `A-Z a-z 0-9 . _ ~ -` or `%XX` with upper-case hex. No segment is `.` or `..`,
  no `%2F`, `%5C`, `%2E`, `%00` or encoded control byte (`%01` to `%1F`, `%7F`), no empty segment,
  no trailing `/`, and at most 2,048 characters. Anything else is refused before the MAC is
  computed.
- **FR-7620 (Time):** valid while `now <= exp + 30` (30 seconds of skew, after the expiry only), and
  refused when `exp > now + 900`, whatever the app signed. The server's clock is the time sync
  every OpsCrew server runs.
- **FR-7621 (The comparison):** the MAC is compared as 32 raw bytes in constant time.
- **FR-7622 (The keys file):** one or two lines `<kid> <secret>` or `<kid> <secret> <until>`,
  where `until` is Unix seconds after which that key is refused. The verifier reads it again when
  it changes, with no restart. It is written only over the deploy login, from standard input,
  mode 0600, and is never in a plan, a Compose file, a Caddyfile, a snapshot or a log.

### S3-compatible (`s3`)

- **FR-7623 (Garage on the storage server):** the catalog's Garage, one node, path-style, with no
  admin API, its data on the storage folder, deployed by the app's deploy as split placement
  deploys a service on another server. The deploy stops before changing anything on the storage
  server when the volume's marker is missing.
- **FR-7624 (Behind the edge):** Caddy on the storage server reverse-proxies `hostname` to Garage's
  S3 port and keeps the request's `Host`, so signed S3 requests and presigned links verify.
- **FR-7625 (The endpoint):** the app's `AWS_ENDPOINT_URL_S3` is `https://<hostname>`, for the
  app's own calls and for presigned links alike.

### The app's values

- **FR-7626 (Links kind values):** `STORAGE_URL` (`https://<hostname>`), `STORAGE_SIGNING_KEY_ID`,
  `STORAGE_SIGNING_SECRET` (secret), `STORAGE_SFTP_HOST` (the storage server's private address),
  `STORAGE_SFTP_PORT`, `STORAGE_SFTP_USER`, `STORAGE_SFTP_PRIVATE_KEY` (secret) and
  `STORAGE_SFTP_HOST_KEY` (the server's public host key, as a known-hosts entry's key).
- **FR-7627 (Where the secrets live):** generated on this computer and kept with OpsCrew's
  generated values; the SFTP key pair is made there and the server gets only the public half.
  None of them goes into a prompt, a log, the audit log, a report, a plan, a committed file or a
  fixture.

### Rotation

- **FR-7628 (`rotate storage-links`):** the server accepts the new key id first; the app gets the
  new values and redeploys; once that deploy is healthy, the old line gets `until` = that time plus
  930 seconds. A run that stops part way resumes from the staged values. The next write drops
  expired lines.
- **FR-7629 (`rotate storage-sftp`):** the new public key is added, the app's values change and it
  redeploys, then the old public key is removed.
- **FR-7630 (The inventory):** `opscrew rotate` lists both, with what each rotation changes; the
  `s3` kind's key rotates through Garage's existing rotation.

### Backups

- **FR-7631 (The snapshot part):** `sftp-links`: the files folder as one archive taken live, with
  the file count, the total size and the archive's SHA-256 in the snapshot's record. `s3`: Garage's
  existing stop-copy-start part, with the bucket's object count and size read just before the stop.
  Both are kept in `.snapshots` on the volume, outside the app's chroot.
- **FR-7632 (Space):** a snapshot on the storage server needs free space on the volume of at least
  the files' size and 1 GiB, else it takes nothing and says how much is needed. A drill needs the
  archive's size and 1 GiB.
- **FR-7633 (Off-site):** the storage server's part goes into the off-site copy as every part does.
  Design shows the volume's size times the copies kept, with its monthly cost where OpsCrew knows
  the off-site storage's price (the lead, decision 3: no separate threshold or question).

### Drills

- **FR-7634 (By hand):** `opscrew restore --drill --only <part>` with the storage server's part runs
  the drill on the storage server through a host plan approved by its hash, with `allowDestroy` and
  the typed name `<app>-storage-drill`. Its proof is User Story 5's.
- **FR-7635 (Cut off):** the drill's containers are on an `internal: true` network with no
  published port, no hostname, no DNS record, no certificate and no SFTP user; its throwaway secret
  is made on the server, used once and removed with the copy.
- **FR-7636 (On a schedule):** with `snapshots.drills.schedule` on, the storage server's deploy
  user's crontab gets the drill under ADR 0034 D5's bounds: only its own names, only the latest
  snapshot, no outside network, it removes what it made, the lock, the disk and memory checks, and a
  30-minute limit. Each run is recorded on the storage server, shown by `opscrew status` and read by
  the scheduled check.

### Design, cost and destroy

- **FR-7637 (Cost):** design shows the storage server's price, the volume as its own line
  ("storage volume, 50 GB": `volumeGb` times the price per GB-month, from the provider's live price
  where it has one, else its dated static price), whether it is billed by the hour or the month,
  that a detached volume is still billed, and the off-site line of FR-7633. Each counts in the
  budget and the total.
- **FR-7638 (Destroy):** `opscrew destroy` and a provision that removes the storage server list the
  volume as its own line, with the newest off-site copy's date, before the approval; they need
  `allowDestroy`, the server's typed name and `<app>-<server>-volume`. On a server the user owns,
  destroy removes what OpsCrew installed (the storage edge, the SFTP user, its drop-in and keys, the
  crontab line) and keeps the files unless `--delete-data`.

### Status, drift and checks

- **FR-7639 (Status):** `opscrew status` shows the storage server's kind, hostname, the volume's
  size and use, whether it is mounted with its marker, whether the storage edge answers, and the
  last snapshot and drill.
- **FR-7640 (Drift):** drift reports the volume's size, attachment and name from the
  infrastructure, and the mount and marker from a read-only host check.
- **FR-7641 (Secure):** `opscrew secure` checks that a request without a valid link gets 403, that
  the SFTP user's settings are in place, and that Garage's admin port is not reachable.

### The guide

- **FR-7642 (Pages):** a page for the storage server (both kinds, the plan, SFTP, S3, volumes and
  their cost, rotation, destroy, what can go wrong), a page for the signing scheme exactly as
  FR-7617-FR-7622 with a test vector and a shell and a Node.js example, rows for the storage
  server in the snapshots guide, and a "Block storage" line on each provider's page.

## Success Criteria

- **SC-7601:** For each rule of FR-7617-FR-7621, one test of the verifier accepts the valid case and
  one refuses each invalid case, and the guide's test vector is checked by a test against the
  verifier's own code.
- **SC-7602:** No path refused by FR-7619 reaches the MAC (a test counts MAC calls), and no path the
  form accepts is served as another file than the one it names (a Docker test with Caddy).
- **SC-7603:** With the volume detached, no file is served and no byte is written to the root disk's
  storage folder (a test of the rendered mounts and the step's immutable mount point).
- **SC-7604:** No plan formats a disk that `blkid` reports anything on: one shell test for each of
  an empty disk, ext4 labelled `opscrew-data`, another ext4, another file system, a partition table,
  a wrong size and a missing path.
- **SC-7605:** Every plan that deletes or replaces a volume needs `<app>-<server>-volume` typed, in
  provision and in destroy (a test each), and a server replacement plans no volume deletion at
  each provider (a module test with an engine).
- **SC-7606:** No secret of this feature appears in any rendered file, plan, audit entry, report,
  log line or snapshot record (a test that searches the outputs for the generated values).
- **SC-7607:** The 7 points the lead asked to prove (research, open point 6) each have a Docker test,
  and each result is in the guide or the plan.
- **SC-7608:** A drill of each kind passes on a good snapshot and fails, with the right outcome, on
  an archive with one byte changed (sftp-links) and on a Garage copy missing an object (s3).
- **SC-7609:** Design's total for a storage server equals the server's price plus `volumeGb` times
  the provider's per-GB price, at every provider that declares a volume (a table test).
- **SC-7610:** The live pass at one provider (the founder's account, a 10 GB volume): upload over
  SFTP, a signed link, a refused expired link, grow to 20 GB, a snapshot, a drill, and destroy,
  recorded in `docs/e2e-coverage.md`.

## Security & Trust Boundaries

- **Constitution I:** the server, its volume, the volume's growth and removal, the DNS records, and
  every host step (mount, SFTP, edge, drill schedule) go through a plan approved by its hash.
  Deleting or replacing the volume, removing a drill's copy and removing the storage server each
  need `allowDestroy` and their typed names. The scheduled drill is ADR 0034's standing approval
  with the same bounds (a lead-written addendum), not a new one.
- **Constitution IV:** the signing secrets, the SFTP private key and Garage's keys are generated on
  this computer and reach only the app's values and the server's 0600 files; the verifier and
  Caddy never log a link's query.
- **Fail closed:** a dead verifier, a missing volume, an unknown key id, an odd path, a wrong
  method or a stale link all mean nothing is served.
- **SFTP reach:** the key works only from the private network's addresses; public SSH stays as it
  is today (admin addresses only).
- **What the S3 kind exposes:** Garage's S3 API, behind TLS, to anyone with its key. Its admin API
  is off.
- **Who can exceed the bounds:** anything with root on the storage server, and the deploy user
  (which holds the keys file and Docker), can read every file and serve any. The guide says so, as
  it does for the other programs on a server.
