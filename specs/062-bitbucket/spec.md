# Feature Specification: Bitbucket Git Platform Adapter (062)

**Feature Branch:** `feat/062-bitbucket-git-platform`  
**Issue:** [#125](https://github.com/opscrew-hub/opscrew/issues/125)  
**Status:** Implemented (v1: Bitbucket Cloud)  
**Input:** `specs/roadmap.md` (`062`), Issue `#125`, and `specs/062-bitbucket/research.md`.

## Summary

Adds **Bitbucket Cloud** (`bitbucket.org`) as a first-class git hosting and CI/CD platform behind OpsCrew's ADR 0039 `GitPlatformDefinition` / `GitPlatformClient` contract (`@opscrew/git-bitbucket`), alongside GitHub, GitLab, Forgejo, Gitea, and Azure DevOps. Bitbucket Data Center is out of scope for v1 because it has no native Pipelines engine (research R5).

## User Scenarios & Testing

### US1 — Remote detection & credential verification (`opscrew init`)
A user with an `origin` remote on `bitbucket.org` (`https://bitbucket.org/{workspace}/{repo}.git` or `git@bitbucket.org:{workspace}/{repo}.git`, including `https://x-token-auth@bitbucket.org/...`) runs `opscrew init`. OpsCrew detects Bitbucket Cloud, checks `BITBUCKET_TOKEN` (Repository Access Token using `Authorization: Bearer`), and reports the signed-in identity or verified repository access with exact minimum scopes.

### US2 — Hardened Bitbucket Pipelines deploy, rollback & secured variables (`opscrew provision`)
During `opscrew provision`, OpsCrew:
1. Gates secret writes behind the existing `github-secrets` approval listing only secret names, explicitly noting Bitbucket Cloud's Free/Standard branch exposure limit and Premium manual restriction steps.
2. Ensures an OpsCrew-owned deployment environment (`opscrew-production`) exists via `GET/POST /2.0/repositories/{workspace}/{repo}/environments`, refusing to adopt user-created environments or case-only clashes.
3. Stores every deploy secret (except `OPSCREW_HOST` and `OPSCREW_KNOWN_HOSTS`, which are pinned in the workflow) as a **secured** deployment variable (`secured: true`), including `OPSCREW_REGISTRY_USER` / `OPSCREW_REGISTRY_TOKEN` for external registries (`ghcr`, `docker-hub`, `acr`), or relying on built-in `BITBUCKET_PACKAGES_USERNAME` / `BITBUCKET_PACKAGES_TOKEN` for `bitbucket-packages` (`crg.apkg.io`).
4. Renders `bitbucket-pipelines.yml` using digest-pinned `IMAGES.dockerCli.ref`, a `stage:` with `deployment: opscrew-production` covering both Build and Deploy, no shared `caches: [docker]`, inline pinned `host` and `known_hosts` (never readable from runtime variables), `wget` health checks, `GUARD_FUNCTIONS` + `image_digest`, and `custom.rollback`.
5. Pushes the setup branch and opens/updates a Bitbucket pull request behind `git-push` and `pull-request` approvals.

## Functional Requirements

- **FR-6201 (Remote parser & single image-name rule):** Parse `bitbucket.org` HTTPS, SSH (`git@bitbucket.org:`), `ssh://git@bitbucket.org/`, and `x-token-auth@bitbucket.org` remotes. Compute image names with one shared rule across `@opscrew/git-bitbucket` and `@opscrew/iac-templates`: `crg.apkg.io/<workspace>/<repo>` for `bitbucket-packages`, `<registryHost>/<repo>` for external registries.
- **FR-6202 (Auth & redaction):** Authenticate with Bitbucket Repository Access Tokens (`BITBUCKET_TOKEN`, `Authorization: Bearer`) only in v1; never use legacy App Passwords or `BITBUCKET_EMAIL`. Redact observed `ATCTT…` tokens while excluding `+` and `/` in the look-behind so base64 payloads are not falsely matched.
- **FR-6203 (v1 plan-schema guards):** Require explicit `cicd.registry` (no default for Bitbucket, explaining `bitbucket-packages`, `ghcr`, and `docker-hub`). Refuse `app.key`, non-production `environment.name`, `environment.previews`, `runner: server`, and `runner: host` in v1 with plain messages.
- **FR-6204 (OpsCrew-owned environments & secured variables):** Manage only `opscrew-<env>` deployment environments (`opscrew-production`), refusing non-`opscrew-` names and case-only clashes. Map environment type by exact segment (`prod`/`production` -> `Production`, `staging`/`stage` -> `Staging`, else `Test`). Store all variables with `secured: true`. Limit legacy shared-`production` cleanup strictly to `gitlab-ci`.
- **FR-6205 (Pipeline protections — non-redirectable target, stage deployment, no shared cache, pinned image & `wget`):**
  - Pin the non-secret target `host` and `known_hosts` directly in `bitbucket-pipelines.yml` (fail closed if unpinned; runtime `OPSCREW_HOST` / `OPSCREW_KNOWN_HOSTS` have zero effect).
  - Put Build and Deploy in a single `stage:` with `deployment: opscrew-<env>` so Build reads deployment variables and Bitbucket serializes concurrent deploys.
  - Omit `caches: [docker]` so feature branches cannot poison the deploy build cache.
  - Use digest-pinned `IMAGES.dockerCli.ref` and `wget` health checks (never `curl`).
  - Surface Bitbucket's Free/Standard branch secret exposure limit and Premium manual UI steps in the secrets approval and `docs/guide/bitbucket.md`.
- **FR-6206 (Safe pipelines & rollback):** `custom.rollback` validates `OPSCREW_ROLLBACK_TO` via `image_digest`. `retryPipelineRun` preserves the original pipeline's `target`/`selector` and refuses to re-run a custom rollback as a normal branch deploy.
- **FR-6207 (Documentation & tests):** Document Bitbucket Cloud setup, Repository Access Token scopes, Bitbucket Packages create-a-package prerequisites, Free/Standard secret exposure limits, Premium manual hardening, and v1 limits in `docs/guide/bitbucket.md`. Verify rendered pipeline snapshots per registry variant, `sh -n` shell syntax checks, and runtime `OPSCREW_HOST` non-redirection tests.
