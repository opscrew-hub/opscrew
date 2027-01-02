# OpsCrew Constitution

OpsCrew is an open-source crew of AI agents that takes an application from a GitHub repository to a
hardened production deployment on the user's own cloud account, and keeps it secure afterwards.
Primary v1 audience: "vibe coders" leaving Lovable, Bolt, Replit or v0 hosting. This constitution
governs every specification, plan, task and line of code in this repository.

## Core Principles

### I. Safety Gate on Every Mutation (NON-NEGOTIABLE)

- Every change to infrastructure, DNS, provider resources or remote hosts MUST follow
  `plan -> policy checks -> explicit human approval -> apply`. Nothing is ever auto-applied on a
  first run, and no code path may apply a change that was not shown to the user first.
- An apply MUST be bound to the exact plan that was approved: the plan file's SHA-256 hash is
  recorded with the approval, and the IaC engine (or, for changes to a server the user already
  owns, OpsCrew's host adapter; for changes in a Portainer the user already runs, OpsCrew's
  Portainer adapter; for Cloudflare resources several OpsCrew apps share, such as a zone's rules
  or the account's Zero Trust organization, OpsCrew's Cloudflare shared-resources adapter; for a
  repository's GitHub Pages site, OpsCrew's GitHub Pages adapter; for a shared hosting account,
  OpsCrew's hosting adapter, the panel's connector; for changes in a namespace of a Kubernetes
  cluster the user already runs, OpsCrew's Kubernetes adapter) refuses to apply a plan whose hash
  differs.
- Destructive operations (destroy, delete, replace with data loss, DNS zone deletion, server
  rebuild) are denied by default. They require an approval flagged `allowDestroy` plus a typed
  confirmation of the affected resource name.
- Safety hooks deny forbidden tool calls regardless of the agent runtime's permission mode.
- Every provider mutation and approval decision is appended to an audit log.
- Approvals in non-interactive mode MUST name the plan hash explicitly (`--approve <hash>`);
  a blanket `--yes` for applies is forbidden.
- A standing approval MAY let CI repeat one bounded kind of change without asking again (ADR 0026:
  preview environments per pull request). The plan that installs it MUST name every bound and is
  approved by hash like any plan, with `allowDestroy` and the typed confirmation when the repeated
  change deletes data. The bounds MUST be enforced on the target itself, so that a changed workflow
  can't exceed them; each action taken under it MUST be recorded; and it MUST reach no other
  environment's servers or data, nor its secrets where the code host can keep them apart. The one
  exception is a server the user chooses for it: one named environment's, never prod's. The user
  is told plainly what the approval can then reach, and the plan and its approval name that
  environment. Changing a bound is a new plan and a new approval.
- A program OpsCrew installs on a server through a host plan approved by its hash MAY repeat one
  bounded kind of change without asking again: the address updater keeps the app's own A/AAAA
  records at the server's own address (ADR 0033), and the scheduled restore drill restores the
  app's latest snapshot into a throwaway copy with no outside network, checks it and removes it
  (ADR 0034). The same holds for a program installed in the user's Portainer through a stack plan
  approved by its hash, and on a shared hosting account through a hosting plan approved by its
  hash. The same holds for a scheduled restore drill in a namespace of a Kubernetes cluster the
  user already runs, installed through a manifest plan approved by its hash. It holds no permission
  in the cluster and no key that opens the copies outside it, it MUST prove that its copy can reach
  no network before it opens the data, and it MUST NOT run where the cluster doesn't enforce that.
  The plan MUST name every bound, the program keeps to them, and each change it makes is
  recorded on the target and shown by `opscrew status`. Its credential is on the target, so
  anything with root there can exceed those bounds, including the server's own deploy runner,
  which runs the repository's code in the docker group; on a hosting account the program runs as
  the account's user, so anything that user can run can exceed them; in a Portainer the program
  holds no Portainer credential, so it reaches only its own stack's services and volumes. The
  plan, design's summary and the guide MUST say so plainly. Changing a bound is a new plan and a
  new approval.
- A project owner MAY approve a standing scaling recipe for one app and environment by the hash
  of the plan that installs it. The plan MUST identify the stateless copies it manages, the
  metric triggers and cooldowns, the minimum and maximum copy counts, and the monthly budget
  cap. The controller MUST enforce those bounds when acting, including across concurrent or
  retried decisions. It MUST refuse to scale out if it cannot establish that the resulting
  cost fits the cap, and MUST drain a copy before removing it. Permission to remove a copy or
  its dedicated server requires the destructive approval above when installing the recipe.
  A background worker's copies are stateless copies here, unless the worker must run once, and
  the length of its queue, read by a command the recipe names, is a metric trigger. A reading that
  fails MUST change nothing.
- A project owner MAY approve a crash-loop rollback for one app and environment by the hash of
  its plan. The plan MUST specify the restart threshold, post-deploy observation window and how
  to identify the previous known-good application release. If a release passes its initial
  health check and then crosses the threshold within that window, the controller MAY remove
  the crashing application copy and roll the application back once for that release. The
  rollback MUST keep the servers and data volumes. Any destructive removal requires the
  destructive approval above when the plan is installed. If compatibility with the current
  data schema cannot be established, the controller MUST stop and alert the owner. It MUST
  also alert the owner after a rollback. Database restores and schema changes are outside
  both approvals.
  Each controller's credential MUST be isolated to the approved app and environment. It MUST
  have no access to another environment's servers, data or secrets. If the provider cannot
  enforce that isolation, the standing approval MUST be refused.
  Both controllers MUST enforce their scope on the target, record their actions in the audit
  log, and require a newly approved plan for any change to the bounds. The plan, design
  summary and guide MUST state where each controller's credential is held, what it can
  reach, and who could use that credential to exceed the recipe's limits.
- On a Docker Swarm the user already runs (over SSH or in Portainer), a standing scaling recipe
  MAY scale the approved app's allowlisted replicated web and worker services within its approved
  minimum and maximum replica counts through a dedicated, hash-approved scale-gate on the Swarm
  manager (a local systemd unit or forced-command helper on an own Swarm, or a separate static,
  non-Git, non-webhook stack on Portainer). The scale-gate MUST hold no Portainer, cloud, GitHub
  or registry credential, MUST verify its immutable recipe hash on every run, and MUST mutate
  only `Replicas` on allowlisted services carrying `com.docker.stack.namespace = opscrew-<app>`
  within `[min, max]`. Because Docker Engine has no per-service access control, the scale-gate
  reaches the manager's Docker socket; it MUST NEVER run inside a Git-deployed or
  webhook-updatable stack, and the plan, design summary and guide MUST state plainly that anyone
  with root on the Swarm manager, in its `docker` group or with Portainer administrator access
  can use that socket beyond the recipe's limits and across other stacks on the Swarm.
- On a Docker Swarm in the user's Portainer that runs no production environment, the standing
  approval for previews (ADR 0026) MAY be enforced by a preview gate (approved on 2026-12-30): a
  separate static, non-Git, non-webhook stack pinned to the Swarm manager, whose gate reaches the
  manager's Docker socket; accepts only `up`, `down` and `list`, with a pull request number and an
  image digest, behind a token that works only at the gate; builds each preview itself from the
  recipe approved by its hash, with `allowDestroy` and the typed `<app>-<env>`, and enforces its
  bounds; records every request; holds no Portainer or registry credential and no cloud credential
  but its own tunnel's token, except, when the user turns it on, a read-only GitHub package token;
  and is described in the plan, its approval and the guide as giving whoever breaks into it the
  whole Swarm, every other stack included.
- A project owner MAY approve a standing game-server action agent for one app and environment by the
  hash of the plan that installs it (ADR 0043). The agent runs on the server with no inbound
  listening port and MAY execute only the day-to-day actions declared in the installing plan
  (`start`, `stop`, `restart`, `status`, `console-stream`, `console-command`, allowlisted relative
  `config-edit` keys or typed fields, read and changed within their types and limits, `game-update`,
  and `world-backup`), and individually granted typed controls, each a stable id at an approved
  version with typed, bounded parameters, run by a handler built into the agent: the actions above,
  or, through the game's RCON, reading the roster and the ban list, kicking, banning for a bounded
  time or permanently, and unbanning. The installing plan MUST name every bound, including
  allowlisted relative config paths with their non-secret key names or typed fields (each with its
  type, limits and whether it may be changed), backup limits, update limits, and each granted
  control with its version, handler and parameter limits, and the game's RCON protocol, port and the
  permission OpsCrew sets; the agent MUST enforce those bounds on the target itself regardless of
  what the caller sends, record every action redacted in the audit log, and take a world backup plus
  record the game build before and after any update. Servers, sizes, firewall ports, DNS, installing
  or removing the agent, changing any bound, restoring over or wiping world data, and modifying
  secrets stay outside this approval and require a hash-approved plan. The plan, design summary and
  guide MUST state plainly who on the server (root, the deploy user, or a deploy runner in the
  `docker` group) can exceed those bounds.
- A project owner MAY approve a scheduled unlock of one app and environment's encrypted data by the
  hash of the host plan that installs it (ADR 0044). After the server restarts, the scheduled check
  and the deploy run MAY send that environment's data key over SSH, on standard input only, to the
  unlock script that plan installed. The script MAY only open that app's own encrypted volume with
  the key it is given, mount it at its fixed mount point, start that app's own containers, and
  record each attempt on the server with no key in it. The server MUST enforce this itself: the
  check's unlock key runs only that script for that app (an SSH forced command), root is granted
  for only that script and that app, and the script reads its volume from a root-owned file the
  plan wrote. The installing plan MUST name every bound, including the volume, the mount point, the
  script's hash and the key's identifier. Formatting, adding or removing a key slot, resizing,
  moving data in or out and changing any bound stay outside this approval and require a
  hash-approved plan; removing the encryption also requires the destructive approval above. The
  key MUST never be written to the server's disk, a plan, a log, the audit log, IaC state or a
  generated file, and it is kept only in the user's encrypted secrets and that environment's own CI
  secrets. The plan, design summary and guide MUST say plainly that after a restart the data stays
  locked until one of these unlocks or the owner's own unlock opens it, and that whoever controls
  the repository's workflows or that environment's CI secrets, or has root on the running server,
  can read the data.
- A project owner MAY approve a signed-release program for one app and environment by the hash of
  the host plan that installs it. The program runs on the app's server with no listening port and
  MAY, without asking again, build and deploy a commit of that app's repository only when a tag
  signed by one of the keys in that plan names the commit, this deployment and a number higher than
  every one tried before, and has not expired. It MUST check all of this on the server before
  anything from the commit runs, MUST keep the running version when a check or the deploy fails, and
  MUST record each release and each refusal with its reason. The installing plan MUST name the keys,
  the repository, the program's hash and the build's limits; changing any of them is a new plan and
  a new approval. The program's access to the Git host MUST be read-only and limited to that
  repository, and no private signing key may be on the server or at the Git host. The approval MUST
  be refused while a deploy runner, or a login the Git host holds that can do more than read, is on
  that server. Servers, firewalls, DNS, deleting data and restores stay outside it, except what the
  app's own release command does to its data. The plan, design summary and guide MUST state plainly
  that whoever holds a listed key can run any code on that server, and that anyone with root there
  can bypass the check.
- Purchases (for example registering a domain) cost money and cannot be undone: they need an
  approval of their own kind with the price shown and a typed confirmation of the item, are never
  granted by a blanket flag, and in non-interactive mode need the exact item and a price bound.

Rationale: an agent that mutates someone's production infrastructure is only acceptable if a
human sees and approves every change.

### II. The User Owns Everything

- Every artefact OpsCrew produces is a plain, readable file in the user's repository:
  infrastructure code (HCL), CI workflows, runtime configs, plans, reports and the runbook.
  Committed artefacts live in `opscrew/`; machine-local state lives in `.opscrew/` (gitignored);
  user-level audit and sessions live in `~/.opscrew/`.
- Infrastructure modules are vendored into the user's repository; no remote module sources, no
  hidden state in an OpsCrew service, no proprietary runtime on the user's servers.
- A user who deletes OpsCrew MUST keep a working, documented deployment.
- Recommendations are made on technical merit and the user's stated budget. Affiliate or
  sponsorship relationships MUST never influence the Architect's choice, and the recommendation
  logic stays open source so this is verifiable.

### III. Dual IaC Engine: Terraform and OpenTofu

- Generated HCL MUST run unchanged with both `terraform` (>= 1.6) and `tofu` (>= 1.6) and stay in
  the common dialect subset. Engine-specific features are opt-in and gated by engine detection
  (for example OpenTofu state encryption is supplied via the `TF_ENCRYPTION` environment
  variable, never written into `.tf` files).
- All engine interaction goes through the `IacEngine` contract; agents and commands never shell
  out to `terraform` or `tofu` directly.
- Every HCL module MUST pass `validate` (and `plan` where offline-capable) under both engines in CI.
- The hosted control plane runs OpenTofu only (Terraform's BSL forbids embedding it in a competing
  hosted offering); the CLI uses whichever binary the user has installed.

### IV. Secrets Never Leak (NON-NEGOTIABLE)

- Secrets MUST NOT appear in prompts sent to a model, logs, the audit log, reports, generated
  files, test fixtures or commit history. Test secrets MUST be synthetic and clearly fake.
- Provider credentials are read from environment variables or the user's existing tooling, used
  only by the code that needs them, and never written to Terraform state or tfvars where avoidable.
- All text that leaves a trust boundary (model input, terminal output, audit entries, reports)
  passes through the shared redactor. Findings show masked evidence only.
- OpsCrew ships least-privilege credential templates per provider and asks for the narrowest
  token scope that works.

### V. Deterministic First, LLM Where It Adds Judgment

- Detection, sizing, pricing, rendering of infrastructure/runtime files, policy evaluation and
  security scanning are deterministic, testable code.
- Language models are used for exploration, explanation and adapting application code. Every
  model output that drives behaviour MUST be validated against a schema (zod) before use.
- The free `opscrew scan` MUST work with no model and no network except opt-in lookups.
- The MCP server is deterministic: in plugin mode the user's own agent does the reasoning and
  OpsCrew supplies safe, deterministic tools.

### VI. Contracts-First Package Boundaries

- Packages depend on each other only through `@opscrew/contracts` interfaces and each package's
  public `index.ts` exports. Deep imports into another package's `src/` are forbidden.
- Each contract has exactly one owning package. A contract change is its own task, reviewed on its
  own, and accompanied by an ADR in `docs/adr/` when it changes behaviour.
- Side effects (filesystem, network, subprocesses, clock, randomness) are injected so that every
  package can be tested in isolation.

### VII. Test-First and Verifiable

- New behaviour starts with a failing test. Every task names an exact `Verify:` command and is
  done only when that command passes.
- Unit tests MUST NOT call real cloud APIs, real models or the network. Connectors are tested with
  injected `fetch` fakes; the agent runtime with a fake runtime.
- Live end-to-end tests against real providers run only when their credentials are present in the
  environment (`OPSCREW_E2E_*`) and always tear down what they create.
- Tests that need external binaries (`tofu`, `terraform`, `gitleaks`, ...) skip with a clear
  message when the binary is absent.

### VIII. Official MCP for Inspection, Typed Adapters for Mutation

- Official provider MCP servers are used for inspection and documentation lookups.
- Every mutation goes through OpsCrew's own typed adapters or the IaC engine so the safety gate
  (Principle I) can see and stop it. Community MCP servers with large, unaudited tool surfaces are
  not used.

### IX. Plain Language and Honest UX

- Users are told what is about to happen and what it will cost before it happens, see the diff,
  and are never left with a hidden failure. Errors explain the next step in plain English.
- The brand is written **OpsCrew** in prose and `opscrew` in anything machine-facing (CLI, npm
  package `opscrew` and scope `@opscrew/*`, env vars `OPSCREW_*`, directories). Agents keep plain
  functional names (Analyst, Interviewer, Architect, Code-change, Infra, Domain, SecOps,
  Verifier). The product names the AI companies and apps it can be operated through, and never
  uses "Claude Code" in its own naming.

### X. Simplicity and Lean Dependencies

- Prefer Node.js built-ins and small, well-maintained libraries; every new runtime dependency is
  justified in the feature's plan.
- External scanners (gitleaks, OSV-Scanner, Trivy, Conftest) are optional enhancers; built-in
  checks provide a useful baseline without them.
- YAGNI: start with the simplest topology that meets the user's stated requirements; no multi-region
  or service mesh in v1. OpsCrew MAY deploy an application into a Kubernetes cluster the user
  already runs, confined to a single namespace of the app's own, with permissions limited to that
  namespace and a manifest plan approved by its hash (Principle I). The cluster's own autoscaler MAY
  change the number of copies within the fewest and most the user approved. OpsCrew MUST NOT create,
  upgrade or manage Kubernetes clusters, request cluster-wide permissions, or install cluster-wide
  operators, CRDs, Argo CD or Flux.

## Technology and Security Constraints

- Language and runtime: TypeScript (strict, ESM) on Node.js >= 22 (Node.js 20 reached end of life in
  April 2026); pnpm workspaces + Turborepo;
  TypeScript 7 for type checking; Biome for lint and format; Vitest for tests; zod 4 for schemas;
  `yaml` for YAML. Internal packages are consumed from source; the `opscrew` CLI is bundled.
- Agent runtime: the Claude Agent SDK behind the `AgentRuntime` contract (bring your own key:
  Anthropic API key, Amazon Bedrock, Google Vertex AI or Microsoft Foundry). A provider-agnostic
  runtime may be added later behind the same contract. OpsCrew never resells model tokens.
- Licensing: the whole repository is Apache-2.0; anything primarily useful to an individual
  developer stays free. No AGPL or
  non-commercial dependency may be linked into the CLI; such tools may only be invoked as optional
  external binaries. Semgrep-maintained rules are never used in the hosted control plane.
- Provider order: hosting on Hetzner Cloud, DigitalOcean, Contabo, servers the user already owns
  (over SSH), a Portainer the user already runs (through its API) and shared hosting accounts the
  user already pays for (through cPanel's, Plesk's or DirectAdmin's API, or SFTP), with Cloudflare
  DNS, then AWS, Google Cloud and Azure; domains through Cloudflare Registrar first, then Namecheap, Porkbun and
  GoDaddy. Prices and availability are read live from provider APIs whenever possible; any static
  fallback is labelled with its date.
- CI/CD: GitHub Actions with OIDC federation for hyperscalers; per-repository deploy keys for VPS
  targets; on a hosting account with a panel, no credential for the account in CI, only a release
  key that signs the releases the account's agent fetches with a read-only deploy key (ADR 0030);
  with signed releases, no credential for the server at the Git host beyond the optional read-only
  check, and a read-only deploy key on the server;
  third-party actions avoided or pinned by commit SHA.

## Development Workflow and Quality Gates

- Spec-driven: GitHub Spec Kit v1.1.3 (pinned). Specifications in `specs/NNN-name/`, one root
  `.specify/` project. Flow: specify -> clarify -> plan -> checklist -> tasks -> analyze ->
  implement -> converge. Specs, plans, `tasks.md`, contracts and `CLAUDE.md` are written by the
  lead only.
- Task format: `- [ ] T### [P] [USn] description` with sub-fields `Owns:` (globs), `Reads:`,
  `Depends:`, `Accept:` (spec IDs + Given/When/Then), `Verify:` (exact command) and `Effort:`
  (`medium` for simple tasks, `high` default, `xhigh` for complex or cross-cutting work, `max`
  only rarely; escalate only after a failed review).
- Parallel execution ("wave loop"): tasks in a wave have merged dependencies and disjoint `Owns`;
  each runs in its own worktree; each branch is checked against `Accept` by a fresh reviewer
  subagent or, for simple and medium-effort tasks, by the lead with targeted probes; the lead
  merges one branch at a time, runs the checks and ticks the task. Implementers never edit
  `tasks.md`, specs, root configuration or the lockfile.
- Model routing: research and investigation by Sonnet subagents with lean, official-source-only
  fetching; implementation by Opus subagents at the task's `Effort`.
- Definition of done: `pnpm lint`, `pnpm typecheck` and the task's tests pass; acceptance criteria
  met; reviewer found no correctness or requirement gaps; no secrets introduced; docs and runbook
  text updated when behaviour changes.
- Commits follow Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:`, `test:`, `refactor:`).

## Governance

- This constitution supersedes other practices in the repository. Runtime guidance for agents
  lives in `CLAUDE.md`, which MUST stay consistent with it.
- Amendments are made by pull request that edits this file, states the reason, bumps the version
  (MAJOR: principle removed or redefined; MINOR: principle or section added or materially
  expanded; PATCH: clarification) and updates dependent templates or docs in the same change.
- Every plan includes a Constitution Check; violations are either fixed or justified in the plan's
  Complexity Tracking table. Every reviewer pass checks constitution compliance.

**Version**: 1.20.0 | **Ratified**: 2026-10-11 | **Last Amended**: 2027-01-02
