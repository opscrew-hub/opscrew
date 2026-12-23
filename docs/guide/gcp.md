# Google Cloud (GCP)

OpsCrew can deploy your application onto **Google Cloud managed services**.

## 1. Choose Google Cloud

Google Cloud is part of OpsCrew: there is nothing to install. Choose **Google Cloud** when `npx opscrew interview` asks where the app should run. It is offered to every app with a web process, not to a mail server or an app that only runs in the background. It usually costs more than a server from the providers above it in the list.

If you use Claude Code, you can also install the guidance plugin `opscrew-gcp@opscrew` beside the `opscrew` plugin.

## 2. Authenticate locally

Set your Google Cloud project and a short-lived OAuth access token (or ADC token) in your environment:

- `GOOGLE_CLOUD_PROJECT` (or `GCP_PROJECT_ID`)
- `GOOGLE_OAUTH_ACCESS_TOKEN` (from `gcloud auth print-access-token`)

Deployments from GitHub Actions never use static service account JSON keys — OpsCrew configures **keyless Workload Identity Federation** (`google-github-actions/auth@v2`) with `attribute_condition` pinned strictly to `assertion.repository == '<owner>/<repo>'` and `assertion.environment == '<env>'`.

## 3. Architecture presets

| Preset | Compute | Database | Cache | Edge | Cost traps avoided |
| --- | --- | --- | --- | --- | --- |
| `gcp-lean` | Cloud Run v2 (`min_instance_count: 0`, 0.5 vCPU / 512 MiB) | Cloud SQL Enterprise `db-f1-micro` (private IP) | Memorystore Basic 1 GB | Cloudflare or Cloud Run HTTPS | No legacy VPC Connector, no Cloud NAT (~$32/mo), no Global LB (~$18+/mo) |
| `gcp-balanced` | Cloud Run v2 (`min_instance_count: 1`, 1 vCPU / 1 GiB) | Cloud SQL Enterprise `db-custom-1-3840` (private IP) | Memorystore Basic 1 GB | Cloudflare or Cloud Run HTTPS | Direct VPC Egress (zero connector VMs), explicit 30-day log retention |
| `gcp-production-ha` | Regional Cloud Run v2 (`min_instance_count: 2`, 2 vCPU / 2 GiB) | Cloud SQL Enterprise `db-custom-2-7680` Regional HA + 7-day PITR | Memorystore Standard HA 5 GB | Global HTTPS LB + Cloud Armor (or Cloudflare if pinned) | Explicit 90-day log retention, Artifact Registry cleanup policies |

You can override any component before provisioning and see the exact monthly cost delta:

```bash
opscrew design --option gcp-lean --set compute=compute-engine
opscrew design --option gcp-balanced --set pins.noNat=true --set observability.logsRetentionDays=60
```

Supported compute kinds: `cloud-run` (default) and `compute-engine` (`e2-small` shielded VM bridge for VPS/Compose apps moving to GCP).

### The app's settings

`npx opscrew design` lists every environment variable the app reads under `app.env` in
`opscrew/plan.yaml`: the ones you give, those OpsCrew generates (a session secret, for example) and
plain settings. A later `design` keeps your changes to that list.

`npx opscrew provision` fills them as on a server: from your terminal, from the file you name in
`OPSCREW_APP_ENV_FILE`, or by asking. When a value the app needs is missing in a script, it stops
before it changes anything and names it; set `optional: true` on a variable the app can do without.
The approval lists the names it will write. After the apply, OpsCrew writes the values to Secret Manager,
never into the infrastructure's plan or state, and the next run writes only what changed. A run that
stopped in between is finished by the next one. On a computer that has none of the values, those
Google Cloud already has stay as they are.

## 4. Guardrails & security checks

Every GCP plan is checked deterministically by `@opscrew/secops` before you are asked to approve it:

- **Strict Workload Identity Federation:** Fails closed if `google_iam_workload_identity_pool_provider` omits `https://token.actions.githubusercontent.com` or lacks a strict `attribute_condition` pinning `assertion.repository`.
- **Zero static SA keys:** Blocks `google_service_account_key` resources completely.
- **No primitive roles:** Refuses `roles/owner`, `roles/editor`, and `roles/viewer` IAM bindings.
- **Direct VPC Egress only:** Blocks legacy `google_vpc_access_connector`.
- **Private Cloud SQL & uniform Cloud Storage:** Enforces `ipv4_enabled = false`, `ssl_mode = "ENCRYPTED_ONLY"`, `uniform_bucket_level_access = true`, and `public_access_prevention = "enforced"`.
- **No secrets in Terraform state:** Blocks `google_secret_manager_secret_version` in HCL; secret values are written out-of-band via OpsCrew's GCP connector after plan-hash approval.
- **Explicit log retention & firewall rules:** Blocks Cloud Logging buckets without `retention_days` between `1` and `3650`, and refuses ingress firewall rules exposing ports `22`, `3306`, `5432`, `6379`, or `27017` to `0.0.0.0/0` or `::/0`.

Guardrails cannot be disabled silently — relaxing one requires an explicit reason under `target.exceptions` in `opscrew/plan.yaml`.

## 5. Custom domains with Cloudflare

When your domain stays on Cloudflare (`dns.provider: cloudflare`), `npx opscrew provision` needs a
Cloudflare token that can edit DNS in the domain's zone (`CLOUDFLARE_API_TOKEN`). Without the token,
or when the token can't see the zone, it stops before it changes anything.

After the infrastructure apply, OpsCrew shows a **Cloudflare records plan** with the records your
domain needs, all DNS only (not proxied):

- the `_acme-challenge` CNAME that Google Certificate Manager checks before it issues the domain's
  certificate;
- the domain's `A` record: the global load balancer's IP (`alb_ip`) on Cloud Run, or the server's
  IP on Compute Engine.

OpsCrew writes them only after you approve that plan's hash. If anything in the zone changes between
the plan and your approval, it writes nothing. It changes only records it created itself. If another
record is already at one of these names, it stops and names that record. It never asks you to
delete mail or text records: a CNAME can't sit beside them, so for a name that has them (often
the zone apex), use a subdomain. Certificate
Manager then issues the certificate on its own, usually within an hour.

Cloud Run without the global load balancer (the lean preset) serves only its `run.app` address. In
that case OpsCrew writes no record for your domain and tells you so. Choose the load balancer with
`npx opscrew design --set edge.service=global-alb-cloud-cdn`. If your DNS isn't on Cloudflare, OpsCrew
lists the records for you to create yourself.

In a script, run `npx opscrew provision --plan-only` first. After the first apply, it also prints the
Cloudflare records plan's hash, which you pass as one more `--approve`. `--yes` never approves it. The infrastructure plan is saved too: `--approve` with its hash applies exactly the plan you reviewed, without planning again. A hash whose plan was already applied plans afresh, and that new plan needs its own approval.

`npx opscrew status` shows the app's address. `npx opscrew verify` checks the domain, or that address
when there's no domain.

## 6. Day-2 operations & destroy

- `opscrew status`: whether the Cloud Run service runs, its address and the managed services, read through Google Cloud's API. `opscrew verify` checks your access and that the app answers over HTTPS.
- `opscrew logs`: the app's lines from Google Cloud Logging, secrets masked, oldest first; `--since` and `--tail` work. It can't follow (`--follow`), read one service (`--service`) or a failed release (`--failed`), and says so.
- `opscrew drift`: compares the infrastructure files with your plan and names what was changed at Google Cloud outside OpsCrew, setting by setting, the fewest and most copies (`minInstances`, `maxInstances`) included. It changes nothing.
- `opscrew advise`: advice on cost and safety, and to raise the most copies once autoscaling has run all of them for 24 hours. It changes nothing.
- `opscrew secure`: scans the repository and your domain's settings. Google Cloud runs the servers, so there is no server check.
- `opscrew snapshot list` and `opscrew snapshot`: list the backups Google Cloud keeps of the app's Cloud SQL database, and take one once you approve its hash. The approval names your Google Cloud project, the database and the backup, and OpsCrew checks the project again right before it takes it. Restore, delete, schedule and test them in the Google Cloud console (Cloud SQL, the instance's Backups page): OpsCrew doesn't do that on Google Cloud yet, and refuses those commands.
- `opscrew rotate app:<NAME>`: writes a secret's new value to Secret Manager once you approve its hash, which also names your Google Cloud project. Set the variable to the new value in your terminal first, and start a deploy afterwards; for a value OpsCrew generates, set nothing: it makes a new one. OpsCrew keeps no old value, so there is no undo. It writes only to a secret that this environment's own infrastructure state holds, and stops before any change otherwise. If Google Cloud stops answering halfway, OpsCrew says which secrets were written and which aren't confirmed; run the same command again, which is safe. Provision also writes the values set in its terminal, so don't leave an old one there.
- The infrastructure's state (`terraform.tfstate`, beside the files in the app's infrastructure folder) stays on the computer that ran `opscrew provision`, and the [recovery copy](secrets-recovery.md) doesn't hold it: keep a copy of it yourself. On a computer without it, `status`, `drift`, `advise`, `snapshot` and `rotate` say so and read nothing. OpsCrew uses the project of the environment's own infrastructure, also when `GOOGLE_CLOUD_PROJECT` names another one, and says so. When it can't read that project (without OpenTofu or Terraform on the computer, or after a first provision that stopped partway), `rotate` and `snapshot` stop before any change, and a command that only reads uses the project in the plan, else `GOOGLE_CLOUD_PROJECT`, and says so.
- Give each environment, and each app of the repository, a Google Cloud project of its own: `opscrew design --env staging --set pins.projectId=<project id>` before its first `opscrew provision`. Two in one project share the names of their secrets, so the second one's provision stops at a secret that already exists. The approval of `opscrew provision` names the project, and the app's values go to that project whatever `GOOGLE_CLOUD_PROJECT` says.
- Not on Google Cloud: `opscrew rollback` (revert the commit and push instead), `opscrew start`, `stop` and `restart`, and `opscrew retarget`. To move the app away, copy its data out yourself, run `opscrew destroy`, then `opscrew interview`, `opscrew design` and `opscrew provision` for the new place.
- OpsCrew also refuses these on Google Cloud, changing nothing, and says what to do instead: `opscrew dns` (set `dns.domain` in `opscrew/plan.yaml` and run `opscrew provision`), `opscrew values set` and `unset` (use `rotate`, or `app.env` and `opscrew provision`), `opscrew promote` and `env set --from <environment>` (each environment deploys its own branch), `opscrew db promote`, `db replica rebuild` and `db retire-source` (Google Cloud runs the database), `opscrew portainer`, `addon` and `unlock` (OpsCrew puts none of those beside the app), and `opscrew cloudflare move` (move the zone with its records in the Cloudflare dashboard).
- `opscrew destroy` — requires SHA-256 plan-hash approval plus typing your app's name (`allowDestroy: true`). Once the Google Cloud resources are gone, it shows a Cloudflare plan that deletes the records OpsCrew wrote for your domain (the Certificate Manager validation record and the domain's record), approved with the same typed name (`--confirm <app>` in a script). It deletes only the records this deployment wrote, those with OpsCrew's comment (Managed by OpsCrew) and the exact name, type and content the deployment's outputs gave them. Every other record in the zone stays, including another deployment's record at the same name. It keeps the validation records while another deployment's address record sits at the domain (they can be the same for both), and when the outputs list validation records, it removes the records of the domain the deployment was provisioned for, even when the plan now names another domain or none. Without validation records it uses the plan's domain and says which domain it looked at. Without a Cloudflare token, when the token can't see the zone, or when your DNS isn't on Cloudflare, the destroy still finishes and lists the records for you to delete yourself. Delete them: the A record points at the load balancer's IP, which goes back to Google Cloud and can be given to another customer, who could then serve their own site at your domain. If you refuse the records plan or a Cloudflare call fails, OpsCrew names the records left, and a later destroy has nothing left to delete, so it won't ask again: delete them in the Cloudflare dashboard (DNS → Records). Note: Google Cloud soft-deletes Workload Identity Pools for 30 days; if you re-provision the exact same app/environment within 30 days, undelete the pool with `gcloud iam workload-identity-pools undelete <pool-id> --location=global`.
