# ADR 0029: One package per cloud server provider, behind a versioned contract

**Status**: Accepted (2026-11-11, feature 026). It supersedes ADR 0006's seam. On 2026-11-11 the
founder chose the scope (026's research R5): the contract for cloud server providers now, and
installing provider packages with AWS in 029. The rest of the design is the lead's.

## Context

ADR 0006 gave the phases one seam, `vpsConnector` and `providerProfile`, so that they would not
import a provider's connector. But a provider's facts still live in some sixty files (026's
research R1):
- its profile in `agents`;
- its HCL module, Terraform provider and runbook text in `iac-templates`;
- its firewall checks and token formats in `secops`;
- its wording, coordinates and error patterns in a dozen phases.

Adding Contabo that way would touch all of them again. AWS (029) is to ship as a package installed
when first needed, which needs everything about one provider in one place behind a contract that
does not share code with the core.

Own server, Portainer, this computer and the server-less hosts are kinds of target with flows of
their own (host plans, stack plans), not providers. Most of the branching in the code is on those
kinds, not on which cloud.

## Decision

- **D1: a provider is one package that exports one definition.** The definition is
  `CloudProviderDefinition` in `@opscrew/contracts` (`provider.ts`), `contractVersion: 1`. It
  holds:
  - its names and links;
  - its credentials: the variables, `any` or `all` of them, token formats, detection prefixes and
    the 403 pattern;
  - its connector factory;
  - its regions, locations and coordinates;
  - its offering: currency, image, backups, snapshots per GB or included, delete protection,
    resizing, removal by deletion or by cancellation at the end of the term, and error patterns;
  - its Terraform part: provider requirement, resource types, mirrored attributes, module files,
    module arguments and shared resources;
  - its texts, by where they are said: interview, design, init, runbook, destroy and SecOps.
- **D2: only plain data, regular expressions and functions cross the contract.** No zod schema,
  no class instance, and no import from another OpsCrew package except `@opscrew/contracts`'
  types and `@opscrew/core`'s runtime helpers. A package installed separately later can then
  carry its own copies of its dependencies.
- **D3: one registry, `@opscrew/providers`, is where consumers read provider facts.** It lists
  the built-in definitions in order (Hetzner, DigitalOcean, Contabo), validates each at load (its
  version, every part, region keys within OpsCrew's regions), and runs a conformance test over
  every one of them.
- **D4: dependencies point one way:** provider packages → contracts and core; the registry → the
  providers and plan-schema; agents, iac-templates, secops, detect, mcp-server and the CLI → the
  registry. plan-schema keeps literal provider enums, and a registry test keeps them equal to the
  registry's ids. *Amended by [ADR 0041](0041-provider-packages-as-source.md):* each package's
  `declaration.json` is the source, and `pnpm gen:providers` writes the ids into contracts and
  the registry, so plan-schema and the other consumers no longer keep their own lists.
- **D5: first-boot setup stays OpsCrew's.** A provider's module never ships
  `cloud-init.yaml.tftpl`; iac-templates adds the shared one to every server module it writes.
  `scripts/gen-provider-modules.ts` embeds each provider's `module/` folder into its
  `src/generated/module.ts`.
- **D6: providers live in `packages/providers/<id>` as `@opscrew/provider-<id>`**, the name 029's
  AWS package will have. The connector packages of Hetzner and DigitalOcean moved there.
- **D7: what 029 adds.** Installing a package with npm, pinned to an exact version and with no
  install scripts, into OpsCrew's own folder, as the Claude Agent SDK is installed. A check of its
  npm provenance against OpsCrew's repository and release workflow. Loading it with `import()`
  behind a version check. A contract shaped by AWS's managed services, which are not a VPS.
  The Claude Code side splits into one plugin per provider that depends on the core plugin.
- **D8: a firewall the provider's Terraform cannot manage goes through the connector**
  (`terraform.connectorFirewall`, research R6 and R7). The module still describes the firewall it
  wants, in a `terraform_data.firewall` (its `firewallResourceType` is then
  `terraform_data.firewall`), and outputs it as `wanted_firewall`. So the plan's hash, its
  approval and SecOps cover it. After every successful apply, OpsCrew passes each wanted firewall
  to the connector's `firewalls.sync`, which makes the provider's firewall exactly that. Destroy
  calls `firewalls.remove`, and drift calls `firewalls.differences`. Contabo is the first such
  provider: its Terraform provider reports Contabo's own drop rule as a change on every plan and
  cannot read a firewall that protects an instance.
- **D9: a provider's login cache never outlives an engine command** (`terraform.homeCacheFiles`).
  The engine removes the files a provider caches its login in under the user's home folder
  before and after every command. No command reuses another account's or an earlier run's login,
  and no token stays on disk (Contabo's provider keeps its token in
  `.cache/contabo/terraform/token`, research R6).
- **D10: a server the provider's Terraform cannot remove is removed through the connector**
  (`terraform.connectorRemoval`, research R8). The plan still lists the server's deletion, so its
  hash, approval and typed name cover it. After the approval, and after any shutdown the removal
  needs, OpsCrew passes each such server to the connector's `cancelServer`. It then takes the
  server out of the state, plans again, and applies that plan only when it is the approved one
  without those servers' deletions. Contabo is the first such provider: its Terraform provider
  sends the cancel without the body Contabo's API requires, so it fails before calling Contabo,
  while the same cancel with an empty body works.

- **D11: a provider may bring root variables fed from its credentials, and its own import id**
  (feature 035, OVHcloud; approved by the core's lead in issue #1, 2026-11-21).
  - **Why:** every OVHcloud resource names its Public Cloud project (`service_name`), and
    `ovh_cloud_instance`, unlike the provider's legacy resources, reads it from no environment
    variable. The project id is a value the app needs that is not a server variable.
  - **`terraform.rootVariables`:** each variable comes from one of the provider's
    `credentials.envVars` (`fromEnv`). OpsCrew declares it once in each root that renders a
    server of that provider, and passes it to every engine command only as `TF_VAR_<name>`, its
    value registered with the redactor. It is never in `terraform.tfvars.json`, a committed file
    or the audit log. It is not declared `sensitive`, because an `import` block's `id` can't be
    sensitive (OpenTofu 1.13.9). It is no secret, and the redactor masks its value in everything
    OpsCrew shows.
  - **Only a value that isn't secret may feed a root variable.** It appears in plans and their
    JSON, which the engine prints and OpsCrew keeps in `.opscrew/plans`. A provider never names a
    token, a password or a client secret in `fromEnv`; reviews check it, since the registry can't
    tell a secret by its name.
  - **`terraform.importId`:** the HCL expression of the takeover's `import` `id` (026's takeover
    of a lost server). Absent, the quoted id. OVHcloud's instance imports as `<project>/<id>`, so
    its expression is `"${var.ovhcloud_project_id}/<id>"`.
  - **Without OpsCrew:** whoever runs the vendored HCL sets `TF_VAR_<name>` themselves. The
    provider's guide page says so (constitution II).

- **D12: a provider may take the first-boot setup as a startup script** (feature 035, Kamatera; the
  contract question of issue #13, 2026-11-24).
  - **Why:** Kamatera's Terraform takes a `startup_script` (a shell script, ForceNew) and no user
    data, so the shared `cloud-init.yaml.tftpl` can't be handed to it. Whether its Ubuntu image
    runs cloud-init at all is unverified (research R4 §9).
  - **`terraform.firstBoot`:** `cloud-init` (the default, and every provider before Kamatera) or
    `script`. Both render the same first-boot steps from the same context: with `script`,
    iac-templates writes `first-boot.sh` beside `cloud-init.yaml.tftpl`, and the module passes
    the script, with the cloud-config inside it, where the provider takes a startup script.
  - **The script** guards itself with a marker, so a second boot changes nothing. It installs
    cloud-init when the image lacks it, writes the cloud-config to the NoCloud seed and runs it.
    The live pass proves when it runs, and whether cloud-init is there.
  - **The vendored module keeps its script**, so a user who deletes OpsCrew keeps the same first
    boot (constitution II).
- **D13: a provider without a cloud firewall gets a firewall on the server itself** (feature 035,
  Kamatera; the founder's option A on issue #13, 2026-11-25).
  - **`texts.secops.firewallCheck`:** `cloud` (the default, every provider before Kamatera) or
    `server`. With `server`, iac-templates puts an nftables step first in the first-boot script
    (default deny inbound for IPv4 and IPv6; SSH, the web ports and WireGuard only as the plan
    says; outside traffic to Docker's networks that Docker didn't publish dropped). Its own oneshot
    unit, `opscrew-firewall.service`, loads `/etc/opscrew/firewall.nft` at every boot and replaces
    only OpsCrew's table (`nftables.service`, whose stop flushes every table, is never used). Password
    logins go off first, confirmed with `sshd -T`. It fails closed: a step that fails powers the
    server off, an apply never powers it back on (`power_on` is in `ignore_changes`), and OpsCrew's
    repair never restarts it.
  - **Checked twice:** SecOps checks the planned script's rules when the server is created. For a
    server that exists, it compares the networks in the script the server was created with against
    the plan's, and fails critical on any difference, so `provision` and `retarget` stop before
    approval. `opscrew secure` and `opscrew advise` read the live rules over SSH and fail on any
    difference from the plan.
  - **Said plainly:** the plan, design and the guide say "cloud firewall: none; server firewall: on"
    and name the time between the server's start and the rules. The rules aren't updated after the
    first boot: changing the networks of an existing server waits for a host plan, approved by hash,
    that updates them (a follow-up).
- **D14: a provider whose servers are ordered in its portal and adopted through its connector**
  (feature 063, netcup; engineering lead decision on issue #217, 2026-12-06).
  - **Why:** some cloud server providers (such as netcup) have no server-creation or contract-cancellation
    API and no official OpenTofu/Terraform provider: users order servers in the Customer Control Panel
    (CCP) and manage firewalls, SSH keys, snapshots, power, and OS images through the Server Control
    Panel (SCP) REST API.
  - **`terraform.connectorServerAdoption`:** optional boolean (default `false`). When `true`:
    - the vendored server module records the adopted server in `terraform_data.server` (so
      `serverResourceType` MUST be `"terraform_data.server"`) and `connectorRemoval` MUST be `true`
      (because OpenTofu/Terraform cannot release or cancel a portal-ordered server);
    - the connector exposes optional `adoption?: ServerAdoptionApi` (`listAdoptable`, `adopt`,
      `release`) alongside `servers` and `firewalls`.
  - **`terraform.builtinOnly`:** optional boolean (default `false`). When `true`, the vendored
    server module uses only OpenTofu/Terraform built-in `terraform_data` resources (no third-party
    provider binary), so `iac-templates` omits `required_providers` entries and `provider "<name>" {}`
    blocks for that provider.
  - **Safety invariants (constitution I & IV):**
    - Every mutation (`adopt`, `release`, `cancelServer`, firewall sync, snapshots, power) targets
      strictly the approved numeric `serverId`, never a mutable nickname or display name.
    - `adopt` defaults `reinstall: false` and never wipes or reinstalls an existing server unless
      explicitly opted in.
    - `release` / `cancelServer` requires `allowDestroy` + typed confirmation, detaches OpsCrew's
      firewall and ownership marker, powers off gracefully, and reminds the user to cancel billing
      in the provider's Customer Control Panel (and that provider snapshots end with contract
      cancellation).
    - SecOps plan checks (`evaluatePlanPolicies`) still inspect `terraform_data.server` (SSH key
      presence) and `terraform_data.firewall` (attached firewall and inbound rules) via
      `<type>.<name>` matching, scoped to `input.provider` when present.
    - No code outside `@opscrew/providers` branches on the provider's id; all behavior gates on
      `definition.terraform.connectorServerAdoption` and `definition.terraform.builtinOnly`.
  - **How an adopted server is set up (the lead, 2026-12-10, feature 063's T6313):** an adopted
    server isn't reinstalled, so OpsCrew's first boot (D5) never runs on it. Such a provider
    therefore declares `serverSetup: "host-plan"` and is a D15 creator: the plan is an own target
    with `created: { provider, serverType, location? }`, and the server is set up by the own-server
    host plans over the root login the provider gives a new server, host key pinned at first
    contact.
    - `checkHostPlan` allows `connectorRemoval` and `builtinOnly` with `host-plan` only when
      `connectorServerAdoption` is `true`: such a plan never deletes the server, the connector
      releases it.
    - `created.location` is optional and only for providers whose prices differ by location. A
      region in the requirements is allowed only for an adoption creator.
    - `created` stays amd64-only.
    - The server's numeric id is recorded locally beside D15's created server and reaches the root
      as an input of the hash-approved plan; adoption runs only after that approval.
- **D15: a provider whose servers are set up as servers the user owns** (feature 074, Proxmox VE;
  the core's lead's decision, 2026-12-07, over a cloud target with a first boot over SSH).
  - **Why** (074's research, Decisions 2 and 5):
    - **No user data:** the provider's API can't hand a new server OpsCrew's shared first boot,
      as user data (D5) or a startup script (D12), without SSH and sudo on the hypervisor, which
      OpsCrew never asks for. A cloud target has no other way to set its server up: the server is
      ready when its first boot ends.
    - **The way in:** the server is on the user's own network, which the internet reaches
      directly, through a home router, or not at all. Only an own target has those ways in
      (`access`, `home`, ADR 0033); a cloud target is always public.
    - **Neither shape fits:** an own target never creates its server, and a cloud target never
      takes a host plan (ADR 0011). So the server is created like a cloud server, by a plan
      approved by its hash, and then set up as a server the user owns.
  - **The declaration's `serverSetup`:** `first-boot` (absent means it, as for every provider
    before D15) or `host-plan`. It is in `declaration.json`, not the definition, because
    plan-schema, below the registry, must refuse the wrong target for such a provider (ADR 0041
    D1). The generator checks it and copies it; an absent one stays absent in the generated list.
  - **The plan's `own.created`:** an own target may name the server OpsCrew creates for it,
    `created: { provider, serverType, image? }`.
    - `provider` must declare `host-plan`. Such a provider is refused as a cloud target, as an
      extra server's target and as either side of a move, with a message pointing to
      `target.created`. plan-schema exports `CLOUD_TARGET_PROVIDER_IDS`, the others, and
      `hostPlanProviderIds`, the one place the two kinds are told apart.
    - `created` excludes `shares` and requires `arch: "amd64"`.
    - No `created` during a move, on either side (`target.created` while `retarget` is set, or
      `retarget.from.target.created`): moving to or from such a server isn't supported yet.
    - `target.shares.provider` can't be a `host-plan` provider: a second app on a server
      OpsCrew created there isn't supported yet.
    - `requirements.yaml` names the provider itself (`provider: <id>`), with no `region`;
      design turns it into an own target with `created`.
    - It holds no address and no fact about the user's network: those stay on the user's
      computer, in `.opscrew/server.json`.
  - **An exception to D5:** such a server has no first boot of OpsCrew's. Its module ships no
    `cloud-init.yaml.tftpl`, iac-templates writes no shared first-boot file beside it, and the
    own-server host plans do that work over SSH once the server has booted.
  - **The registry:** a `host-plan` definition needs `connectorRemoval: false` (the plan deletes
    the server), no `firstBoot` and no `builtinOnly: true` (its module creates the server with a
    real Terraform provider). Its locations need no coordinates: where its servers are is
    unknown, as an own server's is, so the delay estimate (`estimateHop`) has none. It exports
    `CLOUD_TARGET_PROVIDERS` (every definition but the `host-plan` ones) and
    `setsUpByHostPlan(id)`.
  - **Consumers gate on `target.created`** and on `setsUpByHostPlan`, never on an id:
    - the own root renders the creator's server module;
    - provision plans and applies it (approval 1 by hash), waits for SSH and pins the host key,
      then runs the existing own-server host plan (approval 2 by hash);
    - destroy deletes the server through the root's plan, with `allowDestroy` and the typed
      name, and skips the host undo, as the server is gone;
    - snapshots and the firewall (D8) go through the creator's connector.

- **D16: a provider's attached volume** (feature 076, a storage server of its own; addendum
  2026-12-10). A provider that offers attached block storage declares it, so a created storage
  server gets a volume that can grow without changing the server.
  - **The declaration:** `volume: { minGb, maxGb, resize }` in `declaration.json`, where `resize`
    is `online`, `stopped` or `unknown`. The volume is always created at its server's location, so
    no location field is declared.
  - **The definition:**
    - `offering.volume`: `{ perGbMonth, pricesAsOf, pricingSource, billing }`, where `billing` is
      `hourly` or `monthly`;
    - `terraform.volumeModule`: `{ name, files, arguments(call) }`, with the call
      `{ prefix, server, module, serverModule }`;
    - a live price, where the provider's API has one, comes through the connector's
      `ProviderExtras.volumePerGbMonth` and wins over the static one.
  - **Parity:** the registry refuses at load a declared `volume` without `offering.volume` and
    `volumeModule`, and either of them without the declaration, as it does for `loadBalancer`.
  - **The volume is its own module** in the user's root (`module "volume_<server>"`), not part of
    the server module. A server replacement then moves only the attachment, and the volume and its
    data stay.
    - **Attached on the server's side:** where the provider attaches on the server's side, the
      server module call receives `ModuleCall.volumeIds`, an HCL expression, in its arguments.
    - **Attached on the volume's side:** where the provider attaches on the volume's side, the
      volume module takes the server's id.
    - No shared code learns which side a provider attaches on, and none branches on a provider id.
  - **Outputs:** `volume_id` and `device_path`. `device_path` is always a stable path: the one the
    provider documents, or the `/dev/disk/by-id/` path its serial gives, confirmed by a live test
    where the provider's docs don't say.
  - **Removing or replacing a volume** destroys data. It needs `allowDestroy` and the volume's own
    typed name, `<app>-<server>-volume`, beside the server's.
  - **A provider with no attachable volume** declares none, and a created storage server there is
    refused, naming the providers that have one.

## Consequences

- Adding a cloud server provider is one package and one line in the registry, plus its id in
  plan-schema's enums and the docs. Contabo is the first. Since
  [ADR 0041](0041-provider-packages-as-source.md) it is the package and its guide page alone, with
  every list generated from them.
- Hetzner's and DigitalOcean's plans, generated files, prices and messages are unchanged by the
  move. The snapshot tests prove it.
- Object storage was outside the contract at first. Since feature 119 it is in it (the amendment
  below).
- A definition is validated on every start. A broken built-in fails the tests long before a user
  sees it.

## Amendment: object storage (2026-12-27, feature 119)

- **What moved:** a provider that sells buckets says so in `declaration.json` (`objectStorage`, with
  whether they may hold the encrypted copies of snapshots). Its definition's `objectStorage` holds the
  rest: regions, endpoint, how requests are signed, who makes the key, prices and the texts.
  `pnpm gen:providers` writes the ids into the plan's enums. Cloudflare R2 and Garage are no server
  provider's, so OpsCrew keeps them itself.
- **Why:** these facts were in tables by id in five files of `agents` and three of `iac-templates`,
  so a provider's storage needed an edit in each. The prices stay in the definition and out of
  `declaration.json`, as server prices do: that file is for what the packages below the registry must
  know, and here that is only the ids.
- **The guard:** `provider-ids.test.ts` in `agents` and in `iac-templates` has no exemption for the
  storage code any more.
