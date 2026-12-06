# Feature Specification: Public ports outside the web edge

**Feature Branch**: `067-public-ports`

**Created**: 2026-12-06

**Status**: Ready (approved roadmap entry `specs/roadmap.md`, 2026-12-03; unblocks catalog blocker `G3`)

**Input**: `specs/roadmap.md`, "067 Public ports outside the web edge". Research and design facts:
[research.md](research.md). Builds on 066 (`DeclaredAppSchema`) and 068 (`app.healthCheck`).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Declare extra public TCP/UDP ports in plan.yaml or declared.yaml (Priority: P1)

A user deploying a mail server (such as Stalwart on TCP 25, 465, 993 alongside an HTTP admin UI on
port 8080) or a game server (such as Counter-Strike 2 on UDP 27015 with no web process) declares
those ports in `opscrew/declared.yaml` or `opscrew/plan.yaml` under `app.publicPorts`.
`opscrew design` carries declared public ports into `plan.yaml`, preserves them across re-designs,
and sets `deploy.strategy: recreate` automatically so deploys never fail with port conflicts.

**Independent Test**: parsing `DeclaredAppSchema` and `DeployPlanSchema` with `app.publicPorts`
accepts valid TCP and UDP entries (including same port number on both TCP and UDP, optional
`containerPort`, optional `purpose`), flows them through `applyDeclared`, `keptEdits`, and
`withSharedParts`, and sets `deploy.strategy: recreate`.

### User Story 2 - Unsafe, reserved, conflicting, or unsupported plans are refused clearly (Priority: P1)

A plan declaring reserved ports (`22/tcp`, `80/tcp`, `443/tcp`, `443/udp`), duplicate `(port,
protocol)` pairs, ports colliding with WireGuard (`network.port` UDP) or Gitea SSH
(`gitea.ssh.port` TCP), unsupported targets (Portainer, localhost, hosting, serverless, managed
clouds, tunnel, home), rolling deploy strategy, multi-server web copies (`app.servers`), `scaling`,
or `environment.previews` is refused when read with a plain-English message naming the field and
what to change.

**Independent Test**: unit tests for every refusal condition in `checkPublicPorts` and
`DeclaredAppSchema`.

### User Story 3 - Firewalls and Compose open only the declared public ports (Priority: P1, Wave 2)

`opscrew provision` renders Docker Compose `ports` bindings on `app` and opens the declared TCP/UDP
ports in the cloud provider firewall (Terraform or connector-managed), nftables server firewall, or
own-server UFW host plan — all approved by plan hash per Constitution Principle I.

### User Story 4 - SecOps, status, verify, and mail PTR guidance (Priority: P2, Wave 3)

SecOps policies accept plan-declared public ports while still blocking undeclared ports. `status`
and `verify` report declared public ports. When mail ports (25, 465, 587, 143, 993, 110, 995, 4190)
are declared, OpsCrew surfaces user-actionable steps for setting a reverse-DNS (PTR) record at the
cloud provider and confirming outbound port 25 access.

## Requirements *(mandatory)*

- **FR-6701**: Add `PublicPortProtocolSchema` (`"tcp" | "udp"`), `PublicPortSchema`
  (`{ port, protocol, containerPort?, purpose? }`), and `PublicPortsSchema` (array of 1–32 entries,
  unique per `(port, protocol)`) in `@opscrew/plan-schema`, exposed on `app.publicPorts` (optional)
  in both `DeployPlanSchema` and `DeclaredAppSchema`. Regenerate `plan.schema.json` and
  `declared.schema.json`.
- **FR-6702**: Refuse reserved ports in `app.publicPorts`: `22/tcp` (host SSH), `80/tcp`, `443/tcp`,
  and `443/udp` (web edge). Refuse collisions with `network.port` (UDP when WireGuard `network.range`
  is present, default `51820`) and `gitea.ssh.port` (TCP when `gitea.enabled && gitea.ssh.enabled`).
- **FR-6703**: Restrict `app.publicPorts` to created cloud servers and user's own server with
  `access: "public"` and no `home`. Refuse `deploy.strategy !== "recreate"`, `app.servers`,
  `scaling`, and `environment.previews`. Allow `app.publicPorts` with either `app.port` (web app)
  or `app.healthCheck` (no-web app).
- **FR-6704**: Export `publicPortsOf(plan)`, `hasMailPublicPorts(plan)`, `MAIL_PUBLIC_PORTS`, and
  `formatPublicPort(entry)` from `@opscrew/plan-schema`.
- **FR-6705**: Carry `app.publicPorts` through `applyDeclared` (automatically selecting
  `deploy.strategy: "recreate"` with `PUBLIC_PORTS_RECREATE_NOTE` when not already `recreate`),
  `keptEdits`, and `environments/shared-parts` (`SHARED_PARTS` and `withSharedParts`).
- **FR-6706 (Wave 2)**: Render Compose `ports` bindings (`<port>:<containerPort>/<protocol>`) on
  `app`, and add `public_ports` firewall rules across all cloud server Terraform modules,
  connector-managed firewalls, `server-firewall.sh.tftpl`, and own-server UFW host plans.
- **FR-6707 (Wave 3)**: Update SecOps firewall checks for plan-declared `publicPorts`, surface mail
  PTR / port-25 guidance and proxied-DNS warnings, list public ports in `status` / `verify`, and
  document the feature in `docs/guide/public-ports.md`.
