# Feature Specification: Encryption at rest for an app's data on a server

**Feature Branch**: `081-encryption-at-rest` (feature directory `specs/081-encryption-at-rest`)
**Created**: 2026-12-12
**Status**: Draft for the lead's review; the constitution amendment waits on the founder
**Input**: the founder's request and decisions (2026-12-12, `specs/roadmap.md`, 081): an app's
databases and kept data are encrypted on disk with LUKS2, off by default, opted into per
environment; no usable key on the server's disk, in the provider's backups and images, or in a
volume snapshot; after a reboot the data stays locked until `opscrew unlock`, the next deploy or
the scheduled check opens it. Research: [research.md](research.md). For 0.2.16.

## Why

A server's disk is copied more often than its owner thinks: the provider's whole-server backups
and snapshots, a volume snapshot, an image left behind after the server is deleted, a disk the
provider retires. Today each copy holds the app's database and files in the clear. Anyone who gets
a copy (the provider's staff, a leaked image restored in another account) reads the data without
ever reaching the running server.

Encrypting the data with a key that never sits on that disk closes this gap. It doesn't defend a
running, unlocked server (root there reads everything), and the guide says so.

## Scope

**In:**
- An environment's data services (the catalog's databases and every service with a data folder),
  its kept data (`storage.files`, `storage.sqlite`, `storage.volumes`), its snapshots and its
  restore drills' copies, on one LUKS2 container per environment.
- `vps-compose` on a server OpsCrew created and on a server the user owns (home servers included).
- The backing: a provider block volume where the provider declares one (076's `volume` capability),
  otherwise a pre-allocated LUKS2 file under `/srv`; always the file on a server the user owns.
- Opt-in per environment: `encryptData` in the requirements (the default for every environment
  design creates) and `opscrew design --encrypt-data` / `--no-encrypt-data` for one environment.
- Unlocking after a reboot by any of: `opscrew unlock` from the user's computer, the next deploy run,
  the scheduled check (017). The scheduled check's unlock is a new standing approval (ADR 0044).
- The edge's plain 503 "locked" page while the data is locked.
- `opscrew status` (locked or unlocked), the scheduled check's alert, rotation of the key
  (`opscrew rotate data-key`) and of the unlock login (`unlock-key`), the LUKS header's backup.
- Turning it on for a deployed app (a one-time move with announced downtime) and off (a
  destroy-class change).
- Swap: off on a server OpsCrew created; refused on a server the user owns while unencrypted swap
  is on, unless the user accepts it with a typed confirmation.
- SecOps checks that fail closed when the key would reach a disk, a plan, a log or state.
- The guide page `docs/guide/encryption-at-rest.md`, and one live pass on a small server.

**Out:**
- Tang/Clevis or any network-bound unlock (research R3b), and TPM pins (no VPS here offers one).
- Encrypting the root disk, Docker's image store, container logs, the app's secrets file
  (`app.env`), core dumps or anything else outside the encrypted mount. The guide lists them.
- Data placed on another server of the environment (split placement's extra servers, a database
  replica, 076's storage server): design refuses encryption with such data in v1 and says why.
- Portainer, Docker Swarm (075), hosting accounts, `localhost`, previews (022) and every
  server-less target: refused before any change.
- CI platforms other than GitHub Actions (039): design refuses encryption there in v1, since two of
  the three unlocks run in CI.
- `opscrew retarget` and moving an encrypted environment to another server: refused in v1, with the
  way round (turn encryption off, move, turn it on).
- Re-encrypting the volume key itself (`cryptsetup reencrypt`): a rotation changes the passphrase
  only (research R6), and the guide says what that means for older backups.
- A choice of fewer unlocks (for example "only `opscrew unlock`"): the founder chose all three.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A new app's data is encrypted from the first deploy (Priority: P1)

**Why this priority**: it is the feature.

**Independent Test**: agents and template tests design, provision and deploy an app with
PostgreSQL and kept files with `--encrypt-data` against fake host shells and fake providers, then
read the plans, the rendered files and the commands.

**Acceptance Scenarios**:

1. **Given** requirements with `encryptData: true` and a Hetzner target, **When** the user runs
   `opscrew design`, **Then** the plan has `dataEncryption` with its backing, its size and its cost
   line, and the summary says "After a reboot, the data stays locked until the next deploy, the
   scheduled check (every 15 minutes) or `opscrew unlock` opens it; until then the site answers 503".
2. **Given** that plan, **When** the user runs `opscrew provision` and approves each plan by its
   hash, **Then** the server has a LUKS2 container opened with a random key that went over SSH on
   standard input, mounted at `/srv/crypt/<app>`, and the key is in the user's encrypted secrets and
   the GitHub environment's secrets, and nowhere on the server's disk.
3. **Given** the first deploy, **When** it runs, **Then** every data folder, named volume, snapshot
   and drill copy of the environment is inside `/srv/crypt/<app>`, and nothing under `/srv/data/<app>`
   or `/var/lib/docker/volumes` holds the environment's data.

---

### User Story 2 - After a reboot, the data stays locked until one of three unlocks (Priority: P1)

**Why this priority**: without a safe unlock, the feature is an outage.

**Independent Test**: shell tests of the unlock script with fake `cryptsetup`, `losetup`, `mount`
and `systemctl`, a Docker test with the real tools in a privileged container, and agents tests of
`opscrew unlock`; the live pass reboots a real server.

**Acceptance Scenarios**:

1. **Given** an encrypted environment, **When** its server reboots, **Then** the edge, the server
   agent and other apps come up, the environment's containers stay down, nothing is written under
   `/srv/crypt/<app>`, and its site answers 503 with the "locked" page.
2. **Given** a locked environment, **When** the scheduled check runs, **Then** it reads "locked"
   over the check key, then a job in the environment's GitHub environment sends the key on standard
   input over the unlock key, whose forced command runs only the unlock script for this app; the
   script opens, mounts and starts the app, writes one line on the server, and the site answers.
3. **Given** a locked environment, **When** a deploy runs, **Then** it unlocks first; with a wrong
   key, the deploy stops before its switch and changes nothing.
4. **Given** a locked environment, **When** the user runs `opscrew unlock --env prod`, **Then**
   OpsCrew shows what it will open and start, bound to the server's boot by its hash, and after the
   approval sends the key from the user's secrets.

---

### User Story 3 - Status, alerts and rotation (Priority: P2)

**Independent Test**: agents tests of `status`, the check's alert and `rotate data-key` against
fake shells and a fake GitHub.

**Acceptance Scenarios**:

1. **Given** an encrypted environment, **When** the user runs `opscrew status`, **Then** it shows
   "Data: encrypted (file, 20 GB, 31% used), unlocked at 09:12 UTC by the scheduled check" or
   "locked since the server started at 09:05 UTC", and the last unlock attempts.
2. **Given** a locked environment whose unlock fails (a wrong key), **When** the scheduled check
   runs, **Then** it opens one issue saying the data is locked and why, and the issue closes once
   unlocked.
3. **Given** an encrypted environment, **When** the user runs `opscrew rotate data-key`, **Then** a
   new key is added and tested, saved in both stores, then the old key slot is removed, the header
   is backed up again, and the app keeps running throughout.

---

### User Story 4 - Turning it on for a deployed app, and off again (Priority: P2)

**Independent Test**: agents tests of the move's and the removal's plans, and a Docker test of the
move with a PostgreSQL data folder.

**Acceptance Scenarios**:

1. **Given** a deployed app with data, **When** the user turns encryption on and provisions,
   **Then** the plan announces the downtime (stop, copy, start), its estimate from the data's size,
   and what stays in older provider backups; after approval the data moves, the app is checked
   healthy on the encrypted copy, and only then is the old folder removed.
2. **Given** an encrypted environment, **When** the user turns encryption off, **Then** the plan is
   destroy-class: it needs `allowDestroy` and `<app>-encryption` typed, moves the data back, then
   closes and removes the container (and the volume, with its own typed name).

---

### User Story 5 - A server the user owns (Priority: P3)

1. **Given** an own server with unencrypted swap on, **When** design or provision runs, **Then**
   it refuses, naming the swap device and how to turn it off, unless the plan has
   `unencryptedSwap: accepted` and the user types `<app>-swap` at the approval.
2. **Given** an own server, **Then** the backing is always the file, and the unlock works the same.

### Edge Cases

- **The check is off** (`observability.check` disabled): the plan's sentence names only the deploy
  and `opscrew unlock`.
- **The GitHub environment needs a reviewer:** the scheduled unlock job waits for that approval;
  design and the guide say so.
- **079's stopped marker:** an unlock opens and mounts but doesn't start a stopped app.
- **An unlock while unlocked:** the script drains standing input, writes "already unlocked" and
  changes nothing.
- **Two unlocks at once** (the check and a deploy): the second waits on the script's lock, then
  finds it unlocked.
- **A wrong key:** nothing is mounted, a loop device it attached is detached, one line is written,
  and the caller fails with a plain message; the key is never printed.
- **A volume or file that isn't this app's:** the script finds the marker inside wrong or missing,
  unmounts, closes and refuses.
- **The root disk is too small for the file:** design picks a bigger size or the volume; provision
  refuses below the file plus 2 GiB free.
- **A hard power loss:** the containers never got their stop; at boot Docker finds their binds
  missing and leaves them exited, with no restart loop and nothing written (a Docker test).
- **A snapshot or drill while locked:** skipped, never a failure; the check reports "locked".
- **The data outgrows the container:** a larger `sizeGb` grows it online; a smaller one is refused.
- **Rotation interrupted:** both keys work until the old slot is removed; `rotate data-key` again
  finishes it.
- **A preview environment, Portainer, Swarm, a hosting account, `localhost`, a server-less
  target, another CI platform, data on another server:** refused by design before any change.

## Requirements *(mandatory)*

### The plan and design

- **FR-8101 (Off by default):** without `encryptData` in the requirements, `--encrypt-data` or
  `dataEncryption` in the plan, nothing of this feature is planned, rendered or installed, and every
  existing plan parses and renders byte for byte as before.
- **FR-8102 (Opt-in per environment):** `encryptData: true` in the requirements is the default for
  every environment design creates; `opscrew design --env <name> --encrypt-data` or
  `--no-encrypt-data` sets one environment's plan. A later design keeps each plan's own
  `dataEncryption`.
- **FR-8103 (The plan field):** `dataEncryption: { backing: "volume" | "file", sizeGb,
  unencryptedSwap?: "accepted" }`. `backing: volume` only where the provider declares `volume`;
  `file` everywhere else and always on an own server. `sizeGb` within the volume's limits or, for a
  file, 1 to 1024. `unencryptedSwap` only on an own server.
- **FR-8104 (Where it is refused):** design and the schema refuse it, before any change, with a
  plain message naming the reason and what to do: a target other than `vps-compose` on a created or
  own server; a preview environment; a data service, kept data or replica on a server other than
  the app's own; a deploy pipeline other than GitHub Actions.
- **FR-8105 (Size and cost):** design sizes the container at the data's disk share (080's PostgreSQL
  and kept-data rows) times two for snapshots, at least the volume's minimum (or 5 GB for a file),
  shows the volume as its own cost line, and for a file adds the size to the server's disk need.
- **FR-8106 (The locked sentence):** design's summary, the host plan and the guide say: "After a
  reboot, the data stays locked until <the unlocks that are on> opens it; until then the site
  answers 503." With the check off, the check is not named. With the GitHub environment's reviewers
  on, it adds that the scheduled unlock waits for a reviewer.

### On the server

- **FR-8107 (The container):** one LUKS2 container per environment, on the volume's
  `/dev/disk/by-id/` path or a file under `/srv/opscrew-crypt/`, formatted only when `blkid -p`
  finds nothing on it, with ext4 inside labelled `opscrew-crypt` and the marker
  `opscrew-crypt 1 <app>` at its top.
- **FR-8108 (The key):** 32 random bytes from this computer, base64 on one line. It reaches the
  server only on standard input to `cryptsetup … --key-file=-`. It is never in an argument, an
  environment variable on the server, a file on any disk of the server, the host plan, cloud-init,
  the infrastructure plan, state, tfvars, a rendered file, a log or an audit entry. Plans and
  records name it by its id (the first 12 hex characters of its SHA-256).
- **FR-8109 (The mount point):** `/srv/crypt/<app>`, root's, empty and immutable (`chattr +i`)
  while nothing is mounted there, on created and own servers. A root file system that refuses the
  attribute stops the step with a plain message.
- **FR-8110 (Fail closed while locked):** the environment's containers bind only paths inside the
  mount with `create_host_path: false`, and named volumes are local-driver binds into it, so a
  container that starts while locked fails to start and writes nothing on the root disk.
- **FR-8111 (Nothing starts before the unlock):** a systemd unit per environment
  (`opscrew-crypt-<app>.service`) stops the environment's Compose project at shutdown, is never
  enabled at boot, and is started only by the unlock script after the mount is checked. The edge,
  the server agent and other apps don't wait for it.
- **FR-8112 (The unlock script):** `/usr/local/sbin/opscrew-unlock <app> <check|deploy|user>`,
  root's, installed by the host plan with its SHA-256 in the plan. It reads its device from the
  app's root-owned config, opens it with the key from standard input (which it never reads itself),
  mounts it, checks the marker, writes the tmpfs marker `/run/opscrew/unlocked/<app>`, starts the
  unit unless 079's `.stopped` marker is there, and appends `<UTC time> <source> <outcome>` to
  `/srv/apps/<app>/.crypt/unlock.log`. It does nothing else: it never formats, adds or removes a key
  slot, resizes, or touches another app.
- **FR-8113 (Swap):** on a created server, the host plan turns every swap device off that isn't
  zram or dm-crypt with a random key, and comments its fstab line out. On an own server, design
  and provision refuse while such swap is on, unless `unencryptedSwap: accepted` and the typed
  `<app>-swap`.
- **FR-8114 (The locked page):** the edge (Caddy or nginx) answers every request for the
  environment's hosts with 503, `Retry-After: 300`, and a plain page saying the data is locked
  after a restart, while `/run/opscrew/unlocked/<app>` is missing; then proxies as before.

### Unlocking

- **FR-8115 (The scheduled unlock, a standing approval):** the host plan installs the unlock key's
  line (`restrict,command="sudo -n /usr/local/sbin/opscrew-unlock <app> check"`) and a sudoers rule
  allowing the deploy user exactly the script with this app and its three sources (and FR-8124's
  header script with this app, which reads only). The scheduled check reads
  "locked" with the check key; a job per locked environment, in that environment's GitHub
  environment, sends the key over the unlock key. The plan names every bound (FR-8112) and the
  key's fingerprint. Changing a bound is a new plan and a new approval.
- **FR-8116 (The deploy's unlock):** before its switch, the deploy runs the same script with
  `deploy`; a failure stops the deploy with nothing changed.
- **FR-8117 (`opscrew unlock`):** reads the key from the user's secrets, shows a plan bound to the
  server's boot id by its hash, and after approval (`--approve <hash>` non-interactively) runs the
  script with `user`. `opscrew reboot` of an encrypted environment includes the unlock in its plan
  and runs it once the server is back.
- **FR-8118 (Commands that need the data):** `snapshot`, `restore`, `restore --drill`, `start`,
  `restart` and `rollback` refuse while locked, saying to run `opscrew unlock` first.

### Status, alerts, rotation, backups

- **FR-8119 (Status):** `opscrew status` shows encrypted or not, the backing and size and use, locked
  (since the boot) or unlocked (when and by which source), and the last five unlock lines. Drift
  reports a missing marker, mount or unit.
- **FR-8120 (The check):** the check key's command prints `scheduled <app> crypt locked|unlocked`;
  locked longer than two check intervals, or a failed unlock, opens one issue; while locked, missing
  scheduled snapshots are reported as "locked", not as failures.
- **FR-8121 (Controllers):** the scaling controller and the crash-loop rollback (058) take no action
  while the environment is locked, and the uptime report (046) says "locked".
- **FR-8122 (Rotating the key):** `opscrew rotate data-key` adds a new key slot with the old key,
  tests the new key, saves it in the user's secrets and the GitHub environment, then removes the old
  slot and backs the header up again. Interrupted, it resumes. It says plainly that backups made
  before the rotation still open with the old key.
- **FR-8123 (Rotating the unlock login):** `unlock-key` joins the rotation inventory beside
  `check-key`.
- **FR-8124 (The header's backup):** after format and after each rotation, the header backup comes
  back to this computer and is kept age-encrypted to the environment's recipients under
  `.opscrew/crypt/<env>/`. Each snapshot also holds it as the part `crypt-header`, which the
  read-only script `/usr/local/sbin/opscrew-crypt-header <app>` prints, so each off-site copy carries
  it, age-encrypted like every part.
- **FR-8125 (Snapshots and drills):** snapshots are written inside the mount (`.snapshots` points
  there); scheduled snapshots and drills skip while locked; drills restore into a copy inside the
  mount, and their free-space check reads the encrypted file system. Neither needs the key.

### Moving data in and out

- **FR-8126 (Turning it on for a deployed app):** a one-time host plan, approved by its hash, with
  the typed `<app>-encrypt`: it states the downtime and its estimate, stops the environment, copies
  every data folder, named volume and snapshot into the mount, checks the copy (file count and
  bytes), starts the app from it and waits for its health check, and only then removes the old
  folders and runs `fstrim`. Any failure before the removal starts the app on the old data.
- **FR-8127 (Turning it off):** destroy-class: `allowDestroy` and `<app>-encryption` typed (and the
  volume's own typed name when it goes). It moves the data back to `/srv/data/<app>`, checks it,
  starts the app, then closes the container, removes the file (or the volume through the
  infrastructure plan), the script, the unit, the sudoers rule and the unlock key's line, and
  deletes the key from the GitHub environment. The user's secrets keep the key until the user
  removes it, since older backups need it.

### Checks and the guide

- **FR-8128 (SecOps fails closed):** a plan is blocked when the key's value (or its base64-decoded
  bytes in hex) appears in the host plan, a rendered file, the infrastructure plan or state, a
  cloud-init file, or the audit entries; when a workflow uses the key's secret other than in the
  unlock steps' `env:` piped to `ssh`'s standard input; when the script writes its standard input
  anywhere or turns on `set -x`; when an app variable is named `OPSCREW_DATA_KEY`.
- **FR-8129 (The guide):** `docs/guide/encryption-at-rest.md`: what it protects and what it
  doesn't (research R7), turning it on and off, the three unlocks and the locked page, where the key
  lives and who can use it, rotation and older backups, swap, what stays unencrypted, the header
  backup, the cost and the live pass's measured overhead.

## Success Criteria *(mandatory)*

- **SC-8101:** With a fake key planted, no rendered file, plan, state, log line, audit entry or
  report of a designed, provisioned, deployed, unlocked and rotated environment contains it, in
  any encoding a test searches (base64, hex, the raw bytes).
- **SC-8102:** While locked, no byte is written under `/srv/crypt/<app>` or `/srv/data/<app>` on the
  root disk, and no container of the environment runs or restarts (a Docker test that restarts
  the daemon).
- **SC-8103:** The unlock key can do nothing but unlock this app: a shell test of the key line and
  sudoers rule shows any other command, app or source is refused.
- **SC-8104:** No plan formats a device or file `blkid -p` reports anything on (a shell test per
  case, as 076's SC-7604).
- **SC-8105:** Every unlock path has a test for success, a wrong key, already unlocked, a wrong
  volume and two at once.
- **SC-8106:** Every existing plan without the field renders byte for byte as before (snapshot
  tests unchanged).
- **SC-8107:** The live pass on one small server: provision, deploy, reboot, the locked page, each
  unlock, the key absent from the disk, rotation, a snapshot and a drill, the move in and out,
  recorded in `docs/e2e-coverage.md`.

## Security & Trust Boundaries

- **Constitution I:** the container, its format, the mount point, the script, the unit, the sudoers
  rule, the unlock key, swap, growth, the move in and the removal are host plans approved by hash
  (the volume and its removal in the infrastructure plan). The scheduled check's and the deploy's
  unlock are ADR 0044's standing approval, under the proposed Principle I sentence in
  [constitution-amendment.md](constitution-amendment.md). `opscrew unlock` is approved by its hash.
- **Constitution IV:** the key is generated on this computer, kept in the SOPS/age copy and the
  GitHub environment's secrets, registered with the redactor wherever it is handled, and reaches
  the server only on standard input.
- **Who can read the data anyway:** root on the running, unlocked server and anything that becomes
  root there (the deploy user, through the docker group, and a deploy runner on the server);
  whoever controls the repository's workflows or the GitHub environment's secrets; whoever holds an
  age identity of the secrets copy. The guide, design's summary and the plan say so.
- **Not covered:** memory (the volume key and plaintext pages in RAM), a provider with live access
  to the running guest, data outside the mount, and file sizes and access patterns.
