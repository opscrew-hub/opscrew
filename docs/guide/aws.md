# Deploy to Amazon Web Services (AWS)

OpsCrew can deploy your app to **managed AWS services**: ECS on Fargate or EC2, EC2 + Docker
Compose, Lightsail Containers, Lambda Web Functions, RDS for PostgreSQL or MySQL, ElastiCache for
Valkey, CloudFront and CloudWatch.

## 1. Choose AWS

AWS is part of OpsCrew: there is nothing to install. Choose **Amazon Web Services (AWS)** when
`npx opscrew interview` asks where the app should run. It is offered to every app with a web
process, not to a mail server or an app that only runs in the background. It usually costs more than
a server from the providers above it in the list.

If you use Claude Code, you can also install the guidance plugin `opscrew-aws@opscrew` beside the
`opscrew` plugin.

## 2. Authenticate to AWS

OpsCrew never asks you to paste keys into chat and never stores long-lived AWS keys in GitHub
Secrets. On your computer, authenticate with short-lived credentials:

- **Recommended:** AWS IAM Identity Center (`aws sso login` + `AWS_PROFILE`)
- Or set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (and optional `AWS_SESSION_TOKEN`) plus
  `AWS_REGION` in your terminal environment.

For CI/CD deployments from GitHub Actions, OpsCrew provisions a **keyless GitHub OIDC IAM role**
pinned to your exact repository and environment (`StringEquals` on `sub`). Zero static AWS keys are
stored in GitHub. A repository created, renamed or transferred since 15 July 2026 has the IDs in its
subject too (`repo:<owner>@<owner ID>/<repo>@<repo ID>:environment:<env>`): provision asks GitHub
which one yours has and trusts exactly that. If you rename or transfer the repository later, run
`npx opscrew provision` again, or AWS refuses its deploys.

The role trusts your account's GitHub OIDC identity provider (`token.actions.githubusercontent.com`).
Provision checks whether the account has one, which needs `iam:ListOpenIDConnectProviders` for
the credentials OpsCrew uses; if AWS refuses that read, provision stops and says so. In an account
without one, the plan creates it with your app, and `opscrew/plan.yaml` records that once the
apply succeeds (`createOidcProvider: true` on the target). The provider is shared by the whole
account, so `opscrew destroy` keeps it: before the destroy it removes the provider from your app's
OpenTofu state through a plan of its own, which you approve by typing the app's name, and leaves it
in AWS. Delete it in the IAM console once nothing uses it. EC2 + Compose deploys over SSH and
needs no provider.

With a database in a container on EC2 (`ec2-ebs-*`), `status` and `snapshot delete` read how long AWS
really keeps the daily snapshots, which needs `dlm:GetLifecyclePolicies` and
`dlm:GetLifecyclePolicy`. If AWS refuses either, they say so and show no number of days; everything
else works.

The deploy workflow reads the role from the GitHub Actions variable `OPSCREW_AWS_DEPLOY_ROLE_ARN`,
which you add before the first merge: the deploy setup pull request says where its value comes from.
Every other environment and [app](several-apps.md) in the repository has a variable of its own, named
as its deploy secrets are: `OPSCREW_STAGING_AWS_DEPLOY_ROLE_ARN` for staging, for example.

OpsCrew 0.2.17 and older used one name for all of them. The next `npx opscrew provision` of such an
environment changes its workflow and opens a pull request. Before you merge it, add the variable it
names, and check that `OPSCREW_AWS_DEPLOY_ROLE_ARN` still has the value of the first app's prod.

## 3. Choose a preset and customize with `--set`

After the interview, run:

```bash
npx opscrew design
```

OpsCrew prices three opinionated presets and explains **why** each service was picked alongside
cheaper/higher-availability alternatives:

| Preset | Typical compute | Best for |
| --- | --- | --- |
| `aws-lean` | EC2 + Compose for an app with a database, a cache, a storage bucket, workers or cron jobs that run a command; otherwise Lightsail Containers. Lambda Web Functions instead for a JavaScript or TypeScript app with under 1,000 users a month, without websockets and without environment variables, in a region that has them | Side projects, low-traffic apps, tight budgets |
| `aws-balanced` | ECS Fargate behind an ALB + RDS Single-AZ | Production SaaS with managed upgrades and zero server patching |
| `aws-production-ha` | ECS Fargate multi-task + RDS Multi-AZ | High-availability workloads with strict uptime needs |

Override any individual component decision with repeatable `--set` flags:

```bash
npx opscrew design --option aws-balanced --set compute.service=ec2-compose --set pins.noNat=true
```

An app with [`app.single: true`](zero-downtime.md#an-app-whose-web-process-must-never-run-twice-appsingle)
(whose web process must never run twice) is refused on Amazon ECS (`ecs-fargate`, `ecs-ec2`), AWS
Lambda (`lambda-web`, `lambda-event`) and Amazon Lightsail (`lightsail-containers`), because those
computes can start a new copy beside the old one. Choose a server with
`opscrew design --set compute=ec2-compose` (which stops the old container first), or remove
`app.single`.

A later `design` keeps the choices you made with `--set`, and says which. Give another value to change
one, or remove it from `target.pins` or `target.choices` in `opscrew/plan.yaml`. Another `--option`
brings its own compute. An app that is deployed also stays on its compute, with its sizes, until you
give `--set compute=<compute>` or another `--option`: design says which compute it would pick now.
Moving deletes the service that runs, with its address, once you approve that plan.

**What a change deletes is said twice.** `design` compares its choice with what is deployed, and warns
in each run when AWS would delete the app's database, cache, bucket or server for it, or make the
database anew: for MySQL instead of PostgreSQL, or to encrypt it. The approval of `provision`, and
`provision --plan-only`, name each of them from the plan itself, whatever caused it. A database made
anew starts empty, and OpsCrew sets its password again. That needs the computer that set the app up,
or its values from `npx opscrew secrets restore`: without them, that `provision` stops before the
approval.

**A deployed app stays in its region and its AWS account,** where its network and data are. OpsCrew
can't move it to another one yet: `design` refuses `--set region=<region>`, and `provision` (also with
`--plan-only`), `rotate`, `snapshot` and `destroy` stop before anything else when the plan or the
credentials in your terminal name another place than the one the state on this computer does. OpsCrew
gives OpenTofu the plan's region itself, so `TF_VAR_aws_region` or a tfvars file doesn't change it. To
start anew elsewhere, copy the data out yourself and run `npx opscrew destroy` first.

### The app's database and cache

An app that uses PostgreSQL or MySQL gets an RDS database, and one that uses Redis, or a job
queue on it, an ElastiCache for Valkey cache with one node. Both are in private subnets, where only the app reaches them.
OpsCrew connects the app to them: it sets `DATABASE_URL`, `REDIS_URL` or your framework's own
variables.

- **The password is OpsCrew's.** RDS creates the database with a password AWS manages. After the
  apply you approved, OpsCrew sets one of its own through the RDS API, as the approval says, and
  writes it to the app's settings. It is never in the infrastructure files or the state. This
  computer keeps it, and so does the [recovery copy](secrets-recovery.md).
- **Connections to the database are encrypted when the app's driver does it** from what OpsCrew gives
  it. Then the database refuses any other. Where OpsCrew can't make the driver use TLS (an app with
  `DB_HOST` and Node's `pg`, or most MySQL drivers, for example), the database also takes connections
  without it, only from the app's private network. `design` and the approval say which one
  it is. `npx opscrew design --set database.requireTls=true` (or `false`) changes it, without a
  restart. A database that an earlier OpsCrew made stays as it is: to change it, attach a parameter
  group with `rds.force_ssl` (PostgreSQL) or `require_secure_transport` (MySQL) in the AWS console
  and restart it.
- **Its disk has 20 GB**, or what `npx opscrew design --set database.storageGb=<GB>` asks for before
  OpsCrew makes the database. Later, enlarge it in the RDS console (Modify, then Allocated storage),
  while the app runs, or turn on its storage autoscaling there: OpsCrew leaves both alone, and
  `design` refuses another size. AWS can't make a disk smaller.
- **A new database runs PostgreSQL 17 or MySQL 8.4**, as on a server. One that is there keeps its
  version: OpsCrew never upgrades it, and `provision` stops when it can't read which one it is. To
  upgrade it, use the RDS console
  ([PostgreSQL](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_UpgradeDBInstance.PostgreSQL.html),
  [MySQL](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_UpgradeDBInstance.MySQL.html)),
  and later plans leave the new version alone. OpsCrew's parameter group (`opscrew-<app>-<environment>-db`,
  on a database with the TLS setting above) fits one major version. For a new major version, choose
  AWS's default group for it in the console. Then run `npx opscrew provision`: it replaces OpsCrew's
  group with one for the new version, which asks you to approve a deletion, and attaches it. The
  database uses it once you restart it. Until then AWS's default group holds, which can refuse
  connections without TLS.
- **MySQL 8.4's sign-in** (`caching_sha2_password`) needs TLS or the server's
  RSA key. Drivers get the key by themselves (PHP's from 7.4.4, Go's, Elixir's MyXQL, Ruby's
  `trilogy` from 2.11) or use TLS when the server has it (mysqlclient, Ruby's `mysql2`,
  Connector/J, .NET's). Two need a change, and `design` says so: Node's `mysql`
  [doesn't support MySQL's sign-in plugins](https://github.com/mysqljs/mysql#connection-flags), so use
  `mysql2`; PyMySQL and aiomysql need
  [the `cryptography` package](https://pymysql.readthedocs.io/en/latest/user/installation.html).
  OpsCrew doesn't pick MySQL 8.0 for them:
  [AWS ended its standard support](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/MySQL.Concepts.VersionMgmt.html)
  on July 31, 2026, and charges extra for it since. See
  [MySQL's own page](https://dev.mysql.com/doc/refman/8.4/en/caching-sha2-pluggable-authentication.html)
  on the sign-in.
- **Whose certificate it is, the app doesn't check:** RDS's certificate authority isn't one that
  drivers know. So for `node-postgres` the address says `sslmode=no-verify`.
- **The cache takes only connections with TLS.** `REDIS_URL` says so (`rediss://`), and PHP's clients
  read it from the host. An app that reads only `REDIS_HOST` must turn TLS on in its Redis client, or
  read `REDIS_URL`: `design` and the pull request say when that's your app.
- **New password:** `npx opscrew rotate database`. On EC2 + Compose it makes the password, and your
  next `npx opscrew provision` sets it and gives it to the deploy.
- **Your own database or cache instead:** remove `components.database` or `components.cache` from
  `opscrew/plan.yaml` and give the app its address in its variable.
- **An app that already has a database or a Redis keeps it.** When the app's `DATABASE_URL` or
  `REDIS_URL` (or `DB_HOST`, `REDIS_HOST`) is set to one that OpsCrew didn't connect it to, it stays,
  and the approval names it. `npx opscrew design --set database.connect=true` (or `cache.connect=true`)
  moves the app to the plan's, which starts empty: data, jobs and sessions aren't copied.
  `database.connect=false` takes that choice back. When OpsCrew can't see where the variable points,
  on EC2 + Compose from a computer that never deployed the app, say, `provision` stops before it
  plans anything and asks you to name it.
- **Migrations:** each deploy runs them with [the release command](#the-release-command).

Design also offers an opt-in **database in a container on EC2 + EBS** (`ec2-ebs-postgres`,
`ec2-ebs-mysql`, `ec2-ebs-mariadb`, or `ec2-ebs-mongodb`, chosen with `--set database.service=ec2-ebs-postgres`) on a
dedicated private server behind an existing NAT Gateway (`ecs-fargate` or `ecs-ec2` with
`production-ha`):

- **Dedicated private EC2 + EBS behind an existing NAT Gateway:** runs an ARM Graviton (`t4g.*`) or
  x86 (`t3.*`) database machine in a private subnet with **no public address**
  (`associate_public_ip_address = false`) and zero public security-group ingress (`~$8.62–$9.37/mo` on
  `t4g.micro` + 20 GiB `gp3` + daily snapshots, `$0` extra VPC endpoints; the existing NAT Gateway
  also bills `$0.045/GB` for outbound traffic such as image pulls and package updates).
- **When there is no NAT Gateway, or on `ec2-compose`:** `design` offers RDS (`$14.00/mo`) and
  explains why. Running the database on the app's own `ec2-compose` server (co-located placement) is
  not supported yet. OpsCrew never puts a database machine in a public subnet and never enables SSM
  Interface Endpoints (`+$14.60–$21.90/mo`, which would bring EC2+EBS to `~$23.22–$31.27/mo`, more
  than RDS).
- **Disk safety:** the EBS volume is located and mounted in `/etc/fstab` strictly by its EBS volume
  ID (`/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_<id>`), never by `/dev/xvdf` or filesystem
  UUID (because a restore copy carries the live disk's UUID). A volume that already holds a filesystem
  or signature — or cannot be probed cleanly — is never formatted again, and a newer OS image or boot
  script never replaces the database machine unasked.
- **Zero secrets in state or boot scripts:** passwords are set and rotated out-of-band over AWS
  Systems Manager via a short-lived parameter (deleted immediately after), without restarting the
  container. For PostgreSQL, OpsCrew creates two separate non-superuser logins: `app_owner` (used by
  `app.releaseCommand` to run migrations) and `app_runtime` (used by the running app, with no right to
  change tables).
- **Backups and `destroy`:** Amazon Data Lifecycle Manager (`aws_dlm_lifecycle_policy`) takes daily
  EBS snapshots (`$0` schedule fee, `$0.05/GB-mo` incremental) of this database's disk alone, which it
  finds by the disk's `OpsCrewBackup` tag (`<app>/<environment>`). `opscrew status` shows the days that
  AWS keeps them, also when that isn't what the plan says or the schedule is stopped. Snapshots you
  take by hand stay until you delete them. `opscrew destroy` waits for a
  completed final EBS snapshot by default (stopping before deleting anything if the volume cannot be
  read or the snapshot does not finish), or deletes tagged daily snapshots under `--delete-data` +
  typed confirmation, stops the database machine before detaching the volume, and warns about any
  daily snapshots remaining outside Terraform state.

Design also offers opt-in **Amazon Aurora Serverless v2** (`aurora-postgres-serverless-v2` or
`aurora-mysql-serverless-v2`, chosen with `--set database.service=aurora-postgres-serverless-v2`)
for intermittent, staging/preview, or bursty workloads on `ecs-fargate`, `ecs-ec2`, or
`ec2-compose` (refused on `lightsail-containers` and `lambda-web`, which have no private VPC
database access). OpsCrew never makes Aurora the silent default for steady small `lean`/`balanced`
apps because always-on `0.5 ACU` costs more than RDS `db.t4g.micro`:

| Storage mode | ACU rate (`us-east-1`) | Storage | I/O requests | `0 ACU` idle-day (2 h/day at 0.5 ACU, 10 GB) | `0.5 ACU` always-on floor (10 GB) |
| --- | --- | --- | --- | --- | --- |
| **Aurora Standard** (default) | `$0.12` / ACU-hr | `$0.10` / GB-mo | `$0.20` / 1M I/O | `~$4.60/mo` + I/O | `~$44.80/mo` + I/O |
| **Aurora I/O-Optimized** (`--set database.storageType=aurora-iopt1`) | `$0.16` / ACU-hr | `$0.225` / GB-mo | `$0` | `~$7.05/mo` | `~$60.65/mo` |
| **Managed RDS `db.t4g.micro` Single-AZ** (comparison) | fixed instance | 20 GiB gp3 included | `$0` | `$14.00/mo` | `$14.00/mo` |

```bash
npx opscrew design --option aws-balanced \
  --set database.service=aurora-postgres-serverless-v2 \
  --set database.minAcu=0 --set database.maxAcu=4 \
  --set database.secondsUntilAutoPause=300
```

- **Minimum versions for `0 ACU` auto-pause:** Aurora PostgreSQL `16.3+`, `15.7+`, `14.12+`, `13.15+`
  (or `17.x`; OpsCrew defaults to `16.6`), and Aurora MySQL `3.08.0+` (OpsCrew defaults to
  `8.0.mysql_aurora.3.08.1`). Earlier versions are refused when `minAcu=0`. `secondsUntilAutoPause`
  must be between `300` and `86400` seconds, and `backupRetentionDays` between `1` and `35` (Aurora
  does not permit `0`).
- **Auto-pause (`0 ACU`) resume latency & silent blockers:** waking from pause adds ~15 seconds of
  resume latency (or >30 seconds after 24+ hours of deep sleep) — configure your client with
  `connectTimeout > 15s` and connection retries. `pg_cron` and MySQL Event Scheduler jobs do not
  wake a paused writer and are skipped while paused. **AWS emits no error** when a silent blocker
  prevents pausing (billing the `0.5 ACU` floor instead): keep app idle connection pools at `min=0`,
  keep `/health` free of DB queries, and avoid RDS Proxy, logical/binlog replication, Aurora Global
  Database, Zero-ETL, and Babelfish if you rely on `0 ACU` pause.
- **Security, TLS, and non-superuser PostgreSQL roles:** Aurora clusters always enforce encryption
  at rest (`storage_encrypted = true`), private-only `db.serverless` instances
  (`publicly_accessible = false`), and TLS in the cluster parameter group (`rds.force_ssl=1` for
  PostgreSQL, `require_secure_transport=ON` for MySQL). Cluster master passwords are set and rotated
  out-of-band via `ModifyDBCluster` (never `ModifyDBInstance`, and never stored in `.tfstate`). For
  `aurora-postgres-serverless-v2`, OpsCrew provisions separate non-superuser `app_owner` (migrations
  via `app.releaseCommand`) and `app_runtime` (app runtime `DATABASE_URL`) roles via its ephemeral
  in-VPC data task and rotates all logins together on `npx opscrew rotate database`.
- **`destroy` & `status`:** `opscrew status` reports live cluster status, ACU bounds, auto-pause
  setting, and storage mode (`Standard` vs `I/O-Optimized`). On `production-ha`, `opscrew destroy`
  disables `deletion_protection` if enabled after your hash-bound typed approval, removes
  `db.serverless` instances before the cluster, and keeps a final cluster snapshot billed at
  `$0.021/GB-month` unless you pass `--delete-data` (which deletes that final cluster snapshot
  immediately after the cluster is destroyed).

### MongoDB on AWS (`ec2-ebs-mongodb` and `mongodb-atlas-aws`)

When your app uses MongoDB on AWS, OpsCrew offers two private-network paths — and refuses
public-only tiers (`M0`, `M2`, `M5`, `Flex`), Amazon DocumentDB, and Amazon Keyspaces (for
Cassandra):

| Service | How it runs | Private networking | Starting price (`us-east-1`, verified `2026-12-27`) |
| --- | --- | --- | --- |
| **`ec2-ebs-mongodb`** (auto-picked on `production-ha` behind existing NAT) | Dedicated private EC2 Graviton (`t4g.small`, 2 GiB RAM) + `50 GiB gp3` EBS running digest-pinned `mongo:8.0` | Private VPC subnet (`associate_public_ip_address = false`, zero public ingress, `$0` extra VPC endpoints) | `~$17.53–$19.40/mo` (plus `$0.045/GB` outbound NAT traffic) |
| **`mongodb-atlas-aws`** (explicit opt-in via `--set database.service=mongodb-atlas-aws`) | MongoDB Atlas Dedicated `M10+` cluster in AWS (`backup_enabled = true`, Continuous PITR enabled) | AWS VPC Peering (`$0` Atlas fee, default) or AWS PrivateLink (`--set database.privateLink=true`, `+$14.60/mo` 2-AZ AWS Interface Endpoints); `0.0.0.0/0` IP access list is never opened | `$56.94/mo` (`$0.078/hr`, `~$0.08/hr`, `M10` + VPC Peering) or `$71.54/mo` (`M10` + PrivateLink) |

```bash
# Dedicated private EC2 + EBS MongoDB 8.0 (auto-picked on production-ha)
npx opscrew design --option aws-production-ha

# Explicit MongoDB Atlas Dedicated M10+ with VPC Peering ($56.94/mo) or PrivateLink (+$14.60/mo)
npx opscrew design --option aws-balanced --set database.service=mongodb-atlas-aws
npx opscrew design --option aws-balanced --set database.service=mongodb-atlas-aws --set database.privateLink=true --set database.iamAuth=true
```

- **No silent Atlas selection:** OpsCrew never picks MongoDB Atlas automatically on any preset. On
  `aws-lean` or `aws-balanced` (where no NAT Gateway placement is present for `ec2-ebs-mongodb`),
  `design` stops and shows the whole price of each option (including why SSM Interface Endpoints
  would push `ec2-ebs-mongodb` to `~$32.13–$41.30/mo`) until you choose `--option aws-production-ha`
  or `--set database.service=mongodb-atlas-aws`. Both services are refused on `lightsail-containers`
  and `lambda-web`.
- **Atlas authentication & zero secrets in Terraform state:** export MongoDB Atlas **OAuth 2.0
  Service Account** environment variables (`MONGODB_ATLAS_CLIENT_ID`,
  `MONGODB_ATLAS_CLIENT_SECRET`, and `MONGODB_ATLAS_ORG_ID`) before running `provision`, `rotate`,
  `snapshot`, `restore`, `status`, `drift`, or `destroy` (`provision`, `drift` and `destroy` stop
  before `tofu plan` if any is missing). Give the service account the organization role
  **Organization Project Creator**, not Organization Owner: OpsCrew only creates a project of its own
  and works inside it, and [whoever creates a project is its Project
  Owner](https://www.mongodb.com/docs/atlas/tutorial/manage-projects/). If you replace the service
  account later, give the new one **Project Owner** on that project. OpsCrew pins `mongodb/mongodbatlas ~> 2.0` **only** when `mongodb-atlas-aws` is selected
  and **never** writes `mongodbatlas_database_user` into HCL or `.tfstate`. SCRAM-SHA-256 users
  (`opscrew_a` / `opscrew_b`) or `MONGODB-AWS` IAM role users (`--set database.iamAuth=true`) are
  managed strictly out-of-band through the Atlas Admin API v2, and `MONGODB_URI` is written directly
  to your AWS secret store.
- **`ec2-ebs-mongodb` local auth, kernel check, TLS & least privilege:** on first boot, the database
  host checks the running Linux kernel (refusing Linux `6.19.0`–`7.0.13` per MongoDB
  `SERVER-121912`, reading `/proc/version_signature` on Ubuntu 7.0 kernels; `provision` then stops
  with the commands that update the kernel and set the database up again), generates a local X.509
  admin certificate (`chmod 600` on the EBS volume), and creates the `opscrew` app login out-of-band
  with least-privilege `readWrite` + `dbAdmin` roles on `app` alone (never cluster `root`, never
  putting passwords in `user_data` or `.tfstate`, and never restarting `mongod` on rotation).
  Because ECS Fargate tasks do not mount the DB host's self-signed `ca.crt`, `ec2-ebs-mongodb`
  connects with `tls=true&tlsAllowInvalidCertificates=true` inside the private VPC security group
  (matching RDS's `sslmode=no-verify`); MongoDB Atlas uses public-CA TLS (`tls=true`).
- **A first start that was cut (`ec2-ebs-mongodb`):** if the database machine stops while MongoDB is
  set up for the first time, MongoDB still asks everyone to sign in and nobody can yet. `provision`
  stops and names the command that runs the setup again on the machine
  (`sudo cloud-init clean --reboot`). It goes on where it stopped and deletes no data.
- **Transactions on `ec2-ebs-mongodb`:** MongoDB runs as a replica set of one member (`rs0`), which
  [Prisma](https://www.prisma.io/) and multi-document transactions need, also after a restart and a
  restore. The address OpsCrew writes to your app's settings has `replicaSet=rs0&directConnection=true`:
  the member goes by a name that only the database machine knows, so the driver uses the address it is
  given instead of asking for another. Keep both options if you build the address yourself. A driver too
  old to know `directConnection` (from before about 2020) can't connect.
- **Atlas's disk and tiers:** each tier takes a largest disk: `M10` 128 GB, `M20` 255 GB, `M30` 512 GB,
  `M40` 1 TB, and `M50` and larger 4 TB
  ([Atlas on AWS](https://www.mongodb.com/docs/atlas/reference/amazon-aws/), read 2026-12-30). `design`
  refuses a larger `database.storageGb`.
- **Atlas in a VPC you already have:** with VPC Peering, Atlas answers to one address block of your VPC
  only. OpsCrew takes the block that your app's subnets are in, and stops the plan with a message when
  they are in more than one: use `--set database.privateLink=true` then, which has no such limit.
  OpsCrew doesn't change the route tables of your VPC, so with peering you add the route to Atlas
  yourself; `design` names it.
- **`destroy` & `status`:** `opscrew status` reports live Atlas cluster state, tier, networking
  mode, authentication mode and backup days (or EC2+EBS MongoDB disk and instance state), and says so
  when it can't read Atlas. A destroy turns `production-ha`'s termination protection off once you
  approved it, and on again if it fails. Because MongoDB Atlas
  permanently deletes all Cloud Backups when a cluster and project are destroyed, `opscrew destroy`
  **refuses without `--delete-data`**, before it asks for any approval or changes anything. To keep
  the data, take a snapshot (`npx opscrew snapshot`) and export it in Atlas to a bucket of your own
  (`$0.125/GB`): a snapshot that stays in Atlas goes with the cluster. Then run
  `npx opscrew destroy --delete-data`. It also blocks while any throwaway drill/restore
  cluster remains and tears down PrivateLink / VPC Peering -> cluster -> project.

Design doesn't offer what OpsCrew can't set up and connect yet: DocumentDB (partial MongoDB API
compatibility), Amazon Keyspaces (Cassandra — incompatible with standard Cassandra workloads), and a database or cache
beside Lambda or Lightsail, which don't reach the private network. A plan that names one is refused
before the apply, and the message says what to do. OpsCrew also runs the app's [workers and cron jobs](#workers-and-cron-jobs).
Jobs that the app's own code starts, with node-cron or APScheduler for example, run where the app runs all the time, once in each
copy of it; on Lambda they don't run on time, and `design` says so.

### The app's files

An app whose code uses S3 gets a private bucket, and signs in to it as itself: **there is no access key
anywhere**, so there is none to leak or renew. `design` shows the price with the rest: what the bucket
holds, the requests and the traffic out, for your users per month.
`npx opscrew design --set storage.storageGb=<GB> --set storage.egressGbPerMonth=<GB>` changes the
figures it counts with; the bucket itself has no limit.

| Where the app runs | How it signs in |
| --- | --- |
| ECS (Fargate or EC2) | A role of its own for its web, worker and scheduled job tasks and its release command |
| EC2 + Compose | The server's role: **every container on that server can read and write the files** |
| Lambda | The function's role |
| Lightsail Containers | It can't: AWS gives those containers no role. OpsCrew refuses a bucket there before it makes anything. Use EC2 + Compose or ECS, or keep your own storage |

The role can list, read, write and delete the files of this one bucket. It can't change the bucket's
settings or delete a file's old versions. The bucket is private, and answers over TLS only.

- **What the app gets:** the bucket's name in the variable its code reads (`S3_BUCKET` when OpsCrew finds
  none, and `design` says so), `AWS_REGION` and `AWS_DEFAULT_REGION`. On Lambda, AWS sets those two, and
  the app reads the bucket's name from its secret store at start, like its other settings.
- **The app gets no key and no endpoint.** Create the client without them, `new S3Client({})` or
  `boto3.client("s3")`, and it finds the sign-in by itself. `design` names the files that pass keys, and
  `npx opscrew adapt` changes them. MinIO's own client can't sign in this way: with it, OpsCrew keeps your
  storage unless you answer `false`, and `adapt` then changes the code to AWS's client.
- **On your own computer** the app can go on using MinIO, or another storage with keys. Put the keys in
  `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, which the client reads by itself, and pass the endpoint
  only when the environment has one:

  ```ts
  const endpoint = process.env.S3_ENDPOINT;
  const s3 = new S3Client(endpoint ? { endpoint, forcePathStyle: true } : {});
  ```

- **AWS keys the app uses for something else** (SES, SQS, Bedrock) go too when they are in
  `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. Before the deploy, give that client keys under names of
  its own, such as `SES_ACCESS_KEY_ID`.
- **The keys of your former storage** stay in AWS's store, where the app no longer reads them. `provision`
  names them: once the app runs with its bucket, delete them there and revoke the key.
- **No file can be public.** An upload that asks for it (`ACL: "public-read"`) fails. Show files through
  the app, or with a link it signs.
- **A signed link works for a few hours at most,** even when the app asks for days, because it ends with
  the sign-in that made it. Sign a link when the page is opened, and don't store it or send it in an email:

  ```ts
  app.get("/files/:id", async (req, res) => {
    const file = await fileOfThisUser(req);
    const command = new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: file.key });
    res.redirect(await getSignedUrl(s3, command, { expiresIn: 300 }));
  });
  ```

- **Uploads from the browser:** when the app signs them, the bucket takes them from the app's own
  addresses only: its domain and `www`, or the address AWS gives an app without a domain.
- **Your own storage stays** when the app's values name a bucket or an endpoint already, in `.env` or in
  what OpsCrew has of the app, and `design` says so. The answer `keepExternalServices.s3` in
  `npx opscrew interview` decides it: `true` keeps your storage, with its name and keys as the app's
  variables, and `false` makes the bucket. OpsCrew doesn't copy files between the two.
- **An app that is deployed already** keeps its storage until you answer `false`, on any computer, also one
  without the infrastructure's state. The app may look for
  its files in the bucket before the next deploy: new copies of the version that runs now can use it right
  after `opscrew provision`. If the bucket is there already, copy the files to it, run `provision`, and then
  deploy. If `provision` makes it, it is empty: run that when nobody uploads files, copy the files as soon as
  the bucket is there, and then deploy. Either way, after the deploy copy once more what is missing in the
  bucket, without overwriting what is there: files uploaded until then may be in the old storage only. A bucket that an earlier OpsCrew made is then connected, and a bucket
  policy or a CORS rule that you set on it by hand is replaced.
- **Going back to your own storage** (`true`) leaves the bucket and its files where they are, and you pay
  for what it holds.
- **`provision` deletes the bucket only when you type its name.** Once the app keeps its files elsewhere
  (`true`), take `target.components.storage` out of `opscrew/plan.yaml` to drop the bucket. The next
  `provision` names the bucket, counts the files, old versions and unfinished uploads in it, says that
  they are gone afterwards, and asks for its name. In a script that is
  `--approve <hash> --confirm <bucket's name>`. Without it nothing changes. Stop uploads
  first: a file that the app stores after OpsCrew deleted the others makes the cloud keep the bucket and the
  apply fail, and another `provision` then finishes it. When `opscrew/plan.yaml` only lost the bucket,
  `opscrew design` puts it back. A plan that would replace the bucket always stops: a setting changed that AWS
  can't change in place, such as the region. Put it back in `opscrew/plan.yaml`.
- **Each environment** has a bucket and a role of its own.

### Transactional email with Amazon SES

When your app sends transactional email (such as Nodemailer, Postmark/Resend/SES libraries, or
`SMTP_*` settings) and has no external email provider already configured, `opscrew design` offers
**Amazon SES** in two modes:

| Service | How the app sends | Works on | Credentials & rotation |
| --- | --- | --- | --- |
| `ses-smtp` (default) | Standard SMTP over STARTTLS on port `587` (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`) | Every AWS compute (`ecs-fargate`, `ecs-ec2`, `ec2-compose`, `lambda-web`, `lightsail-containers`) | Dedicated least-privilege IAM user (`ses:SendRawEmail` on your domain identity and configuration set only); access key created **out-of-band** (never in Terraform state) and converted via AWS's SigV4 HMAC-SHA256 SMTP derivation. On ECS, Lambda, and Lightsail, rotate with zero downtime via `npx opscrew rotate email`. |
| `ses-api` (opt-in) | AWS SDK (`@aws-sdk/client-sesv2` / `boto3.client("sesv2")`) using `SES_REGION` and `MAIL_FROM` | `ecs-fargate`, `ecs-ec2`, `ec2-compose`, `lambda-web` (refused on `lightsail-containers`, which has no app IAM role) | **Zero static credentials:** inline IAM policy on the app's existing role (`ses:SendEmail` + `ses:SendRawEmail` scoped to your domain identity and configuration set). AWS rotates short-lived role credentials automatically. |

Choose `ses-api` or customize options with `--set`:

```bash
npx opscrew design --set email.service=ses-api
npx opscrew design --set email.mailFromSubdomain=ses-bounce --set email.pricingPlan=a-la-carte
```

- **Existing email providers stay untouched:** if your app integrates a dedicated external email
  SDK (`RESEND_API_KEY`, `POSTMARK_API_TOKEN`, `SENDGRID_API_KEY`, `MAILGUN_API_KEY`) or already
  has a non-AWS `SMTP_HOST` value configured, `design` keeps your provider and skips SES. Apps
  whose code merely reads `SMTP_HOST` still receive `ses-smtp` by default once `dns.domain` is set.
- **Configuration set:** OpsCrew creates `aws_sesv2_configuration_set.app` (with sending enabled),
  attaches it as the domain identity's default configuration set when this environment owns the
  identity, and includes its ARN in the app's IAM policy so you can attach Virtual Deliverability
  Manager or SNS/CloudWatch event destinations in AWS without changing IAM permissions. When an
  environment reuses a pre-existing/shared SES domain identity (`data "aws_sesv2_email_identity"`),
  OpsCrew does not modify that shared identity's default configuration set; if the shared identity
  already uses a different default configuration set, keep its sending policy aligned in AWS IAM.
- **DNS records (Easy DKIM 2048-bit, custom MAIL FROM, DMARC):**
  - **Cloudflare DNS:** OpsCrew writes 3 DKIM `CNAME` records, 1 custom MAIL FROM `MX` record
    (`ses-bounce.<domain>` -> `feedback-smtp.<region>.amazonaws.com`, priority `10`), and 1 MAIL FROM
    SPF `TXT` record (`v=spf1 include:amazonses.com ~all`) — all strictly **DNS-only**
    (`proxied = false`) so email validation never breaks. If no `_dmarc.<domain>` record exists,
    OpsCrew creates `v=DMARC1; p=none;` without overwriting an existing policy. If `ses-bounce.<domain>`
    already holds a non-SES `MX` or `TXT` record, `provision` stops and asks you to pick another
    `email.mailFromSubdomain`.
  - **Route 53 (`pins.keepCloudflareDns=false`):** before planning, `provision` inspects Route 53
    for the MAIL FROM subdomain and `_dmarc.<domain>`. Any non-SES record at the MAIL FROM name
    stops the plan; if `_dmarc.<domain>` already exists, OpenTofu omits `aws_route53_record.ses_dmarc`
    so your existing DMARC policy stays untouched; MX, SPF, and DMARC records all set
    `allow_overwrite = false`.
  - **Other DNS providers:** `provision` prints the exact DKIM, MAIL FROM, and DMARC records to add.
- **AWS SES Sandbox & production access:** every new AWS account starts in the **SES Sandbox**
  (200 emails/24h, 1 email/s, and only to verified recipient addresses). `npx opscrew status` and
  `npx opscrew verify` check live `GetAccount` and `GetEmailIdentity` state, warning clearly on
  Sandbox mode (without failing `verify` once your domain identity, DKIM, and MAIL FROM are
  verified) and reporting your 24-hour send quota. While in Sandbox, AWS IAM evaluates sending
  permissions against both the sender identity and the recipient identity: to test sending inside
  the Sandbox under the least-privilege domain IAM policy, verify a recipient address under your
  own domain (such as `test@<domain>`) or request production access in the AWS SES console
  (**Account dashboard -> Request production access**).
- **2026 pricing (verified `2026-12-27`):**
  - **SES Essentials (default):** `$0` monthly base, **`$0.16` per 1,000 emails** (includes Virtual
    Deliverability Manager), plus `$0.12/GB` for attachments/payload.
  - **SES à-la-carte (`--set email.pricingPlan=a-la-carte`):** **`$0.10` per 1,000 emails** (without
    VDM), plus `$0.12/GB` for attachments/payload.
  - OpsCrew assumes `$0` EC2 free tier (AWS retired the old 62,000/mo SES EC2 free tier for new
    accounts) and refuses dedicated IPs (`email.dedicatedIp=true`, `$24.95/IP/mo` + warm-up).
- **Credential rotation (`opscrew rotate email`):** for `ses-smtp` on ECS, Lambda, and Lightsail,
  OpsCrew runs a hash-approved, zero-downtime dual-key swap under AWS IAM's 2-access-key ceiling:
  creates key #2, derives its SigV4 SMTP password, writes `SMTP_USER`/`SMTP_PASS` to your secret
  store, deploys and verifies app health, and only then deactivates and deletes key #1 (resumable
  if interrupted at any step). On `ec2-compose`, `OPSCREW_APP_ENV` is delivered through GitHub
  Secrets rather than SSM/Secrets Manager, so `opscrew rotate email` refuses `ses-smtp` instead of
  deleting the live key (switch to `ses-api` for automatic IAM-role rotation, or remove the old key
  in AWS IAM and re-run `npx opscrew provision` + deploy). For `ses-api` on every supported compute,
  `opscrew rotate email` confirms that AWS IAM rotates short-lived role credentials automatically.
- **Snapshots, drills, and shared-domain `destroy`:** Amazon SES is stateless outbound email, so
  database snapshots/restores/drills report SES as N/A, and database restore drills **never** receive
  production `SMTP_*`, `MAIL_FROM`, or `SES_REGION` variables. Non-production environments default to
  `<env>.<domain>` (such as `staging.example.com`) so tearing down staging never disrupts production.
  If two environments share one SES domain identity in the same region, `opscrew destroy` refuses to
  delete the shared identity while another environment still references it, and always deletes
  out-of-band IAM SMTP access keys before `tofu destroy`.

### The release command

When the app has a release command (`app.releaseCommand` in `opscrew/plan.yaml`, its database migrations
for example), each deploy runs it once, before the new version gets any visitor. `design` finds the
usual ones, such as `prisma migrate deploy`; set another in
[`opscrew/declared.yaml`](declared-app.md) or in the plan.

- **Where it runs:** on ECS (Fargate or EC2) as a task of its own in the app's cluster, with the new
  image and the app's size, network, settings and secrets. On one EC2 server with Compose, the deploy
  runs it in a container beside the app.
- **When it fails,** or takes longer than 30 minutes, the deploy stops there. The new version isn't
  started, and the one before it goes on. What a migration changed until then stays: fix it and push
  again. A command that takes too long is stopped: check that it exits when its work is done.
- **What it wrote:** the run on GitHub shows its last lines when it fails. The app's secrets, the
  passwords in its addresses, e-mail addresses and the rows that a database quotes in its errors are
  taken out inside the app's own container, before anything is logged. An image without a shell and
  `awk` can't take them out: then the run shows nothing of it and says so. On ECS
  all of it is in CloudWatch, in the app's log group, and on a server in `release.log` in the app's
  folder.
- **What it can't take out:** it knows a secret as it is and with the escapes of JSON, and the longer texts
  inside a secret that is JSON. It doesn't recognise one in another form, such as Base64, so don't have
  the command print secrets. A line longer than 1000 characters is cut, and says so.
- **Never two at once:** a deploy waits for the one before it, also for a release command that a
  cancelled run left.
- **When you cancel the run** during the command, the command goes on to its end, and the new version
  isn't started. On EC2 that is so too when GitHub's machine vanishes during the command: the server
  looks whether the run still answers before it starts the new version.
  The next deploy waits for that end, on ECS for up to 30 minutes, and then stops it.
  Until that next deploy, a command that hangs on ECS goes on, and AWS bills its task: stop it in the
  console, under the cluster's tasks, when no deploy follows.
- **The version before keeps running meanwhile,** its workers too, on the changed database. So a
  migration has to work with both: add first, and take away in a later deploy. See
  [Migrations and the previous version](when-a-deploy-fails.md#migrations-and-the-previous-version).
- **Going back** is a commit that reverts the change, and a push. That deploy runs the older code's
  release command, which undoes no migration: the database stays as the newer version made it.
- **An app from before this** gets it with its next `design` and `provision`, whose approval names the
  command. If the app's start command runs the migrations too, take them out of there.
- **Not on Lambda or Lightsail Containers:** they run an image only to answer requests. `design` warns
  when it finds a release command there, and refuses one that you set yourself. Run it yourself before a
  deploy that needs it, or choose ECS or one server.

### Workers and cron jobs

Where your app's [workers and cron jobs](workers-and-cron.md) run depends on its compute:

| Compute | Workers | Cron jobs |
| --- | --- | --- |
| EC2 + Compose | beside the web process | beside the web process |
| ECS (Fargate or EC2) | a service each | a task for each run |
| Lightsail Containers, Lambda Web Functions | none | only those that call a `route` |

**On ECS**, [Amazon EventBridge Scheduler](https://docs.aws.amazon.com/scheduler/latest/UserGuide/what-is-scheduler.html) starts each job at its times, in UTC. A run is a task of
your app's image with the job's command, the app's settings and the memory a job has on a server.

- **A run stops when the next one is due,** and after a day at most. On a server, the next one is
  skipped instead.
- **A failed run isn't repeated:** the job runs again at its next time. Scheduler starts a job at least once,
  so in rare cases twice: make each job safe to repeat.
- **Price:** on Fargate you pay for each run by the second, a minute at least, and for its public
  IPv4 address. The design counts a minute for each run. On ECS on EC2 the runs use your instances.
- **A job that calls a route** calls the load balancer's address: over HTTPS once
  [your domain has it](#5-domains-and-cloudflare-dns), and over plain HTTP before that, its secret too.
- **Schedules that AWS can't say,** such as one that needs both a day of the month and a day of the
  week, stop `design`, which says what to write instead.

Each deploy gives the jobs their new version last, once the app and its workers run. A schedule names one
exact version of its job. When a deploy fails or is cancelled, the app, its workers and the jobs' schedules
all go back to the version before it, and the run says which are back. The first thing a deploy does is
to look whether the workers and the schedules are there. If one isn't, it stops before anything
changes: merge the deploy workflow that your last `npx opscrew provision` wrote. Old versions of a
job's task definition stay at AWS, where they cost nothing.

The deploy's role may read and change only this app's schedules, and give them only the role that
starts this app's jobs. That role can start nothing else.

**On Lightsail Containers and Lambda Web Functions**, your image runs only to answer requests. For jobs that call
a `route`, OpsCrew adds a small function of its own, `opscrew-<app>-<environment>-cron`, which
EventBridge Scheduler starts at each job's times. It reads `CRON_SECRET` from the app's store for each call and sends it as
on a server. The secret isn't in the function's settings, the schedule or the infrastructure's state.
A call that fails or gets an answer other than a 2xx is a failed run, isn't repeated, and is in the app's log group.
The jobs start with the apply, without a deploy; on Lambda with the second `provision`, which makes the app's function.

- **Time:** Lambda gives your app 30 seconds for each answer. On Lightsail, the call waits
  until the next run is due, 15 minutes at most. Let a longer job answer first and work in small parts.
- **On Lambda your app has to read `CRON_SECRET` itself,** like [its other secrets](#7-the-apps-settings-and-secrets). Design therefore doesn't
  pick Lambda by itself for an app with such a job.
- Design names the jobs that run a command, which don't run there.

### Old versions of the app's files

OpsCrew's own S3 bucket keeps the old version of each file that the app replaces or deletes, for as long as
the database's backups are kept and never for less than 7 days. The next `opscrew provision` of an app
from before turns this on: its approval says so, and it replaces nothing. Old versions cost storage like
any other file.

That approval takes the app's name typed when it can delete old versions that are kept today: the first
time on a bucket that was there before, whenever the time gets shorter, and when the plan sets OpsCrew's
rule again because someone removed or changed it outside OpsCrew.

**A lifecycle rule of your own stays.** OpsCrew looks for one before the plan. When the bucket has one,
OpsCrew changes no rule and adds none, and says so. Old versions are then kept until a rule there deletes
them. A rule that OpsCrew added before stays beside yours and goes on deleting: S3 has one list of rules,
which OpsCrew would have to write anew, yours included, to take its own away. Delete it yourself if you
want only yours. OpsCrew can't tell a new file from one whose old version a rule deleted, so putting
files back then removes no file as new. OpsCrew knows its own rule by its name, `old-versions`.

**Until now S3 kept every old version without an end.** From that provision on, the versions that were
replaced or deleted more than that many days ago are deleted for good.

Putting files back to an earlier moment copies old versions on top and deletes the files that weren't
there then, which leaves their versions too. So it can be undone the same way while the bucket keeps
those versions: **the result names the moment that undoes it**, just before its first change. Give exactly
that one, since what the app wrote before the run then stays. You approve how many files change, come back and are removed, with the first names. A
file that the app writes after OpsCrew looked is left as it is. When a run stops halfway, the same
command does what is left.

`npx opscrew restore <snapshot id or moment> --only files` does it, and `npx opscrew restore <id> --files`
puts the database back first, then the files: see
[A restore on AWS, Azure or Google Cloud](snapshots.md#a-restore-on-aws-azure-or-google-cloud).
Until a restore of files that you began on this computer has ended, `npx opscrew provision` doesn't take the app's bucket from
it or delete it, and `npx opscrew destroy` doesn't start. OpsCrew doesn't know of one that began on another computer.

What can't come back:

- A file whose old version is gone: replaced or deleted longer ago than those days.
- The content type or metadata of a file, when only those changed: OpsCrew compares what is in the files.
- For a moment longer ago than about 7 days, or from before OpsCrew added its rule, OpsCrew can't tell a new file from
  one whose old version is gone. It then leaves every file without a version from that moment as it is,
  and says how many. It does the same with what is left of a run after two hours.
- A file in S3 Glacier, until you restore it there, and one whose path has `.` or `..` as a part. OpsCrew
  names the first files that it couldn't put back.

A file that was uploaded in parts is copied in parts of the same size, so that S3 gives the copy the same
checksum (ETag) and a next run sees that it is back. S3 doesn't document how it makes that checksum. When
it comes out different, the next run copies the file again, which costs a copy and changes nothing.

When such a copy fails and S3 doesn't delete the parts that were done either, or the run is cut off, those
parts stay in the bucket and cost storage. OpsCrew's rule deletes them after 7 days. With a rule of your
own, add one that deletes incomplete multipart uploads. OpsCrew says so when it couldn't delete them.

S3 dates a file that is uploaded in parts from the start of its upload. So a file whose upload began
before the moment counts as there then, and one whose upload was running while OpsCrew looked can be
replaced although it was finished later; it stays in the bucket as an old version.

#### When you no longer need the files, or the app

`opscrew destroy` deletes the app and **keeps its bucket**: the destroy's approval and the end of the
run name it, what it holds, and what that costs a month. To delete it as well, with every file, old
version and unfinished upload in it, run:

```bash
npx opscrew destroy --delete-data
```

It asks for the app's name a second time for that (in a script, `--confirm <app>` covers both), and says
how many files go. The bucket goes last, when no app is left that writes to it, so nothing stops halfway
because of the files. When the cloud stops answering during it, run the same command again: it goes on
with the rest. It also works later, for a bucket that an earlier destroy kept. AWS can't bring the files
back afterwards.

When somebody deleted the bucket at AWS by hand, the destroy says that it is gone and deletes the rest. When a
destroy stops halfway, it says where the files are and which command goes on. `--delete-data` works only on
a computer that has the app's state, or that ran the destroy which kept the files: on any other one OpsCrew
can't tell whether the app still runs, so it stops and names the bucket.

A bucket from OpsCrew 0.2.17 or before has a name that AWS completed, so a new deployment gets another
one: copy the files you need there.

**Reconnecting.** When you deploy the app again, `opscrew provision` finds a bucket that a destroy kept,
says what is in it, and connects the app to it again with every file. It only takes one in your own AWS
account with the marks OpsCrew gives this app's bucket (the tags `ManagedBy`, `App` and `Environment`),
or, when marks are missing, the one that a destroy on this computer kept. At any other of that name it stops, before anything is made, and says what it found. It never empties
one.

**`opscrew status`** shows whether the app can reach its bucket, whether it is private, and what it
holds by CloudWatch's daily count, which AWS gives for free. A new bucket has no count for a day or two.

### The data task

OpsCrew's data task is one container inside the app's network. It reads the app's database to check a
restored copy, or puts a copy in the database's place. `provision` makes it with the infrastructure of
an app whose database is OpsCrew's, and its approval says so; an app from before gets it with its next
`provision`.

- **It runs only for a command of yours** that checks or restores the database, on Fargate, and ends by
  itself. Between two runs nothing of it runs. A run costs what a Fargate task of 1 vCPU and 2 GB costs
  for its minutes, and AWS bills its few log lines.
- **Nothing can connect to it.** Its security group lets nothing in, and lets it out only to the
  database and over HTTPS (its images, its login, its log and its dumps).
- **Without a NAT gateway it has a public address while it runs,** because that is its only way to its
  image and to AWS's own services. The address is for its own outgoing traffic: the security group still
  lets nothing in. With a NAT gateway (`--set network.natGateway=true`) it runs in the private subnets,
  without one.
- **The database's password** is in Parameter Store under `/opscrew-data/<app>/<environment>/password`
  only until the task has started. OpsCrew says so when it can't delete it.
- **Its bucket** keeps a dump of the database for a week at most, and nothing else.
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

## 4. Built-in cost traps & security guardrails

Before every apply, OpsCrew runs deterministic AWS SecOps checks (`@opscrew/secops`) against your
OpenTofu plan and blocks unsafe configurations:

- **No wildcard IAM or OIDC trust (`aws-iam-least-privilege`, `aws-oidc-strict-sub`):** refuses `*`
  actions/resources and wildcard `sub` claims.
- **Private encrypted databases (`aws-rds-private`):** refuses `publicly_accessible = true` unless
  you record an explicit guardrail exception in `opscrew/plan.yaml`. A later `design` keeps the
  guardrails you took off, with your reasons.
- **Encrypted private storage (`aws-storage-encrypted-private`):** requires S3 Block Public Access
  and server-side encryption on every bucket.
- **Zero secrets in Terraform state (`aws-no-secret-in-state`):** OpenTofu creates only empty
  Secrets Manager / SSM shells; OpsCrew writes secret values out-of-band after your plan-hash
  approval.
- **Explicit CloudWatch log retention (`aws-cloudwatch-retention`):** every log group carries an
  explicit `retention_in_days` (default 30 days) so logs never grow forever.
- **Cost traps avoided by default:** a NAT Gateway (about $36.50/month before traffic) is avoided on
  `lean` and `balanced` in favor of public subnets with strict security groups + free S3 Gateway
  Endpoints; AWS Private CA ($400/month) is blocked in favor of free public ACM certificates.

## 5. Domains and Cloudflare DNS

If your domain's DNS is on Cloudflare (`pins.keepCloudflareDns: true`), OpsCrew keeps Cloudflare as
your DNS provider; your zone never moves to Route 53. `npx opscrew provision` then needs a Cloudflare
token that can edit DNS in the domain's zone (`CLOUDFLARE_API_TOKEN`). Without the token, or when the
token can't see the zone, it stops before it changes anything.

**When the app gets another domain,** `npx opscrew provision` first deletes the records it wrote at the
domain before, right before it applies the infrastructure plan: a Cloudflare plan of its own that you
approve by its hash with the app's name typed (`--confirm <app>` in a script). Only records with OpsCrew's
comment that lead to this app go. If you refuse, or a record at the new domain is in the way
of the app's, nothing is changed. The records for the certificate check stay while anything else is at
the domain before. When OpsCrew can't reach that domain's zone, it lists the records for you to delete and goes on.
For an app on a server, it knows the domain before from the last run on the same computer.
While a [move](retarget.md) from a server to the cloud is under way it deletes none of them, and lists them for you to
delete once the move has ended.

After the infrastructure apply, OpsCrew shows a **Cloudflare records plan** with the records your
domain needs, all DNS only (not proxied):

- the ACM validation `CNAME` records that AWS Certificate Manager checks before it issues the
  domain's certificate;
- the domain's record pointing at the app's address (the `app_endpoint` output): a `CNAME` to the
  load balancer's DNS name on ECS.

OpsCrew writes them only after you approve that plan's hash. If anything in the zone changes between
the plan and your approval, it writes nothing. It changes only records it created itself. If another
record is already at one of these names, it stops and names that record. It never asks you to
delete mail or text records: a CNAME can't sit beside them, so for a name that has them (often
the zone apex), use a subdomain. When the compute
you chose has no `app_endpoint` output, OpsCrew writes only the validation records and tells you that
the domain doesn't reach the app yet. If your DNS isn't on Cloudflare, OpsCrew lists the records for
you to create yourself.

In a script, run `npx opscrew provision --plan-only` first. After the first apply, it also prints the
Cloudflare records plan's hash, which you pass as one more `--approve`. `--yes` never approves it. The infrastructure plan is saved too: `--approve` with its hash applies exactly the plan you reviewed, without planning again. A hash whose plan was already applied plans afresh, and that new plan needs its own approval.

On ECS (Fargate or EC2), your web app runs behind an internet-facing Application Load Balancer in
two Availability Zones. The load balancer takes ports 80 and 443 from the internet; your app's
tasks take traffic on the app's port from the load balancer only. The load balancer checks the
app's health route (`app.healthPath`), and a new version takes traffic only once it is healthy, so a deploy never
leaves the app without a running copy. The `app_endpoint` output is the load balancer's DNS name:
your app's address, and the `CNAME` target for your domain. A worker app with no web port gets no
load balancer.

Each of your app's workers (`processes.workers` in `opscrew/plan.yaml`) runs on ECS as its own
service: your app's image with the worker's command and the web task's secrets, no load balancer
and no port, as many copies as its `count`. It gets its own `memoryMb` (on Fargate, the smallest
size AWS allows that holds it, at the web task's CPU or more) and waits `stopGraceSeconds` for a
stopping copy: on Fargate at most 120 seconds, ECS's limit there; on EC2 the full time. Design
adds the workers it finds with their command and those of `opscrew/declared.yaml`, keeps your edits
on a re-design, and prices a task for each copy that runs, at its own size. A worker marked `single`
(a scheduler) stops its old copy before the new one starts, so it never runs twice. Lambda and
Lightsail run no worker, so design picks another compute for an app with workers, your
own included, and refuses them when you set one. A worker command ending in `&` is refused: it would start in the background
and its container would end at once.

Until the first deploy, ECS runs a small placeholder (busybox from Amazon ECR Public) that answers
on your app's port and health route, so the service is healthy from the first apply. The first
deploy replaces it with your image, which runs its own command.

On ECS on EC2, OpsCrew creates the instances your tasks run on: an Auto Scaling group of the
instance type and count the design priced (`compute.instanceType`, default `t4g.medium`, and
`compute.desiredCount`, default 2; the service runs as many tasks), attached to the cluster
through an ECS capacity provider. The instances run the ECS-optimized Amazon Linux 2023 image for the instance
type's architecture, require IMDSv2, have an encrypted 30 GiB root volume, and their role has only
AWS's managed policy for ECS container instances. Tasks use bridge networking: each gets a free
host port, and the load balancer sends traffic to the instance on that port. Without a NAT Gateway
(the default on `lean` and `balanced`) the instances are in the public subnets with a public IPv4
address, so they reach ECR without one; with a NAT Gateway they are in the private subnets. Either
way their security group takes only the load balancer, on the host port range 32768-65535, and
nothing else: there is no SSH. The group keeps exactly that count; to run more, raise
`compute.desiredCount`, which reprices the design.

Each instance must hold two copies of the tasks it runs (its web task and its share of the
workers', at their own memory) and one run of the largest cron job, since a deploy starts each new copy beside the old one. Design
refuses a `compute.memoryMb`, `compute.cpu` or worker memory that doesn't fit, counting about 10%
of the instance's memory as the system's, and says what to change. When AWS publishes a newer
ECS-optimized image, the next `opscrew provision` shows it in its plan, and its apply replaces the
instances while ECS moves their tasks onto the others: one instance's replacement starts before
it stops, and with more, at least half of them stay in service.

With `pins.existingVpcId`, OpsCrew uses your VPC's subnets: a subnet is public when its route table
(its own, or the VPC's main route table when it has none) has a `0.0.0.0/0` route to an internet
gateway, and private otherwise. It takes one subnet of each kind per Availability Zone, the one
with the lowest id, since a load balancer takes at most one per zone. Only the region's own
Availability Zones count: subnets in a Local Zone, a Wavelength Zone or on an Outpost are left
out. The load balancer reaches your app in any of the VPC's CIDR blocks, not only its first. If the
load balancer would get public subnets in fewer than two zones, or the database private subnets in
fewer than two, the plan stops and says so before anything changes.

On EC2 + Compose, your app runs on one instance (Ubuntu 24.04; Graviton unless you pick another
instance type) that starts with the same first-boot setup as OpsCrew's servers: Docker with
Compose, the `deploy` user with your project's deploy key, its folders, and the host firewall. It
is deployed as OpsCrew's servers are: over SSH, with your app's image on GitHub's container
registry, so it has no ECR repository, no AWS deploy role and no AWS role of its own. Its security
group takes ports 80 and 443 (and HTTP/3 on UDP 443) from the internet, and SSH (key logins only)
from the networks in `security.sshAllowedCidrs` of `opscrew/plan.yaml`, everywhere by default as on
servers. The instance has an Elastic IP, so its address survives a stop and start. The
`app_endpoint` output is that address's public DNS name (a `CNAME` target), and
`instance_public_ip` the address itself (an `A` record target). Its disk is 20 GB, room for your
images (Ubuntu's own image has 8 GiB); change it with `--set compute.volumeGb=<GB>`, and the price
follows. A later apply never replaces the instance for a newer Ubuntu image.

The app's [workers and cron jobs](workers-and-cron.md) run on that instance too, beside the web
process, as on OpsCrew's servers. They have no price of their own, but they need memory. For a new
instance, `design` picks the cheapest size of its family that holds the app with them. A type you
chose and an instance that runs already stay as they are: `design` warns when they are too small and
names the type to choose. Another type stops and starts the instance, and the approval says so. Without
its last worker or job, an instance stays as large as it is: `design` names the type it would choose
now. For an app that is deployed, `provision` names the workers and jobs it adds, and the next deploy
starts them. A deploy [cuts off a job](workers-and-cron.md#cron-jobs) that still runs after 10 seconds.

On Lightsail Containers, the `app_endpoint` output is the container service's default domain
(`<service>.<id>.<region>.cs.amazonlightsail.com`); on Lambda, it is the function URL's host
(`<id>.lambda-url.<region>.on.aws`). Both are bare host names, `CNAME` targets for your domain.

On Lambda, the first setup takes two runs of `npx opscrew provision`. Lambda takes an image only
from the app's own ECR repository, which is empty at first, so the first run creates the repository
and the rest without the function, and says so. The first deploy then pushes your image, and its
workflow notes that the function doesn't exist yet. Run `npx opscrew provision` again: it creates
the function from that image, with its URL and the domain's record. Each later deploy updates the
function itself, and a later apply keeps the image it deployed. Lambda takes an image whose app never
starts, so the deploy asks the app's health route: when it answers only with server errors for 2
minutes, the deploy puts the earlier image back and fails. What the new version changed in a
database stays changed.

On ECS, a deploy whose new version never starts fails after 10 minutes, and the version before it
keeps serving; ECS goes on trying the new one until your next deploy.

On Lightsail Containers, the service pulls your image straight from the app's ECR repository. Each
deploy opens your app's port (`app.port` in `opscrew/plan.yaml`) and serves it at the service's
default domain, with a health check on your app's health route (`app.healthPath`; any status from
200 to 399 passes). The deploy job sends the deployment and doesn't wait for it: follow the rollout
in the Lightsail console (Containers, your service, Deployments), or run
`aws lightsail get-container-service-deployments --service-name opscrew-<app>-<environment>`. Until
the first deploy, the default domain answers "404 No Such Service". When a new version never starts,
Lightsail keeps the one before it, and the job is green all the same.

On EC2 + Compose, `npx opscrew provision` sets up the deploy as on OpsCrew's servers. After the
apply it waits for the instance to accept SSH and finish its first boot, pins its SSH host key and
records its address on this computer for `opscrew status`, `logs` and `verify`. It then stores the
deploy secrets in GitHub Actions after you approve them: `OPSCREW_HOST` (the Elastic IP),
`OPSCREW_SSH_PRIVATE_KEY`, `OPSCREW_SSH_KNOWN_HOSTS` and `OPSCREW_APP_ENV`, your app's settings.
With more than one environment, they go into the environment's GitHub environment, which provision
creates when missing, as on OpsCrew's servers. It writes the server's files to the deploy setup pull request: your app's Compose file,
Caddy's Compose file and your app's Caddy site in `opscrew/runtime/`, and OpsCrew's server deploy
workflow. Each deploy builds your image on a runner of the instance's CPU (an Arm runner for
Graviton), pushes it to GitHub's container registry and starts it over SSH as the `deploy` user,
behind Caddy, which gets your domain's certificate.

With your domain proxied by Cloudflare, Caddy takes the visitor's address only from requests that
come from Cloudflare's IP ranges, which provision reads from Cloudflare on each run. With
`security.httpAllowedFrom: edge` as well, the instance's security group admits HTTP and HTTPS only
from those ranges, as OpsCrew's servers do, so nobody reaches the app around Cloudflare. The
instance has no IPv6 address, so only Cloudflare's IPv4 ranges are listed. AWS allows 60 inbound
rules in a security group by default; provision stops before the plan when Cloudflare's ranges and
your SSH networks would need more.

That workflow takes the place of the AWS deploy workflow an earlier OpsCrew wrote at the same path.
If you edited that one, provision says so and asks before replacing it; you type its path to
confirm. If you keep it, its runs fail, since provision removes the deploy role and image repository
it used.

The same provision deletes the ECR repository an earlier OpsCrew made for the instance. AWS refuses
to delete a repository that still holds images, so the apply fails if the old workflow pushed any.
Provision warns before you approve: delete the images first, in the ECR console or with
`aws ecr batch-delete-image`, then approve.

An instance created by an earlier OpsCrew (which reached it through AWS Systems Manager) booted
without the deploy key, and a later apply never changes its first-boot file. Provision says so on
every run until it's replaced: the instance answers SSH but doesn't let the deploy key in. To fix
it, back up any data on the instance first (including any on-host database), then replace the
instance so its first boot adds the key: in your infrastructure folder, run
`tofu apply -replace=aws_instance.app` (or `terraform`). Running OpenTofu/Terraform directly
bypasses OpsCrew's plan-hash approval and audit log, and permanently deletes everything stored on
the old instance (the Elastic IP moves to the new instance, and the next deploy puts your app back).

On ECS, the first apply creates the ACM certificate and the load balancer serves your app over
HTTP while AWS validates it. Once ACM shows the certificate as issued, turn on HTTPS:

```bash
npx opscrew design --set edge.httpsListener=true
```

The next apply attaches the certificate to the load balancer on port 443 and redirects HTTP to
HTTPS.

### Amazon CloudFront in front of the app

On `ecs-fargate`, `ecs-ec2` (a web app behind the load balancer), and `ec2-compose`, design lists
Amazon CloudFront as an alternative under `edge`, with its monthly price. To choose it:

```bash
npx opscrew design --set pins.cloudFront=true
```

Design refuses the pin on Lightsail Containers and Lambda Web Functions: the app could still be
reached without CloudFront there. CloudFront needs the app's domain (`dns.domain`). With
`dns.www: true` it serves `www.<domain>` too: CloudFront's certificate names it, the load balancer
(on ECS) gets a certificate of its own for it, the distribution answers to it, and it gets its own
record beside the domain's.

On `ec2-compose`, CloudFront reaches the EC2 host over HTTPS (`https-only`, `TLSv1.2`), using
AWS's `AllViewerAndCloudFrontHeaders-2022-06` origin request policy so `Host` (for origin TLS
certificate validation) and `CloudFront-Viewer-Address` reach Caddy. During initial bootstrap
(before the viewer certificate is issued and `validatedNames` is recorded), ports 80 and 443 stay
open while the empty CloudFront KeyValueStore is created and seeded out-of-band via SigV4A; once
CloudFront goes live, the host's security group locks port 443 to CloudFront's managed prefix list
(`com.amazonaws.global.cloudfront.origin-facing`). The KeyValueStore + viewer-request Function
injects `X-OpsCrew-Origin-Verify` (zero secrets in Terraform state), matched by Caddy's mode-`0600`
`/srv/edge/tls/<app>/origin-token.caddy` snippet (written by the SSH deploy from
`OPSCREW_EDGE_ORIGIN_TOKEN`, answering `403` without a valid header). Subsequent `opscrew provision`
runs reuse the existing token without rotating it; `opscrew rotate edge-origin-token` rotates it
with zero-downtime dual-token overlap (host dual-accept, then KVS update, then host narrow). Caddy
is built reproducibly via `Dockerfile.caddy` (`xcaddy` with a digest-pinned builder and pinned
module version) with either `github.com/caddy-dns/route53` (using a least-privilege EC2 IAM
instance profile scoped to the Route 53 zone and IMDSv2 hop limit `2` — note that hop limit `2`
allows containers on the host to reach that zone-scoped Route 53 role) or
`github.com/caddy-dns/cloudflare` (delivered out-of-band as a zone-scoped `Zone:DNS:Edit` token in
`OPSCREW_CLOUDFLARE_DNS_TOKEN`, written to `/srv/edge/tls/cloudflare-dns.env` with mode `0600`),
since HTTP-01 and TLS-ALPN-01 reach CloudFront instead of the host.

**What OpsCrew sets up:**

- **Only CloudFront reaches the app.** The load balancer is internal, in private subnets, and
  CloudFront reaches it privately through a VPC origin. Only your account's distributions can use
  that origin. The load balancer's security groups admit HTTPS only from CloudFront's managed
  prefix list (`com.amazonaws.global.cloudfront.origin-facing`), in a group of its own because the
  list counts as 55 of a group's 60 rules. Nothing is open to the internet, and no shared secret is
  involved.
- **Supported zones only.** AWS doesn't support VPC origins in a few availability zones
  (`use1-az3`, `usw1-az2`, `apne1-az3`, `cac1-az3`). If a private subnet of the load balancer sits
  in one, the plan stops before any change and names the zone. OpsCrew never moves subnets: pin a
  VPC whose private subnets are in supported zones (`--set pins.existingVpcId=<vpc-id>`), or turn
  CloudFront off.
- **Probes are blocked at the edge.** A CloudFront Function answers 403 to common probes for
  secrets and admin panels (`/.env`, `/.git/`, `/wp-admin`, `/wp-login.php`, `/xmlrpc.php`,
  `/phpmyadmin`), with no AWS WAF. For a
  [WordPress site](php-runtimes.md#the-edges-probe-rule) the function leaves `/wp-admin` and
  `/wp-login.php` open, so its owner can sign in, and blocks the other four. With
  [`security.wordpressXmlrpc: true`](php-runtimes.md#xmlrpcphp) it leaves that site's
  `xmlrpc.php` open as well, for Jetpack and the WordPress mobile apps.
  The function blocks a path wherever it appears in the address; with
  [`security.probeRule: root`](declared-app.md#security) it blocks the six only at the start of the path, and in
  a path a server may read as one of them, such as `//.env`.
  `security.wafCustomRules: false` in `opscrew/plan.yaml` turns the blocking off: behind a load
  balancer the distribution then has no function, and on `ec2-compose` the function stays, since
  it also carries the origin's header, and blocks no path. `npx opscrew design` keeps both
  settings. After you edit either by hand, run `npx opscrew design` again before
  `npx opscrew provision`, so what the plan says about CloudFront and its estimate follow the
  setting. Behind a load balancer, the plan that turns the blocking off deletes the function, so
  OpsCrew asks for a destructive approval there (`allowDestroy` with your app's name typed).
- **Nothing is cached.** The distribution uses AWS's `CachingDisabled` and `AllViewer` policies, so
  your app sees every request with its `Host`, cookies and query string, and no visitor is ever
  served another visitor's page.
- **Certificates.** CloudFront's certificate is in `us-east-1`, as CloudFront requires, beside the
  load balancer's in your region. All are free ACM certificates, validated by DNS. AWS gives every
  certificate of one name the same validation record, so OpsCrew writes it once. If two ever gave
  different values for one name, provision stops and writes neither, since one name holds only one
  record. The load balancer's own certificate never changes, so its HTTPS listener keeps serving
  while CloudFront's are issued.
- **Security checks.** SecOps blocks the plan once the distribution exists if the load balancer is
  internet-facing, if its security groups are open to `0.0.0.0/0` or `::/0`, or if they don't admit
  CloudFront's prefix list.

**No apply waits on a record that isn't in DNS.** ACM validates a certificate only once its
record resolves in public DNS, and OpsCrew writes the record after the apply that creates the
certificate. So new names take at least two runs of `npx opscrew provision`:

1. **The first run only creates the certificates.** That's when you turn CloudFront on, and when
   you change `dns.www` while it's on. The app keeps running as before, on the certificates it has.
   After the apply, OpsCrew writes their validation records at Cloudflare (or lists them for you to
   create at your DNS provider).
2. **A later run switches.** It reads the new certificates' names from the last apply and looks up
   their validation records in public DNS, as ACM does. Once every one resolves, it records the
   names in `opscrew/plan.yaml` (`edge.validatedNames`). Its apply then waits until ACM issues the
   certificates, moves the distribution to them (or creates it), and attaches `www.<domain>`'s
   certificate to the load balancer. Until then, each run says which records it can't see yet and
   where to write them, and changes nothing else about CloudFront.

If an apply would still wait on a name whose record doesn't resolve, provision stops before you
approve it and lists the records. The usual cause is HTTPS turned on before its certificate
existed.

On a new app, the load balancer serves HTTP until its certificate is issued. Once ACM shows the
certificates as issued, turn on HTTPS:

```bash
npx opscrew design --set edge.httpsListener=true
```

The distribution exists only once the load balancer serves HTTPS. The apply that creates it also
creates the VPC origin and **replaces the load balancer**. AWS can't turn an internet-facing load
balancer into an internal one, so OpsCrew asks you to confirm that replacement before the apply.
From that apply until the domain points at CloudFront, the app is unreachable at the load
balancer's old address. Design and provision both say so. Then the domain points at the
distribution (`app_endpoint` is the distribution's domain name):

- **DNS at Cloudflare:** right after the apply, a DNS-only `CNAME` to the distribution, which
  Cloudflare flattens at the zone apex. `www.<domain>` gets one too, once the distribution serves
  it.
- **DNS in Route 53** (`pins.keepCloudflareDns: false`): OpenTofu writes every record in the
  domain's hosted zone. It writes the certificates' validation records when it creates them, and
  the alias `A` and `AAAA` records, over any alias already there, in the apply that creates the
  distribution. Provision asks you to create none.
  - **The zone:** the domain itself, unless you name another with
    `--set edge.route53Zone=example.com`. If OpsCrew can't read that zone, provision stops and says
    so.
  - **The domain's DNS:** it must be in Route 53. If `dns.provider` is still `cloudflare` in
    `opscrew/plan.yaml`, provision stops. Set it to `none` once the domain's DNS is in Route 53.
  - **A `CNAME` you created by hand** at the domain: delete it first, since an alias record can't
    sit beside it.

**Turning CloudFront off** (`--set pins.cloudFront=false`) deletes the distribution and replaces the
internal load balancer with an internet-facing one. Provision warns before you approve. From that
apply until the domain points at the new load balancer, the app is unreachable:

- **At Cloudflare,** OpsCrew rewrites the domain's record right after the apply. The
  `www.<domain>` record it wrote for CloudFront stays, so delete it there.
- **In Route 53,** the apply deletes the alias records. Point the domain at `app_endpoint`
  yourself.

**Turning `dns.www` off** while CloudFront is on stops serving `www.<domain>` through it, and
provision warns before you approve. Outside Route 53, the `www.<domain>` record stays: delete it at
Cloudflare or your DNS provider, or its visitors get CloudFront's 403.

**Price.** Pay as you go, for viewers in North America and Europe:

- $0.085 per GB out;
- $0.0100 per 10,000 HTTPS requests ($0.0120 in Europe);
- $0.10 per million Function calls (one per request).

Each month the first 1 TB, 10 million requests and 2 million Function calls are free. Design
prices it for your expected monthly users: about 1,000 requests and 50 MB per user. The VPC origin
has no charge of its own, and fetches from the load balancer are free.

### ECS Application Auto Scaling

On `ecs-fargate` and `ecs-ec2`, you can let AWS Application Auto Scaling adjust the web service's
task count automatically between `minCopies` and `maxCopies` using target tracking on CPU
utilization (`ECSServiceAverageCPUUtilization`) and/or ALB requests per task
(`ALBRequestCountPerTarget`):

```bash
npx opscrew design --option aws-balanced \
  --set compute.minCopies=1 \
  --set compute.maxCopies=4 \
  --set compute.cpuTargetPercent=70 \
  --set compute.requestsPerTarget=500 \
  --set pins.budgetCapUsd=150
```

- **Monthly budget cap checked at design time:** AWS Application Auto Scaling cannot refuse a
  scale-out on cost, so OpsCrew prices your fixed components plus all `maxCopies` tasks (or EC2
  instances on `ecs-ec2`) up front and refuses the design when that worst-case total exceeds
  `pins.budgetCapUsd`. The cap covers **fixed monthly prices only** — it does not include
  usage-based charges such as ALB LCUs, data transfer, or CloudWatch logs.
- **Cooldowns:** `compute.scaleOutCooldownSeconds` defaults to `60` and
  `compute.scaleInCooldownSeconds` defaults to `300`.
- **Scale-in off by default (one-way ratchet):** `compute.allowScaleInRemoval` defaults to `false`
  (`disable_scale_in = true`). With scale-in off, the task count **only rises** as load grows and
  never scales back down on its own. To bring the task count back down later, either update the
  service's desired count in ECS directly (for example in the AWS console or with
  `aws ecs update-service --desired-count <n>`) or enable automatic scale-in with
  `--set compute.allowScaleInRemoval=true` and apply the new plan. Enabling automatic scale-in lets
  Application Auto Scaling remove tasks down to `minCopies` without asking again and requires a
  destructive approval (`allowDestroy` with the typed `<app>-<environment>` confirmation phrase)
  during `npx opscrew provision`.
- **Who can exceed the bounds:** OpsCrew holds no runtime AWS credential, and SecOps verifies that
  the GitHub OIDC deploy role holds no `application-autoscaling:*` or `autoscaling:*` permissions.
  However, the deploy role does hold `ecs:UpdateService` on the service — which a deploy needs to
  roll out a new task definition and which AWS IAM cannot narrow to `taskDefinition` alone — so it
  can also set the desired count past `maxCopies`. That means **anyone who can push to the deploy
  branch, edit the deploy workflow, or use its GitHub environment** can set the desired count past
  `maxCopies` and exceed your monthly cap, in addition to anyone in your AWS account who can modify
  the Application Auto Scaling scalable target (or the EC2 Auto Scaling group on `ecs-ec2`) or call
  `ecs:UpdateService`. Application Auto Scaling does not automatically pull an elevated desired
  count back down: it only lowers the count when a scale-in alarm fires, and not at all while
  scale-in is disabled.

## 6. Image architecture

Each compute runs one CPU architecture, and OpsCrew runs it and builds your image for it:

| Compute | Architecture | Set by |
| --- | --- | --- |
| ECS Fargate | arm64 (Graviton) | `compute.architecture` (`arm64` or `x86_64`) |
| Lambda event functions | arm64 (Graviton) | `compute.architecture` (`arm64` or `x86_64`) |
| Lambda Web Functions | arm64 (Graviton) | fixed: AWS lists their prices for Arm only |
| EC2 + Compose, ECS on EC2 | arm64 on Graviton (t4g), else x86_64 | `compute.instanceType` |
| Lightsail Containers | x86_64 | fixed by Lightsail |

On EC2 and Lightsail the hardware decides, and Lambda Web Functions run on arm64 only: a
`compute.architecture` that differs is refused, and the message says what to change instead. The
price follows the architecture: Fargate and Lambda event functions at their x86_64 or Arm rates,
and EC2 at the instance type's own price (OpsCrew knows the t4g, t3 and t3a types; for any other
type the design says it has no price and leaves the instance out of the estimate). ECS on EC2 is
priced per instance: the instance, its 30 GiB root volume and, without a NAT Gateway, its public
IPv4 address. On Fargate each web and worker task has a public IPv4 address without a NAT Gateway,
and none behind one. The load balancer's price has its own two public IPv4 addresses in it. OpsCrew
makes one NAT Gateway at most, and none in a network you already have. Lightsail is priced by its power (nano, micro or small) times its scale.

The deploy workflow builds the image on GitHub's standard runner with Docker Buildx, for the
compute's architecture: an arm64 image through QEMU emulation, which makes the build slower than a
native one but costs nothing extra. To run Fargate or a Lambda event function on x86_64 instead:

```bash
npx opscrew design --set compute.architecture=x86_64
```

Changing a running Lambda event function's architecture needs a deploy right after the apply:
until the workflow pushes an image built for the new architecture, the function still has the old
image.

## 7. The app's settings and secrets

`npx opscrew design` lists every environment variable your code reads in `app.env` in
`opscrew/plan.yaml`: the ones you give, those OpsCrew generates (a session secret, for example) and
plain settings.

Running `npx opscrew design` again keeps your `app.env` as you left it: the variables you removed or
added, and each one's `secret` setting. A variable detection marks as a secret stays one. Only
variables a later `npx opscrew analyze` finds that `app.env` lacks are added, including one you
removed if your code still reads it.

`npx opscrew provision` fills them as on a server: from your terminal, from the file you name in
`OPSCREW_APP_ENV_FILE`, or by asking. When a value the app needs is missing in a script, it stops
before it changes anything and names it; set `optional: true` on a variable the app can do without.
The approval lists the names it will write, and the next run writes only what changed. A run that
stopped between the apply and the values is finished by the next one. On a computer that has none of
the values, those AWS already has stay as they are. EC2 + Compose is the exception: OpsCrew can't read
the values on the server, so without this computer's record of them `provision` stops, names those it would
have to make up, and tells you to bring the record with `npx opscrew secrets restore`.

OpsCrew writes the values after you approve the infrastructure plan, straight to AWS, never into the
HCL, the OpenTofu state or the workflow:

- **SSM Parameter Store** (`ssm-parameter-store-standard`, the default): one `SecureString`
  parameter each, `/opscrew/<app>/<environment>/<NAME>`.
- **Secrets Manager** (`secrets-manager-bundle`, on `production-ha`): one JSON secret
  `opscrew/<app>/<environment>/app-env` holding them all, one key each. OpsCrew changes
  only the keys of this run's values and keeps the others.

**The values move with the app.** After `design` chose the other store, or moved the app to EC2 + Compose,
`provision` takes along what the store has now, also a value that you rotated on another computer. Only a
value that you give in your terminal or your values file goes before it. The approval names what moves, the
Secrets Manager secret when the apply deletes it, and each value in the old store that `app.env` doesn't
list, which stays behind. When AWS doesn't show OpsCrew the old store's values, or the new store doesn't take
one, `provision` stops before it plans anything. `rotate` waits until that `provision` is through. AWS keeps a
deleted secret for 30 days and takes no new one of the same name until then, so an app that left Secrets
Manager can't go back sooner. After a change between the two stores, deploy right after the apply: until that
deploy, a copy of the app that AWS starts anew can't read its values. The approval says so too.

**The approval says where a value came from when that isn't sure to be what the app uses.** For an app
that was provisioned before, it names each value that OpsCrew makes up, and each one that only this
computer's record has, or that comes from a store that may have an older one. Where the record and a
store differ, it says which one wins. `provision --plan-only` prints the same lines. If the app already
has the value, bring the record first: `npx opscrew secrets restore`, or run `provision` on the computer
that has it.

When an apply stops after it deleted the old service or server and before it made the new one, the next
`provision` takes the values from this computer's record, since a store may have older ones. Only what the
record lacks comes from the store, and the approval names it. On a computer without the record, `provision`
stops: bring the record with `npx opscrew secrets restore`.

Choose with `--set secrets.service=ssm-parameter-store-standard` or `secrets-manager-bundle`. Each
compute receives them in its own way:

| Compute | How the app gets its values |
| --- | --- |
| ECS Fargate, ECS on EC2 | As environment variables. The task definition names each parameter, or each key of the secret, and ECS reads the values with the task's execution role as each task starts. Only that role can read them, and only these. |
| Lambda | Design picks Lambda by itself only for an app that reads no variable. Lambda can't fill environment variables from a store, and values there would be readable to anyone who can read the function's settings. So the function reads its secrets itself when it starts, with an AWS SDK call or AWS's Parameters and Secrets Lambda extension. Its environment says where: `OPSCREW_SSM_PARAMETER_PATH` (add `/<NAME>`) or `OPSCREW_SECRETS_MANAGER_SECRET_ID`. Only the function's role can read them. |
| Lightsail Containers | A Lightsail deployment takes its environment as values. The deploy job reads them with the deploy role, which can read only the app's secrets, hides them in the job's log and deletes its copy afterwards. Lightsail keeps them in the deployment, where anyone who can read your container service's deployments can see them. |
| EC2 + Compose | As on OpsCrew's servers: not through SSM or Secrets Manager. Provision takes the values as above and stores them in the GitHub Actions secret `OPSCREW_APP_ENV`; each deploy writes them to the app's environment file on the instance, readable only by the `deploy` user (see section 5). |

**Variables you set outside OpsCrew,** in the AWS console or with its command line, go with the next
deploy, which sets only what is in `opscrew/plan.yaml` and in the store. Each `provision` compares
the running app's variables with those and names what differs, never a value. On ECS and Lightsail:

- **In the plan, with no value in the store:** `provision` copies the value to the store. Before the
  approved apply, which can delete the old service, it also keeps the value on this computer, with
  the app's other secrets: if the apply stops halfway, run `provision` again on the same computer.
- **In the plan, with another value in the store:** the store's stays, and the next deploy puts it
  back. The approval names the variable, and says how to use the value on the service instead: for a
  secret of yours, set the variable to it in your terminal and run `npx opscrew provision` again.
- **One that OpsCrew sets itself,** such as Laravel's `APP_ENV` or `LOG_CHANNEL`: the next deploy sets
  OpsCrew's value, and the approval names the variable. To keep yours, put `source: user` and
  `secret: true` on it under `app.env`: `provision` then copies the value to the store.
- **Not in the plan:** `provision` stops and names it. Run `npx opscrew design`, which lists what the
  app's code reads, or add it to `app.env` yourself. One that OpsCrew set or stored for an earlier
  plan doesn't stop it: the approval says that the next deploy removes it.
- **From a file in S3** (`environmentFiles` in an ECS task definition): `provision` stops, because
  OpsCrew can't read the names in it. List them under `app.env`, set their values in your terminal and
  take the file out of the task definition.

On Lambda, `provision` stops for each variable you set, because the apply would remove it from the
function and OpsCrew can't give it back as a variable: put its value in the store and have the app
read it there.

When the app moves to EC2 + Compose, `provision` keeps what you set on the old service, as it does with the
store's values: on this computer before the apply, then in `OPSCREW_APP_ENV`. When the app moves from there
to a store, `provision` takes the values from this computer's record.

For this, the credentials in your terminal need `ecs:DescribeServices` and
`ecs:DescribeTaskDefinition`, `lightsail:GetContainerServices` or `lambda:GetFunctionConfiguration`,
and for the store `ssm:GetParametersByPath` with `kms:Decrypt`, or `secretsmanager:GetSecretValue`.
When AWS refuses one, `provision` stops, names it, and has changed nothing.

**What the store takes:** Parameter Store takes values up to 4 KB, without `{{` in them. Secrets
Manager takes any text, up to 64 KB for all of the app's values together. OpsCrew checks this before it
plans anything, and names the variable that doesn't fit. Neither takes an empty value, so an empty one
counts as missing: set `optional: true` on it and the app starts without it. On EC2 + Compose an empty
value stays one.

**Every variable in the store needs a value before the app can start.** On ECS a task whose variable has
no value doesn't start: it stops with an error naming the missing parameter or key, and the
service keeps trying. The Lightsail deploy stops before it changes anything and names the missing
secret. If your app doesn't need a variable `opscrew design` listed, remove it from `app.env`.

After you change a secret's value, start a deploy: ECS and Lightsail read secrets only when a
task or a deployment starts.

## 8. Day-2 operations and teardown

- **Status:** `npx opscrew status` shows whether the ECS service runs, how many copies, each worker's
  own service, each cron job's schedule and last run, and the app's address (`app_endpoint`). On Lambda and Lightsail it shows the address
  and the cron jobs' schedules, but doesn't read whether the app runs. On EC2 + Compose it also reads the server, as on OpsCrew's
  servers, once `npx opscrew provision` created it. `npx opscrew verify` checks that the app answers
  at your domain, or at that address when there's no domain.
- **Logs:** `npx opscrew logs` reads the app's lines from CloudWatch Logs (from Docker on EC2 +
  Compose), secrets masked, oldest first; `--since` and `--tail` work. CloudWatch's lines can't be
  followed (`--follow`) or read for one service (`--service`) or a failed release (`--failed`), and
  OpsCrew says so. It also says when it stopped before the last line, as the group holds too many.
  For Lightsail it names AWS's own command.
- **Drift:** `npx opscrew drift` compares the infrastructure files with your plan and names what was
  changed at AWS outside OpsCrew, setting by setting, the fewest and most copies of the service
  included. It changes nothing.
- **Advice:** `npx opscrew advise` gives advice on cost and safety. With ECS autoscaling on, once it
  has run all its copies for 24 hours, it proposes to raise `compute.maxCopies`, or to turn on
  `compute.allowScaleInRemoval` when it may never stop one. It changes nothing.
- **Security check:** `npx opscrew secure` scans the repository and your domain's settings. AWS runs
  the servers, so there is no server check, except on EC2 + Compose.
- **Snapshots:** `npx opscrew snapshot list` lists the backups of the app's RDS database, and
  `npx opscrew snapshot` takes one once you approve its hash. The approval names your AWS account,
  the database and the backup, and OpsCrew checks the account again right before it takes it.
  `npx opscrew restore --drill` proves that one restores, in a throwaway database server that costs
  money while it runs. `npx opscrew snapshot delete <id>` deletes one you took, and
  `npx opscrew snapshot schedule on --keep <days>` sets how long AWS keeps its daily ones. See
  [Snapshots and restores](snapshots.md#on-aws-azure-and-google-cloud). `npx opscrew restore <id>`
  puts one back in the app's own database, which keeps its address and login: see
  [A restore on AWS, Azure or Google Cloud](snapshots.md#a-restore-on-aws-azure-or-google-cloud).
- **Secrets:** `npx opscrew rotate app:<NAME>` writes a secret's new value to the store of section 7
  once you approve its hash, which also names your AWS account. Set the variable to the new value in
  your terminal first, and start a deploy afterwards; for a value OpsCrew generates, set nothing: it
  makes a new one. OpsCrew keeps no old value, so there is no undo. If AWS stops answering halfway, OpsCrew says which secrets were written and which aren't confirmed;
  run the same command again, which is safe. Provision also
  writes the values set in its terminal, so don't leave an old one there. On EC2 + Compose, change the
  value where provision reads it and run `npx opscrew provision`. `npx opscrew rotate database` gives
  the app's database a new password (section 3), and `npx opscrew rotate email` rotates Amazon SES
  `ses-smtp` credentials with zero downtime (or confirms automatic IAM role rotation under `ses-api`).
- **The infrastructure's state:** `terraform.tfstate`, beside the files in the app's infrastructure
  folder, stays on the computer that ran `npx opscrew provision`, and the
  [recovery copy](secrets-recovery.md) doesn't hold it. Keep a copy of it yourself. On a computer
  without it, `status`, `drift`, `advise`, `snapshot` and `rotate` say so and read nothing.
- **Stop, start and restart:** `npx opscrew stop`, `start` and `restart` act on the whole app:
  [how, and what a stopped app costs](start-stop.md#on-aws-azure-and-google-cloud).
- **Not on AWS:** `npx opscrew rollback` (revert the commit and push instead).
  `npx opscrew retarget` moves an app
  [to AWS](retarget.md#moving-to-aws-azure-or-google-cloud) and
  [from AWS to a server](retarget.md#moving-from-aws-azure-or-google-cloud-to-a-server).
  OpsCrew also refuses these, changing nothing, and says what to do instead:
  - `npx opscrew dns`: set `dns.domain` in `opscrew/plan.yaml` and run `npx opscrew provision`.
  - `npx opscrew values set` and `unset`: use `rotate app:<NAME>` as above, or `app.env` in
    `opscrew/plan.yaml` and `npx opscrew provision`.
  - `npx opscrew promote` and `env set --from <environment>`: each environment deploys its own branch.
  - `npx opscrew db promote`, `db replica rebuild` and `db retire-source`: AWS runs the database.
  - `npx opscrew portainer`, `addon` and `unlock`: OpsCrew puts none of those beside the app.
  - `npx opscrew cloudflare move`: move the zone with its records in the Cloudflare dashboard.
- **Teardown:** `npx opscrew destroy` generates an OpenTofu destroy plan and requires your typed
  confirmation of the app name bound to the destroy plan's SHA-256 hash. Once the AWS resources are
  gone, it shows a Cloudflare plan that deletes the records OpsCrew wrote for your domain (the ACM
  validation records and the domain's record), approved with the same typed name (`--confirm <app>`
  in a script). It deletes only the records this deployment wrote, those with OpsCrew's comment
  (Managed by OpsCrew) and the exact name, type and content the deployment's outputs gave them.
  Every other record in the zone stays, including another deployment's record at the same name. It
  keeps the validation records while another deployment's address record sits at the domain (they
  can be the same for both), and when the outputs list validation records, it removes the records of
  the domain the deployment was provisioned for, even when the plan now names another domain or
  none. Without validation records it uses the domain of the last
  `opscrew provision` on this computer; without one, the plan's, and it says so.
  Without a Cloudflare token, when the token can't see the zone, or when your DNS isn't on
  Cloudflare, the destroy still finishes and lists the records for you to delete yourself. Delete
  them: an EC2 instance's public DNS name carries its public IP, which AWS may give to another
  customer, who could then serve their own site at your domain; the other host names (the load
  balancer, function URL or container service) no longer exist, so your domain is left dangling. If
  you refuse the records plan or a Cloudflare call fails, OpsCrew names the records left, and a
  later destroy has nothing left to delete, so it won't ask again: delete them in the Cloudflare
  dashboard (DNS → Records).

