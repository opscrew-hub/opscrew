# Research: 114 More Services for Apps on AWS

**Date read:** `2026-12-27` | **Feature:** `114` (More services for apps on AWS; roadmap lines 129–138)  
**Reference region for prices:** US East (N. Virginia), `us-east-1` (On-Demand Linux, `730 hours/month` unless stated otherwise).  
**Codebase baseline:** Checked against `main` on that date (`packages/providers/aws`, `packages/agents/src/{aws,clouds,rotate,snapshot,provision}`, `packages/plan-schema/src/aws.ts`, `specs/034-aws`, `specs/104-cloud-data`, `specs/109-cloud-file-storage`, ADRs `0034`, `0037`, `0040`).  
**Honesty rule:** Every external fact below cites an official AWS, HashiCorp (`hashicorp/aws`), or MongoDB (`mongodb.com` / `mongodb/mongodbatlas`) page or official AWS Price List JSON read on **`2026-12-27`**. Anything not directly confirmed from an official primary source on that date is explicitly marked **`Unconfirmed / Needs verification`**. Conclusions drawn by combining cited facts with OpsCrew's code are marked **(inference)**.

---

**Where the plan differs:** `plan.md` holds the decisions. It doesn't follow this research on a database
machine in a public subnet, on a throwaway instance for restores and drills, on `mail.<domain>`, on
`state rm` for a shared SES identity, and on DocumentDB (lead review, 2026-12-27).

---

## R0. OpsCrew's AWS Baseline Today (and What `#564` Removed)

Before `#564` (commit `86f7c97e3`, `2026-12-25`), `packages/providers/aws/src/design.ts` proposed and priced `aurora-postgres-serverless-v2`, `ec2-ebs-postgres`, `ec2-ebs-clickhouse`, `ec2-ebs-neo4j`, `amazon-keyspaces`, and listed `documentdb` as an alternative to `mongodb-atlas-aws` — while `packages/providers/aws/src/hcl/index.ts` and `packages/agents/src/aws/` never provisioned or connected them. `#564` removed those unimplemented entries so AWS only designs what it creates, connects, rotates, backs up, drills, and destroys.

What OpsCrew's AWS target supports today:

| Layer | Current implementation | Code location |
|---|---|---|
| **Provider pin** | `hashicorp/aws ~> 6.0` | `packages/providers/aws/src/hcl/index.ts` |
| **Compute kinds** | `ec2-compose`, `lightsail-containers`, `ecs-fargate`, `ecs-ec2`, `lambda-web`, `lambda-event` (App Runner excluded: closed to new customers `2026-04-30`) | `packages/plan-schema/src/aws.ts:23-31` |
| **Managed databases** | `rds-postgres`, `rds-mysql` (`db.t4g.micro` / `db.t4g.small`, `gp3` 20+ GiB, private subnet group, `aws_security_group.db` allowing `aws_security_group.app` + `aws_security_group.data_task`) | `packages/providers/aws/src/app-services.ts`, `hcl/index.ts:2007-2126` |
| **External DB placeholders** | `existing-database`, `mongodb-atlas-aws` (`externalManaged: true`, `$0`, not provisioned or connected) | `packages/providers/aws/src/app-services.ts:29`, `design.ts:325-332` |
| **Cache** | `elasticache-valkey-node` (`cache.t4g.micro`, TLS enabled, private SG) | `packages/providers/aws/src/app-services.ts:15` |
| **Secrets** | SSM Parameter Store Standard (`$0`) for `lean`/`balanced`; one bundled Secrets Manager JSON secret (`$0.40/mo`) for `production-ha`. Real secret values are **never** written into `.tfstate` (Constitution IV / ADR 0040 D10) | `packages/providers/aws/src/design.ts:535-555`, `packages/agents/src/provision/managed-values.ts` |
| **Database password bootstrap & `rotate`** | RDS creates with `manage_master_user_password = true` (ignored on later plans); right after apply OpsCrew sets its own password for user `opscrew` via API and writes `DATABASE_URL` to the secret store. `opscrew rotate database` sets a new password via `connector.setDatabasePassword` after hash approval and rewrites the secret store (`rotate/cloud-database.ts`) | `packages/providers/aws/src/hcl/index.ts:2112-2124`, `packages/agents/src/rotate/cloud-database.ts` |
| **Restore & Drill (Feature `104`)** | `opscrew restore <id>` restores an RDS snapshot into a throwaway RDS instance (`PubliclyAccessible=false`, isolated SG), runs an in-VPC ECS **data task** (`aws_security_group.data_task`) to copy data into the existing app DB (keeping the app's endpoint and Terraform state unchanged), and deletes the throwaway instance. `opscrew restore --drill` restores to a throwaway instance, verifies tables via the data task, and deletes it | `packages/agents/src/snapshot/cloud-restore.ts`, `cloud-drill.ts` |
| **Reachability rule** | `requireAwsAppServices` refuses managed private VPC services on `lambda-web` and `lightsail-containers` (neither runs inside the app's private VPC SG) | `packages/providers/aws/src/app-services.ts:86-96` |
| **EC2 host model (`ec2-compose`)** | Ubuntu 24.04 (`arm64` Graviton by default), `cloud-init.yaml`, Docker Compose + Caddy, deployed over SSH from `sshAllowedCidrs` with pinned host key and GitHub Actions deploy secrets (`agents/src/aws/server.ts`) | `packages/providers/aws/src/hcl/index.ts:1619-1710` |
| **Mail detection** | `@opscrew/detect` already detects `email` service (`nodemailer`, `resend`, `@sendgrid/mail`, `postmark`) | `packages/detect/src/services.ts:65-68` |

**Core architectural constraint for Feature `114`:** Roadmap line 131 requires that each of the four services returns **only** with all six lifecycle paths wired and priced: **connection**, **`rotate`**, **restore**, **drill (ADR 0034)**, **`destroy`**, and **price**. Also, **Constitution IV** forbids putting any plaintext password, IAM secret key, SMTP password, or Atlas database password in Terraform state (`.tfstate`).

---

## R1. Service 1 — Database in a Container on EC2 with Its Own Disk (EBS)

This is the budget alternative to RDS (`db.t4g.micro` = `$14.00/mo` Single-AZ) that `034` promised (ADR 0040 D8: *"EC2 + EBS container remains an explicit cheaper choice; Fargate is never used for databases"*). It also enables engines RDS does not offer (MongoDB, ClickHouse, Neo4j, MariaDB/Redis alongside PostgreSQL/MySQL).

### R1.1 Supported Engines & Host Layout

- **Recommended initial engines:** `postgres` (PostgreSQL 16/17 with ADR 0037 two-login model `app_owner` / `app_runtime`), `mysql` (MySQL 8.4), `mariadb` (MariaDB 11), `mongodb` (MongoDB 8.0 Community — see R4 for why this matters as a budget MongoDB option), and optionally `valkey` (if a user wants an ultra-lean cache alongside or instead of ElastiCache `$9.34/mo`). All ship official `linux/arm64` Docker images for Graviton (`t4g.*`) instances.
- **Separate EBS data volume:** Mount a dedicated `aws_ebs_volume` (`type = "gp3"`, `encrypted = true`, e.g., `20 GiB` default, attached via `aws_volume_attachment` at `/dev/xvdf`, formatted ext4/xfs and mounted at `/var/lib/opscrew-db`) separate from the EC2 root volume (`8–15 GiB` Ubuntu 24.04). Separating the data disk allows OS/AMI replacement (`aws_instance` replacement) without losing database files and allows clean volume-level EBS snapshots of only database data [A1][T1][T2].
- **Placement:** Single private subnet (`local.private_subnet_ids[0]`, `associate_public_ip_address = false`) in the **same Availability Zone** as the app compute (or primary AZ for `ec2-compose`) to eliminate `$3.65/mo` public IPv4 charges and `$0.02/GB` cross-AZ data transfer charges [A2][A3].

### R1.2 How the App Connects

- **Network & Security Groups:**
  - Dedicated security group `aws_security_group.db` inside `local.vpc_id` with **zero public ingress** and **zero public IP**.
  - Ingress allows **only** the engine's TCP port (`5432` Postgres, `3306` MySQL/MariaDB, `27017` MongoDB) from `aws_security_group.app.id` (and `aws_security_group.data_task.id` when ECS data tasks run restores/drills).
  - Private DNS / stable address: use the EC2 instance's static private IP or a **Route 53 Private Hosted Zone** record (e.g. `db.internal`, `$0.50/mo` — **avoid** adding `$0.50/mo` if not needed; exporting `aws_instance.db.private_ip` or a dedicated `aws_network_interface` keeps a stable private IP at `$0/mo`) (inference).
- **Compute compatibility:**
  - Works with **`ec2-compose`**, **`ecs-fargate`**, and **`ecs-ec2`** (all run in the app's VPC with `aws_security_group.app`).
  - **Refused** on **`lightsail-containers`** and **`lambda-web`** (same rule as RDS in `requireAwsAppServices`: neither runs in the app's private VPC SG).
- **TLS:**
  - Database container starts with TLS enabled using a generated self-signed CA/cert stored on the EBS volume (matching OpsCrew's existing server database TLS setup) or optional `requireTls` matching `packages/agents/src/design/database-tls.ts`. Because traffic never leaves the private VPC and SG restricts ingress to the app SG, `sslmode=require` (encryption in transit without requiring a public CA) works out-of-the-box with standard `DATABASE_URL` drivers (inference).
- **Env vars & secret store:**
  - Identical to RDS (`awsAppServiceOutputs` in `packages/providers/aws/src/app-services.ts`): HCL outputs `database_host` (private IP), `database_port`, `database_name`, `database_user`, `database_instance` (EC2 instance ID + EBS volume ID).
  - Real password is **never** passed via EC2 `user_data` or Terraform state (EC2 `user_data` is stored in plaintext in `.tfstate` and readable via IMDS!). Instead, initial bootstrap writes a random temporary password locally inside the instance (or reads from SSM Parameter Store / Secrets Manager on first boot via the DB instance's read-once IAM role), then OpsCrew's post-apply step sets the final password and writes `DATABASE_URL` to the app's secret store (SSM or Secrets Manager, or GitHub Secrets for `ec2-compose`).
- **CRITICAL: Reaching the Private DB EC2 Host Without Public SSH (SSM vs. SSH vs. Cost Trap):**
  - OpsCrew needs an admin channel to the DB EC2 instance for password bootstrap/rotation, logical dumps (`pg_dump`/`mysqldump`/`mongodump`), and health checks.
  - **Option A — AWS Systems Manager (SSM) Session Manager / Run Command (no SSH port, no SSH key):**
    - Requires SSM Agent (pre-installed on Ubuntu AWS AMIs) + IAM instance profile (`AmazonSSMManagedInstanceCore`) + **outbound HTTPS (443) to AWS SSM endpoints** (`ssm.<region>`, `ssmmessages.<region>`, and `ec2messages.<region>` for older SSM agents < `3.3.40.0`) [A4].
    - **COST TRAP on `lean`/`balanced` presets (no NAT Gateway):** In a private subnet with **no NAT Gateway** (`pins.noNat: true` or `lean`/`balanced`), the instance has no route to the public internet. Reaching SSM requires **Interface VPC Endpoints** (`com.amazonaws.<region>.ssm` and `com.amazonaws.<region>.ssmmessages`, plus `ec2messages` if agent < `3.3.40.0`, and optionally `s3` via free Gateway Endpoint) [A4]. Interface VPC Endpoints cost **`$0.01/hour` per endpoint per AZ (`$7.30/mo` each)** in `us-east-1` plus `$0.01/GB` data processed [A5].
    - Two SSM endpoints (`ssm` + `ssmmessages`) add **`$14.60/mo`** (three add **`$21.90/mo`**), which **completely wipes out the cost savings** of EC2+EBS (`$7.73/mo`) vs RDS `db.t4g.micro` (`$14.00/mo`)!
    - On **`production-ha`** (where a NAT Gateway already exists, `$36.50/mo`), SSM works over the existing NAT Gateway at **$0 extra endpoint cost** [A4].
  - **Option B — Private-subnet DB + SSH jump via `ec2-compose` host OR temporary/VPC-internal execution:**
    - When compute is `ec2-compose` (already has SSH + deploy key on the app host), the app host can reach the DB container's port in the VPC (or SSH over the private VPC using a scoped deploy key) at **$0 extra AWS cost**.
    - Even simpler for `lean` + `ec2-compose`: OpsCrew's existing server target already runs the database container **co-located on the `ec2-compose` host** (with a dedicated second EBS volume attached to the same instance if desired) at **`+$1.60/mo` (20 GiB gp3 only, `$0` extra EC2 instance!)** — though roadmap `114` specifically asks for *"a database in a container on EC2 with its own disk"*, which also serves `ecs-fargate` / `ecs-ec2` apps where there is no `ec2-compose` host!
    - For `ecs-fargate` + no NAT (`balanced` preset): running the DB EC2 instance in a **public subnet with a strict security group** (inbound ONLY from `aws_security_group.app` on DB port — **zero** `0.0.0.0/0` inbound rules!) allows outbound HTTPS to SSM (`ssm` / `ssmmessages`) and container image pulls with `$0` NAT Gateway and `$0` VPC endpoints — at the cost of `$3.65/mo` for 1 public IPv4 (or **$0** if using **IPv6-only egress via a free Egress-Only Internet Gateway** — note: SSM dual-stack/IPv6 endpoint support in `us-east-1` and Docker Hub/GHCR IPv6 pull reliability are **`Unconfirmed / Needs verification`**).
    - **Recommendation for `plan.md`:** On `production-ha` (with NAT), place DB EC2 in a private subnet and use **SSM Run Command** (`$0` extra). On `lean`/`balanced` without NAT, compare: (i) **`ec2-compose` co-located separate EBS volume** (`$1.60/mo` disk only, zero extra EC2, zero SSM endpoint cost, zero public IPv4), vs (ii) **dedicated DB EC2 instance** using **SSM over IPv6 Egress-Only IGW** (verify SSM IPv6 endpoint first) or **public subnet + zero-public-ingress SG + `$3.65/mo` IPv4** (`$11.38/mo` total, still cheaper than RDS `$14.00/mo`, and strictly cheaper for MongoDB/ClickHouse/Neo4j). Never create `$14.60–$21.90/mo` of SSM Interface Endpoints just to save `$6/mo` over RDS.

### R1.3 `rotate`

- **Mechanism:** Because OpsCrew owns the container on EC2, rotation follows **ADR 0037 D6** (PostgreSQL) and OpsCrew's existing server database rotation (`ALTER ROLE … PASSWORD` via psql `\getenv`, `ALTER USER` for MySQL/MariaDB, `db.updateUser` for MongoDB) executed over SSM Run Command (or via the ECS data task connecting as admin, or SSH from `ec2-compose`) — **zero container restart**, **zero password in CLI arguments or Terraform state** [Repo: `docs/adr/0037-postgres-logins.md`].
- **Sequence:** Plan-hash approval → generate new password → update role password inside DB container → write updated `DATABASE_URL` to SSM/Secrets Manager (or GitHub Secrets on `ec2-compose`) → user triggers deploy (or ECS force-new-deployment).
- **App-side Postgres logins (ADR 0037):** Unlike RDS (where `opscrew` is `rds_superuser`), on EC2+EBS PostgreSQL OpsCrew has full control over the container and can enforce ADR 0037's `app_owner` + `app_runtime` separation from day one.

### R1.4 Restore

Two complementary backup layers exist; OpsCrew should understand the trade-off:
1. **EBS Snapshots via Amazon Data Lifecycle Manager (`aws_dlm_lifecycle_policy`):**
   - DLM automates daily EBS snapshots of the dedicated data volume (tagged e.g. `OpsCrewDbVolume=true`) at **no additional charge** beyond EBS snapshot storage (`$0.05/GB-month` incremental) [A6][A7].
   - **Crash-consistency caveat:** Taking an EBS snapshot of a live database volume while writes are in flight is only *crash-consistent* (relies on WAL/journal recovery on boot) unless the filesystem is frozen (`fsfreeze`) or the DB is quiesced. For PostgreSQL/MySQL/MongoDB on a single EBS volume (data + WAL on the same volume), crash-consistent snapshots recover cleanly via WAL replay, whereas splitting data and WAL across two volumes breaks consistency [A8]. Keeping data + WAL on the **single** dedicated EBS volume is therefore mandatory.
   - **Manual snapshot (`opscrew snapshot`):** `EC2 CreateSnapshot` on the data volume (or logical dump to S3).
   - **Restore from EBS snapshot:** Create a new EBS volume from snapshot (`CreateVolume` from `SnapshotId`) → stop DB container → detach old volume → attach restored volume → start DB container (or create a throwaway DB instance for logical copy). Note: **replaces volume in place while keeping the same EC2 instance & private IP**, or if Terraform manages `aws_ebs_volume`, changing `snapshot_id` forces replacement — so in-place logical restore (from S3 dump or from a throwaway volume attached to the data task/instance) avoids Terraform state drift (inference, matching feature `104`).
2. **Logical dumps (`pg_dump` / `mysqldump` / `mongodump`) to S3 (encrypted):**
   - Scheduled on-host timer (cron/systemd) or SSM/EventBridge runs `pg_dump` → uploads to a private S3 bucket via the **free S3 VPC Gateway Endpoint** (`$0` data transfer, `$0.023/GB-mo` storage).
   - **Restore:** Runs `pg_restore`/`mysql`/`mongorestore` into the running DB container (or a fresh database) with **zero Terraform state changes** and **zero endpoint changes** (exact match to OpsCrew's existing server & `104` restore flows).
- **RPO / RTO:** Daily schedule = up to 24h RPO (no continuous PITR unless WAL archiving to S3 via `pgBackRest`/WAL-G is added later). RTO = ~5–15 minutes for small databases (EBS snapshot restore hydrates blocks lazily from S3 unless Fast Snapshot Restore is paid for at `$0.75/DSU-hr` = `$547.50/mo` — **never** enable FSR) [A7].

### R1.5 Drill (ADR 0034)

- **Throwaway isolated restore:**
  - **From EBS snapshot:** Create a temporary EBS volume from the snapshot (`CreateVolume`, same AZ, encrypted) → launch a throwaway `t4g.micro` EC2 instance (or attach temporarily to an isolated drill instance) in a **private subnet with a zero-ingress, zero-egress security group** (matching ADR 0034 D2: no outbound internet, no public IP, cannot send mail or hit webhooks) → start the DB container read-only / isolated → verify tables/row counts (via the same read check as `104` `cloud-drill.ts`) → terminate the throwaway EC2 instance and delete the temporary EBS volume (`DeleteVolume`).
  - **From S3 logical dump (cheaper & faster for `ecs-fargate`):** Launch an isolated throwaway container (or `t4g.micro` / ECS data task with internal-only SG and ephemeral scratch storage) → pull dump via S3 Gateway Endpoint → load into ephemeral DB engine container → verify schema/tables → destroy container/task.
- **Cost of a drill (`us-east-1`):**
  - EC2 On-Demand Linux bills **per second with a 60-second minimum** [A9].
  - A 15-minute drill on a throwaway `t4g.micro` (`$0.0084/hr`) + 20 GiB `gp3` volume (`$0.08/GB-mo` prorated) costs **`~$0.002–$0.003` (< 1 cent)** per drill!

### R1.6 `destroy`

- Clean teardown requires explicit ordering & safety checks:
  1. **Data preservation option:** Set `delete_on_termination = false` on the separate `aws_ebs_volume` (or take a mandatory final EBS snapshot via `EC2 CreateSnapshot` before `tofu destroy`, matching RDS's `skip_final_snapshot = false`). If the user wants to keep data, leave the final EBS snapshot in the account (billed at `$0.05/GB-mo` of stored blocks) and report its Snapshot ID.
  2. **Clean resource removal:** Detach `aws_volume_attachment` (stopping the instance first avoids stuck `in-use` detachment), destroy `aws_instance.db`, `aws_ebs_volume.db`, `aws_dlm_lifecycle_policy.db`, DLM IAM role, `aws_security_group.db`, and DB secret entries.
  3. **Orphan prevention:** DLM-created EBS snapshots are **not** tracked in Terraform state and are **not** deleted by `tofu destroy` — OpsCrew's `destroy` flow must explicitly warn the user (or delete tagged DLM snapshots when `--delete-data` is approved) so old snapshots don't silently accrue `$0.05/GB-mo` forever [A6][A7].

### R1.7 Price (`us-east-1`, read `2026-12-27`)

Sources: EC2 On-Demand Linux rates in `packages/providers/aws/src/pricing.ts:226-248` (from `https://aws.amazon.com/ec2/pricing/on-demand/`), EBS `gp3` & Snapshot rates from `https://aws.amazon.com/ebs/pricing/`, DLM from `https://docs.aws.amazon.com/ebs/latest/userguide/snapshot-lifecycle.html`, VPC/IPv4/PrivateLink from `https://aws.amazon.com/vpc/pricing/` and `https://aws.amazon.com/privatelink/pricing/`.

| Component | Unit rate (`us-east-1`) | Small DB (`t4g.micro`, 20 GiB) | Medium DB (`t4g.small`, 50 GiB) | Comparison: RDS `db.t4g.micro` (20 GiB) |
|---|---|---|---|---|
| **Compute (730 h/mo)** | `t4g.micro`: `$0.0084/hr`; `t4g.small`: `$0.0168/hr` | `$6.13/mo` (2 vCPU, 1 GiB) | `$12.26/mo` (2 vCPU, 2 GiB) | `$11.68/mo` (`db.t4g.micro`) |
| **Root EBS (`gp3`, 8 GiB)** | `$0.08/GB-mo` (3,000 IOPS & 125 MiB/s included) | `$0.64/mo` | `$0.64/mo` | Included |
| **Data EBS (`gp3`)** | `$0.08/GB-mo` | `$1.60/mo` (20 GiB) | `$4.00/mo` (50 GiB) | `$2.30/mo` (`$0.115/GB-mo` × 20 GiB) |
| **DLM Snapshot schedule** | `$0` (DLM has no extra charge) | `$0.00` | `$0.00` | Included (7-day automated) |
| **EBS Snapshot storage** | `$0.05/GB-mo` (incremental, compressed) | `~$0.25–$1.00/mo` (for 5–20 GiB changed) | `~$1.00–$2.50/mo` | `$0` up to 100% of DB size |
| **Public IPv4 (if public subnet)** | `$0.005/hr` (`$3.65/mo`) | `$0.00` (private) / `$3.65` (public) | `$0.00` (private) / `$3.65` (public) | `$0.00` (private subnet) |
| **SSM VPC Endpoints (if private & no NAT)** | `$0.01/hr` per endpoint/AZ (`$7.30/mo` each) | **`+$14.60/mo`** (2 endpoints) — **AVOID** | **`+$14.60/mo`** — **AVOID** | `$0.00` (uses RDS API) |
| **Total Monthly Floor (private + existing NAT or SSH-via-app)** | | **`~$8.62–$9.37/mo`** | **`~$17.53–$19.40/mo`** | **`$14.00/mo`** |
| **Total Monthly Floor (public subnet + strict SG, no NAT)** | | **`~$12.27–$13.02/mo`** | **`~$21.55–$23.05/mo`** | **`$14.00/mo`** |

> **Pricing takeaway:** For PostgreSQL/MySQL on `lean`/`balanced`, a dedicated EC2+EBS instance only beats RDS `db.t4g.micro` (`$14/mo`) by **`~$5/mo`** (private) or **`~$1.50/mo`** (with public IPv4) — and **loses** to RDS if it requires SSM Interface Endpoints (`+$14.60/mo`). Where EC2+EBS wins decisively is: (1) **MongoDB** (saves `$45+/mo` vs DocumentDB/Atlas M10), (2) larger disks (`$0.08` vs `$0.115/GB-mo` on RDS), and (3) co-locating a separate data EBS volume on an `ec2-compose` host (`+$1.60/mo` total!).
> *Note on `t4g` CPU credits:* T4g instances default to **Unlimited** mode; sustained CPU above baseline (10% on `t4g.micro`, 20% on `t4g.small`) bills `$0.04/vCPU-hr` for surplus credits (`Unconfirmed / Needs verification` exact 2026 T4g Linux surplus credit rate on current EC2 pricing page — verify before writing pricing warnings).

---

## R2. Service 2 — Amazon Aurora Serverless v2 (PostgreSQL and MySQL)

Aurora Serverless v2 provides elastic ACU scaling (`1 ACU ≈ 2 GiB RAM` + proportional CPU/networking) for PostgreSQL and MySQL workloads whose traffic comes and goes, including **auto-pause to `0 ACU`** (added by AWS in late 2024).

### R2.1 Auto-Pause to `0 ACU` — Exact Rules, Engine Versions & Limitations

Verified directly from `https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html` (read `2026-12-27`):

- **Supported minimum engine versions for `MinCapacity = 0`:**
  - **Aurora PostgreSQL:** **`16.3+`**, **`15.7+`**, **`14.12+`**, or **`13.15+`** (and newer majors such as `17.x` — verify exact `17.x` patch in `describe-db-engine-versions` during build).
  - **Aurora MySQL:** **`3.08.0+`** (MySQL 8.0-compatible).
  - Older engine versions only scale down to **`0.5 ACU`** and reject `MinCapacity = 0`.
- **Idle timeout (`SecondsUntilAutoPause`):** Configurable from **`300` seconds (5 minutes, default)** up to **`86,400` seconds (24 hours)**. Specified in `serverlessv2_scaling_configuration { min_capacity = 0.0, max_capacity = ..., seconds_until_auto_pause = 300 }` in `hashicorp/aws` (`aws_rds_cluster`) [A10][T3].
- **Resume latency:**
  - Typically **~15 seconds** from a normal pause; AWS recommends setting client `connectTimeout` / `sslResponseTimeout` to **> 15 seconds** and implementing **connection retry logic** (e.g., 3 retries) because bursts of connections arriving while resuming can fail [A10].
  - **Deep sleep (> 24 hours paused):** Resume time can be **30 seconds or longer** (roughly equivalent to an instance reboot) [A10].
- **Exact conditions that silently prevent auto-pause** (AWS emits **no error** when enabled alongside these — the cluster simply never pauses and keeps billing at `0.5 ACU` = `$43.80/mo`!) [A10]:
  1. Any open user-initiated connection (including idle app connection pools or frequent health checks that hit the DB!).
  2. **RDS Proxy** attached to the cluster (maintains persistent connections).
  3. **Logical replication** (PostgreSQL) or **binlog replication** (MySQL) enabled on the writer.
  4. **Aurora Global Database** (primary or secondary cluster).
  5. **Zero-ETL integration** to Redshift.
  6. **Babelfish** T-SQL port activity (Aurora PostgreSQL).
- **Scheduled DB jobs caveat:** Aurora **does not** wake a paused instance for `pg_cron` or MySQL Event Scheduler jobs; jobs scheduled during pause are **skipped** (not queued) [A10].
- **Snapshots do not wake it:** Taking or deleting a cluster snapshot **does not** resume a paused instance; creating a clone or changing a parameter group **does** resume it [A10].

### R2.2 How the App Connects

- **Endpoints:** Aurora exposes a **cluster writer endpoint** (`aws_rds_cluster.app.endpoint`, always routes to the current writer across failovers) and a **cluster reader endpoint** (`aws_rds_cluster.app.reader_endpoint`). OpsCrew should always wire the **cluster writer endpoint** (`database_host = aws_rds_cluster.app.endpoint`) into `DATABASE_URL` — never an individual instance endpoint — so failover or replacing a writer instance requires zero app config changes (inference).
- **Network & Security Groups:**
  - Private subnet group (`aws_db_subnet_group.app` on `local.private_subnet_ids`, `publicly_accessible = false` on `aws_rds_cluster_instance`), `aws_security_group.db` permitting only port `5432` (Postgres) or `3306` (MySQL) from `aws_security_group.app.id` and `aws_security_group.data_task.id` — **identical** to OpsCrew's existing RDS networking.
  - **Compute compatibility:** Works with **`ec2-compose`**, **`ecs-fargate`**, and **`ecs-ec2`**. **Refused** on **`lightsail-containers`** and **`lambda-web`** (private VPC DB; note Aurora Data API exists over HTTPS for Lambda, but requires rewriting app DB drivers away from `DATABASE_URL`, violating ADR 0040 D8's zero-code-rewrite rule).
- **TLS:**
  - Enforced via **`aws_rds_cluster_parameter_group`** (`rds.force_ssl = "1"` for `aurora-postgresql`, `require_secure_transport = "ON"` for `aurora-mysql` — note: Aurora uses **cluster** parameter groups, e.g., `aurora-postgresql16` / `aurora-mysql8.0`, not `aws_db_parameter_group`!) [T3].
- **Credentials & ADR 0037:**
  - `aws_rds_cluster` supports `manage_master_user_password = true` (AWS creates an initial password in Secrets Manager, never in `.tfstate`) [T3].
  - Just like OpsCrew's existing RDS (`hcl/index.ts:2112-2124`), OpsCrew can either (a) match RDS's current pattern (bootstrap with `manage_master_user_password = true`, then set OpsCrew's password via `ModifyDBCluster` and turn off `manage_master_user_password`, storing `DATABASE_URL` in SSM/Secrets Manager), **or** (b) keep `manage_master_user_password = true` when Secrets Manager rotation is desired (`$0.40/mo` for the AWS-managed secret — note this only rotates the master user, not an ADR 0037 `app_runtime` role).
  - For ADR 0037 (`app_owner` + `app_runtime` non-superuser Postgres logins): Aurora's master user is `rds_superuser`, so OpsCrew's data task can optionally create `app_owner`/`app_runtime` roles over SQL in a future wave, while keeping compatibility with `104`'s single `opscrew` login today.

### R2.3 `rotate`

- **Mechanism:** Matches OpsCrew's existing RDS `rotateCloudDatabase` (`packages/agents/src/rotate/cloud-database.ts`) almost 1:1, with **one critical API difference**:
  - RDS calls `ModifyDBInstance` (`MasterUserPassword`, `ApplyImmediately=true`).
  - Aurora calls **`ModifyDBCluster`** (`DBClusterIdentifier`, `MasterUserPassword`, `ApplyImmediately=true`, `ManageMasterUserPassword=false`) [A11].
- **Zero-downtime caveat:** Changing the master password takes effect immediately for new connections while existing pooled connections remain open until recycled — identical to RDS, so OpsCrew's existing approval warning (*"The app keeps its open connections, but can't open a new one until its next deploy, so deploy right after"*) applies verbatim.
- **Note if `0 ACU` auto-pause is active:** Calling `ModifyDBCluster` to change cluster properties resumes a paused writer instance automatically [A10].

### R2.4 Restore

Verified directly from `https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-restore-snapshot.html` (read `2026-12-27`):

- **Backups & PITR:** Continuous incremental backups to S3 automatically enabled (`backup_retention_period` `1–35` days; **cannot be set to `0`** on Aurora — Aurora always maintains at least `1` day of automated backups, unlike RDS which allows `0`!). Manual snapshots via `CreateDBClusterSnapshot` (`DeleteDBClusterSnapshot` to remove; never expire automatically).
- **Restore mechanics — TWO-STEP CLUSTER + INSTANCE RESTORE (CRITICAL DIFFERENCE FROM RDS!):**
  - Restoring a cluster snapshot (`RestoreDBClusterFromSnapshot`) or PITR (`RestoreDBClusterToPointInTime`) **always creates a brand-new DB cluster** — you cannot restore in place to an existing cluster [A12].
  - **AND `RestoreDBClusterFromSnapshot` / `RestoreDBClusterToPointInTime` creates ONLY the cluster storage volume — ZERO compute instances!** You **must** wait for the restored cluster to become `available`, then call **`CreateDBInstance`** (`DBClusterIdentifier = <restored-cluster>`, `DBInstanceClass = "db.serverless"`, `Engine = "aurora-postgresql" | "aurora-mysql"`, `PubliclyAccessible = false`) before anything can connect to it [A12].
  - **Settings NOT carried over on restore (must be passed explicitly):** VPC security groups (`VpcSecurityGroupIds`), DB subnet group (`DBSubnetGroupName`), cluster parameter group, `ServerlessV2ScalingConfiguration` (`MinCapacity`/`MaxCapacity`), and `DeletionProtection` [A12].
- **How OpsCrew integrates cleanly with Feature `104` (`cloud-restore.ts`):**
  - Rather than renaming clusters and mutating Terraform state (note: `snapshot_identifier` on `aws_rds_cluster` is ForceNew [T3]), OpsCrew reuses `104`'s proven pattern: restore snapshot → create throwaway cluster + throwaway `db.serverless` writer instance in isolated SG → run the in-VPC ECS **data task** (`pg_dump`/`pg_restore` or `mysqldump`/`mysql`) from throwaway cluster into the live app cluster → delete throwaway instance → delete throwaway cluster (`SkipFinalSnapshot=true`). The app's writer endpoint and Terraform state never change!
  - **RPO / RTO:** Automated continuous PITR RPO is up to **~5 minutes** (continuous log stream to Aurora storage); RTO is typically **10–25 minutes** (cluster restore + writer instance boot + logical copy for `104` mode, or ~10–15 min for direct endpoint swap).

### R2.5 Drill (ADR 0034)

- **Workflow (extends `packages/agents/src/snapshot/cloud-drill.ts`):**
  1. `RestoreDBClusterFromSnapshot` into `opscrew-<app>-<env>-drill` with `DBSubnetGroupName = opscrew-<app>-<env>-db`, `VpcSecurityGroupIds = [isolated_drill_sg]` (zero public access, egress blocked, ingress only from `aws_security_group.data_task`), and `ServerlessV2ScalingConfiguration = { MinCapacity: 0.5, MaxCapacity: 2 }`.
  2. Poll `DescribeDBClusters` until `status === "available"`.
  3. `CreateDBInstance` (`DBInstanceClass = "db.serverless"`, `PubliclyAccessible = false`) attached to the drill cluster; poll `DescribeDBInstances` until `available`.
  4. Run the in-VPC data task to verify every table is readable (identical to `104` RDS drill — app is not started; warn about `pg_cron` / MySQL events as `cloud-drill.ts` already does).
  5. **Teardown (order matters!):** Delete the writer instance first (`DeleteDBInstance`), wait for deletion (or delete cluster once instance is deleting/deleted), then `DeleteDBCluster` with `SkipFinalSnapshot = true` and poll until gone.
- **Cost of a drill (`us-east-1`):**
  - At `0.5 ACU` (`$0.06/hr` Standard / `$0.08/hr` I/O-Optimized), a 20-minute drill costs **`~$0.02–$0.03`** in compute + prorated cluster storage (`$0.10/GB-mo`, negligible for 20 minutes).
  - *Billing granularity:* Aurora Serverless v2 bills per second (`Unconfirmed / Needs verification` whether Aurora Serverless v2 enforces a **1-minute** or **10-minute** minimum billing increment per active session — RDS/DocumentDB document a 10-minute minimum on instances, while `aws.amazon.com/rds/aurora/pricing/` did not return the exact Serverless v2 minimum duration text on `2026-12-27`). Even at a 10-minute floor, `0.5 ACU` for 10 min is **`$0.01`**.

### R2.6 `destroy`

- **Deletion protection:** `deletion_protection = true` on `production-ha` (same as RDS); `opscrew destroy` turns it off after typed app-name confirmation before destroying.
- **Final snapshot:** `skip_final_snapshot = false` with `final_snapshot_identifier` (same as RDS `hcl/index.ts:2114-2115`), unless user explicitly opts out via `--delete-data`. Note that final cluster snapshots stay in the account billed at **`$0.021/GB-month`** [A13].
- **Resource ordering:** Terraform automatically destroys `aws_rds_cluster_instance` before `aws_rds_cluster` via attribute reference (`cluster_identifier = aws_rds_cluster.app.id`), followed by `aws_rds_cluster_parameter_group`, `aws_db_subnet_group`, and `aws_security_group.db`.
- **Orphan check:** Any unfinished drill/restore throwaway clusters (`opscrew-<app>-<env>-drill*`) must be checked and refused/cleaned before destroy (`requireNoCopies` in `packages/agents/src/snapshot/cloud-copy.ts`).

### R2.7 Price (`us-east-1`, read `2026-12-27`)

Verified directly from AWS's official pricing JSON (`https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/rds/USD/current/rds-aurora-storage.json`, read `2026-12-27`):

| Dimension | **Aurora Standard** (`us-east-1`) | **Aurora I/O-Optimized** (`storage_type = "aurora-iopt1"`) |
|---|---|---|
| **Serverless v2 Compute** | **`$0.12 / ACU-hour`** (`1 ACU ≈ 2 GiB RAM`) | **`$0.16 / ACU-hour`** |
| **Paused at `0 ACU`** | **`$0.00 / hour`** | **`$0.00 / hour`** |
| **Continuous `0.5 ACU` floor (730 h)** | **`$43.80 / month`** (1 writer) | **`$58.40 / month`** (1 writer) |
| **Continuous `0.5 ACU` Multi-AZ (writer + reader)** | **`$87.60 / month`** (or `$43.80` if reader auto-pauses at tier 2–15) | **`$116.80 / month`** |
| **Cluster Storage (auto-scaling, billed by actual usage)** | **`$0.10 / GB-month`** | **`$0.225 / GB-month`** |
| **Storage I/O Requests** | **`$0.20 / 1 million I/Os`** (`$0.00000020 / IO`) | **`$0.00` (included)** |
| **Backup Storage** | Free up to **100%** of cluster storage; excess **`$0.021 / GB-month`** | Free up to **100%** of cluster storage; excess **`$0.021 / GB-month`** |
| **Estimated Monthly Floor (10 GB data, `0 ACU` auto-pause, active 2 h/day at 0.5 ACU)** | **`~$4.60/mo`** (`$1.00` storage + `$3.60` compute + I/O) | **`~$7.05/mo`** (`$2.25` storage + `$4.80` compute) |
| **Estimated Monthly Floor (10 GB data, always-on `0.5 ACU` prod)** | **`~$44.80/mo` + I/O** | **`~$60.65/mo`** (predictable, no I/O surprise) |

> **Pricing takeaway for `design.ts`:**
> - **Always-on production (`0.5 ACU` floor, `$44.80+/mo`):** ~3.2× more expensive than RDS `db.t4g.micro` (`$14.00/mo`) and ~1.6× more expensive than RDS `db.t4g.small` (`$28.00/mo`), so **never** make Aurora Serverless v2 the default for small steady-state `lean`/`balanced` apps; offer it as an explicit choice (`--set database.service=aurora-postgres-serverless-v2` / `aurora-mysql-serverless-v2`) or for bursty/HA workloads, and default `storage_type` to **Aurora Standard** unless I/O exceeds ~25% of total DB spend (per AWS's own guidance on `aws.amazon.com/rds/aurora/pricing/`).
> - **Staging / preview / intermittent apps (`0 ACU` auto-pause):** Costs **`~$2–$5/mo`** when idle most of the day — **cheaper than RDS `db.t4g.micro` (`$14/mo`)**, provided the app closes idle DB connections and does not attach an RDS Proxy or constant DB health-check loop!

---

## R3. Service 3 — Amazon SES (for the App's Mail)

### R3.1 CRITICAL: SES Sandbox vs. Production Access

Verified directly from `https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html` (read `2026-12-27`):

- **Every new AWS account starts in the Amazon SES sandbox — per AWS Region.**
- **Sandbox restrictions:**
  1. Can send mail **only** to **verified email addresses/domains** (or the Amazon SES mailbox simulator). Any send to an unverified user email fails with `MessageRejected`.
  2. Maximum **200 messages per 24-hour period**.
  3. Maximum **1 message per second**.
  4. Account-level suppression list bulk/API management is disabled.
- **Moving to production:**
  - Cannot be automated silently by Terraform/OpsCrew without user-supplied compliance info; the user must submit a **Request Production Access** form in the SES console (or via `SESv2 PutAccountDetails` with `ProductionAccessEnabled=true`, explaining use case, bounce/complaint handling, and sample content — AWS review typically takes up to 24 hours and is subject to manual approval).
  - **Requirement for OpsCrew:** `opscrew design`, `opscrew provision`, `opscrew status`, and `opscrew verify` **must** query `SESv2 GetAccount` (`ProductionAccessEnabled`, `SendQuota`) and clearly tell the user when the region is still in the SES sandbox, with exact instructions to request production access before launching to real users.

### R3.2 How the App Connects (SMTP Credentials vs. SESv2 HTTPS API) & DNS Setup

#### A. Two Connection Modes

| Mode | Best for | Endpoints & Ports | Auth & Secrets | Compute compatibility |
|---|---|---|---|---|
| **SMTP Interface** (default zero-code-rewrite path for `nodemailer`, Django `EmailBackend`, Laravel Mail, Rails Action Mailer) | Apps reading standard `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | `email-smtp.<region>.amazonaws.com`. **TLS mandatory** [A14]: **STARTTLS** on ports **`587`**, **`2587`**, or `25` (note: EC2 throttles outbound port 25 by default — always use **`587`**!); **TLS Wrapper (SMTPS)** on ports **`465`** or `2465` [A14] | Region-specific SMTP username (= IAM Access Key ID, 20 chars) + SMTP password derived from IAM Secret Access Key via **SigV4 HMAC-SHA256** (`smtp-credentials.html`) [A14]. IAM user policy scoped strictly to **`ses:SendRawEmail`** with `Resource` set to the verified domain identity ARN (and optional `ses:FromAddress` condition) | **All AWS computes** (`ec2-compose`, `ecs-fargate`, `ecs-ec2`, `lightsail-containers`, `lambda-web`) — connects over public HTTPS/TLS endpoint (or optional SES VPC Interface Endpoint `$7.30/mo` if strictly private) |
| **SESv2 HTTPS API** (zero static secrets) | Apps using `@aws-sdk/client-sesv2`, `boto3` SESv2, or Laravel `ses` mailer | `email.<region>.amazonaws.com` (HTTPS 443) | **Zero static keys!** Granted via IAM **ECS Task Role**, **EC2 Instance Profile**, or **Lambda Execution Role** (`ses:SendEmail`, `ses:SendRawEmail` scoped to the domain identity ARN) | `ecs-fargate`, `ecs-ec2`, `ec2-compose`, `lambda-web` (**not** `lightsail-containers`, which has no app IAM role — see `specs/109-cloud-file-storage/research.md` §2.1) |

- **CRITICAL SECRET-OUT-OF-STATE TRAP (Constitution IV):**
  - Terraform's `aws_iam_access_key` computes `ses_smtp_password_v4`, **but stores both `secret` and `ses_smtp_password_v4` in plaintext in `.tfstate`** (`https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/website/docs/r/iam_access_key.html.markdown`, read `2026-12-27`) [T4].
  - **Therefore OpsCrew MUST NOT use `aws_iam_access_key` in HCL!**
  - **Safe pattern (exact mirror of `109`'s GCS HMAC key decision):**
    1. Terraform creates only the IAM user shell (`aws_iam_user.ses_smtp`) and its least-privilege inline policy (`aws_iam_user_policy.ses_smtp` allowing `ses:SendRawEmail` on `aws_sesv2_email_identity.app.arn`).
    2. After the hash-approved apply, OpsCrew's AWS connector calls **`IAM CreateAccessKey`** out-of-band, derives the region-specific SigV4 SMTP password in memory using AWS's documented HMAC-SHA256 algorithm (`DATE="11111111"`, `SERVICE="ses"`, `MESSAGE="SendRawEmail"`, `VERSION=0x04` — verified in `smtp-credentials.html` [A14]), registers it with the redactor, and writes `SMTP_HOST`, `SMTP_PORT=587`, `SMTP_USER`, `SMTP_PASS` directly to the app's secret store (SSM / Secrets Manager / GitHub Secrets). Nothing secret ever touches `.tfstate` or disk!

#### B. DNS Setup (Easy DKIM + Custom MAIL FROM + DMARC)

Verified directly from `send-email-authentication-dkim-easy.html`, `mail-from.html`, and Terraform `aws_sesv2_email_identity` / `aws_sesv2_email_identity_mail_from_attributes` (read `2026-12-27`) [A15][A16][T5][T6]:

1. **Domain Identity + Easy DKIM (`aws_sesv2_email_identity`):**
   - Easy DKIM (default **2048-bit** keys) generates **3 DKIM tokens** (`dkim_signing_attributes[0].tokens`) which serve **both** domain verification and DKIM signing [A15][T5].
   - Publish **3 CNAME records** (`proxied = false` / DNS-only on Cloudflare!):
     - `<token1>._domainkey.<domain>` → `<token1>.dkim.amazonses.com`
     - `<token2>._domainkey.<domain>` → `<token2>.dkim.amazonses.com`
     - `<token3>._domainkey.<domain>` → `<token3>.dkim.amazonses.com`
2. **Custom MAIL FROM Subdomain (`aws_sesv2_email_identity_mail_from_attributes`):**
   - Subdomain (e.g., `mail.<domain>` or `bounce.<domain>`, must NOT be used to send or receive normal mail) aligns the envelope `Return-Path` with the app's domain for SPF + DMARC alignment [A16][T6].
   - Publish **2 records** on `<subdomain>.<domain>`:
     - **Exactly one MX record** (multiple MX records fail SES verification [A16]): priority `10`, value `feedback-smtp.<region>.amazonses.com`
     - **One SPF TXT record:** `"v=spf1 include:amazonses.com ~all"`
   - Set `behavior_on_mx_failure = "USE_DEFAULT_VALUE"` (safe fallback to `amazonses.com` during DNS propagation) or `"REJECT_MESSAGE"` once strict alignment is required [T6].
3. **DMARC TXT record (recommended):**
   - If `_dmarc.<domain>` does not already exist, OpsCrew can propose/publish `"v=DMARC1; p=none;"` (or `"p=quarantine;"`) without clobbering an existing user DMARC policy (inference).
4. **Integration with OpsCrew's DNS adapters:**
   - **Route 53 (`keepCloudflareDns: false`):** Rendered directly as `aws_route53_record` resources in Terraform (same as ACM DNS-01 records).
   - **Cloudflare (`keepCloudflareDns: true`, default):** Exported as HCL outputs (the 3 DKIM CNAMEs + MAIL FROM MX + SPF TXT) and written out-of-band by OpsCrew's existing Cloudflare DNS adapter (with **`proxied = false`** on the 3 CNAMEs — orange-cloud would break DKIM verification!), mirroring OpsCrew's existing ACM CNAME flow in `packages/agents/src/aws/provision.ts`.
   - **Other registrars / manual DNS:** Output the 5 records clearly for the user to add, and verify with `SESv2 GetEmailIdentity` (`VerifiedForSendingStatus = true`).

### R3.3 `rotate`

- **SMTP mode (zero-downtime dual-key swap):**
  - AWS IAM allows up to **2 active access keys** per IAM user (standard AWS IAM quota).
  - Rotation flow (`opscrew rotate email` / `opscrew rotate smtp`):
    1. Hash-approved rotation plan.
    2. Connector lists existing keys on `aws_iam_user.ses_smtp`; if 2 keys already exist, refuses or deletes the inactive older key first.
    3. Calls `IAM CreateAccessKey` to create **key #2** → derives new region-specific SigV4 SMTP password in memory → writes new `SMTP_USER` + `SMTP_PASS` to the app's secret store (SSM / Secrets Manager / GitHub Secrets).
    4. **Key #1 stays active** while the user deploys the app (zero downtime for in-flight mail!).
    5. Once deployed (or via `opscrew rotate email --finish` / next provision), OpsCrew deactivates and deletes **key #1** (`IAM DeleteAccessKey`).
- **SESv2 IAM Role mode:** **No static secret to rotate** — AWS automatically rotates short-lived ECS Task Role / EC2 Instance Profile credentials. `opscrew rotate email` reports that IAM role auth needs no key rotation.

### R3.4 Restore & Drill (ADR 0034)

- **Restore: N/A (stateless outbound sending service).** SES stores no application database or user files to snapshot or restore. Domain identities, Easy DKIM settings, MAIL FROM attributes, configuration sets, and IAM users/policies are 100% reproducible from Terraform/OpenTofu HCL + DNS records.
- **Drill (ADR 0034): N/A for data restore.** No snapshot exists to restore into a throwaway copy. Instead:
  - `opscrew verify` / `opscrew status` verifies SES readiness read-only (`GetAccount` for sandbox vs production status + 24h quota, `GetEmailIdentity` for DKIM + MAIL FROM verification status).
  - If an active send test is ever desired, AWS provides the **Amazon SES Mailbox Simulator** (`success@simulator.amazonses.com`, billed at normal `$0.10/1,000` recipient rate — **not** free per `AmazonSES` price list JSON `Recipients-MailboxSim` = `$0.0001/Count` [A17]) so testing never harms sender reputation or delivers to real people.
  - **ADR 0034 alignment:** Explicitly ensure database restore drills (`opscrew restore --drill`) **never** receive production SES credentials (already guaranteed by ADR 0034 D2: no outbound network, no production env vars).

### R3.5 `destroy`

- **Teardown steps:**
  1. Out-of-band: Delete all IAM access keys on `aws_iam_user.ses_smtp` (`ListAccessKeys` → `DeleteAccessKey`) **before** `tofu destroy` — otherwise Terraform fails to delete `aws_iam_user` because IAM refuses to delete a user that still has access keys created outside Terraform! (Or set `force_destroy = true` on `aws_iam_user.ses_smtp` in HCL.)
  2. Terraform destroys `aws_iam_user_policy.ses_smtp`, `aws_iam_user.ses_smtp`, `aws_sesv2_configuration_set.app`, `aws_sesv2_email_identity_mail_from_attributes.app`, and `aws_sesv2_email_identity.app`.
  3. DNS cleanup: Remove the 3 DKIM CNAMEs + MAIL FROM MX + SPF TXT (via Terraform for Route 53 or `removeManagedDns` for Cloudflare).
- **Shared-domain safety warning:** An SES domain identity is **unique per AWS account and region** (`example.com` can only exist once in `us-east-1`). If a user deploys both `staging` and `production` on `example.com` in the same AWS account & region, **destroying `staging` must NOT delete `production`'s shared `example.com` identity!** Either scope non-prod environments to their own subdomain (e.g., `staging.example.com`) or detect/import an existing domain identity and guard its deletion (inference).

### R3.6 Price (`us-east-1`, read `2026-12-27`)

Verified directly from `https://aws.amazon.com/ses/pricing/` and the official AWS Price List JSON `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonSES/current/us-east-1/index.json` (published `2026-12-18`, read `2026-12-27`) [A17][A18]:

| Item | Rate (`us-east-1`) | Notes |
|---|---|---|
| **Essentials Plan (NEW DEFAULT since `2026-07-21`)** | **`$0.16 / 1,000 emails`** (0–10M/mo), `$0.14` (10–100M), `$0.11` (>100M); **`$0/mo` base fee** | Includes **Virtual Deliverability Manager (VDM)** SES deliverability insights. Per footnote 3 on `aws.amazon.com/ses/pricing/`, new SES accounts / account×region pairs with no metered activity since `2025-06-01` start on **Essentials** beginning `2026-07-21` and may switch to **à-la-carte** immediately [A18] |
| **À-la-carte Outbound Email** | **`$0.10 / 1,000 emails`** (`$0.0001 / recipient`, `Recipients` & `Recipients-EC2`) | Shared IP pool included (`$0` extra); VDM not bundled (VDM add-on is `$0.07 / 1,000` emails `0–10M`) [A17] |
| **Pro / Enterprise Plans** | Pro: **`$105/mo`** + `$0.22 / 1,000`; Enterprise: **`$500/mo`** + `$0.23 / 1,000` | Includes managed dedicated IPs & email validation allowances — **overkill for small apps** [A18] |
| **Attachments** | **`$0.12 / GB`** (`AttachmentsSize-Bytes`) | Applies to outbound attachment data [A17] |
| **Dedicated IP (Standard, optional)** | **`$24.95 / IP / month`** (`DIP-Hours`) | Optional; **do not enable by default** (shared pool is free and better for low-volume apps that cannot keep a dedicated IP warm) [A17] |
| **Dedicated IP (Managed, optional)** | **`$0.08 / 1,000 emails`** (0–10M/mo, `USE1-Recipients-DIP-Managed`) | AWS-managed warm-up; optional [A17] |
| **EC2 Free Tier status** | **`Unconfirmed / Needs verification`** | Historically AWS offered 62,000 free emails/mo from EC2 (later revised to 3,000/mo for 12 months in 2023); `AmazonSES/current/us-east-1/index.json` lists `Recipients-EC2` at `$0.0001/Count` (`$0.10/1,000`) and `aws.amazon.com/ses/pricing/` did not state a permanent 62,000 EC2 free allowance on `2026-12-27`. **Do not assume free EC2 sending in OpsCrew estimates — price at `$0.16/1,000` (Essentials default) or `$0.10/1,000` (à-la-carte)** |
| **Typical Small-App Monthly Floor** | **`~$0.00–$1.60 / month`** | E.g., 10,000 transactional emails/mo = **`$1.60/mo`** on Essentials (`$1.00/mo` à-la-carte); 1,000 emails/mo = **`$0.16/mo`**. Zero fixed monthly idle floor! |

---

## R4. Service 4 — MongoDB on AWS: MongoDB Atlas on AWS vs. Amazon DocumentDB (Recommendation Included)

Roadmap `114` asks research to compare **MongoDB Atlas on AWS** and **Amazon DocumentDB** and **pick one** (with a compatibility warning if DocumentDB), while also noting that **Amazon Keyspaces stays out** (confirmed by the founder: Keyspaces lacks too much of what Cassandra apps rely on, and no user has asked for it). Because Service 1 (`EC2 + EBS`) also supports running a MongoDB container inside the user's own AWS account, we include it in the comparison table as the budget tier.

---

### R4.1 Option A — MongoDB Atlas on AWS

#### 1. How the App Connects
- **Compatibility:** **100% genuine MongoDB** (MongoDB `8.0+` on Flex and Dedicated M10+ clusters) — every driver (`mongodb`, `mongoose`, `pymongo`, `motor`, Prisma MongoDB), aggregation operator, change stream, transaction, Atlas Search/text index, and `retryWrites=true` works identically with zero code changes [M1].
- **Tiers & Private Networking:**
  - **M0 (Free, `$0/mo`, 512 MB)** & **Flex (`$0.01/hr`, up to `$30/mo`, 5 GB):** **Public internet + IP Access List ONLY** — **do NOT support AWS PrivateLink or VPC Peering** [M1][M2]. Since OpsCrew's `lean`/`balanced` ECS Fargate tasks run without a NAT Gateway (ephemeral public IPs), locking an IP Access List to fixed egress IPs is impossible without either a NAT Gateway (`$36.50/mo`), an `ec2-compose` Elastic IP (`$3.65/mo`), or opening `0.0.0.0/0` (violates OpsCrew's `privateDatabase` guardrail!).
  - **Dedicated (`M10+`, starts at `$56.94/mo`):** Supports **AWS VPC Peering** (peering your AWS VPC CIDR directly to Atlas's AWS VPC — requires non-overlapping RFC 1918 CIDRs, **no hourly endpoint fee from Atlas** [M3]) **and** **AWS PrivateLink** (`mongodbatlas_privatelink_endpoint` + `mongodbatlas_privatelink_endpoint_service` + `aws_vpc_endpoint` — cleanest trust boundary, but adds AWS Interface VPC Endpoint fees of `$0.01/hr` per AZ = `$14.60/mo` for 2 AZs + `$0.01/GB` [A5][M4]).
- **TLS & Auth:**
  - TLS is always enabled with **publicly trusted certificates** (standard OS/Node/Python CA roots work — **no custom `tlsCAFile` bundle needed**!).
  - **Passwordless AWS IAM Authentication (`MONGODB-AWS`):** Supported for ECS Task Roles, EC2 Instance Profiles, and Lambda Execution Roles [M5] — zero static database passwords when the app's driver uses `authMechanism=MONGODB-AWS` (`Unconfirmed / Needs verification` whether Flex supports AWS IAM auth or only M10+ — verify before relying on it for Flex).
  - **Standard `MONGODB_URI` (zero-code-rewrite):** Username/password SCRAM-SHA-256 user (`mongodb+srv://<user>:<pass>@<cluster>.mongodb.net/<db>?retryWrites=true&w=majority`).
- **Second Vendor Account & Terraform Provider Overhead (MAJOR FACTOR):**
  - Requires the user to create a **MongoDB Atlas account**, organization, billing profile, and **Atlas Service Account (OAuth 2.0)** (MongoDB recommends Service Accounts over legacy HTTP Digest API keys [M6]).
  - Requires bundling/running a **second Terraform provider** (`mongodb/mongodbatlas ~> 2.0`) alongside `hashicorp/aws`, plus Atlas Administration API calls (public internet only — Atlas Admin API is not reachable over PrivateLink/VPC peering [M7]).
  - **Secret-out-of-state trap:** `mongodbatlas_database_user.password` is stored in **plaintext in `.tfstate`** (`database_user.md` explicitly warns this; write-only `password_wo` requires **Terraform 1.11+**, whereas OpsCrew's HCL floor is `>= 1.6.0` and OpenTofu compatibility of `password_wo` would need verification [TM1]). Therefore, OpsCrew would have to create/rotate Atlas database users out-of-band via the Atlas Admin API!

#### 2. `rotate`
- **SCRAM user password:** Out-of-band Atlas Admin API `PATCH /api/atlas/v2/groups/{groupId}/databaseUsers/admin/{username}` (with hash approval) → write updated `MONGODB_URI` to AWS SSM/Secrets Manager → deploy app. (Zero downtime possible via dual database users `opscrew_a` / `opscrew_b`!)
- **AWS IAM Role auth (if opted in):** Zero rotation needed (short-lived STS tokens).
- **Atlas Service Account secret:** Separate credential to track & rotate in OpsCrew (outside AWS IAM OIDC).

#### 3. Restore
- **M0 (Free):** **No backups at all.**
- **Flex:** Automatic **1 daily snapshot** (retained 8 days), **no on-demand snapshots**, **no custom schedules**, **no PITR**; deleting a Flex cluster **immediately deletes all its snapshots** [M8]. Can restore to an Atlas replica set cluster or download `.tar.gz` [M8][M9].
- **Dedicated (`M10+`):** Full **Cloud Backup** (scheduled + on-demand snapshots + **Continuous Cloud Backup PITR** via oplog) [M10]. Automated restore (`POST .../backup/restoreJobs`, `deliveryType: "automated"` or `"pointInTime"`) **overwrites all existing data on the target cluster** (or can restore to a **different target cluster** in the same project/org!) [TM2][M9]. Can also export snapshots to an S3 bucket (`$0.125/GB` uncompressed export fee + transfer [M11]).

#### 4. Drill (ADR 0034)
- **Dedicated (`M10+`):** Provision a throwaway `M10` cluster in the same Atlas project with **empty IP access list** (or PrivateLink/VPC peering only from the isolated drill SG) → trigger Atlas `automated` restore job targeting the throwaway cluster → wait for restore completion → run in-VPC data task to verify collections/counts → delete the throwaway cluster.
- **Cost & Time:** Atlas bills Dedicated clusters **by the hour** (`M10` = `$0.08/hr`) [M12]; a 30-minute drill costs **`$0.08`** (1 hour billed).
- **Flex limitation:** Since Flex has no private networking and takes ~24h before its first daily snapshot, an isolated private drill is awkward on Flex (would require downloading the snapshot `.tar.gz` or restoring to a temporary cluster).

#### 5. `destroy`
- Destroy order: `mongodbatlas_privatelink_endpoint_service` + AWS `aws_vpc_endpoint` (or VPC peering connection + routes) → `mongodbatlas_advanced_cluster` (check `termination_protection_enabled`, default false) → `mongodbatlas_project` (if dedicated per app/env).
- **Data loss trap:** Deleting a **Flex** cluster immediately deletes all snapshots [M8]. For **Dedicated**, verify backup retention / final S3 export before deletion.

#### 6. Price (`us-east-1` on AWS, read `2026-12-27`)
Verified from `https://www.mongodb.com/pricing`, `https://www.mongodb.com/docs/atlas/billing.md`, and `https://www.mongodb.com/docs/atlas/billing/data-transfer-costs.md` (read `2026-12-27`):

| Tier | Compute & Storage (`us-east-1`) | Monthly Floor | Private Networking | Backups |
|---|---|---|---|---|
| **M0 (Free)** | 512 MB, shared RAM/vCPU (pauses after 30d idle) | **`$0/mo`** | **None** (public IP list only) | **None** |
| **Flex** | Up to 5 GB, shared RAM/vCPU (`$0.01/hr` usage-based) | **`~$8–$30/mo` cap** | **None** (public IP list only) | 1 daily snapshot (8d); no on-demand, no PITR |
| **Dedicated `M10`** | 3-node replica set, 2 vCPU, 2 GB RAM, 10 GB storage (`$0.08/hr`) | **`$56.94/mo`** | **VPC Peering (`$0` Atlas fee)** or **PrivateLink** (`+$14.60/mo` AWS 2-AZ endpoints; Atlas-side PrivateLink fee: **`Unconfirmed / Needs verification`**) | Cloud Backup + PITR (**per-GB snapshot/oplog rate: `Unconfirmed / Needs verification`** from official billing page; S3 export `$0.125/GB`) |
| **Dedicated `M20`** | 3-node replica set, 2 vCPU, 4 GB RAM, 20 GB storage | `~$146.72/mo` (`Unconfirmed / Needs verification` exact hourly on `mongodb.com/pricing` table) | Same as M10 | Same as M10 |

---

### R4.2 Option B — Amazon DocumentDB (with MongoDB Compatibility)

#### 1. How the App Connects — AND Exact Compatibility Gaps

Verified directly from `https://docs.aws.amazon.com/documentdb/latest/devguide/mongo-apis.html`, `functional-differences.html`, `connect_programmatically.html`, `security.encryption.ssl.html`, and `docdb-serverless-instance-limits.html` (read `2026-12-27`):

- **100% Native AWS VPC:** Private subnet group (`aws_docdb_subnet_group`) + `aws_security_group.db` on TCP port **`27017`** allowing only `aws_security_group.app` + `aws_security_group.data_task`. **No second vendor account, no second Terraform provider, no NAT Gateway, no PrivateLink fees, no public IP!** Works with `ec2-compose`, `ecs-fargate`, `ecs-ec2` (refused on `lightsail-containers` and `lambda-web`).
- **Two HUGE Connection Gotchas (violate zero-code-rewrite unless handled!):**
  1. **Custom AWS CA Bundle required (`tlsCAFile=global-bundle.pem`):** TLS is **enabled by default** (`tls = "enabled"`), and DocumentDB certificates are signed by AWS's RDS/DocumentDB CA — **not** by standard public Mozilla/OS root CAs [A19][A20]. Every app container must either have `global-bundle.pem` baked/mounted into the container and referenced via `tlsCAFile=/.../global-bundle.pem` in `MONGODB_URI`, OR disable TLS (violates OpsCrew security defaults) [A19].
  2. **`retryWrites=false` & Driver Constraints:** On DocumentDB **5.0** (and pre-`8.0.2`), **retryable writes are NOT supported** — modern MongoDB drivers enable `retryWrites=true` by default and **fail every write** unless `retryWrites=false` is appended to `MONGODB_URI` [A21]. DocumentDB **8.0.2+** added retryable writes support [A21], **however** `connect_programmatically.html` documents a known limitation that **Node.js drivers older than `6.13.1` are not supported** on DocumentDB 8.0 [A19].
- **Exact MongoDB Functional & API Differences (from `functional-differences.html` & `mongo-apis.html` [A21][A22]):**
  - Amazon DocumentDB emulates MongoDB **3.6, 4.0, 5.0, and 8.0 APIs** on top of AWS's Aurora-style distributed storage engine — it is **not** MongoDB's storage engine [A22].
  - Key documented differences that break real apps unexpectedly:
    - **Sparse indexes:** Queries **must** include an explicit `$exists` clause on indexed fields or DocumentDB will not use the sparse index; sparse multi-key unique indexes behave differently [A21].
    - **Index builds:** Only **one** index build per collection at a time (concurrent `createIndex`/`dropIndex` calls on the same collection fail) [A21].
    - **Transactions:** Explicit multi-document ACID transactions exist (4.0+), but carry a **hard 1-minute lock timeout** (non-configurable), **no cursors inside transactions**, and **no creating collections inside transactions** (`transactions.html` / `functional-differences.html`) [A21].
    - **Query & operator gaps:** `$lookup` restrictions, `$elemMatch` inside `$all`, `$natural` / reverse sorting differences, dollar (`$`) and dot (`.`) in field names, empty-string key lookup inside arrays (`x..b`), `explain()`, `cursor.maxTimeMS()`, `admin` database/system collections, and specific aggregation pipeline / query operators omitted compared to upstream MongoDB 7/8 [A21][A22].
    - **DocumentDB Serverless (`0.5 DCU` floor) hard caps:** DocumentDB Serverless does **NOT** scale to `0 DCU` (`MinCapacity >= 0.5 DCU` [A23]). Worse, when `MinCapacity <= 1 DCU`, AWS caps per-instance concurrency tightly: at **`0.5 DCU` (1 GiB RAM)**, the instance allows only **6 cursors, 12 open transactions, and 39 active connections** (`docdb-serverless-instance-limits.html`) [A24]!
    - **AWS's own `compat-tool`** exists specifically because apps frequently fail compatibility checks against DocumentDB.

#### 2. `rotate`
- Identical to Aurora: `aws_docdb_cluster` supports `manage_master_user_password = true` (Secrets Manager) [T7] or out-of-band **`DocDB ModifyDBCluster`** (`MasterUserPassword`, `ApplyImmediately=true`) after hash approval, followed by updating `MONGODB_URI` in SSM/Secrets Manager and deploying the app.

#### 3. Restore
- Verified directly from `https://docs.aws.amazon.com/documentdb/latest/devguide/backup_restore-restore_from_snapshot.html` and `backup_restore-point_in_time_recovery.html` (read `2026-12-27`) [A25][A26]:
  - Automated continuous backups (`1–35` days retention; minimum 1 day, cannot disable) + PITR + manual cluster snapshots (`CreateDBClusterSnapshot`).
  - **Exact same two-step mechanism as Aurora:** `RestoreDBClusterFromSnapshot` / `RestoreDBClusterToPointInTime` creates a **new cluster with zero instances**; OpsCrew must wait for `available` and call `CreateDBInstance` to attach a writer instance [A25].
  - Integrates cleanly with Feature `104`'s in-VPC ECS data task (`mongodump` / `mongorestore` from throwaway cluster into live cluster) so the app's endpoint and Terraform state stay untouched!

#### 4. Drill (ADR 0034)
- Exact mirror of Aurora's drill: `RestoreDBClusterFromSnapshot` into isolated `opscrew-<app>-<env>-drill` cluster (closed SG, `PubliclyAccessible=false`) → `CreateDBInstance` (`db.serverless` at `0.5 DCU` or `db.t4g.medium`) → data task verifies collections/counts → `DeleteDBInstance` → `DeleteDBCluster` (`SkipFinalSnapshot=true`).
- **Cost of a drill (`us-east-1`):** Per-second billing with a **10-minute minimum** [A27]. A 15-minute drill on `db.serverless` (`0.5 DCU` × `$0.0822/DCU-hr`) costs **`~$0.01`** (or **`~$0.02`** on `db.t4g.medium` at `$0.07566/hr`).

#### 5. `destroy`
- Identical to Aurora: `deletion_protection` on `production-ha`, `skip_final_snapshot = false` with `final_snapshot_identifier` (unless `--delete-data`), destroys `aws_docdb_cluster_instance` before `aws_docdb_cluster`, `aws_docdb_cluster_parameter_group`, `aws_docdb_subnet_group`, `aws_security_group.db`. Final snapshots stay billed at **`$0.021/GB-month`** [A28].

#### 6. Price (`us-east-1`, read `2026-12-27`)
Verified directly from AWS's official Price List JSON `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonDocDB/current/us-east-1/index.json` (published `2026-12-21`, read `2026-12-27`) [A28]:

| Configuration | Compute (`us-east-1`, 730 h/mo) | Storage | I/O | Backup (>100% DB size) | Monthly Floor (10 GB) |
|---|---|---|---|---|---|
| **DocumentDB Serverless (`0.5 DCU` min, Standard)** | `$0.0822/DCU-hr` × 0.5 = **`$30.00/mo`** (1 GiB RAM, **no 0-DCU pause**, 6-cursor cap!) | `$0.10/GB-mo` | `$0.20 / 1M I/Os` | `$0.021/GB-mo` | **`~$31.00/mo` + I/O** |
| **DocumentDB Serverless (`0.5 DCU` min, I/O-Opt)** | `$0.0905/DCU-hr` × 0.5 = **`$33.03/mo`** | `$0.30/GB-mo` | Included | `$0.021/GB-mo` | **`~$36.03/mo`** |
| **Instance `db.t4g.medium` (Standard, 1 node)** | `$0.07566/hr` = **`$55.23/mo`** (2 vCPU, 4 GiB) | `$0.10/GB-mo` | `$0.20 / 1M I/Os` | `$0.021/GB-mo` | **`~$56.23/mo` + I/O** |
| **Instance `db.t4g.medium` (I/O-Optimized, 1 node)** | `$0.083226/hr` = **`$60.75/mo`** | `$0.30/GB-mo` | Included | `$0.021/GB-mo` | **`~$63.75/mo`** |
| **Instance `db.t4g.medium` HA (2 nodes, Standard)** | `2 × $55.23` = **`$110.46/mo`** | `$0.10/GB-mo` | `$0.20 / 1M I/Os` | `$0.021/GB-mo` | **`~$111.46/mo` + I/O** |
| **Elastic Clusters** | `$0.132/vCPU-hr` (min 2 vCPU/shard = **`~$192.72/mo`**) | `$0.30/GB-mo` | Included | `$0.021/GB-mo` | **`~$195+/mo`** (for sharded scale only) |

---

### R4.3 Side-by-Side Comparison & Clear Recommendation

| Criterion | **Self-Hosted MongoDB on EC2 + EBS (Service #1)** | **MongoDB Atlas on AWS (`M10` / `Flex`)** | **Amazon DocumentDB (`db.t4g.medium` / `Serverless`)** |
|---|---|---|---|
| **MongoDB API compatibility** | **100% genuine MongoDB 8.0** | **100% genuine MongoDB 8.0+** | **Partial emulation** (3.6/4.0/5.0/8.0 API gaps, sparse index `$exists`, 1-min txn lock, Node `<6.13.1` bug, `retryWrites=false` on 5.0) |
| **Zero-code-rewrite TLS?** | Yes (standard `MONGODB_URI`) | Yes (public CA, standard `mongodb+srv://`) | **No** — requires shipping AWS `global-bundle.pem` + `tlsCAFile` in app container |
| **Private VPC networking** | **Yes (`$0` extra)** | **M10+ only** (VPC peering `$0` Atlas fee, or PrivateLink `+$14.60/mo` AWS); **Flex/M0 are public-only** | **Yes (`$0` extra)** |
| **Accounts & IaC providers** | **AWS only** (`hashicorp/aws`) | **AWS + separate MongoDB Atlas account, billing, OAuth Service Account, AND `mongodb/mongodbatlas` provider** | **AWS only** (`hashicorp/aws`) |
| **Managed backups, PITR, drills** | Daily EBS snapshots / S3 dumps (no PITR); `$0.003` drill | M10+: full Cloud Backup + PITR (`$0.08` drill); Flex: daily only, no on-demand/PITR, deleted on cluster destroy | Full continuous PITR + cluster snapshots (`$0.01–$0.02` drill); reuses `104` AWS cluster restore/drill code |
| **Minimum monthly cost (`us-east-1`)** | **`~$8.62/mo`** (`t4g.micro`) / **`~$17.53/mo`** (`t4g.small` 50 GiB) | Flex: `$8–$30/mo` (public-only); **M10 (private + real backups): `$56.94/mo`** | Serverless `0.5 DCU`: **`~$31/mo`** (6-cursor cap!); **`db.t4g.medium`: `~$56.23/mo`** |
| **Offline `floci` testability** | **Full** (EC2 + EBS + DLM) | **None** (requires live Atlas API or custom HTTP mock) | **Partial / Check** (`docdb` shares RDS wire protocol in AWS, `floci` coverage `Unconfirmed / Needs verification`) |

#### **Recommendation for Feature `114`:**

1. **Pick `MongoDB Atlas on AWS` (`M10` for `production-ha` / `balanced` managed MongoDB) OVER `Amazon DocumentDB` as the managed MongoDB recommendation — AND pair it with `EC2 + EBS MongoDB` (Service #1) as the default AWS-only `lean` / single-account option!**
   - **Why NOT DocumentDB as OpsCrew's managed MongoDB default:**
     1. **Violates ADR 0040 D8 ("zero code rewrite"):** DocumentDB's `global-bundle.pem` TLS CA requirement, `retryWrites=false` trap (on 5.0), Node.js `< 6.13.1` limitation, sparse-index `$exists` rule, and missing MongoDB 7/8 operators/stages cause real Mongoose/Prisma/PyMongo apps to fail at runtime in subtle ways that OpsCrew's static detector cannot catch.
     2. **Costs the same as Atlas M10 (`$56.23/mo` vs `$56.94/mo`) for LESS compatibility and LESS HA:** DocumentDB's single `db.t4g.medium` (`$56.23/mo` + I/O) is Single-AZ (1 instance); a Multi-AZ 2-node DocumentDB cluster costs **`$111.46/mo`**, whereas **MongoDB Atlas `M10` (`$56.94/mo`) is already a 3-node Multi-AZ replica set** with 100% genuine MongoDB! DocumentDB Serverless (`$31/mo`) has a crippling 6-cursor / 12-transaction limit at `0.5 DCU` and still does not scale to zero.
   - **Why `EC2 + EBS MongoDB` (Service #1) + `MongoDB Atlas on AWS` is the strongest two-tier design:**
     - **Default for `lean` (and for users who want zero third-party accounts beyond AWS):** **Self-hosted MongoDB 8.0 container on EC2 + EBS** (`~$17.53/mo` on `t4g.small` 2 GiB RAM + 50 GiB `gp3`, or `~$8.62/mo` on `t4g.micro` for tiny apps, 100% real MongoDB, private VPC, zero extra vendor account, full OpsCrew `rotate`/restore/drill/`destroy`).
     - **Managed option for `balanced` / `production-ha` (when the user wants managed Multi-AZ HA + PITR):** **MongoDB Atlas on AWS (`M10` via VPC Peering or PrivateLink)** — 100% genuine MongoDB, 3-node replica set at `$56.94/mo`, full Cloud Backup + PITR + drill + `rotate` via Atlas Admin API (avoiding `mongodbatlas_database_user` plaintext state). **Do NOT auto-select Atlas Flex/M0** when `guardrails.privateDatabase = true` because Flex/M0 cannot connect privately to a VPC and Flex lacks on-demand snapshots and PITR.
   - **Alternative if the founder strictly wants ZERO second-vendor Terraform providers in Feature `114`:** If adding Atlas OAuth credentials + `mongodb/mongodbatlas` provider is too much scope for `114`, ship **EC2 + EBS MongoDB** (from Service #1) as the default in-VPC MongoDB on AWS **and** offer **Amazon DocumentDB 8.0** strictly as an opt-in (`--set database.service=documentdb`) with a loud design/plan compatibility warning linking AWS's `compat-tool` and auto-appending `tlsCAFile` handling — never as a silent default.

#### Why Amazon Keyspaces Stays Out
Confirmed by the founder in `specs/roadmap.md:137`: Amazon Keyspaces lacks significant Apache Cassandra functionality that real Cassandra apps depend on (e.g., materialized views, secondary index / UDF / LWT differences), and no OpsCrew user has asked for Cassandra on AWS. Apps declaring `cassandra` keep the existing plain warning to supply their own connection string.

---

## R5. Cross-Cutting Matrix & Open Items for `plan.md`

### R5.1 Compute Compatibility Matrix

| Service | `ec2-compose` | `ecs-fargate` | `ecs-ec2` | `lightsail-containers` | `lambda-web` |
|---|---|---|---|---|---|
| **1. EC2 + EBS DB container** | Yes (dedicated host or co-located data disk) | Yes (same VPC SG) | Yes (same VPC SG) | **Refused** (no private VPC SG) | **Refused** (no private VPC SG) |
| **2. Aurora Serverless v2** | Yes (same VPC SG) | Yes (same VPC SG) | Yes (same VPC SG) | **Refused** (no private VPC SG) | **Refused** (Data API requires code rewrite) |
| **3. Amazon SES (SMTP)** | Yes | Yes | Yes | Yes | Yes |
| **3. Amazon SES (SESv2 API via IAM Role)** | Yes (instance profile) | Yes (ECS Task Role) | Yes (ECS Task Role) | **No** (no app IAM role) | Yes (execution role) |
| **4a. MongoDB Atlas (`M10` VPC Peering / PrivateLink)** | Yes | Yes | Yes | **Refused** (private network) | **Refused** (private network) |
| **4b. Amazon DocumentDB** | Yes (needs CA bundle) | Yes (needs CA bundle) | Yes (needs CA bundle) | **Refused** (no private VPC SG) | **Refused** (no private VPC SG) |

### R5.2 Shared Files & Policy Touchpoints (Ask Core Lead Before Editing)
Per `AGENTS.md`, Feature `114` will likely touch shared contracts/schemas:
- `packages/plan-schema/src/aws.ts` (new `components.email` / `database.service` values, e.g., `ec2-ebs-postgres`, `ec2-ebs-mysql`, `ec2-ebs-mariadb`, `ec2-ebs-mongodb`, `aurora-postgres-serverless-v2`, `aurora-mysql-serverless-v2`, `ses-smtp`, `ses-api`, `mongodb-atlas-aws` / `documentdb`).
- `packages/contracts/src/managed-provider.ts` (if `ManagedCloudConnector` gains SES identity/sandbox checks, IAM SMTP key creation/deletion, Aurora/DocumentDB cluster snapshot/restore methods, or EC2/EBS snapshot methods).
- `packages/secops/src/policies/aws.ts` (static rules: forbid `aws_iam_access_key` in rendered HCL, forbid `mongodbatlas_database_user.password` in HCL, enforce `storage_encrypted = true` on `aws_ebs_volume`/`aws_rds_cluster`/`aws_docdb_cluster`, enforce `publicly_accessible = false` on Aurora/DocumentDB, enforce `ses:SendRawEmail` scoped to identity ARN not `*`).

### R5.3 Explicitly Unconfirmed / Needs Verification Before Implementation

| Item | Why unconfirmed | How to verify in build / live pass |
|---|---|---|
| **SSM over IPv6 Egress-Only IGW** (`ec2-ebs-*` in private subnet without NAT) | AWS SSM dual-stack endpoint availability across all 5 OpsCrew regions + Docker Hub/GHCR IPv6 pull reliability not tested live | Live pass in `us-east-1` & `eu-central-1` before choosing IPv6-only private subnet for EC2+EBS DB |
| **EC2 `t4g` Linux Unlimited CPU credit surplus rate** | Not printed in the `ebs/pricing` or `pricing.ts` excerpt checked on `2026-12-27` | Check `AmazonEC2` Price List JSON `CPUCredits:t4g` SKU before writing warning text |
| **Aurora Serverless v2 minimum billing duration** (1 min vs 10 min) | `aws.amazon.com/rds/aurora/pricing/` did not include exact Serverless v2 minimum billing increment in static HTML on `2026-12-27` | Verify in AWS Aurora billing FAQ or live 5-minute drill bill |
| **SES EC2 free tier allowance in 2026** | `aws.amazon.com/ses/pricing/` (2026 Essentials plan redesign) omits the legacy 62,000/mo EC2 free tier; `AmazonSES` JSON prices `Recipients-EC2` at `$0.0001/Count` | Assume `$0.16/1,000` (Essentials) / `$0.10/1,000` (à-la-carte) with `$0` free allowance so estimates never under-quote |
| **MongoDB Atlas `M10+` Cloud Backup per-GB rate & Atlas-side PrivateLink hourly fee** | `billing/cloud-backup-costs.md` and `billing/private-endpoint-costs.md` returned HTTP 404 on `2026-12-27` | Read live pricing from Atlas UI/API calculator when implementing Atlas pricing table |
| **MongoDB Atlas Flex support for AWS IAM auth (`MONGODB-AWS`)** | `passwordless-authentication.md` did not state Flex vs M10+ eligibility in the section fetched | Verify against Atlas cluster auth matrix if Flex is ever offered |
| **OpenTofu support for Terraform 1.11 `password_wo`** | OpsCrew HCL pins `>= 1.6.0`; irrelevant if OpsCrew creates Atlas DB users out-of-band via Admin API (recommended) | Prefer out-of-band Admin API creation so `.tfstate` never relies on `password_wo` |
| **`floci` emulation coverage for `aws_rds_cluster` (Serverless v2), `aws_dlm_lifecycle_policy`, `aws_sesv2_*`, `aws_docdb_cluster`** | `floci` lists RDS, EC2, SES, IAM in `specs/034-aws/research.md` R6, but specific v2/cluster/DLM endpoints were not executed in this research pass | Run OpenTofu `plan` + `apply` smoke tests against `floci/floci` during Wave 1 |

---

## Official Sources (All Read on `2026-12-27`)

### AWS Documentation & Pricing
- **[A1]** Amazon EBS Volume Types (`gp3` baseline 3,000 IOPS / 125 MiB/s): https://docs.aws.amazon.com/ebs/latest/userguide/ebs-volume-types.html (read `2026-12-27`)
- **[A2]** Amazon VPC Pricing (Public IPv4 `$0.005/hr`, NAT Gateway `$0.045/hr` + `$0.045/GB`): https://aws.amazon.com/vpc/pricing/ (read `2026-12-27`)
- **[A3]** Amazon EC2 On-Demand Pricing & Data Transfer (also `packages/providers/aws/src/pricing.ts:226-248`): https://aws.amazon.com/ec2/pricing/on-demand/ (read `2026-12-27`)
- **[A4]** AWS Systems Manager — Create VPC Endpoints (`ssm`, `ssmmessages`, `ec2messages` < 3.3.40.0, `s3`): https://docs.aws.amazon.com/systems-manager/latest/userguide/setup-create-vpc.html (read `2026-12-27`)
- **[A5]** AWS PrivateLink Pricing (Interface VPC Endpoints `$0.01/hr/AZ` + `$0.01/GB`): https://aws.amazon.com/privatelink/pricing/ (read `2026-12-27`)
- **[A6]** Amazon Data Lifecycle Manager (DLM — *"at no additional cost"* beyond EBS snapshot storage): https://docs.aws.amazon.com/ebs/latest/userguide/snapshot-lifecycle.html (read `2026-12-27`)
- **[A7]** Amazon EBS Pricing (`gp3` `$0.08/GB-mo`, EBS Snapshots Standard `$0.05/GB-mo`, Archive `$0.0125/GB-mo` + `$0.03/GB` retrieval): https://aws.amazon.com/ebs/pricing/ (read `2026-12-27`)
- **[A8]** Amazon EBS Snapshots (crash-consistency on single volume): https://docs.aws.amazon.com/ebs/latest/userguide/ebs-snapshots.html (read `2026-12-27`)
- **[A9]** Amazon EC2 On-Demand Billing (per-second billing, 60-second minimum for Linux): https://aws.amazon.com/ec2/pricing/on-demand/ (read `2026-12-27`)
- **[A10]** Amazon Aurora Serverless v2 — Scaling to Zero ACUs with Auto-Pause & Resume (versions `16.3`/`15.7`/`14.12`/`13.15` & `3.08.0+`, `300–86400s`, ~15s / >30s resume, incompatible features, `pg_cron` skipped): https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2-auto-pause.html (read `2026-12-27`)
- **[A11]** Amazon Aurora Serverless v2 — Setting Capacity & Billing Metrics: https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2.setting-capacity.html and https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2.how-it-works.html (read `2026-12-27`)
- **[A12]** Amazon Aurora — Restoring from a DB Cluster Snapshot (creates new cluster without instances; `CreateDBInstance` required): https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-restore-snapshot.html (read `2026-12-27`)
- **[A13]** Amazon Aurora Pricing & Official Metered Unit Map JSON (`$0.12`/`$0.16` ACU-hr, `$0.10`/`$0.225` GB-mo, `$0.20`/1M I/Os, `$0.021`/GB-mo excess backup): https://aws.amazon.com/rds/aurora/pricing/ and https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/rds/USD/current/rds-aurora-storage.json (read `2026-12-27`)
- **[A14]** Amazon SES — Obtaining & Converting SMTP Credentials (SigV4 HMAC-SHA256, `ses:SendRawEmail`, TLS required, STARTTLS `587`/`2587`/`25`, TLS Wrapper `465`/`2465`): https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html (read `2026-12-27`)
- **[A15]** Amazon SES — Easy DKIM (3 CNAMEs, 2048-bit default): https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dkim-easy.html (read `2026-12-27`)
- **[A16]** Amazon SES — Custom MAIL FROM Domain (1 MX `feedback-smtp.<region>.amazonses.com` + SPF TXT): https://docs.aws.amazon.com/ses/latest/dg/mail-from.html (read `2026-12-27`)
- **[A17]** Amazon SES Official AWS Price List JSON (`us-east-1`, published `2026-12-18`): https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonSES/current/us-east-1/index.json (read `2026-12-27`)
- **[A18]** Amazon SES Pricing (Essentials `$0.16/1k` default from `2026-07-21`, Pro `$105/mo`, Enterprise `$500/mo`, à-la-carte switch): https://aws.amazon.com/ses/pricing/ (read `2026-12-27`)
- **[A19]** Amazon DocumentDB — Connecting Programmatically (`tlsCAFile=global-bundle.pem`, `retryWrites=false`, Node.js `< 6.13.1` limitation): https://docs.aws.amazon.com/documentdb/latest/devguide/connect_programmatically.html (read `2026-12-27`)
- **[A20]** Amazon DocumentDB — Encrypting Data in Transit (TLS enabled by default): https://docs.aws.amazon.com/documentdb/latest/devguide/security.encryption.ssl.html (read `2026-12-27`)
- **[A21]** Amazon DocumentDB — Functional Differences with MongoDB: https://docs.aws.amazon.com/documentdb/latest/devguide/functional-differences.html (read `2026-12-27`)
- **[A22]** Amazon DocumentDB — Supported MongoDB APIs (`3.6`, `4.0`, `5.0`, `8.0`): https://docs.aws.amazon.com/documentdb/latest/devguide/mongo-apis.html (read `2026-12-27`)
- **[A23]** Amazon DocumentDB Serverless — Overview, Limitations & Scaling Configuration (`0.5 DCU` min, 5.0 & 8.0 only): https://docs.aws.amazon.com/documentdb/latest/devguide/docdb-serverless.html, https://docs.aws.amazon.com/documentdb/latest/devguide/docdb-serverless-limitations.html, and https://docs.aws.amazon.com/documentdb/latest/devguide/docdb-serverless-scaling-config.html (read `2026-12-27`)
- **[A24]** Amazon DocumentDB Serverless — Instance Limits (6 cursors / 12 txns / 39 active conns at `0.5 DCU`): https://docs.aws.amazon.com/documentdb/latest/devguide/docdb-serverless-instance-limits.html (read `2026-12-27`)
- **[A25]** Amazon DocumentDB — Restoring from a Cluster Snapshot (`RestoreDBClusterFromSnapshot` + `CreateDBInstance`): https://docs.aws.amazon.com/documentdb/latest/devguide/backup_restore-restore_from_snapshot.html (read `2026-12-27`)
- **[A26]** Amazon DocumentDB — Point-in-Time Recovery & Backups: https://docs.aws.amazon.com/documentdb/latest/devguide/backup_restore.html and https://docs.aws.amazon.com/documentdb/latest/devguide/backup_restore-point_in_time_recovery.html (read `2026-12-27`)
- **[A27]** Amazon DocumentDB Pricing (per-second billing, 10-minute minimum): https://aws.amazon.com/documentdb/pricing/ (read `2026-12-27`)
- **[A28]** Amazon DocumentDB Official AWS Price List JSON (`us-east-1`, published `2026-12-21`): https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonDocDB/current/us-east-1/index.json (read `2026-12-27`)
- **[A29]** Amazon SES — Requesting Production Access (Sandbox limits: 200/24h, 1/sec, verified recipients only): https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html (read `2026-12-27`)

### Terraform `hashicorp/aws` Provider Documentation
- **[T1]** `aws_ebs_volume`: https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/website/docs/r/ebs_volume.html.markdown (read `2026-12-27`)
- **[T2]** `aws_dlm_lifecycle_policy`: https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/website/docs/r/dlm_lifecycle_policy.html.markdown (read `2026-12-27`)
- **[T3]** `aws_rds_cluster` (`serverlessv2_scaling_configuration`, `storage_type`, `manage_master_user_password`, `snapshot_identifier`, `deletion_protection`): https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/website/docs/r/rds_cluster.html.markdown (read `2026-12-27`)
- **[T4]** `aws_iam_access_key` (`ses_smtp_password_v4` plaintext state warning): https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/website/docs/r/iam_access_key.html.markdown (read `2026-12-27`)
- **[T5]** `aws_sesv2_email_identity`: https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/website/docs/r/sesv2_email_identity.html.markdown (read `2026-12-27`)
- **[T6]** `aws_sesv2_email_identity_mail_from_attributes`: https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/website/docs/r/sesv2_email_identity_mail_from_attributes.html.markdown (read `2026-12-27`)
- **[T7]** `aws_docdb_cluster` (`serverless_v2_scaling_configuration`, `storage_type`, `manage_master_user_password`): https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/website/docs/r/docdb_cluster.html.markdown (read `2026-12-27`)

### MongoDB Atlas & `mongodb/mongodbatlas` Provider Documentation
- **[M1]** MongoDB Atlas Flex Limitations (MongoDB 8.0+, no Private Endpoints, no Continuous Backup/PITR): https://www.mongodb.com/docs/atlas/reference/flex-limitations.md (read `2026-12-27`)
- **[M2]** MongoDB Atlas Pricing (Free `$0`, Flex `$0.01/hr` up to `$30/mo`, Dedicated M10 `$0.08/hr` / `$56.94/mo`): https://www.mongodb.com/pricing (read `2026-12-27`)
- **[M3]** MongoDB Atlas — Set Up a Network Peering Connection (Dedicated clusters only, non-overlapping RFC 1918 CIDRs): https://www.mongodb.com/docs/atlas/security-vpc-peering/ (read `2026-12-27`)
- **[M4]** MongoDB Atlas — Private Endpoints (AWS PrivateLink, M10+ only): https://www.mongodb.com/docs/atlas/security-private-endpoint/ (read `2026-12-27`)
- **[M5]** MongoDB Atlas — AWS IAM Authentication (ECS, EC2, Lambda passwordless auth): https://www.mongodb.com/docs/atlas/security/passwordless-authentication.md (read `2026-12-27`)
- **[M6]** MongoDB Atlas — Administration API Authentication Methods (Service Accounts OAuth 2.0 recommended over legacy API keys): https://www.mongodb.com/docs/atlas/api/service-accounts-overview.md (read `2026-12-27`)
- **[M7]** MongoDB Atlas — Get Started with the Atlas Administration API (public internet only): https://www.mongodb.com/docs/atlas/configure-api-access.md (read `2026-12-27`)
- **[M8]** MongoDB Atlas — Flex Cluster Backups (1 daily snapshot, 8 retained, no on-demand/PITR, deleted when cluster deleted): https://www.mongodb.com/docs/atlas/backup/cloud-backup/flex-cluster-backup.md (read `2026-12-27`)
- **[M9]** MongoDB Atlas — Restore from a Scheduled or On-Demand Snapshot: https://www.mongodb.com/docs/atlas/backup/cloud-backup/restore-from-snapshot.md (read `2026-12-27`)
- **[M10]** MongoDB Atlas — Dedicated Cluster Backups & Overview: https://www.mongodb.com/docs/atlas/backup/cloud-backup/overview/ and https://www.mongodb.com/docs/atlas/backup/cloud-backup/dedicated-cluster-backup.md (read `2026-12-27`)
- **[M11]** MongoDB Atlas — Data Transfer & Snapshot Export Costs (`$0.125/GB` export to S3): https://www.mongodb.com/docs/atlas/billing/data-transfer-costs.md (read `2026-12-27`)
- **[M12]** MongoDB Atlas — Manage Billing (hourly billing for Dedicated clusters): https://www.mongodb.com/docs/atlas/billing.md (read `2026-12-27`)
- **[TM1]** `mongodbatlas_database_user` (`password` stored plaintext in state; `password_wo` requires Terraform 1.11+): https://raw.githubusercontent.com/mongodb/terraform-provider-mongodbatlas/master/docs/resources/database_user.md (read `2026-12-27`)
- **[TM2]** `mongodbatlas_cloud_backup_snapshot_restore_job` (`automated`, `pointInTime`, `download`; overwrites target cluster): https://raw.githubusercontent.com/mongodb/terraform-provider-mongodbatlas/master/docs/resources/cloud_backup_snapshot_restore_job.md (read `2026-12-27`)
- **[TM3]** `mongodbatlas_advanced_cluster` (recommended over legacy `mongodbatlas_cluster` and `mongodbatlas_flex_cluster`): https://raw.githubusercontent.com/mongodb/terraform-provider-mongodbatlas/master/docs/resources/advanced_cluster.md (read `2026-12-27`)
