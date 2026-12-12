# A storage server for private files

When your app keeps private files — invoices, exports, uploads, recordings — you usually have two
choices: a managed [object storage](object-storage.md) bucket (S3, R2, B2) or a dedicated **storage
server** of your own.

Choose a **storage server** when you want your files on a server and block volume in your own cloud
account (or a server you already own), billed by capacity rather than per request or egress, with
no third-party storage account to wire up. Choose a managed bucket when you need multi-region
replication, CDN-scale fan-out or elastic capacity without sizing a volume ahead of time.

OpsCrew supports two kinds of storage server:

- **`sftp-links`:** your app writes files over SFTP on the [private network](private-network.md),
  and serves them to visitors through short-lived [signed links](signed-links.md). Caddy checks
  each link with OpsCrew's verifier before sending the file; nothing is public without a valid
  signature.
- **`s3`:** OpsCrew runs [Garage](https://garagehq.deuxfleurs.fr/) on the storage server behind
  Caddy, giving your app an S3-compatible endpoint (`https://<hostname>`) backed by the volume.

## Add a storage server to your plan

Add the server to `servers` in `opscrew/plan.yaml` with a `storage` block.

### `sftp-links` on a cloud server

```yaml
servers:
  - name: files
    target:
      provider: hetzner
      mode: vps-compose
    storage:
      kind: sftp-links
      volumeGb: 50
      # hostname defaults to storage.<dns.domain>
```

### `s3` (Garage) on a cloud server

```yaml
servers:
  - name: files
    target:
      provider: hetzner
      mode: vps-compose
    storage:
      kind: s3
      volumeGb: 50
```

For `s3`, `npx opscrew design` automatically adds a `garage` service placed on the storage server
and wires `storage.objectStorage` to it.

### On a server you already own

```yaml
servers:
  - name: files
    target:
      provider: own
      mode: vps-compose
      arch: amd64
    storage:
      kind: sftp-links # or s3
      path: /srv/storage # optional; defaults to /srv/storage
```

On a server you already own, omit `volumeGb` and optionally set `path` to the directory on that
server (defaults to `/srv/storage`). OpsCrew never creates or formats a cloud block volume there,
and never sets the directory immutable.

### Design and provision

```bash
npx opscrew design      # sizes the server, checks DNS and refusals, shows server + volume cost
npx opscrew provision   # approves each plan by its SHA-256 hash
```

- **Defaults:** leave `location` and `serverType` out and design picks the app server's location
  and the smallest server type with at least 2 GB of RAM that fits Caddy, the verifier (or Garage)
  and the system's reserve. A `serverType` you name is kept. `hostname` defaults to
  `storage.<dns.domain>`.
- **Approvals:** `npx opscrew provision` plans and asks for hash-bound approval for each step in
  order:
  1. **Infrastructure plan** — creates the server, attaches the block volume, and writes the DNS
     records for `storage.<domain>` (with `dns.provider: none`, design and provision print the A
     and AAAA records to add yourself).
  2. **Server host plans** — joins the servers on the private WireGuard network and sets their
     firewalls.
  3. **`data-volume` host plan** — formats the attached volume on first run (never reformats a
     volume that already has a filesystem), mounts it at `/srv/storage`, writes the
     `.opscrew-volume` marker, and grows the filesystem when `volumeGb` increases.
  4. **`storage` host plan** — installs the storage edge (`/srv/storage-edge`: Caddy and, for
     `sftp-links`, the verifier) and, for `sftp-links`, sets up the chrooted SFTP user and
     `sshd` drop-in.

## Volumes and their cost

Cloud block volumes are supported on:

<!-- opscrew:generated volume-clouds -->
[Hetzner Cloud](hetzner.md), [DigitalOcean](digitalocean.md), [OVHcloud](ovhcloud.md), [Akamai Cloud (Linode)](linode.md), [Vultr](vultr.md), [Scaleway](scaleway.md), [UpCloud](upcloud.md) and [IONOS Cloud](ionos.md)
<!-- /opscrew:generated -->

- **Cost in `design`:** `npx opscrew design` shows a separate line — `storage volume, <n> GB` —
  with hourly or monthly billing and a note that block volumes are **billed while detached**,
  alongside the server's own price. Your budget counts both.
- **Growing a volume:** raise `volumeGb` in `opscrew/plan.yaml` and run `npx opscrew design` then
  `npx opscrew provision`. Providers that support online resize grow the volume and filesystem
  without stopping the server; on providers whose resize mode is `stopped` or `unknown`, design
  warns that growing the volume stops the server while it resizes.
- **Never shrinking:** cloud block volumes and ext4 filesystems cannot be shrunk in place. Design
  and provision both refuse a smaller `volumeGb` before anything changes. To move to a smaller
  volume, provision a new storage server, copy the files, and remove the old one.
- **Replacing the server keeps the volume:** resizing or replacing the storage server replaces the
  compute instance without deleting or replacing its block volume.
- **Snapshots' share of the volume:** local snapshots are stored in `/srv/storage/.snapshots` on
  the same volume. Design reminds you that your files can safely use about
  `volumeGb / (keep + 1)` of the volume when local snapshots are enabled.
- **Cloud providers without block volumes:** if your cloud provider isn't in the list above, you
  can still run a storage server by provisioning a server there yourself (or using a server you
  already have) and adding it with `target: { provider: own, mode: vps-compose }` and `path`.

## The SFTP user (`sftp-links`)

For `sftp-links`, `npx opscrew provision` generates the signing key and SFTP credentials and gives
your app eight environment variables:

| Variable | Value | Secret |
|---|---|---|
| `STORAGE_URL` | `https://<hostname>` | no |
| `STORAGE_SIGNING_KEY_ID` | `k1`, `k2`, … (increments on rotation) | no |
| `STORAGE_SIGNING_SECRET` | 64 lower-case hex characters (32 random bytes) | yes |
| `STORAGE_SFTP_HOST` | The storage server's private WireGuard address | no |
| `STORAGE_SFTP_PORT` | The storage server's SSH port | no |
| `STORAGE_SFTP_USER` | `opscrew-sftp` | no |
| `STORAGE_SFTP_PRIVATE_KEY` | Ed25519 private key in OpenSSH format | yes |
| `STORAGE_SFTP_HOST_KEY` | Pinned host key (`ssh-ed25519 AAAA…`) | no |

### Layout and permissions

```text
/srv/storage/                      root:root 0755 (immutable mount point when unmounted)
  .opscrew-volume                  marker: "opscrew-volume 1 <app> <server>"
  <app>/                           root:root 0755 (SFTP chroot root)
    files/                         opscrew-sftp:opscrew-storage 0750 (new files 0640)
```

- **Private network only:** `opscrew-sftp` is restricted in
  `/etc/ssh/opscrew-storage/authorized_keys` with `restrict,from="<private-network-range>"`.
  Connections from the public internet are refused.
- **Chrooted to `<app>/`:** inside SFTP, your app writes under `/files` (for example
  `/files/invoices/2026/a.pdf`), which Caddy serves at `https://<hostname>/invoices/2026/a.pdf`
  once the verifier accepts a signed link.
- **What is refused:** interactive shells, PTY allocation, TCP/streamlocal port forwarding, agent
  forwarding, X11 forwarding, and writing outside `/files` are all refused by the `sshd` drop-in
  (`/etc/ssh/sshd_config.d/20-opscrew-storage.conf`).

### Example: uploading a file over SFTP

From the app's server (or any host on the private network), write `STORAGE_SFTP_PRIVATE_KEY` to a
`0600` file and `STORAGE_SFTP_HOST_KEY` to a `known_hosts` file, then upload to `/files`:

```bash
printf '%s\n' "$STORAGE_SFTP_PRIVATE_KEY" > /tmp/sftp.key
chmod 600 /tmp/sftp.key
printf '%s %s\n' "$STORAGE_SFTP_HOST" "$STORAGE_SFTP_HOST_KEY" > /tmp/known_hosts

sftp -i /tmp/sftp.key \
     -P "$STORAGE_SFTP_PORT" \
     -o UserKnownHostsFile=/tmp/known_hosts \
     -o StrictHostKeyChecking=yes \
     "$STORAGE_SFTP_USER@$STORAGE_SFTP_HOST" <<'EOF'
put ./report.pdf /files/invoices/2026/report.pdf
EOF
```

See [Signed storage links](signed-links.md) for the exact signing format, test vector, and
ready-to-use shell and Node.js signers.

## S3 storage (`s3`)

For `s3`, OpsCrew runs Garage on the storage server with its data directory bound directly to
`<root>/<app>/garage` on the mounted volume and joins it to the `opscrew-storage` network behind
Caddy:

- **Values:** your app always receives `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`
  (`garage`), and `AWS_ENDPOINT_URL_S3` (set to `https://<hostname>`, so both direct S3 calls and
  presigned download/upload URLs use the storage server's public HTTPS endpoint). The bucket is
  given under the name the app reads (detected, for example `S3_BUCKET`), and `AWS_DEFAULT_REGION`
  and `AWS_USE_PATH_STYLE_ENDPOINT` are set only when the app reads them.
- **Path-style addressing:** configure your S3 client with path-style URLs
  (`forcePathStyle: true` in AWS SDK v3) rather than virtual-hosted subdomains.
- **No admin API:** Garage runs without its admin API; its bucket and access key are made when
  Garage starts, from the values OpsCrew generated.

## Rotating credentials

Both `sftp-links` credentials rotate without downtime:

- **`npx opscrew rotate storage-links`** — generates a new signing key id (`k2`, `k3`, …) and
  secret, writes `<new>` and `<old>` to `/srv/storage-edge/keys/links.keys`, updates the app's
  secrets and redeploys it. Once the app passes its health check, OpsCrew rewrites the keys file
  so the old key expires **930 seconds** later (the 15-minute maximum link lifetime plus 30 seconds
  of clock skew), letting every already-issued link finish before the old key stops working.
- **`npx opscrew rotate storage-sftp`** — generates a new Ed25519 key pair, installs both the old
  and new public keys on the storage server, updates `STORAGE_SFTP_PRIVATE_KEY` and redeploys the
  app, then removes the old public key once the app is healthy.

For `s3`, Garage's S3 access key rotates with the standard Garage rotation in
[Credential rotation](credential-rotation.md).

## Removing or destroying a storage server

Deleting a cloud storage server and its volume is irreversible:

- **`npx opscrew destroy`** (or removing the storage server from `servers` in `opscrew/plan.yaml`
  and running `npx opscrew provision`) lists the volume first with its size and the date of the
  newest off-site snapshot (or `no off-site copy`), and asks you to type **both** the server name
  (`<app>-<server>`) and the volume name (`<app>-<server>-volume`) before applying the deletion.
  On providers with deletion protection, protection is lifted first in its own approved plan.
- **On a server you already own:** `destroy` removes the storage edge (including `links.keys`),
  the `opscrew-sftp` user and group, the `sshd` drop-in, `authorized_keys`, and the snapshot
  schedule, while keeping your files in `<path>` unless you pass `--delete-data`.

## Security boundary

On the storage server itself, `root` and the OpsCrew deploy user can read and modify the volume,
`links.keys`, and `sshd` configuration (so they can exceed the SFTP user's and verifier's bounds).
Outside those two administrative logins, the SFTP user is confined to `<app>/files` over the
private network, and public visitors can only download a file with a valid, unexpired signature
checked by the verifier.

## What can go wrong

- **The verifier is down (`502 Bad Gateway`):** Caddy fails closed. When the verifier container is
  stopped or unreachable, Caddy answers `502` and never serves files unsigned. Check the storage
  edge with `npx opscrew status` and restart it on the storage server if needed.
- **The volume is not mounted:** deploys to a storage server check `/srv/storage/.opscrew-volume`
  (and `mountpoint` on created servers) before touching anything, and stop with:
  `the storage volume isn't mounted on <server>; run \`npx opscrew status\``.
  On created servers, `/srv/storage` is set immutable (`chattr +i`) while empty so neither SFTP
  nor Garage can accidentally write onto the root disk if the volume detaches.
- **Design refuses a change:** lowering `volumeGb`, changing `storage.kind`, or changing a
  provisioned storage server's `target.provider` or `target.location` is refused before
  `opscrew/plan.yaml` changes, with what to do instead.
- **DNS provider cannot add a second name:** if `dns.provider` does not support adding a second
  hostname record for `storage.<domain>`, design refuses before changing anything and lists the
  DNS providers that do (or `"none"` to manage the records yourself).
