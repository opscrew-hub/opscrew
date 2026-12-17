# Python runtimes: Gunicorn, Uvicorn, Granian, Hypercorn and Daphne

A Python app can be served by more than one server. By default OpsCrew starts the server that
goes with the app's framework, as [How OpsCrew builds your app's image](builders.md) describes.
This page is about choosing the server yourself: you name it in the plan, and OpsCrew writes a
Dockerfile for it, sizes its workers to the container and lets its requests finish on a deploy.

**Not available in this release.** OpsCrew takes a runtime only once its tests have passed on
amd64 and arm64, and none has yet. Until then `npx opscrew design` proposes no runtime and refuses
`--set build.pythonRuntime=uvicorn` with:

```text
--set build.pythonRuntime=uvicorn: build.pythonRuntime can't be set yet: no Python runtime is available in this release (none has passed its smoke tests on amd64 and arm64); remove pythonRuntime, and the app builds as it does today.
```

A plan without `pythonRuntime` is built and served exactly as before. The rest of this page
describes how the runtimes work once a release takes them.

## The runtimes

`app.build.pythonRuntime` in `opscrew/plan.yaml` names the server.

| `pythonRuntime` | What serves the app | Interface | Apps |
|---|---|---|---|
| left out | the server OpsCrew starts for the app's framework, as before | | any Python app |
| `gunicorn` | [Gunicorn](https://gunicorn.org/) with its own workers | WSGI | [Django](https://www.djangoproject.com/), [Flask](https://flask.palletsprojects.com/), other WSGI apps |
| `gunicorn-uvicorn` | Gunicorn with [Uvicorn](https://www.uvicorn.org/)'s workers | ASGI | Django, [FastAPI](https://fastapi.tiangolo.com/), other ASGI apps |
| `uvicorn` | Uvicorn with its own workers | ASGI | Django, FastAPI, other ASGI apps |
| `granian` | [Granian](https://github.com/emmett-framework/granian) | ASGI or WSGI | Django, FastAPI, Flask, other apps |
| `hypercorn` | [Hypercorn](https://github.com/pgjones/hypercorn), with one worker | ASGI or WSGI | Django, FastAPI, Flask, other apps |
| `daphne` | [Daphne](https://github.com/django/daphne), in one process | ASGI | Django with [Channels](https://channels.readthedocs.io/) |

"Other apps" are those on another framework or none, such as Starlette, Litestar, Quart or a
plain ASGI or WSGI application.

Each of them runs in an image built from a Dockerfile OpsCrew writes
(`builder: generated-dockerfile`) or from your own (`builder: own-dockerfile`). Railpack starts
its own server, so on Railpack the plan may only name that one: `gunicorn` for Django and Flask,
`uvicorn` for FastAPI.

This page is about server targets. A design for a managed cloud does not read these settings yet.

## Choosing a runtime

OpsCrew never switches the server by itself. When it builds the app's image from its own
Dockerfile and the plan names no runtime, `npx opscrew design` proposes one, with the command and
the lines `opscrew/plan.yaml` would change:

- **Daphne**, only for a Django app that uses Channels and installs Daphne;
- else **a server the app installs:** Granian, Gunicorn with Uvicorn's workers (an ASGI app that
  installs both), Uvicorn, Hypercorn or Gunicorn, the first of these the app can be served by;
- else **Uvicorn** for an app served over ASGI and **Gunicorn** for one served over WSGI.

To choose one:

```bash
npx opscrew design --set build.pythonRuntime=uvicorn
npx opscrew adapt       # writes the Dockerfile and .dockerignore in its pull request
npx opscrew provision   # updates the deploy
```

Design records how the server calls the app as `app.build.pythonInterface`, from the application
it found in the app's code, and lists what changed in the plan. It refuses, and writes nothing,
when the runtime can't serve the app; the message says which runtime can.

Design reads the Python settings from three places, and the first that sets a field wins:

1. `--set build.pythonRuntime=<value>` and `--set build.pythonWorkers=<value>` on
   `npx opscrew design`;
2. `app.build` in [`opscrew/declared.yaml`](declared-app.md);
3. `app.build` in `opscrew/plan.yaml`, as an earlier design or your own edit left it.

**With your own Dockerfile** (`builder: own-dockerfile`), OpsCrew never rewrites the Dockerfile
or its entrypoint. `pythonRuntime` is allowed there: it tells OpsCrew which server your image
runs, for the time a stopping container gets and for
[the check](#the-check-before-the-plan-is-written). Every other setting on this page is left out
of the plan, and design lists the ones you gave: make those changes in your Dockerfile.

### Which servers count as installed

For a project that installs with pip, OpsCrew's image runs `pip install -r requirements.txt` in
the app's folder. So a server counts as installed only when `requirements.txt` lists it, itself
or through a file it includes with `-r`. Design follows those includes inside the repository,
each file once and up to 5 deep. A server listed only in another file, such as
`requirements-dev.txt`, or only in a `-c` constraints file, is not installed, and design does not
propose it as one the app installs. Poetry, uv and Pipenv projects use the project's own
dependencies.

When the app's dependencies don't install the server you choose, the image installs a release
OpsCrew pins. Yours stays when it is there, and the build fails with a plain message when it is
too old (see [Troubleshooting](#troubleshooting)).

## What OpsCrew's Python images have in common

- **A non-root user.** The app runs as user 10001, under [tini](https://github.com/krallin/tini).
  The app's files in the image belong to root, so the app can't change its own code.
- **`/tmp` in memory.** On a server, `/tmp` is in memory and only the app's user can open it.
  Gunicorn keeps its workers' heartbeat files there.
- **Forwarded headers.** Requests reach the app through OpsCrew's proxies. Gunicorn and Uvicorn
  trust the `X-Forwarded-*` headers only from private and loopback addresses, never from any
  address. Granian, Hypercorn and Daphne have no such setting, so they pass the headers on and the
  app's framework decides (for Django, `SECURE_PROXY_SSL_HEADER`).
- **Django.** Static files are collected in the build. When `manage.py` is in a subfolder, the
  server runs from there, with the module name the settings use.
- **Workers, cron jobs and the release command** run from the same image with their own command,
  without the web server's steps (see [Workers and cron jobs](workers-and-cron.md)).

## Settings

All of these are optional fields of `app.build`. `pythonRuntime` and `pythonWorkers` can be given
as `npx opscrew design --set build.<setting>=<value>`; set the others in `opscrew/declared.yaml`
or `opscrew/plan.yaml`.

| Setting | What it sets | Values | When left out |
|---|---|---|---|
| `pythonRuntime` | the server | see [The runtimes](#the-runtimes) | the framework's server, as before |
| `pythonInterface` | how the server calls the app | `asgi`, `wsgi` | the application design found |
| `pythonWorkers` | worker processes | 1 to 64, or `auto` | sized at start |
| `pythonWorkerMemoryMb` | memory the sizer budgets per worker, in MB | 32 to 16384 | the runtime's own |
| `pythonMaxRequests` | requests a worker serves before it is replaced | 0 to 100,000 | 0, never replaced |

- **`pythonInterface`** matters for Django, which has both an ASGI and a WSGI application, on
  Granian and Hypercorn, which serve both. Design refuses an interface the runtime doesn't serve
  or the app has no application for. Granian's own interface, RSGI, is only for your own
  Dockerfile: OpsCrew finds only ASGI and WSGI applications in an app's code.
- **`pythonWorkers` and `pythonWorkerMemoryMb`** are refused for Daphne, which runs one process.
- **`pythonMaxRequests`** is for Gunicorn, Uvicorn and Hypercorn. A tenth of it is added at
  random to each worker's count, so the workers aren't all replaced at once. Design refuses it for
  Granian and Daphne, which have no such setting.
- Every setting but `pythonRuntime` needs a runtime and the Dockerfile OpsCrew writes. Design
  refuses one you give without them. One that only an earlier `opscrew/plan.yaml` holds is left
  out, and design shows the line it removed.

The plan's hash covers all of them.

## Workers and memory

OpsCrew does not fix the number of workers in the image. When the container starts, its
entrypoint reads the container's CPU and memory limits and works the count out:

```text
workers = the smaller of  CPUs (rounded up) × workers per CPU
                     and  (memory − reserve) ÷ memory per worker
```

The result is at least 1 and at most 64.

| Runtime | Workers per CPU | Reserve | Memory per worker |
|---|---|---|---|
| `gunicorn` | 2 | 96 MiB | 64 MiB |
| `gunicorn-uvicorn` | 1 | 96 MiB | 80 MiB |
| `uvicorn` | 1 | 96 MiB | 80 MiB |
| `granian` | 1 | 64 MiB | 64 MiB |

The reserve is for the server's main process and the system. Where the container has no limit of
its own, the sizer uses 2 CPUs and 512 MiB. A Gunicorn app in a container with 2 CPUs and
1024 MiB gets 4 workers: the CPUs allow 4, the memory 14.

The first lines of the app's log show the result and where each figure came from:

```text
opscrew: Python workers: 4, sized by min(2 x 2, (1024 - 96) / 64); container: CPU 2 (cgroup v2), memory 1024 MiB (cgroup v2)
```

To change it:

- `pythonWorkers` sets the count yourself, and the sizer no longer works one out.
- `pythonWorkerMemoryMb` changes the memory per worker in the formula. Raise it for an app whose
  workers use a lot of memory, and the sizer starts fewer of them.
- `app.memoryMb` in `opscrew/plan.yaml` gives the container more memory.

### The warning about memory

A count you set yourself can need more memory than the container has, and so can a single worker
with a large `pythonWorkerMemoryMb`. Design then warns with the figures, and the container's log
has a matching `opscrew: warning:` line:

```text
8 Python workers at 64 MiB each, plus 96 MiB for the server, need 608 MiB, more than the 512 MiB the container has; lower pythonWorkers or pythonWorkerMemoryMb, or give the app more memory.
```

The plan is still written. If the app does run out of memory, lower `pythonWorkers` or
`pythonWorkerMemoryMb`, or raise `app.memoryMb`.

### Hypercorn runs one worker

In OpsCrew's image Hypercorn runs one worker. With more, the Hypercorn release OpsCrew pins loses
the requests in flight when the app stops
([pgjones/hypercorn#386](https://github.com/pgjones/hypercorn/issues/386)). Design says so on
every Hypercorn plan. When the plan sets `pythonWorkers` above 1 or `pythonWorkerMemoryMb`, it
warns that the setting is not applied. For more workers, choose Granian or Uvicorn.

## Stops, restarts and deploys

On a deploy, [kamal-proxy](https://github.com/basecamp/kamal-proxy) stops sending new requests to
the old copy of the app and gives it the drain time to finish the ones it has: 30 seconds unless
you set `deploy.drainSeconds` (see [Deploys without downtime](zero-downtime.md)). The server gets
the same time as its graceful shutdown, and Docker waits 10 seconds more before it kills the
container.

**Daphne is the exception.** It has no graceful shutdown: when it is told to stop, it cancels the
requests in flight.

- **A deploy lets them finish.** kamal-proxy drains the old copy first, for the drain time, and
  only then is Daphne stopped.
- **A plain stop or restart cancels them.**
  [`npx opscrew stop` and `npx opscrew restart`](start-stop.md), or a restart of the server, stop
  the container with no drain in front of it. Do those when a cut request does no harm, or choose
  Uvicorn or Granian, which let their requests finish.

## The check before the plan is written

For a plan that sets `pythonRuntime`, design checks the app's own settings before it writes
anything. It reads only what the deployed image runs:

- Django's settings in the app's folder, without development and test modules;
- the `gunicorn.conf.py` in the app's folder, for `gunicorn` and `gunicorn-uvicorn`;
- with your own Dockerfile: that Dockerfile and the `.sh` scripts its `ENTRYPOINT` and `CMD` name;
- with Railpack: the `web:` line of the app's `Procfile`;
- the debug rules of `npx opscrew scan` for Django and Flask, on the app's code (see
  [Security](security.md)).

Another Dockerfile, script or settings file in the repository is not read.

**A serious finding refuses the plan,** and nothing is written. Each line names the file, the line
and the change to make. These are serious:

- the server restarts when the app's files change (`--reload`);
- the app is served by a development server (`manage.py runserver`, `flask run`);
- Flask's or Django's debug mode is on in production;
- Django's `SECRET_KEY` is written in the settings, or has a fallback value there.

**A lesser finding is shown as a warning** and the plan is written: the server trusts forwarded
headers from any address, Django's `SECRET_KEY` falls back to a random key, or Django takes the
request's scheme from a header any client can send.

Design knows the names of the app's environment variables, never their values, so a value you set
later, such as `DEBUG=1`, is not part of this check.

## After you change a setting

The server's command and its workers' budget are written into the Dockerfile, and
`npx opscrew adapt` leaves a Dockerfile that exists as it is. When the plan's Python settings no
longer match the Dockerfile in the repository, design warns. Then:

1. delete the Dockerfile;
2. run `npx opscrew analyze`, `npx opscrew design` and `npx opscrew adapt`, which writes the
   Dockerfile for the plan;
3. merge adapt's pull request and run `npx opscrew provision`.

## Troubleshooting

- **"`pythonRuntime` … serves only …, and this is a Flask app."** The runtime can't serve the
  app's framework. The message names the runtimes that can.
- **"… serves only ASGI apps, and OpsCrew found only a WSGI application in this app."** Choose a
  runtime for the application the app has, or add the other one (for Django, its `asgi.py`).
- **"OpsCrew found no ASGI or WSGI application in the app's code."** OpsCrew's Dockerfile starts
  the server with a module and its callable, such as `main:app`. Check that `npx opscrew analyze`
  reads the app's own folder, or build with your own Dockerfile.
- **"Railpack builds this app's image … and starts Gunicorn …, not `pythonRuntime` …."** Set
  `app.build.builder` to `generated-dockerfile`, so OpsCrew writes the Dockerfile for the runtime
  you chose, or remove `pythonRuntime`.
- **"`--set build.pythonRuntime` is only for a Python app whose image OpsCrew builds."** The app
  is not a Python app, or it has no image (a static site, a shared hosting account).
- **The build fails with "OpsCrew: uvicorn … is installed, and OpsCrew needs … or later."** The
  app's dependencies pin a release that lacks a setting the image uses. Require the release the
  message names: Gunicorn 23.0, Uvicorn 0.31 (0.41 with `pythonMaxRequests`), Granian 2.8.5,
  Hypercorn 0.14 (0.16 with `pythonMaxRequests`) or Daphne 4.2.2.
