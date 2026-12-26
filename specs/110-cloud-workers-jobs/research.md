# Research: 110 workers and scheduled jobs on the clouds

The decisions drawn from it are in `plan.md`. Points marked UNVERIFIED go into the live test.

```text
Date 2026-12-25. Code paths are under packages/ at main 0ea894af4. Official docs only; no cloud
account contacted. "UNVERIFIED" = no official page read says it. [Xn] = source list at the end.

=== PART 1: THE CODE ===

1.1 Definition (plan-schema/src/components.ts)
- WorkerSchema 64-114: name, command, source, count 1-10, single (count 1, no servers), stopGraceSeconds
  5-600 (30), memoryMb (256), enabled, servers[].
- CronJobSchema 121-137: name, schedule (5 fields, optional seconds and year, or @macro: supercronic
  syntax, lines 124-127), exactly one of command / route, enabled. UTC (117-119). No timeout, retry or
  memory field.
- ProcessesSchema 140-145. Name rule /^[a-z][a-z0-9-]*$/ (31), no length limit; reserved names 20-28
  (cron job names use the regex only, 123).

1.2 On a server (iac-templates/src)
- runtime/components.ts renderProcesses 991-1048: a Compose service per worker (restart unless-stopped,
  no port or healthcheck, mem_limit, stop_grace_period, deploy.replicas) and one "cron" service on the
  app server only. workerStart 823; oneOffStart 902-915; execScript 865-884 (worker = PID 1).
- crontab() 784-815: CRON_TZ=UTC; a command line is "<schedule> <command>"; a route line is a probe in the
  image's runtime. ROUTE_CALLS 755-775: GET http://app:<port><route> with Authorization: Bearer
  $CRON_SECRET, non-2xx fails. Refused when app.build.probe is none or wget (797-805).
- supercronic pinned into the image: docker/stacks.ts supercronicAdd 84, supercronic 92-98.
- Overlap: supercronic skips a run while the last one runs (comment components.ts:778). No job timeout
  and no retry anywhere in the code. cron stop grace 10s (1043). Memory cronMemoryMb 951-960.
- Logs: container stdout. The server agent offers app, workers, cron (runtime/agent.ts:101).
- CRON_SECRET: generated for route jobs, agents/src/design/plan.ts:436,466; declared/apply.ts:405-425;
  shared/app-env.ts:646-651; rotation "both" rotate/app-values.ts:332.
- Jobs come from vercel.json and cron.php: agents/src/design/components.ts cronFor 916-955; route jobs
  the image can't call are turned off, 967-1017.

1.3 AWS today
- Compute kinds (plan-schema/src/aws.ts:23-30): ec2-compose, lightsail-containers, ecs-fargate, ecs-ec2,
  lambda-web, lambda-event. The HCL renderer supports all but lambda-event (providers/aws/src/hcl/
  index.ts:1914).
- ECS workers: hcl renderEcsWorkers 1374-1450 (service per worker; single = min 0% / max 100%;
  ignore_changes task_definition); ecs-task.ts checkedWorkers 399-449, ecsWorkerStopTimeout 317-322
  (Fargate capped), ecsWorkerCopiesMb ~261-284, checkEcsEc2Fit 171.
- Deploy: aws/src/workflow.ts ecsDeployStep 197-345 registers a revision per worker, update-service,
  wait services-stable. No RunTask or schedule anywhere in main.
- ec2-compose: no AWS workflow (workflow.ts:360-363); OpsCrew's server deploy over SSH. Workers run by
  the server renderer. Cron does not because design writes cron: [] (agents/src/aws/design.ts:264,522).
  Likely the cheapest fix of all (verify by rendering).
- Lightsail and Lambda refuse workers: hcl/index.ts:2274-2281; agents/src/aws/design.ts:416-422.
- lambda-web function: timeout 30s, 512 MB (hcl/index.ts:373-380); secrets are read by
  the function itself from SSM / Secrets Manager (hcl/index.ts 1662-1700).
- status: aws/src/connector.ts readStatus 640-690 (web + each worker service). logs: readLogs 737-770,
  one group /opscrew/<app>/<env>/app (stream prefix = container name); agents/src/logs/cloud.ts:47-66.
- Prices: aws/src/pricing.ts 292-336 (each worker copy priced, plus a public IPv4 per task unless NAT);
  agents/src/aws/design.ts 62-130 (workerLoad).

1.4 Google Cloud (kinds: cloud-run, compute-engine; plan-schema/src/gcp.ts:15). Neither runs workers/cron.
- cloud-run: providers/gcp/src/hcl/index.ts:598-649 (google_cloud_run_v2_service, cpu_idle = true,
  lifecycle ignores image/env); deploy gcp/src/workflow.ts:162-175 (gcloud run deploy).
- compute-engine: gcp/src/compute-engine.ts (compose with app and caddy, 93-167); deploy workflow.ts:161
  (gcloud compute ssh through IAP). Workers and a cron service could be added to that compose file.
- status: gcp/src/connector.ts readStatus 287-333; logs readLogs 384-424, filtered to
  cloud_run_revision or gce_instance only (jobs and worker pools would be missed).
- Prices: gcp/src/pricing.ts gcpComputeMonthlyUsd 94-109 (fixed figures, not per vCPU).

1.5 Azure (kinds: container-apps, app-service, vm-compose; plan-schema/src/azure.ts:15). None runs them.
- container-apps: providers/azure/src/hcl/index.ts 900-995 (environment + one app with ingress, revision
  Single, grace 0-600 checked at 892-897); deploy azure/src/workflow.ts ~415-515 (az containerapp
  secret set, update, revision rollback).
- app-service: hcl/index.ts 718-800 (service plan, linux web app); deploy workflow.ts 230-311 (stops
  and starts the web app).
- vm-compose: azure/src/server.ts composeFile 21-~70 (app + caddy), script 228-313; deploy through
  az vm run-command (workflow.ts:394).
- status: azure/src/connector.ts readStatus 753-815 (app, site or VM only). logs: readLogs 862-924, a
  union over ContainerAppConsoleLogs_CL, AppServiceConsoleLogs, Syslog for the whole workspace
  (stream = container name), so Container Apps jobs would likely already show.
- Prices: azure/src/pricing.ts 51-57, 223-226 (containerAppsCpuMonthly 32.2/vCPU, GB 7.9, network 25.55).

1.6 What design says (#540)
- agents/src/design/idle-processes.ts 1-56 names idle workers and cron jobs: AWS only cron, Azure and
  Google both. Called at agents/src/aws/design.ts:426, azure/design.ts:585-586, gcp/design.ts:291-292.
  Azure and Google write processes {workers: [], cron: []} (azure:653, gcp:353).
- agents/src/design/background-jobs.ts 56-68: warns when job libraries exist but no worker was found.

1.7 stop / start
- agents/src/app-control/plan.ts:531-537 refuses stop/start/restart on AWS, Azure and Google Cloud
  altogether. So "stop and start include them" is a new feature for the web app too, not an extension.

1.8 Feature 104 one-off job (packages/providers/*/src/hcl/data-task.ts)
- AWS renderDataTask 29: its own ECS cluster, log group, bucket, roles (64-150...); a Fargate task
  OpsCrew starts with RunTask; awsBehindNat 34 decides the public address.
- GCP 13-160: google_cloud_run_v2_job, direct VPC access, max_retries 0, timeout 86400s, secret
  reference added per run; enables run.googleapis.com on compute-engine (19-25).
- Azure dataTaskPlace 14-24: azurerm_container_app_job in the app's environment on container-apps; any
  other compute needs an environment of its own, which "Azure charges for all month" (opt-in only).
  Job 93-128: manual trigger, Consumption profile, Key Vault login.
- Reusable patterns: job name hashing (gcp 80, hashedGcpId 49), ignore_changes for env/secret.

=== PART 2: AWS ===

2.1 EventBridge Scheduler -> ECS task
- Targets ECS RunTask as a templated target [A2][A9]. TF aws_scheduler_schedule: target.ecs_parameters
  {task_definition_arn, launch_type, network_configuration, task_count 1-10, capacity_provider_strategy}
  [T1]. Forces replacement: name, name_prefix, group_name [T1].
- Name 1-64 of [0-9a-zA-Z-_.]; group name the same; description 0-512 [A4].
- Cron: 6 fields (minute hour day-of-month month day-of-week year); day-of-week 1-7 = SUN-SAT; one of
  the two day fields must be "?" [A1]. NOT the server syntax: AWS itself says a crontab line can't be
  copied [A1]. Also rate() [A1].
- Time zone: any, default UTC (schedule_expression_timezone) [A1][T1]. 60 s precision [A1].
- Overlap: nothing documented prevents it; each firing is a RunTask. UNVERIFIED as a statement, but no
  option exists in [T1].
- Retries: at-least-once delivery [A3]; retry_policy 0-185 attempts, age 60-86400 s [A5]. These retry
  the RunTask call, not a task that exits non-zero (UNVERIFIED, follows from RunTask being async).
  Optional SQS dead-letter queue [T1].
- IAM: a role trusting scheduler.amazonaws.com; AWS recommends aws:SourceArn (schedule-group ARN) or
  aws:SourceAccount [A6][A7]. Needs ecs:RunTask on the task definition and iam:PassRole on the
  execution and task roles (UNVERIFIED here; see [A8] for RunTask's ARN matching).
- Task definition: "family" without revision runs the latest ACTIVE one; the IAM resource must match
  the ARN form given [A8]. So a schedule on the family ARN follows every deploy without touching the
  schedule (whether Scheduler accepts a revision-less ARN is UNVERIFIED; else the deploy updates the
  schedule).
- Price: 14,000,000 invocations a month free, then $1.00 per million [A10]. Default 1,000 TPS [A11].
- Task price: per second, 1 minute minimum, from image pull [A12]. us-east-1 example rates: x86
  $0.000011244/vCPU-s, $0.000001235/GB-s; ARM $0.0000089944 and $0.0000009889 [A12].
  0.25 vCPU / 0.5 GB ARM: about $0.00017 per run-minute; as an always-on worker about $7.21 a month,
  plus a public IPv4 as pricing.ts counts it.
- Smallest Fargate size 0.25 vCPU / 0.5 GB [A13].
- Maximum run time: no limit found for a standalone task (UNVERIFIED): a timeout must be built in.

2.2 ECS workers on deploy
- SIGTERM (STOPSIGNAL), then SIGKILL after stopTimeout [A14]; default 30 s, max 120 s (Fargate) [A15].
  So stopGraceSeconds above 120 is silently capped by ecsWorkerStopTimeout.
- Logs: awslogs driver to CloudWatch [A16].
- ECS service name up to 255 letters, numbers, hyphens, underscores [A17].

2.3 Lambda (lambda-web)
- Function maximum 900 s [A18]. No long-running process, so no worker.
- Lambda Web Adapter passes non-HTTP events (a Scheduler invoke) to AWS_LWA_PASS_THROUGH_PATH, default
  /events, not to the cron route and without a bearer header [A19].
- Scheduler can invoke Lambda [A20]; async failures are retried by Lambda (up to 6 h) [A21].
- EventBridge API destinations time out after 5 s [A22] and are not a Scheduler templated target:
  poor fit for cron routes.
- Workable: a small OpsCrew-written caller function that reads CRON_SECRET from the secret store and
  GETs the public route; the app's own limit is its 30 s timeout. Commands: a second function from the
  same image would not behave as a shell (the image's entrypoint is the web server): not recommended.

2.4 Lightsail containers: a container service has no schedule or worker shape in OpsCrew (refused
today). No Lightsail doc was read: UNVERIFIED that none exists. A route job can use the caller function.

2.5 EC2 with Compose: the server behaviour (1.2) applies unchanged.

=== PART 3: GOOGLE CLOUD ===

3.1 Worker pools
- GA since 2026-04-14 (release notes) [G1]. Note: the how-to page still shows a "Preview / Pre-GA" block
  further down [G2]; it may belong to one sub-feature (UNVERIFIED).
- No endpoint or port, no automatic scaling; an update creates a new revision [G3]. Manual instance
  count, default 1, 0 disables [G4]. CPU autoscaling is Preview [G1].
- Regions: the Cloud Run region list [G5]; per-region availability of pools UNVERIFIED.
- Size: CPU page states min 1 vCPU, max 8 [G6] (its own text also mentions 0.08-<1: conflicting);
  memory min 512 MiB [G7].
- Price (us-central1, on demand): $0.000011244/vCPU-s, $0.000001235/GiB-s; free 384,204 vCPU-s and
  728,744 GiB-s a month; billed the whole time it runs [G8][G4]. 1 vCPU + 512 MiB all month about
  $31.17 before the free tier.
- Name: max 49 characters, unique per region and project, not the same as a service name, can't be
  renamed [G2]. Quota 1000 per project and region [G9].
- TF google_cloud_run_v2_worker_pool: scaling {scaling_mode, manual_instance_count,
  min_instance_count}, deletion_protection default true, description max 512 [T2]. Forces replacement:
  name, location, project (provider source) [T5].

3.2 Service with minimum instances (the alternative)
- A service container must serve requests on a port; OpsCrew's sets cpu_idle = true, so a background
  loop gets no steady CPU. Instance-based billing: $0.000018/vCPU-s, $0.000002/GiB-s, billed for the
  instance's whole life [G8]. 1 vCPU + 512 MiB with min 1: about $49.93 before free tier.
  Worker pool is cheaper and needs no port: a service is not a fit for a worker.

3.3 Cloud Run jobs + Cloud Scheduler
- Scheduler calls POST https://run.googleapis.com/v2/projects/P/locations/R/jobs/J:run with an OAuth
  token of a service account holding roles/run.invoker [G10].
- Task timeout: default 10 min, max 168 h [G11]; an attempt can be interrupted by maintenance [G11].
- Retries: max_retries per task, default 3 [G12]; set 0 explicitly for server parity.
- Parallel tasks in one execution are set by task_count/parallelism; overlapping executions of one job
  are not prevented (up to 1000 running executions per project and region [G9]); UNVERIFIED as an
  explicit statement.
- Exit 0 = success; a job must not listen on a port [G13].
- Cloud Scheduler: unix-cron 5 fields, day-of-week 0 or 7 = Sunday, day-of-month and day-of-week are
  OR-ed, tz database time zone [G14]. At-least-once: may rarely run twice [G15]. Default retry count 0;
  a retrying job may skip the next run [G16]. Name: letters, digits, hyphen, underscore, max 500;
  description max 500 [G17]. attempt_deadline 15 s - 30 min for HTTP [T4] (only the :run call).
- Scheduler price: $0.10 per job per 31 days, 3 free jobs per billing account; paused jobs count [G18].
- Job price: instance-based rates, 1 minute minimum per instance [G8]; free 240,000 vCPU-s and 450,000
  GiB-s. 1 vCPU / 512 MiB: about $0.00114 per run-minute (every 5 minutes about $10 before free tier).
- Size: min 512 MiB [G19]; CPU min 0.08 vCPU, more than 512 MiB needs 0.5 vCPU, more than 1 GiB needs
  1 vCPU [G20].
- TF: google_cloud_run_v2_job (template.template.timeout, max_retries; task_count, parallelism;
  deletion_protection default true) [T3]; google_cloud_scheduler_job (schedule, time_zone,
  attempt_deadline, retry_config.retry_count 0-5, paused, http_target) [T4]. Forces replacement: job
  name/location/project; scheduler name/project/region [T5]. Job names: keep to 49 as data-task does
  (execution name + token must be under 63 [G21]).

3.4 Shutdown, logs
- SIGTERM, 10 s, SIGKILL: services, jobs (timeout or cancel) and worker pools [G13]. A worker's
  stopGraceSeconds above 10 can't be honoured: design must say so.
- Log resource types: cloud_run_job, and for pools cloud_run_workerpool per [G22] but
  cloud_run_worker_pool per [G23]: verify on a live project or query both.
- Jobs and pools reach the VPC with direct VPC egress as data-task does [G13].

3.5 Compute Engine: add worker services and the cron service to the existing compose file; same
behaviour as a server.

=== PART 4: AZURE ===

4.1 Container Apps without ingress (worker)
- Omit the ingress block [T6]. Without ingress set min_replicas >= 1 or a custom scale rule, else it
  scales to zero and never starts again [M1]. Max replicas up to 1000 [M1].
- Sizes on Consumption: from 0.25 vCPU / 0.5 GiB in fixed combinations [M2].
- Price (eastus2 retail API [M5]): active $0.000024/vCPU-s, $0.000003/GiB-s; idle $0.000003/vCPU-s,
  $0.000003/GiB-s. Idle applies only at min replicas, under 0.01 vCPU and under 1,000 B/s received [M3].
  Free per subscription and month: 180,000 vCPU-s, 360,000 GiB-s [M3]. 0.25/0.5 all month: about $5.91
  idle to $19.71 active, before the free grant. Price page [M4].
- Deploy: new revision; single mode switches with zero downtime [M6], so old and new may briefly run
  together (for a worker without ingress UNVERIFIED): matters for single: true.
- SIGTERM, SIGKILL after 30 s by default [M6]; termination_grace_period_seconds [T6], 0-600 as the
  code checks (Microsoft page for the 600 limit not read: UNVERIFIED).
- TF azurerm_container_app: name, environment, resource group force replacement [T6]. Name max 32,
  lower-case letters, digits, hyphens, start letter/digit, no "--" [M7][T8].

4.2 Container Apps jobs (schedule)
- Cron: 5 fields, evaluated in UTC [M8]. @macros and seconds: UNVERIFIED, translate to 5 fields.
- replicaTimeout (seconds), replicaRetryLimit (0 = no retry), parallelism, replicaCompletionCount [M8].
  Maximum replicaTimeout: not stated in the page (UNVERIFIED).
- Overlap: not documented (UNVERIFIED; assume a new execution starts beside a running one).
- No ingress, no revisions; updates apply directly [M6][M3]. A running execution during a job update:
  UNVERIFIED (expected to finish on the old template).
- Whoever can start a job can read its secrets through an override template [M8]: relevant to IAM.
- Logs: ContainerAppConsoleLogs_CL, ContainerGroupName_s starts with the execution name [M9][M10].
- Price: active rate from start to end, nothing between runs [M3][M4]; 0.25/0.5 about $0.00045 per
  run-minute; shares the free grant.
- TF azurerm_container_app_job: schedule_trigger_config {cron_expression, parallelism,
  replica_completion_count}; replica_timeout_in_seconds required; name, location, resource group,
  environment and each trigger block force replacement (so a changed cron expression may replace the
  job; the doc marks the whole block) [T7]. Name max 32, lower-case letters, digits, hyphens, start and
  end alphanumeric, no "--" [T8]. Neither resource has a description argument [T6][T7].

4.3 App Service (app-service compute)
- WebJobs exist for Linux code and Linux containers, not Alpine-based images [M11]. Needs Always On
  (Basic and up, so B1) and, on Linux, WEBSITE_SKIP_RUNNING_KUDUAGENT=false [M12][M13].
- Continuous WebJob = worker; scheduled WebJob uses 6-field NCRONTAB (seconds first), UTC unless
  WEBSITE_TIME_ZONE [M13]. Scheduled ones run on one instance, continuous on all unless restricted
  [M11]. They are zip files of scripts deployed through Kudu, running in the app's container [M11][M13]:
  whether a custom single container runs them reliably, and what it needs (shell, SSH), is UNVERIFIED.
- Sidecars: up to 9, share network and app settings, start/stop/scale with the app; a custom-container
  app must be converted to "sitecontainers" [M14][M15]. A sidecar of the app's image with a start-up
  command could be a worker; whether a sidecar with no port is accepted and restarted is UNVERIFIED
  (the page says each container listens on a unique port).
- Sidecar TF: azurerm support not checked (UNVERIFIED); ARM type Microsoft.Web/sites/sitecontainers [M15].
- Workers share the B1's memory with the web app; a deploy stops all of them (1.5). Price: no extra
  (same plan). SIGTERM/grace time on App Service Linux: UNVERIFIED. No maximum job time was read.
- Alternative: Container Apps jobs beside an App Service app need a Container Apps environment, which
  costs money all month for a VNet one (data-task.ts 14-44).

4.4 VM with Compose: add worker services and cron to composeFile (azure/src/server.ts); server rules.

=== PART 5: TABLE ===

Cloud / compute      | Worker: how                          | Job: how
---------------------+--------------------------------------+------------------------------------------
AWS ecs-fargate      | done (ECS service each)              | EventBridge Scheduler -> RunTask
AWS ecs-ec2          | done                                 | Scheduler -> RunTask (capacity provider;
                     |                                      | needs free room on instances)
AWS ec2-compose      | done (server renderer)               | keep cron in the plan: cron service
AWS lambda-web       | not possible: 900 s max, request     | route: Scheduler -> caller Lambda;
                     | driven                               | command: not possible, say ECS or EC2
AWS lightsail        | not offered: design moves to ECS/EC2 | route: caller Lambda; command: not offered
AWS lambda-event     | no renderer today                    | no renderer today
GCP cloud-run        | worker pool per worker               | Cloud Run job + Cloud Scheduler
                     | (1 vCPU, 512 MiB min; 10 s grace)    | (command and route)
GCP compute-engine   | compose service                      | compose cron service
Azure container-apps | app without ingress, min=max=count   | Container Apps job, schedule trigger
Azure app-service    | recommend: not offered; design picks | recommend: not offered, same
                     | Container Apps or VM (WebJobs and    |
                     | sidecars unproven)                   |
Azure vm-compose     | compose service                      | compose cron service

=== SOURCES ===
AWS (docs.aws.amazon.com unless full URL)
A1 /scheduler/latest/UserGuide/schedule-types.html
A2 /scheduler/latest/UserGuide/managing-targets-templated.html
A3 /scheduler/latest/UserGuide/what-is-scheduler.html
A4 /scheduler/latest/APIReference/API_CreateSchedule.html
A5 /scheduler/latest/APIReference/API_RetryPolicy.html
A6 /scheduler/latest/UserGuide/setting-up.html
A7 /scheduler/latest/UserGuide/cross-service-confused-deputy-prevention.html
A8 /AmazonECS/latest/APIReference/API_RunTask.html
A9 /scheduler/latest/APIReference/API_EcsParameters.html
A10 https://aws.amazon.com/eventbridge/pricing/
A11 /scheduler/latest/UserGuide/scheduler-quotas.html
A12 https://aws.amazon.com/fargate/pricing/
A13 /AmazonECS/latest/developerguide/fargate-tasks-services.html
A14 /AmazonECS/latest/developerguide/task-lifecycle-explanation.html
A15 /AmazonECS/latest/developerguide/task_definition_parameters.html
A16 /AmazonECS/latest/developerguide/using_awslogs.html
A17 /AmazonECS/latest/APIReference/API_CreateService.html
A18 /lambda/latest/dg/gettingstarted-limits.html
A19 https://github.com/awslabs/aws-lambda-web-adapter/blob/main/README.md
A20 /lambda/latest/dg/with-eventbridge-scheduler.html
A21 /lambda/latest/dg/invocation-async-error-handling.html
A22 /eventbridge/latest/userguide/eb-api-destinations.html
Google (docs.cloud.google.com unless full URL)
G1 /run/docs/release-notes           G2 /run/docs/deploy-worker-pools
G3 /run/docs/resource-model          G4 /run/docs/container-contract
G5 /run/docs/locations               G6 /run/docs/configuring/workerpools/cpu
G7 /run/docs/configuring/workerpools/memory-limits
G8 https://cloud.google.com/run/pricing
G9 /run/quotas                       G10 /run/docs/execute/jobs-on-schedule
G11 /run/docs/configuring/task-timeout
G12 /run/docs/configuring/max-retries
G13 /run/docs/container-contract
G14 /scheduler/docs/configuring/cron-job-schedules
G15 /scheduler/docs/overview         G16 /scheduler/docs/configuring/retry-jobs
G17 /scheduler/docs/reference/rest/v1/projects.locations.jobs
G18 https://cloud.google.com/scheduler/pricing
G19 /run/docs/configuring/jobs/memory-limits
G20 /run/docs/configuring/jobs/cpu
G21 /run/docs/reference/rest/v2/projects.locations.jobs
G22 /run/docs/logging                G23 /logging/docs/api/v2/resource-list
Azure (learn.microsoft.com/en-us/azure unless full URL)
M1 /container-apps/scale-app         M2 /container-apps/containers
M3 /container-apps/billing
M4 https://azure.microsoft.com/en-us/pricing/details/container-apps/
M5 https://prices.azure.com/api/retail/prices (serviceName 'Azure Container Apps', eastus2)
M6 /container-apps/application-lifecycle-management
M7 /azure-resource-manager/management/resource-name-rules
M8 /container-apps/jobs              M9 /container-apps/jobs-get-started-cli
M10 /container-apps/log-monitoring   M11 /app-service/overview-webjobs
M12 /app-service/quickstart-webjobs  M13 /app-service/webjobs-create
M14 /app-service/overview-sidecar    M15 /app-service/configure-sidecar
Terraform providers (github.com/hashicorp)
T1 terraform-provider-aws/website/docs/r/scheduler_schedule.html.markdown
T2 terraform-provider-google/website/docs/r/cloud_run_v2_worker_pool.html.markdown
T3 .../website/docs/r/cloud_run_v2_job.html.markdown
T4 .../website/docs/r/cloud_scheduler_job.html.markdown
T5 terraform-provider-google/google/services/{cloudrunv2,cloudscheduler}/resource_*.go (ForceNew)
T6 terraform-provider-azurerm/website/docs/r/container_app.html.markdown
T7 .../website/docs/r/container_app_job.html.markdown
T8 terraform-provider-azurerm/internal/services/containerapps/validate/validate.go
```

## Stopping an app on each cloud (T11005, 2026-12-26, official documentation)

- **AWS:** ECS services go to zero tasks and back to their count. EventBridge's `UpdateSchedule`
  resets every field left out, so the whole schedule is sent back with its `State` changed.
  Lightsail services are disabled and still billed.
- **Google Cloud:** Cloud Run uses manual scaling, with zero instances when stopped. Cloud Scheduler
  has pause and resume, but not in every Cloud Run region. Compute Engine stops and starts the
  instance.
- **Azure:** Container Apps have stop and start, and jobs suspend and resume (API 2026-07-01). App
  Service has stop, and its plan still costs. A VM must be deallocated to stop its compute charges.
- **Azure's run command** returns the last 4,096 bytes, runs one script at a time, takes about 20
  seconds at least and 90 minutes at most, runs elevated and can't be cancelled.
- **Cloud Logging:** 50 GiB free per project a month, then 0.50 USD per GiB, kept 30 days. Entries
  with the same `insertId` and timestamp show once. Docker's `gcplogs` driver isn't used.
- More on stopping is in `specs/104-cloud-data/research.md`, section 9.
