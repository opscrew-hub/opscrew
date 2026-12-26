# Plan: 119

Counted at `6f9bd9c4f` in `packages/**/src`, without tests, fakes, fixtures and generated files. Line
numbers are from that commit.

## Constitution check

- **I (safety gate):** no approval, hash or policy changes. One gap closes: `evaluatePlanPolicies`
  (secops) would check a fourth cloud's plan with the server policies; decision 1 makes that a compile
  error.
- **III (both engines), VII (tests first):** the rendered HCL and pipelines keep their snapshots
  untouched; that is the proof. Each task writes the test of its new table first.
- **VI (contracts first):** two contracts grow, `GitPlatformDefinition` and `CloudProviderDefinition`
  with its declaration, each in a task of its own (T11902, T11910).
- **X (simplicity):** typed records and fields of existing definitions. No plugin framework, no new
  package, no new outside dependency.

## Decisions

### 1. Clouds: one table in agents

`packages/agents/src/clouds/index.ts`:

```ts
const CLOUDS: Readonly<Record<ManagedCloudProviderId, () => Cloud>> = {
  aws: () => AWS_CLOUD, azure: () => AZURE_CLOUD, gcp: () => GCP_CLOUD,
};
export const cloudOf = (id: ManagedCloudProviderId): Cloud => CLOUDS[id]();
```

- **Each entry** is `packages/agents/src/<cloud>/cloud.ts`; `Cloud` is in `clouds/types.ts`. Every member
  is required, also where two clouds answer "nothing": a new cloud has to answer each question.
- **Import cycles:** `agents` is cyclic already (the cloud folders reach 674 modules and most callers of
  the table), so nothing may be read while modules load. The table holds functions, and an entry's
  members are arrow functions that call the cloud's code, never a captured function or constant.
  A test imports `clouds/index.ts`, each `cloud.ts` and each caller first, each in a fresh process.
- **Why not the package's definition** (`ManagedCloudProviderDefinition`): it is loaded asynchronously,
  perhaps installed later, and half of what is asked is OpsCrew's own code in `agents`. Facts that come
  with the package stay there, and #664 adds three.
- **Rejected:** a `cloud.json` with a generator (ADR 0041 D2 keeps the managed clouds out of it), and a
  registry package (a third place for the same list).
- `retarget/managed-side.ts` has such a table of six members (`CLOUDS`, line 359). It moves in.

**Below agents,** three small records and one predicate, for packages that can't import `agents`:

| Home | What |
|---|---|
| `core/src/plugins/index.ts` | `MANAGED_CLOUD_NAMES: Record<ManagedCloudProviderId, { name, withArticle }>` beside `OFFICIAL_PROVIDER_PLUGINS`; replaces the copies in `shared/managed-cloud.ts`, `design/{run,managed-php,data-encryption}.ts`, `interview/components.ts` and `plan-schema/src/{schedule,data-encryption}.ts` |
| `plan-schema/src/schedule.ts` | the cron rules by `ScheduleTarget`, which becomes `ManagedCloudProviderId` |
| `secops/src/policies/plan.ts` | the policy function by cloud |
| `plan-schema/src/cloud-host.ts` (new) | `isCloudHostTarget(target)`: a cloud's server that a deploy reaches over SSH (`aws` with `ec2-compose`), and `hasCloudFront(target)` for the same behind CloudFront; replaces 9 and 6 copies |

**The 181 comparisons.** 29 are in the clouds' own files (`agents/src/{aws,azure,gcp}`,
`secops/src/policies/{aws,azure,gcp}.ts`) and stay. One is Portainer's name for an environment
(`connectors/portainer/src/inspect.ts:296`). The other 151 are in 53 shared files:

| Kind | Lines | Goes to |
|---|---|---|
| Runs a cloud's code | 38 | a member of `Cloud` |
| Chooses the policies | 3 | the record in secops |
| "Is it a managed cloud?" | 17 | `isManagedCloudTarget`, `isManagedCloudProvider` (exist); core uses `Object.hasOwn` |
| "Is it a server over SSH?" | 15 | `isCloudHostTarget` (9), `hasCloudFront` (6) |
| A name or a phrase | 9 | `MANAGED_CLOUD_NAMES` |
| A cloud's rule or sentence in agents | 61 | a member of `Cloud` |
| plan-schema | 8 | the record in `schedule.ts` (4); three unused helpers deleted; one exception |

**Members of `Cloud`** (the names are the builder's to improve, one per question asked today):

- **Phases:** `design`, `provision`, `destroy`, `drift`, `status`, `verify`, `logs`, `advise`,
  `rotateSecrets`, `rotateDatabase`, `snapshotList`, `snapshotTake`, `connector`, `plugin`, `running`
  (start and stop). Most of these places end in Google Cloud by default, `rotate/cloud.ts` in Azure. What a
  cloud needs first (Google's own project and its known repository, Azure's Key Vault address) moves
  inside its entry.
- **Words:** `account`, `console`, `databaseConsole` (records in `shared/managed-cloud.ts` today),
  `store` ("bucket" or "storage account"), `storeConsole`, `ownMarks(app)`.
- **Rules**, by the file that asks today:

| File | Lines | Members |
|---|---|---|
| `advise/cloud.ts` | 116 | `stopsSpareCopies(config)` |
| `app-control/cloud.ts` | 65, 69 | `webCopies(target)` |
| `logs/cloud.ts` | 24, 90 | `serverLogs(target)`: how a server's lines are read, and its note |
| `declared/apply.ts` | 417, 418, 429 | `probeRule(plan)`: whether it can have one, and has it now |
| `design/cloud-choices.ts` | 97 | `keepsUnusedCache` |
| `design/cloud-processes.ts` | 320 | `keepsOwnSizes` |
| `design/cloud-storage.ts` | 191, 241, 256 | `bucketClient(facts, keyed)` |
| `design/components.ts` | 1001 | `runsProcesses(target)` |
| `design/managed-php.ts` | 565, 566 | `singleStopGrace(target)` |
| `design/strategy.ts` | 33 | `recreateNote` |
| `interview/components.ts` | 380, 413 | `bucketClient`, `bucketSignIn` |
| `provision/run.ts` | 4845 | inside `provision` |
| `retarget/managed-rest.ts`, `managed.ts` | 130, 396 | `deploysLeaveStopped`; the dump limit is #664's field |
| `retarget/managed-switch.ts` | 150, 165, 171, 245, 280, 549, 935 | `httpsGap`, `withHttps`, `proofRecord`, `httpsMinutes`, `rootRecord`, `bindsDomain` |
| `shared/cloud-bucket-life.ts` | 110, 179, 276, 367, 404, 406, 500, 764, 769, 880 | `store`, `ownMarks`, `storeConsole`, `readsFilesFromOutside`, `filesGoWithStore`, `completesNames`, `renamesStore` |
| `shared/cloud-bucket.ts` | 60 | `bucketAccess(config)` |
| `shared/cloud-parts.ts`, `managed-place.ts`, `release-task.ts` | 159, 105, 87 | `applyStartsStopped`, `plannedAccount(target)`, `releaseTaskCharge` |
| `snapshot/cloud.ts` | 354, 431 | `dailyBackups(target)`, `keepNote(now, keep)` |
| `snapshot/cloud-drill.ts` | 145, 147, 149, 197, 421 | `signInEnds(endsAt)`, `dataTaskHint(compute)`, `drillReach` |
| `snapshot/cloud-files.ts` | 190, 205 | `deletedFilesNote`, `undoNote` |
| `snapshot/cloud-restore*.ts` | 318, 435, 1008; 49, 102, 104, 106, 258; 173 | `namesSnapshots`, `restoresToATime`, `wayBackCosts`, `takesNone(size)`, `wayBackText`, `olderText`, `recordHint` |

A question that several files ask becomes one member. A cloud that needs neither text nor rule says
`undefined`, `false` or `""` in its own entry.

### 2. Git hosts: three homes, by what the fact is about

| Home | Holds |
|---|---|
| `plan-schema/src/cicd-hosts.ts` (new): `CICD_HOSTS: Record<CicdProvider, …>` | what a plan may say: pipeline name, workflow file, default registry, the field for an own machine, which registry login the pipeline needs, whether it deploys over SSH only, whether it filters paths, what is refused with the platform's name |
| `iac-templates/src/workflow/git-hosts.ts` (new): `PIPELINES: Record<CicdProvider, …>` | what the rendered pipeline is like: `render`, `image(plan, repo)`, `environmentName`, `pinsServerAddress`, `singleFile`, where its values are kept in words, the command that stores one |
| `GitPlatformDefinition` (`contracts`), set in `packages/git-platforms/*` | what the platform does: `runs.ownId(env, remote)`, `runs.wholeRepository`, `machines` ("Microsoft's machines"), `wording`, `planning` |

- `plan-schema` can't import the platforms (they import it), hence the first record. A test in
  `git-platforms/registry` compares ids, registries and names of the two.
- `iac-templates` gets `@opscrew/git-platforms` as a dependency, for `defaultHost` (today `codeberg.org`
  and `gitea.com` are written in two more files). `secops`, which it imports, has it already, and no Git
  package imports `iac-templates`, so there is no cycle. The lockfile changes by that link only. **The
  lead approved this.**
- The registry's own tables by id (`WORDING`, `PLANNING`, `bitbucketWording`) move into the packages.
  `gitPlatformWording()` and `gitPlatformPlanning()` stay as they are called.
- **GitHub** is a registered platform like the others (`git-platforms/github`). What it has more of
  runs on `@opscrew/connector-github` directly: sealed secrets, environments, promotion, rollback,
  previews, signing, deploy tags, retention. That stays (ADR 0039 D5). 68 lines in 45 files ask
  "is it on GitHub?", with twelve local copies of the question; all call `onGitHub(cicd)` from
  `cicd-hosts.ts`. The default (`?? "github-actions"`) becomes `DEFAULT_CICD_PROVIDER` there. `else` may say
  "not on GitHub"; it may never mean one certain host. Turning each GitHub feature into a capability
  now would add fields that nobody else fills.

**The 213 comparisons.** 12 are inside `packages/git-platforms`. Of the 201 others:

| Kind | Lines | What happens |
|---|---|---|
| "On GitHub?" | 68 | `onGitHub` |
| One host by its name | 70 | the three homes; 4 stay as rules of Bitbucket's own (`bitbucket-pipelines.ts:78, 89, 130`; `plan.ts:4218`) |
| Another meaning of the word | 63 | nothing: the Gitea add-on (19), whose machine runs a job, `runner: "github"` (33), names of tokens in `rotate/tokens.ts` (7), an image registry in the clouds' folders (2), comments (2) |

### 3. Object storage: in the provider's definition, with its ids in the declaration

- **`declaration.json`** gets `"objectStorage": { "backups": true | false }`: the provider sells buckets
  OpsCrew uses, and whether they may hold the encrypted copies (Hetzner and DigitalOcean `true`,
  Contabo `false`). `pnpm gen:providers` writes `OBJECT_STORAGE_PROVIDERS` and
  `BACKUP_STORAGE_PROVIDERS` as constants of their own in `contracts/src/generated/cloud-providers.ts`,
  left out of `CLOUD_PROVIDER_DECLARATIONS` as `outgoingMail` is, so that no other reader of that list changes. plan-schema's enums come from them.
- **`CloudProviderDefinition.objectStorage`** holds the rest, required exactly when the declaration has the
  block (`registry/src/validate.ts`): `name`, `regionAt(location)`, `regions?` (a closed list, Hetzner's),
  `regionHelp`, `endpoint?(region)`, `signingRegion?` (absent: the bucket's own), `signingNote`,
  `rcloneProvider`, `key: "console" | "ordered"`, `maxGb?`, `monthlyPrice(use)`, `offeredWhere`,
  `expiresCopies`, `egressText(sent, gib)`.
- **Departure from the issue's wording,** which puts the regions, endpoint and prices in `declaration.json`:
  that file is for what packages below the registry must know, and only the ids are. Server prices
  and locations are in the definition too. In the declaration, a price would need a formula language in the
  generator; in the definition today's function moves as it is.
- **What stays in code:** Cloudflare R2 (another Terraform resource and a token instead of a key) and
  Garage (OpsCrew's own service on the server) are no provider's, and keep their own rows beside the
  providers' in `prices.ts`. The order flow for `key: "ordered"` stays in `provision/storage.ts`, with the
  provider's name from the plan and its API from `vpsConnector(id).objectStorage`; today's only one is
  Contabo. `movable` is `key === "console"`.
- A bucket named only by an old values file is recognised by its region (`snapshot/offsite.ts:692`): one
  provider whose closed list has it, else the only one without such a list, else plain `s3`.
- `detect/src/connections.ts` and `examples.ts` recognise storages an app already uses, also ones OpsCrew
  doesn't create. They stay.

**The 47 lines** are in 15 files: `provision/storage.ts` 12, `design/storage.ts` 6, `snapshot/offsite.ts` 6,
`iac-templates/src/infra/storage.ts` 6, `design/components.ts` 3, `provision/run.ts`, `retarget/bucket.ts`,
`shared/rclone.ts` and `plan-schema/src/plan.ts` 2 each, and one each in `shared/app-env.ts`, `shared/s3.ts`,
`runbook/components.ts`, `plan-schema/src/components.ts`, `cli/src/commands/snapshot.ts` and
`mcp-server/src/tools/interview.ts`. With them go the maps `STORAGE_NAMES`, `STORAGE_PRICES`,
`STORAGE_ENDPOINTS`, `S3_SERVICES`, `OFFERED_WHERE`, `CONSOLES` (offsite) and the three region tables.

### 4. The guard

`comparisonsUnder` in `core/src/testing`, beside `idListsUnder`, and one test over all of
`packages/*/src`: `cli/src/named-hosts.test.ts`, next to `shared-prose.test.ts`, which reads the whole repository the same
way.

- **Finds** `===`, `!==`, `case` and `??` with a quoted id on either side, `["id", …].includes(`, and
  `.id ===` with a Git platform's id. Comments are skipped.
- **Ids:** the clouds' (`aws`, `azure`, `gcp`), the pipelines' (`github-actions` and the five others) and their
  registries' without `ghcr`. Not the bare words `github` and `gitea`: they are also a runner and an
  add-on, and would make the test noisy. For object storage the existing two `provider-ids.test.ts` do it, without
  their `OBJECT_STORAGE` exemptions and for every provider's id instead of two.
- **Skips the owners' files:** `agents/src/<cloud>/`, `providers/<cloud>/`, `plan-schema/src/<cloud>.ts`,
  `secops/src/policies/<cloud>.ts`, `git-platforms/*`, `cicd-hosts.ts`, `workflow/git-hosts.ts` and the
  pipelines' renderers; tests, fakes, fixtures, generated files.
- **Exceptions**, each a file, the text of the line and the reason:

| Exception | Reason |
|---|---|
| `connectors/portainer/src/inspect.ts` `"azure"` | Portainer's name for a kind of environment |
| `plan-schema/src/plan.ts`, `targetArch` | mirrors AWS's rule below the package that owns it; a test there compares the two |
| `plan-schema/src/plan.ts`, `checkBitbucketPipelines` | Bitbucket's own rules, reached only through its row |
| `plan-schema/src/cloud-host.ts` | the one place that says which cloud has such a server |

- **While the feature is built** the test also has `PENDING`, the files that still have hits. It fails on a
  hit in any other file, and not when a pending file is clean, so two agents never edit it at once.
  T11916 deletes the list.

### 5. Edge providers and databases

- **Edges, taken along:** the five lists in plan-schema (`plan.ts:3331, 3578, 4149, 5026`,
  `public-ports.ts:215`) come from one `EDGES: Record<EdgeProviderId, { sharedHeader: boolean }>` in
  `plan-schema/src/edges.ts`. The order of the ids stays, so the schemas do too. The edges already have packages and a registry.
- **Edges, left out:** comparisons with `"cloudflare"`. Cloudflare is also a DNS host, a tunnel, a
  hosting target and a registrar, and most of them mean one of those.
- **Databases, left out:** 234 hits, not sorted line by line. Those read are real differences between the
  engines (dump commands, users, replication), which a table wouldn't fix cheaply. One duplicate, which engines count as databases
  (`advise/rules/benchmark.ts:15`, `plan.ts:2709`), goes into T11912.

### 6. Three differences, accepted by the lead (2026-12-26)

1. **One enum in `plan.schema.json`:** the bucket providers' order becomes `r2, hetzner,
   digitalocean, contabo, garage` (today `digitalocean` comes before `hetzner` there, and after it in the list for copies, so
   one order can't match both). The values stay the same; no plan or hash changes. An invalid value's
   message lists them in the new order.
2. **One word in two messages:** `opscrew snapshot offsite` says "the Hetzner Console (Object Storage)", every other command "the
   Hetzner Cloud Console (Object Storage)". The definition's text wins.
3. **`controllers/src/generated/pool-bundle.ts`** and its hash: it contains the whole definition and
   `declaration.json` of the providers with servers on demand, Hetzner and DigitalOcean among them. v0.2.17 doesn't have
   this file, so no installed plan has its hash. **T11910 therefore has to be in 0.2.18:** after that release, the same change
   would show in the host plan of every app with such a pool. `bundle.ts`, the decision program, contains the
   plan's schema, so it changes by the list of bucket providers and the enum that reads it; its decisions stay the
   same. Its hash differs from v0.2.17's on `main` already, so 0.2.18 brings a new one either way. After a merge with
   #657, generate both files again; never merge them by hand.

All three are accepted, and so are the departure in decision 3 and the workspace link in decision 2.

## What each takes afterwards

- **A cloud:** its package; `ManagedCloudProviderId` and its schema enum; `plan-schema/src/<id>.ts` and its line in
  the target union; the rows in core (plugin with pinned version, names), `schedule.ts`, secops and `clouds/index.ts`; `agents/src/<id>/`;
  the CLI's line that bundles it; the interview's question; a guide page.
- **A Git host:** its package and its line in the registry; the provider and registry in the plan's enums; the row in
  `cicd-hosts.ts`; a renderer and its row in `git-hosts.ts`; `BY_HAND` in `promote/platforms.ts`; a guide page.
- **Object storage with a key from the console:** the block in `declaration.json`, `objectStorage` in the
  definition, `pnpm gen:providers`. **With an ordered key:** also `objectStorage` on its connector.

## Order and pull requests

Two pull requests: wave 1 is large, changes contracts and touches only files that no open branch changes,
with two exceptions that merge easily: export lines in `iac-templates/src/index.ts` (619) and the generated
`plan-schema/schemas/plan.schema.json` (541, 632, 634), which `pnpm gen:providers` writes again, as it does the pool's bundle (657).
Wave 2 needs the open ones merged. In wave 1 two agents work side by side: **A** takes T11901, then T11903 to
T11907; **B** takes T11902, T11910, T11908, T11909
and T11911, in that order. Their files don't overlap.

| Waits in wave 2 | For |
|---|---|
| `plan-schema/src/plan.ts`; `retarget/*`; `shared/{cloud-bucket-life,cloud-bucket,s3}.ts` | 541 |
| `shared/release-task.ts`, `snapshot/cloud-files.ts`, `retarget/managed.ts` | 664 (its issue names them; not all pushed) |
| `provision/{run,publish,render}.ts`, `design/run.ts` | 541, 619, 632, 657, 663 |
| `design/{components,plan}.ts`, `destroy/run.ts`, `check/*`, `environments/list.ts`, `rotate/{server,app-site}.ts`, `snapshot/{drill,server}.ts`, `provision/{mail-server,workflows-update}.ts`, `cli/src/commands/{provision,rotate}.ts` | 541, 619, 632, 634, 657, 663 |
| `iac-templates/src/workflow/{index,jobs,shared,build}.ts`, `runtime/game-agent.ts` | 619, 634, 664 |

Every task compares before it starts: `git diff --name-only origin/main...origin/<branch>`. New
comparisons that these branches bring are counted again in T11913 to T11915.
