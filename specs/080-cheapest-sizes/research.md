# 080 Cheapest sizes: research

Read 2026-12-12. Official sources only. No account was created and no authenticated call was made.
Public, unauthenticated API reads were used where a provider offers them (OVHcloud order catalog and
VPS schema, Scaleway instance availability and product catalog, Linode types, Vultr plans).
Prices are net of VAT unless a row says otherwise.

Design's floor today (`packages/agents/src/design/sizing.ts`): 40 GB of disk, and an app size of
1 vCPU / 2 GB at the smallest (a static SPA may go down to 1 GB). Many "cheapest lines" below are
under that floor. Each table says so.

## Short answer

- Already in the catalogue as the cheapest viable line: DigitalOcean, Hetzner (x86), Vultr, Linode,
  Contabo, Scaleway (DEV1-S).
- Missing and creatable: OVHcloud VPS (`ovh_vps`), UpCloud Starter, IONOS Cubes, Scaleway PLAY2
  (but not cheaper than DEV1 once a 40 GB disk is added), Kamatera type A 1 GB.
- Missing and not creatable: IONOS hosting VPS (S+/M+/L+/XL+).

## Hetzner

Catalogue today (`packages/providers/hetzner/src/static-prices.ts`): cx23 (2/4/40, EUR 5.49 net, EU
only) is the cheapest offered. cpx02 (1/1/20), cax11 to cax41 (Arm) are in the table but design
excludes Arm. Static prices dated 2026-10-14; live API wins.

| Line / id | vCPU | RAM GB | Disk GB | Price/month (EUR) | Locations | Note |
|---|---|---|---|---|---|---|
| CX23 (cost-optimized, x86) | 2 | 4 | 40 NVMe | 5.99 on hetzner.com (catalogue 5.49 + 0.50 IPv4) | NBG1, HEL1 (page) | |
| CX33 / CX43 / CX53 | 4/8/16 | 8/16/32 | 80/160/320 | 8.99 / 16.49 / 29.99 | NBG1, HEL1 | |
| CAX11 (Ampere Arm) | 2 | 4 | 40 | 6.49 | NBG1, HEL1 | Arm only: images and apps must be arm64 |
| CAX21/31/41 | 4/8/16 | 8/16/32 | 80/160/320 | 10.99 / 21.49 / 41.49 | NBG1, HEL1 | Arm |
| CPX02 (regular, x86 AMD) | 1 | 1 | 20 | 5.49 HEL1; 6.49 FSN1/NBG1; 7.99 SIN | EU, SIN | under the 2 GB and 40 GB floor |
| CPX12 | 1 | 2 | 40 | 9.99 HEL1; 11.99 FSN1/NBG1; 15.99 SIN | EU, SIN | |
| CPX22 | 2 | 4 | 80 | 16.99 HEL1; 19.99 NBG1; 26.99 SIN | EU, SIN | |

- **Creatable by API:** yes (Cloud API `POST /servers`). **Terraform:** yes, `hcloud_server`
  (`hetznercloud/hcloud` 1.71.0). **Deletable:** yes. **Billing:** hourly, capped at the monthly
  price; no minimum term, no setup fee (https://docs.hetzner.com/cloud/billing/faq/ per the
  catalogue's header comment).
- **Reading of the numbers (my inference):** the hetzner.com page prices are EUR 0.50 above the
  catalogue's, which matches the primary IPv4 at EUR 0.50 a month that the catalogue lists apart.
  Prices on the page are lower in HEL1 (a 15 percent cut for CPX and CCX from 2026-11-10, per
  hetzner.com press page). The catalogue's `eu` group does not tell HEL1 from FSN1/NBG1 for CPX. Check
  this against the live API.
- **Stock:** every type on the cost-optimized and regular-performance pages showed "currently
  unavailable" when read. The cost-optimized page lists only NBG1 and HEL1.
- **Verdict:** cheapest viable x86 line (cx23) already in. The Arm line (cax11 at 5.99 net) is in the
  table but excluded by design.
- Sources: https://www.hetzner.com/cloud/cost-optimized/, https://www.hetzner.com/cloud/regular-performance/,
  https://www.hetzner.com/pressroom/new-cx-plans/,
  https://www.hetzner.com/pressroom/standardization-and-price-adjustment-of-our-server-products/,
  https://registry.terraform.io/providers/hetznercloud/hcloud.

## DigitalOcean

Catalogue: cheapest offered is `s-1vcpu-1gb` ($6). Its comment says the $4 size is left out as too small.

| Slug | vCPU | RAM | Disk | Price | Transfer |
|---|---|---|---|---|---|
| `s-1vcpu-512mb-10gb` | 1 | 512 MiB | 10 GiB | $4.00/mo, $0.00595/h | 500 GiB |
| `s-1vcpu-1gb` | 1 | 1 GiB | 25 GiB | $6.00/mo, $0.00893/h | 1,000 GiB |
| `s-1vcpu-2gb` | 1 | 2 GiB | 50 GiB | $12/mo, $0.01786/h | 2,000 GiB |

- **Locations:** the docs list the $4 droplet in NYC1, FRA1, SFO3, SGP1, AMS3 (docs.digitalocean.com
  search result; one sample output also lists syd1). The regional-availability page shows no plan
  restriction in fra1 or ams3 and does not name the $4 size, so check the live `/v2/sizes` `regions`
  and `available` fields (needs a token).
- **Caveat:** the 10 GiB disk is smaller than some images (CentOS Stream, Fedora 39 fail on it); Ubuntu 24.04 is
  the OpsCrew default and was not reported as failing.
- **Creatable:** yes. **Terraform:** yes, `digitalocean_droplet` (`size` = slug; provider 2.111.0).
  **Deletable:** yes. **Billing:** hourly, capped at monthly; no minimum, no setup fee.
- **Verdict:** `s-1vcpu-512mb-10gb` is creatable but under the design floor (512 MiB, 10 GiB). Already
  correctly left out; add only if the floor is lowered.
- Sources: https://www.digitalocean.com/pricing/droplets, https://docs.digitalocean.com/platform/regional-availability/,
  https://docs.digitalocean.com/reference/terraform/reference/data-sources/sizes/.

## OVHcloud (VPS line)

Catalogue: the Public Cloud flavors `d2-4`, `d2-8`, `b3-8`, `b3-16` (`packages/providers/ovhcloud`). The
cheapest, `d2-4`, is 2/4/50 at EUR 0.0206 an hour (about 15 a month). `d2-2` is left out (25 GB). No VPS.

Read from the public order catalog (`GET https://eu.api.ovh.com/1.0/order/catalog/public/vps?ovhSubsidiary=IE`,
EUR, price excludes the 23 percent Irish VAT, which the catalog lists as a separate `tax`):

| Plan code | Name | vCPU | RAM GB | Disk GB | EUR/month, no commitment | 6 / 12 month commitment, per month |
|---|---|---|---|---|---|---|
| `vps-2027-model1` | VPS-1 (2027) | 2 | 4 | 40 NVMe | 4.49 | 4.26 / 3.81 |
| `vps-2027-model2` | VPS-2 | 4 | 8 | 75 | 8.49 | 8.06 / 7.21 |
| `vps-2027-model3` | VPS-3 | 6 | 12 | 100 | 12.24 | 11.62 / 10.40 |
| `vps-2027-model4` | VPS-4 | 8 | 24 | 200 | 23.49 | 22.31 / 19.96 |
| `vps-le-2-2-40` | VLE-2 (Limited Edition) | 2 | 2 | 40 | 5.00 | 4.60 (12) / 4.25 (24) |
| `vps-le-4-4-80` | VLE-4 | 4 | 4 | 80 | 10.00 | |

- The `.LZ` variants (`vps-2027-model1.LZ`, EUR 5.49) are Local Zone plans in other cities (Prague, Sofia,
  Stockholm, Madrid, Amsterdam, Brussels, Vienna, Zurich and more); not needed.
- Specs match ovhcloud.com/en/vps (VPS-1 2 vCore / 4 GB / 40 GB, VPS-2 4 / 8 / 75, VPS-3 6 / 12 / 100,
  VPS-4 8 / 24 / 200; unlimited traffic; the US page shows USD 4.54 for VPS-1).
- **Datacenters** (`vps_datacenter` for `vps-2027-model1`): `DE` (Frankfurt), `GRA` (Gravelines),
  `SBG` (Strasbourg), `EU-WEST-RBX` (Roubaix), `EU-SOUTH-MIL` (Milan), `UK`, `WAW` (Warsaw), `BHS`
  (Beauharnois, Canada), `SGP`, `SYD`, `YNM` (Mumbai). Stock per datacenter: `GET /vps/order/rule/datacenter`.
- **Installation fee:** 0 in the catalog.
- **Creatable by API: yes.** Order flow: `POST /order/cart`, `POST /order/cart/{cartId}/assign`, `POST
  /order/cart/{cartId}/vps` (plan code, duration `P1M`, pricing mode `default`), configuration items
  `vps_datacenter` and `vps_os` (for example "Ubuntu 24.04"), then `POST /order/cart/{cartId}/checkout`. The
  account needs a default payment method. The order is paid by the account's payment method at checkout.
- **Terraform: yes, `ovh_vps`** in `ovh/ovh` (resource since v0.x; provider is now 2.27.0; OpsCrew pins
  `~> 2.25.0`). Arguments: `plan` (`plan_code`, `duration`, `pricing_mode`, `configuration`),
  `ovh_subsidiary`, `public_ssh_key` plus `image_id` (needed together to inject an SSH key),
  `do_not_send_password`. It uses the order workflow (not the Public Cloud project OpsCrew uses today), so the
  consumer key needs the order routes listed in the provider's "Consumer key access rules for resources that
  place orders" guide.
- **Deletable by API: yes, with a catch.** `POST /vps/{serviceName}/terminate` "sends a confirmation token by
  email to the admin contact"; then `POST /vps/{serviceName}/confirmTermination`. The provider doc says the
  resource is "deleted through the termination workflow". Whether `tofu destroy` finishes without a person
  reading the email is not stated (see open questions). Termination may also only take effect at the end of the
  paid period (unverified).
  **Answered (2026-12-13, #343's review, from the provider's source):** yes. `orderDelete` in
  `ovh/order.go` lists `GET /me/notification/email/history`, calls terminate, polls the history (up to 30
  minutes) for the email, reads its token and calls `confirmTermination` itself. The consumer key needs both
  email-history routes. Images: only `/vps/{serviceName}/images/available` lists them, for a VPS that
  exists; the order picks the OS by name (`vps_os`), and `ovh_vps` rebuilds with `image_id` and
  `public_ssh_key` after the order (`ovh/resource_vps.go`).
  Sources: https://github.com/ovh/terraform-provider-ovh/blob/master/ovh/order.go,
  https://github.com/ovh/terraform-provider-ovh/blob/master/ovh/resource_vps.go,
  https://eu.api.ovh.com/1.0/vps.json.
- **Billing:** monthly. With `pricing_mode = default` and `P1M` there is no commitment (month by month);
  `upfront6` and `upfront12` plans commit for 6 or 12 months. No hourly billing. No setup fee in the catalog.
- **Verdict:** missing and creatable. It is the cheapest OVHcloud line by far (EUR 4.49 for 2/4/40 against about 15
  for `d2-4`). It is a new resource family (`ovh_vps`, order workflow, monthly billing, email-confirmed
  termination), so it is a new connector path, not one more flavor in the Public Cloud list.
- Sources: https://eu.api.ovh.com/1.0/order/catalog/public/vps, https://eu.api.ovh.com/1.0/vps.json,
  https://eu.api.ovh.com/1.0/order.json,
  https://github.com/ovh/terraform-provider-ovh/blob/master/docs/resources/vps.md,
  https://github.com/ovh/terraform-provider-ovh/blob/master/docs/guides/order_consumer_key_access_rules.md,
  https://github.com/ovh/terraform-provider-ovh/blob/master/CHANGELOG.md, https://www.ovhcloud.com/en/vps/.

## UpCloud

Catalogue (`packages/providers/upcloud`): Premium only. Cheapest is `PREMIUM-2xCPU-2GB` (2/2/50, EUR 16).
(035's research already lists Starter and Premium prices; names below confirmed.)

| Plan id | vCPU | RAM GB | Disk GB (Standard) | EUR/month (035 research, pricing page) |
|---|---|---|---|---|
| `STARTER-1xCPU-1GB` | 1 | 1 | 10 | 3 (max 5 per account) |
| `STARTER-1xCPU-2GB` | 1 | 2 | 20 | 6 |
| `STARTER-2xCPU-2GB` | 2 | 2 | 30 | 8 |
| `STARTER-1xCPU-4GB` | 1 | 4 | 30 | 10 |
| `STARTER-2xCPU-4GB` | 2 | 4 | 30 | 12 |
| `STARTER-2xCPU-8GB` | 2 | 8 | 40 | 18 |
| `STARTER-4xCPU-8GB` | 4 | 8 | 40 | 20 |
| `STARTER-2xCPU-16GB` | 2 | 16 | 50 | 24 |
| `STARTER-4xCPU-16GB` | 4 | 16 | 50 | 28 |

- Starter (since 2026-04-15) replaces the Developer plans, which are discontinued but still deployable by API.
  Older Premium: `PREMIUM-1xCPU-1GB` EUR 5.
- **Creatable by API: yes** (`plan` field of the server create call, as for Premium). **Terraform: yes,
  `upcloud_server`**, `plan = "STARTER-1xCPU-1GB"` (UpCloudLtd/upcloud 5.50.1). **Deletable:** yes.
  **Billing:** by the starting hour, capped at 28 days a month (035 research); no setup fee.
- **Locations:** the configurations page does not list zones per plan; 035 says the price is global. Not
  verified per zone (needs the live `GET /1.3/plan` and `/zone`, which answered 401 without a token).
- **Verdict:** missing and creatable. Under the 40 GB floor except `STARTER-2xCPU-8GB` (EUR 18) and
  `STARTER-4xCPU-8GB` (EUR 20); whether extra Standard storage can be added to a Starter server to reach 40 GB
  is not documented in what I read.
- Sources: https://upcloud.com/docs/products/cloud-servers/configurations/,
  https://upcloud.com/docs/changelog/2026-04-15-starter-premium-servers/,
  https://registry.terraform.io/providers/UpCloudLtd/upcloud, `specs/035-providers-first-wave/research.md` line 1555 on.

## Kamatera

Catalogue: type A and B ids `A-1-2` (1/2/40, USD 9) is the cheapest offered.

| Line | vCPU | RAM | Disk | Price | Note |
|---|---|---|---|---|---|
| Type A "Basic" | 1 (2667 MHz) | 1 GB | 20 GB NVMe | USD 4/month | extra storage USD 0.05/GB/month |
| Type B "Standard" | 2 | 2 GB | 20 GB | USD 25/month | |
| Type B "Pro" | 2 | 4 GB | 20 GB | USD 39/month | |

- **Locations:** the pricing page lists 21 for all three (Frankfurt, Amsterdam, London, Madrid, Milan,
  Stockholm, Bucharest, and others). It does not say outright that type A is in all of them.
- **Creatable by API: yes** (`POST /service/server`). **Terraform: yes, a community provider**
  `Kamatera/kamatera`, resource `kamatera_server` (0.9.4; OpsCrew's module already uses it).
  **Deletable:** yes (`terminate`). **Billing:** hourly "billed by the minute", or monthly; same price per
  hour; hourly is post-paid (035 research). No setup fee.
- **Verdict:** type A at 1 GB / 20 GB is creatable but below the floor. With a 40 GB disk it is about USD 5 (my
  arithmetic: USD 4 plus 20 GB at 0.05). `A-1-2` at USD 9 is the cheapest line that meets 2 GB.
- Sources: https://www.kamatera.com/pricing/, https://registry.terraform.io/providers/Kamatera/kamatera,
  035 research §1 and §3.

## Scaleway

Catalogue: `DEV1-S` (2/2/20, EUR 0.008976/h, about 6.55/month, local SSD extra) is the cheapest. Also DEV1-M/L/XL, GP1-*.
Zones OpsCrew supports: fr-par-1, fr-par-2, nl-ams-1, nl-ams-2, pl-waw-1, pl-waw-2.

| Type | vCPU | RAM | Disk | EUR/hour | EUR/month (x730) | Zones with stock, read 2026-12-12 |
|---|---|---|---|---|---|---|
| `STARDUST1-S` | 1 | 1 GB | local up to 10 GB | 0.0006 (from 2026-06-01; 0.000669 on 2027-01-01) | 0.44 | fr-par-1 (shortage), nl-ams-1 (shortage), pl-waw-2 (scarce) |
| `PLAY2-PICO` | 1 | 2 GB | none local (block only) | 0.01428 | 10.42 | nl-ams-2, nl-ams-3, pl-waw-1, pl-waw-2, pl-waw-3 (available) |
| `PLAY2-NANO` | 2 | 4 GB | block only | 0.02754 | 20.10 | same |
| `PLAY2-MICRO` | 4 | 8 GB | block only | 0.05508 | 40.20 | same |
| `DEV1-S` | 2 | 2 GB | local up to 20 GB | 0.008976 | 6.55 | all six OpsCrew zones |
| `DEV1-M` | 3 | 4 GB | local up to 40 GB | 0.020196 | 14.74 | all six |

- The zone data is from `GET /instance/v1/zones/<zone>/products/servers/availability` and `.../servers`
  (public, no token). **PLAY2 is not in fr-par-1, fr-par-2 or nl-ams-1** (not in the product list there),
  although the price catalog lists it for those zones. Stardust is in only three zones and short of stock in
  two. Do not rely on the price catalog for zone support.
- PLAY2 and BASIC2/BASIC3 have no local volume (`volumes_constraint` max 0): the disk is an SBS block volume
  (`root_volume.volume_type = "sbs_volume"`). Block SSD 5K IOPS costs EUR 0.00013 per GB an hour (about 0.095
  per GB a month), so 40 GB adds about EUR 3.80 a month. PLAY2-PICO with 40 GB is about EUR 14.2; PLAY2-NANO
  about 23.9. DEV1-M (3/4/40, local) is EUR 14.74 plus local disk: **PLAY2 is not cheaper than DEV1**.
- Prices include egress and IPv6; public IPv4 is billed apart. Quotas by default: 10 PICO, 5 NANO, 3 MICRO,
  1 STARDUST1 (more after identity validation).
- Newer lines in the same API: `BASIC2-A2C-4G` (Arm, 2/4, EUR 0.023/h in fr-par-1/2, nl-ams-1) and `BASIC3-X2C-4G`
  (x86, EUR 0.039449/h), block volume only.
- **Creatable by API: yes** (`commercial_type`). **Terraform: yes, `scaleway_instance_server`** (`type`,
  `root_volume.volume_type`; the doc example uses `PLAY2-MICRO` with `sbs_volume`; `scaleway/scaleway` 2.94.1).
  **Deletable:** yes. **Billing:** hourly, per hour of uptime including standby; no setup fee.
- **Verdict:** `STARDUST1-S` is creatable but 1 GB, 10 GB, thin stock; fails the floor. `PLAY2-*` is creatable in the
  NL and PL zones OpsCrew supports but is the same or dearer than DEV1; its zones differ (not in fr-par), so
  adding it needs a per-zone list. Scaleway's own "products availability" page returned 403 to my fetch.
- Sources: https://www.scaleway.com/en/pricing/virtual-instances/ (403 to the fetch tool; figures from the
  search summary of that page and from the public catalog API),
  https://api.scaleway.com/product-catalog/v2alpha1/public-catalog/products?product_types=instance,
  https://api.scaleway.com/instance/v1/zones/{zone}/products/servers/availability,
  https://github.com/scaleway/terraform-provider-scaleway/blob/main/docs/resources/instance_server.md,
  https://www.scaleway.com/en/blog/navigating-the-hardware-supercycle-and-impact-on-scaleway-pricing/.

## IONOS

Catalogue: only IONOS Cloud vCPU servers, `vcpu-1-2` (1/2/40) the cheapest. Rate card: vCPU EUR 0.012/h, RAM
EUR 0.002 per GB-h, Essential disk EUR 0.04 per GB per 30 days, reserved IPv4 EUR 5 per 30 days. That is about
EUR 13 a month for `vcpu-1-2` without IPv4. Cubes were left out on purpose (035 spec: no resize, no disk snapshot).

Two different products:

| Product | Plan | vCPU | RAM | Disk | Price | Creatable by API | Terraform |
|---|---|---|---|---|---|---|---|
| IONOS Cloud Cubes (035 research, cloud.ionos.com/prices, read 2026-11-28) | Basic Cube XS | 1 | 2 GB | 60 GB NVMe, part of the cube | EUR 0.007/h, 5.11/month (the same table shows 0.008/h, 5.84 for a second column) | yes (`POST /datacenters/{id}/servers`, type `CUBE`, template) | yes, `ionoscloud_server` with `type = "CUBE"` and `template_uuid` |
| | Basic Cube S | 2 | 4 GB | 120 GB | 9.49/month | yes | yes |
| | Basic Cube M | 4 | 8 GB | 240 GB | 17.52/month | yes | yes |
| IONOS Cloud vCPU server | n/a | per core | per GB | Essential disk | see above | yes | `ionoscloud_vcpu_server` and `ionoscloud_server` (type `VCPU`) |
| IONOS hosting VPS "S+" (not IONOS Cloud) | VPS S+ | 1 | 2 GB | 60 GB NVMe | ionos.de: EUR 5/month incl. VAT, EUR 10 one-time setup; ionos.com (US): USD 6; "monthly cancellable" | **no public ordering API found** | **no resource** in `ionos-cloud/ionoscloud` |
| | VPS M+ / L+ / XL+ | 2/4/8 | 4/8/16 | 120/240/480 | EUR 12 / 22 / 41 incl. VAT (US: 14 / 25 / 47 USD) | no | no |

- **IONOS VPS (hosting line):** IONOS's developer portal (developer.hosting.ionos.com) has tools to list and
  start or stop existing VPS servers, firewall and reverse DNS; my searches found nothing that orders or
  cancels one. The Terraform provider's resource list has no VPS resource. I could not read the portal's
  pages through the fetch tool (empty), so "no ordering API" rests on searches. Treat as: **not creatable by
  OpsCrew**.
- **Cubes:** cheaper than the vCPU line the catalogue offers (EUR 5.11 against about 13, disk included;
  whether a Cube needs its own reserved IPv4 is unverified). The 035 spec left them out because they
  cannot be resized and their disk cannot be snapshotted as block storage. Cubes are billed to the minute;
  suspended Cubes may still bill (035 research §3), so only deleting stops the cost. Locations: vCPU and Cubes in
  eu-central (de/fra) per 035; not in us-west.
- **Verdict:** Cubes are missing and creatable (a deliberate omission to revisit). The hosting VPS is missing and NOT
  creatable.
- Sources: https://www.ionos.de/server/vps, https://www.ionos.com/servers/vps,
  https://docs.ionos.com/terraform-provider/docs/resources/server,
  https://registry.terraform.io/providers/ionos-cloud/ionoscloud/latest/docs/resources/vcpu_server,
  https://docs.ionos.com/cloud/api-reference/cloud-api-v6/servers/create-a-server,
  https://developer.hosting.ionos.com/, https://cloud.ionos.com/prices, `specs/035-providers-first-wave/research.md` §3.

## Vultr

Catalogue: cheapest offered `vc2-1c-1gb` (1/1/25, $5, $0.007/h). Also vc2-1c-2gb, -2c-4gb, -4c-8gb, -6c-16gb.
From the public `GET https://api.vultr.com/v2/plans`:

| Plan id | vCPU | RAM | Disk | Price/month, /hour | Locations (EU in the list) |
|---|---|---|---|---|---|
| `vc2-1c-0.5gb-free` | 1 | 0.5 GB | 10 | $0 | sea, fra, mia (looks like a free-tier plan; terms not checked) |
| `vc2-1c-0.5gb-v6` | 1 | 0.5 GB | 10 | $2.50, $0.003 | ewr, atl; IPv6 only |
| `vc2-1c-0.5gb` | 1 | 0.5 GB | 10 | $3.50, $0.005 | ewr only |
| `vc2-1c-1gb` | 1 | 1 GB | 25 | $5, $0.007 | 30 locations incl. fra, ams, lhr, waw, mad, sto |
| `vc2-1c-2gb` | 1 | 2 GB | 55 | $10, $0.014 | 31 |

- **Creatable by API: yes** (`POST /v2/instances`, `plan`). **Terraform: yes, `vultr_instance`** (`vultr/vultr`
  2.34.0). **Deletable:** yes. **Billing:** hourly, capped at monthly; no setup fee.
- **Verdict:** the sub-$5 plans are not available in any EU location (except the free one in fra), and are under
  the floor. Cheapest viable already in.
- Source: https://api.vultr.com/v2/plans (public), https://registry.terraform.io/providers/vultr/vultr.

## Linode (Akamai)

Catalogue: `g6-nanode-1` (1/1/25, $5, $0.0075/h) is the cheapest, then standard, dedicated.
From the public `GET https://api.linode.com/v4/linode/types`: cheapest is `g6-nanode-1`, $5 a month; next `g6-standard-1`
(1/2/50, $12), `g6-standard-2` (2/4/80, $24). Some regions cost more (for example `id-cgk` $6, `br-gru` $7 for the Nanode).

- **Creatable by API: yes** (`POST /v4/linode/instances`). **Terraform: yes, `linode_instance`** (`linode/linode`
  4.10.0). **Deletable:** yes. **Billing:** hourly capped at monthly; no setup fee.
- **Verdict:** already in.
- Sources: https://api.linode.com/v4/linode/types, https://registry.terraform.io/providers/linode/linode.

## Contabo

Catalogue: `V153` "Cloud VPS 4" (4/8/100 SSD, EUR 5.50 + EUR 2 setup on a monthly term) is the cheapest, then 6/8/12.

contabo.com/en/vps (read 2026-12-12) lists Cloud VPS 4 at EUR 5.76 (4 vCPU / 8 GB / 100 GB SSD) as the cheapest,
then Cloud VPS 6 EUR 7.06, 8 EUR 12.70, 12 EUR 21.60, 16 EUR 32.00, 18 EUR 39.00. The page names no setup fee amount
and no regions; it says the monthly price applies for the first 24 months. It differs from the catalogue
(5.50, 7.50, 14, 25 read 2026-11-11), so the table needs a re-check before the next release.

**The lead's check (2026-12-12):** the page shows these figures "for the first 24 months", with an "Including VAT / Excluding VAT" switch and no monthly-term price. OpsCrew prices Contabo at the monthly term, excluding VAT (026 plan decision 5), so they are not comparable with the catalogue's and the catalogue stays as it is. The monthly-term prices and Cloud VPS 4's setup fee are re-read at checkout before the release (T8004).

**Re-read for 0.2.18 (the lead, 2026-12-23):** each plan's order page (`contabo.com/en/vps/cloud-vps-core-4/`, `-6`, `-8`, `-12`) shows the monthly term: EUR 6.40, 8.30, 15.50 and 27.00. Cloud VPS 4's setup fee is still EUR 2.00, and the others have none. The page's region choice adds a **location fee** every month, which the overview page doesn't mention and the table never had (EUR, for Cloud VPS 4 / 6 / 8 / 12): US East 1.55 / 2.40 / 4.75 / 8.55, US West 1.30 / 2.00 / 4.00 / 7.15, Singapore 2.50 / 3.95 / 7.85 / 14.05. The amounts exclude VAT: the page stores the same number for EUR and GBP, and the setup fee equals the one read before VAT at a checkout on 2026-11-12.

- **Creatable by API: yes** (`POST /v1/compute/instances`, `productId`). **Terraform: yes, `contabo_instance`**
  (`contabo/contabo` 0.1.44), but its destroy cannot cancel a server (026 research line 437), so OpsCrew's
  existing path cancels by API. **Billing:** monthly term, cancelling ends at the end of the term; setup fee on
  a monthly term (EUR 2 on Cloud VPS 4 per the catalogue).
- **Verdict:** already in.
- Source: https://contabo.com/en/vps/, `specs/026-contabo-provider-plugins/research.md`.

## Summary

### 1. Lines to add, with plan ids

| Provider | Add | Why / limit |
|---|---|---|
| OVHcloud | `vps-2027-model1` (2/4/40, EUR 4.49), `vps-2027-model2` (4/8/75, 8.49), `vps-2027-model3` (6/12/100, 12.24), `vps-2027-model4` (8/24/200, 23.49); optional `vps-le-2-2-40` (2/2/40, EUR 5.00) | `ovh_vps`, order workflow, `P1M` / `default`, datacenters `DE`, `GRA`, `SBG`, `EU-WEST-RBX`, `WAW`, `UK`, `EU-SOUTH-MIL`. Monthly billing, a new resource family. |
| UpCloud | `STARTER-2xCPU-8GB` (2/8/40, EUR 18), `STARTER-4xCPU-8GB` (4/8/40, EUR 20); the 30 GB ones (`STARTER-2xCPU-2GB` EUR 8, `STARTER-2xCPU-4GB` EUR 12) only if the floor allows or extra storage is allowed | Same API, `upcloud_server`. |
| IONOS | Basic Cube XS / S / M (EUR 5.11 / 9.49 / 17.52) only if the team reverses the 035 decision | `ionoscloud_server` `type = "CUBE"`. |
| Kamatera | `A-1-1` (1/1/20 base, USD 4; USD about 5 with 40 GB) | Only if 1 GB servers are allowed (static SPA). |
| Scaleway | `PLAY2-PICO` / `NANO` / `MICRO` | Not cheaper than DEV1 with a 40 GB block volume and not in fr-par; low value. `STARDUST1-S` fails the floor. |
| Hetzner, DigitalOcean, Vultr, Linode, Contabo | nothing | Cheapest viable already in. `s-1vcpu-512mb-10gb`, `cpx02`, `vc2-1c-0.5gb*` and Arm `cax11` are creatable but fail the floor or design excludes Arm. |

### 2. Cannot be created by OpsCrew (hand-order only)

- **IONOS hosting VPS (S+/M+/L+/XL+, EUR 5 to 41 incl. VAT):** no public ordering API and no Terraform
  resource found; the hosting API manages existing VPS only. A EUR 10 setup fee applies on ionos.de.
- Nothing else in this list is hand-order only. The sub-$5 Vultr plans are API-creatable but US-only.

### 3. Open questions

1. **OVHcloud termination:** does `tofu destroy` of `ovh_vps` finish without the emailed confirmation token? Does
   termination stop billing at once or at the end of the paid month? Test with a live run (needs an account, a
   payment method and the founder's go-ahead; costs money).
2. **OVHcloud account model:** `ovh_vps` needs an order-capable consumer key and a default payment method, unlike
   Public Cloud project servers. Is it OK for OpsCrew to place orders (a plan approval bound to the order hash)?
3. **Design floor:** keep 40 GB and 2 GB, or let a 1 GB / 20 GB line be chosen for a static SPA? It decides on
   DigitalOcean $4, Kamatera A-1-1, Hetzner cpx02, Vultr, UpCloud Starter 1 GB.
4. **UpCloud Starter:** can a Starter server get more than its included Standard storage (to reach 40 GB), and
   what does each zone offer? (Needs the live API.)
5. **Hetzner prices:** the catalogue's EU group does not separate HEL1 (cheaper CPX) from FSN1/NBG1; stock was
   "unavailable" on the pages read. Confirm with the live API.
6. **Contabo prices:** contabo.com now shows EUR 5.76 / 7.06 / 12.70 / 21.60 against the
   catalogue's 5.50 / 7.50 / 14 / 25; re-read the page and the setup fee.
7. **Scaleway zones:** PLAY2 is absent in fr-par and nl-ams-1; adding it needs a per-zone check. Scaleway's own availability page was
   not readable (403).
8. **IONOS Cubes:** revisit the 035 decision to leave Cubes out (EUR 5.11 against about 13 for the cheapest vCPU server)?
9. **Vultr `vc2-1c-0.5gb-free`:** what are its terms (account gate, time limit)? Not checked.
