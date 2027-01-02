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
   - **NodeBalancers:** Read/Write, only for an app with
     [a NodeBalancer](scaling.md#akamai-cloud-linode-and-upcloud)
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
  before tax (as of 2026-12-30, billed hourly up to the monthly cap); growing a volume requires the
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
  and `g6-dedicated-2`, $10 for `g6-standard-4` and `g6-dedicated-4` (before tax, as of 2026-12-30).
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

## Servers on demand

OpsCrew can create Linodes here when your app's load rises and delete them when it falls, also for
an app that runs somewhere else: see
[On-demand cloud pool autoscaling](scaling.md#on-demand-cloud-pool-autoscaling-version-2).

- **A dedicated second Akamai account and a token of its own.** Akamai Personal Access Token scopes
  apply to the whole account, never to a single tag or group, so each pool (each app and
  environment) needs its own dedicated second Akamai account:
  - Akamai allows multiple accounts with separate logins, invoices, and API tokens. Use honest
    sign-up details that match the card holder; the same card, email, phone, and address are allowed
    with a new username. A second account brings no second promotional credit, may be held for
    manual review on signup, and must never be used to bypass account server limits (request limit
    increases via Akamai support instead).
  1. Open a second Akamai account for this pool alone.
  2. In [Cloud Manager](https://cloud.linode.com/profile/tokens) for that account, create a Personal
     Access Token with **Linodes: Read/Write** and **Firewalls: Read/Write**, every other scope set
     to **No Access**, and an expiry you will renew.
  3. In that account's settings, leave automatic backups for new Linodes off. They cost extra, and
     Akamai then adds them to every Linode whatever OpsCrew asks for. The pool's token can't read
     that setting, so OpsCrew sees it only in a new Linode: it deletes that one, which is billed for
     one hour, and says so. If your app's server restarts while the Linode is being created, OpsCrew
     no longer knows that it is new: it keeps it and gives it a copy, and Akamai bills its backups
     until OpsCrew deletes it.
  4. Set `OPSCREW_CONTROLLER_LINODE_TOKEN` to it.

  The token stays on your app's server, so your main `LINODE_TOKEN` can't be used, nor a restricted
  sub-user inside your main account. Even when your app runs on another provider or a server you own,
  OpsCrew's isolation check requires `LINODE_TOKEN` and at least one real Linode in your main Akamai
  account to prove that `OPSCREW_CONTROLLER_LINODE_TOKEN` is refused outside the pool. With several
  apps or environments, see [Two environments, two tokens](scaling.md#two-environments-two-tokens).
- **What OpsCrew checks,** without changing anything:
  - **The account** is an unrestricted user (`restricted: false`) with a different username from
    `LINODE_TOKEN`, and holds nothing except Linodes and firewalls carrying this pool's id
    (`opscrew-pool-id:<id>`), with no placement groups or VLANs.
  - **The token** is refused (`401` or `403`) on every out-of-scope product endpoint: account
    details, account users, API tokens, profile SSH keys, volumes, NodeBalancers, VPCs, domains,
    LKE clusters, managed databases, Object Storage keys, account events, Longview clients, and
    networking IPs. A scope with nothing to read or an unauthenticated public endpoint (such as
    public `GET /v4/images`) cannot be seen by a read-only check: grant only Linodes and Firewalls.
  - **A real Linode of yours** in `LINODE_TOKEN`'s main account is refused (`403` or `404`) to
    `OPSCREW_CONTROLLER_LINODE_TOKEN`. Without one, OpsCrew cannot prove account isolation and
    stops.
- **Billed by the started hour** (rounded up to the nearest hour, up to each plan's monthly cap;
  stopped Linodes keep billing until deleted). So OpsCrew keeps an unneeded server ready until its
  paid hour is nearly over, then deletes it.
- **In Cloud Manager:**
  - Each Linode is labelled `<app>-<environment>-<id>-<copy>` (shortened deterministically with a
    hash suffix if it exceeds 64 characters or contains `--`) and tagged with `managed-by:opscrew`,
    `opscrew-pool:<app>`, `opscrew-environment:<environment>`, `opscrew-pool-id:<id>`, and
    `opscrew-copy:<copy>` (never `opscrew-app:<app>`). OpsCrew lists, uses, and deletes only what
    carries `opscrew-pool-id:<id>`.
  - **A per-copy deny-all Cloud Firewall** (`op-<id>-<copy>`, `inbound_policy: DROP`,
    `outbound_policy: ACCEPT`, `inbound: []`) is created first and attached at instance creation
    with `interface_generation: "legacy_config"` and `firewall_id`. After create, OpsCrew verifies
    attachment via `GET /v4/linode/instances/{id}/firewalls` and looks again a few times. If it
    can't confirm the firewall, it deletes the new Linode and makes the next one only once the hour
    billed for it is over. If Akamai refuses the delete, OpsCrew says that the server still exists
    and costs money. A Linode of the pool without one of its firewalls never gets a copy of your
    app, and OpsCrew tries to delete it again after 15 minutes. Accounts configured with
    `interfaces_for_new_linodes: linode_only` receive a clean refusal and release the firewall lock
    immediately.
  - **Lost-answer create lock:** Because Akamai enforces unique firewall labels per account, the
    copy's firewall doubles as an atomic create lock. If Akamai's answer to a create is lost and
    the Linode is not yet visible, OpsCrew holds the slot for 15 minutes (measured against Akamai's
    HTTP `Date` header) before deleting the stale firewall so you never pay for two Linodes. The
    firewall goes as soon as Akamai accepts its Linode's delete.
  - **Firewalls left over:** with the pool's last Linode, OpsCrew also deletes every firewall of a
    create that brought no Linode, except one from the last 15 minutes. So after you turn servers on
    demand off or run `npx opscrew destroy`, such a firewall may stay. It is free: delete the one
    that carries the pool's id in Cloud Manager.

## Rotating the token

Create a new Personal Access Token at `https://cloud.linode.com/profile/tokens`, export it in
`LINODE_TOKEN`, run `npx opscrew rotate linode`, and revoke the old token in Cloud Manager (see
[Rotating credentials](credential-rotation.md)).
