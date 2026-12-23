# Deploy to Akamai Cloud (Linode)

OpsCrew can create and manage your app's server on [Akamai Cloud (Linode)](https://www.linode.com/),
alongside [the other cloud providers](index.md#where-your-app-runs). You get the same hardened
Ubuntu 24.04 LTS server, native Linode Cloud Firewall, automatic TLS, zero-downtime GitHub Actions
deploys, and `verify`, `secure` and `drift` checks.

**What OpsCrew reaches:** api.linode.com: instances, Cloud Firewalls, SSH keys, custom images
(snapshots) and live prices.

## Before you start

1. Create an account at [Akamai Cloud (Linode)](https://login.linode.com/signup).
2. In [Cloud Manager](https://cloud.linode.com/profile/tokens), open **API Tokens → Create a Personal Access Token**.
3. Give the token these permissions:
   - **Linodes:** Read/Write
   - **Firewalls:** Read/Write
   - **Images:** Read/Write
   - **Volumes:** Read/Write (`volumes:read_write`, for storage server block volumes)
   - **Account / Profile:** Read Only (OpsCrew passes the deploy public key directly via `authorized_keys` on the Linode and does not create profile SSH keys)
4. Export the token in your terminal:

```bash
export LINODE_TOKEN=your-personal-access-token
```

OpsCrew never writes `LINODE_TOKEN` into your repository, generated Terraform files, or state.

## Choosing Akamai Cloud (Linode)

Run `npx opscrew init` (or `npx opscrew interview`): when `LINODE_TOKEN` is set and no other cloud
provider token is set, OpsCrew defaults to `linode`. In scripts, set `provider: linode` in your
answers file.

## Regions and pricing

- **Regions:** OpsCrew maps all five regions natively (`eu-central` → Frankfurt / Amsterdam / Paris /
  London, `eu-north` → Stockholm / Amsterdam, `us-east` → Newark / Washington DC / Atlanta /
  Chicago, `us-west` → Fremont / Seattle / Los Angeles, `ap-southeast` → Singapore / Sydney /
  Tokyo).
- **Cheapest line OpsCrew creates:** Shared CPU (`g6-standard-*`), starting at `g6-standard-1`
  (Linode 2GB: 1 vCPU, 2 GB RAM, 50 GB SSD, $12 a month before tax) for a small app with or without
  PostgreSQL. The 1 GB `g6-nanode-1` ($5/month) is below the 2 GB memory floor for a full app
  with OpsCrew's edge.
- **Live prices:** Linode's `/v4/linode/types` catalog is public, so `opscrew design` fetches live
  USD prices even before `LINODE_TOKEN` is set, and falls back to a dated table when offline.
- **Billing:** Billed hourly up to each plan's monthly cap (USD, excluding tax). **Stopped
  (offline) Linodes continue billing** until deleted with `opscrew destroy`.
- **Block storage:** 10 to 10,240 GB attached volumes for a storage server, $0.10 per GB a month
  before tax (as of 2026-12-11, billed hourly up to the monthly cap); growing a volume requires the
  Linode to be stopped (`resize: "stopped"`); needs the **Volumes: Read/Write** (`volumes:read_write`)
  token scope above.

## Firewall

OpsCrew creates a stateful Linode Cloud Firewall (`linode_firewall`) with default-deny inbound
(`DROP`) and attaches it to the Linode at creation (`firewall_id`). Because Linode supports up to
255 CIDR entries per rule, Cloudflare edge IP ranges fit natively in Terraform without extra
reconciliation.

## Backups and snapshots

- **Automatic backups:** Enabled on the Linode (`backups_enabled = true`) when your plan requests
  backups, at the plan's own backup price: $2.50 a month for `g6-standard-1`, $5 for `g6-standard-2`
  and `g6-dedicated-2`, $10 for `g6-standard-4` and `g6-dedicated-4` (before tax, as of 2026-12-23).
  Automated backups are removed when the Linode is deleted.
- **Whole-server snapshots (Custom Images):** `npx opscrew snapshot --server` captures the single
  boot disk as a private Linode Image (`POST /v4/images`, billed at $0.10/GB/month uncompressed) and
  `npx opscrew restore --server <id>` rebuilds the Linode in place from it. Before capturing or
  rebuilding, OpsCrew verifies the instance's configuration profile and disks and refuses multi-disk
  layouts so extra local disks are never missed or wiped. Private Images outlive Linode deletion and
  keep billing until you delete them in Cloud Manager or with `opscrew snapshot delete`.

## Resizing and moving

- **In-place resize:** Supported via Terraform (`opscrew advise` / `opscrew provision`). The Linode
  is briefly offline while Akamai Cloud upgrades the plan and reboots; disk downgrades are refused.
- **Moving to another provider:** Run `npx opscrew retarget --to <provider>` (see
  [Moving your app somewhere else](retarget.md)).

## Rotating the token

Create a new Personal Access Token at `https://cloud.linode.com/profile/tokens`, export it in
`LINODE_TOKEN`, run `npx opscrew rotate linode`, and revoke the old token in Cloud Manager (see
[Rotating credentials](credential-rotation.md)).
