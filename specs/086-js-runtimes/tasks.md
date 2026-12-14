# Tasks: Native JavaScript/TypeScript Runtimes (086)

## Wave 1: Detection & Schema

- [ ] **T8601** Detect native Bun (`elysia`, `Bun.serve`, `engines.bun`) and Deno (`deno.json`/`deno.lock`, Fresh/Oak/Hono) projects in `packages/detect` + unit tests
- [ ] **T8602** Add `jsRuntime` (`node | bun | deno`) and strict-grammar `denoPermissions` (anti-arg-injection) + validation matrix (hard schema error on build-time fields with `own-dockerfile`, Constitution I) in `packages/plan-schema` and regenerate `declared.schema.json` + `plan.schema.json`

## Wave 2: Pins & Hardened Renderers

- [ ] **T8603** Pin multi-arch `oven/bun` and `denoland/deno` digests in `packages/iac-templates/src/pins.ts` and implement Node.js cgroup `--max-old-space-size` entrypoint + SC-8601 byte-identical regression test
- [ ] **T8604** Implement hardened `bun` native runtime renderer + Elysia/Hono fixture + unit & `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`) smoke tests
- [ ] **T8605** Implement hardened `deno` native runtime renderer (`deno cache --frozen`, baked `DENO_DIR`, scoped `--allow-*`) + Fresh/Oak fixture + unit & `OPSCREW_DOCKER_TESTS=1` (`--network=none`) smoke tests

## Wave 3: SecOps, Agents Wiring & Documentation

- [ ] **T8606** Add JS/TS runtime SecOps checks (Deno `--allow-all`/`-A`, uncached runtime imports, `NODE_ENV`) in `packages/secops` + unit tests
- [ ] **T8607** Wire `jsRuntime` proposal-with-plan-diff and `--set build.jsRuntime=...` in `packages/agents`, and write `docs/guide/js-runtimes.md`
