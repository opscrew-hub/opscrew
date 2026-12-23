# Ruby runtimes: Puma, Thruster and Falcon

By default Buildpacks or Railpack builds a Ruby app's image and starts it their own way, as
[How OpsCrew builds your app's image](builders.md) describes. This page is about choosing the
server yourself: you name it in the plan, and OpsCrew writes a Dockerfile for it, sizes its workers
to the container and lets its requests finish on a deploy.

Every runtime on this page is available: OpsCrew takes a runtime only once its tests have passed
on amd64 and arm64, and all three have. A plan without `rubyRuntime` is built and served exactly
as before, until you choose a runtime yourself.

## The runtimes

`app.build.rubyRuntime` in `opscrew/plan.yaml` names the server.

| `rubyRuntime` | What serves the app | Apps | Gems the app installs |
|---|---|---|---|
| left out | the server Buildpacks or Railpack starts, as before | any Ruby app | |
| `puma` | [Puma](https://puma.io/) with its workers | [Rails](https://rubyonrails.org/), other [Rack](https://github.com/rack/rack) apps | `puma` |
| `puma-thruster` | Puma behind [Thruster](https://github.com/basecamp/thruster), which compresses and caches | Rails | `puma`, `thruster` |
| `falcon` | [Falcon](https://socketry.github.io/falcon/), which runs each request on a fiber | Rails, other Rack apps | `falcon` |

Each runs in an image built from a Dockerfile OpsCrew writes (`builder: generated-dockerfile`) or
from your own (`builder: own-dockerfile`), never one Railpack or Buildpacks builds.

This page is about server targets. A design for a managed cloud does not read these settings yet.

## Choosing a runtime

OpsCrew never switches the server by itself. For an app that Buildpacks or Railpack would build,
`npx opscrew design` proposes the server the app installs (Falcon, else Puma behind Thruster, else
Puma), with the command and the lines `opscrew/plan.yaml` would change. It proposes none when you
chose the builder yourself or the repository has its own Dockerfile.

```bash
npx opscrew design --set build.rubyRuntime=puma
npx opscrew adapt       # writes the Dockerfile and .dockerignore in its pull request
npx opscrew provision   # updates the deploy
```

Design changes the builder to OpsCrew's Dockerfile and lists what changed in the plan. It refuses,
and writes nothing, when the runtime can't serve the app or you chose Railpack or Buildpacks
yourself. When the Gemfile doesn't install the server, design warns, and the image's build stops
until you add it.

Design reads the Ruby settings from three places, and the first that sets a field wins:

1. `--set build.rubyRuntime=<value>`, `--set build.rubyWorkers=<value>` and
   `--set build.rubyThreads=<value>` on `npx opscrew design`;
2. `app.build` in [`opscrew/declared.yaml`](declared-app.md);
3. `app.build` in `opscrew/plan.yaml`, as an earlier design or your own edit left it.

### An app with its own Dockerfile

`rails new` writes a Dockerfile, so many Rails apps have one, and OpsCrew builds with it
(`builder: own-dockerfile`). OpsCrew never rewrites it or its entrypoint. `rubyRuntime` is allowed
there: it tells OpsCrew which server your image runs, for [the check](#the-check-before-the-plan-is-written).
Every other setting on this page is left out of the plan, and design lists the ones it removed:
make those changes in your Dockerfile.

To use OpsCrew's Dockerfile instead, delete yours, run `npx opscrew analyze`, then choose a
runtime as above.

## Settings

All of these are optional fields of `app.build`. The first three can be given with `--set`; set the
others in `opscrew/declared.yaml` or `opscrew/plan.yaml`.

| Setting | What it sets | Values | When left out |
|---|---|---|---|
| `rubyRuntime` | the server | see [The runtimes](#the-runtimes) | the builder's own, as before |
| `rubyWorkers` | worker processes (`WEB_CONCURRENCY`) | 1 to 32, or `auto` | sized at start |
| `rubyThreads` | Puma's threads per worker (`RAILS_MAX_THREADS`) | 1 to 16 | 3 |
| `rubyVersion` | the image's Ruby | `3.3`, `3.4`, `4.0` | the version the app declares |
| `rubyYjit` | [YJIT](https://docs.ruby-lang.org/en/master/jit/yjit_md.html), Ruby's compiler | `true`, `false` | on |
| `rubyJemalloc` | [jemalloc](https://jemalloc.net/) as Ruby's memory allocator | `true`, `false` | on |

- **`rubyVersion`:** design fills it from `.ruby-version`, `Gemfile.lock` or the Gemfile when they
  name a version OpsCrew has an image for, and refuses an app on an older Ruby. When the app moves
  to another Ruby later, design warns until you change the line.
- **`rubyThreads`** is refused for Falcon, which has no thread pool.
- Every setting but `rubyRuntime` needs a runtime and the Dockerfile OpsCrew writes.

The plan's hash covers all of them.

## Workers and memory

When the container starts, its entrypoint works out the number of workers from the CPUs and the
memory the container has:

```text
workers = the smaller of  CPUs (rounded up)
                     and  (memory − 128 MiB) ÷ 160 MiB
```

The result is at least 1 and at most 32. A Rails app with 1024 MiB on a server with 4 CPUs gets 4
workers. The app's log shows the result. `rubyWorkers` sets the count yourself, and design warns
when that many need more memory than `app.memoryMb` gives the container.

### Database connections

Each worker has its own database pool, so the app can open as many connections as workers times the
pool's size in `config/database.yml`. With Falcon, one worker takes many requests at once, and the
pool limits how many of them use the database together: the others wait. Set the pool's size for the
load you expect, within what the database allows.

## Falcon

- **OpsCrew's own service file.** The image starts `falcon host` with a service file OpsCrew
  writes, which sets the port and the workers. A `falcon.rb` of your own is not read.
- **Versions.** The app needs `falcon` 0.55.2, `async-container` 0.37.0 and `async-http` 0.94.2 or
  later. The build stops and names the gem when one is older.
- **Fibers in Rails.** Rails keeps its own state per fiber once the `falcon` gem is loaded, which
  the Gemfile does. With `gem "falcon", require: false`, set
  `config.active_support.isolation_level = :fiber` yourself.

## What OpsCrew's Ruby images have in common

- **A non-root user.** The app runs as user 10001, under [tini](https://github.com/krallin/tini).
  The app's files in the image belong to root; Rails can write to `tmp/` and to the folders a
  volume keeps.
- **No compilers.** Gems are built in a separate stage, which is not part of the image.
- **Assets** are compiled in the build with throwaway keys. None of the app's secrets is needed
  there, and `config/master.key` stays out of the image.
- **Stops and deploys.** The server gets the drain time (`deploy.drainSeconds`, 30 seconds unless
  you set it) to finish its requests, and Docker waits 10 seconds more
  (see [Deploys without downtime](zero-downtime.md)).
- **Workers, cron jobs and the release command** run from the same image with their own command
  (see [Workers and cron jobs](workers-and-cron.md)).

### `SECRET_KEY_BASE`

Rails doesn't start in production without `SECRET_KEY_BASE`. OpsCrew plans it for a Rails app as a
secret it generates. Design warns when a Rails app's plan has none. An app that decrypts
`config/credentials.yml.enc` also needs `RAILS_MASTER_KEY` as a secret value: give it with
`npx opscrew values set`, never in a Dockerfile.

## Private npm packages

A Rails front end built with jsbundling-rails, cssbundling-rails or Vite Ruby may install packages
from a private registry. OpsCrew's Dockerfile gives its install step the registry's token from a
build secret named `NPM_TOKEN`, when the plan has one.

First make the app's settings file read the token from that variable. In `.npmrc`:

```ini
@acme:registry=https://npm.example.com/
//npm.example.com/:_authToken=${NPM_TOKEN}
```

In `.yarnrc.yml` it is `npmAuthToken: "${NPM_TOKEN}"`. Then add the variable to `app.env` in
`opscrew/plan.yaml`:

```yaml
app:
  env:
    - name: NPM_TOKEN
      secret: true
      source: user
      buildSecret: true
```

`npx opscrew provision` asks for its value, and `npx opscrew values set NPM_TOKEN` changes it later.

- **Where the token goes:** only the install step gets it, as a BuildKit secret. It is in no layer
  of the image, no build argument, and not in the running app's environment. The packages' own
  install scripts run in that step and can read it, as on your computer.
- **The asset step** doesn't install the packages a second time, as the gems would by default, so
  it needs no token.
- **A Dockerfile that is already there** doesn't change: delete it and let adapt write it again
  (see [Changing a setting later](#changing-a-setting-later)). In a Dockerfile of your own, mount
  the secret yourself (see [How OpsCrew builds your app's image](builders.md)).

`NPM_TOKEN` is the only build secret OpsCrew's Dockerfile for a Ruby runtime takes. An app whose
`bundle install` needs a login for a private gem server (such as `BUNDLE_GEMS__EXAMPLE__COM`) needs
a Dockerfile of your own that mounts it, and design proposes no runtime for it.

### A token written in the file

An `.npmrc`, `.yarnrc.yml` or `.yarnrc` with a registry's token or login written in it is a leak: anyone with
a copy of the repository can use it. `npx opscrew scan` reports it as `secrets/npm-registry-token`,
or as the token it recognises (a GitHub token, for example), and OpsCrew's `.dockerignore` keeps
such a file out of the image. Revoke the token at the registry, and give the new one as above.

## The check before the plan is written

For a plan that sets `rubyRuntime`, design checks the app's own settings before it writes anything.
It reads `config/application.rb` and `config/environments/production.rb` for a Rails app, and with
your own Dockerfile that file and the `*.sh` scripts its `ENTRYPOINT` and `CMD` run.

These stop design:

- **A key in the image:** `RAILS_MASTER_KEY` or `SECRET_KEY_BASE` set in the Dockerfile, or
  `config/master.key` copied into it.
- **Development mode:** `RAILS_ENV` or `RACK_ENV` set to `development` or `test`.

These are warnings:

- **Compilers** installed in the stage the app runs from.
- **`config.force_ssl` without `config.assume_ssl`:** HTTPS ends at OpsCrew's proxy, which checks
  the app over plain HTTP, so Rails answers the check with a redirect and the deploy fails. Set
  `config.assume_ssl = true` (Rails 7.1 and later), or leave the health path out of the redirect.
- **`trusted_proxies` with every address:** any visitor could pose as another address.

## Changing a setting later

`npx opscrew adapt` leaves a Dockerfile that exists as it is. So design compares the Dockerfile in
the repository with the plan's settings and warns, naming each that differs. To make it match,
delete the Dockerfile, then run `npx opscrew analyze`, `npx opscrew design` and
`npx opscrew adapt`.

To go back to the builder's own server, remove the `ruby…` lines from `app.build` in
`opscrew/plan.yaml`, delete the Dockerfile OpsCrew wrote, and run the same three commands.
