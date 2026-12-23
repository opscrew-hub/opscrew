# Deploy to Proxmox VE

OpsCrew can create your app's server as a VM on your own [Proxmox VE](https://www.proxmox.com/)
node, cloned from a template you make once. OpsCrew creates the VM through a plan you approve by
its hash, then sets it up as [a server you own](own-server.md), over SSH, with a second plan you
approve. You get the same result as on a server you already have: a hardened server, the app
deployed from [GitHub](https://github.com/) with TLS, health checks and rollback, snapshots, and the
`verify`, `secure` and `drift` checks.

**What OpsCrew reaches:** your node's API at `PROXMOX_VE_ENDPOINT` and the VM over SSH. Through the
API it changes only the VMs in the `opscrew` pool, their snapshots and their VM firewall. It also
reads the template, the storage, the node's status, the token's rights and whether the datacenter
firewall is on.

## When to choose Proxmox VE

- **Your own hardware:** a server at home, in your office, or a rented dedicated server that runs
  Proxmox VE 8 or 9. Sizes carry no price: the VM uses your own capacity.
- **Your own network:** the VM gets an address on your network, and you choose how visitors reach
  it (see [The three network shapes](#the-three-network-shapes)).
- **A single node:** OpsCrew creates one VM on the node that holds your template. Clusters with HA
  or migration, containers (LXC), and any cluster- or node-wide setting are outside what it does.
- **Not tested on a real Proxmox VE node yet.** OpsCrew's Proxmox VE support is tested against
  fakes of Proxmox VE's API, of the OpenTofu or Terraform run, and of SSH to the VM. Where something
  below waits on a first run on a real node, it says so.

## The template

OpsCrew never builds the template: you make it once, on the node, as `root` in its shell. It is
Ubuntu 24.04's cloud image with a cloud-init drive. Change `9000`, `local-lvm` and `vmbr0` to a free
VM id, your storage and your bridge:

```bash
cd /root
wget https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img
qm create 9000 --name opscrew-ubuntu-2404 --memory 2048 --cores 2 \
  --net0 virtio,bridge=vmbr0 --scsihw virtio-scsi-pci
qm set 9000 --scsi0 local-lvm:0,import-from=/root/noble-server-cloudimg-amd64.img
qm set 9000 --ide2 local-lvm:cloudinit
qm set 9000 --boot order=scsi0
qm set 9000 --serial0 socket --vga serial0
qm set 9000 --agent enabled=1
qm set 9000 --tags opscrew-template
qm template 9000
```

- **The name:** OpsCrew looks for a template named `opscrew-ubuntu-2404` and tagged
  `opscrew-template`, exactly one of them. A plan can name another template by its name.
- **The storage:** the VM's disk is on the template's storage. For snapshots, use storage that has
  them: LVM-thin, ZFS, Ceph RBD, or a directory with the qcow2 format. Plain LVM has none.
- **For DHCP only, the guest agent:** with a static address (the default), skip this. With DHCP,
  OpsCrew learns the VM's address from the QEMU guest agent, which Ubuntu's cloud image lacks. Add it
  to the image before the `qm set 9000 --scsi0` line above:

  ```bash
  apt install libguestfs-tools
  virt-customize -a noble-server-cloudimg-amd64.img --install qemu-guest-agent
  ```

  This step is not yet confirmed on a real node.

`npx opscrew init` checks the template before any plan: the template flag, the cloud-init drive,
the agent option with DHCP, and that the size's disk is not smaller than the template's.

## API token

OpsCrew uses its own user, role and API token on the node, never `root@pam` (it refuses a
`root@pam` token). The role has only what OpsCrew needs, without `Sys.Modify` or `Pool.Allocate`,
and is granted on the `opscrew` pool, the template, the storage, the bridge and the node. Run these
as `root` on the node, with your template's id, storage, bridge and node name:

```bash
pveum pool add opscrew
pveum user add opscrew@pve
pveum role add OpsCrew -privs "VM.Allocate VM.Audit VM.Config.CPU VM.Config.Memory VM.Config.Disk VM.Config.Network VM.Config.Cloudinit VM.Config.Options VM.PowerMgmt VM.Snapshot VM.Snapshot.Rollback Pool.Audit VM.GuestAgent.Unrestricted VM.Clone Datastore.AllocateSpace Datastore.Audit SDN.Use SDN.Audit Sys.Audit"
pveum aclmod /pool/opscrew -user opscrew@pve -role OpsCrew
pveum aclmod /vms/9000 -user opscrew@pve -role OpsCrew
pveum aclmod /storage/local-lvm -user opscrew@pve -role OpsCrew
pveum aclmod /sdn/zones/localnetwork/vmbr0 -user opscrew@pve -role OpsCrew
pveum aclmod /nodes/<node> -user opscrew@pve -role OpsCrew
pveum aclmod / -user opscrew@pve -role PVEAuditor -propagate 0
pveum user token add opscrew@pve opscrew --privsep 0
```

- **Reading the datacenter firewall:** the grant on `/` uses Proxmox VE's built-in read-only
  `PVEAuditor` role, without propagation. It lets OpsCrew read whether the datacenter firewall is on,
  and nothing below `/`.
- **The token:** the last command prints the secret once. With privilege separation off
  (`--privsep 0`), the token has exactly its user's rights, so there is one set of rights to
  review.
- **Not yet confirmed on a real node:** the exact privilege list and these `pveum` flags. Until
  they are, `npx opscrew init` reads the token's rights on each path and names any privilege that
  is missing, with the `pveum` line that grants it.

Set both variables where OpsCrew runs:

| Variable | Value |
|---|---|
| `PROXMOX_VE_ENDPOINT` | The node's address, `https://<host>:8006` |
| `PROXMOX_VE_API_TOKEN` | `opscrew@pve!opscrew=<secret>` |

```bash
export PROXMOX_VE_ENDPOINT=https://pve.example.com:8006
export PROXMOX_VE_API_TOKEN=opscrew@pve!opscrew=…
```

OpsCrew masks the token in every log, error, audit entry and report, and never writes it to a file
or to the infrastructure state. `npx opscrew scan` warns if a Proxmox VE token is in your app's
files.

## TLS

OpsCrew always checks the node's certificate, and so does the Terraform provider that creates the
VM. Proxmox VE's own certificate is signed by the cluster's own authority, which no computer trusts
by default, so choose one of these:

1. **A publicly trusted certificate (recommended):** turn on ACME (Let's Encrypt) for the node in
   its web interface, under the node → System → Certificates. Nothing more to do: OpsCrew and the
   Terraform provider trust it as any website's.
2. **Trust the cluster's authority on this computer:** copy `/etc/pve/pve-root-ca.pem` from the
   node, then:
   - **OpsCrew's own calls:** set `PROXMOX_VE_CA_FILE` to the file's path. OpsCrew then trusts only
     that authority for the node, no public one.
   - **The Terraform provider:** it uses the computer's trusted authorities, so add the file there:
     on Ubuntu or Debian, copy it to `/usr/local/share/ca-certificates/pve-root-ca.crt` and run
     `sudo update-ca-certificates`; on macOS, `sudo security add-trusted-cert -d -r trustRoot -k
     /Library/Keychains/System.keychain pve-root-ca.pem`; on Windows, `certutil -addstore -f Root
     pve-root-ca.pem` in an administrator's terminal. On Linux, setting `SSL_CERT_FILE` to the file
     for the engine's run alone also works. Not yet confirmed on a real node: that the Terraform
     provider uses these trusted authorities, and that `SSL_CERT_FILE` works.
   - **What this trust grants:** this computer then trusts every certificate the cluster's authority
     signs, for any name. Anyone with root on a node of the cluster can sign one. Do it only on a
     computer that works with your own cluster.

OpsCrew never skips the check: it stops when `PROXMOX_VE_INSECURE` is set to anything but `false`
or `0`, since the engine would pass it on to the Terraform provider. The provision summary names the
trust in effect and, with `PROXMOX_VE_CA_FILE`, the authority's SHA-256 fingerprint.

## The three network shapes

The VM's address is on your node's network. `npx opscrew interview` asks how visitors reach it, and
OpsCrew sets the VM up as a server you own with that access:

| Your network | How visitors reach the VM | Where OpsCrew runs |
|---|---|---|
| The VM has a public address (a routed subnet, or a rented server's bridge) | Directly, as [a server you own](own-server.md#how-visitors-reach-your-server) | Anywhere that reaches the VM over SSH |
| A home or office network behind a router you control | Through the router's forwards, as [a server at home](home-hosting.md) | A computer on the same network |
| No way in (carrier-grade NAT, no router access) | Through [the Cloudflare Tunnel](own-server.md#the-cloudflare-tunnel) | A computer on the same network |

- **Static address (the default):** give a free address with its prefix (`192.0.2.10/24`) and the
  gateway. Proxmox VE hands out no addresses itself.
- **DHCP:** OpsCrew waits up to five minutes for the guest agent to report the address; the
  template needs the agent (see [The template](#the-template)). If the VM's lease changes later,
  run `npx opscrew provision` again: it reads the new address from the guest agent, and the VM must
  present the host key OpsCrew pinned. Until then, `status`, `logs` and the other commands use the
  address provision recorded. A DHCP reservation for the VM avoids all of this.
- **Your key:** the interview asks for your private key's path, or `agent`. The VM gets its public
  half when it is created, from the `.pub` file beside the key, or from the key file itself when it
  is a PuTTY key file (`.ppk`) without a passphrase.
- **Reaching it:** after creating the VM, OpsCrew waits for SSH from the computer it runs on and
  pins the VM's host key on first contact. If the VM is on a private network, run OpsCrew, or a
  [self-hosted runner](runners.md), on a computer in that network.

## Sizes

| Size | Cores | Memory | Disk |
|---|---|---|---|
| `c1-m2-d20` | 1 | 2 GiB | 20 GiB |
| `c2-m4-d40` | 2 | 4 GiB | 40 GiB |
| `c4-m8-d80` | 4 | 8 GiB | 80 GiB |
| `c8-m16-d160` | 8 | 16 GiB | 160 GiB |

Any other size of the same form works too, `c<cores>-m<GiB>-d<GiB>` (1 to 128 cores, 1 to 1024
GiB of memory, 10 to 16384 GiB of disk). Sizes carry no price: the cost is your own hardware.
Changing the size restarts the VM with its new cores and memory, about a minute offline; a disk only
grows, never shrinks, and the address stays the same.

## The firewall

- **Always:** the firewall OpsCrew's host plan sets up inside the VM, as on any server you own. It
  is the one that always applies.
- **The VM firewall, only with the datacenter firewall on:** Proxmox VE's VM firewall works only
  while the datacenter firewall is on, which it isn't by default. When it is on, OpsCrew sets the
  VM's own firewall after every apply (SSH from your allowed networks, the web ports, ICMP) and
  changes only the rules it marked `opscrew:`, leaving yours. When it is off, OpsCrew changes
  nothing there and says so, with the command to turn it on yourself:
  `pvesh set /cluster/firewall/options -enable 1`.
- **Never:** OpsCrew never changes the datacenter firewall or a node's firewall. Turning the
  datacenter firewall on changes your whole hypervisor, so it is your decision.

## Snapshots

`npx opscrew snapshot` takes, lists, deletes and rolls back the VM's snapshots (without its
memory), named `opscrew-<date>-<time>`. They are rollback points on the VM's own storage: they carry
no price, and they are deleted with the VM. For a copy that outlives the VM, turn on OpsCrew's
encrypted copy off the server (see [Snapshots](snapshots.md)). Deleting a snapshot and rolling back
ask for the typed confirmation that deletes need.

## Removing the app

`npx opscrew destroy` offers OpsCrew's off-server snapshot first, then deletes the VM with its disks
and snapshots through a plan you approve with `allowDestroy` and the VM's name typed, and removes
OpsCrew's rules from its VM firewall. The template, the `opscrew` pool, the storage, OpsCrew's user
and its token stay on your node: remove them with `pveum` when you no longer need them, and delete
the token in the node's web interface (Datacenter → Permissions → API Tokens).

## Runs on your own runner

Drift, `provision --plan-only` and apply for this target can also run on your own runner, which
has no `.opscrew/` folder, no SSH key file and no SSH agent. A run there needs, in this order:

1. **Its settings:** the runner secrets `OPSCREW_RECOVERY_KEY` (see
   [Secrets recovery](secrets-recovery.md)) and `PROXMOX_VE_*` (`PROXMOX_VE_ENDPOINT`,
   `PROXMOX_VE_API_TOKEN` and, if you use one, `PROXMOX_VE_CA_FILE`), and the variable
   `OPSCREW_ADMIN_SSH_PUBLIC_KEY`: the one line of the admin key's `.pub` file, such as
   `ssh-ed25519 AAAA… you@laptop`. It is a public key, so it can be a variable rather than a
   secret.
2. **The folder:** `npx opscrew secrets restore --from-env`, which rebuilds `.opscrew/` from the
   recovery copy committed in the repository: the server's record, the deploy key and the
   infrastructure state.
3. **The command itself.**

With `OPSCREW_ADMIN_SSH_PUBLIC_KEY` set, OpsCrew takes the admin key from it and reads neither the
SSH agent nor the key file. It must be exactly one OpenSSH public key line, of a type OpsCrew
accepts (`ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256`/`384`/`521`, or a security key's
`sk-ssh-ed25519@openssh.com` or `sk-ecdsa-sha2-nistp256@openssh.com`). Anything else stops the
command before anything changes, and the message never repeats the value.

A public repository without a committed recovery copy can't run there: step 2 has nothing to
restore from.

## Without OpsCrew

The Terraform code OpsCrew writes to `opscrew/infra/<env>/` runs without OpsCrew too, with the
`bpg/proxmox` provider. Set `PROXMOX_VE_ENDPOINT` and `PROXMOX_VE_API_TOKEN` as above; the provider
reads them from the environment. Set the VM's address, gateway and login key the same way, never in
a file: `TF_VAR_created_address` (`192.0.2.10/24`, or `dhcp`), `TF_VAR_created_gateway` (empty with
DHCP) and `TF_VAR_admin_ssh_public_key`.
