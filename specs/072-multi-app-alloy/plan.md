# Implementation Plan: Multi-App Grafana Alloy Monitoring (Feature 072)

## Package Breakdown

1. **`@opscrew/iac-templates` (`packages/iac-templates/src/addons/alloy.ts`, `index.ts`):**
   - Export `ALLOY_SHARED_VERSION = 1`.
   - Export `alloyAppKey(app: string): string` (sanitizes app name to valid Alloy identifier prefix).
   - Export `renderSharedAlloyServerConfig(): string` (`00-server.alloy`: `prometheus.exporter.unix "host"`, `prometheus.exporter.cadvisor "containers"`, `discovery.docker "containers"`).
   - Export `renderAppAlloyConfig(plan, server, destinations): string` (`app-<app>.alloy` with all component labels prefixed by `${key}_`, referencing shared exporters/discovery, and reading credentials from `/etc/alloy/apps/<app>/...`).
   - Export `alloyAppNeeds(plan, server, destinations)` returning `{ version, image, alloyMb, proxyMb, networks }` and `renderSharedAlloyCompose(needsList)` for deterministic shared Compose rendering/testing.
   - Add comprehensive unit tests in `packages/iac-templates/src/addons/alloy-shared.test.ts` verifying two apps' configs have zero colliding component labels, valid cross-references to `00-server.alloy`, isolated per-app masking/credentials/host filters, and network/memory/version union.

2. **`@opscrew/connector-ssh-host` (`packages/connectors/ssh-host/src/`):**
   - `facts.ts`:
     - Update `HostRecordSchema.shape.addons.alloy` to `z.union([z.string(), z.array(z.string())]).optional()`.
     - Add `alloyOwners(addons)` helper.
     - Extend `HostFactsSchema.shape.alloy` with optional `shared: z.boolean()`, `sharedVersion: z.number().int().positive()`, and `apps: z.record(AppNameSchema, z.object({ destinations, files, postgresHost? }))`.
   - `constants.ts` / `types.ts`:
     - Add `ALLOY_SHARED_VERSION_FILE`, `ALLOY_CONF_DIR`, `ALLOY_APPS_DIR`, and optional `shared?: { version: number; alloyVersion: string; image: string; alloyMb: number; proxyMb: number; networks: string[] }` on `AddonEnable<"alloy">` / `AddonParams`.
   - `inspect.ts` & `parse.ts`:
     - Inspect `/srv/opscrew/addons/alloy/conf.d/` and `apps/<app>/` when present, emitting `alloyshared <version>`, `alloyapp <app> <destinations...>`, `alloyappfile <app> <file> <sha256>`, `alloyapppg <app> <host>`, while remaining 100% compatible with legacy single-file Alloy.
   - `addons.ts`, `plan.ts`, `apply.ts`:
     - Allow multiple apps to own `alloy` when `shared` is active (refuse cleanly with migration hint if another active app owns legacy single-file Alloy).
     - `Recorder`: add `alloyOwners()`, `addAlloyOwner(app)`, `removeAlloyOwner(app)` storing single owner as string and 2+ owners as sorted array.
     - Teardown (`planHostTeardown`) and `planAddon("alloy", { disable })`: remove only this app's part when other apps remain (`keepShared: true`), or remove the whole `opscrew-alloy` project when this is the last app.
   - `steps.ts`:
     - Add `sharedAlloyScripts` and `sharedAlloyRemoveScripts` (invoked by `addonScripts` / `addonRemoveScripts` when `shared` is enabled):
       - Version-stamped writes for `conf.d/00-server.alloy` and `Caddyfile`.
       - Per-app credential writes in `apps/<app>/` (`0600`), `needs.env` / `destinations` / `postgres_host`, and `/srv/apps/<app>/mask.re`.
       - Stage combined `conf.d/` and run `docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true -v "$STAGE:/etc/alloy/conf.d:ro" "$IMAGE" validate /etc/alloy/conf.d` before writing live files.
       - Assemble `compose.yaml` deterministically from all `apps/*/needs.env`.
       - Clean up legacy root single-file artifacts (`config.alloy`, root credentials/destinations/postgres_host) on migration.
       - On partial remove (`other apps remain`): remove `conf.d/app-<app>.alloy`, `apps/<app>/`, and `/srv/apps/<app>/mask.re`, re-assemble `compose.yaml`, re-validate `conf.d/`, and update running Alloy without stopping other apps.
   - Add unit + real POSIX `sh -eu` tests in `packages/connectors/ssh-host/src/alloy-shared.test.ts`.

3. **`@opscrew/agents` (`packages/agents/src/`):**
   - `provision/monitoring.ts` (`monitoringAlloy`, `alloyStep`): emit shared Alloy enable payload (`shared` metadata + `00-server.alloy` + `app-<app>.alloy` + `Caddyfile`) when `runAs === "root"` (own server).
   - `addons/run.ts` (`addonFiles`, `addonPlan`, `requireMonitoringAlloy`): emit shared Alloy payload on own servers (`ownRun !== undefined`) and read per-app `facts.alloy.apps?.[app]?.destinations` when `facts.alloy.shared`.
   - `monitoring/enable.ts` (`inspectOwnServers`): allow a second app on a shared own server when `addons.alloy` is in shared mode (still refuse legacy single-file Alloy owned by another app with clear migration hint, and still refuse a second `addons.monitoring` stack on the same server).
   - `drift/monitoring.ts` (`alloyDifferences`): check `facts.alloy.apps?.[plan.app.name]` in shared mode.
   - Add unit tests in `packages/agents/src/monitoring/alloy-shared.test.ts`.

4. **Documentation:**
   - Update `docs/guide/monitoring.md` and `docs/guide/own-server.md` to explain shared multi-app Grafana Alloy on own servers and migrating a legacy single-app own server.
