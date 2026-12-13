# Implementation Plan: 080 The cheapest server that runs the app

**Spec**: [spec.md](spec.md) · **Research**: [research.md](research.md) · **Tasks**: [tasks.md](tasks.md)

## Summary

Lower the sizing table's rows for under 1,000 users (`packages/agents/src/design/sizing.ts`), so a
small app picks each provider's cheapest 2 GB size. Then add three cheaper product lines in their
provider packages: UpCloud Starter, IONOS Cloud Cubes and OVHcloud VPS. Re-read Contabo's and
Hetzner's prices.

## Key design decisions (the lead's, 2026-12-12)

1. **The rows for under 1,000 users.** `APP_SIZE["<1k"]` becomes `[1, 1]` and
   `POSTGRES_SIZE["<1k"]` `[0, 1]`: 1 vCPU and 2 GB with PostgreSQL, 1 vCPU and 1 GB without (the
   memory floor in FR-8002 raises that to what the containers need, about 1.2 GB, so a 2 GB size).
   The disk becomes a per-scale table: 20 GB under 1,000 users, 40 GB above. PostgreSQL adds 10 GB
   under 1,000 users and 20 GB above. The memory floor and the larger rows stay as they are.
   **Why:** the containers' limits (app 512 MB, PostgreSQL 512 MB), the edge (about 200 MB) and the
   system's 384 MB come to about 1.6 GB. For disk, a small app holds the system (about 3 GB), three
   releases' images (about 5 GB), PostgreSQL's data and its snapshots (under 2 GB for a small app),
   and logs, which are capped. 30 GB leaves room. The deploy's low-disk check (under 1 GiB or 10%
   free, no snapshot that time) already warns before the disk fills.
   **A static site on a server** (T8001's report): with the 40 GB disk rule gone, its need is 1 vCPU,
   20 GB and the memory floor, exactly 1 GB with Caddy at 64 MB. So it gets a 1 GB size where one
   has 20 GB of disk (DigitalOcean `s-1vcpu-1gb`, Vultr, Linode, Hetzner). That is intended: the
   spec's "Out" on 1 GB plans is about an app's own containers, and a static site has none.
2. **A deployed server keeps its type.** Design already keeps the deployed type when it still
   meets the need, so no existing app shrinks. Only a new design picks the smaller size; to shrink
   a deployed server, the user sets `target.serverType` in `opscrew/plan.yaml` (on a cloud target;
   `target.created.serverType` on a server OpsCrew created for an own target), as today.
3. **The Comfortable option** stays at twice the needed memory, so it's now a 4 GB size, which
   is today's small-app pick.
4. **UpCloud Starter:** static sizes in `packages/providers/upcloud`, the same server resource
   (`upcloud_server` with `plan = "STARTER-…"`). Plans with 1 GB are left out (spec, Out). Their
   disk is the plan's included storage; no extra storage is added.
5. **IONOS Cubes:** sizes `cube-xs`, `cube-s` and `cube-m` in `packages/providers/ionos`, created as
   `ionoscloud_server` with `type = "CUBE"` and the Cube's `template_uuid`, read from the API by
   name. A Cube can't be resized: design's existing "can't change its size" path applies (a new
   server, with the data moved as for any provider that can't resize). A Cube's disk can't be
   snapshotted, so design and destroy say that the data backup is the database dump and file backups
   OpsCrew already takes, not a disk snapshot.
6. **OVHcloud VPS:** its own provider package, `packages/providers/ovhcloudvps` (id
   `ovhcloudvps`), with its own server module (`ovh_vps`, ordered through the order API,
   `pricing_mode = "default"`, `P1M`, no commitment). Revised by the lead on 2026-12-13, after
   T8005's implementer found that the VPS line shares nothing with the Public Cloud one but the
   brand (#327).
   - **Why a package, not a second line of `ovhcloud`:** `ovh_vps` takes no cloud-init and has no
     security group, its credentials differ, and every reader of a provider's Terraform facts
     (`takeover.ts`, destroy's checks, drift, SecOps) reads one module and one server resource
     type per provider. A package changes none of them. Making them per line would change the
     contract, iac-templates, SecOps, destroy and drift.
   - **Setup:** `"serverSetup": "host-plan"` (ADR 0029, D15), as for netcup. Terraform creates the
     VPS with only the SSH key, and the host plan sets it up (the deploy login, Docker, the
     firewall with UFW). A plan names it in an own target's `created`. SecOps's security-group
     check doesn't apply, as for netcup.
   - **Credentials:** its own variables, `OVH_ENDPOINT`, `OVH_APPLICATION_KEY`,
     `OVH_APPLICATION_SECRET` and `OVH_CONSUMER_KEY`. OVHcloud's IAM doesn't cover the order routes,
     so a Public Cloud service account can't order a VPS. The `ovhcloud` provider and its
     credential check stay as they are.
   - **The image (revised 2026-12-13, #343's review):** `ovh_vps` needs `image_id` with
     `public_ssh_key`, and the provider then rebuilds the new VPS with them
     (`POST /vps/{serviceName}/rebuild`). OVHcloud lists a VPS's images only for a VPS that exists
     (`/vps/{serviceName}/images/available`); the order picks the OS by name (`vps_os` from
     `/order/catalog/public/vps`). So a new VPS takes two hash-approved plans:
     1. The order: `plan.configuration` with `vps_datacenter` and `vps_os` (Ubuntu 24.04),
        `do_not_send_password = true`, and no `image_id` or key.
     2. Provision reads the new VPS's images, finds Ubuntu 24.04's id, and a second plan sets
        `image_id` and `public_ssh_key`. The provider's update rebuilds the VPS with the key.
        `image_id` and `public_ssh_key` leave `lifecycle.ignore_changes`.

     The id is read once and kept in `.opscrew/server.json`, not on every engine run. There is no
     `OPSCREW_OVHCLOUDVPS_IMAGE_ID` override.
   - **A server ordered in a location:** before this, every host-plan provider that doesn't adopt
     servers was a node on the user's own hardware (Proxmox): no price, no location, a LAN address
     and gateway. An `ovhcloudvps` server has a price, a location and a public address. One
     registry helper (`ordersInLocation`) tells the two apart from the definition's declared
     locations, never from a provider id. The created-server path (iac-templates' created-server
     call, design, the interview, provision) takes the ordered case from it, and Proxmox's and
     netcup's paths stay as they are. The server record's address stays required for every
     provider that doesn't order in a location.
   - **Firewall:** as for Proxmox, the module records the host plan's UFW rules in a
     `terraform_data` firewall resource (the root's SSH and HTTP sources), which is the provider's
     `firewallResourceType`. It is not `firewallCheck: "server"`, which needs a first boot.
   - **Contract (pre-approved here, additive):** only a new `ProviderRemoval` kind,
     `confirm-by-email`. The `line` and `removalByLine` fields planned before aren't needed. No
     other contract change without asking on the feature's issue.
   - **Removal (revised 2026-12-13, #343's review):** the provider's destroy confirms the
     termination itself. It requests it (`POST /vps/{serviceName}/terminate`), reads the token from
     the account's emails (`/me/notification/email/history`, up to 30 minutes), and calls
     `confirmTermination` (`ovh/order.go`, `orderDelete`). So destroy says that OVHcloud's
     termination is requested and confirmed from the account's emails, which can take up to 30
     minutes. Only when destroy stops after the request (a timeout, a failure) does it say the
     termination awaits the email's confirmation; `opscrew status` then shows that until the VPS is
     gone (`plan.deployment.destroyedAt` and the VPS still there, no status-string guessing).
   - **Token:** the consumer key needs the routes in terraform-provider-ovh's guide "Consumer key
     access rules for resources that place orders": `GET /me`, `GET /me/payment/method`,
     `POST /order/cart`, `GET` and `POST /order/cart/*`, `GET /me/order/*`,
     `POST /me/order/*/pay`, `POST /me/order/*/payWithRegisteredPaymentMean`, the destroy routes
     `GET /me/notification/email/history` and `GET /me/notification/email/history/*`, and
     `/vps/*`. A key without any of them gets a plain message naming the missing routes, before
     any plan. When `OVH_CLIENT_ID` or `OVH_ACCESS_TOKEN` is also set (the `ovhcloud` provider's
     credentials, which Terraform's `ovh` provider prefers), the check refuses and says to unset
     them for this app's runs.
   - **Live check:** T8008 is the founder's live pass. It confirms the two-plan order and that
     destroy finishes by itself.
7. **Prices:** Contabo's and Hetzner's static tables are re-read (research, Contabo and Hetzner).
   Hetzner gets HEL1's own prices where they're lower. Whether the primary IPv4's EUR 0.50 is in the
   catalogue's price gets settled from Hetzner's API docs and written in research.md.

## Shared files

- `packages/contracts` (decision 6's one removal kind, `confirm-by-email`): pre-approved here, for
  T8005 only.
- `packages/plan-schema`: only `"confirm-by-email"` in the catalogue's `removal` enum (T8005, #327).
  Any other plan field: stop and ask on the feature's issue.

## Order

Wave 1 (T8001) is independent of the lines and goes first; it alone fixes most of the overpricing.
Wave 2's tasks (T8002–T8004) are independent of each other. T8005 (OVHcloud VPS) is the largest. T8006
(the guide) comes after them, and T8007 (the catalogue pin test across providers) after all of them.
