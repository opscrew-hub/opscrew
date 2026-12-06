# Tasks: Multi-App Grafana Alloy Monitoring on a Shared Own Server (Feature 072)

- [x] **T7201** Write research, spec, plan, and tasks under `specs/072-multi-app-alloy/` and promote item `072` in `specs/roadmap.md`.
- [x] **T7202** Implement shared-folder Alloy template renderers (`ALLOY_SHARED_VERSION`, `alloyAppKey`, `renderSharedAlloyServerConfig`, `renderAppAlloyConfig`, `alloyAppNeeds`, `renderSharedAlloyCompose`) in `@opscrew/iac-templates` with unit tests.
- [x] **T7203** Implement multi-app Alloy ownership, inspection, planning, `alloy validate` pre-reload staging, server-side `compose.yaml` assembly, and partial/final removal in `@opscrew/connector-ssh-host` with unit and POSIX `sh -eu` tests.
- [x] **T7204** Wire shared own-server Alloy into `@opscrew/agents` (`provision/monitoring.ts`, `addons/run.ts`, `monitoring/enable.ts`, `drift/monitoring.ts`) with unit tests covering two apps on one own server (Grafana Cloud + self-hosted monitoring), legacy migration refusal, drift, and partial removal.
- [x] **T7205** Update `docs/guide/monitoring.md` and `docs/guide/own-server.md`, run full format/lint/typecheck/Vitest/CLI build verification, and open PR closing `#239`.
