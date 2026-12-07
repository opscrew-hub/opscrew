# Research: Multi-App Grafana Alloy Monitoring on a Shared Own Server (Feature 072)

This research builds directly on the earlier official-source research and lead decisions recorded in
[`specs/021-advise/research.md` (Section R4)](../021-advise/research.md#r4-dropped-from-021-one-alloy-for-several-apps-on-the-users-own-server)
and adds official Grafana Alloy CLI validation details.

## 1. Official Grafana Alloy Configuration Folder & CLI Behavior

1. **Directory loading (`alloy run <dir>`):**
   - Source: https://grafana.com/docs/alloy/latest/reference/cli/run/
   - Passing a directory path (`/etc/alloy/conf.d`) loads every `*.alloy` file in that directory (non-recursively) as a single configuration source.
   - Component labels must be globally unique across all files in the directory (e.g. two files cannot both declare `discovery.docker "app"` or `loki.process "mask"`).
   - Shared components (such as `prometheus.exporter.unix "host"`, `prometheus.exporter.cadvisor "containers"`, and `discovery.docker "containers"`) declared in one shared file (`00-server.alloy`) can be referenced by components in any other `*.alloy` file in the same directory.
   - Multiple `prometheus.remote_write` and `loki.write` components coexist cleanly, each with its own WAL/queue and independent destination backoff.
2. **Pre-apply validation (`alloy validate <dir>`):**
   - Source: https://grafana.com/docs/alloy/latest/reference/cli/validate/
   - `alloy validate <dir>` checks an entire directory of `*.alloy` files for syntax errors, missing component references, duplicate component labels, required arguments, and unknown attributes without starting the service or connecting to destinations.
   - Exits `0` when valid and non-zero with diagnostics on `stderr` when invalid.
   - Running `alloy validate /etc/alloy/conf.d` in an ephemeral container (`--network none --read-only --cap-drop ALL --security-opt no-new-privileges:true`) against a staged copy of `conf.d/` before touching the live folder guarantees a malformed app config never breaks other apps' monitoring on the same server.
3. **Secrets via `local.file`:**
   - Each app stores its own credentials in `/etc/alloy/apps/<app>/grafana_cloud_credential` and `/etc/alloy/apps/<app>/postgres_monitor_credential` (`0600`, deploy user) and references them through its own prefixed `local.file "<key>_token"` / `local.file "<key>_postgres"` (`is_secret = true`).
   - Because each app's files live under `apps/<app>/`, one repository never reads, writes, or touches another app's secrets or plan.

## 2. Existing OpsCrew Architecture & Touchpoints

1. **`packages/iac-templates/src/addons/alloy.ts`:**
   - Currently renders a single-app `config.alloy` (`renderAlloyConfig`) and single-app `compose.yaml` (`renderAlloyCompose`).
   - Single-app cloud servers (`runAs: "login"`) continue using `renderAlloyConfig` / `renderAlloyCompose` unchanged for zero regressions.
   - For shared own servers (`runAs: "root"`), we add:
     - `ALLOY_SHARED_VERSION = 1` (version stamp so an older OpsCrew never downgrades shared files).
     - `renderSharedAlloyServerConfig()` -> `conf.d/00-server.alloy` (shared `prometheus.exporter.unix "host"`, `prometheus.exporter.cadvisor "containers"`, `discovery.docker "containers"` using `/rootfs` and `/sys` so both Grafana Cloud-only and self-hosted monitoring apps share identical host paths).
     - `renderAppAlloyConfig(plan, server, destinations)` -> `conf.d/app-<app>.alloy` reusing `renderAlloyPipeline` from `alloy.ts` with every per-app component label named `app_<key>__<suffix>` (`alloyAppKey(plan.app.name)`, hyphens -> underscores, prefixed with `app_` so digit-leading names like `1shop` remain valid Alloy identifiers and names like `a-b` never collide with host labels like `a-b-host`). On shared own servers, `postgresHost` defaults to `${plan.app.name}-${service.name}-1` (Compose's unique container name on `<app>_internal`) so two apps that both name their database `db` never collide on Docker's DNS inside Alloy's shared container.
     - `renderSharedAlloyComposeTemplate()` -> `compose.yaml.tmpl` built with `composeFile`, `proxyService`, `memoryLimit`, and `hardened({ noCapabilities: true })`, with `@@...@@` placeholders filled on the server from `apps/*/needs.env`. This keeps shared Alloy's container hardening in lockstep with single-app `renderAlloyCompose`.
2. **`packages/connectors/ssh-host`:**
   - `HostRecordSchema.addons.alloy`: currently `z.string().optional()`. Extending to `z.union([z.string(), z.array(z.string())]).optional()` with `alloyOwners(addons)` preserves 100% backward compatibility with existing `host.json` files (1 owner stored as string, 2+ owners as sorted string array, 0 owners omitted).
   - `facts.alloy`: extended with `shared?: boolean`, `sharedVersion?: number`, and `apps?: Record<string, { destinations, files, postgresHost? }>` so `inspectHost` reads both legacy single-file and new multi-app `conf.d/` layouts cleanly.
   - `planAddon("alloy", ...)`:
     - On `runAs: "root"`, allows multiple apps to share `alloy` once in shared folder layout (`facts.alloy.shared === true`, or no Alloy installed yet, or same single owner migrating).
     - If a legacy single-file Alloy is owned by another active app (`!facts.alloy?.shared && owner !== app`), refuses cleanly with an actionable hint to run `opscrew provision` or `opscrew addon enable grafana-cloud` in the first app once to migrate it to the shared folder layout.
     - On `disable` / `teardown`, removes only `conf.d/app-<app>.alloy` and `apps/<app>/` while other apps remain, re-assembles `compose.yaml` + re-validates `conf.d/` + recreates Alloy; removes the entire `opscrew-alloy` project and folder only when the last app leaves, also when a partial removal finds no other app left.
   - `Beszel` and `opscrew-monitoring` stay single-owner per server (R4.3 #6).
3. **`packages/agents`:**
   - `monitoring/enable.ts` (`inspectOwnServers`): stops refusing a second app because of `addons.alloy` (only still refuses if `stack` is placed on a server that already hosts another app's `addons.monitoring`, or if `alloy` is still in legacy single-file layout owned by another app).
   - `provision/monitoring.ts` (`monitoringAlloy`) & `addons/run.ts` (`addonPlan`, `requireMonitoringAlloy`): pass shared multi-app Alloy settings (`shared: true`) when targeting an own server (`runAs === "root"`).
   - `drift/monitoring.ts` (`alloyDifferences`): compares this app's own `conf.d/app-<app>.alloy` hash, destinations, and shared Alloy running state when `facts.alloy.shared === true`.

## 3. Decisions

- **D1 — Shared folder layout on own servers (`runAs: "root"`):** Use `/srv/opscrew/addons/alloy/` for all own-server (`root`) Alloy installs, holding `conf.d/00-server.alloy`, one `conf.d/app-<app>.alloy` per app (labels `app_<key>__<suffix>`), the shared `Caddyfile`, `compose.yaml.tmpl`, `.opscrew-shared-version`, `.opscrew-alloy.lock` and the assembled `compose.yaml`, and per app `apps/<app>/{needs.env,.opscrew-destinations,.opscrew-files}` with the optional `.opscrew-postgres-host`, `grafana_cloud_credential` and `postgres_monitor_credential` (`0600`). Single-app cloud servers (`login`) keep the existing single-file layout untouched.
- **D2 — Backward-compatible `host.json` `addons.alloy`:** Store 1 owner as a string, 2+ owners as a sorted array, 0 owners omitted. Helper `alloyOwners(record?.addons)` normalizes both forms everywhere.
- **D3 — Deterministic server-side `compose.yaml` assembly:** Each app writes its own plain `apps/<app>/needs.env` (image, version, alloy memory MB, proxy memory MB, required external networks) and ships `compose.yaml.tmpl` (rendered by `@opscrew/iac-templates` with the same `hardened({ noCapabilities: true })`, `memoryLimit`, and `proxyService` helpers as single-app Alloy). Under a `flock -w 300` lock on `/srv/opscrew/addons/alloy/.opscrew-alloy.lock`, the `alloy` step script reads all `apps/*/needs.env` in one pass, picks the newest Alloy version/image, **sums** `ALLOY_MB` across active apps (so each app's scrape/WAL budget adds up instead of starving on a fixed cap), takes the max `PROXY_MB`, forms the sorted union of external networks, and substitutes placeholders into `compose.yaml.tmpl` with fixed hostname `opscrew-alloy`. No app ever reads another app's plan or secrets.
- **D4 — Fail-closed validation via `alloy validate`:** Stage `00-server.alloy` + all `app-*.alloy` into a temp directory and run `docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true -v "$STAGE:/etc/alloy/conf.d:ro" "$IMAGE" validate /etc/alloy/conf.d` before writing to `conf.d/` or recreating Alloy. Stderr is captured so a missing-image `docker pull` failure is reported separately from an `alloy validate` rejection; if either fails, the running Alloy is left untouched and the step exits non-zero.
- **D5 — Safe legacy migration & version/ownership guards:** When the existing owner re-provisions or re-enables Alloy on an own server, OpsCrew migrates it in place to `conf.d/` and cleans up legacy root `config.alloy` / root credential files. If a *second* app arrives before migration, OpsCrew refuses with a clear one-command migration hint instead of touching the first app's config. Both apply and remove scripts refuse to downgrade when the server's `.opscrew-shared-version` exceeds the current `ALLOY_SHARED_VERSION`, and final removal (`KEEP_SHARED=false`) refuses both in `applyHostPlan` (when `host.json` lists another active owner) and in the shell script (when `$DIR/apps/` still holds another app folder).
- **D6 — Live verification (R4.3 #7, founder):** Real Docker container execution of `alloy validate` and multi-app `alloy run /etc/alloy/conf.d` on Alloy v1.21.3 (including checking whether `alloy validate` reads `local.file` paths when credential files are absent during staged validation, two app files with separate destinations, recreating one app while the other runs, rejecting a broken file, and one destination down) requires Docker + network and stays an explicit unticked founder/live task in `tasks.md`. Offline unit + POSIX `sh -eu` tests verify generated HCL syntax, label uniqueness, staging/validation rollback, compose template assembly, lock/guard paths, and multi-app lifecycle.
