# Elixir and Phoenix (Mix Releases)

OpsCrew detects Elixir and Phoenix repositories from `mix.exs` and `mix.lock`, and builds a
hardened multi-stage **Mix Release** container image (`builder: generated-dockerfile`). The build
stage compiles dependencies, assets, and the self-contained OTP release on a digest-pinned
`hexpm/elixir` image; the runtime stage ships only the compiled release on a slim Debian Bookworm
image with no Mix, Elixir compiler, or C toolchain.

## What OpsCrew detects

During `npx opscrew analyze` and `npx opscrew design`, OpsCrew reads `mix.exs`, `mix.lock`,
`config/`, and `lib/` to detect:

- **OTP application name** (`app: :<name>` in `mix.exs`), which determines the release binary
  `bin/<app>`.
- **Framework and LiveView:** `phoenix` and `phoenix_live_view` (WebSocket support).
- **HTTP adapter:** `bandit` (`Bandit.PhoenixAdapter`) vs `plug_cowboy`
  (`Phoenix.Endpoint.Cowboy2Adapter`).
- **Assets:** `esbuild` and `tailwind`, and whether `mix.exs` defines an `"assets.deploy"` alias.
- **Database and migrations:** `ecto` / `ecto_sql`, PostgreSQL/MySQL/SQLite drivers, a release
  migration module (`lib/*/release.ex` defining `migrate`), or `Ecto.Migrator` at startup.
- **Background jobs:** `oban` (runs inside the BEAM on PostgreSQL, with no separate queue broker).
- **Elixir and Erlang/OTP versions:** `.elixir-version` / `.erlang-version`, `.tool-versions`,
  `mise.toml`, or `mix.exs`.

## Hardened Mix Release image

OpsCrew's generated `Dockerfile` and Compose stack apply these defaults on every server, Portainer,
and Swarm deployment:

- **Pinned multi-arch base images (`amd64` and `arm64`):** Digest-pinned `hexpm/elixir` Debian
  Bookworm slim builder and digest-pinned `debian:bookworm-slim` runtime containing only minimal
  shared libraries (`libstdc++6`, `openssl`, `libncurses6`, `locales`, `ca-certificates`).
- **Non-root, immutable runtime:** Runs as `uid 10001:10001` with `cap_drop: ["ALL"]`,
  `no-new-privileges`, `read_only: true`, and a private `/tmp` tmpfs
  (`mode=0700,uid=10001,gid=10001`). `RELEASE_TMP=/tmp/elixir` keeps BEAM runtime files off the
  read-only root filesystem, and `ERL_CRASH_DUMP=/dev/null` prevents crash dumps from filling `/tmp`.
  On Portainer and on Azure's and Google Cloud's servers, only the container that starts the cron
  jobs has a writable root: Docker Compose writes the jobs' schedule into it.
- **Graceful `SIGTERM` drain:** Static `tini` (verified by SHA-256) runs as PID 1 and forwards
  `SIGTERM` to `beam.smp` so OTP runs `init:stop/0` cleanly. Docker's `stop_grace_period` is set to
  `deploy.drainSeconds + 10s`, giving Bandit or Plug.Cowboy time to drain in-flight HTTP requests
  and Ecto/Oban workers to finish before `SIGKILL`.
- **Health checks:** Uses a lightweight `bash` `/dev/tcp` HTTP 200 probe on `127.0.0.1:$PORT` so no
  `curl` or extra binaries are needed in the runtime image.

## Elixir and Erlang/OTP versions

OpsCrew builds Mix Release images with pinned `hexpm/elixir` builders for:

| `elixirVersion` | Supported `otpVersion` | Default `otpVersion` |
|---|---|---|
| `1.17` | `26`, `27` | `27` |
| `1.18` (default) | `26`, `27`, `28` | `27` |
| `1.19` | `26`, `27`, `28` | `28` |

Version precedence:

1. `app.build.elixirVersion` / `app.build.otpVersion` from `npx opscrew design --set`,
   `opscrew/declared.yaml`, or `opscrew/plan.yaml`.
2. `app.build.runtime.version` (from `opscrew/plan.yaml` or an exact pin in `.elixir-version`,
   `.tool-versions`, or `mise.toml`).
3. `mix.exs` (`elixir: "~> 1.15"`): treated as a **minimum floor** clamped to OpsCrew's supported
   `ELIXIR_VERSIONS` (at least the default `1.18`), because `mix phx.new` writes a compatibility
   floor such as `~> 1.14` rather than an exact pin.

To pin or upgrade versions explicitly:

```bash
npx opscrew design --set build.elixirVersion=1.19 --set build.otpVersion=28
npx opscrew adapt
npx opscrew provision
```

## Bandit vs Plug.Cowboy and proxy headers

Both **Bandit** (the Phoenix 1.7.11+ default) and **Plug.Cowboy** speak HTTP/1.1 and WebSockets on
`PORT` (default `4000`).

- For Phoenix apps, OpsCrew sets `PHX_SERVER=true` so the Mix Release boots the Phoenix Endpoint,
  and derives `PHX_HOST` from `plan.dns.domain` (or the server/localhost hostname when no domain is
  configured) so `config/runtime.exs` URL generation and `check_origin` match your live host instead
  of falling back to `example.com`.
- Caddy terminates TLS at the edge and forwards to `kamal-proxy`, which OpsCrew deploys with
  `--forward-headers` for Elixir plans so Bandit and Plug.Cowboy receive `X-Forwarded-For` and
  `X-Forwarded-Proto`.
- LiveView WebSockets pass cleanly through Caddy and `kamal-proxy` with zero extra proxy config.
- If you configure `thousand_island_options: [shutdown_timeout: 15_000]` (Bandit) or
  `transport_options` (Cowboy) in `config/runtime.exs`, in-flight requests drain cleanly during
  zero-downtime deploys.

## Ecto release migrations

Because the slim runtime image does not contain `mix` or source files, `mix ecto.migrate` cannot
run inside the production container. Instead, generate a standard Phoenix release module:

```bash
mix phx.gen.release
```

When OpsCrew finds `lib/<app>/release.ex` defining `migrate/0`, it automatically sets
`app.releaseCommand` in `opscrew/plan.yaml` to:

```text
bin/<app> eval "<App>.Release.migrate"
```

Every deploy runs that command in a one-off container of the new release before `kamal-proxy`
switches traffic. If a migration fails, the deploy stops and the previous version keeps serving.

If your application starts `Ecto.Migrator` directly inside its supervision tree (`application.ex`),
OpsCrew detects that and does not add a duplicate `app.releaseCommand`.

## Oban background jobs

When `oban` is a production dependency, OpsCrew recognizes that Oban executes background jobs inside
the BEAM supervision tree backed by PostgreSQL. OpsCrew does **not** add an unnecessary Redis,
Valkey, or RabbitMQ container — Oban shares your app's PostgreSQL database and shuts down cleanly on
`SIGTERM` during deploys.

## Security: Erlang distribution, `COOKIE`, `SECRET_KEY_BASE`, and `check_origin`

OpsCrew enforces BEAM and Phoenix production hardening both in the generated Dockerfile and in
static/image-layer SecOps checks (`opscrew design` fails closed on high-severity findings):

### 1. `RELEASE_DISTRIBUTION=none` and `releases/COOKIE`

By default, `mix release` enables Erlang distribution (`sname`) and generates a static
`releases/COOKIE` file inside the release directory. Setting `ERL_EPMD_ADDRESS=127.0.0.1` alone does
**not** close the Erlang distribution listener.

- **Default (single-node):** OpsCrew sets `RELEASE_DISTRIBUTION=none` and `ERL_EPMD_ADDRESS=127.0.0.1`,
  deletes `releases/COOKIE` in the same `RUN` step as `mix release`, and patches `bin/<app>` so no
  static cookie file ever enters any image layer.
- **Opt-in clustering:** If you explicitly enable Erlang distribution across a private mesh, you must:
  1. Never bake `releases/COOKIE`, `RELEASE_COOKIE`, or `-setcookie <literal>` into the image or
     `rel/vm.args`. Supply `RELEASE_COOKIE` only at runtime from OpsCrew's secret store.
  2. Bind `inet_dist_use_interface` to your private interface (never `{0, 0, 0, 0}` / `0.0.0.0`).
  3. Pin both `inet_dist_listen_min` and `inet_dist_listen_max` (for example `9100..9155`) so the
     firewall can restrict the distribution port range.
  4. Never expose EPMD port `4369` publicly or bind `ERL_EPMD_ADDRESS` to `0.0.0.0`.

### 2. `SECRET_KEY_BASE`

For Phoenix apps, OpsCrew automatically plans `SECRET_KEY_BASE` as a 64-byte generated secret in
OpsCrew's encrypted secret store. Read it at runtime in `config/runtime.exs` and fail fast when
absent:

```elixir
secret_key_base =
  System.get_env("SECRET_KEY_BASE") ||
    raise """
    environment variable SECRET_KEY_BASE is missing.
    """
```

Never hardcode `secret_key_base` in `config/prod.exs` or `config/runtime.exs`, never provide a
string fallback (`|| "dev-secret"`), and never pass `SECRET_KEY_BASE` in `ENV` or `ARG` in a
`Dockerfile`.

### 3. `check_origin` and `force_ssl`

- **Never set `check_origin: false` in `config/prod.exs` or `config/runtime.exs`.** Disabling
  `check_origin` turns off Cross-Site WebSocket Hijacking protection for Phoenix Channels and
  LiveView. Leave `check_origin` at its default (`true`, which matches the Endpoint host) or list
  exact allowed origins (`check_origin: ["https://app.example.com"]`). OpsCrew fails closed if
  `check_origin: false` is found in production config.
- **Configure `force_ssl` behind OpsCrew's proxy:** Because Caddy terminates TLS and sends
  `X-Forwarded-Proto: https`, add `force_ssl: [rewrite_on: [:x_forwarded_proto]]` to your Endpoint
  configuration in `config/prod.exs` so Phoenix emits HSTS headers and secure cookies. OpsCrew warns
  during `design` when `force_ssl` is missing on an HTTPS Phoenix deployment.

### 4. Where SecOps checks run

- **Static checks (`checkElixirRuntimeConfig`):** Run on **all targets** during `npx opscrew design`
  over your rendered Dockerfile (or your own Dockerfile), `config/*.exs`, `rel/vm.args*`, and
  `rel/env.sh*`. High-severity findings fail closed before `opscrew/plan.yaml` is written.
- **Image-layer checks (`scanElixirImage`):** Run fail-closed on **`localhost` builds** right after
  `docker build` (before switching traffic) and in `OPSCREW_DOCKER_TESTS=1` smoke tests, inspecting
  the built image filesystem, `Config.Env`, `releases/*/env.sh`, and layer history for
  `releases/COOKIE`, baked secrets, enabled Erlang distribution, exposed EPMD, and leftover build
  tools. Server and cloud targets build images in CI (where static checks gate the configuration at
  `design` time and Trivy scans the built image).
