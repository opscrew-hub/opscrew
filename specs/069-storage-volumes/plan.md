# Implementation Plan: Multiple persistent storage volumes per app (Feature 069)

**Branch**: `feat/069-multiple-volumes-w1` (Wave 1) | **Date**: 2026-12-06 | **Spec**: [spec.md](spec.md)

## Technical Decisions

1. **Additive schema (`storage.volumes`):** Placed under `storage` beside `sqlite`, `files`, and
   `objectStorage` in `StorageSchema` (`DeployPlanSchema`) and `DeclaredAppSchema`. Existing plans
   using `storage.sqlite` and `storage.files` continue to parse and work identically. Kept cleanly
   extensible for Feature 070 (`#226`), where `dir` can become optional for companion-only volumes
   mounted exclusively by `companions[*].volumes`.
2. **Dedicated schema module (`packages/plan-schema/src/storage-volumes.ts`):** Holds
   `StorageVolumeNameSchema`, `StorageVolumeSchema`, `StorageVolumesSchema`, `storageVolumesOf`,
   `hasLocalStorage`, `storageVolumeKey`, and shared path-overlap helpers. Moving `cleanRepoPath`
   and `cleanStorageDir` to `enums.ts` prevents circular imports between `storage-volumes.ts`,
   `components.ts`, and `plan.ts`.
3. **Collision-free Compose volume keys:** `storageVolumeKey(name)` strictly returns
   `vol_${name.replaceAll("-", "_")}`. Because `name` matches `/^[a-z][a-z0-9-]{0,30}$/` with no
   underscores, the mapping is injective and can never collide with backing service volumes
   (`db_data`, `redis_data`), `sqlite`, `files`, or proxy volumes in Compose or Portainer.
4. **Overlap checking without duplicate issues:**
   - `StorageVolumesSchema` checks unique names, unique normalized dirs, and same-kind nesting
     within `storage.volumes` (enforced identically in `declared.yaml` and `plan.yaml`).
   - `DeclaredAppSchema` checks `storage.volumes` against `storage.sqlite` and `storage.files`.
   - `DeployPlanObjectSchema` (`checkComponents`) checks `storage.volumes` against `workdir`,
     `app.build.builder`, `storage.sqlite`, `storage.files`, and cross-kind (`abs` vs `rel`
     resolved via `workdir`) overlaps between volumes — keeping a single clear issue per conflict.
5. **Localhost & preview environments:** Both `target.provider === "localhost"` and
   `environment.previews` accept `storage.volumes` matching `storage.files`; `previewPlan`
   preserves `storage.volumes` (each PR gets isolated per-PR Compose volumes) while stripping
   provider `objectStorage`, and `snapshotsOn` returns `false` on previews and `true` on localhost.
6. **Wave split:**
   - **Wave 1 (this branch):** `specs/069-storage-volumes/*`, `specs/roadmap.md` (`069` & `070`),
     `packages/plan-schema` (`storage-volumes.ts`, `enums.ts`, `components.ts`, `declared.ts`,
     `plan.ts`, `placement.ts`, `controller-policies.ts`, `index.ts`, regenerated JSON schemas,
     unit tests), and `packages/agents` (`declared/apply.ts`, `declared/facts.ts`,
     `declared/target.ts`, `design/components.ts`, `design/kept-edits.ts`, `design/previews.test.ts`,
     `design/run.ts`, `design/storage.ts`, `environments/shared-parts.ts`,
     `advise/rules/scaling.ts`, unit tests).
   - **Wave 2 (follow-up PR):** Compose & Portainer volume rendering (`@opscrew/iac-templates`)
     with app/environment host namespacing (`030`), image build folder creation/chown
     (`adapt/build-files`, `docker`), `snapshot` (`volumes/<name>.tar.gz` preserving existing
     `files.tar.gz`) / `restore` / restore drills (ADR 0034) / `retarget` (`023`/`031`, addressing
     volumes by `name`/host path for `070` compatibility), and `docs/guide/` documentation.

## Constitution Check

- **Principle I (Hash-bound approvals):** All host, Compose, and Portainer volume changes flow
  through existing hash-approved plans; no out-of-band mutations.
- **Principle IV (No secrets):** `storage.volumes` holds only slug names, container/repo folder
  paths, and short plain-text purposes; never credentials or secrets.
- **Principle VI (Contracts-first boundaries):** All helpers and schemas are exported from the root
  of `@opscrew/plan-schema`; consumers never deep-import internals.
- **Principle VII (Test-first and verifiable):** Every schema rule, overlap edge case, target
  refusal, localhost/preview behavior, and agent wiring path is covered by deterministic unit tests
  with no network calls.
