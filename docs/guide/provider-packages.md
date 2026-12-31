# Adding a cloud server provider

A cloud server provider OpsCrew creates servers on is one package, `packages/providers/<id>/`, and
one guide page, `docs/guide/<id>.md`. You edit nothing else by hand: every list that names all the
providers (the contracts' ids, the registry, the plan schemas, the plugin manifests, the README and
the guide's lists) is generated from the packages. The contract is in
[ADR 0029](../adr/0029-cloud-provider-contract.md) and [ADR 0041](../adr/0041-provider-packages-as-source.md);
a complete example that never leaves the test suite is the fixture provider in
[`scripts/__fixtures__/provider-fixture/`](../../scripts/__fixtures__/provider-fixture/).

## The package

- **`package.json`:** named `@opscrew/provider-<id>`, with `"private": true`. Only a folder under
  `packages/providers/` in the workspace can be a built-in provider; nothing is found at run time.
- **`declaration.json`,** at the package's root: the plain facts the layers below the registry need.
  OpsCrew reads it as data, never runs it, and refuses unknown keys.
  - `contractVersion`: `1`.
  - `id`: lower-case letters and digits, 2 to 31 of them, starting with a letter. It can't be one
    of the other targets' or providers' ids (`own`, `portainer`, `localhost`, `hosting`,
    `cloudflare-workers`, `github-pages`, `aws`, `azure`, `gcp`, `cloudflare`, `github`).
  - `order`: a whole number above 0 that no other provider uses. Every generated list follows it.
  - `defaultImage`: the server image the provider's module starts from.
  - `serverSetup` (optional): `first-boot`, the default, when OpsCrew's shared first boot sets up
    the provider's servers as a cloud target's. `host-plan` when the provider can't hand a server
    user data: OpsCrew creates the server, then sets it up as a server you own over SSH, and a plan
    names the provider only in an own target's `created` (ADR 0029, D15).
  - `credentials.envPrefixes`: the upper-case prefixes of the provider's variables. OpsCrew's agent
    never sees a variable that starts with one.
  - `credentials.redaction`: the provider's token formats, each
    `{ "id", "pattern": { "source", "flags" }, "group"?, "sample" }`, with `g` in its flags. The
    redactor hides every match in logs, reports and audit entries. Start each source with a
    lookbehind such as `(?<![A-Za-z0-9_])`, never with `\b`: only then is a token also hidden right
    after a line end written as `\n`.
  - `agentPolicy`: the provider's own CLIs (`commands`) and config folders (`configDirs`), which
    the agent may never run or read.
  - `controllerToken` (optional): only when the provider can hold a credential to one app's pool of
    servers, bills by the hour without a setup fee, and deletes a server at once. `envVars` lists
    every variable the pool's credential needs, such as `OPSCREW_CONTROLLER_HCLOUD_TOKEN`. The name
    of a secret one ends in `_TOKEN`, `_SECRET`, `_PASSWORD` or `_SECRET_KEY`: that is how OpsCrew knows
    to mask it and to keep it from its agent.
    Two more fields, both optional, say it in the provider's words:
    - `place`: what holds the pool alone, as the provider's console names it, for example `account`,
      `data centre` or `sub-account`. One short lower-case noun phrase: OpsCrew's texts put "a" or
      "an", "the" or "its" before it and an "s" after it. Without it they say `project`.
    - `setup`: how to make that place and its credential, in one or two plain sentences without a
      link. OpsCrew prints them after the console's address when the credential is missing. Without
      it OpsCrew says to make a new one of the place, with a token in it that can create and delete
      servers.
- **`src/definition.ts`:** the provider's definition: its display name, credential variables and
  how they are checked, what it offers (sizes, locations, snapshots, resize, removal, firewall),
  its module, and the texts users see. It imports `declaration.json` and takes the shared fields
  from it.
- **`serverPool`,** in the definition, exactly when `declaration.json` has `controllerToken`: the
  calls OpsCrew makes with a pool's own credential, to list, create and delete the pool's servers,
  to read what an hour of one costs, and to check that the credential reaches nothing else. Everything
  it makes must carry the pool's own id (`poolId`) from its first call on, in a label, a tag or, where
  the provider has neither, a part of the name. It lists and deletes only what carries that id, and its
  check names what doesn't. The contract, with what each provider needs from it, is
  [`packages/contracts/src/server-pool.ts`](../../packages/contracts/src/server-pool.ts); Hetzner's
  `src/pool.ts` is the example.
- **`objectStorage`,** in `declaration.json` and in the definition, when the provider sells buckets
  that OpsCrew should offer: see [Object storage](#object-storage).
- **`samples`,** in the definition: plain data the shared test fakes read, so no shared test keeps
  a list of providers:
  - a `location` and a `serverType` from the provider's static price list, with their `monthly`
    price and `pricesIncludeVat`;
  - `server`: the app's server as the provider's API reports it (`id`, `status`, and `nameOnly`
    when the API knows a server only by its name);
  - `newServer`: an `id`, and an `ipv4` and an `ipv6` from the documentation ranges
    (`198.51.100.0/24`, `2001:db8::/32`);
  - `snapshotId`.
- **`sample` templates:** every token rule and every redaction entry has a `sample`, a template
  such as `dop_v1_{{hex:64}}`. The parts are `{{hex:N}}`, `{{alnum:N}}`, `{{upper:N}}`,
  `{{digits:N}}` and `{{base64url:N}}` around literal text. Tests fill it with
  `fakeToken(template)` from `@opscrew/core/testing`, so no secret-shaped literal is ever
  committed, and the token's pattern must match the filled text.
- **`module/`:** the provider's OpenTofu and Terraform module for the server, which both engines'
  checks run over.

## Object storage

A provider whose S3-compatible buckets OpsCrew may use needs two blocks, both called `objectStorage`.
Neither works without the other.

- **In `declaration.json`:** `{ "backups": true }` or `{ "backups": false }`, for whether a bucket there may
  hold the encrypted copies of an app's snapshots. `pnpm gen:providers` then adds the provider to the
  plan's lists.
- **In the definition:** its name, its region for a server's location, its endpoint, its price by use, and
  the texts users see. The contract is `ProviderObjectStorageSpec` in
  [`packages/contracts/src/provider.ts`](../../packages/contracts/src/provider.ts), with a comment for
  each field. `backups` is there exactly when the declaration says `true`.
- **The bucket's key,** `key.made`:
  - `console`: the user makes it, by the steps you write. Such a bucket can move to another provider,
    so `egressText` says what sending its files out costs.
  - `ordered`: OpsCrew orders the storage through the provider's API, after a plan of its own, and the
    provider makes the key. Its connector then needs `objectStorage` too (`ObjectStorageApi`).

Hetzner's package is the example with the user's key, and Contabo's the one with an ordered storage.

## The guide page

`docs/guide/<id>.md` is a new file, never an edit to a shared one. Follow the shape of an existing
provider's page: the credentials and where to create them, the locations, sizes and billing, the
firewall, snapshots, resizing, removing the app, and a **What OpsCrew reaches** line with the
provider's API hosts.

Shared pages describe what a provider can do and link to the guide's list instead of naming
providers. A test (`packages/cli/src/shared-prose.test.ts`) fails when a line of shared prose
outside a generated block names three or more built-in providers. A provider's own page may name
itself freely, but not three or more of the others on a line: link to
[the guide's list](index.md#where-your-app-runs) instead.

## Generating the lists

```bash
pnpm install           # links the new package into the workspace
pnpm gen:providers     # writes every generated list from the packages
pnpm install           # links the registry's new dependency; the generator asks for it
pnpm gen:providers     # again, now that the CLI can load the new provider
pnpm check
```

`pnpm gen:providers` reads no network, clock or environment, so the same packages always give the
same files. Each generated file has a test that fails with "run `pnpm gen:providers`" when it is
out of date. `node scripts/provider-fixture-smoke.mjs` shows the whole path offline: it adds a
fixture provider to a temporary copy of the repository, checks that only the files below change
and that the CLI and the MCP server offer it, then removes it again.

## What the pull request may change

Besides the package and its guide page, only generated output:

- `packages/contracts/src/generated/**` and `packages/providers/registry/src/generated/**`;
- `packages/providers/registry/package.json` (its provider dependencies);
- `packages/plan-schema/schemas/*.schema.json`;
- `plugin/.claude-plugin/plugin.json` and `plugin/.codex-plugin/plugin.json`;
- `README.md` and `docs/guide/{index,mcp-clients,credential-rotation,retarget}.md`, inside their
  generated blocks only;
- `pnpm-lock.yaml`;
- with a token format in `credentials.redaction`, Alloy's masking snapshots in
  `packages/iac-templates/src/addons/__snapshots__/` (`alloy` and `addons`), which
  `pnpm --filter @opscrew/iac-templates exec vitest run src/addons/alloy.test.ts src/addons/addons.test.ts -u`
  writes again.

If the provider needs a change anywhere else, open an issue for the core's lead first: a shared
file that still needs a provider's edit is a gap in the contract.

## A managed cloud

A managed cloud (AWS, Azure and Google Cloud today) runs the app on its own services, so it takes more
than a package. The contract is in [ADR 0040](../adr/0040-managed-cloud-plugins-and-aws.md). Each step
below is one file or folder, and `gcp` is the example to copy.

| Where | What to add |
|---|---|
| `packages/providers/<id>/` | The package: its definition, its API calls and its infrastructure |
| `packages/contracts/src/managed-provider.ts` | The id, in `ManagedCloudProviderId` |
| `packages/plan-schema/src/enums.ts` | The id, in `ManagedCloudProviderSchema` |
| `packages/plan-schema/src/<id>.ts` | What a plan may say about the cloud, and its line in the plan's target |
| `packages/plan-schema/src/schedule.ts` | How its scheduler writes a schedule |
| `packages/core/src/plugins/index.ts` | The package's name and pinned version, and the cloud's name in a sentence |
| `packages/secops/src/policies/plan.ts` | The checks its infrastructure plan must pass |
| `packages/agents/src/<id>/` | Its code for the commands: `facts.ts`, `cloud.ts` and what they use |
| `packages/agents/src/clouds/{facts,index}.ts` | One line each, which adds that code to the table |
| `packages/agents/src/design/idle-processes.ts` | What each of its services runs: the web part, workers and scheduled tasks |
| `packages/agents/src/apps/secret-names.ts` | The variables its deploy workflow signs in with |
| `packages/agents/src/advise/cloud.ts` | Which of its services scale by themselves, and their settings for the fewest and most copies |
| `packages/agents/src/retarget/managed-check.ts` | The services an existing app can move to |
| `packages/agents/src/shared/managed-place.ts` | How to read an app's account and region from its infrastructure state |
| `packages/agents/src/snapshot/cloud-drill.ts` | How it counts the time of a database server, for the price of a restore drill |
| `packages/agents/src/interview/questions.ts` | Its answer to the question where the app should run |
| `packages/cli/src/bundled-providers.ts` | The line that ships the package with the CLI, and the dependency in `package.json` |
| `docs/guide/<id>.md` | Its guide page |

Add the id first, then run `pnpm turbo run typecheck --continue`: it names every table that still needs a row,
and the plan's target. It doesn't notice a missing package, interview answer, line in the CLI or guide page.

## A Git host

A Git host holds the repository and runs the app's pipeline. The contract is in
[ADR 0039](../adr/0039-git-platform-contract.md), and GitLab's package is the example to copy.

| Where | What to add |
|---|---|
| `packages/git-platforms/<id>/` | The package: its definition and its API calls |
| `packages/git-platforms/registry/src/index.ts` | One line that adds the package |
| `packages/plan-schema/src/cicd-hosts.ts` | Its pipelines in `CICD_PROVIDERS`, its registry in `CICD_REGISTRIES` and its row in `CICD_HOSTS` |
| `packages/iac-templates/src/workflow/` | A new file: the code that writes its pipeline |
| `packages/iac-templates/src/workflow/git-host-facts.ts` | Its row in `PIPELINE_FACTS` |
| `packages/iac-templates/src/workflow/git-hosts.ts` | Its row in `PIPELINES` |
| `packages/agents/src/promote/platforms.ts` | Its row in `BY_HAND`: how a user rolls back or promotes a release there by hand, or `undefined` when OpsCrew's commands do it |
| `docs/guide/<id>.md` | Its guide page |

The type check names a missing row in `CICD_HOSTS`, `PIPELINE_FACTS`, `PIPELINES` and `BY_HAND`.

Shared code never compares a cloud's or Git host's name. `packages/cli/src/named-hosts.test.ts` fails when
it does, and lists the few places that may.
