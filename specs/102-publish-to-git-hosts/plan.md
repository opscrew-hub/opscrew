# Implementation plan: Publish to a Git host, with your own runner (102)

## Decisions (lead, 2026-12-23)

- **D1, one new client operation:** `GitPlatformClient` gets an optional
  `createRepository({ owner?, name })`, which always creates a private one, and optional
  `repositoryIsEmpty(remote)`. A platform without them can't be published to; no code branches on a
  platform's id.
- **D2, a phase in agents:** `packages/agents/src/publish` plans (read-only), asks, then creates,
  pushes and adds `origin`. Each step first reads whether it is done, so a rerun continues.
- **D3, Git gets the token through the environment:** Git's `GIT_CONFIG_COUNT` variables carry an
  authorization header limited to that host's address, for that one command. Redirects to another
  host are refused.
- **D4, history check:** the blobs of the commits the destination doesn't have, read through
  `git cat-file --batch`, go through secops' secret rules. The limits are 20,000 blobs and 500 MB.
  No outside scanner is needed.
- **D5, MCP:** no tool in this release. The assistant names the command. Creating a repository on
  someone's account stays in the user's terminal.
- **D6, runners:** the `github-runner` step stays as it is, byte for byte. A second step,
  `platform-runner`, installs the others from a small per-platform description: the pinned asset,
  how to register, start and unregister. It reuses the GitHub runner's unit hardening.
- **D7, how jobs run:** each runner runs jobs directly on the server as `deploy`, as GitHub's does,
  because the deploy job needs that user's Docker and folders. That is why FR-10213 and FR-10215
  allow only one private project.
- **D8, a GitLab runner** is created with a runner authentication token, project-scoped, locked and
  not taking untagged jobs. The older registration tokens are not used.

## Constitution check

- **Approvals:** creating the repository and pushing is one approval bound to a hash; runners go
  through the existing host plan. Nothing here is a standing approval.
- **Secrets:** FR-10204, FR-10205, FR-10210 and FR-10214.
- **Typed adapters:** the platform clients, the Git client and the host plan. No free shell.
