# Specification: Publish to a Git host, with your own runner (102)

**Feature:** `102` · **Issue:** [#384](https://github.com/opscrew-hub/opscrew/issues/384) · **Target release:** 0.2.18

## Goal

A local project or a template gets a private repository on the user's Git host in one approved
step, and its deploys can run on the user's own server there, without a GitHub account.

## What exists

- Deploys work on GitHub, GitLab, Forgejo, Gitea and Azure DevOps (`packages/git-platforms`), once
  the user has made the repository and pushed to it.
- **Gap found while planning (2026-12-23):** OpsCrew installs a runner only for GitHub. The clients
  for GitLab, Forgejo and Gitea can ask for a runner token, but nothing installs those runners,
  although 042's T4210, 043's T4308 and the guide said so. Wave 2 builds it.

## Functional requirements

### Publishing

- **FR-10201 (command):** `opscrew publish --to <platform>` creates a repository and pushes the
  current branch to it. `--host`, `--owner` and `--name` choose where; the defaults are the
  platform's own host, the token's user and the folder's name. GitHub, GitLab, Forgejo and Gitea
  are supported. The others are refused with a plain message before anything changes.
- **FR-10202 (always private):** the repository is created private. There is no option for a public
  one.
- **FR-10203 (what leaves the computer):** before asking, it shows the host, owner, name and branch,
  the number of commits, and every file, grouped by folder. A folder that isn't a Git repository yet
  gets one, with a first commit of exactly the files shown.
- **FR-10204 (never sent):** ignored files, `.opscrew/`, `.env` files other than examples, private
  keys, age keys and Terraform state. One of these that is already committed stops the run and is
  named. OpsCrew's recovery copy (`secrets.sops.json`) is committed by design, so it is sent, but
  only while every value in it is encrypted; otherwise it stops the run too.
- **FR-10205 (secrets in files and history):** OpsCrew's secret rules run over the files and over
  every commit to be pushed. A finding stops the run, naming the file, the commit and the kind,
  never the value. A history too large to check in full stops too, and says so.
- **FR-10206 (approval):** one approval, bound to a hash of the destination, the commit to push and
  the file list. If any of them changed since, nothing is created.
- **FR-10207 (never overwrite):** a repository that exists and isn't empty is refused, unless its
  branch holds an ancestor of the local commit or the same commit. Nothing is force-pushed.
- **FR-10208 (existing remotes stay):** `origin` is added only when there is none. An `origin` that
  points elsewhere is refused before anything changes, and the message says how to rename it.
- **FR-10209 (run again):** a second run finishes what the first left: a repository without the
  push, or a push without `origin`. A finished one says so and changes nothing.
- **FR-10210 (the token):** it comes from the environment or OpsCrew's stored credentials. It is
  never in a command's arguments, the remote's address, `.git/config`, a log or the audit log.
- **FR-10211 (what next):** it ends with the commands that go on, as `opscrew status` names them.

### Runners on the other hosts

- **FR-10212 (install):** `environment.runner: server` and `host` install the platform's official
  runner for GitLab, Forgejo and Gitea: a pinned version checked by its SHA-256, under the user and
  folder GitHub's runner uses, through the same host plan step and approval.
- **FR-10213 (one project only):** the runner is registered for that one repository, with only the
  environment's own label or tag, and takes no untagged jobs.
- **FR-10214 (the token):** it is fetched while the plan is applied, passed on standard input and
  never stored by OpsCrew or shown, as with GitHub's.
- **FR-10215 (outside code):** a repository that isn't private is refused. Forgejo and Gitea have no
  setting OpsCrew could read to confirm that an outsider's change can't start a job (research 4),
  and one rule for the three hosts is easier to trust. The guide says
  plainly who can still start a job there: on GitLab whoever can push to a protected branch, on
  Forgejo and Gitea whoever can push any branch, and which outside changes run without an approval.
- **FR-10216 (removal and rerun):** changing the choice, or `destroy`, removes the service, its
  registration and its folder. A failed install is finished or undone by the next run. A runner
  removed on the host is registered again.
- **FR-10217 (status and drift):** `status` and `drift` report these runners as they do GitHub's.
- **FR-10218 (jobs need no GitHub):** the workflow's jobs run on that runner with no GitHub
  credentials. Where a job still fetches something from GitHub, the guide says what and how to
  mirror it. With `runner: server`, only the jobs that act on the server run there: the production
  server never builds the image, on any host. A runner machine (`runner: host`) may build.
- **FR-10219 (versions):** before any change, a host that is too old for the pinned runner is
  refused with the version it needs: Forgejo 15, Gitea 1.26.2.

### Two apps on one server

- **FR-10220 (joining from another host):** a second app whose repository is on GitLab, Forgejo,
  Gitea, Bitbucket or Azure DevOps can ask to join a first app's server (feature 095), and a first
  app there can export the server's facts and let a second app join, all in the user's own
  terminal. The join request names a GitHub repository as `owner/repo`, as today, and any other as
  its `https://` address without credentials. Facts sealed to a repository's Actions key stay
  GitHub only.

## Out of scope

- **Repositories encrypted on the user's side, and trust grants for devices.** Both are asked for in
  #384, and both need their own key handling and threat model. They stay on the roadmap as a
  separate feature.
- Bitbucket and Azure DevOps, for publishing and for runners OpsCrew installs.
- A public repository, or changing a repository's visibility.

## Success criteria

- **SC-10201:** for each of the four platforms, a fake server sees one repository created and one
  push. A second run makes no change.
- **SC-10202:** stopping after each step, then running again, ends in the same state.
- **SC-10203:** a planted key in an old commit stops the run before any request that changes
  something.
- **SC-10204:** a web app and a native LinuxGSM game each render and provision on Gitea and on
  GitLab with `runner: server`, with no GitHub token in the environment.
- **SC-10205:** GitHub's rendered workflows and host plans stay byte-identical.
