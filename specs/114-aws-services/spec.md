# Feature 114: More services for apps on AWS

**Status**: planned for 0.2.18. **Roadmap**: `specs/roadmap.md` (`114`).
**Input**: Features originally sketched in `034` (`aurora-postgres-serverless-v2`, `ec2-ebs-*`,
`ses`, and MongoDB on AWS) were removed in `#564` (`86f7c97e3`, 2026-12-25) because `design`
priced them while nothing provisioned, connected, rotated, restored, drilled, or destroyed them.
Feature `114` brings them back one service per wave, in a fixed order, and only when every one of
the six lifecycle dimensions (**connection**, **`rotate`**, **restore**, **drill**, **`destroy`**,
and **price**) works for that service.

## Release & Wave Rule (Non-Negotiable)

No service identifier is offered in `opscrew design`, accepted in `packages/plan-schema` /
`packages/providers/aws/src/app-services.ts`, or rendered in HCL until **all six dimensions**
work and are verified by automated tests in that service's wave:

1. **Wave 1 — Database in a container on EC2 + EBS** (`ec2-ebs-postgres`, `ec2-ebs-mysql`,
   `ec2-ebs-mariadb`; the shared container-DB host machinery later also hosts MongoDB in Wave 4).
2. **Wave 2 — Amazon SES** (`ses-smtp` and `ses-api` for `target.components.email`).
3. **Wave 3 — Aurora Serverless v2** (`aurora-postgres-serverless-v2`,
   `aurora-mysql-serverless-v2`).
4. **Wave 4 — MongoDB on AWS** (`ec2-ebs-mongodb` in the user's own AWS account, plus
   `mongodb-atlas-aws` `M10+` as the managed Multi-AZ option, used only when the user chooses it).

**Amazon Keyspaces stays out:** it lacks too much of what Apache Cassandra applications depend on,
and no user has asked for it (`specs/roadmap.md`). Apps declaring `cassandra` keep the existing
plain-English warning to bring their own connection string.

---

## User Stories

### US1 (P1 — Wave 1): Cheaper database in a container on EC2 with its own EBS disk

"I want a small PostgreSQL, MySQL, or MariaDB database on AWS without paying for RDS — and without
getting hit by hidden VPC endpoint charges that erase the savings."

1. **Given** an app with PostgreSQL, MySQL, or MariaDB designed for AWS (`ec2-compose`,
   `ecs-fargate`, or `ecs-ec2`), **when** the user inspects `opscrew design` or selects an EC2+EBS
   database (`--set database.service=ec2-ebs-postgres`), **then** the design summary compares the
   **whole monthly price of every viable option, VPC endpoints and public IPv4 included** (co-located
   separate EBS data disk on `ec2-compose` vs dedicated EC2+EBS behind an existing NAT Gateway vs
   dedicated EC2+EBS with SSM Interface Endpoints vs RDS `db.t4g.micro`).
2. **Given** the user approves and provisions that plan, **then** OpsCrew creates an encrypted `gp3`
   EBS data volume holding both data and WAL together, connects the app privately over the VPC
   security group, sets the database password out-of-band (never in `user_data` or `.tfstate`), and
   writes `DATABASE_URL` to the app's secret store.
3. **Given** a running EC2+EBS database, **when** the user runs `opscrew rotate database`,
   `opscrew snapshot`, `opscrew restore <id>`, `opscrew restore --drill`, or `opscrew destroy`,
   **then** every command succeeds cleanly with hash-bound approval, isolated zero-network drills,
   and clean cleanup (including warning about or removing DLM-created EBS snapshots).

### US2 (P1 — Wave 2): App transactional email with Amazon SES

"My app sends password resets and receipts via SMTP or the AWS SDK. OpsCrew sets up Amazon SES,
verifies my domain's DKIM and MAIL FROM DNS records, wires my credentials without putting any secret
in Terraform state, warns me if AWS still has my account in the SES sandbox, and lets me rotate
SMTP credentials with zero downtime."

1. **Given** an app where `@opscrew/detect` detects `email` (or the user opts in via
   `--set email.service=ses-smtp` or `ses-api`), **when** the user runs `opscrew design`, **then**
   the plan includes Amazon SES priced under AWS's 2026 **Essentials** default (`$0.16 / 1,000`
   emails, `$0/mo` base, noting the `$0.10 / 1,000` à-la-carte option and `$0` assumed EC2 free
   tier) and explains the SES Sandbox requirement.
2. **Given** `ses-smtp` is provisioned, **then** Terraform creates the SESv2 domain identity (Easy
   DKIM 2048-bit), custom MAIL FROM subdomain, and least-privilege IAM user (`ses:SendRawEmail`
   scoped strictly to the domain identity ARN) — **never** `aws_iam_access_key` — and OpsCrew's
   post-apply step creates the IAM access key out-of-band, derives the region-specific SigV4 SMTP
   password in memory, writes `SMTP_HOST`, `SMTP_PORT=587`, `SMTP_USER`, `SMTP_PASS`, and
   `MAIL_FROM` to the secret store, and configures DNS (Route 53, Cloudflare DNS-only
   `proxied = false`, or manual record instructions).
3. **Given** `ses-api` is provisioned on `ec2-compose`, `ecs-fargate`, `ecs-ec2`, or `lambda-web`,
   **then** the app's runtime IAM role receives `ses:SendEmail` and `ses:SendRawEmail` scoped to
   the domain identity ARN with **zero static secrets** (`lightsail-containers` refuses `ses-api`
   and directs the user to `ses-smtp`).
4. **Given** SES is provisioned, **when** the user runs `opscrew rotate email`, `opscrew status`,
   `opscrew verify`, or `opscrew destroy`, **then** `rotate email` performs a zero-downtime dual-key
   swap for `ses-smtp` (or reports no static key for `ses-api`), `status`/`verify` report live
   Sandbox vs Production access and DKIM/MAIL FROM verification status, and `destroy` deletes
   out-of-band IAM keys and DNS records without deleting a domain identity shared with another
   environment in the same AWS account and region.

### US3 (P1 — Wave 3): Elastic Aurora Serverless v2 for intermittent or bursty SQL workloads

"My PostgreSQL or MySQL app is idle most of the day (or has bursty production traffic). I want
Aurora Serverless v2 with `0 ACU` auto-pause where eligible, clear warnings about anything that
silently prevents pausing, honest Standard vs I/O-Optimized pricing, and working `rotate`, restore,
and drill."

1. **Given** an app with PostgreSQL or MySQL, **when** the user selects
   `aurora-postgres-serverless-v2` or `aurora-mysql-serverless-v2`, **then** `design` shows both
   **Aurora Standard** and **Aurora I/O-Optimized** pricing (contrasting `0 ACU` idle-day spend vs
   `0.5 ACU` always-on floor vs RDS `db.t4g.micro`), enforces minimum engine versions for `minAcu = 0`,
   validates `secondsUntilAutoPause` (`300–86400`), and explicitly warns about every AWS condition
   that silently blocks auto-pause plus the ~15 s / >30 s resume latency.
2. **Given** Aurora Serverless v2 is provisioned, **then** the app connects privately to the
   **cluster writer endpoint** with TLS enforced by an `aws_rds_cluster_parameter_group`, with
   out-of-band password setup (zero password in `.tfstate`) and ADR 0037 non-superuser PostgreSQL
   roles (`app_owner` / `app_runtime`).
3. **Given** a running Aurora Serverless v2 cluster, **when** the user runs `opscrew rotate database`,
   `opscrew snapshot`, `opscrew restore <id>`, `opscrew restore --drill`, or `opscrew destroy`,
   **then** rotation uses `ModifyDBCluster`, restore and drill perform the required **two-step**
   cluster restore + `CreateDBInstance(db.serverless)` before connecting and delete the instance
   **before** deleting the throwaway cluster, and `destroy` handles deletion protection, final
   cluster snapshots, and orphan throwaway-cluster checks.

### US4 (P1 — Wave 4): Real MongoDB on AWS (budget single-account + managed Multi-AZ)

"My app uses MongoDB. OpsCrew gives me 100% genuine MongoDB on AWS — either a cheap container on
EC2 + EBS inside my own AWS account or, when I choose it, a private, managed 3-node MongoDB Atlas
`M10+` cluster on AWS — with full `rotate`, backup/restore, ADR 0034 drill, and `destroy`, and zero
passwords in Terraform state."

1. **Given** an app using MongoDB, **when** the user runs `opscrew design` for AWS, **then** it shows
   both `ec2-ebs-mongodb` in the user's own AWS account and managed `mongodb-atlas-aws` (`M10+`, 3-node
   replica set with private AWS VPC Peering or PrivateLink) with their whole prices, picks the first
   where a placement is possible, and uses Atlas only when the user chose it.
2. **Given** `mongodb-atlas-aws` is provisioned, **then** Terraform (`mongodb/mongodbatlas ~> 2.0`)
   provisions only the project, `M10+` cluster, and private VPC Peering / PrivateLink wiring —
   **never** `mongodbatlas_database_user` with a plaintext password in `.tfstate` — while OpsCrew's
   out-of-band Atlas Admin API connector creates the SCRAM-SHA-256 database user and stores
   `MONGODB_URI` in the AWS secret store.
3. **Given** either MongoDB option is provisioned, **when** the user runs `opscrew rotate database`,
   `opscrew snapshot`, `opscrew restore <id>`, `opscrew restore --drill`, or `opscrew destroy`,
   **then** every operation succeeds using MongoDB's data task (`mongodump`/`mongorestore`/`mongosh`),
   zero-downtime or clean password rotation, isolated throwaway drills, and complete teardown.

---

## Functional Requirements

### Cross-Cutting (All Four Waves)

- **FR-11401 (Six-dimension wave gate)** No new AWS service may be offered by `designAwsTarget`,
  accepted by `requireAwsAppServices`, or exposed in `plan-schema` until its **connection**,
  **`rotate`**, **restore**, **drill (ADR 0034)**, **`destroy`**, and **price** are all
  implemented and passing automated tests within that service's wave.
- **FR-11402 (No secrets in IaC state or user data — Constitution IV)** No database password,
  EC2 bootstrap credential in `user_data`, IAM access key secret, SigV4 SMTP password, or MongoDB
  Atlas database user password may ever appear in `.tf` files, `.tfstate`, Terraform plan JSON,
  logs, audit entries, or error messages. Static SecOps plan policies fail closed if any forbidden
  secret-bearing resource (`aws_iam_access_key`, `mongodbatlas_database_user` with `password`,
  plaintext passwords in `user_data` or `master_password`) appears in a plan.
- **FR-11403 (Hash-bound approvals — Constitution I)** Every provision, rotation, restore, drill,
  and destroy follows `plan -> policy checks -> explicit SHA-256 hash-bound approval -> apply`,
  with typed resource-name confirmation for restores and destructive operations (`allowDestroy`).
  No new standing approval is introduced.
- **FR-11404 (Compute reachability enforcement)** Private VPC database services (Wave 1 EC2+EBS
  databases, Wave 3 Aurora Serverless v2, Wave 4 `ec2-ebs-mongodb` and private `mongodb-atlas-aws`)
  work with `ec2-compose`, `ecs-fargate`, and `ecs-ec2`, and are refused at `design` / `--set` /
  `provision` on `lightsail-containers` and `lambda-web` with a plain-English hint naming the
  supported computes. Amazon SES `ses-smtp` works on all five AWS computes; `ses-api` works on
  `ec2-compose`, `ecs-fargate`, `ecs-ec2`, and `lambda-web` and is refused on `lightsail-containers`.
- **FR-11405 (Dual IaC engine compatibility — Constitution III)** All rendered HCL uses only the
  common Terraform `>= 1.6` / OpenTofu `>= 1.6` dialect subset (no Terraform 1.11-only write-only
  attributes such as `password_wo`) and passes `validate` under both engines.
- **FR-11406 (Backward compatibility for existing AWS apps)** Existing AWS plans using `rds-postgres`,
  `rds-mysql`, `elasticache-valkey-node`, `s3`, or no database/email render byte-identical HCL and
  require zero replacement on re-provision.

### Wave 1 — Database in a Container on EC2 + EBS

- **FR-11407 (All-in price comparison, endpoints included)** Whenever `design` presents or compares
  EC2+EBS database options alongside RDS (`rds-postgres` / `rds-mysql`), the design summary MUST
  display the **whole monthly price of each option with VPC endpoints and public IPv4 included**:
  1. Co-located separate encrypted EBS data disk on `ec2-compose` (`+$1.60/mo` for 20 GiB `gp3`,
     `$0` extra EC2, `$0` endpoints, `$0` extra IPv4);
  2. Dedicated EC2+EBS in a private subnet behind an existing NAT Gateway (`production-ha`, `$0`
     extra endpoint fee, `~$8.62–$9.37/mo` on `t4g.micro` + 20 GiB `gp3` + snapshot estimate);
  3. Dedicated EC2+EBS in a private subnet without NAT using SSM Interface Endpoints
     (`+$14.60–$21.90/mo` for 2–3 endpoints, `~$23.22–$31.27/mo` total — explicitly shown as a cost
     trap and **never** offered as a choice);
  4. Managed RDS `db.t4g.micro` Single-AZ (`$14.00/mo`, 20 GiB `gp3`, automated backups included).
  Only 1 and 2 are placements. Where neither is possible, `design` offers RDS and says why. A database
  machine MUST NOT have a public address or stand in a public subnet.
- **FR-11408 (Storage layout & crash-consistency)** Dedicated EC2+EBS database hosts mount a
  separate encrypted `aws_ebs_volume` (`gp3`, `encrypted = true`, default 20 GiB for SQL, 50 GiB
  recommended for MongoDB) attached to a Graviton (`t4g.*`) EC2 instance running Ubuntu 24.04. Both
  database data files and WAL/journal files MUST reside on that single dedicated EBS data volume so
  EBS snapshots remain crash-consistent. Root OS volume (`8 GiB` `gp3`) holds no database data. The
  volume MUST be found by its ID, never by a device name. A file system MUST be created only on a volume
  that has none. A changed AMI or `user_data` MUST NOT replace the database's machine unasked.
- **FR-11409 (Private connectivity, TLS & out-of-band bootstrap)** The DB security group permits
  inbound traffic **only** on the database engine port (`5432` Postgres, `3306` MySQL/MariaDB,
  `27017` MongoDB in Wave 4) from `aws_security_group.app` —
  zero `0.0.0.0/0` or `::/0` ingress rules. TLS is enabled inside the DB container. No plaintext
  database password is written into `user_data` or `.tfstate`; initial bootstrap writes a local
  ephemeral credential on first boot and OpsCrew's post-apply step sets the final login password
  (enforcing ADR 0037 `app_owner`/`app_runtime` for PostgreSQL) and writes `DATABASE_URL` to the
  app's secret store.
- **FR-11410 (Wave 1 `rotate`, backup, restore, drill & `destroy`)**
  - **`rotate database`:** Changes the role password inside the running container over the private
    admin channel (SSM Run Command or in-VPC ECS data task / `ec2-compose` host) without restarting
    the container and without passing the password in CLI arguments, then updates the secret store.
  - **Backups:** Schedules daily EBS snapshots of the tagged data volume via `aws_dlm_lifecycle_policy`
    (`$0` DLM fee, `$0.05/GB-mo` incremental snapshot storage) and supports on-demand `opscrew snapshot`
    (`EC2 CreateSnapshot`) plus logical dump/restore via the free S3 VPC Gateway Endpoint.
  - **Restore:** `opscrew restore <id>` runs on the machine that already runs the database. It checks
    free memory first and refuses, before any change and with a clear message, when there isn't enough.
    It takes a safety snapshot, attaches a new encrypted volume made from `<id>`, starts a second
    container of the same image on it without any network, copies from it into the live database, checks,
    and removes the container and the volume. The live machine, its private address and the Terraform
    state don't change.
  - **Drill (ADR 0034):** `opscrew restore --drill` does the same without the copy into the live database:
    it verifies every table or collection in the second container, then removes the container and the
    volume (`requireNoCopies` checks orphans before later runs and `destroy`).
  - **`destroy`:** Takes a final EBS snapshot by default (unless `--delete-data` + typed app-name
    confirmation), stops the DB instance before detaching `aws_volume_attachment`, removes Terraform
    resources cleanly, and explicitly warns about (or deletes under `--delete-data`) DLM-created
    EBS snapshots outside Terraform state so they do not silently accrue `$0.05/GB-mo`.

### Wave 2 — Amazon SES

- **FR-11411 (SES design, modes & 2026 pricing)** `design` offers Amazon SES when `@opscrew/detect`
  finds `email` (or when opted in via `--set email.service=ses-smtp|ses-api`) and no external mail
  provider credentials are already configured by the user. Pricing uses AWS's 2026 **Essentials**
  default (`$0.16 / 1,000` emails, `$0/mo` base fee, VDM included) with a note that accounts may
  switch to **à-la-carte** (`$0.10 / 1,000`) immediately and `$0.12/GB` for attachments; estimates
  assume `$0` free EC2 allowance and never enable dedicated IPs (`$24.95/IP/mo`) or Pro (`$105/mo`)
  by default.
- **FR-11412 (SES connection & DNS)**
  - **`ses-smtp`:** Terraform renders `aws_sesv2_email_identity`, `aws_sesv2_email_identity_mail_from_attributes`
    (`behavior_on_mx_failure = "USE_DEFAULT_VALUE"`), `aws_iam_user.ses_smtp`, and
    `aws_iam_user_policy.ses_smtp` (`ses:SendRawEmail` restricted to the identity ARN). Terraform
    **never** renders `aws_iam_access_key`. Post-apply, the AWS connector calls `IAM CreateAccessKey`,
    derives the region-specific SigV4 SMTP password in memory (`DATE="11111111"`, `SERVICE="ses"`,
    `MESSAGE="SendRawEmail"`, `VERSION=0x04`), registers it with the redactor, and writes `SMTP_HOST`
    (`email-smtp.<region>.amazonaws.com`), `SMTP_PORT=587` (STARTTLS, mandatory TLS), `SMTP_USER`,
    `SMTP_PASS`, and `MAIL_FROM` to the secret store.
  - **`ses-api`:** Grants `ses:SendEmail` and `ses:SendRawEmail` restricted to the identity ARN on
    the ECS Task Role, EC2 Instance Profile, or Lambda Execution Role, with zero static credentials,
    and writes `SES_REGION` and `MAIL_FROM`. Refused on `lightsail-containers`.
  - **DNS:** Publishes 3 Easy DKIM CNAME records (2048-bit, **`proxied = false`** on Cloudflare),
    **exactly one** custom MAIL FROM MX record (`10 feedback-smtp.<region>.amazonses.com`), and one
    SPF TXT record (`"v=spf1 include:amazonses.com ~all"`) via Route 53 (`aws_route53_record`),
    Cloudflare DNS adapter, or clear manual DNS instructions. Offers/adds a non-destructive DMARC
    TXT record (`_dmarc.<domain>`) only when none already exists.
- **FR-11413 (SES Sandbox detection & status/verify)** `design`, `provision`, `status`, and `verify`
  read `SESv2 GetAccount` (`ProductionAccessEnabled`, `SendQuota`) and `SESv2 GetEmailIdentity`
  (`VerifiedForSendingStatus`, DKIM status, MAIL FROM status). Whenever `ProductionAccessEnabled`
  is `false`, OpsCrew prints a clear warning stating the Sandbox limits (verified recipients only,
  200 messages/24 h, 1 message/sec) and exact instructions to request production access.
- **FR-11414 (Wave 2 `rotate`, stateless N/A restore/drill & shared-domain-safe `destroy`)**
  - **`rotate email`:** For `ses-smtp`, executes a hash-approved, crash-safe, zero-downtime dual-key
    swap (respecting AWS IAM's 2-key limit: cleans up any stale inactive key, creates key #2,
    derives SigV4 SMTP password, writes new `SMTP_USER`/`SMTP_PASS`, deploys + checks health, then
    deletes key #1). For `ses-api`, reports plainly that IAM role credentials rotate automatically.
  - **Restore & drill:** Explicitly documented and reported as **N/A (stateless outbound mail)**;
    `status`/`verify` validate `GetAccount` and `GetEmailIdentity` read-only. Database restore drills
    (ADR 0034) MUST NOT receive production SES credentials.
  - **`destroy`:** Deletes out-of-band IAM access keys on `aws_iam_user.ses_smtp` before
    `tofu destroy` (and sets `force_destroy = true`), removes managed DKIM/MAIL FROM DNS records,
    and protects shared account×region domain identities (non-prod environments default to
    `<env>.<domain>`). An identity that already exists is read, never managed. When the environment that
    made it is destroyed while another uses it, `destroy` stops and names the other one. State is never
    changed outside the approved plan.
  - **MAIL FROM name:** the default is `ses-bounce.<domain>`, and `design` and `provision` refuse when a
    record that isn't OpsCrew's own already exists at the chosen name.
- **FR-11415 (Aurora Serverless v2 design, `0 ACU` rules & pricing)** Offered as an explicit opt-in
  (`aurora-postgres-serverless-v2`, `aurora-mysql-serverless-v2`, via `--set database.service=…`)
  and never as the silent default for steady small `lean`/`balanced` apps (where RDS `$14/mo` is
  cheaper than `0.5 ACU` always-on `$44.80/mo`). `design` shows both **Aurora Standard**
  (`$0.12/ACU-hr`, `$0.10/GB-mo`, `$0.20/1M I/Os`) and **Aurora I/O-Optimized** (`aurora-iopt1`:
  `$0.16/ACU-hr`, `$0.225/GB-mo`, `$0` I/O), including both `0 ACU` intermittent estimates and
  `0.5 ACU` continuous floors, defaulting to Standard unless `--set database.storageType=aurora-iopt1`.
- **FR-11416 (`0 ACU` engine version & silent-blocker checks)** When `minAcu === 0`:
  - Engine version MUST meet AWS's auto-pause floor (Aurora PostgreSQL `16.3+` / `15.7+` / `14.12+` /
    `13.15+` or `17.x`; Aurora MySQL `3.08.0+`); older versions are rejected at design/validation.
  - `secondsUntilAutoPause` MUST be an integer in `300..86400` (default `300`).
  - `design` and `provision` explicitly warn about resume latency (~15 s normal, >30 s after >24 h
    deep sleep; set `connectTimeout > 15s` + retries), skipped `pg_cron`/MySQL Event Scheduler jobs
    while paused, and every condition that silently prevents pausing (open connection pools,
    frequent DB health checks, RDS Proxy, logical/binlog replication, Global Database, Zero-ETL,
    Babelfish).
- **FR-11417 (Aurora connection, TLS & ADR 0037 logins)** Terraform renders `aws_rds_cluster`,
  `aws_rds_cluster_instance` (`instance_class = "db.serverless"`, `publicly_accessible = false`),
  and `aws_rds_cluster_parameter_group` (`rds.force_ssl = "1"` for PostgreSQL;
  `require_secure_transport = "ON"` for MySQL). `backup_retention_period` is validated to `1..35`
  days (refusing `0`). `DATABASE_URL` always targets `aws_rds_cluster.app.endpoint` (cluster writer
  endpoint). Password bootstrap uses `manage_master_user_password = true` (zero password in state)
  followed by out-of-band `ModifyDBCluster` and ADR 0037 non-superuser role setup (`app_owner` /
  `app_runtime` for PostgreSQL).
- **FR-11418 (Wave 3 `rotate`, two-step restore, two-step drill & `destroy`)**
  - **`rotate database`:** Uses `ModifyDBCluster` (`MasterUserPassword`, `ApplyImmediately=true`,
    `ManageMasterUserPassword=false`) and ADR 0037 role rotation when enabled; notes that
    `ModifyDBCluster` wakes a `0 ACU` paused writer.
  - **Restore & drill (two-step cluster + instance):** Manual snapshots use `CreateDBClusterSnapshot`
    / `DeleteDBClusterSnapshot`. Both `opscrew restore <id>` (snapshot or PITR) and
    `opscrew restore --drill` perform: (1) `RestoreDBClusterFromSnapshot` /
    `RestoreDBClusterToPointInTime` with explicit `DBSubnetGroupName`, isolated `VpcSecurityGroupIds`,
    `ServerlessV2ScalingConfiguration` (`0.5..2 ACU`), and `DeletionProtection = false`; (2) wait
    for cluster `available`; (3) `CreateDBInstance` (`db.serverless`, `PubliclyAccessible = false`)
    and wait for instance `available`; (4) run the in-VPC ECS data task (`check` for drill, `copy`
    into live cluster for restore, keeping live endpoint and Terraform state unchanged); (5) delete
    the throwaway instance **first** (`DeleteDBInstance`), then delete the throwaway cluster
    (`DeleteDBCluster`, `SkipFinalSnapshot = true`).
  - **`destroy`:** Honors `deletion_protection = true` on `production-ha`, requires typed confirmation
    for `--delete-data` vs keeping a final cluster snapshot (noting `$0.021/GB-mo`), verifies
    `requireNoCopies` against unfinished throwaway clusters, and destroys instances before cluster.

### Wave 4 — MongoDB on AWS

- **FR-11419 (MongoDB choices & honest pricing)** When `@opscrew/detect` finds `mongodb`, `design` shows
  both choices with their whole monthly prices:
  - **`ec2-ebs-mongodb`** (MongoDB 8.0 container on EC2 + EBS in the user's own AWS account, with Wave 1's
    two placements) is the automatic choice where a placement is possible.
  - **`mongodb-atlas-aws`** (`M10+`, 3-node Multi-AZ replica set at `$56.94/mo` + AWS VPC Peering `$0` Atlas
    fee or AWS PrivateLink `+$14.60/mo` 2-AZ endpoints) needs an account at a second company, so it is
    **never** picked automatically, on any profile. Only an explicit `--set` uses it.
  - Where no EC2 placement is possible and nothing was chosen, `design` stops and says what each needs.
  - Atlas `M0` and `Flex` are refused: neither supports private VPC networking, `M0` has no backups, and
    `Flex` lacks on-demand snapshots and PITR and deletes its snapshots with the cluster.
  - Amazon DocumentDB isn't offered.
- **FR-11420 (Atlas out-of-band users & zero secrets in state)** For `mongodb-atlas-aws`, Terraform
  (`mongodb/mongodbatlas ~> 2.0`, authenticated via Atlas OAuth 2.0 Service Account env vars)
  provisions the project, `mongodbatlas_advanced_cluster`, and AWS VPC Peering or PrivateLink
  resources. Terraform **never** renders `mongodbatlas_database_user` with a `password` attribute
  (which leaks plaintext into `.tfstate`). Post-apply, OpsCrew's Atlas Admin API client creates the
  SCRAM-SHA-256 database user out-of-band (or configures `MONGODB-AWS` IAM role auth when opted in)
  and stores `MONGODB_URI` in the AWS secret store.
- **FR-11421 (Wave 4 `rotate`, restore, drill & `destroy` — both MongoDB options)**
  - **MongoDB data task:** Adds `packages/iac-templates/src/data-task/mongodb.ts` (`check`, `copy`,
    `dump`, `load` using `mongosh`, `mongodump`, `mongorestore` in a digest-pinned MongoDB image).
  - **`rotate database`:** `ec2-ebs-mongodb` updates the user password in-container (`db.updateUser`);
    `mongodb-atlas-aws` rotates the SCRAM user out-of-band via Atlas Admin API (dual-user zero-downtime
    or `PATCH databaseUsers`, or reports no static password under `MONGODB-AWS` IAM auth), then
    updates `MONGODB_URI` in the secret store.
  - **Restore & drill:** `ec2-ebs-mongodb` works as in FR-11410, on the database's own machine. The
    approval of an Atlas restore or drill names the throwaway `M10` and its cost. `mongodb-atlas-aws` (`M10+`) uses Atlas Cloud Backup
    snapshots / PITR restored into an isolated throwaway `M10` cluster (`~$0.08` per drill) verified
    by the in-VPC MongoDB data task (and copied into the live cluster for `opscrew restore`, keeping
    live SRV address and state unchanged), then deletes the throwaway cluster.
  - **`destroy`:** For `mongodb-atlas-aws`, destroys PrivateLink / VPC Peering connections before
    `mongodbatlas_advanced_cluster` before `mongodbatlas_project`, warns about backup retention /
    final S3 export (`$0.125/GB`) before deletion, and checks for unfinished throwaway clusters.
- **FR-11422 (Amazon Keyspaces excluded)** Apps declaring `cassandra` continue to be refused for
  managed provisioning on AWS with a clear message explaining that Amazon Keyspaces is not offered
  and instructing the user to supply their own connection string.

---

## Not in Scope

- **Amazon Keyspaces** (excluded per founder decision in `specs/roadmap.md`).
- **Continuous WAL archiving / PITR for EC2+EBS container databases** (`pgBackRest` / `WAL-G` to S3
  is a future enhancement; Wave 1 provides daily DLM EBS snapshots + on-demand snapshots + S3
  logical dumps).
- **Aurora Global Database, Aurora Data API for Lambda, RDS Proxy, or Zero-ETL** (out of scope;
  each conflicts with either zero-code-rewrite or `0 ACU` auto-pause).
- **SES dedicated IP pools, Pro/Enterprise plans, or inbound email receiving** (outbound
  transactional mail only).
- **Live AWS / MongoDB Atlas E2E execution before release:** live cloud tests cost money and need
  live accounts; they are tracked as **later** (`T11417`) and do not block `0.2.18`.

---

## Success Criteria

- **SC-11401 (Wave-by-wave 6-dimension gate)** Each of Waves 1–4 has automated unit/integration
  tests against stateful fakes covering all six dimensions: **connection**, **`rotate`**,
  **restore** (or stateless N/A verification for SES), **drill (ADR 0034)**, **`destroy`**, and
  **price** — plus a failing-step recovery test for every multi-step mutation (`rotate`, restore,
  drill, destroy).
- **SC-11402 (All-in endpoint-inclusive price comparison)** A deterministic test in Wave 1 proves
  that `design` outputs the complete monthly cost including SSM Interface Endpoints (`+$14.60–$21.90`),
  co-located EBS disk (`+$1.60`), a machine behind an existing NAT Gateway, and RDS (`$14.00`)
  side-by-side, never enables SSM Interface Endpoints, and never places a database machine in a public
  subnet.
- **SC-11403 (Zero secrets in IaC/logs/state)** Static SecOps policy tests and fake-apply tests
  across all four waves prove no database password, `user_data` secret, `aws_iam_access_key`,
  SigV4 SMTP password, or `mongodbatlas_database_user.password` ever appears in rendered HCL,
  plan JSON, state, logs, or redacted errors.
- **SC-11404 (Dual IaC engine validation)** Every rendered HCL topology across Waves 1–4 passes
  `validate` under both `tofu` (`>= 1.6`) and `terraform` (`>= 1.6`) where the binaries are present,
  and existing non-114 AWS plans keep byte-identical rendered output.
- **SC-11405 (Real container verification for MongoDB data task)** A Docker-gated container test
  runs `packages/iac-templates/src/data-task/mongodb.ts` (`check`, `copy`, `dump`, `load`) against
  real MongoDB 8.0 containers (`OPSCREW_DOCKER_TESTS=1`).
- **SC-11406 (Live test checklist documented)** `docs/e2e-coverage.md` contains exact live
  verification steps and teardown checks for all four waves (`T11417`, marked **later**).
