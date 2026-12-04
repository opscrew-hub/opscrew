# Tasks: Feature 058 — Scaling Phase 2 (Wave A: Managed Load Balancers & Canary Rollouts)

Canonical numbering follows `specs/058-scaling-phase-2/`:
- `T5801`–`T5804`: Managed cloud load balancers on Hetzner Cloud and DigitalOcean (Wave A).
- `T5805`: Percentage-based canary rollouts via `kamal-proxy` (Wave A, merged in #136).
- `T5806`: Bounded scaling controllers (Wave B — tracked in `docs/adr/0042-scaling-controllers.md`, follow-up PRs 1–6; no plan fields before their installers per ADR 0042 D12).

- [x] T5801 Contracts and provider registry for managed cloud load balancers
  - Declare optional `loadBalancer` capability (`sourceFiltering`, dated sizes/pricing, provider defaults) in `@opscrew/contracts` and provider `declaration.json` files.
  - Extend `LoadBalancerApi` with `uploadCertificate` / `deleteCertificate` and `ProviderLoadBalancerCall` with `certificateName` / `serverPrivateIps`.
  - Validate declared load balancer metadata in `@opscrew/providers` and regenerate provider outputs with `pnpm gen:providers`.

- [x] T5802 Hetzner Cloud and DigitalOcean load balancer modules and certificate APIs
  - Implement vendored Terraform/OpenTofu load balancer modules for `@opscrew/provider-hetzner` (`hcloud_network`, `hcloud_load_balancer`, `data "hcloud_certificate"`, stable `serverPrivateIps`) and `@opscrew/provider-digitalocean` (`digitalocean_loadbalancer` with `certificate_name` and `firewall { allow }` Cloudflare CIDR restriction when `httpAllowedFrom: edge`, VPC `source_load_balancer_uids` firewall).
  - Implement `uploadCertificate` and `deleteCertificate` (with SHA-256 fingerprint verification before reuse) in both provider connectors; keep private keys out of HCL and state.
  - Validate both rendered roots with `tofu validate` across `prepare`, `active`, and `rollback` stages.

- [x] T5803 Plan schema, Compose/edge rendering, and runtime `.env` preservation
  - Narrow `LoadBalancerKindSchema` to `["edge", "provider"]` (drop unshipped `"cloudflare"`), remove `deployment.loadBalancer.ipv4` from `plan.yaml`, require Cloudflare proxied DNS for `kind: provider`, refuse `kind: provider` with `scaling.canary.enabled: true`, and require explicit `security.httpAllowedFrom: "any"` on providers without LB source filtering (Hetzner).
  - Render private `:18090` binds on `app-proxy` during `prepare`/`active` and unbind on `rollback`/`edge`; stop front-server upstream pooling only when `active`.
  - Preserve `OPSCREW_PRIVATE_IPV4` in every server `.env` writer (`switch.ts`, `moveWaiting`, `rotate.ts`, canary paths) with shell tests verifying plain `docker compose ps`.
  - Add Hetzner `lb-private` `DOCKER-USER` filter step in `@opscrew/connector-ssh-host`.

- [x] T5804 Provision two-run cutover, status reporting, and user guide
  - Execute one stage per `opscrew provision` (`prepare` -> deploy -> `active`; `rollback` -> deploy + TTL -> `edge`), treating abandonment from `prepare` as `rollback` so Hetzner unbinds `:18090` before teardown.
  - Handle `--plan-only` before certificate upload by printing the certificate plan/hash and stopping cleanly before `tofu plan`; include certificate details in the prepare approval notes and record `certificateId`/`certificateName` immediately after upload.
  - Read the load balancer IPv4 from OpenTofu outputs (`load_balancer_ipv4`), run provider health + 3 consecutive pinned HTTPS origin probes before switching DNS, and show the stage in CLI and MCP `status`.
  - Document managed load balancers, Cloudflare Origin CA TLS, DigitalOcean LB firewalling, Hetzner `httpAllowedFrom: any` direct-origin disclosure, and front-proxy bypass caveats in `docs/guide/scaling.md`.

- [x] T5805 Percentage-based canary rollouts via `kamal-proxy`
  - Add optional `scaling.canary.enabled` to `@opscrew/plan-schema` and regenerate `plan.schema.json`.
  - Gate Caddy, nginx, and OpenLiteSpeed `kamal-rollout` cookies and Compose `canary` profile on `scaling.canary.enabled`; fix OpenLiteSpeed rewrite rule (`%{TIME}-%{REMOTE_PORT}`, host-only) and add Docker validation test.
  - Add workflow `mode: canary` + `canary_percent` dispatch, release snapshot + `release.log`, `afterDeployJobs` skip, partial-start rollback across web copies (writing `finished` to `.start.outcome` on success), and place `activeRolloutRefusal` after `approvalCheck`.
  - Restrict `@opscrew/connector-ssh-host` canary host plans to `set`/`promote`/`abort` (no `registryToken`), bind `promote` to the canary digest, use waiting lock (`flock -w 60 7`) on `abort`, and replace canary entries in place in `host.json`.
  - Wire workflow-backed `canary start` with SHA-256 approval hash, honor `OPSCREW_DEPLOY_PAUSED` on `start` and `promote`, keep `abort` unblocked, and test real `FakeGitHub` hand-offs for `start` and `promote` in `@opscrew/agents` and `opscrew` CLI.
  - Update `docs/guide/scaling.md` with `scaling.canary.enabled`, expand-only migrations requirement, and workflow-backed `start`.

- [ ] T5806 Bounded scaling controllers (Wave B — ADR 0042 follow-up PRs 1–6)
  - Follow `docs/adr/0042-scaling-controllers.md` follow-up pull requests 1–6 (`@opscrew/controllers`, deploy `.release`/pause records, crash-loop rollback controller, records/alerts/status, copy control, kept-pool autoscaler v1).
  - Do not add `scaling.autoscale` or `scaling.crashLoopRollback` plan fields until their respective installer PRs land (ADR 0042 D12).
