# Tasks: Azure DevOps git platform adapter

**Input**: [spec.md](spec.md), [plan.md](plan.md) (decisions written "D<n>"), [research.md](research.md).

**Numbering**: T5901–T5914. Issue `#85`; T5909–T5914 are `#763`.

**Rules for every task:**
- **Test first.** Secret-shaped values in tests come from `fakeSecret` (`azure-devops-token` once
  T5902 lands); no network, no real Azure DevOps.
- **Unchanged elsewhere:** GitHub's, GitLab's, Forgejo's and Gitea's rendered files and snapshots
  stay byte for byte. The one allowed change is the wording of the secrets approval's
  pipeline-variables line (T5907).
- **Scope:** build only what Accept asks; report anything else as a finding. A "to verify" item
  (plan "To verify") that the Microsoft Learn page contradicts is reported, not worked around.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`.
- **Worktrees:** each task in its own worktree from `059-azure-devops`; commit there with the
  Co-Authored-By trailer.

## Wave 1 (in parallel)

- [x] T5901 (lead) [US2] [US1] The contract's two optional members (shared: `packages/contracts`)
  - **Owns:** `packages/contracts/src/git-platform.ts`, `docs/adr/0039-git-platform-contract.md`.
  - **Reads:** plan "Contract".
  - **Depends:** none.
  - **Accept:** `GitPlatformClient.ensurePipeline?` and `GitPlatformConnectorDeps.remote?` exist
    with plan "Contract"'s signatures and comments; ADR 0039's Consequences has one line naming
    both; every package typechecks unchanged.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/contracts... && pnpm lint`
  - **Effort:** medium

- [x] T5902 [US1] The PAT's token pattern and fake
  - **Owns:** `packages/core/src/redact.ts`, `packages/core/src/redact.test.ts`,
    `packages/core/src/testing/fake-secrets.ts` and its test.
  - **Reads:** research R2 (84 characters, `AZDO` signature); how `gitlab-token` is added.
  - **Depends:** none.
  - **Accept:** `TOKEN_PATTERNS["azure-devops-token"]` matches an 84-character PAT with `AZDO` at
    the place research R2 names (check the PAT page's wording, positions 76 to 80, against a
    generated value) and not 83- or 85-character or signature-less strings; the redactor masks it
    in text; `fakeSecret("azure-devops-token")` makes a matching value that is visibly fake.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/core && pnpm lint`
  - **Effort:** medium

- [x] T5903 [US2] [US4] The plan's fields (shared: `packages/plan-schema`, the lead approves)
  - **Owns:** `packages/plan-schema/src/plan.ts` (the `cicd` block, `checkCicd`, the environment
    refusals), `packages/plan-schema/src/apps.ts` (`workflowPathFor`),
    `packages/plan-schema/schemas/plan.schema.json` (regenerated), and their tests.
  - **Reads:** spec FR-5917, US4; plan D4, D5, D6, D14, D18.
  - **Depends:** none.
  - **Accept:**
    - `cicd.provider: azure-pipelines` parses; `cicd.registry` accepts `acr` (its default),
      `ghcr` and `docker-hub` with it, and refuses other values; `acr` and `docker-hub` are refused
      with every other provider.
    - With `azure-pipelines`, `cicd.registryHost` is required and refused unless it has its
      registry's shape: `<name>.azurecr.io[/<namespace>]`, `ghcr.io/<owner>`,
      `docker.io/<namespace>`, lower-case.
    - `cicd.pool` (a non-empty string) parses only with `azure-pipelines`.
    - With `azure-pipelines`, `environment.previews` and an `environment.runner` other than the
      default are refused with spec US4's plain messages; a non-VPS, non-own target is refused as
      today.
    - `workflowPathFor(key, env, "azure-pipelines")` gives
      `.azure-pipelines/opscrew-deploy[-<key>][-<env>].yml`.
    - `plan.schema.json` is regenerated (`pnpm --filter @opscrew/plan-schema gen:schemas`); every
      existing plan test passes unchanged.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema && pnpm lint`
  - **Effort:** high

## Wave 2 (after wave 1, in parallel)

- [x] T5904 [US1] [US2] [US3] The remote parser and the REST client
  - **Before it starts:** the lead adds `packages/git-platforms/azure-devops/{package.json,
    tsconfig.json,vitest.config.ts}` (`@opscrew/git-azure-devops`; `@opscrew/contracts`,
    `@opscrew/core`, `zod`) and a `src/index.ts` that exports nothing, and runs `pnpm install`.
  - **Owns:** `packages/git-platforms/azure-devops/src/{remote,client}.ts`, their tests, the fake
    API under `src/__fixtures__/` or `src/testing/`, and `src/index.ts`'s exports of them.
  - **Reads:** research R1–R6, R9; plan "The client", "Run statuses", D11–D13, D15–D18, "To
    verify"; `packages/git-platforms/gitlab/src/client.ts` (requests, zod replies, errors,
    `restrictPipelineVariables`).
  - **Depends:** T5901, T5902.
  - **Accept:**
    - `parseAzureDevOpsRemote` returns spec US1's coordinates for every form there and in the edge
      cases (spaces, the short `/_git/{project}` form, `tfs/`, SSH, legacy hosts normalised to
      `dev.azure.com`), `undefined` for GitHub, GitLab and hosts without an Azure Repos path, and
      refuses `http://` Server remotes per D13; `apiBase(remote)` follows D11.
    - `AzureDevOpsClient` implements every `GitPlatformClient` method, `restrictPipelineVariables`
      and `ensurePipeline` as plan "The client" says, at `api-version=7.1` (preview versions only
      where plan D2 says, each with a comment naming its page), Basic auth, every reply parsed with
      zod, every path segment encoded.
    - Refusals: a 401, a 203 or a non-JSON reply is "the token was refused; it may have expired"
      with the scopes; a 403 names the operation's scope; `enforceSettableVar` not `true` after the
      change (or after a refused change and a read) stops with `CREDENTIALS_INVALID` or
      `PROVIDER_ERROR` and the next step; an `opscrew-…` resource without D17's marker is not
      changed; `ensurePipeline` refuses when a permission or check can't be set.
    - Variable group: a second `setSecret` keeps the first secret (D16); `secretExists` and
      `deleteSecret` find the deploy key's secure file; no secret value appears in any error or
      request log the client writes.
    - Runs map per plan "Run statuses"; `retryPipelineRun` starts a new run with the old run's
      `templateParameters` on its branch; `createRunnerToken` and `deleteRunner` refuse with D6's
      message.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/git-azure-devops && pnpm lint`
  - **Effort:** xhigh

- [x] T5905 [US2] [US3] The Azure Pipelines renderer
  - **Owns:** `packages/iac-templates/src/workflow/azure-pipelines.ts` and its test (new),
    `packages/iac-templates/src/workflow/pipeline-shell.ts` (new: GitLab's shell helpers that hold no
    GitLab syntax), `packages/iac-templates/src/workflow/gitlab.ts` (imports them; output unchanged),
    `packages/iac-templates/src/workflow/index.ts` (dispatch, exports, `deploySecretNamesFor`),
    `packages/iac-templates/src/workflow/shared.ts` (only if a helper belongs there).
  - **Reads:** spec FR-5910–FR-5916; plan "The pipeline", D14, D18, D19, "To verify";
    `gitlab.ts` and `gitlab.test.ts` (the guard functions, the rollback digest check, the `sh` tests
    with stubbed tools).
  - **Depends:** T5903.
  - **Accept:**
    - `renderWorkflow` renders `plan.cicd.workflowPath` for `azure-pipelines` with plan "The
      pipeline"'s shape: valid YAML; `mode` with `values: [deploy, rollback]` and `rollback_to`; the
      group `opscrew-<environment>`; `OPSCREW_IMAGE_BASE` read-only; `ubuntu-latest` or
      `pool: { name: <cicd.pool> }`; deployment jobs in the environment; every job conditioned on the
      deploy branch; the rollback only in `rollback` mode.
    - Secrets appear only in steps' `env:`; no `script:` body holds `${{` or the `$(<bare name>)`
      macro shape; the deploy key comes from `DownloadSecureFile@1` (`opscrew-<environment>-ssh-key`);
      FR-5913's `settableVariables`; the registry login and logout of FR-5914.
    - `deploySecretNamesFor` includes `OPSCREW_REGISTRY_USER` and `OPSCREW_REGISTRY_TOKEN` (the
      existing `FORGE_REGISTRY_TOKEN_SECRET` name) for `azure-pipelines` only;
      `azureVariableGroupName(plan)` and `azureSecureFileName(plan)` are exported.
    - **The hostile-values test:** the rendered deploy and rollback scripts run under `sh` with stub
      `ssh`, `scp` and `docker` that record calls; every hostile value of spec US3 scenario 2, in
      `rollback_to`, the server's address, the registry user and `APP_IMAGE`, exits non-zero with
      its message and the stubs record nothing; a valid digest reaches `ssh` once. Skipped with a
      message without `sh`.
    - A further app's and environment's file, names and image (`-<key>`) are their own.
    - GitHub's, GitLab's, Forgejo's and Gitea's snapshots and files are byte for byte unchanged.
  - **Verify:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp pnpm turbo run typecheck test --filter=@opscrew/iac-templates && pnpm lint`
  - **Effort:** xhigh

## Wave 3

- [x] T5906 [US1] The definition, its connector and its registration
  - **Before it starts:** the lead adds `"@opscrew/git-azure-devops": "workspace:*"` to
    `packages/git-platforms/registry/package.json` and runs `pnpm install`.
  - **Owns:** `packages/git-platforms/azure-devops/src/index.ts`,
    `packages/git-platforms/azure-devops/src/index.test.ts`,
    `packages/git-platforms/registry/src/index.ts`,
    `packages/git-platforms/registry/src/conformance.test.ts`, and a new case in
    `packages/secops/src/rules/secrets.test.ts`.
  - **Reads:** spec FR-5901–FR-5903, FR-5915; plan D3, D11, D18;
    `packages/git-platforms/gitlab/src/index.ts`.
  - **Depends:** T5903, T5904.
  - **Accept:**
    - **The Exclusive lock check** (lead, from T5905's review): `ensurePipeline` also adds an
      Exclusive lock check on the environment (beside the pipeline's `lockBehavior: sequential`), so
      two deploys or a deploy and a rollback never run at once. This edits `client.ts` and its test
      too. The check type id goes on the live-pass list.
    - `definition` has FR-5901's fields; `credentials.envVars` is `["AZURE_DEVOPS_TOKEN"]` with no
      CLI; its token rule (from T5902's pattern, `/g`) finds a `fakeSecret("azure-devops-token")`;
      `texts` say "pull request" and "pipeline", and the token fix hint lists FR-5903's scopes, an
      organisation-scoped PAT and a short lifetime.
    - `containerImage` gives `<registryHost>/<repo>[-<key>]` lower-case (FR-5915), and with no
      `registryHost` (only the contract's tests call it so) `<host>/<fullPath>` lower-case.
    - `createConnector` builds the client from `deps.remote` (D11's base); `verifyCredentials`
      passes with the identity, and fails with the refusal text of T5904 or, without
      `deps.remote` on Services, says the organisation is needed.
    - `GIT_PLATFORMS` lists `azure-devops` last; the conformance suite passes for five platforms
      (its plan-schema parse passes a `registryHost` every platform accepts); `detectGitPlatform`
      finds Azure DevOps for spec US1's remotes and still finds GitHub, GitLab, Forgejo and Gitea
      for theirs.
    - `opscrew scan` reports a fake PAT written in a file (a `@opscrew/secops` test through the
      registry's rules, no secops source change).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/git-azure-devops --filter=@opscrew/git-platforms --filter=@opscrew/secops && pnpm lint`
  - **Effort:** high

## Wave 4

- [x] T5907 [US1] [US2] [US4] Provision's and init's wiring
  - **Owns:** `packages/agents/src/provision/git-platform.ts`, the registry-credentials and Server
    pool part of `packages/agents/src/provision/run.ts`, `packages/agents/src/shared/git-platform.ts`
    (pass `remote`), `packages/agents/src/init/checks.ts` (pass `remote`), their tests, and
    `packages/agents/src/init/azure-devops.test.ts` (new).
  - **Reads:** spec FR-5918, FR-5919, US2, edge cases; plan D4, D7, D13, D14, D19, D20;
    `setPlatformDeploySecrets` and the Forgejo registry-token lines in `run.ts`.
  - **Depends:** T5901, T5905, T5906.
  - **Accept:**
    - `gitPlatformConnectorFor` and init's token check pass the remote to `createConnector`; init
      on an Azure DevOps remote reports the platform, kind and coordinates, and the token check
      passes or fails as spec US1 scenarios 3 and 4 say.
    - For `azure-pipelines`, provision refuses before any change, with a plain next step, when
      `OPSCREW_REGISTRY_USER` or `OPSCREW_REGISTRY_TOKEN` is missing, or when the remote is a
      Server and the plan has no `cicd.pool`. It registers the registry token with the redactor and
      stores both registry values with the deploy secrets.
    - The approval lists the registry (`cicd.registry`, `registryHost`) and, when the client has
      `ensurePipeline`, the pipeline file, the group, the secure file, the environment and the
      branch they are limited to. Its pipeline-variables line is generic and true for GitLab and
      Azure DevOps alike: the setting applies to every pipeline in the project holding the
      repository. GitLab's tests change only for that line's wording.
    - Calls run in FR-5919's order; when `restrictPipelineVariables` throws, `setSecret` is never
      called; `ensurePipeline` gets the file, the environment (`platformEnvironmentName`) and the
      branch.
    - Every other platform's provision is unchanged.
  - **Verify:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp pnpm turbo run typecheck test --filter=@opscrew/agents && pnpm lint`
  - **Effort:** high

## The lead's close

- [x] T5908 (lead) Review, `/simplify`, docs, the dashboard and the live pass
  - **Done (2026-12-03):** the fresh review's six findings fixed, the simplify pass, the guide,
    the coverage row and the live-pass steps. Two control-plane reviews added the plain digest line,
    one pipeline folder per repository, and per-repository names with the repository id in the
    marker. **The dashboard:** the hosted dashboard's matching change shipped on 2026-12-03: Azure
    DevOps where git platforms are chosen and shown, its token sealed, deploy and rollback only
    (rollback by a past deploy's digest, read from the `image` step's line), previews, runners and
    dashboard-run jobs off with their reasons. Verified against its behaviour as described; the
    live pass (founder) checks both sides, including whether the Builds API returns a run's
    `templateParameters` and whether `includeAllProperties` returns a definition's repository.
  - **Owns:** `docs/guide/azure-devops.md` (new), its link where `docs/guide/gitlab.md` is linked,
    `docs/e2e-coverage.md`, `docs/e2e.md`, `specs/059-azure-devops/tasks.md`.
  - **Depends:** T5901–T5907.
  - **Accept:**
    - **From T5907 (lead):** `--plan-only` warns instead of refusing when the registry login
      is missing (it changes nothing); `shared/github.ts`'s `repositoryPrivate` passes the detected
      remote; the `/simplify` pass weighs an optional definition text for init's Services/Server
      wording instead of the `azure-devops` id branch.
    - A fresh review of the merged waves against the spec and constitution I and IV.
    - `/simplify` over the feature's diff.
    - The guide: setup (the remote forms, `AZURE_DEVOPS_TOKEN`, the `cicd` block with each
      registry's `registryHost` and `OPSCREW_REGISTRY_USER`/`OPSCREW_REGISTRY_TOKEN`); the PAT
      scopes, an organisation-scoped PAT, a short lifetime, noting its date (OpsCrew can't read it),
      and the end of global PATs (research R2); the free-tier note (one free hosted job only after
      linking an Azure subscription; runs wait as queued without it); the registry and the token
      the server logs in with (D19); the project-wide queue-time setting and the other settings
      research R4 recommends; Server's `cicd.pool` and its HTTPS-only rule; v1's limits (no
      previews, no agent registration, no Entra, nothing removed by destroy, with the list to
      delete by hand). Names match the code.
    - `docs/e2e-coverage.md`: a row "Azure DevOps (feature 059)", **Not tested live** until the
      pass runs, with what it needs; `docs/e2e.md`: plan "Live pass"'s steps.
    - The dashboard: the hosted dashboard needs its matching change for a new git platform (it
      lists Azure DevOps where git platforms are chosen or shown, takes its token, and offers only
      the actions v1 supports: no previews, no runners). The lead checks the matching
      control-plane release, verifies it, and records the result here and in the pull request,
      in AGENTS.md's "Provider changes" style.
    - The live pass for the founder (plan "Live pass": an Azure DevOps organisation with a PAT,
      an Azure subscription linked or a purchased job, a registry token, a Hetzner token), listed
      in the pull request; its results go into `docs/e2e-coverage.md` when run.
  - **Verify:** `pnpm lint`
  - **Effort:** high

## Rotating the deploy key and the registry token (#763)

One pull request, in this order; plan D21–D24, research R10.

- [x] T5909 The client swaps the secure file (D21)
  - **Owns:** `packages/git-platforms/azure-devops/src/**`
  - **Accept:** each failing step leaves a file of the key's name in use, or says that none is; a
    second run leaves one file; a file of the user's under a name the swap needs is refused before
    any change.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/git-azure-devops`
  - **Effort:** high
- [x] T5910 The client tells a run that deployed from one that skipped (D22)
  - **Owns:** `packages/git-platforms/azure-devops/src/**`
  - **Accept:** a succeeded run with a skipped stage, phase or job, or with no job, is `skipped`.
  - **Verify:** as T5909
  - **Effort:** medium
- [x] T5911 `rotate/platform-host.ts`: limit, store, start and follow a deploy off GitHub (D23)
  - **Owns:** `packages/agents/src/rotate/**`, `packages/agents/src/shared/host-deploy.ts`,
    `packages/iac-templates/src/workflow/git-host-facts.ts`
  - **Accept:** no host's id is compared; only names reach the audit log; a run that failed, was
    cancelled or skipped, never ends or can't be read proves nothing.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/agents`
  - **Effort:** high
- [x] T5912 `rotate deploy-key` off GitHub (D23)
  - **Owns:** `packages/agents/src/rotate/keys*.ts`, `packages/cli/src/commands/rotate*.ts`
  - **Accept:** the old key leaves the servers only after a deploy with the new one passed; every
    failure before that leaves both working, and the next run goes on with the same new key. GitHub's
    rotation and its texts don't change.
  - **Verify:** as T5911, and `pnpm turbo run typecheck test --filter=opscrew`
  - **Effort:** high
- [x] T5913 `rotate registry-token` (D24)
  - **Owns:** `packages/agents/src/rotate/**`, `packages/cli/src/commands/rotate*.ts`
  - **Accept:** a login the registry refuses, or can't be asked about, is never stored; the rotation
    is recorded only after the deploy passed; the token is in no output.
  - **Verify:** as T5912
  - **Effort:** high
- [ ] T5914 (founder) The live check: step 7 of [the pass](../../docs/e2e.md#azure-devops)
  - **Depends:** T5909–T5913, and T5908's pass.
  - **Accept:** the results, and what research R10 marks unverified, are in `docs/e2e-coverage.md`.
