# Implementation Plan: 074 Proxmox VE as a server provider

**Feature**: `specs/074-proxmox/`
**Date**: 2026-12-07
**Related ADRs**: [ADR 0029](../../docs/adr/0029-cloud-provider-contract.md) (amended by D15 here),
[ADR 0041](../../docs/adr/0041-provider-packages-as-source.md),
[ADR 0011](../../docs/adr/0011-own-servers.md), [ADR 0033](../../docs/adr/0033-home-hosting.md)

## Technical Context

- **Package:** `packages/providers/proxmox` (`@opscrew/provider-proxmox`, private, `order: 120`).
- **Guide page:** `docs/guide/proxmox.md`.
- **Target API:** Proxmox VE 8.x and 9.x, `https://<host>:8006/api2/json/`, header
  `Authorization: PVEAPIToken=USER@REALM!TOKENID=SECRET` (no CSRF value with a token).
- **Terraform provider:** `bpg/proxmox`, pinned exactly to `0.125.1` (MPL-2.0, published for
  OpenTofu), using only the stable `proxmox_virtual_environment_vm` (research R1, Decision 1).
- **Dependencies:** `@opscrew/contracts`, `@opscrew/core`, `zod`, as every provider package; TLS
  through `node:https` and `node:tls` (built in). No new dependency.

## Constitution Check

- **I (safety gate):** the VM is created, resized and deleted only by an engine plan approved by
  its SHA-256 hash; the VM's set-up is the own-server host plan, approved by its own hash (ADR 0011:
  provision has two approvals). Snapshot deletion and rollback are destroy-grade. Destroy needs
  `allowDestroy` and the typed VM name. The connector's firewall sync carries out the wish the
  approved plan records (ADR 0029 D8). Unchanged.
- **II (user owns everything):** the vendored module is readable HCL in the user's repository; the
  guide says how to run it without OpsCrew (`PROXMOX_VE_ENDPOINT`, `PROXMOX_VE_API_TOKEN`, the
  `TF_VAR_` values below).
- **III (both engines):** the module stays in the common dialect; both engines validate it.
- **IV (secrets):** the token is read from the environment, registered with the redactor at once,
  and read by the Terraform provider from the environment, never from tfvars or state. Tests use
  `fakeToken` with the declaration's sample.
- **V (deterministic):** sizes, preflight, firewall mapping and rendering are plain code with zod
  on every API answer.
- **VI (contracts first):** one additive contract change (D15 below), its own task (T7401) with its
  ADR text, reviewed alone.

## What the contract already expresses (no change)

The lead asked to check these before proposing any change:

- **No price:** `ComputeOffer.monthly` is `Money` with no positivity rule anywhere (the registry
  checks only the load balancer's and the snapshots' prices; `samples.monthly` is any number).
  Every rung is offered at `{ amount: 0, currency: "EUR" }`, `source: "static"`, with a fixed
  `asOf`. Design already treats a server the user owns as unpriced
  (`design/run.ts`: `ownsServer && total.monthly.amount === 0`); the texts say "no price: uses your
  own hardware".
- **Billing:** `offering.billing` `{ model: "monthly", setupFee: false }` with every amount 0. It is
  never shown for a server the user owns.
- **The endpoint:** OVHcloud's `OVH_ENDPOINT` is the precedent for a non-secret connection setting:
  a credential variable in `credentials.envVars` with mode `all`. `PROXMOX_VE_ENDPOINT` is one,
  next to `PROXMOX_VE_API_TOKEN`; both are also the names the Terraform provider reads itself, so
  the provider block stays empty.
- **The CA:** an optional setting the connector reads from `deps.env` without listing it in
  `envVars` (precedents: `IONOS_API_URL`, `NETCUP_SCP_USER_ID`). `PROXMOX_VE_CA_FILE` is such a
  setting. A root variable (ADR 0029 D11) does not fit it: D11 values are required, registered as
  redactor literals, and the Terraform provider has no argument to take a CA anyway (research R7).
- **Snapshots, removal, firewall:** `snapshots: { kind: "included" }`,
  `serverSnapshotsOutliveServer: false`, `removal: { kind: "delete" }`, `connectorFirewall: true`
  with `terraform_data.firewall` (D8). The `ServerSnapshotApi` covers create, list, delete and
  rollback (`rebuild`), power and `findAppServers` by tag.
- **Sizes:** server types are whatever the connector's static catalogue lists; the ladder plus the
  `c<cores>-m<GiB>-d<GiB>` pattern fit `serverType: string`.

## What it can't express: ADR 0029 D15 (T7401, T7402)

Two binding research decisions point every Proxmox VM to the own-server flow:
- **Decision 2:** no user data through Proxmox, so the shared first boot (`cloud-init.yaml.tftpl`,
  ADR 0029 D5, or D12's startup script) can't run. A cloud target has no other set-up path: its
  server is ready when its first boot ends.
- **Decision 5:** the VM's network decides the way in: public, home (ADR 0033) or Cloudflare
  Tunnel. Only an own target (`OwnTargetSchema`: `access`, `home`) has those; a cloud target is
  always public.

An own target never creates its server ("OpsCrew neither creates nor deletes it"), and a cloud
target never takes a host plan. Neither shape fits, so the smallest additive seam is:

- **D15: a provider whose servers are set up as servers the user owns.**
  - `declaration.json` gains optional `"serverSetup": "host-plan"` (absent: `"first-boot"`, every
    provider so far). It is in the declaration, not the definition, because plan-schema (below the
    registry) must refuse the wrong target for it (ADR 0041 D1).
  - `OwnTargetSchema` gains optional `created: { provider, serverType, image? }`. `provider` must
    be a provider with `serverSetup: "host-plan"`; such a provider is refused as a cloud target,
    in `servers` (extra servers) and as a move's old side. `created` excludes `shares` and requires
    `arch: "amd64"`. No address or LAN fact is ever in it; those stay in `.opscrew/server.json`.
    No `created` on either side of a move, and no `shares.provider` naming such a provider (v1).
  - **Requirements (option (a), lead decision 2026-12-07):** `requirements.yaml` names the
    provider itself, `provider: <id>`, and needs no `region` when its declaration says
    `host-plan` (plan-schema's `checkRequirements`). Design turns it into an own target with
    `created` (T7412).
  - The registry accepts a host-plan provider's locations without coordinates (its place is
    unknown, as an own server's: `estimateHop` already returns undefined) and requires
    `connectorRemoval: false`, no `firstBoot`, and no `builtinOnly`.
  - Consumers gate on `target.created` (and the declaration's `serverSetup`), never on an id: the
    own root renders the creator's server module; provision runs its apply, then the existing
    host plan; destroy deletes the VM through the plan; snapshots and the firewall go through the
    creator's connector.

Nothing else in the contract changes. The fixture provider in `scripts/__fixtures__/` stays a
first-boot provider.

## Architecture & Module Layout

```text
packages/providers/proxmox/
├── package.json / tsconfig.json / vitest.config.ts
├── declaration.json        # id proxmox, order 120, serverSetup host-plan, PROXMOX prefix, token rule
├── module/
│   ├── main.tf             # data source for the template; proxmox_virtual_environment_vm clone;
│   │                       # terraform_data.firewall (wanted_firewall)
│   ├── variables.tf        # name, server_type, image, address, gateway, admin_ssh_public_key,
│   │                       # ssh_allowed_cidrs, http_allowed_cidrs, app_tag
│   ├── outputs.tf          # server_id, ipv4, ipv6 (null), node, wanted_firewall
│   └── versions.tf         # bpg/proxmox = "0.125.1"
└── src/
    ├── index.ts            # definition, connector, sizes
    ├── tls.ts              # pinned HTTPS transport (CA file or public roots), PROXMOX_VE_INSECURE refusal
    ├── client.ts           # typed API client: token, zod answers, errors, UPID task polling
    ├── checks.ts           # preflight: version, rights, pool, template, datacenter firewall, room
    ├── servers.ts          # ServerSnapshotApi: tag lookup, snapshots, rollback, power
    ├── firewalls.ts        # FirewallApi on the VM firewall, OpsCrew-marked rules only
    ├── sizes.ts            # the ladder, the pattern, the static catalogue at 0
    ├── connector.ts        # VpsConnector
    ├── definition.ts       # CloudProviderDefinition
    └── generated/module.ts # gen-provider-modules
```

## Key Design Decisions

### 1. TLS (research Decision 7, narrowed)
- `tls.ts` makes every API request with `node:https`: with `PROXMOX_VE_CA_FILE` set, `ca` is only
  that file's certificate (the pin: no public CA can stand in), hostname checked; without it, the
  default public roots. `rejectUnauthorized` is never false.
- The connector and the preflight refuse any `PROXMOX_VE_INSECURE` other than `false`/`0`, because
  the engine inherits the environment and the Terraform provider would then skip verification.
- **The engine side:** the Terraform provider verifies with the system's roots and has no CA
  argument. So the guide offers two setups: (a) a publicly trusted certificate on the node
  (Proxmox's ACME, recommended), (b) the cluster CA trusted by the computer that runs OpsCrew
  (per-OS commands; on Linux `SSL_CERT_FILE` for the engine alone also works, research R7(a)), with
  the trust this grants said plainly.
- **Narrowed from Decision 7:** no `insecure = true` fallback for the engine run. Setting it for one
  run needs a provider-specific engine environment hook (a second contract change) and leaves a
  time-of-check gap; (a) and (b) verify everything. The provision summary states the trust in
  effect and the CA's SHA-256 fingerprint. If the lead wants the fallback, it is a follow-up.
- Tests inject the transport (`ProxmoxTransport`); the package's own fakes answer it. A shared
  test that builds the real connector with an empty environment makes no request.

### 2. Client (`client.ts`)
- `PROXMOX_VE_API_TOKEN` parsed as `USER@REALM!TOKENID=SECRET`; the whole value and the secret
  registered with the redactor on read. `PROXMOX_VE_ENDPOINT` must be `https://`, normalised to the
  base without `/api2/json`.
- Every answer is parsed with zod from `{ data: ... }`. 401, 403 (naming the privilege from
  Proxmox's message), 5xx with retry for reads, and task status: a mutating call returns a UPID,
  polled at `GET /nodes/{node}/tasks/{upid}/status` until `stopped`, `exitstatus === "OK"`, with
  the injected `sleep` and a bound.

### 3. Preflight (`checks.ts`), run by `verifyCredentials` and before every plan
- Version from `GET /version`: 8.x or 9.x, else stop (7.x is unsupported by the provider).
- Effective rights from `GET /access/permissions` on `/pool/opscrew`, the template, the storage and
  the bridge; the missing privileges named, with the guide's `pveum` line.
- Pool `opscrew` exists (`GET /pools/opscrew`).
- Template: a VM named the plan's image (`defaultImage` `opscrew-ubuntu-2404`) with
  `template: 1`, a cloud-init drive in its config, and with DHCP `agent: enabled=1`; its node is
  where the VM goes. Exactly one match, else stop.
- Datacenter firewall: `GET /cluster/firewall/options` `enable`, reported for decision 6.
- Room: the size's memory against the node's free memory (`GET /nodes/{node}/status`), a warning.
- Disk: the size's disk is not smaller than the template's.

### 4. Module (`module/`)
- `data "proxmox_virtual_environment_vms"` finds the template by name and tag `opscrew-template`;
  the VM is a full clone on the template's node, in pool `opscrew`, with no `datastore_id` or
  network override, so the template's storage and bridge are used (research R9.9 checks the disk
  block on a clone live).
- `cpu.cores`, `memory.dedicated` and the `scsi0` disk `size` are parsed from `server_type` with
  `regex`; a `validation` block refuses anything that isn't the pattern.
- `initialization`: `user_account { username = "ubuntu", keys = [var.admin_ssh_public_key] }`
  (Proxmox's cloud-init drive, no user data; the image's default user, with passwordless sudo,
  the admin login the own-server flow needs), `ip_config.ipv4` the static `address`/`gateway` or
  `dhcp`. With DHCP, `agent { enabled = true, timeout = "5m" }` and the address from
  `ipv4_addresses`; static, the agent setting is left to the template.
- `tags = ["opscrew", var.app_tag]` (`opscrew-app-<app>`), `started = true`, `on_boot = true`.
  `lifecycle.ignore_changes` covers `initialization` (a later change would need a reboot to take,
  research R9.8) and the clone source.
- `terraform_data.firewall` holds the wanted firewall (ADR 0029 D8): SSH from
  `ssh_allowed_cidrs`, web from `http_allowed_cidrs`, ICMP, named `opscrew-<app>`.
- The shared variables (`ssh_allowed_cidrs`, `http_allowed_cidrs`, `deploy_ssh_public_key`) are
  as for every server; no `cloud-init.yaml.tftpl` is referenced.

### 5. Root variables of a created own server (agreed between T7410 and T7413)
The own root declares them only when `target.created` is set, and OpsCrew passes them from
`.opscrew/server.json` as `TF_VAR_*`, never in a file (as `server_ipv4` today):
- `created_address`: the VM's IPv4 with its prefix (`192.0.2.10/24`), or `dhcp`;
- `created_gateway`: the gateway, empty with DHCP;
- `admin_ssh_public_key`: the public half of the login OpsCrew records for the server (its key
  file's `.pub`, or the agent's key the interview chose).
The creator's `moduleArguments` map them to the module's `address`, `gateway` and
`admin_ssh_public_key`; `server_type` and `image` come from `target.created` as tfvars.

### 6. Firewall (research Decision 6)
- The VM's own firewall comes from the own-server host plan, always.
- After every successful apply, provision passes the module's `wanted_firewall` to
  `firewalls.sync`. With the datacenter firewall on, it sets the VM's firewall options
  (`enable 1`, `policy_in DROP`, `policy_out ACCEPT`), the NIC's `firewall=1`, and makes the rules
  commented `opscrew:` exactly the wanted ones, leaving the others. With it off it changes nothing
  and returns the plain sentence and the command. Destroy calls `remove`; drift calls
  `differences`. Never `/cluster/firewall` or `/nodes/{node}/firewall` writes.
- `texts.secops.attachedText` says the Proxmox VM firewall works only while the datacenter
  firewall is on and that the host plan's firewall is the guaranteed one.

### 7. Snapshots (research Decision 8)
- `snapshotServer`: `POST /nodes/{node}/qemu/{vmid}/snapshot` (`snapname` `opscrew-<yyyymmdd-hhmm>`,
  no RAM), task polled. `listSnapshots` filters OpsCrew's names. `deleteSnapshot` and `rebuild`
  (rollback) are destroy-grade. Snapshot ids are `<vmid>:<snapname>`.
- Before snapshotting, the VM's disk storage type is checked; plain LVM and other storages without
  snapshots stop with the reason.
- The ADR 0034 restore drill keeps running as for every own server (a data snapshot in a throwaway
  copy on the server). The VM-clone drill of Decision 8 is a follow-up.

### 8. Provision and destroy for a created own server
1. Preflight (decision 3) and the `PROXMOX_VE_INSECURE` refusal.
2. The own root, with the creator's `module "server"`, planned; SecOps runs; approval 1 by hash.
3. Apply; the address recorded (static: as given; DHCP: the module's `ipv4` output).
4. Wait for SSH from this computer within a bound; pin the host key (as the own flow does on first
   contact). Not reachable: stop, saying to run OpsCrew or a runner on the VM's network.
5. `firewalls.sync` (decision 6).
6. The existing own-server host plan for the chosen access; approval 2 by hash.
- **Destroy:** offer OpsCrew's off-server snapshot; the root's destroy plan deletes the VM with
  `allowDestroy` and the typed VM name; `firewalls.remove`; the server record cleared. The host
  undo is skipped (its VM is gone). The template, pool, storage, user and token are untouched.

### 9. Sizes (`sizes.ts`)
The pattern itself (`c2-m4-d40`: cores, memory in GiB, disk in GiB) is the size's name, so a
hand-edited size needs no lookup. Ladder: `c1-m2-d20`, `c2-m4-d40`, `c4-m8-d80`, `c8-m16-d160`,
`cpuType: "dedicated"` (cores are the user's), `architecture: "x86"`, location `node`.

### 10. Location
The definition maps every region to one location, `node` ("the Proxmox VE node that holds your
template"), with no coordinates (D15). The VM goes on the template's node; no node name is in the
plan.

## Deviations from the research decisions (for the lead)

- **Decision 7:** the engine-run `insecure` fallback is left out (decision 1 above).
- **Decision 8:** the VM-clone restore drill is a follow-up; v1 keeps the own-server drill.
- **Decision 9:** location is one fixed `node`, not a live list; the template's node decides.
- **Decision 5:** both static and DHCP are in v1; static is the default.

Lead decisions (2026-12-07): the ADR 0029 D15 seam is accepted over a cloud target with
`firstBoot: "ssh"`. The roadmap's entry asks for 009's host setup and tunnel path after the VM is
created, and only the own-server flow has it. The four deviations above are accepted. Verified TLS
only (no `insecure` fallback) is the smaller and safer choice.

## Delivery Waves

- **Wave 1 (shared seam, one PR, the lead reviews it alone):** T7401, T7402.
- **Wave 2 (provider package, unregistered, parallel with wave 1):** T7403–T7408.
- **Wave 3 (registration):** T7409 after waves 1–2.
- **Wave 4 (shared wiring, gated on `target.created`):** T7410–T7415.
- **Wave 5:** T7416 guide, T7417 lead review and gate, T7418 live pass (founder).

## Live-pass items (research R9)

R9.1 `tofu init` of `bpg/proxmox` 0.125.1; R9.3–4 the exact privilege list and `pveum` flags;
R9.5 `protection` (left off in v1: `deleteProtection: false`); R9.6 the provider with the CA in the
system store and with `SSL_CERT_FILE`; R9.8 cloud-init changes on a running clone; R9.9 the clone's
disk block; R9.10 the datacenter firewall default. R9.2 and R9.7 belong to the follow-ups.
