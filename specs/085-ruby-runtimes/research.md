# Research: Native Ruby Production Runtimes (085)

**Date:** 2026-12-14 · **Sources:** Official documentation (Puma, Rails 8 Thruster, Falcon, Ruby YJIT, jemalloc, OpsCrew codebase).

## 1. Current State in OpsCrew (`0.2.17`)

- **Already supported:** Ruby/Rails/Hanami/Sequel detection, release migrations (`bin/rails db:migrate`, `hanami db migrate`, `sequel`), background workers (`sidekiq`, `good_job`, `solid_queue`, `resque`), and Railpack builds.
- **Missing:** Dedicated hardened multi-stage Ruby Dockerfiles in `packages/iac-templates/src/docker/` with cgroup-aware **Puma** (`WEB_CONCURRENCY` + `RAILS_MAX_THREADS`), Rails 8 **Thruster** asset/caching wrapper, **Falcon** (async fiber server — Ruby's equivalent to Swoole/OpenSwoole), **YJIT** (`RUBY_YJIT_ENABLE=1`), and **jemalloc** (`LD_PRELOAD`).

## 2. Runtime Decisions & Hardening

- **Base image & multi-arch jemalloc:** Digest-pinned `ruby:3.x-slim` (Debian) multi-stage build (compilers + `build-essential`/`libpq-dev`/`libyaml-dev` only in builder stage; slim runtime stage installs `libjemalloc2` and symlinks `libjemalloc.so.2` to a fixed arch-independent path `/usr/local/lib/libjemalloc.so.2` so `LD_PRELOAD=/usr/local/lib/libjemalloc.so.2` works identically on `amd64` and `arm64`, plus `RUBY_YJIT_ENABLE=1` on Ruby 3.3+).
- **Runtimes:**
  - **`puma`:** Default for Rails/Sinatra/Hanami/Rack. Cgroup-sized `WEB_CONCURRENCY` (`cpu_multiplier = 1`, `reserve_mb = 128`, `per_worker_mb = 160`, `RAILS_MAX_THREADS = 3..5`), `preload_app!`, `SIGTERM` graceful shutdown aligned to `kamal-proxy --drain-timeout` with `stop_grace_period >= deploy.drainSeconds + requestDrainBuffer`.
  - **`puma-thruster`:** Runs pinned `thruster` (`bundle exec thrust ./bin/rails server`) with explicit `HTTP_PORT=8080` and `TARGET_PORT=3000` (Thruster defaults to `HTTP_PORT=80`, which fails under `uid 10001` + `cap_drop: ALL`), giving X-Sendfile and gzip/brotli asset caching in front of Puma on loopback (plain HTTP behind OpsCrew's TLS edge).
  - **`falcon`:** Async fiber-based Rack server (`bundle exec falcon host` / `falcon serve --bind http://0.0.0.0:8080 --count <N>`) for concurrency-heavy Ruby/Rails/Async apps.
- **Ingress, `force_ssl` & trusted proxies:** On server targets (`Caddy → kamal-proxy --forward-headers → app:8080`), Rails MUST configure `config.assume_ssl = true`, `config.action_dispatch.trusted_proxies` scoped to `kamal-proxy`/cloud LB CIDRs, and `config.ssl_options = { redirect: { exclude: ->(req) { req.path == "/up" } } }` so plain-HTTP `kamal-proxy` health checks on `/up` are never redirected.
- **Bootsnap & read-only rootfs:** Precompile Bootsnap cache at build time (`bundle exec bootsnap precompile --gemfile app/ lib/`) and point `BOOTSNAP_CACHE_DIR=/tmp/bootsnap` (or writable `tmp/`) so `read_only: true` never fails.
- **Asset precompilation & secrets (Constitution IV):** Run `SECRET_KEY_BASE_DUMMY=1 bundle exec rails assets:precompile` at build time (never baking real `SECRET_KEY_BASE` or `RAILS_MASTER_KEY`); fail fast at boot if `SECRET_KEY_BASE` (or `RAILS_MASTER_KEY`) is missing (provisioned via OpsCrew's secret store).
- **Non-root & read-only rootfs:** `uid 10001:10001`, `cap_drop: ALL`, `no-new-privileges`, `/tmp` tmpfs `mode=0700,uid=10001,gid=10001`, pre-created `10001:10001` `tmp/` and `storage/` (Active Storage) volumes, `RAILS_LOG_TO_STDOUT=1`, `RAILS_SERVE_STATIC_FILES=1` (when not using Thruster/CDN).

## Ruby branches (checked 2026-12-17)

Source: ruby-lang.org/en/downloads/branches/ and the official `ruby` image on Docker Hub.

| Branch | Status | Released | End of life |
| --- | --- | --- | --- |
| 3.2 | end of life | 2022-12-25 | 2026-04-01 |
| 3.3 | legacy maintenance | 2023-12-25 | 2027-03-31 (expected) |
| 3.4 | normal maintenance | 2024-12-25 | not announced |
| 4.0 | normal maintenance | 2025-12-25 | not announced |
| 4.1 | preview | — | — |

The official image has `-slim-trixie` and `-slim-bookworm` tags for 3.3, 3.4 and 4.0, and lists amd64 and arm64v8 among its architectures; T8503 verifies each pinned digest's architectures.
