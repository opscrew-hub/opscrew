# Tasks: Native Python Production Runtimes (084)

## Wave 1: Detection & Schema

- [X] **T8401** Detect `granian`, `hypercorn`, `daphne`, `gunicorn`+`uvicorn`, ASGI/WSGI entrypoints, and Django Channels in `packages/detect` + unit tests
- [X] **T8402** Add `pythonRuntime`, `pythonInterface`, `pythonWorkers` (schema error on `daphne`), `pythonWorkerMemoryMb`, and `pythonMaxRequests` + validation matrix (hard schema error on build-time fields with `own-dockerfile`, Constitution I) in `packages/plan-schema` and regenerate `declared.schema.json` + `plan.schema.json`

## Wave 2: Cgroup Sizer, Entrypoint & Runtime Renderers

- [ ] **T8403** Implement Python cgroup worker sizer, `tini` POSIX entrypoint (drain alignment, non-web Celery/RQ passthrough, `/tmp` tmpfs `0700`), and SC-8401 byte-identical regression test in `packages/iac-templates`
- [ ] **T8404** Implement hardened `gunicorn` & `gunicorn-uvicorn` / multi-worker `uvicorn` renderers (`--worker-tmp-dir /tmp`, `--graceful-timeout`, scoped `--forwarded-allow-ips`) + Django/FastAPI/Flask fixtures + unit & `OPSCREW_DOCKER_TESTS=1` smoke tests
  - Accept also (from the Wave 1 build, 2026-12-16): confirm against the pinned versions' official docs that `uvicorn-worker` is the uvicorn worker class for Gunicorn and counts as uvicorn in detection, and add `ENABLED_PYTHON_RUNTIMES` entries only once each runtime's smoke tests pass on native amd64 and arm64.
  - Accept also (from the #404 review, 2026-12-16): for a Django app in a `src/` layout (`src/manage.py`, settings naming `config.wsgi.application`), run the server with the settings' dotted module name from the `manage.py` folder (`--chdir`), not `src.config.wsgi:application`.
  - Accept also (from T8403, 2026-12-16): wire T8403's pieces into the renderers: the Dockerfile installs the pinned tini (reuse `TOOLS.tini` from 083's `pins.ts` once 083 is on main, else add the same pin) and sets `ENTRYPOINT` to `PYTHON_IMAGE_ENTRYPOINT`; Compose gets `PYTHON_TMPFS`, `user: 10001:10001`, `OPSCREW_PYTHON_DRAIN_SECONDS` from `deploy.drainSeconds` and `stop_grace_period` from `pythonStopGraceSeconds`; kamal-proxy gets `--forward-headers`. Pass `pythonMaxRequests` as Gunicorn's max requests plus jitter. Once 083's `src/php/sizer.ts` is on main, fold the cgroup-reading shell both sizers share into one internal helper.
- [ ] **T8405** Implement hardened `granian`, `hypercorn`, and `daphne` renderers + fixtures + unit & `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`, in-flight `SIGTERM` drain) smoke tests
  - Accept also (from the Wave 1 build, 2026-12-16): confirm against the pinned versions' official docs whether granian and daphne have a max-requests setting (Wave 1 refuses `pythonMaxRequests` for both) and whether Hypercorn serves WSGI (Wave 1 lists it as `asgi` only); fix `PYTHON_RUNTIME_MATRIX` to match, and enable each runtime in `ENABLED_PYTHON_RUNTIMES` only once its smoke tests pass on native amd64 and arm64.

## Wave 3: SecOps, Agents Wiring & Documentation

- [ ] **T8406** Add Python runtime SecOps checks (`--reload` in prod, `DEBUG=True`, proxy trust, Django `SECRET_KEY`) in `packages/secops` + unit tests
- [ ] **T8407** Wire `pythonRuntime` proposal-with-plan-diff, memory-overcommit warning, and `--set build.pythonRuntime|pythonWorkers` in `packages/agents`, and write `docs/guide/python-runtimes.md`
  - Accept also (from T8405, 2026-12-17, see plan.md Lead decisions): design proposes Daphne only for Channels apps; the plan notes Hypercorn runs one worker (and proposes Granian or Uvicorn for more); the guide says Daphne cancels requests in flight on a plain stop or restart while deploys drain through kamal-proxy. Also (T8405 review, 2026-12-17): design passes `renderDockerAssets` the entrypoint that matches the chosen interface (Granian picks ASGI for Django when `pythonInterface` is unset, so the ASGI target, never detection's WSGI one); an explicit `pythonWorkers` above 1 or a `pythonWorkerMemoryMb` on Hypercorn is reported in the plan, since the image runs one worker.
  - Accept also (from the Wave 1 build, 2026-12-16): check `PYTHON_RUNTIME_MATRIX[rt].frameworks` and Railpack's framework default against detection; on `own-dockerfile`, strip the build-time and runtime-env fields (`PYTHON_BUILD_FIELD_KINDS`) with a plan diff; fill `pythonInterface` from `detectPythonRuntime().interface`.
  - Accept also (from the #404 review, 2026-12-16): a server listed only in a `requirements-*.txt` other than `requirements.txt`, or only behind a `-r`/`-c` include, is not installed by the generated image (`pip install -r requirements.txt`); design must not propose it as installed, or detection must follow includes (inside the repository, with depth and cycle limits).
