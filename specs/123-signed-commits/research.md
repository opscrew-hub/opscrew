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
  (<https://docs.gitlab.com/user/project/deploy_keys/>). The API: `/projects/:id/deploy_keys` with `can_push`
  (<https://docs.gitlab.com/api/deploy_keys/>).
- **Forgejo:** `POST /repos/{owner}/{repo}/keys` with `read_only` (<https://code.forgejo.org/swagger.v1.json>).
- **Gitea:** the same calls and fields, in 1.22 and 1.25
  (<https://github.com/go-gitea/gitea/blob/v1.25.0/templates/swagger/v1_json.tmpl>; read on 2027-01-02).
- **Azure DevOps** has none: an SSH key there is tied to the user's profile
  (<https://learn.microsoft.com/azure/devops/repos/git/use-ssh-keys-to-authenticate>).
- All four answer whether the key can write, so OpsCrew checks the answer and not only its own request (`addReadKey`).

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

## R10. What checking a tag on the server rests on

Read on 2027-01-02, for wave 2's program.

- **Which signature counts.** Git takes the last signature in a tag and hands everything before it to the program of that
  signature's kind: GPG, X.509 or SSH (`parse_signed_buffer` and `get_format_by_sig`,
  <https://github.com/git/git/blob/v2.47.0/gpg-interface.c>). `gpg.<format>.program` names each
  (<https://git-scm.com/docs/git-config>), so `false` closes the first two. It can also leave header lines out of what was signed, so the
  program accepts no header beyond the four of a plain tag.
- **Whose key.** For SSH, Git runs `ssh-keygen -Y find-principals`, then `-Y verify -n git` with each name found (same file). The names
  in the list are patterns, and a line can hold options such as `cert-authority`
  (<https://man.openbsd.org/ssh-keygen.1#ALLOWED_SIGNERS>). So OpsCrew writes the lines itself from a name of letters, digits and
  hyphens, with `namespaces="git"`.
- **Trust.** It is `fully` when the key is in the list and `undefined` otherwise, and `gpg.minTrustLevel` sets the least that passes
  (<https://git-scm.com/docs/git-config>).
- **Fetching a tag alone.** `--filter=tree:0` leaves out trees and files (<https://git-scm.com/docs/git-rev-list>). The host must allow
  it. Gitea and Forgejo do unless `DISABLE_PARTIAL_CLONE` is set
  (<https://github.com/go-gitea/gitea/blob/v1.25.0/custom/conf/app.example.ini>,
  <https://codeberg.org/forgejo/forgejo/src/tag/v11.0.0/custom/conf/app.example.ini>). GitHub and GitLab document it
  (<https://github.blog/open-source/git/get-up-to-speed-with-partial-clone-and-shallow-clone/>,
  <https://docs.gitlab.com/topics/git/clone/>). Git only warns when a host ignores it and sends everything, so the
  fetch has a limit of size.
- **One pack for each fetch.** From `fetch.unpackLimit` objects on, Git stores one pack (<https://git-scm.com/docs/git-config>). With
  1, the limit on a file's size limits the whole fetch.
- **A server that lacks history.** With `--depth=1`, a commit comes without its parents, and Git notes that in the repository's `shallow`
  file (<https://git-scm.com/docs/shallow>). A push sends what it takes the server to need, by the refs the server shows
  (<https://git-scm.com/docs/gitprotocol-pack>), and `receive.hideRefs` keeps a ref from being shown
  (<https://git-scm.com/docs/git-config>). Without that, the program's container test shows the push refused for "missing necessary
  objects".
- **What the host can write into Git's messages.** Git puts `remote: ` before each line that comes over the side band, and ends with
  `fatal: remote error: ` and the host's text, line breaks included, for an `ERR` line
  (<https://git-scm.com/docs/gitprotocol-common>, <https://git-scm.com/docs/gitprotocol-pack>). What the host's own shell writes comes
  through SSH unchanged, so SSH's messages are kept in another file, and only the first `fatal:` line counts.
- **Cleaning up.** `git gc --prune=<date>` removes what no ref names and is older (<https://git-scm.com/docs/git-gc>). After a push, Git
  cleans up by itself, in the background unless `gc.autoDetach` is off (<https://git-scm.com/docs/git-config>).
- **SHA-1.** Git has detected the known collision attack since 2.13
  (<https://git-scm.com/docs/hash-function-transition>). A new attack would let a host swap a file of a signed commit in a
  repository with SHA-1 ids. Repositories with SHA-256 ids don't have that question.

## R11. What setting it up rests on

Read on 2027-01-02.

- **The repository's SSH address** comes from the host's API, never built from a name, since a self-hosted one often has another port or
  host for SSH: `ssh_url` at GitHub (<https://docs.github.com/en/rest/repos/repos>) and in Forgejo's API
  (<https://code.forgejo.org/swagger.v1.json>; Gitea's has the same field), `ssh_url_to_repo` at GitLab
  (<https://docs.gitlab.com/api/projects/>).
- **The key that Git signs with.** With `gpg.format=ssh`, it is the one in `user.signingKey` (a key or a path to one) or the first that
  `gpg.ssh.defaultKeyCommand` prints (<https://git-scm.com/docs/git-config>). OpsCrew doesn't work that out itself: Git signs a test
  tag, and the public key is read out of the signature, which has to contain it
  (<https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.sshsig>).
- **The project's settings in another repository.** `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>` add settings to
  one run of Git (same page, "Environment"), so the test tag is made outside the project.
- **The timer.** When `OnBootSec=` is already over as the timer is started, its unit starts at once
  (<https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html>).
- **Whether the clock is kept right** is `NTPSynchronized`, which shows whether the kernel reports the time as synchronized
  (<https://www.freedesktop.org/software/systemd/man/latest/org.freedesktop.timedate1.html>). It doesn't say how far off the clock
  is, so the server's time is compared with this computer's too.
