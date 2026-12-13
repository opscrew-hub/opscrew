# Implementation Plan: 081 Encryption at rest for an app's data on a server

**Spec**: [spec.md](spec.md) · **Research**: [research.md](research.md) · **Tasks**: [tasks.md](tasks.md)
**ADR**: [0044](../../docs/adr/0044-encryption-at-rest-unlock.md) (draft) · **Constitution**:
[constitution-amendment.md](constitution-amendment.md) (proposed, waits on the founder)
**Related**: ADR 0011 (host plans), 0022 (root through Docker), 0026, 0033, 0034, 0042, 0043
(standing approvals), 076 (volumes, the `data-volume` step's never-reformat rule), 079 (the
`.stopped` marker), 017 (the scheduled check and its forced-command key), 024 (snapshots and
off-site copies), 078 (SOPS/age).

## Summary

One LUKS2 container per encrypted environment, on a provider volume or a pre-allocated file,
mounted at `/srv/crypt/<app>`. Everything the environment keeps (data folders, named volumes,
snapshots, drill copies) moves under that mount. The key is 32 random bytes kept in the user's
SOPS/age copy and the GitHub environment's secrets, and reaches the server only on standard input
to `cryptsetup open --key-file=-`. After a reboot the mount is absent, the environment's containers
stay down, and the edge answers 503 "locked" until one of three callers runs a fixed unlock script:
`opscrew unlock`, the deploy, or the scheduled check through a forced-command key (the new standing
approval, ADR 0044).

## Technical Context

- **Language/Version:** TypeScript strict ESM on Node.js `>=22.9`; POSIX `sh` for the scripts on the
  server.
- **Primary dependencies:** none new in the repository. On the server: the distribution's
  `cryptsetup`, `sudo`, `util-linux` (`losetup`, `fallocate`, `mountpoint`, `blkid`, `fstrim`),
  `e2fsprogs` (`mkfs.ext4`, `resize2fs`, `chattr`), installed by the host step when absent (Debian and
  Ubuntu package names).
- **Testing:** Vitest, offline. Shell tests against fake tools on `PATH` (as the ssh-host and
  workflow tests do). Docker tests (`OPSCREW_DOCKER_TESTS=1`) for the points research couldn't settle
  (design 14); those with `cryptsetup` need a privileged container with loop devices and skip with a
  clear message otherwise.
- **Packages:**
  - `@opscrew/plan-schema`: **shared** (wave 1): `dataEncryption`, `encryptData`, their rules.
  - `@opscrew/connector-ssh-host`: the scripts, the `data-crypt` host step, the `unlock-key`
    add-on, the move in and out, the check key's `crypt` line.
  - `@opscrew/iac-templates`: the data root, named volumes, the edge's locked page, the deploy's
    unlock, the check's unlock jobs, snapshots and drills, the app server's volume module call.
  - `@opscrew/agents`: design, provision, `unlock`, status, drift, rotation, the guards.
  - `@opscrew/secops`: the `data-encryption` policies.
  - `opscrew` (CLI): `opscrew unlock`, `design --encrypt-data`, `rotate data-key`.
- **The agents' provider wiring** (`packages/agents/src/providers`): **none expected.** Design reads
  the `volume` capability from the registry as 076's `design/storage-server.ts` does. A task that
  finds it needs a change there stops and asks on the `[081]` issue.
- **Guide pages:** a new `docs/guide/encryption-at-rest.md`; rows in `snapshots.md`; a line in
  `own-server.md` (swap) and `security.md`'s `opscrew reboot` section.

## The lead's decisions (2026-12-12, binding)

1. **Backing:** a provider block volume where the target offers one (076's `volume` capability),
   otherwise a pre-allocated LUKS2 file under `/srv`; on an own server, the file.
2. **Key:** 32 random bytes, base64 on one line, in the SOPS/age secrets like other generated
   values and in the CI secrets for the deploy and scheduled runs; sent over SSH on standard input to
   `cryptsetup open --key-file=-`; never on the server's disk.
3. **Mount point:** `/srv/crypt/<app>`, empty and immutable on a created server; the data services
   and kept data bind under it.
4. **After a reboot:** the containers that use the data don't start, write to the root disk or
   crash-loop before the unlock; the unlock opens, mounts and starts them; meanwhile the edge answers
   503 "locked". The mechanism is design 6.
5. **Swap:** off or random-key encrypted on a created server; on an own server refused until off, or
   accepted with a typed confirmation.
6. **Rotation:** `opscrew rotate` gains the key: add, test, kill the old slot; the header backup is
   age-encrypted off-site like snapshots.
7. **Existing data:** turning it on moves the data in a one-time, hash-approved plan with announced
   downtime; turning it off is destroy-class.
8. **Snapshots and drills** keep working (design 11).
9. **Not in v1:** Tang/Clevis.

## Design calls made in this plan (for the lead to confirm)

Each is the smaller choice; the lead may overturn any of them in review.

- **C1. The whole Compose project of the environment is behind the lock,** not only its data
  services: the app's web process would crash-loop against a missing database anyway, and the edge
  already answers for it.
- **C2. Data on the app's own server only in v1.** Extra servers' data services, replicas and 076's
  storage server are refused with encryption (spec, Out). Each would need its own container and
  unlock per server.
- **C3. GitHub Actions only in v1;** other CI platforms are refused (two of the three unlocks run in
  CI).
- **C4. Previews, `retarget` and moving to another server are refused** for an encrypted environment.
- **C5. The key and the unlock login are GitHub *environment* secrets** of the environment's GitHub
  environment (`githubEnvironment(plan)`), not repository secrets, so the code host keeps them apart
  (constitution I's "nor its secrets where the code host can keep them apart"). The scheduled unlock
  runs as one job per locked environment in that environment; a required reviewer there makes it
  wait, and design says so.
- **C6. A separate unlock key, not the check key.** The check key stays read-only; the unlock key's
  forced command runs only the unlock script for one app. One unlock key per environment.
- **C7. Root through a sudoers rule** naming the exact command lines, on created and own servers. On
  a created server the deploy user is already root-equivalent (docker group, ADR 0022), so the rule
  adds no reach; it gives the forced command a fixed path to root.
- **C8. `opscrew unlock` is approved by its plan's hash, bound to the server's boot id** (as
  `opscrew reboot` is): it changes a remote host's state, as 079's `start` does.
- **C9. `opscrew reboot` of an encrypted environment includes the unlock** in its approved plan and
  runs it when the server is back.
- **C10. The header backup goes two ways:** to this computer (age-encrypted, `.opscrew/crypt/<env>/`)
  after format and each rotation, and into each snapshot as the part `crypt-header` through a second,
  read-only script, so off-site copies carry it. Without off-site copies, design warns that the only
  header copy off the server is on this computer.
- **C11. The PBKDF is argon2id capped at 64 MiB** (`--pbkdf-memory 65536`): the key is 256 random
  bits, so the KDF adds no strength, and the default's memory could squeeze a 2 GB server (080) at
  unlock time. Cipher: the distribution's LUKS2 default.
- **C12. Swap on a created server is turned off,** not encrypted: OpsCrew sets up no swap today, and
  zram counts as safe (it is RAM).
- **C13. The mount point is immutable on own servers too.** It is OpsCrew's own folder; a file system
  that refuses `chattr +i` stops the step.
- **C14. Mount options `nodev,nosuid`;** no `discard`, so free space isn't revealed by TRIM.
- **C15. App secrets (`app.env`), container logs and core dumps stay outside** and the guide lists
  them; moving `app.env` inside is a possible follow-up.
- **C16. Drills need no key:** they run on the server from the deploy user's crontab, so they skip
  while locked (ADR 0034 D6: a skip is never a failure).

## Constitution Check

- **I (safety gate):** every change goes through a plan approved by its hash: the volume, its
  growth and removal in the infrastructure plan; the format, mount point, scripts, unit, sudoers
  rule, unlock key line, swap, growth, the move in and the removal in host plans. The move in needs
  `<app>-encrypt` typed; turning it off is destroy-class (`allowDestroy`, `<app>-encryption`, and the
  volume's own typed name). The scheduled check's and the deploy's unlock are a new standing approval,
  ADR 0044, which needs the constitution's new Principle I sentence (amendment 1.15.0, proposed in
  [constitution-amendment.md](constitution-amendment.md)). Its bounds are enforced on the target by
  the unlock key's forced command and the sudoers rule; each unlock is recorded on the server; it
  reaches no other environment (one key line and one script argument per app; environment secrets).
- **II (user owns everything):** plain shell scripts, a systemd unit and a sudoers line on the
  server; LUKS2 opens with standard `cryptsetup` and the key from the user's secrets, so a user who
  deletes OpsCrew keeps a documented way in (the guide gives the commands).
- **III (dual engine):** the volume reuses 076's provider modules and the common dialect.
- **IV (secrets):** design 2; SecOps policies (design 13) and SC-8101's canary test.
- **V (deterministic):** sizing, the plan text, the scripts and the policies are plain code with
  tests; no model is involved.
- **VI (contracts first):** no contract change. `HostStepId` lives in ssh-host.
- **VII (test first):** every task starts with failing tests; Docker and engine tests skip without
  Docker.
- **X (lean):** no new dependency; the scripts use the distribution's tools.

## What the code does today (checked 2026-12-12)

- **Data:** `serverDataFolder` (`iac-templates/src/runtime/components.ts:83`) puts a service's data
  at `/srv/data/<app>/<service>` (or a PostgreSQL generation's folder); `dataMounts` already renders
  long-syntax binds with `create_host_path: false` and named volumes for images that run as their own
  user. `appDirs(app)` (`ssh-host/src/constants.ts:46`) is `/srv/apps/<app>` and `/srv/data/<app>`.
- **Snapshots** live in `/srv/apps/<app>/.snapshots` (`workflow/snapshot-script.ts`); off-site copies
  are `.age` objects under `backups/<id>/` (`offsite.ts`). The drill's copy is the Compose project
  `<app>-drill` with data in `/srv/data/<app>-drill` (`drillProject`).
- **The scheduled check** (`iac-templates/src/check/index.ts`, `check/check.mjs`) runs every 5 to 60
  minutes on `ubuntu-slim` and reads each server through the check key, whose forced command is
  `CHECK_KEY_COMMAND` (`ssh-host/src/constants.ts:426`); older forms are kept. The preview key's
  `restrict,command="…"` line (`previewKeyLine`) is the model for a key that runs one command.
- **Root on a created server** comes through Docker (`privilege.ts`, ADR 0022); on an own server,
  root or `sudo -n`.
- **The `data-volume` step** (`ssh-host/src/data-volume.ts`, 076) finds a volume only by its
  `/dev/disk/by-id/` path, formats only when `blkid -p` finds nothing, makes the empty mount point
  immutable and checks a marker. 081's step follows it.
- **Volumes:** `extraServerModules` (`iac-templates/src/infra/servers.ts:476`) adds `module
  "volume_<name>"` for a storage server only. No provider declares `volume` on `main` yet (076's wave
  5 is open), so 081's volume backing is tested against the fixture provider and turns on per
  provider as 076 ships them.
- **Secrets in CI:** `deploySecretName` names per-environment secrets; deploy jobs run in
  `githubEnvironment(plan)`; the GitHub connector has `setEnvironmentSecret` and
  `deleteEnvironmentSecret`.
- **079** (in flight for 0.2.15) adds `.stopped` in the app's folder; the controllers and the deploy
  read it. 081 depends on it being merged.
- **Rotation inventory** (`agents/src/rotate/inventory.ts`) lists `check-key`, `preview-key`,
  `deploy-key`, `state-passphrase` and others.

## Data model

### `dataEncryption` (plan-schema; shared)

```yaml
dataEncryption:
  backing: volume        # or file; design picks volume where the provider declares one
  sizeGb: 20
  unencryptedSwap: accepted   # own server only; the approval also needs <app>-swap typed
```

- `DataEncryptionSchema` in a new `plan-schema/src/data-encryption.ts`, an optional field of the plan;
  its cross-field rules (FR-8103, FR-8104) run from the plan's existing refinement: the target, the
  preview refusal, data placement, `backing` against the provider's `volume` declaration (read from
  `CLOUD_PROVIDER_DECLARATIONS`, as `storage-server.ts` does), `sizeGb` within `volume.minGb..maxGb`
  or 1..1024, `unencryptedSwap` only with `provider: own`. The CI platform rule needs the plan's
  pipeline, which design knows; it lives in design, not the schema.
- `RequirementsSchema` gains `encryptData: z.boolean().optional()`.
- An app variable named `OPSCREW_DATA_KEY` is refused (the name is reserved).

### On the server

```
/srv/opscrew-crypt/                root 0700 (file backing)
  <app>.luks                       root 0600, pre-allocated with fallocate
/srv/crypt/<app>/                  root 0755, chattr +i while empty; the ext4 inside when mounted
  .opscrew-crypt                   marker: "opscrew-crypt 1 <app>"
  data/<service>/                  what /srv/data/<app>/<service> held
  volumes/<service>_<name>/        named volumes (local driver, o=bind)
  snapshots/                       /srv/apps/<app>/.snapshots is a symlink here
  drill/                           the drill's data (was /srv/data/<app>-drill)
/etc/opscrew/crypt/<app>.conf      root 0600: backing, device or file, mapper name, key id
/usr/local/sbin/opscrew-unlock     root 0755 (one copy for every app)
/usr/local/sbin/opscrew-crypt-header  root 0755, read-only
/etc/sudoers.d/opscrew-crypt-<app> root 0440, checked with visudo -cf before install
/etc/systemd/system/opscrew-crypt-<app>.service
/etc/tmpfiles.d/opscrew-crypt.conf "d /run/opscrew/unlocked 0755 root root -"
/run/opscrew/unlocked/<app>        tmpfs marker: "<UTC time> <source>"
/srv/apps/<app>/.crypt/unlock.log  root 0644, append-only by the script
~deploy/.ssh/authorized_keys       + restrict,command="sudo -n /usr/local/sbin/opscrew-unlock <app> check" <key> opscrew-unlock:<owner>/<repo>:<app>
```

The mapper is `/dev/mapper/opscrew-<app>` (app names reach 41 characters, within dm's 127).

### Secrets

| Where | Name | Value |
|---|---|---|
| SOPS/age copy | `OPSCREW_DATA_KEY` | base64 of 32 random bytes (never an app value) |
| SOPS/age copy | `OPSCREW_UNLOCK_SSH_KEY` | Ed25519 private key, OpenSSH format |
| GitHub environment | `deploySecretName(plan, "OPSCREW_DATA_KEY")` | the same key |
| GitHub environment | `deploySecretName(plan, "OPSCREW_UNLOCK_SSH_KEY")` | the same private key |
| plans, records | key id | first 12 hex of SHA-256 of the key's bytes |

## Key Design Decisions

### 1. The plan and design (wave 1 shared, wave 4 design)

- Requirements' `encryptData` is the default for every environment design creates; `design --env
  <name> --encrypt-data` / `--no-encrypt-data` overrides one plan; a later design keeps each plan's
  field. The interview asks once, for server targets only, default no, in one sentence that names
  the trade-off ("after a restart the site stays down until the data is unlocked").
- **Backing:** `volume` when `cloudProvider(target.provider)` declares `volume` and the server is
  created; else `file`.
- **Size:** the data's disk share from 080's sizing (PostgreSQL 10 GB under 1,000 users, 20 GB
  above; kept data's estimate) times two for snapshots; at least `volume.minGb` (volume) or 5 GB
  (file). For a file, the server's disk need grows by `sizeGb` plus 2 GiB, so design may pick a
  bigger size.
- **Cost:** the volume as its own line (076's `offering.volume`); a file costs nothing but disk.
- **The locked sentence** (FR-8106) is one function, used by design's summary, the host plan's
  text and `opscrew reboot`'s plan, with the check's interval and the reviewer note.
- **Refusals** (FR-8104, C2-C4): one message each, naming the reason and the way round.

### 2. The key

- Generated with `crypto.randomBytes(32)` through the injected randomness, base64-encoded (44
  characters with padding, one line). Stored by provision in the environment's SOPS/age copy under
  `OPSCREW_DATA_KEY`, never written to `app.env` or any rendered file. Set as a GitHub environment
  secret (C5).
- Every process that handles it registers it with the redactor first (the raw base64, the bytes as
  hex).
- Sent only as a child process's standard input: `ssh … 'sudo -n /usr/local/sbin/opscrew-unlock
  <app> user'` with the key on stdin, or through `rootCall`'s `input` in host plans (the format and
  the move). The format step reads it the same way (`cryptsetup luksFormat … --key-file=-`).
- Plans and records carry the key id only.

### 3. The `data-crypt` host step (ssh-host)

Inputs in the plan (so in its hash): app, backing, `devicePath` (volume, by-id only, as 076) or the
file path, `sizeGb`, key id, the scripts' and unit's SHA-256, swap facts. The key is supplied at
apply, never in the plan.

In order, stopping on any failure:
1. Install `cryptsetup`, `sudo`, `e2fsprogs`, `util-linux` when absent.
2. **Swap** (C12, FR-8113): list swap with `swapon --show=NAME,TYPE --noheadings`; a device is safe
   when it is `/dev/zram*` or a dm device whose `dm/uuid` starts with `CRYPT-PLAIN-` and whose
   crypttab line uses `/dev/urandom`. Created server: `swapoff` the others and comment their fstab
   lines with `# opscrew-crypt:`. Own server: refuse unless the plan has `unencryptedSwap: accepted`.
3. **The backing.** File: refuse below `sizeGb` plus 2 GiB free on `/srv`; `fallocate -l` into
   `/srv/opscrew-crypt/<app>.luks` (0600), refuse if `fallocate` fails (no sparse fallback). Volume:
   076's checks of the device (a whole, unused disk of the planned size, not the root disk).
4. **Format only when empty:** `blkid -p` on the device (or the loop device) exits 2 → `cryptsetup
   luksFormat --type luks2 --pbkdf argon2id --pbkdf-memory 65536 --batch-mode --key-file=- <dev>`.
   A LUKS2 header whose `cryptsetup isLuks` holds and whose open with the key finds the marker is
   ours: reuse. Anything else stops and describes what was found.
5. Open (`--key-file=-`), `mkfs.ext4 -L opscrew-crypt` only on an empty mapper, make `/srv/crypt/<app>`
   and `chattr +i` it while empty (C13), mount `nodev,nosuid` (C14), write or check the marker, make
   `data/`, `volumes/`, `snapshots/`, `drill/` with the deploy user's ownership.
6. Install the scripts, the unit, the tmpfiles line (and run `systemd-tmpfiles --create` for it),
   the config, the sudoers rule (`visudo -cf` first), and `.crypt/unlock.log`; `systemctl
   daemon-reload`. The unit is never enabled.
7. **Header backup** (C10): `luksHeaderBackup` into a `mktemp` file under `/run/opscrew` (tmpfs, umask
   077), printed base64 on stdout between markers, removed; the caller age-encrypts it locally.
8. **Growth:** a larger `sizeGb`: file `fallocate -l`, `losetup -c`; volume after the infrastructure
   plan's resize; then `cryptsetup resize` (key on stdin if it asks, design 14 point 6) and
   `resize2fs`, online. A smaller one is refused in design.
- **Read-only check** (status, drift): backing present, `/run/opscrew/unlocked/<app>`, mounted,
  marker, unit state, use, the last five log lines.

### 4. The unlock script

`/usr/local/sbin/opscrew-unlock <app> <check|deploy|user>`, POSIX `sh`, `set -eu`, never `set -x`:
1. Check `<app>` against `^[a-z0-9][a-z0-9-]{0,40}$` and the source against the three words; read
   `/etc/opscrew/crypt/<app>.conf` (root's, 0600, refused otherwise).
2. `flock -w 120` on `/run/opscrew/crypt-<app>.lock`.
3. Already unlocked (marker, mapper and mount all present): `cat >/dev/null`, ensure the unit is
   started unless `.stopped`, log `already`, exit 0.
4. File: `losetup --find --show --nooverlap <file>` (or reuse the loop `losetup -j` finds).
5. `cryptsetup open --type luks2 --key-file=- <dev> opscrew-<app>`, its standard input the script's
   own, which the script never reads. Exit 2 from cryptsetup: log `wrong-key`, detach the loop it
   attached, exit 2.
6. `mount -o nodev,nosuid /dev/mapper/opscrew-<app> /srv/crypt/<app>`; marker wrong or missing:
   unmount, close, detach, log `wrong-volume`, exit 3.
7. Write `/run/opscrew/unlocked/<app>` (`<UTC time> <source>`), start
   `opscrew-crypt-<app>.service` unless `/srv/apps/<app>/.stopped` exists, log `unlocked`.

Every log line is `<UTC time> <source> <outcome>` with the outcome one of `unlocked`, `already`,
`wrong-key`, `wrong-volume`, `failed`; nothing else, so nothing secret can reach it.

`opscrew-crypt-header <app>` validates the app, runs `luksHeaderBackup` into a tmpfs file, prints
it, removes it. It needs no key and changes nothing.

### 5. The unlock key and sudoers (`unlock-key` add-on)

- A new add-on kind beside `check-key` in `planAddon`: the key line in the deploy user's
  `authorized_keys`, `restrict,command="sudo -n /usr/local/sbin/opscrew-unlock <app> check" <key>
  opscrew-unlock:<owner>/<repo>:<app>`; the line with that comment is replaced, others stay. Off,
  the line goes.
- The sudoers rule: `<deploy> ALL=(root) NOPASSWD: /usr/local/sbin/opscrew-unlock <app> check,
  /usr/local/sbin/opscrew-unlock <app> deploy, /usr/local/sbin/opscrew-unlock <app> user,
  /usr/local/sbin/opscrew-crypt-header <app>` (exact arguments; sudo refuses any other). Installed by
  the `data-crypt` step (it belongs with the script), not by the add-on.
- The `deploy-key` step keeps lines matching `UNLOCK_KEY_LINE_RE`, as it keeps preview lines.
- **The bound this enforces:** whatever a client asks, the unlock key runs only that command; sudo
  runs only those lines; the script opens only the device in its root-owned config. A changed
  workflow holding the unlock key can do nothing else on the server.

### 6. Nothing starts before the unlock (the lead's point 4, research R5)

Three layers:
1. **No path to write** (R5.1, R5.2): every bind of the environment's data is under `/srv/crypt/<app>`
   with `create_host_path: false`, and named volumes are local-driver binds there. While locked,
   `/srv/crypt/<app>` is the empty immutable folder: the subfolders don't exist and can't be made,
   so a container start fails ("bind source path does not exist") and nothing reaches the root disk.
2. **Not started at boot** (R5.3, R5.5): `opscrew-crypt-<app>.service`, `Type=oneshot`,
   `RemainAfterExit=yes`, `Requires=docker.service`, `After=docker.service`,
   `RequiresMountsFor=/srv/crypt/<app>` (orders it after the mount unit systemd tracks once the
   script mounts), `ExecStartPre=/usr/bin/mountpoint -q /srv/crypt/<app>` (the guard, since a mount
   made by the script has no fstab unit to require), `ExecStart=docker compose --project-directory
   /srv/apps/<app> start`, `ExecStop=docker compose --project-directory /srv/apps/<app> stop`. No
   `[Install]` section. At shutdown systemd stops it before Docker, so the containers are stopped on
   purpose and `restart: unless-stopped` doesn't start them at the next boot. They keep that policy,
   so a crash while unlocked still restarts them.
3. **A hard power loss** skips the stop: Docker then tries the containers at boot, layer 1 makes each
   fail without writing, and Docker doesn't retry a container that failed to start (design 14 point
   2 proves it; if it does retry, the task switches the environment's containers to `restart: "no"`
   plus a `Restart=` on the unit, and reports it).

Why not `restart: "no"` alone: a database that crashes while unlocked would stay down. Why not make
`docker.service` require the mount: the edge, the agent and other apps would be down too (R5,
rejected).

The deploy's start script (`switch.ts`) brings containers up as today; in an encrypted environment
it runs only after the unlock step (design 8) and leaves the unit active.

### 7. Runtime and compose (iac-templates)

- One function, `dataRoot(plan)`: `/srv/crypt/<app>/data` with `dataEncryption`, else
  `/srv/data/<app>`. `serverDataFolder`, the PostgreSQL generation folders, the storage folders and
  `drillProject`'s data go through it; a test lists every use of `/srv/data/` in the package and
  fails on one that bypasses it.
- Named volumes in an encrypted environment: `driver: local`, `driver_opts: { type: none, o: bind,
  device: /srv/crypt/<app>/volumes/<service>_<name> }`.
- `.snapshots` becomes a symlink to `/srv/crypt/<app>/snapshots`, made by the `data-crypt` step;
  while locked it dangles, and `mkdir` through it fails (the immutable folder).
- Template revisions bump; every plan without the field renders byte for byte as before (SC-8106),
  apart from the revision marker itself, which every release's bumps change anyway (the lead,
  2026-12-13, #339's review). An encrypted fixture in `markers/revisions.test.ts` guards the
  encrypted output.
- The path constants (`/srv/crypt`, the script paths, the marker folder) live in ssh-host; iac-templates
  keeps a copy, and an agents test checks they are equal (as 079's `marker-name.test.ts`).

### 8. The deploy's unlock

The deploy workflow's job, before the switch, for an encrypted environment: a step with
`env: { KEY: <data key secret> }` that runs `printf '%s\n' "$KEY" | ssh … "sudo -n
/usr/local/sbin/opscrew-unlock <app> deploy"` over the deploy login (`printf` is the shell's
builtin, so the key is in no process's arguments). Exit 0 (unlocked or already)
goes on; anything else stops the job with "the data is locked and the deploy couldn't unlock it:
<outcome>", before anything changes. The key never appears in `run:` text, `with:`, `GITHUB_ENV`,
`GITHUB_OUTPUT`, an artifact or a cache. On a server deployed by its own runner, the same step runs
there without SSH (the runner holds no key for its own login): `printf '%s\n' "$KEY" | sudo -n
/usr/local/sbin/opscrew-unlock <app> deploy`, under the same sudoers rule (corrected by the lead on
2026-12-13, #339's review; design 14 point 10 checks the runner's folders).

### 9. The scheduled check's unlock (the standing approval)

- `CHECK_KEY_COMMAND` gains, per app folder with `.crypt/`, `scheduled <app> crypt locked` or
  `scheduled <app> crypt unlocked <seconds>`, from `/run/opscrew/unlocked/<app>`; the older form
  stays in the list of known forms. `check.mjs`'s copy is updated the same way.
- `check.mjs` writes the locked environments to the job's outputs (names only).
- The workflow gains one job per encrypted environment, `unlock-<env>`, `needs: check`, `if:` that
  environment is in the output, `environment: <githubEnvironment>`, `runs-on` where the environment's
  deploys run, with only that environment's `DATA_KEY` and `UNLOCK_SSH_KEY` in `env:`. It writes the
  SSH key to a runner temp file (0600, removed in an `always()` step), pipes the data key to `ssh -i
  <file> <deploy>@<server>` (the forced command ignores what is asked), and fails with the outcome.
- **Alerts:** locked longer than two intervals, or a failed unlock job, opens one issue
  (`opscrew-check` label) per environment; it closes when the check reads `unlocked`. While locked,
  the snapshot staleness alert says "locked" instead.

### 10. `opscrew unlock`, `reboot` and the guards

- `opscrew unlock [--env <name>] [--approve <hash>]`: reads the boot id and the lock state over the
  deploy login; already unlocked → says so and stops; else shows a plan (server, backing, what
  starts, the boot id, its hash), asks, decrypts the key from the SOPS copy, runs the script with
  `user` through the login's root path (`sudo -n` or, for a root login, directly). Audit entry in the
  user's audit log: environment, key id, outcome.
- `opscrew reboot` (C9): its plan text gains the locked sentence and "OpsCrew then unlocks it with
  your key"; after the server is back, it runs the same unlock, then waits for health. Its hash
  already binds the boot id.
- **Guards** (FR-8118): `requireUnlocked(shell, plan)` in `snapshot`, `restore`, `restore --drill`,
  `start`/`restart` (079), `rollback`. `retarget` and `move` refuse an encrypted environment (C4).

### 11. Snapshots and drills

- Snapshots are taken inside the unlocked mount: `snapshot.sh` writes through `.snapshots`. While
  locked, the scheduled snapshot exits 0 without writing (it can't: design 7), and the check reports
  "locked".
- The part `crypt-header`: `snapshot.sh` runs `sudo -n /usr/local/sbin/opscrew-crypt-header <app>` and
  keeps the output gzipped in the snapshot; the off-site copy age-encrypts it with the rest. A restore
  never applies it; the guide says how to use it (`luksHeaderRestore`).
- Drills (ADR 0034) need no key (C16): the copy's data goes to `/srv/crypt/<app>/drill`, its
  free-space check reads that file system, and while locked the drill records a skip ("the data is
  locked"), never a failure. ADR 0034's bounds are unchanged.

### 12. Moving data in and out (ssh-host operations, agents plans)

- **In** (FR-8126): after the `data-crypt` step has made and mounted the container, a one-time host
  plan: the downtime estimate (bytes ÷ 100 MB/s, at least one minute, said as an estimate), the
  typed `<app>-encrypt`. Steps: take the app's start lock; `docker compose stop`; `cp -a` each data
  folder and named volume into the mount and move `.snapshots`'s content; compare file counts and
  bytes; switch the Compose file to the new paths (the deploy's files, rendered with the field);
  start and wait for health; then remove `/srv/data/<app>` and the old named volumes, `fstrim -v /`.
  A failure before the removal restores the old Compose file and starts the app on the old data. The
  plan says older provider backups and snapshots still hold the data unencrypted, and to delete them.
- **Out** (FR-8127): destroy-class. Stop, `cp -a` back to `/srv/data/<app>`, compare, start on the old
  paths, check health; then stop the unit, unmount, close, detach, remove the file, the scripts' app
  lines, the unit, the sudoers rule, the config, the tmpfiles line (when no other app uses it), the
  key line, `chattr -i` and remove the mount point. A volume goes through the infrastructure plan
  with its typed name. Provision deletes both secrets from the GitHub environment; the SOPS copy
  keeps the key, and the plan says why (older backups need it).

### 13. SecOps (`packages/secops/src/policies/data-encryption.ts`)

Blocking policies (fail closed), run on the plan and on the rendered artefacts provision hands them:
- the key's value, as base64, as hex of its bytes, appears in the host plan's JSON, any rendered file
  (Compose, Caddyfile, nginx, workflows, cloud-init), the infrastructure plan JSON or state, or the
  audit entries written in the run;
- a workflow references the data key's secret anywhere but an `env:` of the unlock steps, or that
  step's `run:` uses the variable other than `printf '%s\n' "$KEY" |` into `ssh`;
- the scripts as rendered contain `set -x`, `--key-file=` other than `-`, or a redirection of standard
  input to a file;
- an app variable named `OPSCREW_DATA_KEY`; `dataEncryption` with `discard` (reserved, refused).
Non-blocking: no off-site copies configured (the header's only copy off the server is local).

### 14. Points to prove (Docker tests; each result in the task's report and in this table by T8120)

| # | Point | Test |
|---|---|---|
| 1 | `chattr +i` on an empty folder stops root's `mkdir` in it, and a mount over it works | privileged container |
| 2 | at daemon start, a container whose bind source is missing stays exited, no retries | DinD, restart dockerd |
| 3 | a local-driver bind volume writes into its device; a missing device fails the start; image content copy-up | Docker |
| 4 | `cryptsetup open --key-file=-` gets the key through `sudo -n` in a `restrict` session with no pty | privileged, sshd |
| 5 | `dmsetup table` shows no key after open (keyring) | privileged |
| 6 | whether `cryptsetup resize` on LUKS2 asks for the key | privileged |
| 7 | `luksAddKey` with both keys on file descriptors, `open --test-passphrase`, `luksKillSlot` | privileged |
| 8 | the unlock's peak memory with argon2id at 64 MiB | privileged |
| 9 | Caddy's `file` matcher and nginx's `-f` on `/run/opscrew/unlocked/<app>` mounted read-only | Docker |
| 10 | the LUKS2 header backup's size, and that no runner folder holds the key after a run | privileged; live |

### 15. The guide

`docs/guide/encryption-at-rest.md`, per FR-8129; `snapshots.md` gains the `crypt-header` part and
"skipped while locked"; `own-server.md` the swap rule; `security.md`'s reboot section the unlock. It gives the
manual commands to open the data without OpsCrew (`cryptsetup open`, `mount`), so constitution II
holds.

## Shared files

- `packages/plan-schema` (T8102 only, wave 1, its own pull request after the go-ahead on the
  `[081]` issue): `dataEncryption`, `encryptData`, the reserved variable name, the JSON schemas.
- The agents' provider wiring (`packages/agents/src/providers`): none expected (Technical Context).
- `packages/contracts`, `packages/providers/registry`: none.
- `.specify/memory/constitution.md`, `AGENTS.md`, `docs/adr/0044`: the lead's (T8101), after the
  founder confirms the wording.

## Order

Wave 1 (shared) merges first. Wave 2 (on the server) needs it for nothing but the field's name and
can start beside it. Wave 3 (templates) after wave 2's constants. Wave 4 (agents and CLI) after
waves 2 and 3. Wave 5 (SecOps) can run beside wave 4. Wave 6 (the guide) after wave 4. Wave 7 (gate,
live pass) last. 079 must be merged before T8110 and T8115 (the `.stopped` marker).

## Not read (to settle in the tasks)

From research's list: the LUKS2 header's default size, GitHub's shortest cron interval and its
delays (the guide cites GitHub's docs), `losetup -c`, `chattr +i`, `create_host_path`, the local
driver's bind options, `--test-passphrase`, the keyring default, whether cloud images ship swap
(the live pass reads it). Design 14 turns each into a test or a live check.

## Complexity Tracking

| Choice | Why it's needed | Simpler alternative rejected because |
|---|---|---|
| A systemd unit per environment | stops the containers before Docker at shutdown, so they don't start at boot | `restart: "no"` leaves a crashed database down |
| A second key (unlock key) | the check key stays read-only | widening the check key's forced command mixes reading and unlocking |
| A sudoers rule | a fixed path from a forced command to root | a forced `docker run --privileged` would put the root image in the key line |
| Two header copies | off-site through snapshots, and local when there are no off-site copies | only local leaves no copy when the computer is lost |
