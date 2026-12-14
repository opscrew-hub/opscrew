# Specification: Native Python Production Runtimes (084)

**Feature:** `084`

## Goal

Give Python web apps first-class, deterministic, cgroup-sized, hardened container support across
production WSGI/ASGI/RSGI servers — **Gunicorn** (WSGI & `UvicornWorker` ASGI), **Uvicorn**
(multi-worker ASGI), **Granian** (ASGI/WSGI/RSGI), **Hypercorn** (ASGI), and **Daphne** (Django
Channels ASGI) — while preserving OpsCrew's non-negotiable security posture (`uid 10001`,
`cap_drop: ALL`, `no-new-privileges`, `tini` graceful drain, Constitution I & IV) and byte-identical
output for existing Python plans.

## Functional Requirements

- **FR-8401 (Detection in `@opscrew/detect`):** Detect `granian`, `hypercorn`, `daphne`, `uvicorn`,
  `gunicorn`, `channels` (Django ASGI), ASGI vs WSGI entrypoints (`asgi.py` vs `wsgi.py`, FastAPI,
  Starlette, Litestar, Quart, Flask, Django), and `uv`/`poetry`/`pip` lockfiles.
- **FR-8402 (Schema in `@opscrew/plan-schema`):** Add optional hash-bound fields on `app.build`:
  - `pythonRuntime?: "gunicorn" | "gunicorn-uvicorn" | "uvicorn" | "granian" | "hypercorn" | "daphne"`
  - `pythonInterface?: "wsgi" | "asgi" | "rsgi"` (validated against runtime compatibility)
  - `pythonWorkers?: number | "auto"` (`1..64` or `"auto"`; **hard schema error** when `pythonRuntime === "daphne"`, since Daphne is single-process)
  - `pythonWorkerMemoryMb?: number`
  - `pythonMaxRequests?: number` (`0..100000`, Gunicorn `--max-requests` + jitter)
  - Enforce `pythonRuntime × builder × framework` validation (hard schema error on build-time
    fields with `own-dockerfile` per Constitution I, stripped with an explicit plan-diff line by
    `design`; `railpack` refuses explicit non-default runtimes and proposes `builder: "dockerfile"`).
    Regenerate JSON schemas.
- **FR-8403 (Hardened Renderers & Cgroup Sizer in `@opscrew/iac-templates`):**
  - Reuse shared cgroup sizer pattern (`v2`/`v1`/`max` fallback → plan resources → `2` CPU / `512` MiB)
    with per-runtime `cpu_multiplier`, `reserve_mb`, and `per_worker_mb`.
  - Render hardened Dockerfiles under pinned `tini`, `uid 10001`, `PYTHONDONTWRITEBYTECODE=1`,
    `PYTHONUNBUFFERED=1`, `/tmp` tmpfs `mode=0700`, `--worker-tmp-dir /tmp` (Gunicorn),
    drain timeouts aligned to `deploy.drainSeconds` & `kamal-proxy --drain-timeout` (`granian --workers-kill-timeout`,
    `gunicorn --graceful-timeout`, `uvicorn --timeout-graceful-shutdown`, `hypercorn --graceful-timeout`),
    `kamal-proxy --forward-headers` + proxy header trust scoped to target ingress (requiring `gunicorn >= 23.0`
    for CIDR `--forwarded-allow-ips`), and non-web process command passthrough (Celery/RQ/cron).
- **FR-8404 (SecOps & Agents Wiring):**
  - Add static SecOps checks (forbid `--reload` in production start commands, warn on
    `--forwarded-allow-ips *` outside trusted private ingress, fail on `DEBUG=True` / `DJANGO_DEBUG=1`
    in production, require `SECRET_KEY` fail-fast on Django).
  - Wire `analyze`, `design` (explicit plan-diff proposal, memory-overcommit warning, `--set
    build.pythonRuntime=...`), and `docs/guide/python-runtimes.md`.

## Success Criteria

- **SC-8401:** Byte-identical regression test for existing Python plans without `pythonRuntime`.
- **SC-8402:** Fixture apps for Django WSGI, Django Channels (Daphne), FastAPI (`gunicorn-uvicorn`,
  `granian`, `hypercorn`), and Flask passing offline unit tests + `OPSCREW_DOCKER_TESTS=1` smoke
  tests (non-root `10001`, `cap_drop: ALL`, `read_only: true`, HTTP 200, in-flight `SIGTERM` drain,
  `amd64`/`arm64`).
- **SC-8403:** Zero secrets in generated Dockerfiles, Compose files, or image layers (Constitution IV).
