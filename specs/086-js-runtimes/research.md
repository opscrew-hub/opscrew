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

## 3. Pinned images (T8603, 2026-12-23)

Read from Docker Hub, the official registry of both projects, with `docker buildx imagetools
inspect <tag>`; each index lists `linux/amd64` and `linux/arm64`.

| Pin (`pins.ts`) | Tag | Index digest | Source |
| --- | --- | --- | --- |
| `bunSlim` | `oven/bun:1.4.4-slim` (Debian trixie slim) | `sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4` | <https://hub.docker.com/r/oven/bun>, [its Dockerfile](https://github.com/oven-sh/bun/blob/main/dockerhub/debian-slim/Dockerfile) |
| `denoBin` | `denoland/deno:bin-2.9.9` (only `/deno`) | `sha256:74bca2de49326b26819757c96ba4f88a1dc38e4e63e02793a34891a5f5e704b9` | <https://hub.docker.com/r/denoland/deno>, <https://docs.deno.com/runtime/reference/docker/> |

- Deno's binary goes onto `debianBookwormSlim`, already pinned for Elixir; the Node.js images keep
  `nodeAlpine`. Bun's version is `PACKAGE_MANAGERS.bun`, so one Bun installs packages everywhere.
- Both tags name an exact release: the pin script refreshes only the digest.

## 4. How each runtime behaves (T8603 to T8605, 2026-12-23)

Read in the official documentation, and tried with the release binaries of Bun 1.4.4 and Deno 2.9.9
(their published SHA-256 checked) on Windows. What needs Linux and Docker is for the smoke tests.

- **Node.js memory:** `--max-old-space-size` is in MiB, and `NODE_OPTIONS` is read before the command
  line, which wins (<https://nodejs.org/api/cli.html>). The entrypoint sets it, so workers, cron and
  the release command get it too; an app's own size stays.
- **Next.js cache:** cached pages and images go to memory (50 MB) and to disk
  (<https://nextjs.org/docs/app/guides/self-hosting>), so `.next/cache` points at `/tmp` in the
  read-only image and is gone after a restart.
- **Bun installs:** `--production` implies `--frozen-lockfile`, but packages of an earlier full
  install stay (<https://bun.sh/docs/pm/cli/install>), so the image removes `node_modules` first.
- **Bun without a lockfile:** `bun install --frozen-lockfile` succeeds silently when there is none
  (tried), so the build checks for `bun.lock` itself.
- **Bun and `prepare`:** `bun install --production` runs the root package's `prepare` script (tried),
  which mostly needs development tools, so the build removes that script before it.
- **Bun auto-install:** without a `node_modules` folder Bun downloads imports while it runs
  (<https://bun.sh/docs/runtime/auto-install>); `bun --no-install` turns it off.
- **Deno's frozen cache:** `deno cache --frozen` fails when `deno.lock` is out of date. An app with a
  package.json, or with `nodeModulesDir` `manual`, needs `deno install --frozen` first; that command
  also works for an app without either.
- **A read-only `DENO_DIR` works:** with writes to it denied, an Oak and a Hono app started with
  `--cached-only --frozen` and answered, so no tmpfs overlay is needed for it.
- **Deno's permissions:** static imports need none
  (<https://docs.deno.com/runtime/fundamentals/security/>). `deno run` needs `net` to listen;
  `deno serve` listens on its own address without it. `DENO_SERVE_ADDRESS` sets the address of a
  `Deno.serve` that names none, and `DENO_USE_CGROUPS` makes V8 read the container's memory
  (`deno help`).
- **Draining on Deno:** `server.shutdown()` of `Deno.serve` finishes the requests in flight
  (<https://docs.deno.com/api/deno/~/Deno.HttpServer>). An abort signal cuts them (tried with Oak's
  `listen`), so the fixture and the guide use `shutdown`.
- **Trusted proxies:** Fastify's `trustProxy` takes addresses and the names `loopback` and
  `uniquelocal`, and has turned counting hops off (<https://fastify.dev/docs/latest/Reference/Server/>).
- **Fresh 2** builds with `deno task build` and starts with `deno serve _fresh/server.js`
  (<https://usefresh.dev/docs/deployment/docker>); it answered with only `env` and `read`.
- **Health probes:** `bun -e` for Bun. `deno eval` has every permission, so Deno's probe is a script
  in a `data:` URL with `--allow-net` for the app's own port only.
- **Deno's command line:** permission flags take a list only after `=`, while `--config`, `--import-map`,
  `--location`, `--seed`, `--host`, `--port`, `--log-level`, `--cert` and `--ext` also take the next
  word; `deno run <name>` can start a task; `deno eval` allows everything
  (<https://github.com/denoland/deno/blob/v2.9.9/libs/cli_parser/src/defs.rs> and `convert.rs`).
  `deno x` gives a package every permission unless it is given some or `-P`
  (<https://docs.deno.com/runtime/reference/cli/x/>). The `DENO_…` variables are in
  <https://docs.deno.com/runtime/reference/env_variables/>.
- **Tokens in Bun's settings:** `bunfig.toml` holds `token`, `password` or a login in the registry's
  address, each a literal or `"$variable"` (<https://bun.sh/docs/runtime/bunfig>).
- **pino on Deno:** pino 10 calls `os.hostname()` when it is loaded, which Deno allows only with
  `--allow-sys`; Fastify 5 loads pino only when its logger is on (read in both packages' source).
- **Next.js regeneration in a read-only image:** Next.js 16.5.3 keeps a regenerated page in memory
  first, then fails to write it to `.next/server/app` and logs `Failed to update prerender cache`;
  `experimental.isrFlushToDisk: false` stops the write. On SIGTERM it finishes the requests in
  flight and exits with 143 (read in its source; `images.docker.test.ts` checks both).
