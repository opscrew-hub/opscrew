# Specification: Database and Service Settings Under App-Specific Variable Names (Feature 071)

**Status:** In Progress (tracked by issue `#238`; roadmap item `specs/roadmap.md`)

## Goal

Allow OpsCrew-managed SQL databases and Redis-protocol services (`services[]` in `opscrew/plan.yaml` or `opscrew/declared.yaml` / `DeclaredApp`) to export their connection settings (`url`, `host`, `port`, `database`, `user`, `password`, and PostgreSQL `replicaUrl`/`replicaHost`/`replicaPort`) under app-specific environment variable names so off-the-shelf apps and custom frameworks consume managed databases and caches directly without hand-written wrappers or duplicated secrets.

## Requirements

- **FR-7101 (Plan & Declared Schema):** Add optional `services[].variables` (`ServiceVariablesSchema`) to `PlanServiceSchema` and `DeclaredAppSchema` with optional keys `url`, `host`, `port`, `database`, `user`, `password`, `replicaUrl`, `replicaHost`, `replicaPort` (requiring at least one key when present).
- **FR-7102 (Kind-Aware Field Validation):**
  - SQL databases (`postgres`, `mysql`, `mariadb`) accept `url`, `host`, `port`, `database`, `user`, `password`; `postgres` also accepts `replicaUrl`, `replicaHost`, `replicaPort`.
  - Redis-protocol services (`valkey`, `redis`, `dragonfly`) accept `url`, `host`, `port`, `password`.
  - Non-SQL, non-Redis catalog services are refused with a plain-English error (`services[].variable` covers custom URL names for those kinds).
  - Unsupported keys for a service's kind are refused with a plain-English error naming the supported fields.
- **FR-7103 (Safety & Collision Guards):**
  - Refuse client-exposed bundler prefixes via the shared `CLIENT_ENV_PREFIXES` / `isClientExposedEnvName` list (`VITE_`, `NEXT_PUBLIC_`, `REACT_APP_`, `PUBLIC_`, `NUXT_PUBLIC_`, `EXPO_PUBLIC_`, `GATSBY_`).
  - Refuse reserved variable names via the shared `RESERVED_PREFIXES` list (`OPSCREW_*`, `COMPOSE_*`) plus `PORT`.
  - Refuse duplicate target variable names within the same service, collisions with `service.variable` on the same service, duplicate names across enabled services, and collisions with non-`derived` (`user` or `generated`) `app.env` entries.
- **FR-7104 (Runtime & Catalog Rendering):**
  - `appVariables(ctx)` emits every mapped variable in `service.variables` alongside conventional names (with `service.variables` owning its declared names so earlier services never shadow them).
  - `releaseVariables` (047 owner login) and `workerVariables` (050 direct bypassing PgBouncer) accurately override mapped `url`, `user`, `password`, `host`, and `port` without overwriting split fields with a URL and while keeping `replica*` out of `release.db.env` / `worker.db.env`.
  - Portainer stacks automatically interpolate all mapped variable names via `appEnvKeys`.
- **FR-7105 (Design, Declared App, Secrets, Rotation, Values, Multi-Server):**
  - `declared/apply.ts` preserves `services[].variables` into `PlanService`.
  - `design/plan.ts` records mapped variables as `source: "derived"` (`secret: true` for `url`/`password`/`replicaUrl`; `secret: false` for `host`/`port`/`database`/`user`/`replicaHost`/`replicaPort`).
  - `shared/app-secrets.ts` and `values/index.ts` recognize non-secret mapped fields while keeping `url`/`password`/`replicaUrl` redacted and secret.
  - `rotate` and `copyServerAppEnv` automatically pick up mapped variables through `serviceAppVariables`.
- **FR-7106 (Documentation):** Document `services[].variables` with verified real-world examples (WordPress, n8n, Keycloak) in `docs/guide/declared-app.md` and link from `docs/guide/databases.md`.
