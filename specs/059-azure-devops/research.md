# Research: Azure DevOps git platform adapter (Feature 059)

**Feature:** `059-azure-devops` | **Issue:** `#85` | **Date:** 2026-12-02
**Sources:** Microsoft Learn only (Azure DevOps documentation and the Azure DevOps REST API reference),
fetched 2026-12-02. URLs at the end.

**How to read the status marks.** "Verified" means the fetched page says it. "To verify" means the fact
comes from Microsoft's API reference pages I did not fetch in this pass (the budget was about 15 fetches),
or from my own knowledge of the service, and the implementing task must check it against the page named
in its note before relying on it. Nothing marked "to verify" is used below as the basis of a decision
without saying so.

**Format.** Same as 042 and 043: findings with sources, then "Decisions to make" with a recommendation each.
The contract compared against is `GitPlatformClient` in `packages/contracts/src/git-platform.ts` (ADR 0039).

---

## R1. Remote URL forms, Services vs Server, versions

| Form | Pattern | Status |
|---|---|---|
| Services, HTTPS | `https://dev.azure.com/{org}/{project}/_git/{repo}`; Git often shows it as `https://{org}@dev.azure.com/{org}/{project}/_git/{repo}` (user part is the org name, not a secret) | Verified (clone page: "the format for the project URL is `dev.azure.com/{your organization}/{your project}`", and an example with `https://fiber-teams@dev.azure.com/fiber-teams/FiberTests/_git/FiberTests`) |
| Services, legacy | `https://{org}.visualstudio.com/{project}/_git/{repo}` (also with a `DefaultCollection/` segment in older remotes) | Verified that the format "is still supported"; the `DefaultCollection` detail is to verify |
| Services, SSH | `git@ssh.dev.azure.com:v3/{org}/{project}/{repo}`; legacy `{org}@vs-ssh.visualstudio.com:v3/{org}/{project}/{repo}` | To verify (`use-ssh-keys-to-authenticate` page). The brief's pattern is the one Microsoft shows; SSH has no `_git` segment |
| Server, HTTPS | `https://{server}/{collection}/{project}/_git/{repo}` or `http://{server}:{port}/tfs/{collection}/{project}/_git/{repo}` | Verified for the portal base (PAT page: `https://{server}/{collection}` or `http://{server}:{port}/tfs/{collection}`); the `/_git/{repo}` tail is the same as Services |
| Server, SSH | `ssh://{server}:22/{collection}/{project}/_git/{repo}` (older: `ssh://{server}:22/tfs/{collection}/...`) | To verify |

Facts that matter for parsing:

- A project name may contain spaces (`%20` in URLs). A repo with the same name as its project may appear
  as `.../{project}/_git/{project}` or the shorter `.../_git/{project}`; both address the same repo.
  The REST API takes the repo by name or GUID, so parsing must keep `{project}` as its own segment.
- There is no GitHub-style `owner/repo`. Coordinates are three levels: org (or collection), project, repo.
  Mapping into `GitPlatformRemote`: `host` = `dev.azure.com` (or the `{org}.visualstudio.com` host, or the
  Server host), `owner` = `{org}/{project}` (Services) or `{collection}/{project}` (Server, with any `tfs/`
  prefix kept as part of the API base, not the owner), `repo` = repo name, `fullPath` = `{owner}/{repo}`.
  ADR 0039's remote type already allows a nested owner path (it was shaped for GitLab subgroups), so no
  contract change is needed for coordinates.
- **Services or Server.** Host `dev.azure.com` or ending in `.visualstudio.com` means Services. Any other
  host with a `/_git/` path is Server. (Self-hosted DNS names are the user's own.) The REST base follows:
  Services `https://dev.azure.com/{org}/{project}/_apis/...`, Server `https://{server}/{collection}/{project}/_apis/...`
  (plus `/tfs` where the install uses it). Services also has a second host, `https://vssps.dev.azure.com/{org}`,
  for identity, profile and PAT APIs (verified in the PAT page's lifecycle API table).
  A call to the `connectionData` endpoint reports the deployment type (hosted or on-premises); to verify
  before relying on it for detection. Host-name detection is enough and needs no call.
- **Server versions.** Microsoft's lifecycle page lists one product row, "Azure DevOps Server", in support
  since 2025-12-09, under the Modern Lifecycle Policy (verified; the page does not list 2022 as supported or
  retired). The version-to-api-version table page (`azure-devops-services-rest-api-versioning`) returned 404
  under the URL I tried, so the mapping (Server 2022 = REST 7.0/7.1, newest Server = 7.2) is **to verify**.
  The REST reference does publish `azure-devops-server-rest-7.1` pages for every operation used here, so
  `api-version=7.1` is the common level. The Environments API page I fetched is only published as
  `7.2-preview.1`, so environments may need a newer Server (see R5).

---

## R2. Authentication

- **PAT as Basic auth** (verified): `Authorization: Basic base64(":" + PAT)`; the username may be empty.
  Example in the page: `curl --user ":${AZURE_DEVOPS_PAT}" "https://dev.azure.com/{organization}/{project}/_apis/build/builds?api-version=7.1"`.
  A PAT "can't grant more permissions than its owner has". PATs are 84 characters with the fixed `AZDO`
  signature at positions 76 to 80 (useful for `tokenRules`; the pattern is a fixed-length string with that
  marker, so the rule needs a literal-free test fixture made with `fakeSecret`).
- **Scopes** (verified, OAuth scopes table; PAT scopes use the same names in the UI as readable labels). Per operation:

  | Operation | Scope |
  |---|---|
  | Read repo, branches, PR | `vso.code` |
  | Create or update PR | `vso.code_write` |
  | PR comments (threads) | `vso.threads_full` ("PR threads") |
  | Variable groups: create, read, update | `vso.variablegroups_manage` (the add page says "read, create and manage") |
  | Authorize a pipeline to use a variable group or environment | `vso.pipelineresources_manage` |
  | Create pipeline, run pipeline | `vso.build_execute` (shown on both the Create and Run pages) |
  | Read runs and logs | `vso.build` |
  | Environments create or manage | `vso.environment_manage` (Add page lists it next to `vso.build_execute`) |
  | Project pipeline settings (`enforceSettableVar`) | `vso.project_write` (Update general settings page) |
  | Agent pools: list agents | `vso.agentpools`; create pool, register agent | `vso.agentpools_manage` (marked "High privilege") |
  | Secure files | `vso.securefiles_manage` (high privilege) |

  Several of these are marked "High privilege" in the table (`vso.code_write`, `vso.build_execute`,
  `vso.variablegroups_manage`, `vso.environment_manage`, `vso.pipelineresources_manage`). OpsCrew's token is
  a powerful credential and the guide must say so and recommend an organization-scoped PAT with exactly the
  table above and a short lifetime.
- **Lifetime and policies** (verified): the user sets an expiry at creation; administrators can set a maximum
  lifetime, restrict full-scope PATs and restrict PAT creation (tenant policy in Organization settings >
  Microsoft Entra, and per-organization policy). The page gives no fixed maximum number of days: it depends on
  the tenant's policy. For organizations backed by Entra, a PAT becomes inactive if the user does not sign in
  within 90 days. **Global PATs stop working on 2027-01-27** (retirement notice at the top of the page; a
  best-practices line on the same page says December 1, 2026, so the dates disagree: treat the earlier one as
  the safe bound). Create only organization-scoped PATs. Leaked PATs found in public GitHub repos are revoked
  automatically unless the tenant disables that.
- **Microsoft Entra instead of PAT.** Microsoft says to avoid PATs for applications and automation and use
  Entra tokens, managed identities or service principals ("Don't use PATs as long-term credentials for
  production applications or services"). The Entra resource id for Azure DevOps is
  `499b84ac-1321-427f-aa17-267ca6975798` (appears in the conversion script in the Azure Resource Manager page;
  `az login --scope 499b84ac-1321-427f-aa17-267ca6975798/.default`). Azure DevOps's own OAuth is deprecated and
  takes no new registrations; it is also Services-only. **Entra tokens work on Services only**; on Server the
  only options are PAT, Windows auth or client libraries (OAuth page: "OAuth 2.0 is available only for Azure
  DevOps Services, not Azure DevOps Server"). A service principal or managed identity cannot create PATs.
  The PAT lifecycle APIs themselves need a user-delegated Entra token with `vso.pats`.
- **Recommendation shape:** v1 takes a PAT (env var, redactor-registered, scanned) because OpsCrew's other
  platforms take tokens and because Server has no alternative; document Entra service principals as the
  later option for Services. Reading an Entra bearer token needs a different `Authorization: Bearer` header,
  which the client can switch on by token shape if wanted later.
- **Identity check (`whoAmI`).** `GET https://dev.azure.com/{org}/_apis/connectionData` returns the
  authenticated user; to verify (page `connection-data`). Alternative: `GET https://vssps.dev.azure.com/{org}/_apis/profile/profiles/me`
  (needs `vso.profile`), Services only.

---

## R3. Repos and pull requests

All to verify against the Git REST pages (`git/repositories/get`, `git/pull-requests/create`, `.../update`,
`git/pull-request-threads/create`); the shapes are well established but were not fetched. Base: `{base}/{project}/_apis/git/...?api-version=7.1`.

- **Get repo:** `GET .../repositories/{repoNameOrId}` returns `id`, `name`, `defaultBranch` (as `refs/heads/main`, so the client strips the prefix), `webUrl`, `project.visibility` (`private` or `public`), `isFork`. Scope `vso.code`.
  Public projects are retired (verified in the parallel jobs page: new public projects cannot be created, and
  existing ones convert to private in 2027), so `private` is the normal case; map `visibility` to the
  contract's `private`/`public`.
- **Find open PR:** `GET .../repositories/{repo}/pullrequests?searchCriteria.status=active&searchCriteria.sourceRefName=refs/heads/{head}&searchCriteria.targetRefName=refs/heads/{base}`. Branch names carry the `refs/heads/` prefix.
- **Create PR:** `POST .../repositories/{repo}/pullrequests` with `{ sourceRefName, targetRefName, title, description }`; response has `pullRequestId` (this is `number`) and no direct `url` for the browser: the web URL is `{repo.webUrl}/pullrequest/{id}`.
- **Update PR:** `PATCH .../pullrequests/{id}` with `{ title, description }`. Scope `vso.code_write`.
- **Comment on PR:** `POST .../pullrequests/{id}/threads` with `{ comments: [{ content, commentType: 1 }], status: 1 }`. Scope `vso.threads_full`.
  ADR 0039's client has no comment method today, so this is only needed if previews post a link on the PR
  (the 042 GitLab client does not have it either; check what 026's preview feature needs).
- **Fork PRs (preview safety).** Azure Repos forks exist only inside the same organization ("You can create
  forks only within the same organization that your project is part of", verified, build page). A PR from a
  fork carries a `forkSource` and a different `sourceRepositoryId`; the client's PR type must expose "this
  PR comes from a fork" (to verify field names). The setting `enforceNoAccessToSecretsFromForks` (verified,
  general settings) keeps secrets from fork builds, and `buildsEnabledForForks` controls whether forks build at
  all. **Azure Repos YAML has no `pr:` trigger**: "For an Azure Repos Git repo, you cannot configure a PR
  trigger in the YAML file. You need to use branch policies" (verified, build page troubleshooting). PR
  validation is a *Build validation* branch policy (`POST .../_apis/policy/configurations`, to verify), run on
  the merge commit, and draft PRs do not trigger it (verified). So previews cannot be a YAML `pr:` rule as on
  GitHub; see R9 and the decisions.

---

## R4. Secrets and variables, and queue-time overrides (the critical one)

### Where a secret can live

| Place | Per-environment value scoping | API | Notes |
|---|---|---|---|
| **Variable group** (Library) | No scoping by environment or branch inside one group. Access is by *pipeline authorization*: a group is usable only by pipelines it has been authorized for, with optional approvals and checks | `POST {org}/_apis/distributedtask/variablegroups?api-version=7.1` (verified), scope `vso.variablegroups_manage`; body `name`, `type: "Vsts"`, `variables: { NAME: { value, isSecret: true } }`, `variableGroupProjectReferences: [{ name, projectReference: { id|name } }]` | `isSecret` means "encrypted at rest" (verified). Update is `PUT .../variablegroups/{id}`, delete `DELETE`, list/get by name `GET ...?groupName=`. A project reference is mandatory to make the group visible in a project |
| **Pipeline variable** (set on the pipeline definition) | Scoped to that one pipeline | Via the Build definition API (`PUT build/definitions/{id}`), not the Pipelines API | "Keep this value secret". Setting them means rewriting the whole definition; avoid |
| **Secure file** | Pipeline authorization like groups | `POST {project}/_apis/distributedtask/securefiles?name=...` with binary body, scope `vso.securefiles_manage` (to verify) | The natural home for an SSH private key: a task `DownloadSecureFile@1` puts it on the agent as a file. Needs a task, not a plain script |

- **Secrets are not returned by the API**: once saved, a variable with `isSecret: true` is returned with no
  value (to verify the exact JSON, expected `null` or omitted). So `secretExists` = read the group and check
  the key is present with `isSecret: true`; an overwrite is `PUT` of the whole group (GET, change one entry,
  PUT back: secret entries must be re-sent or they are lost, to verify). This is the same read-modify-write
  trap as GitHub's secret list, but worse: **an update of one secret needs every other secret's value in
  the PUT body or those secrets would be cleared**. The client must keep one variable group *per secret
  set* it fully owns, never edit a user's group, and re-send everything OpsCrew itself wrote. To verify with a
  fake before relying on it.
- **Secrets are not exported as environment variables** and must be mapped explicitly in the YAML (verified:
  "Unlike a normal variable, they are not automatically decrypted into environment variables for scripts.
  You need to explicitly map secret variables"). The generated pipeline maps each secret into the `env:` of
  the step that needs it, and never onto a command line (the page says some operating systems log command
  line arguments).
- **Masking is weak** (verified): substrings of secrets are never masked, so structured secrets (JSON, a
  multi-line key) leak in pieces. Multi-line variables are allowed but "behave differently depending on the
  operating system" and their formatting is the user's job. Same consequence as GitLab R2: an SSH key is not a
  masked variable; use a secure file or write the variable to a `0600` file with `umask 077` and never print it.
  No size limit for variable values was found on the page (to verify; the documented limit is on the number
  of variables in a group and total size of a pipeline definition).
- **No environment or branch scoping of values.** Azure DevOps has no `environment_scope` like GitLab and no
  environment-level variables like GitHub. Per-environment isolation is done by **one variable group per
  environment** (for example `opscrew-<app>-<env>`), each authorized only for the pipelines (and with
  checks on the environment) that deploy it. This is the equivalent of GitHub Free's prefixed names (043 used
  `OPSCREW_<ENV>_*` prefixes) but cleaner. `GitPlatformSecretOptions.environment` maps to "which group"; the
  `protected` option (protected branches only) maps to a **Branch control check** on the environment or on
  the variable group (an approval/check type; to verify on the `approvals` page, not fetched).

### Can a person queueing a run override variables? (verified, `security/inputs`)

- **Default: yes.** "The Azure Pipelines UI and the REST API that runs a pipeline provide ways for users to
  add new variables at queue time. This ability allows users to create variables that the pipeline author
  didn't define, to override system variables, and to set values for existing variables at queue time."
  The Runs API body has `variables: { name: { value, isSecret } }` (verified, Run Pipeline page).
- **The setting: "Limit variables that can be set at queue time".** When on, only variables explicitly marked
  **Settable at queue time** (UI wording in YAML pipelines: **Let users override this value when running this
  pipeline**) can be set; the Add variable button disappears; and Runs and Builds API calls that set any other
  variable "fail with ... PipelineValidationException" with the message "You can't set the following
  variables (...)". Levels: organization (Project Collection Administrators, Organization settings >
  Pipelines > Settings; applies to every project and **cannot be turned off per project** when on) and project
  (Project Administrators, Project settings > Pipelines > Settings). Microsoft lists it as a recommended practice.
- **API to enforce it (verified):** `PATCH https://dev.azure.com/{organization}/{project}/_apis/build/generalsettings?api-version=7.1`
  with `{ "enforceSettableVar": true }`, scope `vso.project_write`. Read it back with `GET` on the same URL
  (Get page exists; the field is on `PipelineGeneralSettings`). The project-level API is the only one the
  reference documents; I found no documented organization-level API, so OpsCrew sets the project level and
  reads it back (like `restrictPipelineVariables` in 042 verifies GitLab's reply). If the organization already
  enforces it, the project's value reads true and nothing is needed.
  Also `auditEnforceSettableVar` writes audit events when someone tries (verified field).
  Related project settings OpsCrew should also set, because they close the same hole (all verified fields):
  `enforceNoAccessToSecretsFromForks`, `enforceJobAuthScope` (job token limited to the current project),
  `enforceReferencedRepoScopedToken`, `enableShellTasksArgsSanitizing`, `forkProtectionEnabled`.
- **Side effect.** The setting is **per project, not per pipeline**: it also restricts every other pipeline in
  that project (the user's own). That is a bigger blast radius than GitLab's per-project override role, which
  has the same scope in practice but is hit only on pipeline variables. The adapter must say so in the plan
  it shows and in the guide, and OpsCrew's generated pipeline must not rely on queue-time variables at all.
- **Runtime parameters are the safe channel (verified from the variables page):** "If your variable isn't a
  secret, the best practice is to use runtime parameters instead." A parameter is typed (`string`, `number`,
  `boolean`, `object`), and can be restricted to a `values:` list, so it "ensur[es] that the pipeline doesn't
  accept arbitrary data"; "A running pipeline can't modify pipeline parameters". The Runs API takes them as
  `templateParameters`. A free-form string parameter (a `rollback_to` digest) accepts any text, so the
  pipeline must still validate it itself, as `gitlab.ts` does with `refuse_digest` and its `refuse_value`
  guards. A parameter value is not a secret and is visible in the run.
- **Variables set in the YAML `variables:` block cannot be overridden at queue time** (verified: "If a
  variable appears in the `variables` block of a YAML file, its value is fixed"), and a variable declared
  `readonly: true` cannot be changed by a script step either. `settableVariables: none` on a step (verified,
  variables page, "Configure settable variables for steps") stops a step from setting variables. Use all of
  these: fixed values in YAML for everything not secret; secrets only from the authorized variable group.
- **Residual risk the setting does not close:** `resources.repositories.self.refName` in the Runs API picks
  the branch the pipeline YAML is read from (the body field is `refName`; verified in the Run page as a
  `RepositoryResourceParameters` field). Anyone allowed to queue can run **any branch's YAML**, and a pusher
  can edit that YAML to print a variable group's secrets. The protection is on the *resource*, not the YAML:
  restrict the variable group and the environment to the pipeline (pipeline permissions, verified on the
  environments page: "To remove open access on the environment or resource, select Restrict permission") and
  add a branch-control check. The generated pipeline also guards inside, like `rollbackIf` in `gitlab.ts`
  checks `$CI_COMMIT_BRANCH`; the Azure equivalent is `Build.SourceBranch`.
  Also `yamlOverride` exists but is accepted only with `previewRun: true`, so it cannot run altered YAML
  (verified from the body table).

---

## R5. Pipelines: file, definition, runs, logs, environments

- **File location.** A YAML pipeline's file path is chosen when the definition is created; the default is
  `azure-pipelines.yml` at the root. Several pipelines per repo are normal (each definition points at its own
  file, folders group them). OpsCrew writes `.azure-pipelines/opscrew-deploy[-<key>][-<env>].yml` (a fresh folder
  of its own, like `.forgejo/workflows/` in 043) and creates one definition per file. The repo contains no
  special folder that Azure DevOps scans: **nothing runs until a definition points at the file** (to verify;
  this is why creation is part of provisioning). Variables in trigger paths are not supported, and "Triggers
  defined inside template files are not supported" (verified, troubleshooting list), so triggers live in the
  main file, not in a shared template.
- **Create the definition (API).** `POST {base}/{project}/_apis/pipelines?api-version=7.1`, scope
  `vso.build_execute` (verified endpoint and scope). Fetched body schema lists only `configuration.type`
  (`yaml`), `folder`, `name`; the real call also needs `configuration.path` (the YAML file) and
  `configuration.repository: { id, type: "azureReposGit" }` (the `RepositoryType` enum in the Run page
  confirms `azureReposGit`). **To verify** the exact body with a real call or the Azure CLI source; the
  public schema page is incomplete. The caller also needs "Create build pipeline" permission and read access to
  the repo. No-op if a pipeline with that name exists: `GET .../pipelines?api-version=7.1` and match by name.
- **Run it with parameters (verified).**
  `POST {base}/{project}/_apis/pipelines/{pipelineId}/runs?api-version=7.1`, scope `vso.build_execute`:
  ```json
  { "resources": { "repositories": { "self": { "refName": "refs/heads/main" } } },
    "templateParameters": { "mode": "rollback", "target": "production", "rollback_to": "sha256:..." } }
  ```
  `variables`, `stagesToSkip`, `previewRun`, `yamlOverride` are the other body fields. The response is a `Run`
  with `id`, `state` (`unknown | inProgress | canceling | completed`), `result` (`unknown | succeeded | failed |
  canceled`), `createdDate`, `finishedDate`, `pipeline`, `templateParameters`, `_links`, `url`.
  Mapping to the contract's `status`: `inProgress` -> `running` (a run queued behind a busy parallel job is
  also `inProgress`; `queued` is not an enum value, so `queued` is never returned, only `unknown` at the very
  start), `completed` + `succeeded` -> `success`, `failed` -> `failed`, `canceled` -> `cancelled`. `canceling` -> `running`
  since #587: the deploy's script may still work on the server.
  There is no `skipped`. A run can also stay `inProgress` waiting on an approval (see below).
- **Parameter declaration.** A parameter can only be passed if the pipeline file declares it with
  `parameters:`; whether the API rejects undeclared names is to verify (the fetched page says nothing).
  The pipeline's `values:` list rejects out-of-list values at queue time.
- **List and read runs.** `GET {base}/{project}/_apis/pipelines/{pipelineId}/runs?api-version=7.1` and
  `.../runs/{runId}` (to verify the list page; the Run page linked it), scope `vso.build`. A listed run does
  not carry the branch or commit directly; the builds API (`GET build/builds?definitions={id}&branchName=...&$top=...`)
  does (`sourceBranch`, `sourceVersion`, `status`, `result`, `queueTime`). For `listPipelineRuns({ ref, limit })`
  use the **builds API**, for `getPipelineRun` either. To verify field names against `build/builds/list`.
- **Logs.** `GET .../pipelines/{pipelineId}/runs/{runId}/logs?$expand=signedContent` returns signed URLs per
  log (to verify, Logs page). Needed for the "read a run's logs" use in 041's dashboard feature.
- **Retry.** The Pipelines API has no rerun endpoint (the Run page has only "Run pipeline"). Builds API has a
  way to retry failed stages that I could not confirm (to verify `build/stages/update` which takes
  `forceRetryAllJobs`). **Recommendation: `retryPipelineRun` = start a new run on the same ref with the same
  `templateParameters`** read from the old run (`Run.templateParameters` is returned, verified). The
  contract says retry; this behaves as a re-run, and the guide says so.
- **Cancel** is `PATCH build/builds/{id}` with `{ status: "cancelling" }` (to verify); the contract has no cancel.
- **Environments (verified).** An environment is a named group of resources (Kubernetes, virtual machine
  types only; "Azure Pipelines environments currently support the Kubernetes and virtual machine resource
  types") that a *deployment job* targets; it records deployment history, and carries approvals and checks.
  A YAML `environment:` that does not exist is created automatically only when Azure DevOps knows the user
  (web editor, wizard); "When Azure Pipelines doesn't have information about the user performing the
  operation, for example in a YAML update from an external code editor, the pipeline fails", and the same
  happens for a CI trigger on a file pushed from outside. **So the adapter must create environments by API
  before the first run**, never rely on auto-creation. Also "Runtime parameters don't work when creating
  environments, because the parameters are expanded only at run time", so environment names in the file are
  fixed strings (OpsCrew's names are known at generation time, fine).
  `POST {base}/{project}/_apis/pipelines/environments?api-version=7.2-preview.1` with `{ name, description }`
  (verified: this page is published only for 7.2 preview; scope `vso.environment_manage` or
  `vso.build_execute`). List and delete: `GET`/`DELETE .../pipelines/environments[/{id}]` (to verify).
  No stop step is needed before delete (unlike GitLab). A stakeholder access level cannot create environments
  (verified); creation needs the Creator role, which Contributors have by default.
  `environmentCapability`: environments are always available on Services and Server 2022+ (to verify that
  Server has the API at 7.1); the `protectedAvailable` answer is "approvals and checks exist for every
  tier" (no paid tier gate documented in the fetched pages; the Checks API
  `.../_apis/pipelines/checks/configurations?api-version=7.1-preview.1` is to verify). So
  `GitPlatformEnvironmentCapability = { available: true, protectedAvailable: true }` with no reason, subject
  to the 7.2 API existing on the user's Server.
- **Approvals and checks (verified at concept level).** Resource owners define approvals and checks that must
  pass before a stage consuming the resource starts; roles Creator, Administrator and User (not Reader) can
  manage them. A waiting approval does not consume a parallel job (verified, parallel jobs FAQ).

---

## R6. Agents

- **Microsoft-hosted** (verified): Linux label `ubuntu-latest` = Ubuntu 24.04; `ubuntu-26.04` GA since
  2026-09-29; `ubuntu-22.04` deprecated, removal 2027-04-17. Fresh VM per job, discarded after; 2 cores, 7 GB
  RAM, 14 GB SSD with at least 10 GB free; "can't increase". Runs as a passwordless sudo user on Linux. Regions
  are inside the org's geography; the VMs have **no public IP of their own**, outgoing traffic comes from the
  Azure ranges of the geography (a weekly JSON file, no service tags), so a server firewall that only allows
  SSH from the CI cannot name one address. Same constraint as GitHub-hosted and GitLab.com shared runners
  (OpsCrew's existing answer is a self-hosted runner on the target server; see 042 R4).
- **Docker on hosted agents.** The Ubuntu image README is the authority (linked from the hosted page as
  "Included software"); Docker is installed on those images (to verify against
  `actions/runner-images` `Ubuntu2404-Readme.md`, the page the hosted-agent page links to). Docker build and
  push run directly on the agent with `docker` in a script step; no dind service as GitLab needs. A job
  can also run inside a container (`container:` on a job, verified as "Microsoft-hosted agents can run jobs
  directly on the VM or in a container"). Disk is the real limit: 10 GB for sources, layers and pulled
  images (verified FAQ: "no space left on device" if exceeded).
- **SSH deploys from a hosted agent.** Outbound SSH to the user's server works if the server is reachable from
  the public internet (hosted agents cannot join private networks: "You can't use private connections such as
  ExpressRoute or VPN", verified). So a deploy over SSH needs the server's SSH port open to Azure's ranges, or
  a self-hosted agent on the server (the OpsCrew default for shared-server and home-server targets). The
  deploy key goes in as a secure file or a masked file written with `umask 077`.
- **Self-hosted agents.** Pools are org-level (`POST {org}/_apis/distributedtask/pools?api-version=7.1`, scope
  `vso.agentpools_manage`, to verify); an agent registers with `./config.sh --unattended --url https://dev.azure.com/{org} --auth pat --token <PAT> --pool <pool> --agent <name>` (to verify, `agents/linux-agent`) and the PAT
  only needs **Agent Pools (Read & manage)** at registration (verified in the PAT page example). **There is
  no short-lived registration token like GitHub's or GitLab's `glrt-` token.** The agent keeps running with its own OAuth credential
  after registration, so the PAT is not needed afterwards (to verify), but at registration time the
  platform token would be passed to the server. That differs from `createRunnerToken` in the contract
  (which returns a short-lived token). Client mapping: `createRunnerToken` returns the registration PAT's
  value as an inline secret *only if* the user's own token is used (no new token minted), so the adapter
  should instead **create a dedicated PAT-less path**: either have the user give a second, scoped, short-lived
  PAT for registration only, or support only the Services path using an Entra service-principal registration
  (`--auth sp`, to verify). Decision D6.
  `listRunners` -> `GET {org}/_apis/distributedtask/pools/{poolId}/agents?includeCapabilities=false&api-version=7.1`
  (`status: online|offline`, `enabled`, `assignedRequest` present when busy; to verify), scope `vso.agentpools`.
  `deleteRunner` -> `DELETE .../pools/{poolId}/agents/{agentId}` (`vso.agentpools_manage`).
  Labels: Azure DevOps has **capabilities** and `demands`, not labels; the generated YAML uses
  `pool: { name: <pool>, demands: [ opscrew-<app>-<env> ] }` and the agent advertises that capability through
  an environment variable `opscrew-<app>-<env>=1` set before `config.sh` (to verify the capability mechanism).
- Self-hosted agents work on Server with no per-job charge ("When you use Azure DevOps Server, you don't pay
  for self-hosted concurrent jobs. The number of agents is your only limit", verified). **Microsoft-hosted
  agents are not available on Server** ("You can't use Microsoft-hosted agents or the Azure Pipelines agent
  pool with on-premises Azure DevOps Server", verified), so Server users must have a self-hosted agent.

---

## R7. OIDC and workload identity federation

- Azure DevOps supports **workload identity federation** for the Azure Resource Manager service connection
  and recommends it ("Workload identity federation eliminates the need for secrets and secret management",
  verified). It is an *Azure* feature (app registration or user-assigned managed identity), set up in
  Project settings > Service connections; the issuer is moving from `https://vstoken.dev.azure.com` to
  `https://login.microsoftonline.com/` (the old issuer retires 2027-07-01; verified). Available on Services;
  the page also has Server 2022 and newer in scope, but the automatic app registration is Services only
  (the section is inside the `azure-devops` moniker).
- It targets Azure only. For AWS, GCP, or Hetzner-style servers, Azure DevOps has no equivalent of
  GitHub's `id-token` for arbitrary relying parties that I found in these pages (to verify: the
  `System.OidcRequestUri` pipeline token for custom clouds). For the Azure feature (034/038) a WIF service
  connection would let the generated pipeline run `AzureCLI@2` keyless. **Out of scope for 059's first
  version**; the plan keeps SSH-key deploys, as 042 does.

---

## R8. Pricing and free tiers

All verified on the parallel jobs page:

- **Microsoft-hosted, private projects:** one free parallel job, up to 60 minutes per run, **1,800 minutes
  (30 hours) per month**. Paid: 360 minutes per job, no monthly cap. Buying the first parallel job still
  leaves one parallel job (it only removes the time limits); two concurrent jobs mean two purchased.
  New organizations are capped at 25 parallel Microsoft-hosted jobs.
- **To get the free grant:** "link your Azure DevOps organization to a valid Azure subscription. Set up
  billing for your organization ... Once you configure billing, the free grant automatically applies to private
  projects". The free tier is not on by default for Microsoft-hosted ("you must enable the Microsoft-hosted
  free tier"). The old "request via form" path is no longer the documented route in these pages.
  Practical effect: **a new organization with no Azure subscription linked has zero hosted minutes**, and a
  deploy pipeline would sit queued. The doctor check must detect "no parallel job available" and say what
  to do (link a subscription, or use a self-hosted agent). Detection API: to verify (`GET {org}/_apis/distributedtask/pools/{poolId}` plus the
  parallelism resource; or simply report the run stuck `inProgress` with no job started).
- **Self-hosted:** one free self-hosted parallel job (plus one per active Visual Studio Enterprise
  subscriber in the org), no time limit; more are paid per parallel job. Number of registered agents is
  free and unlimited. Pricing amounts live on the Azure DevOps pricing page (not fetched; no numbers
  copied here).
- **Public projects are retired** (new ones cannot be created; existing ones become private in 2027), so
  the old "unlimited free for open source" tier is not available to new users.
- **Server:** no parallel-job charge for self-hosted agents; no dedicated free tier concept.
- Images: 10 GB disk per hosted job and 60-minute free-tier job limit are the real constraints for Docker
  builds (a large image build can fail on either).

---

## R9. Where Azure DevOps differs from GitLab for OpsCrew's contract

| Contract item (042 behaviour) | Azure DevOps | Recommended handling |
|---|---|---|
| Remote has `owner/repo` | `org/project/repo` | `owner = {org}/{project}`; the parser handles all URL forms of R1 |
| Built-in container registry (`registryId`) | **None.** Azure DevOps has no container registry (Azure Artifacts holds packages, not container images; to verify on the Artifacts overview page, not fetched) | See D4: the user picks a registry (their own ACR or GHCR or Docker Hub); the adapter treats the registry like a secret-backed setting, or builds on the server |
| Branch-protected CI variables (`protected`) | No equivalent on variable groups; Branch control check on environment or resource | Use checks; `protected: true` requires `environment` set, same as GitHub |
| Per-environment variable scope (`environment_scope`) | None | One variable group per environment (R4) |
| `restrictPipelineVariables` | Project setting `enforceSettableVar` via `PATCH build/generalsettings` | Implement; read back; document the project-wide effect |
| `environmentCapability` probing | Environments always present; no paid gate in the fetched pages | Return available; probe only that the API answers (404 on old Server) |
| `ensureEnvironment` / `deleteEnvironment` | `POST`/`DELETE pipelines/environments` | Implement; create before first run, since auto-create fails when the YAML is pushed from outside |
| Secrets API | Variable-group PUT replaces the whole group | One group per secret set, write-only owned groups, re-send all |
| `secretExists` | Secrets never returned; keys listed with `isSecret: true` | Check the key in the group read |
| `triggerPipeline` with `inputs` | Runs API `templateParameters` (typed, `values:` restricted) | Direct mapping; branch via `resources.repositories.self.refName` |
| `triggerPipeline` returns the run | Run is returned synchronously (a single call returns the `Run`) | Return it; no polling race as with some platforms |
| `listPipelineRuns({ref})` | Pipelines API has no ref filter | Use the builds API by `definitions` + `branchName` |
| `retryPipelineRun` | No rerun endpoint | Start a new run with the old run's `templateParameters` |
| `createRunnerToken` | No registration token; the agent registers with a PAT or service principal | D6 |
| Runner labels | Capabilities and `demands` | Mapped in generated YAML (R6) |
| Pipeline file picked up by itself | A definition must exist (`POST pipelines`) | Provision creates it; `remove` deletes it |
| PR preview trigger via `pr:` in the file | Not supported for Azure Repos; Build validation branch policy | See D5 |
| Auto-clean of PATs | PATs expire; global PATs end 2027-01-27 | Doctor warns, guide says organization-scoped, short life |
| Public projects | Retired | Ignore |
| Server versions | Hosted agents absent; Entra absent; self-hosted agent required | The doctor says it |

---

## Decisions to make

**D1. One package, two deployment kinds (Services and Server)?** Recommendation: **one package
`@opscrew/git-azure-devops` with a `kind: "services" | "server"` derived from the host**, not two platforms.
The REST surface at `api-version=7.1` is the same; the differences (no Entra, no hosted agents, `tfs/`
prefix, environments API level) are small and sit in the client and the doctor.

**D2. Supported Server versions.** Recommendation: support the current Azure DevOps Server (the only product in
Microsoft's lifecycle table, in support from 2025-12-09) and Server 2022.1, with `api-version=7.1`; refuse
older versions with a message naming the minimum. The environments API is published as `7.2-preview.1`, so
the task for it must check on a Server 2022 that the call works or fall back to a message ("environments
need a newer Azure DevOps Server") and use only pipeline permissions. Confirm the version map page
(my fetch of the versioning page returned 404).

**D3. Authentication in v1.** Recommendation: **PAT only** (organization-scoped), with the scope table from
R2 shown in `opscrew init` and the doctor, an expiry warning (`validTo` shown by the PAT list API needs a
different token; so just warn from the date the user types or from a 401), and a note that global PATs stop on
2027-01-27. Entra service principals are a later addition for Services. Add the 84-character AZDO PAT
shape to the SecOps token rules.

**D4. Container registry.** Recommendation: Azure DevOps has no built-in registry, so `registryId` cannot
point at the platform. Options: (a) the user's registry, entered as a service connection or secrets
(`OPSCREW_REGISTRY_*`), default GHCR or Docker Hub; (b) build on the target server over SSH and run without a
registry (the pipeline's docker steps change a lot from `gitlab.ts`). Recommend (a), reusing the existing
"external registry" support if it exists in the registry list (check `iac-templates` first), and ask the
founder only if a new registry must be added to OpsCrew's list.

**D5. Previews on pull requests.** Recommendation: **support previews through a Build validation branch
policy** created by OpsCrew (`POST policy/configurations`, scope to verify) that runs the preview pipeline
for PRs targeting the default branch, with fork PRs excluded (`buildsEnabledForForks` false, and
`enforceNoAccessToSecretsFromForks` true). Because the YAML cannot declare `pr:`, the pipeline checks
`Build.Reason == PullRequest` and `System.PullRequest.*` variables inside. If the policy API proves awkward in
the task, ship v1 **without previews** on Azure DevOps and say so in the capability list (like 043 does for
features Forgejo lacks); a preview feature needs the policy because there is no other trigger.

**D6. Self-hosted agent registration.** Recommendation: since there is no short-lived registration token,
make `createRunnerToken` on this platform ask the user for a **separate PAT with only "Agent Pools (Read &
manage)" and a 1-day lifetime**, used once, never stored by OpsCrew and passed to the server only in the
agent's registration command (the existing runner install already handles one-shot tokens for other
platforms). A dedicated service-principal route for Services is later. Capabilities (`demands`) replace
labels.

**D7. Queue-time override protection.** Recommendation: implement `restrictPipelineVariables` as
`PATCH build/generalsettings { enforceSettableVar: true }` at project level plus read-back, and also set
`enforceNoAccessToSecretsFromForks`, `enforceJobAuthScope` and `enableShellTasksArgsSanitizing` only when the
user approves the plan line that says they change the whole project (the plan shows the setting names and "this
also limits your other pipelines in this project"). Generated pipelines use only YAML-fixed values and
runtime parameters with `values:` lists, with the same forged-value guards as `gitlab.ts` (digest shape,
target, branch from `Build.SourceBranch`). If the project cannot be changed (no admin right), the doctor
reports a failed hardening step and `opscrew` refuses to run unattended pipeline modes, the way 042 treats a
refused GitLab setting.

**D8. Secrets storage layout.** Recommendation: one **variable group per environment and per app key**,
created and fully owned by OpsCrew (names prefixed `opscrew-`), all secrets written together, authorized
for the one pipeline only (`pipelinepermissions`, to verify) and attached to a Branch control check on the
environment. Never edit a group OpsCrew did not create. The SSH deploy key goes as a **secure file** if the
task can use `DownloadSecureFile@1`, otherwise as a secret variable written to a `0600` file (never masked,
never printed), as in 042 R2.

**D9. Contract changes.** Recommendation: none for 059 if D4 and D6 hold. Possible additive items, each
decided with its caller: a `kind` on the remote (Services or Server) if the client needs it in `deps.host`
only (it does not), and a "run came from a fork" flag on the change request if previews use PR data (D5). Open
an issue first per AGENTS.md if either is needed (`packages/contracts` is shared).

**D10. Dashboard and docs.** Add the platform to the provider checklist of the control plane release (if the
dashboard lists git platforms), and a guide page `docs/guide/azure-devops.md` covering the PAT scopes, the Server
requirement for a self-hosted agent, the Azure subscription link for free hosted minutes and the project-wide
queue-time setting.

## R10. Replacing the deploy key and the registry token (#763, fetched 2027-01-01)

- **A secure file's content can't be replaced.** "After you upload a secure file, you can't edit or
  replace its contents. To update a secure file, delete the existing file and then upload a new
  version."
  (https://learn.microsoft.com/en-us/azure/devops/pipelines/library/secure-files?view=azure-devops)
- **Its name can.** The REST API has Delete, Download, Get, Query, Update ("Update the name or
  properties of an existing secure file", `PATCH …/securefiles/{secureFileId}`, body `id`, `name`,
  `properties`) and Upload, all `7.2-preview.1`, scope `vso.securefiles_manage`. In the page on
  updating several, "Properties provided override the existing one entirely", so a rename sends them
  again.
  (https://learn.microsoft.com/en-us/rest/api/azure/devops/distributedtask/securefiles?view=azure-devops-rest-7.2,
  https://learn.microsoft.com/en-us/rest/api/azure/devops/distributedtask/securefiles/update-secure-file?view=azure-devops-rest-7.2)
- **A new file starts without a pipeline.** A YAML pipeline has to be authorized for each secure file.
  (the secure files page) Pipeline permissions are `PATCH
  …/pipelines/pipelinepermissions/{resourceType}/{resourceId}`, by the resource's id and not its
  name, scope `vso.pipelineresources_manage`.
  (https://learn.microsoft.com/en-us/rest/api/azure/devops/approvalsandchecks/pipeline-permissions/update-pipeline-permisions-for-resource?view=azure-devops-rest-7.1)
- **Variable group secrets:** an update is a `PUT` of the whole group with a `value` and `isSecret`
  for each variable, scope `vso.variablegroups_manage`. The page doesn't say what an omitted secret
  value does (D16's assumption stands), and nothing returns a secret's value, so an old registry
  token can't be put back by OpsCrew.
  (https://learn.microsoft.com/en-us/rest/api/azure/devops/distributedtask/variablegroups/update?view=azure-devops-rest-7.1)
- **What ran in a run:** `GET …/build/builds/{buildId}/timeline` gives records with a `type` and a
  `result`, one of `succeeded`, `succeededWithIssues`, `failed`, `canceled`, `skipped`, `abandoned`;
  scope `vso.build`.
  (https://learn.microsoft.com/en-us/rest/api/azure/devops/build/timeline/get?view=azure-devops-rest-7.1)
- **Token scopes:** none beyond those `AZURE_DEVOPS_TOKEN` has (R2): Secure Files manage, Variable
  Groups manage, Pipeline Resources manage, Build read and execute.

**Unverified** (not on these pages; the live pass checks them): that a renamed file keeps its
id, its pipeline permission and its checks; that two files can't have one name (OpsCrew never makes
two); the timeline's `type` strings (`Stage`, `Phase`, `Job`, `Task`), and that a run whose jobs'
conditions were all false ends as `succeeded`; which file a run queued before a swap looks for.

---

## URLs used (fetched 2026-12-02)

- https://learn.microsoft.com/en-us/azure/devops/repos/git/clone?view=azure-devops
- https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate?view=azure-devops
- https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/oauth?view=azure-devops
- https://learn.microsoft.com/en-us/azure/devops/pipelines/process/variables?view=azure-devops
- https://learn.microsoft.com/en-us/azure/devops/pipelines/security/inputs?view=azure-devops
- https://learn.microsoft.com/en-us/rest/api/azure/devops/build/general-settings?view=azure-devops-rest-7.1
- https://learn.microsoft.com/en-us/rest/api/azure/devops/build/general-settings/update?view=azure-devops-rest-7.1
- https://learn.microsoft.com/en-us/rest/api/azure/devops/pipelines/runs/run-pipeline?view=azure-devops-rest-7.1
- https://learn.microsoft.com/en-us/rest/api/azure/devops/pipelines/pipelines/create?view=azure-devops-rest-7.1
- https://learn.microsoft.com/en-us/rest/api/azure/devops/distributedtask/variablegroups?view=azure-devops-rest-7.1
- https://learn.microsoft.com/en-us/rest/api/azure/devops/distributedtask/variablegroups/add?view=azure-devops-rest-7.1
- https://learn.microsoft.com/en-us/rest/api/azure/devops/environments/environments/add?view=azure-devops-rest-7.2
- https://learn.microsoft.com/en-us/azure/devops/pipelines/licensing/concurrent-jobs?view=azure-devops
- https://learn.microsoft.com/en-us/azure/devops/pipelines/agents/hosted?view=azure-devops
- https://learn.microsoft.com/en-us/azure/devops/pipelines/process/environments?view=azure-devops
- https://learn.microsoft.com/en-us/lifecycle/products/azure-devops-server
- https://learn.microsoft.com/en-us/azure/devops/pipelines/library/connect-to-azure?view=azure-devops
- https://learn.microsoft.com/en-us/azure/devops/pipelines/repos/azure-repos-git?view=azure-devops
- Search result consulted (same page as the inputs page above): https://learn.microsoft.com/en-us/azure/devops/pipelines/security/overview?view=azure-devops
- Tried, returned 404: https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/rest/azure-devops-services-rest-api-versioning?view=azure-devops
