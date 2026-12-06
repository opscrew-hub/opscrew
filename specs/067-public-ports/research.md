# Research: Public ports outside the web edge (Feature 067)

**Feature:** `067-public-ports` | **Date:** 2026-12-06
**Sources:** this repository at `98d8ae9f8` (`packages/plan-schema`, `packages/iac-templates`,
`packages/providers/*`, `packages/connectors/ssh-host`, `packages/secops`, `packages/agents`),
Feature 066 (`specs/066-declared-app`), Feature 068 (`specs/068-apps-without-web`), and the
official OpsCrew template catalog schema (`opscrew-hub/templates` `schema/src/template.ts`).

---

## R1. What exists today

Today an app has either:
- a single HTTP web process (`app.port`, `app.healthPath`) served behind OpsCrew's shared reverse
  proxy (`opscrew-edge`, ports `80/tcp`, `443/tcp`, `443/udp`), or
- no web process (`app.healthCheck`, Feature 068) with no public ports at all.

No mechanism lets an app declare extra public TCP or UDP ports outside the web edge — such as:
- **Mail servers** (Stalwart, mailcow): TCP `25` (SMTP), `465` (SMTPS), `587` (submission),
  `143` (IMAP), `993` (IMAPS), `110` (POP3), `995` (POP3S), `4190` (ManageSieve), often
  alongside an HTTP admin/JMAP web process on `app.port` (`8080`).
- **Game servers** (CS2, Rust, ARK, Terraria, Valheim, Minecraft): UDP and/or TCP gameplay and
  query ports (for example `27015/udp`, `25565/tcp`), often without a web process (`app.healthCheck`)
  or paired with a web admin panel.
- **Media / streaming servers** (Icecast, RTMP/SRT ingest): non-HTTP TCP/UDP ports.

The only existing non-HTTP public port in OpsCrew is `gitea.ssh.port` (`packages/plan-schema/src/gitea.ts`),
which opens one extra TCP port (default `2222`, refusing `22`, `80`, `443`).

## R2. Schema shape & alignment with 066, 068, and the template catalog

- **`packages/plan-schema/src/declared.ts` (066)** requires every declared field to match the exact
  path and schema of `DeployPlanSchema` so any value `declared.yaml` accepts is accepted by
  `plan.yaml` without translation.
- **`packages/plan-schema/src/health-check.ts` (068)** places cross-field rules and reader helpers
  in a dedicated module (`HealthCheckSchema`, `checkHealthCheck`, `webProcessOf`,
  `requireWebProcess`) called from `DeployPlanObjectSchema.superRefine`.
- **Template catalog (`opscrew-hub/templates`):** declares ports as `{ port, protocol: "tcp" | "udp", purpose? }`.
- Adding an optional `containerPort` (defaulting to `port`) lets an app expose e.g. host port `25`
  to container port `2525` when running rootless inside the container (common for non-root Docker
  images that avoid `CAP_NET_BIND_SERVICE` on ports `< 1024`).

## R3. Port collision & safety bounds

- **Reserved host/edge ports:**
  - `22/tcp`: host SSH administration — never allowed in `app.publicPorts`.
  - `80/tcp`, `443/tcp`, `443/udp`: OpsCrew's shared web edge (`opscrew-edge`, Caddy/nginx/OLS +
    HTTP/3 QUIC) — never allowed in `app.publicPorts`; serve HTTP/HTTPS through `app.port`.
- **Plan-level collisions:**
  - Duplicate `(port, protocol)` entries in `app.publicPorts` are refused. The same port number on
    different protocols (e.g., `27015/tcp` and `27015/udp`) is allowed.
  - WireGuard private network UDP port (`plan.network.port`, default `51820/udp` when
    `plan.network.range` is set) cannot be claimed by a UDP `publicPorts` entry.
  - Self-hosted Gitea SSH port (`plan.gitea.ssh.port`, `tcp`) when `gitea.enabled && gitea.ssh.enabled`
    cannot be claimed by a TCP `publicPorts` entry.
- **Cardinality cap:** max 32 entries per app (`min(1).max(32)`), avoiding cloud firewall rule-count
  limits across all 10 supported cloud server providers.

## R4. Deploy strategy & target restrictions

- **Deploy strategy (`deploy.strategy: "recreate"`):**
  - Rolling deploys start a second container of `app` alongside the running container before draining
    the old copy. Two containers on the same host cannot bind the same host port simultaneously
    (Docker fails with `port is already allocated`).
  - Therefore, any plan with `app.publicPorts` MUST set `deploy.strategy: "recreate"` (matching
    SQLite and 068 no-web apps). `design` and `applyDeclared` set `deploy.strategy: "recreate"`
    automatically with a clear reason note.
- **Supported targets:**
  - Created cloud servers (`isCloudTarget(plan.target)`) and user's own server with `access: "public"`
    and no `home` (`onOneServer(plan.target.provider)` excluding tunnel and home).
  - Refused on Portainer, localhost, shared hosting, serverless (Cloudflare Workers / GitHub Pages),
    managed clouds (AWS ECS/App Runner, Azure Container Apps, GCP Cloud Run), own-server tunnels
    (Cloudflare Tunnels carry HTTP/HTTPS, not raw TCP/UDP), and home servers.
- **Incompatible multi-copy / shared-host features:**
  - `app.servers` (multi-copy web servers behind a load balancer), `scaling` (load balancer /
    canary, which runs a second container on the same host), and `environment.previews` (multiple PR
    containers on one host would fight for the same host ports) are refused when `app.publicPorts`
    is set.
- **Web process compatibility:**
  - `app.publicPorts` works BOTH alongside a web process (`app.port`, e.g. Stalwart admin/JMAP +
    mail ports) AND without a web process (`app.healthCheck`, e.g. game servers with UDP only).
  - When combined with `dns.proxied: true`, raw TCP/UDP traffic does not pass through Cloudflare's
    HTTP proxy; Wave 3 surfaces a clear advisory note rather than refusing (since a web UI may still
    intentionally sit behind Cloudflare while raw clients connect directly).

## R5. Downstream surfaces (Waves 2 & 3)

- **Wave 2 (Runtime & Firewalls):**
  - `packages/iac-templates/src/runtime/index.ts`: emit Compose `ports` mappings
    (`"<port>:<containerPort>/<protocol>"`) on the `app` service.
  - `packages/iac-templates/src/infra/` & `packages/providers/*`: pass `public_ports` variable
    (`list(object({ port = number, protocol = string }))`) into every cloud server provider's
    Terraform module, connector-managed `wanted_firewalls` (Contabo/IONOS/etc.), and
    `server-firewall.sh.tftpl` (nftables `input` + Docker DNAT `forward` rules).
  - `packages/connectors/ssh-host`: open declared `publicPorts` in own-server UFW host plans.
- **Wave 3 (SecOps, Verify/Status, PTR Guidance & Docs):**
  - `packages/secops`: allow plan-declared `publicPorts` in firewall policy checks while still
    blocking undeclared host ports and SSH/DB exposure.
  - `packages/agents`: surface provider reverse-DNS (PTR) and outbound port-25 steps whenever mail
    ports (`25`, `465`, `587`, `143`, `993`, `110`, `995`, `4190`) are declared; list open public
    ports in `opscrew status` and `opscrew verify`; warn when `dns.proxied: true` is paired with
    public ports.
  - `docs/guide/public-ports.md`: user guide with mail/game examples and PTR/firewall guidance.
