# Microsoft Azure

OpsCrew can deploy your application onto **Microsoft Azure managed services** via the official separately installed `@opscrew/provider-azure` plugin. Core OpsCrew stays lightweight for everyone else — install Azure support only when you need it.

## 1. Install the Azure plugin

```bash
opscrew plugin add azure
```

OpsCrew installs the pinned official `@opscrew/provider-azure` package into `~/.opscrew/plugins/azure` with `--ignore-scripts` and verifies its npm registry signatures and SLSA provenance before loading any code.

If you use Claude Code, you can also install the companion skill plugin `opscrew-azure@opscrew` from the OpsCrew marketplace.

## 2. Authenticate locally

Set your Azure subscription and either a short-lived access token or service principal credentials in your environment:

- `AZURE_SUBSCRIPTION_ID`
- `AZURE_ACCESS_TOKEN` (from `az account get-access-token --query accessToken -o tsv`), **or**
- `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET`

Deployments from GitHub Actions never use static Azure secrets: OpsCrew configures **keyless GitHub OIDC** (`azure/login` pinned at `v3.1.0` with a User-Assigned Managed Identity and `azurerm_federated_identity_credential` pinned to `repo:<owner>/<repo>:environment:<env>`).

## 3. Architecture presets

| Preset | Compute | Database | Cache | Edge | Cost traps avoided |
| --- | --- | --- | --- | --- | --- |
| `azure-lean` | Container Apps Consumption (`min_replicas: 0`) | PostgreSQL/MySQL Flexible Server `B_Standard_B1ms` (private VNet) | Azure Managed Redis `Balanced_B0` | Cloudflare or built-in TLS | No NAT Gateway (~$37/mo), no Front Door ($35/mo) |
| `azure-balanced` | Container Apps Consumption (`min_replicas: 1`) | Flexible Server `B_Standard_B2ms` (private VNet) | Azure Managed Redis `Balanced_B0` | Cloudflare or built-in TLS | No NAT Gateway (~$37/mo), no Front Door ($35/mo) |
| `azure-production-ha` | Zone-redundant Container Apps (`min_replicas: 2`) | Flexible Server `GP_Standard_D2ds_v5` zone-redundant HA | Azure Managed Redis `Balanced_B1` HA | Azure Front Door (or Cloudflare if pinned) | Explicit 90-day Log Analytics cap |

You can override any component before provisioning and see the exact monthly cost delta:

```bash
opscrew design --option azure-lean --set compute=app-service
opscrew design --option azure-balanced --set pins.noNat=true --set observability.logsRetentionDays=60
```

Supported compute kinds: `container-apps` (default), `app-service` (Linux B1/P0v3), and `vm-compose` (`Standard_B2ats_v2` bridge for VPS/Compose apps moving to Azure).

## 4. Guardrails & security checks

Every Azure plan is checked deterministically by `@opscrew/secops` before you are asked to approve it:

- **Strict GitHub OIDC:** Fails closed if `azurerm_federated_identity_credential` omits `https://token.actions.githubusercontent.com`, `api://AzureADTokenExchange`, or uses a wildcard `subject`.
- **Resource-group RBAC:** Refuses `Owner`, `User Access Administrator`, and subscription-wide `Contributor`.
- **No retiring Redis:** Blocks `azurerm_redis_cache` and provisions `azurerm_managed_redis`.
- **Private databases & storage:** Enforces `public_network_access_enabled = false` on Flexible Server and TLS 1.2+ / private blobs / `shared_access_key_enabled = false` on Storage Accounts.
- **No secrets in Terraform state:** Terraform creates only the `azurerm_key_vault` shell; secret values are written out-of-band via OpsCrew's Azure connector after plan-hash approval.
- **Explicit log retention:** Blocks Log Analytics workspaces without `retention_in_days` between `30` and `730`.
- **NSG checks:** Refuses inbound rules exposing ports `22`, `3306`, `5432`, `6379`, or `27017` to `Internet`, `*`, `0.0.0.0/0`, or `::/0`.

Guardrails cannot be disabled silently — relaxing one requires an explicit reason under `target.exceptions` in `opscrew/plan.yaml`.

## 5. Custom domains with Cloudflare

When your domain stays on Cloudflare (`dns.provider: cloudflare`), `npx opscrew provision` needs a
Cloudflare token that can edit DNS in the domain's zone (`CLOUDFLARE_API_TOKEN`). Without the token,
or when the token can't see the zone, it stops before it changes anything.

After the infrastructure apply, OpsCrew shows a **Cloudflare records plan** with the two records your
domain needs, both DNS only (not proxied):

- the `asuid.<domain>` TXT record, which Azure checks to confirm you own the domain (the plan names
  it but leaves its value out);
- the domain's `CNAME` to the app's Azure host name (the `app_fqdn` output). On VM + Compose,
  `app_fqdn` is the server's IP, so the record is an `A` record. At the zone apex, a Container App
  gets an `A` record to its environment's IP (the `static_ip` output), as Azure requires there.

OpsCrew writes them only after you approve that plan's hash. If anything in the zone changes between
the plan and your approval, it writes nothing. It changes only records it created itself. If another
record is already at one of these names, it stops and names that record. It never asks you to
delete mail or text records: a CNAME can't sit beside them, so for a name that has them (often
the zone apex), use a subdomain.

On Container Apps and App Service, Azure binds the domain only once both records are in DNS. So in the
same run, OpsCrew plans a second infrastructure change that binds the domain to the app and adds the
free managed certificate Azure issues and renews (`custom-domain.tf`). You approve it by its own hash.
At the zone apex, Azure validates that certificate over HTTP; on a subdomain, by its CNAME. Later runs
find both records in the zone with the values Azure gave, whoever wrote them, and keep the binding in
the first plan. When the domain goes, OpsCrew removes `custom-domain.tf` and says so, and the same
run's plan shows the binding's removal for your approval.
A run that replaces the Container Apps environment or the app (a region change, for example) can
fail its first apply on the binding, because the new app has no domain yet; the next run binds it again
on its own.

If your DNS isn't on Cloudflare, OpsCrew lists the records for you to create yourself. It can't tell a
root domain (`example.com`) from a subdomain there, so for a Container App it also lists the `A`
record to the environment's IP to create instead of the `CNAME` when the domain is the root. App
Service at a root domain needs an `A` record to the app's inbound IP address, which you create
outside Cloudflare yourself. Once the records are in place, turn on the binding with
`npx opscrew design --set compute.customDomain=true`.

In a script, run `npx opscrew provision --plan-only` first. After the first apply, it also prints the
Cloudflare records plan's hash, which you pass as one more `--approve`. `--yes` never approves it. The infrastructure plan is saved too: `--approve` with its hash applies exactly the plan you reviewed, without planning again. A hash whose plan was already applied plans afresh, and that new plan needs its own approval.
The domain's binding is planned only once the records are in DNS, so a script can't approve it in
the same run. That run applies the rest and saves the binding's plan, prints its hash, and stops
there. Run `npx opscrew provision --approve <that hash>` to bind the domain with exactly that plan.

`npx opscrew status` shows the app's address (`app_fqdn`). `npx opscrew verify` checks the domain, or
that address when there's no domain.

## 6. Day-2 operations & destroy

- `opscrew status` / `opscrew verify` — checks subscription auth, compute health, and HTTPS endpoint.
- `opscrew logs` — queries redacted logs from your Azure Log Analytics workspace.
- `opscrew drift` — compares rendered HCL and runs a refresh-only OpenTofu plan.
- Backups & PITR restore drills — restores into a private throwaway Flexible Server (`publicNetworkAccess = Disabled`), verifies `Ready`, and confirms deletion after approval.
- `opscrew destroy` — requires SHA-256 plan-hash approval plus typing your app's name (`allowDestroy: true`). Once the Azure resources are gone, it shows a Cloudflare plan that deletes the records OpsCrew wrote for your domain (the `asuid` TXT record and the domain's record), approved with the same typed name (`--confirm <app>` in a script). It deletes only the records this deployment wrote, those with OpsCrew's comment (Managed by OpsCrew) and the exact name, type and content the deployment's outputs gave them. Every other record in the zone stays, including another deployment's record at the same name. It keeps the validation records while another deployment's address record sits at the domain (they can be the same for both), and when the outputs list validation records, it removes the records of the domain the deployment was provisioned for, even when the plan now names another domain or none. Without validation records it uses the plan's domain and says which domain it looked at. Without a Cloudflare token, when the token can't see the zone, or when your DNS isn't on Cloudflare, the destroy still finishes and lists the records for you to delete yourself. Delete them: left behind, a CNAME points your domain at an App Service (`*.azurewebsites.net`) or VM DNS label (`<label>.<region>.cloudapp.azure.com`) name that anyone in Azure can create again once it is released, or at a Container App name (`*.azurecontainerapps.io`) that can often be created again, and an A record (a Container App's at the zone's root, or a VM's) points at an IP Azure may give to another customer. Either way, someone else could then serve their own site at your domain. If you refuse the records plan or a Cloudflare call fails, OpsCrew names the records left, and a later destroy has nothing left to delete, so it won't ask again: delete them in the Cloudflare dashboard (DNS → Records).

