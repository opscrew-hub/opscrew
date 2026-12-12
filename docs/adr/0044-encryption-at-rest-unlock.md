# ADR 0044: Encryption at rest on a server, and a bounded standing approval to unlock it after a reboot

**Status**: Proposed (draft, 2026-12-12, feature 081, for 0.2.16). The founder chose the feature and
its unlocks on 2026-12-12 (`specs/roadmap.md`, 081): off by default, no usable key on the server's
disk or its copies, unlocked after a reboot by `opscrew unlock`, the next deploy or the scheduled
check, the scheduled unlock a new standing approval. The core's lead settled the research's open
questions the same day. The constitution's new Principle I sentence
(`specs/081-encryption-at-rest/constitution-amendment.md`) waits on the founder's confirmation.
Follows the standing approvals of ADR 0026, 0033, 0034, 0042 and 0043. Details:
`specs/081-encryption-at-rest/` (research R1-R8, plan).

## Context

An app's databases and kept files sit in the clear on the server's disk, so every copy of that disk
(the provider's whole-server backups and snapshots, a volume snapshot, an image left behind, a
retired disk) holds them. Encrypting them with a key on the same disk protects nothing, so the key
must stay off the server, and after every reboot something must bring it back.

Three facts shape the decision:
1. No VPS OpsCrew targets offers a TPM (research R3: Hetzner says so; DigitalOcean documents none),
   so nothing on the server can unseal a key by itself.
2. A reboot can happen while the user sleeps (a provider's maintenance, a kernel update). Waiting
   for the user is safest but can leave a site down for hours; the founder chose to let CI unlock too.
3. The deploy user on a server OpsCrew created is root-equivalent through the docker group (ADR
   0022), and the deploy key is in CI. The scheduled check holds only a read-only key today (017).

## Decision

### D1. One LUKS2 container per environment, mounted at `/srv/crypt/<app>`

- Opt-in per environment (`dataEncryption` in the plan; `encryptData` in the requirements as the
  default; `opscrew design --encrypt-data`). Off by default; without it nothing changes.
- On a provider block volume where the provider declares one (076's `volume` capability), otherwise
  a pre-allocated file under `/srv/opscrew-crypt/`; always the file on a server the user owns.
- Everything the environment keeps (data folders, named volumes, snapshots, drill copies) lives
  inside. The empty mount point is immutable, every bind uses `create_host_path: false`, and named
  volumes are local-driver binds into it, so nothing can be written on the root disk while locked.
- The environment's Compose project starts only through a systemd unit the unlock starts, never at
  boot; the edge, the server agent and other apps don't wait. Meanwhile the edge answers 503
  "locked".
- v1 covers `vps-compose` on created and own servers, with all the environment's data on the app's
  own server and deploys through GitHub Actions; everything else is refused before any change.

### D2. The key never touches the server's disk

- 32 random bytes made on the user's computer, base64 on one line, kept in the environment's
  SOPS/age copy and as a GitHub *environment* secret of the environment's GitHub environment.
- It reaches the server only as standard input to `cryptsetup … --key-file=-`: never an argument,
  an environment variable on the server, a file, a plan, cloud-init, IaC state, a log or an audit
  entry. Plans and records name it by an id (12 hex characters of its SHA-256).
- SecOps blocks a plan whose artefacts would hold it (spec FR-8128).

### D3. Three unlocks, one fixed script

`/usr/local/sbin/opscrew-unlock <app> <check|deploy|user>`, installed by a host plan approved by its
hash, with its SHA-256 in that plan. It reads its device from a root-owned config, passes its
standard input to `cryptsetup open` without reading it, mounts, checks the marker inside, writes a
tmpfs marker, starts the environment's unit (unless the app was stopped on purpose, 079), and
appends `<UTC time> <source> <outcome>` to `/srv/apps/<app>/.crypt/unlock.log`. It never formats,
adds or removes a key slot, resizes or touches another app.

- **`opscrew unlock`** (`user`): from the user's computer, over the deploy login, after an approval
  bound to the server's boot id by its hash (as `opscrew reboot`). `opscrew reboot` includes it.
- **The deploy** (`deploy`): before its switch; a failure stops the deploy with nothing changed.
- **The scheduled check** (`check`): the check reads "locked" with its read-only key; then one job
  per locked environment, running in that environment's GitHub environment, sends the key over a
  separate *unlock key*.

### D4. The scheduled unlock is a standing approval, bounded on the target

The host plan that installs it names every bound and is approved by its hash:
- **The unlock key's line** in the deploy user's `authorized_keys`:
  `restrict,command="sudo -n /usr/local/sbin/opscrew-unlock <app> check" <key>
  opscrew-unlock:<owner>/<repo>:<app>`. Whatever a client asks, it runs only that.
- **A sudoers rule** naming the exact command lines (the script with this app and its three sources,
  and the read-only header script with this app); sudo refuses any other argument.
- **The script's bounds** (D3), its SHA-256, the device or file, the mount point, the key's id.
- **Recording:** each attempt is one line on the server, shown by `opscrew status`; a failed or
  overdue unlock opens one issue through the check.
- **Isolation:** one key line, one sudoers rule and one script argument per environment; the key and
  the unlock key are that environment's GitHub environment secrets, so no other environment's job
  receives them.
- **Outside the approval** (each a host plan approved by its hash): formatting, a key slot added or
  removed (rotation), growth, the move in, the removal (destroy-class, `allowDestroy` and
  `<app>-encryption` typed), and changing any bound.

The deploy's unlock uses the same script under the same bounds through the deploy login, which
can already do more (D6), so it widens nothing; it is named in the same approval so the plan states
every way the data opens without the user.

### D5. After a reboot, the data stays locked until …

Design's summary, the host plan and the guide say: "After a reboot, the data stays locked until the
next deploy, the scheduled check (every N minutes) or `opscrew unlock` opens it; until then the site
answers 503." Without the check, the check isn't named; with a required reviewer on the GitHub
environment, the scheduled unlock waits for that reviewer, and the sentence says so.

### D6. Who can read the data anyway (Constitution I disclosure)

- Root on the running, unlocked server, and anything that becomes root there: the deploy user
  (docker group), a deploy runner on the server, a container escape.
- Whoever controls the repository's workflows or the GitHub environment's secrets: a changed
  workflow can read the key from the environment and the data from a running server.
- Whoever holds an age identity of the environment's secrets copy, together with a copy of the disk.
- The unlock key alone can do nothing but unlock this app's data with a key the caller already has.

The plan, design's summary and the guide state this plainly.

### D7. Rotation, the header and older copies

- `opscrew rotate data-key`: add a new key slot with the old key, test it, save it in both stores,
  then remove the old slot. The volume key doesn't change, so any disk copy or header backup made
  before the rotation still opens with the old key; the guide says so. Re-encryption is out of v1.
- The LUKS header is backed up after format and each rotation, age-encrypted on the user's computer,
  and in every snapshot as the part `crypt-header`, which off-site copies carry age-encrypted.

### D8. Swap

On a created server, swap other than zram or random-key dm-crypt is turned off. On a server the user
owns, encryption is refused while such swap is on, unless the plan accepts it and the user types
`<app>-swap` at the approval.

## Consequences

- A rebooted environment is down until an unlock: minutes with the check on, longer without. The
  503 page says why.
- The key lives in CI by the founder's choice, so the protection is against copies of the disk, not
  against a compromised repository; the guide says so next to the threat model.
- A user who deletes OpsCrew can still open the data with `cryptsetup` and the key from their
  secrets; the guide gives the commands.
- Snapshots and restore drills (ADR 0034) work unchanged in their bounds: they run on the unlocked
  server and skip while locked; neither needs the key.
- Each provider gains volume backing as 076's provider modules ship; until then, the file.

## Alternatives considered

- **Tang/Clevis:** seconds to unlock, but a second always-on machine, and anyone with a disk copy
  who can reach Tang unlocks it. Later, as an extra key slot.
- **Encrypting the root disk:** the key would be needed in the initramfs, and a locked server can't
  be reached by SSH to unlock it.
- **`opscrew unlock` only:** the safest, but a night's reboot keeps the site down until morning; the
  founder chose all three.
- **Widening the check key's forced command:** mixes reading and unlocking in one key; a separate
  key keeps the check read-only.
- **`restart: "no"` for the environment's containers:** a database that crashes while unlocked would
  stay down.
- **Making `docker.service` require the mount:** the edge, the server agent and every other app would
  be down too, and nothing could say "locked".
- **A key file in `/etc/crypttab` or cloud-init:** on the disk, or in a field the provider stores.
