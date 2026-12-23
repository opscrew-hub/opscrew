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

## Lead decisions (Wave 1, 2026-12-23)

- **Release gate:** `ENABLED_JS_RUNTIMES` starts empty, like 084's and 085's, with its test seam in
  `@opscrew/plan-schema/testing`. A later task opens each runtime once its smoke tests pass on
  amd64 and arm64. Until then every `jsRuntime`, `node` included, is refused with a plain message.
- **Field kinds:** `jsRuntime` and `denoPermissions` only shape the Dockerfile OpsCrew writes, so
  both are refused with `own-dockerfile`, Railpack and Buildpacks. The message for the last two
  proposes `generated-dockerfile`. This differs from 085, where the runtime also tunes Compose.
- **Frameworks:** `bun` and `deno` take only apps that run a server of their own (the frameworks the
  generated Dockerfile starts as a plain Node server, plus Elysia, Oak and Fresh). Next.js, static
  sites and the like are refused with them. `node` takes every framework the generated Dockerfile
  starts with Node.
- **`denoPermissions`:** the grammar applies to each entry, and duplicates of one permission are
  refused. Path values may not hold `..`. `hrtime` is left out: Deno 2
  removed the flag (research.md).
- **Detection:** `detectJsRuntime(root, appDir)` stands alone, like `detectRubyRuntime`. A Bun
  lockfile alone means Bun is the package manager, not the runtime, so it is never enough.
- **The matrix is design's to check:** the plan holds no framework, so the schema can't refuse
  Next.js with Bun. Design checks `JS_RUNTIME_MATRIX` (T8607), as with Ruby.
