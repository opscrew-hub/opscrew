# Research: publish to a Git host, with your own runner (102, T10201)

Official sources only. Every fact was read on **2026-12-23** from the URL beside it. "Unverified"
means no official source read confirms it. Source code is cited where the docs are silent.

Short names for sources:

- **GH** = `https://docs.github.com/en`
- **GL** = `https://gitlab.com/gitlab-org/gitlab/-/blob/master`
- **GLR** = `https://gitlab.com/gitlab-org/gitlab-runner/-/blob/v19.7.0`
- **FJ** = `https://codeberg.org/forgejo/forgejo/src/tag/v17.0.4`
- **FJD** = `https://code.forgejo.org/forgejo/docs/src/branch/next/docs`
- **FJR** = `https://code.forgejo.org/forgejo/runner/src/tag/v13.3.0`
- **GT** = `https://github.com/go-gitea/gitea/blob/v28.5.0`
- **GTR** = `https://gitea.com/gitea/runner/src/tag/v6.2.1`

Server releases seen: Forgejo 17.0.4 and 15.0.14 (both 2026-12-17), Gitea 28.5.0 (2026-12-17).
<https://code.forgejo.org/forgejo/forgejo/releases>, <https://github.com/go-gitea/gitea/releases>

## 1. Create a private repository

| Host | Own account | Organisation or group | Private | Auto-init (default off; send it off) |
|---|---|---|---|---|
| GitHub | `POST /user/repos` | `POST /orgs/{org}/repos` | `private: true` | `auto_init: false` |
| GitLab | `POST /api/v4/projects` | same, with `namespace_id` | `visibility: private` | `initialize_with_readme: false` |
| Forgejo | `POST /api/v1/user/repos` | `POST /api/v1/orgs/{org}/repos` | `private: true` | `auto_init: false` |
| Gitea | `POST /api/v1/user/repos` | `POST /api/v1/orgs/{org}/repos` | `private: true` | `auto_init: false` |

Sources: GH `/rest/repos/repos`; GL `/doc/api/projects.md#create-a-project`; FJ
`/routers/api/v1/api.go`; GT `/routers/api/v1/api.go`. Auto-init must be off: an initial commit
on the host is not an ancestor of the local one, so FR-10207 would refuse the push.

### Token scopes

| Host | Create | Push afterwards |
|---|---|---|
| GitHub classic | `repo` | `repo`, plus `workflow` when a pushed commit adds or changes `.github/workflows/*` |
| GitHub fine-grained | "Repository creation" write or "Administration" write | "Contents" write, plus "Workflows" write for workflow files |
| GitLab PAT | `api` | `api` or `write_repository` |
| Forgejo, Gitea | own: `write:user` + `write:repository`; org: `write:organization` + `write:repository` | `write:repository` |

- GH `/rest/repos/repos`, `/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps` (`workflow`),
  `/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens`.
- **Unverified:** that a fine-grained token must have "All repositories" access to reach the
  repository it just created (a token limited to selected repositories cannot list it in advance).
- GL `/doc/security/tokens/access_token_scopes.md` (`write_repository` has no API access).
- Forgejo and Gitea scopes are read from the route guards in `api.go`, not from a docs table.

### A repository that exists: is it empty?

| Host | API | Name taken |
|---|---|---|
| GitHub | no `empty` field; commit and Git-database calls answer `409` on an empty repository | `422` "Validation failed"; the message text "name already exists on this account" is unverified |
| GitLab | `empty_repo` on `GET /projects/:id` | `400`, `has already been taken` (name is unique per namespace) |
| Forgejo | `empty` on `GET /repos/{o}/{r}` | `409` "The repository with the same name already exists." |
| Gitea | `empty` on `GET /repos/{o}/{r}` | `409`, same text |

- GH `/rest/guides/using-the-rest-api-to-interact-with-your-git-database`.
- GL `/doc/api/projects.md`, `/app/models/project.rb`, `/lib/api/projects.rb`.
- FJ and GT `/routers/api/v1/repo/repo.go`.
- On every host `git ls-remote` with no output also means no refs; FR-10207 needs it anyway to
  compare the branch.

## 2. Git: the authorization header through the environment

- `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>` add runtime configuration,
  overriding files and overridden by `git -c`. <https://git-scm.com/docs/git-config>
- Added in **Git 2.31.0** ("two new ways to feed configuration ... via environment variables").
  <https://github.com/git/git/blob/master/Documentation/RelNotes/2.31.0.adoc>. Older Git ignores
  them silently, so check the version and refuse.
- Key: `http.https://<host>/.extraHeader`, value `Authorization: Basic <base64(user:token)>`.
- **Redirects.** `http.followRedirects` defaults to `initial`: the first request follows a
  redirect, and Git uses the new URL as the base for later ones. Set `false` (every redirect is an
  error). <https://git-scm.com/docs/git-config>. libcurl resends custom headers on redirects but,
  since 7.58.0, withholds `Authorization:` from another host.
  <https://curl.se/libcurl/c/CURLOPT_HTTPHEADER.html>. Do not rely on it alone.
- The child's hooks and helpers inherit the environment. In the same variables also set
  `core.hooksPath` to an empty folder and `credential.helper=` (empty), and set
  `GIT_TERMINAL_PROMPT=0`. (A design recommendation, not a vendor statement.)

| Host | Basic user name | Source |
|---|---|---|
| GitHub | `x-access-token` (documented for app tokens; a PAT ignores the user name) | GH `/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation`, `/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens` |
| GitLab | any non-blank value, token as password | GL `/doc/user/profile/personal_access_tokens.md` |
| Forgejo, Gitea | any non-empty value, token as password | FJ `/services/auth/basic.go`, GT same path |

## 3. Runners

### Current versions and SHA-256

GitLab Runner **19.7.0** (2026-12-16). <https://gitlab.com/gitlab-org/gitlab-runner/-/releases>,
checksums <https://gitlab-runner-downloads.s3.amazonaws.com/v19.7.0/release.sha256>

| Asset (`https://gitlab-runner-downloads.s3.amazonaws.com/v19.7.0/binaries/`) | SHA-256 |
|---|---|
| `gitlab-runner-linux-amd64` | `b6136a264e6576c6ac9df727d1922d39988e85e6163f39009d8bc529d64e8aa1` |
| `gitlab-runner-linux-arm64` | `496934e52fe0e86cd8b53e4bbcf69635f711f7a9f7f4e55b4257e5612ff13153` |

GitLab asks to keep the runner's `major.minor` equal to the server's
(GLR `/docs/_index.md`); an old self-managed GitLab may not work with one pinned version.

Forgejo Runner **13.3.0** (2026-12-01; a 12.x line also still releases, 12.13.3 on 2026-12-02).
<https://code.forgejo.org/forgejo/runner/releases>. v13 has breaking changes. Which Forgejo server
versions v13 supports: **unverified**.

| Asset (`.../releases/download/v13.3.0/`) | SHA-256 (its `.sha256` file) |
|---|---|
| `forgejo-runner-13.3.0-linux-amd64` | `29c95bf65db9444abdd08851c46c26fd81fc6849033d2b055cadcedb1014c5de` |
| `forgejo-runner-13.3.0-linux-arm64` | `ab81eb1bf3e473b7c18be44810e1ff4d73467f93d181754dcab20bd495152a6d` |

Gitea's runner is now called **Gitea Runner** (`gitea/runner`, binary `gitea-runner`; formerly
`act_runner`). **6.2.1** (2026-12-16). Needs Gitea 1.26.2 or newer and Git 2.34.1 or newer.
<https://gitea.com/gitea/runner/releases>, GTR `/README.md`. Only the `.xz` files have checksum
files.

| Asset (`.../releases/download/v6.2.1/`) | SHA-256 (of the `.xz`) |
|---|---|
| `gitea-runner-6.2.1-linux-amd64.xz` | `33bc8cbfa9ae8f509f82c9a998000d041bb6e6d735dc444955739321957e297a` |
| `gitea-runner-6.2.1-linux-arm64.xz` | `fa221a0a64e56acabec12f6c1037509e9b4501f5d2709a4cf5cb882005e4a0ce` |

### Registering for one repository, without a token in the arguments

**GitLab** (GL `/doc/api/users.md#create-a-runner-linked-to-a-user`, GLR `/docs/commands/_index.md`)

1. `POST /api/v4/user/runners` with `runner_type: project_type`, `project_id`, `locked: true`,
   `run_untagged: false` (default is true, even with tags), `tag_list`, and
   `access_level: ref_protected` (section 4). The answer holds the runner's `id` and `token`.
2. Scope `create_runner`. The page says administrator or Owner of the project; whether Maintainer
   is enough on every version is unverified. Instance or group settings can forbid runner
   registration.
3. On the host: `CI_SERVER_URL` and `CI_SERVER_TOKEN` in the environment, then
   `gitlab-runner register --non-interactive --executor shell`. The token is written to
   `config.toml`.

**Forgejo** (FJD `/admin/actions/registration.md`, FJR `/internal/app/cmd/cmd.go`,
`/internal/pkg/config/config.example.yaml`)

1. `POST /api/v1/repos/{o}/{r}/actions/runners` with `name` (and `ephemeral`) returns `id`, `uuid`,
   `token`. The route exists in 15.0.14 and 17.0.4 (FJ `/routers/api/v1/api.go`). Needs
   `write:repository` and repository administration.
2. On the host, no `register` command (it is deprecated): a config with
   `server.connections.<key>` = `url`, `uuid`, `token_url: file:<path>`, `labels: [<label>:host]`.
   `token_url` also supports `$CREDENTIALS_DIRECTORY` (systemd credentials).

**Gitea** (GT `/routers/api/v1/api.go`, `/routers/api/v1/shared/runners.go`, GTR
`/internal/app/cmd/register.go`)

1. `POST /api/v1/repos/{o}/{r}/actions/runners/registration-token` (`write:repository`, repository
   administration). The token is **reusable**: the same active token is returned until it is reset.
   Never store or show it.
2. On the host: `GITEA_RUNNER_REGISTRATION_TOKEN` in the environment (or `--token-file`), then
   `gitea-runner register --no-interactive --instance <url> --labels <label>:host`. Gitea has no
   API that registers a runner directly.

Forgejo and Gitea have no "locked" or "untagged" switch: a repository runner serves only that
repository (FJD `/admin/actions/security.md`), and picks jobs by label. How each server treats a
job with no `runs-on` is unverified. Organisation and instance runners with the same label could
also take the job, so use a label no other runner has.

### Running on the host

| | GitLab | Forgejo | Gitea |
|---|---|---|---|
| Mode | `shell` executor | `<label>:host` | `<label>:host` |
| Host needs | Bash, Git (git-lfs if the repository uses it) | Git 2.24.3+, Bash, **Node.js** for JavaScript actions | Git 2.34.1+, Bash; Docker for Docker actions |
| Token on disk | `config.toml` | config or token file | `.runner` file |

- GitLab's shell executor is **in maintenance mode** (security fixes, no new features); `run --user`
  runs jobs as that user. It ignores `image:` and `services:`. GLR `/docs/executors/shell.md`
- Forgejo runs `node` from `PATH` (FJR `/act/runner/action.go`). The pinned
  `actions/checkout` v7 is `using: node24`, so the host needs Node 24. Current
  `node-v24.24.0` from <https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt>:
  `linux-x64.tar.xz` `e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17`,
  `linux-arm64.tar.xz` `1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31`.
- Gitea Runner **downloads its own pinned Node 24.24.0** for host jobs (SHA-256 checked) unless
  disabled. GTR `/act/runner/node.go`, `/act/runner/run_context.go`
- Job code runs as the runner's user and **can read the runner's token**. FJD
  `/admin/actions/security.md#execution-on-host-host`
- Forgejo host jobs can leave background processes behind (FJD
  `/admin/actions/installation/binary.md`); Gitea Runner ends them with the job (GTR `/README.md`).

### Unregistering

| Host | On the host | Through the API (server gone) |
|---|---|---|
| GitLab | `gitlab-runner unregister` removes **only the runner manager** for an API-created runner | `DELETE /api/v4/runners/:id` (`manage_runner`), or `DELETE /api/v4/runners` with the runner's own `token` |
| Forgejo | stop the service, delete files | `DELETE /api/v1/repos/{o}/{r}/actions/runners/{id}` (`write:repository`) |
| Gitea | stop the service, delete files | same path (`write:repository`) |
| GitHub (existing) | `config.sh remove` | `DELETE /repos/{o}/{r}/actions/runners/{id}` (classic `repo`; fine-grained "Administration" write) |

Sources: GLR `/docs/commands/_index.md#gitlab-runner-unregister`, GL
`/doc/api/runners.md#delete-a-runner`, FJ and GT `api.go`, GH permissions page above. Keep the
runner's `id` from registration.

## 4. Can an outsider's change start a job on the project's runner?

| Host | Private repository | Public repository | Setting an API can read |
|---|---|---|---|
| GitHub | anyone who can fork (read access) can, if fork workflows are enabled | yes, after approval policy | private: `GET /repos/{o}/{r}/actions/permissions/fork-pr-workflows-private-repos` (`run_workflows_from_fork_pull_requests`); public: `.../fork-pr-contributor-approval` (`approval_policy`) |
| GitLab | no by default: fork pipelines run in the fork; a parent member can start one in the parent by hand | same | `ci_allow_fork_pipelines_to_run_in_parent_project` on the project (needs Maintainer; set it `false`); runner `access_level: ref_protected` |
| Forgejo | a read-only user's fork PR waits for approval; "Approve always" trusts the author afterwards | same, so a stranger once trusted can | **none found** |
| Gitea | a fork PR needs approval unless the author can write **or has a merged PR in the repository** | same, so a stranger with one merged PR runs without approval | **none found** |

- GH `/actions/reference/security/secure-use`, `/rest/actions/permissions`.
- GL `/doc/ci/pipelines/merge_request_pipelines.md`: external contributors cannot create pipelines
  in the parent; merge request pipelines from forks cannot use protected runners.
- FJD `/user/actions/security-pull-request.md`, FJ `/services/actions/trust.go`.
- GT `/services/actions/notifier_helper.go` (`ifNeedApproval`).
- `pull_request_target` workflows run without approval on Forgejo and Gitea, but use the base
  branch's workflow.

For FR-10215: on Forgejo and Gitea require a private repository. A stranger cannot fork what they
cannot read; people with read access remain a trust boundary, so say so. GitLab is the only one of
the three where a public project could be confirmed safe by API (setting `false` and a
`ref_protected` runner), and then only protected branches deploy.

## 5. Jobs and GitHub (FR-10218)

- Forgejo resolves short `uses:` against `https://data.forgejo.org` (FJD
  `/admin/config-cheat-sheet.md`, `/user/actions/reference.md`). The pinned commits of
  `actions/checkout`, `docker/setup-buildx-action`, `docker/build-push-action`,
  `docker/login-action` and `sigstore/cosign-installer` in `pins.ts` all answered `200` from
  data.forgejo.org's commit API.
- Gitea's `DEFAULT_ACTIONS_URL` is `github` by default; `self` takes actions from the instance.
  <https://github.com/go-gitea/gitea/blob/v28.5.0/custom/conf/app.example.ini>
- **Unverified:** whether buildx or cosign setup still downloads binaries from github.com.
- GitLab pipelines use no GitHub actions. With the shell executor they must not depend on
  `image:` or `services:`.
