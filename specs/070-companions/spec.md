# Feature Specification: Multi-container companion services from pinned images

**Feature Branch**: `070-companions`

**Created**: 2026-12-06

**Status**: Complete (Waves 1–3; tracked by GitHub issue #226; unblocks catalog blocker `G6`)

**Input**: GitHub issue #226, "[070] Multi-container companion services from pinned images (unblocks
catalog G6)" and Engineering Lead audit (`issuecomment-7456840838`). Research and design facts:
[research.md](research.md). Builds on 066 (`DeclaredAppSchema`), 067 (`app.publicPorts`), 068
(`app.healthCheck`), and 069 (`storage.volumes`).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Declare digest-pinned companion services in `declared.yaml` or `plan.yaml` (Priority: P1)

A user deploying a multi-container self-hosted suite (such as mailcow, Immich with machine learning,
or Paperless-ngx with Gotenberg and Tika) declares 1–24 companion services under `companions` in
`opscrew/declared.yaml` or `opscrew/plan.yaml`. Each companion specifies a unique name, a
digest-pinned OCI image (`repository`, `tag`, `digest`), explicit `memoryMb`, optional exec-form
`command`/`entrypoint`, non-secret `env` literals, secret references via `envFrom` (pointing to
declared `app.env` entries), `storage.volumes` mounts, acyclic `dependsOn`, optional `healthCheck`,
optional `publicPorts`, optional `readOnlyRoot`/`tmpfs`, and strictly allowlisted `capAdd`.
`opscrew design` carries `companions` from `declared.yaml`, preserves hand-written `companions`
across re-designs, shares them across promoted environments, accounts for their RAM in server
sizing, and reports them in design summaries.

**Independent Test**: parsing `DeclaredAppSchema` and `DeployPlanSchema` with `companions` accepts
valid single- and multi-companion setups (including shared `storage.volumes` and companion
`publicPorts`), flows through `applyDeclared`, `keptEdits`, `withSharedParts`, `appMemoryLimits` /
`sizeFor`, and `design` summaries, and works with both web apps and `068` worker-only apps.

### User Story 2 - Unsafe images, secret leakage, cycles, port collisions, and unsupported targets are refused clearly (Priority: P1)

Any plan or declared app using an unpinned image (missing SHA-256 digest), secret-named or reserved
keys in `companions[*].env`, unknown `envFrom` names, unknown or system-path `volumes` targets,
unknown or disallowed `capAdd`, shell-string `command`/`entrypoint`, duplicate names across
`workers`/`services`/`companions`, cyclic or dangling `dependsOn`, colliding `publicPorts` (with
`app.publicPorts`, other companions, SSH, web edge, or WireGuard), `deploy.strategy: rolling` with
companion `publicPorts`, or unsupported targets/topologies (serverless, shared hosting, managed
clouds, multi-server copies, autoscaling, `environment.previews`) is refused with a plain-English
error naming the exact field and fix.

**Independent Test**: unit tests for every schema rule, cycle detector, secret-key guard, port
collision check, target/scaling/preview refusal, `advise` scale-out blockers, and Wave 1
fail-closed refusals in `renderCompose`, `renderPortainerStack`, and `runProvision`.

### User Story 3 - Hardened Compose, Portainer, firewall, SecOps, and day-2 lifecycle support (Priority: P1, Waves 2–3)

`opscrew provision` renders every companion in Docker Compose and Portainer stacks with
`no-new-privileges:true`, `cap_drop: [ALL]`, isolated app network (049), bounded `json-file` logs,
`restart: unless-stopped`, volume mounts, `depends_on`, and `ports`, opens `allPublicPortsOf(plan)`
across every cloud provider firewall and own-server UFW, enforces SecOps companion policies, covers
companions in `status`/`verify`/`logs`/`snapshot`/`retarget`, and documents them in
`docs/guide/companions.md`.

## Requirements *(mandatory)*

- **FR-7001**: Add `packages/plan-schema/src/companions.ts` exporting `MAX_COMPANIONS` (24),
  `COMPANION_CAP_ALLOWLIST`, `CompanionCapabilitySchema`, `CompanionImageSchema`,
  `CompanionVolumeMountSchema`, `CompanionHealthCheckSchema`, `CompanionServiceSchema`,
  `CompanionsSchema`, `companionsOf`, `allCompanionsOf`, `hasCompanions`, `companionMemoryMb`,
  `companionImageRef`, and cross-field validation helpers (`checkCompanions`,
  `checkDeclaredCompanions`).
- **FR-7002**: Expose `companions` (optional) on `DeployPlanSchema` and `DeclaredAppSchema`,
  regenerate `schemas/plan.schema.json` and `schemas/declared.schema.json`, and export
  `allPublicPortsOf(plan)` (combining `app.publicPorts` and enabled `companions[*].publicPorts`)
  from `@opscrew/plan-schema`.
- **FR-7003**: Enforce strict Constitution IV separation: `companions[*].env` accepts only
  non-secret literal config (refusing reserved keys and secret-named keys); secret values enter only
  via `companions[*].envFrom` referencing declared `app.env` names stored via `048` `opscrew values`.
- **FR-7004**: Enforce exec-form `string[]` for `command`, `entrypoint`, and `healthCheck.command`,
  safe absolute container paths for `volumes[*].target` and `tmpfs` (no `..`, no `/`, no sensitive
  system paths), strictly allowlisted `capAdd`, unique names across `workers`/`services`/`companions`,
  existing & acyclic `dependsOn`, and global `publicPorts` uniqueness (with `deploy.strategy:
  recreate` required when any enabled companion declares `publicPorts`).
- **FR-7005**: Support `companions` on cloud servers, user's own server, Portainer, and `localhost`;
  refuse on serverless (`cloudflare-workers`, `github-pages`), `hosting`, managed clouds (`aws`,
  `azure`, `gcp`), multi-server copies (`app.servers`, `workers[*].servers`), autoscaling
  (`scaling.autoscale`, `checkAutoscalePolicyForPlan`), and `environment.previews`.
- **FR-7006**: Wire `companions` through `@opscrew/agents` (`shared/memory.ts`,
  `declared/{apply,target}.ts`, `design/{components,kept-edits,run,sizing}.ts`,
  `environments/shared-parts.ts`, `advise/rules/scaling.ts`) and fail closed in `renderCompose`,
  `renderPortainerStack`, and `runProvision` until Wave 2 renders companion containers.
- **FR-7007 (Waves 2–3)**: Render hardened companions in Compose & Portainer, wire
  `allPublicPortsOf(plan)` across all cloud provider firewalls and own-server UFW, add SecOps
  companion rules, integrate with `status`/`verify`/`logs`/`snapshot`/`retarget`, and add
  `docs/guide/companions.md`.
