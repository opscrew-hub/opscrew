# Implementation Plan: Native JavaScript/TypeScript Runtimes (086)

**Feature:** `086`

## Architecture

1. **Wave 1 — Detection & Schema (`@opscrew/detect`, `@opscrew/plan-schema`, `schemas/`):**
   - Detect native Bun & Deno projects (`deno.json`, `deno.lock`, Elysia, Fresh, Oak, `Bun.serve`).
   - Add `jsRuntime` and strict-grammar `denoPermissions` + validation matrix (hard schema error on
     build-time fields with `own-dockerfile`, Constitution I) in `packages/plan-schema`; regenerate
     JSON schemas.
2. **Wave 2 — Pins & Hardened Renderers (`@opscrew/iac-templates`):**
   - Pin multi-arch `oven/bun` and `denoland/deno` digests in `pins.ts`.
   - Implement `bun`, `deno`, and cgroup-aware `node` renderers + fixtures + SC-8601 regression
     test + `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`, `--network=none`) smoke tests.
3. **Wave 3 — SecOps, Agents Wiring & Docs (`@opscrew/secops`, `@opscrew/agents`, `docs/guide/`):**
   - SecOps checks (Deno `-A`/`--allow-all`, frozen lockfiles, `NODE_ENV`), `design` wiring, and
     `docs/guide/js-runtimes.md`.
