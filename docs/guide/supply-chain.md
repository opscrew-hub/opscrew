# The image supply chain

Every image OpsCrew builds says what is in it and where it came from, and OpsCrew keeps the images
and the tools behind them current. This page shows how to read that record, how to sign images,
how updates reach you, and how deploys can be tagged and old images cleaned up.

## What is in an image, and where it came from

Each image is pushed to [GitHub Container Registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry) as `ghcr.io/<owner>/<repo>:<commit>` together
with two records:

- an **SBOM** (software bill of materials): every package in the image, with its version;
- a **provenance** record: the workflow run that built the image, the repository and the commit.

Anyone who can pull the image can read both. For a private repository, log in first with
`docker login ghcr.io`. Then:

```bash
docker buildx imagetools inspect ghcr.io/<owner>/<repo>:<commit> --format '{{json .Provenance}}'
docker buildx imagetools inspect ghcr.io/<owner>/<repo>:<commit> --format '{{json .SBOM}}'
```

`<owner>/<repo>` is your repository in lower case, and `<commit>` the full commit hash. An image
another [environment](environments.md) than prod built is tagged `<commit>-<env>` instead (for
example `<commit>-staging`), so two environments that build the same commit each keep their own
image. The deploy run's summary shows the image's tag and its digest; you can use the digest
instead of the tag (`ghcr.io/<owner>/<repo>@sha256:…`).

OpsCrew reads the provenance before it deploys an image it didn't just build:
[a promotion](environments.md#promotion) and [a rollback](rollback.md). Both deploy an image only
when this repository's deploy workflow built it, from a push to the branch that builds the
environment's images or from a run started by hand there (such as
`opscrew rollback --resume --deploy`), at the commit the image is tagged with. The deploy
workflow's verify job checks it again on GitHub's machines before its deploy job runs.

The provenance never holds a secret value or GitHub's event data, such as commit messages or email
addresses. Build values that are not secret can appear in it (see
[Values the build needs](builders.md#values-the-build-needs)).

## Signing images

Signing is off by default, and it works only for a repository on GitHub. Elsewhere the interview
doesn't offer it. A plan with `supplyChain.sign: true` is refused on Forgejo and Gitea; on GitLab,
Azure DevOps and Bitbucket nothing is signed, and design, provision and status warn you.

When it is on, the deploy workflow signs each image with
[cosign](https://docs.sigstore.dev/)'s keyless signing: there is no key to keep, and the signature is stored next to the image. Turn it on in the interview, or with `supplyChain.sign: true` in
`opscrew/plan.yaml`, then run `npx opscrew provision`.

**For a private repository, signing makes its name public.** Keyless signatures are recorded in
[Sigstore](https://www.sigstore.dev/)'s public transparency log, and each entry shows the repository's name and the path of the
deploy workflow. OpsCrew says so in the interview before you turn it on.

To check a signature, with cosign installed:

```bash
cosign verify ghcr.io/<owner>/<repo>@sha256:<digest> \
  --certificate-identity "https://github.com/<Owner>/<Repo>/.github/workflows/opscrew-deploy.yml@refs/heads/main" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

The image name is in lower case, but the identity is not: write `<Owner>/<Repo>` exactly as GitHub
spells your repository, as in its address on github.com (for example `Acme/Shop`). The signature
records that spelling, and cosign compares it letter for letter. The identity is the deploy
workflow on your deploy branch: use your branch instead of `main` if it has another name, and the
path in `cicd.workflowPath` (in `opscrew/plan.yaml`) if you changed it. With several
[environments](environments.md), the identity is the workflow of the environment that built the
image, such as `.github/workflows/opscrew-deploy-staging.yml`: a promoted environment signs nothing
and checks its source's signature. To accept any workflow of
your repository instead, replace `--certificate-identity "…"` with
`--certificate-identity-regexp '^https://github.com/<Owner>/<Repo>/'`.

## Updates with Dependabot

OpsCrew pins every image and tool it uses to an exact version, and GitHub's [Dependabot](https://docs.github.com/en/code-security/dependabot) keeps most
of those pins current. When your repository has no `.github/dependabot.yml`, the pull request that
`npx opscrew provision` opens with the deployment setup adds one, together with the deploy workflow
and the [Compose](https://docs.docker.com/compose/) files it watches, so Dependabot's first check finds them. It covers:

- your app's packages ([npm](https://www.npmjs.com/), [pnpm](https://pnpm.io/) and [Yarn](https://yarnpkg.com/), [Bun](https://bun.sh/), [pip](https://pip.pypa.io/), [Poetry](https://python-poetry.org/), [Pipenv](https://pipenv.pypa.io/), [uv](https://docs.astral.sh/uv/), [Bundler](https://bundler.io/), [Go](https://go.dev/) modules,
  [Composer](https://getcomposer.org/), [Cargo](https://doc.rust-lang.org/cargo/), [NuGet](https://www.nuget.org/), [Maven](https://maven.apache.org/) or [Gradle](https://gradle.org/), whichever your app uses);
- the base images of the Dockerfile, when the image is built from one;
- the images in OpsCrew's Compose files (`opscrew/runtime`): [Postgres](https://www.postgresql.org/), the cache, [Caddy](https://caddyserver.com/) and the
  others;
- the [GitHub Actions](https://github.com/features/actions) in your workflows.

Dependabot checks weekly. Minor and patch updates come grouped, one pull request per ecosystem, so
you get few of them. Major updates of your libraries come as separate pull requests. The [Node.js](https://nodejs.org/),
[Python](https://www.python.org/), Caddy and Postgres images get no major updates at all: a new major version can break your
app's libraries, and a new Postgres major cannot read the old one's data. MySQL, MariaDB, MongoDB and Meilisearch get patches only, since their minor
versions can need a migration too. Those moves are yours (see
[Runtime versions](builders.md#runtime-versions)).

When your repository already has a Dependabot configuration, OpsCrew leaves it as it is and lists
the entries it would add, in the output of `npx opscrew provision` and in that pull request.

When Dependabot updates a pin in a file OpsCrew generated, OpsCrew keeps the newer pin on the next
`npx opscrew provision` and does not put the old one back.

Dependabot cannot update the pins in the deploy workflow's own build steps: the [Buildpacks](https://buildpacks.io/) builder
and run images, [Railpack](https://railpack.com/)'s frontend, the [pack](https://github.com/buildpacks/pack) and Railpack versions, and [Trivy](https://trivy.dev/). Those pins move with
OpsCrew's releases: update OpsCrew and run `npx opscrew provision` to get the new ones.

## When an image changes

A new image reaches an app you already deployed only through your repository, so you see it before
it runs:

- **A new version in the tag** (for example `caddy:2.11.7-alpine` to `caddy:2.11.9-alpine`) comes with
  Dependabot's pull request, or with the first `npx opscrew provision` after you update OpsCrew.
- **A database's patch** comes with provision too, also when its line still has the tag of an older
  OpsCrew that names only the release line (`postgres:17-alpine`, `mysql:8.4`). OpsCrew knows which
  version is inside every image it has pinned, so it replaces those with the one it pins now.
  PostgreSQL, MySQL, MariaDB, MongoDB and Valkey carry their full version in the tag since this release,
  for example `postgres:17.12-alpine`.

What `npx opscrew provision` does with the image of a database, cache or queue in your Compose file. It
looks at each service by its name, so two databases can have different versions:

| Your repository has | What provision does |
|---|---|
| The same image as OpsCrew's, under any of its tags | Nothing: the line stays and nothing restarts |
| An older image that OpsCrew pinned before, of the same major version | Writes the image OpsCrew pins now |
| A newer version, in any variant (`postgres:17.13-bookworm`), with or without a digest | Keeps yours |
| A tag without the full version (`postgres:17-alpine`, `latest`), with an image OpsCrew doesn't know (Dependabot refreshed it, for example) or without a digest | Keeps yours and says so, since it may be newer |
| Another major version, or another release line of MySQL, MariaDB or MongoDB | Keeps yours: that move is your choice |
| An older version, or an image of another project or registry | Writes the image OpsCrew pins now, and names both |

**To take a kept image further:** the message names the file, the service and the image to write there.
When you know yours is older, write that image in the line and run `npx opscrew provision` again. Or
leave it: Dependabot goes on with that line.

Nothing changes on the server until you merge the pull request and the deploy runs. That deploy
recreates the containers whose image changed, so **a database, cache or queue with a new image
restarts once**, and your app cannot reach it until it is up again, usually for a few seconds. Its data
stays where it is. Provision's approval and its pull request name each of these services with the
version it has and the one it gets, for example "PostgreSQL `db`: 17.11 to 17.12". Merge it at a quiet
hour. On [your own Docker Swarm](docker-swarm.md#a-databases-patch-on-a-swarm) there is no pull
request: the restart comes with the deploy you approve.

- **A snapshot first.** Where a deploy takes a
  [snapshot before each release](rollback.md#snapshots-before-each-release), it takes that one before
  such a service restarts, with the version that wrote the data. A stopped one is started for it. If the
  copy fails, the deploy stops and the database goes on as it was. With too little disk space the deploy
  goes on without a snapshot and warns, except for a database with pgvector, which then stays on its
  image.
- **A database that isn't healthy** can't be copied, and another image may be what repairs it. The deploy
  warns, starts it on that image, and takes the snapshot once it is healthy.
- **Take one yourself** before you merge or approve
  [in your Portainer](portainer-target.md#how-new-versions-reach-portainer) and
  [on a Swarm](docker-swarm.md#a-databases-patch-on-a-swarm): a deploy takes none there.
- **Reverting the pull request takes the database back** to the older version at the next deploy. Few
  databases promise that an older version can open data a newer one wrote, and the next
  `npx opscrew provision` proposes the new image again. When only your app is the problem, revert your
  app's change instead.
- **MongoDB 8.0.34 on Ubuntu's 7.0 kernels:** it refuses to start there (its log says `MongoDB cannot
  start`, [SERVER-121912](https://jira.mongodb.org/browse/SERVER-121912)), so after an update to such a
  kernel and a restart of the server, the database stays down. This release's 8.0.40 repairs it where the
  kernel is based on Linux 7.0.14 or newer: run `npx opscrew provision` and merge. Which kernels MongoDB
  still refuses is in [Databases](databases.md).
- **With a [standby](databases.md#read-replicas-and-a-standby),** the standby's server is updated before
  the primary's, as PostgreSQL advises. After you switched to the standby, it is the other way round
  for the length of one deploy. PostgreSQL works with two patches of the same major version side by side.
- **pgvector** moves from 0.8.7 to 1.0.0 with this release, and the deploy updates the extension in your
  database. Version 1.0 changes some of its search defaults: read
  [pgvector's notes](https://github.com/pgvector/pgvector#upgrading) before you merge.

The web server in front of your apps (Caddy, nginx or OpenLiteSpeed, with kamal-proxy) is shared by
every app on that server. When OpsCrew changes it, the next deploy of any of those apps recreates it,
and all of them are unreachable for a moment.

**Your own Caddy rules** (`opscrew/proxy/additions.caddy`): Caddy 2.11.8 and later refuse some lines they
accepted before, such as two `expression` lines in one matcher, a TLS version written `TLS1.3` instead
of `tls1.3`, and two `basic_auth` users with the same name. `request_body` with `max_size` now answers
413 as soon as the announced size is over the limit. Compare your rules with Caddy's
[list of breaking changes](https://github.com/caddyserver/caddy/releases/tag/v2.11.8) before you merge
the new image.

The versions of Portainer, Headscale, Beszel, Gitea, Prometheus, Loki, Grafana and Alloy are recorded in
`opscrew/plan.yaml` when you turn them on. They stay there when you update OpsCrew, also on a Docker
Swarm, and keep the digest they were installed with.

**A language version Buildpacks no longer builds:** the Buildpacks builder has only the newest releases of
[Go](https://go.dev/), [Java](https://dev.java/), [.NET](https://dotnet.microsoft.com/) and
[Ruby](https://www.ruby-lang.org/), so a new builder can drop the version recorded in your plan. Then
`npx opscrew provision`, `dns` and `workflows update`, and `secure` when it opens or closes public SSH, stop
before they change anything and name the next version it has. Move the app to that version, or run `npx opscrew design` to keep yours and build
it with [Railpack](https://railpack.com/). Until you do, the workflow in your repository goes on
deploying with the builder it has.

A database on its own machine in AWS (EC2) keeps the image it was created with. A new pin reaches
only machines created later.

**PostgreSQL 17.12:** the update needs no dump and restore. PostgreSQL's
[release notes](https://www.postgresql.org/docs/release/17.12/) advise `REINDEX`
afterwards for B-tree indexes on `bpchar` columns without a length (`CHAR(n)` is not affected) and for
`pg_trgm` indexes that use `gist_trgm_ops`, and for a GIN index only if you suspect it returns wrong
rows. If you ever ran `REINDEX CONCURRENTLY`, it may have damaged the index of a TOAST table (where
large values are stored), which shows as "missing chunk number" errors: `REINDEX` of that table
repairs it. If you make your own incremental backups (`pg_basebackup --incremental`), take a new full one.
Its image also moves from Alpine 3.24 to 3.25, with ICU 78.3 instead of 78.1: if you use ICU collations,
look for a "version mismatch" warning about a collation in the database's log after the restart, and if there is
one, rebuild the indexes it affects and run `ALTER COLLATION … REFRESH VERSION`.

## Deploy tags

OpsCrew can tag each deploy that passes its health check. The tag is named after the time of the
deploy in UTC, such as `deploy-20261018-142233`, and points at the deployed commit, so you can see
what ran when and find the version to go back to. Optionally, each tag also gets a GitHub Release
that names the image's digest. A deploy that fails gets neither. Deploy tags work only for a
repository on GitHub: OpsCrew refuses the setting on Forgejo and Gitea, and on GitLab, Azure DevOps
and Bitbucket it tags nothing and warns you.

Tags are off by default. Turn them on in the interview, or in `opscrew/plan.yaml`:

```yaml
cicd:
  deployTags:
    enabled: true
    release: true   # also a GitHub Release with the image digest
```

then run `npx opscrew provision`. Only the tagging step may write to your repository. Tags made by
the deploy start no other workflow, so do not build anything that waits for them.

## Old images are cleaned up

This is for GitHub Container Registry; for Forgejo and Gitea see
[Old images stay in the registry](runners.md#old-images-stay-in-the-registry).

Each deploy adds an image to GitHub Container Registry. After each healthy deploy, OpsCrew keeps the
newest 10 deployed images, with their SBOM, provenance and signature, and deletes older ones. It
never deletes the image that is running or the one before it, so the previous version stays
available. Images you tagged yourself are kept too. The intermediate images that Buildpacks and
Railpack builds leave behind are always deleted. Each environment's deploy deletes only the images
its own builds made, so it never deletes another environment's, and each environment keeps its
newest 10 however many the others build. Leftover parts of images with no tag are deleted only once
they are 30 minutes old, so an image another environment is pushing at that moment is never
touched.

Each healthy deploy also labels the image its [environment](environments.md) now runs
`opscrew-<env>` (`opscrew-prod` for prod) and the one before it `opscrew-<env>-previous`.
These tags only label the images; deploys always name the digest. Cleanup never deletes an image
with such a label, so every environment keeps what it runs and what it ran before, which
[promotion](environments.md#promotion) and [rollback](rollback.md) use. After a rollback,
`opscrew-<env>` names the version rolled back to and `opscrew-<env>-previous` the one rolled back
from. A rollback deletes no image, since nothing is built. Cleanup finds the app's environments by
their deploy workflows in the repository: once an environment is removed and its workflow is gone,
its labels keep nothing, and neither does any other `opscrew-` tag that names no environment.

To keep more or fewer, set `cicd.imageRetention.keep` (2 to 100) in `opscrew/plan.yaml`. To keep
every deployed image, set `cicd.imageRetention.enabled: false`. Then run `npx opscrew provision`.
