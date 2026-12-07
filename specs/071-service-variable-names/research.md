# Research: Database and Service Settings Under App-Specific Variable Names (Feature 071)

**Date:** 2026-12-06 | **Issue:** `#238` | **Scope:** Codebase and real-world app convention research for mapping OpsCrew-managed SQL database and Redis-protocol connection fields (`url`, `host`, `port`, `database`, `user`, `password`, and PostgreSQL `replicaUrl`/`replicaHost`/`replicaPort`) to app-specific environment variable names in `opscrew/plan.yaml` and `opscrew/declared.yaml` (`DeclaredApp`).

---

## R1. Real-World App-Specific Database & Cache Variable Conventions

Off-the-shelf self-hosted applications and frameworks commonly read database and cache connection parameters under app-specific variable names rather than `DATABASE_URL` or `DB_HOST`:

| Application | Service Kind | App-Specific Variables | Official Documentation |
|---|---|---|---|
| **WordPress** (official Docker image) | MySQL / MariaDB | `WORDPRESS_DB_HOST`, `WORDPRESS_DB_USER`, `WORDPRESS_DB_PASSWORD`, `WORDPRESS_DB_NAME` (note: port goes inside `WORDPRESS_DB_HOST`, no `WORDPRESS_DB_PORT`) | https://hub.docker.com/_/wordpress |
| **n8n** | PostgreSQL | `DB_POSTGRESDB_HOST`, `DB_POSTGRESDB_PORT`, `DB_POSTGRESDB_DATABASE`, `DB_POSTGRESDB_USER`, `DB_POSTGRESDB_PASSWORD` | https://docs.n8n.io/hosting/configuration/environment-variables/database/ |
| **n8n** (queue mode) | Valkey / Redis | `QUEUE_BULL_REDIS_HOST`, `QUEUE_BULL_REDIS_PORT`, `QUEUE_BULL_REDIS_PASSWORD` | https://docs.n8n.io/hosting/configuration/environment-variables/queue-mode/ |
| **Keycloak** | PostgreSQL / MySQL | `KC_DB_URL_HOST`, `KC_DB_URL_PORT`, `KC_DB_URL_DATABASE`, `KC_DB_USERNAME`, `KC_DB_PASSWORD` (note: `KC_DB_URL` expects a JDBC URL `jdbc:postgresql://…`, not a `postgresql://` URI) | https://www.keycloak.org/server/db |
| **Metabase** | PostgreSQL / MySQL | `MB_DB_HOST`, `MB_DB_PORT`, `MB_DB_DBNAME`, `MB_DB_USER`, `MB_DB_PASS` | https://www.metabase.com/docs/latest/configuring-metabase/environment-variables |
| **Nextcloud** (official Docker image) | PostgreSQL / MariaDB | `POSTGRES_HOST`, `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` (or `MYSQL_*`) | https://hub.docker.com/_/nextcloud |
| **Directus** | PostgreSQL / MySQL / Redis | `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USER`, `DB_PASSWORD`, `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | https://docs.directus.io/self-hosted/config-options.html |

---

## R2. Existing OpsCrew Wiring (Codebase Map)

1. **`@opscrew/plan-schema` (`enums.ts`, `components.ts`, `declared.ts`, `plan.ts`):**
   - `ServiceEntrySchema` has `variable?: string` — a single URL-only variable name populated by detection, forbidden in `DeclaredAppSchema`.
   - `PlanServiceSchema` and `DeclaredAppSchema` need a way to declare custom split field names (`host`, `port`, `database`, `user`, `password`) and custom URL names on SQL databases and Redis-protocol services.
   - `CLIENT_ENV_PREFIXES`, `isClientExposedEnvName`, and `RESERVED_PREFIXES` belong in `@opscrew/plan-schema` (`enums.ts`) as the single source of truth shared with `@opscrew/iac-templates`.
2. **`@opscrew/iac-templates` (`catalog/index.ts`, `portainer-target/stack.ts`):**
   - `appVariables(ctx)` emits each service's conventional catalog names (`DATABASE_URL`, `REDIS_URL`, etc.), replica variables (`DATABASE_REPLICA_URL`, `DB_READ_HOST`, `DB_READ_PORT`), and `ctx.variable`.
   - `directVariables(...)` drives both `releaseVariables` (047 owner login, direct to Postgres) and `workerVariables` (050 runtime login, direct to Postgres bypassing PgBouncer).
   - `portainer-target/stack.ts` builds `appEnvKeys(plan)` directly from `appVariables(...)`, `plan.app.env`, and `companions[].envFrom`, and injects `releaseVariables`/`workerVariables` overrides in the release and worker containers.
3. **`@opscrew/agents` (`shared/app-env.ts`, `shared/app-secrets.ts`, `design/plan.ts`, `declared/apply.ts`, `values/index.ts`, `rotate/`, `move/`):**
   - `serviceAppVariables(plan, secret, consumerServer)` is the single source of truth used by `design/plan.ts`, `assembleAppEnv`, `copyServerAppEnv` (multi-server / scaling), `rotate`, and `move`.
   - `design/plan.ts` marks every variable emitted by `serviceAppVariables` as `source: "derived"` with `secret: value.includes(SECRET)` — so `host`/`port`/`database`/`user`/`replicaHost`/`replicaPort` are automatically `secret: false`, while `url`/`password`/`replicaUrl` are `secret: true`.
   - `shared/app-secrets.ts` (`registerNamedValues`) and `values/index.ts` (`appValueRows`) consult `publicSplitSetting(name)` and `publicServiceVariableNames(plan)` to avoid masking non-secret host/port/db/user values in logs or misclassifying them as secret.

---

## R3. Security & Correctness Decisions

1. **Additive, backwards-compatible:** Keep `services[].variable`, conventional catalog names (`DATABASE_URL`, `REDIS_URL`), and automatic `DB_HOST`/`REDIS_HOST` detection completely intact. Add optional `services[].variables` beside them.
2. **Defense-in-depth on target variable names (Constitution IV):**
   - Reuse the single `CLIENT_ENV_PREFIXES` / `isClientExposedEnvName` list (`VITE_`, `NEXT_PUBLIC_`, `REACT_APP_`, `PUBLIC_`, `NUXT_PUBLIC_`, `EXPO_PUBLIC_`, `GATSBY_`) at schema validation time so database credentials can never be exposed to browser bundles.
   - Reuse `RESERVED_PREFIXES` (`OPSCREW_`, `COMPOSE_`) plus `PORT` so mapped variables never collide with OpsCrew or Compose internals.
   - Refuse duplicate target variable names within one service's `variables` map, collisions with `service.variable` on the same service, duplicate names across enabled services, and collisions with non-`derived` (`user` or `generated`) `app.env` entries.
3. **Kind-aware field enforcement (SQL and Redis-protocol only):**
   - SQL databases (`postgres`, `mysql`, `mariadb`): `url`, `host`, `port`, `database`, `user`, `password` (plus `replicaUrl`, `replicaHost`, `replicaPort` on `postgres` only).
   - Redis-protocol (`valkey`, `redis`, `dragonfly`): `url`, `host`, `port`, `password`.
   - Other catalog services are refused (`services[].variable` already handles a custom URL variable for single-URL services).
4. **PostgreSQL separate logins (`047`) & PgBouncer (`050`) parity:**
   - `releaseVariables` overrides mapped `url`, `user`, `password` (and `host`/`port` when pooled) with the `app_owner` direct connection in `release.db.env`.
   - `workerVariables` overrides mapped `url`, `host`, `port` with the direct Postgres connection (bypassing PgBouncer) in `worker.db.env`.
   - `replicaUrl`, `replicaHost`, `replicaPort` are emitted in `app.env` only when a standby replica is placed, and excluded from `release.db.env` / `worker.db.env`.
