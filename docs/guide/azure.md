# Microsoft Azure

OpsCrew can deploy your application onto **Microsoft Azure managed services**.

## 1. Choose Azure

Azure is part of OpsCrew: there is nothing to install. Choose **Microsoft Azure** when `npx opscrew interview` asks where the app should run. It is offered to every app with a web process, not to a mail server or an app that only runs in the background. It usually costs more than a server from the providers above it in the list.

If you use Claude Code, you can also install the guidance plugin `opscrew-azure@opscrew` beside the `opscrew` plugin.

## 2. Authenticate locally

Set your Azure subscription and either a short-lived access token or service principal credentials in your environment:

- `AZURE_SUBSCRIPTION_ID`
- `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET` of a service principal, **or**
- while you are signed in with `az login`, two short-lived tokens:
  - `AZURE_ACCESS_TOKEN`, from `az account get-access-token --query accessToken -o tsv`
  - `AZURE_KEY_VAULT_ACCESS_TOKEN`, from `az account get-access-token --resource https://vault.azure.net --query accessToken -o tsv`

A service principal is enough for all of OpsCrew. The tokens are for OpsCrew's own calls to Azure:
OpenTofu then uses your `az login`. If you set OpenTofu's own `ARM_*` variables, it uses those. When
`ARM_SUBSCRIPTION_ID` names another subscription than `AZURE_SUBSCRIPTION_ID`, OpsCrew stops and says so.
Whichever you use needs the role Owner, or Contributor with Role Based Access Control Administrator,
on the subscription: the infrastructure gives the app and its deploys their roles. It also turns on
the Azure services it uses in the subscription.

Deployments from GitHub Actions never use static Azure secrets: OpsCrew configures **keyless GitHub OIDC** (`azure/login` pinned at `v3.1.0` with a User-Assigned Managed Identity and `azurerm_federated_identity_credential` pinned to `repo:<owner>/<repo>:environment:<env>`). A repository created, renamed or transferred since 15 July 2026 has the IDs in its subject too (`repo:<owner>@<owner ID>/<repo>@<repo ID>:environment:<env>`): provision asks GitHub which one yours has and trusts exactly that. If you rename or transfer the repository later, run `npx opscrew provision` again, or Azure refuses its deploys.

The deploy workflow reads `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID`, GitHub Actions
variables that you add before the first merge: the deploy setup pull request says where each value
comes from. Every other environment and [app](several-apps.md) in the repository has variables of
its own, named as its deploy secrets are: `OPSCREW_STAGING_AZURE_CLIENT_ID` for staging, for example.

OpsCrew 0.2.17 and older used the same names for all of them. The next `opscrew provision` of such an
environment changes its workflow and opens a pull request. Before you merge it, add the variables it
names, and check that the usual ones still have the values of the first app's prod.

## 3. Architecture presets

| Preset | Compute | Database | Cache | Edge | Cost traps avoided |
| --- | --- | --- | --- | --- | --- |
| `azure-lean` | App Service `B1`, one small server; for an app with workers or cron jobs, a virtual machine or Container Apps, whichever costs less | PostgreSQL/MySQL Flexible Server `B_Standard_B1ms` (private VNet) | Azure Managed Redis `Balanced_B0` | Cloudflare or built-in TLS | No NAT Gateway (~$37/mo), no Front Door ($35/mo) |
| `azure-balanced` | Container Apps Consumption (`min_replicas: 1`) | Flexible Server (private VNet): `B_Standard_B2s` for PostgreSQL, `GP_Standard_D2ads_v5` for MySQL | Azure Managed Redis `Balanced_B0` | Cloudflare or built-in TLS | No NAT Gateway (~$37/mo), no Front Door ($35/mo) |
| `azure-production-ha` | Zone-redundant Container Apps (`min_replicas: 2`) | Zone-redundant HA Flexible Server: `GP_Standard_D2ds_v5` for PostgreSQL, `GP_Standard_D2ads_v5` for MySQL | Azure Managed Redis `Balanced_B1` HA | Azure Front Door (or Cloudflare if pinned) | Explicit 90-day Log Analytics cap |

What the first two differ in for your visitors:

- **`azure-lean`** has the lowest price, and the app is always awake. Each deploy stops it for a minute or
  two, and there is one copy of it.
- **`azure-balanced`** has no gap at a deploy: the old version answers until the new one is ready. It adds
  copies under load. It costs about $37 a month more for the app itself, $26 of that for the network that
  Container Apps needs.

You can override any component before provisioning and see the exact monthly cost delta:

```bash
opscrew design --option azure-lean --set compute=container-apps
opscrew design --option azure-balanced --set pins.noNat=true --set observability.logsRetentionDays=60
```

A later `design` keeps what you gave with `--set` and lists it. The settings are under `target.pins`
and `target.choices` in `opscrew/plan.yaml`:

- To change one, give it again with its new value.
- To go back to OpsCrew's own choice, take its line out there and run `design` again. When it was the last
  one, leave `choices: []`.
- Another preset (`--option`) or another `compute` comes with a compute of its own, so the settings of the
  old one don't count any more. The rest stay.
- When a kept setting doesn't fit any more, `design` stops and names it.
- A plan from before OpsCrew kept this list has the settings in its values, and `design` reads them
  there.

**A deployed app keeps what it is deployed with** until you choose something else, also when OpsCrew's own
choice is another now, or it would pick another preset: its compute with its sizes and zone redundancy,
its database's size, standby and backups, its cache's size and high availability, its storage's
replication, its days of logs and its Azure Front Door (not on `azure-lean`, which has none, or once you
pin `noFrontDoor` or `keepCloudflareDns`). It also keeps what you turned off under `target.guardrails`,
with your reasons under `target.exceptions`: a database that you opened to the internet stays open.
`design` says what it kept and names the `--set` that changes it. A
standby for the database (`--set database.zoneRedundant=true`) doesn't bring backups in a second region to
one that has none, because that would delete the database.

**The database's disk is yours once the database is there.** A new one gets 32 GB, or what
`--set database.storageGb=<GB>` says (PostgreSQL: 32, 64, 128 and so on; MySQL: 20 to 16384). After that
OpsCrew never changes its size, because Azure would make the database anew for a smaller one:

- **MySQL's disk grows by itself.** For PostgreSQL, turn on storage autogrow in the Azure portal, or
  enlarge the disk there yourself, both under the server's **Compute + storage**. A later `provision`
  leaves them as they are.
- `database.storageGb` counts only for a database that OpsCrew makes. For one that stays, `design` refuses
  another size and says where to enlarge the disk. It takes the size the disk has into the price once a
  `provision` has seen it.
- A newer version, a maintenance window and the zone that the server runs in are left as they are at Azure too.

**A MySQL server gets its standby only when Azure makes it.** On a deployed MySQL app without one,
`design` and `provision` refuse `database.zoneRedundant=true` and say how to get a new server, which starts
empty. PostgreSQL takes a standby at any time. If you turned the standby off on a MySQL server that was made
with one, Azure can turn it on again, but OpsCrew can't see that it could: turn it on in the Azure portal, add
`database.zoneRedundant=true` to `target.choices` in `opscrew/plan.yaml`, and run `design` and `provision`.

What you choose yourself, with `--set` or another preset (`--option`), isn't held back. `design` compares
it with what is deployed and warns you each time until you apply it, and the approval of `provision` says
the same from the infrastructure's plan, whatever caused it. Most warnings name the `--set` that leaves
the app as it is:

- **The database is deleted with its data** when its backups change between one region and two
  (`database.geoRedundantBackup`, and `azure-production-ha` or back), when it opens or closes to the
  internet, when it moves to another network, or when the app no longer has a database: Azure does the
  first three only for a new server. OpsCrew can't copy the data out on Azure yet, so copy it yourself
  first, with `pg_dump` or `mysqldump` from a machine in the app's network. The backups go with the
  server, also those of `opscrew snapshot`. Azure can often
  [restore a deleted server](https://learn.microsoft.com/en-us/azure/postgresql/backup-restore/how-to-restore-deleted-server)
  for five days, and doesn't promise it.
- **The app is made anew,** with another address at Azure and down until its next deploy, on another
  compute, and on Container Apps also when zone redundancy changes (`azure-production-ha` or back) or the
  app moves to another network.
- **The cache, the storage, the Key Vault, the container registry or the logs** are named too when a plan
  deletes them, with what is in them. So are Azure Front Door and the NAT gateway, with the address that
  goes with each.
- **What gets smaller** is named with both values: a size, the database's standby or its days of backups,
  the cache's second copy, the storage's copy in another region, the days of logs.

**A deployed app stays in its region, its Azure subscription and its resource group,** where its network
and data are. OpsCrew can't move it to another one yet: `design` refuses `--set region=<region>`, and
`provision` (also with `--plan-only`), `rotate`, `snapshot` and `destroy` stop before anything else when
the plan or `AZURE_SUBSCRIPTION_ID` in your terminal names another place than the one the state on this
computer does. The resource group has the app's name (`rg-opscrew-<app>-<environment>`), so they also stop
when you change `app.name`. OpsCrew gives OpenTofu the plan's region itself, so `TF_VAR_location` or a
tfvars file doesn't change it. To start anew elsewhere, copy the data out yourself and run
`npx opscrew destroy` first.

The estimate is for the list prices of the parts OpsCrew makes, before traffic and what your app stores:

- Container Apps in a network of its own comes with a load balancer and two public addresses, about $26 a
  month beside the app's own running time.
- The storage and the cache each have a private endpoint (about $7 a month) and a private DNS zone ($0.50).
  The database has such a zone too, and its disk (about $3.70 a month for 32 GB). A standby is a second
  server of the same size with a disk of its own, so it doubles both. Azure has no standby for the small
  `B_` sizes: OpsCrew then makes, and prices, the smallest size that can have one.
- Container Apps bills by the second. The estimate is for the copies that always run (`minReplicas`), at
  their size and busy for somewhat less than half of the time. An app that sleeps when nobody visits it
  counts as a third of a copy. Each copy of a [worker](#workers-and-cron-jobs) counts all month. A cron
  job counts with its schedule and an assumed minute for each run, as nothing says how long yours take.
  The free amount that Azure gives a subscription each month isn't taken off.
- OpsCrew has no price for some sizes. `design` names such a size and leaves it out of the total.

Each plan also has a container registry of the app's own (Azure Container Registry Basic, about $5 a
month with 10 GB). A deploy pushes the image there and the app reads it with its managed identity, so
the image is private and there is no registry password. A plan from before OpsCrew did that stays on
GitHub's registry, where Azure can read only a public package: run `opscrew design` again to change it.

Old images stay in the registry until you delete them. This deletes those older than 30 days and
always keeps the newest three. Add `--dry-run` after `--untagged` to see first what it would delete,
and don't run it while the app is rolled back to an older image:

```bash
az acr run --registry <registry> --cmd "acr purge --filter '<app>:.*' --ago 30d --min-tags 3 --untagged" /dev/null
```

The names of the Key Vault, the database server, the registry, the storage account and an App Service
are unique among all of Azure's customers, so each has eight characters of its own for your
subscription, app and environment (`kv-shop-prod-1a2b3c4d`). When one is taken anyway, the failed
`provision` says what to do: it is usually left from an earlier deployment of the same app.

An app with a database needs OpenTofu or Terraform 1.11 or newer on your computer.

Supported compute kinds: `container-apps` (default), `app-service` (Linux B1/P0v3), and `vm-compose` (`Standard_B2ats_v2` bridge for VPS/Compose apps moving to Azure).

An app with [`app.single: true`](zero-downtime.md#an-app-whose-web-process-must-never-run-twice-appsingle)
(whose web process must never run twice) is refused on Azure Container Apps (`container-apps`) and
Azure App Service (`app-service`), because they can start a new copy beside the old one. Choose a
server with `opscrew design --set compute=vm-compose` (which stops the old container first), or
remove `app.single`.

### The app's settings

`npx opscrew design` lists every environment variable the app reads under `app.env` in
`opscrew/plan.yaml`: the ones you give, those OpsCrew generates (a session secret, for example) and
plain settings. A later `design` keeps your changes to that list.

`npx opscrew provision` fills them as on a server: from your terminal, from the file you name in
`OPSCREW_APP_ENV_FILE`, or by asking. When a value the app needs is missing in a script, it stops
before it changes anything and names it; set `optional: true` on a variable the app can do without.
The approval lists the names it will write. After the apply, OpsCrew writes the values to the app's Key Vault,
never into the infrastructure's plan or state, and the next run writes only what changed. A run that
stopped in between is finished by the next one. On a computer that has none of the values, those
Azure already has stay as they are. An empty value counts as missing, and Key Vault takes values up to
25 KB: OpsCrew checks both before it plans anything.

**The approval says where a value came from when that isn't sure to be what the app uses.** For an app
that was provisioned before, it names each value that OpsCrew makes up, and each one that only this
computer's record has and the Key Vault lost. When an apply stopped after it deleted the app's old
compute, it also names each value that may have been set there by hand and is gone. `provision --plan-only`
prints the same lines. If the app already has the value, bring the record first:
`npx opscrew secrets restore`, or run `provision` on the computer that has it. A move between Container
Apps, App Service and VM + Compose changes no value in the Key Vault: all three read the same one.

Each deploy then gives the app its settings. For every value in the Key Vault, the deploy workflow has
only a reference, as an environment variable of the same name: the app's managed identity reads the
value, and the workflow's own identity can't read the vault. It can read a Container App's secret
values through Azure's API, though: it can also deploy code that reads them. On VM + Compose, the
server reads the values itself at each deploy (see [below](#an-app-on-a-virtual-machine)).

After a value changes in the Key Vault, start a deploy: the app gets the new value with it, on every
kind of compute.

- **Database:** OpsCrew makes a database `app` and a login `opscrew`, sets that login's password after
  the apply, also on a server that replaces an earlier one, and gives the app `DATABASE_URL`. The password is in no plan and in no state. The app's
  managed identity can sign in without a password too, as before.
- **Connections to the database are encrypted when the app's driver does it** from what OpsCrew gives
  it. Then the database refuses any other. Where OpsCrew can't make the driver use TLS (an app with
  `DB_HOST` and Node's `pg`, or most MySQL drivers, for example), the database also takes connections
  without it, only from the app's private network. `design` and the approval say which one it is.
  `npx opscrew design --set database.requireTls=true` (or `false`) changes it, without a restart. A
  database that an earlier OpsCrew made takes only connections with TLS until you set `false`.
- **A new database runs PostgreSQL 17 or MySQL 8.4**, as on a server. One that is there keeps its
  version (OpsCrew 0.2.17 made PostgreSQL 16 and MySQL 8.0): OpsCrew never upgrades it, and `provision`
  stops when it can't read which one it is. To upgrade it, use the Azure portal
  ([PostgreSQL](https://learn.microsoft.com/en-us/azure/postgresql/configure-maintain/concepts-major-version-upgrade),
  [MySQL](https://learn.microsoft.com/en-us/azure/mysql/flexible-server/how-to-upgrade)), and later
  plans leave the new version alone. From February 1, 2027,
  [Azure charges extra for MySQL 8.0](https://learn.microsoft.com/en-us/azure/mysql/concepts-version-policy),
  and `design` says so when your app has it.
- **On MySQL 8.4**,
  [new logins](https://learn.microsoft.com/en-us/azure/mysql/concepts-version-policy) sign in with
  `caching_sha2_password`. Older drivers, such as Node's `mysql`, can't: `design` names the one your app
  has, and which to use instead.
- **Cache:** the app gets `REDIS_URL` with the access key of its Azure Managed Redis. The cache takes only
  connections with TLS, and has one endpoint without sharding, so any Redis client with TLS works.
- **An app that already has a database or a Redis keeps it.** When the app's `DATABASE_URL` or
  `REDIS_URL` (or `DB_HOST`, `REDIS_HOST`) is set to one that OpsCrew didn't connect it to, it stays, and
  the approval names it. `npx opscrew design --set database.connect=true` (or `cache.connect=true`) moves
  the app to the plan's, which starts empty: data, jobs and sessions aren't copied.
  `database.connect=false` takes that choice back.
- Both are reachable only from inside the app's network.

### Variables you set outside OpsCrew

On Container Apps, variables that you set in the Azure portal or with `az` go with the next deploy, which
sets only what is in `opscrew/plan.yaml` and in the Key Vault. On App Service, a deploy sets those too, and
leaves the web app's other settings and its connection strings as they are.

Each `provision` compares the running app's variables with the plan and the Key Vault, and names what
differs, never a value:

- **In the plan, with no value in the Key Vault:** `provision` copies the value there. Before the approved
  apply, which can delete the old service, it also keeps the value on this computer, with the app's other
  secrets: if the apply stops halfway, run `provision` again on the same computer.
- **In the plan, with another value in the Key Vault:** the vault's stays, and the next deploy puts it
  back. The approval names the variable, and says how to use the value on the app instead: for a secret of
  yours, set the variable to it in your terminal and run `npx opscrew provision` again.
- **One that OpsCrew sets itself on Container Apps,** such as Laravel's `APP_ENV` or `LOG_CHANNEL`: the next
  deploy sets OpsCrew's value, and the approval names the variable. To keep yours, put `source: user` and
  `secret: true` on it under `app.env`: `provision` then copies the value to the Key Vault.
- **Not in the plan:** on Container Apps, and wherever the app moves to another compute, `provision` stops
  and names it. Run `npx opscrew design`, which lists what the app's code reads, or add it to `app.env`
  yourself. If the app needs it no longer, remove it from the app in the Azure portal. One that OpsCrew set
  or stored for an earlier plan doesn't stop it: the approval says that the next deploy removes it.
- **From a service connected to the Container App** (a service binding): `provision` stops, because OpsCrew
  can't read the names of the variables it gives. List them under `app.env`, set their values in your
  terminal and disconnect the service.
- **A connection string of App Service** counts as the variable Azure makes of it, such as
  `SQLAZURECONNSTR_main`.

For this, the identity in your terminal needs `Microsoft.App/containerApps/read` and
`Microsoft.App/containerApps/listSecrets/action`, or `Microsoft.Web/sites/config/list/action`, and the role
Key Vault Secrets Officer on the app's Key Vault, which the apply gives whoever runs it. When Azure refuses
one, `provision` stops, names it and where to add it, and has changed nothing.

An app that OpsCrew 0.2.17 or older deployed:

- **On App Service:** the web app gets another name at the next apply, which deletes the old one with
  everything you set on it. `provision` stops for each variable that isn't in the plan.
- **On VM + Compose:** OpsCrew can't read `/opt/opscrew/compose.yml` on the server, and the next apply
  replaces the server. `provision` stops until the plan lists what the code reads, and asks for the values
  again.

### When a deploy counts as done

The workflow's run is green only once the new version runs. When it doesn't start, the run fails, says
why as far as Azure tells, and where to read the app's own lines. The version before it goes back, with
the settings it had, and the run says whether it answers. When no version ran before, there is nothing to
put back, and the app may be down until a deploy works.

| Compute | What the run waits for | When the new version doesn't start |
| --- | --- | --- |
| Container Apps | The new version listens on its port, for up to ten minutes, then answers twice in a row at its health route | The old version answers until the new one listens. One that listens but answers with errors has visitors for up to a few minutes, until the version before it is back |
| App Service | The app answers twice in a row at its health route, for up to about ten minutes | The app is down meanwhile, and until the version before it has started |
| VM + Compose | The app answers for ten seconds without a restart, for up to three minutes | The app is down meanwhile, and until the version before it has started |

- Any answer below 500 counts, so a health route that asks for a sign-in or isn't there is no problem.
  The route is `app.healthPath` in `opscrew/plan.yaml`.
- A run that somebody cancels puts the version before it back too. On VM + Compose, the server finishes
  the deploy by itself instead.
- A new version that changed the database isn't undone there: the version before it runs with the
  database as it is.
- On App Service, every deploy stops the old version before it starts the new one, so the app is away for
  as long as it takes to start: usually a minute or two. Azure would otherwise go on answering with the old
  version, and the run couldn't tell which one it was. When the old one still answers two minutes after the
  stop, the run fails and starts the app again.
- When Azure refuses a part of putting the version before back, or somebody cancels the run during it, the
  run starts the app anyway on App Service, and says that the app may be down. On Container Apps, the
  version before keeps its visitors until a new one gets ready, and the run says which of them has them.
- To bring the old version back, revert the commit and push. When that commit changed the deploy workflow
  too, keep the workflow as it is now: an older one may not fit what `provision` has made since.

### The release command

When the app has a release command (`app.releaseCommand` in `opscrew/plan.yaml`, its database migrations
for example), each deploy runs it once, before the new version gets any visitor. `design` finds the
usual ones, such as `prisma migrate deploy`; set another in
[`opscrew/declared.yaml`](declared-app.md) or in the plan.

- **Where it runs:** on Container Apps as a job of its own in the app's environment, with the new image
  and the app's identity, network, settings and secrets. It costs only while it runs. On a virtual
  machine the deploy runs it in a container beside the app.
- **When it fails,** or takes longer than 30 minutes, the deploy stops there. The new version isn't
  started, and the one before it goes on. What a migration changed until then stays: fix it and push
  again. A command that takes too long is stopped: check that it exits when its work is done.
- **What it wrote:** the run on GitHub shows its last lines when it fails. The app's secrets, the
  passwords in its addresses, e-mail addresses and the rows that a database quotes in its errors are
  taken out inside the app's own container, before anything is logged. An image without a shell and
  `awk` can't take them out: then the run shows nothing of it and says so.
  Azure's logs come a few minutes late, so a failed deploy waits for them. All of it is in the portal,
  in the job's execution history, and on a server in `/opt/opscrew/release.log`.
- **What it can't take out:** it knows a secret as it is and with the escapes of JSON, and the longer texts
  inside a secret that is JSON. It doesn't recognise one in another form, such as Base64, so don't have
  the command print secrets. A line longer than 1000 characters is cut, and says so.
- **Never two at once:** a deploy waits for the one before it, also for a release command that a
  cancelled run left.
- **When you cancel the run** during the command, the command goes on to its end, and the new version
  isn't started. The next deploy waits for that end, for up to 35 minutes, and else changes nothing
  and says so. That is so on a virtual machine too, where Azure runs one script at a time. The command
  is stopped after its 30 minutes.
- **The version before keeps running meanwhile,** its workers too, on the changed database. So a
  migration has to work with both: add first, and take away in a later deploy. See
  [Migrations and the previous version](when-a-deploy-fails.md#migrations-and-the-previous-version).
- **Going back** is a commit that reverts the change, and a push. That deploy runs the older code's
  release command, which undoes no migration: the database stays as the newer version made it.
- **An app from before this** gets it with its next `design` and `provision`, whose approval names the
  command. If the app's start command runs the migrations too, take them out of there.
- **On App Service you ask for it,** because it needs a Container Apps environment there, the same one as
  [the data task](#the-data-task) and at the same price (about 22 USD a month):
  `npx opscrew design --set network.dataSubnetCidr=10.42.14.0/27`. Without it, `design` warns when it
  finds a release command, and refuses one that you set yourself.
- **The deploy may read the app's logs for it.** Azure gives the right to read logs only for the whole
  workspace, which has the app's own lines too.

### PostgreSQL extensions

Azure lets a database turn on only the extensions that its server allows. Name yours in
[`opscrew/declared.yaml`](declared-app.md) under the `postgres` service's `options.extensions`, or
once with `--set database.extensions=vector,pg_trgm`, and the infrastructure allows them. OpsCrew can't
reach the database inside its network, so your migrations turn them on
([the release command](#the-release-command) runs them):
`CREATE EXTENSION IF NOT EXISTS vector;`. OpsCrew allows every extension it knows on Azure, and names
any other before anything is made.

### Files and object storage

For an app that uses S3, the design adds Azure Blob Storage. It **doesn't speak S3**: change the app to
Azure's own SDK, or keep the S3 storage you have and give the app its settings.

- The storage is reachable only from inside the app's network, on every kind of compute, by its normal
  name (`https://<account>.blob.core.windows.net`, the `storage_url` output).
- There are no storage keys. The app signs in with its managed identity: give Azure's SDK the
  `runtime_client_id` output as the client id. That identity may also create the containers it needs.

#### Old versions of the app's files

The storage keeps the old version of each file that the app replaces or deletes, for as long as
the database's backups are kept and never for less than 7 days. The next `opscrew provision` of an app
from before turns this on: its approval says so, and it replaces nothing. Old versions cost storage like
any other file. To keep deleted files too, OpsCrew turns on Azure's soft
delete, with which this kind of storage no longer answers at its Data Lake address
(`dfs.core.windows.net`): an app that uses that one has to use the blob address.

That approval takes the app's name typed when it can delete old versions that are kept today: the first
time on a storage that was there before, whenever the time gets shorter, and when the plan sets OpsCrew's
rule again because someone removed or changed it outside OpsCrew.

**A lifecycle rule of your own stays.** OpsCrew looks for one before the plan. When the storage has one,
OpsCrew changes no rule and adds none, and says so. Old versions are then kept until a rule there deletes
them. A rule that OpsCrew added before stays beside yours and goes on deleting: Azure has one list of
rules, which OpsCrew would have to write anew, yours included, to take its own away. Delete it yourself
if you want only yours. OpsCrew can't tell a new file from one whose old version a rule deleted, so
putting files back then removes no file as new. Undoing a run still removes what that run brought back.
OpsCrew knows its own rule by its name, `old-versions`. When you take your own rule away and OpsCrew's is
still there, the next `opscrew provision` takes it over.

Putting files back to an earlier moment copies old versions on top and deletes the files that weren't
there then, which leaves their versions too. So it can be undone the same way while the storage keeps
those versions: **the result names the moment that undoes it**, just before its first change. Give exactly
that one, since what the app wrote before the run then stays. You approve how many files change, come back and are removed, with the first names. A
file that the app writes after OpsCrew looked is left as it is. When a run stops halfway, the same
command does what is left.

`npx opscrew restore <snapshot id or moment> --only files` does it, and `npx opscrew restore <id> --files`
puts the database back first, then the files: see
[A restore on AWS, Azure or Google Cloud](snapshots.md#a-restore-on-aws-azure-or-google-cloud).
Until a restore of files that you began on this computer has ended, `npx opscrew provision` doesn't take the app's storage from
it or delete it, and `npx opscrew destroy` doesn't start. OpsCrew doesn't know of one that began on another computer.

What can't come back:

- A file whose old version is gone: replaced or deleted longer ago than those days, or before the storage kept versions.
- For a moment longer ago than about 7 days, or from before the storage kept versions, OpsCrew can't tell a new file from
  one whose old version is gone. It then leaves every file without a version from that moment as it is,
  and says how many. It does the same with what is left of a run after two hours.
- A container that was deleted: its files' versions go with it.
- A file's index tags. Its properties and metadata do come back.

**Azure doesn't say when a file was deleted.** So while an old version of a file is kept:

- One that was deleted before the moment comes back too.
- One that was deleted before the moment and made again since gets back what it had first.
- One that the app deletes after the plan comes back without having been counted. The result says when a
  run did more than you approved.

The approval says all three. **To undo a run**, give exactly the moment that its result names. OpsCrew then
looks up in the app's Log Analytics workspace when that run ended, and removes again the files that this run
brought back, by the version that Azure says each was copied from. What a later run brought back stays, so
the same undo can run twice, and an undo can be undone. A file that the app itself deleted while the run went
on, and that the run then brought back, goes too, because Azure can't tell it from the others. The approval
says so. These files stay:

- All that a run brought back, when there is no record of it: for another moment than the one named, a run
  that Azure cut off before it could say what it did, or a workspace that no longer has its line (it keeps
  the app's logs for a month unless you chose longer). Azure also shows a new line only after some minutes. The approval says that there is no record.
- All that a run brought back, once the moment is longer than 7 days ago. The approval says so.
- One that came back with a content from before its last one: it gets the last one instead.

**What an app writes in place isn't put back.** Azure keeps no old version of what is added to an append blob
(a log, say) or changed inside a page blob (a disk). The approval says so.

Only the app's network reaches the storage, so a container there does the work: OpsCrew's files task, a
Container Apps job that costs only while it runs. It also runs to count, before you approve anything.
The first names of the files, and of those that failed, are then in the app's Log Analytics workspace.
On Container Apps, every app with a storage has the task. On App Service and a virtual machine it shares
the environment of the database's data task, which you ask for with
`--set network.dataSubnetCidr=10.42.14.0/27` (about $22 a month). An app there without a database of
OpsCrew's has no files task.

#### When you no longer need the files, or the app

`opscrew destroy` deletes the app and **keeps its storage account**: the destroy's approval and the end
of the run name it, what it holds, and that Azure bills it. To delete it as well, with every file, old
version and unfinished upload in it, run:

```bash
npx opscrew destroy --delete-data
```

It asks for the app's name a second time for that (in a script, `--confirm <app>` covers both), and says
how many files go by Azure's own count. The storage account goes last, when no app is left that writes
to it, so nothing stops halfway because of the files. When the cloud stops answering during it, run the
same command again: it goes on with the rest. It also works later, for a storage account that an earlier
destroy kept. OpsCrew can't bring the files back afterwards. The resource group goes with it, unless
something else is in it.

When somebody deleted the storage account at Azure by hand, the destroy says that it is gone and deletes the rest. When a
destroy stops halfway, it says where the files are and which command goes on. `--delete-data` works only on
a computer that has the app's state, or that ran the destroy which kept the files: on any other one OpsCrew
can't tell whether the app still runs, so it stops and names the storage account.

A storage account that stays is reached only from inside a network, and the app's is gone: to copy files
out, allow your address under Networking in the Azure portal.

**`provision` deletes the storage account only when you type its name.** That happens for a design without
storage, and for an app from OpsCrew 0.2.17, whose storage account gets a name of the app's own: Azure can't
rename one, so an empty one takes its place. The approval names the account and how many files are in it by
Azure's own count, says that they are gone afterwards, and asks for its name. For an app from 0.2.17 every
later `provision` plans the same, so to keep the files, copy them out first (allow your address under
Networking in the Azure portal), then approve. In a script that is
`--approve <hash> --confirm <storage account's name>`. Without it nothing changes. While a restore of the
app's files that you began on this computer hasn't ended, `provision` stops instead. When
`opscrew/plan.yaml` only lost the storage, `opscrew design` puts it back.

**Reconnecting.** When you deploy the app again, `opscrew provision` finds a storage account that a
destroy kept, says what is in it, and connects the app to it again with every file. It only takes one in
your own subscription with the marks OpsCrew gives this app's storage account (the tags `managed_by`,
`app` and `environment` on its resource group), or, when marks are missing, the one that a destroy on this
computer kept. At any other of that name it stops, before anything is made, and says what it found. It
never empties one.

Azure can't move a storage account. When the new design puts the app in another region than the files are
in, `provision` stops, names that region and gives you the choice: put the app there
(`opscrew design --set region=<region>`), or delete the files on purpose first.

**`opscrew status`** shows whether the app can reach its storage account, whether it is private, and
what it holds by Azure's own count, which is free.

### Workers and cron jobs

Container Apps and a virtual machine run the app's [workers and cron jobs](workers-and-cron.md) beside
its web process. App Service runs neither. For an app that has any, `azure-lean` therefore picks a virtual
machine large enough for all of them, or Container Apps when that costs less, and names the other's price.
The other two presets stay on Container Apps.

An app that already runs on App Service stays there: `design` names the workers and jobs that won't run,
and how to change. Another compute gives the app another address.

An app that is deployed already gets them with the next `design`, `provision` and deploy. `provision`
names what it adds.

#### On Container Apps

Each worker is a Container App of its own (`worker-<name>`) that nothing can connect to, and each cron job
a Container Apps job (`job-<name>`). They get the app's image, all of its settings and its private network.

- **Size:** Azure gives memory in steps of half a GB, with half as many CPUs, so a worker of 256 MB gets
  and costs 512 MB. A worker or a job can have at most 8 GB. A worker's copies run all month.
- **A deploy** gives them the new version one after the other, once the web process runs. A worker's old
  version finishes its job within its `stopGraceSeconds`. When a new worker doesn't start, or stops right
  away, the deploy fails and puts the version before back for the web process and for all of them.
- **A `single` worker:** a deploy never runs it twice. It stops the old one, waits until it is gone (up to
  about twelve minutes), and then starts the new one. Nothing does its work in between. OpsCrew can't
  promise that for what Azure does by itself, such as moving it to another machine, so make its work
  safe to repeat.
- **When you take a worker or a job away, or change whether a worker is `single`,** merge the deploy
  workflow that `npx opscrew provision` writes before you push anything else. Until then every deploy fails
  before it changes anything, and the app keeps the version it has; the approval and the end of `provision`
  say so.
- **When you cancel a deploy,** GitHub ends the run about five minutes later, also while it puts things
  back. The run therefore starts with a `single` worker that it had stopped, then asks for all others, and
  says of each what it does. What it didn't reach keeps the new version, and a `single` worker may stay
  stopped. Run the workflow again: it repairs whatever is left.
- **Cron jobs** start at their times in UTC. **When the next run is due, Azure stops the one that still
  runs**, at the latest after 24 hours; a server lets it finish and skips the next one instead. `design`
  names each job's limit. A failed run isn't repeated. Azure can start a job twice in rare cases, so make
  it safe to repeat.
- **A schedule that Azure would run at other times is refused.** One with days of the month and days of the
  week, for example, means something else there. `design` names the job; split it in two, or choose a
  virtual machine.
- **A job that calls a route** calls it at the app's own HTTPS address, so Azure's limit of four minutes
  for a request counts. An image whose only tool is bash can't do that: `design` turns the job off and
  says so. Give it a `command`.
- **Changes** of a command, a size or a schedule come with the next deploy, and need no approval of the
  infrastructure. A new worker or job does, and so does taking one away.
- **`npx opscrew status`** shows each worker with its copies and each job with its last run.
  `npx opscrew logs` shows their lines too, with the worker's or job's name.

#### On a virtual machine

On a virtual machine (`--set compute=vm-compose`), they run in the same Docker Compose project as the app.

- **What they get:** the app's image and all of its settings, each in a container of its own with the
  memory, copies and time to finish of `opscrew/plan.yaml`. The jobs run in UTC, as
  [on any server](workers-and-cron.md#cron-jobs).
- **The server's size:** they have no price of their own, but they need memory. For a new server,
  `design` picks the cheapest size that holds the app with them. A size you chose and a server that
  runs already stay as they are: `design` warns when they are too small and names the size to choose.
  Another size stops and starts the server, and the approval says so.
  Without its last worker or job, the server stays as large as it is: `design` names the size it
  would choose now.
- **A deploy** starts the new version of the app first. Once it answers, each worker and the program
  that starts the jobs finish and stop before their new ones start, so none runs twice. When one of
  them doesn't keep running for 30 seconds, the earlier version of everything comes back and the
  deploy fails.
- **A deploy that takes the last worker or job away** and fails can say that the app is down although
  the earlier version runs again, because that deploy can't tell whether they run. Open the app to see.
- **A job that still runs** when a deploy or a restart stops the jobs' program is cut off after
  10 seconds. See [Workers and cron jobs](workers-and-cron.md#cron-jobs).
- **Their logs and status:** `npx opscrew logs` shows the lines of the app, its workers (by name) and
  its jobs (`cron`), and `--service <name>` those of one of them. `status` says how many copies of each
  run and how often they restarted. Both ask [the server itself](#a-servers-logs).

### Message queues

OpsCrew doesn't set up Azure Service Bus or another queue on Azure, and doesn't price one. Use a broker
of your own and give the app its address as a setting. An app whose jobs run through Redis has its
queue in the cache.

### A network you already have

`--set pins.existingVnetId=<the network's resource id>` puts the app in a virtual network of yours, in
the same region and subscription. Several apps can share one. When the id names another subscription,
`provision` says so before it asks for your approval.

- Each app gets subnets of its own, named after it. Unless you choose others, their ranges are
  `10.42.0.0/23`, `10.42.10.0/24` and `10.42.12.0/24`. Choose free ones with
  `--set network.appSubnetCidr=<range>`, `network.dbSubnetCidr` and `network.privateEndpointSubnetCidr`.
  When a range is outside the network or over another subnet, `provision` says so before it asks for
  your approval. It does the same for Container Apps when the app's range is smaller than a `/27` or one
  that Azure keeps for itself, such as `172.30.0.0/16` or `100.100.0.0/17`.
- For the storage and the cache, OpsCrew adds a private DNS zone for that one name, never one for the
  whole service. So it doesn't collide with a zone your network has, and the names of your other
  accounts and caches stay as they are.
- A network with DNS servers of its own must pass these names on to Azure's (`168.63.129.16`).

### The data task

OpsCrew's data task is one container inside the app's network. It reads the app's database to check a
restored copy, or puts a copy in the database's place. `provision` makes it with the infrastructure of
an app whose database is OpsCrew's, and its approval says so; an app from before gets it with its next
`provision`.

- **On Container Apps** it is a job in the app's own environment, and costs only while it runs.
- **On App Service and on a virtual machine you ask for it,** because it needs a Container Apps
  environment of its own there. Azure charges about 22 USD a month for that one, also while nothing
  runs, and the design's price has it. Turn it on with
  `npx opscrew design --set network.dataSubnetCidr=10.42.14.0/27`, then run `npx opscrew provision`. In
  a network of your own, choose a free range of it, a `/27` or larger. Without the task, a command that
  checks or restores the database starts nothing and says this.
- **It runs only for a command of yours** that checks or restores the database, and ends by itself.
  Nothing can connect to it.
- **The database's password** is in a Key Vault of the task's own, and turned off there as soon as
  Azure's log shows that the task has started, or at the latest when it ends. OpsCrew says so when it
  can't turn it off.
- **It writes a file only for a [move to a server](retarget.md#moving-from-aws-azure-or-google-cloud-to-a-server).**
  A second container of the run encrypts it and sends it to the app's container registry, into a
  repository of its own. That container has no login to the database. The key and the sign-in it sends
  with, which lasts about an hour, are in the task's Key Vault. OpsCrew deletes the repository and
  turns the key off once the new server has the copy.
- **While it restores,** nobody else starts one: a second restore, undo or dump of the same database
  waits a few seconds and stops, also from another computer. Checks go on.
- **What runs by itself in the database** (MySQL's events, jobs of `pg_cron`) also runs on the restored
  copy, because that is a running server. OpsCrew turns the copy's MySQL events off, locks its tables while
  it reads them, and makes the events in the app's database, each on or off as it was, once all rows are
  there. On PostgreSQL it reads one moment of the copy, whatever writes there meanwhile. But a job that
  sends mail or calls an address does so from the copy too, as long as the copy exists.
- **PostgreSQL with logical replication:** a restore stops before any change when the app's database has a
  subscription or a logical replication slot. Drop it, restore, and set it up again.
- **MySQL that remembers old passwords:** a restore needs `password_history` and
  `password_reuse_interval` at 0, and stops before any change when they aren't.
- **Names that are OpsCrew's:** the databases `opscrew_data_try`, `opscrew_data_events`,
  `opscrew_data_new`, `opscrew_data_old` and `opscrew_data_base`, and the MySQL user `opscrew_data`.
  Don't use them for your own: a restore deletes what has one of these names.
- **If you stop OpsCrew while the task runs,** run the same command again before the next `provision`: it
  follows the task to its end and takes the login's address out of the job. Azure may refuse to change a
  job that names a login that is turned off.

### An app on a virtual machine

With `--set compute=vm-compose`, the app runs on one Ubuntu server with Docker Compose, behind Caddy.

- **HTTPS:** only the ports 80 and 443 are open, and port 80 only leads to HTTPS. Caddy gets free
  certificates from Let's Encrypt and renews them, for your domain and for the name the server has at
  Azure (`<name>.<region>.cloudapp.azure.com`), which works without a domain. Every Azure customer
  shares Let's Encrypt's weekly limit for that name; your own domain has a limit of its own.
- **Deploys:** the workflow starts a script on the server through Azure's Run Command, so there is no
  SSH, port 22 is closed, and the workflow holds no key. The first deploy also installs Docker. The
  server reads the app's values from the Key Vault and its image from the registry with its own
  managed identity. The values are in no file, workflow or log; Docker keeps them on the server as the
  container's settings. When one is missing or the image can't be pulled, the run fails and says so,
  and the app stays as it was. When the new version starts but
  [doesn't keep answering](#when-a-deploy-counts-as-done), the server starts the last one that did
  again. What the failed one logged is in `/opt/opscrew/failed.log`, and the run says how to read it.
- **Nothing answers before the first deploy.** Later, a deploy that changes something restarts the app:
  Caddy holds requests for up to 30 seconds meanwhile.
- **Data:** keep it in the database, the cache or object storage. OpsCrew keeps no volume for the app on
  the server and doesn't back the server up.
- **Who can read the values:** the workflow's identity can run commands on the server, so whoever can
  change the workflow or deploy to its GitHub environment can read them there.

### A server's logs

The lines stay on the server. `opscrew logs`, and `status` for an app with workers or jobs, ask it
through Azure's [Run Command](https://learn.microsoft.com/azure/virtual-machines/linux/run-command),
as each deploy does.

- **It runs as root on the server.** It is one fixed script of OpsCrew's that only reads: which of the
  app's containers run, and their lines. It never prints their settings, and ends after 45 seconds. The
  identity you run OpsCrew with needs the right to use Run Command, such as the role Virtual Machine
  Contributor on the app's resource group. That right also lets it run any other script there.
- **The newest lines only:** Azure gives back 4 KB at most. OpsCrew packs the lines, and shows the
  newest that fit; `--service <name>` and `--since` narrow them down.
- **One script at a time:** while a deploy runs on the server, `logs` says so and changes nothing. A
  deploy that finds `logs` there waits for it.
- **No `--follow`** and no `--failed`. An answer takes about half a minute.

## 4. Guardrails & security checks

Every Azure plan is checked deterministically by `@opscrew/secops` before you are asked to approve it:

- **Strict GitHub OIDC:** Fails closed if `azurerm_federated_identity_credential` omits `https://token.actions.githubusercontent.com`, `api://AzureADTokenExchange`, or uses a wildcard `subject`.
- **Resource-group RBAC:** Refuses `Owner`, `User Access Administrator`, and subscription-wide `Contributor`.
- **No retiring Redis:** Blocks `azurerm_redis_cache` and provisions Azure Managed Redis.
- **Private databases, cache & storage:** Enforces no public network access on Flexible Server, Azure Managed Redis and Storage Accounts, also when a plan doesn't say, and TLS 1.2+ / private blobs / `shared_access_key_enabled = false` on Storage Accounts.
- **No secrets in Terraform state:** Terraform creates only the `azurerm_key_vault` shell; OpsCrew writes the values to it after you approve the plan's hash.
- **Explicit log retention:** Blocks Log Analytics workspaces without `retention_in_days` between `30` and `730`.
- **NSG checks:** Refuses inbound rules exposing ports `22`, `3306`, `5432`, `6379`, or `27017` to `Internet`, `*`, `0.0.0.0/0`, or `::/0`.

Guardrails cannot be disabled silently — relaxing one requires an explicit reason under `target.exceptions` in `opscrew/plan.yaml`.

## 5. Custom domains with Cloudflare

When your domain stays on Cloudflare (`dns.provider: cloudflare`), `npx opscrew provision` needs a
Cloudflare token that can edit DNS in the domain's zone (`CLOUDFLARE_API_TOKEN`). Without the token,
or when the token can't see the zone, it stops before it changes anything.

**When the app gets another domain,** `npx opscrew provision` first deletes the records it wrote at the
domain before, right before it applies the infrastructure plan: a Cloudflare plan of its own that you
approve by its hash with the app's name typed (`--confirm <app>` in a script). Only records with OpsCrew's
comment that lead to this app go. If you refuse, or a record at the new domain is in the way
of the app's, nothing is changed. The records for the certificate check stay while anything else is at
the domain before. When OpsCrew can't reach that domain's zone, it lists the records for you to delete and goes on.
For an app on a server, it knows the domain before from the last run on the same computer.
While a [move](retarget.md) from a server to the cloud is under way it deletes none of them, and lists them for you to
delete once the move has ended.

After the infrastructure apply, OpsCrew shows a **Cloudflare records plan** with the two records your
domain needs, both DNS only (not proxied):

- the `asuid.<domain>` TXT record, which Azure checks to confirm you own the domain (the plan names
  it but leaves its value out);
- the domain's `CNAME` to the app's Azure host name (the `app_fqdn` output). On VM + Compose, it is an
  `A` record to the server's IP (the `static_ip` output), and there is no `asuid` record. The next
  deploy gives the server the domain, so merge OpsCrew's pull request after a change of domain. At the zone apex, a Container App
  gets an `A` record to its environment's IP (the `static_ip` output), as Azure requires there. For App
  Service, Cloudflare turns the `CNAME` into addresses there. With your DNS elsewhere, use that provider's
  `ALIAS` or `ANAME` record at the apex, or an `A` record to the IP address that the Azure portal shows
  under the web app's **Custom domains**.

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
An app that moves to another compute, or is made anew, gets its binding in the second plan too: until
OpsCrew has changed the domain's records, the domain points at the old app, and Azure makes no
certificate for the new one.

If your DNS isn't on Cloudflare, OpsCrew lists the records for you to create yourself. It can't tell a
root domain (`example.com`) from a subdomain there, so for a Container App it also lists the `A`
record to the environment's IP to create instead of the `CNAME` when the domain is the root. App
Service at a root domain needs an `A` record to the app's inbound IP address, which you create
outside Cloudflare yourself. Once the records are in place, turn on the binding with
`npx opscrew design --set compute.customDomain=true`. When the app then moves to another compute, or is
made anew, `provision` leaves the binding out and says so: change the records to the new ones it lists and
run it again.

In a script, run `npx opscrew provision --plan-only` first. After the first apply, it also prints the
Cloudflare records plan's hash, which you pass as one more `--approve`. `--yes` never approves it. The infrastructure plan is saved too: `--approve` with its hash applies exactly the plan you reviewed, without planning again. A hash whose plan was already applied plans afresh, and that new plan needs its own approval.
The domain's binding is planned only once the records are in DNS, so a script can't approve it in
the same run. That run applies the rest and saves the binding's plan, prints its hash, and stops
there. Run `npx opscrew provision --approve <that hash>` to bind the domain with exactly that plan.

`npx opscrew status` shows the app's address (`app_fqdn`). `npx opscrew verify` checks the domain, or
that address when there's no domain.

## 6. Day-2 operations & destroy

- `opscrew status`: whether the Container App runs, its address and the managed services, read through Azure's API. `opscrew verify` checks your access and that the app answers over HTTPS.
- `opscrew logs`: the app's lines from the app's Log Analytics workspace, secrets masked, oldest first. On VM + Compose it [asks the server](#a-servers-logs). On App Service it shows nothing until a `provision` has turned the workspace on for the app, which OpsCrew 0.2.17 and earlier didn't do; `--since` and `--tail` work. It can't follow (`--follow`), read one service (`--service`, except on VM + Compose) or a failed release (`--failed`), and says so. It reads the workspace of the environment's own infrastructure, so run it on the computer that provisioned the app. When OpsCrew can't read which one that is, `logs` uses `AZURE_LOG_ANALYTICS_WORKSPACE_ID` and says so; `rotate` stops before any change, whatever `AZURE_KEY_VAULT_URL` names, also after a first provision that stopped before the Key Vault was there.
- `opscrew drift`: compares the infrastructure files with your plan and names what was changed at Azure outside OpsCrew, setting by setting, the fewest and most copies (`minReplicas`, `maxReplicas`) included. It changes nothing.
- `opscrew advise`: advice on cost and safety, and to raise the most copies once autoscaling has run all of them for 24 hours. It changes nothing.
- `opscrew secure`: scans the repository and your domain's settings. Azure runs the servers, so there is no server check.
- `opscrew snapshot list` and `opscrew snapshot`: list the backups Azure keeps of the app's Flexible Server database, and take one once you approve its hash. The approval names your Azure subscription, the database and the backup, and OpsCrew checks the subscription again right before it takes it. `opscrew restore --drill` proves that one restores, in a throwaway database server that costs money while it runs, `opscrew snapshot delete <id>` deletes one you took, and `opscrew snapshot schedule on --keep <days>` sets how long Azure keeps its daily ones: see [Snapshots and restores](snapshots.md#on-aws-azure-and-google-cloud). `opscrew restore <id>` puts one back in the app's own database, which keeps its address and login: see [A restore on AWS, Azure or Google Cloud](snapshots.md#a-restore-on-aws-azure-or-google-cloud).
- `opscrew rotate app:<NAME>`: writes a secret's new value to the app's Key Vault once you approve its hash, which also names the vault and your Azure subscription. Set the variable to the new value in your terminal first, and start a deploy afterwards; for a value OpsCrew generates, set nothing: it makes a new one. OpsCrew keeps no old value, so there is no undo. If Azure stops answering halfway, OpsCrew says which secrets were written and which aren't confirmed; run the same command again, which is safe. `opscrew rotate database` gives the database a new password first, then writes it to the vault. The running app may keep the old value for up to 30 minutes on Container Apps and a day on App Service, and on VM + Compose until the next deploy; a deploy gives it the new one at once. After a new database password, start that deploy right away: the old one no longer works. A name's underscores are dashes there (`APP-SECRET` for `APP_SECRET`).
- The infrastructure's state (`terraform.tfstate`, beside the files in the app's infrastructure folder) stays on the computer that ran `opscrew provision`, and the [recovery copy](secrets-recovery.md) doesn't hold it: keep a copy of it yourself. On a computer without it, `status`, `drift`, `advise`, `snapshot` and `rotate` say so and read nothing.
- `opscrew stop`, `start` and `restart` act on the whole app: [how, and what a stopped app costs](start-stop.md#on-aws-azure-and-google-cloud).
- Not on Azure: `opscrew rollback` (revert the commit and push instead). `opscrew retarget` [moves an app to Azure](retarget.md#moving-to-aws-azure-or-google-cloud) from a server or your Portainer, and [from Azure to a server](retarget.md#moving-from-aws-azure-or-google-cloud-to-a-server), as long as its storage has no files.
- OpsCrew also refuses these on Azure, changing nothing, and says what to do instead: `opscrew dns` (set `dns.domain` in `opscrew/plan.yaml` and run `opscrew provision`), `opscrew values set` and `unset` (use `rotate`, or `app.env` and `opscrew provision`), `opscrew promote` and `env set --from <environment>` (each environment deploys its own branch), `opscrew db promote`, `db replica rebuild` and `db retire-source` (Azure runs the database), `opscrew portainer`, `addon` and `unlock` (OpsCrew puts none of those beside the app), and `opscrew cloudflare move` (move the zone with its records in the Cloudflare dashboard).
- `opscrew destroy` — requires SHA-256 plan-hash approval plus typing your app's name (`allowDestroy: true`). Once the Azure resources are gone, it shows a Cloudflare plan that deletes the records OpsCrew wrote for your domain (the `asuid` TXT record and the domain's record), approved with the same typed name (`--confirm <app>` in a script). It deletes only the records this deployment wrote, those with OpsCrew's comment (Managed by OpsCrew) and the exact name, type and content the deployment's outputs gave them. Every other record in the zone stays, including another deployment's record at the same name. It keeps the validation records while another deployment's address record sits at the domain (they can be the same for both), and when the outputs list validation records, it removes the records of the domain the deployment was provisioned for, even when the plan now names another domain or none. Without validation records it uses the domain of the last `opscrew provision` on this computer; without one, the plan's, and it says so. Without a Cloudflare token, when the token can't see the zone, or when your DNS isn't on Cloudflare, the destroy still finishes and lists the records for you to delete yourself. Delete them: left behind, a CNAME points your domain at an App Service (`*.azurewebsites.net`) name that anyone in Azure can create again once it is released, or at a Container App name (`*.azurecontainerapps.io`) that can often be created again, and an A record (a Container App's at the zone's root, or a VM's) points at an IP Azure may give to another customer. Either way, someone else could then serve their own site at your domain. If you refuse the records plan or a Cloudflare call fails, OpsCrew names the records left, and a later destroy has nothing left to delete, so it won't ask again: delete them in the Cloudflare dashboard (DNS → Records).

