# Implementation Plan: Database and Service Settings Under App-Specific Variable Names (Feature 071)

## Architecture

1. **`@opscrew/plan-schema`:**
   - Define `ServiceVariablesSchema`, `SERVICE_VARIABLE_FIELDS`, `ServiceVariables`, `serviceVariableNames(service)`, `publicServiceVariableNames(plan)`, and `checkServiceVariables(services, ctx)` in `packages/plan-schema/src/components.ts` (exported from `src/index.ts`).
   - Add `variables: ServiceVariablesSchema.optional()` to `serviceEntry` in `components.ts` and to `declaredService` in `declared.ts`.
   - Call `checkServiceVariables(plan.services, ctx)` inside `checkComponents` in `plan.ts` and inside `DeclaredAppSchema` superRefine in `declared.ts`.
   - Regenerate `schemas/plan.schema.json` and `schemas/declared.schema.json`.
2. **`@opscrew/iac-templates`:**
   - Update `appVariables(ctx)` in `packages/iac-templates/src/catalog/index.ts` to emit all mapped variables from `ctx.service.variables` (SQL split settings, Redis-protocol host/port/password, URL, and Postgres replica URL/host/port when placed).
   - Update `directVariables(...)` so `releaseVariables` and `workerVariables` override mapped URL and split SQL settings accurately without putting a URL into a split field, and excluding `replica*` variables.
3. **`@opscrew/agents`:**
   - Update `packages/agents/src/declared/apply.ts` (`serviceWith`) to carry `variables: own.variables` from `DeclaredService` into `PlanService`.
   - Update `packages/agents/src/shared/app-env.ts` (`serviceAppVariables`, `publicSplitSetting`) so `own` includes every mapped variable name from `serviceVariableNames(service)` and `publicSplitSetting` (or `publicServiceVariable`) recognizes non-secret mapped fields (`host`, `port`, `database`, `user`, `replicaHost`, `replicaPort`).
   - Update `packages/agents/src/shared/app-secrets.ts` (`registerNamedValues` / `appSecrets`) and `packages/agents/src/values/index.ts` (`appValueRows`) to pass `plan` when checking whether a derived service variable is public (non-secret) vs secret.
4. **Docs & Tests:**
   - Add unit tests in `@opscrew/plan-schema`, `@opscrew/iac-templates`, and `@opscrew/agents` covering schema validation, `appVariables`, `releaseVariables`, `workerVariables`, Portainer `appEnvKeys`, `declared` merge, `design`, `assembleAppEnv`, `copyServerAppEnv`, `rotate`, and `values`.
   - Document `services[].variables` in `docs/guide/declared-app.md` and `docs/guide/databases.md`.
