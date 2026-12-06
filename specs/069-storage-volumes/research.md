# Research: Multiple persistent storage volumes per app (Feature 069)

**Feature:** `069-storage-volumes` | **Date:** 2026-12-06
**Sources:** this repository at `0cffdf062` (`packages/plan-schema`, `packages/agents`,
`packages/iac-templates`), GitHub issue [#225](https://github.com/opscrew-hub/opscrew/issues/225)
and Engineering Lead audit (`issuecomment-7456840568`), Feature 066 (`specs/066-declared-app`),
Feature 067 (`specs/067-public-ports`), and the official OpsCrew template catalog blocker `G4`.

---

## R1. What exists today

Today `StorageSchema` (`packages/plan-schema/src/components.ts`) supports at most:
- one SQLite database folder (`storage.sqlite: { dir }`),
- one general kept app-files folder (`storage.files: { dir }`), and
- one S3-compatible object storage bucket (`storage.objectStorage`).

Every catalog template or self-hosted application that persists data across more than one folder —
including **mailcow** (`/var/vmail`, `/var/lib/rspamd`, `/var/lib/dkim`, etc.), **Immich**,
**Paperless-ngx** (`/usr/src/paperless/data`, `/usr/src/paperless/media`,
`/usr/src/paperless/export`, `/usr/src/paperless/consume`), and **Home Assistant** — currently hits
catalog blocker **`G4`**:

> `The core's plan keeps one persistent folder per app; this template needs N: ...`

Feature 069 removes blocker `G4` additively while keeping `storage.sqlite` and `storage.files`
unchanged for full backwards compatibility with existing plans.

## R2. Additive schema shape (`storage.volumes`) and `070` forward-compatibility

- **Placement:** `storage.volumes` (optional array of 1–16 entries) on both `StorageSchema`
  (`DeployPlanSchema`) and `DeclaredAppSchema.shape.storage`, matching 066's rule that every
  declared field matches the exact path and schema of `DeployPlanSchema`.
- **Volume entry (`StorageVolumeSchema`):**
  - `name`: lower-case slug `/^[a-z][a-z0-9-]{0,30}$/` (`StorageVolumeNameSchema`), unique within
    `storage.volumes`, refusing reserved names `sqlite` and `files`.
  - `dir`: reuses `StorageDirSchema` (repo-relative POSIX path or, with `app.build.builder ===
    "own-dockerfile"`, an absolute POSIX path in the container image). Refuses `.` / `./` (the
    app's own folder itself).
  - `purpose`: optional short single-line plain-text description (`1..160` characters, trimmed),
    surfaced in plans, summaries, status, and snapshots.
- **Forward-compatibility with `070` (`#226`, companion-only volumes):**
  - In `069`, `storage.volumes[*].dir` is the mount path on `app`. The schema is kept cleanly
    extensible so `070` can make `dir` optional when a volume is mounted exclusively by
    `companions[*].volumes` (and refuse a volume unmounted by both `app` and every companion).
  - Downstream snapshot and retarget code in Wave 2 must address volumes by their named `name` /
    host storage path rather than assuming every volume lives under `app`'s Dockerfile `WORKDIR`.
- **Collision-free Compose volume key (`storageVolumeKey(name)`):**
  - Strictly `vol_${name.replaceAll("-", "_")}` (for example `vmail` -> `vol_vmail`, `app-data` ->
    `vol_app_data`).
  - Because `name` matches `/^[a-z][a-z0-9-]{0,30}$/` (no underscores), the mapping is injective:
    two distinct volume names can never map to the same Compose volume key.
  - Always prefixed with `vol_` so it can never collide with backing service volumes (`db_data`,
    `redis_data`, etc.), `sqlite`, `files`, or proxy volumes across both Compose and Portainer.
- **Helpers (`@opscrew/plan-schema`):**
  - `storageVolumesOf(plan)`: returns `plan.storage?.volumes ?? []`.
  - `hasLocalStorage(plan)`: true when `storage.sqlite`, `storage.files`, or at least one
    `storage.volumes` entry is set.
  - `storageVolumeKey(name)`: returns `vol_${name.replaceAll("-", "_")}`.

## R3. Path safety and overlap rules

- **Normalization:** `cleanStorageDir(dir)` normalizes POSIX paths without trailing slashes while
  preserving leading `/` for absolute paths (`./uploads/` -> `uploads`, `/var/vmail/` ->
  `/var/vmail`).
- **No app-root hiding:**
  - Relative `.` / `./` is refused in `StorageVolumeSchema`.
  - Absolute paths equal to `app.build.workdir` or containing `app.build.workdir` (such as `/var`
    when `workdir` is `/var/www/app`) are refused in `DeployPlanSchema`, matching `#143`.
  - `design` runs `checkKeptFolder` on every volume folder so a volume never hides tracked app code.
- **No duplicates or nested/overlapping paths:**
  - Within `storage.volumes`: unique `name`, unique normalized `dir`, and no nested/overlapping
    same-kind paths (e.g. `/data` and `/data/sub`, or `uploads` and `uploads/tmp`), while allowing
    sibling prefixes (`/data` and `/data-v2`).
  - Across `storage.sqlite`, `storage.files`, and `storage.volumes`: no duplicates or nested paths
    in both `DeclaredAppSchema` and `DeployPlanSchema`, with relative paths resolved against
    `app.build.workdir` when known in `DeployPlanSchema` (catching e.g. `workdir: "/app"`,
    `sqlite: "data"`, `volumes: [{ name: "sub", dir: "/app/data/sub" }]`).
- **Builder gating:** Absolute `dir` paths require `app.build.builder === "own-dockerfile"`,
  matching `storage.sqlite` and `storage.files` (#143). `dropUnsupportedAbsoluteStorage` and
  `keptEdits` drop unsupported absolute volume entries with a clear note if the builder changes.

## R4. Target, localhost, preview, strategy, and scaling rules

- **Supported targets:**
  - Created cloud servers (`isCloudTarget`), user's own server (`own`), Portainer (`portainer`),
    and `localhost` (`local-compose`, matching `storage.files`).
- **Preview environments (`environment.previews`):**
  - Permitted on preview environments (matching `storage.files`): each pull request runs in its own
    isolated Compose project (`<app.name>-pr-<number>`) with its own per-PR named volumes,
    `previewPlan` preserves `storage.volumes` while stripping provider `objectStorage`, and
    `snapshotsOn(plan)` returns `false` on preview environments.
- **Refused targets:**
  - Serverless and static sites (`cloudflare-workers`, `github-pages`), with plain-English messages
    matching `storage.files`.
  - Shared hosting accounts (`hosting`: cPanel, Plesk, DirectAdmin, SFTP), because hosting accounts
    have no container volumes.
- **Scaling & multi-copy refusals (matching `storage.files`):**
  - Multi-server web copies (`app.servers`), worker copies on extra servers
    (`processes.workers[*].servers`), and autoscaling (`scaling.autoscale` / `statelessCopies`, both
    in `placement.ts` and `checkAutoscalePolicyForPlan` in `controller-policies.ts`).
  - `advise/rules/scaling.ts` (`statelessBlockers`) reports each `storage.volumes` entry as a
    concrete local-state blocker before horizontal scale-out.
- **Deploy strategy:** Matches `storage.files` — rolling deploys remain permitted (only
  `storage.sqlite`, `app.healthCheck`, and `app.publicPorts` force `recreate`).
- **Snapshots:** `snapshotsOn(plan)` uses `hasLocalStorage(plan)` so apps with `storage.volumes`
  are eligible for snapshots even when they have no database service (on cloud, own, Portainer,
  and localhost; disabled on `environment.previews`).

## R5. Downstream surfaces (Wave 2 — Engineering Lead Audit Invariants)

- **Compose & Portainer templates (`@opscrew/iac-templates`):** render named volume mounts
  (`<vol_key>:<container_dir>`) on `app` and declare each `storageVolumeKey(v.name)` under
  top-level `volumes:`; verify zero collision with `files`, `sqlite`, or backing service volume
  keys across both Compose and Portainer.
- **Host path namespacing (`030` shared servers & `031` short move windows):** store each volume
  under the app/environment namespace (e.g. `/srv/data/<app>/volumes/<name>` or Compose
  project-scoped named volumes) so two apps sharing a server (`030`) can never collide, and verify
  `retarget`'s live-copy + window-sync rsync covers every `storage.volumes` entry.
- **Image builds (`@opscrew/agents` `adapt/build-files` & `@opscrew/iac-templates` `docker`):**
  create and `chown` every declared volume folder to the app user, matching `filesFolder(plan)`.
- **Snapshot archive layout & restore drills (`024` / ADR 0034):** store each named volume under
  `volumes/<name>.tar.gz` inside the snapshot archive alongside existing `files.tar.gz` and
  `sqlite/` — keeping existing `files.tar.gz` layout unchanged so pre-069 snapshots continue
  restoring cleanly. `opscrew restore --drill` verifies every `volumes/<name>.tar.gz` entry.
- **Documentation:** `docs/guide/` user documentation with multi-volume examples, localhost, and
  preview behavior.
