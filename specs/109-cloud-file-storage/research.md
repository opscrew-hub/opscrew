# Research: 109 file storage for apps on AWS and Google Cloud

The decisions drawn from it are in `plan.md`. Points marked UNVERIFIED go into the live test.

```text
Read on 2026-12-25 from main (0ea894af4). No cloud account was contacted.
"UNVERIFIED" = not confirmed from an official page or from the code in this pass.
Paths are under packages/ unless they start with docs/ or specs/.

=====================================================================
0. WHAT MATTERS MOST
=====================================================================
1. AWS and GCP already have bucket HCL, but design never plans one. It only survives from 0.2.17 plans (withKeptBucket).
2. No AWS compute gives the app S3 rights today. ECS has an execution role but no task role; the EC2 role exists only
   for Route 53 DNS-01; the Lambda role has logs and secrets only. GCP already grants the runtime service account
   roles/storage.objectUser on the bucket.
3. Neither cloud gives the app a bucket name, region or endpoint.
4. retarget refuses every managed cloud (cloudNoMove). The issue's "moving the files with retarget" has no base there.
5. destroy on AWS/GCP has no data question (no --delete-data path); a bucket with files makes the apply fail part-way.
6. Terraform stores google_storage_hmac_key's secret in state in plain text, so HMAC keys must be made outside it.

=====================================================================
1. THE CODE
=====================================================================

1.1 Storage on a server (the model to copy)
- detect/src/storage.ts: S3_CLIENTS (144), detectObjectStorage (173): client, presignedUploads, variables
  (names ending BUCKET or BUCKET_NAME, and S3-like *ENDPOINT*; client-exposed names excluded).
- detect/src/services.ts:167, 383-438: which dependencies mean "s3" (boto3 only with an S3 client in Python code;
  django-storages with its s3/boto3 extra or boto3 beside it).
- agents/src/design/storage.ts: EXPECTED_USE / expectedStorageUse (by user scale), sellsBuckets (155),
  storageOffers (198: Garage, the provider's bucket, R2), storagePrice, storageOfferText.
- agents/src/design/plan.ts: storageEnv (688) adds AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION,
  AWS_ENDPOINT_URL_S3, the app's own bucket/endpoint names, AWS_DEFAULT_REGION and AWS_USE_PATH_STYLE_ENDPOINT
  when read. All "derived"; keys secret.
- agents/src/shared/app-env.ts: STORAGE_VARIABLES (~493), storageVariableKind (507), storageValue (579; path-style
  "true"), serviceFilledNames (648).
- iac-templates/src/infra/storage.ts: bucket root (cors_rule ~270-283: GET/PUT/POST, headers *, expose ETag,
  max age 3600), corsOrigins (~119: the domain and www; refuses without a domain), prevent_destroy.
- agents/src/provision/storage.ts: the user's key (requireStorageKey 410), applyStorage (1559), importBucket.
- plan-schema/src/plan.ts:2187: storage.objectStorage is REFUSED on managed clouds. Their bucket is
  target.components.storage, a different place.

1.2 Azure (#540 / PR #558)
- providers/azure/src/design.ts:250-258: components.storage = blob-storage when facts have "s3" (GRS for
  production-ha, price 0 then repriced); warning at 322-327 that Blob doesn't speak S3.
- providers/azure/src/hcl/index.ts: renderStorageTf (1278): account, private endpoint, "Storage Blob Data
  Contributor" for the runtime identity; outputs storage_url (~1562) and the client id.
- providers/azure/src/pricing.ts:241. docs/guide/azure.md:298-308.
- Azure gives NO storage env settings; the app must be rewritten to Azure's SDK. So Azure is a model for design,
  price and identity, not for "the app gets the settings it reads".

1.3 AWS today
- Design: providers/aws/src/design.ts:531-534 warns "OpsCrew creates no bucket". agents/src/aws/design.ts:70-80,296
  withKeptBucket carries over an earlier bucket. agents/src/shared/managed-apply.ts:~74 says to remove
  components.storage if the name is taken.
- HCL: providers/aws/src/hcl/index.ts renderStorageTf (2092): aws_s3_bucket.uploads with
  bucket_prefix opscrew-<app>-<env>-, public access block, AES256, versioning Enabled; output uploads_bucket_name
  (~2268). No CORS, no ownership controls, no TLS-only policy, no lifecycle, no IAM grant. The header comment
  "served via CloudFront OAC" matches nothing in that function. S3 gateway endpoint at ~620.
- Compute kinds: plan-schema/src/aws.ts:23-31: ec2-compose, lightsail-containers, ecs-fargate, ecs-ec2,
  lambda-web, lambda-event. (selectCompute: providers/aws/src/design.ts:81.)
- IAM: aws_ecs_task_definition app (1898) and worker (1423) set no task_role_arn (no match in the package);
  ecs_task_execution role (~1876) reads secrets. ec2-compose: ec2_caddy_dns role only with Route 53, hop limit 2
  then, else 1 (~1620-1630): containers on the bridge network cannot reach the role at 1.
  ecs-ec2 hop limit 1 on purpose (~1218-1225). lambda_exec (~1707): logs and secrets.
- Env: providers/aws/src/ecs-task.ts:344-383 checkedEnvironment: plain variables ONLY on ecs-fargate and ecs-ec2.
  Other computes get settings through the gathered values (agents/src/provision/managed-values.ts, appEnvText ~934;
  agents/src/aws/server.ts:126 for ec2-compose). Plain values from the plan: agents/src/design/managed-php.ts
  managedAppEnv (491), takesPlainEnv (475). Exact path per compute for a non-secret bucket name: check in plan.md.
- Guardrail/policy: s3BlockPublicAccess (plan-schema/src/aws.ts ~212); secops/src/policies/aws.ts and its tests.
  drift: agents/src/drift/infra.ts:326 mirrors cors_rule.

1.4 Google Cloud today
- Design: providers/gcp/src/design.ts:204-209 warns "no bucket". agents/src/gcp/design.ts:120-126,170 withKeptBucket.
- HCL: providers/gcp/src/hcl/index.ts renderStorageTf (819): google_storage_bucket.app, name
  hashedGcpId(opscrew, <app>-<env>-assets), location = region, uniform access, public_access_prevention enforced
  (inherited if guardrails.privateStorage=false), force_destroy=false; bucket IAM member storage.objectUser for
  google_service_account.runtime. No CORS, versioning, soft-delete setting or lifecycle.
- Compute kinds: plan-schema/src/gcp.ts:15: cloud-run, compute-engine. selectCompute in design.ts only picks
  cloud-run; compute-engine is the alternative/--set.
- Compute Engine VM: runtime service account with scopes cloud-platform (hcl ~560-564). Its deploy program is
  providers/gcp/src/compute-engine.ts (reads secrets with a metadata token).
- Env: hcl/index.ts checkedGcpAppEnv (~1033): plain variables ONLY on cloud-run.
- Policy: secops/src/policies/gcp.ts (~287 gcp-gcs-private-uniform, ~203 no public IAM). Note ~59-61 which
  bucket IAM types are allowed.

1.5 design, status, destroy, retarget, detection
- design: AWS/GCP say "no bucket, give your own" (docs/guide/aws.md:~146-155, gcp.md:~140-144). An old bucket
  stays. agents/src/shared/cloud-data.ts: aws_s3_bucket / google_storage_bucket are kind "bucket"; designLossTexts
  and deletedDataTexts (66) warn; deletesText (48): "<cloud> refuses that while it has files: copy, then empty".
- status: agents/src/status/cloud.ts -> runAwsStatus/runGcpStatus -> connector.readStatus
  (ManagedCloudStatusSummary, contracts/src/managed-provider.ts:108, has services[]). No bucket in AWS/GCP
  connectors. I also found no bucket line in status/run.ts for server buckets (only storage servers, ~720-730):
  "status as on a server" should be specified, not assumed.
- destroy: agents/src/destroy/run.ts destroyAtCloud (684) -> agents/src/aws/operations.ts runAwsDestroy (848):
  one approval, app name typed, plan applied. No data option. Server buckets: destroy/storage.ts
  planBucketDeletion (135), deleteBucket (240), with --delete-data (cli/src/commands/destroy.ts ~258).
- retarget: agents/src/retarget/start.ts:285 cloudNoMove, thrown at 1245 and 1286. Server bucket copy:
  retarget/bucket.ts movingBucket (60), copyBucket (234, rclone); infra root holds both buckets.
- detection knows the client package, whether it presigns uploads, and bucket/endpoint names. It does NOT know
  whether the code passes keys explicitly, sets an endpoint, or uses POST-policy uploads.

=====================================================================
2. AWS (official documentation)
=====================================================================

2.1 Using the role without keys
All SDKs walk a credential chain that includes the container provider (ECS) and IMDS (EC2); renewal is automatic.
  https://docs.aws.amazon.com/sdkref/latest/guide/standardized-credentials.html
ECS task role: separate from the execution role, required for S3, works on Fargate and EC2; trust
ecs-tasks.amazonaws.com with aws:SourceAccount/SourceArn. On ECS on EC2, containers are not a security boundary
and need IMDS blocked (which hop limit 1 already does for bridge mode).
  https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html
EC2: the IMDSv2 token's hop limit defaults to 1; containers may need more.
  https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-service.html
Lambda: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, AWS_REGION, AWS_DEFAULT_REGION are set by
Lambda from the execution role and are RESERVED (cannot be configured).
  https://docs.aws.amazon.com/lambda/latest/dg/configuration-envvars.html
Lightsail containers: no AWS page found that gives a container an application IAM role (only an ECR puller role;
"Lightsail does not support service roles"). UNVERIFIED as a hard "no".
  https://docs.aws.amazon.com/lightsail/latest/userguide/security_iam_service-with-iam.html

2.2 What each client still needs
Region has no default in the SDKs: set AWS_REGION; boto3 reads AWS_DEFAULT_REGION, so set both.
  https://docs.aws.amazon.com/sdkref/latest/guide/feature-region.html
Whether ECS injects AWS_REGION by itself: UNVERIFIED (set it anyway). Endpoint: set none on AWS.
Path style: leave unset/false on AWS.

Client             | Role without keys | App still needs              | Trap
AWS SDK JS v3      | yes (chain)       | region, bucket               | code that passes credentials: {env keys}
boto3              | yes               | AWS_DEFAULT_REGION, bucket   | same
django-storages    | yes (last step is boto3's session) | AWS_STORAGE_BUCKET_NAME, AWS_S3_REGION_NAME | keys in env win
Laravel Flysystem  | yes: sets credentials only if key AND secret non-empty | AWS_BUCKET, AWS_DEFAULT_REGION | empty key is fine
Rails Active Storage | yes if access_key_id/secret are omitted from storage.yml | bucket, region | storage.yml names keys from credentials/ENV
Go SDK v2, .NET, Java 2 | yes (chain)  | region, bucket               | app-specific names
Sources:
  https://django-storages.readthedocs.io/en/latest/backends/amazon-S3.html
  https://laravel.com/docs/12.x/filesystem/sections/2-configuration.md
  https://raw.githubusercontent.com/laravel/framework/12.x/src/Illuminate/Filesystem/FilesystemManager.php
  https://guides.rubyonrails.org/active_storage_overview.html  (lists s3:ListBucket, PutObject, GetObject,
  DeleteObject as the needed rights; says omitting region too falls back to the SDK chain)
Keys left in the app's .env override the role in every row (static keys come first in the chain).

2.3 Presigned URLs with role credentials
SDK maximum 7 days with IAM user keys; with temporary credentials the URL dies when the credentials do.
ECS task credentials rotate every 1-6 hours; EC2 instance profile about 6 hours. So a long-lived download link
(email, stored URL) does not work on a role. Lambda's session lifetime: UNVERIFIED.
  https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html

2.4 Browser upload CORS
AllowedOrigins, AllowedMethods (GET PUT POST DELETE HEAD), AllowedHeaders, ExposeHeaders, MaxAgeSeconds.
  https://docs.aws.amazon.com/AmazonS3/latest/userguide/ManageCorsUsing.html
Rails direct upload needs PUT with Content-Type, Content-MD5, Content-Disposition (Rails guide above).
The server template (GET/PUT/POST, *, ETag) covers that.

2.5 Bucket settings
  https://docs.aws.amazon.com/AmazonS3/latest/userguide/security-best-practices.html
- ACLs disabled (bucket owner enforced): the default for new buckets.
- SSE-S3 encryption: the default on every bucket. SSE-C is disabled by default for new buckets since April 2026.
- Block Public Access: recommended; set all four (current HCL does). TLS-only: a bucket policy denying
  aws:SecureTransport=false (missing today). Versioning: recommended (on today); it keeps old versions billed and
  means a delete leaves versions behind, so add a noncurrent-version expiry and abort-incomplete-upload rule.
- The page also recommends the account-regional namespace (bucket_namespace in Terraform, forces new).

2.6 Terraform (hashicorp/aws)
aws_s3_bucket: bucket, bucket_prefix, bucket_namespace force new; force_destroy (default false) deletes all
objects and only counts after an apply that set it.
  https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/website/docs/r/s3_bucket.html.markdown
Companions: aws_s3_bucket_public_access_block, _server_side_encryption_configuration, _versioning (in the HCL);
to add: _cors_configuration, _policy (bucket, policy), _lifecycle_configuration, optionally _ownership_controls;
aws_iam_role + aws_iam_role_policy for the task role; task_role_arn on aws_ecs_task_definition.
  https://raw.githubusercontent.com/hashicorp/terraform-provider-aws/main/website/docs/r/s3_bucket_policy.html.markdown
UNVERIFIED from docs (provider behaviour as I know it): changing "bucket" on a companion replaces it; a task
definition change makes a new revision; instance profile and hop limit change in place (check with a plan test;
an ec2-compose replacement would delete server data).

=====================================================================
3. GOOGLE CLOUD (official documentation)
=====================================================================

3.1 S3-compatible XML API with HMAC keys
Endpoint https://storage.googleapis.com, region "auto", HMAC access id and secret, AWS4-HMAC-SHA256 with x-amz-*.
  https://docs.cloud.google.com/storage/docs/aws-simple-migration
  https://docs.cloud.google.com/storage/docs/interoperability
  https://docs.cloud.google.com/storage/docs/authentication/signatures
HMAC keys: per service account, at most 10; secret shown once; up to 60 s before a new key works; deletion is
immediate; rotate by create, switch, delete; org policy restrictAuthTypes can forbid them entirely.
  https://docs.cloud.google.com/storage/docs/authentication/hmackeys
Multipart: up to 10,000 parts, 5 MiB-5 GiB each; unfinished uploads stay forever (needs a lifecycle rule).
  https://docs.cloud.google.com/storage/quotas
aws-chunked is accepted with V4 signatures.  https://docs.cloud.google.com/storage/docs/xml-api/reference-headers
Missing or different S3 features: Google's pages I read give NO list. UNVERIFIED: multi-object delete,
object tagging, browser POST-policy uploads, S3 ACL/policy calls.
AWS SDKs since late 2024 send CRC32 checksums by default (request_checksum_calculation=WHEN_SUPPORTED).
  https://docs.aws.amazon.com/sdkref/latest/guide/feature-dataintegrity.html
UNVERIFIED but important: that default is widely said to break uploads to non-AWS S3 services; the usual remedy is
AWS_REQUEST_CHECKSUM_CALCULATION=when_required and AWS_RESPONSE_CHECKSUM_VALIDATION=when_required. No Google page
says either way. Needs a live test (founder, costs money) before "S3 apps work on GCS" is claimed.
Presigned URLs: V4, at most 7 days, XML endpoint only; signed locally with the HMAC secret.
  https://docs.cloud.google.com/storage/docs/access-control/signed-urls
AWS_ENDPOINT_URL_S3 support per SDK version: UNVERIFIED here (OpsCrew already relies on it on servers).
Laravel reads AWS_ENDPOINT; django-storages AWS_S3_ENDPOINT_URL (set the region too).

3.2 Native client with the attached service account
Cloud Run: client libraries get tokens from the metadata server (ADC); no key file.
  https://docs.cloud.google.com/run/docs/securing/service-identity
Compute Engine: cloud-platform scope recommended, IAM roles limit it (already set).
  https://docs.cloud.google.com/compute/docs/access/service-accounts
Containers under Compose reaching the VM's metadata server: UNVERIFIED (likely; test).
Signed URLs without a key: IAM Credentials signBlob (most client libraries support it).
Needs iam.serviceAccounts.signBlob on the signing account (grant the runtime account on itself, e.g.
roles/iam.serviceAccountTokenCreator; role name UNVERIFIED here) and the API iamcredentials enabled (UNVERIFIED).
  https://docs.cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/signBlob
  https://docs.cloud.google.com/storage/docs/authentication/signatures
Rails: service GCS with iam: true does this (Rails guide above).
This mode needs code that uses Google's SDK. An app on an S3 SDK cannot use the attached account.

3.3 CORS, access, deletion
CORS set on the bucket applies to the XML API (where signed URLs live); the JSON API ignores it.
  https://docs.cloud.google.com/storage/docs/cross-origin
Public access prevention does not affect signed URLs.
  https://docs.cloud.google.com/storage/docs/public-access-prevention
Soft delete is on by default, 7 days, billed; 0 disables it; a deleted bucket stays recoverable for that time.
  https://docs.cloud.google.com/storage/docs/soft-delete

3.4 Terraform (hashicorp/google)
google_storage_bucket: location cannot change (replacement); name is the identity (replacement, UNVERIFIED in the
docs); uniform_bucket_level_access, public_access_prevention, cors, versioning, soft_delete_policy,
lifecycle_rule, force_destroy: in place (UNVERIFIED in the docs).
  https://raw.githubusercontent.com/hashicorp/terraform-provider-google/main/website/docs/r/storage_bucket.html.markdown
google_storage_bucket_iam_member (in the HCL); google_service_account_iam_member (self signBlob).
google_storage_hmac_key: service_account_email, state; the secret is kept in state IN PLAIN TEXT. Do not use it.
  https://raw.githubusercontent.com/hashicorp/terraform-provider-google/main/website/docs/r/storage_hmac_key.html.markdown

=====================================================================
4. PRICES
=====================================================================
AWS, from the public price list files (published 2026-12-14/16):
  https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/<region>/index.json
  https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSDataTransfer/current/<region>/index.json
S3 Standard             | us-east-1         | eu-central-1
storage, first 50 TB    | $0.023 /GB-month  | $0.0245
PUT/COPY/POST/LIST      | $0.005 /1,000     | $0.0054
GET and other           | $0.0004 /1,000    | $0.00043
internet egress, 10 TB  | $0.09 /GB         | $0.09
The first 100 GB of egress a month is free across the account: https://aws.amazon.com/s3/pricing/

Google Cloud: https://cloud.google.com/storage/pricing
Standard regional storage  about $0.020 /GiB-month (us-east1; the page text gave one rate; europe-west3 is
                           UNVERIFIED and is likely higher: read the SKU before pricing it)
Class A                    $0.005 /1,000
Class B                    $0.0004 /1,000
internet egress            $0.12 /GiB (0-10 TiB; Australia $0.19, China $0.23)
Always free (us-east1, us-central1, us-west1 only): 5 GB-months, 5,000 A, 50,000 B, 100 GB egress from
North America. Soft-deleted objects are billed.
With expectedStorageUse (10/50/250/1000 GB stored; 50/250/1000/5000 GB egress) egress is the main cost,
so the price line must include it.
```
