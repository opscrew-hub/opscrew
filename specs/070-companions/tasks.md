# Tasks: Multi-container companion services from pinned images (Feature 070)

## Wave 1: Spec, Schema, Design/Sizing Wiring & Fail-Closed Guard

- [x] T7000 Write `specs/070-companions/{research.md,spec.md,plan.md,tasks.md}` and link the folder
  from `specs/roadmap.md`
- [x] T7001 Add `packages/plan-schema/src/companions.ts` (`CompanionImageSchema`,
  `COMPANION_CAP_ALLOWLIST`, `CompanionVolumeMountSchema`, `CompanionHealthCheckSchema`,
  `CompanionServiceSchema`, `CompanionsSchema`, `companionsOf`, `allCompanionsOf`, `hasCompanions`,
  `companionMemoryMb`, `companionImageRef`, `checkCompanions`, `checkDeclaredCompanions`) and
  comprehensive unit tests (`companions.test.ts`)
- [x] T7002 Wire `companions` into `DeployPlanSchema`, `DeclaredAppSchema`, `public-ports.ts`
  (`allPublicPortsOf`), `placement.ts`, `controller-policies.ts`, and `packages/plan-schema/src/index.ts`;
  regenerate `schemas/plan.schema.json` and `schemas/declared.schema.json`
- [x] T7003 Wire `companions` through `packages/agents` (`shared/memory.ts`,
  `declared/{apply,target}.ts`, `design/{components,kept-edits,run,sizing}.ts`,
  `environments/shared-parts.ts`, `advise/rules/scaling.ts`) and add fail-closed Wave 1 guards in
  `renderCompose`, `renderPortainerStack`, and `runProvision` with unit tests
- [x] T7004 Run `pnpm format`, `pnpm lint`, full workspace typecheck, and targeted test suites;
  open Wave 1 PR

## Wave 2: Hardened Compose/Portainer Rendering, Universal Firewalls & SecOps

> Release sequencing: do not cut a release between Wave 1 and Wave 2/3 so `companions` never ships
> half-implemented.

- [ ] T7005 Render `companions` in Docker Compose and Portainer stacks (`@opscrew/iac-templates`)
  with `no-new-privileges:true`, `cap_drop: [ALL]`, allowlisted `cap_add`, isolated app network
  (049), `read_only`/`tmpfs`, `storage.volumes` mounts, `depends_on`, `ports`, `healthcheck`,
  `restart: unless-stopped`, and bounded `json-file` logging; remove Wave 1 fail-closed guards
- [ ] T7006 Wire `allPublicPortsOf(plan)` through all cloud provider firewall modules,
  `server-firewall.sh.tftpl`, and own-server UFW host plans (zero hardcoded provider list)
- [ ] T7007 Add `@opscrew/secops` policies checking companion image digest pinning, no `privileged`,
  no raw `docker.sock`, non-secret `env`, and declared-only public ports

## Wave 3: Day-2 Lifecycle (`status`, `verify`, `logs`, `snapshot`, `retarget`) & Docs

- [ ] T7008 Surface companion container health and logs in `opscrew status`, `opscrew verify`, and
  `opscrew logs`, and ensure `start.sh`/`rollback`/`snapshot`/`restore`/`retarget` handle companion
  containers and shared volumes cleanly (including alongside `068` worker-only apps)
- [ ] T7009 Add multi-container fixture tests (mail-suite shape) and `docs/guide/companions.md`;
  verify `pnpm check` and `tofu validate` across all 11 cloud providers
