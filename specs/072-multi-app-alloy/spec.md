# Specification: Multi-App Grafana Alloy Monitoring on a Shared Own Server (Feature 072)

## Overview

Allow multiple OpsCrew apps sharing the same user-owned server (`provider: "own"`, `runAs: "root"`) — whether in the same repository or across separate repositories — to each enable Grafana Cloud and/or self-hosted monitoring through one shared Grafana Alloy instance (`opscrew-alloy`).

## Functional Requirements

- **FR-7201 (Shared folder configuration):** On a user-owned server (`runAs: "root"`), Grafana Alloy runs with `/etc/alloy/conf.d` containing one shared `00-server.alloy` (host unix exporter, cAdvisor, Docker container discovery; no writers and no secrets) and one self-contained `app-<app>.alloy` per participating app.
- **FR-7202 (Collision-free prefixed labels):** Every component label in `app-<app>.alloy` is prefixed with the sanitized app key (`<key>_`), guaranteeing zero component label collisions across any number of apps in `conf.d/`.
- **FR-7203 (Self-contained per-app secrets and state):** Each app writes only its own `conf.d/app-<app>.alloy`, `apps/<app>/needs.env`, `apps/<app>/destinations`, optional `apps/<app>/postgres_host`, optional `apps/<app>/grafana_cloud_credential` (`0600`), optional `apps/<app>/postgres_monitor_credential` (`0600`), and `/srv/apps/<app>/mask.re`. One app never reads or modifies another app's plan, values, or secrets.
- **FR-7204 (Version-stamped shared files & assembled Compose):** Shared `00-server.alloy` and `Caddyfile` carry `ALLOY_SHARED_VERSION`; an older OpsCrew never overwrites a newer shared version. The server's `compose.yaml` is deterministically assembled from all installed `apps/*/needs.env` files (union of external networks, max Alloy/proxy memory limits, highest Alloy image version, fixed `opscrew-alloy` hostname).
- **FR-7205 (Fail-closed `alloy validate` before reload):** Before updating live `conf.d/` or recreating Alloy, the host step stages the combined `conf.d/` and validates it with `alloy validate /etc/alloy/conf.d` in an isolated read-only container (`--network none --cap-drop ALL --security-opt no-new-privileges:true`). A validation failure aborts without touching the running Alloy or other apps' configs.
- **FR-7206 (Multi-app ownership & safe removal):** `/etc/opscrew/host.json` tracks all apps participating in Alloy (backward-compatible with legacy single-string `addons.alloy`). Disabling or tearing down one app removes only its `conf.d/app-<app>.alloy`, `apps/<app>/`, and `/srv/apps/<app>/mask.re`, re-assembles `compose.yaml`, validates, and keeps Alloy running for remaining apps. The shared `opscrew-alloy` Compose project and `/srv/opscrew/addons/alloy` folder are removed only when the last app disables it.
- **FR-7207 (Safe migration from legacy single-app layout):** When a server already runs legacy single-file Alloy (`config.alloy`) for app A, app A's next provision/enable migrates it seamlessly to `conf.d/` and removes stale root files. If app B attempts to enable Alloy before app A has migrated, OpsCrew refuses cleanly with a plain-English hint to re-run app A's provision/enable first.
- **FR-7208 (Single-owner boundaries preserved):** Beszel and the self-hosted monitoring stack (`opscrew-monitoring`) remain single-owner per server. Cloud servers created by OpsCrew (`runAs: "login"`) continue using the existing single-file Alloy path unchanged.
- **FR-7209 (Inspection, drift, and docs):** `inspectHost` reads per-app hashes/destinations/postgresHost in shared mode, `alloyDifferences` checks only the current app's part in shared mode, `inspectOwnServers` allows a second app's Alloy on a shared own server, and `docs/guide/monitoring.md` + `docs/guide/own-server.md` document multi-app Alloy.

## Safety & Constitution Compliance

- **Principle I:** Every change to `/srv/opscrew/addons/alloy` and `/etc/opscrew/host.json` goes through a SHA-256 hash-approved `HostPlan` (`planAddon("alloy", ...)`).
- **Principle IV:** Per-app Grafana Cloud tokens and Postgres monitoring passwords arrive only over `stdin` during apply, are written `0600` under `apps/<app>/`, never appear in plans, logs, `needs.env`, or `host.json`, and are validated strictly before writing.
