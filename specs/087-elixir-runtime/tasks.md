# Tasks: Native Elixir / Phoenix Runtime (087)

## Wave 1: Detection & Schema

- [ ] **T8701** Detect `mix.exs`/`mix.lock`, Phoenix, Bandit/Cowboy, LiveView, Ecto release migrations, Oban, and Elixir/OTP versions in `packages/detect` + unit tests
- [ ] **T8702** Add `"elixir"` to `RuntimeLanguageSchema` and optional `elixirVersion`/`otpVersion` fields in `packages/plan-schema` and regenerate `declared.schema.json` + `plan.schema.json`

## Wave 2: Pins & Hardened Mix Release Renderer

- [ ] **T8703** Pin multi-arch `hexpm/elixir` and `debian:bookworm-slim` digests in `packages/iac-templates/src/pins.ts`
- [ ] **T8704** Implement hardened Mix Release Dockerfile renderer (`uid 10001`, `cap_drop: ALL`, `read_only: true`, `RELEASE_DISTRIBUTION=none` + deleted `releases/COOKIE`, `RELEASE_TMP=/tmp/elixir`, `PHX_SERVER=true`, `kamal-proxy --forward-headers` + drain alignment, Ecto release hook, SC-8701 regression test) + Phoenix (Bandit) & Plug (Cowboy) fixtures + unit & `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`) smoke tests

## Wave 3: SecOps, Agents Wiring & Documentation

- [ ] **T8705** Add Elixir/BEAM static & image-layer SecOps checks (fail if `releases/COOKIE` exists in image layers, fail on unpinned/exposed Erlang distribution, no baked `SECRET_KEY_BASE`, `check_origin`) in `packages/secops` + unit tests
- [ ] **T8706** Wire Elixir/Phoenix in `packages/agents` (`analyze`, `design`, `adapt`) and write `docs/guide/elixir.md`
