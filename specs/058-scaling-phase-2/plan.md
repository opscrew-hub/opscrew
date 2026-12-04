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
6. **Docs (`docs/guide/scaling.md`):** Document `scaling.canary.enabled: true`, workflow-backed `start`, expand-only migrations requirement, and unblocked `abort`.

## Bounded Scaling Controllers (Wave B, `T5806`)

See `docs/adr/0042-scaling-controllers.md` for Wave B's architecture and follow-up pull requests 1–6.
