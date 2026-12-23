# Specification: Native JavaScript/TypeScript Runtimes — Bun, Deno & Node Hardening (086)

**Feature:** `086`

## Goal

Add first-class, hardened container runtimes for **Bun** (`oven/bun`) and **Deno**
(`denoland/deno` with cached deps and least-privilege permissions), plus opt-in cgroup-aware
`--max-old-space-size` / `tini` drain hardening for **Node.js**, while keeping existing Node.js
plans byte-identical (Constitution I & IV).

## Functional Requirements

- **FR-8601 (Detection in `@opscrew/detect`):** Detect native Bun runtime markers (`bun.lock`/`bun.lockb`
  with `elysia`, `bun:sqlite`, `Bun.serve`, or `engines.bun`), Deno projects (`deno.json`/`deno.jsonc`,
  `deno.lock`, Fresh/Oak/Hono-on-Deno), and Node.js server frameworks.
- **FR-8602 (Schema in `@opscrew/plan-schema`):** Add optional hash-bound fields on `app.build`:
  - `jsRuntime?: "node" | "bun" | "deno"`
  - `denoPermissions?: string[]` (strict grammar `^(net|env|read|write)(=[A-Za-z0-9_.:/-]+(?:,[A-Za-z0-9_.:/-]+)*)?$`
    to prevent CLI argument injection; hard-rejects `all`/`run`/`ffi`/`sys` and arbitrary flags;
    hard schema error if set when `jsRuntime !== "deno"`)
  - Enforce `jsRuntime × builder × framework` matrix (hard schema error on build-time fields with
    `own-dockerfile` per Constitution I, stripped with an explicit plan-diff line by `design`;
    `railpack` refuses explicit `bun`/`deno` and proposes `builder: "dockerfile"`). Regenerate JSON
    schemas.
- **FR-8603 (Pins & Hardened Renderers in `@opscrew/iac-templates`):**
  - Pin multi-arch `oven/bun` and `denoland/deno` digests in `pins.ts`.
  - Render hardened non-root (`uid 10001`), `cap_drop: ALL`, `read_only: true`, `tini`-supervised
    Dockerfiles with `kamal-proxy --forward-headers` and `stop_grace_period >= deploy.drainSeconds + requestDrainBuffer`
    for `bun` (`--frozen-lockfile`), `deno` (`deno cache --frozen` at build + `--cached-only --frozen`
    at runtime with verified read-only `DENO_DIR` or tmpfs overlay, validated `--allow-*` flags),
    and cgroup-aware `--max-old-space-size` entrypoint for `node`.
- **FR-8604 (SecOps, Agents Wiring & Docs):**
  - SecOps checks: warn/fail on Deno `--allow-all` / `-A` in production, uncached remote imports at
    runtime, missing `--frozen-lockfile`, or `NODE_ENV !== production`.
  - Wire `analyze`, `design` (`--set build.jsRuntime=...`), and `docs/guide/js-runtimes.md`.

## Success Criteria

- **SC-8601:** Existing Node.js plans without `jsRuntime` render byte-identically.
- **SC-8602:** Elysia/Hono-on-Bun, Deno Fresh/Oak, and Node fixtures pass offline unit tests +
  `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`, `--network=none` startup, `uid 10001`, `cap_drop: ALL`,
  `read_only: true`, HTTP 200, `SIGTERM` drain).
- **SC-8603:** Zero secrets in image layers or build args (Constitution IV).
