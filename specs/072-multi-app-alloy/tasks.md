# Tasks: Multi-App Grafana Alloy Monitoring on a Shared Own Server (Feature 072)

## Wave 1: Spec & Templates

- [x] **T7201** Write research, spec, plan, and tasks under `specs/072-multi-app-alloy/` and promote item `072` in `specs/roadmap.md`.
  - **Owns:** `specs/072-multi-app-alloy/{research.md,spec.md,plan.md,tasks.md}`, `specs/roadmap.md`.
  - **Verify:** Spec documents match the implemented shared-folder layout, version stamp, lock, template assembly, and R4.3 #7 live spike scope.
  - **Accept:** Research records official Grafana Alloy `run <dir>` / `validate <dir>` docs and design choices; open live checks stay unticked.

- [x] **T7202** Implement shared-folder Alloy template renderers in `@opscrew/iac-templates` by parameterizing `alloy.ts` (zero single-app diff) and adding `alloy-shared.ts` (`ALLOY_SHARED_VERSION`, `ALLOY_COMPOSE_TEMPLATE_FILE`, `alloyAppKey`, `renderSharedAlloyServerConfig`, `renderAppAlloyConfig`, `alloyAppNeeds`, `renderSharedAlloyComposeTemplate`) with unit tests.
  - **Owns:** `packages/iac-templates/src/addons/{alloy.ts,alloy-shared.ts,alloy-shared.test.ts,index.ts}`.
  - **Verify:** `pnpm --filter @opscrew/iac-templates exec vitest run src/addons/`.
  - **Accept:** Existing single-app Alloy snapshots pass unchanged; `alloyAppKey` prefixes with `app_` (handling digit-leading names like `1shop` and avoiding collisions like `a-b` vs `a-b-host`); two apps both having a `db` service keep `service = "db"` labels while targeting distinct container hosts (`<app>-db-1`); `renderSharedAlloyComposeTemplate()` uses `composeFile`, `proxyService`, `memoryLimit`, and `hardened({ noCapabilities: true })`.

## Wave 2: Host Connector & Agent Wiring

- [x] **T7203** Implement multi-app Alloy ownership, inspection, planning, `flock` locking, `alloy validate` staging before the restart, `compose.yaml.tmpl` assembly with summed `ALLOY_MB`, version-downgrade refusal, and partial/final removal guards in `@opscrew/connector-ssh-host` with unit and POSIX `sh -eu` tests.
  - **Owns:** `packages/connectors/ssh-host/src/{ip-parse.ts,addon-helpers.ts,alloy-shared.ts,alloy-shared.test.ts,apply.ts,constants.ts,facts.ts,grant.ts,index.ts,inspect.ts,parse.ts,plan.ts,steps.ts,types.ts,__fixtures__/alloy-compose.yaml.tmpl}`.
  - **Verify:** `pnpm --filter @opscrew/connector-ssh-host exec vitest run src/alloy-shared.test.ts src/parse.test.ts src/plan.test.ts src/apply.test.ts`.
  - **Accept:** No circular imports; `inspect`/`parse` handle missing or unreadable `.opscrew-shared-version` (`alloyshared 0`); apply & remove acquire `flock -w 300`, refuse `cur_sv > SHARED_VERSION` without mutating `compose.yaml`, distinguish `docker pull` failure from `alloy validate` rejection, sum `ALLOY_MB` across apps, and refuse final removal (`KEEP_SHARED=false`) in both `applyHostPlan` and the shell script if another app remains; an apply whose lock file vanished while it waited changes nothing; a partial removal validates the remaining apps without the departing app's `needs.env`, and when no other app's `needs.env` remains it removes the Compose project and `$DIR` as the final removal does (its check and verify accept either Alloy running or both gone); the POSIX `sh -eu` test assembles `compose.yaml` from the real template (`src/__fixtures__/alloy-compose.yaml.tmpl`, which the agents' test keeps equal to `renderSharedAlloyComposeTemplate()`), and the agents' test parses that template, assembled as the server does (placeholders filled, networks expanded), as YAML whose `cap_drop`, `security_opt`, `logging`, `read_only`, `tmpfs` and memory limits (`memswap_limit` equal to `mem_limit`) match single-app `renderAlloyCompose`.

- [x] **T7204** Wire shared own-server Alloy into `@opscrew/agents` (`provision/monitoring.ts`, `addons/run.ts`, `monitoring/enable.ts`, `drift/monitoring.ts`) with unit tests.
  - **Owns:** `packages/agents/src/{provision/monitoring.ts,addons/run.ts,addons/addons.test.ts,monitoring/enable.ts,monitoring/alloy-shared.test.ts,drift/monitoring.ts}`.
  - **Verify:** `pnpm --filter @opscrew/agents exec vitest run src/monitoring/ src/addons/addons.test.ts src/drift/`.
  - **Accept:** Two apps on one own server (Grafana Cloud + self-hosted monitoring, including both having a `db` service) plan cleanly with `compose.yaml.tmpl` and container-name `postgresHost`; legacy single-file Alloy owned by another app refuses with migration hint; turning monitoring off for one of two owners removes only that app's Alloy files (`keepShared: true`), reading that owner's own destinations rather than the union.

## Wave 3: Docs, Verification, Live Spike & Lead Review

- [x] **T7205** Update `docs/guide/monitoring.md`, `docs/guide/grafana-cloud.md`, and `docs/guide/own-server.md`, and verify format, lint, typecheck, unit tests, and CLI bundle.
  - **Owns:** `docs/guide/{monitoring.md,grafana-cloud.md,own-server.md}`.
  - **Verify:** `pnpm format && pnpm lint && pnpm turbo run typecheck && pnpm --filter opscrew exec vitest run src/shared-prose.test.ts src/manifests.test.ts && pnpm --filter opscrew run build`.
  - **Accept:** Docs explain shared own-server Alloy accurately (no stale single-app-only warning in `grafana-cloud.md` or `monitoring.md`); all offline checks exit 0.

- [ ] **T7206 (Live, founder)** Run the R4.3 #7 live Docker verification on Grafana Alloy v1.21.3:
  1. Confirm `alloy run /etc/alloy/conf.d` loads `00-server.alloy` + two `app-*.alloy` files simultaneously, sending to two independent destinations without label collisions.
  2. Confirm `alloy validate /etc/alloy/conf.d` in the staged `--network none` container succeeds when `local.file` credential paths are not yet mounted (or note if mounting `/etc/alloy/apps:ro` is required so `alloy validate` passes).
  3. Recreate Alloy after updating one app's file while the other app stays monitored, verify a broken second app file is rejected before reload leaving the first app untouched, and verify one unreachable destination does not stall the other app's delivery.
  - **Owns:** Founder live Docker check recorded on PR `#242`.
  - **Verify:** Manual Docker / own-server run with `grafana/alloy:v1.21.3`.
  - **Accept:** All three checks pass (or a follow-up fix lands if `alloy validate` requires `apps/` mounted read-only).

- [ ] **T7207 (lead)** Core lead final review and merge of PR `#242` closing `#239`.
  - **Owns:** Core lead review gate on PR `#242`.
  - **Verify:** Core lead approves and merges into `main`.
  - **Accept:** All review comments resolved and CI green on `main`.
