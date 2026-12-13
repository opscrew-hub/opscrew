# Feature Specification: The cheapest server that runs the app

**Feature Branch**: `080-cheapest-sizes` (feature directory `specs/080-cheapest-sizes`)
**Created**: 2026-12-12
**Status**: Research done; specification, plan and tasks written by the lead
**Input**: the founder's request (2026-12-12): design and the provider catalogue should pick each
provider's cheapest server that really runs a small app, and offer the providers' cheapest product
lines, not only their larger ones. Research: [research.md](research.md). For 0.2.15.

## Why

For a small web app with PostgreSQL (under 1,000 users a month), design asks for 2 vCPU, 4 GB of
memory and 60 GB of disk. That rules out most providers' 2 GB plans and, at OVHcloud, every shared
size (they have at most 50 GB of disk), so design picks sizes that cost three to ten times what the
app needs: b3-16 at OVHcloud (EUR 74.68 a month), A-4-8 at Kamatera, PREMIUM-2xCPU-8GB at UpCloud.
The app's containers, OpsCrew's edge and the system's reserve need about 1.6 GB of memory; a 2 GB
server runs them.

The catalogue also lacks the providers' cheapest lines: OVHcloud's VPS (from EUR 4.49), UpCloud's
Starter plans (from EUR 6) and IONOS Cloud's Cubes (from EUR 5.11).

## Scope

**In:**
- The sizing table's rows for under 1,000 users: 1 vCPU and 2 GB with or without PostgreSQL, and
  30 GB of disk with PostgreSQL (20 GB without). The floor from the containers' memory limits, the
  edge and the system's reserve stays, and so do the larger rows.
- UpCloud's Starter plans with at least 2 GB of memory, as sizes in UpCloud's catalogue.
- IONOS Cloud's Basic Cubes (XS, S, M), as sizes in IONOS's catalogue, with what they can't do said
  in design (no resize, no disk snapshot).
- OVHcloud's VPS line (`vps-2027-model1` to `model4`), ordered through OVHcloud's order API, as a
  second product line of the OVHcloud provider, with its monthly billing and its emailed
  termination said in design and in destroy.
- Prices re-read for Contabo and Hetzner (HEL1 apart from FSN1/NBG1, and the primary IPv4).
- The guide: each provider's page names its cheapest line, and which lines OpsCrew can't create.

**Out:**
- Sizes below 2 GB of memory for an app on a server (DigitalOcean's $4, Kamatera's type A with 1 GB,
  UpCloud's 1 GB Starter, Scaleway's STARDUST): an app with OpsCrew's edge doesn't fit in 1 GB. A
  static site goes to a serverless host, as today.
- Arm sizes (Hetzner CAX): design picks x86 only, because the app's image is built for x86.
- Scaleway's PLAY2: not cheaper than DEV1, and absent where most users deploy (fr-par, nl-ams-1).
- IONOS's hosting VPS (S+ to XL+): no API orders or cancels one. Its users attach it as "a server
  you already have".
- Vultr's sub-$5 plans: US-only.

## Requirements

- **FR-8001** For under 1,000 expected users, design sizes the server at 1 vCPU and 2 GB of memory
  with or without PostgreSQL, and at least 30 GB of disk with PostgreSQL, 20 GB without. The larger
  rows don't change.
- **FR-8002** The memory floor stays: the containers' memory limits, plus the edge's memory, plus the
  system's 384 MB reserve, plus each service's smallest server. A server below it is never picked.
- **FR-8003** On every provider with a size of at least 1 vCPU, 2 GB and 30 GB in the chosen
  region, the Lean option for a small app with PostgreSQL is the cheapest such size. A test pins
  each provider's pick against its catalogue.
- **FR-8004** UpCloud's catalogue lists the Starter plans with 2 GB or more, with their disk
  included, and design can pick them.
- **FR-8005** IONOS's catalogue lists Basic Cube XS, S and M. When design picks a Cube, it says the
  Cube can't be resized (a bigger size means a new server) and its disk can't be snapshotted.
- **FR-8006** OpsCrew offers OVHcloud's VPS line, as its own provider beside OVHcloud's Public Cloud.
  A VPS is ordered through OVHcloud's order API, under an approval bound to the plan's hash, like every
  server. Design says it is billed by the month. Destroy says that OVHcloud emails a confirmation
  to the account's admin contact and that the VPS stops billing only once that is confirmed, and
  `opscrew status` shows a VPS awaiting that confirmation.
- **FR-8007** Contabo's and Hetzner's prices match their price pages as read for this feature,
  with Hetzner's HEL1 apart where it is cheaper.
- **FR-8008** Each provider's guide page names its cheapest line OpsCrew creates; the IONOS page
  says the hosting VPS can't be created and points to "a server you already have".

## Success criteria

- For a small app with PostgreSQL, design's pick costs no more than the cheapest 2 GB size each
  provider offers OpsCrew in the region (for example: Hetzner cx23, OVHcloud vps-2027-model1,
  UpCloud STARTER-2xCPU-2GB, IONOS Cube XS).
- No existing deployment changes size: design keeps a deployed server's type (as today) and only
  new designs pick the smaller sizes.
