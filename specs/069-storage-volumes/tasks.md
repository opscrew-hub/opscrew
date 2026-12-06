# Tasks: Multiple persistent storage volumes per app (Feature 069)

## Wave 1: Spec, Schema & Design/Declared Wiring

- [x] T6900 Write `specs/069-storage-volumes/{research.md,spec.md,plan.md,tasks.md}` and add
  entries for `069` (G4, #225) and `070` (G6, #226) to `specs/roadmap.md`
- [x] T6901 Add `packages/plan-schema/src/storage-volumes.ts` (`StorageVolumeNameSchema`,
  `StorageVolumeSchema`, `StorageVolumesSchema`, `storageVolumesOf`, `hasLocalStorage`,
  `storageVolumeKey` strictly `vol_${name.replaceAll("-", "_")}`) and unit tests
- [x] T6902 Wire `storage.volumes` into `StorageSchema`, `DeclaredAppSchema`, `DeployPlanSchema`
  (`snapshotsOn`, `checkHostingTarget`, `checkServerlessTarget`, `checkComponents`, plus
  `localhost` and `environment.previews` coverage), `placement.ts`, `controller-policies.ts`, and
  `packages/plan-schema/src/index.ts`; regenerate `schemas/plan.schema.json` and
  `schemas/declared.schema.json`
- [x] T6903 Wire `storage.volumes` through `packages/agents/src/declared/{apply,facts,target}.ts`,
  `packages/agents/src/design/{components,kept-edits,run,storage}.ts`,
  `packages/agents/src/environments/shared-parts.ts`, and
  `packages/agents/src/advise/rules/scaling.ts` with unit tests (including `previews`)
- [x] T6904 Run `pnpm format`, `pnpm lint`, typecheck, and test suites across
  `@opscrew/plan-schema` and `@opscrew/agents`; open Wave 1 PR

## Wave 2: Runtime Templates, Builds, Snapshots, Retarget & Docs

> Release sequencing: do not cut a release between Wave 1 and Wave 2 so `storage.volumes` never ships in a release where it validates without mounting or backing up volumes.

- [ ] T6905 Render named `storage.volumes` mounts and top-level volume declarations
  (`vol_<name_underscored>`) in Docker Compose and Portainer templates (`@opscrew/iac-templates`)
  with per-app/environment host namespacing (`030`) and zero collision with `files`/`sqlite`/service
  volume keys
- [ ] T6906 Create and chown every `storage.volumes` directory to the app user during image build
  (`packages/agents/src/adapt/build-files.ts` and `packages/iac-templates/src/docker/index.ts`)
- [ ] T6907 Extend `snapshot` (archiving each volume under `volumes/<name>.tar.gz` alongside
  unchanged `files.tar.gz` and `sqlite/`), `restore`, scheduled restore drills (ADR 0034), and
  `retarget` (`023`/`031` live-copy + window-sync rsync) across cloud servers, own servers, and
  Portainer, addressing volumes by `name`/host path for `070` compatibility
- [ ] T6908 Document `storage.volumes` (including `localhost`, `environment.previews`, and
  multi-volume examples) in `docs/guide/` and verify `pnpm check` passes across all workspace
  packages
