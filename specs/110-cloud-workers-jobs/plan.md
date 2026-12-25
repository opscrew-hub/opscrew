# Plan: 110

Facts and sources: `research.md`. Code goes in `packages/providers/{aws,azure,gcp}/src`,
`packages/agents/src/{aws,azure,gcp,design,app-control,status,logs}`, and the shared schedule code in
`packages/plan-schema`.

## Decisions

1. **What runs where**

   | Compute | Worker | Job |
   |---|---|---|
   | AWS ECS (Fargate, EC2) | as today | EventBridge Scheduler starts an ECS task |
   | AWS EC2, Google Compute Engine, Azure VM (Compose) | a service, as on a server | the cron service, as on a server |
   | AWS Lambda, Lightsail | no; `design` names ECS and EC2 | routes only, through a small caller function |
   | Google Cloud Run | a worker pool each | a Cloud Run job started by Cloud Scheduler |
   | Azure Container Apps | an app without ingress each | a Container Apps job with a schedule |
   | Azure App Service | no | no |

2. **Azure App Service gets neither.** WebJobs and sidecars aren't proven for an app's own container,
   and they share its small memory. With workers or jobs, `design` picks Container Apps or the VM,
   whichever costs less for the app. A plan already on App Service keeps running its web process, and
   design says what doesn't run and how to change.
3. **The three Compose servers come first.** They use the server's own service and crontab code, so
   nothing is written twice.
4. **Jobs on the clouds are the release command's kind of job** (104, T10408): the app's image,
   identity, settings and network. A schedule is added on top. The deploy updates the image and the
   settings, Terraform owns the name, the schedule and the rights.
5. **Schedules** are the server's syntax in the plan. One function turns them into each cloud's: names
   like `@daily` spelled out, AWS's six fields with its own numbering of days. Seconds, years and what
   a cloud can't say are refused (FR-11005). When both day fields are set, a server runs on either:
   AWS gets two schedules for one job, and the function proves that they don't meet on one day, or
   refuses.
6. **Time limit and repeats:** the limit is the shortest time between two runs, at most the cloud's
   own maximum and at most 24 hours. No repeats: the clouds' own retries of a failed run are off. The
   schedulers deliver at least once, so a job may rarely run twice; the guide says that a job should
   bear it.
7. **A route** is called by a one-off container of the app's image with the server's probe, at the
   app's own HTTPS address. An app behind a login at the edge is called at the address its deploy
   checks use. On Lambda and Lightsail a caller function of OpsCrew's reads `CRON_SECRET` at the call.
   Commands need another compute there.
8. **`single`:** AWS as today. On Google Cloud and Azure the deploy scales the old one to zero, waits
   until it's gone, then starts the new one, since both may run old and new side by side.
9. **Stop and start** (US4): ECS services to zero and back to their count, schedules off; Cloud Run
   services and pools to zero instances; Container Apps' own stop; App Service's own stop; Lambda's
   concurrency at zero; on the Compose servers as on a server. The counts to go back to come from the
   plan. The mark that says "stopped on purpose" is #590's. A provision leaves a stopped app stopped.
10. **Logs and status** name a worker or job as on a server. Google's log query covers jobs and pools,
    under both names its documentation gives.

## Safety

- Principle I: everything is created, changed and removed by a plan bound to its hash. A schedule is
  part of the approved plan, as a crontab on a server is. Stop and start use the approval they have on
  a server.
- Who can start a job on Azure can also read its settings, so the right is on the schedule alone and
  not given to the deploy's identity beyond what it has.

## Not tested before the release

Real clouds: schedules on a task family without a revision (AWS), whether old and new overlap (Google,
Azure), the names of log types. The live test has the steps.
