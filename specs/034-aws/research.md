# Research: AWS Managed-Services Target (Feature 034)

**Date:** 2026-11-26 | **Issue:** `#42` | **Scope:** Research only (no code) preparing OpsCrew's AWS managed-services design (034).  
**Reference region for all prices:** US East (N. Virginia), `us-east-1` (On-Demand Linux, 730 hours/month unless stated otherwise).  
**Honesty rule:** Every figure below cites the official documentation, pricing page, or release artifact checked on **2026-11-26**. Any detail not directly confirmed in an official source is explicitly marked **unverified**.

---

## R1. Compute for a Web App

### Summary comparison (small app in `us-east-1`, 1 region)

| Option | Status (2026-11) | Small-app monthly estimate (`us-east-1`) | Cold starts | Key limits & fit for OpsCrew |
|---|---|---|---|---|
| **Amazon Lightsail Containers** | Active | **$7/mo** (Nano: 0.25 vCPU, 512 MB RAM, 500 GB transfer) or **$10/mo** (Micro: 0.25 vCPU, 1 GB RAM) — flat cap, includes a built-in load-balanced HTTPS endpoint & transfer (distinct from Lightsail's standalone $18/mo instance load balancer) | None (always on) | Best **lean** flat-rate option for a single container web app with predictable billing and zero ALB/NAT/IPv4 surprises. Limited VPC peering / no Fargate-style sidecars or fine-grained IAM task roles. |
| **EC2 + Compose** | Active | **~$3.80/mo** (`t4g.nano` 0.5 GB) or **~$6.13/mo** (`t4g.micro` 1 GB) + **~$1.60/mo** (20 GB gp3) + **$3.65/mo** (1 public IPv4) ≈ **$11.40/mo** | None (always on) | Plugs straight into OpsCrew's existing VPS/Compose seam and enables `retarget --to aws`. Single-server scaling ceiling. |
| **Amazon ECS on Fargate** (and **ECS Express Mode**) | Active (**Express Mode** is AWS's replacement for App Runner) | **0.25 vCPU / 0.5 GB Linux x86:** `$0.04048 × 0.25 + $0.004445 × 0.5` = `$0.01234/hr` ≈ **$9.01/mo** compute (Arm/Graviton ~20% cheaper) **+ ALB** (`$16.43/mo` base + LCU) **+ public IPv4** (`$3.65/mo`/task or ALB IPs) ≈ **$29–$35/mo** solo; shared ALB amortizes across services | ~20–60 s on scale-out; none while 1 task stays warm | Best **balanced / production-HA** choice for web + background workers + zero-downtime rolling deploys + private VPC networking + full IAM task roles. **ECS Express Mode** (`aws_ecs_express_gateway_service`) provisions ALB, target groups, security groups, and auto-scaling automatically (including shared ALB reuse). |
| **AWS Lambda Web Functions** (announced **October 2026**) | **Active (new)** — announcement lists **Node.js only, in 5 regions** | **$0.30 / 1M requests** + **active CPU** (`~$0.0000276944/vCPU-s` on Arm, 1 ms increments; **zero CPU charge while waiting on DB/IO**) + **memory lifetime** (**`$0.0000036667/GB-s`** while warm) — **$0 to a few dollars/mo** for low/spiky traffic | Multi-concurrency per warm execution environment (`128 concurrent requests per microVM` is **unverified**) | **Real option for stateless HTTP/SSR/AI-streaming web apps** (standard Node.js HTTP server listening on a port, zero event-handler rewrite; specific Next.js/Hono framework coverage, Firecracker microVM detail, CloudFront OAC origin integration, VPC attachment, and ECR container packaging are **unverified** on the cited pages). Not for long-running background workers or sticky WebSockets. |
| **AWS App Runner** | **Maintenance mode — closed to new customers on 2026-04-30** | Idle floor: `$0.007/GB-hr` (`$5.11/mo` for 1 GB warm); Active: `$0.064/vCPU-hr` + `$0.007/GB-hr`; + `$1/mo` auto-deploy pipeline | Sub-second from provisioned warm instance (never scales strictly to 0 by default) | **Do not recommend for new AWS accounts.** AWS closed App Runner to new customers on **2026-04-30** and officially recommends **Amazon ECS Express Mode** (or **Lambda Web Functions**) instead. Keep only as legacy/import awareness if a user already has an existing App Runner account. |

### Deep dive: AWS Lambda Web Functions (October 2026)

- **Official announcement:** `https://aws.amazon.com/about-aws/whats-new/2026/10/aws-lambda-web-functions/` (verified HTTP 200 on 2026-11-26; traditional Lambda functions were renamed **Lambda Event Functions**). The announcement lists **Node.js** support in **5 regions**.
- **Why it matters for OpsCrew:** Previously, Lambda required rewriting an app into event handlers or adding an adapter layer (like Lambda Web Adapter). **Lambda Web Functions** run standard Node.js HTTP servers listening on a port and bill **active CPU only** (waiting on PostgreSQL, Valkey, or upstream APIs does not accrue CPU charges) plus memory lifetime at **`$0.0000036667/GB-s`** and **$0.30 / 1M requests**.
- **Unverified claims to confirm before 034's build:** The following details were not directly confirmed on the cited announcement/pricing pages and are marked **unverified**: `up to 128 concurrent requests per microVM`, Firecracker microVM internals, **CloudFront Origin Access Control (OAC)** origin integration, **VPC attachment**, ECR container image packaging, and specific framework listings (**Next.js**, **Hono**). Exact idle timeout duration before scale-to-zero and exact x86 vs Arm rate tables across every region are also **unverified** and should be read from the AWS docs and Pricing API during 034's build.
- **Architectural recommendation for OpsCrew 034:**
  - **Lean preset (single web app, no workers):** offer **Lambda Web Functions** (spiky/low-traffic Node.js HTTP apps in supported regions) or **Lightsail Containers** (`$7–$10/mo` flat cap) or **EC2 + Compose** (`~$11/mo`, supports `retarget`).
  - **Balanced / Production-HA preset (web + workers, steady load, private DB):** **Amazon ECS on Fargate** (preferring **ECS Express Mode** for simple stateless web services without hand-rolled ALB boilerplate, or standard ECS Service + shared ALB when pairing web + workers).
  - **Skip App Runner** as a default choice because new AWS accounts cannot create App Runner services as of 2026-04-30.

### Citations (R1)
- AWS Lambda Web Functions announcement (2026-10): https://aws.amazon.com/about-aws/whats-new/2026/10/aws-lambda-web-functions/ (checked 2026-11-26)
- AWS Lambda pricing & quotas: https://aws.amazon.com/lambda/pricing/ and https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html (checked 2026-11-26)
- Amazon ECS Fargate pricing: https://aws.amazon.com/fargate/pricing/ (checked 2026-11-26)
- Amazon ECS Express Mode documentation: https://docs.aws.amazon.com/AmazonECS/latest/developerguide/express-service-overview.html (checked 2026-11-26)
- Amazon Lightsail pricing & Container Services docs (built-in HTTPS endpoint & certificates): https://aws.amazon.com/lightsail/pricing/, https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-container-services.html, and https://docs.aws.amazon.com/lightsail/latest/userguide/container-service-ssl-tls-certificates.html (checked 2026-11-26)
- AWS App Runner pricing & availability change (closed to new customers 2026-04-30): https://docs.aws.amazon.com/apprunner/latest/dg/apprunner-availability-change.html and https://aws.amazon.com/apprunner/pricing/ (checked 2026-11-26)

---

## R2. Databases and Caches

### Smallest sizes & baseline pricing (`us-east-1`, On-Demand)

| Service | Engine | Smallest size | Compute / base price (`us-east-1`) | Storage / I/O | Estimated monthly floor |
|---|---|---|---|---|---|
| **Amazon RDS** (Single-AZ) | PostgreSQL, MySQL | `db.t4g.micro` (2 vCPU, 1 GiB RAM, Graviton2) | `~$0.016/hr` (**~$11.68/mo**) | `gp3`: `$0.115/GB-mo` (20 GB min = `$2.30/mo`, 3,000 IOPS included) | **~$14/mo** (Multi-AZ roughly **2×** ≈ `~$28/mo`) |
| **Amazon Aurora Serverless v2** | PostgreSQL, MySQL | **0 ACU** (auto-pause/scale-to-zero) or **0.5 ACU** floor (1 GiB RAM) | `$0.12/ACU-hr` → **$0/hr when paused at 0 ACU**; **`$0.06/hr` (~$43.80/mo)** continuous at 0.5 ACU | Standard storage `~$0.10/GB-mo` + I/O requests (or I/O-Optimized tier) | **$0.10/GB + active ACUs** (with 0 ACU pause, ~15 s resume) or **~$44+/mo** always-on at 0.5 ACU |
| **Amazon ElastiCache (Node-based)** | **Valkey** (preferred over Redis OSS: 20% cheaper) | `cache.t4g.micro` (2 vCPU, 0.5 GiB RAM) | `~$0.0128/hr` (**~$9.34/mo** for Valkey vs `$11.68/mo` for Redis OSS) | Included in node memory | **~$9.34/mo** (Single node) |
| **Amazon ElastiCache Serverless** | **Valkey** (33% cheaper than Redis OSS serverless) | Auto-scaled (100 MB minimum metered storage floor) | Storage: **`$0.084/GB-hr`** (`~$6.13/mo` at 100 MB floor) + Compute: **`$0.0023 / 1M ECPUs`** | Included in GB-hr | **~$6.13/mo** floor + ECPU usage (no node management, Multi-AZ automatic) |
| **Amazon MemoryDB** | Valkey / Redis OSS (durable multi-AZ transaction log) | `db.t4g.small` / `db.r6g.large` (`r7g`/`r6g` ~$0.21+/hr) | High node floor (~$150+/mo for `r6g.large`; smaller `t4g.small` pricing **unverified** on 2026-11-26) | `~$0.20/GB` written to transaction log | **High floor** — recommend only when durable in-memory primary storage is explicitly needed; use **ElastiCache Valkey** for caches & queues |

### Backups, snapshots, and restore drills (for OpsCrew 024 & 029)

- **RDS & Aurora automated backups:**
  - Automated daily backups with **Point-In-Time Recovery (PITR)** up to 35 days retention; backup storage up to **100% of provisioned database storage is free** on RDS (additional backup storage `~$0.095/GB-mo` in `us-east-1`).
  - Manual DB snapshots (`CreateDBSnapshot` / `CreateDBClusterSnapshot`) persist until explicitly deleted and map cleanly to `opscrew snapshot`.
  - **Restore drills (ADR 0034):** RDS/Aurora snapshot restores create a **new DB instance/cluster** (`RestoreDBInstanceFromDBSnapshot` / `RestoreDBClusterFromSnapshot`) in an isolated private subnet with no public IP (`PubliclyAccessible=false`) and a closed security group — ideal for OpsCrew's throwaway restore drill, which verifies connectivity/schema and then deletes the restored instance with `SkipFinalSnapshot=true`.
- **Aurora Serverless v2 scale-to-zero (`0 ACU`):**
  - Pauses automatically when no user connections, replication tasks, or attached RDS Proxies are active, eliminating compute charges for idle staging/preview/dev databases; resumes in ~15 seconds on first connection.
  - Caveat: an RDS Proxy or constant health-check query prevents auto-pause, so OpsCrew's health checks on staging/preview must not query the DB every few seconds if `0 ACU` is enabled.
- **ElastiCache for Valkey:**
  - Supports automated and manual snapshots (`CreateSnapshot` / `CreateServerlessCacheSnapshot`) exported to S3 or restored into a new cache/replication group.
  - For queues (BullMQ, Sidekiq, Celery), OpsCrew must set `maxmemory-policy: noeviction` (parameter group on node-based; verify policy options on ElastiCache Serverless before choosing serverless for queues — **unverified** whether ElastiCache Serverless allows `noeviction` vs default volatile eviction).

### IAM authentication options

- **RDS PostgreSQL / MySQL & Aurora Serverless v2:** Native **IAM database authentication** is supported (including on `db.t4g.micro` and Aurora Serverless v2). Clients authenticate using a short-lived (15-minute) SigV4-signed token generated via `rds:connect` instead of a static password. **Caveat for OpsCrew's "no app code rewrite" rule (roadmap 034):** standard `DATABASE_URL` drivers expect a static password unless the app or a connection helper refreshes the 15-minute token; therefore static credentials in Secrets Manager/SSM remain the zero-code-change default, with IAM auth offered when the app/driver supports token refresh (or via AWS IAM-aware wrappers).
- **ElastiCache for Valkey:** Native **IAM authentication** is supported for **Valkey** and Redis OSS 7.0+ via the `elasticache:Connect` IAM action and SigV4 tokens (natively handled by Valkey GLIDE / AWS SDK helpers). Same caveat: standard `REDIS_URL` clients require static AUTH tokens unless using an IAM-aware client.

### Citations (R2)
- Amazon RDS pricing (PostgreSQL & MySQL): https://aws.amazon.com/rds/postgresql/pricing/ and https://aws.amazon.com/rds/mysql/pricing/ (checked 2026-11-26)
- Amazon Aurora pricing & Serverless v2 scaling to 0 ACU: https://aws.amazon.com/rds/aurora/pricing/ and https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-serverless-v2.html (checked 2026-11-26)
- Amazon RDS IAM database authentication: https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.IAMDBAuth.html (checked 2026-11-26)
- Amazon ElastiCache pricing (Valkey node-based & Serverless): https://aws.amazon.com/elasticache/pricing/ (checked 2026-11-26)
- Amazon ElastiCache IAM authentication: https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/auth-iam.html (checked 2026-11-26)
- Amazon MemoryDB pricing: https://aws.amazon.com/memorydb/pricing/ (checked 2026-11-26)

---

## R3. Storage, Secrets, DNS, TLS, and the Edge (Including Keeping DNS at Cloudflare)

### Service pricing & role (`us-east-1`)

| Service | Pricing (`us-east-1`) | Role & OpsCrew recommendation |
|---|---|---|
| **Amazon S3 (Standard)** | Storage: **$0.023/GB-mo** (first 50 TB); Requests: `$0.005/1k PUT/POST/LIST`, `$0.0004/1k GET`; Internet egress: `$0.09/GB` (free to CloudFront & same-region AWS services) | App uploads, static assets, and encrypted off-server backups (always private with Block Public Access enabled; served via CloudFront OAC or pre-signed URLs). |
| **AWS Secrets Manager** vs **SSM Parameter Store** | **Secrets Manager:** **$0.40/secret/month** + `$0.05/10k API calls` (each secret or replica billed). **SSM Parameter Store Standard:** **$0 (FREE)** up to 10,000 parameters/region, 4 KB max, encrypted with KMS (`SecureString` free with AWS-managed key `aws/ssm`; CMK is `$1/mo`). Advanced parameters: `$0.05/param/mo` + `$0.05/10k calls` (8 KB max). | **Cost trap prevention:** Storing 25 individual env vars in Secrets Manager costs `$10/mo`; packing an app's env JSON into **1 Secrets Manager secret** costs **$0.40/mo** (or **$0/mo** in **SSM Parameter Store Standard** `SecureString` when automatic RDS rotation isn't needed). Use Secrets Manager when AWS-managed rotation or >4 KB payloads are needed; default to SSM Parameter Store Standard (`SecureString`) for lean apps! |
| **Amazon Route 53** | **$0.50/hosted zone/month** (first 25 zones; `$0.10` thereafter) + `$0.40/million` standard DNS queries (Alias queries to CloudFront/ALB/S3 are free; private VPC queries free). | Only needed when the user moves DNS to AWS. Completely optional if DNS stays at Cloudflare. |
| **AWS Certificate Manager (ACM)** | **Free** for public TLS certificates attached to CloudFront, ALB, API Gateway, or App Runner. (Exportable public certs cost `$7/FQDN` or `$79/wildcard`; Private CA costs **$400/mo** — never create a Private CA by default!) | Zero-cost automated TLS issuance & renewal via DNS-01 CNAME validation. **Hard rule:** certificates for **CloudFront** MUST be created in **`us-east-1`** regardless of app region; certificates for **ALB** live in the ALB's region. |
| **Amazon CloudFront** | **Pay-as-you-go:** `$0.085/GB` US/EU transfer out (first 10 TB), `$0.0075–$0.0100/10k` requests, and the 1 TB/mo always-free tier are **unverified** on the cited pricing page (confirm via AWS Pricing API before wiring PAYG estimates). **Flat-rate plans (no overages):** **Free `$0/mo`** (100 GB, 1M req), **Pro `$15/mo`**, **Business `$200/mo`**, **Premium `$1,000/mo`**. | Mandatory in front of private S3 buckets (via **Origin Access Control — OAC** with `s3:GetObject` scoped to `AWS:SourceArn`); CloudFront OAC support for **Lambda Web Functions** is **unverified** on the cited pages. |

### How each works when the app's DNS stays at Cloudflare

Keeping DNS at Cloudflare works cleanly with every AWS service above — **Route 53 is not required**:

1. **ACM DNS validation in Cloudflare:** Request the ACM certificate (`us-east-1` for CloudFront, regional for ALB) with `validation_method = "DNS"`. OpsCrew's existing Cloudflare DNS adapter writes ACM's `_<hash>.<domain> CNAME <token>.acm-validations.aws.` record with **`proxied = false` (gray cloud / DNS-only)** — **critical:** an orange-cloud proxied CNAME breaks ACM issuance and automatic renewal.
2. **S3 + CloudFront (assets or full site) behind Cloudflare DNS:**
   - Attach the `us-east-1` ACM cert and custom domain (`Alternate Domain Name`) to CloudFront.
   - In Cloudflare, point `<domain>` (or `assets.<domain>`) via CNAME (Cloudflare flattens apex CNAMEs automatically) to `<id>.cloudfront.net`.
   - **Recommended proxy setting:** Set the Cloudflare record to **DNS-only (gray cloud)** when CloudFront is the CDN/edge (avoids double-CDN latency and double-TLS quirks); **or** orange-cloud (Full Strict) if the user wants Cloudflare WAF/DDoS in front of CloudFront (note CloudFront still charges egress to Cloudflare unless CloudFront is bypassed).
3. **ECS Fargate / ALB behind Cloudflare (proxied):**
   - Point Cloudflare CNAME (orange cloud, SSL/TLS mode **Full (Strict)**) to the ALB DNS name.
   - Attach either a free regional **ACM** cert or a **Cloudflare Origin CA** cert (imported into ACM) on the ALB HTTPS listener, and restrict the ALB security group ingress on port 443 to Cloudflare's IP ranges (or require a shared secret header checked by an ALB listener rule — matching Feature 036's origin-protection model!).
   - **Bonus:** Using Cloudflare orange-cloud in front of ALB/EC2 gives Cloudflare WAF + DDoS protection without paying for AWS WAF (`$5/WebACL + $1/rule/mo`).

### Citations (R3)
- Amazon S3 pricing: https://aws.amazon.com/s3/pricing/ (checked 2026-11-26)
- AWS Secrets Manager pricing: https://aws.amazon.com/secrets-manager/pricing/ (checked 2026-11-26)
- AWS Systems Manager Parameter Store pricing: https://aws.amazon.com/systems-manager/pricing/ (checked 2026-11-26)
- Amazon Route 53 pricing: https://aws.amazon.com/route53/pricing/ (checked 2026-11-26)
- AWS Certificate Manager pricing & CloudFront `us-east-1` requirement: https://aws.amazon.com/certificate-manager/pricing/ and https://docs.aws.amazon.com/acm/latest/userguide/acm-regions.html (checked 2026-11-26)
- Amazon CloudFront pricing & Origin Access Control (OAC): https://aws.amazon.com/cloudfront/pricing/ and https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html (checked 2026-11-26)

---

## R4. Identity for Deploys: GitHub Actions OIDC to an IAM Role

No long-lived `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` is stored in GitHub Secrets. Instead, one account-level OIDC Identity Provider (`arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com`) trusts GitHub Actions, and each app environment gets a dedicated least-privilege IAM role.

### Critical 2026 GitHub OIDC detail (Immutable Subject Claims)

- **Environment-scoped `sub` claim replaces branch:** When a workflow job declares `environment: production`, GitHub emits `sub` scoped to the **environment** (NOT `ref:refs/heads/main`). Branch restriction is enforced by GitHub's environment deployment branch policy.
- **Repositories created on or after 2026-07-15 (or opted in to immutable OIDC subjects):** GitHub embeds immutable numeric org/repo IDs in `sub`:
  - Legacy format: `repo:<OWNER>/<REPO>:environment:<ENV>`
  - Immutable format (2026-07-15+): `repo:<OWNER>@<OWNER_ID>/<REPO>@<REPO_ID>:environment:<ENV>`
- OpsCrew should inspect the repository's immutable IDs (from GitHub's repo API `owner.id` & `id`) or match the exact `sub` format of the repository, avoiding broad wildcards like `repo:owner/*`.
- **Thumbprints note:** AWS IAM trusts GitHub's root CA natively for `token.actions.githubusercontent.com` (per AWS IAM OIDC documentation), though `aws_iam_openid_connect_provider` still accepts `thumbprint_list` (which Terraform `hashicorp/aws` v5.x/v6.x makes optional for AWS-trusted CAs).

### Exact IAM Trust Policy (scoped to one repository and one environment)

For a standard repository (`<OWNER>/<REPO>`, environment `production`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "GitHubActionsDeployOidc",
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::<AWS_ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:<OWNER>/<REPO>:environment:production"
        }
      }
    }
  ]
}
```

For a repository created on or after **2026-07-15** (immutable subject claims), replace the `sub` string with the exact immutable subject (still using `StringEquals` — zero wildcards!):

```json
"token.actions.githubusercontent.com:sub": "repo:<OWNER>@<OWNER_ID>/<REPO>@<REPO_ID>:environment:production"
```

When a repository runs on GitHub Free (private repo without GitHub Environments), scope strictly to the deploy branch instead:

```json
"token.actions.githubusercontent.com:sub": "repo:<OWNER>/<REPO>:ref:refs/heads/main"
```

### Workflow job permissions

```yaml
permissions:
  id-token: write
  contents: read
```

Combined with `aws-actions/configure-aws-credentials` (commit-pinned in `pins.ts`) passing `role-to-assume: arn:aws:iam::<AWS_ACCOUNT_ID>:role/opscrew-<app>-<env>-deploy` and `aws-region: <region>`.

### Citations (R4)
- GitHub Docs — Configuring OpenID Connect in Amazon Web Services: https://docs.github.com/en/actions/security-for-github-actions/security-hardening-your-deployments/configuring-openid-connect-in-amazon-web-services (checked 2026-11-26)
- GitHub Docs — About security hardening with OpenID Connect (`sub` claims & immutable IDs): https://docs.github.com/en/actions/security-for-github-actions/security-hardening-your-deployments/about-security-hardening-with-openid-connect (checked 2026-11-26)
- AWS IAM Docs — Creating OpenID Connect (OIDC) identity providers: https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_create_oidc.html (checked 2026-11-26)

---

## R5. Terraform / OpenTofu Provider (`hashicorp/aws`) Coverage

**Current version (verified live from Terraform Registry on 2026-11-26):**
- **`hashicorp/aws` `6.74.0`** (published `2026-11-23T23:04:55Z`, 1,765 resource docs in `v6.74.0`).
- **Note on v6.x:** `hashicorp/aws` v6 adds an optional per-resource `region` argument on regional resources (enabling multi-region resources such as an `us-east-1` CloudFront ACM cert in the same root module without a second `provider "aws"` alias, though an explicit `us-east-1` alias remains widely compatible).

### Resource coverage verified directly against `hashicorp/terraform-provider-aws` tag `v6.74.0`

| AWS service | Verified Terraform resources in `hashicorp/aws` `v6.74.0` | Gaps / caveats |
|---|---|---|
| **Lambda Web Functions (2026-10)** | `aws_lambdaweb_function`, `aws_lambdaweb_function_revision`, `aws_lambdaweb_function_endpoint` | **Present in `v6.74.0`!** Uses AWS Cloud Control API under the hood, so the IAM deploy role needs `cloudformation:CreateResource`/`GetResource`/`UpdateResource`/`DeleteResource`. Creating `aws_lambdaweb_function` alone serves no traffic until revision + endpoint resources are created. Local emulation of `aws_lambdaweb_*` in `floci` is **unverified**. |
| **ECS on Fargate & ECS Express Mode** | `aws_ecs_cluster`, `aws_ecs_cluster_capacity_providers`, `aws_ecs_service`, `aws_ecs_task_definition`, **`aws_ecs_express_gateway_service`** | Full coverage. `aws_ecs_express_gateway_service` requires `depends_on` on its IAM role policy attachments to prevent destroy getting stuck in `DRAINING`. |
| **Lightsail Containers** | `aws_lightsail_container_service`, `aws_lightsail_container_service_deployment_version`, `aws_lightsail_certificate` | Covered. Note Lightsail cannot attach to a standard VPC security group directly (uses Lightsail VPC peering). |
| **App Runner (legacy)** | `aws_apprunner_service` (+ 8 supporting resources) | Covered in Terraform, but **service closed to new AWS accounts on 2026-04-30**. |
| **RDS & Aurora Serverless v2** | `aws_db_instance`, `aws_rds_cluster`, `aws_rds_cluster_instance`, `aws_rds_cluster_parameter_group`, `aws_db_subnet_group` | Full coverage, including `serverlessv2_scaling_configuration { min_capacity = 0.0 }` for scale-to-zero. |
| **ElastiCache (Valkey) & MemoryDB** | `aws_elasticache_serverless_cache`, `aws_elasticache_replication_group`, `aws_elasticache_user`, `aws_elasticache_user_group`, `aws_memorydb_cluster`, `aws_memorydb_acl` | Full coverage for both node-based and Serverless Valkey (`engine = "valkey"`). |
| **S3** | `aws_s3_bucket`, `aws_s3_bucket_public_access_block`, `aws_s3_bucket_policy`, `aws_s3_bucket_server_side_encryption_configuration`, `aws_s3_bucket_versioning`, `aws_s3_bucket_lifecycle_configuration` | Full coverage (split resources since v4+). |
| **Secrets Manager & SSM** | `aws_secretsmanager_secret`, `aws_secretsmanager_secret_version`, `aws_secretsmanager_secret_rotation`, `aws_ssm_parameter` | Full coverage. **Safety rule:** never write real secret values through Terraform `aws_secretsmanager_secret_version` / `aws_ssm_parameter.value` (persists plaintext in state!). Create only the secret shell in Terraform and populate values via AWS SDK/CLI at apply time (matching OpsCrew's existing secret-out-of-state invariant). |
| **Route 53, ACM, CloudFront** | `aws_route53_zone`, `aws_route53_record`, `aws_acm_certificate`, `aws_acm_certificate_validation`, `aws_cloudfront_distribution`, `aws_cloudfront_origin_access_control` | Full coverage. |
| **IAM OIDC & EventBridge Scheduler** | `aws_iam_openid_connect_provider`, `aws_iam_role`, `aws_iam_role_policy`, `aws_scheduler_schedule`, `aws_scheduler_schedule_group` | Full coverage. |
| **What Terraform does NOT do cleanly** | **One-off restore drills & secret population:** triggering ad-hoc `RestoreDBInstanceFromDBSnapshot` -> verifying -> deleting, and writing secret values without storing them in `.tfstate` belong in OpsCrew's typed AWS SDK connector (`@aws-sdk/*`), NOT in Terraform state. | Also **Infracost** pricing coverage for brand-new resources (`aws_lambdaweb_function`, `aws_ecs_express_gateway_service`) is **unverified** as of 2026-11-26 and should be checked when wiring pricing. |

### Citations (R5)
- Terraform Registry `hashicorp/aws`: https://registry.terraform.io/providers/hashicorp/aws/6.74.0 (queried via `https://registry.terraform.io/v1/providers/hashicorp/aws` on 2026-11-26)
- `hashicorp/terraform-provider-aws` `v6.74.0` resource docs tree: https://github.com/hashicorp/terraform-provider-aws/tree/v6.74.0/website/docs/r (verified on 2026-11-26)

---

## R6. Testing Without Real AWS: LocalStack vs. floci

### Verified 2026 status

| Criterion | **floci** (`floci-io/floci`) | **LocalStack** (`localstack.cloud`) |
|---|---|---|
| **License & Commercial Use** | **MIT** — completely free for open-source, contributors, and commercial CI; zero account, zero auth token, zero feature gates. | **Legacy standalone Community image ended on 2026-03-23** (`v2026.3.0`). Unified image now **requires a LocalStack account + `LOCALSTACK_AUTH_TOKEN`**. Free **Hobby** tier is **non-commercial only**; commercial teams require paid **Base (`$39/seat/mo` annual)** or **Ultimate (`$89/seat/mo` annual)**. Open-source maintainers can apply for a free OSS grant, but contributors cannot run tests without signing up for an account/token. |
| **Distribution** | Single Docker image (`floci/floci`, port `4566`) **plus** standalone native binary `floci-aws` (Linux, macOS, Windows); 32k+ GitHub stars, actively maintained (updated 2026-11-26). | Single Docker image (`localstack/localstack`), port `4566`, requires `LOCALSTACK_AUTH_TOKEN`. |
| **Service coverage for OpsCrew 034** | **Core 034 services included free:** EC2, ECS, ECR, ELB v2, Lightsail, classic Lambda, RDS, ElastiCache, MemoryDB, S3, CloudFront, ACM, Route 53, Secrets Manager, SSM Parameter Store, IAM/STS, KMS, EventBridge Scheduler, SQS, SNS, SES, CloudWatch Logs/Metrics, Pricing, Cloud Control API. (Container-backed workloads like RDS/ECS/Lambda use Docker socket.) Support for **Lambda Web Functions (`aws_lambdaweb_*`)** in `floci` is **unverified**. | Free Hobby tier covers core services (S3, SQS, SNS, DynamoDB, basic Lambda, IAM, STS, SSM, Secrets Manager, CloudWatch Logs, EventBridge), while **ECS, ECR, RDS, ElastiCache, MemoryDB, CloudFront, Route 53, ACM, ELB v2, and ECS Express/Lambda Web Functions** are mostly gated behind paid Base/Ultimate tiers (exact Hobby-tier service exclusion matrix beyond IAM is **unverified** for `2026.11`, but ECS/RDS/ElastiCache/CloudFront have historically been Pro-only). |
| **IAM Policy Enforcement** | **Not enforced** (accepts any credentials; validates IAM/STS API CRUD and trust-policy structure, not runtime authorization decisions). | **NOT included on Free/Hobby tier** — `ENFORCE_IAM=1` requires paid **Base (`$39/mo`)** or higher. |
| **Terraform / OpenTofu compatibility** | Drop-in endpoint `http://localhost:4566` with standard `hashicorp/aws` provider (skipping credentials validation & metadata checks). | Standard `http://localhost:4566` (or `tflocal`), requires `LOCALSTACK_AUTH_TOKEN`. |
| **What NEITHER free emulator proves** | Real IAM least-privilege enforcement, real GitHub OIDC JWT verification against AWS STS, real ACM DNS validation / CloudFront edge TLS, real VPC/ALB/NAT routing, live AWS Pricing API accuracy. | Same on Free/Hobby tier (paid LocalStack adds `ENFORCE_IAM=1`, still does not test real GitHub OIDC against AWS or real ACM/CloudFront edge behavior). |

### Recommendation for OpsCrew 034

**Choose `floci` (`floci/floci`) as OpsCrew's primary automated AWS test emulator.**

1. LocalStack's **March 23, 2026** discontinuation of the token-free Community image and non-commercial restriction on the Hobby tier make LocalStack unsuitable for an open-source repo where any contributor or CI runner must run `pnpm test` without registering an account or paying per seat.
2. `floci` is **MIT-licensed**, requires **no auth token**, emulates the core 034 surface **including ECS, RDS, ElastiCache, CloudFront, ACM, Route 53, Lightsail, and Cloud Control API** (`aws_lambdaweb_*` / Lambda Web Functions emulation is **unverified** and must be tested before relying on `floci` for that preset), and ships both a Docker image and a native binary.
3. Because `floci` does not enforce IAM policies, OpsCrew should pair `floci` integration tests with **deterministic SecOps IAM policy unit checks** (static least-privilege and trust-policy assertions in `@opscrew/secops`, e.g., verifying no `*` resource/action on deploy roles and strict `token.actions.githubusercontent.com:sub` scoping) plus one **optional throwaway-account live pass** for real OIDC + ACM + CloudFront + ALB verification.

### Citations (R6)
- floci repository & supported services (MIT): https://github.com/floci-io/floci and https://floci.io/floci/services/ (fetched 2026-11-26)
- LocalStack pricing & auth-token docs (unified image / non-commercial Hobby tier): https://www.localstack.cloud/pricing and https://docs.localstack.cloud/getting-started/auth-token/ (checked 2026-11-26)
- LocalStack IAM policy enforcement docs: https://docs.localstack.cloud/user-guide/aws/iam/ (checked 2026-11-26)

---

## R7. Costs a User Can Be Surprised By (and How to Avoid Each for a Small App)

| Surprise cost | Exact rate (`us-east-1`) | Why it surprises small apps | How OpsCrew avoids it for small apps |
|---|---|---|---|
| **NAT Gateway** | **`$0.045/hr`** (`$32.85/mo` per AZ — `$65.70/mo` for 2 AZs!) **+ `$0.045/GB`** data processed **in `us-east-1` (US East, N. Virginia; higher in many other regions)** **+ `$3.65/mo`** EIP (`$0.005/hr` globally) | Putting ECS Fargate or Lambda in a private subnet with a NAT Gateway adds **~$36.50/mo per AZ** in `us-east-1` before serving a single user — often 3× the app's compute cost! Same-region S3/ECR/DynamoDB pulls through NAT also pay `$0.045/GB` (`us-east-1`). | **Lean default: NO NAT Gateway.** Run Fargate tasks in public subnets with `assign_public_ip = true` + a **strict inbound security group** (allowing traffic only from the ALB/Cloudflare, zero public DB access; RDS/ElastiCache stay in private subnets with no internet route needed), **OR** use IPv6-only egress via a free **Egress-Only Internet Gateway** (when upstream APIs support IPv6). Always add free **VPC Gateway Endpoints** for **S3** and **DynamoDB** whenever a NAT Gateway IS chosen. |
| **Idle Load Balancers (ALB / NLB)** | **ALB:** **`$0.0225/hr`** (**`$16.43/mo`** idle) + `$0.008/LCU-hr` (+ public IPv4 charges per AZ!). **NLB:** same `$0.0225/hr` base (`$16.43/mo`). | Creating one dedicated ALB per small app or per staging/preview environment silently burns `$16–$24/mo` per environment even at zero traffic. | For **lean** apps: use **Lightsail Containers** (built-in HTTPS endpoint, `$0` extra), **Lambda Web Functions** (no ALB), or **EC2 + Caddy** (no ALB). On **ECS**, share one ALB across environments/services via host-based routing (or use ECS Express Mode's shared ALB). |
| **Public IPv4 Addresses** | **`$0.005/IP/hr`** (**`$3.65/mo`** per IPv4, **in-use or idle**, globally across all commercial regions) | Every public EC2 instance, public Fargate task, NAT Gateway EIP, and public ALB subnet node silently incurs `$3.65/mo` per IPv4 address (e.g. a 2-AZ ALB + 2 public Fargate tasks = 4 IPs = **`$14.60/mo`** in IPv4 charges alone). | Prefer **CloudFront / Lightsail / Lambda Web Functions** (no billable VPC public IPv4s); on VPC workloads use **dual-stack / IPv6** where supported, avoid assigning public IPs to RDS/ElastiCache, and show the exact IPv4 line item in `plan.yaml` cost estimates. |
| **Internet Data Transfer Out (Egress)** | **`$0.09/GB`** from EC2/ALB/S3/NAT to the internet in `us-east-1` (AWS Free Tier includes **100 GB/month** of internet data transfer out per AWS account, aggregated across all eligible AWS services and commercial regions—excluding GovCloud and China—resetting monthly without rollover; cross-AZ traffic inside AWS costs **`$0.01/GB` each way = `$0.02/GB`**!) | High asset/media traffic directly from S3 or ALB, or chatty cross-AZ app-to-DB/cache calls in Multi-AZ setups, can dominate the monthly bill once past the shared 100 GB/month account allowance. | Put **CloudFront** in front of S3 (S3 → CloudFront transfer is `$0`; CloudFront Free flat-rate plan includes 100 GB/mo with no overages, and Lightsail includes 500 GB–2 TB/mo). Keep single-AZ lean apps and their DB/cache in the **same AZ** to avoid `$0.02/GB` cross-AZ charges. |
| **Secrets Manager per-key & Private CA** | Secrets Manager: `$0.40/secret/mo`; ACM Private CA: **`$400/mo`** | Creating 25 separate Secrets Manager entries costs `$10/mo`; accidentally provisioning an ACM Private CA costs `$400/mo`. | Use **SSM Parameter Store Standard (`SecureString`, `$0`)** or **1 bundled JSON secret** (`$0.40/mo`); **never** provision ACM Private CA in OpsCrew templates. |
| **CloudWatch Logs / Container Insights** | Log ingestion `$0.50/GB`, storage `$0.03/GB-mo`, Insights queries `$0.005/GB` scanned; default retention is **Never Expire** | Unbounded log retention and noisy Container Insights enhanced metrics quietly accumulate on small apps. | Always set explicit `retention_in_days` (e.g. `14` or `30` days) on every `aws_cloudwatch_log_group`, and keep Container Insights opt-in with its cost shown in `plan.yaml`. |

### Citations (R7)
- AWS Public IPv4 Address pricing (`$0.005/hr`): https://aws.amazon.com/vpc/pricing/ (checked 2026-11-26)
- Amazon VPC NAT Gateway & VPC Endpoints pricing: https://aws.amazon.com/vpc/pricing/ (checked 2026-11-26)
- Elastic Load Balancing (ALB/NLB) pricing: https://aws.amazon.com/elasticloadbalancing/pricing/ (checked 2026-11-26)
- EC2 Data Transfer pricing: https://aws.amazon.com/ec2/pricing/on-demand/#Data_Transfer (checked 2026-11-26)
- Amazon CloudWatch pricing: https://aws.amazon.com/cloudwatch/pricing/ (checked 2026-11-26)

---

## R8. Amazon CloudFront in Front of a Whole AWS App (Wave 5, T3413)

**Checked:** 2026-12-12, official AWS documentation and pricing pages only (citations at the end).
Anything not stated on those pages is marked **unverified**.

### R8.1 Keeping the origin reachable only from CloudFront

> **Superseded by R8.8 (#330's review, 2026-12-12).** A refresh reads the header's value back from
> the distribution and the ALB rule into state and every later plan, whatever `ignore_changes`
> says, so the secret header below can't be kept out of state. T3413 uses a VPC origin instead.

Two layers, matching the ALB guide's own recommendation:

1. **Network layer: the AWS-managed prefix list.** CloudFront publishes
   `com.amazonaws.global.cloudfront.origin-facing` (IPv4) and
   `com.amazonaws.global.ipv6.cloudfront.origin-facing` (IPv6), which "contains the IP address ranges
   of all of the CloudFront globally distributed origin-facing servers" and which CloudFront keeps up
   to date, so nobody reads or maintains the ranges. It is referenced from a security group rule
   (`prefix_list_ids` on an ingress rule; the list is looked up by name with
   `aws_ec2_managed_prefix_list`). "If you remove all other inbound rules from the security group,
   you prevent any non-CloudFront traffic from reaching the instance."
   - **Quota:** the CloudFront list has a **weight of 55**: against the default 60 rules per security
     group it leaves room for only 5 more rules, and it cannot go into a route table (quota 50) without
     a quota increase. OpsCrew should put it in its own security group (or the origin's group must
     stay under 5 other rules), and must not add both the IPv4 and IPv6 lists to one group by default
     (**unverified** whether the IPv6 list carries the same weight; the page lists one weight, 55, for
     both names).
   - **Where it works:** only on an origin inside a VPC protected by a security group: the ALB of
     `ecs-fargate`/`ecs-ec2`, and the instance of `ec2-compose`. `lightsail-containers` and
     `lambda-web` have no security group, so the prefix list cannot apply to them; CloudFront in
     front of those cannot meet "the origin accepts traffic only from CloudFront" and should not be
     offered for them.
   - **Not a firewall CIDR list.** The prefix list is a reference AWS resolves, not a list OpsCrew
     copies; it fits neither of ADR 0038's `originIpFiltering` values (`compact-cidrs` makes
     provisioning fetch ranges and write them into firewalls; `dynamic-ips` means ports 80/443 stay
     open and only the header guards the origin).
2. **Application layer: a secret origin header.** CloudFront adds a custom header to every origin
   request (`CustomHeaders` inside `Origin`; it overwrites a viewer-sent header of the same name). The
   origin forwards only requests carrying it: on an ALB, a listener rule with an `http-header`
   condition forwards, and the default action returns a fixed `403 Access denied`; on `ec2-compose`,
   the server's Caddy checks it as it already does for Bunny.net and Gcore (ADR 0038 D6).
   - AWS: "This use case relies on keeping the custom header name and value secret"; "use randomly
     generated header names and values. Treat header names and values as secure credentials"; "we
     also recommend rotating the header name and value periodically", by adding the new header,
     accepting both at the origin, then dropping the old one (the same order as `opscrew rotate`'s
     shared-header rotation).
   - Names CloudFront refuses to add include `Host`, `Cookie`, `X-Real-Ip`, anything starting
     `X-Amz-` or `X-Edge-`; `X-OpsCrew-Origin-Token` (the header Bunny.net and Gcore use) is allowed.
   - Use HTTPS to the origin (`Origin Protocol Policy: HTTPS Only`) so the header cannot be read on
     the way; that needs a regional ACM certificate on the ALB (R8.2).
   - **Keeping the value out of state (OpsCrew's rule, ADR 0038 D6):** `CustomHeaders` is part of
     the distribution's config, so writing it from Terraform/OpenTofu
     (`aws_cloudfront_distribution.origin.custom_header`) puts the value in the plan JSON and in
     state; an ALB listener rule's `http_header` condition values do the same. The value therefore
     has to be written after apply through typed API calls bound to the plan hash, like Bunny.net's
     and Gcore's: CloudFront `GetDistributionConfig` → change `CustomHeaders` → `UpdateDistribution`
     with the returned `ETag` as `If-Match` (REST-XML API), and ELBv2 `ModifyRule` for the ALB rule,
     with Terraform ignoring those two attributes (`lifecycle { ignore_changes }`) so the next plan
     does not revert them. (That Terraform state holds these attributes follows from the provider's
     resource schemas, not from an AWS page.)

### R8.2 Certificates (ACM, DNS validation)

- "To use an ACM certificate with a CloudFront distribution, make sure you request (or import) the
  certificate in the US East (N. Virginia) Region (`us-east-1`)." OpsCrew's AWS HCL already declares
  the `aws.us_east_1` provider alias for this (R3).
- HTTPS from CloudFront to an ALB origin needs a second certificate "in any AWS Region" (the ALB's):
  "you must configure SSL/TLS certificates in both the `ap-southeast-2` Region (for using HTTPS
  between CloudFront and the ALB origin) and the `us-east-1` Region (for using HTTPS between viewers
  and CloudFront). Both certificates should match the domain name that is routed to your Application
  Load Balancer." With HTTPS to the origin, the `Host` header must reach it (managed origin request
  policy **AllViewer**, `216adef6-5c7f-47e4-b989-5492eafa07d3`).
- The origin's certificate must name either the origin's domain or, "if the cache behavior is
  configured to forward the `Host` header to the origin", the `Host` header's name; it must come
  from a CA Mozilla trusts ("You can't use a self-signed certificate"), or CloudFront answers 502.
  So the ALB's ACM certificate for the app's domain works with the ALB's own DNS name as the origin
  address, since AllViewer forwards `Host`. An `ec2-compose` host's Caddy needs a publicly trusted
  certificate for the domain while the domain points at CloudFront (HTTP-01 and TLS-ALPN-01 then
  reach CloudFront, not the host), so DNS-01 is its way to one.
- Every alternate domain name (apex and `www.`) must be in the certificate's SAN, exactly or by a
  wildcard at the same level; CloudFront checks this when the name is added.
- Validation is DNS (`validation_method = "DNS"`), the same CNAMEs R3 describes; on Cloudflare they
  stay DNS-only. ACM renews its own certificates. Both certificates are free (R3).
- **Same validation record in both regions:** ACM's CNAME is "created specifically for your
  domain and your account", and "since the CNAME validation token works for any AWS Region, you can
  re-create the same certificate in multiple Regions". So the `us-east-1` certificate and the ALB's
  give the same record for the same name in one account, and the output lists it once
  (`distinct`). Should they ever differ, one DNS name can't hold both CNAMEs: provision stops with
  a plain message and writes neither, rather than writing one over the other (T3413).

### R8.3 Pointing the app's hostnames at the distribution

- **Route 53:** an alias `A` record, and an alias `AAAA` record when IPv6 is on, per hostname
  (apex and `www.`), target "Alias to CloudFront distribution". "You can create an alias record both
  for the root domain, such as example.com, and for subdomains ... (You can create CNAME records only
  for subdomains.)" Alias queries to CloudFront cost nothing. The distribution must list the hostname
  as an alternate domain name.
- **Cloudflare DNS:** a `CNAME` to `<id>.cloudfront.net`, DNS-only (grey cloud); Cloudflare flattens
  a CNAME at the apex (R3). Orange cloud would put a second CDN in front and is not what this edge
  is.
- **Any other DNS host:** a `CNAME` for `www.` and other subdomains; at the apex only where the host
  offers CNAME flattening or an ALIAS/ANAME record, otherwise the user moves the zone to Route 53 or
  Cloudflare (a plain apex CNAME is not allowed, per the Route 53 page above).

### R8.4 Blocking probe paths without AWS WAF

A **CloudFront Function** on the **viewer request** event (runtime `cloudfront-js-2.0`) sees
`event.request.uri` and can return a generated `response` object (`statusCode`, optional
`statusDescription`, headers, body) instead of the request, so CloudFront answers without contacting
the origin. A function returning a status of 400 or more is not shown a custom error page. The rule
OpsCrew already ships on Bunny.net (`/.env*`, `/.git/`, `/wp-admin*`, `/wp-login.php*`,
`/xmlrpc.php*`, `/phpmyadmin*`) ports directly as a prefix/substring test on `uri`. No AWS WAF web ACL
is needed ($5/web ACL + $1/rule a month, R3). Function invocations are $0.10 per million, with
2,000,000 a month free (R8.6).

### R8.5 Keeping the cache off what must not be cached

- Default behaviour for the app: managed cache policy **CachingDisabled**
  (`4135ea2d-6df8-44a3-9df3-4b5a84be39ad`: minimum, default and maximum TTL 0, nothing in the cache
  key) with origin request policy **AllViewer** (`216adef6-5c7f-47e4-b989-5492eafa07d3`: all headers,
  cookies and query strings reach the origin). This is the safe default for a dynamic app: no
  response is ever served to another viewer.
- AWS's warning on every managed policy with a minimum TTL above 0 (CachingOptimized and others):
  CloudFront "will cache content for at least the duration specified in the cache policy's minimum
  TTL, even if the `Cache-Control: no-cache`, `no-store`, or `private` directives are present". So a
  cached behaviour is only for paths that are static by construction (for example hashed asset
  folders), never the default.
- The **UseOriginCacheControlHeaders** policy (`83da9c7e-98b4-4e11-a168-04f0df8e2c65`, minimum and
  default TTL 0) caches only what the origin marks cacheable; it includes all cookies and `Host` in
  the key. It is the option for apps that send correct `Cache-Control`; not the default.
- `Authorization`: if it is forwarded but not in the cache key, CloudFront "can serve the same cached
  response to both authorized and unauthorized viewers"; CachingDisabled avoids this.

### R8.6 Price

Pay-as-you-go (United States, Mexico and Canada; Europe, Israel and Türkiye, first 10 TB):

| Item | Price |
|---|---|
| Data out to the internet | First 1 TB a month free, then **$0.085/GB** (both regions above) |
| HTTPS requests | **$0.0100 per 10,000** (US/MX/CA); **$0.0120 per 10,000** (Europe) |
| HTTP requests | $0.0075 per 10,000 (US/MX/CA); $0.0090 per 10,000 (Europe) |
| Always free each month | 1 TB out, 10,000,000 HTTP/HTTPS requests, 2,000,000 CloudFront Function invocations |
| CloudFront Functions | $0.10 per 1 million invocations |
| Origin fetches from AWS origins (EC2, ALB, S3) | Free |

Flat-rate plans (per distribution, no overage charges): **Free $0** (1M requests, 100 GB),
**Pro $15** (10M, 50 TB), **Business $200** (125M, 50 TB), **Premium $1,000** (500M, 50 TB). Not
combinable with other offers. For a small app the pay-as-you-go always-free tier usually prices
the edge at **$0/month**; the estimate should show the per-GB and per-request rates above beyond it.
Since origin fetches from an AWS origin are free, the app's own egress (`$0.09/GB` from EC2/ALB, R7)
drops to CloudFront's rate for traffic served through it.

### R8.7 What this means for T3413 (for the lead)

- ADR 0038's `EdgeOriginIpFiltering` has no value for a security-group prefix list (R8.1). An honest
  definition needs a third value (for example `"aws-managed-prefix-list"`).
- CloudFront is only meaningful when the origin is in AWS, and only for `ec2-compose` and `ecs-*`
  (R8.1). The distribution, the prefix-list rule, the two certificates and the ALB header rule all
  live in the AWS target's own HCL (`packages/providers/aws/src/hcl`), not in the edge contract's
  server-shaped root render (`EdgeRootInput.ipv4Expr` and friends).

**Lead decision (2026-12-12):** CloudFront is built as one more choice of the AWS target's
`components.edge` (`cloudfront-acm`, `pins.cloudFront`), not as an edge-provider package; see
`tasks.md` wave 5.

### R8.8 The VPC origin: an internal ALB only CloudFront reaches (lead decision, #330's review)

**Checked:** 2026-12-12, official AWS pages (citations below).

- **What it is:** CloudFront reaches "Application Load Balancers (ALBs), Network Load Balancers
  (NLBs), and EC2 instances in private subnets" over "a private, secure connection", through "a
  service-managed elastic network interface (ENI) that CloudFront creates after you define your VPC
  origin resource". The origin is then not on the internet at all, so no shared secret is needed.
- **Requirements:**
  - **Internet gateway:** "You need to add an internet gateway to the VPC that has your VPC origin
    resources ... The internet gateway is not used for routing traffic to origins inside the
    subnet." OpsCrew's VPC has one; a pinned VPC gets a plan-time check (a route to one).
  - **Private subnet** "with at least one available IPv4 address" for CloudFront's ENI. OpsCrew's
    VPC always has two private subnets (`private_a`, `private_b`); a pinned VPC needs private
    subnets in two zones, as the ALB does anyway.
  - **The origin must be "fully deployed and in Active status"** before the VPC origin can use it;
    the VPC origin takes "up to 15 minutes" to deploy (the provider's default timeouts are 15m).
  - **Security group:** the origin needs one, admitting CloudFront by either "the CloudFront managed
    prefix list" ("For an IPv4 VPC origin, use only `com.amazonaws.global.cloudfront.origin-facing`")
    or CloudFront's service-managed group `CloudFront-VPCOrigins-Service-SG`, which exists only after
    the VPC origin is created ("further restrictive as it restricts the traffic only to your
    CloudFront distributions"). OpsCrew uses the IPv4 prefix list: it can be set before the VPC
    origin exists (one apply), and the internal ALB has no route from the internet anyway. The list
    keeps its weight of 55 (R8.1), so it gets its own security group.
  - **Not supported:** gRPC, Lambda@Edge origin triggers; inbound NACL rules aren't evaluated.
- **Who can use it:** the VPC origin is the account's own resource; "CloudFront supports sharing VPC
  origins across AWS accounts" only by sharing it explicitly (console or AWS RAM). OpsCrew shares
  nothing, so only the account's own distributions reach the ALB.
- **Regions:** VPC origins are supported in a listed set of commercial Regions, which includes all
  five OpsCrew offers (`us-east-1`, `us-west-2`, `eu-central-1`, `eu-north-1`, `ap-southeast-1`).
  Some zones are excepted: `use1-az3` (us-east-1), `usw1-az2` (us-west-1), `apne1-az3`
  (ap-northeast-1) and `cac1-az3` (ca-central-1). What happens when one of the ALB's subnets is in
  one is **unverified**, so OpsCrew stops the plan before any change when a private subnet the ALB
  uses is in one (an OpenTofu precondition on the VPC origin, reading the zone ids at plan time).
  OpsCrew's VPC takes the Region's first two zone names, which map to account-specific zone ids, so
  in such an account the fix is a pinned VPC with private subnets in supported zones; existing
  subnets are never moved.
- **Cost:** no charge of its own on the pricing page; origin fetches from AWS origins are free,
  "including origins in private subnets through VPC origins".
- **Terraform/OpenTofu:** `aws_cloudfront_vpc_origin` with one `vpc_origin_endpoint_config` block:
  `name`, `arn` (the ALB's), `http_port`, `https_port`, `origin_protocol_policy`, and
  `origin_ssl_protocols { items, quantity }`; it exports `id`, `arn` and `etag`; create, update and
  delete time out after 15 minutes by default. The distribution's `origin` names it in a
  `vpc_origin_config { vpc_origin_id }` block, with the ALB's DNS name as `domain_name`.
- **Switching an existing app:** an ALB's `Scheme` (`internet-facing | internal`) "Update requires:
  Replacement" (CloudFormation's reference for `AWS::ElasticLoadBalancingV2::LoadBalancer`), and
  "The DNS name of an internal load balancer is publicly resolvable to the private IP addresses of
  the nodes". So turning CloudFront on replaces the ALB, and the app is unreachable at the old ALB
  address until the domain points at CloudFront. OpsCrew keeps the ALB internet-facing until the
  apply that creates the distribution (once the certificates are issued), so that window is one
  apply plus DNS propagation. Internal ALBs use IPv4 ("Internal load balancers must use `ipv4`"),
  so the VPC origin is IPv4 and only the IPv4 prefix list is needed; viewers still reach CloudFront
  over IPv6.
- **No blocker found.** The fallback in `tasks.md` (a connector-owned ALB rule plus a
  KeyValueStore-fed Function) isn't needed.
- **Staging certificate names (#330's re-review, B3; a design choice, no new AWS facts):** an
  `aws_acm_certificate_validation` waits up to 75 minutes for a record, and OpsCrew writes records
  at Cloudflare only after the apply that creates a certificate. So each set of names has its own
  certificate resource:
  - the load balancer's `app` (the domain, never changed) and `www` (`www.<domain>`, attached with
    `aws_lb_listener_certificate`);
  - CloudFront's `cloudfront` (the domain) or `cloudfront_www` (both names).

  A run creates the certificates for new names and validates nothing. A later run reads the last
  apply's `cloudfront_certificate_names` output. Once the wanted names are there and their
  validation CNAMEs resolve to the expected values in public DNS (the check ACM makes; #330's
  second re-review), it records them in `edge.validatedNames`, and that run's apply validates them
  and moves the distribution. Drift renders from the recorded names.

### Citations (R8)
- CloudFront VPC origins (requirements, security group, sharing, Regions): https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html (checked 2026-12-12)
- `aws_cloudfront_vpc_origin` (arguments, timeouts): https://github.com/hashicorp/terraform-provider-aws/blob/main/website/docs/r/cloudfront_vpc_origin.html.markdown (checked 2026-12-12)
- ALB `Scheme` and `IpAddressType` (replacement on update; internal is IPv4): https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-elasticloadbalancingv2-loadbalancer.html (checked 2026-12-12)
- CloudFront managed prefix list: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/LocationsOfEdgeServers.html (checked 2026-12-12)
- Managed prefix list weights (CloudFront 55): https://docs.aws.amazon.com/vpc/latest/userguide/working-with-aws-managed-prefix-lists.html (checked 2026-12-12)
- Restricting an ALB origin to CloudFront (custom header, listener rule, HTTPS, rotation, prefix list): https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/restrict-access-to-load-balancer.html (checked 2026-12-12)
- Origin custom headers and the names CloudFront can't add: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/add-origin-custom-headers.html (checked 2026-12-12)
- Certificate requirements (`us-east-1`, SAN coverage): https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cnames-and-https-requirements.html (checked 2026-12-12)
- ACM DNS validation (record per domain and account, valid in any Region): https://docs.aws.amazon.com/acm/latest/userguide/dns-validation.html (checked 2026-12-12)
- HTTPS to a custom origin (certificate names, no self-signed): https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-https-cloudfront-to-custom-origin.html (checked 2026-12-12)
- Route 53 alias to CloudFront: https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/routing-to-cloudfront-distribution.html (checked 2026-12-12)
- CloudFront Functions event structure: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-event-structure.html (checked 2026-12-12)
- Managed cache policies: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-cache-policies.html (checked 2026-12-12)
- Managed origin request policies: https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-managed-origin-request-policies.html (checked 2026-12-12)
- CloudFront pricing (flat-rate): https://aws.amazon.com/cloudfront/pricing/ and pay-as-you-go: https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/ (checked 2026-12-12)
