# Research: load balancing that survives the front server (112) and the crash-loop rollback on several servers (115)

Read on 2026-12-27. Code and docs from `origin/main` at `dcd800607`. No product code was run or
changed, and no live provider behaviour was tried. "Unconfirmed" means no source read here says it.

Path shorthands: `SSH` = `packages/connectors/ssh-host/src`, `PS` = `packages/plan-schema/src`,
`AG` = `packages/agents/src`, `ADR` = `docs/adr/0042-scaling-controllers.md`.

Scope: `specs/roadmap.md:80-93` (112) and `:129-132` (115).

## Part 1: what depends on the front server today

**R1. On `app` today** (`docs/guide/scaling.md:77-90, 103-118`):

| Runs on `app` | Needs | Stops when `app` is gone |
|---|---|---|
| Edge balancer (Caddy, nginx or OpenLiteSpeed) over WireGuard to each copy's `app-proxy:18090` | site file, `.controllers/active-copies` (`packages/iac-templates/src/workflow/switch.ts:2902-2905, 3104-3150`) | All visitor traffic, with `kind: edge` |
| Web copy 1, always (`scaling.md:77`) | app image, `.env` | That copy |
| Databases and other services, unless placed on another server | volumes | Every copy that needs them |
| Single workers and cron (`scaling.md:88`); release command | app folder | Scheduled jobs and migrations |
| Autoscaler `opscrew-autoscale@<app>`, every 60 s (`SSH/autoscale.ts:107, 122, 281`) | deploy user with Docker (root in practice); recipe; decision bundle; copy-control key `.controllers/copy-control.key` (`SSH/copy-control.ts`); state, lease, `actions.log` | All scaling. Stopped copies stay stopped |
| Pool program `opscrew-pool@<app>` (`SSH/autoscale-on-demand.ts:7`) | the pool's provider token (`SSH/autoscale-pool.ts:32-38`), a created-copy key; `app` sends image, Compose file and settings (ADR, amendment of 2026-12-23, points 4, 10) | Created servers stay and cost money (point 16). None is added or deleted |
| Crash-loop controller, every 30 s, one-server apps only (`SSH/crash-loop.ts:51, 67, 71`) | deploy user with Docker; `.release`, `.env.previous`, `.controllers/start.sh`; no cloud, GitHub or registry credential | The rollback |

**R2. With `kind: provider` only the visitors' path leaves `app`.** The balancer forwards to
`app-proxy:18090` on every web server (`scaling.md:256-265`;
`packages/providers/hetzner/load-balancer/main.tf:64-106`;
`packages/providers/digitalocean/load-balancer/main.tf:17-44`). Services, cron, deploys and both
scaling programs stay on `app`. So surviving `app` needs the database and other services on another
server. Otherwise the copies are up and answer errors. A deploy switches `app` first and runs
migrations there (`scaling.md:162-167`), so deploys stop too.

**R3. A lost `app` can't be replaced behind a provider balancer:** `retarget --server-lost` refuses it
(`AG/retarget/lost-refusals.ts:183-187`).

## Part 2: what refuses the combinations today

| # | Where | Refuses | Reason given or evident |
|---|---|---|---|
| R4 | `PS/placement.ts:810-818` | web autoscaling with a balancer other than `edge` | "version 1 autoscaling only supports ... edge" |
| R5 | `PS/controller-policies.ts:761-766` (install) | the same | provider balancer members are in OpenTofu state, which the program can't change |
| R6 | `PS/placement.ts:909-914` | canary with a provider balancer | the balancer skips the front proxy that sets the sticky `kamal-rollout` cookie |
| R7 | `PS/placement.ts:915-933` | Basic Auth; on Hetzner, any `httpAllowedFrom` but `any` | the front proxy is skipped (Basic Auth would be bypassed); Hetzner can't filter sources |
| R8 | `AG/provision/run.ts:1169-1175` | provider balancer on a shared server | not supported there |
| R9 | `AG/retarget/lost-refusals.ts:183-187` | replacing a lost server behind a provider balancer | not built |
| R10 | `AG/provision/crash-loop.ts:137-161, 180-183, 190-206`; called at `AG/provision/run.ts:900` | crash-loop rollback with web or worker copies on other servers | it would roll back only `app` and leave the others on the failing release |
| R11 | `PS/placement.ts:746-752, 770-775`; `PS/controller-policies.ts:671-712` | either controller on a shared server, with previews or with another app's runner | Docker access reaches every container |

**R12.** No refusal was found for **worker** autoscaling with a provider balancer: both checks in R4 and R5
are inside the web `autoscale` branch. Workers take no visitors, so this looks right. Unconfirmed by a run.

**R13.** The ADR says the copy command accepts `rollback <digest>` (D4, D6, D7). The code allows only
`status`, `stats`, `start <image>`, `stop` and the worker verbs (`SSH/copy-control.ts:1-18`; no `rollback`
in that file). `status` already reports `restarts` (`SSH/copy-control.ts:429-456`).

## Part 3: the providers' balancers (official sources, read 2026-12-27)

- [HZ-API] https://docs.hetzner.cloud/cloud.spec.json
- [HZ-FAQ] https://docs.hetzner.com/cloud/load-balancers/faq/
- [HZ-PRICE] https://www.hetzner.com/cloud/load-balancer/
- [HZ-TOKEN] https://docs.hetzner.com/cloud/api/getting-started/generating-api-token/
- [DO-API] https://api-engineering.nyc3.cdn.digitaloceanspaces.com/spec-ci/DigitalOcean-public.v2.yaml
- [DO-LIMITS] https://docs.digitalocean.com/products/networking/load-balancers/details/limits/
- [DO-PRICE] https://docs.digitalocean.com/products/networking/load-balancers/details/pricing/
- [DO-TOKEN] https://docs.digitalocean.com/reference/api/create-personal-access-token/

| | Hetzner | DigitalOcean |
|---|---|---|
| R14 attach and detach | `POST /load_balancers/{id}/actions/add_target`, `remove_target`; target by server, label selector or IP [HZ-API] | `POST` and `DELETE /v2/load_balancers/{id}/droplets`, scope `load_balancer:update`; or a Droplet tag, and then single Droplets can't be added [DO-API] |
| R15 health checks | TCP or HTTP(S), own `port`, interval 3-60 s, timeout 1-60 s, retries 1-5 (the same count to recover), status codes [HZ-API]; active and passive [HZ-FAQ] | protocol, own `port`, path, interval, timeout, healthy and unhealthy thresholds [DO-API]; HTTP/1.1 [DO-LIMITS] |
| R16 draining | **Unconfirmed.** Neither the FAQ nor the API says what happens to open connections on removal or failure. Idle timeout 30-300 s, default 50 [HZ-API] | **Unconfirmed.** Not on the limits page, and a search of docs.digitalocean.com found nothing |
| R17 TLS | ends at the balancer, HTTP to targets; TCP service for pass-through [HZ-FAQ] | ends at the balancer, or `tls_passthrough`; Let's Encrypt [DO-API, DO-LIMITS] |
| R18 price | LB11 EUR 7.49, LB21 21.49, LB31 42.99 a month excl. VAT, billed hourly [HZ-PRICE] | USD 12 per node a month [DO-PRICE] |
| R19 limits | services/targets/certificates 5/25/10, 15/75/25, 30/150/50 [HZ-PRICE]; 10,000/20,000/40,000 connections [HZ-FAQ]; API 3600 requests an hour per project [HZ-API] | per node 10,000 requests/s and connections, 250 new TLS connections/s [DO-PRICE]; 10 Droplets by name, any number by tag; 40 forwarding rules [DO-LIMITS] |
| R20 key limited to the balancer | No such option is documented: Read, or Read & Write, made per project [HZ-TOKEN]. Read & Write allows DELETE, PUT and POST | Custom scopes are per resource type and action [DO-TOKEN]. Nothing read limits a scope to one balancer, so `load_balancer:update` reaches every balancer of the team (inference) |

**R21. A balancer can't take on-demand servers as targets as OpsCrew isolates them.** Created servers live
in a Hetzner project or DigitalOcean team of their own, with its own token (`scaling.md:835-840`;
`docs/guide/digitalocean.md:220-221`; ADR, amendment of 2026-12-23, point 13). Hetzner IP targets take only
the owner's Root Servers, and "IPs belonging to services provided by Hetzner Cloud (Servers, Load
Balancers, ...) are blocked" [HZ-API, `add_target`]. Server and label targets with a private IP need the
same network [HZ-API]. That another project's server can't be named by id or label, and that a DigitalOcean
balancer can't take another team's Droplet, are **unconfirmed** but expected. Putting the balancer within
the pool token's reach would let that token delete it, which breaks the constitution's isolation.

**R22. A stopped or failing copy already leaves the balancer by its health check** (R15), with no API call.
The balancer can keep every kept server as a target for good: no key, no change to OpenTofu state, no
drift. The check uses `health_path` on port 18090 today (`hetzner/load-balancer/main.tf:91-106`).

**R23. DigitalOcean has Droplet autoscale pools** (`/v2/droplets/autoscale`: min and max instances, CPU
target, cooldown, `user_data`) [DO-API]. No Hetzner path containing "scal" exists in [HZ-API]. A new pool
Droplet would have no server pushing it the release (settings or a registry login would go in `user_data`),
the pool must share the balancer's team, and it covers one provider. Not recommended now.

## Part 4: where the scaling program can run

**R24. Constraints.** Scheduled GitHub workflows run at most every 5 minutes, may be late or dropped under
load, run from the default branch only, and are disabled in a public repository after 60 days without
activity (https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows,
read 2026-12-27). Hetzner server names are unique per project [HZ-API], so two programs can't both create
one name there; for DigitalOcean this is unconfirmed. Two servers can't form a majority, so a "leader" of
two is a standby with no safe way to know that the other stopped.

| Option | Rights | A stolen key or root could | Cost | How it fails |
|---|---|---|---|---|
| A. A small server of its own | pool token; copy-control and created-copy keys; a WireGuard peer; the release's image, Compose file and settings | create and delete in the pool's project up to its quota; start and stop copies; read the app's settings; reach the private network | Hetzner `cx23` EUR 5.49 (`packages/providers/hetzner/src/static-prices.ts:112`), DigitalOcean `s-1vcpu-1gb` USD 6 (`packages/providers/digitalocean/src/static-prices.ts:69`), plus any IPv4 charge | Scaling freezes at the current count; serving goes on; the existing "run mark over 10 minutes old" alert fires |
| B. A leader among the web servers | the same keys on two or three internet-facing servers | the same, from more places, each serving the app to the internet | none | split brain, flapping or double creation; needs fencing that doesn't exist |
| C. The provider's features | none at run time (DigitalOcean pool) | change the pool with any token of the team that may | only the Droplets | no Hetzner equivalent; no queue trigger seen; no release delivery (R23) |
| D. Scheduled job on the Git host | pool token and keys in CI secrets | the same, by anyone who can push or edit the workflow | minutes in private repositories | late or dropped; bounds in an editable file are no bounds (ADR 0026; ADR "Alternatives") |
| E. No move: copies start themselves (kept servers only) | none new | nothing new | none | when the program or `app` dies, every kept copy runs: full capacity, already paid and within the cap |

## Recommendation for 112

**R25. Kept servers first: option E with the health check. No new server and no provider key.**
1. `kind: provider` accepts autoscaling with `poolMode: kept`. All kept web servers stay targets (R22).
2. A small **gate** on each web server answers the balancer's health check on a port of its own. It passes
   the app's `health_path` through while the copy is "in" and answers 503 while it is "out". To take a copy
   out: gate out, wait interval x retries plus `deploy.drainSeconds` while the app still serves, then stop.
   To put it in: start, wait until healthy, gate in. The new port needs the same source limit as 18090
   (Hetzner `DOCKER-USER` filter, `SSH/plan.ts:4602-4617`; DigitalOcean firewall rule,
   `packages/providers/digitalocean/module/main.tf:89-97`).
3. **Fail open:** each copy records the controller's last contact (its `status` call). After 10 silent
   minutes it starts its web container and gates itself in, unless a hold, stop, lock, pause or canary
   marker is on that server. It never stops anything by itself.
4. Design warns plainly, or refuses, when a service sits on `app` (R2). The balancer's price stays in the
   cap (it is in the plan's total; `AG/provision/autoscale.ts:216-229` leaves it out of the unit price only).
5. It needs at least one web server besides `app`, and a trial on a real balancer of R16 and of what each
   provider does when every target is unhealthy (unconfirmed).

**R26. Servers on demand second: kept web servers relay, and the program gets a small server of its own.**
- Because of R21, each kept web server's gate also balances to the created copies over WireGuard, as the
  front server does today. Losing one kept server leaves the others serving. The app survives only with at
  least two kept web servers.
- The two programs (autoscaler and pool), their logic unchanged, move to a server that runs nothing else,
  opens no public web port and sits in the app's project; the pool stays in its own. A is preferred over B
  as the smallest safe one: one holder of the token, no election, and the token leaves an internet-facing
  server.
- The deploy writes the release's files there too, so seeding a new copy no longer needs `app`.
- Until this is built, keep refusing on-demand with a provider balancer.

Canary and the other balancer kinds stay refused (the roadmap's "then, by research").

## Part 5: the rollback on several servers (115)

**R27. What exists.** One rollback per release: state is written as disarmed before the switch
(`SSH/crash-loop.ts`, `rollback-once` branch), the only target is `.env.previous`'s digest with its image
present, the migration record must match, then deploys are paused. Restarts are summed over `app`'s web
containers only (same script, step 5). Threshold 2-20 (default 3), window 60-3600 s (default 300)
(`PS/controller-policies.ts:423-432`).

**R28. Smallest controller.** The same program on `app`, extended; no new credential or server.
1. Each run reads every web copy's `restarts` and release over the copy-control key.
2. When a copy crosses the threshold and at least one other copy is healthy, it takes that copy out of the
   load (edge: `active-copies` and `start.sh upstreams`; provider: the gate). `app` itself can't be left out
   of the edge list today (`switch.ts:2902-2905`), so it is switched back in place.
3. If every precondition holds, it records "rolling back X to Y" first, then switches `app`, then each web
   copy and each worker server, one at a time, each healthy before the next and before it rejoins the load.
4. It pauses deploys, disarms, records and alerts. Created copies follow `app`'s release (ADR, point 11).

New parts: the copy command's `rollback <digest>` (R13), the previous release and the switch script kept on
every copy (not checked whether copies keep enough today), and the lifted refusal (R10).

**R29. Bounds.** Threshold per copy (not summed), the window, one rollback per release digest for the whole
app, one server at a time, a time limit per server, and only the digest in that server's `.env.previous`,
which must equal `app`'s.

**R30. Must be true before it switches anything.**
- The release finished, passed its first health check and is inside the window.
- Every kept web and worker server answers and runs that same digest.
- Every one has the same previous digest, with its image present.
- **No database change since the last good version**, as far as the records show: both releases have the
  same migration record (ADR decided point 2). A tool without a record means unknown: stop and alert. This
  can't see changes made by hand or at app start.
- An alert path exists and the lock is held; no hold, stop, data lock, canary, deploy pause or running
  deploy.

**R31. Must never.** Run the release command or a migration; restore or touch a database or volume; create,
delete or resize a server; choose any other digest; take the last healthy copy out; roll back a second time
for one release; retry by itself after a failure or a crash; re-arm itself.

**R32. When it stops half way** (a server fails to switch): leave the good ones serving, keep the failed one
out of the load, keep deploys paused, and alert naming which server runs which release. No automatic resume
in the first version.

## Part 6: amendments to ADR 0042 (the founder confirms the wording)

It widens a standing approval, so these go in as one amendment before anything is built.

| Point | Today | Change |
|---|---|---|
| D1, D4 disclosure, D5 | programs on `app`, "run on your server `app`"; the token is on `app` | a controller server for on-demand with a provider balancer |
| D3 | refuses the `provider` balancer | allows it through health checks |
| D4, D6 | the copy command starts and stops on request | gate, `rollback`, self-start |
| D7 | "Not built for several servers" | rollback on several servers |
| Follow-up 5 and decided point 6 | "`115` in the roadmap" | point to the amendment |
| Amendment of 2026-12-23, points 4, 9, 10, 16 | pool program on `app`; `app` sends releases; copies peer with `app`; "if `app` is lost" | the controller server does; every kept web server is a peer |

**Proposed wording.**

> **Amendment: controllers behind a provider's load balancer, and the rollback on several servers
> (112, 115).**
>
> 1. **Membership by health check.** With `scaling.loadBalancer.kind: provider` the autoscaler may run.
>    The balancer's targets don't change, and no program holds a credential that can change the balancer.
>    A copy joins when its server's gate passes the app's health check, and leaves when the gate answers
>    503. It is stopped only after the balancer's checks had time to see that, plus the drain time.
> 2. **A copy may start itself.** A kept copy that hasn't heard from the controller for 10 minutes starts
>    this app's web service on the release it holds and lets itself into the load, unless the app is held,
>    stopped, locked, paused or in a canary. It never stops, deletes or changes anything else. This stays
>    within the recipe's most copies and its approved monthly cost, and it is recorded.
> 3. **Servers on demand.** Behind a provider's balancer, created copies get visitors through the app's
>    kept web servers over the private network. The programs that scale and create them then run on a
>    controller server that the plan names, which runs nothing else and opens no web port. It holds the
>    pool's token, the keys that start and stop copies, and the app's image, Compose file and settings.
>    Whoever has root on it can use all of these beyond the recipe's limits. Its monthly cost counts in
>    the cap. When it is lost, serving goes on and nothing is scaled.
> 4. **Rollback on several servers.** Once per release, when a web copy crosses the approved restart
>    threshold within the window, the controller may take that copy out of the load, and switch every web
>    and worker copy of this app in this environment back to the previous release, one server at a time.
>    It switches only when every server runs the same release, holds the same previous one, and the
>    database's migration record is the same for both; otherwise it does no more than take a crashing copy
>    out, and alerts. It never takes the last healthy copy out, never touches servers, volumes or the
>    database, never chooses another release and never retries. A copy's command accepts `rollback` only to
>    the previous release that its server recorded.
> 5. **Approval.** Installing any of this is a new host plan, approved by its hash with `<app>-<env>`, and
>    with `allowDestroy` as before when scale-in may remove a copy or a server. Controllers installed
>    before keep their old bounds until then.

**R33. Constitution.** Principle I already covers rolling "the application" back once per release, with a
stop and alert when schema compatibility is unknown, and a scaling recipe with fewest, most and cap
(`.specify/memory/constitution.md`, version 1.17.1). No amendment seems needed. Two readings to confirm: a
copy starting itself is part of the scaling recipe; and "remove the crashing application copy" covers
taking it out of the load without deleting it.

## Open questions

For the founder:
1. Confirm the amendment wording, above all point 2 (self-start) and point 3 (settings on a third server).
2. Accept the cost of a controller server (about EUR 5.49 or USD 6 a month) for on-demand behind a balancer.
3. Accept the order: kept servers first, on demand second and refused until then. The roadmap says "for
   servers kept and on demand", so both are still in 112.
4. Require the database off `app`, or only warn?

Technical, for the lead:
5. A real-balancer trial (costs money, so the founder's go-ahead): draining of open and WebSocket
   connections, all targets unhealthy, a health check on a second port.
6. R21's two unconfirmed points, before the relay design is fixed.
7. Should a crash-looping worker on another server trigger the rollback? Today only web restarts count.
8. Do a `values set` release or a rotated password make `.env.previous` unsafe on a copy? Not checked.
9. Replacing a lost `app` behind a balancer (R3), and deploys while `app` is down: in 112 or later?
10. Only GitHub's scheduled jobs were read; other Git hosts' were not.
