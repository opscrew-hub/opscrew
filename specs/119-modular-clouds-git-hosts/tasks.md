# Tasks: Clouds, Git hosts and object storage from their own packages (119)

Read `spec.md` and `plan.md` first; line numbers are from `6f9bd9c4f`. For every task:

- **Nothing visible changes (FR-11907).** `git diff --stat origin/main -- 'packages/**/__snapshots__/**'
  packages/plan-schema/schemas packages/controllers/src/generated plugin` prints nothing, unless the task
  says so. Never update a snapshot. An existing test changes only where it imports what moved.
- **Tests** of the code a task owns belong to its Owns. A new table's test comes first.
- **Size:** S up to 200 changed lines, M up to 500, L up to 1,000, tests included.
- **Verify** is the command to run before the commit; the full check runs once per pull request.

Two agents, each in this order: **A** T11901, T11903, T11904, T11905, T11907, T11906; **B** T11902, T11910,
T11908, T11909, T11911. T11906 needs T11910, and T11908 needs T11901; nothing else crosses over.

## Wave 1: what no open branch touches (one pull request)

- [x] T11901 (A, starts today) The guard and the ground: names, server predicates, `CICD_HOSTS`
  - **Owns:** `packages/core/src/testing/{id-lists,comparisons,index}.ts`, `packages/core/src/plugins/index.ts`,
    `packages/core/src/index.ts`, `packages/plan-schema/src/{cloud-host,cicd-hosts,apps,runner-labels,data-encryption,index}.ts`,
    `packages/cli/src/named-hosts.test.ts`
  - **Reads:** plan decisions 1, 2 and 4; `packages/plan-schema/src/plan.ts:4000-4330`; `packages/cli/src/shared-prose.test.ts`
  - **Depends:** nothing
  - **Accept:** `comparisonsUnder` has cases for each form decision 4 names, a comment and a skipped file.
    The guard passes with `PENDING` and the four exceptions, and fails for a comparison added to a clean file.
    `MANAGED_CLOUD_NAMES`, `isCloudHostTarget`, `hasCloudFront`, `onGitHub`, `DEFAULT_CICD_PROVIDER` and `CICD_HOSTS`
    are exported and tested for every id. The 4 cloud and 7 Git lines in these files are gone. `workflowPathFor` gives the
    same path for every host, app and environment. `plan.ts` isn't touched (T11912).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/core --filter=@opscrew/plan-schema && pnpm --filter @opscrew/cli exec vitest run src/named-hosts.test.ts`
  - **Effort:** high. **Size:** M.
- [x] T11902 (B, starts today; shared: contracts) What a Git platform does, in its definition
  - **Owns:** `packages/contracts/src/git-platform.ts`, `packages/contracts/src/index.ts`, `packages/git-platforms/**`
  - **Reads:** plan decision 2; ADR 0039 (Git platforms); `agents/src/shared/host-deploy.ts`, `agents/src/runners/words.ts`
  - **Depends:** nothing
  - **Accept:** `runs`, `machines`, `wording` and `planning` are optional fields that `validateGitPlatform`
    checks. The registry has no table by id left; its `gitPlatformWording` and `gitPlatformPlanning` answer as before for all six.
    Each package tests its own run id, with another repository's pipeline and a missing variable.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/contracts --filter="@opscrew/git-*"`
  - **Effort:** medium. **Size:** M.
- [x] T11903 (A) The names and the server predicates where they are asked
  - **Owns:** `packages/agents/src/shared/{managed-cloud,server-address,vps-target}.ts`,
    `packages/agents/src/benchmark/look.ts`, `packages/agents/src/rotate/edge-origin-token.ts`,
    `packages/agents/src/design/{data-encryption,managed-php}.ts`, `packages/iac-templates/src/edge/index.ts`,
    `packages/iac-templates/src/predicates.ts`, `packages/iac-templates/src/runtime/index.ts`,
    `packages/iac-templates/src/workflow/managed-release.ts`, `packages/cli/src/commands/interview.ts`
  - **Reads:** plan decision 1's tables
  - **Depends:** T11901
  - **Accept:** 22 of the 24 cloud lines and the 2 Git lines in these files are gone (the 2 left, `managed-php.ts:565, 566`,
    are T11906's).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates && pnpm --filter @opscrew/agents typecheck && pnpm --filter @opscrew/agents exec vitest run src/shared src/benchmark src/rotate/edge-origin-token.test.ts src/design/managed-php.test.ts src/design/data-encryption.test.ts && pnpm --filter @opscrew/cli typecheck`
  - **Effort:** medium. **Size:** S.
- [x] T11904 (A) The table of clouds and the commands that read an app
  - **Owns:** `packages/agents/src/clouds/**`, `packages/agents/src/{aws,azure,gcp}/cloud.ts`,
    `packages/agents/src/{advise,app-control,drift,logs,status,rotate}/cloud.ts`,
    `packages/agents/src/rotate/cloud-database.ts`, `packages/agents/src/verify/run.ts`,
    `packages/agents/src/shared/managed-cloud.ts`
  - **Reads:** plan decision 1; `packages/agents/src/retarget/managed-side.ts:300-420` (the pattern; don't edit it)
  - **Depends:** T11903
  - **Accept:** `Cloud` has every phase of decision 1 and the words, each member required. An unknown member or a
    missing one doesn't compile (`@ts-expect-error` cases). The cycle test of decision 1 passes. The 26 lines are gone, and each
    command has a test per cloud that it ran that cloud's code and no other's. `{aws,azure,gcp}/operations.ts` and
    `provision.ts` aren't touched.
  - **Verify:** `pnpm --filter @opscrew/agents typecheck && pnpm --filter @opscrew/agents exec vitest run src/clouds src/advise src/app-control src/drift src/logs src/status src/verify src/rotate/cloud`
  - **Effort:** high. **Size:** L.
- [x] T11905 (A) Snapshots, restores and drills on a cloud
  - **Owns:** `packages/agents/src/snapshot/{cloud,cloud-restore,cloud-restore-plan,cloud-restore-record,cloud-drill}.ts`,
    `packages/agents/src/clouds/**`, `packages/agents/src/{aws,azure,gcp}/cloud.ts`
  - **Reads:** plan decision 1's rows for `snapshot/`
  - **Depends:** T11904
  - **Accept:** the 24 lines are gone. For each cloud, a test compares every sentence that moved with the text on
    `main`, letter by letter. `cloud-files.ts` isn't touched (T11913).
  - **Verify:** `pnpm --filter @opscrew/agents typecheck && pnpm --filter @opscrew/agents exec vitest run src/clouds src/snapshot/cloud`
  - **Effort:** high. **Size:** M.
- [x] T11906 (A) Design, interview and shared rules by cloud
  - **Owns:** `packages/agents/src/design/{cloud-choices,cloud-processes,cloud-storage,managed-php,strategy}.ts`,
    `packages/agents/src/interview/components.ts`, `packages/agents/src/declared/apply.ts`,
    `packages/agents/src/shared/{cloud-parts,managed-place}.ts`, `packages/agents/src/clouds/**`,
    `packages/agents/src/{aws,azure,gcp}/cloud.ts`
  - **Reads:** plan decision 1's rows for these files; decision 3 for `offeredWhere`
  - **Depends:** T11905, T11910
  - **Accept:** the 18 lines are gone, and `OFFERED_WHERE` in the interview (its order of choices stays). `PLACES` in `managed-place.ts`
    stays where it is; only its question about Google goes. The interview offers a new bucket at AWS and Google Cloud and not at Azure, as today.
  - **Verify:** `pnpm --filter @opscrew/agents typecheck && pnpm --filter @opscrew/agents exec vitest run src/clouds src/design/cloud src/design/managed-php.test.ts src/design/strategy.test.ts src/interview src/declared src/shared`
  - **Effort:** high. **Size:** M.
- [x] T11907 (A) Schedules and policies by cloud
  - **Owns:** `packages/plan-schema/src/schedule.ts`, `packages/secops/src/policies/plan.ts`
  - **Reads:** plan decision 1, "Below agents"
  - **Depends:** T11901 (any time after it, before or after the other tasks of A)
  - **Accept:** the 7 lines are gone. The table of schedules gives the same text for all three clouds. `evaluatePlanPolicies`
    doesn't compile without a cloud's policies, and a cloud's plan never reaches the server policies.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema --filter=@opscrew/secops`
  - **Effort:** medium. **Size:** S.
- [x] T11908 (B; shared: lockfile) The pipelines' table in iac-templates
  - **Owns:** `packages/iac-templates/src/workflow/{git-hosts,forgejo-gitea,game-agent}.ts`,
    `packages/iac-templates/src/drill/index.ts`, `packages/iac-templates/src/runbook/{own,observability}.ts`,
    `packages/iac-templates/src/index.ts`, `packages/iac-templates/package.json`, `pnpm-lock.yaml`
  - **Reads:** plan decision 2; `packages/agents/src/status/resources.ts:590-650`; `packages/iac-templates/src/workflow/index.ts:2640-2770`
  - **Depends:** T11901, T11902
  - **Accept:** `PIPELINES` has a row for each provider with every member of decision 2. 12 lines are gone. `image` gives what
    `status/resources.ts` gives today, also with placeholders for an unknown owner, for each host with and without a registry of the user's.
    The lockfile changes by the workspace link alone. `workflow/index.ts` isn't touched (T11915).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`
  - **Effort:** medium. **Size:** M.
- [x] T11909 (B) Git hosts in the agents
  - **Owns:** in `packages/agents/src`: `advise/readings.ts`, `advise/rules/reliability.ts`, `design/git-host.ts`, `destroy/common.ts`,
    `drift/workflow.ts`, `home/{outside-check,texts}.ts`, `init/checks.ts`, `promote/platforms.ts`,
    `provision/{git-platform,platform-environment,postgres-rebuild-retire,postgres-rebuild-stage,promotion,shared-secrets}.ts`,
    `replica/rebuild.ts`, `runners/{repository,status,words}.ts`, `shared/{files,git-platform,host-deploy,phase-status,workflow-digest}.ts`,
    `snapshot/{deploy-at-work,run}.ts`, `status/resources.ts`
  - **Reads:** plan decision 2
  - **Depends:** T11908
  - **Accept:** the 57 Git lines and the cloud line `shared-secrets.ts:69` are gone. The lines about a runner
    (`runner: "github"`) stay. For each host, tests cover the registry login a deploy needs, the run a command is part of, and the words
    for whose machines run it.
  - **Verify:** `pnpm --filter @opscrew/agents typecheck && pnpm --filter @opscrew/agents exec vitest run src/advise src/design/git-host.test.ts src/drift src/home src/init src/promote src/provision/git-platform.test.ts src/replica src/runners src/shared src/status`
  - **Effort:** high. **Size:** L.
- [x] T11910 (B; shared: contracts, plan-schema, generator) Object storage in the provider's package
  - **Owns:** `packages/contracts/src/provider.ts`, `packages/contracts/src/index.ts`, `packages/contracts/src/generated/**`,
    `scripts/gen-providers.ts` and its fixture and tests, `packages/plan-schema/src/components.ts`,
    `packages/plan-schema/schemas/**`, `packages/providers/{hetzner,digitalocean,contabo}/{declaration.json,src/definition.ts}`,
    `packages/providers/registry/src/**`, `packages/controllers/src/generated/pool-bundle.ts`
  - **Reads:** plan decisions 3 and 6; `packages/iac-templates/src/{prices,infra/storage}.ts`; `packages/agents/src/design/storage.ts:125-260`
  - **Depends:** T11902 (both export from contracts)
  - **Accept:** a definition without `objectStorage` whose declaration has the block is refused, and the other way
    round. Each provider's price for a small, an included and a large use equals today's formula to the cent. `controllers/src/generated/bundle.ts`
    differs by the list of bucket providers and the enum that reads it, with its behaviour tests unchanged, and `pool-bundle.ts` by these
    fields alone (decision 6). The one schema change is the order of the bucket providers.
  - **Verify:** `pnpm gen:providers && pnpm turbo run typecheck test --filter=@opscrew/contracts --filter=@opscrew/plan-schema --filter=@opscrew/providers --filter=@opscrew/provider-hetzner --filter=@opscrew/provider-digitalocean --filter=@opscrew/provider-contabo --filter=@opscrew/controllers && node scripts/provider-fixture-smoke.mjs`
  - **Effort:** high. **Size:** M.
- [x] T11911 (B) Object storage read from there
  - **Owns:** `packages/iac-templates/src/{prices,offsite}.ts`, `packages/iac-templates/src/infra/storage.ts`,
    `packages/iac-templates/src/runbook/components.ts`, `packages/iac-templates/src/index.ts`, `packages/agents/src/design/{storage,storage-server}.ts`,
    `packages/agents/src/provision/storage.ts`, `packages/agents/src/destroy/storage.ts`,
    `packages/agents/src/shared/{app-env,rclone}.ts`, `packages/agents/src/snapshot/{offsite,restore-offsite}.ts`,
    `packages/agents/src/advise/rules/components.ts`, `packages/cli/src/commands/snapshot.ts`,
    `packages/mcp-server/src/tools/interview.ts`
  - **Reads:** plan decision 3
  - **Depends:** T11909, T11910
  - **Accept:** the 36 lines and the maps named in decision 3 are gone, except `OFFERED_WHERE` (T11906). The `storage` and `backups` roots,
    the move's root and the runbook keep their bytes for every provider. A test adds a provider with a console key to the registry's fakes and gets
    an offer, a root, an endpoint and an rclone section without another change. An ordered storage without an API on its connector is refused
    by name.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates && pnpm --filter @opscrew/agents typecheck && pnpm --filter @opscrew/agents exec vitest run src/design/storage src/provision/storage src/destroy/storage src/shared src/snapshot/offsite && pnpm turbo run typecheck --filter=@opscrew/cli --filter=@opscrew/mcp-server`
  - **Effort:** high. **Size:** L.

## Wave 2: after the open branches (one pull request)

T11912 to T11915 have no file in common, so two agents can share them: T11912 and T11914 one after the other,
T11913 and T11915 beside them.

- [x] T11912 (after 541; shared: plan-schema) `plan.ts` and the edges
  - **Owns:** `packages/plan-schema/src/{plan,edges,public-ports,cicd-hosts,index}.ts`, `packages/plan-schema/schemas/**`,
    `packages/agents/src/advise/rules/benchmark.ts`
  - **Reads:** plan decisions 2, 5 and 6
  - **Depends:** wave 1 merged; `claude/541-cloud-back` merged
  - **Accept:** `checkCicd` reads `CICD_HOSTS`; each refusal keeps its path and text for every host. `DEFAULT_CICD_REGISTRY`,
    `isAwsTarget`, `isAzureTarget` and `isGcpTarget` (used by tests only) are deleted. The bucket enum for copies and the five edge lists come from
    their records, and a new edge id doesn't compile without its row. Which engines count as databases is written once.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema && pnpm --filter @opscrew/agents typecheck && pnpm --filter @opscrew/agents exec vitest run src/advise`
  - **Effort:** high. **Size:** M.
- [x] T11913 (after 541 and 664) Moves, buckets and file versions
  - **Owns:** `packages/agents/src/retarget/**`, `packages/agents/src/shared/{cloud-bucket-life,cloud-bucket,s3,release-task}.ts`,
    `packages/agents/src/snapshot/cloud-files.ts`, `packages/agents/src/clouds/**`, `packages/agents/src/{aws,azure,gcp}/cloud.ts`
  - **Reads:** plan decisions 1 and 3; the merged code of #541 and #664
  - **Depends:** wave 1 merged; `claude/541-cloud-back` and `claude/664-look-back` merged
  - **Accept:** the 25 cloud lines and 3 storage lines are gone, and those #541 added. `managed-side.ts` has no table of its own. A move to and
    from each cloud keeps its sentences. #664's facts are read from where it put them, never copied.
  - **Verify:** `pnpm --filter @opscrew/agents typecheck && pnpm --filter @opscrew/agents exec vitest run src/retarget src/clouds src/shared src/snapshot/cloud`
  - **Effort:** xhigh. **Size:** L.
- [x] T11914 (after 541, 619, 632, 634, 657 and 663) Design, provision, destroy and the commands
  - **Owns:** in `packages/agents/src`: `design/{run,components,plan}.ts`, `provision/{run,publish,render,workflows-update,mail-server}.ts`,
    `destroy/run.ts`, `check/{settings,uptime}.ts`, `environments/list.ts`, `rotate/{app-site,server}.ts`,
    `snapshot/{drill,server}.ts`; `packages/cli/src/commands/{provision,rotate}.ts`
  - **Reads:** plan decisions 1 to 3; `clouds/types.ts`, `cicd-hosts.ts`, `git-hosts.ts`
  - **Depends:** T11912 and the branches named above, merged
  - **Accept:** the 19 cloud, 29 Git and 5 storage lines are gone, and those the branches added. What `Cloud` lacks for these files is reported to T11913's builder, who
    owns it.
  - **Verify:** `pnpm --filter @opscrew/agents typecheck && pnpm --filter @opscrew/agents exec vitest run src/design src/destroy src/check src/environments src/rotate && pnpm turbo run typecheck --filter=@opscrew/cli`, then the full check on the branch for `src/provision` and `src/snapshot`
  - **Effort:** high. **Size:** L.
- [x] T11915 (after 619, 634 and 664) The pipelines' renderer
  - **Owns:** `packages/iac-templates/src/workflow/{index,jobs,shared,build,git-hosts}.ts`, `packages/iac-templates/src/runtime/game-agent.ts`
  - **Reads:** plan decision 2
  - **Depends:** wave 1 merged; `claude/619-swarm-release`, `antigravity/634-rcon-dialects` and `claude/664-look-back` merged
  - **Accept:** the 18 Git lines and `workflow/index.ts:688` are gone; the renderer is chosen by the table, with no fallback to
    GitHub. Every workflow snapshot is unchanged.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`
  - **Effort:** medium. **Size:** S.
- [x] T11916 The guard closes
  - **Owns:** `packages/cli/src/named-hosts.test.ts`, `packages/agents/src/providers/provider-ids.test.ts`,
    `packages/iac-templates/src/provider-ids.test.ts`
  - **Reads:** plan decision 4
  - **Depends:** T11912 to T11915
  - **Accept:** `PENDING` and both `OBJECT_STORAGE` exemptions are gone. The exceptions are exactly plan decision 4's, or
    the pull request says why one more is needed. SC-11902 was tried in a scratch copy, and its list of places is in the pull request.
  - **Verify:** `pnpm --filter @opscrew/cli exec vitest run src/named-hosts.test.ts && pnpm --filter @opscrew/agents exec vitest run src/providers/provider-ids.test.ts && pnpm --filter @opscrew/iac-templates exec vitest run src/provider-ids.test.ts`
  - **Effort:** medium. **Size:** S.
- [x] T11917 (lead) The ADRs and the guide
  - **Owns:** `docs/adr/{0029-cloud-provider-contract,0039-git-platform-contract,0040-managed-cloud-plugins-and-aws,0041-provider-packages-as-source}.md`,
    `docs/guide/provider-packages.md`, `AGENTS.md`
  - **Reads:** plan, "What each takes afterwards"; SC-11902's list
  - **Depends:** T11916
  - **Accept:** each ADR says in an amendment what moved and why. The guide has a section each for object storage, a managed cloud and a Git host,
    file by file, and matches SC-11902's list (FR-11908). `AGENTS.md` names `packages/agents/src/clouds` and the two tables of Git hosts.
  - **Verify:** `pnpm lint && pnpm --filter @opscrew/cli exec vitest run src/shared-prose.test.ts`
  - **Effort:** low. **Size:** S.
