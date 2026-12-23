# Research: Native JavaScript/TypeScript Runtimes — Bun, Deno & Node Hardening (086)

**Date:** 2026-12-14 · **Sources:** Official documentation (Bun, Deno, Node.js, OpsCrew codebase).

## 1. Current State in OpsCrew (`0.2.17`)

- **Already supported:** Node.js (`next-standalone`, `node-server` for Express/Fastify/NestJS/Hono/Koa, `static-spa`), `npm`/`pnpm`/`yarn`/`bun` as package managers on Node base images, and Railpack.
- **Missing native runtime support:**
  1. **Bun native runtime (`bun`):** Currently `bun` is only used as a package manager inside a Node image; native `Bun.serve()`, Elysia, Hono-on-Bun, and Bun-compiled single-file executables need a dedicated digest-pinned `oven/bun` slim/distroless runtime.
  2. **Deno native runtime (`deno`):** No `deno.json`/`deno.lock` detection or `denoland/deno` non-root runtime with least-privilege permission flags and Fresh/Oak/Hono-on-Deno support.
  3. **Node.js cgroup memory & graceful drain (`node`):** Derive `--max-old-space-size` from container cgroup memory (`75%` of `memory.max`, falling back to plan memory) so V8 triggers GC before the kernel OOM-killer hits, plus `tini` signal forwarding aligned to `kamal-proxy --drain-timeout`.

## 2. Runtime Decisions & Hardening

- **Bun (`bun`):** Multi-stage build on digest-pinned `oven/bun:<ver>-slim` (Debian), `bun install --frozen-lockfile --production`, non-root `uid 10001`, `cap_drop: ALL`, `no-new-privileges`, pinned `tini`, `NODE_ENV=production`.
- **Deno (`deno`):** Multi-stage build on digest-pinned `denoland/deno:bin-<ver>` + Debian slim/distroless, `deno cache --frozen` during build (`DENO_DIR=/app/.deno-cache`), and runtime execution with **`--cached-only --frozen`** (enforcing zero boot-time downloads; verify read-only `DENO_DIR` in smoke test or mount a tmpfs overlay if Deno writes metadata).
  - **Strict `denoPermissions` grammar (no CLI arg injection):** Validate each entry against an explicit grammar (`^(net|env|read|write)(=[A-Za-z0-9_.:/-]+(?:,[A-Za-z0-9_.:/-]+)*)?$`). Hard-reject `all`, `run`, `ffi`, and `sys` (and any entry containing spaces or leading `-`) unless explicitly opted in via a separate SecOps-flagged override.
- **Ingress & drain alignment (all 3 runtimes):** Propagate `kamal-proxy --forward-headers`, enforce `stop_grace_period >= deploy.drainSeconds + requestDrainBuffer`, and document/check trusted-proxy settings (e.g., Express `trust proxy`, Fastify `trustProxy`) scoped to OpsCrew's ingress subnet.
- **Node.js (`node`):** Keep existing Node plans byte-identical when `jsRuntime` is omitted; when opted in, compute `NODE_OPTIONS="--max-old-space-size=<75%_cgroup_mb>"` in a thin POSIX entrypoint under pinned `tini`.
- **`hrtime` is not a permission any more** (2026-12-23): Deno 2.0.0 removed `--allow-hrtime`
  ([release notes](https://github.com/denoland/deno/blob/main/Releases.md), #25367), so the grammar
  leaves it out.
