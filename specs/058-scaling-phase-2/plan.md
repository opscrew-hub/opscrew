# Plan: Feature 058 — Canary and Percentage Rollouts (Wave A)

## Architecture

1. **Plan schema (`@opscrew/plan-schema`):** Add optional `canary: { enabled: boolean }` under `ScalingSchema`, export `canaryEnabled(plan)`, regenerate `plan.schema.json`.
2. **Edge & Compose rendering (`@opscrew/iac-templates`):**
   - Gate `rolloutCookie` in Caddy, nginx, and OpenLiteSpeed on `canaryEnabled(plan)` (and non-preview).
   - Use OpenLiteSpeed rewrite rule `CO=kamal-rollout:%{TIME}-%{REMOTE_PORT};HttpOnly;SameSite=Lax;Secure` (no `UNIQUE_ID`, no `Domain=`), validated via Docker test.
   - Gate Compose `canary` profile service on `canaryEnabled(plan)` on `app` and web copy servers.
3. **Deploy workflow (`@opscrew/iac-templates`):**
   - When `canaryEnabled(plan)`, add optional `mode` and `canary_percent` inputs to `workflow_dispatch`, support `MODE=canary` in `startStep`, `switchCommands`, `copySwitchSteps`, `copyServerSwitchCommands`, `snapshotStep`, and `extraServerSteps`.
   - Place `activeRolloutRefusal` after `approvalCheck` and gate it on `canaryEnabled(plan)`.
   - Skip `label`/`tag`/`prune` jobs when `inputs.mode == 'canary'`.
   - In `rollbackStep`, run `canaryRollbackCommands` across `app` and all web copy servers when `MODE == canary`.
4. **Host connector (`@opscrew/connector-ssh-host`):**
   - Keep `CANARY_ACTIONS = ["set", "promote", "abort"]` (no `start`, no `registryToken`).
   - Use `flock -w 60 7` in `abort.apply`.
   - Replace existing `purpose: "canary"` entry per app in `Recorder.before` (`apply.ts`).
5. **Agents & CLI (`@opscrew/agents`, `opscrew`):**
   - `runCanary` requires `canaryEnabled(plan)` on `start`, builds a SHA-256 `canaryStartHash`, requests `promote`-kind hash-bound approval, and dispatches the deploy workflow via `dispatchAndFollow`.
   - `abort` skips `checkNoRunningDeploy`.
   - `promote` runs the real `githubRepository` + `requireApplied` + `dispatchAndFollow` path (tested with `FakeGitHub`).
6. **Docs (`docs/guide/scaling.md`):** Document `scaling.canary.enabled: true`, workflow-backed `start`, expand-only migrations requirement, and unblocked `abort`.
