# Research: Database and Service Settings Under App-Specific Variable Names (Feature 071)

**Date:** 2026-12-06 | **Issue:** `#238` | **Scope:** Codebase and real-world app convention research for mapping OpsCrew-managed service connection fields (`url`, `host`, `port`, `database`, `user`, `password`, and PostgreSQL `replicaUrl`/`replicaHost`/`replicaPort`) to app-specific environment variable names in `plan.yaml` and `opscrew.yaml` (`DeclaredApp`).

---

## R1. Real-World App-Specific Database Variable Conventions

Off-the-shelf self-hosted applications and frameworks commonly read database and cache connection parameters under app-specific variable names rather than `DATABASE_URL` or `DB_HOST`:

| Application | Service Kind | App-Specific Variables |
|---|---|---|
| **WordPress** (official Docker image) | MySQL / MariaDB | `WORDPRESS_DB_HOST`, `WORDPRESS_DB_USER`, `WORDPRESS_DB_PASSWORD`, `WORDPRESS_DB_NAME` |
| **n8n** | PostgreSQL | `DB_POSTGRESDB_HOST`, `DB_POSTGRESDB_PORT`, `DB_POSTGRESDB_DATABASE`, `DB_POSTGRESDB_USER`, `DB_POSTGRESDB_PASSWORD` |
| **Keycloak** | PostgreSQL / MySQL | `KC_DB_URL`, `KC_DB_USERNAME`, `KC_DB_PASSWORD` |
| **Metabase** | PostgreSQL / MySQL | `MB_DB_HOST`, `MB_DB_PORT`, `MB_DB_DBNAME`, `MB_DB_USER`, `MB_DB_PASS` |
| **Nextcloud** | PostgreSQL / MariaDB | `POSTGRES_HOST`, `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` (or `MYSQL_*`) |
| **Directus** | PostgreSQL / MySQL / Redis | `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USER`, `DB_PASSWORD`, `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` |
| **Custom multi-DB / BullMQ apps** | PostgreSQL + Redis/Valkey | `ANALYTICS_DB_URL`, `BULL_REDIS_HOST`, `BULL_REDIS_PORT`, `BULL_REDIS_PASSWORD` |

---

## R2. Existing OpsCrew Wiring (Codebase Map)

1. **`@opscrew/plan-schema` (`components.ts`, `declared.ts`, `plan.ts`):**
   - `ServiceEntrySchema` currently has `variable?: string` — a single URL-only variable name populated by detection, forbidden in `DeclaredAppSchema`.
   - `PlanServiceSchema` and `DeclaredAppSchema` have no way to declare custom split field names (`host`, `port`, `database`, `user`, `password`) or custom URL names per service.
2. **`@opscrew/iac-templates` (`catalog/index.ts`, `portainer-target/stack.ts`):**
   - `appVariables(ctx)` emits each service's conventional catalog names (`DATABASE_URL`, `REDIS_URL`, etc.), replica variables (`DATABASE_REPLICA_URL`, `DB_READ_HOST`, `DB_READ_PORT`), and `ctx.variable`.
   - `directVariables(...)` drives both `releaseVariables` (047 owner login, direct to Postgres) and `workerVariables` (050 runtime login, direct to Postgres bypassing PgBouncer). Today it hardcodes `SPLIT_LOGIN` (`DB_USERNAME`, `DB_USER`, `DB_PASSWORD`, `DB_PASS`) and `SPLIT_ADDRESS` (`DB_HOST`, `DB_PORT`).
   - `portainer-target/stack.ts` builds `appEnvKeys(plan)` directly from `appVariables(...)`, `plan.app.env`, and `companions[].envFrom`, and injects `releaseVariables`/`workerVariables` overrides in the release and worker containers.
3. **`@opscrew/agents` (`shared/app-env.ts`, `shared/app-secrets.ts`, `design/plan.ts`, `declared/apply.ts`, `values/index.ts`, `rotate/`, `move/`):**
   - `serviceAppVariables(plan, secret, consumerServer)` is the single source of truth used by `design/plan.ts`, `assembleAppEnv`, `copyServerAppEnv` (multi-server / scaling), `rotate`, and `move`.
   - `design/plan.ts` marks every variable emitted by `serviceAppVariables` as `source: "derived"` with `secret: value.includes(SECRET)` — so `host`/`port`/`database`/`user`/`replicaHost`/`replicaPort` are automatically `secret: false`, while `url`/`password`/`replicaUrl` are `secret: true`.
   - `shared/app-secrets.ts` (`registerNamedValues`) and `values/index.ts` (`appValueRows`) consult `publicSplitSetting(name)` to avoid masking non-secret host/port/db/user values in logs or misclassifying them as secret.

---

## R3. Security & Correctness Decisions

1. **Additive, backwards-compatible:** Keep `services[].variable`, conventional catalog names (`DATABASE_URL`, `REDIS_URL`), and automatic `DB_HOST`/`REDIS_HOST` detection completely intact. Add optional `services[].variables` beside them.
2. **Defense-in-depth on target variable names (Constitution IV):**
   - Refuse client-exposed bundler prefixes (`NEXT_PUBLIC_`, `VITE_`, `REACT_APP_`, `NUXT_PUBLIC_`, `PUBLIC_`, `EXPO_PUBLIC_`, `GATSBY_`, `SVELTEKIT_PUBLIC_`, `ASTRO_PUBLIC_`) at schema validation time so database credentials can never be exposed to browser bundles.
   - Refuse reserved runtime names (`PORT`, `OPSCREW_*`, `COMPOSE_*`) so mapped variables never collide with OpsCrew or Compose internals.
   - Refuse duplicate target variable names within one service's `variables` map and across enabled services.
3. **Kind-aware field enforcement:**
   - SQL databases (`postgres`, `mysql`, `mariadb`): `url`, `host`, `port`, `database`, `user`, `password` (plus `replicaUrl`, `replicaHost`, `replicaPort` on `postgres` only).
   - Redis-protocol (`valkey`, `redis`, `dragonfly`): `url`, `host`, `port`, `password`.
   - All other catalog services (`mongodb`, `rabbitmq`, `nats`, `kafka`, `redpanda`, `opensearch`, `elasticsearch`, `meilisearch`, `typesense`, `clickhouse`, `neo4j`, `garage`): `url`.
4. **PostgreSQL separate logins (`047`) & PgBouncer (`050`) parity:**
   - `releaseVariables` overrides mapped `url`, `user`, `password` (and `host`/`port` when pooled) with the `app_owner` direct connection in `release.db.env`.
   - `workerVariables` overrides mapped `url`, `host`, `port` with the direct Postgres connection (bypassing PgBouncer) in `worker.db.env`.
   - `replicaUrl`, `replicaHost`, `replicaPort` are emitted in `app.env` only when a standby replica is placed, and excluded from `release.db.env` / `worker.db.env`.
