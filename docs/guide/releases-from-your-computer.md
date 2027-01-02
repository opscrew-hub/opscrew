# Release from your own computer, without a pipeline

Usually a push to your Git host deploys your app. So whoever can change that pipeline, or takes over the Git
host, can change what runs on your server. You can take the pipeline away. Then a new version goes live only
when you run `npx opscrew release` on your computer and approve it.

You need this if you don't want to trust your Git host with your server. It costs some comfort: nobody else's
merge deploys, and your computer has to be there for each release.

## What it stops, and what it doesn't

**It stops** whoever takes over your Git host, or steals a login to it, from:

- putting another version on your server, or starting, changing or stopping the app there;
- reading the app's deploy secrets there;
- logging in to your server with a key from there.

**It doesn't stop:**

- **Bad code that you release yourself.** Whoever can change the repository can still put something into it. A
  merged pull request, a dependency or a base image can hold something bad. Each release shows what changed.
  Look at it before you approve.
- **Somebody who takes over your computer.** It has the keys now.
- **The Git host reading your code,** showing something false on its website, or keeping a commit from you.
- **Damage done before the move.** OpsCrew can't tell whether somebody changed your server already. If you think
  that the Git host or its pipeline was taken over, don't move the old server over. Set up a new one and
  replace every secret.

Whoever releases can do anything on the server, since the files that start the app come from the commit.

What ran in your pipeline no longer stops a release. Your tests don't run before one. The image is scanned
for known vulnerabilities, and the scan only reports.

## What you need

- One server that runs only this app: a server OpsCrew creates or [one you already have](own-server.md).
- An app with a Dockerfile, yours or the one OpsCrew writes.
- On your computer: the repository and [Git](https://git-scm.com/). You need [Docker](https://www.docker.com/)
  too when the server has too little memory to [build the image](#where-the-image-is-built-and-how-long-it-takes).

## Start without a pipeline

For an app that isn't on a server yet:

```bash
npx opscrew env set prod --runner none --secrets server
npx opscrew provision
```

Merge the pull request. It deploys nothing. Then get it and release:

```bash
git pull
npx opscrew release
```

`--secrets server` keeps the [deploy secrets on your server](server-secrets.md). A release needs them there.

## Move an app that a pipeline deploys

1. **Say what you want,** then start the move:

   ```bash
   npx opscrew env set prod --runner none --secrets server
   npx opscrew provision
   ```

2. **Approve each step.** OpsCrew first checks that the server has the secrets and can take a release. Only then
   it takes the pipeline's access away, and asks before each step:
   - the runner goes from your server;
   - the Git host's copies of the deploy secrets are deleted;
   - the deploy key is replaced, so the old one opens nothing any more.
3. **Merge the pull request.** It takes the pipeline itself away. Until then OpsCrew says that a push still
   starts it.
4. **Replace the secrets that were at the Git host.** OpsCrew names them. Whoever read one there still knows it
   ([how to replace them](server-secrets.md#replace-the-values-that-were-there)).
5. **Release:** `git pull`, then `npx opscrew release`.

You can stop at any step. OpsCrew says how the app is deployed now, and `npx opscrew provision` goes on from
there. `npx opscrew status` and `npx opscrew verify` say when the move is complete and what is still missing.

Good to know:

- **A secret that another app or environment still reads** stays at the Git host. OpsCrew names it during the
  move, and the move is complete without it. Whoever takes over the Git host can still read that secret, though.
- **OpsCrew asks the server which keys log in to it.** It says that the move is complete only when the
  pipeline's key isn't among them. A key that isn't from this computer is listed by its fingerprint.
- **On GitLab, `.gitlab-ci.yml` stays.** GitLab runs only that file, and your other environments and apps need
  it. OpsCrew writes it again without this app's deploy. If you edited the file, OpsCrew asks before it replaces
  it, and stops before any change when you say no. A file that is only yours stays as it is.
- **The first release may not list what changed.** It can only when GitHub says which commit the running version
  was built from. On the other Git hosts OpsCrew says that it doesn't know.
- **On Bitbucket, the move deletes `bitbucket-pipelines.yml`.** Bitbucket runs only that file. If you edited it,
  OpsCrew asks before any change, and stops when you say no. To keep your own pipelines, first take OpsCrew's
  deploy out of the file, with every line that names OpsCrew, and commit that. If the file also has pipelines of
  the OpsCrew dashboard, the move is refused: turn those off first.
- **The check that the Git host runs** ([alerts](alerts.md)) stays when you use it. It has a key that only reads.

## Release a version

```bash
npx opscrew release            # the commit you have checked out
npx opscrew release 3f2a1c9    # another commit, branch or tag
npx opscrew release --plan-only
```

Before anything changes, OpsCrew shows:

- the commit, and every commit that comes with it since the version that runs;
- changes to OpsCrew's files, the Dockerfile and the lockfiles, apart from all others. They decide what runs on
  your server;
- where the image is built, and with how much memory.

All of it comes from the repository on your computer, not from the Git host's website. So you can release while
the Git host is down.

The list needs the running commit on your computer. If somebody else released it, run `git pull` first.
`--without-history` releases without the list, so you don't see what changes.

After your approval OpsCrew builds the image, starts it and waits until the app is healthy. If it isn't, the
version from before keeps running or comes back, and the command says why.

In a script, `--plan-only` prints a hash, and `--approve <hash>` approves exactly that release once.

### Where the image is built, and how long it takes

The server builds the image when it has enough memory free: 2048 MB for the build and 512 MB beside it for the
app. Otherwise your computer builds it with Docker and sends it to the server over SSH. No registry is involved.

- `--build server` or `--build computer` chooses the place yourself.
- `--build-memory <MB>` changes how much the build may use on the server.

In practice:

- **A server with 2 GB** has about 450 MB free beside a running app. Your computer builds.
- **A server with 4 GB** builds a usual app when the app leaves it room. A large one can need up to 4 GB for the
  build alone.

We measured three real apps from an empty cache, on Linux machines with an x86-64 processor:

| App | With 2 GB for the build | With 4 GB |
|---|---|---|
| A Next.js app (Umami) | 84 seconds | 110 seconds |
| A Nuxt and Python app (Mealie) | 91 seconds | 88 seconds |
| A large Next.js monorepo (Linkwarden) | stopped, too little memory | 291 seconds |

With less than 2 GB, none of them could be built. Your times differ with the processor and the app. Starting the
app comes on top, and so does sending the image when your computer builds it: a slow upload can take longer than
the build. A computer with an Arm processor, such as a Mac, builds for an x86-64 server much more slowly.

### When the connection drops

The release goes on. It runs on the server by itself once it has started there. Run the same command again: it
follows the release and shows how it ended.

If the connection drops while your computer still sends the code or the image, nothing was started. Run
the command again.

### Secrets in a build's log

OpsCrew hides the values of build secrets in the output it shows you. It can't hide:

- a value shorter than 4 characters;
- a value that your build prints in another form, for example encoded or cut into parts.

So don't let a build print its secrets.

## Change a value

```bash
npx opscrew values set STRIPE_SECRET_KEY --redeploy
```

One approval covers the change and the new start. Without `--redeploy` the app keeps the old value until you run
`npx opscrew release --again`, which starts the same version with the values its server has now. A value that is
built into the image, such as `NEXT_PUBLIC_…`, needs a new build. OpsCrew names the command.

**On another computer,** a change can stop because OpsCrew can't see whether the old pipeline is gone. Run it on
the computer that made the move, or make sure that `git fetch` works. So that computer needs the Git host for
this.

[`npx opscrew rotate`](credential-rotation.md) replaces passwords and keys without the Git host too. One is
different: a new [recovery key](secrets-recovery.md) goes into your repository with a pull request.

## Go back to an earlier version

```bash
npx opscrew rollback
npx opscrew rollback --list
```

Nothing is built, so it is quick. Nothing is paused afterwards either, since no push deploys.

The server keeps the image that runs and the one before it. **`docker image prune -a` on the server deletes the
one a rollback needs.** After your first release that one is the pipeline's. Docker 28 and older, also when it
was updated since, deletes that one even without `-a`. When the image is gone, release that commit again:

```bash
npx opscrew release 3f2a1c9
```

It builds the commit anew. That takes as long as any release, and can pick up newer packages or a newer base image
when your Dockerfile doesn't pin them.

[Rolling back a release](rollback.md) has the rest, such as what happens to the database.

## See what runs

```bash
npx opscrew status
```

```text
Deploys (read from the server now):
  Running: 9e8d7c6b5a41 "Add invoices page", released 2026-10-31 10:04 UTC
  Before it: 3f2a1c9e8b70 "Fix checkout total"
  The last release (1b2c3d4e5f60) failed 2026-10-31 11:20 UTC.
  Deploys: yours, with `opscrew release`
```

Your Git host shows none of this: no deployments, no runs and no status beside a commit. Only your server knows
what runs.

`npx opscrew drift` tells you when a runner, a secret at the Git host or the pipeline itself has come back.

## Go back to a pipeline

```bash
npx opscrew env set prod --runner server
npx opscrew provision
```

Merge the pull request. From then on a push deploys again, and the Git host can change what runs again.

- **The pipeline's first deploy takes no snapshot of your data.** Run `npx opscrew snapshot` before you merge.
- **After that deploy, `rollback` can't go back to your own last release.** If the deploy fails, your release
  still comes back by itself.

To use the Git host's own machines as well, [move the secrets back there](server-secrets.md#move-back-to-the-git-host)
first.

## What isn't possible yet

OpsCrew refuses these, says why, and changes nothing.

For an app without a pipeline:

- extra servers, copies of the app on other servers, a cloud provider's load balancer, and another app on the
  same server;
- [canary releases](scaling.md#canary-and-percentage-rollouts-opscrew-canary), the
  [automatic rollback on a crash loop](rollback.md#automatic-rollback-on-a-crash-loop), and
  [autoscaling](scaling.md) of the app or its workers;
- [previews](previews.md), and an environment that is promoted from or to another one;
- [encrypted data](encryption-at-rest.md) and [encrypted files](encrypted-files.md) of the repository;
- games that LinuxGSM runs, Docker Swarm, and [Portainer](portainer-target.md);
- images built with Buildpacks or Railpack, and builds that need GitHub's own token.

These commands need a pipeline:

- `npx opscrew retarget`, also after a server was lost;
- a move to another Cloudflare account;
- a move of a game between Docker and LinuxGSM;
- a rebuild of PostgreSQL for another image or version;
- going back to a snapshot of the whole server from before you replaced a credential.

Give the app its [pipeline back](#go-back-to-a-pipeline) for that, and take it away again afterwards.
