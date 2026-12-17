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

## Lead decisions (Wave 1, 2026-12-17)

- **Supported Ruby versions:** 3.3, 3.4 and 4.0. 3.2 reached its end of life on 2026-04-01 and is dropped; 4.0 (2025-12-25) is added; 4.1 is still a preview (research.md). The Wave 1 schema's list changes to match.
- **Release gate:** `ENABLED_RUBY_RUNTIMES` starts empty, like 084's, with its test seam in `@opscrew/plan-schema/testing`; a later task opens it once every runtime passes its smoke tests on amd64 and arm64.
- **Field kinds:** `rubyRuntime` is a runtime field (allowed with an own Dockerfile). `rubyVersion`, `rubyYjit` and `rubyJemalloc` are build-time fields and `rubyWorkers`, `rubyThreads` runtime-env fields; all five are refused with `own-dockerfile` (Constitution I), Railpack and Buildpacks. An explicit `rubyRuntime` on Railpack or Buildpacks is refused, proposing `generated-dockerfile`. `rubyThreads` with Falcon is refused.
- **Frameworks:** `rails` or plain `ruby`; `puma-thruster` is Rails only.
- **Detection:** `detectRubyRuntime(root, appDir)` stands alone like `detectPythonRuntime`. It reads the Gemfile's gems outside the development and test groups, through `Gemfile.lock`'s specs, and the Ruby version from `.ruby-version`, then the lockfile's `RUBY VERSION`, then the Gemfile's `ruby` line.
- **Pins and asset gems:** T8503's Accept now covers a digest per supported version, and the `jsbundling`, `cssbundling`, `tailwindcss` and `dartsass` gems.
