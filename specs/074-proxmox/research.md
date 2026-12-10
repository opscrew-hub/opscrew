# 074 research: Proxmox VE as a server provider

Read 2026-12-07 from official sources only:
- Proxmox VE docs and wiki:
  - `https://pve.proxmox.com/wiki/Cloud-Init_Support`
  - `https://pve.proxmox.com/wiki/User_Management`
  - `https://pve.proxmox.com/wiki/Proxmox_VE_API`
  - `https://pve.proxmox.com/wiki/Certificate_Management`
  - `https://pve.proxmox.com/pve-docs/chapter-pve-firewall.html`
  - `https://pve.proxmox.com/pve-docs/chapter-qm.html`
  - `https://pve.proxmox.com/pve-docs/chapter-pvesm.html`
  - `https://pve.proxmox.com/pve-docs/pvenode.1.html`
  - `https://pve.proxmox.com/pve-docs/vzdump.1.html`
  - the API viewer's data, `https://pve.proxmox.com/pve-docs/api-viewer/apidoc.js`
- The bpg/proxmox provider (its repository's documentation, read from GitHub's raw files because the
  registry pages render with JavaScript and returned nothing):
  - `https://github.com/bpg/terraform-provider-proxmox`
  - `https://github.com/bpg/terraform-provider-proxmox/releases` (GitHub releases API, latest)
  - `docs/index.md`, `docs/resources/virtual_environment_vm.md`, `virtual_environment_file.md`,
    `virtual_environment_download_file.md`, `cloudinit_bootstrap.md`,
    `virtual_environment_firewall_rules.md`, `virtual_environment_firewall_options.md`,
    `virtual_environment_cluster_firewall.md` under
    `https://raw.githubusercontent.com/bpg/terraform-provider-proxmox/main/`

Nothing here was run against a real Proxmox host: no node, no token, no API call. Whatever the
official pages do not say is marked `(unverified)` and listed in R9 for the live pass. No hostname,
address or secret appears in this file; documentation-style placeholders only.

OpsCrew shape, from the guide, ADR 0029 and ADR 0041, and the newest provider (netcup):
- A provider is one package with `declaration.json` (id, order, `defaultImage`, credential prefixes
  and token redaction, `agentPolicy`), a definition (credentials, offering, locations, server
  types, module, texts, samples), a connector and a `module/` folder.
- ADR 0029 D8 and D10 let a connector do what the provider's Terraform cannot (firewall sync,
  removal), with the plan still carrying the wish, so hash, approval and SecOps cover it. 063's
  ADR 0029 D14 (adopting an existing server) is the other seam in use.
- The roadmap's entry (founder, 2026-10-15): OpsCrew creates the VM through the Proxmox API from a
  cloud-init template, then 009's host setup and tunnel path; `bpg/proxmox` to be researched.

---

## R1. The bpg/proxmox provider

- **Version and date:** `v0.125.1`, published 2026-12-03 (GitHub releases API, `releases/latest`).
  Still 0.x, so breaking changes between minors are normal: pin an exact version in the module.
- **License:** MPL-2.0 (repository LICENSE, README). OpenTofu-compatible licensing; no BUSL concern.
- **OpenTofu:** the README calls it a "Terraform / OpenTofu Provider" and says releases are published
  to the OpenTofu registry. The registry's JSON endpoint was not fetched (the check at
  `registry.opentofu.org` I tried returned 404), so the exact OpenTofu registry address
  (`registry.opentofu.org/bpg/proxmox`) is `(unverified)`; the source address `bpg/proxmox` is
  what Terraform's registry and the README use.
- **Proxmox VE versions:** the README says the provider "targets Proxmox VE 9.x and is
  acceptance-tested against the current 9.x release"; 8.x is supported with "some functionality
  might be limited"; **7.x is not supported**.
- **Resource names are in transition.** The docs list the long-standing
  `proxmox_virtual_environment_*` resources (VM, file, download_file, firewall, user, role, token)
  and a newer experimental set without the middle word (`proxmox_vm`, `proxmox_cloned_vm`,
  `proxmox_download_file`, `proxmox_cloudinit_bootstrap`, ...). `proxmox_vm` is marked "DO NOT USE
  ... MUST NOT be used in production". `proxmox_virtual_environment_download_file` is marked
  deprecated in favour of `proxmox_download_file`, to be removed in v1.0. So 074's module must
  use the stable `proxmox_virtual_environment_vm` and pin the version, and re-check the
  download-file name at every pin bump.
- **Cloning with cloud-init** (`proxmox_virtual_environment_vm`):
  - `clone { vm_id, full (default true), datastore_id, node_name, retries }`: the template's
    disks and settings are inherited; changed disk attributes may need explicit `size`,
    `discard`, `cache`, `aio`.
  - `disk { interface (required), size (GB, default 8), datastore_id (default local-lvm),
    import_from }`. Disk resize on a clone is a larger `size` on the disk block with the same
    `interface`.
  - `cpu { cores (default 1), sockets, type (default qemu64; docs recommend x86-64-v2-AES) }`,
    `memory { dedicated (MB, default 512), floating }`.
  - `network_device { bridge (default vmbr0), firewall (default false), model, mac_address }`.
  - `agent { enabled (default false), timeout (default 15m), wait_for_ip { ... } }` and the
    attribute `ipv4_addresses` (filled only when the agent is enabled). A clone inherits the
    template's agent setting.
  - `initialization { datastore_id (cloud-init drive, default local-lvm), ip_config { ipv4 {
    address = "<cidr>" | "dhcp", gateway }, ipv6 }, user_account { username, keys, password },
    user_data_file_id, vendor_data_file_id, network_data_file_id, meta_data_file_id }`.
    `user_account` and `user_data_file_id` conflict.
- **Snippets and SSH:** `docs/index.md`: SSH is needed only for "uploading snippets, because
  Proxmox API doesn't support snippet uploads", for some other file types, for importing disks via
  `source_file.path`, and for container `idmap`. It is not needed for VM lifecycle, storage,
  networking, users, `import_from` disk imports, or `download_file`. With an API token the SSH
  user must be set explicitly and there is no password to inherit (agent keys, `password` or
  `private_key` in the `ssh` block); a non-root SSH user needs passwordless sudo for
  `/usr/sbin/pvesm apiinfo`, and the docs warn never to grant sudo on whole `qm` or `pvesm`.
  The snippets content type is also off by default ("not enabled by default in new Proxmox
  installations", `virtual_environment_file.md`; `local` defaults to `iso,vztmpl,backup`, pvesm
  chapter), and `cicustom` needs it on a directory, NFS or CIFS storage that every node can read
  (Cloud-Init_Support).
- **User-data without SSH to the node: yes, two ways.**
  1. **`initialization.user_account` + `ip_config` (no user-data file at all).** Proxmox's own
     cloud-init drive carries the user, SSH keys and network through the plain API. No snippet,
     no SSH. But it cannot carry OpsCrew's shared first-boot cloud-config (ADR 0029 D5: iac-templates
     writes `cloud-init.yaml.tftpl` for every server module), which needs arbitrary user-data.
  2. **`proxmox_cloudinit_bootstrap`** (docs: "Bootstraps a stopped VM with cloud-init through a
     temporary NoCloud seed ISO, without SSH"): takes `user_data`, `meta_data`, `network_config`
     and `vendor_data` directly, uploads a seed ISO to a datastore that allows `iso` content over
     the API, boots the VM, waits for cloud-init to finish via the guest agent, then removes the
     ISO. Its requirements: VM `started = false`, `agent { enabled = true }`, a free
     `ide0` or an empty CD-ROM, **no Proxmox cloud-init drive** (so no `initialization` block;
     for a clone of a template that has one, the drive must be replaced by an empty CD-ROM on the
     same slot), `lifecycle { ignore_changes = [started] }`, and `qemu-guest-agent` in the guest
     (installable from the same user-data). Its page names no version and no experimental flag, but
     the resource looks new: whether the 0.125.1 release ships it as stable is `(unverified)`.
  The `ssh` block remains the fallback for snippets (the route every community example uses).
- **OpsCrew's own bootstrap does not need Proxmox cloud-init at all.** Everything after first
  boot is OpsCrew's host setup over SSH (009's path). The module only needs: the VM exists, has the
  deploy key and an address, and the shared cloud-config's job (users, SSH hardening, firewall,
  agent) is done. So the smallest module is option 1 for the key and the network, and the
  shared cloud-config's work is moved to the host-setup plan for Proxmox, or delivered via
  option 2. Recommendation in Decisions.

## R2. Authentication and privileges

- **Token format:** `USER@REALM!TOKENID=SECRET` for the provider's `api_token` (or
  `PROXMOX_VE_API_TOKEN`); on the wire an HTTP header
  `Authorization: PVEAPIToken=USER@REALM!TOKENID=UUID`. The secret is shown once at creation.
  API tokens need no CSRF value for POST/PUT/DELETE (Proxmox_VE_API). The API base is
  `https://<host>:8006/api2/json/`; the provider's endpoint is `https://<host>:8006/` without
  `/api2/json`.
- **Privilege separation** is on by default for new tokens: the token needs its own ACL entries and
  its effective rights are the intersection of the user's and the token's (User_Management). With
  `--privsep=0` the token has exactly its user's rights.
- **Commands** (from the provider's `docs/index.md`; the wiki shows no create-user or create-token
  command, so these come from the provider's documentation and are `(unverified)` against the
  `pveum` manual):

  ```text
  pveum user add opscrew@pve
  pveum role add OpsCrew -privs "<list below>"
  pveum aclmod /vms -user opscrew@pve -role OpsCrew        # or /pool/<pool>, narrower
  pveum user token add opscrew@pve opscrew --privsep=0
  ```
  Prefer a dedicated user on the `pve` realm, never `root@pam`: some operations (RNG, CPU
  architecture, bind mounts, certain passthrough) fail under tokens anyway, and OpsCrew needs
  none of them.
- **Privileges** (names from the User_Management and API viewer text; where the path is the
  "where" the ACL goes):
  - Clone: `VM.Clone` on the template (`/vms/<id>`), `VM.Allocate` on the new VM or its pool,
    `Datastore.AllocateSpace` on every storage used, `SDN.Use` on every bridge or vnet used (the
    API viewer's own clone text; `SDN.Audit` or `SDN.Use` also keeps bridges visible to the
    provider, `docs/index.md`).
  - Configure the clone: `VM.Config.CPU`, `VM.Config.Memory`, `VM.Config.Disk`,
    `VM.Config.Network`, `VM.Config.Cloudinit` (the config PUT checks `VM.Config.Cloudinit` for
    cloud-init options per the API viewer), `VM.Config.Options` for everything else, `VM.Audit`
    to read.
  - Power: `VM.PowerMgmt`. Console is not needed.
  - Guest agent address read: the API viewer's `agent/network-get-interfaces` checks
    `VM.GuestAgent.Unrestricted` (a newer, finer privilege family `VM.GuestAgent.Audit/FileRead/
    FileSystemMgmt/...` exists; whether `.Audit` alone suffices on 9.x is `(unverified)`).
  - Firewall: the VM firewall rules endpoint checks `VM.Config.Network`; the VM firewall
    options endpoint's check was not readable from the extract (`(unverified)`; the provider's
    firewall sample needs the VM-level options and rules).
  - Snapshots: `VM.Snapshot` (create/delete) and `VM.Snapshot.Rollback`; the rollback endpoint
    checks `VM.Snapshot`; the create endpoint's check could not be read cleanly from the viewer
    (`(unverified)`).
  - Destroy: `VM.Allocate`.
  - Template listing and datastore discovery: `Datastore.Audit`, `Sys.Audit` (node status),
    `Pool.Audit` when a pool is used.
  - Download of the cloud image by the provider (if OpsCrew ever does it): `Datastore.AllocateTemplate`,
    `Sys.Audit`, `Sys.Modify` (download_file docs). `Sys.Modify` is broad; so OpsCrew should not
    request it (R3).
  - The provider's own sample role is flagged by its docs as "likely too permissive for most use
    cases"; OpsCrew documents its own smaller list and confirms it in the live pass.
- **Scope of the ACL:** Proxmox ACLs apply to paths. Giving the role on `/pool/<opscrew-pool>`
  plus `/vms/<template>` and the storages and bridge confines OpsCrew to its own pool. Creating
  and requiring a pool costs the user one `pveum pool add` and `Pool.Allocate` is not needed if the
  user creates it; this is the least-privilege shape. `(unverified)`: whether a clone into a pool
  needs `VM.Allocate` on the pool path only (the API viewer text says "or on the VM pool").

## R3. The cloud-init template

- **How a user makes it** (Cloud-Init_Support, current page; the example there names an older
  Ubuntu release, the pattern is the same for `noble`):

  ```text
  wget https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img
  qm create 9000 --memory 2048 --net0 virtio,bridge=vmbr0 --scsihw virtio-scsi-pci
  qm set 9000 --scsi0 local-lvm:0,import-from=/path/to/noble-server-cloudimg-amd64.img
  qm set 9000 --ide2 local-lvm:cloudinit
  qm set 9000 --boot order=scsi0
  qm set 9000 --serial0 socket --vga serial0
  qm template 9000
  ```
  The wiki says Ubuntu cloud images need `virtio-scsi-pci`. The older `qm importdisk` is replaced
  by `import-from` on the disk. The wiki says nothing about the QEMU guest agent; the guest has to
  install `qemu-guest-agent` itself (the provider's docs say cloud images usually lack it), and
  the template needs `qm set 9000 --agent enabled=1` for Proxmox to use it (the qm chapter says
  the agent option must be on in the VM config, and the agent running in the guest).
  Ubuntu's own page for noble image locations was not fetched here: the URL above follows the
  official cloud-images layout, and the provider's own example uses the same URL
  (`.../noble/current/noble-server-cloudimg-amd64.img`).
- **What OpsCrew can require vs create:**
  - Require: a template VM id the user names (or a name the connector finds: template flag true,
    a tag such as `opscrew-template`), on the chosen node, with the cloud-init drive and the
    storage layout above. The connector checks it is a template, has a cloud-init drive, and
    reports plainly when not.
  - Create: the provider can download the image (`proxmox_virtual_environment_download_file`,
    `content_type = "import"`, `url`, `file_name` ending `.qcow2`, optional `checksum` with
    `checksum_algorithm`; no SSH) and a VM can be built from it with `disk { import_from =
    "<datastore>:import/<file>" }`. It needs the storage to allow the `import` content type
    (off by default, Datacenter > Storage), and privileges `Datastore.AllocateTemplate`,
    `Sys.Audit`, `Sys.Modify`. The resource is deprecated in favour of an experimental new name.
    So creating the template is more privileges, a deprecated resource and an in-place build
    that must then be converted to a template (the API has `template` as a VM flag; the provider
    VM resource has `template = true`, but an apply that converts a VM is not a clean
    declarative step).
  - So: **require** a prepared template in the first version, give the user the exact commands
    (above) in the guide and in an interview/preflight message, and consider creating it later.
- Cloud-init changes on a clone are applied at the first boot; `initialization` writes the
  cloud-init drive. If a later apply changes it, the VM needs a reboot to pick it up
  (`(unverified)` against the Proxmox docs for 9.x, a well-known behaviour; to confirm live).

## R4. Networking and the address

- **How the VM gets its IP:** the VM's NIC sits on a Proxmox bridge (default `vmbr0`) that
  usually bridges to the node's LAN, so the address is whatever that network offers.
  - **Static:** `initialization.ip_config.ipv4 { address = "<cidr>", gateway = "<gw>" }`
    (`qm set --ipconfig0 ip=<cidr>,gw=<gw>`). OpsCrew knows the address because it chose it.
    It needs the user to give a free address and a gateway (Proxmox does not allocate addresses).
  - **DHCP:** `address = "dhcp"`; with cloud-init on and no address set, IPv4 defaults to DHCP
    (Cloud-Init_Support). Then the address is only known from the guest.
- **How OpsCrew learns the address:** with DHCP, the guest agent: provider
  `agent { enabled = true }` (and the attribute `ipv4_addresses`), or the connector's
  `GET .../agent/network-get-interfaces` (privilege `VM.GuestAgent.Unrestricted` per the viewer).
  So **the agent is required for DHCP** and the template must have it installed (a template
  without it never reports: `agent.timeout` default 15 minutes is a long hang; set a short one
  and `wait_for_ip`). With a static address no agent is needed. The guest agent can be installed
  at first boot by cloud-init only if user-data is delivered (R1), so a template with the agent
  already in it is the dependable way.
- **The reality:** Proxmox hosts sit on a LAN: a home line, a rack with a private range, or a
  data center with a public subnet routed to a bridge (a hosting company's dedicated server is the
  third case, with public addresses from the host's subnet). OpsCrew cannot assume the VM's
  address is reachable from the internet or from where OpsCrew runs. Three shapes:
  1. **Public address on the VM** (a routed subnet or the bridge on a public network): this is
     an ordinary server for OpsCrew: public IPv4/IPv6, SSH from the deployer's address, the
     existing public-server path.
  2. **LAN address behind a router (home or office):** the VM is "own server at home". ADR 0033
     (feature 029) serves an own server at the home's address, with the router's forwards, an
     address updater and an outside check; its D1 marks the target `target.home` on an
     `own` server. A VM OpsCrew created is, after creation, exactly such an own server.
  3. **LAN address, no inbound at all (CGNAT, no router access, a corporate network):**
     the Cloudflare Tunnel path (009): the server dials out, the site comes through the tunnel,
     and SSH is through Cloudflare Access. Nothing about the Proxmox layer changes.
- **Mapping and recommendation:** the Proxmox provider's job ends at "a VM with a known address and
  a deploy key": after that the plan hands the VM to the existing **own-server flow** (host plan,
  ADR 0011) with the access kind the user's network allows: public, home (ADR 0033) or tunnel.
  The provider declares nothing new about ingress. The interview asks which of the three the
  Proxmox network is. SSH reachability from where OpsCrew runs is the real constraint:
  OpsCrew running on a laptop on the same LAN reaches the VM; OpsCrew in a cloud runner does not,
  so for LAN-only VMs the plan requires a runner or host on the LAN (as ADR 0033 D7 does for
  home deploys: "deploys use the server's runner (or a runner machine on the LAN)").
  Whether the Proxmox API itself is reachable from where OpsCrew runs is the same question,
  and the first thing the preflight checks.

## R5. Firewall

- **Datacenter level:** disabled by default ("The firewall is completely disabled by default, so
  you need to set the enable option here"; cluster `[OPTIONS] enable` defaults to 0).
- **VM level:** two switches, both required: the VM's firewall `enable` (default 0) in
  `/etc/pve/firewall/<VMID>.fw`, and the per-interface firewall flag on each virtual NIC (the
  provider's `network_device { firewall = true }`, default false). When the firewall is on,
  traffic to hosts is blocked by default except the always-allowed management items
  (8006 and 22 from the management IP set, loopback, established connections, cluster ports).
  Whether the VM's default input policy is DROP: the provider docs say `input_policy` defaults to
  `DROP` on the options resource and the cluster resource; the Proxmox chapter does not state a
  default itself (the extract only illustrated `IN DROP`): treat the effective default as DROP
  but set it explicitly.
- **Provider resources:**
  - `proxmox_virtual_environment_cluster_firewall`: `enabled`, `input_policy`, `output_policy`,
    `forward_policy`. "Should be used only once per cluster." It changes the user's whole
    cluster: **OpsCrew must never manage it.**
  - `proxmox_virtual_environment_firewall_options` (VM level): `enabled` (default false),
    `input_policy` (DROP), `output_policy` (ACCEPT), `dhcp`, `ndp`, `radv`, `macfilter`,
    `ipfilter`, `log_level_in/out`.
  - `proxmox_virtual_environment_firewall_rules` (cluster, node, VM or container level): `rule { type
    ("in"/"out"), action, proto, dport, source, dest, comment, log, iface, security_group }`. The
    docs warn: before creating it for a VM, check no rules exist there; import first.
- **A consequence that matters:** with the datacenter firewall **off** the VM-level rules do
  nothing (the wiki: both switches are needed). Turning the datacenter firewall on is a change to
  the user's whole hypervisor and could cut off the admin (the always-allowed management rules
  cover 8006/22 only from the management IP set). OpsCrew must not enable it unprompted.
  So the plan, as for a firewall that cannot be managed (ADR 0029 D8), has two layers:
  1. In the VM, an OS firewall from the shared host setup (nftables, the home path already has the
     `inet opscrew` table and the revert timer): always on, always OpsCrew's.
  2. The Proxmox VM firewall as defence in depth, **only if the datacenter firewall is already
     on** (read from the API); otherwise OpsCrew says plainly that the hypervisor-level firewall is
     off, shows the one command to turn it on, and does not claim it as the protection.
  The `firewallResourceType` of the definition would be
  `proxmox_virtual_environment_firewall_rules`; with a shared-resource problem (existing
  rules, import-first) `connectorFirewall` (ADR 0029 D8, `terraform_data.firewall`) is the safer
  seam: the connector reads the current rules and replaces only OpsCrew's, marked by a comment.
  Decision in D5.

## R6. Snapshots and backups

- **VM snapshots** (qm chapter): `qm snapshot` stores the VM's configuration at that time in a
  snapshot section of the same config file, with parent/child links and `snaptime`; `vmstate`
  optionally saves the RAM; `qm rollback` restores, and a rollback with RAM sets the clock via the
  guest agent if it is enabled. Which storages support them: the storage chapter's table has the
  snapshot column: ZFS, Ceph RBD, LVM-thin and others with native snapshots, and file-based
  storage (directory, NFS, CIFS) with qcow2 (a footnote: "On file based storages, snapshots are
  possible with the qcow2 format"). Plain LVM (thick) has no snapshots. (The exact support row for
  each type was read only partly; verify `Datastore` capabilities live.)
  - **A snapshot lives with the VM on the same storage.** It is a rollback point, not a backup:
    losing the disk or the VM (destroy, or `purge` of its config) loses them. In ADR 0029's
    offering terms: `snapshots: included`-like (no per-GB price), `serverSnapshotsOutliveServer:
    false`, `providerBackups` depends on vzdump below.
- **vzdump** (`POST /nodes/{node}/vzdump`, `vzdump` manual): backs up a VM to a configured backup
  storage in `snapshot`, `suspend` or `stop` mode (default snapshot: live, without stopping).
  The vzdump call needs `/nodes/<node>` `Sys.Modify` per the viewer (broad) plus backup rights on
  the storage (`Datastore.AllocateSpace` and the backup-specific `VM.Backup` privilege: the
  name `VM.Backup` is a known privilege but its use here is `(unverified)` against the fetched
  text). Backups outside the node (a Proxmox Backup Server, NFS) survive the VM; a restore drill
  from them is a `qmrestore` into a new VM id (not covered in the pages read).
- **Provider:** the provider has a `proxmox_virtual_environment_backup_job` (scheduled jobs; seen in
  the docs listing) but no resource for a one-off snapshot of a VM `(unverified)`: the listing of
  `docs/resources` showed no snapshot resource. Snapshots are taken by the connector through the
  API: `POST /nodes/{node}/qemu/{vmid}/snapshot`, `GET` the same, `DELETE .../snapshot/{snapname}`,
  `POST .../snapshot/{snapname}/rollback` (all four present in the API viewer).
- **For OpsCrew's snapshot features** (034 restore drill; ADR 0034 restore drill: "only the latest
  snapshot into a throwaway copy with no outside network"): the connector's snapshot create/list/
  delete/rollback map straight to the four calls. The drill's "throwaway copy" can be
  `POST .../clone` of the snapshot (a clone from a snapshot: `snapname` parameter on clone
  `(unverified)`), with the new VM's NIC left unconnected (`link_down`) or on an isolated bridge,
  and removed afterwards. That works only on a node with storage that supports it; the feature
  states so. For durable backups OpsCrew's own encrypted off-site snapshot path (the shared one)
  stays the default; vzdump to a user-chosen storage is an option, not the foundation.

## R7. TLS

- **What Proxmox presents:** "Each Proxmox VE cluster creates by default its own (self-signed)
  Certificate Authority"; the node certificate at `/etc/pve/nodes/<node>/pve-ssl.pem` is signed by
  that CA "and therefore not automatically trusted" (Certificate_Management). The CA file is
  `/etc/pve/pve-root-ca.pem`; there is no API or web endpoint to download it. ACME (Let's
  Encrypt, http-01 or dns-01) and a custom certificate are supported and renew automatically.
  `pvenode cert info` prints the node's certificates (the manual page extract did not show whether
  it prints a SHA-256 fingerprint; the web interface's certificate view shows it: `(unverified)`).
- **The provider:** `insecure` defaults to `false` and the docs say "only set `insecure = true` in
  development environments"; `min_tls` defaults to 1.3. The provider has no documented fingerprint
  pin option (none seen in the `docs/index.md` extract: `(unverified)`, a search of the
  configuration section found only `insecure` and `min_tls`). With a self-signed CA, a default
  `tofu apply` fails verification.
- **Options for OpsCrew:**
  1. `insecure = true` always: simplest, and unsafe: the API token is sent to whoever answers.
     On a LAN this is usually acceptable, but OpsCrew's standing rule is never to ship a
     credential to an unverified peer by default.
  2. **Trust the cluster CA:** the user supplies the CA PEM (copied from the node by them) or the
     connector learns the leaf certificate's SHA-256 fingerprint on first contact and the user
     confirms it (trust on first use with a visible fingerprint); OpsCrew stores the pinned
     fingerprint (not a secret) in `opscrew/` config. The connector (OpsCrew's own `fetch` with a
     pinned verifier, injected as everything is) checks every connection against it. Whether
     Proxmox's node certificate regeneration (on a node rename, or ACME renewal) changes the
     leaf and so breaks the pin: yes for ACME renewals every ~60 days if the pin is on the leaf;
     pinning the CA (`pve-root-ca.pem`) survives leaf renewals when the default CA is used.
  3. A publicly trusted certificate (ACME): no pinning needed: the preferred setup when the
     user already has one.
  The provider side: OpenTofu's `proxmox` provider runs inside the engine, where OpsCrew
  cannot inject a verifier. Options: (a) put the CA into the engine's trusted store for the
  run through `SSL_CERT_FILE` pointing at a file holding the user's CA (Go honours it on Linux
  and macOS; on Windows Go uses the system store and ignores it: `(unverified)` for the provider
  build, a live check); (b) `insecure = true` set by OpsCrew only after its own connector has
  verified the pin in the same run and the endpoint is unchanged (the check and the apply then
  talk to the pinned peer; not airtight, a time-of-check gap, and plainly said in the plan).
- **Safe default (D7):** verify by default; for a self-signed cluster require the user's CA file
  or an explicit "pin this fingerprint" confirmation, which the preflight displays; refuse
  `insecure` without that choice, and write which one is in effect into the plan text the
  approval hashes.

## R8. What does not fit ADR 0029, and how to represent it

ADR 0029's definition assumes a provider with an account, regions, a price list, account-level server
types and images, a place to hold SSH keys, and its own firewalls and snapshots with prices. A
Proxmox node has none of the first four: the user's own hardware, no price, no region, nothing to
list at account level except what the node's resources say.

| 029's concept | In Proxmox | Representation |
| --- | --- | --- |
| Location / region | A **node** (cluster member), plus optionally a bridge/VLAN and a storage | `location` = node name, discovered live from `GET /nodes`; the declaration holds no static list. Coordinates: none (the registry's region keys: `region` of the offering is `any`/custom; the definition needs one allowed value: the user's choice of OpsCrew region at interview, because latency/data-residency prompts still make sense: or a fixed `eu-central` placeholder with `regionsAreUserChosen`). The exact field in the contract is for the plan, not research |
| Server type | cores, memory, disk | `serverType` = a **size tag** `c<cores>-m<GiB>-d<GiB>` (e.g. `c2-m4-d40`): the module parses it; a short fixed ladder (S 1 core 2 GiB 20 GiB; M 2/4/40; L 4/8/80; XL 8/16/160) given as static types, plus "custom" accepted by the same pattern. Free-form sizes would conflict with the registry's validation if types must be a list, so the ladder is the default, each marked with `monthly: 0` |
| Price | none | `currency` n/a; price fields `0` with a flag that prices are "your hardware"; cost estimates say "no price, uses your own capacity", and OpsCrew's cost ledger records 0. `samples` use the same ladder. (The contract's exact way to say "no price" must be checked against 063's `static-prices.ts` and the registry's validator at plan time: `(unverified)`.) |
| Image | `defaultImage` | the **template**: `defaultImage` = "Ubuntu 24.04 cloud-init template" and the definition's module argument `template_vm_id` (a root variable fed from the user's config like ADR 0029 D11 variables) |
| Credentials | endpoint + token | variables `PROXMOX_VE_ENDPOINT`, `PROXMOX_VE_API_TOKEN` (the provider's own names), prefix `PROXMOX`; redaction pattern for the token's trailing UUID (`<user>@<realm>!<id>=<uuid>`) and a sample template; `credentials` also needs the CA/fingerprint (not secret) |
| Delete protection | none at VM level other than the `protection` option (`qm set --protection 1`) | `protection` is a real VM option (blocks remove and disk deletion); use it in the module for the app VM `(unverified: provider support for `protection` and whether the destroy must unset it)` |
| SSH key store | none at account level | the key goes into the clone's cloud-init (`user_account.keys`): no key resource to create or remove |
| Firewall | VM-level, only if the datacenter firewall is on | R5: connector firewall (D8) |
| Snapshots | included, no price, on the VM's storage | R6: `snapshots: included`, `snapshotsOutliveServer: false` |
| Resize | CPU/memory/disk growth via config, disk only grows | `resize` allowed up; disk shrink never |
| Removal | the VM is deleted (`DELETE /nodes/{node}/qemu/{vmid}`) | normal deletion by Terraform; `purge` of backup-job and replication entries is the VM resource's `purge_on_destroy`, default true |
| Billing | none | `billing: none`-like (check the contract's allowed values); "setup fee" no |

`findAppServers` (finding the app's servers after a rebuild): tags. A Proxmox VM has a `tags`
list (provider `tags`, `proxmox_vm` documents `tags`), so `opscrew-app-<app>` is the marker; this
matches how other providers label. A resource pool is the second way and also gives the ACL scope
(R2).

---

## R9. Open items for the live pass (unverified without a Proxmox host)

1. The OpenTofu registry address and that `bpg/proxmox` 0.125.1 installs under `tofu init`.
2. Whether `proxmox_cloudinit_bootstrap` is stable in 0.125.1 and works on a clone of a
   cloud-init template (the replace-the-drive requirement), versus `user_account` only.
3. The minimal privilege list: exactly which of `VM.Config.*`, `VM.GuestAgent.*`, `VM.Snapshot`,
   `VM.Backup`, `Datastore.*`, `SDN.Use`, `Pool.*` each OpsCrew call needs on 9.x, with the
   token's privilege separation on or off.
4. The create-snapshot and firewall-options permission checks (the API viewer extract was
   ambiguous), and `pveum` token/user/role command flags against the `pveum` manual.
5. Whether `protection` can be set by the provider and what a destroy needs.
6. Whether the provider offers a fingerprint pin, and whether `SSL_CERT_FILE` is honoured by it.
7. A clone from a snapshot (`snapname` on clone) for the restore drill, with an unconnected NIC.
8. Cloud-init drive changes need a reboot on a running clone.
9. Behaviour of the provider's clone when the template's disk is larger than the requested
   `size`, and of `import_from` for disks in the same apply.
10. The datacenter firewall's default state on a fresh install (the docs say disabled) and what
    turning it on does to the admin's existing access.
11. Reading the datacenter firewall's state (`GET /cluster/firewall/options`, which the preflight
    and every firewall sync do) needs `Sys.Audit` on `/`, which the OpsCrew role's grants on the
    pool, template, storage and bridge don't give. The preflight asks for
    `pveum aclmod / -user opscrew@pve -role PVEAuditor -propagate 0`; confirm that this grant is
    enough, that without propagation it gives nothing below `/`, and add it to the guide's commands.

---

## Decisions

1. **Provider route (R1):** the `bpg/proxmox` provider (MPL-2.0, v0.125.1, OpenTofu-published) with
   the stable `proxmox_virtual_environment_vm`, pinned to an exact version in the module,
   re-checked at each bump (names are moving; `proxmox_vm` is explicitly not for production). Reason:
   no other maintained provider; MPL-2.0 is fine; the alternative (OpsCrew's own connector doing
   everything) loses the plan hash over the VM.
2. **User-data without SSH (R1):** do **not** use the provider's `ssh` block or snippets. The
   module sets the deploy key and the network through `initialization.user_account` and
   `ip_config` (no snippet, no node SSH, no sudo on the node). The shared first-boot cloud-config
   is not delivered through Proxmox; the host-setup plan (009 / ADR 0011 path, which already
   exists) does that work over SSH after first boot. `proxmox_cloudinit_bootstrap` stays an option
   for later, once it is proven stable. Reason: node SSH plus passwordless sudo on a hypervisor
   is the biggest trust ask in the whole feature and the plan does not need it.
3. **Authentication (R2):** a dedicated `opscrew@pve` user, a custom `OpsCrew` role of the listed
   privileges (no `Sys.Modify`, no `Pool.Allocate`), granted on a **resource pool** (plus the
   template, the storages and the bridge), and an API token with privilege separation **off**
   (`--privsep=0`) so the token needs no second ACL set (one set of rights to review). The guide
   shows the exact `pveum` commands; the exact privilege list is confirmed in the live pass.
   Never `root@pam`.
4. **Template (R3):** the user prepares an Ubuntu 24.04 cloud-image template once (commands in
   the guide, including `qemu-guest-agent` and `--agent enabled=1`); OpsCrew **requires** it and
   verifies it (template flag, cloud-init drive, agent option) in preflight. OpsCrew does not
   download or build it in the first version. Reason: building needs `Sys.Modify`, the `import`
   content type, a deprecated resource, and a convert-to-template step that is not declarative.
5. **Address and reachability (R4):** static address by default (the user gives a free address
   and gateway; no guest agent needed), DHCP optional and then the guest agent is required in the
   template and the module waits with a short bounded timeout. The provider ends at "VM + known
   address + deploy key"; ingress reuses what exists: a public address is an own-server target,
   a LAN behind a router is the home path (ADR 0033), and no inbound is the Cloudflare Tunnel path
   (009). The interview asks which. Reason: nothing new to build for ingress, and honest about the
   NAT reality.
6. **Firewall (R5):** the shared in-VM nftables firewall is the guaranteed layer. The Proxmox
   VM firewall is applied by a **connector** (ADR 0029 D8, `terraform_data.firewall` plus
   `firewalls.sync`) only when the datacenter firewall is already on, replacing only
   OpsCrew-commented rules; OpsCrew **never** enables or edits the cluster or node firewall.
   When it is off, the plan says so plainly and shows the one command, without presenting it as
   protection. Reason: the datacenter switch changes the user's whole hypervisor.
7. **TLS (R7):** verify by default. For a self-signed cluster the user gives the cluster CA (or
   confirms a displayed SHA-256 fingerprint on first contact, trust-on-first-use), stored in
   OpsCrew's config (public data, not a secret); the connector verifies against it; for the
   provider run, hand the engine the CA through `SSL_CERT_FILE` (checked in the live pass), and
   fall back to `insecure = true` only for that run, after the connector verified the pin, and
   written into the approved plan. Never default to `insecure`. Pin the CA, not the leaf, unless
   the user has ACME or a custom certificate (then ordinary verification).
8. **Snapshots and backups (R6):** snapshots through the connector (`qm snapshot` API calls:
   create, list, delete, rollback), offered only on storage that supports them and described as
   rollback points that live and die with the VM (`snapshotsOutliveServer: false`, no price). The
   restore drill clones to an unconnected throwaway VM and removes it. Durable backups stay
   OpsCrew's own encrypted off-site snapshots; vzdump is not used in the first version (it needs
   node-level rights).
9. **Contract fit (R8):** `location` = the node (discovered live, not a static list), `server
   type` = a fixed ladder of cores/memory/disk sizes plus the same `c<cores>-m<GiB>-d<GiB>`
   pattern, all with price 0 and a "your own hardware" cost text, `defaultImage` = the template
   (its VM id a module variable), credentials `PROXMOX_VE_ENDPOINT` and `PROXMOX_VE_API_TOKEN`
   with a redaction pattern for the token, servers found by the tag `opscrew-app-<app>`. The
   shared contract changes (a "no price" billing value, a user-discovered location list, a
   non-secret credential like the CA) are a shared-file change: per AGENTS.md they go through an
   issue to the core's lead first, and the smallest amendment is preferred over a new seam.
10. **Scope guard:** first version creates, sizes, firewalls, snapshots, rolls back and removes a
    single-node VM. Not in it: clusters with HA or migration, LXC containers (a container shares
    the host kernel; OpsCrew's host setup assumes a full VM), template building, vzdump, and
    managing any cluster- or node-level setting.
