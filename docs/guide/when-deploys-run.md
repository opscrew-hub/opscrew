# When a push deploys your app

Each deploy workflow OpsCrew writes runs on a push to the branch its environment follows, but only
when the push changes a path the run reads. A push that changes only your README, another app's
folder or OpsCrew's reports deploys nothing.

Where [you release the app yourself](releases-from-your-computer.md), no push deploys.

A push doesn't deploy either while the environment's deploys are paused: after
[a rollback](rollback.md#deploys-pause-after-a-rollback), until `npx opscrew rollback --resume`,
and while a service [moves between your servers](split-placement.md). The run still builds the
image, skips its deploy job, and says why in its summary, unless the push changes nothing your app
uses ([below](#pushes-that-change-nothing-your-app-uses)).

## The paths a deploy reads

A push deploys the app when it changes any of these:

- **The app's folder** (`app.buildContext` in `opscrew/plan.yaml`), with everything in it.
- **The folders and files in `app.sharedPaths`**: what the build uses outside the app's folder,
  such as the workspace packages of a monorepo.
- **The repository root's files, except Markdown**, for a [Node.js](https://nodejs.org/) site in a folder: the
  workspace's `package.json`, lockfile and workspace file, `.npmrc`, `tsconfig.base.json`,
  `turbo.json` and the like.
- **The Dockerfile** the app's image is built from, also when it lies outside the app's folder.
- **The files OpsCrew wrote that the run reads**: the compose file, the proxy's configuration and
  the other files the deploy copies to the server, or the [Portainer](https://www.portainer.io/) stack.
- **The environment's `plan.yaml` and encrypted [recovery copy](secrets-recovery.md)** on targets
  that `opscrew values` supports (cloud servers, own servers other than `localhost`, Cloudflare
  Workers and GitHub Pages), so merging a pull or merge request from `opscrew values set` or
  `values unset` deploys the changed values once. Workflows for Portainer, own Docker Swarm,
  hosting accounts, SFTP, previews and `localhost` are unchanged and do not include `plan.yaml`
  in their push filter.
- **The workflow file itself.**

An app whose folder is the repository root reads nearly everything, so its deploy runs on any
push except one that changes only OpsCrew's own files under `opscrew/`, other deploy workflows, or
the folders of the repository's other apps.

## Add a folder the build uses

Design fills `app.sharedPaths` with the local workspace packages it finds your build using. When
your build reads something else outside the app's folder, add it to `opscrew/plan.yaml`:

```yaml
app:
  sharedPaths:
    - packages/ui
    - packages/config
    - shared/theme.css
```

Each entry is a path from the repository root: a folder (with everything in it) or a single file.
`.` stands for the whole repository, so every push deploys. A later `opscrew design` keeps your
entries. On a server, run `npx opscrew workflows update` to write the workflow again with the new
paths and nothing else ([how it works](workflow-updates.md#writing-the-workflow-again)), or
`npx opscrew provision`, and merge its pull request.

## Skip paths that don't change your app

An app at the repository root deploys on nearly every push, and an app's folder can hold files its
image never uses. List the paths whose pushes shouldn't deploy in `cicd.skipPaths`:

```yaml
cicd:
  skipPaths:
    - docs/**
    - specs/**
    - "*.md"
    - .github/ISSUE_TEMPLATE/**
```

A push that changes only listed paths starts no run of the deploy workflow: GitHub doesn't start
it, so nothing builds or deploys.

- Each entry is a GitHub path pattern from the repository root, also for an app in a folder
  (`apps/web/docs/**`, not `docs/**`, for docs inside `apps/web`).
- `*` stays inside one folder and `**` crosses folders: `*.md` matches `README.md` at the root
  only, `**/*.md` matches Markdown in every folder. Quote an entry that starts with `*`.
- Write the paths without a `!`: OpsCrew adds it.
- The deploy's own files still deploy. The Dockerfile, the files OpsCrew wrote that the run reads,
  `app.sharedPaths` and the workflow file come after your entries, so a pattern such as `**` never
  leaves them out.
- A later `opscrew design` keeps the list.
- Each environment's plan has its own list. `opscrew env add` starts a new environment with prod's;
  after that, a change to one doesn't change the other.
- On a server, run `npx opscrew workflows update` to write the workflow again with the list and
  nothing else, or `npx opscrew provision`, and merge its pull request.

> **Warning:** never list a path the app's image reads. A push that changes only such a path
> deploys nothing, so the change waits for the next deploy. Markdown can be the app's public
> content: a docs site, a blog or a CMS's pages often are. List `*.md` only when your app doesn't
> serve it.

A push that changes only skipped paths no longer rebuilds the image either. When your Dockerfile
starts from a floating tag (such as `node:22` without a digest), the newer base image arrives with
the next code push, or when you run the deploy workflow by hand (see below).

The list works on GitHub Actions and on Forgejo or Gitea Actions. GitLab CI, Azure Pipelines and
Bitbucket Pipelines don't take it: OpsCrew refuses a plan that sets it for them. A managed cloud
target (AWS, Azure or Google Cloud) doesn't take it either: its services' deploy workflows have no
path filter, and OpsCrew keeps one rule for every managed cloud, an ec2-compose host included;
remove the list there.

## Pushes that change nothing your app uses

The skip list keeps GitHub from starting a run. A run that does start still builds and deploys
only when the push changes a file your app's image or its deploy reads.

1. After each healthy deploy, the workflow labels the image the environment runs `opscrew-<env>` in
   the registry (prod's is `opscrew-prod`). The image's build record, its provenance, names the
   commit it was built from.
2. A push's run starts with the job **Check what changed since the running version**. It reads
   that commit from the label, fetches it with the run's own token, and lists the files changed
   between it and the push.
3. When neither the image nor the deploy reads any of them, the run ends there: nothing is built,
   scanned, pushed, deployed or labelled. The next push compares with the same running commit, so
   it also sees the files this push changed.

What the image reads:

- **A Dockerfile build, or Railpack without a `railpack.json`:** the build context
  (`app.buildContext`) except what its ignore file leaves out, by Docker's rules. A Dockerfile
  build reads `<Dockerfile>.dockerignore` when there is one, else the build context's
  `.dockerignore`; Railpack reads only the latter. The Dockerfile, the ignore file and a
  Dockerfile build's `<Dockerfile>.dockerignore` always count, even when the ignore file lists
  them.
- **Buildpacks, or Railpack with a `railpack.json`:** every file in the build context, so a push
  that starts the workflow deploys, unless no file changed since the running commit (a push that
  reverts to the tree the environment runs, say).
- **An ignore file OpsCrew can't translate exactly:** every file in the build context too. That's
  a file with a lone `!`, a `\` escape, a `]` or `^` outside a character class, a class with more
  than letters, digits, `_`, `.` and ranges, or a control character in a pattern, or one with
  more rules than a GitHub step holds (21,000 characters).

What triggers a deploy besides the image: the paths under [The paths a deploy reads](#the-paths-a-deploy-reads)
other than the app's folder (the Dockerfile, `app.sharedPaths`, the files OpsCrew wrote that the
run reads, the workflow file), the environment's `plan.yaml` on supported server targets, and the
encrypted [recovery copy](secrets-recovery.md) of your secrets.

A run deploys in full in each of these cases, and the check job's log says which in a line
starting with `This run deploys:`:

- A changed file is read by the image, or triggers a deploy (runtime, workflow, plan, or recovery
  copy).
- The registry has no `opscrew-<env>` label yet, the label's provenance names no single commit, or
  the job can't read the registry.
- Git can't fetch the running commit: the repository no longer has it (after a force-push), or Git
  can't reach the repository.
- The ignore file or `railpack.json` differs from the one `opscrew provision` read when it wrote
  the workflow, or was added or removed since: also a `<Dockerfile>.dockerignore` added beside the
  Dockerfile when the build read the context's `.dockerignore` or none, since the build then reads
  it instead. The run's summary then says to run `opscrew provision`, which writes the workflow
  again with the new rules.
- A changed path holds a character Git quotes in its file lists, such as a double quote, a
  backslash or a control character.
- A changed path holds a character outside ASCII, the ignore file has a `?` or a `[^...]` class,
  and the runner's `awk` can't read UTF-8 (mawk and busybox's `awk` can't; gawk can).
- A changed path's name isn't valid UTF-8, the ignore file has a `?` or a `[^...]` class, and the
  runner's `awk` reads UTF-8: it then matches no rule to that path.
- `awk` gives no answer OpsCrew knows, as an `awk` that failed does.

When the check job fails, the run builds and deploys as it did before the check. A run started by
hand, a rollback, a move's run and a promotion don't compare at all.

Line endings don't matter: the ignore file and `railpack.json` give the same result with Windows
(CRLF) or Unix (LF) line endings, on your computer and on the runner.

While the environment's deploys are paused, a push that changes nothing your app uses ends after
the check, without the pause's notice: it built nothing that waits for a deploy.

A skipped push doesn't rebuild the image. When your Dockerfile starts from a floating tag, the
newer base image arrives with the next deploy.

**Where to read why a run skipped:** the run's summary on GitHub, under **Nothing to deploy**,
names the commit the environment runs, counts the files changed since then and lists up to 20 of
them. The run also shows the notice `Nothing to deploy`.

**To deploy anyway**, run the deploy workflow by hand: **Run workflow** on its page in the
repository's **Actions** tab, on the branch the environment follows, or
`gh workflow run opscrew-deploy.yml --ref main` for prod on `main`. A run started by hand builds
and deploys without the check. Re-running a push's run checks again, so only **Run workflow**
forces a deploy.

The check covers apps on a server (one OpsCrew created, your own, a computer at home, the computer
you work on, or several servers) and on Portainer, with GitHub Actions or Forgejo or Gitea
Actions. These always deploy in full on each push that starts their workflow: a hosting account
(a control panel or SFTP), a site on Cloudflare Workers or GitHub Pages, and GitLab CI, Azure
Pipelines and Bitbucket Pipelines. A promoted environment has no push trigger, and a preview
environment builds each pull request.

## Which version a run put live

On a server, or the computer you work on, every deploy says in one fixed line of its log which
image it put live. GitHub, Forgejo and Gitea write it into the run's summary too:

```text
opscrew-deployed: prod 9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d sha256:12ab34cd56ef12ab34cd56ef12ab34cd56ef12ab34cd56ef12ab34cd56ef12ab
opscrew-deployed: prod none held
```

- **The first form** names the environment, the commit the image was built from, and the image's
  digest. It comes once the new version passed its health check. After a rollback or a promotion it
  names the older commit. The commit is `-` when the image doesn't say it: GitLab, Azure DevOps and
  Bitbucket read it from the image, and one built before OpsCrew 0.2.18 doesn't have it.
- **The second form** means the run put nothing live, and why: `waiting` (a move holds the app),
  `paused` (deploys are paused) or `held` (a restore, a credential rotation or a database promotion
  holds the app). A deploy that a hold refuses fails, and still prints this form.
- **During a move** to another server (`opscrew retarget`), the runs that deploy to the new server
  say `waiting`, also one that starts the app there: the move checks the app itself and can still go
  back. The first deploy after the switch is the first run that names the version. Hold your pushes
  between the maintenance window and the switch: a run then fails its check through your domain,
  which still leads to the stopped old side.
- **When a Docker game server moves** with `opscrew game migrate`, its run on the copied data starts
  and checks the game itself, so it names the version. If the migration is then rolled back or
  aborted, the native game runs again and no run says so: the last line no longer holds.
- **An app that runs on several servers** gets the line once for each of them. A copy that the
  autoscaler keeps stopped counts too: it has the new version for when it starts.
- **No line** comes from a run that skipped its deploy, from a canary's start, or from a deploy that
  failed before the new version passed its check. A later step can still fail after the line.

On GitLab and Azure DevOps the deploy job prints the line after the health check on the server. The
check of your public address is a later job, so look at that one too. A native game server, Portainer,
a hosting account, a site without a server and the managed clouds don't print the line.

A program that reads the line should follow these rules, since your app's build and its own commands
can print text that looks the same:

- **Read only the deploy job's log.** On GitHub, Forgejo and Gitea, take the first form only from the
  step **Say what was deployed**. When deploys are paused there, the deploy job doesn't run, and the
  job **Report the deploy pause** prints the second form.
- **Trust the first form only when the job succeeded.**
- **Match the whole line,** after you remove the time the Git host puts before it. `prod` is the
  environment's name:

  ```text
  ^opscrew-deployed: prod ([0-9a-f]{40}|-) (sha256:[0-9a-f]{64}|-)$
  ^opscrew-deployed: prod none (waiting|paused|held)$
  ```

- **Take the last line that matches.**
- **Don't rely on the run's summary alone.** The line is missing there when the summary couldn't be
  written.

## Pushes with many files

[GitHub](https://github.com/) looks at only the first 3,000 changed files of a push when it checks a workflow's paths. A
push that changes more files (a large merge, a mass rename) can skip a deploy even though it
changed the app. When that happens, run the workflow by hand: open the repository's **Actions**
tab on GitHub, pick the app's deploy workflow and choose **Run workflow** on the deploy branch.
