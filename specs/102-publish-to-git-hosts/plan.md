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
- **D8, GitLab:** the runner is created through `POST /user/runners`: project-scoped, locked,
  `run_untagged: false`, `access_level: ref_protected`. It registers with the shell executor from the
  environment. Its id is kept, because `gitlab-runner unregister` removes only the manager and the
  API has to delete the runner. The shell executor ignores `image:` and `services:`, so the jobs
  rendered for this runner may depend on neither.
- **D9, Forgejo:** the API registers the runner and gives an id and a token; the deprecated
  `register` command isn't used. The token goes in an owner-only file named by `token_url`. Host
  jobs need Node 24, so a pinned Node is unpacked in the runner's folder and used only by it.
- **D10, Gitea:** the binary is `gitea-runner` (formerly `act_runner`), which brings its own Node.
  Its registration token is reusable, so it is passed through the environment and never kept.
- **D11, one pin per runner** (research 3). GitLab advises the runner's version to match the
  server's; the guide says so, and that a much older self-managed GitLab is untested.
- **D12, Git's environment:** needs Git 2.31, checked first. The same variables turn off redirects,
  hooks and credential helpers for that command. Publishing workflow files to GitHub also needs the
  token's `workflow` permission; a refusal names it.

## Constitution check

- **Approvals:** creating the repository and pushing is one approval bound to a hash; runners go
  through the existing host plan. Nothing here is a standing approval.
- **Secrets:** FR-10204, FR-10205, FR-10210 and FR-10214.
- **Typed adapters:** the platform clients, the Git client and the host plan. No free shell.
