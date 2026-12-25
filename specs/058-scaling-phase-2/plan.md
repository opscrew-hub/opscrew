# Plan: Feature 058 — Scaling Phase 2 (Wave A)

## Managed Cloud Load Balancers (`T5801`–`T5804`)

1. **Contracts & provider registry (`@opscrew/contracts`, `@opscrew/providers`):**
   - Declare `loadBalancer` capabilities in provider `declaration.json` (including `sourceFiltering` to distinguish DigitalOcean's `firewall { allow }` from Hetzner's unfiltered public LB) and run `pnpm gen:providers`.
   - Expose `uploadCertificate` / `deleteCertificate` on `LoadBalancerApi`.
2. **Provider modules & connectors (`@opscrew/provider-hetzner`, `@opscrew/provider-digitalocean`):**
   - Hetzner: `hcloud_network`, `hcloud_load_balancer`, `data "hcloud_certificate"`, stable `serverPrivateIps`, no port-80 redirect, `load_balancer_ipv4` output.
   - DigitalOcean: `digitalocean_loadbalancer` passing `certificate_name = var.certificate_name` directly (no data-source lookup failure during plan), `firewall { allow }` populated with Cloudflare CIDRs when `httpAllowedFrom === "edge"`, `source_load_balancer_uids` on droplet port 18090, no `redirect_http_to_https`, `load_balancer_ipv4` output.
   - Both connectors verify SHA-256 certificate fingerprints before reusing an existing certificate by name.
3. **Plan schema (`@opscrew/plan-schema`):**
   - Narrow `LoadBalancerKindSchema` to `["edge", "provider"]`.
   - Remove `deployment.loadBalancer.ipv4` so public balancer IPs never enter `plan.yaml`.
   - Enforce Cloudflare proxied DNS, reject `kind: "provider"` with `scaling.canary.enabled: true`, and require `security.httpAllowedFrom: "any"` when the provider declares no LB source filtering.
4. **Templates & host connector (`@opscrew/iac-templates`, `@opscrew/connector-ssh-host`):**
   - Publish `app-proxy:18090` on provider-private IPs during `prepare`/`active`, unbind during `rollback`/`edge`, and retire front-server edge upstreams only during `active`.
   - Preserve `OPSCREW_PRIVATE_IPV4` in every `.env` writer (`switch.ts`, `moveWaiting`, `rotate.ts`, canary writers) via a shared delete-and-re-add helper.
   - Install/remove Hetzner's `lb-private` `DOCKER-USER` filter admitting `:18090` only from `10.10.1.2`.
5. **Provision, design, status & docs (`@opscrew/agents`, `opscrew`, `@opscrew/mcp-server`, `docs/guide/scaling.md`):**
   - Enforce one cutover stage per run; map abandoned `prepare` (switched back to `edge`) to `rollback` first.
   - In `--plan-only` without an uploaded certificate, print the certificate plan + hash and stop before `tofu plan`. Include certificate details in the prepare approval notes and persist `certificateId`/`certificateName` immediately after upload.
   - Read `load_balancer_ipv4` from OpenTofu outputs for the `active` HTTPS probe gate and DNS switch.
   - Disclose Hetzner's unfiltered LB address and front-proxy bypass in design summaries and `docs/guide/scaling.md`.

## Canary and Percentage Rollouts (`T5805`)

1. **Plan schema (`@opscrew/plan-schema`):** Add optional `canary: { enabled: boolean }` under `ScalingSchema`, export `canaryEnabled(plan)`, regenerate `plan.schema.json`.
2. **Edge & Compose rendering (`@opscrew/iac-templates`):**
   - Gate `rolloutCookie` in Caddy, nginx, and OpenLiteSpeed on `canaryEnabled(plan)` (and non-preview).
   - Use OpenLiteSpeed rewrite rule `CO=kamal-rollout:%{TIME}-%{REMOTE_PORT};HttpOnly;SameSite=Lax;Secure` (no `UNIQUE_ID`, no `Domain=`), validated via Docker test.
   - Gate Compose `canary` profile service on `canaryEnabled(plan)` on `app` and web copy servers.
3. **Deploy workflow (`@opscrew/iac-templates`):**
   - When `canaryEnabled(plan)`, add optional `mode` and `canary_percent` inputs to `workflow_dispatch`, support `MODE=canary` in `startStep`, `switchCommands`, `copySwitchSteps`, `copyServerSwitchCommands`, `snapshotStep`, and `extraServerSteps`.
   - Place `activeRolloutRefusal` after `approvalCheck` and gate it on `canaryEnabled(plan)`.
   - Skip `label`/`tag`/`prune` jobs when `inputs.mode == 'canary'`.
   - In `rollbackStep`, run `canaryRollbackCommands` across `app` and all web copy servers when `MODE == canary`.
4. **Host connector (`@opscrew/connector-ssh-host`):**
   - Keep `CANARY_ACTIONS = ["set", "promote", "abort"]` (no `start`, no `registryToken`).
   - Use `flock -w 60 7` in `abort.apply`.
   - Replace existing `purpose: "canary"` entry per app in `Recorder.before` (`apply.ts`).
5. **Agents & CLI (`@opscrew/agents`, `opscrew`):**
   - `runCanary` requires `canaryEnabled(plan)` on `start`, builds a SHA-256 `canaryStartHash`, requests `promote`-kind hash-bound approval, and dispatches the deploy workflow via `dispatchAndFollow`.
   - `abort` skips `checkNoRunningDeploy`.
   - `promote` runs the real `githubRepository` + `requireApplied` + `dispatchAndFollow` path (tested with `FakeGitHub`).
   - **The canary's image in every plan (#605).** `set`, `promote` and `abort` read every web server before they plan, and each server's plan names the canary there.
     - Digests are compared, never whole references: a tag can move.
     - After a failed canary start, the deploy looks at the proxy and at Docker once its cleanup ran, and says that the canary is gone only when it is. Otherwise the job names what is left on which server and `opscrew canary abort`. The container stays while the proxy may still send it visitors.
     - The start writes the workflow run's id and attempt to `.canary.run` in the app's folder, and the cleanup takes only that attempt's canary, finished there or not. A server without the file, or with another run or attempt in it, keeps its canary. In canary mode the cleanup runs after any failed or cancelled deploy job, since a cancel between two servers fails no step.
     - A canary restarts by itself, and Docker calls it running meanwhile. So `set` to a larger share and `promote` need a steady one, in the plan and again on the server: not restarting, not unhealthy, and no restart in the last 2 minutes (by the server's clock, plan only). The plan's hash holds the restart count it saw; the server refuses a higher one. A smaller share and `abort` work in any state.
     - `promote` always starts the deploy, also for a canary of the running release's image: changed values or Compose settings reach the app only that way. `status` does call such a promotion finished.
     - Every server's plan is approved before the first server changes, for `promote` too.
     - An `abort` that can't read the image, or can't reach a server, plans `unknown` there and removes whatever canary runs at apply time: a broken canary must always be removable. Its plan says so.
     - An `abort` that found no canary plans `none` and refuses one that started since.
     - `promote` writes `.canary.promoted` in the app's folder before it takes a canary away: the image, `.env`'s `APP_IMAGE` and a checksum of `.release`. A repeat counts such a server as done while both still match, so a stop before the last server or before the deploy can be finished, and a later release or rollback ends it. A server whose release is that image is done too. `abort` and every start of a canary remove the file, on each server.
     - A copy server has no `.release`, so its file matches again after a rollback. `runCanary` and the status count it only while `app`'s own file counts for the same image, or `app` runs that image as its release. A copy's deploy can't end it instead: a deploy that is taken back later would leave the promotion impossible to repeat.
     - The canary is found by its Compose labels with `docker ps -a`, stopped or not, and removed by the id that was checked. Compose lists none once `compose.yaml` has no `canary` service. A look that fails is a failure, never "no canary": here, in the deploy's check for an active rollout, in the cleanup after a failed start, and in the controllers, which wait.
     - `promote` and `set` need a canary that runs. `promote` takes a stopped one only where its own promotion already began.
     - `abort` goes through every server and then names each one where it failed. `set` and `promote` stop at the first failure.
     - `status`, its JSON (`unfinishedPromotion`) and `canary status` show a promotion that never finished and the command that finishes it.
     - `--plan-only` puts these plans and hashes in `report.json` (`plans[]`), the image in `title`. No new report field: the schema is bundled into the controllers' program, whose hash the servers hold.
     - The controllers (ADR 0042) never run a `canary-rollout` step and only wait while a canary runs, so their recipes name no canary image.
6. **Docs (`docs/guide/scaling.md`):** Document `scaling.canary.enabled: true`, workflow-backed `start`, expand-only migrations requirement, and unblocked `abort`.

## Bounded Scaling Controllers (Wave B, `T5806`)

See `docs/adr/0042-scaling-controllers.md` for Wave B's architecture and follow-up pull requests 1–6.
