# Feature Specification: Proxmox VE as a server provider

**Feature Branch**: `claude/074-proxmox` (feature directory `specs/074-proxmox`)
**Created**: 2026-12-07
**Status**: Research done; specification, plan and tasks drafted
**Input**: `specs/roadmap.md` ("Proxmox VE as a provider", founder, 2026-10-15: "OpsCrew creates the
VM through the Proxmox API from a cloud-init template, then 009's host setup and tunnel path").
Research: [research.md](research.md); its Decisions section is binding.

## Why

Many self-hosters run Proxmox VE at home, in a rack or on a rented dedicated server. Today they
create a VM by hand and point OpsCrew at it as their own server (009). This feature lets OpsCrew
create that VM itself, from a template the user made once, and then set it up the way it already
sets up a server the user owns.

Proxmox VE differs from every cloud server provider OpsCrew supports (research R8):
- **The user's own hardware:** no account, no region, no price list, no server limit. A VM costs
  nothing more than the capacity it takes.
- **No user data without node SSH:** Proxmox's API can't upload the snippet that arbitrary
  cloud-init user data needs, so OpsCrew's shared first boot (ADR 0029 D5) can't be handed to the
  VM. OpsCrew sets the VM up over SSH after its first boot instead (research Decision 2).
- **Usually on a private network:** the VM's address is whatever the user's LAN gives it. The
  internet may reach it directly, through the home router, or not at all (research Decision 5).
- **A self-signed API certificate by default:** each cluster has its own CA, which nothing trusts
  out of the box (research Decision 7).

So a Proxmox VM is created like a cloud server (a Terraform plan approved by its hash) and then
treated as a server the user owns (host plans approved by their hash, and the public, home or
tunnel way in that the user's network allows).

## Scope (research Decision 10)

**In:** one VM on one Proxmox VE node (8.x or 9.x), cloned from an Ubuntu 24.04 cloud-image
template the user made; reached over SSH; set up by the existing own-server host plan; sized
from a fixed ladder; a Proxmox VM firewall as defence in depth when the datacenter firewall is
already on; whole-VM snapshots and rollback; removal.

**Out:** clusters with HA or migration; LXC containers; building or downloading the template;
vzdump and Proxmox Backup Server; any cluster- or node-level setting (the datacenter firewall,
storage, bridges, users); node SSH and snippets; a restore drill that clones the VM (the existing
own-server drill still runs); several VMs per app (extra servers, a previous server during a
move).

---

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Deploy an app to a new VM on my Proxmox VE (Priority: P1)

**Why this priority**: The feature's whole value: from a repository to a hardened VM on hardware
the user already runs.

**Independent Test**: End to end against fakes of the Proxmox VE API, the engine and the SSH host
adapter; a live pass on the founder's Proxmox host (T7418).

**Acceptance Scenarios**:

1. **Given** `PROXMOX_VE_ENDPOINT` and `PROXMOX_VE_API_TOKEN` (and `PROXMOX_VE_CA_FILE` for a
   cluster with its own CA), **When** the user runs `opscrew init`, **Then** OpsCrew connects with
   the certificate verified, reads the Proxmox VE version, checks the token's rights on the
   `opscrew` pool, finds the template, and reports each problem with the command that fixes it,
   without printing the token.
2. **When** the user runs `opscrew interview` and picks "a new VM on your Proxmox VE", **Then**
   OpsCrew asks how the internet reaches the VM's network (directly, through the home router, or
   not at all), the VM's address and gateway (or DHCP), and the SSH key OpsCrew logs in with; the
   address and gateway stay on this computer (`.opscrew/server.json`), never in a committed file.
3. **When** the user runs `opscrew design`, **Then** the plan's target is the user's own server
   created on Proxmox VE (`target.provider: own`, `target.created`), sized with the smallest rung
   of the ladder that fits the app, shown as "no price: uses your own hardware".
4. **When** the user runs `opscrew provision` and approves the infrastructure plan by its hash,
   **Then** OpsCrew clones the template into a VM in the `opscrew` pool on the template's node,
   sets its CPU, memory, disk, address and login key, tags it `opscrew-app-<app>`, waits for SSH,
   pins its host key, and then shows the own-server host plan for a second approval by its hash.
5. **When** the user's network has no inbound way in, **Then** the app is served through the
   Cloudflare Tunnel exactly as for an own server; at home behind a router, through the home path
   (ADR 0033); with a public address, directly.

### User Story 2 - Firewall that never surprises the hypervisor (Priority: P1)

**Independent Test**: Unit tests on a fake API with the datacenter firewall on and off.

**Acceptance Scenarios**:

1. **Given** the datacenter firewall is on, **When** provision finishes the apply, **Then** OpsCrew
   makes the VM's Proxmox firewall exactly the plan's rules (only rules OpsCrew marked as its own,
   leaving the user's others), turns it on for the VM, and reports what it changed.
2. **Given** the datacenter firewall is off, **When** provision runs, **Then** the plan and its
   summary say plainly that Proxmox VE's own firewall is off, so the VM's own firewall (from the
   host plan) is the protection; they show the one command that would turn it on; OpsCrew never
   turns it on or changes any cluster or node firewall setting.

### User Story 3 - Whole-VM snapshots and rollback (Priority: P2)

**Acceptance Scenarios**:

1. **When** the user takes a whole-server snapshot, **Then** OpsCrew snapshots the VM through the
   API, waits for the task to finish, and says the snapshot lives on the VM's storage and is lost
   with the VM, so OpsCrew's encrypted off-server copies stay the durable backup.
2. **When** the user rolls back to a snapshot after an approval with `allowDestroy` and the typed
   VM name, **Then** OpsCrew rolls the VM back in place, keeping its id and address.
3. **Given** storage without snapshots (plain LVM), **Then** OpsCrew says so before trying.

### User Story 4 - Remove the app and its VM (Priority: P1)

**Acceptance Scenarios**:

1. **When** the user runs `opscrew destroy`, **Then** OpsCrew offers its own off-server snapshot
   first (the VM's snapshots go with it), requires `allowDestroy` and the typed VM name, deletes
   the VM through the approved plan, removes OpsCrew's VM firewall rules, and removes nothing else
   on the node (template, pool, storage, user and token stay).

### Edge Cases

- The token or the certificate is wrong, or `PROXMOX_VE_INSECURE` is set: OpsCrew stops before any
  plan, naming what to fix. It never turns certificate checks off.
- The template is missing, is not a template, or has no cloud-init drive; with DHCP, has no guest
  agent: preflight stops with the guide's commands.
- The requested disk is smaller than the template's, or a size change would shrink the disk:
  refused, a disk only grows.
- The node lacks free memory for the size: preflight warns before the plan.
- OpsCrew runs where it can't reach the VM's address over SSH (a cloud runner for a LAN-only VM):
  provision stops before the host plan and says to run OpsCrew, or a runner, on that network.
- A VM with the app's tag exists that the state doesn't know: provision stops and never takes it
  over silently.

---

## Functional Requirements

- **FR-7401 (One seam for servers set up by host plans):** a provider package may declare that the
  servers it creates are set up as servers the user owns (ADR 0029 D15, T7401). A plan then names
  it in `target.created` of an own target, never as a cloud target; no code outside
  `@opscrew/providers` branches on the provider's id.
- **FR-7402 (Provider package):** `packages/providers/proxmox` (`@opscrew/provider-proxmox`) with
  `declaration.json` (`id: "proxmox"`, `order: 120`, `defaultImage` the template name the guide
  makes, `envPrefixes: ["PROXMOX"]`, a redaction rule for the token's secret, agent policy denying
  `qm`, `pvesh`, `pveum`), its definition, connector and module.
- **FR-7403 (Credentials):** `PROXMOX_VE_ENDPOINT` (an `https://` URL) and `PROXMOX_VE_API_TOKEN`
  (`USER@REALM!TOKENID=SECRET`), both required; `PROXMOX_VE_CA_FILE` optional, the path to the
  cluster's CA certificate. The token is registered with the redactor as soon as it is read and is
  never in a plan, state, file, log, audit entry or fixture.
- **FR-7404 (TLS verified by default):** OpsCrew's own API calls verify the certificate: against
  only the CA in `PROXMOX_VE_CA_FILE` when it is set (pinned), else against the public roots. Any
  `PROXMOX_VE_INSECURE` value other than false stops every command that would reach the API or run
  the engine. The provision summary names the trust in effect and the CA's SHA-256 fingerprint.
- **FR-7405 (Least privilege):** the guide's `pveum` commands create a dedicated `opscrew@pve` user,
  an `OpsCrew` role without `Sys.Modify` or `Pool.Allocate`, ACLs on the `opscrew` pool, the
  template, the storage and the bridge, and a token with privilege separation off. Never
  `root@pam`. The preflight reads the token's effective rights and names any missing one.
- **FR-7406 (Template required, never built):** the VM is a full clone of a user-made template
  (found by name, `defaultImage` unless the plan names another), on the template's node. Preflight
  checks the template flag and cloud-init drive (and the guest agent option with DHCP).
- **FR-7407 (Sizes):** a fixed ladder (S 1 core, 2 GiB, 20 GiB; M 2/4/40; L 4/8/80; XL 8/16/160) as
  `c<cores>-m<GiB>-d<GiB>`, any other value of the same pattern accepted; every offer priced 0 and
  shown as using the user's own hardware.
- **FR-7408 (Address and login):** a static address and gateway by default, DHCP optional (then the
  module waits for the guest agent within a bounded time). The VM gets the login key OpsCrew uses
  through Proxmox's own cloud-init drive; no user data, snippets or node SSH.
- **FR-7409 (Hand-off to the own-server flow):** after the approved apply, OpsCrew pins the VM's
  host key on first contact and runs the existing own-server host plan, with the access the user
  chose (public, home, tunnel), under its own approval by hash.
- **FR-7410 (Firewall):** FR-7401's servers get their guaranteed firewall from the host plan. The
  module describes the Proxmox VM firewall in `terraform_data.firewall` (ADR 0029 D8); the
  connector applies it only while the datacenter firewall is on, changes only rules it marked,
  and never touches the cluster or node firewall.
- **FR-7411 (Snapshots):** whole-VM snapshots through the connector (create, list, delete, roll
  back), destroy-grade where they delete or replace data, described as living and dying with the
  VM; no price.
- **FR-7412 (Removal):** destroy deletes the VM through the approved plan with `allowDestroy` and
  the typed name, after offering an off-server snapshot; nothing else on the node changes.
- **FR-7413 (Guide):** `docs/guide/proxmox.md` with the template's `qm` commands, the `pveum`
  commands, the TLS choices, the three network shapes, sizes, snapshots, removal and a **What
  OpsCrew reaches** line.
- **FR-7414 (Generated lists):** `pnpm gen:providers` adds Proxmox VE to every generated list;
  `node scripts/provider-fixture-smoke.mjs` and `pnpm check` pass.

## Success Criteria

- **SC-7401:** On fakes, interview → design → provision → destroy for a created own server runs
  with two hash-bound approvals and one destroy approval, and makes no API call before the
  matching approval.
- **SC-7402:** No test, fixture, log line, plan or state holds the token's secret (`fakeToken`
  only).
- **SC-7403:** Every existing plan fixture and snapshot outside the new ones is unchanged.
- **SC-7404:** The live pass (T7418) creates, sets up, serves, snapshots, rolls back and removes
  one VM on the founder's host, recorded in `docs/e2e-coverage.md`.

## Security & Trust Boundaries

- **Hypervisor reach:** the token reaches the `opscrew` pool, the template, one storage and one
  bridge. The guide and the init text say so, and that anyone with the token can create or delete
  VMs in that pool.
- **Trusting the cluster CA:** Terraform's Proxmox provider can't be given a CA, so with a
  self-signed cluster the computer running OpsCrew must trust the cluster CA. That lets anyone with
  root on the Proxmox host sign certificates this computer trusts; the guide says so and
  recommends a publicly trusted certificate (Proxmox's built-in ACME) first.
- **No hypervisor-wide change:** OpsCrew never changes the datacenter or node firewall, storage,
  bridges, users or roles.
- **Unchanged rules:** constitution I (plans, policy checks, approvals by hash, `allowDestroy` and
  the typed name) and IV (redaction, no secrets in files) apply as for every provider.
