# Implementation Plan: Native Elixir / Phoenix Runtime (087)

**Feature:** `087`

## Architecture

1. **Wave 1 — Detection & Schema (`@opscrew/detect`, `@opscrew/plan-schema`, `schemas/`):**
   - Detect `mix.exs`/`mix.lock`, Phoenix, Bandit/Cowboy, Ecto, Oban, and Elixir/OTP versions.
   - Add `"elixir"` to `RuntimeLanguageSchema` + optional version fields; regenerate JSON schemas.
2. **Wave 2 — Pins & Mix Release Renderer (`@opscrew/iac-templates`):**
   - Pin multi-arch `hexpm/elixir` + `debian:bookworm-slim` digests in `pins.ts`.
   - Render hardened Mix Release Dockerfile (`ERL_EPMD_ADDRESS=127.0.0.1`, `RELEASE_TMP=/tmp/elixir`,
     `PHX_SERVER=true`, Ecto release hook) + fixtures + `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`).
3. **Wave 3 — SecOps, Agents Wiring & Docs (`@opscrew/secops`, `@opscrew/agents`, `docs/guide/`):**
   - SecOps checks (loopback EPMD, `RELEASE_COOKIE`/`SECRET_KEY_BASE`), `design` wiring, and
     `docs/guide/elixir.md`.
