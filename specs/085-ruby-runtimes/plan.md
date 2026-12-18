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

## Lead decisions (#419 review, 2026-12-17)

- **No `read_only: true` in production Compose,** as 084 decided (`specs/084-python-runtimes/plan.md`):
  the image is root-owned with only `tmp`, the volumes and the tmpfs writable by uid 10001, and the
  Docker smoke tests run the image with a read-only root. FR-8503's `read_only` holds for those
  tests, not for the rendered Compose file.

## Lead decisions (T8503, 2026-12-17)

- **Base images:** `ruby:<minor>-slim-trixie`, pinned by digest for 3.3, 3.4 and 4.0. The Debian release is named in the tag so a pin refresh never moves to a new Debian with other package names. A test keeps the schema's versions and the pins in step.
- **Sizer:** workers = min(CPUs × 1, (memory − 128 MiB) / 160 MiB), up to 32, from the cgroup, then the plan's limits, then `nproc`. It sets `WEB_CONCURRENCY`; `rubyWorkers` is the only way to fix the count, as in 084. The three runtimes' sizers (PHP, Python, Ruby) stay separate, each with its own constants.
- **Assets:** `SECRET_KEY_BASE_DUMMY=1` plus a fixed non-secret placeholder `SECRET_KEY_BASE` on the `assets:precompile` line only, never in `ENV` or `ARG`, so Rails before 7.1 precompiles too. Node is in the build stage for `jsbundling-rails`, `cssbundling-rails` and Vite Ruby.
- **Bootsnap:** the cache compiled at build time stays at `/app/.bootsnap` with `BOOTSNAP_READONLY=1`, not in `/tmp` as the spec first said: that would throw it away and use tmpfs memory.
- **`SECRET_KEY_BASE` at start:** no entrypoint fail-fast, since Rails refuses to boot without one and an app may set it from another variable; design warns instead (T8507).
