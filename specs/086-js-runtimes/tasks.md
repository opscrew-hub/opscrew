# Tasks: Native JavaScript/TypeScript Runtimes (086)

## Wave 1: Detection & Schema

- [x] **T8601** Detect native Bun (`elysia`, `Bun.serve`, `engines.bun`) and Deno (`deno.json`/`deno.lock`, Fresh/Oak/Hono) projects in `packages/detect` + unit tests
  - **Owns:** `packages/detect/src/js-runtime.ts`, its test and `packages/detect/src/index.ts`. **Effort:** medium.
  - Accept also (lead, 2026-12-23): `detectJsRuntime(root, appDir)` returns the runtime, the signals that decided it, the declared version and the entry file or start task. One test per marker in FR-8601, and one each for: a Bun lockfile with a Node server stays `node`; a `deno.json` used only for tooling beside a `package.json` start script stays `node`; a monorepo member reads its own folder first.
- [x] **T8602** Add `jsRuntime` (`node | bun | deno`) and strict-grammar `denoPermissions` (anti-arg-injection) + validation matrix (hard schema error on build-time fields with `own-dockerfile`, Constitution I) in `packages/plan-schema` and regenerate `declared.schema.json` + `plan.schema.json`
  - **Owns:** `packages/plan-schema/**`. **Effort:** medium.
  - Accept also (lead, 2026-12-23): the gate, field kinds, frameworks and permission rules in `plan.md`, "Lead decisions (Wave 1)"; the declared app takes the same fields as the plan; a plan without them keeps its bytes and its hash.

## Wave 2: Pins & Hardened Renderers

- [ ] **T8603** Pin multi-arch `oven/bun` and `denoland/deno` digests in `packages/iac-templates/src/pins.ts` and implement Node.js cgroup `--max-old-space-size` entrypoint + SC-8601 byte-identical regression test
  - Accept also (Wave 1 report, 2026-12-23): a health probe for Bun and Deno images, which may hold no `node`; `app.build.probe` gets a value for each (shared: plan-schema).
- [ ] **T8604** Implement hardened `bun` native runtime renderer + Elysia/Hono fixture + unit & `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`) smoke tests
- [ ] **T8605** Implement hardened `deno` native runtime renderer (`deno cache --frozen`, baked `DENO_DIR`, scoped `--allow-*`) + Fresh/Oak fixture + unit & `OPSCREW_DOCKER_TESTS=1` (`--network=none`) smoke tests

## Wave 3: SecOps, Agents Wiring & Documentation

- [ ] **T8606** Add JS/TS runtime SecOps checks (Deno `--allow-all`/`-A`, uncached runtime imports, `NODE_ENV`) in `packages/secops` + unit tests
- [ ] **T8607** Wire `jsRuntime` proposal-with-plan-diff and `--set build.jsRuntime=...` in `packages/agents`, and write `docs/guide/js-runtimes.md`
  - Accept also (Wave 1 report, 2026-12-23): design refuses a framework outside `JS_RUNTIME_MATRIX` for the chosen runtime, and a static site, with a message naming the runtimes that fit; it reads Elysia, Oak and Fresh from `detectJsRuntime`, since `detectProject` does not list them. A Next.js app with `engines.bun` is detected as Bun and must be refused there, with a test.
