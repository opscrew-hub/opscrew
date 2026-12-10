# Tasks: 074 Proxmox VE as a server provider

**Input**: [spec.md](spec.md), [plan.md](plan.md) ("design N." is the plan's Key Design Decision
N), [research.md](research.md) (its Decisions are binding).

**Numbering**: T7401–T7499.

**Rules for every task:**
- **Test first.** Write the failing tests named in Accept, then the code. Token-shaped values come
  from `fakeToken(<the declaration's sample>)` or `fakeSecret`; never a literal.
- **Offline:** every test fakes the Proxmox API (the injected `ProxmoxTransport`), the engine and
  the SSH host adapter. No task reaches a real host; T7418 is the only live step.
- **Unchanged elsewhere:** every existing plan fixture and snapshot stays byte for byte (SC-7403).
  A task that changes one reports it.
- **Scope:** build only what Accept asks; report anything else as a finding.
- **Shared files:** only T7401 edits `packages/contracts`, `scripts/gen-providers.ts` and
  `packages/providers/registry`; only T7402 edits `packages/plan-schema` (AGENTS.md). Tasks after
  them use the seam and never branch on the id `proxmox` outside `packages/providers/proxmox`.
- **Never edit:** `tasks.md`, `specs/**`, root configuration, a `package.json`'s dependencies or the
  lockfile. No new dependency is needed.
- **No provider names** in shared code comments, messages or docs: the registry is the one list.
- **Temp files:** `OPSCREW_TEST_TMP=D:/opscrew-test-tmp`. At most two suites run at once.
- **Worktrees:** each task in its own worktree from its dependency's branch; commit with the
  Co-Authored-By trailer.

**Parallel lanes:** wave 1 (T7401 → T7402) runs beside wave 2 (T7403 → T7404 | T7405 | T7406 →
T7407; T7408 any time). In wave 4, T7411 | T7412, then T7413, then T7414 | T7415; T7416 beside
any of them.

## Wave 1: the seam, ADR 0029 D15 (shared, one PR, the lead reviews it alone)

- [x] T7401 (shared: contracts, generator, registry) A provider whose servers are set up by host plans
  - **Owns:** `docs/adr/0029-cloud-provider-contract.md` (a new D15 section only),
    `packages/contracts/src/provider.ts`, `packages/contracts/src/generated/cloud-providers.ts`
    (generated), `scripts/gen-providers.ts`, `packages/providers/registry/src/{validate,index}.ts`
    and `{validate,generate,index}.test.ts`.
  - **Reads:** plan "What it can't express"; ADR 0029 D14 as the shape of an amendment; ADR 0041
    D1–D3; `packages/agents/src/design/delay.ts` (`estimateHop`).
  - **Depends:** none.
  - **Accept:**
    - `CloudProviderDeclaration.serverSetup?: "first-boot" | "host-plan"` (TSDoc: what each means),
      validated and copied by the generator; absent stays absent in the generated file;
    - the registry refuses a `host-plan` definition with `connectorRemoval: true`, `firstBoot` or
      `builtinOnly`, and accepts its locations without coordinates (tests for each, with a
      definition built in the test, never a package);
    - the registry exports `CLOUD_TARGET_PROVIDERS` (definitions without `host-plan`) and
      `setsUpByHostPlan(id)`;
    - D15 in the ADR: why (research Decisions 2 and 5), the declaration field, the plan's
      `own.created`, the registry rules, the consumers gating on `target.created`;
    - every existing provider's generated declaration and every registry test unchanged.
  - **Verify:** `pnpm gen:providers && git diff --exit-code -- packages/contracts/src/generated && pnpm turbo run typecheck test --filter=@opscrew/contracts --filter=@opscrew/providers && node scripts/provider-fixture-smoke.mjs`.
  - **Effort:** high.

- [x] T7402 (shared: plan-schema) The own target's `created`
  - **Owns:** `packages/plan-schema/src/{plan,requirements}.ts`, a new
    `packages/plan-schema/src/created.test.ts`, `packages/plan-schema/src/index.ts`,
    `packages/plan-schema/schemas/{plan,requirements}.schema.json` (generated), and the
    `OwnDeployTarget` type pin in `schemas.test.ts`.
  - **Reads:** plan "What it can't express"; `OwnTargetSchema`, `CloudTargetSchema`, the `servers`
    and move schemas, `DEFAULT_IMAGES` in `plan.ts`; T7401's declaration field.
  - **Depends:** T7401 (stacked on its branch, same pull request).
  - **Accept:**
    - `OwnTargetSchema.created?: { provider, serverType, image? }` (strict); `provider` only a
      declaration with `serverSetup: "host-plan"`; with `shares` refused; `arch` other than
      `amd64` refused; each refusal's message says what to change;
    - a `host-plan` provider refused as a cloud target, as an extra server's target and as a
      move's old or new side, with a message pointing to `target.created`;
    - `CLOUD_TARGET_PROVIDER_IDS` exported (from the generated declarations), and
      `hostPlanProviderIds(declarations)`, the one predicate (the registry reads it too);
    - (review) no `created` on either side of a move; `shares.provider` never a `host-plan`
      provider; requirements naming a `host-plan` provider need no `region`
      (`checkRequirements`, option (a) in the plan);
    - with no `host-plan` declaration yet, the tests use a declaration list injected through the
      refinement's helper, not a package; every existing fixture parses as before.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/plan-schema`.
  - **Effort:** high.

## Wave 2: `@opscrew/provider-proxmox`, unregistered (parallel with wave 1)

Before T7403 starts, the lead commits the package skeleton (`package.json`, `tsconfig.json`,
`vitest.config.ts`, an empty `src/index.ts`, copied from netcup's) with the refreshed lockfile.

- [x] T7403 The pinned transport and the API client
  - **Owns:** `packages/providers/proxmox/src/{tls,client}.ts` and their tests,
    `packages/providers/proxmox/src/index.ts`.
  - **Reads:** design 1–2; research R2, R7, Decision 7; `packages/providers/netcup/src/client.ts`
    (redaction, errors, task polling); `@opscrew/contracts` `ProviderConnectorDeps`.
  - **Depends:** the skeleton.
  - **Accept:**
    - `ProxmoxTransport` (injected; the default uses `node:https` with `ca` only from
      `PROXMOX_VE_CA_FILE` when set, else public roots; never `rejectUnauthorized: false`), tested
      with a fake transport, plus one test that the default refuses a server whose certificate
      isn't from the pinned CA (a local `https` server with certificates generated in the test);
    - `PROXMOX_VE_INSECURE` other than `false`/`0` refused with the guide's TLS section named;
      a non-`https` endpoint refused; the endpoint normalised;
    - the token parsed and refused plainly when malformed; the value and its secret registered
      with the redactor before any request; never in an error;
    - zod on every answer; 401, 403 (the privilege named), 5xx retried for reads only; a UPID
      polled until `stopped`, failing with Proxmox's exit status, bounded by the injected clock.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-proxmox`.
  - **Effort:** high.

- [x] T7404 The preflight
  - **Owns:** `packages/providers/proxmox/src/checks.ts` and `checks.test.ts`.
  - **Reads:** design 3; research R2, R3, R5; FR-7405, FR-7406.
  - **Depends:** T7403.
  - **Accept:** one test per check on a fake API: version 8 and 9 pass, 7 stops; each missing
    privilege named with its `pveum` line; pool missing; template missing, two matches, not a
    template, no cloud-init drive, no agent with DHCP; datacenter firewall on and off reported;
    too little free memory warns; a disk smaller than the template's stops. Messages say what to
    do next.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-proxmox`.
  - **Effort:** high.

- [x] T7405 Servers and snapshots
  - **Owns:** `packages/providers/proxmox/src/servers.ts` and `servers.test.ts`.
  - **Reads:** design 7; research R6, Decision 8; `ServerSnapshotApi` in `@opscrew/contracts`.
  - **Depends:** T7403 (in parallel with T7404 and T7406).
  - **Accept:** `findAppServers` by the tag `opscrew-app-<app>` (across the cluster's VM list);
    `snapshotServer` (no RAM, task waited), `listSnapshots` (OpsCrew's names only, oldest first),
    `deleteSnapshot`, `rebuild` as an in-place rollback, `powerOff` (shutdown, never stop),
    `powerOn`, `restart`; ids `<vmid>:<snapname>`; a storage without snapshots refused before the
    call.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-proxmox`.
  - **Effort:** high.

- [x] T7406 The VM firewall
  - **Owns:** `packages/providers/proxmox/src/firewalls.ts` and `firewalls.test.ts`.
  - **Reads:** design 6; research R5, Decision 6; `FirewallApi`, `WantedFirewall`; netcup's
    `firewalls.ts` for the sentinel addresses.
  - **Depends:** T7403 (in parallel with T7404 and T7405).
  - **Accept:**
    - datacenter firewall on: `sync` sets the VM's options and the NIC's `firewall=1`, makes the
      `opscrew:`-commented rules exactly the wanted ones, keeps the user's own rules, returns what
      changed; `differences` and `remove` on the same rules;
    - datacenter firewall off: no write at all; `sync` returns the plain sentence and the command;
    - a family with only the sentinel address gets no rule (never an open one);
    - no request ever writes under `/cluster/firewall` or `/nodes/{node}/firewall` (asserted over
      every test's requests).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-proxmox`.
  - **Effort:** high.

- [x] T7407 Sizes and the connector
  - **Owns:** `packages/providers/proxmox/src/{sizes,connector}.ts` and their tests.
  - **Reads:** design 3, 9, 10; FR-7407; netcup's `connector.ts` and `catalog.ts`.
  - **Depends:** T7404, T7405, T7406.
  - **Accept:** the ladder and the pattern (refusing zero, a malformed or an oversized value);
    `catalog().listOffers()` works with an empty environment and no network: every rung at
    location `node`, `{ amount: 0, currency: "EUR" }`, `source: "static"`; `verifyCredentials`
    runs the preflight; `servers` and `firewalls` undefined without the two required variables.
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/provider-proxmox`.
  - **Effort:** medium.

- [x] T7408 The module
  - **Owns:** `packages/providers/proxmox/module/**`.
  - **Reads:** design 4–6; research R1, R3, R4; netcup's and another provider's `module/`.
  - **Depends:** none (any time in wave 2).
  - **Accept:** design 4 as HCL in the common dialect; `bpg/proxmox` pinned `= 0.125.1`; the
    size parsed and validated; static and DHCP paths; `terraform_data.firewall` and the
    `wanted_firewall` output in ADR 0029 D8's shape; outputs `server_id`, `ipv4`, `ipv6`, `node`;
    no `cloud-init.yaml.tftpl` and no `ssh` block; comments say which R9 item the live pass checks.
  - **Verify:** `PATH="$PWD/.tools/bin:$PATH" sh -c 'cd packages/providers/proxmox/module && tofu init -backend=false && tofu validate && terraform init -backend=false && terraform validate'`
    (needs the network once for the provider).
  - **Effort:** high.

## Wave 3: registration

- [x] T7409 The definition, the declaration and the generated lists
  - **Owns:** `packages/providers/proxmox/{declaration.json,src/definition.ts,src/definition.test.ts,src/generated/**}`;
    the generated outputs the provider guide lists; in the shared test fakes
    (`packages/agents/src/testing/{deploy,move,destroy}.ts`,
    `packages/agents/src/verify/__fixtures__/plan.ts`,
    `packages/iac-templates/src/__fixtures__/plans.ts`) and any test that then builds a cloud
    target for every provider: only the line that iterates the providers, switched to
    `CLOUD_TARGET_PROVIDERS` / `CLOUD_TARGET_PROVIDER_IDS`. The production lists of every
    provider, and their tests, each checked (a site that also needs the `host-plan` provider stays
    on the full list):
    - `packages/agents/src/providers/profiles.ts`: `VPS_PROVIDERS` from `CLOUD_TARGET_PROVIDERS`
      (so `DEFAULT_CLOUD_PROVIDER` and `providerFromTokens` too); `PROFILES`, and so
      `providerProfile`, keep every provider, as the creator's connector and texts are read there;
    - `packages/agents/src/init/checks.ts` (found by the check): stays on every provider, as
      `opscrew init` checks the `host-plan` provider's credentials too (US1 1); its
      `VPS_PROVIDERS` reads switch to the full list;
    - `packages/agents/src/advise/rules/cost.ts` and `design/server-changes.ts` (other providers
      to move to): the target list, through `VPS_PROVIDERS`;
    - `packages/cli/src/commands/retarget.ts`: `CLOUDS` and the `--to` choices from the target
      list;
    - `packages/mcp-server/src/providers.ts`: `CLOUD_IDS` (only the retarget line reads it) from
      the target list; `packages/mcp-server/src/tools/interview.ts`: stays on every provider (the
      interview offers the `host-plan` one);
    - `packages/agents/src/providers/catalogue.ts`: no `serverWithDatabase` suggestion for a
      `host-plan` provider (it suggests a cloud target); its entry stays;
    - hints: `design/servers.ts`, `design/own-servers.ts`, `environments/previews.ts` and
      `vpn/servers.ts` name the target list (through `VPS_PROVIDERS`, or switched from
      `CLOUD_PROVIDERS`); `hosting/fit.ts` and `providers/connector.ts` stay on every provider
      (the interview and `requirements.yaml` take the `host-plan` one);
    - (lead, 2026-12-08, found while building) also to the target list:
      `packages/cli/src/manifests.ts`'s `retarget-ids` and the rotation table's `record`/`inventory`
      blocks, the preview `--target` help in `packages/cli/src/commands/env.ts`, and the generated
      retarget doc they feed; the `packages/providers/proxmox/src/index.ts` `definition` export;
    - SecOps: `packages/secops`'s provider checks read the planned VM's SSH key from the module's
      nested `initialization.user_account.keys` block (today `ssh-keys-set` fails on it), with a
      test, and nothing else in SecOps changes.
  - **Reads:** plan "What the contract already expresses", design 1–10; netcup's
    `definition.ts`; `docs/guide/provider-packages.md`.
  - **Depends:** T7402, T7407, T7408.
  - **Accept:**
    - FR-7402, FR-7403: `serverSetup: "host-plan"`, `order: 120`, `defaultImage`
      `opscrew-ubuntu-2404`, the token rule with a `sample` its pattern matches; `envVars`
      `PROXMOX_VE_ENDPOINT` and `PROXMOX_VE_API_TOKEN` with mode `all`;
    - the offering, terraform and texts of the plan (resize on with its offline sentence, delete
      protection off, snapshots included and not outliving the VM, removal by deletion, the
      firewall texts of design 6); samples from the ladder;
    - the registry's conformance tests and SecOps's provider checks pass for it (the VM's key is
      found in the planned VM's nested block); the registry's guide-page test passes with T7416,
      which ships in the same pull request (lead, 2026-12-08);
    - `pnpm gen:providers` twice is stable; the fixture smoke passes;
    - advise never proposes a `host-plan` provider; `retarget --to` refuses one; the MCP retarget
      list omits it; a test for each.
  - **Verify:** `pnpm gen:providers && node scripts/provider-fixture-smoke.mjs && pnpm turbo run typecheck test --filter=@opscrew/provider-proxmox --filter=@opscrew/providers --filter=@opscrew/plan-schema --filter=@opscrew/secops`.
  - **Effort:** xhigh.

## Wave 4: the own-server flow for a created server (shared wiring, gated on `target.created`)

- [x] T7410 The own root renders the creator's module
  - **Owns:** `packages/iac-templates/src/infra/{own,servers,modules}.ts` and their tests, a new
    `packages/iac-templates/src/infra/created.test.ts` and `src/__fixtures__/created.ts`.
  - **Reads:** design 5, 8; `own.ts`'s extra-server path; `extraServerModules`, `providerBlock`.
  - **Depends:** T7409.
  - **Accept:** with `target.created`, the own root has the creator's provider block and
    `module "server"` with `created.serverType`, the image (`created.image` or the default), the
    shared variables and design 5's root variables (declared, never in tfvars); outputs the
    server's id and address; the public DNS records still read `var.server_ipv4`; home and tunnel
    roots render too (snapshots for each of the three); an own root without `created` unchanged;
    no shared first-boot files beside a `host-plan` provider's module, gated on
    `setsUpByHostPlan` (ADR 0029 D15's exception to D5).
  - **Verify:** `pnpm turbo run typecheck test --filter=@opscrew/iac-templates`.
  - **Effort:** high.

- [x] T7411 The interview and the server record
  - **Owns:** `packages/agents/src/interview/{questions,own-server,answers}.ts` and their tests,
    `packages/agents/src/shared/server-record.ts` and its test.
  - **Reads:** spec US1 2; design 5, 8; FR-7408; the own-server questions as they are.
  - **Depends:** T7409 (in parallel with T7412).
  - **Accept:** the target question offers each `host-plan` provider as "a new VM on <its display
    name>"; then the own server's access questions, the VM's address with its prefix and the
    gateway (or DHCP), and the login key (a file or the agent); validated; recorded in
    `.opscrew/server.json` as `created` (address, gateway) beside the login, never in a committed
    file; an existing own server's questions unchanged; the damaged-record hint in
    `shared/server-record.ts` (~line 472) offers "start over, delete .opscrew/server.json" only for
    the cloud-target providers, never for a created own server, whose record holds `created` and the
    login (review of #268).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/interview src/shared/server-record`.
  - **Effort:** high.

- [x] T7412 Design
  - **Owns:** `packages/agents/src/design/own.ts` and its test, a new
    `packages/agents/src/design/created.ts` and `created.test.ts`, and in
    `packages/agents/src/design/run.ts` only the line that routes `requirements.provider`.
  - **Reads:** spec US1 3; FR-7407; `design/sizing.ts` (`sizeFor`), `design/own.ts`.
  - **Depends:** T7409 (in parallel with T7411).
  - **Accept:** requirements naming a `host-plan` provider (`provider: <id>` and no `region`,
    option (a) in the plan) give an own target with `created` (`arch: amd64`, the access from
    the record), the smallest rung that fits the sizing, unpriced
    with "no price: uses your own hardware"; a previous plan's hand-edited `created.serverType`
    kept; no rung fits: the largest named and the pattern shown for a custom size.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/design`.
  - **Effort:** high.

- [x] T7413 Provision
  - **Owns:** `packages/agents/src/provision/own.ts` and its test, a new
    `packages/agents/src/provision/created.ts` and `created.test.ts`,
    `packages/agents/src/shared/{root-variables,firewalls,engine}.ts` and their tests.
  - **Reads:** design 1, 5, 6, 8; ADR 0011; the own provision flow and its two approvals.
  - **Depends:** T7410, T7411, T7412.
  - **Accept:** design 8 steps 1–6 on fakes: preflight and the `PROXMOX_VE_INSECURE` refusal
    before any plan; design 5's `TF_VAR_*` from the record, registered with the redactor; approval
    1 by hash, then apply; the DHCP address recorded from the output; the SSH wait bounded and its
    "not reachable from here" stop; host key pinned; `firewalls.sync` with the creator's
    connector (both datacenter states); approval 2 for the host plan; a VM with the app's tag the
    state doesn't know stops provision; the summary names the TLS trust and the CA fingerprint; no
    API call before approval 1 (SC-7401); with `target.created`, every engine run (provision,
    destroy, drift) first runs the creator connector's credential check, which refuses the insecure
    flag, a test for each, with no provider id in shared code;
    reads T7410's root outputs by name: `created_ipv4` (the VM's own address, which can differ from
    `server_ipv4`, the address DNS points at), `server_id`, and `wanted_firewalls.server` for
    `firewalls.sync` (T7414 reads the same for `firewalls.remove`). A host-plan provider's module
    outputs `ipv4`, as design 4 and 8 specify (lead, from T7410's report);
    from T7411's report (lead, 2026-12-08):
    - **The record:** the interview writes a top-level `created` in `.opscrew/server.json`
      (address with prefix or `dhcp`, gateway, the login key's path or `agent`, access). Once the VM
      answers, provision writes the record's `own` from it: the address, the pinned host key, port
      22 and the admin user;
    - **The admin user:** the creator's module outputs `admin_user` (today `ubuntu`), and the own
      root re-exports it as `created_admin_user`; provision reads that output, never a literal.
      Owns extended to the creator's `module/outputs.tf`,
      `packages/iac-templates/src/infra/{own,servers}.ts` and their test and snapshot;
    - **The agent key:** with `agent`, `admin_ssh_public_key` is the agent's key read through the
      existing `ssh-add` reader in `shared/own-server.ts`: exactly one key is used; none or several
      stop before approval 1 with "name the key file in `opscrew interview`".
    - **A created server at home** (from T7412's report): design plans `target.home` without the
      network read. Once the VM answers SSH, before approval 2, provision:
      - reads the network on the VM (`detectHomeNetwork`);
      - runs `designHome`'s checks with that read and the plan as the previous plan. If its ipv4
        result differs from the plan's `target.home.ipv4`, it stops with "run `opscrew design`
        again";
      - records `own.home.sshFrom` and `own.home.network` with `recordHomeDesign`;
      - shows the router's forwards and the IPv4 / carrier-grade NAT lines.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/provision src/shared`.
  - **Effort:** xhigh.

- [x] T7414 Destroy
  - **Owns:** `packages/agents/src/destroy/{own,deletion}.ts` and their tests, a new
    `packages/agents/src/destroy/created.test.ts`.
  - **Reads:** design 8 (destroy); FR-7412; US4.
  - **Depends:** T7413 (in parallel with T7415).
  - **Accept:** the off-server snapshot offered first, with the sentence that the VM's own
    snapshots go with it; `allowDestroy` and the typed VM name before any change; the VM deleted
    through the approved plan; `firewalls.remove`; the record's `created` cleared; no host undo;
    no request outside the VM's own paths (asserted).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/destroy`.
  - **Effort:** high.

- [x] T7415 Snapshots, rollback and drift
  - **Owns:** `packages/agents/src/snapshot/server.ts` and its test, a new
    `packages/agents/src/snapshot/created.test.ts`, `packages/agents/src/drift/firewalls.ts` and
    its test; added by the lead (2026-12-09, the first agent's report):
    `packages/agents/src/snapshot/{provider,store}.ts` and their tests,
    `packages/agents/src/drift/run.ts` and its test, `packages/contracts/src/connector.ts` (the
    optional `FirewallApi.notes` only), `packages/providers/proxmox/src/firewalls.ts` and its
    test.
  - **Reads:** design 6, 7; FR-7411; US3.
  - **Depends:** T7413 (in parallel with T7414).
  - **Accept:** whole-server snapshots of a created own server go through the creator's
    connector, with the "lives and dies with the VM" sentence; delete and rollback destroy-grade
    (`allowDestroy` and the typed name), reaching a created VM's snapshots (`cloudProviders()`
    includes the creator's provider, and `SERVER_SNAPSHOT_ID` accepts Proxmox VE's ids such as
    `100:opscrew-20261207-1200`), and the take's success message points to `opscrew snapshot
    delete`; storage without snapshots stops before the snapshot call (lead, 2026-12-09: with
    `--stop` the VM is shut down and started again first, and the error says it was started
    again; no contract change for an earlier check); drift reports the VM firewall's differences,
    and "Proxmox VE's own firewall is off" as a note, not a difference, through a new optional
    `FirewallApi.notes(wanted)` that only the Proxmox connector implements (absent elsewhere,
    TSDoc says what a note is); the refusal in `snapshot/server.ts` (~line 190, "only works on a server OpsCrew
    created at …") names the host-plan providers too once their whole-VM snapshots exist, read from
    the registry (review of #268).
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/snapshot src/drift`.
  - **Effort:** high.

## Wave 5: the guide, the gate and the live pass

- [x] T7416 The guide page
  - **Owns:** `docs/guide/proxmox.md` (new).
  - **Reads:** FR-7413; research R2, R3, R4, R5, R7, Decisions 3–7; netcup's guide page for the
    shape; `docs/guide/own-server.md` and `docs/guide/home-hosting.md` for the links.
  - **Depends:** T7409 (beside wave 4).
  - **Accept:**
    - the template, once, with research R3's commands (`wget` of the noble cloud image, `qm create
      9000 --name opscrew-ubuntu-2404 ...`, `import-from`, the cloud-init drive, boot order,
      serial console, `--agent enabled=1`, `--tags opscrew-template`, `qm template 9000`), and the
      guest agent step for DHCP;
    - least privilege with research R2's commands: `pveum pool add opscrew`, `pveum user add
      opscrew@pve`, `pveum role add OpsCrew -privs "..."` with the plan's list and no
      `Sys.Modify` or `Pool.Allocate`, `pveum aclmod` on the pool, the template, the storage and
      the bridge, `pveum user token add opscrew@pve opscrew --privsep 0`; never `root@pam`; items
      the live pass confirms marked so;
    - TLS: ACME first; the cluster CA trusted on this computer per OS and `PROXMOX_VE_CA_FILE`,
      with the trust it grants said plainly; never `PROXMOX_VE_INSECURE`;
    - the three network shapes and where OpsCrew must run for each; sizes; the VM firewall and
      the datacenter switch OpsCrew never touches; snapshots; removing the app; running the
      vendored HCL without OpsCrew; **What OpsCrew reaches**: your node's API at
      `PROXMOX_VE_ENDPOINT` and the VM over SSH.
  - **Verify:** `pnpm lint && pnpm --filter opscrew exec vitest run src/shared-prose.test.ts`.
  - **Effort:** medium.

- [x] T7417 (lead) Review, `/simplify` and the gate
  - **Accept:** each wave reviewed by an Opus reviewer; `/simplify` over the feature's diff;
    `pnpm check` green, then the iac-engine tests; `OPSCREW_IT=1` `tofu validate` and
    `terraform validate` of the proxmox module; the control-plane release checked for the provider
    (AGENTS.md "Provider changes"), with a companion issue if it needs one. From #272's reviews:
    - **A DHCP lease change** (L-new-3): after the VM's lease changes, provision connects to the old
      address and can't go on (`provision/created.ts:57-69`, `run.ts:817`). Provision reads the
      address again through the guest agent before it connects; a fake-backed test covers a
      changed lease.
    - **The flaky TLS test:** `packages/providers/proxmox` `tls.test.ts` passes or fails at random;
      find the cause and make it pass every time (ten runs in a row).

- [ ] T7418 (Live, founder) One VM on the founder's Proxmox VE host
  - **Skipped for now** (the founder, 2026-12-09): he has no Proxmox VE host, and nested
    virtualization on the lead's computer costs too much. 074 ships in 0.2.15 on its fake-backed
    tests; the pass runs once someone has a host. It also checks the wording Proxmox gives when it
    refuses to roll back past a newer ZFS snapshot, and tightens OpsCrew's message to match.
  - **Needs:** a Proxmox VE 8.x or 9.x host the founder chooses, a domain on Cloudflare, and the
    founder running each command (no secret in the pull request or the issue).
  - **Steps:**
    1. Make the template and the `opscrew@pve` user, role, pool, ACLs and token with the guide's
       commands; note any privilege the preflight still asks for (R9.3, R9.4).
    2. TLS: once with the node's default CA (trusted on the computer, `PROXMOX_VE_CA_FILE`), once
       with `PROXMOX_VE_INSECURE=1` set to see the refusal; note whether the engine verifies
       (R9.6).
    3. `opscrew init`, `interview` (static address, the tunnel path), `design`, `provision` with
       both approvals; the site answers through the tunnel (R9.1, R9.9).
    4. Datacenter firewall as found (R9.10): the plan's sentence; if it is on, the VM firewall's
       rules and the user's own rules kept.
    5. Change the size up (CPU and memory, a bigger disk); confirm the VM keeps its address.
    6. `opscrew snapshot` of the whole VM, a change, a rollback; the change is gone.
    7. `opscrew destroy` with the typed name: the VM is gone, the template, pool and token remain
       (listed to prove it).
    8. Optional: the same with DHCP and the guest agent (R9.8).
  - **Accept:** each step's result in `docs/e2e-coverage.md` ("N of M steps"), fixes as new tasks.

## Wave 6: runs on the user's own runner (the lead, 2026-12-10)

The dashboard runs drift, `provision --plan-only` and apply for a Proxmox VE target on the user's
own runner. That runner has no `.opscrew/` folder.

- **Already there:** `opscrew secrets restore --from-env`, with `OPSCREW_RECOVERY_KEY` as a runner
  secret, rebuilds the folder from the recovery copy committed in the repository:
  `.opscrew/server.json` (the created record), the deploy key and the infrastructure state.
- **What's left:** the admin login's public key, which `adminPublicKey` reads from an ssh-agent or
  from a key path that only exists on the provisioning computer.

- [x] T7419 The admin public key from the environment
  - **Owns:** in `packages/agents/src/provision/created.ts`, `adminPublicKey` and its test;
    `docs/guide/proxmox.md` (a new section, "Runs on your own runner").
  - **Accept:**
    - **The variable:** when `OPSCREW_ADMIN_SSH_PUBLIC_KEY` is set, `adminPublicKey` returns it, and
      neither the ssh-agent nor the key path is read.
      - It must be exactly one OpenSSH public key line, of a type OpsCrew accepts.
      - Anything else stops with a plain message that never repeats the value.
      - The key is public, so it isn't redacted, but it's never logged in full either.
    - **Tests:** set; unset (today's behaviour); malformed; two keys.
    - **The guide:** what a runner run needs, and in what order:
      1. the runner secrets `OPSCREW_RECOVERY_KEY` and `PROXMOX_VE_*`, and the variable
         `OPSCREW_ADMIN_SSH_PUBLIC_KEY`;
      2. `npx opscrew secrets restore --from-env`;
      3. the command.

      It also says that a public repository without a committed recovery copy can't do this.
  - **Verify:** `pnpm turbo run typecheck --filter=@opscrew/agents && pnpm --filter @opscrew/agents exec vitest run src/provision/created.test.ts && pnpm lint`.
  - **Effort:** medium.
