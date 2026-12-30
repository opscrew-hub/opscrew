# Tasks: More services for apps on AWS (114)

Read `research.md`, `spec.md`, and `plan.md` first. Planned for `0.2.18`.

**Wave rule (non-negotiable):** Build strictly in wave order (Wave 1 → Wave 2 → Wave 3 → Wave 4).
Never expose a service in `design` / `requireAwsAppServices` until all six dimensions
(**connection**, **`rotate`**, **restore**, **drill**, **`destroy`**, and **price**) work and pass
tests in that wave. Tasks marked `(shared: …)` touch shared files listed in `plan.md` ("Shared
Files Requiring Lead Approval"), approved for all four waves on #697.

Read each version and price again when you build its wave, and keep the date read next to it. One pull
request per wave.

**Size:** S up to 200 changed lines, M up to 500, L up to 1,000, tests included.

- [x] T11400 `research.md`, `spec.md`, `plan.md`, and this file

---

## Wave 1: Database in a container on EC2 + EBS

Goal: ship `ec2-ebs-postgres`, `ec2-ebs-mysql`, and `ec2-ebs-mariadb` end-to-end (connection,
`rotate`, restore, drill, `destroy`, and whole-monthly-price comparison with endpoints included).

- [x] T11401 (shared: contracts, plan-schema) Wave 1 contracts, schema validation, and SecOps policies
  - **Owns:** `packages/contracts/src/managed-provider.ts`, `packages/plan-schema/src/aws.ts`,
    `packages/plan-schema/schemas/plan.schema.json`, `packages/secops/src/policies/aws.ts`,
    and their unit tests
  - **Reads:** `plan.md` D1 and Shared Files table; `spec.md` FR-11401–FR-11409
  - **Depends:** nothing (shared files approved on #697, 2026-12-27)
  - **Accept:** `AwsTargetSchema` validates EC2+EBS database config (`placement: "colocated" | "dedicated"`,
    `instanceType`, `storageGb >= 20`, `backupRetentionDays >= 1`) and refuses Fargate for
    databases. `ManagedCloudConnector` optional hooks stay backward-compatible for Azure and GCP.
    SecOps policies in `packages/secops/src/policies/aws.ts` fail closed when an `aws_ebs_volume`
    has `encrypted != true`, when `aws_security_group.db` opens any DB port to `0.0.0.0/0` or
    `::/0`, when a database machine has a public address, when a plan outside `destroy` would replace or
    delete that machine or its volume, or when EC2 `user_data` contains secret-shaped / password literals.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/contracts --filter=@opscrew/plan-schema --filter=@opscrew/secops`
  - **Effort:** high. **Size:** M.

- [x] T11402 Wave 1 EC2 + EBS container DB design, all-in price comparison (endpoints included), HCL, and connection
  - **Owns:** `packages/providers/aws/src/{pricing,design,overrides,app-services,ec2-db}.ts`,
    `packages/providers/aws/src/hcl/{index,ec2-db}.ts`,
    `packages/agents/src/aws/{design,provision}.ts`,
    `packages/agents/src/provision/managed-values.ts`, and their unit tests
  - **Reads:** `research.md` R1; `plan.md` D1; `spec.md` US1, FR-11404–FR-11409, SC-11402
  - **Depends:** T11401
  - **Accept:** `design` summary displays the **whole monthly price, VPC endpoints and public IPv4
    included**, comparing co-located separate EBS disk on `ec2-compose` (`+$1.60/mo`), dedicated
    EC2+EBS behind an existing NAT Gateway (`~$8.62–$9.37/mo`), dedicated EC2+EBS with SSM Interface
    Endpoints (`+$14.60–$21.90/mo`, shown as a cost trap and never offered), and RDS `db.t4g.micro`
    (`$14.00/mo`). Only the first two are placements; without either, `design` offers RDS and says why.
    Tests of the disk: a volume with a file system is never formatted, the volume is found and mounted by
    its ID on an NVMe instance also while a copy with the same UUID is attached, and a changed AMI or `user_data` doesn't replace the machine. HCL renders
    dedicated encrypted `gp3` EBS volume (data + WAL on one volume), `aws_dlm_lifecycle_policy`,
    zero-public-ingress DB SG, zero secrets in `user_data` or `.tfstate`, and `ec2-ebs:*` outputs.
    Post-apply sets final password (and ADR 0037 `app_owner`/`app_runtime` for PostgreSQL) over
    private admin channel and writes `DATABASE_URL` to secret store. Refused on `lightsail-containers`
    and `lambda-web`. Existing RDS plans render byte-identical HCL.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-aws && pnpm --filter @opscrew/agents exec vitest run src/aws src/provision`
  - **Effort:** xhigh. **Size:** L.

- [x] T11403 Wave 1 EC2 + EBS container DB `rotate`, snapshots, restore, and ADR 0034 drill
  - **Owns:** `packages/providers/aws/src/{connector,ec2-db-copy}.ts`,
    `packages/agents/src/rotate/cloud-database.ts`,
    `packages/agents/src/snapshot/{cloud,cloud-restore,cloud-drill,cloud-copy}.ts`,
    and their unit tests
  - **Reads:** `research.md` R1.3–R1.5; `plan.md` D1.5; `spec.md` FR-11410, SC-11401
  - **Depends:** T11402
  - **Accept:** `opscrew rotate database` updates passwords in-container without container restart or
    CLI-arg secret exposure (ADR 0037 roles for Postgres, `ALTER USER` for MySQL/MariaDB) and
    updates the secret store. `opscrew snapshot` / `list` / `delete` manage EBS snapshots via EC2
    APIs. `opscrew restore <id>` runs on the database's own machine (D1.5): free memory checked first with a
    clear refusal, a safety snapshot, a volume from `<id>`, a second container of the same image without
    any network, the copy into the live database, the check, and cleanup on every outcome (resumable if
    interrupted), without changing the live address or Terraform state. `opscrew restore --drill` does the
    same without the copy into the live database. `requireNoCopies` catches orphaned volumes and
    containers.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-aws && pnpm --filter @opscrew/agents exec vitest run src/rotate/cloud src/snapshot/cloud`
  - **Effort:** xhigh. **Size:** L.

- [x] T11404 Wave 1 EC2 + EBS container DB `destroy`, `status`, docs, and 6-dimension gate
  - **Owns:** `packages/agents/src/aws/operations.ts`, `packages/providers/aws/src/app-services.ts`
    (enable Wave 1 service IDs once gate passes), `packages/providers/aws/src/hcl.validate.test.ts`,
    `docs/guide/aws.md`, `docs/guide/snapshots.md`, and their unit tests
  - **Reads:** `research.md` R1.6; `plan.md` D1.5; `spec.md` FR-11401, FR-11410, SC-11401–SC-11404
  - **Depends:** T11403
  - **Accept:** `opscrew destroy` takes a final EBS snapshot by default (reporting ID + `$0.05/GB-mo`)
    or deletes data + tagged DLM snapshots under `--delete-data` + typed confirmation, stops the DB
    instance before detaching EBS volume, and warns clearly if any DLM snapshots remain outside
    state. `opscrew status` shows DB instance + EBS volume + DLM snapshot schedule. Dual-engine
    `tofu`/`terraform validate` passes. Wave 1 6-dimension gate test proves connection, `rotate`,
    restore, drill, `destroy`, and endpoint-inclusive price all pass before Wave 1 ships.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-aws --filter=@opscrew/agents && pnpm lint`
  - **Effort:** high. **Size:** M.

---

## Wave 2: Amazon SES

Goal: ship `ses-smtp` and `ses-api` end-to-end (out-of-band SigV4 SMTP connection & zero-secret
IAM role mode, Sandbox warning, DNS setup, zero-downtime dual-key `rotate email`, stateless N/A
restore/drill verification, shared-domain-safe `destroy`, and 2026 Essentials vs à-la-carte price).

- [x] T11405 (shared: contracts, plan-schema) Wave 2 contracts, schema validation, and SecOps policies
  - **Owns:** `packages/contracts/src/managed-provider.ts`, `packages/plan-schema/src/aws.ts`,
    `packages/plan-schema/schemas/plan.schema.json`, `packages/secops/src/policies/aws.ts`,
    and their unit tests
  - **Reads:** `research.md` R3; `plan.md` D2 and Shared Files table; `spec.md` FR-11402, FR-11411–FR-11414
  - **Depends:** Wave 1 merged (or stacked on T11404); shared files approved on #697
  - **Accept:** `ManagedCloudAppServices.email`, `readEmailStatus?`, and `emailSmtpKeys?` are added
    as optional contract members (Azure/GCP compile unchanged). `AwsTargetSchema` validates
    `components.email` (`ses-smtp` / `ses-api`, custom MAIL FROM subdomain) and rejects `ses-api` on
    `lightsail-containers`. SecOps policies fail closed if `aws_iam_access_key` appears anywhere in
    rendered HCL, or if an SES IAM policy grants wildcard actions/resources instead of scoping to
    the domain identity ARN.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/contracts --filter=@opscrew/plan-schema --filter=@opscrew/secops`
  - **Effort:** high. **Size:** M.

- [x] T11406 Wave 2 Amazon SES design, 2026 pricing, HCL, DNS, out-of-band SMTP credentials, and Sandbox warning
  - **Owns:** `packages/providers/aws/src/{pricing,design,overrides,ses-smtp,connector}.ts`,
    `packages/providers/aws/src/hcl/{index,ses}.ts`,
    `packages/agents/src/aws/{design,provision}.ts`,
    `packages/agents/src/provision/managed-values.ts`, and their unit tests
  - **Reads:** `research.md` R3.1–R3.2, R3.6; `plan.md` D2.1–D2.4, D2.8; `spec.md` US2, FR-11411–FR-11413
  - **Depends:** T11405
  - **Accept:** `design` offers `ses-smtp` (default) and `ses-api` when `email` is detected and no
    external mail provider is configured, priced at 2026 **Essentials** (`$0.16/1,000`, `$0/mo`
    base, noting `$0.10/1,000` à-la-carte and `$0` assumed EC2 free tier, no dedicated IP by
    default), with Sandbox warning. HCL renders `aws_sesv2_email_identity` (Easy DKIM 2048-bit),
    `aws_sesv2_email_identity_mail_from_attributes`, `aws_sesv2_configuration_set`, and either
    `aws_iam_user.ses_smtp` + least-privilege inline policy (`ses:SendRawEmail`, **never**
    `aws_iam_access_key`) or runtime IAM role policy (`ses-api`). Out-of-band SigV4 HMAC-SHA256
    derivation matches AWS's official test vector (`DATE="11111111"`, `SERVICE="ses"`,
    `MESSAGE="SendRawEmail"`, `VERSION=0x04`), registers secrets with redactor, and writes
    `SMTP_HOST`, `SMTP_PORT=587`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` to secret store. DNS writes
    3 DKIM CNAMEs (`proxied = false` on Cloudflare), 1 MAIL FROM MX, 1 SPF TXT, and optional
    non-destructive DMARC TXT (Route 53, Cloudflare, or manual instructions).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-aws && pnpm --filter @opscrew/agents exec vitest run src/aws src/provision`
  - **Effort:** xhigh. **Size:** L.

- [x] T11407 Wave 2 Amazon SES dual-key `rotate email`, `status`/`verify` Sandbox checks, stateless N/A drill isolation, and shared-domain-safe `destroy`
  - **Owns:** `packages/agents/src/rotate/{cloud,cloud-email}.ts`,
    `packages/agents/src/aws/operations.ts`, `packages/agents/src/snapshot/cloud-drill.ts`,
    `packages/cli/src/commands/rotate.ts`, and their unit tests
  - **Reads:** `research.md` R3.3–R3.5; `plan.md` D2.4–D2.7; `spec.md` FR-11413–FR-11414, SC-11401, SC-11403
  - **Depends:** T11406
  - **Accept:** `opscrew rotate email` performs a hash-approved, crash-resumable zero-downtime
    dual-key swap on `aws_iam_user.ses_smtp` (create key #2 → derive SigV4 password → store →
    deploy + health check → delete key #1; tested for failure at every step) and cleanly reports
    auto-rotation under `ses-api`. `status` and `verify` query `GetAccount` + `GetEmailIdentity`
    and clearly flag Sandbox mode, quota, and DKIM/MAIL FROM status. Database restore drills never
    receive production SES credentials, and restore/drill report SES as stateless N/A. `destroy`
    deletes out-of-band IAM access keys before `tofu destroy`, removes managed DNS records, and
    preserves any domain identity shared with another environment (non-prod defaults to
    `<env>.<domain>`).
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run src/rotate/cloud src/aws src/snapshot/cloud && pnpm --filter @opscrew/cli typecheck`
  - **Effort:** xhigh. **Size:** L.

- [x] T11408 Wave 2 Amazon SES docs and 6-dimension gate
  - **Owns:** `packages/providers/aws/src/app-services.ts` (enable Wave 2 service IDs once gate
    passes), `packages/providers/aws/src/hcl.validate.test.ts`, `docs/guide/aws.md`,
    `docs/guide/rotate.md`, and Wave 2 gate tests
  - **Reads:** `plan.md` D2; `spec.md` FR-11401, SC-11401, SC-11403–SC-11404
  - **Depends:** T11407
  - **Accept:** Dual-engine `tofu`/`terraform validate` passes for both `ses-smtp` and `ses-api`
    across Route 53 and Cloudflare DNS modes. Zero SMTP/IAM secrets appear in HCL, state, logs, or
    redacted errors. Guide documents Sandbox exit, DNS records, `rotate email`, and 2026 Essentials
    vs à-la-carte pricing. Wave 2 6-dimension gate passes.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-aws --filter=@opscrew/agents --filter=@opscrew/secops && pnpm lint`
  - **Effort:** medium. **Size:** S.

---

## Wave 3: Aurora Serverless v2 (PostgreSQL & MySQL)

Goal: ship `aurora-postgres-serverless-v2` and `aurora-mysql-serverless-v2` end-to-end (`0 ACU`
version/silent-blocker rules, writer-endpoint connection + ADR 0037 non-superuser PostgreSQL role,
`ModifyDBCluster` `rotate`, two-step cluster+instance restore & ADR 0034 drill, `destroy`, and
Standard vs I/O-Optimized pricing).

- [x] T11409 (shared: contracts, plan-schema) Wave 3 contracts, schema validation, and SecOps policies
  - **Owns:** `packages/contracts/src/managed-provider.ts`, `packages/plan-schema/src/aws.ts`,
    `packages/plan-schema/schemas/plan.schema.json`, `packages/secops/src/policies/aws.ts`,
    and their unit tests
  - **Reads:** `research.md` R2; `plan.md` D3 and Shared Files table; `spec.md` FR-11415–FR-11418
  - **Depends:** Wave 2 merged (or stacked on T11408); shared files approved on #697
  - **Accept:** `AwsTargetSchema` validates Aurora Serverless v2 fields (`minAcu`, `maxAcu`,
    `secondsUntilAutoPause` in `300..86400`, `backupRetentionDays` in `1..35` refusing `0`,
    `storageType: "standard" | "aurora-iopt1"`) and rejects `minAcu === 0` for incompatible engine
    versions (`< 16.3`/`15.7`/`14.12`/`13.15` PG; `< 3.08.0` MySQL). SecOps policies enforce
    `storage_encrypted = true` on `aws_rds_cluster`, `publicly_accessible = false` on
    `aws_rds_cluster_instance`, cluster parameter group TLS (`rds.force_ssl` /
    `require_secure_transport`), and zero plaintext `master_password` in HCL.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/contracts --filter=@opscrew/plan-schema --filter=@opscrew/secops`
  - **Effort:** high. **Size:** M.

- [x] T11410 Wave 3 Aurora Serverless v2 design, Standard vs I/O-Optimized pricing, HCL, and connection + ADR 0037 role
  - **Owns:** `packages/providers/aws/src/{pricing,design,overrides,app-services}.ts`,
    `packages/providers/aws/src/hcl/{index,aurora}.ts`,
    `packages/agents/src/aws/{design,provision}.ts`,
    `packages/agents/src/provision/managed-values.ts`, and their unit tests
  - **Reads:** `research.md` R2.1–R2.2, R2.7; `plan.md` D3.1–D3.3, D3.5; `spec.md` US3, FR-11415–FR-11417
  - **Depends:** T11409
  - **Accept:** Offered as opt-in (`--set database.service=aurora-postgres-serverless-v2|aurora-mysql-serverless-v2`)
    and priced alternative (never silent default for steady small `lean`/`balanced` apps). Pricing
    shows Standard vs I/O-Optimized (`$0.12`/`$0.16` ACU-hr, `$0.10`/`$0.225` GB-mo, `$0.20`/1M I/O
    vs `$0`) for both `0 ACU` idle-day and `0.5 ACU` always-on floors vs RDS `$14.00/mo`. Emits
    explicit `0 ACU` resume-latency and silent-blocker warnings (idle pools, DB health checks, RDS
    Proxy, logical/binlog replication, Global DB, Zero-ETL, Babelfish, skipped `pg_cron`/events).
    HCL renders `aws_rds_cluster`, `aws_rds_cluster_instance` (`db.serverless`, private), and
    `aws_rds_cluster_parameter_group` (TLS enforced), exporting writer `endpoint` and `aurora:*`
    identifier. Post-apply sets password via `ModifyDBCluster` (zero password in `.tfstate`) and
    provisions ADR 0037 `app_owner`/`app_runtime` non-superuser PostgreSQL roles. Refused on
    `lightsail-containers` and `lambda-web`.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-aws && pnpm --filter @opscrew/agents exec vitest run src/aws src/provision`
  - **Effort:** xhigh. **Size:** L.

- [x] T11411 Wave 3 Aurora Serverless v2 `rotate`, two-step cluster snapshot/PITR restore, and ADR 0034 drill
  - **Owns:** `packages/providers/aws/src/{connector,aurora-copy}.ts`,
    `packages/agents/src/rotate/cloud-database.ts`,
    `packages/agents/src/snapshot/{cloud,cloud-restore,cloud-drill,cloud-copy}.ts`,
    and their unit tests
  - **Reads:** `research.md` R2.3–R2.5; `plan.md` D3.4; `spec.md` FR-11418, SC-11401
  - **Depends:** T11410
  - **Accept:** `opscrew rotate database` calls `ModifyDBCluster` (never `ModifyDBInstance`), rotates
    ADR 0037 roles for PostgreSQL, notes `0 ACU` wake-up, and updates the secret store. Snapshots
    use `CreateDBClusterSnapshot` / `DescribeDBClusterSnapshots` / `DeleteDBClusterSnapshot`. Both
    `opscrew restore <id>` (cluster snapshot and PITR) and `opscrew restore --drill` execute the
    two-step sequence: `RestoreDBClusterFromSnapshot`/`RestoreDBClusterToPointInTime` (passing
    subnet group, isolated SG, `ServerlessV2ScalingConfiguration` `0.5..2 ACU`,
    `DeletionProtection=false`) → wait `available` → `CreateDBInstance(db.serverless, PubliclyAccessible=false)`
    → wait `available` → run in-VPC ECS data task (`check` or `copy` into live cluster keeping
    live endpoint/state untouched) → **`DeleteDBInstance` first → `DeleteDBCluster` second**.
    Tests fail at every intermediate step (including between instance create and cluster delete)
    and prove clean resume and zero leaked throwaway clusters/instances.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-aws && pnpm --filter @opscrew/agents exec vitest run src/rotate/cloud src/snapshot/cloud`
  - **Effort:** xhigh. **Size:** L.

- [x] T11412 Wave 3 Aurora Serverless v2 `destroy`, `status`, docs, and 6-dimension gate
  - **Owns:** `packages/agents/src/aws/operations.ts`, `packages/providers/aws/src/app-services.ts`
    (enable Wave 3 service IDs once gate passes), `packages/providers/aws/src/hcl.validate.test.ts`,
    `docs/guide/aws.md`, `docs/guide/snapshots.md`, and Wave 3 gate tests
  - **Reads:** `research.md` R2.6; `plan.md` D3.4; `spec.md` FR-11401, FR-11418, SC-11401, SC-11404
  - **Depends:** T11411
  - **Accept:** `destroy` handles `deletion_protection` on `production-ha`, final cluster snapshot
    warning (`$0.021/GB-mo`) vs `--delete-data`, `requireNoCopies` for unfinished Aurora throwaway
    clusters, and ordered instance-before-cluster removal. `status` reports cluster status, ACU
    bounds, and storage mode. Dual-engine `tofu`/`terraform validate` passes. Wave 3 6-dimension
    gate passes.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-aws --filter=@opscrew/agents && pnpm lint`
  - **Effort:** high. **Size:** M.

---

## Wave 4: MongoDB on AWS

Goal: ship genuine MongoDB on AWS end-to-end — `ec2-ebs-mongodb` (single-account AWS `lean`
default reusing Wave 1's container-DB host) and `mongodb-atlas-aws` (`M10+` managed Multi-AZ with
VPC Peering / PrivateLink and out-of-band Atlas Admin API users) — with MongoDB data-task scripts,
`rotate`, restore, drill, `destroy`, and price. Keyspaces remains excluded.

Settled on 2026-12-27 (`plan.md` D4.1): EC2 with its own disk plus Atlas `M10+`, no DocumentDB, and Atlas
only after an explicit `--set`.

- [x] T11413 (shared: contracts, plan-schema) Wave 4 contracts, schema validation, SecOps policies, and MongoDB data-task scripts
  - **Owns:** `packages/contracts/src/managed-provider.ts`, `packages/plan-schema/src/aws.ts`,
    `packages/plan-schema/schemas/plan.schema.json`, `packages/secops/src/policies/aws.ts`,
    `packages/iac-templates/src/data-task/{index,mongodb}.ts`,
    `packages/iac-templates/src/data-task/mongodb.docker.test.ts`, and their unit tests
  - **Reads:** `research.md` R4; `plan.md` D4 and Shared Files table; `spec.md` FR-11419–FR-11422, SC-11405
  - **Depends:** Wave 3 merged (or stacked on T11412); shared files approved on #697
  - **Accept:** `ManagedCloudAppServices.database.engine` supports `"mongodb"`. `AwsTargetSchema`
    validates `ec2-ebs-mongodb` and `mongodb-atlas-aws` (refusing `M0`/`Flex` when
    `guardrails.privateDatabase = true`, validating `M10+`, `privateLink`, `iamAuth`). SecOps
    policies fail closed if `mongodbatlas_database_user` with `password` appears in HCL or if an
    Atlas IP access list opens `0.0.0.0/0` under `privateDatabase = true`. Atlas OAuth Service
    Account secret patterns are registered with the redactor. `data-task/mongodb.ts` implements
    `check`, `copy`, `dump`, and `load` (digest-pinned MongoDB `8.0` image, count-only redacted
    output) and passes `mongodb.docker.test.ts` against real MongoDB containers (`OPSCREW_DOCKER_TESTS=1`).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/contracts --filter=@opscrew/plan-schema --filter=@opscrew/secops --filter=@opscrew/iac-templates`
  - **Effort:** xhigh. **Size:** L.

- [x] T11414 Wave 4 MongoDB on AWS design, pricing, HCL (`ec2-ebs-mongodb` + Atlas `M10+`), and out-of-band connection
  - **Owns:** `packages/providers/aws/src/{pricing,design,overrides,atlas,connector}.ts`,
    `packages/providers/aws/src/hcl/{index,ec2-db,atlas}.ts`,
    `packages/agents/src/aws/{design,provision}.ts`,
    `packages/agents/src/provision/managed-values.ts`, and their unit tests
  - **Reads:** `research.md` R4.1, R4.3; `plan.md` D4.1–D4.2; `spec.md` US4, FR-11419–FR-11420, FR-11422
  - **Depends:** T11413
  - **Accept:** `design` picks `ec2-ebs-mongodb` where one of Wave 1's placements is possible (with Wave 1's
    whole-price comparison) and shows `mongodb-atlas-aws` (`M10`, `$56.94/mo` + VPC Peering `$0` vs
    PrivateLink `+$14.60/mo`) beside it. No profile picks Atlas without an explicit `--set`, and without a
    placement or a choice `design` stops and says what each needs.
    Public-only Flex and M0 are refused. Atlas HCL pins `mongodb/mongodbatlas ~> 2.0` **only** when
    `mongodb-atlas-aws` is selected (non-Atlas plans stay byte-identical), renders project,
    `mongodbatlas_advanced_cluster` (`backup_enabled = true`, `pit_enabled = true`), and VPC
    Peering / PrivateLink wiring — **never** `mongodbatlas_database_user`. `atlas.ts` authenticates
    with OAuth 2.0 Service Account env vars, creates the SCRAM-SHA-256 user out-of-band (or wires
    `MONGODB-AWS` IAM auth), and writes `MONGODB_URI` to the AWS secret store. `ec2-ebs-mongodb`
    reuses Wave 1's container-DB host with MongoDB `8.0`. Private VPC computes only (`lightsail-containers`
    and `lambda-web` refused). `cassandra` continues to refuse Keyspaces with a clear message.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-aws && pnpm --filter @opscrew/agents exec vitest run src/aws src/provision`
  - **Effort:** xhigh. **Size:** L.

- [x] T11415 Wave 4 MongoDB on AWS `rotate`, restore, and ADR 0034 drill (both `ec2-ebs-mongodb` and Atlas `M10+`)
  - **Owns:** `packages/providers/aws/src/{atlas,atlas-copy,ec2-db-copy,connector}.ts`,
    `packages/agents/src/rotate/cloud-database.ts`,
    `packages/agents/src/snapshot/{cloud,cloud-restore,cloud-drill,cloud-copy}.ts`,
    and their unit tests
  - **Reads:** `research.md` R4.1.2–R4.1.4; `plan.md` D4.4; `spec.md` FR-11421, SC-11401
  - **Depends:** T11414
  - **Accept:** `opscrew rotate database` rotates `ec2-ebs-mongodb` via in-container `db.updateUser`
    and `mongodb-atlas-aws` via out-of-band Atlas Admin API dual-user swap (`opscrew_a`/`opscrew_b`,
    zero downtime; or reports auto-rotation under `MONGODB-AWS` IAM auth), updating `MONGODB_URI`
    in the secret store. `ec2-ebs-mongodb` restores and drills as T11403 does, on the database's own machine.
    An Atlas restore's or drill's approval names the throwaway `M10` and its cost. `mongodb-atlas-aws` supports on-demand Cloud Backup
    snapshots, restore (snapshot & PITR), and ADR 0034 drill via an isolated throwaway `M10`
    cluster (empty public IP list, private peering/PrivateLink only, `~$0.08` per drill) verified
    by the in-VPC MongoDB data task and deleted on every outcome (with failure-recovery tests at
    every step).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-aws && pnpm --filter @opscrew/agents exec vitest run src/rotate/cloud src/snapshot/cloud`
  - **Effort:** xhigh. **Size:** L.

- [x] T11416 Wave 4 MongoDB on AWS `destroy`, `status`, docs, and 6-dimension gate
  - **Owns:** `packages/agents/src/aws/operations.ts`, `packages/providers/aws/src/app-services.ts`
    (enable Wave 4 service IDs once gate passes), `packages/providers/aws/src/hcl.validate.test.ts`,
    `docs/guide/aws.md`, `docs/guide/snapshots.md`, `docs/guide/rotate.md`,
    `docs/e2e-coverage.md`, and Wave 4 gate tests
  - **Reads:** `research.md` R4.1.5, R5.3; `plan.md` D4.4; `spec.md` FR-11401, FR-11421–FR-11422, SC-11401–SC-11406
  - **Depends:** T11415
  - **Accept:** `destroy` cleanly tears down Atlas PrivateLink / VPC Peering → cluster (respecting
    termination protection on `production-ha`) → project, warns about backup retention / final S3
    export (`$0.125/GB`) before deletion, checks `requireNoCopies` for unfinished throwaway
    clusters, and tears down `ec2-ebs-mongodb` cleanly. `status` reports live cluster / host state.
    Dual-engine `tofu`/`terraform validate` passes. `docs/e2e-coverage.md` records the live test
    checklists for all four waves. Explicit test confirms Amazon Keyspaces remains refused. Wave 4
    6-dimension gate passes and `pnpm check` is green across the workspace.
  - **Verify:** `pnpm check`
  - **Effort:** high. **Size:** M.

---

## Later (Live Cloud Tests — After Release, Does NOT Hold Up `0.2.18`)

- [ ] T11417 (**later**, founder, after the release) Live AWS & MongoDB Atlas end-to-end verification (`docs/e2e-coverage.md`)
  - **Owns:** `docs/e2e-coverage.md` (recording live pass dates/results)
  - **Reads:** `research.md` §R5.3 ("Unconfirmed / Needs Verification Before Implementation"); `plan.md` ("Not Tested Before the Release")
  - **Depends:** `0.2.18` released (does **not** block release)
  - **Accept:** Live verification with real AWS and MongoDB Atlas credentials (`OPSCREW_E2E_AWS=1`,
    `OPSCREW_E2E_ATLAS=1`) and full teardown covering:
    1. **Wave 1 (EC2+EBS):** Provision Postgres on `ec2-compose` (co-located disk) and `ecs-fargate`
       (a machine of its own behind a NAT Gateway), run `rotate database`, `snapshot`, `restore`,
       `restore --drill`, `destroy`; also confirm the volume is found by its ID after a reboot and the
       `t4g` Unlimited CPU credit surplus SKU rate.
    2. **Wave 2 (SES):** Provision `ses-smtp` (Cloudflare `proxied = false` & Route 53) and
       `ses-api`, verify `GetAccount` Sandbox banner and `GetEmailIdentity` DKIM/MAIL FROM green,
       send to `success@simulator.amazonses.com`, run dual-key `rotate email`, verify shared-domain
       protection on staging `destroy`.
    3. **Wave 3 (Aurora Serverless v2):** Provision `aurora-postgres-serverless-v2` with `minAcu=0`
       (`secondsUntilAutoPause=300`), confirm pause to `0 ACU` and resume latency (~15 s), run
       `ModifyDBCluster` rotation, two-step cluster snapshot restore + drill, check minimum billing
       duration (1 min vs 10 min), and `destroy`.
    4. **Wave 4 (MongoDB on AWS):** Provision `ec2-ebs-mongodb` and `mongodb-atlas-aws` (`M10` VPC
       Peering & PrivateLink), confirm live Atlas Cloud Backup per-GB rate, run out-of-band SCRAM
       rotation, restore, throwaway `M10` drill, and full teardown with zero leftover resources.
  - **Verify:** Manual live run recorded in `docs/e2e-coverage.md`
  - **Effort:** high. **Size:** S.
