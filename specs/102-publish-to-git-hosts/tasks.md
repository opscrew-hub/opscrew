# Tasks: Publish to a Git host, with your own runner (102)

## Wave 0: facts

- [x] **T10201 Research, official sources only.** For GitHub, GitLab, Forgejo and Gitea: the calls
  and token scopes to create a private repository, and to tell an empty one. For the three runners:
  the current version, assets and SHA-256, how to register for one repository without a token in the
  arguments, how to unregister, and whether outsiders' changes can start jobs. For Git: an
  authorization header given through the environment.
  - Owns: `specs/102-publish-to-git-hosts/research.md`

## Wave 1: publishing

- [ ] **T10202 Client operations.** `createRepository` and `repositoryIsEmpty` in the contract and
  the four clients.
  - Owns: `packages/contracts/src/git-platform.ts`, `packages/git-platforms/**`
  - Accept: FR-10202, D1; the conformance test covers both; a taken name and a missing scope give
    plain messages.
  - Effort: medium
- [ ] **T10203 What leaves the computer.** The file list, what is never sent, and the check of the
  files and the history.
  - Owns: `packages/agents/src/publish/**`, `packages/secops/src/**`
  - Accept: FR-10203 to FR-10205, SC-10203, D4
  - Effort: high
- [ ] **T10204 The command.** Plan, approval, create, push, `origin`, rerun, and the guide page.
  - Owns: `packages/agents/src/publish/**`, `packages/cli/src/**`, `packages/connectors/github/src/git.ts`, `docs/guide/**`
  - Accept: FR-10201, FR-10206 to FR-10211, SC-10201, SC-10202, D2, D3, D5, D12
  - Effort: high

## Wave 2: runners

- [ ] **T10205 The host plan step.** Pins, install, registration and removal for the three runners.
  - Owns: `packages/connectors/ssh-host/src/**`, `packages/iac-templates/src/pins.ts`
  - Accept: FR-10212 to FR-10214, FR-10216, SC-10205, D6 to D11, FR-10219
  - Effort: high
- [ ] **T10206 Wiring.** Provision, destroy, drift, status and runner machines for the three hosts,
  the visibility check, and the rendered jobs' labels.
  - Owns: `packages/agents/src/{runners,provision,destroy,drift,status}/**`, `packages/iac-templates/src/workflow/**`
  - Accept: FR-10213, FR-10215 to FR-10218, SC-10204, SC-10205
  - Effort: high
- [ ] **T10207 Guides.** The runner pages say exactly what each host supports.
  - Owns: `docs/guide/**`
  - Effort: low

## Wave 3: two apps on one server

- [ ] **T10209 A join request from any host.** `shares request`, `export` and `join` work when either
  app's repository isn't on GitHub.
  - Depends on: T10206 (the shared reader of `origin` for every platform)
  - Owns: `packages/agents/src/shares/**`, `packages/connectors/ssh-host/src/join.ts`,
    `packages/contracts/src/run-report.ts`, `packages/core/src/report.ts`,
    `packages/cli/src/commands/shares.ts`, `docs/guide/shared-server.md`
  - Accept: FR-10220. The request's `repository` is read strictly: `owner/repo`, or an `https://`
    address with a host and a path and no user, password, query or fragment. An origin with a token
    in it never reaches the request, the plan, the audit entry or a message. The server's record of
    the second app compares as the same repository after the join and after its own first provision,
    also with a self-hosted instance on a port. A request file from 0.2.17 or `main` still joins.
    Tests cover both directions (first on GitHub and second not, and the reverse) and a native game.
  - Effort: medium

## Live checks (the founder)

- [ ] **T10208** Publish a small app to a real Gitea and to GitLab, and deploy it with
  `runner: server`.
