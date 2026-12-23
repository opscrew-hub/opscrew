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

## Falcon as built (T8505, checked 2026-12-23)

Sources: Falcon's deployment, Rails and performance guides (socketry.github.io/falcon), the release notes of `falcon` and `async-container` (github.com/socketry), and the gems' own code (falcon 0.55.0 and 0.57.0, async-container 0.38.0, async-service 0.25.0, async-http 0.106.0). Rails: `config.active_support.isolation_level` in the configuring guide.

- **`falcon host`, not `falcon serve`:** the deployment guide says `falcon serve` "is not designed for deployment"; `falcon host <file>` with a service file is the recommended way. OpsCrew writes its own service file into the image.
- **Stop:** async-container 0.30.0 made SIGTERM graceful, like SIGINT. The main process kills the workers after a timeout: `ASYNC_CONTAINER_GRACEFUL_STOP` (seconds) since 0.37.0, 10 seconds when unset; before, `ASYNC_CONTAINER_GRACEFUL_TIMEOUT`. The app needs async-http 0.94.2 to finish the requests in flight: up to 0.94.1 the server stops every connection once it stops accepting, and one with eight requests running reset all of them within a second of SIGTERM (smoke test); 0.94.2 removed that stop ([#217](https://github.com/socketry/async-http/pull/217), "it breaks graceful shutdown"). A worker's process title shows its request counts only as of the last health check, so the test reads the requests in progress from `/proc/net/tcp`. The image needs both versions, and falcon 0.55.2: 0.55.0 dropped the older service environments, but 0.55.0 and 0.55.1 load `async/service/supervisor/supervised` from a gem they do not depend on, so they do not start (seen in the smoke test and the gems' code).
- **Workers:** one process per `count`, by default one per CPU of the host, so the service file sets the sizer's `WEB_CONCURRENCY`. Preloading a Rails app before the workers fork shares its memory (`preload`, the Rails guide).
- **Health check:** a worker whose event loop answers nothing for 30 seconds is killed and restarted (`health_check_timeout`); a long computation in one request does that. The service file sets the 300 seconds kamal-proxy waits for a request.
- **Rails:** the `falcon` gem's railtie sets `config.active_support.isolation_level = :fiber` when `Bundler.require` loads the gem; with `require: false` the app has to set it. The database pool still limits how many requests use the database at once.
- **The service file's DSL:** a `service` block runs in async-service's `BasicObject` builder, where any method call (`Integer(…)` too) defines a setting, so the service file works values out before the block.
- **OpenSSL headers:** async-http depends on io-endpoint, which depends on the `openssl` gem. Bundler compiles it, so the build stage needs `libssl-dev` (found by the smoke test: without it `bundle install` stops at openssl 4.1.0). The library itself is in the Ruby image.

## Rails settings the check reads (T8506, checked 2026-12-23)

Sources: Rails 8.1's guides (Configuring Rails Applications, Securing Rails Applications) and its code (`ActionDispatch::RemoteIp`, the `production.rb` template).

- **`config.assume_ssl`** makes the app treat every request as HTTPS, so `config.force_ssl` doesn't redirect the plain HTTP health check. Rails 8's `production.rb` sets both.
- **Trusted proxies:** `RemoteIp::TRUSTED_PROXIES` already covers the loopback and private ranges OpsCrew's proxies use, and a list given to `trusted_proxies` replaces it. So the check reports a list that trusts every address, not a missing one.
- **`config/master.key`** or `RAILS_MASTER_KEY` decrypts the app's credentials, so either in an image layer exposes all of them.

## A private npm registry's token (T8508, checked 2026-12-23)

Sources: the rake tasks of jsbundling-rails, cssbundling-rails and Vite Ruby, and the settings readers of npm, Yarn 1 and Yarn (their repositories' main branches).

- **Second install:** `assets:precompile` runs the front end's install again before its build: `javascript:install` and `css:install` unless `SKIP_YARN_INSTALL` is set (for every package manager), and `vite:install_dependencies` (`npm ci`) unless `VITE_RUBY_SKIP_ASSETS_PRECOMPILE_INSTALL` is `true`. OpsCrew's image has just installed the packages, so with a token it skips the second one, which would need the token too.
- **An unset variable:** npm keeps `${NPM_TOKEN}` as text when it isn't set, but Yarn 1 stops with "Failed to replace env in config", for `yarn run` too, so the asset step sets a plain word in its place.
