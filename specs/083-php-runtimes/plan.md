# Implementation Plan: Native PHP & Laravel Runtimes (083)

**Feature:** `083` · **Target:** `0.2.18` (Wave 1 + shared base + `php-fpm` & `frankenphp-octane`; `swoole` & `roadrunner` ship in `0.2.18` only if `T8307`/`T8308` pass native `amd64` + `arm64` smoke tests before the `0.2.18` cut, otherwise gated off via `ENABLED_PHP_RUNTIMES` until `0.2.19`)

## Architecture

1. **Wave 1 — Detection, Schema, Feature Gate & Native CI Matrix (`@opscrew/detect`, `@opscrew/plan-schema`, `.github/workflows/`):**
   - `T8301` Confirm/add `symfony` & `wordpress` (classic + Bedrock) frameworks, Octane/Swoole/RoadRunner
     detection, `TrustProxies` (Laravel 11+ & ≤10), and deterministic PHP version derivation.
   - `T8302a` Add `ENABLED_PHP_RUNTIMES` release gate + all `php*` schema fields; regenerate JSON schemas.
   - `T8302b` *(depends on T8301)* Validation matrix + 3-column `own-dockerfile` hard-error enforcement
     (Constitution I) + policy-level plan-hash binding.
   - `T8302c` Add native `amd64` + `arm64` GitHub Actions runners for the PHP runtime smoke matrix
     (needed up front for the `0.2.18` Swoole/RoadRunner release gate).

2. **Wave 2 — Pins, Drain-Gate Spike, Shared Base/Validators, Target Matrix & Runtime Renderers (`@opscrew/iac-templates`, `@opscrew/secops`, `@opscrew/core`, `@opscrew/agents`):**
   - `T8303a` Pin multi-arch digests, explicit versions for all `install-php-extensions` extensions,
     PECL tarball SHA-256 checksums, and curl-hook configure flags in `pins.ts` + `update-pins.mjs`.
   - `T8303b` **Octane `SIGTERM` drain-gate spike** validating `tini → octane:start → server`
     (with `ext-pcntl`) vs direct-exec fallbacks (`frankenphp run` / `swoole-server` / `rr serve`)
     before implementing `T8305`/`T8307`/`T8308`.
   - Shared foundation: `T8304a` (build stage + post-secret `post-autoload-dump` + `CACHE_DRIVER=array`
     + `/app/.laravel-views-prewarm`), `T8304b` (cgroup sizer + `opcache.enable_cli=1` + RoadRunner
     per-worker OPcache + decoupled `memory_limit` + boot-time worker log), `T8304c` (POSIX
     entrypoint + `/tmp/laravel/octane-server-state.json` + fail-closed `route:cache` + non-web
     queue/Horizon/scheduler passthrough fixtures), `T8304d` (server-target `kamal-proxy
     --forward-headers`/`--health-check-path`/`--deploy-timeout`/`--drain-timeout` + SC-8301
     byte-identical test on both `railpack` and `dockerfile`), `T8304e` *(blocks T8305–T8308)*
     (single shared static SecOps validator), `T8304f` (secret-store auto-generation for Symfony
     `APP_SECRET` and WordPress 8 salts + DB creds), `T8304g` (managed-cloud capability matrix for
     ECS Fargate / Cloud Run / ACA + fail-closed `design` refusals + `phpRequestTimeoutSeconds`
     target-grace bounding), `T8304h` (image-layer SecOps checks run with every Wave 2 smoke test).
   - Renderers: `T8305` (`frankenphp-octane`), `T8306a` (`php-fpm` core), `T8306b` (`php-fpm` Symfony),
     `T8306c` (`php-fpm` WordPress classic & Bedrock), `T8307` (`swoole`/`openswoole`), `T8308`
     (`roadrunner`).

3. **Wave 3 — Agents Wiring & Documentation (`@opscrew/agents`, `docs/guide/`):**
   - `T8309` Agents wiring (`analyze`, `design` plan-diff / target refusals / `own-dockerfile` strip
     diff / overcommit warnings, non-mutating `adapt` patches, `--set` flags).
   - `T8310` User guide `docs/guide/php-runtimes.md` linked from `docs/guide/builders.md` and
     `docs/guide/index.md`.

## Lead decisions during the build (2026-12-16)

- **The gate (T8302a):** `ENABLED_PHP_RUNTIMES` lives in `packages/plan-schema/src/php-runtime.ts`
  next to `PHP_RUNTIMES` and `PhpRuntimeSchema`, all exported from the package root. `frankenphp`
  is a `phpRuntime` value meaning the same as leaving the field out (SC-8301). The JSON schemas
  list only the enabled runtimes; turning `swoole` or `roadrunner` on means adding it to the gate
  and regenerating the schemas.
- **No zod defaults for the `php*` fields:** the spec's defaults (`phpMemoryLimitMb` 256,
  `phpRequestTimeoutSeconds` 60, `phpConfigCache` true, `phpTaskWorkers` 0) are documented in the
  schema descriptions and applied by the renderers (`T8304b`, `T8304c`). A zod `.default()` would
  add them to every app's build, Node apps included, and break SC-8301's byte-identical output and
  `T8302b`'s `own-dockerfile` hard error.
- **Bounds the spec left open:** `phpWorkers` and `phpTaskWorkers` up to 256 (task workers from
  0), `phpMaxRequests` up to 1,000,000, `phpWorkerMemoryMb` and `phpMemoryLimitMb` 32 to 16384,
  `phpRequestTimeoutSeconds` 1 to 3600.
- **SecOps validator API (T8304e, T8304h):** the renderers call `checkPhpRuntimeConfig` from
  `@opscrew/secops` on their rendered files and refuse output with any `high` finding (`medium` is
  a warning shown to the user); each smoke test also asserts `scanPhpImage` returns no findings.
  `@opscrew/iac-templates` gets `@opscrew/secops` as a devDependency for those tests (no cycle:
  secops does not depend on iac-templates); the lead adds it on the wave branch.
- **Validator interpretations accepted:** a repo-root `./rr` is refused under `roadrunner` (Octane
  runs it ahead of the pinned binary); `pm.status_path` is refused whenever set; TrustProxies,
  `env()` outside `config/`, the WordPress checks and a Caddyfile without `file_server` or
  `php_server` are warnings, since they concern app files OpsCrew does not change.
- **Pins (T8303a):** openswoole is allowed on PHP 8.3–8.5 (its `package.xml` has no maximum and
  upstream CI builds 8.3–8.5); the swoole runtimes stay gated by `ENABLED_PHP_RUNTIMES` until T8307's
  native smoke tests pass. RoadRunner is pinned to the 2025.1.x line, not 3.x: Octane before 2.23.0
  rejects `rr` 3.x by number and offers to download another binary at runtime. igbinary is pinned to
  3.2.17RC1, the first release that supports PHP 8.5 (PECL marks it stable).
- **Request-timeout bound per managed target (T8304g review):** ECS Fargate and Container Apps bound
  `phpRequestTimeoutSeconds` by the stop grace the web task gets (30 s each today). Cloud Run is
  bounded by the service's request timeout, not by its 10 s SIGTERM grace: on a normal shutdown Cloud
  Run lets requests already being processed complete before SIGTERM, so a 10 s cap would cut ordinary
  requests the platform itself lets finish.
- **kamal-proxy timings on server targets (T8304d):**
  - **Deploy timeout:** 120 s for PHP runtimes (`PHP_DEPLOY_TIMEOUT_SECONDS`); other apps keep 60 s. A PHP app's first boot can be slow: opcache, Octane workers and a view prewarm.
  - **Stop grace:** `stop_grace_period` is the drain plus 10 s (`PHP_STOP_BUFFER_SECONDS`; other apps keep plus 5 s). The drain is `max(deploy.drainSeconds, phpRequestTimeoutSeconds ?? 60)`, so the supervisor's ordered shutdown fits inside the grace.
  - **Request timeout:** `--target-timeout` rises from 300 s to `phpRequestTimeoutSeconds` when that is longer, so the proxy never cuts a request the plan allows.
  - **Recreate pause:** stays at 90 s (`MAX_PAUSE_SECONDS`, under Cloudflare's 100 s). A PHP boot slower than that makes held requests time out during a recreate. Rolling deploys are unaffected.
- **Octane start command (T8303b spike):** T8305, T8307 and T8308 start the server directly under tini. They do not use `php artisan octane:start`, which on SIGTERM killed the request in flight on Swoole, OpenSwoole and RoadRunner at once, and on FrankenPHP after Octane's 30 s HTTP timeout, while still exiting 0.
  - **FrankenPHP:** `frankenphp run --config <rendered Octane Caddyfile>`. `CADDY_SERVER_ADMIN_PORT=2019` pins the admin port, so the `--admin-port` flag from T8305's Accept is moot.
  - **Swoole and OpenSwoole:** a boot step writes `/tmp/laravel/octane-server-state.json`, then the entrypoint runs `php vendor/laravel/octane/bin/swoole-server <state file>`. Set `max_wait_time` to the drain seconds, because Octane sets none and Swoole's 3 s default cuts requests. Also set `reload_async => false`, keep Octane's `max_execution_time` watchdog, and keep `stop_grace_period >= max_wait_time + 10 s`. With zero task workers, set `tick => false`.
  - **RoadRunner:** `rr serve -c /app/.rr.yaml`, with a rendered `.rr.yaml` carrying what Octane's flags would set.
    - **Worker count:** the file sets `http.pool.num_workers: ${OPSCREW_PHP_WORKERS}` through rr's environment expansion, not `-o`. That's a lead decision from the T8308 build: T8304e's validator refuses `-o http.pool.*`, and loosening it isn't needed.
    - **An app's own `.rr.yaml`:** OpsCrew's settings are layered over it, keeping its other plugins. A standalone app must bring its own.
  - **Details:** the measured table and the full environment list are in `research.md`, section "T8303b drain-gate spike".
  - **Octane config patch:** in direct mode OpsCrew writes the server options itself, so the `adapt` patch to `config/octane.php` is needed only when the app's own config sets them differently.
- **Caddy admin off for FrankenPHP (T8303b review):** with direct starts, nothing uses Caddy's admin API (OpsCrew restarts containers rather than reloading), so the rendered Caddyfile sets `admin off`. Left on, it could be reached on loopback from the app (an SSRF to `localhost:2019` could `/load` or `/stop`). This supersedes T8304e's rule that the loopback admin stays enabled on 2019; T8305 changes the validator to match.
- **tini without `-g` (T8307 build):** every PHP image runs tini as PID 1 without `-g`. This supersedes the T8304c review's "Accept also" lines asking for `tini -g`.
  - **With `-g`:** tini would send SIGTERM to the whole process group. Swoole's manager and workers, and PHP-FPM's children, would then stop at once instead of draining, which defeats the measured drain.
  - **Without `-g`:** a SIGTERM during a boot step (an `artisan` cache command) ends `sh` with its default action. tini's only child then exits, so tini exits and the container stops. The boot step is killed with the container, and it writes only under `/tmp`.
- **OpenSwoole built with OpenSSL (T8307 build):** OpenSwoole's PECL pin compiles with `--enable-openssl` as well as `--enable-hook-curl`. Without it, TLS streams fail under `HOOK_ALL` while curl's TLS works.

## Lead decisions (T8312, 2026-12-17)

- **`opscrew wordpress install` stays inside the safety model.** It runs WordPress's own
  `wp_install()` through PHP CLI in the app's running container, on the existing single-use
  `remote-exec` approval bound to a hash (the app, environment, container id and image, the
  `wp-load.php` path, title, user and email), as `opscrew start`/`stop`/`restart` (feature 079)
  do. Approval is interactive only, every run; it adds no standing approval and changes no
  approval kind. The fixed script goes through the typed ssh-host adapter, takes the start lock,
  refuses a hold and a replaced container, and gets every value, the generated password included,
  as JSON on standard input. An installed site is reported and left alone.

## Lead decisions (T8313, 2026-12-17)

- **Two contract fields:** two optional, additive fields carry the WordPress fact to edges that have no other input for it:
  - `EdgeRootInput.wordpress?: boolean` (ADR 0038's contract);
  - `wordpress?: boolean` on the managed `renderHcl` input.
  ADR 0038 gets a note on the new field when Wave 3 merges.
- **No plan field:** `plan.yaml` gets no WordPress field. Agents read the fact from `opscrew/architecture.json` (`facts.frameworks`) when they plan and render, through `isWordPressSite(paths)`. That is the smaller change, and it keeps the plan schema unchanged.
- **Cloudflare:** a second shared WAF rule, `opscrew-block-probes-wordpress`, covers a WordPress site's hostnames. The common rule stays byte-identical for every other app. A zone with WordPress sites uses one more custom-rule slot, and slot counting subtracts planned deletes.
- **Docs that describe one probe rule:**
  - T8310 updates the guide pages: Cloudflare, Bunny, Fastly, Gcore and AWS.
  - The lead updates ADR 0014, ADR 0038, `docs/e2e*.md` and `specs/011-shared-cloudflare-zone/` in the Wave 3 branch before it merges.
- **Bunny's module failing `tofu validate` with provider 0.20.3:** this was already on `main`, so it is tracked in #411, outside this feature.

## Lead decisions (T8310, 2026-12-17)

- **`xmlrpc.php` behind an edge:** it stays blocked for a WordPress site, as OpsCrew's probe rule has always blocked it for every app. T8306c's "it stays open by default" holds for the app itself: nginx doesn't deny it, so it is open without an edge. A per-app setting to open it behind the edge is T8315.
- **Private Composer packages:** they were not supported when T8310 merged; T8314 adds them (see its decisions below).
- **The managed PHP matrix's `tmp` field** is removed, since nothing read it. OpsCrew mounts nothing at `/tmp` on a managed compute.

## Lead decisions (T8314, 2026-12-17)

- **The mark:** `buildSecret: true` on an `app.env` entry, accepted only with `secret: true`. It sends the value through the build secrets that already exist (`OPSCREW_BUILD_SECRETS`), so it reaches every image build as a BuildKit secret, never a build argument or the app's environment. A field on `app.build` would have meant changing every per-variable `isBuildValue` caller.
- **Generic, not Composer only:** an own Dockerfile or Railpack takes any secret name with the mark. OpsCrew's own Dockerfile takes only a PHP app's `COMPOSER_AUTH`, the one secret it mounts.
- **Refused, not wired:**
  - on the managed clouds, because their workflows pass no build values today;
  - with Buildpacks, which have no secret mounts;
  - on a hosting account, Cloudflare hosting and GitHub Pages, where no image is built.
- **Design and the mark:** `chooseBuilder` doesn't read the mark. If design picks Buildpacks for such an app, the plan refusal names the cause and the user sets the builder.
- **GitHub's CSV parsing:** `docker/build-push-action` reads `secrets:` as CSV, so a JSON array of three or more strings in a value loses quotes, and the build then fails loudly. This applies to every secret build value. The guide documents it and names the shapes that pass. Rendering `secret-files:` instead is left until a user needs such a value.

## Lead decisions (T8315, 2026-12-17)

- **The setting:** `security.wordpressXmlrpc`, an optional boolean next to `security.wafCustomRules`, off when absent. Design has no `--set` path for security settings, so it is set in `plan.yaml`. On an app that isn't WordPress, design warns that it changes nothing.
- **Cloudflare:** a third shared WAF rule, `opscrew-block-probes-wordpress-xmlrpc`, which blocks the same probe paths without `xmlrpc.php`. A hostname is in exactly one of the three probe rules, and moves between them in one hash-approved plan, deleting first. A zone with such a site uses one more custom-rule slot, three of Free's five. This was chosen over one rule with a two-part expression, which would have meant reworking the rule template and its hostname parsing.
- **Bunny, Fastly, Gcore:** each module gets a `wordpress_xmlrpc` variable, false by default, and a rule variant that drops only `xmlrpc.php`. The vendored module files change for every plan on those edges; the applied rule is identical while the variable is false.
- **CloudFront:** the setting drops `/xmlrpc.php` from a WordPress site's function. `wafCustomRules: false` now turns CloudFront's probe rule off too:
  - behind a load balancer, no function at all, and the estimate counts no Function calls;
  - on `ec2-compose`, the function stays, since it also sets the origin header, with nothing blocked.
- **Contracts** (the lead approved them, as their owner): three optional fields.
  - `EdgeRootInput.wordpressXmlrpc?`;
  - the managed `renderHcl` input's `wordpressXmlrpc?` and `wafCustomRules?` (absent means true).
  - `wafCustomRules?` on the managed `designTarget` and `applyOverrides` inputs too (absent means true), so the AWS provider prices CloudFront without Function calls when the rule is off.
- **The AWS design and `security`:** a re-design keeps the previous AWS plan's `security` settings rather than rebuilding them from defaults (fixed in T8315, test first).
