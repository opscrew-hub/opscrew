# Implementation Plan: Bitbucket Git Platform Adapter (062)

**Branch:** `feat/062-bitbucket-git-platform`  
**Spec:** [spec.md](spec.md) | **Research:** [research.md](research.md) | **Issue:** [#125](https://github.com/opscrew-hub/opscrew/issues/125)

## Summary

Implement `@opscrew/git-bitbucket` behind ADR 0039's existing `GitPlatformDefinition` / `GitPlatformClient` contract (zero changes to `@opscrew/contracts`), plus a hardened Bitbucket Pipelines YAML renderer (`packages/iac-templates/src/workflow/bitbucket-pipelines.ts`) and user guide (`docs/guide/bitbucket.md`).

## Decisions

- **D1. Bitbucket Cloud only; single production app per repository in v1.** Bitbucket Data Center has no native Pipelines (research R5). Bitbucket Cloud reads a single `bitbucket-pipelines.yml` at the repository root, so `checkBitbucketPipelines` refuses `app.key`, non-production environments (`environment.name`), `environment.previews`, and self-hosted runners (`runner: server` / `runner: host`) in v1.
- **D2. Repository Access Tokens only (Bearer auth).** Support `BITBUCKET_TOKEN` (Repository Access Token) with `Authorization: Bearer` only in v1; no App Passwords and no `BITBUCKET_EMAIL` user API tokens. Redact observed `ATCTT…` tokens while excluding `+` and `/` in the look-behind so base64 payloads are never falsely matched.
- **D3. OpsCrew-owned deployment environments (`opscrew-<env>`).** Never adopt user-created environments (refuse any environment not starting with `opscrew-` and refuse case-only clashes). Limit legacy shared-`production` secret cleanup strictly to `gitlab-ci`. Map environment type using exact dash/underscore segments (`prod`/`production` -> `Production`, `staging`/`stage` -> `Staging`, else `Test`).
- **D4. Explicit registry choice & single image-name rule.** No default registry for Bitbucket (`checkBitbucketPipelines` requires explicit `cicd.registry`). Both `bitbucketContainerImage` (`@opscrew/git-bitbucket`) and `bitbucketImageBase` (`@opscrew/iac-templates`) share one rule: `crg.apkg.io/<workspace>/<repo>` for Bitbucket Packages and `<registryHost>/<repo>` for external registries (`ghcr`, `docker-hub`, `acr`).
- **D5. Non-redirectable deploy target, stage-scoped deployment variables, pinned image, no shared cache.**
  - Write the non-secret target `host` and `known_hosts` directly into `bitbucket-pipelines.yml` during `provision` (`pinnedTarget`), failing closed if unpinned and never reading `$OPSCREW_HOST` or `$OPSCREW_KNOWN_HOSTS` from pipeline variables.
  - Place Build and Deploy steps in one `stage:` with `deployment: opscrew-<env>` so the build step reads deployment variables and Bitbucket's deployment concurrency control serializes runs.
  - Use digest-pinned `IMAGES.dockerCli.ref`, check health with `wget` (present in Alpine `docker:28-cli`), and omit `caches: [docker]`.
  - Surface Bitbucket's Free/Standard branch exposure limit and Premium manual steps in the secrets approval (`gitPlatformWording`) and user guide.
- **D6. Safe `retryPipelineRun` and zero contract changes.** `retryPipelineRun` preserves the original pipeline's `target` and `selector` and refuses to turn a custom `rollback` run into a branch deploy.
