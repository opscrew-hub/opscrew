# Tasks: Native Ruby Production Runtimes (085)

## Wave 1: Detection & Schema

- [x] **T8501** Detect `puma`, `thruster`, `falcon`, Ruby version, and Rails asset pipeline in `packages/detect` + unit tests
- [x] **T8502** Add `rubyRuntime`, `rubyVersion`, `rubyWorkers`, `rubyThreads`, `rubyYjit`, and `rubyJemalloc` + validation matrix (hard schema error on build-time fields with `own-dockerfile`, Constitution I) in `packages/plan-schema` and regenerate `declared.schema.json` + `plan.schema.json`

## Wave 2: Pins, Shared Base & Runtime Renderers

- [x] **T8503** Pin multi-arch `ruby:3.x-slim` digests in `packages/iac-templates/src/pins.ts` and implement shared multi-stage Ruby builder (jemalloc, YJIT, `SECRET_KEY_BASE_DUMMY=1` assets, cgroup `WEB_CONCURRENCY` sizer, `tini` entrypoint, non-web worker passthrough, SC-8501 regression test)
  - Accept also (lead, 2026-12-17): pin a verified multi-arch `-slim` digest for each `rubyVersion` the schema accepts (3.3, 3.4, 4.0), with a test that the schema's list and the pins agree; and detect `jsbundling-rails`, `cssbundling-rails`, `tailwindcss-rails` and `dartsass-rails` (T8501's detection), installing Node in the build stage for the two `*bundling-rails` gems before `assets:precompile`.
- [x] **T8504** Implement hardened `puma` & `puma-thruster` renderers + Rails 7/8 fixtures + unit & `OPSCREW_DOCKER_TESTS=1` (`amd64`/`arm64`, in-flight `SIGTERM` drain) smoke tests
  - Accept also (from T8503, 2026-12-17):
    - wire Ruby into `renderDockerAssets` (a Ruby option, the Ruby `.dockerignore` lines);
    - Compose: `RUBY_TMPFS`, user 10001, `OPSCREW_RUBY_DRAIN_SECONDS` from `deploy.drainSeconds`, the fallback memory variable, `stop_grace_period` with a named stop-buffer constant, and kamal-proxy's forwarded headers;
    - design's probe for a generated Ruby Dockerfile returns `ruby`, not `node`;
    - libvips in the runtime stage when `activeStorage` is detected;
    - `BUNDLE_USER_HOME` under the read-only root;
    - Puma in single mode when `WEB_CONCURRENCY=1`;
    - a writable `tmp` for Rails' pid file;
    - check the `rack-base` fixture's gem versions against rubygems.org, and run `ruby/base.docker.test.ts` with `OPSCREW_DOCKER_TESTS=1` on amd64 and arm64.
- [ ] **T8505** Implement hardened `falcon` async fiber server renderer + fixture + unit & `OPSCREW_DOCKER_TESTS=1` smoke tests

## Wave 3: SecOps, Agents Wiring & Documentation

- [ ] **T8506** Add Ruby SecOps checks (forbid baked `master.key`/`RAILS_MASTER_KEY`, `RAILS_ENV=development`, compilers in final stage) in `packages/secops` + unit tests
  - Accept also (from T8503, 2026-12-17): a SecOps self-check of the rendered Ruby image, as Python's.
- [ ] **T8507** Wire `rubyRuntime` proposal-with-plan-diff and `--set build.rubyRuntime|rubyWorkers|rubyThreads` in `packages/agents`, and write `docs/guide/ruby-runtimes.md`
  - Accept also (from the Wave 1 report, 2026-12-17): design checks the framework against detection; on `own-dockerfile` it drops the build-time and runtime-env Ruby fields with a plan diff; it fills `rubyVersion` from `detectRubyRuntime().ruby.minor` when that is a supported version; and a Ruby retarget test like `agents/src/retarget/python-build.test.ts`.
  - Accept also (from T8503, 2026-12-17): design warns when a Rails app has no `SECRET_KEY_BASE` in its values (no entrypoint fail-fast; Rails refuses to boot without one).
  - Accept also (from the T8503 review, 2026-12-17): a committed `.npmrc` (or `.yarnrc.yml`) holding a literal `_authToken`/`npmAuthToken` is a SecOps finding that names the file and says to move the token to a `buildSecret` value; the Ruby image's `.dockerignore` keeps such a file out of `/app`.
   - Accept also (from the #419 review, 2026-12-17): `packages/agents/src/adapt/build-files.ts` builds a `RubyBuiltApp` from `detectRubyRuntime` and passes it to `renderDockerAssets` as `rubyApp`, as `pythonServedApp` does for 084, so a `rubyRuntime` plan renders once `ENABLED_RUBY_RUNTIMES` opens.
- [ ] **T8508** (after Wave 3's merge, before 0.2.18) Mount an `NPM_TOKEN` build secret in OpsCrew's own Ruby Dockerfile, so a front end with private npm packages builds without an own Dockerfile
  - **Owns:** `packages/iac-templates/src/ruby/dockerfile.ts` and its tests, the Ruby part of `packages/agents/src/adapt/build-files.ts`, `docs/guide/ruby-runtimes.md`
  - **Accept:** the token is mounted only for the front end's install step, as `packages/iac-templates/src/php/build-stage.ts` does, and is in no layer, argument or log. An app that declares no such `buildSecret` value renders the same bytes. The guide drops the limit.
  - **Effort:** medium.
