# Research: 104

Collected on 2026-12-23 from the clouds' and providers' own documentation, and from the code at
`e16eed127`. "(inference)" marks a conclusion of ours, not a quoted source. The design in `plan.md`
uses these facts.

## 0. What OpsCrew creates today

| | AWS | Azure | Google Cloud |
|---|---|---|---|
| Provider pin | aws `~> 6.0` | azurerm `~> 5.0` | google `~> 8.0` |
| Database | RDS `aws_db_instance.app`, postgres or mysql, **no `engine_version`** | Flexible Server: PostgreSQL `16` or MySQL `8.0.21` | Cloud SQL `POSTGRES_16` or `MYSQL_8_0`, ENTERPRISE |
| Name | `opscrew-<app>-<env>` | `opscrew-<app>-<env>-db` | same family (`gcpDbInstanceName`) |
| Size | db.t4g.micro, 20 GiB gp3 | 32 GB | db-f1-micro, 10 GB |
| Network | private subnet group + SG from the app SG | delegated subnet + private DNS zone | private IP (service networking), TLS only |
| Login | `manage_master_user_password = true` | PostgreSQL: **Entra only** (password auth off); runtime identity is admin. MySQL: runtime identity is Entra admin | **IAM database auth**, user = runtime service account |
| Backups | 7 days (0 if guardrail off) | 7 days default | enabled + PITR/binlog, 7 retained |
| Delete guard | only production-ha; final snapshot kept | none in HCL | `deletion_protection` only production-ha |
| Files | S3, versioning **Enabled** | Blob account, **no versioning / soft delete set**; shared keys off; private endpoint | GCS bucket, nothing set (service default soft delete) |
| Server preset | ec2-compose (EC2 root volume) | vm-compose (VM OS disk) | compute-engine (boot disk) |

Sources: `packages/providers/{aws,azure,gcp}/src/hcl/index.ts`. No EFS, Azure Files, Filestore or
separate data disks.

**How the app gets the database address and password:** it does not, automatically. No HCL output or
environment variable carries the endpoint. `DATABASE_URL` is a `source: "user"` secret
(`agents/src/aws/aws.test.ts` ~l.414: "Nothing on AWS fills a value for the app (not even
DATABASE_URL from RDS)"). The user supplies it; OpsCrew writes it to SSM/Secrets Manager, Key Vault
or Secret Manager after apply (ec2-compose: with each deploy). So after any swap to a new instance,
a changed host name must be written into that secret and the app restarted (inference).

### The existing functions (`packages/agents/src/{aws,azure,gcp}/operations.ts`)

| Function | What it does | API calls (in `providers/<cloud>/src/connector.ts`) |
|---|---|---|
| `runAwsSnapshotList/Take` | list / take manual snapshot | `DescribeDBSnapshots`, `CreateDBSnapshot` |
| `runAwsRestoreDrill` | approval by hash, restore to `<id>-drill`, poll, delete | `RestoreDBInstanceFromDBSnapshot` (PubliclyAccessible=false, subnet group `<id>-db`), `DescribeDBInstances`, `DeleteDBInstance` (SkipFinalSnapshot) |
| `runAzureSnapshotList/Take` | backups list / on-demand backup | ARM `.../flexibleServers/<n>/backups` GET, PUT (api 2024-08-01) |
| `runAzureRestoreDrill` | PITR to a throwaway server, delete | ARM PUT `createMode=PointInTimeRestore`, GET, DELETE |
| `runGcpSnapshotList/Take` | backupRuns list / insert | `sqladmin/v1 .../backupRuns` |
| `runGcpRestoreDrill` | resolve backup to a time, **clone** to throwaway, delete | `instances/<src>/clone`, `operations/<id>`, GET/DELETE instance |
| `planAwsRetarget`, `planAzureRetarget`, `planGcpRetarget` | design only: target (ec2-compose / vm-compose / compute-engine), price, five text steps. **No data moves** | none (provider plugin `designTarget`) |

**Callers:** none found outside `agents/src/{aws,azure,gcp}/index.ts` re-exports and tests. No
`cli/src` or `mcp-server/src` call to any `runAws*/runAzure*/runGcp*` or `plan*Retarget`.

**Defects seen while reading (matter if these get wired; from code, not run):**
- AWS drill: defaults to 12 polls x 500 ms (~6 s) for both "available" and delete
  (`aws/src/connector.ts` l.224, l.627, l.689); no caller sets `maxPollAttempts`. A real restore
  would report unverified and could leave the instance behind.
- AWS drill passes no security group unless the caller does, so the VPC default group is used.
- Azure drill: 60 x 5 s (~5 min); sends no SKU and no private DNS zone, delegated subnet only if passed.
- GCP drill: 180 x 15 s (~45 min). Its backup "take" returns the description as the id, not the run id.

## 1. Managed database restore

| | AWS RDS | Azure Flexible Server | Cloud SQL |
|---|---|---|---|
| Restore a snapshot | **Always a new instance** [A1] | **Always a new server** (restore = PITR or a full backup) [Z1][Z2] | **Same instance (overwrites), another existing one, or new** [G1] |
| PITR | new instance [A2] | new server [Z1][Z2] | **always a new instance** [G2] |
| In place | no; documented route is rename the old, restore under the old name [A3][A4] | no [Z1] | yes for backup restore; replicas must be deleted first; current data and PITR logs overwritten, existing backups kept [G1] |
| PITR window | retention 0-35 days; API/CLI default 1, console 7 [A5] | PostgreSQL 7-35 days, default 7 [Z1]; MySQL 1-35, default 7 [Z2] | log retention set per instance; limits not found |
| Freshness | logs uploaded every 5 min; see `LatestRestorableTime` [A2] | PostgreSQL RPO up to 5 min [Z1]; MySQL logs every 5 min [Z2] | not found |

**Not carried over**

AWS [A1][A2][A3]:
- Parameter group and option group: **default** unless named. VPC, subnet group, security group:
  **defaults** unless named. Publicly accessible: set it explicitly.
- Deletion protection: off unless asked. Backup retention: inherited from the source/snapshot [A5].
- Class defaults to the source's; Single-AZ by default.
- Master password: data comes from the snapshot, so users and passwords are as they were then
  (inference). `ManageMasterUserPassword` on restore is **Oracle only** [A3][A6]; for postgres/mysql
  turn it on with a modify afterwards. Deleting the old instance deletes its managed secret [A6].
- Snapshot restore loads lazily (slow first reads) [A1].

Azure [Z1][Z2]:
- PostgreSQL: copies tier, vCores, storage, retention, redundancy. **Server parameters, firewall
  rules, private endpoints, HA, replicas not applied**; check logins. Private stays private (same
  or other VNet), public stays public.
- MySQL: also inherits tags, VNet and firewall; HA off; `time_zone` resets.
- The new server has a new name, so a new host name; PostgreSQL offers virtual endpoints (for
  replicas) to keep a stable one.
- **Deleting a server deletes its backups** [Z1][Z2] (deleted-server recovery: MySQL 5 days [Z2];
  PostgreSQL has a documented procedure, window not fetched).
- Whether the Entra admin assignment is copied: not found.

Google [G1][G3][G4]:
- Restore to new: settings, databases and users copied; **flags not copied** (OpsCrew sets the IAM
  auth flag, so it must be set again); **backup configuration resets to defaults**; sending network
  options replaces the whole `ipConfiguration` (sslMode can reset); same database version needed.
- Clone: copies flags, connectivity, tier, storage and **users with passwords**; not manual backups
  or replicas; gets a new IP [G4].
- A deleted instance's name may be unusable for up to a week [T5]. Backups outlive the instance [G5].

## 2. How Terraform/OpenTofu state follows

| | Restore at creation | Forces replacement? | Notes |
|---|---|---|---|
| AWS `aws_db_instance` | `snapshot_identifier`; `restore_to_point_in_time{}` | **both ForceNew** (provider source [T1s]) | changing `identifier` **renames in place** (`NewDBInstanceIdentifier`, source [T1s]); resource id is `DbiResourceId` |
| Azure pg / mysql | `create_mode = "PointInTimeRestore"`, `source_server_id`, `point_in_time_restore_time_in_utc` | source and time force a new server [T2][T3]; `create_mode` too for MySQL [T3], pg page does not say | name cannot change in place |
| Google `google_sql_database_instance` | `clone{source_instance_name, point_in_time}`; `restore_backup_context{backup_run_id}` | `clone` has no ForceNew in source; used at create only (inference) [T5s] | docs: restore via Terraform is "imperative ... not recommended" [T5] |

Consequences (inference unless cited):
- **Never put `snapshot_identifier` (or the Azure restore arguments) in the app's HCL for an
  existing instance**: adding it, or later removing it, plans a replacement, which destroys the live
  database. For AWS, if an instance was created from a snapshot, keep the argument or
  `ignore_changes` it.
- AWS swap: (1) rename old to `...-old` (API), (2) restore under the original identifier, naming
  subnet group, SG, parameter group, `PubliclyAccessible=false`, (3) state still tracks the **old**
  one (tracked by `DbiResourceId`), so drop it and import the new one under `aws_db_instance.app`,
  (4) plan must show no replacement; it re-enables the managed password and deletion protection.
  A plain `apply` between 1 and 3 would try to rename the old one back.
- Azure swap: new server name, so the HCL name changes too; the dependent resources (Entra admin,
  any databases) must move to the new server; write the new FQDN into `DATABASE_URL`.
- Google: in-place backup restore needs **no state change**. PITR/clone gives a new name, so
  `removed` + `import` (plus `google_sql_database`, `google_sql_user` under the new instance).

**Blocks and versions**

| Block | Terraform | OpenTofu |
|---|---|---|
| `moved` | 1.1 [H1] | present since the fork (inference) |
| `import` | 1.5 [H1]; `for_each` 1.7 [H2] | 1.6 first release (inference; page gives no version [O1]); `for_each` 1.7 [O3] |
| `removed` with `lifecycle { destroy = false }` | 1.7 [H1][H3] | 1.7 [O2][O3] |

OpsCrew's HCL says `required_version = ">= 1.6.0"`: using `removed` needs 1.7. `removed.from`
takes no instance key [O2]; `import` only acts if nothing is tracked at `to` [O1], so the old object
must be removed from state first. `terraform|tofu state rm` + `import` commands are the imperative
equivalent; `aws_db_instance` imports by identifier [T1].

## 3. Logical dump and restore into the existing database

Keeps the instance, its address and the state; no Terraform change (inference).

| | Runner inside the private network | Time limit |
|---|---|---|
| AWS | ECS standalone task (`RunTask`, awsvpc) [A7]. OpsCrew already has a cluster only on ECS presets; on ec2-compose the EC2 host itself reaches RDS; Lightsail/Lambda presets have no such runner (inference) | no task time limit documented on the page (inference: none) |
| Azure | Container Apps job, manual trigger, same environment so same VNet [Z3] | `replicaTimeout` seconds (examples 1800); maximum not found; platform maintenance can interrupt long replicas, set retries [Z3] |
| Google | Cloud Run job with VPC access (egress setting as the service already has) | task timeout default 10 min, max 168 h, per attempt [G6] |

Notes: none of these need the database opened. App Service (Azure) has no job facility of its own
(inference). Dump files need somewhere to go (bucket with the job's identity) (inference).
A dump cannot go back in time: it restores only what was dumped, so it is not PITR.

**Documented limits**
- AWS PostgreSQL: the guide uses pg_dump/psql/pg_restore with the master user; a plain dump loads
  into the same database name [A8]. `rds_superuser` is not a real superuser (not fetched).
- AWS snapshots may not restore unlogged PostgreSQL tables [A9].
- Azure PostgreSQL: one database per pg_dump; roles need `pg_dumpall -r --no-role-passwords`; remove
  superuser-only attributes and `azure_*` roles [Z4]; **extensions must first be in
  `azure.extensions`** [Z5]; client tools same or newer major version [Z4].
- Azure MySQL: InnoDB only; same major version; no `mysql_upgrade`; mysqldump/mysql documented [Z6].
- Cloud SQL PostgreSQL: dump must have **no ownership changes** (`--no-owner`); `--no-acl` if it
  grants SUPERUSER membership; drop unsupported extension, plpgsql and `COMMENT ON EXTENSION`
  lines; `pg_dumpall` cannot read `cloudsqladmin`; keep 25% free before a large export [G7].
- OpsCrew-specific (inference): the login is IAM/Entra on Azure and Google, so a job needs that
  identity (token as password) and ownership of existing objects matters for `DROP`/`--clean`. On
  AWS the job can read the master secret.
- RDS MySQL mysqldump page: the fetch returned no page body; **not verified**.

## 4. File storage

| | Built in | Restore to a moment |
|---|---|---|
| S3 (versioning on) | every overwrite/delete keeps versions; delete adds a marker; each version billed as a whole object [A10] | **no one-call restore on a bucket**: copy older versions / remove markers per object (inference). AWS Backup continuous backup gives PITR (up to 35 days per AWS Backup, figure not fetched); restore never overwrites or deletes existing objects in the source bucket, so restore into a new bucket [A11] |
| Azure Blob | nothing enabled by OpsCrew. Point-in-time restore needs soft delete + versioning + change feed; standard GPv2, block blobs only, no hierarchical namespace [Z7] | yes, **in place**, one call (`Restore Blob Ranges`); blocks access to the ranges; retention at least 1 day under soft delete's; deleted containers not restored [Z7] |
| GCS | soft delete default 7 days, 3-90 configurable, billed while kept [G8] | bulk restore of soft-deleted objects (filters); overwritten live objects become soft-deleted [G8]. Not a timestamp rollback: new objects stay (inference) |

To switch on: Azure needs `blob_properties` in HCL (versioning, delete retention, change feed,
restore policy) (inference). Server presets: files sit on the VM disk; EBS snapshots are
incremental (page body not returned; [A12] unverified), Azure/GCP disk snapshots not researched.

## 5. Deleting manual snapshots and scheduling

| | Delete | Terraform resource | Default retention | Limits | Cost |
|---|---|---|---|---|---|
| AWS | `DeleteDBSnapshot` (not fetched) | `aws_db_snapshot` [T6] | manual snapshots **never expire** [A9] | 100 manual DB instance snapshots per Region, adjustable; AWS Backup's don't count [A13] | backup storage per GiB-month, includes manual snapshots [A14]; **rate not found** (pricing page renders none) |
| Azure | any time; only the user deletes on-demand ones [Z1] | `azurerm_postgresql_flexible_server_backup` [T4]; MySQL one not found (404) | **follows the server's retention window** (PostgreSQL [Z1], MySQL [Z2]): not a long-term copy | PostgreSQL: 7 on-demand, **none on Burstable** [Z1] (OpsCrew's lean design is Burstable). MySQL: 50 [Z2] | free up to 100% of provisioned storage, then per GiB-month [Z1][Z2]; rate not found |
| Google | manual deletion (`backupRuns.delete`, not fetched) | `google_sql_backup_run` page fetch gave 404; **none confirmed** | on-demand kept **until deleted**, also after the instance is deleted [G5]; final backup 30 days [G5] | automated count 1-365 [G5] | per backup size, incremental [G5]; us-central1 $0.000109589/GiB-hour, ~$0.08/GiB-month [G9] |

Scheduling: AWS automated backups (1 window/day) or AWS Backup plans [A2]; Azure automated daily
(window not configurable for PostgreSQL [Z1]; MySQL 6/12/24 h, not Burstable [Z2]), longer keep via
Azure Backup vault (MySQL LTR paused [Z2]); Google automated hourly to monthly [G5].
OpsCrew's lean Azure design uses `B_Standard_B1ms` (`providers/azure/src/design.ts` l.170, l.196), so
`runAzureSnapshotTake` would be refused there (inference from [Z1]; not run).

## 6. Throwaway restore copy

| | Billing | Keep it unreachable |
|---|---|---|
| AWS | per second, **10 minute minimum**; storage and IOPS same; backup storage not per second [A14] | `PubliclyAccessible=false`, private subnet group, **a security group with no ingress** (not the default, not the app's) [A1] |
| Azure | **whole clock hours** for compute (search result of Microsoft pricing page [Z8]; verify) | private access only if the source is private [Z1]; delegated subnet; a subnet/NSG the app cannot reach (inference) |
| Google | per second while running [G9]; storage billed while it exists | no public IP (`ipv4_enabled=false`); a clone lands on the same private network, so the app's VPC can reach it (inference) |

Time matters more than price: a drill lasts restore time + delete, typically tens of minutes
(inference). ADR 0034 requires removal; poll until the API says gone.

## 7. Moving between a plain Linux server and the cloud

| | Database, documented tools | Files |
|---|---|---|
| AWS | pg_dump/psql/pg_restore [A8]; DMS homogeneous migrations (full load uses pg_dump/pg_restore; CDC logical replication) [M1] | `aws s3 sync` both directions [F1] |
| Azure | pg_dump/pg_restore [Z4]; mysqldump [Z6]; PostgreSQL migration service (pgcopydb, offline/online, runtime server for private sources) [M2] | `azcopy sync` both directions [F2] |
| Google | pg_dump with the flags above, both directions [G7]; Database Migration Service for self-managed PostgreSQL to Cloud SQL (needs replication setup) [M3] | `gcloud storage rsync --recursive` both directions [F3] |

The managed migration services only go **into** the managed database (inference; reverse direction
= dump). Out of the cloud: pg_dump/mysqldump from a job or host inside the network, then load on
the server. Azure: physical backups cannot be exported [Z1][Z2]. For a small app, dump + file sync
is enough and needs no extra paid service (inference). From a server outside, the database is
private, so the dump must travel through a bucket or the in-network runner (inference).

## 8. A move's dump through Azure Container Registry (2026-12-25)
Asked before building T10405's Azure part. Nothing here breaks the way that plan.md decided. Nothing
was tried on a real registry; what the documents leave open says so.

- **Token.** The user's Entra token becomes a registry refresh token at `POST /oauth2/exchange`, and
  that one an access token for a scope at `POST /oauth2/token` [R1]. A registry takes a token for
  Azure's management API as well as one for `https://containerregistry.azure.net`, unless its
  `azureADAuthenticationAsArmPolicy` is turned off, which is on by default [R2].
- **Scope.** `repository:<name>:<action>[,<action>]`, with `pull` for reading and `push` for writing
  [R3]. Azure's CLI also asks for `delete` in the same form [R4]. No page says whether a push works
  without `pull`; the example in [R1] asks for both. OpsCrew asks for `pull,push` on the one
  repository, whose only content is the encrypted dump.
- **Life.** [R1]'s example access token lives 75 minutes, and no page promises a time. `az acr login`'s
  token lives 3 hours [R5]. A slow upload needs a new token on its way.
- **Upload.** The registry has the OCI API: `POST /v2/<name>/blobs/uploads/`, `PATCH` with
  `Content-Range` to the address that each answer gives, `PUT ?digest=`, and `GET` of that address for
  how much it kept [R6][R7]. Chunks go in order. The largest layer is 195 GiB on Basic, a manifest
  4 MiB, and an identity gets 1,000 writes a minute [R8]. No page has a limit on a chunk's size or an
  upload's time. Microsoft's own client sends 4 MiB chunks [R9], so OpsCrew does too.
- **Download.** A blob's `GET` answers 307 to Azure's storage, and the registry's sign-in must not go
  along [R10].
- **Rights.** Pushing needs `AcrPush`, deleting `AcrDelete`, and both are in Owner and Contributor
  while the registry has "RBAC Registry Permissions" (inference from their wildcard; OpsCrew sets no
  other mode). A new role takes up to 10 minutes at the registry's token server [R10][R11].
- **Deleting a repository** deletes its manifests and every layer that no other image has. Azure stops
  billing at once and frees the space later [R12]. `DELETE /acr/v1/<name>` answers 202, or 404 without
  one [R6]. With the soft-delete policy (a preview, off by default, on every tier) it stays for 1 to 90
  days, is billed and can't be purged [R13]: what stays is encrypted, and its key is gone. No page
  says when a blob without a manifest goes, so OpsCrew deletes that one by its digest.
- **Cost.** Basic is $0.1666 a day, with 10 GiB in it; more is $0.10 per GB and month [R8][R14]. A
  dump that is there for an hour costs nothing worth naming.
- **Settings in the way.** None: the admin user is another way to sign in and stays off [R5]; the
  retention policy and content trust are for Premium [R8], and the retention policy only takes
  manifests without a tag.
- **IPv6.** A registry answers over IPv4 alone; dual stack is a Premium preview [R15]. An old server
  without IPv4 to the outside can't send. The same region is no problem any more.
- **The task's disk.** A Container Apps replica has 1 GiB of its own space at 0.25 vCPU, 4 at 1 and
  8 above 1, shared by its containers [R16]. An init container and the main one share an `EmptyDir`.
  Init containers get the managed identity only on the Consumption profile of an environment with
  workload profiles, which OpsCrew's are [R17]. So a load of a file runs with 2 vCPU and takes a dump
  of 7 GiB at most.
- **Encryption.** Both ends have Node.js in the image that OpsCrew already uses there
  (`node:24-alpine`), so one tool does it: AES-256-GCM from `node:crypto`. A cut or changed file fails
  its tag, and the plain file's SHA-256 is checked after it. PostgreSQL's image has no HTTPS client, and
  `openssl enc` has no authenticated mode.
- **The certificate before the switch: not confirmed.** The managed certificate needs an A or CNAME
  record to the app, also at each renewal, and takes "several minutes" [R18]. Its API has a `TXT`
  validation (`domainControlValidation`), but no page says that it issues one while the domain still
  leads elsewhere, nor under which name the record goes. So HTTPS is away for some minutes after the
  switch, and the domain is bound by a second approved plan.

## 9. Stopping an app at its cloud and starting it again

For a move away from a cloud (T10406) and `opscrew stop` / `start` there (#575, T11005). Read
2026-12-25. "Keeps" is what has to be noted before the stop to put the app back exactly.

| Compute | Stop | Start | Keeps | What the docs say |
| --- | --- | --- | --- | --- |
| ECS (Fargate, EC2) | Suspend the service's scaling (`RegisterScalableTarget`, `SuspendedState`, all three), then `UpdateService` with `desiredCount: 0` | `UpdateService` with the count, then the suspended state as it was | desired count, suspended state | A stopped task gets SIGTERM, and SIGKILL after 30 seconds [C1]. A suspended policy neither adds nor removes capacity, and policies and schedules stay [C2]. A worker is one more service, stopped the same way. |
| App Runner | `PauseService` | `ResumeService` | nothing | Capacity goes to zero; resuming runs the version from before, without a build, at the same address. No deployment or update while paused [C3]. Closed to new customers, and OpsCrew designs none. |
| Lambda | `PutFunctionConcurrency` with 0 | The number before, or `DeleteFunctionConcurrency` without one | the reserved concurrency, if any | "This stops your Event Function from processing any events until you remove the limit" [C4]. Queued asynchronous events are tried again for up to 6 hours [C5]. |
| Lightsail containers | `UpdateContainerService` with `isDisabled: true` | the same with `false` | nothing | `DISABLED`: "its active deployment and containers, if any, are shut down" [C6]. It is still billed [C7]. |
| Container Apps | `POST .../containerApps/{name}/stop` | `POST .../start` | nothing | A 202 is still going on; `runningStatus` says `Stopped` [C8]. Jobs have calls of their own. |
| App Service | `POST .../sites/{name}/stop` | `POST .../start` | nothing | The plan's machines are still billed [C9, C10]. |
| Cloud Run | `scaling.scalingMode: MANUAL`, `manualInstanceCount: 0` | the scaling before | the service's `scaling` | "Specify a value of 0 to disable the service"; requests in flight end, new ones fail. No new revision. Revisions with a traffic tag of their own aren't affected [C11]. |

Open, to check before each is built:
- Lambda: the page doesn't say what becomes of invocations that run while the limit goes to 0, so
  the stop waits for the function's timeout, which none outlasts (built).
- App Service: the page of the call doesn't say whether a WebJob goes on. OpsCrew makes none.
- Cloud Run: a revision with a tag would go on serving at the tag's own address.

**Reading one object of a bucket on Google Cloud.** A Credential Access Boundary takes an OAuth
access token down to a role on one bucket, with a condition on the object's name
(`resource.name == 'projects/_/buckets/<bucket>/objects/<object>'` [C14]); it is for Cloud Storage
only [C12]. `POST https://sts.googleapis.com/v1/token` makes it from a token with the scope
`cloud-platform`, with the role as `inRole:roles/storage.objectViewer` [C13]. It ends when the token
it came from does, and for a user's own sign-in the answer has no `expires_in` [C13]. The bucket
needs uniform bucket-level access, since conditions don't work without it [C15]; OpsCrew's has it.

**Reading a dump on Azure (built).** The way of section 8 turned round: the task's last container
pushes the encrypted file with a `pull,push` token of the user's for the move's repository alone, so
the task's identity gets no right to write there. The new server reads the blob with a `pull` token,
follows its redirect without that token, and decrypts as it reads. The tag at the end of the file
decides whether it is whole.

## What I could not find
- Price per GiB-month for RDS and Azure backup storage; Azure per-hour wording on a current page.
- Cloud SQL PITR freshness and log-retention range.
- Maximum `replicaTimeout` of Container Apps jobs; an explicit statement on ECS task duration.
- Whether Azure restore copies Entra admins; PostgreSQL deleted-server recovery window.
- OpenTofu version that introduced `import`; `DeleteDBSnapshot` / `backupRuns.delete` pages.
- Terraform resources for Cloud SQL on-demand backups and Azure MySQL backups (404).
- RDS MySQL import restrictions and EBS snapshot billing (pages returned no body).
- Scheduling APIs in detail (AWS Backup plan resources, Azure Backup vault resources) not fetched.

## Sources
- A1 https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_RestoreFromSnapshot.html
- A2 https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_PIT.html
- A3 https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_RestoreDBInstanceFromDBSnapshot.html
- A4 https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_RenameInstance.html
- A5 https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.BackupRetention.html
- A6 https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-secrets-manager.html
- A7 https://docs.aws.amazon.com/AmazonECS/latest/developerguide/standalone-tasks.html
- A8 https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Procedural.Importing.EC2.html
- A9 https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_CreateSnapshot.html
- A10 https://docs.aws.amazon.com/AmazonS3/latest/userguide/Versioning.html
- A11 https://docs.aws.amazon.com/aws-backup/latest/devguide/restoring-s3.html
- A12 https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ebs-snapshots.html
- A13 https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_Limits.html
- A14 https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/User_DBInstanceBilling.html
- Z1 https://learn.microsoft.com/en-us/azure/postgresql/backup-restore/concepts-backup-restore
- Z2 https://learn.microsoft.com/en-us/azure/mysql/flexible-server/concepts-backup-restore
- Z3 https://learn.microsoft.com/en-us/azure/container-apps/jobs
- Z4 https://learn.microsoft.com/en-us/azure/postgresql/migrate/how-to-migrate-using-dump-and-restore
- Z5 https://learn.microsoft.com/en-us/azure/postgresql/extensions/how-to-allow-extensions
- Z6 https://learn.microsoft.com/en-us/azure/mysql/flexible-server/concepts-migrate-dump-restore
- Z7 https://learn.microsoft.com/en-us/azure/storage/blobs/point-in-time-restore-overview
- Z8 https://azure.microsoft.com/en-ca/pricing/details/postgresql/flexible-server/
- G1 https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/restoring
- G2 https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/pitr
- G3 https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/restore
- G4 https://docs.cloud.google.com/sql/docs/postgres/clone-instance
- G5 https://docs.cloud.google.com/sql/docs/postgres/backup-recovery/backups
- G6 https://docs.cloud.google.com/run/docs/configuring/task-timeout
- G7 https://docs.cloud.google.com/sql/docs/postgres/import-export/import-export-dmp
- G8 https://docs.cloud.google.com/storage/docs/soft-delete
- G9 https://cloud.google.com/sql/pricing
- T1 https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/website/docs/r/db_instance.html.markdown
- T1s https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/internal/service/rds/instance.go
- T2 https://raw.githubusercontent.com/hashicorp/terraform-provider-azurerm/main/website/docs/r/postgresql_flexible_server.html.markdown
- T3 https://raw.githubusercontent.com/hashicorp/terraform-provider-azurerm/main/website/docs/r/mysql_flexible_server.html.markdown
- T4 https://raw.githubusercontent.com/hashicorp/terraform-provider-azurerm/main/website/docs/r/postgresql_flexible_server_backup.html.markdown
- T5 https://raw.githubusercontent.com/hashicorp/terraform-provider-google/main/website/docs/r/sql_database_instance.html.markdown
- T5s https://raw.githubusercontent.com/hashicorp/terraform-provider-google/main/google/services/sql/resource_sql_database_instance.go
- T6 https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/website/docs/r/db_snapshot.html.markdown
- H1 https://www.hashicorp.com/en/blog/terraform-1-7-adds-test-mocking-and-config-driven-remove
- H2 https://github.com/hashicorp/terraform/blob/v1.7/CHANGELOG.md
- H3 https://developer.hashicorp.com/terraform/language/block/removed
- O1 https://opentofu.org/docs/language/import/
- O2 https://opentofu.org/docs/language/resources/syntax/
- O3 https://opentofu.org/docs/v1.7/intro/whats-new/
- M1 https://docs.aws.amazon.com/dms/latest/userguide/dm-migrating-data-postgresql.html
- M2 https://learn.microsoft.com/en-us/azure/postgresql/migrate/migration-service/overview-migration-service-postgresql
- M3 https://docs.cloud.google.com/database-migration/docs/postgres/scenario-overview
- F1 https://docs.aws.amazon.com/cli/latest/reference/s3/sync.html
- F2 https://learn.microsoft.com/en-us/azure/storage/common/storage-use-azcopy-blobs-synchronize
- F3 https://docs.cloud.google.com/sdk/gcloud/reference/storage/rsync
- R1 https://azure.github.io/acr/AAD-OAuth.html
- R2 https://learn.microsoft.com/en-us/azure/container-registry/container-registry-disable-authentication-as-arm
- R3 https://distribution.github.io/distribution/spec/auth/scope/
- R4 https://github.com/Azure/azure-cli/blob/dev/src/azure-cli/azure/cli/command_modules/acr/_docker_utils.py
- R5 https://learn.microsoft.com/en-us/azure/container-registry/container-registry-authentication
- R6 https://github.com/Azure/azure-rest-api-specs/blob/main/specification/containerregistry/data-plane/Registry/routes.tsp
- R7 https://github.com/opencontainers/distribution-spec/blob/main/spec.md
- R8 https://learn.microsoft.com/en-us/azure/container-registry/container-registry-skus
- R9 https://github.com/Azure/azure-sdk-for-python/blob/main/sdk/containerregistry/azure-containerregistry/azure/containerregistry/_helpers.py
- R10 https://learn.microsoft.com/en-us/azure/container-registry/container-registry-faq
- R11 https://learn.microsoft.com/en-us/azure/container-registry/container-registry-rbac-built-in-roles-overview
- R12 https://learn.microsoft.com/en-us/azure/container-registry/container-registry-delete
- R13 https://learn.microsoft.com/en-us/azure/container-registry/container-registry-soft-delete-policy
- R14 https://prices.azure.com/api/retail/prices (serviceName "Container Registry", westeurope, read 2026-12-25)
- R15 https://learn.microsoft.com/en-us/azure/container-registry/container-registry-ipv6-dual-stack
- R16 https://learn.microsoft.com/en-us/azure/container-apps/storage-mounts
- R17 https://learn.microsoft.com/en-us/azure/container-apps/managed-identity
- R18 https://learn.microsoft.com/en-us/azure/container-apps/custom-domains-managed-certificates
- C1 https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_UpdateService.html
- C2 https://docs.aws.amazon.com/autoscaling/application/userguide/application-auto-scaling-suspend-resume-scaling.html
- C3 https://docs.aws.amazon.com/apprunner/latest/dg/manage-pause.html
- C4 https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html
- C5 https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-error-handling.html
- C6 https://docs.aws.amazon.com/lightsail/2016-11-28/api-reference/API_ContainerService.html
- C7 https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-container-services.html
- C8 https://learn.microsoft.com/en-us/rest/api/resource-manager/containerapps/container-apps/stop
- C9 https://learn.microsoft.com/en-us/rest/api/appservice/web-apps/stop
- C10 https://learn.microsoft.com/en-us/azure/app-service/overview-hosting-plans
- C11 https://docs.cloud.google.com/run/docs/configuring/services/manual-scaling
- C12 https://docs.cloud.google.com/iam/docs/downscoping-short-lived-credentials
- C13 https://docs.cloud.google.com/iam/docs/create-downscoped-short-lived-credentials
- C14 https://docs.cloud.google.com/iam/docs/conditions-resource-attributes
- C15 https://docs.cloud.google.com/storage/docs/uniform-bucket-level-access

C7, C9, H1, H2, Z8, M1-M3 come from search-result summaries or a page only partly read; recheck before quoting.
