# Implementation Plan: Native Ruby Production Runtimes (085)

**Feature:** `085`

## Architecture

1. **Wave 1 — Detection & Schema (`@opscrew/detect`, `@opscrew/plan-schema`, `schemas/`):**
   - Detect `puma`, `thruster`, `falcon`, Ruby version, and asset pipeline in `packages/detect`.
   - Add `rubyRuntime`, `rubyVersion`, `rubyWorkers`, `rubyThreads`, `rubyYjit`, `rubyJemalloc` +
     validation matrix (hard schema error on build-time fields with `own-dockerfile`, Constitution I)
     in `packages/plan-schema`; regenerate JSON schemas.
2. **Wave 2 — Pins, Shared Base & Renderers (`@opscrew/iac-templates`):**
   - Pin multi-arch `ruby:3.x-slim` digests in `pins.ts`.
   - Build shared multi-stage Ruby Dockerfile (jemalloc, YJIT, `SECRET_KEY_BASE_DUMMY=1` assets,
     cgroup `WEB_CONCURRENCY` sizer, `tini` entrypoint, non-web Sidekiq/SolidQueue passthrough,
     SC-8501 regression test) + `puma`, `puma-thruster`, and `falcon` renderers + fixtures +
     `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`) smoke tests.
3. **Wave 3 — SecOps, Agents Wiring & Docs (`@opscrew/secops`, `@opscrew/agents`, `docs/guide/`):**
   - Static & image-layer SecOps checks (`master.key`, compilers, `RAILS_ENV`), `design` wiring,
     and `docs/guide/ruby-runtimes.md`.
