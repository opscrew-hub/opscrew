# How OpsCrew sizes your server

`npx opscrew design` picks the smallest x86 server at your chosen cloud provider that meets both
the expected-users table below and the real memory floor of the containers on the server. Existing
deployments keep their current server type when it still fits: only new designs pick the smaller
sizes. The option you choose is recorded in the plan, and a later design without a terminal keeps
it: see [Designing an environment again](environments.md#designing-an-environment-again).

## The sizing table

| Expected monthly users | App alone (vCPU / RAM / disk) | App with PostgreSQL (vCPU / RAM / disk) |
|---|---|---|
| Under 1,000 (`<1k`) | 1 vCPU / 2 GB / 20 GB | 1 vCPU / 2 GB / 30 GB |
| 1,000 to 10,000 (`1k-10k`) | 2 vCPU / 4 GB / 40 GB | 4 vCPU / 8 GB / 60 GB |
| 10,000 to 100,000 (`10k-100k`) | 4 vCPU / 8 GB / 40 GB | 6 vCPU / 16 GB / 60 GB |
| Over 100,000 (`>100k`) | 8 vCPU / 16 GB / 40 GB | 10 vCPU / 24 GB / 60 GB |

- **Memory floor:** OpsCrew adds up the memory limits of every container on the server (web,
  workers, cron, databases, cache/broker, companions, monitoring, and the server agent when on),
  plus the reverse proxy's edge memory, plus a **384 MB** system reserve, and checks each service's
  own minimum (for example 2 vCPUs for Dragonfly). A server smaller than that floor is never picked,
  so sub-2 GB plans (512 MB or 1 GB) are not offered for a full app with OpsCrew's edge.
- **Data disk:** Any service that keeps data on disk (databases, search engines, brokers, Garage)
  adds **10 GB** below 1,000 users and **20 GB** from 1,000 users, once for all of them combined.
- **Static sites** need no server and go to [Cloudflare's hosting](cloudflare-hosting.md) or
  [GitHub Pages](github-pages.md).

## Cheapest small-app server per provider (Central Europe)

For a small web app under 1,000 monthly users with PostgreSQL (1 vCPU, 2 GB RAM, 30 GB disk),
design picks the cheapest eligible server in the region (prices before VAT/tax from each provider's
dated list; live API prices win where available):

| Provider | Cheapest line OpsCrew creates | Pick (with PostgreSQL) | Monthly price |
|---|---|---|---|
| [OVHcloud VPS](ovhcloudvps.md) | 2027 VPS (`vps-2027-model1`–`model4`) | `vps-2027-model1` (2 vCPU, 4 GB, 40 GB) | €4.49 |
| [Hetzner Cloud](hetzner.md) | Cost-optimized (`cx23`–`cx53`) | `cx23` (2 vCPU, 4 GB, 40 GB) | €5.49 (+ €0.50 IPv4) |
| [Contabo](contabo.md) | Cloud VPS (`V153` / Cloud VPS 4) | `V153` (4 vCPU, 8 GB, 100 GB) | €5.50 (+ €2.00 setup) |
| [netcup](netcup.md) | VPS x86 G12.5 (`vps-*-g12.5`, portal-ordered) | `vps-500-g12.5` (2 vCPU, 4 GB, 64 GB) | €7.29 in `NUE` (+ €4.20 setup) |
| [UpCloud](upcloud.md) | Starter (`STARTER-*`) | `STARTER-2xCPU-2GB` (2 vCPU, 2 GB, 30 GB) | €8.00 (€6.00 without DB) |
| [Kamatera](kamatera.md) | Type A (`A-*`) | `A-1-2` (1 vCPU, 2 GB, 40 GB) | $9.00 |
| [Vultr](vultr.md) | Cloud Compute (`vc2-*`) | `vc2-1c-2gb` (1 vCPU, 2 GB, 55 GB) | $10.00 |
| [IONOS Cloud](ionos.md) | Basic Cubes (`cube-xs`–`cube-m`) | `cube-xs` (1 vCPU, 2 GB, 60 GB) | €10.18 (incl. reserved IPv4) |
| [DigitalOcean](digitalocean.md) | Basic Droplets (`s-*`) | `s-1vcpu-2gb` (1 vCPU, 2 GB, 50 GB) | $12.00 |
| [Akamai Cloud (Linode)](linode.md) | Shared CPU (`g6-standard-*`) | `g6-standard-1` (1 vCPU, 2 GB, 50 GB) | $12.00 |
| [OVHcloud Public Cloud](ovhcloud.md) | Discovery (`d2-*`) | `d2-4` (2 vCPU, 4 GB, 50 GB) | €15.04 (€7.59 `d2-2` without DB) |
| [Scaleway](scaleway.md) | Development (`DEV1-*`) | `DEV1-M` (3 vCPU, 4 GB, 40 GB) | €16.17 (+ €3.65 IPv4; €7.27 `DEV1-S` without DB) |

Once your app is running, [`opscrew advise`](advise.md) watches real memory, CPU and disk use and
proposes a larger or smaller size — or a cheaper provider — when the figures warrant it.
