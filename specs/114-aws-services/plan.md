# Plan: 114 More services for apps on AWS

Facts, official pricing tables, and sources: `specs/114-aws-services/research.md` (all sources read
`2026-12-27`). Code lives primarily in `packages/providers/aws/src`, `packages/agents/src`
(`aws`, `design`, `provision`, `rotate`, `snapshot`, `destroy`, `status`, `verify`),
`packages/secops/src/policies/aws.ts`, and `packages/iac-templates/src/data-task`, with small,
additive shared-file updates enumerated in **Shared Files Requiring Lead Approval** below.

---

## Wave Order & Gating Discipline

One wave per service, in exact order. A wave is not complete — and its service IDs are not enabled
in `design` / `requireAwsAppServices` — until **all six dimensions** (**connection**, **`rotate`**,
**restore**, **drill**, **`destroy`**, and **price**) work and pass tests:

| Wave | Service | Tasks | Can land as |
|---|---|---|---|
| **Wave 1** | Database in a container on EC2 + EBS (`ec2-ebs-postgres`, `ec2-ebs-mysql`, `ec2-ebs-mariadb`) | `T11401`–`T11404` | PR #1 (after lead approves Wave 1 shared files) |
| **Wave 2** | Amazon SES (`ses-smtp`, `ses-api`) | `T11405`–`T11408` | PR #2 (or stacked on Wave 1) |
| **Wave 3** | Aurora Serverless v2 (`aurora-postgres-serverless-v2`, `aurora-mysql-serverless-v2`) | `T11409`–`T11412` | PR #3 |
| **Wave 4** | MongoDB on AWS (`ec2-ebs-mongodb` + `mongodb-atlas-aws` `M10+`) | `T11413`–`T11416` | PR #4 |
| **Later** | Live AWS & Atlas E2E verification (does **not** hold up `0.2.18`) | `T11417` | Post-release founder pass |

---

## Decisions

### D1. Wave 1 — Database in a Container on EC2 + EBS

1. **Supported engines in Wave 1:** `ec2-ebs-postgres` (PostgreSQL 17, digest-pinned `linux/arm64`
   image matching `packages/iac-templates/src/pins.ts`), `ec2-ebs-mysql` (MySQL 8.4), and
   `ec2-ebs-mariadb` (MariaDB 11). `ec2-ebs-mongodb` reuses this exact host/EBS/DLM module in
   Wave 4 once the MongoDB data-task script exists.
2. **Placement & whole-price comparison (endpoints included — mandatory in `design`):**
   - **Co-located separate EBS disk on `ec2-compose` (`placement: "colocated"`):** When compute is
     `ec2-compose`, OpsCrew attaches a dedicated encrypted `gp3` EBS volume (`20 GiB` = `+$1.60/mo`,
     `/var/lib/opscrew-db`) directly to the app's EC2 host and runs the DB container in Compose
     using that volume (`$0` extra EC2, `$0` SSM endpoints, `$0` extra public IPv4).
   - **A machine of its own (`placement: "dedicated"`), only where a NAT Gateway already exists**
     (`production-ha`, or `natGateway: true`): in `local.private_subnet_ids[0]` (same AZ as the primary
     compute), `associate_public_ip_address = false`, reached by OpsCrew via **SSM Run Command** over
     that NAT Gateway (`$0` extra endpoint cost; `~$8.62–$9.37/mo` on `t4g.micro` + 20 GiB `gp3` +
     snapshot storage).
   - **No NAT Gateway and no `ec2-compose`: no EC2 database.** `design` offers RDS and says why. A
     database machine never stands in a public subnet and never gets a public address, whatever its
     security group admits: it would save about $1 to $2 a month against RDS (`$12.27–$13.02` against
     `$14.00`) and expose a database server for it (lead decision, 2026-12-27).
   - **SSM Interface Endpoints (`ssm` + `ssmmessages` = `+$14.60/mo`, + `ec2messages` = `+$21.90/mo`):**
     **never** enabled by OpsCrew. `design`'s cost table shows them, so the user sees why a private
     machine without NAT (`~$23.22–$31.27/mo`) costs more than RDS `db.t4g.micro` (`$14.00/mo`).
3. **Storage & crash-consistency:** One `aws_ebs_volume` (`type = "gp3"`, `encrypted = true`,
   `size >= 20`, tagged `OpsCrewDbVolume = "true"`, `OpsCrewApp`, `OpsCrewEnv`) attached via
   `aws_volume_attachment` and mounted at `/var/lib/opscrew-db`.
   - **Found by its ID, never by a device name:** on these instances `/dev/xvdf` shows up as an NVMe
     device. The first-boot script looks for `/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_<volume ID
     without its dash>`, waits for it, and stops with a clear message when it doesn't appear.
   - **A disk that has anything on it is never formatted:** ext4 is created only when `blkid` and
     `wipefs --no-act` both find nothing on the volume. A volume with another file system stops the
     script. `/etc/fstab` names the volume by that same ID path, never by UUID or label: a restore's copy
     carries the live disk's UUID, and a restart while it is attached could mount the wrong one.
   - **The database's machine is never replaced unasked:** a newer AMI or a changed `user_data` doesn't
     replace it (`lifecycle { ignore_changes = [ami, user_data] }`), and the SecOps policy fails a plan
     that would replace or delete the machine or its volume outside `destroy`.
   Both data directory and WAL/redo logs live under `/var/lib/opscrew-db` (single-volume crash
   consistency per AWS EBS snapshot guidance). Root volume stays `8 GiB` `gp3`, OS only.
4. **Connection & zero-secret bootstrap:**
   - Security group `aws_security_group.db` allows only the DB port (`5432` / `3306`), only from
     `aws_security_group.app`. The data task isn't admitted: restores and drills run on the machine.
   - Stable private IP via `aws_instance.db.private_ip` (`$0/mo`, avoiding `$0.50/mo` Route 53
     Private Hosted Zone). Container runs with generated TLS cert on the EBS volume (`sslmode=require`).
   - `user_data` contains **zero passwords or secrets** (EC2 `user_data` lives in `.tfstate` and
     IMDS!). On first boot, the DB init script generates a local random bootstrap password inside
     `/var/lib/opscrew-db/.bootstrap` (`0600`, root-only) and removes it once OpsCrew's post-apply
     step runs over SSM Run Command (or `ec2-compose` SSH channel) to set the final password (and
     ADR 0037 `app_owner` / `app_runtime` roles for PostgreSQL) and writes `DATABASE_URL` to the
     secret store.
   - HCL outputs match `awsAppServiceOutputs`: `database_host`, `database_port`, `database_name`,
     `database_user`, `database_instance` (encoding `ec2-ebs:<instanceId>:<volumeId>`), and
     `opscrew_after_apply`.
5. **`rotate`, backup, restore, drill & `destroy`:**
   - **`rotate database`:** Connector `setDatabasePassword` dispatches on the `ec2-ebs:` instance
     prefix and runs a stdin/env-passed password update via SSM Run Command (PostgreSQL `psql`
     `\getenv` `ALTER ROLE` for `app_owner`/`app_runtime` per ADR 0037; MySQL/MariaDB `ALTER USER`)
     with zero container restart and zero password in command-line arguments or SSM command output.
   - **Backups:** `aws_dlm_lifecycle_policy` takes daily EBS snapshots of volumes tagged with this
     app/env (`$0` DLM fee, configurable `backupRetentionDays` default 7, `$0.05/GB-mo`). On-demand
     `opscrew snapshot` calls `EC2 CreateSnapshot`; `listSnapshots` reads `EC2 DescribeSnapshots`
     filtered by OpsCrew tags; `deleteSnapshot` deletes manual snapshots via `EC2 DeleteSnapshot`.
   - **Restore (`opscrew restore <id>`), on the machine that already runs the database,** as a server's
     restore and drill do. A throwaway instance without a public address and without a way out could
     neither download the database's image nor be reached over SSM (lead decision, 2026-12-27).
     1. Check free memory on the machine first: the copy's container gets its own memory limit, and
        when that much isn't free the command refuses before any change, with the figures and what to do
        (a larger instance, or a quieter time).
     2. Take a manual EBS snapshot of the live volume.
     3. Create an encrypted `gp3` volume from `<id>` in the same AZ, tagged as OpsCrew's copy, attach it,
        find it by its ID and mount it at a path of its own.
     4. Start a second container of the **same image digest** (it is already on the machine) on that
        volume, with `--network none`, no published port and none of the app's values. The engine
        recovers from its log as after a crash.
     5. Copy from it into the live database through the two containers' standard streams, then check. The
        live machine, its private address, its volume and the Terraform state stay as they are.
     6. Remove the container, unmount, detach and delete the volume, on every outcome.
     Reuses `packages/agents/src/snapshot/cloud-restore.ts` and `cloud-restore-record.ts` for the steps
     and the resume after a stop.
   - **Drill (`opscrew restore --drill`, ADR 0034):** steps 1, 3 and 4 above, then a check of the copy and
     step 6. Nothing reaches the live database. It costs the temporary volume's minutes only.
     `listDatabaseCopies` / `deleteDatabaseCopy` track tagged volumes, attached or not, and the copy's
     container, so `requireNoCopies` blocks leaked copies.
   - **`destroy`:** By default takes a final EBS snapshot (`EC2 CreateSnapshot`) and reports its ID
     and `$0.05/GB-mo` cost; with `--delete-data` + typed app-name confirmation, skips final
     snapshot and deletes tagged DLM snapshots after approval. Stops `aws_instance.db` before
     detaching `aws_volume_attachment` to prevent stuck `in-use` detachment.

### D2. Wave 2 — Amazon SES

1. **Detection & opt-in:** Triggered when `@opscrew/detect` reports `email` and the user has not
   supplied an external mail provider (`RESEND_API_KEY`, `POSTMARK_API_TOKEN`, `SENDGRID_API_KEY`,
   or an existing `SMTP_HOST`), or explicitly via `--set email.service=ses-smtp` / `ses-api`.
2. **Two connection modes (`target.components.email`):**
   - **`ses-smtp` (default — zero code rewrite, all 5 AWS computes):**
     - HCL renders `aws_sesv2_email_identity.app`, `aws_sesv2_email_identity_mail_from_attributes.app`
       (default `ses-bounce.<domain>`, `behavior_on_mx_failure = "USE_DEFAULT_VALUE"`; `mail.<domain>`
       is often a real mail server's name, and an MX record there would redirect its mail. When any
       record that isn't OpsCrew's own exists at the chosen name, `design` and `provision` refuse and
       name the setting for another one),
       `aws_sesv2_configuration_set.app`, `aws_iam_user.ses_smtp` (`force_destroy = true`), and
       `aws_iam_user_policy.ses_smtp` allowing **only** `ses:SendRawEmail` on
       `aws_sesv2_email_identity.app.arn` (with optional `ses:FromAddress` condition).
     - **Never renders `aws_iam_access_key`** (would store `secret` and `ses_smtp_password_v4` in
       plaintext `.tfstate`, violating Constitution IV).
     - Out-of-band post-apply: AWS connector calls `IAM CreateAccessKey`, computes the SigV4
       HMAC-SHA256 SMTP password in memory (`packages/providers/aws/src/ses-smtp.ts` using Node
       built-in `node:crypto` — zero new dependency), registers both raw secret and derived SMTP
       password with the redactor, and writes `SMTP_HOST=email-smtp.<region>.amazonaws.com`,
       `SMTP_PORT=587`, `SMTP_USER=<accessKeyId>`, `SMTP_PASS=<sigv4SmtpPassword>`, and
       `MAIL_FROM=noreply@<domain>` to the app's secret store (SSM / Secrets Manager / GitHub
       Secrets on `ec2-compose`).
   - **`ses-api` (opt-in — zero static secrets, all computes except `lightsail-containers`):**
     - HCL attaches an inline IAM policy allowing `ses:SendEmail` and `ses:SendRawEmail` on
       `aws_sesv2_email_identity.app.arn` to the ECS Task Role, EC2 Instance Profile, or Lambda
       Execution Role. No IAM user or access key is created. Writes `SES_REGION` and `MAIL_FROM`.
     - Refused on `lightsail-containers` with hint to use `ses-smtp` or switch compute.
3. **DNS wiring:**
   - HCL exports `ses_dkim_records` (3 CNAMEs: `<token>._domainkey.<domain>` →
     `<token>.dkim.amazonses.com`), `ses_mail_from_mx` (1 MX: priority `10`,
     `feedback-smtp.<region>.amazonses.com`), and `ses_mail_from_spf` (1 TXT:
     `"v=spf1 include:amazonses.com ~all"`).
   - Route 53 (`keepCloudflareDns: false`): rendered directly as `aws_route53_record` resources.
   - Cloudflare (`keepCloudflareDns: true`): written out-of-band by OpsCrew's Cloudflare DNS adapter
     with **`proxied = false`** (DNS-only) on all 3 DKIM CNAMEs, plus the single MAIL FROM MX and
     SPF TXT; adds `_dmarc.<domain>` `"v=DMARC1; p=none;"` only if no DMARC TXT record exists.
   - Manual / other registrar: prints the exact 5 DNS records and checks verification via
     `SESv2 GetEmailIdentity`.
4. **Sandbox status & readiness:** Connector `readEmailStatus` calls `SESv2 GetAccount` and
   `SESv2 GetEmailIdentity`. `design` always warns that new AWS account×region pairs start in the
   SES Sandbox (200/24 h, 1/sec, verified recipients only). `provision`, `status`, and `verify`
   surface live `productionAccess` (`sandbox` vs `production`), 24-hour send quota, DKIM status,
   and MAIL FROM verification status.
5. **Zero-downtime dual-key `rotate email`:**
   - Mirrors `packages/agents/src/rotate/cloud-storage.ts` (feature `109`): reads existing access
     keys on `aws_iam_user.ses_smtp` (`ListAccessKeys`), enforces IAM's 2-key ceiling (deleting any
     inactive/abandoned key from an interrupted run), creates key #2, derives SigV4 SMTP password,
     writes new `SMTP_USER`/`SMTP_PASS` to secret store, dispatches deploy + waits for healthy
     check, then deletes key #1 (`DeleteAccessKey`). Crash-resumable on rerun.
   - Under `ses-api`, `opscrew rotate email` exits cleanly explaining IAM role credentials rotate
     automatically.
6. **Restore & drill:** Stateless outbound mail — `restore` and `restore --drill` explicitly report
   SES as N/A (reproduced by HCL + DNS; verified read-only by `status`/`verify`). Database drills
   never receive production `SMTP_*` or `MAIL_FROM` values (ADR 0034 D2).
7. **Shared-domain-safe `destroy`:**
   - Non-production environments (`environment !== "production"`) default their SES domain identity
     to `<env>.<domain>` (e.g., `staging.example.com`) so destroying staging never touches
     production's root domain identity.
   - **An identity that already exists is read, never managed:** the HCL uses the
     `aws_sesv2_email_identity` data source, and the resource only when OpsCrew creates the identity for
     this environment (tagged `OpsCrewApp`, `OpsCrewEnv`).
   - Destroying an environment that only reads the identity leaves it alone. Destroying the one that made
     it while another OpsCrew environment uses it **stops** before the plan and names the other
     environment. Never `state rm`: it would change state outside the approved plan (lead decision,
     2026-12-27).
   - For `ses-smtp`, deletes out-of-band IAM access keys (`ListAccessKeys` → `DeleteAccessKey`)
     before `tofu destroy`, and removes managed DKIM/MAIL FROM DNS records via `removeManagedDns`
     (Cloudflare) or Terraform (Route 53).
8. **2026 Pricing:** Priced in `packages/providers/aws/src/pricing.ts` using AWS's 2026 **Essentials**
   default (`$0.16 / 1,000` emails, `$0/mo` base, VDM included) scaled by `expectedMonthlyUsers`
   traffic bands (e.g., `<1k`: 1,000/mo = `$0.16`, `1k-10k`: 10,000/mo = `$1.60`, `10k-100k`:
   100,000/mo = `$16.00`, `>100k`: 500,000/mo = `$80.00`), explicitly noting **à-la-carte**
   (`$0.10 / 1,000`, switchable immediately), attachments (`$0.12/GB`), and `$0` assumed EC2 free
   allowance.

### D3. Wave 3 — Aurora Serverless v2 (PostgreSQL & MySQL)

1. **Service IDs & opt-in selection:** `aurora-postgres-serverless-v2` and
   `aurora-mysql-serverless-v2`. Not the default for steady small `lean`/`balanced` apps (where
   RDS `db.t4g.micro` `$14.00/mo` beats always-on `0.5 ACU` `$44.80/mo`); offered as a priced
   alternative in `design` (showing both `0 ACU` idle-day estimate and `0.5 ACU` always-on floor
   for **Standard** vs **I/O-Optimized**) and selectable via `--set database.service=…`,
   `--set database.minAcu=0|0.5`, `--set database.maxAcu=<n>`,
   `--set database.secondsUntilAutoPause=<300..86400>`, and
   `--set database.storageType=standard|aurora-iopt1`.
2. **`0 ACU` auto-pause guardrails & engine versions:**
   - Default engine versions: Aurora PostgreSQL `16.6` (or `17.x` once pinned in `aws/hcl/index.ts`,
     satisfying `>= 16.3`) and Aurora MySQL `3.08.1` (satisfying `>= 3.08.0`).
   - Validation rejects `minAcu === 0` if a pinned/existing engine version is below AWS's auto-pause
     floor (`16.3`/`15.7`/`14.12`/`13.15` for PG; `3.08.0` for MySQL), or if `secondsUntilAutoPause`
     is outside `300..86400`, or if `backupRetentionDays < 1` (Aurora forbids `0`).
   - Whenever `minAcu === 0`, `design` and `provision` emit explicit warnings covering: ~15 s resume
     (and >30 s after >24 h deep sleep — configure client `connectTimeout > 15s` + retries), skipped
     `pg_cron`/Event Scheduler jobs during pause, and all silent auto-pause blockers (open idle
     pools, frequent DB health checks, RDS Proxy, logical/binlog replication, Global Database,
     Zero-ETL, Babelfish).
3. **HCL & connection:**
   - Renders `aws_rds_cluster.app` (`engine = "aurora-postgresql" | "aurora-mysql"`,
     `engine_mode = "provisioned"`, `storage_encrypted = true`, `storage_type` `"aurora"` or
     `"aurora-iopt1"`, `serverlessv2_scaling_configuration { min_capacity, max_capacity, seconds_until_auto_pause }`,
     `manage_master_user_password = true` with `lifecycle { ignore_changes = [manage_master_user_password, master_password] }`,
     `backup_retention_period >= 1`, `deletion_protection` on `production-ha`,
     `skip_final_snapshot = false`), `aws_rds_cluster_instance.writer` (plus `.reader` on
     `production-ha`, `instance_class = "db.serverless"`, `publicly_accessible = false`), and
     `aws_rds_cluster_parameter_group.app` (`rds.force_ssl = "1"` / `require_secure_transport = "ON"`).
   - Outputs `database_host = aws_rds_cluster.app.endpoint` (cluster writer endpoint),
     `database_port`, `database_name`, `database_user`, `database_instance`
     (`aurora:<clusterIdentifier>`), and `opscrew_after_apply`.
   - Post-apply: connector calls `ModifyDBCluster` (`MasterUserPassword`, `ApplyImmediately=true`,
     `ManageMasterUserPassword=false`) to set the initial master password, and for PostgreSQL runs
     the data task's role bootstrap to create ADR 0037 `app_owner` / `app_runtime` non-superuser
     logins (keeping backward compatibility with `104`'s data task admin access).
4. **`rotate`, two-step restore, two-step drill & `destroy`:**
   - **`rotate database`:** Connector `setDatabasePassword` dispatches on `aurora:` prefix and calls
     `ModifyDBCluster` (not `ModifyDBInstance`), plus ADR 0037 role password update for PostgreSQL.
     Approval text notes that `ModifyDBCluster` wakes a `0 ACU` paused writer.
   - **Snapshots:** `takeSnapshot` / `listSnapshots` / `deleteSnapshot` dispatch on Aurora service
     kind to `CreateDBClusterSnapshot` / `DescribeDBClusterSnapshots` / `DeleteDBClusterSnapshot`.
   - **Two-step restore & drill (`packages/providers/aws/src/aurora-copy.ts`):**
     1. `RestoreDBClusterFromSnapshot` (or `RestoreDBClusterToPointInTime` for PITR) passing
        `DBSubnetGroupName`, isolated `VpcSecurityGroupIds` (`copy_security_group`),
        `ServerlessV2ScalingConfiguration` (`MinCapacity = 0.5`, `MaxCapacity = 2`),
        `DeletionProtection = false`, and OpsCrew copy tags.
     2. Poll `DescribeDBClusters` until `Status === "available"`.
     3. **`CreateDBInstance`** (`DBClusterIdentifier = copyId`, `DBInstanceIdentifier = `${copyId}-w``,
        `DBInstanceClass = "db.serverless"`, `Engine`, `PubliclyAccessible = false`, same tags) and
        poll `DescribeDBInstances` until `DBInstanceStatus === "available"` and cluster endpoint is
        reachable.
     4. Run existing `104` in-VPC ECS data task (`check` for drill; `copy` into live Aurora cluster
        for restore — live writer endpoint & Terraform state untouched).
     5. **Ordered teardown:** `DeleteDBInstance` (`${copyId}-w`, `SkipFinalSnapshot = true`), wait
        until deleting/deleted, then `DeleteDBCluster` (`copyId`, `SkipFinalSnapshot = true`).
        `listDatabaseCopies` checks `DescribeDBClusters` for tagged copies so `requireNoCopies`
        catches orphans (including partially torn-down clusters whose writer instance still exists).
   - **`destroy`:** Disables `deletion_protection` after typed confirmation when enabled, keeps
     final cluster snapshot by default (reporting `$0.021/GB-mo`) unless `--delete-data`, verifies
     `requireNoCopies`, and lets Terraform destroy `aws_rds_cluster_instance` before
     `aws_rds_cluster`.
5. **Pricing (`us-east-1`, read `2026-12-27`):**
   - Standard: `$0.12/ACU-hr`, `$0.10/GB-mo`, `$0.20/1M I/Os`, `$0.021/GB-mo` excess backup
     (`~$4.60/mo` at `0 ACU` active 2 h/day on 10 GB; `~$44.80/mo + I/O` always-on `0.5 ACU`).
   - I/O-Optimized (`aurora-iopt1`): `$0.16/ACU-hr`, `$0.225/GB-mo`, `$0` I/O (`~$7.05/mo` at
     `0 ACU` active 2 h/day; `~$60.65/mo` always-on `0.5 ACU`).

### D4. Wave 4 — MongoDB on AWS

1. **Two choices, both shown with their prices (settled by the lead, 2026-12-27):**
   - **`ec2-ebs-mongodb`** reuses Wave 1's container-DB module with digest-pinned MongoDB `8.0` Community
     (`t4g.small` 2 GiB RAM + 50 GiB `gp3` recommended = `~$17.90/mo` behind an existing NAT Gateway, or
     on the app's own EC2 with its own disk). It has Wave 1's two placements and no others. It is the
     automatic choice where one of them is possible.
   - **`mongodb-atlas-aws` (`M10+`)**: a 3-node Multi-AZ replica set (`$56.94/mo` base in `us-east-1`),
     private over **AWS VPC Peering (`$0` Atlas fee, default)** or **AWS PrivateLink** (`+$14.60/mo` AWS
     2-AZ Interface Endpoints via `--set database.privateLink=true`). It needs an account at a second
     company, so it is **never picked automatically, on `balanced` and `production-ha` too**: only an
     explicit `--set database.service=mongodb-atlas-aws` uses it.
   - Where neither EC2 placement is possible and the user chose nothing, `design` stops and shows both
     with their prices and what each needs.
   - `M0` and `Flex` are refused (public-only; no backups, or snapshots deleted with the cluster). Amazon
     DocumentDB isn't offered: it is a partial emulation that needs code changes (`research.md` R4).
2. **Atlas HCL & out-of-band credentials (Constitution III & IV):**
   - HCL pins `mongodb/mongodbatlas ~> 2.0` alongside `hashicorp/aws ~> 6.0` (only when
     `database.service === "mongodb-atlas-aws"` — existing non-Atlas AWS plans never download the
     Atlas provider!).
   - Terraform creates `mongodbatlas_project`, `mongodbatlas_advanced_cluster` (`M10+`, AWS region
     mapped from `target.region`, `backup_enabled = true`, `pit_enabled = true`), and either
     `mongodbatlas_network_peering` + `aws_vpc_peering_connection_accepter` + private route table
     entries (VPC Peering) or `mongodbatlas_privatelink_endpoint` + `aws_vpc_endpoint` +
     `mongodbatlas_privatelink_endpoint_service` (PrivateLink).
   - **Never renders `mongodbatlas_database_user`** (which stores `password` plaintext in `.tfstate`,
     and `password_wo` requires Terraform `1.11+` violating Constitution III's `>= 1.6` dual-engine
     floor). Instead, `packages/providers/aws/src/atlas.ts` (typed `fetch` client authenticating
     via Atlas OAuth 2.0 Service Account env vars `MONGODB_ATLAS_CLIENT_ID` /
     `MONGODB_ATLAS_CLIENT_SECRET`, zero new npm dependencies) creates/updates SCRAM-SHA-256
     database users out-of-band and writes `MONGODB_URI` (`mongodb+srv://...`) to the AWS secret
     store. Optional passwordless `MONGODB-AWS` IAM role auth is supported when opted in.
3. **MongoDB data task (`packages/iac-templates/src/data-task/mongodb.ts`):**
   - Digest-pinned MongoDB `8.0` image (`mongosh` + `mongodump` + `mongorestore`) implementing the
     same four jobs (`check`, `copy`, `dump`, `load`) with redacted count-only output and
     Docker-gated container tests (`mongodb.docker.test.ts`), matching `postgres.ts` and `mysql.ts`.
4. **`rotate`, restore, drill & `destroy`:**
   - **`rotate database`:** `ec2-ebs-mongodb` runs `db.updateUser` over Wave 1's private admin
     channel; `mongodb-atlas-aws` rotates via Atlas Admin API (dual-user zero-downtime swap
     `opscrew_a`/`opscrew_b`, or `PATCH databaseUsers`, or no-op under `MONGODB-AWS` IAM auth),
     then writes updated `MONGODB_URI` to the AWS secret store.
   - **Restore & drill:** `ec2-ebs-mongodb` works as in D1.5, on the database's own machine: a volume from
     the snapshot and a second container of the same image without any network. `mongodb-atlas-aws` (`M10+`) triggers Atlas Cloud Backup
     snapshots (`POST .../backup/snapshots`), lists/deletes manual snapshots, and restores/drills
     by provisioning an isolated throwaway `M10` cluster in the same Atlas project (empty public IP
     access list, reachable only from the drill SG via peering/PrivateLink), running an Atlas
     `automated` or `pointInTime` restore job into that throwaway cluster, running the in-VPC
     MongoDB data task (`check` for drill, `copy` into live cluster for restore so live SRV endpoint
     and Terraform state never change), and deleting the throwaway cluster. The approval of a restore or drill
     names the throwaway `M10` and its cost (`~$0.08` an hour).
   - **`destroy`:** Orders PrivateLink / VPC Peering teardown → `mongodbatlas_advanced_cluster`
     (respecting `termination_protection_enabled` on `production-ha`) → `mongodbatlas_project`;
     warns about backup retention / final S3 snapshot export (`$0.125/GB`) before deletion; checks
     `requireNoCopies` for unfinished throwaway clusters.

---

## Shared Files Requiring Lead Approval

Per `AGENTS.md`, every change to `packages/contracts`, `packages/plan-schema`, or `pnpm-lock.yaml`
is listed explicitly here. The lead approved the table for all four waves on issue #697 (2026-12-27).
Feature 113 changes `plan.schema.json` too: whichever merges second generates it again, never by hand.
All changes are **strictly additive** and preserve backward compatibility for existing plans and
other cloud providers (`azure`, `gcp`).

| Shared file | Wave / Task | Exact additive change | Why needed |
|---|---|---|---|
| `packages/plan-schema/src/aws.ts` | Wave 1 (`T11401`) | Add validation in `AwsTargetSchema.superRefine` for EC2+EBS database config (`placement`, `storageGb >= 20`, no public-ingress DB exception without explicit guardrail exception); export helper constants for EC2+EBS DB service IDs once Wave 1's 6 dimensions land. | Validates EC2+EBS database shape deterministically at schema boundary before HCL rendering. |
| `packages/plan-schema/src/aws.ts` | Wave 2 (`T11405`) | Add validation for `target.components.email` (`ses-smtp` / `ses-api`, custom MAIL FROM subdomain format, refusal of `ses-api` on `lightsail-containers`). | Rejects invalid SES modes or malformed MAIL FROM subdomains before planning. |
| `packages/plan-schema/src/aws.ts` | Wave 3 (`T11409`) | Add validation for Aurora Serverless v2 config (`minAcu >= 0`, `maxAcu >= 0.5`, `minAcu <= maxAcu`, `secondsUntilAutoPause` in `300..86400`, `backupRetentionDays` in `1..35`, `storageType` in `standard \| aurora-iopt1`, `0 ACU` minimum engine version check). | Prevents silent AWS apply failures or `0 ACU` rejections on incompatible versions. |
| `packages/plan-schema/src/aws.ts` | Wave 4 (`T11413`) | Add validation for `ec2-ebs-mongodb` and `mongodb-atlas-aws` (`tier` `M10+` required when `guardrails.privateDatabase = true`, refusing `M0`/`Flex` under private DB guardrail; `privateLink` boolean; optional `iamAuth` boolean). | Enforces private-database guardrail and genuine MongoDB tier rules at schema level. |
| `packages/plan-schema/schemas/plan.schema.json` | Waves 1–4 | Regenerated only if JSON Schema changes from `aws.ts` updates (keep diff minimal and additive). | Keeps published `plan.schema.json` in sync with `AwsTargetSchema`. |
| `packages/contracts/src/managed-provider.ts` | Wave 1 (`T11401`) | Extend `ManagedCloudAppServices.database` with optional `kind` / metadata as needed; add optional `ManagedCloudDatabaseCopy` / `ManagedCloudConnector` notes for EC2+EBS snapshot/volume teardown warnings (all optional methods so Azure and GCP compile unchanged). | Keeps provider-to-core boundary typed without deep imports (Constitution VI). |
| `packages/contracts/src/managed-provider.ts` | Wave 2 (`T11405`) | Add optional `email` block to `ManagedCloudAppServices` (`mode: "smtp" \| "api"`) and optional connector methods `readEmailStatus?` (Sandbox/quota/DKIM/MAIL FROM read-only check) and `emailSmtpKeys?` (out-of-band IAM access key list/create-with-SigV4/delete, mirroring `fileKeys?` from feature `109`). | Enables zero-secret-in-state SES SMTP bootstrap, dual-key `rotate email`, and Sandbox status checks across `packages/agents`. |
| `packages/contracts/src/managed-provider.ts` | Wave 3 (`T11409`) | Extend `ManagedCloudDatabaseFacts` with optional `minAcu` / `maxAcu` / `storageType` and `makeDatabaseCopy` optional `pointInTime` support (backward-compatible optional fields). | Lets `cloud-restore.ts` / `cloud-drill.ts` display Aurora capacity and run two-step cluster restores cleanly. |
| `packages/contracts/src/managed-provider.ts` | Wave 4 (`T11413`) | Widen `ManagedCloudAppServices.database.engine` and `ManagedCloudDeployedDatabase.engine` from `"postgres" \| "mysql"` to `"postgres" \| "mysql" \| "mongodb"` (and add Atlas Service Account credential spec patterns to `ManagedCloudCredentialSpec` / redactor). | Enables shared `provision`, `rotate`, `snapshot`, `restore`, `drill`, and `data-task` pipelines to handle MongoDB on AWS cleanly. |
| `pnpm-lock.yaml` | **None** | **No change expected.** Zero new npm runtime dependencies: SigV4 SMTP password derivation uses Node built-in `node:crypto`, and Atlas Admin API + AWS SSM/EC2/DLM/SESv2/RDS Cluster calls use injected `FetchLike`. | Satisfies Constitution X (lean dependencies). |

---

## Constitution Check

| Principle | Compliance |
|---|---|
| **I. Safety Gate on Every Mutation** | Every provision, `rotate`, snapshot, restore, drill, and `destroy` requires a plan, SecOps policy checks, and SHA-256 hash-bound approval (plus typed app-name confirmation for restores and `--delete-data` / `destroy`). No standing approvals are added. |
| **II. The User Owns Everything** | Plain vendored HCL in `opscrew/infra/`, zero proprietary OpsCrew server runtime, honest all-in pricing comparisons (including VPC endpoints and public IPv4) so users see real AWS bills up front. |
| **III. Dual IaC Engine** | Common Terraform `>= 1.6` / OpenTofu `>= 1.6` HCL subset; avoids Terraform `1.11+` `password_wo` by managing Atlas DB users out-of-band; `validate` tested under both engines. |
| **IV. Secrets Never Leak** | Zero passwords in EC2 `user_data`, zero `aws_iam_access_key` in HCL/state, zero `mongodbatlas_database_user.password` in HCL/state, out-of-band derivation straight to secret store, all values registered with redactor, fail-closed SecOps plan policies. |
| **V. Deterministic First** | Sizing, all-in endpoint pricing, `0 ACU` compatibility validation, HCL rendering, and SecOps policy checks are 100% deterministic TypeScript with zod validation. |
| **VI. Contracts-First Package Boundaries** | Only root exports of `@opscrew/contracts` and `@opscrew/plan-schema` are used; all shared changes are additive and listed above; all side effects (`fetch`, clock, subprocesses, randomness) are injected. |
| **VII. Test-First and Verifiable** | Every task starts with failing tests using stateful fakes; MongoDB data-task scripts get Docker-gated container tests; live AWS/Atlas tests are explicitly deferred to post-release `T11417`. |
| **VIII. Official MCP / Typed Adapters** | All AWS (EC2, EBS, DLM, SSM, IAM, SESv2, RDS Cluster) and Atlas Admin API mutations go through OpsCrew's typed connectors or `IacEngine`. |
| **IX. Plain Language and Honest UX** | Explicit endpoint-inclusive cost tables, SES Sandbox banners, Aurora `0 ACU` silent-blocker warnings, and clear refusal hints for unsupported computes or Amazon Keyspaces. |
| **X. Simplicity and Lean Dependencies** | Zero new npm dependencies; `mongodb/mongodbatlas` Terraform provider is emitted only when `mongodb-atlas-aws` is explicitly chosen. |

### Complexity Tracking

No constitution exceptions or amendments are required. The single architectural decision point is
Wave 4's inclusion of the `mongodb/mongodbatlas` Terraform provider + Atlas OAuth Service Account
(justified in `research.md` §R4.3 because Amazon DocumentDB violates zero-code-rewrite and costs the
same as Atlas `M10` for single-AZ partial emulation). The lead settled it on 2026-12-27: Atlas is
offered, always as the user's explicit choice, and DocumentDB is not.

---

## Not Tested Before the Release (Deferred to `T11417`)

Live tests against real AWS and MongoDB Atlas accounts cost money and require live credentials, so
they are marked **later** and do not hold up `0.2.18`:
- Real EC2+EBS container boot, the volume found by its ID on real NVMe instances, SSM Run Command over
  NAT, a restore and a drill beside the running database, and confirming `t4g` Unlimited CPU credit
  surplus SKU text.
- Real SES domain identity Easy DKIM + Custom MAIL FROM verification against Route 53 and
  Cloudflare, live `GetAccount` Sandbox check, Mailbox Simulator send, and dual-key `rotate email`.
- Real Aurora Serverless v2 `0 ACU` auto-pause & ~15 s / >30 s resume, two-step cluster snapshot
  restore & drill timing/billing increment, and `ModifyDBCluster` rotation.
- Real MongoDB Atlas `M10` AWS VPC Peering & PrivateLink setup, live Atlas Cloud Backup per-GB
  rate confirmation, out-of-band SCRAM user rotation, throwaway `M10` drill, and clean teardown.
- `floci` local emulator coverage for `aws_dlm_lifecycle_policy`, `aws_sesv2_*`, and
  `aws_rds_cluster` (checked during unit/smoke runs; live AWS remains the authoritative check).
