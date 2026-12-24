# Deploy to Scaleway

OpsCrew can create and manage your app's server on [Scaleway](https://www.scaleway.com/), as it does
at [the other cloud providers](index.md#where-your-app-runs). You get the same hardened Ubuntu 24.04
LTS server, stateful Scaleway Security Group, automatic TLS, zero-downtime GitHub Actions deploys,
and `verify`, `secure` and `drift` checks.

**What OpsCrew reaches:** api.scaleway.com: instances, security groups, snapshots and live
prices.

## Before you start

1. Create an account at [Scaleway](https://console.scaleway.com/register).
2. In the [Scaleway Console](https://console.scaleway.com/iam/api-keys), create an API key scoped to
   your target project with the **`InstancesFullAccess`** permission set (plus
   **`BlockStorageFullAccess`** when using a storage server; OpsCrew injects the deploy public key
   through `cloud-init`, so no IAM SSH-key write permissions are required).
3. Export all three environment variables in your terminal:

```bash
export SCW_ACCESS_KEY=your-access-key
export SCW_SECRET_KEY=your-secret-key
export SCW_DEFAULT_PROJECT_ID=your-project-uuid
```

OpsCrew scrubs `SCW_*` variables from agent subprocesses, registers your keys with the redactor, and
never writes credentials into your repository, generated Terraform files, or state.

## Choosing Scaleway

Run `npx opscrew init` (or `npx opscrew interview`): when `SCW_ACCESS_KEY`, `SCW_SECRET_KEY` and
`SCW_DEFAULT_PROJECT_ID` are set and no other cloud provider credentials are set, OpsCrew defaults
to `scaleway`. In scripts, set `provider: scaleway` in your answers file.

## Regions, plans, and billing

- **Zones:** Scaleway operates European availability zones; OpsCrew supports the full local-SSD
  zones in Paris (`fr-par-1`, `fr-par-2`), Amsterdam (`nl-ams-1`, `nl-ams-2`), and Warsaw
  (`pl-waw-1`, `pl-waw-2`) consistently across quotes, provisioning, and whole-server commands.
  Non-European OpsCrew regions (`us-east`, `us-west`, `ap-southeast`) map to Paris or Amsterdam with
  a note during design.
- **Plans (cheapest line):** OpsCrew offers Development `DEV1-*` (shared vCPU with `l_ssd` local
  SSD root volume) and General Purpose `GP1-*` (dedicated vCPU with `l_ssd` local SSD root volume),
  priced in **EUR** (excluding VAT) per started hour. `DEV1-*` is Scaleway's cheapest line OpsCrew
  creates: `DEV1-S` (2 vCPU, 2 GB, 20 GB local SSD, €7.27/month + €3.65 IPv4) fits a small app
  without a database, and `DEV1-M` (3 vCPU, 4 GB, 40 GB local SSD, €16.17/month + €3.65 IPv4) fits
  a small app with PostgreSQL (30 GB disk). `STARDUST` (1 GB, too small for OpsCrew's edge) and
  `PLAY2` (absent from `fr-par` / `nl-ams-1` and not cheaper than `DEV1`) are not offered.
- **Root storage and live prices:** Scaleway bills instance compute, the provisioned local SSD
  (`l_ssd`) root volume (`€0.000049/GB/hour`), and routed IPv4 (`€0.005/hour`) separately. OpsCrew
  joins Scaleway's public unauthenticated Product Catalog API
  (`/product-catalog/v2alpha1/public-catalog/products`, including `/instance/volume/l_ssd/{zone}`)
  with the Instance specs and zonal availability APIs (`/instance/v1/zones/{zone}/products/servers`
  and `.../availability`), and includes the provisioned `l_ssd` root disk in each offer's server
  price (for example `DEV1-S` with 20 GB `l_ssd` is `€0.008976/hr` compute + `€0.00098/hr` local SSD
  ≈ `€7.27/month` on a 730-hour basis, or `€10.92/month` with routed IPv4). When offline, OpsCrew
  falls back to a dated price table with the same combined compute + root-disk totals.
- **Public IPv4:** Scaleway bills routed IPv4 addresses separately (`€0.005/hour`, ~`€3.65/month`);
  routed IPv6 is free. OpsCrew includes the IPv4 line in its cost estimates.
- **Stopped instances still bill:** Standby/stopped instances, attached volumes, and reserved IPv4
  addresses keep billing until destroyed via `opscrew destroy`.
- **Block storage:** 5 to 15,000 GB attached SBS 5K volumes (5,000 IOPS) for a storage server,
  €0.0949 per GB a month before VAT (€0.000130/GB/hour, as of 2026-12-12, billed hourly); grow
  behaviour unconfirmed live (`resize: "unknown"`); needs the **`BlockStorageFullAccess`** IAM
  permission set above.

## Firewall (Security Group)

OpsCrew creates a stateful **Scaleway Instance Security Group** (`scaleway_instance_security_group`)
with `inbound_default_policy = "drop"` and `outbound_default_policy = "accept"`, attached to the
Instance at birth. Because Scaleway supports up to 500 security rules per organization, Cloudflare
origin edge IP ranges fit natively in Terraform without connector reconciliation.

## Snapshots and restores

- **Automatic backups:** Scaleway Instances have no automatic daily backup toggle; OpsCrew's
  snapshots cover the app's data.
- **Whole-server snapshots:** `npx opscrew snapshot --server` captures the single local-SSD root
  volume (`POST /instance/v1/zones/{zone}/snapshots`, billed at `€0.000049/GB/hour`, ~`€0.0358/GB/mo`),
  and `npx opscrew restore --server <id>` restores safely in place: it allocates and waits for the
  replacement root volume **before** stopping the server, re-verifies the single-volume layout after
  stopping, swaps slot `0`, boots and confirms the replacement attachment, and only then removes the
  replaced volume (preserving volumes and inspecting actual state on any partial failure).
  Multi-volume layouts are rejected before capture and before restore so extra volumes are never
  missed or orphaned. Snapshots outlive Instance deletion and bill until deleted.

## Resizing and moving

Scaleway Instances are not resized in place by OpsCrew (`resize: false`; see
[Advice on size, cost and upkeep](advise.md)). You have two ways to change size:

- **Move to another provider** with `npx opscrew retarget --to <provider>` (controlled move with a
  short maintenance window; `retarget` moves between providers, not within the same provider — see
  [Moving your app somewhere else](retarget.md)).
- **A new Scaleway server of the size you want**, with downtime:
  1. Take a snapshot of the app's data with its encrypted copy off the server: `npx opscrew snapshot`
     (first `npx opscrew snapshot offsite on --to <provider>` and `npx opscrew provision` if the
     copy is off).
  2. Remove the old server with `npx opscrew destroy`.
  3. Choose the new size with `npx opscrew design`, then `npx opscrew provision`.
  4. Put the data back from the copy: `npx opscrew restore <id> --from offsite --key-file <path>`
     (see [Snapshots and restores](snapshots.md)).

## Servers on demand

OpsCrew can create servers here when your app's load rises and delete them when it falls, also for an
app that runs somewhere else: see
[On-demand cloud pool autoscaling](scaling.md#on-demand-cloud-pool-autoscaling-version-2).

- **A project and a key of their own.** In the Scaleway Console:
  1. Make a new project, for these servers alone.
  2. Make an IAM application, and a policy for it with one rule: the permission set
     **`InstancesFullAccess`** on that project, without a condition. Give it nothing else.
  3. Make an API key for the application. Set `OPSCREW_CONTROLLER_SCW_SECRET_KEY` to its secret key and
     `OPSCREW_CONTROLLER_SCW_PROJECT_ID` to the project's ID.

  The key stays on your app's server, so your own key can't be used, nor an owner's or an
  administrator's. With several apps or environments, see
  [Two environments, two tokens](scaling.md#two-environments-two-tokens).
- **What OpsCrew checks,** without changing anything:
  - The key sees nothing in any zone but this pool's servers, their disks and their security group.
  - Scaleway refuses it the lists of about 40 other products, such as databases, Kubernetes clusters, load
    balancers, secrets and DNS zones. OpsCrew asks for each without a project, for the pool's project, and
    for each project where your own key sees a server. An empty list isn't enough: a key that gets one could
    use that product later.
  - Scaleway refuses it the organization's users, policies, API keys, projects, billing and audit trail.
    That is the organization of your own servers there. When the new project is in another one, OpsCrew
    doesn't check the key's rights on that other one.
  - It is refused a real server of yours in another project. OpsCrew finds that server with your own
    `SCW_*` key, so you need one at Scaleway, such as the one your app runs on. Without one it can't show
    that the key is held to the pool, and stops.
- **What OpsCrew can't see,** so keep to the one rule above:
  - a right on Object Storage, which needs another kind of request;
  - a right on the organization's support tickets, abuse tickets or notifications;
  - a right on a product that Scaleway's documentation has no permission set for;
  - a right that lists nothing, such as the one to read the value of a secret, to decrypt with an
    encryption key, to use the data in a serverless database, to use Generative APIs or to call a private
    container;
  - a right with a condition, such as one that holds only from another address or at another time.
- **A policy needs up to a minute** to work after you change it. When OpsCrew says that Scaleway refused
  a new key, wait and run the command again.
- **Whole hours.** Scaleway bills at least an hour of a server, its disk and its public IPv4 address, and
  every further hour that starts.
- **In the console** the servers are named `<app>-<copy>`, such as `shop-auto-1`. The tag
  `opscrew-pool-id:…` on them and on their disks has the
  [pool's own id](scaling.md#the-pools-own-id): OpsCrew uses and deletes only what carries it, so don't
  change or remove that tag. The security group `<app>-<environment>-pool` lets nothing in. It costs
  nothing, and OpsCrew deletes it with the last server. If someone adds a rule to it that lets connections
  in, OpsCrew makes no server until the rule is gone.
- **When Scaleway doesn't let a server be deleted as it is,** such as one that you stopped in place,
  OpsCrew powers it off first and deletes it a minute or more later. One that Scaleway has locked stays, and
  the program on `app` raises an alert after ten minutes: ask Scaleway's support about it.

## Rotating credentials

Create a new Scaleway API key at `https://console.scaleway.com/iam/api-keys`, export the updated
`SCW_ACCESS_KEY` / `SCW_SECRET_KEY`, run `npx opscrew rotate scaleway`, and revoke the old key in
the Scaleway Console (see [Rotating credentials](credential-rotation.md)).
