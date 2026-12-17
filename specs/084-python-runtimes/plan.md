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

## Lead decisions

- **Read-only root file system (T8404 review, 2026-12-17):** production Compose does not set
  `read_only: true` for the Python runtimes in this feature, matching 083's PHP runtimes. The code
  stays root-owned, `/tmp` is a 0700 tmpfs owned by uid 10001, and the smoke tests run the image
  with `--read-only` to prove it works that way. A read-only root in production would break apps
  that write caches to `$HOME`, and Swarm can't mount a tmpfs with a mode. Turning it on across
  server, cloud and Portainer Compose is a later decision for both runtimes together.
- **Gunicorn sync workers keep the 30 s `--timeout`** (Gunicorn's default and the existing
  generated Django image's); the drain is handled by `--graceful-timeout`.
- **Hypercorn runs one worker (T8405, 2026-12-17):** in 0.18.0, a stop with more than one worker
  terminates busy workers once the first idle one exits (upstream issue pgjones/hypercorn#386,
  fix proposed in PR #387), so requests in flight are lost. With one worker it drains. OpsCrew
  runs Hypercorn with one worker until a pinned release fixes it; the plan says so when the sizer
  or `pythonWorkers` would give more, and proposes Granian or Uvicorn for more workers.
- **Hypercorn serves WSGI** (its CHANGELOG, 0.14.0; `wrap_app` in 0.18.0): its matrix row takes
  both interfaces and Flask.
- **Daphne doesn't drain on stop (T8405):** on SIGTERM Twisted cancels every request in flight,
  and Daphne 4.2.3 has no setting for it. At a deploy kamal-proxy drains the old container before
  it stops, so rollouts don't lose requests; a plain stop or restart does. The guide says so, and
  design proposes Daphne only for Channels apps.

## Lead decisions (T8407, 2026-12-17)

- **When design checks:** design runs the Python SecOps checks only when the plan sets `pythonRuntime`. Plans without one design as before.
- **The Procfile:** design should hand `checkPythonRuntimeConfig` the Procfile's `web:` line as itself, not as a made-up `.sh` file. T8407 may make that small change in `packages/secops/src/python-runtime/`.
- **A stale Dockerfile:** an existing Dockerfile has the server command and the sizer's budget baked in. Design only warns about it (delete it, then analyze, design and adapt again). A path that rewrites it is outside 084.
- **Managed clouds:** `build.python*` is outside 084's scope there, and the guide says so.
- **The CLI's help text:** T8407 may add `build.python*` to the CLI's `--set` help, as T8312 did for `build.php*`.
- **083 and 084's `--set` readers:** 083's `phpSetFlags` refuses any unknown `build.*` flag, while 084's `pythonSetFlags` reads only `build.python*` and passes the rest on. Whichever wave merges second chains the two in `design/run.ts`, with a test that each wave's flags reach its own reader.
- **Flask's debug in code** (the T8407 review, finding 4):
  - `app.run(debug=True)` under an `if __name__ == "__main__":` guard warns (medium) with OpsCrew's Dockerfile, since no runtime runs that block. Outside such a guard it refuses.
  - Design honours `opscrew/scan.yaml`'s ignores for `config/flask-debug` and `config/django-debug`.
- **RSGI:** `pythonInterface: rsgi` is refused with OpsCrew's Dockerfile, because detection finds no RSGI application. The renderer's RSGI path stays for a later detection of one.
- **The sizer's plan step:** `plan.yaml` holds no CPU count (a server type is only a name, and a server of the user's own has none), so the Dockerfile renders no fallback. The sizer's chain is: the cgroup, then `OPSCREW_PYTHON_FALLBACK_*`, then the server's own CPU count (`nproc`), then 2 CPUs and 512 MiB. The container's environment carries `OPSCREW_PYTHON_FALLBACK_MEMORY_MB` from `app.memoryMb` (Compose, Swarm and Portainer), not the Dockerfile, which adapt never rewrites. This came from the T8407 review and is fixed in T8407. `@opscrew/iac-templates` exports the Python runtime names and matrix helpers that design reuses.
- **Requirement includes:** an include counts only when the image copies its file (`requirements*.txt` in the app's folder). A requirement with an environment marker counts as installed.
- **A test seam:** `@opscrew/plan-schema` may export a test-only way to set the Python release gate, so tests don't mock its internal path.
