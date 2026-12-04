# Research: Bitbucket Git Platform Adapter (Feature 062)

**Issue:** [#125](https://github.com/opscrew-hub/opscrew/issues/125)  
**Date:** 2026-12-03  
**Sources:** Official Atlassian Developer & Atlassian Support documentation (plus observed token format noted explicitly in R2).

## R1. Bitbucket Cloud REST API 2.0 Surface

Base URL: `https://api.bitbucket.org/2.0`.  
Remote coordinates map `{owner}` -> `{workspace}` and `{repo}` -> `{repo_slug}` (`bitbucket.org/{workspace}/{repo_slug}`, HTTPS or `git@bitbucket.org:{workspace}/{repo_slug}.git`).

Verified REST API 2.0 endpoints:
- **Token check:** `GET /2.0/user` or (for repository-scoped access tokens that receive `403` on `/2.0/user`) `GET /2.0/repositories/{workspace}/{repo_slug}`.
- **Repository metadata:** `GET /2.0/repositories/{workspace}/{repo_slug}` (`uuid`, `full_name`, `mainbranch.name`, `is_private`, `links.html.href`).
- **Pull requests:**
  - List open: `GET /2.0/repositories/{workspace}/{repo_slug}/pullrequests?state=OPEN`
  - Create: `POST /2.0/repositories/{workspace}/{repo_slug}/pullrequests` (`title`, `description`, `source.branch.name`, `destination.branch.name`)
  - Update: `PUT /2.0/repositories/{workspace}/{repo_slug}/pullrequests/{pull_request_id}` (`title`, `description`)
- **Deployment environments:**
  - List: `GET /2.0/repositories/{workspace}/{repo_slug}/environments` (`values[]` with `uuid`, `name`, `environment_type.name`)
  - Create: `POST /2.0/repositories/{workspace}/{repo_slug}/environments` with `{ name, environment_type: { name: "Test" | "Staging" | "Production" } }`
  - Delete: `DELETE /2.0/repositories/{workspace}/{repo_slug}/environments/{environment_uuid}`
  - Note: Bitbucket deployment environments have no API for setting Premium branch/admin restrictions; those must be configured manually in Bitbucket's UI on Premium plans.
- **Deployment environment variables (secured):**
  - List/Create/Update/Delete under `/2.0/repositories/{workspace}/{repo_slug}/deployments_config/environments/{environment_uuid}/variables` (`{ key, value, secured: true }`).
- **Repository pipeline variables (secured):**
  - List/Create/Update/Delete under `/2.0/repositories/{workspace}/{repo_slug}/pipelines_config/variables/` (`{ key, value, secured: true }`).
  - Secured variables are masked in build logs and cannot be read back through the UI or API after creation.
- **Repository access / deploy keys:**
  - List/Create/Delete under `/2.0/repositories/{workspace}/{repo_slug}/deploy-keys`.
- **Pipelines:**
  - Trigger: `POST /2.0/repositories/{workspace}/{repo_slug}/pipelines` (`target: { type: "pipeline_ref_target", ref_type: "branch", ref_name, selector?: { type: "custom", pattern } }`, optional `variables[]`)
  - List: `GET /2.0/repositories/{workspace}/{repo_slug}/pipelines/?sort=-created_on&pagelen=N`
  - Get: `GET /2.0/repositories/{workspace}/{repo_slug}/pipelines/{pipeline_uuid}` (accepts UUID; live pass verifies whether integer `build_number` is accepted directly or requires UUID lookup)
- **Self-hosted runners:**
  - List/Create/Delete under `/2.0/repositories/{workspace}/{repo_slug}/pipelines-config/runners` (client methods present; `runner: server`/`host` refused in `plan-schema` for v1).

## R2. Authentication, Deprecation of App Passwords, and Token Pattern

- **App Passwords retired:** Atlassian disabled creation of new App Passwords on September 9, 2025 and permanently retired legacy App Passwords across June 9 – July 28, 2026.
- **v1 credential: Repository Access Token (`BITBUCKET_TOKEN`, Bearer auth):**
  - Scoped to a single repository (least privilege; no user-wide blast radius).
  - Sent with `Authorization: Bearer <token>`. User API tokens (`BITBUCKET_EMAIL` + Basic auth) are intentionally omitted from v1.
  - Minimum permissions: Repository Read/Write, Pull Requests Write, Pipelines Edit Variables / Write.
- **Token redaction pattern (`ATCTT…`):** Atlassian does **not** document official access token prefixes; the `ATCTT` prefix in `TOKEN_PATTERNS["bitbucket-token"]` is based on **observed** Bitbucket Cloud access tokens (`/(?<![A-Za-z0-9_+/-])ATCTT[A-Za-z0-9_=:-]{20,}(?![A-Za-z0-9_-])/g`). Excluding `+` and `/` in the look-behind avoids false matches inside base64 strings (`.../ATCTT...`).

## R3. Container Registries & Free Plan Limits

- **Bitbucket Packages (`crg.apkg.io`):** Native container registry on org-linked Bitbucket Cloud **Standard** and **Premium** monthly plans ([Working with the container registry](https://support.atlassian.com/bitbucket-cloud/docs/working-with-the-container-registry/)).
  - **Host & path:** `crg.apkg.io/{workspace}/{image}`.
  - **Prerequisites:** A repository admin must create and link the package (**Create > Package**) before the first push. Atlassian notes that Bitbucket Packages is not yet fully OCI-compatible (live pass verifies nested image paths and label tagging).
  - **Built-in Pipelines authentication:** short-lived `$BITBUCKET_PACKAGES_USERNAME` and `$BITBUCKET_PACKAGES_TOKEN` automatically injected per step.
- **External registries (`ghcr`, `docker-hub`, `acr`):** Required on Free workspaces (50 cloud build minutes/month) or when pushing to an existing registry, using `OPSCREW_REGISTRY_USER` + `OPSCREW_REGISTRY_TOKEN`. Because Bitbucket Packages is unavailable on Free plans and requires manual package setup, OpsCrew requires `cicd.registry` to be chosen explicitly (no default).

## R4. Pipeline Concurrency, Variable Precedence, and Security Constraints

- **Deployment concurrency control:** Bitbucket Pipelines automatically serializes concurrent deployments to the same `deployment:` environment, halting a second pipeline until the active deployment finishes ([Deployment concurrency control](https://support.atlassian.com/bitbucket-cloud/docs/deployment-concurrency-control/)).
- **Stage-level `deployment:`:** Placing both Build and Deploy steps inside a single `stage:` with `deployment: opscrew-<env>` gives the build step access to deployment variables (`OPSCREW_REGISTRY_USER`, `OPSCREW_REGISTRY_TOKEN`, `OPSCREW_BUILD_ENV`, `OPSCREW_BUILD_SECRETS`) while serializing the stage.
- **Variable precedence (`Pipeline > Deployment > Repository > Workspace`):** Run-time variables supplied to a custom pipeline trigger override deployment variables. To prevent a run-time `OPSCREW_HOST` or `OPSCREW_KNOWN_HOSTS` from redirecting deploys and exfiltrating `app.env` or registry credentials, OpsCrew writes the non-secret host and `known_hosts` directly into `bitbucket-pipelines.yml` and never reads them from variables.
- **Free/Standard branch exposure:** On Free and Standard workspaces, deployment branch restrictions do not exist, so any contributor who can push a branch can add `deployment: opscrew-<env>` in `bitbucket-pipelines.yml` and read deployment secrets. OpsCrew surfaces this limit in the secrets approval and guide, along with manual Premium UI steps.
- **Shared Docker cache risk:** Bitbucket's `caches: [docker]` is shared across the repository (all branches), so deploy builds must never use `caches: [docker]`.
- **Single pipeline file:** Bitbucket Pipelines reads only `bitbucket-pipelines.yml` at the repository root, so v1 supports a single production app per repository.

## R5. Bitbucket Data Center Assessment

- **Lifecycle:** Bitbucket Data Center is exempt from Atlassian's March 28, 2029 Data Center EOL and transitions to the Bitbucket Hybrid License model, but has **no native Pipelines engine**.
- **Decision:** Target **Bitbucket Cloud (`bitbucket.org`)** only in v1 and refuse non-`bitbucket.org` hosts cleanly.

## References

- [Bitbucket Cloud REST API 2.0](https://developer.atlassian.com/cloud/bitbucket/rest/)
- [Create a Repository Access Token](https://support.atlassian.com/bitbucket-cloud/docs/create-a-repository-access-token/)
- [Bitbucket Pipelines Variables & Secrets](https://support.atlassian.com/bitbucket-cloud/docs/variables-and-secrets/)
- [Set up and monitor deployments](https://support.atlassian.com/bitbucket-cloud/docs/set-up-and-monitor-deployments/)
- [Deployment concurrency control](https://support.atlassian.com/bitbucket-cloud/docs/deployment-concurrency-control/)
- [Working with the container registry (Bitbucket Packages)](https://support.atlassian.com/bitbucket-cloud/docs/working-with-the-container-registry/)
