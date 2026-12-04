# Specification: Feature 058 — Canary and Percentage Rollouts (Wave A)

## Scope

Wave A adds percentage-based canary rollouts (`opscrew canary start|set|promote|abort|status`) on provisioned cloud servers and servers the user owns, using `kamal-proxy`'s built-in rollout controller.

## Requirements

- **FR-5801 (Opt-in plan schema):** `scaling.canary.enabled` (boolean, default `false`) in `opscrew/plan.yaml` controls whether canary artifacts are rendered. Without it, edge configs, Compose files, and deploy workflows remain unchanged, and `opscrew canary start` refuses with instructions to enable it and run `opscrew provision`.
- **FR-5802 (Sticky `kamal-rollout` cookie):** When `scaling.canary.enabled` is true, Caddy, nginx, and OpenLiteSpeed set a host-only `kamal-rollout` cookie (`HttpOnly; SameSite=Lax`, plus `Secure` on HTTPS) when absent, without overwriting an app-supplied cookie.
- **FR-5803 (Compose `canary` profile):** When `scaling.canary.enabled` is true on non-localhost server targets, `compose.yaml` (on `app` and web copy servers) includes a `canary` service under `profiles: ["canary"]` matching `app`'s runtime env, limits, hardening, and networks.
- **FR-5804 (Workflow-backed `canary start`):** `opscrew canary start --image <digest> --percent <1..99>` validates the digest comes from this app's repository, refuses while deploys are paused (`OPSCREW_DEPLOY_PAUSED`) or a deploy workflow is running, requires SHA-256 hash-bound approval, and dispatches the deploy workflow with `mode: canary`, `digest`, and `canary_percent`. The workflow verifies provenance, pulls with `secrets.GITHUB_TOKEN` (and logs out on exit), refuses when `.snapshots/.held` or an active rollout exists, takes the release snapshot, runs `releaseCommand` into `release.log`, starts `canary` on `app` and web copies (marking `.start.outcome` as `finished` once enabled), skips after-deploy labeling/pruning/tagging, and cleans up started servers on partial failure.
- **FR-5805 (Host-plan `set`, `promote`, `abort` and read-only `status`):**
  - `set` updates the rollout split (`1..99%`) via a SHA-256 hash-bound host plan.
  - `promote` refuses while deploys are paused (`OPSCREW_DEPLOY_PAUSED`) or a deploy workflow is running, binds the canary's pinned digest into the host plan hash, clears the rollout split and removes the `canary` container via that hash-bound host plan, and then dispatches the normal deploy workflow for the canary's digest.
  - `abort` is never blocked by a running deploy workflow, waits on `.start.lock` (`flock -w 60 7`), refuses if the canary container is already the active target, and removes the rollout split and `canary` container.
  - `status` is strictly read-only and parses `kamal-proxy list --json` with zod.
- **FR-5806 (Bounded `host.json`):** Canary host-plan runs replace any previous `purpose: "canary"` entry for the same app in `/etc/opscrew/host.json`.
- **FR-5807 (Active-rollout guard):** Deploy workflows on canary-enabled plans check rollback approvals before checking for an active canary rollout, and refuse normal deploys while a canary rollout is active.
