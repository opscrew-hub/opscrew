# Specification: Native PHP & Laravel Runtimes (083)

**Target:** `0.2.18` (Wave 1 + shared base + `php-fpm` & `frankenphp-octane`; `swoole` & `roadrunner` ship in `0.2.18` only if `T8307`/`T8308` pass native `amd64` + `arm64` smoke tests before the `0.2.18` cut, otherwise gated off via `ENABLED_PHP_RUNTIMES` feature gate in `@opscrew/plan-schema` until `0.2.19`) · **Feature:** `083`

## Goal

Give PHP and Laravel apps first-class, deterministic, hardened container runtime support across all
four production PHP execution models:

1. **FrankenPHP + Laravel Octane (worker mode)** (`frankenphp-octane`)
2. **Laravel Octane + Swoole / OpenSwoole** (`swoole`, supporting `ext-swoole` and `ext-openswoole`)
3. **Laravel Octane / standalone PHP + RoadRunner** (`roadrunner`)
4. **Hardened containerized PHP-FPM** (`php-fpm`, supporting Laravel, Symfony, WordPress/Bedrock, and plain PHP; Drupal/Craft are deferred to generic `php` with `webRoot` override)

while keeping existing standard **FrankenPHP** (`frankenphp`) byte-identical on both `railpack` and
`dockerfile`, and preserving OpsCrew's non-negotiable security posture (`uid 10001`, SHA-256
hash-bound approvals per Constitution I, and zero secrets in images/logs/state per Constitution IV).

## Functional Requirements

- **FR-8301 (Deterministic Detection in `@opscrew/detect`):**
  - Confirm/add `symfony` and `wordpress` (classic + Bedrock) in the framework enum.
  - Inspect `composer.json`, `composer.lock`, `.env.example`, `config/octane.php`, `.rr.yaml`,
    `bootstrap/app.php`, `app/Http/Middleware/TrustProxies.php`, `wp-config.php`, and `.htaccess`
    to detect Octane server/config, `ext-swoole`/`ext-openswoole`, locked `spiral/roadrunner-*`,
    repo-root `./rr`, standalone RoadRunner, `TrustProxies` (Laravel 11+ `bootstrap/app.php` AND
    ≤10 `TrustProxies.php`), WordPress classic vs Bedrock, Laravel major version, `ext-*` needs,
    and deterministic PHP minor derivation (`composer.lock` platform → highest pinned minor
    satisfying `require.php` → refuse).

- **FR-8302 (Plan & Declared Schema, Feature Gate & `own-dockerfile` Field Table in `@opscrew/plan-schema`):**
  - Add optional hash-bound fields on `app.build` (and `DeclaredAppSchema`) classified into three
    explicit categories for `own-dockerfile` enforcement (Constitution I — never silently excluded
    from the plan hash):

    | Field | Category | Allowed on `own-dockerfile`? |
    |---|---|---|
    | `phpRuntime` (`ENABLED_PHP_RUNTIMES` gated) | SecOps + runtime-env | Yes (enables runtime env & SecOps checks) |
    | `phpVersion` (`8.2..8.5`), `phpSwooleExtension`, `phpAuthoritativeAutoload`, `phpSkipPostAutoloadScripts`, `phpSymfonyBuildWarmup` | Build-time | **Schema error** (`design` strips with plan diff) |
    | `phpWorkers`, `phpTaskWorkers`, `phpMaxRequests`, `phpWorkerMemoryMb`, `phpMemoryLimitMb` (default `256`), `phpRequestTimeoutSeconds` (default `60`), `phpConfigCache` (default `true`) | Runtime-env | **Schema error** (OpsCrew does not control user entrypoint; `design` strips with plan diff) |

  - Enforce `phpRuntime × builder × framework` matrix (`frankenphp`/omitted stays byte-identical on
    `railpack` and `dockerfile`; `frankenphp-octane`/`swoole` require `laravel` + `dockerfile`;
    `roadrunner` requires `laravel` or standalone `.rr.yaml` + `dockerfile`; `php-fpm` allows
    `laravel`/`symfony`/`wordpress`/plain `php` + `dockerfile`; `phpSwooleExtension`/`phpTaskWorkers`
    are hard schema errors when `phpRuntime !== "swoole"`). Regenerate JSON schemas.

- **FR-8303 (Digest-Pinned Base Images, All Extension Versions & PECL SHA-256 Pins):**
  - Pin multi-arch (`amd64` + `arm64`) digests in `pins.ts` (`dunglas/frankenphp` Debian,
    `phpCliAlpine`/`phpCliDebian`, `phpFpmAlpine`, `roadrunner`, `composer`, `tini`,
    `mlocati/php-extension-installer`), explicit versions for **every** extension installed via
    `install-php-extensions` (`intl`, `gd`, `imagick`, `redis`, `swoole`, `openswoole`, etc.),
    SHA-256 tarball checksums for compiled PECL extensions, and curl-hook configure flags
    (`--enable-swoole-curl`, `--enable-hook-curl`). Unpinned cells are refused at `design` time
    (`openswoole × 8.4/8.5` refused until a verified pin exists).

- **FR-8304 (Shared Build Stage, Entrypoint, Cgroup Sizer, Secret-Store, Target Capability Matrix & Ingress):**
  - **Shared build stage:** BuildKit `--mount=type=secret` for private Composer auth during
    `composer install --no-dev --no-scripts`; post-secret `composer dump-autoload --optimize --no-dev`
    (`--classmap-authoritative` opt-in) + app `post-autoload-dump` scripts under safe build env
    (`APP_ENV=production DB_CONNECTION=null CACHE_STORE=array CACHE_DRIVER=array SESSION_DRIVER=array`,
    opt-out `phpSkipPostAutoloadScripts: true`); Node/Vite stage; `VIEW_COMPILED_PATH=/tmp/laravel/views`
    prewarmed into `/app/.laravel-views-prewarm` (`WORKDIR /app`).
  - **Shared POSIX entrypoint:** Keep `bootstrap/cache/{packages,services}.php` baked; redirect
    `APP_CONFIG_CACHE`/`APP_ROUTES_CACHE`/`APP_EVENTS_CACHE` and `octane-server-state.json` to
    `/tmp/laravel/`; copy prewarmed views; run `config:cache`, fail-closed `route:cache`, and
    `event:cache` pre-fork (opt-out `phpConfigCache: false`). Non-web queue/Horizon/scheduler
    processes execute their explicit command directly. Standalone non-Laravel RoadRunner skips all
    `artisan` steps.
  - **Cgroup sizer & decoupled `memory_limit`:** Formula `max(1, min(ceil(cpu_quota) * cpu_multiplier, floor((mem_limit - reserve_mb) / per_worker_mb)))`
    with `opcache.enable_cli=1` on `swoole`/`roadrunner`, RoadRunner per-worker OPcache SHM in
    `per_worker_mb=128` (`reserve_mb=96`), independent `memory_limit` (default `256M`, overridable
    via `phpMemoryLimitMb`) with worst-case overcommit warning, and boot-time resolved-worker log.
  - **Secret-store provisioning:** Auto-generate Symfony `APP_SECRET` and WordPress 8 auth
    keys/salts + DB credentials (`DB_HOST`/`DB_NAME`/`DB_USER`/`DB_PASSWORD`) on first deploy.
  - **Per-target capability matrix (Server vs ECS Fargate vs Cloud Run vs ACA):** Map `/tmp`
    mechanism (tmpfs `0700` vs ephemeral bind vs emptyDir), max `SIGTERM` grace period (`120s` ECS,
    `~10s` Cloud Run), `cap_drop`/`read_only`, and persistent volumes — failing closed in `design`
    when a target cannot satisfy app storage (e.g. WordPress uploads on Cloud Run without object
    storage) and bounding `phpRequestTimeoutSeconds` / `drainSeconds` against the target's max grace.
  - **Ingress & drain:** `kamal-proxy --forward-headers`, `--health-check-path` routed through app,
    `--deploy-timeout` covering boot warmup, `stop_grace_period >= deploy.drainSeconds + requestDrainBuffer`,
    and `OCTANE_SERVER`/`OCTANE_HTTPS=true`.

- **FR-8305 (Hardened Dockerfiles for All 4 Runtimes in `@opscrew/iac-templates`):**
  - All Octane images require **`ext-pcntl` + `ext-posix`** and share the Wave 2 drain-gate spike
    (`T8303b`) + direct-exec fallback contracts (`frankenphp run` with `APP_BASE_PATH`/`LARAVEL_OCTANE`/
    worker script env; `swoole-server <state-file-path>`; `rr serve`).
  - **`frankenphp-octane`:** Debian `dunglas/frankenphp`, `FRANKENPHP_SEAL`, `which frankenphp`,
    started with `frankenphp run` and Octane's Caddyfile with Caddy's admin API off (`admin off`),
    auto `num_threads >= workers`, no Octane state file (lead, 2026-12-16; plan.md "Octane start
    command").
  - **`swoole`:** SHA-256-verified pinned `swoole` (`--enable-swoole-curl`) / `openswoole`
    (`--enable-hook-curl`), `opcache.enable_cli=1`, matching runtime shared libs, zero compilers,
    `OCTANE_SWOOLE_MAX_WAIT_TIME` (pinned Octane default `60`, non-mutating `adapt` patch),
    `--task-workers=0`, per-extension `HOOK_ALL` + curl smoke test.
  - **`roadrunner`:** pinned static `rr`, `opcache.enable_cli=1`, `opcache.memory_consumption=64`,
    build-time generated `version: "3"` `.rr.yaml` when absent, pinned RPC `6001` (≠ `8080`),
    shared SecOps validator in both modes (allow-listing Octane's `http.static.*`/`logs.*`),
    `endure.grace_period` pinned to `rr >= v2023`, warning-level `spiral/roadrunner-worker` v3 table.
  - **`php-fpm`:** delete/replace `zz-docker.conf`, `pm = static` + `${OPSCREW_FPM_MAX_CHILDREN}`,
    `nginx -e /dev/stderr -g 'daemon off;'`, `tini` + POSIX `kill -0` bounded-wait ordered
    `nginx`→`php-fpm` `SIGQUIT` supervisor, `phpRequestTimeoutSeconds` decoupled from 30s drain,
    `set_real_ip_from` covering **both** Caddy and `kamal-proxy` subnets (or cloud LB CIDRs) +
    `real_ip_recursive on`, internal loopback `/__fpm_ping`, Symfony (`APP_CACHE_DIR`/`APP_LOG_DIR`,
    `APP_SECRET`, optional build-time warmup), WordPress/Bedrock (`wp-config.php` with `WP_HOME`/
    `WP_SITEURL`/`FORCE_SSL_ADMIN`/`DISALLOW_FILE_MODS`/`DISABLE_WP_CRON`/8 salts/DB creds, classic
    `.` deny list for `composer.json`/`vendor/`/`*.sql`/`*.log`/`readme.html`, uploads no-PHP).

- **FR-8306 (SecOps Static & Image-Layer Checks in `@opscrew/secops`):**
  - Single shared static validator (`T8304e`, blocking `T8305`–`T8308`) + image-layer checks
    (`T8304h`, running with each renderer's Wave 2 smoke tests), plus warning on `env()` outside
    `config/` in Laravel apps.

- **FR-8307 (Agents Wiring & Documentation):**
  - `design` plan-diff proposals, managed-cloud target capability refusals, `own-dockerfile` strip
    diffs, worst-case `memory_limit` overcommit warnings, non-mutating `adapt` patches, and
    `docs/guide/php-runtimes.md` linked from `docs/guide/builders.md` & `docs/guide/index.md`.

## Success Criteria

- **SC-8301:** Byte-identical regression test proves existing PHP/Laravel plans without
  `phpRuntime` AND with `phpRuntime: "frankenphp"` render identically on both `railpack` and
  `dockerfile`.
- **SC-8302:** Fixture apps (Laravel 10/11/12 + queue/Horizon/scheduler, Symfony, WordPress classic
  & Bedrock, plain PHP, standalone non-Laravel RoadRunner) pass offline unit tests AND
  `OPSCREW_DOCKER_TESTS=1` smoke tests on native `amd64` + `arm64` runners (`--network=none`,
  `uid 10001`, `cap_drop: ALL`, `read_only: true`, `nginx -e /dev/stderr`, `ext-pcntl`,
  `opcache.enable_cli=1`, runtime Blade compilation in `/tmp/laravel/views`, per-extension
  `HOOK_ALL` + curl, HTTP 200 on `:8080`, in-flight `SIGTERM` drain exit `0`, non-web passthrough).
- **SC-8303:** Zero secrets enter generated Dockerfiles, Compose files, image layers, `auth.json`,
  or build args (verified by Wave 2 image-layer SecOps checks, Constitution IV).
