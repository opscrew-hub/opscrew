# Research: The server deploys only commits the user signed (123)

Read in the code of `main` at `2bd24ac76` on 2027-01-01. Paths are below `packages/`. Official pages were
read the same day; the URL is beside each fact. What was not confirmed is marked **UNVERIFIED**. The threat
and what a runner can reach are in [122's research](../122-server-secrets/research.md), R1 and R2.

## R1. No check holds while a runner is installed

A job on the server is root in practice (122 R2). It can replace the checking program, its keys and its records, or start
containers without asking it. So 123 needs these to be gone from the server:

- this app's runner, and **every other app's runner there**: all of them run as the same `deploy`. ADR 0035 already says
  that anyone who can change the second app's workflow reaches the first;
- any deploy key the Git host ever had. With `runner: github` or `host`, `OPSCREW_SSH_PRIVATE_KEY` logs in as `deploy`.
  A stored `OPSCREW_RECOVERY_KEY` counts too, since it opens the committed recovery copy, which holds that key;
- a cloud provider's token at the host, which controls the server from outside (122 R5).

The scheduled check's key may stay: it is limited to one read-only command on the server.

If the host was hostile before the change, the server may be altered already. Only a new server is clean.

## R2. An image built at the host can't be trusted by signing its digest

Whoever controls the host controls its build machines and its registry. The user would sign a digest that
the attacker's build produced. The app's container then runs the attacker's code with the app's secrets. So the
image must be built from the signed commit on a machine the host doesn't command:

- **the app's server,** or **the user's computer.** A runner machine (`runner: host`) takes the host's jobs, so it doesn't count.
- Today the server never builds (102 FR-10218; `plan-schema/src/plan.ts:2406`). The guide gives two reasons
  (`docs/guide/runners.md:314`): a malicious dependency's build script would run with `deploy`'s Docker access, and a
  build takes CPU and memory from the site. In a Dockerfile build, those scripts run inside the build container,
  without that access. The load stays a real cost.

Docker warns that a host short of memory starts killing processes, Docker's included
(<https://docs.docker.com/engine/containers/resource_constraints/>). The `docker-container` build driver takes `memory` and
`cpu-quota` limits and loads the result with `--load`
(<https://docs.docker.com/build/builders/drivers/docker-container/>). How much common apps need: R9.

## R3. The deploy's steps exist without any platform

`serverSteps(plan, ctx, { onServer: true })` already gives the upload, the env files, the switch and the
rollback as plain shell, with no Git host's syntax (`iac-templates/src/workflow/pipeline-shell.ts:519`).
`dockerBuildLines` is the same for the build (`:322`). GitLab's pipeline uses both today (`gitlab.ts:239`).
So one more renderer can write them as a script in `opscrew/`, and no second deploy logic is needed. Two gaps:

- the switch pulls the app's image (`docker compose pull`, `switch.ts:4265`), and `image_digest` wants a registry digest
  (`pipeline-shell.ts:99`). A local image needs a variant of both;
- the builder there is a plain Dockerfile build. Buildpacks and Railpack are in GitHub's renderer only
  (`build.ts`).

Commands that start a pipeline need another way to deploy: `values/index.ts:718` and `:971`, `rotate/app-site.ts:393`,
`shared/deploy-run.ts:139`, `provision/steps.ts:492`.

## R4. The existing agent that pulls (ADR 0030)

The hosting agent fetches a release branch with a read-only key it made itself, checks a signature, refuses a
release that isn't newer than the last attempt, and switches with a rollback
(`iac-templates/src/hosting/agent/script.ts`, `signed_release`, `new_release`). Kept from it: the key made on the
target, the number written before the attempt, the environment inside the signed text. **Not kept:** its
signing key is a secret of the Git host (`RELEASE_SIGNING_KEY_SECRET`), and its builds are the host's. It doesn't stop
our attacker.

## R5. Signed commit or signed tag

Git signs with SSH keys when `gpg.format` is `ssh`, and checks against `gpg.ssh.allowedSignersFile`. A key that isn't
in the file gets trust "undefined", and `verify-commit` and `verify-tag` fail
(<https://git-scm.com/docs/git-config>). GitHub's page gives Git 2.34 as the first version with SSH signatures
(<https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification>).

Tried here with Git 2.45.1 and OpenSSH 9.7, in a scratch repository since removed:

| Case | Result |
|---|---|
| tag or commit signed by an allowed key | accepted |
| unknown key, or no signature | refused |
| a signed tag's object served under **another tag name** | **accepted**: the name inside must be compared |
| key past its `valid-before` | refused |
| the same key, tag dated before the expiry | **accepted**: the signer picks the date |

Git's page says the last one too: the time gives no security guarantee. So a stolen key has to be
removed from the file. An expiry date alone isn't enough.

A commit's signature covers its tree and parents, so signing the newest commit covers everything in it, whoever wrote the
earlier ones. But it doesn't say **where** or **whether** to deploy:

| | Signed newest commit | Signed deploy tag |
|---|---|---|
| A work-in-progress commit, signed because Git signs all of them | the host can put it on the branch; it deploys | never deploys |
| Staging's commit sent to prod | deploys | the tag names one deployment |
| Merge on the website, bots, Dependabot | needs an extra signed commit | the user signs a tag on any commit |
| Older version served again | ancestry check, and a reset after a rebase | a rising number |
| Rollback on purpose | needs another mechanism | a new tag on the older commit |
| What the user does | nothing beyond a signed push | one command for each release |

Website merges are signed by the host: GitHub with its own key, and a rebase merge not at all (same page). GitLab uses a
key of the instance (<https://docs.gitlab.com/user/project/repository/signed_commits/web_commits/>). Trusting either key
would trust the host. Dependabot's key isn't on the page I read: **UNVERIFIED**, and irrelevant for tags.

A signed tag is plain Git: `git tag -s` makes it (<https://git-scm.com/docs/git-tag>) and `git verify-tag` checks it
(<https://git-scm.com/docs/git-verify-tag>). A manifest format of our own would add a parser and gain nothing.

## R6. How the server reads the repository

- **GitHub:** a deploy key reaches one repository, is read-only by default and has no expiry
  (<https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys>). Its SSH host keys are
  published (<https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints>).
- **GitLab:** read-only project keys, made by a Maintainer or Owner. A key stops when its creator is blocked
  (<https://docs.gitlab.com/user/project/deploy_keys/>).
- **Forgejo:** `POST /repos/{owner}/{repo}/keys` with `read_only` (<https://code.forgejo.org/swagger.v1.json>). Gitea should
  have the same call: **UNVERIFIED**.
- OpsCrew has the call for GitHub (`connectors/github/src/github.ts:2073`), not yet for GitLab, Forgejo and Gitea.

The key only reads code the host has anyway. A false host key would bring no unsigned deploy either.

## R7. A simpler way with the same protection against the host

The user's computer can already log in to the server. `opscrew release` could push the commit to the server over that
login, after an approval of its hash, and run the same build and the same script. No runner, no agent, no
standing approval, no signing key, no read key, no change to the constitution. The Git host isn't in the path at all.

What signing adds: a person or computer without the root-equivalent deploy login can release; the server needs no SSH from
where they are; and a release is picked up later if the server was off.

## R8. What neither stops

- The user approving bad code: a merged pull request, a dependency or base image with a backdoor.
- The user's own computer being taken over, together with an unlocked key. A coding agent there can sign as the user
  unless the key needs a touch (`ed25519-sk`).
- The host reading the code, showing something false on its website, or holding releases back.
- The signer: compose files and deploy scripts come from the signed commit and run as `deploy`, so a signer is root
  on the server in practice. That is as much as the deploy key can do today.
- Git names commits by SHA-1. What a crafted collision could do here was not studied: **UNVERIFIED**.

## R9. How much memory an image build needs

Measured on 2027-01-01 on GitHub's Linux machines (`ubuntu-24.04`, amd64). Each app's own Dockerfile was built without a cache by
a `docker-container` builder with that limit and no swap:

| App | 512 MB to 1.5 GB | 2 GB | 4 GB |
|---|---|---|---|
| [umami](https://github.com/umami-software/umami) at `5144ae1` (Next.js) | killed | built in 84 s | built in 110 s |
| [mealie](https://github.com/mealie-recipes/mealie) at `cc2962f` (Nuxt and Python) | killed | built in 91 s | built in 88 s |
| [linkwarden](https://github.com/linkwarden/linkwarden) at `3299696` (Next.js, a monorepo) | killed | killed | built in 291 s |

The limits tried were 512 MB, 768 MB, 1 GB, 1.5 GB, 2 GB and 4 GB. Six tiny example apps had built within 384 to 448 MB.

- **An app of a usual size needs about 2 GB free, a larger one up to 4 GB.** A server with 2 GB has about 448 MB free beside a
  running app, so it can't build one. One with 4 GB can, when the app leaves room.
- The builder's limit works as Docker says: the build was killed inside it, and the machine went on.
- The peak tells nothing: it includes the file cache, which grows to the limit.
- Not measured: arm64, a build with a warm cache, other languages, and how slow the site gets meanwhile.
