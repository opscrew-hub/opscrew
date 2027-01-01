# Implementation Plan: Azure DevOps git platform adapter

**Branch**: `059-azure-devops` | **Date**: 2026-12-02 | **Spec**: [spec.md](spec.md)
**Input**: [research.md](research.md) (Microsoft Learn only). Issue `#85`.

## Summary

One package, `@opscrew/git-azure-devops`, implements ADR 0039's `GitPlatformClient` for Azure
DevOps Services and Server over the REST API at `api-version=7.1`, with a PAT. A new renderer
writes an Azure Pipelines YAML file per app and environment. It takes typed runtime parameters,
guards every value as GitLab's pipeline does since `#126`, builds on a Microsoft-hosted agent,
pushes to a registry the user already has, and deploys over SSH. Provision turns off queue-time
variables for the project before storing any secret. It keeps the secrets in an OpsCrew-owned
variable group per environment, with the deploy key as a secure file, and registers the pipeline.
Only that pipeline, and only from the deploy branch, may use those resources. The contract gains
one optional client method and one optional connector input.

## Technical Context

TypeScript strict ESM. Touches `@opscrew/contracts` (two optional members, lead-owned),
`@opscrew/core` (the PAT pattern and its fake), `@opscrew/plan-schema` (shared, the lead approves),
the new `@opscrew/git-azure-devops`, `@opscrew/git-platforms`, `@opscrew/iac-templates`,
`@opscrew/agents`, and the guide. No new external dependency: the package needs `@opscrew/contracts`,
`@opscrew/core` and `zod`, which the lead links with `pnpm install` when scaffolding it. Tests:
Vitest with injected `fetch` fakes; the guard test runs `sh` (skipped with a message where absent,
as `gitlab.test.ts` does).

## Constitution Check

| Principle | How |
|---|---|
| I. Safety gate | No new mutation path outside approvals. Every Azure DevOps change (the project setting, environment, variable group, secure file, pipeline definition, authorisations, branch checks) runs after the existing `github-secrets` approval, whose text lists each one and the project-wide effect. Pushing the file and opening the pull request keep their `git-push` and `pull-request` approvals. The server is changed only by the deploy pipeline, as on GitLab. |
| I. Standing approvals | None added: no previews (D5), no agent on the server (D6). |
| IV. Secrets | The PAT and the registry token come from the environment, go to the redactor at once, and leave the machine only in an `Authorization` header or a variable-group `PUT`. Secrets are `isSecret` (encrypted at rest, never returned by the API) and reach a step only through its `env:`, never a command line or the file. The deploy key is a secure file, written to the agent's temp folder and removed with it. Tests use `fakeSecret("azure-devops-token")`. |
| IV. Least privilege | The token fix hint and guide list the narrowest PAT scopes (spec FR-5903) and say to use an organisation-scoped PAT with a short lifetime. |
| V. Validation | Every API reply is parsed with zod before use; the plan's new fields are zod. |
| VI. Contracts | The contract change is its own task (T5901), additive and optional, with a line in ADR 0039. |
| VII. Test first | Each task starts with its failing tests; the REST API, the agent and the shell are faked. |
| X. Simplicity | No previews, no agents, no Entra, no new registry abstraction beyond two enum values; GitLab's shell guards are shared, not copied. |

## Decisions

The lead's (2026-12-02), each with its reason:

- **D1. One package for Services and Server.** `@opscrew/git-azure-devops` under
  `packages/git-platforms/azure-devops/`. *Why:* the REST surface at 7.1 is the same; the
  differences (no hosted agents, no Entra, the `tfs/` prefix, the environments API's level) are small
  and sit in the client and provision (research D1). The kind comes from the host:
  `dev.azure.com`, `ssh.dev.azure.com`, `*.visualstudio.com` are Services; anything else with an
  Azure Repos path is Server. The owner is `{org}/{project}` (Server: `{collection}/{project}`);
  HTTPS, legacy `visualstudio.com` and SSH `ssh.dev.azure.com:v3` remotes are accepted.
- **D2. API versions.** `api-version=7.1` on Services and Server. Where an API exists only as
  preview (Environments, `7.2-preview.1` per research R5; Checks and pipeline permissions, to verify),
  the documented preview version, with a comment naming the page. Server is covered by fakes only.
  *Why:* 7.1 is the level every operation used here is published at for Server (research R1).
- **D3. PAT only in v1** (`AZURE_DEVOPS_TOKEN`, Basic auth). Init lists the exact scopes and warns
  of expiry when it is readable. No Entra tokens or workload identity in v1. *Why:* Server has no
  alternative, and OpsCrew's other platforms take tokens (research R2). **What "readable" means
  here:** a PAT can't read its own expiry (the PAT lifecycle API needs a user's Entra token, research
  R2), so v1 has no advance warning. It turns a refusal into "the token was refused; it may have
  expired" with the scopes to make a new one. A question for the lead is in the hand-off.
- **D4. The user's registry.** GHCR, Docker Hub or Azure Container Registry, named in the plan
  (`cicd.registry`, `cicd.registryHost`) and shown in the approval. Its user and token go into the
  OpsCrew-owned variable group as secrets. *Why:* Azure DevOps has no container registry (research
  R9). **Reuse or addition:** OpsCrew has no registry abstraction with credentials; each platform's
  registry is its own (`cicd.registry` mirrors `cicd.provider`, `checkCicd`). What already exists is
  reused: `cicd.registry` (`ghcr` is already a value), `cicd.registryHost`, and the
  `OPSCREW_REGISTRY_TOKEN` name Forgejo and Gitea read (`FORGE_REGISTRY_TOKEN_SECRET`). The
  smallest addition is two enum values (`acr`, `docker-hub`), a per-provider allowed set in
  `checkCicd`, and `OPSCREW_REGISTRY_USER`.
- **D5. No previews in v1.** Azure Repos YAML has no `pr:` trigger, so previews would need a Build
  validation branch policy (research R3). The plan refuses `environment.previews` with a plain
  message. *Why:* a policy-driven trigger is a feature of its own.
- **D6. No self-hosted agent registration in v1.** Hosted agents (`ubuntu-latest`) deploy over SSH;
  the localhost runner (ADR 0018) isn't offered, and the message says why. *Why:* there is no
  short-lived registration token, so registering would put a PAT on the server (research R6).
- **D7. Pipeline-time overrides off.** Provision sets the project's `enforceSettableVar: true`
  before any secret is stored and refuses when the reply doesn't show it. The approval names the
  project-wide effect. The pipeline takes typed runtime `parameters` with `values:` where possible,
  never variables, and checks every value before it reaches the server. The group and the
  environment are authorised for OpsCrew's pipeline only, with a branch-control check. *Why:* the
  default lets anyone who queues a run set any variable (research R4); this mirrors GitLab's
  `restrictPipelineVariables`.
- **D8. One OpsCrew-owned variable group per environment.** OpsCrew owns the whole group, since an
  update replaces it; secrets are `isSecret` and mapped into steps explicitly; the deploy key is a
  secure file. *Why:* Azure DevOps has no environment-scoped variables (research R4).
- **D9. Contract changes** get their own task, marked shared, owned by the lead (no issue). *Why:*
  ADR 0039 adds fields alongside their first caller. See "Contract" for the two this feature needs.
- **D10. Docs and dashboard.** `docs/guide/azure-devops.md`, a row in `docs/e2e-coverage.md`, and
  the close task records the hosted dashboard's matching change, which the lead verifies.

The lead's technical choices for what the decisions leave open (plan's own, smaller-first):

- **D11. The owner keeps a `tfs/` prefix.** For `https://host/tfs/Coll/Proj/_git/repo` the owner is
  `tfs/Coll/Proj`. *Why:* the contract passes only the host and the remote, so the API base must be
  recoverable from them: Server's base is `https://{host}/{owner without its last segment}`,
  Services' is `https://dev.azure.com/{org}`. The project is always the owner's last segment.
- **D12. Legacy `{org}.visualstudio.com` remotes normalise to host `dev.azure.com`.** *Why:* one
  API base for Services; Microsoft still serves both (research R1).
- **D13. Server over `http://` is refused.** *Why:* the PAT would cross the network in clear text.
  A Server SSH remote's API base is `https://{host}/…` (the SSH port is dropped); a Server whose
  web address differs uses its HTTPS remote.
- **D14. `cicd.pool` for Server.** Server has no Microsoft-hosted agents (research R6), so a plan
  on Server names an agent pool the user already runs; the pipeline then uses `pool: { name }`.
  OpsCrew registers nothing (D6 holds). Optional on Services. *Why:* without it D1's Server support
  could never deploy; it is one optional string.
- **D15. The deploy key is told apart by its value** (it starts `-----BEGIN OPENSSH PRIVATE
  KEY-----`), as GitLab's client picks a variable's type from its value. *Why:* no contract change for
  a `file` option. Provision always generates the deploy key in that format.
- **D16. Variable-group updates are read-modify-write.** GET the group, change one entry, PUT it
  back, with every other secret sent without its value. The client also re-sends the values it wrote
  earlier in the same run. *Why:* research R4. The web page edits groups without knowing their
  secrets, so an empty value must keep a secret (to verify against the API page, then with a fake);
  re-sending covers provision, which writes every secret each run. **If the page says an empty value
  clears the secret, T5904 stops and reports;** the lead then decides on a batch write.
- **D17. OpsCrew's ownership marker.** A group, secure file, environment and pipeline OpsCrew creates
  carry `Managed by OpsCrew (opscrew-<environment>); do not edit.` in their description (pipelines
  go in the folder `\OpsCrew`). An existing `opscrew-…` resource without it is never changed.
- **D18. Names.** Environment: the GitLab rule (`gitlabEnvironmentName`: `production`, `<env>`,
  `<key>-production`, `<key>-<env>`). Group `opscrew-<environment>`, secure file
  `opscrew-<environment>-ssh-key`, pipeline the file's base name (`opscrew-deploy[-<key>][-<env>]`).
  File `.azure-pipelines/opscrew-deploy[-<key>][-<env>].yml`. Secret names are `deploySecretName`'s,
  as on every platform.
- **D19. One registry token** for the agent's push and the server's pull. The server logs in only
  for the deploy and logs out on exit, as GitLab's pipeline does with `$CI_JOB_TOKEN`. The guide
  recommends a token limited to the one repository where the registry allows it (ACR's
  repository-scoped tokens). *Why:* smallest; a separate pull token is a follow-up if the lead wants
  it (question in the hand-off).
- **D20. "The user names the registry at init."** OpsCrew's `init` checks and writes no plan, so
  the user names the registry in `opscrew/plan.yaml`'s `cicd` block, as GitLab users name their
  host. The guide shows the block. Provision checks the registry's credentials before any change.

### Rotating the deploy key and the registry token (#763)

- **D21. A secure file is swapped, not deleted first.** Its content can't change, its name can
  (research R10). The client uploads `<name>-next`, marks it, gives it the group's branch check and
  pipeline, renames the current file to `<name>-previous` and the new one to `<name>`, then deletes
  the old one. A failure before the renames leaves the old file in use; a failed rename, the first
  included since its answer may be what got lost, gives the old file its name back. Files a stopped swap left are OpsCrew's by their marker and go with the
  next one. Provision's own re-upload gets the same. *Why:* before, a failed upload left the deploys
  without a key. *Left:* between the two renames (two requests) a deploy finds no file.
- **D22. A succeeded run counts only when all of it ran.** Every job of the pipeline has a condition,
  and a run that skips them still succeeds. `getPipelineRun` reads the timeline of a succeeded run
  and answers `skipped` when a stage, phase or job was skipped, or none ran. Lists stay one request.
- **D23. The deploy key's rotation is 025's, with the Git host behind `rotate/platform-host.ts`.**
  The same stages, files, hash and texts; only the secret's place and the proof differ. OpsCrew
  refuses while a run is queued or running, before the approval and again before the key is
  replaced: there is no pause outside GitHub, and such a run may look for the old file. The fact
  `provesRotations` in `PIPELINE_FACTS` turns it on, so another host gets it by meeting D21 and
  D22, not by its id.
- **D24. The registry's login is checked before it is stored.** The old one can't be read back, so a
  wrong new one would stop every deploy. `rotate/registry-login.ts` asks as Docker does, over HTTPS:
  a token for pull and push, an upload started and cancelled, the image looked up. Then both secrets
  are stored and a deploy proves them. The two are stored one after the other (the contract stores
  one secret at a time), and the second is tried again once. **By hand:** deleting the old token,
  since OpsCrew has no access to the registry's accounts; and storing a login of a registry this
  computer can't reach, by `opscrew provision`.

## Contract (T5901, `packages/contracts`, shared, the lead's)

Two additive, optional members; nothing existing changes.

```ts
// GitPlatformClient
/**
 * Registers `workflowFile` as a pipeline where pushing the file runs nothing (Azure DevOps), and lets
 * only that pipeline, and only from `branch`, use `environment`'s secrets and deployment
 * environment. Absent where pushing the file is enough.
 */
ensurePipeline?(
  remote: GitPlatformRemote,
  input: { workflowFile: string; environment: string; branch: string },
): Promise<void>;

// GitPlatformConnectorDeps
/** The repository the connector is for, when known (Azure DevOps's API needs its organisation). */
remote?: GitPlatformRemote;
```

*Why the second:* `whoAmI()` and `verifyCredentials()` take no remote, but Azure DevOps Services
answers `connectionData` only under `https://dev.azure.com/{org}`. ADR 0039 gets one line under
Consequences naming both.

## Architecture

```text
packages/git-platforms/azure-devops/      @opscrew/git-azure-devops (new)
  src/remote.ts        parseAzureDevOpsRemote, apiBase, azureContainerImage
  src/client.ts        AzureDevOpsClient implements GitPlatformClient (+ ensurePipeline,
                       restrictPipelineVariables)
  src/index.ts         definition, connector, resolveAzureDevOpsToken, AZURE_DEVOPS_TOKEN_SCOPES
packages/git-platforms/registry/          + azure-devops in GIT_PLATFORMS
packages/iac-templates/src/workflow/
  pipeline-shell.ts    GitLab's shell helpers that hold no GitLab syntax, moved here
  azure-pipelines.ts   renderAzurePipeline, azureVariableGroupName, azureSecureFileName
packages/plan-schema/src/plan.ts, apps.ts  azure-pipelines, acr, docker-hub, cicd.pool
packages/agents/src/provision/git-platform.ts, run.ts; shared/git-platform.ts; init/checks.ts
```

### The client

- **Base URLs** (D11): Services `https://dev.azure.com/{org}`, Server `https://{host}/{collection
  path}`; project calls add `/{project}`. Every path segment is `encodeURIComponent`-ed. Each request
  names its operation and the PAT scope it needs, so a 401 or 403 says which scope is missing. A 203
  or a reply that isn't JSON is a refused token (research to verify).
- **whoAmI**: `GET {base}/_apis/connectionData` (to verify the field; `authenticatedUser`).
- **getRepo, pull requests**: research R3.
- **restrictPipelineVariables**: research R4's PATCH; a 401/403 reads the setting back and goes on
  when it is already `true` (the organisation enforces it), otherwise refuses with
  `CREDENTIALS_INVALID` naming Project Administrator and where to set it by hand.
- **environmentCapability**: Services `{ available: true, protectedAvailable: true }`; Server probes
  `GET pipelines/environments` and a 404 refuses as spec "Edge Cases" says.
- **ensureEnvironment / deleteEnvironment**: research R5, by name, with D17's marker.
- **setSecret / secretExists / deleteSecret**: D8, D15, D16, D17. `options.environment` is
  required (the group follows it); without it the client throws `INTERNAL` (provision always passes
  it, since `environmentCapability` says available). A secure file is replaced by delete and upload
  (to verify whether an update exists), then given the group's pipeline permission and checks.
- **ensurePipeline**: creates the definition if none has the name (Pipelines API, or the Build
  definitions API if only that accepts a file not yet on the default branch; to verify), folder
  `\OpsCrew`. It creates the group empty when it doesn't exist yet. It sets pipeline permissions on
  the group, the environment and, once it exists, the secure file: `allPipelines` off, this
  pipeline on (research R4, to verify `pipelinepermissions`). Then it adds a branch-control check
  allowing `refs/heads/<branch>` on each (Checks API, to verify the type id and body). It refuses
  when any of these can't be set.
- **Pipelines**: research R5. `triggerPipeline` finds the definition by the file's base name.
- **Runners**: `listRunners` `[]`; `createRunnerToken` and `deleteRunner` throw
  `PHASE_PRECONDITION` with D6's message.

### Run statuses

From the Build API (`build/builds`): `notStarted` and `postponed` → `queued`; `inProgress` →
`running`, and so does `cancelling` (its script may still work on the server, #587); `completed` with `succeeded` → `success`, `failed` or
`partiallySucceeded` → `failed`, `canceled` → `cancelled`; anything else `unknown`. `url` is
`_links.web.href`, `ref` the branch without `refs/heads/`, `sha` `sourceVersion`, `createdAt`
`queueTime`.

### The pipeline

Shape (the implementer fixes the exact YAML against Microsoft's schema):

```yaml
# Generated by OpsCrew — do not put secrets in this file.
trigger: { branches: { include: [<branch>] } }
pr: none
parameters:
  - { name: mode, type: string, default: deploy, values: [deploy, rollback] }
  - { name: rollback_to, type: string, default: "" }   # to verify that an empty default is accepted
variables:
  - group: opscrew-<environment>
  - { name: OPSCREW_IMAGE_BASE, value: <registryHost>/<repo>[-<key>], readonly: true }
pool: { vmImage: ubuntu-latest }   # or { name: <cicd.pool> }
stages: build (deploy mode) → deploy (deployment job, environment) → verify → label;
        rollback (rollback mode; deployment job, environment) → label
```

- Every job's condition includes `eq(variables['Build.SourceBranch'], 'refs/heads/<branch>')`; the
  mode picks the stages at compile time (`${{ if eq(parameters.mode, 'rollback') }}`).
- Parameters and secrets reach scripts only as `env:` entries. A test asserts that no `script:` body
  holds `${{`, or Azure's macro shape `$(<bare name>)`, which Azure replaces with a variable's value
  before the shell runs. A command substitution with arguments (`$(cat …)`) can't match the shape;
  one without (`$(pwd)`) is written another way.
- Deployment jobs check out `self` explicitly (they don't by default) and download the deploy key
  with `DownloadSecureFile@1`, Microsoft's built-in task (major version pinned, as Azure allows).
- The build step and every step that prints the server's output carry
  `target: { settableVariables: none }`; one later step sets `APP_IMAGE` (output variable) from
  `docker inspect`, and the deploy job re-checks it with `image_digest`.
- The deploy reuses GitLab's server steps (upload, env files, origin TLS, the switch script, the
  `SWITCHED` report, logout trap) through `pipeline-shell.ts`; only the CI syntax around them differs.

## Files per package

| Package | Files | Task |
|---|---|---|
| `@opscrew/contracts` | `src/git-platform.ts`; `docs/adr/0039-git-platform-contract.md` (one line) | T5901 |
| `@opscrew/core` | `src/redact.ts` (`azure-devops-token`), `src/testing/fake-secrets.ts`, tests | T5902 |
| `@opscrew/plan-schema` | `src/plan.ts` (`cicd`, `checkCicd`, environment refusals), `src/apps.ts` (`workflowPathFor`), `schemas/plan.schema.json` (generated), tests | T5903 |
| `@opscrew/git-azure-devops` | `src/remote.ts`, `src/client.ts`, their tests; scaffold by the lead | T5904 |
| `@opscrew/git-azure-devops` | `src/index.ts`, `src/index.test.ts` | T5906 |
| `@opscrew/git-platforms` | `src/index.ts`, `src/conformance.test.ts`; `package.json` dependency by the lead | T5906 |
| `@opscrew/iac-templates` | `src/workflow/azure-pipelines.ts` (+test), `src/workflow/pipeline-shell.ts`, `src/workflow/gitlab.ts` (imports moved helpers), `src/workflow/index.ts` (dispatch, exports, `deploySecretNamesFor`), `src/workflow/shared.ts` if a helper belongs there | T5905 |
| `@opscrew/agents` | `src/provision/git-platform.ts`, `src/provision/run.ts` (registry credentials, Server pool), `src/shared/git-platform.ts` (pass `remote`), `src/init/checks.ts` (pass `remote`), tests incl. `src/init/azure-devops.test.ts` | T5907 |
| docs | `docs/guide/azure-devops.md`, its link beside `gitlab.md`'s, `docs/e2e-coverage.md`, `docs/e2e.md` | T5908 |

## Test plan

- **Fakes of the REST API** (T5904): a small in-memory fake keyed by method and path (repos, pull
  requests, general settings, variable groups with secret values hidden on GET, secure files,
  environments, pipelines, pipeline permissions, checks, builds, runs). Cases: every method's happy
  path; a 401, a 203 sign-in page, a 403 naming the scope; `enforceSettableVar` refused, kept false,
  and already true from the organisation; a group update keeping the other secrets; a
  foreign `opscrew-…` group refused; Server URLs with and without `tfs/`, a space in the project; run
  status mapping; retry re-sending `templateParameters`.
- **Remote parsing** (T5904): every form of spec US1 and the edge cases, plus non-matches (GitHub,
  GitLab, a host without `_git`).
- **Conformance** (T5906): `@opscrew/git-platforms`'s suite over five platforms (unique ids, cicd
  providers and registry ids; plan-schema parse with `registryHost` given); the token rule finds a
  `fakeSecret("azure-devops-token")` and `opscrew scan` reports it.
- **Rendered pipeline** (T5905): valid YAML; parameters and their `values:`; no `variables` taken
  at queue time; conditions on the branch; secrets only in `env:`; no `${{` or `$(name)` in scripts;
  `settableVariables: none` where FR-5913 says; `DownloadSecureFile@1`; pool switch; further app and
  environment paths and names; GitHub, GitLab, Forgejo and Gitea snapshots unchanged.
- **The guard script for hostile values** (T5905): the rendered deploy and rollback scripts run
  under `sh` with stub `ssh`, `scp` and `docker` on `PATH` that record calls. Each hostile value of
  spec US3 scenario 2 (in `rollback_to`, the server address, the registry user, `APP_IMAGE`) exits
  non-zero with the plain message, and the stubs record nothing. A valid digest reaches the stubbed
  `ssh` once with the expected arguments.
- **Provision** (T5907): with a fake client, the approval text, the call order of FR-5919, the
  refusal when `enforceSettableVar` isn't set (no `setSecret` call), the registry credentials'
  precondition and redaction, Server without `cicd.pool` refused before any call, GitLab's
  provision unchanged except its approval line's wording.

## Live pass (for the founder; T5908)

Needs an Azure DevOps organisation (free), a project with an Azure Repos repository, a PAT with
spec FR-5903's scopes and a 7-day lifetime, an Azure subscription linked for the free hosted job (or
a purchased one), a registry (GHCR with a `write:packages` token is enough) and a Hetzner token for
the server. Steps: init; provision with `examples/express-api` (or the default app); merge the pull
request; the push deploys; a rollback by parameter; a forged `rollback_to` refused; a run of a branch
whose file is changed to print a secret is stopped by the branch check; destroy, then delete the
pipeline, group, secure file and environment by hand and list them gone. Results go into
`docs/e2e-coverage.md`.

## To verify (each by the named task, against the Microsoft Learn page)

- connectionData's identity field; a 203 sign-in reply on a bad PAT (T5904).
- The variable-group update with an empty secret value (D16; T5904 stops if it clears).
- Pipeline creation with a file not yet on the default branch; the body's `configuration` fields
  (T5904).
- `pipelinepermissions` and the branch-control check's type id, body and resource types (T5904).
- Secure file upload and replace (T5904).
- An empty string parameter default; `settableVariables` syntax; `DownloadSecureFile@1`'s output
  variable (T5905).

## Complexity Tracking

| Addition | Why it is needed | Simpler option rejected |
|---|---|---|
| `ensurePipeline?` on the contract | Azure DevOps runs no file until a definition points at it, and the authorisations need the pipeline's id | Doing it in `ensureEnvironment`: it knows neither the file nor the branch |
| `remote?` on the connector deps | Services' identity call needs the organisation | A global profile call: it needs another scope and may not answer an organisation-scoped PAT |
| `cicd.pool` | Server has no hosted agents | Refusing Server pipelines: D1 would then be repositories and pull requests only |

## The lead's answers (2026-12-02)

1. **PAT expiry:** no `AZURE_DEVOPS_TOKEN_EXPIRES` setting. A PAT can't read its own expiry, so v1
   turns a refusal (401/203) into "the token was refused; it may have expired" and lists the
   scopes. That is the smaller choice.
2. **`cicd.pool` on Server (D14):** keep it. Without it, Server can't deploy at all. OpsCrew
   registers no agent; the plan names a pool the user already runs.
3. **D20:** yes. The user names the registry in `plan.yaml`'s `cicd` block, and provision checks
   the credentials before it stores anything.
4. **D19:** one registry token in v1. The server logs in only during the deploy and logs out on
   exit. A separate pull-only token is a follow-up.
5. **D16:** as written. If the variable-group API page says that an empty secret value clears the
   secret, T5904 stops and reports, and the lead decides on a batch write.
6. **Dashboard jobs:** out of v1, as a follow-up. The hosted dashboard's Azure DevOps runs need a
   jobs file with typed runtime parameters, like GitLab's `cloud_job`/`cloud_args`.

## For the live pass (lead, from T5904)

Not on Microsoft Learn, so check them against a real organisation:
- the Branch control check's definition id (`evaluatebranchProtection`, `86b05a0c-…`) and its
  inputs;
- the pipeline-permissions resource type strings (`variablegroup`, `environment`, `securefile`);
- whether the pipelines-create body takes `configuration.path` and `repository` for a file not
  yet on the default branch;
- whether an empty variable group is accepted;
- a pull request description's length limit.

An environment of OpsCrew's name that OpsCrew didn't create is refused before any change. Limiting
it to OpsCrew's pipeline would stop the user's other pipelines.
- That the image step still sets `APP_IMAGE` under `commands: restricted` with
  `settableVariables: [APP_IMAGE]` (from T5905's review).
- The Exclusive lock check's type id (`2ef31ad6-baa0-403a-8b45-2cbc9b4e5563`, `ExclusiveLock`), its
  empty `settings` and its 43,200-minute timeout (from T5906; the id is the one Azure DevOps's web
  page writes, not on Microsoft Learn).

## Follow-ups (lead)

- **`rollback_to: previous`:** the server would resolve the release before the current one from
  its own record, so a rollback started from Azure DevOps' Run pane or the dashboard needs no
  digest. Today a rollback needs the digest. The dashboard reads it from a deploy run's `image`
  step log (its single `task.setvariable` line), checked against the image base.
- Whether the Builds API returns a run's `templateParameters` (the dashboard reads a rollback's
  digest from them), and whether `includeAllProperties=true` returns a definition's `repository`
  (both from the dashboard's review).
