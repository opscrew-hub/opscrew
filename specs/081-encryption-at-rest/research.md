# 081 research: encryption at rest for an app's data on a server target

Read 2026-12-12 from official sources, with few fetches:
- cryptsetup: the man page `https://gitlab.com/cryptsetup/cryptsetup/-/raw/main/man/cryptsetup.8.adoc`
  and the FAQ `https://gitlab.com/cryptsetup/cryptsetup/-/wikis/FrequentlyAskedQuestions`
  (read as raw Markdown, sections 2.3, 2.6, 2.15, 5.5, 6.2 and the SSD note).
- Linux kernel: `https://docs.kernel.org/admin-guide/device-mapper/dm-crypt.html`,
  `https://www.kernel.org/doc/html/latest/security/keys/core.html`.
- systemd: `https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html` (first
  100,000 characters; the last ~8,000 were not read).
- Docker: `https://docs.docker.com/engine/storage/volumes/`,
  `https://docs.docker.com/engine/storage/bind-mounts/`.
- Tang `https://github.com/latchset/tang`, Clevis `https://github.com/latchset/clevis`.
- Hetzner: `https://docs.hetzner.com/cloud/servers/backups-snapshots/overview/`,
  `https://docs.hetzner.com/cloud/servers/faq/`. DigitalOcean:
  `https://docs.digitalocean.com/products/backups/`,
  `https://docs.digitalocean.com/products/snapshots/`.

Nothing was run: no volume was formatted, no server rebooted, no provider snapshot restored. Every
behaviour below is from the docs; the list "Not read" (end of R8) names the claims that rest on
general knowledge and must be proved by a test or read from a source in the plan. No secret,
address or account appears here.

OpsCrew today (read in the repository, not re-verified for this note):
- Data lives in Docker volumes or bind mounts rendered by `packages/iac-templates/src/runtime/`;
  Docker's default volume location is `/var/lib/docker/volumes/<name>/_data` on the root disk.
- Feature 076 (`specs/076-storage-server/`) and the Hetzner connector deal with volumes; OpsCrew
  creates no provider volume today.
- Secrets use SOPS/age (`packages/core`, feature 078). Deploys run in GitHub Actions over SSH;
  `packages/iac-templates/src/workflow/` already renders a scheduled check
  (`edge-check.ts`, `outside-check.ts`).

---

## R1. LUKS2 on a loop file or a block volume

- **Decision:** one mechanism, LUKS2 on a block device, with two backings. (a) Default: a
  pre-allocated file on the root disk (`/srv/opscrew/data.img`) attached with `losetup`. (b) When
  the environment has a provider block volume (feature 076), LUKS2 directly on the volume's
  `/dev/disk/by-id/...` path. Inside, one ext4 (or xfs) filesystem mounted at one fixed path
  (`/srv/crypt`); everything an encrypted environment keeps (database data directories, named
  volumes, bind mounts, `.snapshots`) lives under it.
- **Facts (sources):**
  - LUKS on a loop file is a documented use: `losetup /dev/loop0 luksfile`, then
    `cryptsetup luksFormat --type luks2 /dev/loop0`, "afterwards just use /dev/loop0 as you would
    use a LUKS partition" (cryptsetup FAQ 2.6).
  - `cryptsetup resize` "resizes an active mapping" (man page). The FAQ (2.15): LUKS2 uses a
    "whole device" size by default so a container can be resized, "resizing a dm-crypt or LUKS
    container does not resize the filesystem in it", and the author recommends a backup first
    because "a lot can go wrong". So growing is: enlarge the file or volume, `losetup -c`
    (loop only), `cryptsetup resize`, then the filesystem's own grow tool, online for ext4/xfs
    (filesystem tools: not read here).
  - The filesystem inside is an ordinary one, so a database sees an ordinary directory. dm-crypt is
    a block-layer target, not a file layer (kernel dm-crypt page). Postgres and MySQL need nothing
    special; a test must still prove a crash-recovery cycle on it (not read).
  - Docker volumes sit "in a directory on the Docker host" (`/var/lib/docker/volumes/...`,
    volumes page). A bind mount ties a container to a host path (bind-mounts page). To keep a
    named volume under `/srv/crypt` use the local driver's bind options (not read; confirm in the
    plan) or render a bind mount instead.
  - Cost: dm-crypt does the encryption in kernel workqueues; the kernel page lists the tuning
    flags (`same_cpu_crypt`, `no_read_workqueue`, `no_write_workqueue`, `high_priority`,
    `submit_from_crypt_cpus`) and says `high_priority` "degrades general responsiveness of the
    system". Real overhead depends on AES-NI and I/O pattern; `cryptsetup benchmark` is the
    documented way to measure it (man page). No number is quoted here: a live test on the target
    sizes (see feature 080) must measure Postgres `pgbench`-style throughput before the guide
    promises one.
  - Space: a loop file takes its full size from the root disk up front (pre-allocate it so a full
    root disk cannot surprise the database later) and LUKS2 adds a header (default size not read
    here). A block volume costs the volume's price but leaves the root disk alone.
- **Rationale:** the file needs no new resource and works on a server the user already owns; the
  volume suits large data and is a separate, resizable device. A loop file inside the root disk
  is captured by whole-disk backups as ciphertext only (R4), which is the goal.
- **Alternatives rejected:**
  - Encrypting the root disk: needs the key at boot in the initramfs; the host cannot be reached
    to unlock it with the CI channels of R3 (a locked root is a server nobody can SSH into) and the
    cloud images are not built for it.
  - Moving Docker's `data-root` onto the encrypted disk: images and the edge would then be down
    until unlock; the edge must stay up to say "locked" (R5).
  - Per-database encryption (Postgres TDE is not in core; filesystem-level encryption such as
    fscrypt or eCryptfs): different mechanisms per engine; one LUKS filesystem covers every engine.

## R2. The key only in memory

- **Decision:** the key is a random 256-bit value written as one base64 line, kept in the
  environment's SOPS/age secrets and in the CI secret store, never on the server's disk. The
  unlock script receives it on stdin and runs `cryptsetup open --type luks --key-file=- <dev>
  <name>`; the shell never writes it to a file or to `argv`. After `open` the key is gone from the
  script; the volume key lives in the kernel.
- **Facts (sources):**
  - "LUKS will read passphrases from stdin up to the first newline character or the compiled-in
    maximum key file length"; `--keyfile-size` is ignored there (man page). So the key must be one
    line with no newline inside (base64 is).
  - `luksAddKey` "adds a new passphrase using an existing passphrase" (man page), so the
    delivered key is a passphrase in a keyslot, not the volume key.
  - dm-crypt accepts its key as hex on the table line or as a reference
    `:<size>:<type>:<description>` to a key in the kernel keyring; the keyring form "avoids putting
    the key itself in the table line" (kernel dm-crypt page, my reading of its first example). A
    `logon` key "is intended as a place to store secrets which are accessible to the kernel but not
    to userspace programs" (kernel keys page). What `cryptsetup` itself does by default for
    LUKS2 is not stated in what was read: a test should check `dmsetup table` shows no key.
  - The kernel keys page says nothing about whether key payloads can be swapped. The cryptsetup
    FAQ (2.3) says keys and passphrases "are usually protected against being swapped to disk, but
    other things may not be", which is the real risk: the database's own memory and its page
    cache hold plaintext. Its remedy: run without swap, or encrypt swap with a random key each
    boot (`swap /dev/<partition> /dev/urandom swap,noearly` in crypttab, then fstab).
  - Hibernation does not apply: a cloud server has no resume device unless a swap partition is
    set up; with no swap there is nothing to hibernate to (inference from the FAQ remedy; confirm
    the provider image has no swap in the live test).
  - `/run` is a tmpfs in a normal systemd system (not read; cite systemd's `file-hierarchy` page
    in the plan). A tmpfs page can be swapped (kernel tmpfs page, not read), so with no swap or
    encrypted swap a key in `/run` for one moment is acceptable, but stdin avoids the question and
    is preferred. A key file in `/run` is a fallback only when a tool cannot read stdin (for
    example Clevis' unlock, R3b), mode 0400, removed in the same script.
- **Rationale:** the only things that outlive a reboot are the LUKS header (inside the volume, so
  a copy of the disk has it) and whatever the owner keeps off the server. Disk-resident
  state must be a ciphertext plus an authenticator-free keyslot protected by the key.
- **Alternatives rejected:** a key file on the root disk (the goal's "a key on the same disk
  protects nothing"); the key in `/etc/crypttab` or in cloud-init user data (the provider stores
  user data and shows it through its API; not verified here, but treat any provider-held field as
  readable by the provider).

## R3. Unlocking after a reboot without the key on disk

What happens after a reboot in all three: the root disk and Docker come up, the encrypted
filesystem is not mounted, the encrypted environment's containers cannot start (R5) and the edge
shows a "locked, waiting for unlock" answer. Data stays locked until the first unlock succeeds.

**(a) The deploy run or a scheduled run delivers the key over SSH from CI secrets.**
- **How:** a workflow job (the next deploy, and a scheduled check at a short interval) SSHes in,
  checks the marker (R5), and if locked pipes the key from a CI secret into the unlock script's
  stdin.
- **Locked time:** the scheduled interval plus job start-up; GitHub's shortest cron interval and
  scheduling delays are not read (cite in the plan). Minutes, not seconds. Deploys that happen
  to run sooner unlock sooner.
- **App meanwhile:** down (edge answers "locked"); no data is lost.
- **Trade-offs:** the key is in the CI secret store next to the SSH key, so whoever controls the
  repository's secrets or a workflow can read data on a running server; the provider and anyone
  with only a disk copy cannot. The secret never reaches a log if the step uses stdin and the
  redactor masks it. It needs no new infrastructure and works on every server target. It is a
  new kind of action that runs without a fresh approval: see open question 1.

**(b) Clevis with Tang (network-bound).**
- **How:** Clevis "creates a random key, adds it to LUKS as an extra passphrase, and stores the
  encrypted result in the LUKS header" (Clevis page). At boot the key is recovered from a Tang
  server over HTTP and the volume unlocks by itself. Dracut and initramfs-tools unlockers exist
  for early boot; a data volume mounted later can be unlocked with `clevis luks unlock -d`
  (Clevis page); network unlock in initrd needs `rd.neednet=1`.
- **Tang facts:** "stateless and doesn't require TLS or authentication"; "Tang never sees a
  single client key"; recovery is `POST /rec/{kid}` over plain HTTP; the client's `cJWK` metadata
  is what it keeps (Tang page). The page also advises that "the Tang keys are not stored on the
  same physical medium that you wish to protect".
- **Locked time:** seconds after the network is up, if Tang is reachable. If Tang is down the
  volume stays locked until it returns or another key is used (a second LUKS passphrase from
  (a) or (c) stays as a fallback).
- **App meanwhile:** down for those seconds.
- **Trade-offs:** needs a second always-on machine the user trusts (not the same provider
  account), more to operate. Tang has no authentication, so anyone who has a copy of the disk
  (including a restored provider snapshot) and can reach the Tang URL can unlock it: the Tang
  server must accept only the production server's address, and a plan must say what a restore into
  the same provider network can reach. The header holds the metadata, so a disk copy plus Tang
  access equals the data. Clevis TPM2 pins are out of reach on common VPS (below).
- **TPM question:** Hetzner's FAQ: "No, our cloud servers do not support vTPM (Virtual Trusted
  Platform Module) or TPM." DigitalOcean's Droplet documentation was searched (features,
  reference, support, API pages) and mentions neither vTPM nor TPM; treat it as not offered
  until DigitalOcean says so. So no VPS plan can rely on a TPM pin, and a software TPM on the
  same disk gives no protection against a disk copy.

**(c) A manual `opscrew unlock` command.**
- **How:** the user runs it; it reads the key from the user's secrets (SOPS/age) and sends it over
  the same SSH channel to the unlock script's stdin.
- **Locked time:** until the user acts.
- **App meanwhile:** down (edge answers "locked").
- **Trade-offs:** the key never sits in CI, so a compromised repository cannot read data; the
  price is availability. Needs no extra infrastructure, and it is the safest default for
  a database holding sensitive data.

**Recommendation:** ship (c) and (a) together: (c) is the baseline and the way to bring the
volume up the first time; (a) is an opt-in `unlock: ci` that stores the key as a CI secret and adds
the scheduled unlock; (b) is a later add-on (a catalog service for Tang plus a Clevis binding).
All three are keyslots of the same volume, so they can coexist.

## R4. What provider backups and snapshots capture

- **Hetzner Cloud:** "Backups and Snapshots are copies of a server's disk" and "do not include any
  Volumes which are attached to your server" (backups overview). The page and the FAQ do not
  mention RAM, and the FAQ describes snapshots only as the disk saved at a chosen moment ("changes
  made after a snapshot is created are not included"). The FAQ also says cloud servers have no
  vTPM or TPM (R3).
- **DigitalOcean:** "Backups are automatically-created disk images of Droplets" taken every 4 h,
  6 h, 12 h, daily or weekly (backups page); snapshots are "on-demand disk images of DigitalOcean
  Droplets and volumes" and "save the contents of the Droplet's disk" / "the volume's disk"
  (snapshots page). Neither page addresses RAM or whether to power off first. A volume snapshot
  is a separate disk image.
- **Consequence for the design:**
  - A loop file on the root disk is inside every whole-disk backup and snapshot, as ciphertext
    with its header (keyslots protected by the key). No key is on the disk, so a copy reveals
    nothing without the key.
  - A Hetzner volume is outside server backups; a DigitalOcean volume snapshot captures its
    ciphertext. LUKS on the volume covers both.
  - The pages describe disk images, not memory, so a live snapshot's contents beyond the disk are
    unknown from these sources: keep the "RAM is not covered" line in the threat model (R7)
    and do not claim otherwise.
  - A filesystem copied while the server is running can be inconsistent; this is a data
    consistency matter that OpsCrew's own database dumps (feature 024) already address, not an
    encryption one. Neither provider page covers it.

## R5. Starting services in order, without crash loops

- **Risk to prevent:** a container with a bind mount of `/srv/crypt/...` that starts before the
  mount would write its data (a fresh empty database) on the unencrypted root disk. That is a
  worse failure than being down.
- **Decision:**
  1. The mount point `/srv/crypt` is an empty directory made immutable (`chattr +i`, not read in
     a source here; confirm) so nothing can be written there while it is not mounted.
  2. Encrypted services use `--mount`-style binds, which "produce an error" when the host path
     is missing, never `-v`, which "automatically creates the directory on the host" (bind-mounts
     page). In Compose, the long syntax's `create_host_path: false` does the same (compose spec,
     not read; confirm).
  3. A systemd unit `opscrew-data.service` (oneshot, remains after exit) opens and mounts the
     volume when the unlock script runs it. A second unit `opscrew-stack.service` has
     `RequiresMountsFor=/srv/crypt`, which "automatically adds dependencies of type `Requires=` and
     `After=`" for the mount units of that path (systemd.unit); `After=` with `Requires=` means
     if the mount fails "this unit will not be started". It then runs `docker compose up -d` for
     the encrypted environment only. `RequiresMountsFor` does not guarantee the mount stays
     present later (systemd.unit), so the stack unit is not a monitor.
  4. The marker `/run/opscrew/unlocked` (tmpfs, so it disappears on reboot) is written by the
     unlock script after the mount succeeds; the deploy run, the scheduled check and the edge's
     "locked" answer read it. A marker on disk would survive a reboot and lie.
  5. Compose `depends_on` only orders containers inside one project; it knows nothing about a
     host mount, so it is not used for this. The `restart: unless-stopped` policy retries a
     container whose bind fails; with step 2 the retries fail harmlessly and Docker backs off,
     so prefer starting the encrypted environment's containers only from `opscrew-stack.service`
     and have the stop on shutdown keep them down at boot (open question 3).
- **Alternatives:** make `docker.service` itself require the mount: simplest, but the edge, the
  server agent and unencrypted environments would be down too, and a locked server would be
  unreachable for the "locked" answer and the agent's status. Rejected.

## R6. Key rotation and the LUKS header

- **Rotation without downtime:** `luksAddKey` adds a new passphrase using an existing one,
  `luksKillSlot` wipes a keyslot, `luksChangeKey` changes one (man page); they operate on the
  header of the unlocked-or-not device and the data is untouched, so the volume stays mounted.
  Order: add the new key (reading the old one from stdin), test it with `cryptsetup open --test-passphrase`
  (option exists in the man page's `open`; not read here), then kill the old slot, then update
  the CI secret and the SOPS file in the same plan.
- **A passphrase change does not change the volume key.** A header copy made before the rotation
  still opens with the old passphrase (cryptsetup FAQ: "A LUKS header backup or full backup will
  still grant access to most or all data, so make sure that an attacker does not have access to
  backups or destroy them as well"). So every provider snapshot or backup made before a rotation
  stays readable by whoever holds the old key. Changing the volume key itself needs an
  offline or online re-encryption (`cryptsetup reencrypt`, not read; large and risky).
  Document this in the guide.
- **Header backup:** `cryptsetup luksHeaderBackup --header-backup-file <file> <device>` "stores a
  binary backup of the LUKS header and keyslot area", and "if the header of a LUKS volume gets
  damaged, all data is permanently lost unless you have a header backup" (man page; FAQ 6.2). With
  a loop file the header is in the file and the provider's backups already contain it, but a
  damaged header is damaged in them too. Decision: after format and after each key change, take
  a header backup and keep it age-encrypted in the off-site snapshot store (feature 024), never
  as a plain file on the server. A header backup plus its key opens the data, so it has the same
  confidentiality need as the data.
- **SSD note:** wiping a keyslot may not erase it on flash: "SSDs ... may not actually overwrite
  the header and only do that an unspecified and possibly very long time later" (FAQ 5.5). A
  provider's block storage gives no control over that; do not claim a killed slot is physically
  gone.

## R7. Threat model

- **Protects against:**
  - the provider or an insider reading a copy of the disk, a Hetzner backup or snapshot, a
    DigitalOcean backup or snapshot or volume snapshot (R4);
  - a decommissioned or replaced disk, or a snapshot left behind after a server is deleted;
  - a leaked image restored into another account, as long as the key and Tang (if used) stay out
    of reach;
  - for (c), a compromised repository or CI.
- **Does not protect against:**
  - root on the running server, or any container escape: the volume is mounted and readable;
  - memory: the volume key and plaintext pages are in RAM; the sources say nothing on whether
    a provider hypervisor can read guest memory or capture it in a live snapshot, so the guide
    must say the provider with live access is outside the model (the task's own stated limit);
  - a server unlocked while the attacker has the disk copy, the key and access to the CI secret;
  - for (a), whoever controls the repository's secrets or workflows; for (b), whoever can reach
    Tang with a copy of the disk;
  - data outside `/srv/crypt` (root disk logs, image layers, `.env` files, swap, core dumps
    and the database's own dumps and backups written elsewhere). The plan must list every place
    OpsCrew writes data and move or exclude it, and say so in the doc.
  - traffic and metadata: file sizes and access patterns visible to the provider.
- **Plain statement for the guide:** this closes the "someone gets the disk" gap. It is not a
  defence against an attacker on a running, unlocked server.

## R8. Open questions for the lead

1. **Safety model:** option (a) lets a scheduled run open the volume and start the stack without a
   fresh approval, a fourth standing approval. Does it need an ADR and the founder's
   decision (AGENTS.md: "any change to approvals")? A narrower reading: the unlock script is a
   fixed, hash-approved artefact the plan installed and does nothing but open the mapped volume
   and start the approved stack; the run is not an infrastructure change. Which reading?
2. **Backing default:** loop file on the root disk for v1 and a volume only with feature 076, or
   volume first? Recommended: loop file, because it needs no money or new resource.
3. **Restart policy:** start the encrypted environment's containers only from the stack unit
   (R5.5) or keep `restart: unless-stopped` and rely on the immutable mount point? Recommended: the
   first.
4. **Where the key lives for (a):** the CI secret store only, or SOPS too so `opscrew unlock` can
   read it? Recommended: both, one value, rotated together.
5. **Swap:** have the plan turn swap off and remember that on cloud images, or encrypt it with a
   random key? Recommended: off when the environment is encrypted, with a size warning.
6. **Scope per environment:** one volume per environment (own key, own header) or one per server?
   Recommended: per environment, as the task says "opt-in per environment".
7. **Tang:** in scope now, or a later wave? Recommended: later.
8. **Existing data:** how does an environment that already has data move onto an encrypted
   volume (a plan with a dump and restore, like the snapshots' restore path)? Needs its own task
   and a downtime statement.

**Not read (general knowledge, to prove or cite in the plan):** LUKS2 header default size; GitHub
Actions' cron minimum and delay; `losetup -c` and `--direct-io`; filesystem online-grow tools;
`chattr +i` behaviour; Compose `create_host_path`; the local volume driver's bind options; `/run`
and tmpfs swapping; `cryptsetup open --test-passphrase`; `cryptsetup reencrypt`; whether
`cryptsetup` keeps the LUKS2 volume key in the kernel keyring by default; whether common cloud
images ship with swap; DigitalOcean's vTPM status (not documented in the pages searched).
