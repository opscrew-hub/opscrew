# Feature Specification: Multiple persistent storage volumes per app

**Feature Branch**: `069-storage-volumes`

**Created**: 2026-12-06

**Status**: Complete (Waves 1 & 2; tracked by GitHub issue #225; unblocks catalog blocker `G4`)

**Input**: GitHub issue #225, "[069] Multiple persistent storage volumes per app (unblocks catalog
G4)" and Engineering Lead audit (`issuecomment-7456840568`). Research and design facts:
[research.md](research.md). Builds on 066 (`DeclaredAppSchema`) and `#143` (absolute container
storage folders).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Declare multiple named persistent volumes in plan.yaml or declared.yaml (Priority: P1)

A user deploying a multi-directory application (such as mailcow with `/var/vmail` and
`/var/lib/rspamd`, or Paperless-ngx with `data`, `media`, `export`, and `consume`) declares named
volumes under `storage.volumes` in `opscrew/declared.yaml` or `opscrew/plan.yaml`, alongside or
instead of `storage.sqlite` and `storage.files`. `opscrew design` carries declared volumes into
`plan.yaml`, preserves hand-written `storage.volumes` across re-designs, shares them across
promoted environments, supports `localhost` and isolated `environment.previews` (matching
`storage.files`), and surfaces them in design summaries.

**Independent Test**: parsing `DeclaredAppSchema` and `DeployPlanSchema` with `storage.volumes`
accepts 1–16 valid entries (relative or absolute with `own-dockerfile`, optional `purpose`), works
on cloud servers, user's own server, Portainer, `localhost`, and `environment.previews`, flows
through `applyDeclared`, `withDeclaredFacts`, `keptEdits`, `previewPlan`, `withSharedParts`, and
`design` summaries, and keeps `deploy.strategy` semantics consistent with `storage.files`.

### User Story 2 - Reserved names, overlapping paths, and unsupported targets/scaling are refused clearly (Priority: P1)

A plan or declared app using reserved volume names (`sqlite`, `files`), invalid slugs, duplicate
volume names, duplicate or nested/overlapping paths (within `storage.volumes` or against
`storage.sqlite` / `storage.files`), `.` or `workdir` ancestors, absolute paths without
`own-dockerfile`, or unsupported targets/topologies (serverless, static sites, shared hosting,
`app.servers`, worker copies on extra servers, `scaling.autoscale` / `statelessCopies`) is refused
with a plain-English message naming the field and what to change. `opscrew advise` reports each
declared volume as a scale-out blocker.

**Independent Test**: unit tests for every schema rule, overlap check, target refusal, scaling
refusal, `dropUnsupportedAbsoluteStorage`, `keptEdits` drops, and `statelessBlockers`.

### User Story 3 - Compose, Portainer, image builds, snapshots, and retarget cover every volume (Priority: P1, Wave 2)

`opscrew provision` renders collision-free named volume mounts (`vol_<name_underscored>`) in Docker
Compose and Portainer stacks with per-app/environment host namespacing (`030`), prepares every
volume folder with app-user ownership during image build, stores each volume under
`volumes/<name>.tar.gz` in snapshot archives (preserving pre-069 `files.tar.gz` compatibility),
verifies every entry in `opscrew restore --drill` (ADR 0034), and migrates every entry in
`opscrew retarget` (`023` / `031`) — all approved by plan hash per Constitution Principle I.

## Requirements *(mandatory)*

- **FR-6901**: Add `StorageVolumeNameSchema` (`/^[a-z][a-z0-9-]{0,30}$/`, refusing `sqlite` and
  `files`), `StorageVolumeSchema` (`{ name, dir: StorageDirSchema, purpose? }`, refusing `.`, kept
  extensible for `070` companion-only volumes), and `StorageVolumesSchema` (1–16 entries, unique
  `name`, unique normalized `dir`, no same-kind nested/overlapping paths) in `@opscrew/plan-schema`.
  Expose `storage.volumes` (optional) on `StorageSchema` (`DeployPlanSchema`) and
  `DeclaredAppSchema.shape.storage`. Regenerate `schemas/plan.schema.json` and
  `schemas/declared.schema.json`.
- **FR-6902**: Export `storageVolumesOf(plan)`, `hasLocalStorage(plan)`, and
  `storageVolumeKey(name)` (strictly `vol_${name.replaceAll("-", "_")}`) from
  `@opscrew/plan-schema`, and include `hasLocalStorage(plan)` in `snapshotsOn(plan)`.
- **FR-6903**: Enforce cross-field rules across `storage.sqlite`, `storage.files`, and
  `storage.volumes`: refuse duplicates and nested/overlapping paths (resolving relative paths
  against `app.build.workdir` when present), refuse absolute `dir` unless `app.build.builder ===
  "own-dockerfile"`, and refuse paths equal to or containing `app.build.workdir`.
- **FR-6904**: Support `storage.volumes` on cloud servers, user's own server, Portainer,
  `localhost`, and `environment.previews` (matching `storage.files` isolation rules, with
  `snapshotsOn` false on previews). Refuse `storage.volumes` on serverless and static site targets
  (`cloudflare-workers`, `github-pages`), shared hosting (`hosting`), multi-server web copies
  (`app.servers`), worker copies on extra servers (`processes.workers[*].servers`), and autoscaling
  (`scaling.autoscale` and `checkAutoscalePolicyForPlan`).
- **FR-6905**: Wire `storage.volumes` through `@opscrew/agents`:
  - `declared/apply.ts` (carry `storage.volumes`, emit used note, keep `deploy.strategy` semantics
    consistent with `storage.files`),
  - `declared/facts.ts` (drop colliding detected `facts.files` when `declared.storage.volumes`
    covers that directory and `declared.storage.files` is absent),
  - `declared/target.ts` (strip `storage.volumes` on `hosting` with a clear not-used note while
    keeping `sqlite`/`files`),
  - `design/components.ts` (`dropUnsupportedAbsoluteStorage` and component summary lines),
  - `design/kept-edits.ts` (preserve hand-written `storage.volumes` across re-designs, drop on
    serverless/hosting/non-`own-dockerfile` with clear notes, propagate shared-branch edits),
  - `design/previews.ts` (`previewPlan` keeps `storage.volumes` while stripping provider
    `objectStorage`),
  - `design/run.ts` (summary lines, `checkKeptFolder`, and dropped-volume filtering),
  - `design/storage.ts` (`volumeOwnerWarning` for builder changes),
  - `environments/shared-parts.ts` (`SHARED_PARTS` and `sharedStorage` / `withSharedParts`),
  - `advise/rules/scaling.ts` (`statelessBlockers`).
- **FR-6906 (Wave 2)**: Render named volume mounts (`vol_<name_underscored>`) and top-level
  volumes in Compose and Portainer templates (`@opscrew/iac-templates`) with app/environment
  namespacing (`030`), prepare volume directories in image builds (`adapt/build-files` & `docker`),
  extend `snapshot` (`volumes/<name>.tar.gz` preserving `files.tar.gz`), `restore`, scheduled
  restore drills (ADR 0034), and `retarget` (`023`/`031`) to cover all `storage.volumes` entries
  by volume `name`/host path (compatible with `070`), and document the feature in `docs/guide/`.
