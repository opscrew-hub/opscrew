# Research: Native Elixir / Phoenix Runtime (087)

**Date:** 2026-12-14 · **Sources:** Official documentation (Elixir Mix Releases, Phoenix, Bandit, Plug Cowboy, Ecto, OpsCrew codebase).

## 1. Current State in OpsCrew (`0.2.17`)

- **Not supported:** `elixir` is not yet in `RuntimeLanguageSchema` (`packages/plan-schema/src/schemas.test.ts` explicitly rejects `"elixir"`). No `mix.exs` / `mix.lock` detection, no Ecto release migrations, and no Mix release Dockerfile.

## 2. Runtime Decisions & Hardening

- **Mix Releases (`mix release`):** Multi-stage build on digest-pinned `hexpm/elixir:<ver>-erlang-<otp>-debian-bookworm-slim` builder → digest-pinned `debian:bookworm-slim` runtime with only `libstdc++6`, `openssl`, `libncurses6`, `locales`, `ca-certificates` (zero Elixir/Erlang build tools or source code in final image).
- **HTTP server detection:** Detect Phoenix's adapter (`bandit` vs `plug_cowboy`), LiveView, and `PHX_SERVER=true`. Both Bandit and Cowboy speak plain HTTP/1.1 + WebSockets on `:4000`/`:8080` behind `kamal-proxy --forward-headers`.
- **Erlang distribution & `COOKIE` hardening (Constitution IV — Security-Critical):**
  - `ERL_EPMD_ADDRESS=127.0.0.1` alone does NOT close the Erlang distribution listener, and `mix release` generates a `releases/COOKIE` file inside the image by default.
  - **Default:** Set `RELEASE_DISTRIBUTION=none` and delete `releases/COOKIE` from the image at build time (asserted by image-layer SecOps).
  - **Opt-in clustering:** If Erlang clustering is explicitly enabled, require runtime-injected `RELEASE_COOKIE` (from OpsCrew's secret store, never baked), bind `inet_dist_use_interface` to the private mesh/interface, and pin `inet_dist_listen_min`/`max` port range.
- **BEAM, drain & read-only rootfs:** Erlang/OTP 26+ reads cgroup v2 CPU limits natively (`+S` schedulers); set `RELEASE_TMP=/tmp/elixir` (`/tmp` tmpfs `mode=0700,uid=10001`), non-root `uid 10001`, `cap_drop: ALL`, `no-new-privileges`, `SIGTERM` graceful drain via OTP `init:stop/0` with `stop_grace_period >= deploy.drainSeconds + requestDrainBuffer`.
- **Release migrations & secrets (Constitution IV):** Detect `ecto_sql` and render OpsCrew release hook `bin/<app> eval "<App>.Release.migrate"`; fail fast at boot if `SECRET_KEY_BASE` is missing (auto-generated via OpsCrew's secret store).
