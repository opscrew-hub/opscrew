# Specification: Native Elixir / Phoenix Runtime (087)

**Feature:** `087`

## Goal

Add first-class Elixir / Phoenix support to OpsCrew — adding `"elixir"` to `RuntimeLanguageSchema`,
detecting `mix.exs`/`mix.lock` (Phoenix, Bandit/Cowboy, LiveView, Ecto, Oban), rendering hardened
multi-stage **Mix Release** Dockerfiles (`uid 10001`, `cap_drop: ALL`, loopback EPMD, `RELEASE_TMP`),
and wiring Ecto release migrations (Constitution I & IV).

## Functional Requirements

- **FR-8701 (Detection in `@opscrew/detect`):** Detect `mix.exs` / `mix.lock`, Elixir & Erlang/OTP
  versions, Phoenix (`phoenix`, `phoenix_live_view`), HTTP server (`bandit` vs `plug_cowboy`),
  `ecto_sql` release migration module, `oban` background jobs, and Tailwind/esbuild asset steps.
- **FR-8702 (Schema in `@opscrew/plan-schema`):** Add `"elixir"` to `RuntimeLanguageSchema` (and
  update existing rejection test), add optional `elixirVersion` / `otpVersion` fields gated on
  verified pins in `pins.ts`, and regenerate `declared.schema.json` + `plan.schema.json`.
- **FR-8703 (Pins & Hardened Mix Release Renderer in `@opscrew/iac-templates`):**
  - Pin multi-arch `hexpm/elixir` and `debian:bookworm-slim` digests in `pins.ts`.
  - Render hardened multi-stage Mix Release Dockerfile (`MIX_ENV=prod`, `mix deps.get --only prod`,
    `mix assets.deploy`, `mix release`, deleting generated `releases/COOKIE`), slim Debian runtime
    stage (`uid 10001`, `cap_drop: ALL`, `read_only: true`, `RELEASE_DISTRIBUTION=none` by default,
    `RELEASE_TMP=/tmp/elixir`, `PHX_SERVER=true`, `kamal-proxy --forward-headers`, `SIGTERM`
    graceful drain with `stop_grace_period >= deploy.drainSeconds + requestDrainBuffer`), and Ecto
    release hook.
- **FR-8704 (SecOps, Agents Wiring & Docs):**
  - Static & image-layer SecOps checks: fail closed if `releases/COOKIE` exists in image layers,
    fail on enabled Erlang distribution without `inet_dist_use_interface` + pinned port range +
    runtime `RELEASE_COOKIE`, forbid baked `SECRET_KEY_BASE`, warn on missing `force_ssl` /
    `check_origin`.
  - Wire `analyze`, `design`, `adapt`, and `docs/guide/elixir.md`.

## Success Criteria

- **SC-8701:** Byte-identical regression test proves existing non-Elixir plans render identically
  after extending `RuntimeLanguageSchema`.
- **SC-8702:** Phoenix (Bandit + Ecto) and plain Plug (Cowboy) fixtures pass offline unit tests +
  `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`, `uid 10001`, `cap_drop: ALL`, `read_only: true`,
  HTTP 200, in-flight `SIGTERM` drain, Ecto release hook).
- **SC-8703:** Zero secrets (`SECRET_KEY_BASE`, `releases/COOKIE`, `RELEASE_COOKIE`) enter image
  layers (Constitution IV).
