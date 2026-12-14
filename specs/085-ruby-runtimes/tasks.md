# Tasks: Native Ruby Production Runtimes (085)

## Wave 1: Detection & Schema

- [ ] **T8501** Detect `puma`, `thruster`, `falcon`, Ruby version, and Rails asset pipeline in `packages/detect` + unit tests
- [ ] **T8502** Add `rubyRuntime`, `rubyVersion`, `rubyWorkers`, `rubyThreads`, `rubyYjit`, and `rubyJemalloc` + validation matrix (hard schema error on build-time fields with `own-dockerfile`, Constitution I) in `packages/plan-schema` and regenerate `declared.schema.json` + `plan.schema.json`

## Wave 2: Pins, Shared Base & Runtime Renderers

- [ ] **T8503** Pin multi-arch `ruby:3.x-slim` digests in `packages/iac-templates/src/pins.ts` and implement shared multi-stage Ruby builder (jemalloc, YJIT, `SECRET_KEY_BASE_DUMMY=1` assets, cgroup `WEB_CONCURRENCY` sizer, `tini` entrypoint, non-web worker passthrough, SC-8501 regression test)
- [ ] **T8504** Implement hardened `puma` & `puma-thruster` renderers + Rails 7/8 fixtures + unit & `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`, in-flight `SIGTERM` drain) smoke tests
- [ ] **T8505** Implement hardened `falcon` async fiber server renderer + fixture + unit & `OPSCREW_DOCKER_TESTS=1` smoke tests

## Wave 3: SecOps, Agents Wiring & Documentation

- [ ] **T8506** Add Ruby SecOps checks (forbid baked `master.key`/`RAILS_MASTER_KEY`, `RAILS_ENV=development`, compilers in final stage) in `packages/secops` + unit tests
- [ ] **T8507** Wire `rubyRuntime` proposal-with-plan-diff and `--set build.rubyRuntime|rubyWorkers|rubyThreads` in `packages/agents`, and write `docs/guide/ruby-runtimes.md`
