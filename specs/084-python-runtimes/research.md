# Research: Native Python Production Runtimes (084)

**Date:** 2026-12-14 · **Sources:** Official documentation (Gunicorn, Uvicorn, Granian, Hypercorn, Daphne, Django, FastAPI, OpsCrew codebase).

## 1. Current State in OpsCrew (`0.2.17`)

- **Already supported:** `python-fastapi` (single-process `uvicorn`), `python-django` (`gunicorn` WSGI), `python-generic` (`gunicorn`), `uv.lock` / `poetry.lock` / `requirements.txt` detection, Celery/RQ background workers, Alembic/Django/Flask-Migrate release migrations.
- **Missing production runtime capabilities:**
  1. **Multi-worker ASGI (`gunicorn` + `uvicorn.workers.UvicornWorker` or `uvicorn --workers`):** FastAPI currently runs single-process `uvicorn` without cgroup-aware worker sizing.
  2. **Granian (`granian`):** Rust-based WSGI/ASGI/RSGI server (Python's equivalent to RoadRunner/FrankenPHP) with native HTTP/1.1 + HTTP/2 and threading/process workers.
  3. **Hypercorn (`hypercorn`):** ASGI server supporting HTTP/1.1, HTTP/2 (h2c), and WebSockets behind `kamal-proxy`.
  4. **Daphne (`daphne`):** Django Channels official single-process ASGI server (WebSockets + HTTP; no `--workers` flag).
  5. **Cgroup-aware worker sizing & graceful drain:** Explicit `--workers` derived from container cgroup CPU/memory limits (never host CPU count), `tini` PID 1 signal forwarding, `--graceful-timeout` aligned to `kamal-proxy --drain-timeout` and `stop_grace_period`, and `--forwarded-allow-ips` / `--proxy-headers` scoped to OpsCrew's ingress network.

## 2. Runtime Decisions & Hardening

- **Ingress & trusted proxy headers:** On server targets (`Caddy → kamal-proxy --forward-headers → app:8000`), restrict `--forwarded-allow-ips` (Gunicorn/Uvicorn) and proxy-header trust to `kamal-proxy`'s internal Docker subnet (or cloud LB CIDRs on managed clouds). Note: Gunicorn CIDR support requires `gunicorn >= 23.0` — pin/check minimum version or fail closed at render time.
- **Cgroup-aware worker sizer:** Same shared cgroup v2/v1/`max`/v1-sentinel fallback pattern as Feature `083` (`OPSCREW_PLAN_CPU`/`OPSCREW_PLAN_MEMORY_MB` → `2` CPU / `512` MiB):
  - `gunicorn` (WSGI): `cpu_multiplier = 2`, `reserve_mb = 96`, `per_worker_mb = 64` (with `worker_tmp_dir = /dev/shm` or `/tmp` so heartbeat never stalls on overlayfs).
  - `gunicorn-uvicorn` / `uvicorn` (ASGI): `cpu_multiplier = 1`, `reserve_mb = 96`, `per_worker_mb = 80`.
  - `granian` (ASGI/WSGI/RSGI): `cpu_multiplier = 1`, `reserve_mb = 64`, `per_worker_mb = 64`.
  - `hypercorn`: `cpu_multiplier = 1`, `reserve_mb = 96`, `per_worker_mb = 80`.
  - `daphne`: single-process only (no `--workers` flag; `pythonWorkers` is a schema error on `daphne`).
- **Graceful drain:** Align `gunicorn --graceful-timeout`, `uvicorn --timeout-graceful-shutdown`, `granian --workers-kill-timeout` (version-pinned flag), and `hypercorn --graceful-timeout` to `deploy.drainSeconds` with `stop_grace_period >= deploy.drainSeconds + requestDrainBuffer` under pinned `tini`.
- **Non-root & read-only rootfs:** Run as `uid 10001:10001`, `cap_drop: ALL`, `no-new-privileges`, `/tmp` tmpfs `mode=0700,uid=10001,gid=10001`, `PYTHONDONTWRITEBYTECODE=1`, `PYTHONUNBUFFERED=1`.
- **Existing plans (backward compatibility):** Existing Python plans without `app.build.pythonRuntime` MUST render byte-identically.
