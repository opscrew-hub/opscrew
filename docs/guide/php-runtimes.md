# PHP runtimes: FrankenPHP, Laravel Octane and PHP-FPM

A PHP app can be served in more than one way. By default OpsCrew builds it with
[Railpack](https://railpack.com/) and serves it with [FrankenPHP](https://frankenphp.dev/), as
[How OpsCrew builds your app's image](builders.md) describes. This page is about the other
runtimes: you choose one, and OpsCrew writes a Dockerfile for it, sizes its workers to the
container and drains its requests on a deploy.

## The runtimes

`app.build.phpRuntime` in `opscrew/plan.yaml` names the runtime.

| `phpRuntime` | What serves the app | Apps | Built by |
|---|---|---|---|
| left out, or `frankenphp` | FrankenPHP, without worker mode | any PHP app | Railpack |
| `frankenphp-octane` | FrankenPHP in worker mode with [Laravel Octane](https://laravel.com/docs/octane) | [Laravel](https://laravel.com/) | OpsCrew's Dockerfile |
| `php-fpm` | [PHP-FPM](https://www.php.net/manual/en/install.fpm.php) behind [nginx](https://nginx.org/), in one container | Laravel, [Symfony](https://symfony.com/), [WordPress](https://wordpress.org/), plain PHP | OpsCrew's Dockerfile |

How they differ:

- **Standard FrankenPHP** is what you get without doing anything. Nothing on this page changes it:
  a plan without `phpRuntime` is built and served exactly as before.
- **`frankenphp-octane`** serves a Laravel app with Octane's workers, which keep the app booted
  between requests. The app must install `laravel/octane`. A worker is replaced after 500
  requests unless you set `phpMaxRequests`.
- **`php-fpm`** runs each request on its own, with nothing of the app kept between requests, so
  it serves any PHP app. It is the runtime with OpsCrew's Symfony and WordPress support (below).

**Not available in this release:** `swoole` (Laravel Octane on Swoole or OpenSwoole) and
`roadrunner`. OpsCrew refuses both values until their tests pass on amd64 and arm64; see
[Swoole and RoadRunner](#swoole-and-roadrunner).

## Choosing a runtime

OpsCrew never switches the runtime by itself. When it sees an app that one of the runtimes fits,
`npx opscrew design` says so and shows the command and the lines `opscrew/plan.yaml` would
change: Octane on FrankenPHP for a Laravel app whose Octane is set to FrankenPHP, and PHP-FPM for
a WordPress site or a Symfony app. To choose one:

```bash
npx opscrew design --set build.phpRuntime=php-fpm
npx opscrew adapt       # writes the Dockerfile and .dockerignore in its pull request
npx opscrew provision   # updates the deploy
```

Design sets the builder to `generated-dockerfile` (OpsCrew's Dockerfile), records the PHP version
as `app.build.phpVersion`, and lists what changed in the plan. It refuses, and writes nothing,
when the runtime can't serve the app; the message says which runtime can.

Design reads the PHP settings from three places, and the first that sets a field wins:

1. `--set build.<setting>=<value>` on `npx opscrew design`;
2. `app.build` in [`opscrew/declared.yaml`](declared-app.md);
3. `app.build` in `opscrew/plan.yaml`, as an earlier design or your own edit left it.

**With your own Dockerfile** (`builder: own-dockerfile`), OpsCrew never rewrites the Dockerfile
or its entrypoint. `phpRuntime` is allowed there. Every other setting on this page is left out of
the plan, and design lists the ones you gave: make those changes in your Dockerfile.

## What OpsCrew's PHP images have in common

- **A non-root user.** The app runs as user 10001 on port 8080, under
  [tini](https://github.com/krallin/tini). The app's files in the image belong to root, so the
  app can't change its own code.
- **Caches in `/tmp`.** On a server, `/tmp` is in memory and only the app's user can open it.
  Laravel's config, route and event caches and its compiled views go to `/tmp/laravel/`, Symfony's
  cache and logs to `/tmp/symfony/`. A Laravel app's `storage/` folders are made for the app's
  user.
- **The PHP version** is 8.2, 8.3, 8.4 or 8.5. OpsCrew takes `config.platform.php` from
  `composer.json` when it is set, else the newest of those that `require.php` and `composer.lock`
  allow. Set `app.build.phpVersion` to choose another; design warns when it differs from what the
  Composer files ask for.
- **Pinned PHP extensions.** The image gets the extensions the app's Composer packages require in
  production, each at a pinned version. Design refuses an extension OpsCrew has no pin for and
  says how to go on (see [Troubleshooting](#troubleshooting)).
- **Composer and the front end.** The build installs the app's packages with `--no-dev`, dumps an
  optimized autoloader, and runs the app's `post-autoload-dump` scripts with no database, cache
  store or session to reach. An app with a `build` script in `package.json` gets its front end
  built with npm, pnpm or Yarn; a front end that uses another package manager is refused.
- **A check before the image is used.** OpsCrew checks the files it renders. A serious finding
  refuses the image with the reason; a lesser one is shown as a warning by `npx opscrew adapt`.

## Settings

All of these are optional fields of `app.build`. The first seven can be given as
`npx opscrew design --set build.<setting>=<value>`; set the others in `opscrew/declared.yaml` or
`opscrew/plan.yaml`.

| Setting | What it sets | Values | When left out |
|---|---|---|---|
| `phpRuntime` | the runtime | `frankenphp`, `frankenphp-octane`, `php-fpm` | `frankenphp` |
| `phpSwooleExtension` | Swoole's extension (only with `swoole`) | `swoole`, `openswoole` | |
| `phpWorkers` | web workers (PHP-FPM's `pm.max_children`) | 1 to 256 | sized at start |
| `phpTaskWorkers` | Octane's task workers (only with `swoole`) | 0 to 256 | 0 |
| `phpMaxRequests` | requests a worker serves before it is replaced | 1 to 1,000,000 | the runtime's own |
| `phpMemoryLimitMb` | PHP's `memory_limit`, in MB | 32 to 16384 | 256 |
| `phpRequestTimeoutSeconds` | the longest a request may run | 1 to 3600 | 60 |
| `phpVersion` | the image's PHP version | `8.2`, `8.3`, `8.4`, `8.5` | from Composer's files |
| `phpWorkerMemoryMb` | memory the sizer budgets per worker, in MB | 32 to 16384 | the runtime's own |
| `phpConfigCache` | Laravel's caches at start; `false` skips them | `true`, `false` | `true` |
| `phpSkipPostAutoloadScripts` | `true` skips the app's `post-autoload-dump` scripts | `true`, `false` | `false` |
| `phpAuthoritativeAutoload` | `true` adds `--classmap-authoritative` to the autoloader | `true`, `false` | `false` |
| `phpSymfonyBuildWarmup` | `true` also warms Symfony's cache in the build | `true`, `false` | `false` |

`phpConfigCache` is only for Laravel and `phpSymfonyBuildWarmup` only for Symfony; design refuses
them on another app. Every setting but `phpRuntime` needs a runtime OpsCrew writes the Dockerfile
for, so design refuses them with standard FrankenPHP. The plan's hash covers all of them.

## Workers and memory

OpsCrew does not fix the number of workers in the image. When the container starts, its
entrypoint reads the container's CPU and memory limits and works the count out:

```text
workers = the smaller of  CPUs (rounded up) × workers per CPU
                     and  (memory − reserve) ÷ memory per worker
```

The result is at least 1 and at most 256.

| Runtime | Workers per CPU | Reserve | Memory per worker |
|---|---|---|---|
| `php-fpm` | 4 | 224 MiB | 80 MiB |
| `frankenphp-octane` | 2 | 256 MiB | 96 MiB |

The reserve is for the server process, the shared OPcache and the system. Where the container has
no limit of its own, the sizer uses 2 CPUs and 512 MiB. A PHP-FPM app in a container with 2 CPUs
and 1024 MiB gets 8 workers: the CPUs allow 8, the memory 10.

The first lines of the app's log show the result and where each figure came from:

```text
opscrew: PHP workers: 8, sized by min(2 x 4, (1024 - 224) / 80); container: CPU 2 (cgroup v2), memory 1024 MiB (cgroup v2); memory_limit 256M
```

To change it:

- `phpWorkers` sets the count yourself, and the sizer no longer works one out.
- `phpWorkerMemoryMb` changes the memory per worker in the formula. Raise it for an app whose
  requests use a lot of memory, and the sizer starts fewer workers.
- `app.memoryMb` in `opscrew/plan.yaml` gives the container more memory.

These reach the container as environment variables, which the entrypoint reads at start.

### `memory_limit` and the note about memory

PHP's `memory_limit` is separate from the sizer's budget per worker. It is the most one request
may use, 256 MB unless you set `phpMemoryLimitMb`, while the budget is what a worker is expected
to use.

So the workers multiplied by `memory_limit` is often more than the container has. The example
above gives 8 × 256 = 2048 MiB against 1024 MiB. Design then prints "A note on PHP's memory" with
those figures, and the container's log has a matching `opscrew: warning:` line. Requests rarely
come near `memory_limit`, so this is common and usually fine. If the app does run out of memory,
lower `phpWorkers` or `phpMemoryLimitMb`, or give the app more memory.

## Request timeouts and deploys

A request may run for `phpRequestTimeoutSeconds`, 60 seconds unless you set it. The runtime ends
a longer one. On PHP-FPM, a request's body and an uploaded file may be up to 8 MB.

On a server, the timeout also decides how a deploy treats the old copy of the app:

- The old copy gets the request timeout, or `deploy.drainSeconds` when that is longer, to finish
  the requests it already has.
- Docker then waits 10 seconds more before it kills the container. In that time PHP-FPM's
  supervisor stops nginx first, then PHP-FPM.
- A new copy has 120 seconds to pass its health check, twice what other apps get, because the
  entrypoint builds the framework's caches before the server starts.

See [Deploys without downtime](zero-downtime.md) for the switch itself. On AWS, Azure and Google
Cloud the platform bounds the timeout; see [Managed clouds](#managed-clouds).

## Laravel

Both `frankenphp-octane` and `php-fpm` serve a Laravel app. Its production settings and its
`APP_KEY` are as described under
[Production settings](builders.md#production-settings-for-rails-laravel-symfony-and-wordpress).

- **Caches at start.** Before the server starts, the entrypoint runs `php artisan config:cache`,
  `route:cache` and `event:cache`. If one fails, the container stops and the log says which. Fix
  what it reports, or set `phpConfigCache: false` to start without the caches.
- **`env()` outside `config/`.** Once the configuration is cached, `env()` returns null
  everywhere but in `config/` files. OpsCrew warns about each file that calls it elsewhere.
- **Views** are compiled in the build and copied into `/tmp/laravel/views` at start. With
  `phpSkipPostAutoloadScripts: true` the app's packages are not discovered in the build, so the
  views compile when they are first served.
- **Trusted proxies.** Requests reach the app through OpsCrew's proxies. OpsCrew warns when the
  app's trusted proxies are not the private ranges those proxies use, and names the line to set.
- **Workers, Horizon, the scheduler and the release command** run from the same image. They get
  the same checks and environment and run their own command, without the web server's steps.
- **Octane.** OpsCrew starts FrankenPHP itself rather than through `php artisan octane:start`, so
  a request in flight when the container stops is allowed to finish. The app needs no
  `public/frankenphp-worker.php`; the build adds Octane's own when there is none. The build fails
  with a plain message when `laravel/octane` is not in `composer.json`.

## Symfony

`php-fpm` serves a Symfony app in production mode.

- **`APP_ENV=prod` comes from the image.** The build runs `composer dump-env prod --empty`, which
  writes `.env.local.php` holding only `APP_ENV=prod`. No `.env` file is in the build, so every
  other value comes from the container's environment. The container refuses to start when
  `APP_ENV` is set to anything but `prod`.
- **`APP_SECRET`** is generated by OpsCrew on the first deploy and kept as the other generated
  keys are. Without it the container stops and says so. `npx opscrew rotate app:APP_SECRET` makes
  a new one, which logs your users out (see [Rotating credentials](credential-rotation.md)).
- **`DEFAULT_URI`**, which Symfony's router reads, is the app's address: its domain over HTTPS,
  else the server's address.
- **The cache** is in `/tmp/symfony/cache`. The entrypoint runs `cache:warmup --env=prod` before
  the server starts; if it fails, the container stops and the log shows why.
- **Assets.** The build runs `assets:install`. For an app with AssetMapper it also runs
  `importmap:install` (when the app has an `importmap.php`), `tailwind:build` (with the Tailwind
  bundle) and `asset-map:compile`.
- **`phpSkipPostAutoloadScripts: true`** skips all of those steps along with the Composer scripts:
  `assets:install`, `importmap:install`, `tailwind:build` and `asset-map:compile`. An AssetMapper
  app's assets are then not built.
- **Tailwind on Alpine.** The PHP-FPM image is Alpine. Design refuses a Tailwind bundle set to a
  version below 4, or with its own `binary`, because those executables need glibc. Set
  `binary_version` to a v4 release, or build with your own Dockerfile.

### Warming the cache in the build

`phpSymfonyBuildWarmup: true` also runs `cache:warmup` in the build. The entrypoint copies that
cache into place before its own warm-up, which then has less to do.

The build has none of the container's environment. It sets only a stand-in `DEFAULT_URI`, and the
real one is read when the app runs. So every `%env()%` value your container resolves when it is
compiled, not when a request runs, must be available in the build. OpsCrew covers `DEFAULT_URI`
only. If your app needs another one at compile time, the build's warm-up fails: leave
`phpSymfonyBuildWarmup` off, and the cache is warmed at start, where the environment is complete.

## WordPress and Bedrock

`php-fpm` serves a WordPress site in three layouts:

- **classic:** WordPress's own files in the app's folder;
- **[Bedrock](https://roots.io/bedrock/):** served from `web/`, WordPress in `web/wp/`;
- **installed with Composer under `public/`**, with a `public/wp-config.php`.

### The database is MySQL

WordPress runs only on MySQL or MariaDB. `npx opscrew analyze` plans a MySQL database for the site
when it finds neither, and says so when it found PostgreSQL instead. Design refuses a WordPress
plan whose database is PostgreSQL. `DB_HOST`, `DB_NAME`, `DB_USER` and `DB_PASSWORD` are filled
from the database OpsCrew runs (see [Databases](databases.md)).

### Settings come from the environment

- A classic site **without** a `wp-config.php` gets OpsCrew's. It reads the database login, the 8
  keys and salts and `WP_HOME` from the container's environment, so none of them is in the image.
- Bedrock's own settings already read them from the environment.
- A site's **own** `wp-config.php` stays as it is, and must read its settings from the
  environment itself. OpsCrew warns about what it leaves out.

`WP_HOME` is the site's address: its domain over HTTPS, else the server's address. For Bedrock
the image sets `WP_SITEURL` to `WP_HOME` followed by `/wp`.

### The site can't change its own files

The image never changes while it runs, and each deploy starts from a new one. OpsCrew's
`wp-config.php` sets `DISALLOW_FILE_MODS`, so the admin offers no plugin, theme or core installs
or updates and no file editor. Add and update plugins and themes in the repository and deploy.
When your own `wp-config.php` doesn't set it, OpsCrew warns that those updates would fail.

An `.htaccess` file has no effect, because nginx never reads one. OpsCrew warns when the site has
one.

### Uploads

The uploads folder is the one folder WordPress writes to, and the one OpsCrew keeps between
deploys: `wp-content/uploads` for a classic site, `web/app/uploads` for Bedrock, and the folder
the site's `composer.json` names for the Composer layout (see
[The app's kept folder](components.md#the-apps-kept-folder)). nginx never runs a PHP file from it.
An upload may be up to 8 MB.

### WP-Cron runs on a schedule

The image sets `DISABLE_WP_CRON=true`, and design adds a cron job named `wp-cron` that runs
`wp-cron.php` every 5 minutes (see [Workers and cron jobs](workers-and-cron.md#cron-jobs)).
Scheduled posts and WordPress's other tasks then no longer depend on a visitor loading a page.

OpsCrew's `wp-config.php` and Bedrock's settings honour that variable. A site's own
`wp-config.php` may not: design then warns that WP-Cron also runs on page loads, and
`npx opscrew adapt` proposes the line to add. It never edits the file itself:

```php
define('DISABLE_WP_CRON', getenv('DISABLE_WP_CRON') === 'true');
```

### What nginx never serves

- `wp-config.php` and its backups, such as `wp-config.php.bak`;
- database dumps (`.sql`, also compressed) and `.log` files;
- `readme.html`, which names WordPress's version;
- the install pages, `wp-admin/install.php` and `wp-admin/setup-config.php`;
- dotfiles, Composer's files, and PHP files under `vendor/`.

### Finishing the install

On a new site whose database has no WordPress yet, anyone who reached the install page could
install it and take the admin account. That is why nginx refuses the page. Install WordPress from
your terminal instead, once the app is deployed and running:

```bash
npx opscrew wordpress install --admin-user ana --admin-email ana@example.com
npx opscrew wordpress install --admin-user ana --admin-email ana@example.com --title "Example"
```

- It runs WordPress's own installer through PHP's command line in the app's running container.
  Nothing goes through the browser.
- **It runs on a server target only**, a server OpsCrew created or one of your own, and only for
  an app built with OpsCrew's PHP-FPM image.
- **It asks for your approval every time,** in an interactive terminal. The plan it shows names
  the site, the admin and the exact container, and the approval works once. A script can't
  approve it.
- The admin gets a new random password. OpsCrew shows it once after the install and keeps it on
  your computer, as `wordpressAdmin` in the generated values file
  (`~/.opscrew/projects/<project>/generated_values.json` for prod). Never paste it where others
  can read it.
- A site that is already installed is reported and left as it is.
- `--title` defaults to the app's name. `--env <name>` chooses another
  [environment](environments.md).

It refuses, and changes nothing, when the app isn't running, a deploy is in progress, or the app
has more than one running copy.

### Signing in

- A classic site: `/wp-login.php`.
- Bedrock: `/wp/wp-login.php`. `/wp-login.php` answers 404 there, since WordPress lives in
  `web/wp/`; `/wp-admin` redirects to the right place.

The install command prints the address to sign in at.

**When your domain is on Cloudflare,** OpsCrew's rule that
[blocks probes for secrets and admin panels](cloudflare.md#the-rules-opscrew-keeps-in-your-zone)
also matches `/wp-admin` and `/wp-login.php`, so Cloudflare blocks the sign-in before it reaches
your server. The rule is on while `security.wafCustomRules` is `true` in `opscrew/plan.yaml`,
which is the default. OpsCrew's other edge providers block the same paths.

### `xmlrpc.php`

nginx serves `xmlrpc.php`, because Jetpack and WordPress's mobile apps use it. To close it:

- the block rule above already matches `/xmlrpc.php` while it is on;
- or add a rule of your own for that path in your Cloudflare zone. OpsCrew never changes a rule
  it did not create.

## Swoole and RoadRunner

`swoole` and `roadrunner` are not available in this release. `--set build.phpRuntime=swoole` is
refused with:

```text
"swoole" is not available in this release yet: its smoke tests have not passed on amd64 and arm64
```

A Laravel app whose Octane is set to Swoole or RoadRunner is still deployed. Design says that
Railpack serves it with FrankenPHP, without Octane, until then. `phpSwooleExtension` and
`phpTaskWorkers` are only for `swoole`, so they are refused too.

One thing to know before Swoole arrives. Octane on Swoole serves the files in `public/` from the
same PHP workers that serve requests, so a page with many assets can keep every worker busy with
files. Swoole can serve them itself when `swoole.options` in the app's `config/octane.php` sets
`enable_static_handler` and `document_root`. OpsCrew sets neither, and the app's own
`swoole.options` win over the options OpsCrew sets.

## Managed clouds

On AWS, Azure and Google Cloud, OpsCrew applies the PHP settings on one kind of compute each:

| Cloud | Compute | To move a design there | Time to finish requests when a container stops |
|---|---|---|---|
| [AWS](aws.md) | ECS Fargate | `--set compute.service=ecs-fargate` | 120 seconds |
| [Azure](azure.md) | Container Apps | `--set compute=container-apps` | 30 seconds |
| [Google Cloud](gcp.md) | Cloud Run | `--set compute=cloud-run` | 10 seconds after requests in progress are given time to finish |

Design refuses a PHP setting on any other compute, and writes nothing.

**Settings come from `--set` and `opscrew/declared.yaml` only.** A managed design does not read
the PHP fields of an earlier `opscrew/plan.yaml`. When one of them is not kept, design says so and
names where to set it.

### Files and SQLite

A container's own files are gone when it stops, and OpsCrew does not mount the cloud's file share
(Amazon EFS, Azure Files) yet; Cloud Run has none. So design refuses:

- an app that keeps its data in SQLite. Move it to a managed MySQL or PostgreSQL database;
- an app that keeps files or uploads on local disk and uses no object storage. A WordPress site
  is one, because its uploads are on local disk. Move the files to object storage (see
  [Object storage](object-storage.md)).

In both cases the other way out is a server target, chosen in `npx opscrew interview`.

### Request timeouts

- **ECS Fargate and Container Apps** bound `phpRequestTimeoutSeconds` by the time a stopping
  container gets: 120 and 30 seconds. A longer request would be cut off whenever the app is
  replaced or scaled in, so design refuses a higher value.
- **Cloud Run** bounds it by the service's request timeout, 300 seconds, not by its 10 seconds:
  Cloud Run lets requests already in progress finish before it stops the container.
- **The 60-second default is lowered where it doesn't fit.** On Container Apps a request may run
  30 seconds, or 28 with PHP-FPM, whose supervisor needs 2 seconds to stop nginx and PHP-FPM in
  order. Design prints the figure and how to choose another.
- **PHP-FPM with your own timeout** on ECS Fargate or Container Apps gets a warning when the
  timeout plus those 2 seconds is more than the container gets. Lower it to the figure the
  warning gives to avoid a cut-off request.

### Symfony's `DEFAULT_URI`

- **With a domain,** OpsCrew sets `DEFAULT_URI` to `https://<domain>` and `APP_ENV` to `prod`.
- **Without a domain, you supply it.** The service's URL is known only once it runs, so design
  warns. Give the app a domain in `npx opscrew interview` and run design again. Or, on AWS and
  Google Cloud, after the first deploy: set `secret: true` on `DEFAULT_URI` in `app.env` of
  `opscrew/plan.yaml`, set `DEFAULT_URI` to the URL in the environment you run
  `npx opscrew provision` from, and run it again. On Azure the domain is the only way.

## Troubleshooting

Look at the app's log first: `npx opscrew logs` (see [Logs and status](logs-and-status.md)).
Lines from OpsCrew's entrypoint start with `opscrew:`.

### Design refuses

| Message | What to do |
|---|---|
| `"swoole" is not available in this release yet` | Choose `frankenphp`, `frankenphp-octane` or `php-fpm`. |
| `--set build.… names no build setting opscrew design takes` | Only the first seven settings take `--set`. Set the others in `opscrew/declared.yaml`. |
| `… is "frankenphp-octane", which serves only a Laravel app` | Choose the runtime the message names, usually `php-fpm`. |
| `… only for a PHP runtime OpsCrew writes the Dockerfile for` | Choose a runtime with `--set build.phpRuntime=…`, or remove the setting. |
| `You chose builder …, but phpRuntime … runs only in the Dockerfile OpsCrew writes` | Set `app.build.builder` to `generated-dockerfile`, or remove `phpRuntime`. |
| `OpsCrew can't build the image … needs on PHP …` | An extension has no pin. Ask for it in an issue naming the extension and PHP version. Meanwhile build with your own Dockerfile, or remove the extension from `composer.json`. |
| `The app's PHP constraint … allows none of the PHP versions OpsCrew builds` | Raise it in `composer.json`, for example to `^8.2`, and run `composer update`. |
| `WordPress runs only on MySQL or MariaDB` | Run `npx opscrew analyze` again, which plans MySQL, then design. |
| `… is not offered for this app` (a managed cloud) | The message gives the reason and the way out; see [Managed clouds](#managed-clouds). |

### The container doesn't start

| In the log | What to do |
|---|---|
| `APP_KEY is not set` or `APP_SECRET is not set` | OpsCrew generates it on the first deploy. To make a new one, run `npx opscrew rotate app:APP_KEY` (or `app:APP_SECRET`). |
| `APP_ENV must be unset or prod` | Remove `APP_ENV` from the Symfony app's settings. |
| `php artisan config:cache failed` (or `route:cache`, `event:cache`) | Fix the error above that line, or set `phpConfigCache: false`. |
| `php bin/console cache:warmup failed` | Fix the error above that line. |
| `php-fpm did not open /tmp/php-fpm.sock within 30 seconds` | PHP-FPM's own errors are above that line. |
| `phpRuntime "frankenphp-octane" needs laravel/octane` (in the build) | Run `composer require laravel/octane` and commit. |

### It runs, but something is off

- **The app runs out of memory.** Read the `opscrew: PHP workers:` line, then see
  [Workers and memory](#workers-and-memory).
- **A long request is cut off.** Raise `phpRequestTimeoutSeconds`.
- **`nginx did not stop within … seconds of the stop signal, so it is killed`** (or `php-fpm`).
  It was still busy when the container's time to stop ran out. On a managed cloud, lower
  `phpRequestTimeoutSeconds` as design's warning says.
- **A large upload is refused.** PHP-FPM's limit is 8 MB for a request and for a file.
- **A Laravel setting is empty in production.** The code calls `env()` outside `config/`; see
  [Laravel](#laravel).
- **The WordPress admin offers no updates.** That is intended; see
  [The site can't change its own files](#the-site-cant-change-its-own-files).
- **The WordPress sign-in is blocked on your domain.** See [Signing in](#signing-in).
- **Redirects from `.htaccess` don't happen.** nginx ignores the file.
