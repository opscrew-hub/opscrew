# When a push deploys your app

Each deploy workflow OpsCrew writes runs on a push to the branch its environment follows, but only
when the push changes a path the run reads. A push that changes only your README, another app's
folder or OpsCrew's reports deploys nothing.

A push doesn't deploy either while the environment's deploys are paused: after
[a rollback](rollback.md#deploys-pause-after-a-rollback), until `npx opscrew rollback --resume`,
and while a service [moves between your servers](split-placement.md). The run still builds the
image, skips its deploy job, and says why in its summary.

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

## Pushes with many files

[GitHub](https://github.com/) looks at only the first 3,000 changed files of a push when it checks a workflow's paths. A
push that changes more files (a large merge, a mass rename) can skip a deploy even though it
changed the app. When that happens, run the workflow by hand: open the repository's **Actions**
tab on GitHub, pick the app's deploy workflow and choose **Run workflow** on the deploy branch.
