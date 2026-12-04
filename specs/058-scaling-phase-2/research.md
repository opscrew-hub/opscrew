# Research: Feature 058 — Canary and Percentage Rollouts (Wave A)

Official sources only; checked during implementation and review of PR #136.

## 1. `kamal-proxy` v0.10.2 native rollout commands

Source: `basecamp/kamal-proxy` v0.10.2 (`internal/cmd/list.go`, `internal/cmd/rollout.go`, `internal/server/router.go`, `internal/server/rollout_controller.go`).

- `kamal-proxy` runs per app as the Compose service `app-proxy` in `/srv/apps/<app>` and is invoked via `docker compose exec -T app-proxy kamal-proxy <args> < /dev/null`.
- Rollout subcommands:
  - `kamal-proxy rollout deploy <service> --target <host:port> --drain-timeout <duration>` — starts health-checking the rollout target alongside the active target.
  - `kamal-proxy rollout set <service> --percent <1..99>` — sets the percentage of hashed `kamal-rollout` cookies routed to the rollout target.
  - `kamal-proxy rollout enable <service>` / `rollout disable <service>` — toggles routing to the rollout target.
  - `kamal-proxy rollout remove <service> --drain-timeout <duration>` — drains and removes the rollout target.
  - `kamal-proxy list --json` — emits a JSON map keyed by service name with `targets` and `rollout: { enabled, percentage, allowlist, targets, read_targets }`.
- `kamal-proxy` hashes the `kamal-rollout` cookie value to decide whether a visitor lands on the primary or rollout target. Without that cookie, requests stay on the primary target.

## 2. Edge proxy sticky `kamal-rollout` cookie

Each supported reverse proxy sets a host-only `kamal-rollout` cookie only when `scaling.canary.enabled: true` and the incoming request does not already carry `kamal-rollout`:

- **Caddy** (official Caddyfile `header` + `header_regexp` docs): uses `{http.request.uuid}` with `Set-Cookie "kamal-rollout={http.request.uuid}; Path=/; HttpOnly; SameSite=Lax; Secure"` (omitting `Secure` over HTTP).
- **nginx** (official `ngx_http_map_module` + `ngx_http_headers_module` docs): per-app `map $http_cookie $opscrew_rollout_<app>` emitted in the site file only when `scaling.canary.enabled: true`, setting `kamal-rollout=$request_id; Path=/; HttpOnly; SameSite=Lax; Secure` (omitting `Secure` over HTTP) with `add_header Set-Cookie ... always;`.
- **OpenLiteSpeed** (verified directly in `litespeedtech/openlitespeed` `master`: `src/http/requestvars.cpp`, `src/http/rewriterule.cpp`, `src/http/rewriteengine.cpp`, `src/http/httpresp.cpp`):
  - `RequestVars::parseBuiltIn` (rewrite context, `ext == 0`) supports `TIME` and `REMOTE_PORT` (`UNIQUE_ID` is not in the rewrite built-in table and fails config load with `"unknown server variable"`).
  - `RewriteRule::parseOneFlag` parses `CO=` up to `,]\t\r\n `; semicolons are accepted.
  - `RewriteEngine::setCookie` splits `CO=` on `:` (`strtok_r`), so the value must not contain `:` (avoiding IPv6 `REMOTE_ADDR`), and omitting the 3rd field (`domain`) passes `pDomain = NULL` to `HttpResp::addCookie`, producing a host-only `Set-Cookie: kamal-rollout=<TIME>-<REMOTE_PORT>;HttpOnly;SameSite=Lax;Secure; path=/` with no `Domain=` attribute.
  - Validated with a Docker test (`packages/iac-templates/src/edge/openlitespeed-validate.test.ts`).

## 3. Design decisions

- **Opt-in via `scaling.canary.enabled: true`:** Apps without canary enabled keep byte-for-byte identical Compose files, edge configs, and deploy workflows.
- **`canary start` runs through the deploy workflow:** Avoids sending a user GitHub token over SSH; reuses `secrets.GITHUB_TOKEN` (logged out on `EXIT`), provenance/signature checks, `.snapshots/.held` refusal, pre-release snapshots, `release.log` handling, and partial-start rollback across copy servers.
- **`set`, `promote`, and `abort` use SHA-256 hash-bound host plans:** None pull images or require registry tokens; `host.json` replaces canary entries in place per app so the file never grows unboundedly.
- **`abort` is never blocked:** Skips the running-deploy check in `runCanary` and waits on `.start.lock` (`flock -w 60 7`) instead of failing immediately with `-n`.
