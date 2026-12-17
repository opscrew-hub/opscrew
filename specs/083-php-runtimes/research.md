# Research: Native PHP & Laravel Runtimes (083)

**Date:** 2026-12-14 · **Sources:** Official documentation only (Laravel Octane, FrankenPHP, Swoole / OpenSwoole, RoadRunner, PHP-FPM, Symfony, WordPress, AWS ECS, Google Cloud Run, Azure Container Apps, OpsCrew codebase).

## 1. Current State in OpsCrew (`0.2.17`)

- **Standard FrankenPHP (classic mode, via Railpack):** Already supported natively for plain PHP and Laravel apps (`packages/iac-templates/src/workflow/build.ts`, `FRANKENPHP_SEAL`). OpsCrew strips FrankenPHP's `cap_net_bind_service` file capability so it runs under `cap_drop: ALL` and `no-new-privileges`, links `storage`, clears stale `php artisan optimize` caches, injects `APP_ENV=production` / `APP_DEBUG=false` / `LOG_CHANNEL=stderr`, and warns on user Dockerfiles using `dunglas/frankenphp` without dropping `setcap` (`packages/detect/src/workdir.ts`).
- **PHP-FPM on shared hosting accounts (cPanel / Plesk / DirectAdmin / SFTP):** Supported via `.user.ini` + `opcache.revalidate_path` (`packages/agents/src/hosting/sftp-plan.ts`).
- **OpsCrew's actual ingress & target capability matrix:**
  - **Server targets (cloud VPS, own server, Portainer):** Traffic flows `Caddy (public TLS edge) → kamal-proxy --forward-headers (internal Docker bridge, zero-downtime rolling swaps) → app:8080`. On `php-fpm`, nginx configures `set_real_ip_from` covering **both** Caddy's and `kamal-proxy`'s subnets with `real_ip_recursive on` (listing only `kamal-proxy` resolves `REMOTE_ADDR` to Caddy). Supports `cap_drop: ALL`, `read_only: true`, `/tmp` tmpfs `mode=0700,uid=10001`, persistent named volumes, and unbounded `stop_grace_period`.
  - **Managed clouds (per-target capability matrix — fail-closed in `design`):**
    | Target | `/tmp` writable mechanism | Max `SIGTERM` grace | `cap_drop` / `read_only` | Persistent local volumes |
    |---|---|---|---|---|
    | **Server (VPS/own/Portainer)** | tmpfs `mode=0700,uid=10001` | Unbounded | Full (`ALL` + `read_only`) | Named volumes / host bind |
    | **AWS ECS Fargate** | Ephemeral bind volume (no `linuxParameters.tmpfs`) | `120s` (`stopTimeout`) | `cap_drop: ALL` + `read_only` | EFS (requires explicit EFS mount) |
    | **Google Cloud Run** | In-memory writable rootfs | `~10s` fixed | Managed (no cap control / no `readOnlyRootFilesystem`) | None (uploads/storage require object-storage offload or `design` refuses) |
    | **Azure Container Apps** | Ephemeral emptyDir | `30s`–`120s` | Managed | Azure Files (else object-storage offload or `design` refuses) |
- **Missing on container targets:**
  1. **FrankenPHP + Laravel Octane (worker mode)** (`frankenphp-octane`)
  2. **Laravel Octane + Swoole / OpenSwoole** (`swoole`, supporting `ext-swoole` and `ext-openswoole`)
  3. **Laravel Octane / standalone PHP + RoadRunner** (`roadrunner`)
  4. **Hardened containerized PHP-FPM** (`php-fpm`, covering Laravel, Symfony, WordPress/Bedrock, and plain PHP; Drupal/Craft are deferred to generic `php` with a `webRoot` override)

## 2. Official Runtime Specifications & Hardening Decisions

### 2.1 FrankenPHP + Laravel Octane (`frankenphp-octane`)
- **Runtime base image (Debian default):** Default to digest-pinned Debian (`dunglas/frankenphp:<ver>-php8.x-bookworm`/`-trixie`) because FrankenPHP upstream documents musl/Alpine worker-mode performance/stability issues. Install composer-required extensions with explicit pinned versions via digest-pinned `mlocati/php-extension-installer`, require **`ext-pcntl` + `ext-posix`** (needed by Octane's `InteractsWithServers` `SIGTERM` trap), and reuse `FRANKENPHP_SEAL`.
- **Zero runtime downloads & binary resolution:** Assert `which frankenphp` resolves to the pinned binary at build time and verify with an offline (`--network=none`) smoke test.
- **Process topology, state file & graceful drain:** Run pinned `tini` as PID 1, spawning `php artisan octane:start --server=frankenphp --host=0.0.0.0 --port=8080 --workers=<N> --max-requests=<M> --no-interaction`. Rely on FrankenPHP auto-raising `num_threads >= workers` (asserted in smoke tests). Redirect Octane's state file to `/tmp/laravel/octane-server-state.json` (never on a shared `storage/` volume where two rolling-deploy containers would clobber each other). Subject to the Wave 2 drain-gate spike (`T8303b`), with direct fallback `exec frankenphp run --config <rendered Octane Caddyfile>` reproducing Octane's full env contract (`APP_BASE_PATH=/app`, `LARAVEL_OCTANE=1`, `FRANKENPHP_CONFIG` worker script path).
- **Caddyfile, pinned admin port & static assets:** Keep loopback Caddy admin API enabled (`admin off` breaks Octane), pin `CADDY_SERVER_ADMIN_PORT=2019` (≠ `8080`), validate user `--caddyfile` + `CADDY_ADMIN`/`CADDY_SERVER_ADMIN_*` via shared SecOps validator, and warn if a user `--caddyfile` drops `file_server` for `public/`.
- **Superseded (lead, 2026-12-16):** the two bullets above. The image starts with `exec frankenphp run --config <rendered Octane Caddyfile>`, never `octane:start`, so it needs no state file. Its Caddyfile sets `admin off`, and no admin port is pinned (plan.md "Octane start command"). The SecOps checks judge only OpsCrew's rendered start files, not a user's `--caddyfile`.
- **HTTPS & `TrustProxies`:** Inject `OCTANE_HTTPS=true` when domain + TLS enabled; require `kamal-proxy --forward-headers`; detect `TrustProxies` in both Laravel 11+ (`bootstrap/app.php`) and ≤10 (`app/Http/Middleware/TrustProxies.php`).

### 2.2 Swoole / OpenSwoole (`swoole`)
- **Mutually exclusive extensions & verified pins:** `phpRuntime: "swoole"` + `phpSwooleExtension: "swoole" | "openswoole"`. Only PHP minor × extension cells with a verified pin in `pins.ts` are accepted; `openswoole × 8.4/8.5` is refused *until a verified pin exists* (with plain-English guidance to use `swoole`, `frankenphp-octane`, or a pinned PHP minor).
- **OPcache CLI & compile-time curl hooks:** Enable **`opcache.enable_cli=1`** (Swoole runs the CLI SAPI; OPcache SHM is fork-shared across Swoole workers). Pin compile-time curl-hook flags (`--enable-swoole-curl` for `swoole`, `--enable-hook-curl` for `openswoole`) and PECL tarball SHA-256 checksums in `pins.ts`. Require `ext-pcntl` + `ext-posix`. Install matching runtime shared libs (`libstdc++`, `openssl`, `c-ares`, `brotli`, `curl`) with zero compilers in final stage; run per-extension `HOOK_ALL` + native curl smoke tests.
- **Non-mutating graceful drain & state file:** Octane's pinned bootstrap defaults `max_wait_time` to `60` (overriding Swoole's ~3s default); `adapt` proposes an explicit plan-diff patch to `config/octane.php` setting `'max_wait_time' => (int) env('OCTANE_SWOOLE_MAX_WAIT_TIME', 60)` and `'reload_async' => true`, and runtime injects `OCTANE_SWOOLE_MAX_WAIT_TIME=<drainSeconds>`. Redirect state file to `/tmp/laravel/octane-server-state.json`. Direct-exec fallback (`php vendor/laravel/octane/bin/swoole-server <state-file-path>`) passes the state-file path explicitly. Default `--task-workers=0`, and document static-file starvation + `enable_static_handler`.

### 2.3 RoadRunner (`roadrunner`)
- **OPcache CLI & per-worker SHM:** Enable **`opcache.enable_cli=1`**. Because RoadRunner spawns each worker via `exec` (`server.command`), OPcache SHM is **per worker** (not fork-shared): lower `opcache.memory_consumption = 64` per worker and budget it inside `per_worker_mb` (`128` MiB) rather than `reserve_mb` (`96` MiB). Require **`ext-pcntl` + `ext-posix`** in Octane images.
- **Loopback-only RPC & non-HTTP listeners in BOTH modes:** Validate `.rr.yaml` via the shared SecOps validator in both Octane and standalone modes: require `version: "3"`, pin RPC port `6001` (≠ `8080`), enforce loopback on all non-`:8080` listeners (`rpc`, `metrics`, `status`, `grpc`), forbid `server.user`/privileged ports, and allow-list Octane's own `-o http.static.dir=public`, `-o http.middleware=static`, and `-o logs.*` overrides. Generate a minimal hardened `version: "3"` `.rr.yaml` **at build time** (read-only rootfs safe) when an Octane app has none. Pin `endure.grace_period` semantics to `rr >= v2023`. Standalone non-Laravel RoadRunner skips all `artisan` steps.
- **Binary location & flags:** Copy static `rr` from digest-pinned `ghcr.io/roadrunner-server/roadrunner` onto `PATH` (refuse/warn on repo-root `./rr`); Octane passes `--rpc-host=127.0.0.1 --rpc-port=6001` without colliding `-o` pool flags; warning-level `spiral/roadrunner-worker` v3 compatibility table; direct-exec fallback `exec rr serve -c /app/.rr.yaml`.

### 2.4 Containerized PHP-FPM (`php-fpm`)
- **Single-container web architecture & supervisor:** `php-fpm` + unprivileged `nginx` (`nginx -e /dev/stderr -g 'daemon off;'`) sharing `uid 10001` over `/tmp/php-fpm.sock` (inside `0700` `/tmp`, asserted in tests). Pinned `tini` + POSIX `sh` `kill -0` supervisor drains `nginx` first (`SIGQUIT` + wait), then `php-fpm` (`SIGQUIT` + bounded wait `stop_grace_period - buffer` before `SIGKILL`).
- **Request timeout vs drain budget:** Separate `phpRequestTimeoutSeconds` (default `60s`, overridable) from drain budget so FPM does not silently cap requests at 30s; derive `process_control_timeout` and `drainSeconds` / `stop_grace_period` from `phpRequestTimeoutSeconds` capped by the target's max grace period (warning when capped).
- **Non-root hardening:** Delete/replace `/usr/local/etc/php-fpm.d/zz-docker.conf`; `pm = static` with `pm.max_children = ${OPSCREW_FPM_MAX_CHILDREN}`, `/tmp/php-fpm.sock`, no `user`/`group`, `clear_env = no` (warned; fail-closed if `APP_DEBUG=true`/`WP_DEBUG_DISPLAY=true`), `opcache.enable = 1`, `opcache.memory_consumption = 128`, `opcache.validate_timestamps = 0`. Unprivileged nginx omits `user`, redirects all Alpine writable dirs to `/tmp/nginx/`, `try_files $uri =404`, denies dotfiles/`.env`, maps `$http_x_forwarded_proto` → `$fastcgi_https`, sets `set_real_ip_from` covering **both** Caddy and `kamal-proxy` subnets (or cloud LB CIDRs) + `real_ip_recursive on`, routes app `healthPath` (`/up`) through PHP, and restricts FPM `ping.path` to internal loopback `/__fpm_ping` (never exposing `pm.status_path`).
- **Framework-specific support on `php-fpm`:**
  - **Symfony:** Redirect cache/logs via `APP_CACHE_DIR=/tmp/symfony/cache` and `APP_LOG_DIR=/tmp/symfony/log` (Symfony ≥ 5.2), `APP_SECRET` fail-fast (secret-store auto-generated), non-secret `composer dump-env prod`, boot-time `cache:warmup --env=prod` (aligned to `--deploy-timeout`) PLUS optional build-time warmup path when no env-dependent container parameters exist.
  - **WordPress / Bedrock:** Classic (`.` root) and Bedrock (`web/` root). Hardened `wp-config.php` reading secret-store DB credentials (`DB_HOST`/`DB_NAME`/`DB_USER`/`DB_PASSWORD`) + 8 auth keys/salts, setting `WP_HOME`/`WP_SITEURL` from plan domain, `FORCE_SSL_ADMIN=true`, `DISALLOW_FILE_MODS=true`, `DISABLE_WP_CRON=true` (when absent; warn/propose `adapt` patch when committed). Classic `.` root adds explicit nginx deny list for `composer.json`, `composer.lock`, `vendor/`, `*.sql`, `*.log`, `readme.html`, and `wp-config.php`. Mount only uploads with nginx PHP execution denied; recommend WP-Cron scheduler; warn on `.htaccess`.

### 2.5 Cross-Runtime Build, Boot, Supply Chain & Security Decisions
- **Supply chain:** Pin explicit versions for **every** extension installed via `mlocati/php-extension-installer` (not only `swoole`/`openswoole`/`redis`, also `intl`, `gd`, `imagick`, etc.), with SHA-256 tarball verification via `pecl download` for compiled PECL extensions; document residual distro `apk`/`apt` package-resolution trade-off.
- **BuildKit secret mounts & `post-autoload-dump` (Constitution IV):** Mount private Composer auth strictly via `--mount=type=secret` during `composer install --no-dev --no-scripts`. Post-secret, run `composer dump-autoload --optimize --no-dev` (`--classmap-authoritative` opt-in) followed by the app's `post-autoload-dump` scripts (covering `package:discover`, `filament:upgrade`, Livewire/Filament asset publishing) under safe build env (`APP_ENV=production DB_CONNECTION=null CACHE_STORE=array CACHE_DRIVER=array SESSION_DRIVER=array` — supporting both Laravel 10 and 11+) with opt-out `phpSkipPostAutoloadScripts: true`.
- **Blade views & runtime caches:** Set `VIEW_COMPILED_PATH=/tmp/laravel/views` in build and runtime (`WORKDIR /app`), prewarm into `/app/.laravel-views-prewarm`, copy to `/tmp/laravel/views` at boot. Keep `bootstrap/cache/{packages,services}.php` baked; redirect `APP_CONFIG_CACHE`/`APP_ROUTES_CACHE`/`APP_EVENTS_CACHE` to `/tmp/laravel/`. Run `config:cache`, `route:cache` (fail-closed, honoring opt-out — Laravel ≥ 9 serializes closures), and `event:cache` at boot before `exec`; warn in SecOps on `env()` outside `config/`.
- **Cgroup-aware sizing & decoupled `memory_limit`:**
  - Formula: `max(1, min(ceil(cpu_quota) * cpu_multiplier, floor((mem_limit - reserve_mb) / per_worker_mb)))` (fallback: cgroup → plan resources → `2` CPU / `512` MiB).
  - Defaults: `php-fpm` (`cpu_multiplier=4`, `reserve_mb=224`, `per_worker_mb=80`), `frankenphp-octane` (`2`, `256`, `96`), `swoole` (`2`, `224`, `80`), `roadrunner` (`2`, `96`, `128` incl. per-worker 64 MiB OPcache).
  - Render PHP **`memory_limit`** independently from `per_worker_mb` (default `256M`, overridable via `phpMemoryLimitMb`) so large exports/WordPress admin do not fatal at 80M; sizer warns on worst-case overcommit (`workers × memory_limit > mem_limit`). Log resolved workers at boot for Constitution I auditability.

## T8303b drain-gate spike (2026-12-16)

**Harness:** `packages/iac-templates/src/php/octane-drain.docker.test.ts`, kept as an on-demand
harness: it runs only with both `OPSCREW_DOCKER_TESTS=1` and `OPSCREW_OCTANE_SPIKE=1` (about 15
to 20 minutes), so the PHP runtimes' CI job skips it, and the renderers' own smoke tests (T8305,
T8307, T8308) check the drain on their real images. Fixtures are in
`src/php/__fixtures__/octane-drain/`; its BuildKit builder runs on `moby/buildkit:buildx-stable-1`
pinned by digest in the test. It adds the pinned
`laravel/octane` 2.28.0 (and `spiral/roadrunner-http` 4.2.3, every added package pinned, no locked
package changed) to `examples/laravel-app` (Laravel 13.37, PHP 8.4), builds on the pinned
`PHP_RUNTIME_IMAGES["8.4"]` images with `ext-pcntl`, the pinned tini, the pinned Swoole 6.3.1 /
OpenSwoole 26.11.1 PECL tarballs (SHA-256 checked, curl-hook flags from `pins.ts`) and the pinned
`rr` 2025.1.15, and starts through OpsCrew's own entrypoint (`phpEntrypointSh`) and sizer (2 fixed
workers). Each container runs as `10001:10001` with `--read-only`, a `/tmp` tmpfs
(`mode=0700,uid=10001`), `--cap-drop ALL`, `no-new-privileges`, `--memory 4g --cpus 4`, and
`tini -vvv` as PID 1. Per case: an 8 s request (`/spike/slow`) is in flight, `docker stop -t 30`
sends SIGTERM 2 s into it, a new connection is opened from inside the container 1 s after the
signal, and the stop time is read from the daemon's `kill`/`die` events. Since the review, the
harness also checks, by the daemon's clock, that the slow request began before SIGTERM and the
probe after it; that check was added after the final run below and has not run yet. Measured on
amd64 (Docker Desktop 29.10) only: CI does not set `OPSCREW_OCTANE_SPIKE`, so the arm64 leg of
`.github/workflows/php-runtimes.yml` skips the harness; the renderers' own smoke tests on that leg
(T8305, T8307, T8308) check the drain there.

### Results (final run, all 14 cases as asserted by the harness)

| Runtime | Start | Settings | In-flight request | New connection after SIGTERM | Exit | SIGTERM → exit |
|---|---|---|---|---|---|---|
| FrankenPHP 1.14.1 | `octane:start` | 8 s request | **200** (8 s) | refused | 0 | 6.6 s |
| FrankenPHP | `octane:start` | 40 s request, `max_execution_time` 60, grace 60 | **cut** (socket hang up at ~30 s) | refused | 0 | 30.9 s |
| FrankenPHP | `frankenphp run` | 8 s request | **200** | refused | 0 | 6.7 s |
| FrankenPHP | `frankenphp run` | 40 s request, `REQUEST_MAX_EXECUTION_TIME=60`, grace 60 | **200** (40 s) | refused | 0 | 38.7 s |
| Swoole 6.3.1 | `octane:start` | `max_wait_time` 20 | **cut** | container gone | 0 | 0.6 s |
| Swoole | `swoole-server` | Swoole's default `max_wait_time` (3 s) | **cut** | accepted, closed | 0 | 6.7 s |
| Swoole | `swoole-server` | `max_wait_time` 60 (above the 30 s grace) | 200 | accepted, no reply | **137 (SIGKILL)** | 30.7 s |
| Swoole | `swoole-server` | `max_wait_time` 20, `reload_async` on, grace 60 | **200** | accepted, no reply | 0 | 20.6 s (20.7, 20.8 and once 31.8 s in earlier runs) |
| Swoole | `swoole-server` | `max_wait_time` 20, `reload_async` off | **200** | accepted, no reply | 0 | 20.6 s (21.0, 21.1 earlier) |
| Swoole | `swoole-server` | `max_wait_time` 20, Octane `max_execution_time` 0 | **cut** | accepted, closed | 0 | 6.5 s |
| OpenSwoole 26.11.1 | `octane:start` | `max_wait_time` 20 | **cut** | container gone | 0 | 0.8 s |
| OpenSwoole | `swoole-server` | `max_wait_time` 20 | **200** | accepted, closed | 0 | 14.6 s (6.5–12.6 s earlier) |
| RoadRunner 2025.1.15 | `octane:start` | | **cut** | container gone | 0 | 1.0 s |
| RoadRunner | `rr serve` | | **200** | accepted, no reply | 0 | 8.2 s |

Every case exits 0 except the one whose `max_wait_time` outlasts the grace, so the exit code alone
says nothing about the drain: six of the 0 exits cut the request in flight.

### Which process gets the signal

- **`octane:start`:** Docker signals tini (PID 1), which passes SIGTERM to its one child,
  `php artisan octane:start` (tini's log: `Passing signal: 'Terminated'`). Octane's
  `handleSignal` runs `octane:stop` and then `exit(0)`; as the PHP process exits, the Symfony
  `Process` holding the server stops it with `stop(0)` (SIGTERM, then SIGKILL at once). tini then
  sees its child exit 0 and exits, which kills whatever is left in the container. So the server
  gets: FrankenPHP, Caddy's admin `POST /stop`, a graceful stop that the PHP side waits for only
  as long as Laravel's HTTP client timeout (30 s), which is why the 8 s request survives and the
  40 s one does not; Swoole and OpenSwoole, SIGKILL to the master and manager straight from
  `octane:stop` (`Swoole\ServerProcessInspector::stopServer`; its `pgrep` for the workers is not
  even in the image); RoadRunner, a SIGTERM to `rr` followed at once by the PHP side's exit.
- **Direct:** the entrypoint `exec`s the server, so tini's one child is the server itself
  (process tree: `1 tini → 7 frankenphp run` / `7 swoole master → manager → workers` /
  `7 rr serve → php workers`) and it gets tini's SIGTERM: Caddy logs `servers shutting down with
  eternal grace period`, `rr` logs `stop signal received, grace timeout is: 30 seconds`.

### Decision: start command per runtime

`octane:start` fails the drain gate for every server (it cuts in-flight requests on Swoole,
OpenSwoole and RoadRunner at once, and on FrankenPHP past 30 s) and still exits 0, so a deploy
can't tell. All three renderers start the server directly, with tini as PID 1 and the entrypoint
`exec`ing:

| Runtime | Web command (`phpEntrypointSh` `webCommand`) |
|---|---|
| `frankenphp-octane` (T8305) | `frankenphp run --config <rendered Octane Caddyfile>` |
| `swoole` (T8307, both extensions) | `php vendor/laravel/octane/bin/swoole-server /tmp/laravel/octane-server-state.json`, after a boot step writes that state file |
| `roadrunner` (T8308) | `rr serve -c /app/.rr.yaml -o http.pool.num_workers=${OPSCREW_PHP_WORKERS}` |

Reasons: it is the only start that drained the in-flight request on every server; it puts the
server, not a PHP supervisor that exits early, under tini; and OpsCrew renders every setting
itself (worker count, task workers, timeouts, ports) instead of going through Octane's flag
handling, which loses `--task-workers=0` (below).

### What T8305, T8307 and T8308 must do

- **All three:** pin tini as PID 1 without `-g` (one child, the server); give the container a
  `stop_grace_period` above the server's own drain bound plus a buffer (below), and keep
  `kamal-proxy`'s `--drain-timeout` (T8304d) inside it: once SIGTERM arrives no server answers a new
  request (FrankenPHP refuses it; Swoole, OpenSwoole and RoadRunner accept the connection and close
  it or never answer), so traffic must already be moved off the container, as a rolling deploy
  does. Assert the drain in each smoke test with the harness's pattern (in-flight 200, exit 0,
  no SIGKILL), not the exit code alone. Octane's `octane:status`/`octane:stop`/`octane:reload` do
  not apply to a directly started FrankenPHP or RoadRunner server (they read the state file
  `octane:start` writes); OpsCrew restarts containers instead.
- **T8305 FrankenPHP:** render Octane's Caddyfile from its stub, as the fixture does: the worker
  count read as `num {$OPSCREW_PHP_WORKERS}` instead of `{$CADDY_SERVER_WORKER_DIRECTIVE}`, and
  without the `{$CADDY_SERVER_WATCH_DIRECTIVES}` line, the `{$CADDY_EXTRA_CONFIG}` line, the
  Mercure matcher `@compressible not path /.well-known/mercure` (so `encode` takes no matcher) and
  the Mercure placeholder line `{$CADDY_SERVER_EXTRA_DIRECTIVES}` (T8305 may keep the matcher, which
  only matters with Mercure). **Lead decision:** in direct mode Caddy's admin API is off (`admin
  off` in the global options instead of the stub's `admin` line), since nothing uses it and the app
  could otherwise reach it on loopback; T8305 changes T8304e's validator to expect `admin off`.
  Caddy's source (v2.11.2, `sigtrap_posix.go` and `caddy.go`) shows the drain doesn't depend on it:
  SIGTERM runs `exitProcess`, which stops the apps (the HTTP servers' graceful shutdown) and only
  then shuts down the admin servers, if any; FrankenPHP 1.14.1's admin module only adds optional
  routes (`/frankenphp/workers/restart`, `/frankenphp/threads`). Set the environment
  `octane:start` would:
  `APP_BASE_PATH=/app`, `APP_PUBLIC_PATH=/app/public`, `LARAVEL_OCTANE=1`,
  `MAX_REQUESTS=<phpMaxRequests>` (Octane's worker script reads it; FrankenPHP's own
  `max_requests` stays 0), `REQUEST_MAX_EXECUTION_TIME=<phpRequestTimeoutSeconds>` (it ends a
  request with 500 at that limit, as an earlier 40 s run without it showed at 30 s),
  `CADDY_GLOBAL_OPTIONS=auto_https disable_redirects`, `CADDY_SERVER_LOG_LEVEL=WARN`,
  `CADDY_SERVER_LOGGER=json`, `CADDY_SERVER_SERVER_NAME=http://:8080` (the `CADDY_SERVER_ADMIN_*`
  ones go with the admin API).
  Copy `vendor/laravel/octane/src/Commands/stubs/frankenphp-worker.php` to
  `public/frankenphp-worker.php` at build (Octane copies it at start, which a read-only image
  refuses), set `XDG_CONFIG_HOME`/`XDG_DATA_HOME` under `/tmp` (Caddy autosaves its config there;
  the base image's `/config` and `/data` are root's), and keep `FRANKENPHP_SEAL`. Caddy's grace is
  eternal by default, so the container's `stop_grace_period` is what bounds it; a Caddyfile
  `grace_period` below it would let Caddy end on its own (not measured). With no `octane:start`
  and the admin API off, T8305's `--admin-port=2019` Accept line no longer applies.
- **T8307 Swoole / OpenSwoole:** a boot step after `opscrew_php_size` writes the state file
  `octane:start` would (the fixture's `swoole-state.php` mirrors Octane 2.28.0's
  `writeServerStateFile`): host `0.0.0.0`, port 8080, `worker_num`/`reactor_num` from
  `OPSCREW_PHP_WORKERS`, `task_worker_num` from `phpTaskWorkers` (default 0), `max_request` and
  `task_max_request` from `phpMaxRequests`, `octaneConfig` with `tick => false` when there are no
  task workers (Octane's tick is a task every second; with none, Swoole warns every second) and
  `max_execution_time => phpRequestTimeoutSeconds` (always above 0, overriding the app's config:
  0 cuts the request in flight, as measured; T8307's smoke test covers an app config with 0), and
  a fresh `taskSecret`. The file is written mode 0600 on the container's own `/tmp` tmpfs, so two
  releases never share it. Put `log_file => /dev/stderr` in the server options (Octane's default,
  `storage/logs/swoole_http.log`, is on the read-only image), `max_wait_time` = the drain seconds,
  and `reload_async => false`; OpsCrew can set them in the state file's `defaultServerOptions`
  itself (the app's own `config/octane.php` `swoole.options` still win, being merged over them),
  so the plan's `adapt` patch to `config/octane.php` is only needed when the app's config sets them
  otherwise. **Corrections to §2.2:** Octane 2.28.0 sets no `max_wait_time` (Swoole's default of
  3 s cuts any longer request); and `octane:start --task-workers=0` starts one task worker per CPU,
  because Octane reads `0` as unset and falls back to `auto`. Swoole 6.3.1 then takes the whole
  `max_wait_time` to stop, busy or idle (20.4 s idle with 20, measured by hand), while Octane's
  `max_execution_time` watchdog timer runs in the master; with the watchdog off (0) it stops
  without waiting (0.4 s idle, by hand) but cuts the request in flight. Keep the watchdog (it is
  also what ends runaway requests, at `phpRequestTimeoutSeconds`) and budget
  `stop_grace_period >= max_wait_time + 10 s`: one run with `reload_async` on took 31.8 s for a
  20 s `max_wait_time`; with it off, 20.6–21.1 s in three runs. OpenSwoole 26 does not wait out
  `max_wait_time` (6.5–14.6 s across runs). Since Swoole waits the whole `max_wait_time` even when
  idle, a drain derived from the default `phpRequestTimeoutSeconds` (60 s) makes every Swoole stop
  take about 60 s, most of the 90 s `MAX_PAUSE_SECONDS` (`workflow/switch.ts`) that kamal-proxy
  holds requests for on a recreate deploy. T8307 must account for it: warn, or cap
  `max_wait_time` for recreate.
- **T8308 RoadRunner:** render `.rr.yaml` with everything `octane:start`'s `-o` flags set
  (`version: "3"`, `rpc.listen: tcp://127.0.0.1:6001`, `server.command: php
  /app/vendor/bin/roadrunner-worker`, `server.env` with `APP_BASE_PATH=/app` and
  `LARAVEL_OCTANE=1`, `http.address: 0.0.0.0:8080`, `http.static.dir: /app/public` with the
  `static` middleware, `http.pool.max_jobs: <phpMaxRequests>`,
  `http.pool.supervisor.exec_ttl: <phpRequestTimeoutSeconds>s`, `logs` to stdout in JSON) as the
  fixture's `rr.yaml` does, and pass only the sized worker count with `-o`. `rr` reports a 30 s
  grace by default (`endure.grace_period`); set it to the drain seconds and keep
  `stop_grace_period` above it. Also set `http.pool.destroy_timeout` to at least the drain seconds
  (the time a worker gets to finish before it is killed; rr 2025.1's `.rr.yaml` reference gives
  60 s as its default, and 30 s for `endure.grace_period`); not measured. If `octane:start` is
  ever used anyway, it needs `--rr-config`: without it Octane `touch`es `.rr.yaml`, which a
  read-only image refuses.
- **`--max-requests`:** with no `octane:start`, each renderer passes the recycle limit itself
  (FrankenPHP `MAX_REQUESTS`, Swoole `max_request`, RoadRunner `http.pool.max_jobs`). A worker
  recycles between requests; the spike did not measure a recycle during a drain.
- **State file:** only the Swoole start reads it; FrankenPHP and RoadRunner started directly never
  write one. The entrypoint's check that `octane.state_file` resolves to
  `/tmp/laravel/octane-server-state.json` stays right for all three (it keeps the Swoole path and
  any `octane:*` command run in the container on the per-container tmpfs).

**Not measured:** arm64 (the harness is on demand; the renderers' smoke tests on the arm64 leg,
T8305, T8307 and T8308, check the drain there), a `--max-requests` recycle during a drain, a
Caddyfile `grace_period`, `admin off` (checked in Caddy's source only, above), RoadRunner's
`http.pool.destroy_timeout`, and OpenSwoole with a request in flight near `max_wait_time`.

## T8314 build secrets: outside facts (2026-12-17)

- **Railpack v0.42.0** (`core/providers/php/php.go`): the Composer install step calls `composer.UseSecretsWithPrefixes([]string{"COMPOSER", "PHP"})`, so a build secret named `COMPOSER_AUTH` reaches `composer install` in a Railpack (standard FrankenPHP) build.
- **`docker/build-push-action` v7.4.0:** it reads its `secrets` input with `getInputList('secrets', {ignoreComma: true, trimWhitespace: false})`, a CSV parse with `relaxQuotes` and no comment character. In a JSON value, an array of three or more quoted strings loses the quotes of its middle strings. Composer's `http-basic`, `bearer` and `github-oauth` shapes pass intact. GitLab, Azure Pipelines, Bitbucket and local builds pass the value through a file or the environment, so they are not affected.
