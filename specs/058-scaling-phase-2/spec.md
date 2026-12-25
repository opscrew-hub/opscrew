# Specification: Feature 058 — Scaling Phase 2 (Wave A)

## Scope

Wave A ships two scaling capabilities for server targets:

1. **Managed cloud load balancers (`T5801`–`T5804`):** Optional high-availability managed load balancers on Hetzner Cloud and DigitalOcean behind Cloudflare's proxy, using Cloudflare Origin CA certificates uploaded through each provider's typed API and private-network forwarding to each web server's `app-proxy:18090`.
2. **Percentage-based canary rollouts (`T5805`):** `opscrew canary start|set|promote|abort|status` on provisioned cloud servers and servers the user owns, using `kamal-proxy`'s built-in rollout controller.

Wave B (`T5806`, bounded scaling controllers) is governed by `docs/adr/0042-scaling-controllers.md` and ships in its follow-up pull requests; no Wave B plan fields are added here (ADR 0042 D12).

## Managed Cloud Load Balancer Requirements

- **FR-5810 (Plan schema and safety guards):**
  - `scaling.loadBalancer.kind` accepts `"edge"` (default) and `"provider"` only.
  - `kind: "provider"` requires at least one web copy (`app.servers`), every web server on the same cloud provider declaring a `loadBalancer` capability (Hetzner Cloud or DigitalOcean), `dns.provider: "cloudflare"`, `dns.domain` set, and `dns.proxied: true`.
  - `kind: "provider"` is refused together with `scaling.canary.enabled: true` (managed load balancers forward directly to `app-proxy:18090`, bypassing the front server's edge proxy that sets `kamal-rollout`).
  - On providers whose managed load balancer cannot filter public source IPs (Hetzner), `kind: "provider"` is refused unless `security.httpAllowedFrom: "any"` is explicitly set, with a plain-English disclosure that the load balancer's public IPv4 can be reached around Cloudflare.
  - `deployment.loadBalancer` never stores the load balancer's public IPv4 in `opscrew/plan.yaml`; `provision` reads `load_balancer_ipv4` from OpenTofu outputs.
- **FR-5811 (Origin CA TLS without keys in state):**
  - During `prepare`, OpsCrew obtains the app's Cloudflare Origin CA certificate and uploads it through the provider's typed API (`uploadCertificate`), binding the action by SHA-256 hash, recording `certificateId`/`certificateName` immediately after upload, and refusing to reuse an existing certificate with a mismatched fingerprint.
  - Private keys never appear in Terraform files, state, logs, or approvals.
  - In `--plan-only` when no certificate is uploaded yet, `provision` prints the certificate plan and hash and stops with a plain message before `tofu plan`.
- **FR-5812 (Private forwarding & source filtering):**
  - DigitalOcean load balancers restrict public port 443 via `firewall { allow }` to Cloudflare's IPv4/IPv6 ranges when `security.httpAllowedFrom === "edge"`, and restrict droplet port 18090 to `source_load_balancer_uids`. Every server `.env` writer preserves `OPSCREW_PRIVATE_IPV4`.
  - Hetzner load balancers route over a private `hcloud_network` with stable per-server IPs (`deployment.loadBalancer.serverPrivateIps`) and a fail-closed `DOCKER-USER` filter (`lb-private`) admitting TCP `18090` strictly from `10.10.1.2`.
  - Shared servers (030) refuse managed load balancers.
- **FR-5813 (Reversible two-run cutover and status):**
  - `opscrew provision` runs at most one stage per invocation: `prepare` -> deploy -> `active` (gated by provider target health and 3 consecutive pinned HTTPS probes to `load_balancer_ipv4`), and `rollback` -> deploy + 300s DNS TTL -> `edge` (destroying the LB, removing Hetzner's `lb-private` filter, and deleting the provider certificate).
  - Abandoning from `prepare` (switching back to `kind: edge` before `active`) enters `rollback` first so `:18090` is unbound before `edge` destroys the network/LB.
  - Both CLI `opscrew status` and MCP `opscrew_status` display the current cutover stage (`prepare`, `active`, or `rollback`).

## Canary Rollout Requirements

- **FR-5801 (Opt-in plan schema):** `scaling.canary.enabled` (boolean, default `false`) in `opscrew/plan.yaml` controls whether canary artifacts are rendered. Without it, edge configs, Compose files, and deploy workflows remain unchanged, and `opscrew canary start` refuses with instructions to enable it and run `opscrew provision`.
- **FR-5802 (Sticky `kamal-rollout` cookie):** When `scaling.canary.enabled` is true, Caddy, nginx, and OpenLiteSpeed set a host-only `kamal-rollout` cookie (`HttpOnly; SameSite=Lax`, plus `Secure` on HTTPS) when absent, without overwriting an app-supplied cookie.
- **FR-5803 (Compose `canary` profile):** When `scaling.canary.enabled` is true on non-localhost server targets, `compose.yaml` (on `app` and web copy servers) includes a `canary` service under `profiles: ["canary"]` matching `app`'s runtime env, limits, hardening, and networks.
- **FR-5804 (Workflow-backed `canary start`):** `opscrew canary start --image <digest> --percent <1..99>` validates the digest comes from this app's repository, refuses while deploys are paused (`OPSCREW_DEPLOY_PAUSED`) or a deploy workflow is running, requires SHA-256 hash-bound approval, and dispatches the deploy workflow with `mode: canary`, `digest`, and `canary_percent`. The workflow verifies provenance, pulls with `secrets.GITHUB_TOKEN` (and logs out on exit), refuses when `.snapshots/.held` or an active rollout exists, takes the release snapshot, runs `releaseCommand` into `release.log`, starts `canary` on `app` and web copies (marking `.start.outcome` as `finished` once enabled), skips after-deploy labeling/pruning/tagging, and cleans up started servers on partial failure.
- **FR-5805 (Host-plan `set`, `promote`, `abort` and read-only `status`):**
  - `set` updates the rollout split (`1..99%`) via a SHA-256 hash-bound host plan.
  - `promote` refuses while deploys are paused (`OPSCREW_DEPLOY_PAUSED`) or a deploy workflow is running, binds the canary's pinned digest into the host plan hash, clears the rollout split and removes the `canary` container via that hash-bound host plan, and then dispatches the normal deploy workflow for the canary's digest.
  - `abort` is never blocked by a running deploy workflow, waits on `.start.lock` (`flock -w 60 7`), refuses if the canary container is already the active target, and removes the rollout split and `canary` container.
  - Every plan of `set`, `promote` and `abort` names the canary's image on its server, bound into the hash; each server compares the digest again before any change and refuses another one (#605). All three take an optional `--image` that refuses the plans when a server runs another canary. `promote` refuses before any change unless every web server runs the same canary, or was already promoted to that image by a promote that stopped half-way. `set` and `promote` refuse a stopped canary. `status` shows a promotion that never finished, and what to run. An `abort` goes through every server and then names each one where it failed. Its plan may say `none` (no canary; refused if one runs by then) or `unknown` (unreadable; removes what is there), and a server without a canary counts as aborted.
  - `status` is strictly read-only and parses `kamal-proxy list --json` with zod.
- **FR-5806 (Bounded `host.json`):** Canary host-plan runs replace any previous `purpose: "canary"` entry for the same app in `/etc/opscrew/host.json`.
- **FR-5807 (Active-rollout guard):** Deploy workflows on canary-enabled plans check rollback approvals before checking for an active canary rollout, and refuse normal deploys while a canary rollout is active.
