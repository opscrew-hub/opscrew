# Tasks: Feature 058 — Canary and Percentage Rollouts (Wave A, T5805)

Canonical numbering follows `specs/058-scaling-phase-2/` (`T5801`–`T5804` are managed load balancers; `T5805` covers percentage-based canary rollouts).

- [x] T5805 Percentage-based canary rollouts via `kamal-proxy`
  - Add optional `scaling.canary.enabled` to `@opscrew/plan-schema` and regenerate `plan.schema.json`.
  - Gate Caddy, nginx, and OpenLiteSpeed `kamal-rollout` cookies and Compose `canary` profile on `scaling.canary.enabled`; fix OpenLiteSpeed rewrite rule (`%{TIME}-%{REMOTE_PORT}`, host-only) and add Docker validation test.
  - Add workflow `mode: canary` + `canary_percent` dispatch, release snapshot + `release.log`, `afterDeployJobs` skip, partial-start rollback across web copies (writing `finished` to `.start.outcome` on success), and place `activeRolloutRefusal` after `approvalCheck`.
  - Restrict `@opscrew/connector-ssh-host` canary host plans to `set`/`promote`/`abort` (no `registryToken`), bind `promote` to the canary digest, use waiting lock (`flock -w 60 7`) on `abort`, and replace canary entries in place in `host.json`.
  - Wire workflow-backed `canary start` with SHA-256 approval hash, honor `OPSCREW_DEPLOY_PAUSED` on `start` and `promote`, keep `abort` unblocked, and test real `FakeGitHub` hand-offs for `start` and `promote` in `@opscrew/agents` and `opscrew` CLI.
  - Update `docs/guide/scaling.md` with `scaling.canary.enabled`, expand-only migrations requirement, and workflow-backed `start`.
