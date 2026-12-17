# Specification: Native Ruby Production Runtimes (085)

**Feature:** `085`

## Goal

Give Ruby and Rails apps first-class, hardened multi-stage container runtime support across
**Puma**, **Puma + Thruster** (Rails 8), and **Falcon** (async fiber server), with **YJIT**,
**jemalloc**, cgroup-aware `WEB_CONCURRENCY` / `RAILS_MAX_THREADS`, and zero-secret builds
(Constitution I & IV), while keeping existing Railpack Ruby builds byte-identical when
`rubyRuntime` is omitted.

## Functional Requirements

- **FR-8501 (Detection in `@opscrew/detect`):** Detect `puma`, `thruster`, `falcon`, `rails` major
  version, `bootsnap`, Ruby version (`.ruby-version` / `Gemfile.lock` `RUBY VERSION`), and
  Active Storage / asset pipeline (`propshaft` / `sprockets` / `importmap` / `vite_ruby`).
- **FR-8502 (Schema in `@opscrew/plan-schema`):** Add optional hash-bound fields on `app.build`:
  - `rubyRuntime?: "puma" | "puma-thruster" | "falcon"`
  - `rubyVersion?: "3.3" | "3.4" | "4.0"` (gated on verified digests in `pins.ts`; 3.2 is end of life since 2026-04-01, see research.md)
  - `rubyWorkers?: number | "auto"` (`1..32` or `"auto"`)
  - `rubyThreads?: number` (`1..16`, Puma only; hard error on `falcon`)
  - `rubyYjit?: boolean` (default `true` on Ruby 3.3+)
  - `rubyJemalloc?: boolean` (default `true`)
  - Enforce `rubyRuntime × builder × framework` matrix (hard schema error on build-time fields
    with `own-dockerfile` per Constitution I, stripped with an explicit plan-diff line by `design`;
    `railpack` refuses explicit `rubyRuntime` and proposes `builder: "dockerfile"`). Regenerate
    JSON schemas.
- **FR-8503 (Hardened Multi-Stage Renderers in `@opscrew/iac-templates`):**
  - Pin multi-arch `ruby:3.x-slim` digests in `pins.ts`.
  - Multi-stage Dockerfile: compilers + native gem build deps only in builder stage; slim runtime
    with arch-independent symlinked `/usr/local/lib/libjemalloc.so.2` (`LD_PRELOAD`),
    `RUBY_YJIT_ENABLE=1`, `uid 10001`, `cap_drop: ALL`, `read_only: true`, pinned `tini`,
    precompiled Bootsnap + `BOOTSNAP_CACHE_DIR=/tmp/bootsnap`, `HTTP_PORT=8080` + `TARGET_PORT=3000`
    for `puma-thruster`, `SECRET_KEY_BASE_DUMMY=1` build-time asset precompile, boot-time
    `SECRET_KEY_BASE` fail-fast, cgroup-aware `WEB_CONCURRENCY` sizer, `kamal-proxy --forward-headers`
    + `stop_grace_period >= deploy.drainSeconds + requestDrainBuffer`, and non-web worker passthrough
    (Sidekiq/GoodJob/SolidQueue).
- **FR-8504 (SecOps, Agents Wiring & Docs):**
  - Static & image-layer SecOps checks: forbid baked `config/master.key` or `RAILS_MASTER_KEY` in
    image layers, forbid `RAILS_ENV=development`, warn on missing `assume_ssl` / `trusted_proxies` /
    `/up` `ssl_options` redirect exclusion behind `kamal-proxy`, verify zero compilers in runtime stage.
  - Wire `analyze`, `design` (plan-diff proposal, `--set build.rubyRuntime=...`), and
    `docs/guide/ruby-runtimes.md`.

## Success Criteria

- **SC-8501:** Existing Ruby Railpack plans without `rubyRuntime` render byte-identically.
- **SC-8502:** Rails 7/8 (`puma`, `puma-thruster`) and Rack/Async (`falcon`) fixtures pass offline
  unit tests + `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`, non-root `10001`, `cap_drop: ALL`,
  `read_only: true`, HTTP 200, in-flight `SIGTERM` drain, Sidekiq worker override).
- **SC-8503:** Zero secrets (`master.key`, `SECRET_KEY_BASE`) enter image layers or build args.
