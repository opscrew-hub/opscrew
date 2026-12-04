# Research: Apps without a web process (Feature 068)

**Feature:** `068-apps-without-web` | **Date:** 2026-12-04
**Sources:** this repository at `067a37e92` (file paths and exported names below), PR #140 (066's
wiring, open), and Docker's documentation (one page quoted in R9; two more fetches returned no
usable section, as R9 says).

**Format.** R1–R9 map what exists today and what each consumer does for an app without a web
process. Then the open design questions, each with options and a recommendation, then what stays
out of 068.

---

## R1. The plan schema today

`DeployPlanFieldsSchema` (`packages/plan-schema/src/plan.ts`, `app`):
- `port: PortSchema`: required, no default.
- `healthPath: UrlPathSchema.default("/health")`.
- `maxBodyMb: MaxBodyMbSchema.default(100)`: the proxy's body limit, used only by a site file.
- `build.probe` (`AppBuildSchema`): the tool the Compose health check fetches the health route
  with (`node`, `python`, `ruby`, `php`, `wget`, `bash`, `none`). Set by design.
- `servers`: extra servers with web copies (033).

Elsewhere in the plan:
- `dns.provider` already has `"none"`, and `dns.domain` is optional with it. Design writes
  `{ provider: "none", proxied: false }` when the interview gave no Cloudflare domain
  (`optionToPlan`, `packages/agents/src/design/plan.ts`). A server then serves the app over plain
  HTTP on its address; `verify` warns about the missing domain (`runVerifyChecks`).
- `deploy.strategy` (`rolling` | `recreate`, default `rolling`) and `deploy.drainSeconds`.
- `scaling.loadBalancer.kind: "edge"` (033) balances web copies.
- `target.edge` (`caddy` default) on the server targets.

Cross-field rules (`DeployPlanObjectSchema.superRefine`): the DNS rules, `checkPortainerTarget`,
`checkLocalhostTarget`, `checkServerlessTarget`, `checkHostingTarget`, `checkHome`,
`checkEnvironment`, `checkPreviews`, `checkSubdomains`, `checkObservability`, `checkPlacement`
(`placement.ts`: extra servers, `app.servers`, worker `servers`, `scaling` only on a server, never
in a preview environment), `checkCicd` and the snapshot rules. None reads `app.port` or
`app.healthPath`.

`observability.check.runner: "cloudflare"` already requires `dns.provider: "cloudflare"`, and the
Portainer and Beszel subdomains already require a Cloudflare zone (`checkSubdomains`), so a plan
with `dns.provider: "none"` is refused those without new rules.

The declared fragment (066, `packages/plan-schema/src/declared.ts`, on `main` since T6601):
`DeclaredWebSchema` has `port?`, `healthPath?`, `maxBodyMb?`, `build.probe?`. Every field is
optional; an absent one is filled by detection. So a fragment cannot say "no port" by leaving
`port` out.

## R2. How many places read the two fields

Outside tests, fixtures and `dist/`:
- `app.port`: 51 reads in 31 files.
- `healthPath`: 262 hits (many are local names in `packages/agents/src/adapt/health/**`).
- With tests, fixtures and docs: 539 hits of `healthPath` in 203 files.

The readers group into:
- **Server deploy:** `iac-templates/src/runtime/{index,healthcheck,components}.ts`,
  `workflow/{switch,index,shared,gitlab,bitbucket-pipelines,azure-pipelines,forgejo-gitea}.ts`.
- **Checks after a deploy:** `agents/src/verify/checks.ts`, `check/index.ts` (`checkHosts`),
  `agents/src/check/uptime.ts`, `connectors/cloudflare/src/uptime.ts`.
- **Server operations that wait for the app:** `waitAppHealthy` in
  `agents/src/retarget/server-ops.ts`, used by `move/window.ts` (a service's move, 018),
  `replica/promote.ts` (057) and `retarget/sides/ssh.ts` (031); `retarget/switch.ts` and
  `retarget/window.ts` check the domain; `snapshot/drill-core.ts` prints the drill's health line.
- **Design and analyse:** `design/plan.ts` (`appPortFor`, `healthRouteFor`), `design/kept-edits.ts`,
  `declared/{facts,apply}.ts`, `environments/shared-parts.ts`, `adapt/**` (the health route and
  port code changes, `build-files.ts`).
- **Targets 068 refuses** (R8): `portainer-target/stack.ts`, `workflow/portainer.ts`,
  `localhost/{apply,verify}.ts`, `rollback/local.ts`, `hosting/**`, `iac-templates/src/hosting/**`,
  the AWS, Azure and Google Cloud designs and operations, `providers/aws/src/**`,
  `workflow/preview.ts`, `retarget/sides/portainer.ts`.

`packages/contracts/src/managed-provider.ts` already types `containerPort?` and `healthPath?` as
optional, so no contract changes.

## R3. The server deploy today

**Compose** (`renderCompose`, `runtime/index.ts`):
- `app` runs the image's own command, `restart: unless-stopped`, `PORT` set from `app.port`, the
  health check from `appHealthcheck` (`runtime/healthcheck.ts`: an HTTP probe of
  `http://127.0.0.1:<port><healthPath>` with the `probe` tool; interval 5 s, timeout 3 s, retries
  3, start period 30 s, start interval 1 s), `stop_grace_period` of `drainSeconds + 5`, on the
  app's `internal` network (which reaches the internet; `hardened({ internal: true })` only names
  it).
- `app-proxy` (`APP_KAMAL_PROXY_SERVICE`): the app's own kamal-proxy on `internal` and the shared
  edge network, with the volume `kamal-proxy-config`.
- Workers and cron (`renderProcesses`, `runtime/components.ts`): the same image,
  `restart: unless-stopped`, `healthcheck: { disable: true }`, their own `stop_grace_period`.
- `renderRuntimeFiles` adds the shared edge's `edge/compose.yaml` (`renderEdgeCompose`), and
  `renderCaddyfile` / `nginxSite` / the OpenLiteSpeed files render the app's site.

**The start script** (`switchCommands`, `workflow/switch.ts`), in order: pull; the shared edge with
the app's site (`install_edge`, under the edge lock); the services and their setup; the snapshot;
the release command; the switch (`switchApp` → `switchLines`); the workers and cron
(`startProcesses`); then OpsCrew's agent restart.
- `switchLines`, `rolling`: a second `app` copy starts, `kamal-proxy deploy` waits for its HTTP
  health (`--health-check-path`, `DEPLOY_TIMEOUT_SECONDS` = 60), switches traffic, drains and
  stops the old copy.
- `switchLines`, `recreate`: kamal-proxy holds the requests (`holdRequests`), Compose recreates
  `app`, kamal-proxy deploys and resumes.
- **Workers** (`startProcesses`): `docker compose up -d --no-deps <workers>` (Compose recreates a
  worker whose image or settings changed: the old one stops before the new one starts), records
  `status:RestartCount` of each container, sleeps `PROCESS_CHECK_SECONDS` (30), and fails when a
  container is not `running` or its restart count moved. A failure keeps its last lines
  (`keep_failed`) and exits 1.
- **The rollback** (`rollbackCommands`, and the workflow's `rollbackStep`) puts the previous image
  back with the same `switchApp` and restarts the workers that ran (`restoreProcesses`, from
  `.processes.previous`).
- `holdRequests`, `pauseRequests`, `ENSURE_APP_PROXY` and `kamalProxy(...)` appear 18 times in
  `switch.ts` and once in `snapshot-script.ts`: the database rollback step, the restore and
  rotation holds and the snapshot's hold all pause kamal-proxy.

**The workflow** (`workflow/index.ts`): after the start step, the `health` step polls
`healthUrl(plan)` (the domain, else the server's address, else `127.0.0.1` on the server's own
runner) with curl; `rollbackStep` runs when the start or health step failed. GitLab CI, Bitbucket
Pipelines and Azure Pipelines each have one curl line for the same check (`gitlab.ts:256`,
`bitbucket-pipelines.ts:130`, `azure-pipelines.ts:349`). `edgeCheckStep` (`edge-check.ts`) tests
the site files on the runner before the deploy.

**So:** a worker is already deployed, checked and rolled back without a proxy or HTTP. An app
without a web process is the `app` service deployed the way a worker is.

## R4. Checks after the deploy

- **`verify`** (`agents/src/verify/run.ts`, `checks.ts`): needs a domain or the server's address
  (`siteUrl`), then DNS, TLS, the HTTP redirect, `checkHealth` (GET `healthPath`), the security
  headers, two sensitive files, `checkOriginBlocked`, and `checkDeployRun` (the last workflow run).
  It already has the deploy user's shell (`deployShell`, used for `readRenewalFailure`), and adds
  `serverChecks` (018) and `monitoringChecks` (020). On a pass it commits `deployment.url` (only a
  domain URL) and `firstDeployAt`.
- **`status`** (`agents/src/status/run.ts`, `components.ts`): reads the containers over SSH.
  `plannedComponents` names `app` "the web process"; `componentStatus` expects `app-proxy` on the
  app's server (`expectsAppProxy`) and reports it missing. No HTTP probe.
- **The server agent** (`packages/server-agent`): reads container state, restarts and
  `State.Health.Status` from the Docker API (`docker/api.ts`) for the services `offeredServices`
  lists (`app`, the workers and cron, the services). No HTTP, no port. Works as it is.
- **The scheduled check** (`iac-templates/src/check/index.ts`): `checkHosts` returns the
  `siteHosts` (empty without a domain) with the health route; the server part reads the disk,
  certificates and snapshots over SSH with a fixed command. Without a domain it fetches nothing and
  still checks the server.
- **The Cloudflare uptime Worker** (046): needs `dns.provider: "cloudflare"` (R1), so it is refused
  already.
- **Alloy** (`addons/alloy.ts`): filters log lines by `siteHosts`; empty works.
- **The restore drill** (`snapshot/drill-core.ts`, `iac-templates/src/drill/**`): reads Docker's
  health status when the Compose file has a health check, else requires the app "still runs after
  `DRILL_RUNNING_SECONDS`". Both cases already exist (`checked`).

## R5. Design, the interview and detection

- **Detection** already has `appKind: "worker"` (`detect/src/frameworks.ts`, `appKindOf`): no web,
  SSR or server framework, but a job library (`WORKER_LIBRARIES`: BullMQ, Bull, Bee-Queue, Agenda,
  node-cron, cron, Temporal, Celery, RQ, Dramatiq, Huey, APScheduler, arq, Sidekiq). For it,
  `servesHttp` is false and `facts.port` stays absent (`detect.ts:771`).
- **Design** ignores that today: `appPortFor` falls back to 3000 (8000 for Python), and
  `healthRouteFor` gives `/health`, so such a repository gets a web plan whose deploy fails its
  health check. `NO_WEB_PROCESS` in `design/background-jobs.ts` already treats `worker` as "no web
  process" for its warning, and `design/serverless.ts` already refuses it on server-less targets
  ("the app is a background worker, which needs a server").
- **Sizing** (`design/sizing.ts`) counts the edge (`edgeMemoryMb`) and the app's kamal-proxy.
- **Code changes**: `health-endpoint` and `port-config` (`design/code-changes.ts`, `adapt/**`).
- **The interview** asks the domain and its DNS (`interview/questions.ts`, `domain`, `dnsProvider`),
  and for a server the user owns how it is served (`proxy` or `tunnel`).
- **066's merge** (`declared/facts.ts`, `withDeclaredFacts`) maps `app.port` to `facts.port` and
  `app.healthPath` to `facts.healthEndpoint`. PR #140 adds `declaredForTarget`
  (`declared/target.ts`), which strips the fragment parts a target can't use and reports them as
  not used, and wires `design/run.ts`, `interview/run.ts`, `analyze/run.ts` and the managed-cloud
  designs.

## R6. DNS, the edge and the firewall

- `opscrew dns` (`agents/src/dns/**`) writes the domain's records.
- The shared edge (Caddy, nginx or OpenLiteSpeed, plus the shared kamal-proxy) lives in
  `/srv/edge` and is installed by the first app's deploy. Another app on the server (030) keeps
  using it.
- The firewall's ports 80 and 443 are opened by each provider's module
  (`packages/providers/*/src/generated/module.ts`) and `infra/server-firewall.ts`. 067 changes the
  same files to open extra ports.

## R7. Previews, scaling and rollback

- **Previews** (ADR 0026): one URL per pull request, `pr-<n>-<random>.<domain>`; the preview's
  workflow checks it over HTTPS (`workflow/preview.ts`). A worker without a URL has nothing to show
  in a preview.
- **Scaling** (033): `app.servers` puts web copies behind the front server's proxy;
  `scaling.loadBalancer` balances them. Worker copies on extra servers (`workers[].servers`) need
  no proxy.
- **Rollback** (019): `opscrew rollback` dispatches the workflow, whose start script runs in
  `MODE=rollback` through the same `switchApp` (R3). Only `rollback/local.ts` (the localhost
  target) reads `healthPath`.

## R8. The targets

| Target | Today | 068 |
| --- | --- | --- |
| A server OpsCrew creates (every cloud server provider in the registry) | Compose and the start script over SSH | **Supported** |
| A server the user owns, `access: public`, not at home | the same | **Supported** |
| The same server shared with another app (030) | the same; the first app's edge stays | **Supported** (this app adds nothing to the edge) |
| A server the user owns, `access: tunnel` | the Cloudflare Tunnel serves the domain, and the deploy reaches SSH through Cloudflare Access | Refused: the tunnel exists to serve a domain |
| A server at home (029) | publishes the app at the home's address: router forwards, the address updater, the outside check | Refused: every part of it is about the web address |
| The user's Portainer | its own stack and webhook deploy; the workflow sees the app only over HTTP | Refused: the workflow has no other way to see the app |
| This computer (`localhost`) | the same start script through the local executor, served at `https://<app>.localhost` | Refused in 068 (open question L1) |
| Hosting accounts | PHP and static releases through the panel or SFTP | Refused: no long-running process |
| Cloudflare's hosting, GitHub Pages | sites | Refused already for `appKind: worker` |
| Managed clouds | their own designs and compute | Refused in 068 |

## R9. Docker's behaviour the check relies on

From Docker's page on restart policies
(<https://docs.docker.com/engine/containers/start-containers-automatically/>, read 2026-12-04):
- `unless-stopped` restarts the container "if it exits or if the daemon restarts, but not if you
  stopped the container yourself".
- "A restart policy only takes effect after a container starts successfully. In this case,
  starting successfully means that the container is up for at least 10 seconds and Docker has
  started monitoring it. This prevents a container which doesn't start at all from going into a
  restart loop."
- The page says nothing about health: OpsCrew doesn't rely on Docker restarting an unhealthy
  container, and reads the health status itself.

**What this means for the check:** a process that exits within its first 10 seconds may be left
`exited` rather than restarted, and one that exits later is restarted and its `RestartCount`
grows. The worker check already reads both (`status:RestartCount` must stay `running:<n>` for 30
seconds, R3), so it catches either way. 068 uses the same check.

The Compose and Dockerfile reference pages for `healthcheck` were fetched too, but the fetched text
didn't include their health check sections (one was cut off before it, the other only links to
it). The health check's fields (`test` as `["CMD", …]`, `interval`, `timeout`, `retries`,
`start_period`, `start_interval`, `disable: true`) are the ones OpsCrew's web health check already
renders and runs on every server (R3; measured in 012's research, `specs/012-image-builders`).
`start_interval` needs a recent Docker Engine. OpsCrew's servers already run the web health check
with it, so 068 adds no new requirement. The implementer of T6803 confirms these fields against
the Compose reference before relying on a new one.

---

## Q1. The field names

- **A. Replace `healthPath` with a union.**
  `app.health: { kind: "http", path } | { kind: "process" } | { kind: "command", command }`, and
  `app.port` required only with `http`.
  - One field says how the app is checked.
  - Renames 539 occurrences in 203 files, every existing `plan.yaml`, 066's just-shipped
    `DeclaredWebSchema` and the fragments the control-plane team already writes.
  - Every reader must then narrow the union before reading the path. That is the same type churn
    as B, plus the rename.
- **B. Keep `port` and `healthPath` for an app with a web process; add `app.healthCheck` for one
  without.**
  - `app.healthCheck: { kind: "process" } | { kind: "command", command }`.
  - Exactly one of `app.port` and `app.healthCheck`. `healthPath` only with `port`.
  - A web app's plan keeps every byte, and so do all existing snapshots and fixtures.
  - In a declared fragment, `healthCheck` is how a fragment says "no web process", which absence
    can't say (R1).
- **C. B plus `app.web: false`.** A second field that says what `healthCheck` already says.

**Recommendation: B.** The rename in A costs more than it buys, and it would break the fragments
already promised to the control-plane team for web apps. The name `healthCheck` sits next to
`healthPath` and reads naturally: the route for a web app, the check for one without a web
process. `kind` matches the services' `kind`.

**`command`: a string, not a list.** `releaseCommand`, `workers[].command` and `cron[].command` are
all `CommandLineSchema` strings (one shell command on one line). `healthCheck.command` reuses it, and
renders the way the others do (`oneOffStart`): plain words become the exec form
(`["CMD", "python", "-m", "bot.health"]`), anything else runs in the image's shell, and a
Buildpacks image goes through its launcher. A list would be the only list-form command in the
plan.

## Q2. Where the fields' rules live, and the helper

**Schema rules** (one new `checkHealthCheck` in `plan-schema`, called from
`DeployPlanObjectSchema`):
1. Neither `app.port` nor `app.healthCheck`: "is required: the port the app's web process listens
   on. An app without a web process (such as a chat bot) sets app.healthCheck instead."
2. Both: "app.healthCheck is for an app without a web process; remove it, or remove app.port and
   app.healthPath".
3. With `healthCheck`: no `healthPath`, no `app.servers`, no `scaling`, no `dns.domain`, no
   `dns.edge`, `dns.provider: "none"`, `dns.www` false, `deploy.strategy: "recreate"`, no
   `environment.previews`; and the target is a cloud server or the user's own server with
   `access: "public"` and no `home`. Each refusal names the field and what to do.

**`healthPath`'s default** moves from the field to the plan's transform (`DeployPlanSchema`, which
already fills defaults that depend on other fields): `/health` when `port` is set. So
`DeployPlan["app"]` has `port?: number` and `healthPath?: string`.

**One helper** in `plan-schema`, exported from the root:
`webProcessOf(plan): { port: number; healthPath: string } | undefined`. Every reader in R2 calls it:
- the server paths branch on `undefined`;
- the paths of refused targets throw `INTERNAL` ("a plan without a web process reached <what>"),
  which the schema rules make unreachable.

The type checker lists every reader, so nothing is missed.

## Q3. The deploy of an app without a web process

- **A. The `app` service as a process.** No `app-proxy`, no site, no edge. The start script
  replaces the switch with the workers' path: `startProcesses(["app", ...workers])`. With
  `command`, it first waits for Docker's health status `healthy`.
- **B. Move the app's process into `processes.workers` and render no `app` service.** Every
  consumer that names `app` (status, the agent's `offeredServices`, the drill, logs,
  `stopApp`/`startApp`, `keep_failed`) would need a second name.

**Recommendation: A.** The details:
- **Compose:** `app` keeps its name, the image's own command, `restart: unless-stopped`,
  `stop_grace_period` of `drainSeconds + 5`, the memory limit, the volumes and `internal` (which
  reaches the internet). No `PORT`, no `app-proxy`, no `kamal-proxy-config`, no edge network. The
  health check:
  - `process`: `healthcheck: { disable: true }`, as the workers have, so an image's own
    `HEALTHCHECK` that probes a port doesn't report the bot unhealthy;
  - `command`: the user's command with interval 30 s, timeout 10 s, retries 3, start period 60 s,
    start interval 2 s. The timeout is longer than the web probe's 3 s because a user's command
    may call an outside API.
- **Runtime files:** no site file and no `edge/compose.yaml`; `install_edge` and the edge lock are
  skipped.
- **The switch** is always a recreate (rule 3 in Q2): `docker compose up -d --no-deps
  --remove-orphans app`, then the check:
  - `process`: running, with an unchanged restart count, for `PROCESS_CHECK_SECONDS`;
  - `command`: Docker reports `healthy` within `DEPLOY_TIMEOUT_SECONDS` without a restart, then the
    same 30-second check.
  - A failure keeps the lines (`keep_failed app "$id" health|process`), says which check failed,
    and exits 1. The workflow's rollback puts the previous image back the same way.
  - Why recreate: two copies of a bot would both answer (a chat platform's long polling refuses a
    second poller), and a worker is already recreated this way.
- **Holds:** `holdRequests` and `pauseRequests` (the database rollback step, the restore and
  rotation holds, the snapshot's hold) become no-ops: there are no requests to hold. Stopping and
  starting the app stays.
- **From a web app to none:** the start script removes the app's site files from the shared edge
  (every `SITE_FILES` extension), reloads the edge under its lock and drops the app's route from
  the shared kamal-proxy. `--remove-orphans` removes the old `app-proxy`. From none to web is a
  first deploy of the site, which works today.
- **The workflow:** no `health` step (the start script's check is the health check) and no
  `edgeCheckStep`. `rollbackStep` keeps its condition on the start step. GitLab, Bitbucket and
  Azure Pipelines drop their curl line and print "The app has no web process: the start step
  checked it on the server."

## Q4. verify and status

- **verify:** without a web process it skips DNS, TLS, the redirect, the HTTP health, the headers,
  the sensitive files and the origin check, each as one `skip` line with the reason "the app has
  no web process". It runs a new `app-running` check over the deploy user's shell:
  `docker inspect` of `app`'s container. It fails when the container is not running or is
  restarting, or, with `command`, when its health isn't `healthy`. It warns when the restart count
  is above 0: a deploy recreates the container, so the count is the restarts since the last deploy
  (017's research, `specs/017-observability/research.md`). No new file on the server.
  `checkDeployRun`, `serverChecks` and `monitoringChecks` stay. A pass sets `firstDeployAt` and
  commits no URL.
- **status:** `app` is "the app's process" instead of "the web process"; `expectsAppProxy` is
  false; with `command`, the line shows the health status that status already reads for services.

## Q5. Detection and analyse

- **A. No detection change.** Design proposes an app without a web process when the facts say
  `appKind: "worker"`, with `healthCheck: { kind: "process" }`. Everything else stays a web app.
- **B. Also add chat-bot libraries** (discord.js, python-telegram-bot, aiogram, grammY, Telegraf,
  Bolt) to `WORKER_LIBRARIES`. Detection then sees more bots, but each library is a guess about
  whether the repository also serves HTTP (Bolt and Telegraf can serve webhooks).
- **C. Propose it for `appKind: "unknown"` without a port.** A missed web framework is more common
  than a bot, so this turns working web deploys into broken ones.

**Recommendation: A.** `detect` already reports `worker` and no port, so `packages/detect` doesn't
change. Design stops inventing port 3000 for such an app. Everything else (a bot, a game server, a
queue consumer without a job library OpsCrew knows) is declared in `opscrew/declared.yaml` or set
in `plan.yaml`. B can follow with evidence from users.

## Q6. Scope of the declared fragment (066)

- `DeclaredWebSchema` gets `healthCheck` (the plan's schema).
- The fragment refuses `healthCheck` together with `port`, `healthPath` or `maxBodyMb`.
- A fragment with `healthCheck` makes design drop the detected port and health route, and the
  `health-endpoint` and `port-config` code changes (`withoutDeclaredChanges`).
- **The one exception to 066's Q8:** 066 reports parts a target can't use as not used.
  `healthCheck` on a target that can't run an app without a web process is refused instead: the
  app itself can't run there. PR #140's `declaredForTarget` must never strip `healthCheck`.

## Q7. The firewall

- **A.** Leave ports 80 and 443 open on a server with no web app. Nothing listens there unless
  another app on the server serves its site.
- **B.** Close them in each provider's module and in the server firewall when no app on the server
  has a web process. That touches every provider package and their snapshots, the same files 067
  changes.

**Recommendation: A in 068, B with 067.** 067 builds the list of ports a server opens, and leaving
out 80 and 443 for an app without a web process is one entry in it. This is open question L2.

## Out of scope for 068

- A health check other than HTTP for an app that has a web process.
- Several processes each with its own check (workers keep the running check).
- The refused targets in R8.
- Detecting chat-bot libraries (Q5 B).
- Closing ports 80 and 443 (Q7, with 067).
- Retargeting (031) an app without a web process to another server: its switch and window check
  the domain. Refused with a plain message in 068 (open question L3).

## Decided questions (the lead, 2026-12-04: each as recommended)

- **L1.** Should this computer (`localhost`) run an app without a web process in 068? It uses the
  same start script, so the deploy part is nearly free. Its verify, status and local rollback
  (`localhost/**`, `rollback/local.ts`) are separate code. Recommendation: not in 068.
- **L2.** Close 80 and 443 for such a server in 067 (Q7)? Recommendation: yes, in 067.
- **L3.** Refuse `opscrew retarget` for such an app in 068? Recommendation: yes, with the message
  "opscrew retarget can't move an app without a web process yet: its switch and its window check
  the app's domain. Keep the app on its server, and say in an issue that you need the move." A
  later feature can lift it; the move itself is simpler without DNS.
- **L4.** The `command` check's timings (Q3: 30 s / 10 s / 3 / 60 s / 2 s) are fixed. Should a
  user be able to set them? Recommendation: no, until someone asks.
