# How OpsCrew builds your app's image

Your app runs on the server as a container image. OpsCrew builds that image in your repository's
[GitHub Actions](https://github.com/features/actions) on every deploy, with one of four builders, and holds every builder to the same
security baseline. You do not need to write a Dockerfile.

## How OpsCrew chooses

`npx opscrew design` picks the builder and says why in one sentence. It records the choice in
`opscrew/plan.yaml`, under `app.build`, and `npx opscrew status` shows it again later. It goes in
this order:

1. **Your own Dockerfile**, when the repository already has one. OpsCrew uses it as it is.
2. **OpsCrew's Dockerfile**, for the [Node.js](https://nodejs.org/) and [Python](https://www.python.org/) apps it has one for: [Next.js](https://nextjs.org/), Node.js
   servers such as [Express](https://expressjs.com/), [Fastify](https://fastify.dev/), [NestJS](https://nestjs.com/), [Hono](https://hono.dev/) or [Koa](https://koajs.com/), static sites ([Vite](https://vite.dev/), [Astro](https://astro.build/), [Angular](https://angular.dev/),
   [Create React App](https://create-react-app.dev/)), [FastAPI](https://fastapi.tiangolo.com/), [Django](https://www.djangoproject.com/) and [Flask](https://flask.palletsprojects.com/). It works with [npm](https://www.npmjs.com/), [pnpm](https://pnpm.io/) and [Yarn](https://yarnpkg.com/), and with [pip](https://pip.pypa.io/),
   [Poetry](https://python-poetry.org/), [Pipenv](https://pipenv.pypa.io/) and [uv](https://docs.astral.sh/uv/).
3. **[Cloud Native Buildpacks](https://buildpacks.io/)** ([Paketo](https://paketo.io/)), for [Go](https://go.dev/), [Java](https://dev.java/), [.NET](https://dotnet.microsoft.com/) and [Ruby](https://www.ruby-lang.org/), when the pinned Buildpacks
   builder offers the app's runtime version.
4. **[Railpack](https://railpack.com/)** for everything else: [Bun](https://bun.sh/) projects (Railpack builds and runs them with Bun), [Rust](https://www.rust-lang.org/),
   [PHP](https://www.php.net/) ([Laravel](https://laravel.com/) and [plain PHP apps](#a-plain-php-app)), other languages, and Go, Java, .NET or Ruby versions that Buildpacks does not
   offer. Railpack also replaces Buildpacks when the build
   needs a secret value, because Buildpacks has no way to keep one out of the image.

The same project always gets the same builder, and running design again with nothing changed
changes nothing.

A PHP app can also be served by Laravel Octane (on FrankenPHP, Swoole or RoadRunner), by PHP-FPM
behind nginx or by RoadRunner, in an image built from a Dockerfile OpsCrew writes for it. OpsCrew proposes that and never switches by
itself: see [PHP runtimes](php-runtimes.md).

A Python app can also be served by a server you choose (Gunicorn, Uvicorn, Granian, Hypercorn or
Daphne), in an image built from a Dockerfile OpsCrew writes for it. OpsCrew proposes that and
never switches by itself: see [Python runtimes](python-runtimes.md).

A Ruby app can also be served by a server you choose (Puma, Puma behind Thruster or Falcon), in an
image built from a Dockerfile OpsCrew writes for it. OpsCrew proposes that and never switches by
itself: see [Ruby runtimes](ruby-runtimes.md).

A JavaScript or TypeScript app can also run on Bun, on Deno or in a hardened Node.js image, built
from a Dockerfile OpsCrew writes for it. OpsCrew proposes that and never switches by itself: see
[JavaScript runtimes](js-runtimes.md).

## The comparison behind the order

OpsCrew built its example apps with every builder that applies to them and compared the results.
The builder OpsCrew picks for each app is in bold. Build times are in seconds, for a first build
and a repeat build with the cache; they were measured on one machine and vary by about 20%.
Buildpacks times leave out a one-off setup step that takes a few seconds on GitHub's runners.
Vulnerabilities are the HIGH and CRITICAL findings of a [Trivy](https://trivy.dev/) scan on the day of the comparison
(2026-10-18).

| App | Builder | Image size | Build, first / repeat | Runs as | HIGH / CRITICAL | Starts |
|---|---|---|---|---|---|---|
| Next.js 16 with [Postgres](https://www.postgresql.org/) (npm) | Buildpacks | fails: it cannot build Next.js 16 | | | | |
| | Railpack | 1,113 MB | 53 / 33 s | root¹ | 51 / 0 | yes |
| | **OpsCrew's Dockerfile** | 304 MB | 31 / 38 s | uid 1000 | 11 / 0 | yes |
| Express API (npm) | Buildpacks | 514 MB | 34 / 23 s | uid 1002 | 45 / 0 | yes |
| | Railpack | 657 MB | 37 / 21 s | root¹ | 51 / 0 | yes |
| | **OpsCrew's Dockerfile** | 272 MB | 11 / 12 s | uid 1000 | 11 / 0 | yes |
| FastAPI with [Redis](https://redis.io/) (pip) | Buildpacks | 527 MB | 35 / 17 s | uid 1002 | 19 / 0 | yes |
| | Railpack | 571 MB | 67 / 23 s | root¹ | 47 / 0 | yes |
| | **OpsCrew's Dockerfile** | 240 MB | 25 / 4 s | uid 10001 | 48 / 0 | yes |
| Django with Postgres (pip) | Buildpacks | 693 MB² | 42 / 20 s | uid 1002 | 19 / 0 | yes |
| | Railpack | 600 MB | 25 / 14 s | root¹ | 47 / 0 | yes |
| | **OpsCrew's Dockerfile** | 270 MB | 15 / 4 s | uid 10001 | 48 / 0 | yes |
| Static site (Vite) | Buildpacks | 209 MB | 36 / 19 s | uid 1002 | 15 / 0 | yes |
| | Railpack | 221 MB | 23 / 11 s | root¹ | 47 / 0 | yes |
| | **OpsCrew's Dockerfile** | 163 MB | 18 / 15 s | uid 65534 | 8 / 0 | yes |
| Web app in a pnpm workspace | Buildpacks | fails: it has no pnpm support | | | | |
| | Railpack | 1,383 MB | 55 / 36 s | root¹ | 53 / 0 | yes |
| | **OpsCrew's Dockerfile** | 339 MB | 46 / 47 s | uid 1000 | 13 / 0 | yes |
| Go API | **Buildpacks** | 204 MB | 32 / 21 s | uid 1002 | 21 / 0 | yes |
| | Railpack | 159 MB | 20 / 12 s | root¹ | 43 / 0 | yes |
| [Rails](https://rubyonrails.org/) API (Ruby 4.0.6) | **Buildpacks** | 731 MB | 52 / 17 s | uid 1002 | 13 / 1 | yes |
| | Railpack | 1,033 MB | 81 / 15 s | root¹ | 43 / 1 | yes |
| Laravel app | Buildpacks | 1,095 MB | 89 / 24 s | uid 1002 | 19 / 0 | no: its web server does not route Laravel |
| | **Railpack** | 1,637 MB | 62 / 36 s | root¹ | 141 / 4 | yes |
| [Spring Boot](https://spring.io/projects/spring-boot) API ([Maven](https://maven.apache.org/)) | **Buildpacks** | 530 MB | 104 / 32 s | uid 1002 | 29 / 6 | yes |
| | Railpack | 954 MB | 74 / 33 s | root¹ | 48 / 3 | yes |
| .NET API | **Buildpacks** | 427 MB | 120 / 44 s | uid 1002 | 25 / 2 | yes |
| | Railpack | 1,201 MB | 81 / 28 s | root¹ | 131 / 4 | yes |
| Rust API | **Railpack** | 153 MB | 64 / 14 s | root¹ | 43 / 0 | yes |

¹ Railpack's own images run as root. OpsCrew adds a final layer that runs the app as user 10001.

² With Python 3.13 set. Without a version setting, Buildpacks uses Python 3.11, which Django 6.1
does not support, so OpsCrew always passes the app's Python version to Buildpacks.

In short: for Node.js and Python, OpsCrew's own Dockerfile gives images about half the size and
builds what Buildpacks cannot. For Java, .NET and Ruby, Buildpacks gives much smaller images than
Railpack, which keeps development dependencies and, for .NET and Java, the full SDK. For Go,
Railpack's image is a little smaller, but Buildpacks builds it as non-root without an extra layer,
with fewer vulnerabilities in the measured build.

## Choosing another builder

Set the builder in `opscrew/plan.yaml` and mark it as your choice:

```yaml
app:
  build:
    builder: railpack   # generated-dockerfile, own-dockerfile, buildpacks or railpack
    chosen: user
```

`generated-dockerfile` is OpsCrew's Dockerfile, and `own-dockerfile` the one in your repository.
Then run, in order:

1. `npx opscrew design` checks your choice and keeps it. When the builder cannot build your app (for
   example Buildpacks with pnpm, Bun or Rust, OpsCrew's Dockerfile for a Bun project without a
   [JavaScript runtime](js-runtimes.md), or a runtime version the builder does not offer), it says
   why and what works, and leaves `plan.yaml` as it is.
2. `npx opscrew adapt` writes OpsCrew's Dockerfile in its pull request, when you chose that one.
3. `npx opscrew provision` updates the deploy workflow.

To let OpsCrew choose again, set `chosen: auto` and run `npx opscrew design`.

## The baseline every image meets

- **It runs as a non-root user.** OpsCrew's Dockerfiles create one, Buildpacks images run as user
  1002, and Railpack images get a final layer that runs the app as user 10001. For Rails and
  Laravel, that layer also gives the user the folders the framework writes to (`tmp`, `log`,
  `storage`, `db` for Rails; `storage`, `bootstrap/cache`, `database` for Laravel).
- **Everything is pinned.** Base images (OpsCrew warns when it could only pin a tag), the
  Buildpacks builder and run images and Railpack's frontend are pinned by digest, the GitHub
  Actions by commit, and the [pack](https://github.com/buildpacks/pack) and Railpack versions exactly. The Railpack download is checked against its SHA-256 checksum.
- **No secret is in the image.** Secret build values reach the build only as secret mounts, never as
  build arguments, so they are not in any layer, the image configuration or the provenance record.
  A package registry's token written in a settings file of the repository is a case of its own: see
  [A token in the package manager's settings](#a-token-in-the-package-managers-settings).
- **It is scanned.** After each build, Trivy lists the image's HIGH and CRITICAL vulnerabilities in
  the workflow run. The scan reports and does not stop the deploy. Turn it off with
  `security.imageScan: false` in `opscrew/plan.yaml`.

### A token in the package manager's settings

`.npmrc`, `.yarnrc.yml`, `.yarnrc` and `bunfig.toml` can hold a package registry's token. Anyone with
a copy of the repository can use a token written there, so read it from a variable instead. When one
is written there, `npx opscrew design` names the file and says what the image gets:

| The image | What happens to the token |
|---|---|
| OpsCrew's Dockerfile for Node.js or Next.js, or for PHP with a front end | The build installs with it, then takes it out: the image has the file without the token |
| OpsCrew's Dockerfile for Python, for PHP without a front end, and for a [JavaScript](js-runtimes.md#private-npm-packages) or [Ruby](ruby-runtimes.md#private-npm-packages) runtime | `.dockerignore` keeps the file out of the image |
| OpsCrew's Dockerfile for a static site, Elixir, Go, Rust, Java or .NET | The image has only what the build made |
| Railpack and Buildpacks | The file goes into the image as it is |

- **On Railpack**, revoke the token, write `${NPM_TOKEN}` in its place (`$NPM_TOKEN` in
  `bunfig.toml`) and mark that variable `buildSecret: true`
  (see [A secret the build reads](#a-secret-the-build-reads)). Buildpacks can't give its build a
  secret: an app with private packages needs Railpack or OpsCrew's Dockerfile.
- **How to write it in `.yarnrc.yml`.** For the build to take a token out, write `npmAuthToken` or
  `npmAuthIdent` on a line of its own with its value in double quotes on that line. Design stops, and
  names the file, when the token is in another form (on the next line, for example) or a second time
  in the file.
- **A password in a registry's address** (`https://name:password@registry.example`) stays in the
  image, since the address is needed. Design says so: write it as a setting of its own.
- **A Dockerfile an earlier release wrote** doesn't take the token out. Design says so, and how to
  replace it.
- **A file Git doesn't track**, such as your own `.npmrc`, is only on your computer, so an image built
  from the repository doesn't have it. Design says that too, and never stops for it.

## Your own Dockerfile

When your repository has a Dockerfile, OpsCrew builds with it and never changes it. `npx opscrew
adapt` checks it against the baseline and lists each finding with its fix in its pull request:

- the image runs as root (no `USER`, or `USER root`);
- a base image uses `latest` or no tag;
- a base image is pinned by tag only, not by digest;
- a secret value is written into an `ENV` or `ARG` line;
- a build argument's name says it holds a secret (`ARG NPM_TOKEN`), even without a value: a value
  passed with `--build-arg` is recorded in the image history, so the fix is a [BuildKit](https://docs.docker.com/build/buildkit/) secret mount
  (`RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN npm ci`).

A build that calls GitHub's API, for example to check a module's commit, does so without a login
by default. GitHub then allows 60 calls an hour for each address, and many jobs on GitHub's
runners share one, so the build can fail on the limit. To give your Dockerfile's build the
workflow's own GitHub token, set it in `opscrew/plan.yaml` and run `npx opscrew provision`:

```yaml
app:
  build:
    builder: own-dockerfile
    githubToken: true
```

The build gets the token as a secret mount named `GITHUB_TOKEN`, never as a build argument. Read it
in the `RUN` line that calls the API:
`RUN --mount=type=secret,id=GITHUB_TOKEN,env=GITHUB_TOKEN ./scripts/check-modules.sh`. The token
never reaches the image, its layers or the provenance record, and GitHub revokes it when the job
ends. The build job has `packages: write`, so until then the token can also push to your
repository's packages: mount it only in the `RUN` that needs it, never in one that installs
dependencies. A later `npx opscrew design` keeps the setting. It works only with your own
Dockerfile.

OpsCrew runs the app's containers with every Linux capability dropped (`cap_drop: ALL`) and
`no-new-privileges`. Under them the kernel refuses to start a binary that carries a file
capability, so the container stops with "operation not permitted". The FrankenPHP and Caddy images
ship such a binary (`cap_net_bind_service`, to listen on ports 80 and 443). When your Dockerfile
builds on one of them, `npx opscrew design` warns you. When the image starts the binary from a
shell script that logs the refusal, as FrankenPHP's does, a deploy that fails for this reason says
so too. Drop the capability in your Dockerfile after the `FROM` line, and have the app listen on
a port above 1024 (8080, say):

```dockerfile
FROM dunglas/frankenphp:1-php8.4
# A plain copy of the binary drops its file capability.
RUN cp /usr/local/bin/frankenphp /tmp/frankenphp && mv /tmp/frankenphp /usr/local/bin/frankenphp
```

`RUN setcap -r /usr/local/bin/frankenphp` does the same where the image has `setcap`. For Caddy's
image the binary is `/usr/bin/caddy`.

The app must listen on the port in its `PORT` variable and answer its health route. When the new
version does not start or fails its health check, the deploy stops, the running version keeps
serving, and the message names the builder OpsCrew would choose and how to switch to it: set
`app.build.builder` to it and `app.build.chosen: user` in `opscrew/plan.yaml`, then run
`opscrew design`, `opscrew adapt` and `opscrew provision`.

## Runtime versions

Every builder uses the runtime version your app declares:

- Node.js: `engines.node` in `package.json`, `.nvmrc` or `.node-version`;
- Python: `requires-python`, `.python-version`, `runtime.txt` or the Pipfile;
- Ruby: `.ruby-version` or the Gemfile;
- Go: `go.mod`;
- Java: the release level in `pom.xml` or the [Gradle](https://gradle.org/) build;
- .NET: the target framework in the project file;
- PHP: `require.php` in `composer.json`;
- Rust: `rust-toolchain.toml` or `rust-toolchain`.

An exact version is used as declared and never raised. OpsCrew only warns when it no longer gets
security fixes. Go is the exception: OpsCrew reads the `go` line of `go.mod` (or its `toolchain`
line, which wins) as a minimum within its release line, so `go 1.25.3` is a range that allows
1.25.3 and any later 1.25 release, never 1.26. For a range such as `>=3.11`, OpsCrew keeps the
version recorded in `opscrew/plan.yaml` when it is inside the range. Otherwise it picks the newest
version Buildpacks offers inside it (Go, Java, .NET, Ruby), or its default when the range allows
it, else the newest version the range names (Node.js, Python). It never picks one outside the
range.

When a Node.js or Python app declares nothing, OpsCrew looks for other evidence first:

- the version your own CI workflows set up (`node-version` or `python-version`);
- `.tool-versions` or `mise.toml`;
- the `FROM` line of an existing Dockerfile;
- the major version of `@types/node`;
- the Python versions your Django release supports.

Only without any of these does it use its default:

| Node.js | Python | Go | Java | .NET | Ruby | PHP | Rust |
|---|---|---|---|---|---|---|---|
| 24 | 3.14 | 1.26 | 25 | 10.0 | 3.4 | 8.4 | 1.98 |

These are the current Node.js LTS release and, for the other languages, a well-established release
rather than the newest one.

The chosen version is recorded in `app.build.runtime.version` in `opscrew/plan.yaml` and kept on
later runs: a newer OpsCrew default never moves your app. When your repository has no version file,
the adapt pull request adds one (`.nvmrc`, `.python-version`, `.ruby-version` or
`rust-toolchain.toml`), so the version is written down in your repository too.

Moving to a new major version is up to you, because your libraries may not support it yet.
[Dependabot](https://docs.github.com/en/code-security/dependabot) proposes only minor and patch updates for the Node.js and Python images (see
[The image supply chain](supply-chain.md)). To move, change the version your app declares (for
example `.nvmrc`), or `app.build.runtime.version` when it declares none, and run
`npx opscrew design`. OpsCrew warns that libraries may break.

## Production settings for Rails, Laravel, Symfony and WordPress

Rails and Laravel start in development mode unless they are told otherwise, and these frameworks
need keys to sign with. So `npx opscrew design` adds their production settings and keys to
`app.env` in `opscrew/plan.yaml`, and `npx opscrew provision` gives them to the app on the server:

- Rails: `RAILS_ENV=production`, and a generated `SECRET_KEY_BASE`;
- Laravel: `APP_ENV=production`, `APP_DEBUG=false`, `LOG_CHANNEL=stderr` (the logs go to the
  container's output), and a generated `APP_KEY` in the format `php artisan key:generate` uses;
- Symfony: a generated `APP_SECRET`, and `DEFAULT_URI`, its address (as `APP_URL` below). Its
  `APP_ENV=prod` comes from the image OpsCrew builds (its `.env.local.php`), so the plan sets no
  `APP_ENV`;
- WordPress: its 8 keys and salts generated (`AUTH_KEY`, `SECURE_AUTH_KEY`, `LOGGED_IN_KEY`,
  `NONCE_KEY`, `AUTH_SALT`, `SECURE_AUTH_SALT`, `LOGGED_IN_SALT` and `NONCE_SALT`), plus
  `DB_HOST`, `DB_NAME`, `DB_USER` and `DB_PASSWORD`, filled from the MySQL OpsCrew runs for the
  app. When OpsCrew runs no database for it, provision asks you for them.

OpsCrew generates each key once, keeps it on your computer (in `~/.opscrew/projects/<project>/`)
and reuses it on later runs, so sessions and encrypted data stay valid. It never prints, logs or
commits the key. `npx opscrew rotate app` makes new ones (see
[Rotating credentials](credential-rotation.md)). Rotating WordPress's keys and salts or Symfony's
`APP_SECRET` logs your users out.

To use your own value instead, do one of these:

- **In scripts,** put the value in the file that `OPSCREW_APP_ENV_FILE` names. A value there wins
  over OpsCrew's. In a terminal, OpsCrew does not take these settings from your project's `.env`,
  because that file holds your development values (such as `APP_ENV=local`).
- **Anywhere,** set the variable's `source` to `user` in `opscrew/plan.yaml`. Then
  `npx opscrew provision` asks you for the value in a terminal, or reads it from the
  `OPSCREW_APP_ENV_FILE` file in scripts. A later `npx opscrew design` keeps `source: user`, and
  `secret: true` too.

```yaml
app:
  env:
    - name: APP_KEY
      secret: true
      source: user
```

Railpack's build of a Laravel app caches its settings (`php artisan optimize`) before the server's
exist, so those caches hold Laravel's defaults. OpsCrew removes them from the image
(`bootstrap/cache/config.php`, `routes-*.php` and `events.php`), so the release command, the
workers and cron read the settings above; the web makes the caches again from them when it starts.
With a release command (`app.releaseCommand`), every container of the image also gets
`RAILPACK_SKIP_MIGRATIONS=true`: the migrations run once per deploy, in the release step, and not
again each time the web starts. The release command is then what migrates (design sets it to
`php artisan migrate --force`), so a release command that doesn't migrate means no migration runs
at all.

## A variable OpsCrew does not find

`app.env` lists the variables OpsCrew found in your code and your `.env.example`. It can miss one,
for example a setting your code reads with a default that `.env.example` mentions only in a
comment. The deploy then never gives the app its value. Add it to `app.env` in
`opscrew/plan.yaml` yourself, with `source: user`, and with `secret: true` when its value is a
secret:

```yaml
app:
  env:
    - name: SEARCH_DRIVER
      secret: false
      source: user
```

Then run `npx opscrew provision` to give its value: it asks you for it in a terminal, or reads it
from the `OPSCREW_APP_ENV_FILE` file in scripts. A later `npx opscrew design` keeps the variable as
you wrote it and names it among the changes it kept. When the app no longer reads it, remove it
from `app.env`.

## A plain PHP app

A PHP app without a framework, as made for shared hosting, has a `composer.json` and a
`public/index.php`. OpsCrew builds it with Railpack and runs it as a web app on port 8080, with
`/` as its health route. The PHP version is `require.php` in `composer.json`.

- **Only `public/` is served.** OpsCrew tells Railpack to serve that folder
  (`app.build.webRoot: public` in `opscrew/plan.yaml`). A request for any other file of the app,
  such as `/composer.json` or a file in `storage/`, never returns it: it goes to
  `public/index.php`, which answers as your app decides.
- **The PHP extensions** come from `composer.json`'s `require` (for example `ext-pdo_mysql`), and
  from the services the app uses: `pdo_pgsql` for PostgreSQL, `pdo_mysql` for MySQL and MariaDB,
  `redis` for Valkey, Redis and Dragonfly, `mongodb` for MongoDB. Laravel apps get these drivers
  too. Every PHP image also gets `intl` and `zip`, which many PHP apps use when present without
  requiring them (international domain names, ZIP files). An extension in `require-dev` starts no
  service.
- **The settings come from the environment.** When the app reads them, it gets
  `APP_ENV=production`, `APP_DEBUG=false`, `APP_URL` (its domain over HTTPS, else the server's
  address or, on this computer, its `https://<app>.localhost` address) and its database's
  settings (see [Databases](databases.md#the-split-settings)). A variable of `.env.example` that
  the code reads with a default, such as `getenv('LOG_LEVEL') ?: 'info'`, is optional: left unset,
  the default applies.
- **The folder the app keeps** is `storage/`: every deploy keeps its files (see
  [Components](components.md#the-apps-kept-folder)).
- **`cron.php`** at the app's root or `bin/cron.php` runs every minute (see
  [Workers and cron jobs](workers-and-cron.md#cron-jobs)).

### Files the app writes into its own folder

The app's user can create new files in the app's folder, as a web installer does when it writes
its settings file. It cannot change or remove the files of the image, so the app's code stays as
it was built. A file written there lasts only until the next deploy: each deploy starts the app
from a new image, without it. So the app must read its settings from the environment, which
OpsCrew fills on every deploy, and keep the files it needs in `storage/`.

### An installer that asks for the database's password

Some apps ask for the database's details once, in a web installer. Give it the values OpsCrew
gives the app: the host is the database service's name (`mysql`, `mariadb`, or `db` for
PostgreSQL; the private address for a database on [a server of its own](split-placement.md)),
the port its usual one (3306, or 5432), the database and the user `app`. The password
is in the generated values file OpsCrew keeps on the computer that ran `npx opscrew provision`,
readable only by you:

- `~/.opscrew/projects/<project>/generated_values.json` for prod;
- `~/.opscrew/projects/<project>/environments/<env>/generated_values.json` for another
  environment.

It is under `services.<service>.password`, for example `services.mysql.password`. Read it in a
terminal on that computer, for example with [jq](https://jqlang.org/):

```bash
jq -r '.services.mysql.password' ~/.opscrew/projects/<project>/generated_values.json
```

Type or paste it into the installer only. Never paste it into a chat, an issue, a pull request or
any other place others can read.

## Values the build needs

Most environment variables reach your app only when it runs on the server. Variables that a
frontend reads at build time go into the build instead: names starting with `NEXT_PUBLIC_`,
`VITE_`, `REACT_APP_`, `PUBLIC_`, `NUXT_PUBLIC_`, `EXPO_PUBLIC_` or `GATSBY_`. The values of these
variables are compiled into the JavaScript your visitors download, so anyone can read them. Never
put a secret in them.

`npx opscrew provision` stores these values as GitHub Actions secrets, like the others. OpsCrew
treats the ones not marked secret as public: with a Dockerfile they are build arguments, which the
image's provenance record lists. The ones marked secret in `opscrew/plan.yaml` (`secret: true` on
the variable) reach the build only as secret mounts, so they are not in the build arguments, the
image configuration or the provenance. Whatever your code compiles into the frontend is still
public.

### A build argument of your own

A variable without one of these prefixes can go to the build too, when your build reads it: for
example `PLUGINS`, a list of plugins pinned to commits that the build downloads. Mark it with
`buildArg: true` in `opscrew/plan.yaml`:

```yaml
app:
  env:
    - name: PLUGINS
      secret: false
      source: user
      buildArg: true
```

It then takes the path of the prefixed variables that are not secret. `npx opscrew provision`
asks for its value, or reads it from the `OPSCREW_APP_ENV_FILE` file in scripts. Its value must be
one line. It reaches the build only, never the running app. With a Dockerfile, the image's
provenance record lists it; treat its value as public. A later `npx opscrew design` keeps the
mark.

- **A Dockerfile** gets it with `--build-arg`, in the deploy workflow (also for a Portainer you
  already run, whose image the workflow builds) and on your own computer. Your own Dockerfile
  reads it with an `ARG PLUGINS` line before the step that uses it. OpsCrew's Dockerfile for a
  Node.js app declares it (`ARG PLUGINS` and `ENV PLUGINS=$PLUGINS`) before the build command
  when `npx opscrew adapt` writes the Dockerfile. Adapt never changes a Dockerfile your repository
  already has, so when you mark a variable later, add those two lines yourself. OpsCrew's
  Dockerfile for a Python app has no build step that reads build values, so it does not use it.
- **Buildpacks** gets it as a build environment variable (`pack build --env`).
- **Railpack** gets it as a build environment variable, through its build plan.

A secret cannot be a build argument: OpsCrew refuses a plan with both `secret: true` and
`buildArg: true` on a variable. A secret value the build needs reaches it only as a secret mount
(see [A secret the build reads](#a-secret-the-build-reads)).
A value OpsCrew generates (`source: generated`) cannot be one either.

### A secret the build reads

A secret your build needs, such as the login of a private package registry, is marked with
`buildSecret: true` in `opscrew/plan.yaml`, on a variable that is `secret: true`:

```yaml
app:
  env:
    - name: COMPOSER_AUTH
      secret: true
      source: user
      buildSecret: true
```

It takes the path of the prefixed variables that are marked secret. `npx opscrew provision` asks
for its value, and `npx opscrew values set COMPOSER_AUTH` changes it later. Its value must be one
line. It reaches the build only as a BuildKit secret mount named like the variable: it is never a
build argument, and it is not in the image's layers, configuration or provenance, in a log, or in
the running app's environment. A later `npx opscrew design` keeps the mark. When your own runner
machine builds the image, the value can come from
[the repository's encrypted file](encrypted-files.md#secrets-the-images-build-needs) instead.

- **A Dockerfile** gets it as a secret mount, in the deploy workflow (also for a Portainer you
  already run, whose image the workflow builds), in a GitLab, Azure or Bitbucket pipeline, and on
  your own computer. Your own Dockerfile mounts it in the step that needs it, for example
  `RUN --mount=type=secret,id=COMPOSER_AUTH,env=COMPOSER_AUTH composer install`. OpsCrew's own
  Dockerfile mounts two such secrets: a PHP app's `COMPOSER_AUTH`, for
  [private Composer packages](php-runtimes.md#private-composer-packages), and the `NPM_TOKEN` of an
  app with a Ruby runtime, for [private npm packages](ruby-runtimes.md#private-npm-packages).
  OpsCrew refuses the mark on any other variable there.
- **Railpack** gets it as a build secret. Its `composer install` step reads the ones whose names
  start with `COMPOSER`. While Railpack plans the build it sees only the name, so its own
  settings (`RAILPACK_…`) can't be secret: the workflow stops before the build when one got into the
  plan. A value that isn't stored yet is named in a warning in the workflow's log, and the image is
  built without it.
- **Buildpacks** has no secret mounts, so OpsCrew refuses the mark there.

OpsCrew also refuses the mark where no build could read it: on a managed cloud (AWS, Azure, Google
Cloud), whose workflow builds the image without build secrets, on a hosting account, on
Cloudflare's hosting and on GitHub Pages.
