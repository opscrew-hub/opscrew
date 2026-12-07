# Tasks: Database and Service Settings Under App-Specific Variable Names (Feature 071)

- [x] **T7101** Write research, spec, plan, and tasks under `specs/071-service-variable-names/` and promote item `071` in `specs/roadmap.md`.
- [x] **T7102** Add `ServiceVariablesSchema`, kind-aware validation, collision/client-prefix/reserved-prefix guards, `serviceVariableNames`, and `publicServiceVariableNames` to `@opscrew/plan-schema` (both `PlanServiceSchema` and `DeclaredAppSchema`), regenerate JSON schemas, and add unit tests.
- [x] **T7103** Wire `services[].variables` into `@opscrew/iac-templates` (`appVariables`, `releaseVariables`, `workerVariables`, and Portainer `appEnvKeys`) with unit tests covering PostgreSQL (`logins: separate`, `pooler: pgbouncer`, standby replicas, and omitted replica fields without standby), MySQL/MariaDB, and Redis/Valkey/Dragonfly.
- [x] **T7104** Wire `services[].variables` into `@opscrew/agents` (`declared/apply.ts`, `shared/app-env.ts`, `shared/app-secrets.ts`, `values/index.ts`) and add unit tests covering declared apps, design, `assembleAppEnv`, `copyServerAppEnv`, password rotation, and `opscrew values list`.
- [x] **T7105** Document `services[].variables` in `docs/guide/declared-app.md` and `docs/guide/databases.md`, verify `shared-prose.test.ts`, format/lint, typecheck, and affected Vitest suites, then open PR.
