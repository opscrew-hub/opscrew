# Implementation Plan: Native Python Production Runtimes (084)

**Feature:** `084`

## Architecture

1. **Wave 1 — Detection & Schema (`@opscrew/detect`, `@opscrew/plan-schema`, `schemas/`):**
   - Detect `granian`, `hypercorn`, `daphne`, `gunicorn`+`uvicorn`, ASGI/WSGI targets, and
     Django Channels in `packages/detect`.
   - Add `pythonRuntime`, `pythonInterface`, `pythonWorkers` (schema error on `daphne`),
     `pythonWorkerMemoryMb`, and `pythonMaxRequests` + validation matrix (hard schema error on
     build-time fields with `own-dockerfile`, Constitution I) in `packages/plan-schema`;
     regenerate JSON schemas.
2. **Wave 2 — Hardened Renderers, Cgroup Sizer & Smoke Tests (`@opscrew/iac-templates`):**
   - Wire cgroup-aware Python worker sizer + `tini` entrypoint + `kamal-proxy --forward-headers` /
     `stop_grace_period >= deploy.drainSeconds + requestDrainBuffer` alignment + SC-8401
     byte-identical regression test.
   - Implement hardened renderers for `gunicorn` (`>= 23.0` for CIDR `--forwarded-allow-ips`),
     `gunicorn-uvicorn`, `uvicorn`, `granian` (`--workers-kill-timeout`), `hypercorn`, and
     `daphne` (single-process) with fixture apps + `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`)
     in-flight drain smoke tests.
3. **Wave 3 — SecOps, Agents Wiring & Docs (`@opscrew/secops`, `@opscrew/agents`, `docs/guide/`):**
   - Static SecOps checks (`--reload`, `DEBUG=True`, proxy header trust, Django `SECRET_KEY`).
   - `design` plan-diff proposals, `--set` flags, and `docs/guide/python-runtimes.md`.
