# Encryption at rest for your app's data

OpsCrew can encrypt an environment's persistent data on its server with
[LUKS2](https://gitlab.com/cryptsetup/cryptsetup) (`dm-crypt`), keeping the 32-byte key off the
server's disk so that a raw copy of the disk or volume is unreadable without your key.

```bash
npx opscrew design --encrypt-data        # turn encryption on for this environment
npx opscrew unlock                       # unlock after a reboot when you want to do it yourself
npx opscrew rotate data-key              # rotate the LUKS2 key while the app keeps running
npx opscrew rotate unlock-key            # replace the dedicated unlock SSH key
```

## What it protects — and what it doesn't

It closes the "someone gets a copy of the disk" gap — a stolen or mis-handled provider volume
snapshot, a returned server drive, or an image of your home server's disk. It isn't a defence
against someone on the running server: while the app is running, the kernel holds the decrypted
volume key in memory so your databases and files work normally.

### What stays unencrypted

Only the environment's persistent data under `/srv/crypt/<app>` (database files, caches, kept
folders, named volumes, snapshots and restore drill copies) is inside the LUKS2 container. The
following stay on the root disk unencrypted:

- the Linux operating system, installed packages and container images;
- Compose files, reverse-proxy config (`Caddyfile` / `nginx`), and systemd units;
- runtime environment files in `/srv/apps/<app>` (`.env`, `app.env`, service `.env` files);
- system logs and `/srv/apps/<app>/.crypt/unlock.log` (which records only
  `<UTC time> <source> <outcome>`, never a key).

## Turning it on and off

### On a new environment

Answer **yes** to the encryption question in `npx opscrew interview` (which writes
`encryptData: true` to `opscrew/requirements.yaml`), or pass `--encrypt-data` to
`npx opscrew design` (`--no-encrypt-data` overrides it for one environment):

```bash
npx opscrew design --encrypt-data
npx opscrew provision
```

Encryption at rest applies to a single-server deployment (a cloud server OpsCrew creates, or
[your own server](own-server.md)) deployed with GitHub Actions. It is not available for preview
environments, managed cloud platforms, Portainer, shared hosting, static sites, or multi-server
data placement (extra data servers or read replicas).

### Turning it on for an already-deployed app

Run `npx opscrew design --encrypt-data` and `npx opscrew provision`. After the `data-crypt` step
creates and mounts `/srv/crypt/<app>`, OpsCrew shows a move-in plan listing every data folder and
named volume, about how large each is, and an **estimated downtime** (total size ÷ 100 MB/s, at
least 1 minute). You confirm by typing `<app>-encrypt`. The sizes aren't part of what you approve,
because the app goes on writing until the move stops it.

OpsCrew stops the app, copies its data into `/srv/crypt/<app>` and compares file counts and byte
totals, removes the app's containers, switches `compose.yaml` and `snapshot.sh` to the new
version's, then starts the app and checks its health. Only then does it remove the unencrypted
folders. The snapshots move last, while the app runs. If a step fails before the app is healthy,
OpsCrew restores both old files, starts the app on the original data and empties the half-made copy.
If the app doesn't start there either, the message says so: see what is wrong with
`npx opscrew status`, then deploy it again. When the app's `compose.yaml` already named the encrypted volume,
there is nothing to go back to: the app stays stopped, and the message says so.

An app that OpsCrew 0.2.12 or older deployed last is still behind the server's shared proxy, and
only a deploy gives it its own. OpsCrew then stops before it changes anything on the server. Turn
encryption off in the plan, deploy the app once with this version, then turn encryption on again.
OpsCrew stops in the same way when the new `compose.yaml` mounts a file from `/srv/apps/<app>` that
only a deploy brings, and the message names the file.

End a [canary](scaling.md#canary-and-percentage-rollouts-opscrew-canary) first: OpsCrew doesn't move the data while one takes traffic.

If a container keeps files in a Docker volume without a name, the plan lists it as **NOT moved**.
Docker gives a container that is made again a new, empty one, so the app starts without those files.
They stay in Docker's folder on the server's disk, unencrypted. To take them along, give the volume a
name in your setup before you approve the move, or copy the files out yourself.

Until you approve the move and it succeeds, your data stays unencrypted on the server's disk and the
app runs on it as before. Every `npx opscrew provision` offers the move again, and opens no pull
request before it is done. If the pull request that turns encryption on is already merged, the
deploy checks the encrypted volume first and stops when the data isn't in it.

#### Merge the pull request next

The branch you deploy from doesn't know about the encrypted volume until you merge the pull request
that `npx opscrew provision` opens. A deploy from it would start the app on empty folders. So the move
leaves a hold on the app (`encryption <time>` in `/srv/apps/<app>/.snapshots/.held`):

- a deploy of the version before the pull request stops and changes nothing;
- until the first deploy after the merge, `compose.yaml` belongs to root, so that an older deploy that
  was already on its way can't put its own back. The deploy after the merge takes it over by itself;
- the first deploy after the merge that finishes ends the hold;
- until then, a credential rotation, a restore, moving the app and a database promotion stop and ask
  you to merge first, and automatic scaling waits;
- no snapshots are taken until the merged pull request is deployed: a scheduled one is skipped, with
  a line in `/srv/apps/<app>/.snapshots/scheduled.log`, and one you start yourself stops;
- the app itself keeps running, and `npx opscrew status`, `unlock`, `stop`, `start` and `restart` work.

The workflow you already have may name the wrong cause. It says that a restore holds the app, and
suggests `sh snapshot.sh resume`. That command leaves this hold in place, and says to merge the pull
request instead. Don't remove the hold by hand: the next deploy would start the app empty.

After the merge, don't run an older deploy again in GitHub Actions: it brings back the version that
doesn't know the volume, and the hold is gone by then. Your data stays in the encrypted volume if that
happens, and running the newest deploy again puts the app back on it.

OpsCrew never copies over data. When the server's disk and the encrypted volume both hold the app's
data, `npx opscrew provision` stops before the move. It names both places, with their sizes and when
each was last written, and gives the commands to bring the unencrypted copy back into the app or to
keep the encrypted one.

#### If a move is interrupted

A lost connection or a restarted server can stop a move half way. The server keeps a record of how
far it came (`/srv/apps/<app>/.crypt-move`), so OpsCrew knows which copy is whole. Run
`npx opscrew provision` again: it shows a plan that goes on from there, whether encryption is now on
or off. Until then:

- `npx opscrew status` says that a move was interrupted, and what it left on the server's disk;
- a deploy starts the app only on a whole copy, and stops otherwise;
- restoring a snapshot stops first, and so does taking one while encryption is on.

#### If a PostgreSQL database was rebuilt into its own folder

OpsCrew can't move the folder that a rebuilt PostgreSQL database may use into an encrypted volume.
`npx opscrew design` and `npx opscrew provision` then refuse encryption at rest for that environment
and name the database.

#### If you turned encryption on with OpsCrew 0.2.17

That version offered the move only once. If you didn't approve it, or it failed, your data may still
be unencrypted on your server, and a later deploy may have started the app on an empty encrypted
volume. Run `npx opscrew status`: its `Data:` line names any unencrypted data that is left and about
how large it is. Then run `npx opscrew provision`, which moves that data in, or shows both copies
and what to do when the encrypted volume holds data too. Delete nothing in `/srv/data/<app>` before
that: it may be the only copy of what the app had before.

> Older provider backups and whole-server snapshots taken before you enabled encryption still hold
> the data unencrypted. Delete them in your provider's console once the encrypted deployment is
> healthy.

### Turning it off

Run `npx opscrew design --no-encrypt-data` and `npx opscrew provision`. Moving data back out is a
destroy-class change: OpsCrew requires `allowDestroy` and typing `<app>-encryption`, copies and
verifies your data back to `/srv/data/<app>`, checks health, and then removes the LUKS2 container,
scripts' app lines, unit, sudoers rule, config, unlock key line and immutable mount point. An
attached cloud volume is removed through the infrastructure plan with its own typed confirmation.
The data is moved out before that plan is made, and OpsCrew applies no plan that deletes the volume
while the app's encrypted container is still on it.

The volume has to be open. If it is locked, run `npx opscrew unlock` first, which works while
encryption is being turned off too.

OpsCrew changes nothing when the server's disk holds data in the same places already: it shows both
copies and the commands to keep either. A copy you set aside in `/srv/crypt/<app>/before-move-<time>`
is not copied back and goes with the container.

Let `npx opscrew provision` finish before you merge the pull request it opens. If you edit the plan
and merge it by hand first, the app starts on empty folders on the server's disk. Its data is still
in the encrypted volume, and `npx opscrew provision` then shows both copies.

OpsCrew deletes both `OPSCREW_DATA_KEY` and `OPSCREW_UNLOCK_SSH_KEY` from the GitHub environment,
but **keeps `OPSCREW_DATA_KEY` in your local [SOPS recovery copy](secrets-recovery.md)** so older
off-site snapshots and provider backups can still be decrypted. The unlock key goes from your computer
too, once its line on the server and both secrets are gone. If one of them can't be removed, OpsCrew
says so, and every later `npx opscrew provision` from that computer tries again.

### Making it larger

Raise `dataEncryption.sizeGb` in the environment's plan and run `npx opscrew provision`. The
`data-crypt` plan shows the growth, and applying it grows the open volume while the app runs.

## How the data unlocks after a reboot

Whenever the server restarts, the LUKS2 key is gone from memory and `/srv/crypt/<app>` is an
immutable directory (`chattr +i`) without any of your data, so no container can start or accidentally
write unencrypted files to the root disk. After a move it holds one small file, which stops a deploy
that doesn't know the volume. While locked, visitors see a plain **503 maintenance page** served by Caddy or
nginx (checking `/run/opscrew/unlocked/<app>` mounted read-only).

Three paths unlock the container — each pipes the key over standard input straight to
`cryptsetup open --type luks2 --key-file=-` and never writes the key to the server's disk:

1. **You, from your computer:** `npx opscrew unlock` (or `npx opscrew reboot`, which unlocks
   automatically once the server comes back).
2. **A deploy:** the deploy workflow unlocks the container before switching the app, using
   `OPSCREW_DATA_KEY` from the GitHub environment.
3. **The scheduled check (automatic):** when the [scheduled check](alerts.md) detects a locked
   environment, its `unlock-<env>` job pipes `OPSCREW_DATA_KEY` to
   `/usr/local/sbin/opscrew-unlock <app> check` — over SSH with the dedicated
   `OPSCREW_UNLOCK_SSH_KEY` for GitHub-hosted runs, or directly via `sudo -n` without SSH when the
   server deploys with its own runner.

While a restore, a credential rotation, a move or a database promotion holds the app, an unlock
opens the data and starts nothing, so the app never runs on data that is half changed. The message of `npx opscrew unlock`
and the log of the `unlock-<env>` job say what holds it. Finish or undo that, which starts the app
again. If it finds a database that isn't running, start only that one first: on the server, as the
`deploy` user, run `docker compose start <its service>` in `/srv/apps/<app>`.

The hold that waits for [your pull request](#merge-the-pull-request-next) is different: an unlock
starts the app then, since it already runs on the encrypted volume.

### Scheduled check interval, GitHub delays and required reviewers

- The scheduled check runs every **15 minutes** by default (configurable in `opscrew/plan.yaml`;
  GitHub Actions' shortest cron interval is 5 minutes).
- As documented in
  [GitHub Actions' schedule event docs](https://docs.github.com/en/actions/using-workflows/events-that-trigger-workflows#schedule),
  scheduled workflows can be delayed during periods of high GitHub Actions load, so automatic
  unlock after an unexpected reboot is best-effort rather than instant.
- If your GitHub environment requires **manual reviewers**, the `unlock-<env>` job waits in GitHub
  until a reviewer approves it; run `npx opscrew unlock` from your terminal if you want it back
  sooner.

## Where the keys live and who can use them

- **`OPSCREW_DATA_KEY`** (32 random bytes, base64): stored in your local
  [SOPS/age recovery copy](secrets-recovery.md) and in the environment's GitHub environment
  secrets. It never sits on the server's disk and never enters plans, logs, audit entries or
  rendered files. If the server has the encrypted container but this computer has no key for it,
  `npx opscrew provision` stops: bring the key back with `npx opscrew secrets restore`. It never
  makes a new key for a container that exists, because only the old one opens it.
- **`OPSCREW_UNLOCK_SSH_KEY`** (a dedicated Ed25519 key per encrypted environment): installed in
  `authorized_keys` with a forced command
  `restrict,command="sudo -n /usr/local/sbin/opscrew-unlock <app> check"`. The sudoers rule allows
  only exact arguments for that app's unlock and header-backup scripts.

**Who can exceed these bounds:** root on the running unlocked server and anything that can become
root there (the `deploy` user via the `docker` group, a self-hosted runner on the server, or a
container escape); anyone who controls the repository's workflows or the GitHub environment's
secrets; and anyone holding an age identity of the recovery copy together with a copy of the disk.
The unlock SSH key by itself can do nothing except unlock this app's data when given the data key.

## Rotating the keys

```bash
npx opscrew rotate data-key      # adds a new LUKS2 slot, updates SOPS & GitHub, kills the old slot
npx opscrew rotate unlock-key    # replaces the authorized_keys line and GitHub secret together
```

`npx opscrew rotate data-key` runs online while the app keeps running: it adds the new key to a
free LUKS2 slot via file descriptors (`/dev/fd/3` and `/dev/fd/4`), tests it with
`cryptsetup open --test-passphrase`, saves it to your SOPS copy and GitHub environment, removes
the old slot with `luksKillSlot`, and writes a fresh header backup. If interrupted after adding
the new slot, both keys open the container and running `npx opscrew rotate data-key` again detects
the two slots and finishes cleanly.

> Backups and provider snapshots made before a `data-key` rotation still open with the old key;
> rotating a LUKS2 keyslot changes the passphrase protecting the volume key, not the underlying
> volume key itself.

## LUKS2 header backup and restore

If the LUKS2 header on disk is damaged, even the right key cannot open the container without a
header backup. OpsCrew keeps two copies:

1. **Local:** SOPS/age-encrypted to your recovery recipients in the environment's local state
   folder (`.opscrew/crypt/header-<UTC>.img.age`, or
   `.opscrew/environments/<env>/crypt/header-<UTC>.img.age` for a named environment) at provision
   and after every `rotate data-key`.
2. **Off-site:** every [snapshot](snapshots.md) includes a `crypt-header` part
   (`opscrew-crypt-header <app>`, gzipped and age-encrypted with the rest of the off-site copy).

`opscrew restore` never overwrites a LUKS2 header automatically. To restore a damaged header by
hand on the server:

```bash
# From the local SOPS-encrypted header backup:
sops -d .opscrew/crypt/header-<UTC>.img.age | jq -r .headerBase64 | base64 -d > header.img
# (Or, from an off-site snapshot's crypt-header.gz, decrypt with `age -d` and `gunzip` to header.img.)

sudo cryptsetup luksHeaderRestore --header-backup-file header.img /dev/loopN   # or /dev/disk/by-id/...
```

## Swap

Unencrypted swap can write pieces of decrypted memory to disk:

- **Servers OpsCrew creates:** `data-crypt` turns off active unencrypted swap and comments its
  `/etc/fstab` line with `# opscrew-crypt:`. Encrypted swap (`zram` and random-key `dm-crypt` in
  `/etc/crypttab`) is left enabled.
- **Your own server:** OpsCrew refuses to enable encryption while unencrypted swap is active. Turn
  swap off or switch to `zram`, or explicitly set `unencryptedSwap: accepted` in `opscrew/plan.yaml`
  and type `<app>-swap` to approve the host plan.

## Opening the data by hand without OpsCrew

You never need OpsCrew to recover your data. Decrypt `home/OPSCREW_DATA_KEY` from your
`opscrew/secrets.sops.json` recovery copy with `sops -d`, then on the server as root:

```bash
# 1. File backing (skip for a provider block volume, where DEV=/dev/disk/by-id/...):
DEV=$(losetup --find --show --nooverlap /srv/opscrew-crypt/<app>.luks)

# 2. Open the LUKS2 container (reads the key from standard input):
printf '%s\n' "$OPSCREW_DATA_KEY" | cryptsetup open --type luks2 --key-file=- "$DEV" "opscrew-<app>"

# 3. Mount read-write (or add ,ro for read-only inspection):
mount -o nodev,nosuid "/dev/mapper/opscrew-<app>" "/srv/crypt/<app>"
```

When finished, unmount and close it:

```bash
umount "/srv/crypt/<app>"
cryptsetup close "opscrew-<app>"
losetup -d "$DEV"   # file backing only
```

## Cost and performance overhead

- **Cost:** on cloud providers with attachable block volumes (such as Hetzner Cloud), OpsCrew
  provisions a dedicated encrypted block volume sized for your data plus snapshots (shown as a
  separate volume line in `opscrew design`). On providers without attachable volumes and on your
  own server, OpsCrew uses a pre-allocated LUKS2 file on the server's disk (`sizeGb + 2` GiB free
  required) at no extra volume charge.
- **Memory and CPU overhead:** Argon2id key derivation is capped at 64 MiB (`--pbkdf-memory 65536`)
  so unlocks fit safely on small servers. End-to-end CPU/I/O overhead on a live server is **not
  measured yet** (scheduled for the live verification pass).
