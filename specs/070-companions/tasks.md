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

- [x] T7005 Render `companions` in Docker Compose and Portainer stacks (`@opscrew/iac-templates`)
  with `no-new-privileges:true`, `cap_drop: [ALL]`, allowlisted `cap_add`, optional numeric `user`,
  isolated app network (049), `read_only`/`tmpfs`, `storage.volumes` mounts, `depends_on`, `ports`,
  `healthcheck`, `restart: unless-stopped`, and bounded `json-file` logging; list companions in the
  runbook and remove Wave 1 fail-closed guards
- [x] T7006 Wire `allPublicPortsOf(plan)` through all cloud provider firewall modules
  (`packages/iac-templates/src/infra/index.ts`), `server-firewall.sh.tftpl`, own-server UFW host
  plans and `publicPortHostFindings` (`packages/agents/src/provision/own.ts`), `opscrew secure`
  checks (`packages/agents/src/secure/{server-firewall,servers}.ts`), warnings/status/verify
  helpers (`packages/agents/src/shared/public-ports.ts`), and `no-open-admin-ports`
  (`packages/secops/src/policies/plan.ts`) — zero hardcoded provider list
- [x] T7007 Add `@opscrew/secops` policies (`evaluateCompanionPolicies`) checking companion image
  digest pinning, no `privileged` / host namespaces / disallowed capabilities, no raw `docker.sock`
  or system mounts, non-secret `env` / declared `envFrom`, and declared-only public ports with
  `deploy.strategy: recreate`

## Wave 3: Day-2 Lifecycle (`status`, `verify`, `logs`, `snapshot`, `retarget`) & Docs

- [x] T7008 Surface companion container health and logs in `opscrew status`, `opscrew verify`, and
  `opscrew logs`, and ensure `start.sh`/`rollback`/`rotate`/`snapshot`/`restore`/`retarget` handle
  companion containers and shared volumes cleanly (including alongside `068` worker-only apps)
- [x] T7009 Add multi-container fixture tests (mail-suite shape) and `docs/guide/companions.md`;
  verify `pnpm check` and `tofu validate` across all 11 cloud providers

## Wave 4: Apps that bring their own database (#617; plan.md, "Apps that bring their own database")

- [ ] T7010 A restore drill starts the companions (decision 1), proven in containers with a database
  as a companion: data written, snapshot, drill, the app healthy on the restored data, nothing live touched
- [ ] T7011 A companion's new folder belongs to its `user` (decision 2), on every target that has
  companions, proven in containers with a PostgreSQL that runs as `999:999`
- [ ] T7012 `storage.volumes[].snapshot` (decision 3) in snapshots, schedules, copies off the server,
  restores, drills and moves; the containers start again after a failed or cut copy; the guide
- [ ] T7013 `companions[].shmSizeMb` and `deploy.healthTimeoutSeconds` (decisions 4 and 5) on every
  target; the guides
