# Vultr

OpsCrew can provision and operate hardened Ubuntu 24.04 LTS instances on [Vultr](https://www.vultr.com/)
using the official `vultr/vultr` Terraform provider (`~> 2.33.2`) and Vultr API v2.

**What OpsCrew reaches:** api.vultr.com: instances, Cloud Firewall groups, SSH keys, snapshots
and live prices.

## Credentials (`VULTR_API_KEY`)

1. Open the Vultr Customer Portal → **Account → API** (`https://my.vultr.com/settings/#settingsapi`)
   and enable the API to generate your API key.
2. Under **Access Control**, add the IPv4/IPv6 CIDR of the machine running OpsCrew (or choose
   **Allow All IPv4 / Allow All IPv6** if you run OpsCrew from roaming laptops or CI runners).
   Requests from unlisted IPs return HTTP `403`.
3. Export the key locally — never commit it to Git:

```bash
export VULTR_API_KEY="..."
npx opscrew init
```

OpsCrew scrubs `VULTR_*` variables from agent subprocesses and registers `VULTR_API_KEY` with the
redactor so it never appears in logs, plans, or audit files.

## Regions, Plans, and Billing

- **Regions:** Vultr covers all five OpsCrew regions natively — `eu-central` (`fra`, `ams`, `cdg`,
  `lhr`), `eu-north` (`sto`, `ams`), `us-east` (`ewr`, `atl`, `mia`, `ord`), `us-west` (`sjc`,
  `lax`, `sea`), and `ap-southeast` (`sgp`, `syd`, `nrt`).
- **Plans (cheapest line):** OpsCrew offers Vultr Cloud Compute Regular Performance (`vc2-*`,
  shared CPU) and Optimized Cloud Compute (`voc-c-*`, dedicated CPU from the live API), priced in
  **USD** (excluding tax), metered per started hour up to the monthly cap (672 hours). `vc2-*` is
  Vultr's cheapest line OpsCrew creates, starting at `vc2-1c-2gb` (1 vCPU, 2 GB RAM, 55 GB SSD,
  $10/month before tax) for a small app with or without PostgreSQL. Sub-$5 plans (US-only) and
  1 GB `vc2-1c-1gb` ($5/month, below the 2 GB app memory floor) are not picked for full apps.
- **Stopped instances still bill:** Powering off (`halt`) a Vultr instance reserves its dedicated
  vCPU, RAM, disk, and IP and continues billing until the instance is destroyed via `opscrew destroy`.
- **Block storage:** 1 to 10,240 GB attached NVMe volumes (`high_perf`) for a storage server, $0.10
  per GB a month before tax (as of 2026-12-12, billed hourly up to the monthly cap); dynamic volume
  grow is supported via API (online filesystem resize behaviour to confirm live); uses the same
  `VULTR_API_KEY` with no extra token scope.

## Cloud Firewall & Cloudflare Proxy

- Vultr provides a **stateful, default-deny inbound** Cloud Firewall (`vultr_firewall_group`),
  attached to the instance at creation so the server is locked down from boot.
- Vultr caps each firewall group at **50 rules**. OpsCrew preserves the exact CIDRs approved in
  your plan (never substituting a dynamic provider source behind the scenes) and blocks over-quota
  rule sets **during Terraform planning** (before any billable instance or firewall group can be
  created), as well as inside the connector during reconciliation and drift checks.
  Because a full restricted Cloudflare origin CIDR list (15 IPv4 + 7 IPv6 across TCP 80, TCP 443
  and UDP 443 = 66 web rules) exceeds Vultr's 50-rule group cap, keep your origin restricted by
  combining only equivalent CIDRs into an exact allowlist that fits within 50 rules, or by
  choosing a provider whose native firewall holds the full edge CIDR list. For Cloudflare Tunnel,
  use OpsCrew's existing-server target.

## Backups, Snapshots, Resizing & Teardown

- **Automatic backups (`backups: true`):** Adds a flat **20%** surcharge to the instance price.
  When an instance is destroyed, Vultr retains the **2 most recent backups for 7 days**; convert one
  to a snapshot in the control panel if you need permanent retention.
- **Whole-server snapshots:** Billed at **$0.05/GB/month** based on compressed size and **outlive
  instance deletion** until deleted manually. `opscrew destroy` offers a snapshot before deleting
  instances with databases or backups enabled.
- **Resizing:** Vultr supports upgrading to larger plans (with a brief offline reboot); disk
  downgrades are refused.
- **No delete protection:** Vultr does not provide an instance delete-protection flag. Always use
  `opscrew destroy` so OpsCrew shows the plan, offers a snapshot, and requires typed confirmation.

## Running the Vendored Module Without OpsCrew

Every generated `opscrew/infra/` directory is plain OpenTofu/Terraform HCL (Constitution II). To run
it directly:

```bash
export VULTR_API_KEY="..."
cd opscrew/infra
tofu init
tofu plan
```
