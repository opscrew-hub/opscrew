# ADR 0041: A cloud server provider's package is the source of its facts

**Status**: Accepted (proposed 2026-12-02, accepted by the lead 2026-12-03; issue #118, feature
037). It amends [ADR 0029](0029-cloud-provider-contract.md) D4 and keeps the rest of ADR 0029. The
lead's answers to the open questions are at the end of the tasks file
(`specs/037-more-server-providers/provider-packages-tasks.md`).

## Context

ADR 0029 put each cloud server provider in its own package behind `CloudProviderDefinition`, with
one registry (`@opscrew/providers`) that the phases, iac-templates, secops, detect, the MCP server
and the CLI read from. Most of the code does read it. But adding a provider still means editing
shared files: Scaleway's pull request (#104) adds one package and then edits about forty shared
files.

There are 37 places where a cloud server provider's id or facts are written out by hand (about 80
lines in all). They fall into five groups:

- **Below the registry, so they can't import it (the cycle).**
  - `packages/contracts/src/connector.ts`: the `ProviderId` union (lines 3–24) and
    `VpsProviderId` (lines 123–126).
  - `packages/plan-schema/src/enums.ts:142–151`: `VpsProviderSchema`, which builds
    `CloudProviderSchema`, `DeployProviderSchema` and every plan, requirements and design enum,
    and the messages that list the ids.
  - `packages/plan-schema/src/plan.ts:3176–3190`: `DEFAULT_IMAGES`, a copy of each definition's
    `offering.defaultImage`.
  - The published `plan.schema.json` (five enums) and `requirements.schema.json`, generated from
    the enums.
  - `packages/core/src/env.ts:57–64`: the provider prefixes that `sanitizeAgentEnv` strips.
  - `packages/core/src/redact.ts:58, 82, 98`: DigitalOcean's token pattern, and `hcloud_token` in
    the labelled-secret rule. DigitalOcean's definition reads its pattern back from core.
  - `packages/core/src/policy.ts:67, 788–789`: the denied provider CLIs and their config folders.
    Only `hcloud` and `doctl` are listed there. The deploy skill also forbids `cntb`, `ovhcloud`,
    `openstack`, `cloudcli`, `linode-cli` and `vultr-cli`, but the policy hook doesn't block them.
  - `packages/core/src/testing/fake-secrets.ts:28–30`: one fake-secret kind per token format.
    The registry's conformance test (`index.test.ts:129–131`) requires every token rule's id to be
    one of these kinds.
- **The registry and the packages that bundle it.**
  - `packages/providers/registry/src/index.ts:7–25`: its imports and its ordered list.
  - `packages/providers/registry/package.json:19–25`: its dependencies.
  - `packages/cli/package.json:98–105`: the CLI's dev dependencies. The bundle doesn't need them,
    because tsup resolves the providers through the registry. Its tests import only Hetzner,
    Contabo and OVHcloud directly.
- **Static files that tools read.** These are plain files, so only a generator can keep them in
  line.
  - `plugin/.claude-plugin/plugin.json:15–23` (keywords).
  - `plugin/.codex-plugin/plugin.json:13–28` (`env_vars`, which a test compares with
    `codexEntry`).
  - `plugin/skills/opscrew-deploy/SKILL.md:14–15, 33–41, 737` and
    `plugin/skills/opscrew-rotate/SKILL.md:55–59`.
  - `plugin/README.md:100–108`.
  - `README.md:58`.
  - `docs/guide/index.md:8–14`, `mcp-clients.md:141–155`, `credential-rotation.md:218–224` and
    `retarget.md:4, 20, 36–42`.
  - The prose lists in `own-server.md:4, 9`, `shared-server.md:4` and `snapshots.md:306`.
- **Shared test fakes keyed by provider id.** They could read the registry, but the facts they
  need aren't in the definition.
  - `packages/agents/src/testing/deploy.ts:86–94`.
  - `packages/agents/src/testing/destroy.ts:315–353`.
  - `packages/agents/src/testing/move.ts:93–117, 166–234, 1683–1690`.
  - `packages/agents/src/verify/__fixtures__/plan.ts:20–35`.
  - `packages/iac-templates/src/__fixtures__/plans.ts:56–115`.
- **Test expectations that spell out the list instead of deriving it.**
  - iac-templates: `layouts.test.ts:17–38`, `infra.test.ts:293–301`, `cloud-init.test.ts:439–444`
    and `server-rebuild.test.ts:31–35`.
  - plan-schema: 18 places across `schemas`, `serverless`, `previews`, `placement`, `hosting` and
    `shares` tests.
  - agents: 10 places across `interview`, `serverless`, `previews`, `catalogue`, the two
    `term-provider` tests and `runners/cloud`.
  - `mcp-server/src/server.test.ts:151`.
  - `providers/registry/src/index.test.ts:3–58`.
  - `core/src/env.test.ts:60–82`.

**The cycle.** Provider packages depend on `@opscrew/contracts` and `@opscrew/core`. The registry
depends on the providers and on `@opscrew/plan-schema`, which depends on contracts and core.

- If contracts or core imported a provider, the dependency would point both ways.
- If plan-schema imported the registry, the registry would depend on plan-schema and plan-schema
  on the registry.

So ADR 0029 D4 kept literal enums in plan-schema, with a registry test to keep them equal. The
same constraint forced the copies in core. Importing provider packages into plan-schema or core
directly would avoid the cycle in some places. But it would still need a hand-kept list of
imports, and validation and redaction would then load connector code, which the issue rules out.

## Decision

- **D1: each cloud server provider package has a declaration.** It is
  `packages/providers/<id>/src/declaration.ts`, which exports
  `declaration: CloudProviderDeclaration` (a new type in `@opscrew/contracts`'s `provider.ts`).
  - **It holds plain data only:** `contractVersion`, `id`, `order`, `defaultImage`,
    `credentials.envPrefixes`, `credentials.redaction` (`{ id, pattern, group?, sample }[]`) and
    `agentPolicy` (`{ commands, configDirs }`). These are the only facts that the layers below the
    registry need.
  - **No runtime imports:** the file may use `import type` only. The generator (D3) refuses any
    other import.
  - **The definition is built from it.** `definition.ts` takes `id`, `offering.defaultImage` and
    `credentials.envPrefixes` from the declaration, and builds a token rule's `pattern` from the
    matching `redaction` entry where the two are the same format (DigitalOcean's).
  - **The package stays the single source** of the provider's id, display name, credential
    variables and their handling, default image, capabilities (`offering`, `terraform`) and texts.
    Its guide page, `docs/guide/<id>.md`, is the one file a provider adds outside its package. It
    is a new file, never an edit to a shared one.
- **D2: what gets bundled, and why it's trusted.** A provider is built in when all of these hold:
  - its folder is `packages/providers/<dir>/` (not `registry`), inside the pnpm workspace;
  - it has `src/declaration.ts`;
  - its `package.json` is `"private": true` and named `@opscrew/provider-<id>`, with `<id>` equal
    to the declaration's id.

  Nothing is discovered at run time, nothing under `node_modules` is read, and no installed
  package can join the list. The lead reviews every such folder in the pull request that adds it.
  The managed-cloud packages that are installed separately (`aws`, `azure`, `gcp`, ADR 0040) have
  no declaration, so they stay out of these lists. They keep their own ids
  (`ManagedCloudProviderSchema`), their own loader and its provenance check.
- **D3: one deterministic, offline generator, `pnpm gen:providers`** (`scripts/gen-providers.ts`).
  It loads each declaration with tsx and checks it:
  - the id matches `^[a-z][a-z0-9]{1,30}$`;
  - the id is unique and not one of the other deploy or provider ids (`own`, `portainer`,
    `localhost`, `hosting`, `cloudflare-workers`, `github-pages`, `aws`, `azure`, `gcp`,
    `cloudflare`, `github`);
  - `order` is a positive integer used by no other provider;
  - the prefixes are upper case;
  - each redaction pattern is a `RegExp` with the `g` flag.

  It sorts the providers by `order` and writes:
  - `packages/contracts/src/generated/cloud-providers.ts`: a plain-data copy of the declarations,
    `CLOUD_PROVIDER_IDS` as a literal tuple, and the `CloudProviderId` type;
  - `packages/providers/registry/src/generated/definitions.ts`: static imports of every
    definition, in order, and the `@opscrew/provider-*` entries of the registry's `dependencies`;
  - each provider's `src/generated/module.ts` (`gen-provider-modules`, as before), then
    plan-schema's JSON schemas (`gen:schemas`, as before);
  - `pnpm --filter opscrew run --if-present gen:manifests`, the CLI's step. Running from the
    registry, it writes the Codex manifest's `mcpServers`, the Claude manifest's `keywords` and the
    marked blocks of the shared Markdown (D9).

  The output depends only on the files in the workspace. It reads no network, clock or
  environment, and uses LF line endings. Every output file is under a `generated/` folder (which
  Biome ignores), or is a named field of a manifest, or a marked Markdown block. Each output has a
  staleness test in the package that owns it, which fails with "run `pnpm gen:providers`". When
  the registry's dependencies change, the generator says to run `pnpm install`. The lockfile
  changes then, and nothing else does.
- **D4 (amends ADR 0029 D4): dependencies still point one way.**
  - **The arrows:** provider packages → contracts and core; the registry → the providers and
    plan-schema; agents, iac-templates, secops, detect, the MCP server and the CLI → the registry.
  - **What changes:** contracts now carries a generated copy of the declarations. Core and
    plan-schema read provider ids and facts from that copy, not from a provider or the registry.
  - **plan-schema's enums** are no longer hand-kept literals: they are built from
    `CLOUD_PROVIDER_IDS`. The registry test that keeps `CLOUD_PROVIDERS` equal to
    `CloudProviderSchema.options` stays, now as a guard against a stale generation.
  - **No connector code below the registry:** no validation or redaction code imports a connector.
- **D5: what derives from the declarations.**
  - **contracts:** `ProviderId = CloudProviderId | "cloudflare" | "github" | "own" | "portainer"`;
    `VpsProviderId = CloudProviderId | "own"`.
  - **plan-schema:** `VpsProviderSchema = z.enum([...CLOUD_PROVIDER_IDS, "own"])`, and
    `DEFAULT_IMAGES` from each declaration's `defaultImage`.
  - **core, agent environment:** `sanitizeAgentEnv` strips every `<prefix>_` from the
    declarations, after its fixed list (`TF_VAR_`, `ARM_`, the model runtimes' prefixes).
  - **core, redaction:** `DEFAULT_REDACTION_RULES` takes each declaration's `redaction` entries in
    order, just before the generic `url-password` and `labelled-secret` rules. DigitalOcean's
    pattern moves out of `TOKEN_PATTERNS` into its declaration. `hcloud_token` leaves the
    labelled-secret keywords, since `token` already matches it.
  - **core, agent policy:** the policy denies every declaration's `agentPolicy.commands` and
    `configDirs`.
  - **The registry:** `CLOUD_PROVIDERS` comes from the generated list. Every consumer that reads
    the registry today keeps doing so.
- **D6: behaviour changes, all on the safe side.**
  - **Env stripping:** the agent environment also loses `HCLOUD_*`, `HETZNER_*` and
    `DIGITALOCEAN_*`. Their secret values were already stripped by name, and the agent never
    needs the others.
  - **Denied CLIs:** the policy also denies the CLIs that the skill already forbids:
    - Contabo's `cntb`;
    - OVHcloud's `ovhcloud` and `openstack`;
    - Kamatera's `cloudcli`;
    - Linode's `linode-cli`;
    - Vultr's `vultr-cli`.

    Only the two config folders known today (`hcloud`, `doctl`) are listed. A provider adds its
    own when it is checked.
  - **Unchanged:** redaction output is byte for byte the same. No rule id changes, so every
    `[REDACTED:<id>]` stays as it is.
- **D7: saved plans and unknown ids.**
  - **Still strict:** the enums reject unknown ids, and the published JSON schemas keep their
    enums.
  - **Saved plans keep working:** the refactor leaves `plan.schema.json` and
    `requirements.schema.json` byte for byte the same, so every plan and requirements file that was
    valid stays valid.
  - **Removing a provider's package** removes its id. A plan that names that id is then refused,
    with the message that already lists the ids OpsCrew knows.
- **D8: conformance covers everything a provider brings.** The registry validates each
  definition at load, and runs its conformance test over every entry of `CLOUD_PROVIDERS`, as
  before. The test also checks:
  - **declaration and definition agree:** the fields the definition shares with its declaration
    (D1) are equal, and so are the generated copy and the declaration;
  - **token samples:** every token rule and redaction entry has a `sample` template (`{{hex:64}}`,
    `{{alnum:N}}`, `{{upper:N}}`, `{{digits:N}}` and `{{base64url:N}}` around literal text). Core's
    test helpers fill it (`fakeToken(template)`), and the pattern must match the filled text. The
    templates are not shaped like secrets, so no new fake-secret kind is needed in core;
  - **samples:** the new `samples` part of the definition (D10) agrees with the provider's own
    dated price list and locations;
  - **a guide page:** `docs/guide/<id>.md` exists.

  Both IaC engines' module checks still run over `CLOUD_PROVIDERS` (constitution III).
  `contractVersion` stays 1: every implementation is in this workspace, and nothing outside it
  implements this contract.
- **D9: shared prose describes what a provider can do, and full lists are generated.**
  - **Rewritten without lists:** skills, the plugin README and the guide's shared pages describe
    capabilities ("a cloud provider OpsCrew creates servers on", "the provider's own CLI, such as
    `hcloud`"), and point to `opscrew providers` and the guide's list. The plugin README names
    each provider's API hosts on that provider's guide page instead.
  - **Generated where the list is the point:** the guide index's links, the `env_vars` snippet in
    `mcp-clients.md`, the rotation table, the retarget table, and the README's "built-in" line.
    Each is a block between `<!-- opscrew:generated <name> -->` and `<!-- /opscrew:generated -->`,
    written from the registry.
  - **Capability lists (2026-12-07):** where shared prose must name the providers that have one
    capability (live prices, no price API, in-place resize, provider backups, per-GB, included or
    server-bound snapshots), a generated block lists them from that capability flag in the
    registry, so the list follows each new provider.
  - **A guard test** fails when a line of shared prose outside a generated block names three or
    more built-in providers.
- **D10: shared test fakes read provider facts from the definition.**
  - **The `samples` part:** `CloudProviderDefinition` gains `samples`, plain data the provider
    knows best:
    - a `location` and a `serverType` from its static price list, with their `monthly` price and
      `pricesIncludeVat`;
    - the app's server as its API reports it (`id`, `status`, `nameOnly?`);
    - a `newServer` (`id` and documentation-range `ipv4` and `ipv6`);
    - a `snapshotId`.
  - **The rest from existing fields:** the fakes take module names, server resource types,
    Terraform registry addresses and credential comments from fields the definition already has.
    They take a new server's resources from the module's `resource` blocks.
  - **No hand-kept maps:** no shared fixture or test keeps a `Record<CloudProvider, …>` or a
    literal list of ids. Snapshot tests per provider iterate `CLOUD_PROVIDERS`, and their snapshot
    entries are generated output.
- **D11: the catalogue is the outward contract.** `opscrew providers --json`
  (`ProviderCatalogueSchema`, published as `provider-catalogue.schema.json`) is what tools consume.
  - **Capabilities:** each `cloud-server` entry gains `capabilities`, read from the definition:
    - `resize`, `deleteProtection` and `providerBackups`;
    - `snapshots` (`per-gb` or `included`) and `serverSnapshotsOutliveServer`;
    - `removal` (`delete` or `cancel-at-term-end`);
    - `firewall` (`cloud` or `server`);
    - `livePrices`.

    `catalogueVersion` becomes 2.
  - **A parity test in the CLI** checks that every registry id appears at every entry point:
    - the catalogue, with its credential variables;
    - the choices of `interview --provider`, `retarget --to` and `env --target`;
    - the MCP server's tools and instructions;
    - the published plan and requirements schemas;
    - the Codex manifest's `env_vars`;
    - the credential checks in `opscrew init`.
  - **The hosted control plane** consumes the catalogue and schemas of the core version its
    workflow pins:
    - `npx opscrew@<version> providers --json`;
    - `plan.schema.json`, `requirements.schema.json` and `provider-catalogue.schema.json` from the
      same version.

    Its release parity check asserts four things for every `cloud-server` entry:
    - provider selection offers the entry;
    - plan ingestion accepts a plan built from the entry's first location and size;
    - credential setup asks for exactly `credentials.variables`;
    - capability-gated actions follow `capabilities`.

    A new provider in the core's catalogue, with no change in the control plane, fails that check.
    So the dashboard change ships paired with the core release.
- **D12: proving it with a fixture provider.** A complete provider package lives outside the
  workspace in `scripts/__fixtures__/provider-fixture/` (`@opscrew/provider-fixturecloud`, id
  `fixturecloud`). It has a declaration, a definition, an offline static price list, a small
  module and its guide page.
  - **In `pnpm check`:** the generator's unit tests render every output with the fixture added
    and show that it appears in each one. With only the real providers, they show that the output
    equals the committed files byte for byte.
  - **The offline smoke test, `scripts/provider-fixture-smoke.mjs`:**
    - It sets up a temporary Git worktree of `HEAD` under `OPSCREW_TEST_TMP`, copies the fixture
      in, and runs `pnpm install --offline` and `pnpm gen:providers`.
    - Every changed path must be on the allowlist: the fixture package, its guide page, the
      generated files and fields of D3, and `pnpm-lock.yaml`.
    - It runs `typecheck`, the registry's conformance test, the plan-schema tests and the CLI
      parity test (D11), then builds the CLI.
    - With the bundled `dist/opscrew.js`, it checks that `fixturecloud` appears in
      `providers --json`, in the choices of `interview` and `retarget`, in a plan the CLI writes
      and reads back, in the MCP server's tool list and in the JSON schemas. An unknown id must
      still be refused.
    - It then removes the fixture and runs the generator and `pnpm install --offline` again. The
      worktree must equal `HEAD`, and the catalogue must no longer list `fixturecloud`.
    - The fixture's module is never initialised, because that would download a Terraform provider.
- **D13 (the lead, 2026-12-03, from the T3714 review): the declaration is JSON, never run.** It
  replaces the TypeScript declaration of D1 and the import check of D3.
  - **The file:** `packages/providers/<id>/declaration.json` (package root), with the same fields
    as D1. A redaction `pattern` is `{ "source": "…", "flags": "g…" }`.
  - **Why:** the review got four kinds of runtime import past a source scanner, and a `RegExp`
    subclass put code into the generated contracts file. Any top-level expression in a `.ts`
    declaration runs too. Data that is never executed has none of these holes.
  - **The generator** reads the file as JSON, validates it with zod (unknown keys refused), and
    builds each pattern with `new RegExp(source, flags)`, so the literal it writes is the built-in
    one. It never loads provider code. D2's rules and D3's other checks stay.
  - **The definition** imports the JSON (`with { type: "json" }` or `resolveJsonModule`) and builds
    its `RegExp`s the same way.

## Consequences

- **Adding a cloud server provider** is its package, its guide page, `pnpm gen:providers` and
  `pnpm install`. The diff outside the package is generated output and the lockfile.
- **Removing one** is deleting the folder and running the same two commands.
- **Open provider pull requests** (Scaleway #104 and those after it) can be finished against the
  current contract. After this lands, each one drops its edits to shared files and adds
  `declaration.ts`, `samples` and `sample` templates.
- **Hetzner, DigitalOcean, Contabo, OVHcloud, Kamatera, Linode and Vultr** keep their plans,
  rendered files, prices, messages, redaction output and JSON schemas. The refactor's waves change
  no snapshot and no JSON schema except the catalogue's.
- **The catalogue's version changes** (`catalogueVersion: 2`), so the hosted control plane's
  catalogue reader changes in the same release.
- **Contracts changes when the generator runs.** A provider's pull request may change its
  generated file without an issue (AGENTS.md is to say so). Hand edits to contracts still need
  one.
- **Still hand-listed and out of scope:** the managed clouds (ADR 0040), the edge providers
  (ADR 0038, `dns.provider` and `dns.edge`), the git platforms (ADR 0039) and the object-storage
  bucket providers. The same mechanism (a declaration plus a generated copy) can serve each later.

## Alternatives rejected

- **Pass the provider list in at run time** (`createPlanSchema(ids)`, `registerProviders()` in
  core). The plan schemas are module-level constants that every package and the JSON-schema
  export use. Registering them at run time would bring in global mutable state, mean validation
  runs before registration in the MCP server and in tests, and lose the literal types.
- **Accept any id shaped like one in plan-schema, and check it later in the registry.** Unknown
  ids would get past the schemas, and the published JSON schemas would lose their enums, which the
  control plane relies on to ingest plans.
- **One hand-kept list in a shared file** (`providers.json` at the root). That is still an edit
  to a shared file for every provider, which is exactly what the issue removes.
- **Discover providers at run time** (scanning `node_modules` or package markers, then
  `import()`). tsup needs static imports to bundle the CLI. The results would depend on what is
  installed, and the trust boundary would grow to anything installed.
- **Two packages per provider** (`provider-x-declaration` and `provider-x`). That doubles the
  packages, and core would still need a hand-kept dependency on each declaration package.
- **Move env stripping and redaction from core up to the registry.** `runtime-claude` and core's
  redactor are built without the registry. Moving them would change who builds redactors
  everywhere, for no gain over a generated copy.
- **Move guide pages into the provider packages and copy them to `docs/guide/`.** This would make
  "the package alone" literal, but it moves seven pages and adds a copy step for one new file
  that edits nothing shared. The lead may still choose it (open question 1 in the tasks file).

## Amendment: object storage is served too (2026-12-27, feature 119)

- **What moved:** the bucket providers, which this decision left for later, now come from the packages
  by the same mechanism: `objectStorage` in `declaration.json`, and generated copies in the
  contracts (`OBJECT_STORAGE_PROVIDERS`, `BACKUP_STORAGE_PROVIDERS`) that the plan's enums read.
- **Why these two lists alone:** they are all that packages below the registry need. The rest is in the
  definition ([ADR 0029](0029-cloud-provider-contract.md), its amendment).
- **Not generated:** the managed clouds and the Git hosts. Each has a row of code or of texts in a
  few tables, which the type check asks for ([ADR 0040](0040-managed-cloud-plugins-and-aws.md) and
  [ADR 0039](0039-git-platform-contract.md), their amendments).
