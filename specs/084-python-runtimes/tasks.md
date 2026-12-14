# Tasks: Native Python Production Runtimes (084)

## Wave 1: Detection & Schema

- [ ] **T8401** Detect `granian`, `hypercorn`, `daphne`, `gunicorn`+`uvicorn`, ASGI/WSGI entrypoints, and Django Channels in `packages/detect` + unit tests
- [ ] **T8402** Add `pythonRuntime`, `pythonInterface`, `pythonWorkers` (schema error on `daphne`), `pythonWorkerMemoryMb`, and `pythonMaxRequests` + validation matrix (hard schema error on build-time fields with `own-dockerfile`, Constitution I) in `packages/plan-schema` and regenerate `declared.schema.json` + `plan.schema.json`

## Wave 2: Cgroup Sizer, Entrypoint & Runtime Renderers

- [ ] **T8403** Implement Python cgroup worker sizer, `tini` POSIX entrypoint (drain alignment, non-web Celery/RQ passthrough, `/tmp` tmpfs `0700`), and SC-8401 byte-identical regression test in `packages/iac-templates`
- [ ] **T8404** Implement hardened `gunicorn` & `gunicorn-uvicorn` / multi-worker `uvicorn` renderers (`--worker-tmp-dir /tmp`, `--graceful-timeout`, scoped `--forwarded-allow-ips`) + Django/FastAPI/Flask fixtures + unit & `OPSCREW_DOCKER_TESTS=1` smoke tests
- [ ] **T8405** Implement hardened `granian`, `hypercorn`, and `daphne` renderers + fixtures + unit & `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`, in-flight `SIGTERM` drain) smoke tests

## Wave 3: SecOps, Agents Wiring & Documentation

- [ ] **T8406** Add Python runtime SecOps checks (`--reload` in prod, `DEBUG=True`, proxy trust, Django `SECRET_KEY`) in `packages/secops` + unit tests
- [ ] **T8407** Wire `pythonRuntime` proposal-with-plan-diff, memory-overcommit warning, and `--set build.pythonRuntime|pythonWorkers` in `packages/agents`, and write `docs/guide/python-runtimes.md`
