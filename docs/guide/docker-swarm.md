# Deploy to a Docker Swarm (Portainer or your own Swarm over SSH)

OpsCrew can deploy your app as a [Docker Swarm](https://docs.docker.com/engine/swarm/) stack in two
ways: through a [Portainer](portainer-target.md) that manages a Swarm, or directly to **your own
Docker Swarm manager over SSH**. New versions roll out one task at a time, with the new
copy started before the old one stops, and Swarm rolls a failed update back by itself (an app that
keeps files or uses SQLite is the exception, [below](#what-opscrew-deploys-on-a-swarm)). Everything
else works with the same hash-bound plans and the same `verify`, `drift` and `destroy`.

OpsCrew never creates a Swarm, never runs `docker swarm init` and never changes your Swarm's
nodes. It deploys into the Swarm you already run.

## What you need

Everything [a Portainer target needs](portainer-target.md#what-you-need), and:

- **A Swarm with one manager.** OpsCrew stops when the Swarm has more than one, and says so (see
  [The single manager](#the-single-manager)). Worker nodes may stay, as many as you like.
- **Portainer's environment pointing at that manager,** directly or through the Portainer agent
  running on it. An environment that points at a worker node can't deploy Swarm stacks, and
  OpsCrew stops with "points to a Docker Swarm worker node". When the agent runs on several nodes (as
  a global service, say), each of them needs a host name of its own: the agents tell nodes apart by
  that name, so OpsCrew stops when another node with an agent has the data node's.
- **No other stack with the app's name.** A stack `opscrew-<app>` deployed outside Portainer (with
  `docker stack deploy`) stops OpsCrew, which never takes over services it didn't create. Remove
  it yourself (`docker stack rm opscrew-<app>`) or choose another app name in
  `npx opscrew interview`.

In `npx opscrew interview`, pick the Swarm environment like any other. OpsCrew reads from Docker
that it is a Swarm, and `npx opscrew design` then proposes a Swarm stack ("running … as a Docker
Swarm stack in the environment you picked") with `target.swarm: true` in `opscrew/plan.yaml`.

## What OpsCrew deploys on a Swarm

- **The app and its workers** update with the new task started first, one at a time, 10 seconds
  apart. Swarm watches each new task for 30 seconds and rolls the update back when one fails. An app
  that must stop before its new version starts (`deploy.strategy: recreate`, which SQLite needs)
  stops first, so it is briefly down during a deploy. When its new version fails, Swarm stops the
  update there, and the app stays down until a version that works is deployed. The workers of an app
  that keeps files, and `cron` always, stop first as well, so none runs beside the copy that replaces
  it, but each goes back to the version before by itself. An
  [app without a web process](apps-without-web.md) stops first too, but goes back to the version
  before by itself, once the broken one is stopped. With `app.single: true`, the app is also
  pinned to the data node (`node.id == <dataNodeId>`), always renders `stop_grace_period`, and rolls
  back a failed update with `order: stop-first` (instead of pausing) so the previous version comes
  back only after the broken one stops. On a Swarm with several nodes, if the data node becomes
  unreachable and later comes back, Swarm does not wait for the old task on a node that was down, so
  both tasks can briefly overlap on that node when it returns; no stack setting prevents this, while
  a single-node Swarm is not affected. Swarm keeps no order between the app and its workers: see
  [what that means for such an app](zero-downtime.md#workers-and-scheduled-jobs-of-such-an-app).
- **The app's health check** asks its health route with a tool its image has, as on a single server.
  OpsCrew's own Java, Go, Rust and .NET images have no shell to run a check in, so there Swarm
  only sees whether the new task keeps running. Your own Dockerfile's image is asked with `wget` or
  `curl`, so it needs one of them, or `app.build.probe` set to a runtime it has.
- **The backing services** (databases, Valkey, queues and the other [components](components.md))
  run once each and stay on one node, the one that keeps their data (see
  [Your data stays on its node](#your-data-stays-on-its-node)).
- **Two overlay networks:** `edge`, with a way out to the internet, carries the app, its workers,
  cron, companions and the way in (Caddy, Nginx or OpenLiteSpeed, and the Cloudflare Tunnel's
  connector); `internal`, with no way out, carries the backing services and the services that talk
  to them. Plain containers can't join either one. What crosses them from one node to another is
  [not encrypted unless you turn that on](#encrypting-the-traffic-between-the-nodes).
- **Every service has a memory limit and a restart policy,** as on a single Docker host.
- **No secret in the stack file.** The values are only in the stack's environment in Portainer (or
  streamed on stdin over SSH on your own Swarm); the stack file names them as `${VARIABLE}`.
  OpsCrew refuses to deploy a stack whose variable has no value, so a missing value never becomes an
  empty password.
- **How visitors reach the app** is one of the same three [web modes](portainer-target.md#how-visitors-reach-your-app):
  the Cloudflare Tunnel, your own reverse proxy, or direct HTTPS on ports 80 and 443 with Caddy
  (default), Nginx, or OpenLiteSpeed (`target.edge`). With your proxy or direct HTTPS, Swarm
  publishes the port on every node of the Swarm. **With your own proxy, only that proxy may be able
  to reach the port:** everyone who can reach it directly can choose the visitor's address, the
  hostname and the scheme your app sees. Close it in the firewall of every node for everything but
  your proxy.
- **The updater or webhook connector** (how new versions reach Portainer) runs as its own small
  stack on the manager, where it reaches Portainer.

## What OpsCrew can't deploy to a Swarm yet

Some plan features have no Swarm form yet. OpsCrew never leaves one out to make the plan fit:
leaving out a login, for example, would open your app. It refuses the plan instead, in one message
that names every feature it can't carry and what to change. For each one:

| Your plan uses | What to do instead |
|---|---|
| A release command (`app.releaseCommand`) on a Swarm in your Portainer, when GitHub can't reach the app's site: it has no domain, or no web process | Give the app a domain that answers on the internet (`npx opscrew interview`), or run the migrations in the app's start command and remove `app.releaseCommand` from `opscrew/plan.yaml`. Your own Swarm over SSH has no such limit. |
| A service that needs a kernel setting on the host (OpenSearch and Elasticsearch need `vm.max_map_count = 262144`), which OpsCrew never sets on a Swarm's nodes | Use a hosted one, or turn the service off in the plan and run it yourself. |
| Extra servers (`servers`), and so a database's replica on one: a Swarm's nodes are its own | Remove `servers`, and what is placed on them, from `opscrew/plan.yaml`. |
| Cloudflare origin TLS between Cloudflare and the stack's Caddy (`target.edge: caddy`) | Serve the app through the Cloudflare Tunnel (`npx opscrew interview`), or switch `target.edge` to `nginx` or `openlitespeed` (both support tmpfs Origin Certificates). |
| Stop-requiring scheduled snapshots (`snapshots.schedule.stop`, `deploy.snapshotStop`, SQLite, `storage.files`, or `storage.volumes[].snapshot: "stopped"`) or manual `snapshot` / `restore` commands on a Portainer Swarm | Use scheduled online database/cache snapshots on Portainer Swarm (see [Backups](#backups)), or run stop-based and manual snapshots on your own Swarm over SSH or a standalone Docker host. |
| A copy of the snapshots off the server (`snapshots.offsite`) | Turn it off with `npx opscrew snapshot offsite off` and copy the snapshots off the data node yourself (see [Backups](#backups)). |
| An app variable named as one that OpsCrew sets itself in the same container: `OPSCREW_RUN`, `OPSCREW_RELEASE`, or one the app's image works with (such as `OPSCREW_PHP_WORKERS`) | Rename it in the app and in the plan's `app.env`. Any other name works, also one that starts with `OPSCREW_` or `COMPOSE_` ([how it is kept](#variables-named-like-opscrews-own)). |
| An image that isn't a GitHub Container Registry image pinned by its digest (`ghcr.io/<owner>/<repo>@sha256:…`) | Use the digest the deploy workflow pushed; its build job reports it. |
| `app.single: true` with a stop time above 55 seconds (`deploy.drainSeconds` above 50 for most runtimes, above 45 for Elixir) | Docker Swarm waits at most a minute for the old task to stop, and starts that timer before the node begins stopping the container; lower `deploy.drainSeconds` in `opscrew/plan.yaml` so the stop time stays at 55 seconds or less, or remove `app.single`. Note that the first deploy after lowering `deploy.drainSeconds` still stops the running container with its previous stop time. |
| SSH from some addresses only (`security.sshAllowedCidrs`) or home-server dynamic DNS (`target.home`) | Limit SSH and router forwards in the nodes' own firewall, then remove the setting: OpsCrew changes no firewall of a Swarm's nodes. |
| A private network (`network`) | Remove `network` from `opscrew/plan.yaml`: a Docker Swarm already provides private overlay networks across all its nodes. Set `target.overlayEncrypted: true` if you want IPsec encryption between nodes. |
| A canary release or another part of `scaling` except `scaling.swarmAutoscale` | Remove it from `opscrew/plan.yaml`. For automatic scaling on a Swarm, use [`scaling.swarmAutoscale`](#bounded-autoscaling-on-a-docker-swarm-scalingswarmautoscale). |
| Bare-metal LinuxGSM (`gameServer.runtime: "linuxgsm"`) or the game-server action agent (`gameServer.agent.enabled: true`) | LinuxGSM installs host OS packages and systemd units on a standalone server, and `gameServer.agent` is not supported on Swarm yet. Use `gameServer.runtime: "docker"` without `gameServer.agent` for a [containerized game server on Swarm](#public-ports-and-containerized-game-servers), or deploy to a standalone Linux server. |
| The Portainer add-on (`portainer`) on a Portainer Swarm (`target.provider: portainer`) | Turn `portainer.enabled: false` in the plan: the app already runs inside your existing Portainer. On your own Swarm over SSH, the Portainer add-on works as its own `opscrew-portainer` stack. |

Then run the command again. If the app needs one of these as it is, deploy it to a server or a
Docker host without Swarm.

**On your own Swarm over SSH, OpsCrew changes no node firewall and creates no DNS records.** Point
the domain at the Swarm yourself; Cloudflare WAF rules (`security.wafCustomRules`,
`security.probeRule`, `security.wordpressXmlrpc`) aren't made there, and `security.httpAllowedFrom`
limits nobody. When you turn on Cloudflare Access (`security.cloudflareAccess`) or OpsCrew-created
object storage buckets (`storage.objectStorage`), `npx opscrew provision` manages those resources
for you through its hash-bound infrastructure plan.

Each refusal above comes before anything changes: `npx opscrew design` checks the plan before it
writes it, and `npx opscrew provision` before its first call to Cloudflare, Portainer, or SSH.

## Companion memory folders, Basic Auth, Cloudflare Access, buckets and deploy tags

- **Companion in-memory folders (`companions[].tmpfs`):** `docker stack deploy` silently ignores a
  Compose service's top-level `tmpfs:` key, so OpsCrew renders every entry in `companions[].tmpfs`
  as a long-syntax `{ type: "tmpfs", target: "<path>" }` volume mount. Memory written to tmpfs
  counts toward that companion's `memoryMb` cgroup limit. The folder has the owner and rights of the
  image's own folder of that name; one the image doesn't have belongs to root, so a companion that
  runs as another user can write only to a folder its image gives that user (`/tmp` usually works).
- **HTTP Basic Auth (`security.basicAuth`):** works on both your own Swarm and a Portainer Swarm
  with Caddy, Nginx, or OpenLiteSpeed. OpsCrew passes `OPSCREW_BASIC_AUTH` (`<user>:<bcrypt>`) via
  the stack's environment in Portainer or on stdin over SSH on your own Swarm, never inside Swarm
  `configs:`. At startup the web server's container checks it and writes the login into a folder in
  memory that only the user the web server runs as can read, and drops the variable before serving
  traffic. The password's hash is still in the service's settings, so whoever can run
  `docker service inspect` on a manager can read the hash. Both `app.healthPath` and `/.well-known/opscrew-version` stay unauthenticated so health
  checks and staged deploys keep working.
- **Cloudflare Access (`security.cloudflareAccess`):** works on both your own Swarm and a Portainer
  Swarm. OpsCrew creates the Cloudflare Access application for your app's hostnames and keeps
  `/.well-known/opscrew-version` (and an `app.healthPath` other than `/`) open for deploy checks and
  uptime probes; `opscrew verify` checks that the hostnames
  [ask for a login](previews.md#what-opscrew-checks-behind-cloudflare-access).
  On your own Swarm in `public` access mode, OpsCrew does not edit node firewalls, so restrict ports
  80 and 443 to Cloudflare's IP ranges on your nodes (or switch to Cloudflare Tunnel mode) to
  prevent bypassing Access by connecting directly to your Swarm's IP.
- **OpsCrew-created storage buckets on your own Swarm (`storage.objectStorage`):** `opscrew provision`
  runs the same hash-bound storage plan as on other targets, streams the derived S3 credentials into
  the stack over stdin, and tears them down cleanly on `opscrew destroy` (preserving bucket data
  unless explicitly deleted).
- **Deploy tags on your own Swarm (`cicd.deployTags`):** because GitHub Actions only builds
  `opscrew-<env>.next` and never deploys to your own Swarm, `opscrew provision` creates the
  annotated Git deploy tag via the GitHub API immediately after it confirms the new digest is
  running and healthy on the Swarm.

## Pull-request previews on your own Swarm

Your own Docker Swarm over SSH supports `environment.previews`. Each pull request deploys
as its own isolated Swarm stack named `opscrew-<app>-pr-<N>` (`replicas: 1`, `dataNodeId`-pinned
stateful preview services, isolated `edge`/`internal` overlay networks):

- **Target-enforced bounds (no raw Docker credentials in CI):** `opscrew provision` installs a
  dedicated forced-command SSH key (`restrict,command="/usr/local/libexec/opscrew-swarm-preview <app>"`)
  and a SHA-256 hashed preview recipe on the preview Swarm manager through a hash-bound host plan
  (installed as root using `sudo -n` / root login, with `authorized_keys` installed for the
  recorded SSH login user via `getent` + symlink checks).
- **GitHub's side:** `opscrew provision` stores that key, the manager's address and its confirmed SSH
  host key in GitHub Actions, and opens the pull request with the preview workflow. Once you merge it,
  each pull request from a branch of this repository gets a preview. On a computer that never confirmed
  the manager's host key, provision stops before it changes anything.
- **Per-app preview edge stack and routing:** `opscrew provision` deploys a dedicated
  `opscrew-<app>-preview-edge` stack (Caddy pinned to `dataNodeId` with `admin localhost:2019`,
  joined to the `opscrew-<app>-preview-edge` overlay network, mounting the preview `sites/` folder)
  and manages the wildcard DNS record (`*.<preview-domain>`) when Cloudflare credentials are
  configured. Without them, or with another DNS provider, it tells you to set that record yourself.
  Previews on your own server can't use a Cloudflare Tunnel.
  The forced command reloads the preview edge Caddy via `http://127.0.0.1:2019/load` (with
  `docker service update --force` fallback) on every `up` and `down` — failing `up` if the edge
  cannot reload — cleans up preview named volumes when stacks are removed, and `opscrew destroy`
  tears down both the preview edge stack and its overlay network. A stack that only has the name of a
  preview, without OpsCrew's label for this app, stays: the approval and the end of `destroy` name it.
- **Strict input validation and bounds:** the forced command renders the preview stack itself from
  the approved recipe, parses env files safely without shell sourcing (unescaping double-quoted
  dotenv escapes losslessly), enforces `MEMORY_CAP_MB` against the stack's service limits, and
  accepts **only** a pull request number and a digest-pinned image reference. Stack files, flags,
  paths, tags, out-of-prefix stack names, tampered recipes, and requests exceeding the configured
  preview cap are refused on the target, and production stacks are never touched.
- **Each preview's address is public:** the edge gets a certificate of its own for every preview, and
  public certificate logs list each one within minutes, with its hostname. Anyone can read them, so the
  random part of the name hides nothing. Previews on your own Swarm can't have [a password or Cloudflare
  Access](previews.md#password-or-cloudflare-access-protection) in front of them yet, so put no real data
  in a preview's seed. On a [preview server](previews.md), and on a Swarm in your Portainer, one wildcard
  certificate covers every preview, so no public log names one.
- **What a preview can reach:** its own services and the internet, and on a cloud server also the
  provider's metadata address, `169.254.169.254`. Whoever can push a branch to this repository can read
  what it answers. Keep secrets out of the server's user data, and give the server no cloud role.

On a Swarm in your Portainer, previews work [another way](#pull-request-previews-on-a-swarm-in-your-portainer).

## Pull-request previews on a Swarm in your Portainer

Portainer has no key that may start only previews: whoever has your API key controls every stack. So
GitHub never gets one. OpsCrew puts a small stack on the Swarm, `opscrew-<app>-preview-gate`, and
GitHub gets a token that works only there. For each pull request the **preview gate** starts a stack
of its own, `opscrew-<app>-pr-<number>`, the same as on your own Swarm.

**Before you turn it on:** the gate has full access to Docker on your Swarm's manager, because Docker
Swarm has no rights for single stacks. Whoever breaks into the gate controls the whole Swarm, every
other stack included, with their data and secrets. That is why:

- **No other stack or service may run on that Swarm** when you set the gate up, but Portainer itself.
  OpsCrew reads the Swarm first, and refuses with the names of what it found. Plain containers outside
  any stack don't stop it, since OpsCrew can't tell whose they are: the approval names them, because the
  gate could reach them too. Later `npx opscrew drift` and `npx opscrew secure` tell you when something
  was added.
- **Production never runs there.** Provisioning production on a Swarm with a preview gate is refused
  too. Only what is set up counts: a production you have only designed, or destroyed with its data, holds
  up no previews, and the other way round. `npx opscrew destroy` keeps production's data, so its Swarm
  stays closed to previews until `npx opscrew destroy --delete-data` deletes that too. If your Portainer token isn't an administrator's, Portainer may
  not show OpsCrew the gate of another repository, and provision warns you to check that yourself.
- **A dev or staging environment may share it** only by your choice, `--share-server <env>`, after the
  same warning as [on a server](previews.md#on-another-environments-server).
- **You approve it once**, by the plan's hash and by typing `<app>-<env>`, for example `shop-preview`.
  The approval says all of this and lists the previews' bounds.

### Setting it up

You need a Swarm with one manager in your Portainer, an administrator's `PORTAINER_API_KEY`, a
repository on GitHub, and a domain on Cloudflare used only for previews. Then, in a terminal:

```bash
npx opscrew env add preview --previews --domain example.net --target portainer
npx opscrew provision --env preview
```

The first command asks for Portainer's address and which of its environments is the Swarm. The second
sets up a Cloudflare Tunnel, so that your Swarm opens no port, then the gate, then puts the token in
GitHub and opens the pull request with the preview workflow. Previews answer at
`pr-<number>-<random>.example.net` and the gate at `gate.example.net`.

**Your app's image.** By default the gate pulls it without a login, so the image must be public on
GitHub Container Registry; say so with `npx opscrew provision --env preview --public-image`. To keep
it private, the gate needs a token of its own, which is off until you turn it on:

1. Make a [classic token with only `read:packages`](https://github.com/settings/tokens/new?scopes=read:packages).
   OpsCrew refuses one with any other scope.
2. Set `environment.previews.privateImage: true` in `opscrew/environments/preview/plan.yaml`.
3. Set the token as `OPSCREW_GHCR_READ_TOKEN` and run `npx opscrew provision --env preview`.

The token is kept in the gate's stack in Portainer, never in GitHub, in a file or in a plan. Whoever
breaks into the gate can read every package that token's account can read, and GitHub offers no way
to narrow or list those. A separate GitHub account that can read only this app's package keeps that
small.

Docker Swarm also keeps the token with each preview that runs, to pull its image, until that preview is
updated or removed. That stays so after you [replace the token](credential-rotation.md#the-preview-gates-token)
or turn `privateImage` off. So [revoke the old token on GitHub](https://github.com/settings/tokens) then:
only that makes it useless everywhere.

### What the gate does and doesn't do

- **It accepts three requests:** `up <number> <image digest>`, `down <number>` and `list`, of at most
  128 bytes, 30 a minute. There is no way to send it a stack file, an option, a path or an image's
  name. It builds each stack itself from the recipe you approved.
- **It is two halves.** The one that reads requests from the internet has no access to Docker. The
  one with access to Docker is on no network that leads anywhere, and checks each request again. Both
  are read-only and without privileges.
- **It keeps the bounds:** how many previews run at once, their memory, how long an idle one lives, and
  your app's image as the only one. It removes idle previews itself, every hour.
- **It calls a preview removed only when its data is gone.** When something still holds a volume, the pull
  request's comment says so, and the gate tries again every hour. When you close a pull request
  whose preview is still starting, the comment says that the preview will be removed, and the gate does
  that as soon as the start ends.
- **When it is busy,** as when you close many pull requests at once, the workflow waits and asks again
  for about ten minutes before it fails.
- **It touches only its own previews:** stacks named `opscrew-<app>-pr-<number>` that carry its label.
  One with that name and without the label stays as it is.
- **It stores only the token's SHA-256.** The token itself is in GitHub, in the preview environment,
  and in OpsCrew's secrets on your computer.
- **It records every request**, without values or addresses:
  `npx opscrew logs --env preview --service runner`. Only wrong tokens beyond 60 a minute get no line of
  their own.
- **It doesn't wall a preview off from the node it runs on.** A preview's code can reach the ports the
  node publishes, such as Portainer's, and on a cloud server the provider's metadata address,
  `169.254.169.254`. Whoever can push a branch to this repository can read what that answers. Keep
  secrets out of the nodes' user data, and give the nodes no cloud role.

### Looking after it

| To | Run |
|---|---|
| See the previews, one's log, or remove one | `npx opscrew preview list`, `preview logs 42`, `preview destroy 42` |
| See the gate and its previews | `npx opscrew status --env preview` |
| Check that it answers, and only with its token, and that each preview is served (or, with Cloudflare Access on, asks for a login) | `npx opscrew verify --env preview` |
| See what changed, on the gate or beside it | `npx opscrew drift --env preview` |
| Check how it is locked down | `npx opscrew secure --env preview` |
| Give GitHub a new token | `npx opscrew rotate preview-token --env preview` |
| Remove the gate with every preview and its data | `npx opscrew destroy --env preview` |

For these, OpsCrew uses your Portainer key on your computer.

**Remove the gate before you take `environment.previews` out of the plan.** Without that block OpsCrew
doesn't know the gate, which would stay on your Swarm with its full access. `provision` and `destroy` notice
and stop: put the block back, run `npx opscrew destroy --env preview`, then change the plan. Do that on
the computer that set the gate up, since the gate's token and the tunnel's state are there. If the gate is
gone already, the message says which file to delete instead.

`destroy` leaves the preview workflow and the recipe's folder in your repository, and names them at the end.
Delete them in a commit when you don't want previews any more.

**It works only** with a Cloudflare Tunnel, Caddy and one manager. HTTP Basic Auth on previews isn't
supported on a Swarm yet, your own over SSH included. [Cloudflare Access](previews.md#password-or-cloudflare-access-protection)
works here, but not for previews on your own Swarm. The gate doesn't delete the images of removed previews from the Swarm's nodes: run
`docker image prune --all` there when they take too much room.

## Add-ons and monitoring on a Swarm

Self-hosted monitoring (`observability.monitoring`), Beszel (`observability.beszel`), Grafana Cloud
(`observability.grafanaCloud`), Gitea (`gitea`) and Headscale (`headscale`) work on your own Swarm and
on one in your Portainer. The Portainer add-on (`portainer`) works on your own Swarm only, and
`opscrew portainer enable` and `disable` turn it on and off the same way. Each runs as a stack of its
own (`opscrew-<addon>`), so changing one never restarts your app.

**Turning one on or off.** On a Swarm `opscrew addon enable` and `opscrew addon disable` change only
the plan. `opscrew provision` then shows a plan for each stack it would deploy, change or remove, and
does it once you approve that plan's hash:

```bash
npx opscrew addon enable beszel
npx opscrew provision
npx opscrew addon status        # what runs, how to open it, where its password is
```

A plan you don't approve changes nothing. `provision` warns, goes on, and names the command that shows how
to approve it later.

- **Not on a Swarm:** monitoring on a server of its own (`--on server`, `--new-server`), Beszel on a
  subdomain (`--access subdomain`), Gitea on PostgreSQL (`--database postgres`) or connected to the app
  (`gitea.appIntegration`, `--webhook-path`), and `--delete-data`. OpsCrew says so and changes nothing.
- **What stays when you turn one off:** its data. OpsCrew removes the stack and its secrets, and keeps
  the volumes on the data node, so turning it on again goes on where it stopped. To delete the data,
  remove the volumes there yourself:
  `docker volume ls --filter label=com.docker.stack.namespace=opscrew-<addon>` lists them.
- **In Portainer** monitoring, Beszel and Grafana Cloud mount folders of the nodes (`/proc`, `/sys`) and
  their read-only proxy mounts Docker's socket. Portainer allows that only with an administrator's
  access token, or with **Allow bind mounts for regular users** (`AllowBindMountsForRegularUsers`) on
  in the environment's settings. OpsCrew warns about it in `design`, `addon enable` and `provision`.
- **After a deploy**, `provision` waits up to 3 minutes until every service of the add-on runs. When one
  doesn't, it warns, names the service and says where to look, and goes on: your app doesn't depend on it.
- **A deployment that Portainer shows as failed:** Portainer can show Headscale's that way, because
  Headscale stops and starts again until its settings are written, a few seconds later. Without a warning
  from `provision`, it runs.
- **Several apps on one Swarm** share an add-on's stack: see
  [Apps that share an add-on](#apps-that-share-an-add-on).

`opscrew status` says whether each add-on's services run, and whose settings a stack has when they are
another project's. `opscrew drift` says when a stack is missing,
differs from the plan and whose settings it has, or is still there after you turned it off.

### Apps that share an add-on

There is one stack for each add-on, whichever app turned it on. **The project that turned it on owns its
settings.** The stack's own labels record the name of that project's app, and a hash of the settings
instead of the settings themselves. When another project has the same add-on in its plan:

- **Same settings:** its `provision` leaves the stack as it is.
- **Other settings** (another Grafana Cloud account, other people in Headscale, another number of days):
  the stack stays as it is. `provision`, `drift` and `addon status` say whose settings it has. Change them
  in that app's project, or set the same ones in this one. Headscale's policy is for one app, so there
  the settings are never the same. To use this project's settings, turn the add-on off in the other
  project and run `provision` there, then here.
- **Newer versions:** any of the projects can bring them, once its plan is approved. Only the images
  change; the owner's settings and passwords stay.
- **Older versions** never replace newer ones, whichever project has them, the owner's included.
  `provision` names the version that runs and what to set: `gitea.version` or `headscale.version` in the
  plan, or for the others a newer OpsCrew and `opscrew addon enable <addon>`. Headscale goes up one minor
  version at a time, also when another project brings it.
- **The owner's app no longer uses it:** the next `provision` of a project that does takes the stack
  over, with its own settings. The plan says so. Monitoring, Beszel's hub and Gitea keep their data and
  the passwords they have, so those stay in the earlier project's files. `opscrew addon status` in the
  new project names a file of its own, which doesn't open them.
- **The add-on is stopped** (for example in Portainer), so its passwords can't be read: `provision` changes
  nothing. Start it again first.
- **The owner is gone, and your app was deployed without the add-on:** nobody's `provision` offers to
  remove the stack. Turn the add-on on, run `provision`, turn it off, run `provision` again and approve
  the removal.

Whenever other apps use the add-on, the plan you approve names them. The stack goes only when no app
uses it any more, and only from the project of an app that used it or that owns it.

### Opening an add-on

Nothing of an add-on is open to the internet or to the other nodes. Each listens only on the data
node's own `127.0.0.1`. From your computer, forward the port over SSH and keep the command running:

```bash
ssh -N -L 3000:127.0.0.1:3000 <user>@<data-node>    # then open http://localhost:3000
```

| Add-on | On the data node | Log in with |
|---|---|---|
| Monitoring (Grafana) | `127.0.0.1:3000` | `admin`, and the password `opscrew addon status` names the file of |
| Beszel (hub mode) | `127.0.0.1:8090` | `admin@opscrew.invalid`, and the password in the file it names |
| Gitea | `127.0.0.1:3001` | `gitea.adminUser` (`gitea-admin` unless you changed it), and the password in the file it names |
| Headscale | `127.0.0.1:8080` | no page: see [Headscale](#headscale-on-a-swarm) |
| Portainer (your own Swarm) | `https://127.0.0.1:9443` | the administrator you make on the first visit, with the setup token from `docker service logs opscrew-portainer_portainer` |

Gitea and Headscale have a hostname of their own. To serve them there, put a reverse proxy with HTTPS on
the data node in front of their port. OpsCrew sets up neither the proxy nor the DNS record on a Swarm.
Gitea's SSH (`gitea.ssh.enabled`) also listens only on `127.0.0.1`.

### What monitoring and Beszel show

- **Monitoring:** each node's CPU, load, memory and disk, and the logs of every container on every
  node, labelled with the node (`server`), the `stack` and the `service`. Grafana has its Prometheus
  and Loki set up. There are no ready dashboards and no figures of single containers on a Swarm: use
  Grafana's **Explore**. `--metrics-days` and `--logs-days` set how long both are kept.
- **Grafana Cloud:** the same figures and logs, sent to your account.
- **Masking in logs:** values shaped like a known kind of token never leave the node. A value of your app
  that looks like ordinary text is not masked on a Swarm, since the nodes hold no list of the app's
  values. Don't print secrets in the app's logs.
- **Beszel:** every node appears by its hostname, with CPU, memory, disk and containers. Its network
  figures are those of the agent's own container, not the node's: an agent on a Swarm can't use the
  node's network. A node that joins the Swarm later appears by itself.

### Passwords and tokens

OpsCrew makes each password, or takes the token you give, and keeps it in this project's private files
on your computer, where the recovery copy includes it. What a container can read from a file is a **Swarm
secret**: Beszel's password, token and hub key, and Gitea's administrator password. The plan you approve
names the secrets it makes and removes (the name ends in a hash of the value), never a value. Grafana's
password, the Grafana Cloud token and Gitea's `SECRET_KEY` are in the settings of their services instead,
so whoever can run `docker service inspect` on a manager, or edit the stack in Portainer, can read them.

`opscrew rotate` doesn't change an add-on's passwords on a Swarm. To give Grafana Cloud or Beszel's
agent **another token**, turn the add-on off and run `provision`, in the project of every app that uses
it, then turn it on with the new token and run `provision` again. The stack goes only when no app uses it,
and one that is still there keeps the token it was deployed with.

**Beszel with a hub of your own** (`--mode agent`): take the hub's key and a universal token from its
**Add system** window, and set `OPSCREW_BESZEL_TOKEN` in your terminal. The hub must take that token from
several computers, so turn on **permanent** for it.

### Headscale on a Swarm

Headscale's access policy comes from the plan, like the rest. **People on the VPN reach only the app's
private services that the plan lists (`services`), each on its own port, and nothing else.** There is no
way to the nodes, to SSH, to an add-on's page, to your app's own port or to anything else in the Swarm's
networks, and none between devices. A plan without private services has a policy that allows nothing.
Turn a service on or off and run `provision`: the policy follows. On a single server the policy is wider:
it also opens SSH and the dashboards.

The people it lets in are the Headscale users in `headscale.adminUsers` (`admin@` unless you change it).
On a Swarm that several apps share, there is one policy: that of the app whose project turned Headscale
on. It opens that app's services only, and another app's `provision` doesn't change it.

A device reaches a service through a **gateway**: a Tailscale container on the app's private network that
you add. After `provision`, and with your HTTPS proxy in front of `127.0.0.1:8080`, run this on the data
node, with your app's name for `shop`:

```bash
hs=$(docker ps -q --filter name=opscrew-headscale_headscale)
docker exec "$hs" headscale users create admin
docker exec "$hs" headscale users list                       # the user's ID, here 1
docker exec "$hs" headscale preauthkeys create --user 1 --tags tag:opscrew-shop > /root/gateway.key
docker secret create vpn-gateway-key /root/gateway.key && rm /root/gateway.key

# One line for each service of the plan: its port, and its name in the stack with that port.
echo '{"TCP":{"5432":{"TCPForward":"db:5432"}}}' | docker config create vpn-gateway-serve -

docker service create --name vpn-gateway \
  --constraint "node.id==$(docker info --format '{{.Swarm.NodeID}}')" \
  --network opscrew-shop_internal --network opscrew-shop_edge \
  --secret vpn-gateway-key --config source=vpn-gateway-serve,target=/serve.json \
  --mount type=volume,source=vpn-gateway,target=/var/lib/tailscale \
  --env TS_AUTHKEY=file:/run/secrets/vpn-gateway-key --env TS_STATE_DIR=/var/lib/tailscale \
  --env TS_USERSPACE=true --env TS_HOSTNAME=shop --env TS_SERVE_CONFIG=/serve.json \
  --env TS_EXTRA_ARGS=--login-server=https://hs.example.com \
  tailscale/tailscale:v1.106.6
```

Then join each person's computer with `tailscale up --login-server https://hs.example.com --auth-key <key>`,
with a key made the same way but without `--tags`. They reach the database at the gateway's name or VPN address, on port 5432. The gateway must have the app's tag
(`tag:opscrew-<app>`), and a port it hands on that the policy doesn't list stays closed.

### How they run

- **Monitoring agents** (Grafana Alloy, Beszel's agent) run once on every Linux node
  (`deploy.mode: global`), with `/proc` and `/sys` read-only.
- **No add-on gets Docker's socket,** not even read-only. A proxy of its own (`docker-proxy`), which
  publishes no port, passes on only the read calls the agent needs. Portainer on your own Swarm has one
  that also lets it manage the Swarm, and refuses the rest (`/build`, `/plugins` and the like).
- **What keeps data** runs once, on the data node, and stops before its new version starts.
- **OpsCrew changes only its own stacks:** each service carries `dev.opscrew.addon-stack`. A stack of
  yours that has the same name is never touched; OpsCrew refuses and says so.

## Nginx and OpenLiteSpeed web servers (`target.edge`)

Both your own Swarm and a Portainer Swarm support `target.edge: nginx` and
`target.edge: openlitespeed` in addition to the default `caddy`:

- **Nginx (`target.edge: nginx`):** renders a dedicated unprivileged Nginx edge service on the
  `edge` overlay network with `resolver 127.0.0.11 valid=10s ipv6=off;` and dynamic variable-based
  `proxy_pass` to `app:<port>` so recreated Swarm service VIPs never get stuck in cache. Honors
  `app.maxBodyMb` and serves `/.well-known/opscrew-version` from `${VERSION_VOLUME}:ro` without Basic
  Auth. The Basic Auth login and an Origin Certificate's key are in folders in memory that only
  Nginx's own user can read.
- **OpenLiteSpeed (`target.edge: openlitespeed`):** renders OpenLiteSpeed with the PID-1
  wrapper and `init: true`, page cache off (`enableCache 0`, `enablePrivateCache 0`), web admin
  console disabled, tmpfs HTTP Basic Auth support, and `/.well-known/opscrew-version` served without
  Basic Auth. On a first deploy it starts beside the app and serves the version once the app runs.
  It looks up the app's address only when it starts. Deploys keep that address, but if you remove
  the app's service yourself and deploy again, visitors get a 503 error until you run
  `docker service update --force opscrew-<app>_openlitespeed`.
- **TLS modes for both:** both Nginx and OpenLiteSpeed support Cloudflare Tunnel
  (`web.mode: tunnel`), Cloudflare Origin Certificates decoded from `OPSCREW_ORIGIN_TLS` into a folder
  in memory at startup (never stored in Swarm `configs:`), and direct HTTPS with a `certbot` container
  on the data node (`replicas: 1`, `stop-first`). It gets the first certificate through the running web
  server, asks again every 15 minutes if that fails, and the web server takes a new or renewed
  certificate by itself.
- **The headers about the visitor:** all three send your app what
  [the shared edge sends](reverse-proxy.md#trusting-opscrews-reverse-proxy-in-your-app) and remove
  the other headers that name an address. With direct HTTPS or your own proxy, the address is the
  one that reaches the Swarm edge: with Swarm's routing mesh that is an address of the Swarm's own.
  Behind a Cloudflare Tunnel, and with Cloudflare's origin certificate, Nginx takes the visitor's
  address from `CF-Connecting-IP`; OpenLiteSpeed leaves it in that header. OpenLiteSpeed sends no
  `X-Real-IP`. A WebSocket's first request is asked for the password and redirected to HTTPS like
  any other, but its headers reach your app as the visitor sent them, the ones that name an address
  included.

## Public ports and containerized game servers

Both your own Swarm over SSH and a Portainer Swarm support custom TCP and UDP ports via
`app.publicPorts` and `companions[].publicPorts`, as well as containerized game servers
(`gameServer.runtime: "docker"`):

- **Long-syntax Swarm ports (`publishMode: "host"` vs `"ingress"`):** OpsCrew renders every entry in
  Compose v3.8 long syntax (`target`, `published`, `protocol`, `mode`) with no `host_ip` (which
  Docker Swarm ignores). On Swarm targets, `publishMode` defaults to `"host"` when omitted;
  `publishMode` is refused on non-Swarm targets.
- **`mode: host` (default — preserves real client source IPs):** binds directly on `dataNodeId`
  only, without passing through Swarm's routing mesh. The container sees each client's real IP
  address (needed for game player bans, fail2ban, and mail allowlists), and avoids ingress UDP SNAT.
  Every service with a `mode: host` port runs with `replicas: 1`, pinned to `dataNodeId`
  (`node.id == <dataNodeId>`), and `update_config.order: "stop-first"` so the old task releases the
  host port before the replacement starts. **On a multi-node Swarm, `mode: host` listens on
  `dataNodeId` only — point your DNS records and player/client connections to `dataNodeId`'s IP
  address.**
- **`mode: ingress` (Swarm routing mesh — multi-replica friendly):** publishes the port on every
  Swarm node and load-balances across replicas, allowing `app.replicas > 1` and `start-first`
  rolling updates on stateless apps. The trade-off is that Swarm's routing mesh SNATs client
  traffic, so the container sees the ingress network IP rather than the real client source IP.
- **TCP and UDP conflict checks:** `opscrew provision` checks every declared `(port, protocol)`
  pair across existing Swarm services and distinguishes `tcp` from `udp`, so a game server can open
  the same port number on both TCP and UDP simultaneously while still catching true conflicts.
- **Node and cloud firewalls:** OpsCrew does not change your Swarm nodes' firewalls or cloud
  security groups. Open every declared TCP and UDP port in your cloud firewall and on the node
  firewall (`dataNodeId` for `mode: host`, or all nodes for `mode: ingress`), and keep in mind that
  Docker's own `iptables` rules bypass `ufw` on Linux hosts.
- **Containerized game servers (`gameServer.runtime: "docker"`):** deploy on both your own Swarm
  and Portainer Swarm with `replicas: 1`, `dataNodeId` pin, `order: stop-first`, `mode: host` on
  all game public ports, and RCON never published unless listed in `app.publicPorts`. Bare-metal
  LinuxGSM (`gameServer.runtime: "linuxgsm"`) and the game-server action agent
  (`gameServer.agent.enabled: true`) stay refused on Swarm because they require host OS packages,
  systemd, or Docker-Compose sidecar access on a standalone server.

## Several copies of the web app

An app on a Swarm runs one web copy. To run more, on your own Swarm or on one in your Portainer, set
`app.replicas` (1 to 50) in `opscrew/plan.yaml`, then run `npx opscrew design` and
`npx opscrew provision`:

```yaml
app:
  replicas: 3
```

Swarm spreads the copies over the nodes that can run them, and the connections that come in over the
copies. With more copies than nodes, some nodes run several. An update replaces them one at a time,
each new copy started before an old one stops. `app.replicas` is for the web process only: a worker
has its own [`count`](workers-and-cron.md). The number stays when you run design again.

**The copies must not keep anything of their own,** since a visitor's next request can reach another
copy. OpsCrew refuses `app.replicas` above 1, and says what to do instead, for an app:

- that keeps its data in SQLite (`storage.sqlite`), or files in a folder or volumes of its own
  (`storage.files`, `storage.volumes`);
- that must never run twice (`app.single: true`), or stops before its new version starts
  (`deploy.strategy: recreate`);
- without a web process (`app.healthCheck`), with `app.publicPorts` in `host` mode (explicit or
  default — set `publishMode: "ingress"` on every entry if real client source IPs are not needed),
  or with a game server (`gameServer`).

[Companions](companions.md) don't stand in the way: each runs once, and every copy reaches it over the
stack's network.

Design also checks three things that it only warns about, or changes in the plan:

- **Sessions and uploads kept in the copy itself.** When `npx opscrew analyze` found them in your code,
  design names the file and the fix, [as for several servers](scaling.md#before-you-add-a-second-web-server-stateless-readiness).
- **PostgreSQL's connections.** Every copy opens its own, so design turns
  [PgBouncer](scaling.md#postgresql-connection-pooling-with-pgbouncer) on in the plan, or says why it
  can't for your database.
- **An image that Swarm can't ask whether it answers,** one without a shell and `wget` or `curl`. A new
  copy then counts as good once its process has run for 30 seconds, so an update that starts but can't
  serve visitors would replace every copy.

## Bounded autoscaling on a Docker Swarm (`scaling.swarmAutoscale`)

Both your own Swarm over SSH and a Portainer Swarm support bounded web and worker replica autoscaling
on your existing Swarm nodes (`scaling.swarmAutoscale`, `billing: "kept"`):

- **Web copies (`scaling.swarmAutoscale.web`):** scales `services.app` replicas within
  `minCopies..maxCopies` on sustained `cpu_percent` and/or `memory_percent` thresholds, with a
  configurable cooldown and optional scale-in (`allowScaleInRemoval: true`, which requires
  `allowDestroy` and typed `<app>-<env>` confirmation at install). Single-instance services
  (`app.single`, `deploy.strategy: "recreate"`, local SQLite/files/volumes, `gameServer`, and
  `mode: host` public ports) are refused.
- **Worker copies (`scaling.swarmAutoscale.workers`):** scales named `processes.workers` services
  (never `single` workers, `cron`, or `release`) from `0..50` replicas based on a hashed queue
  backlog command run in a short-lived `--read-only --cap-drop ALL --network <stack>_internal`
  container of the worker's currently running image digest (5–30 s timeout, 64-byte stdout cap;
  raw output is never logged).
- **Cluster-wide metrics:** on multi-node Swarms (`Swarm.Nodes > 1`), OpsCrew deploys a `GET`-only
  `deploy.mode: global` (`node.platform.os == linux`) metrics collector on an `internal: true`
  overlay network, filtered strictly to `com.docker.stack.namespace == opscrew-<app>`. It mounts
  `/var/run/docker.sock` on every Linux node (bind-mounting a Unix socket `read_only` does not
  restrict Docker API writes). Single-node Swarms read local manager container stats directly
  without a global collector.
- **Target-enforced scale-gate:** on every tick, the scale-gate verifies its recipe SHA-256, takes
  the exclusive lock and on-target lease, writes `lastScaleAtMs` before mutating, inspects
  `GET /services/<stack>_<svc>` (asserting stack namespace, allowlisted service name, replicated
  mode, and `[minCopies, maxCopies]`), and sends `POST /services/{id}/update?version=<Index>`
  changing **only** `Replicas`. Every action and refusal appends to `actions.log`, which
  `npx opscrew status` copies once into your local audit log and displays alongside armed/paused
  state, installed vs approved recipe hash, current replicas, cooldown, last five actions, and open
  alerts.
- **Deploys and replica preservation:**
  - On your **own Swarm over SSH**, `npx opscrew provision` holds `.swarm.lock`, reads live service
    replica counts (clamped to `[minCopies, maxCopies]`), and streams `${OPSCREW_APP_REPLICAS}` and
    worker replica variables on stdin so `docker stack deploy` preserves autoscaled counts.
  - On a **Portainer Swarm**, Portainer redeploys from the Git stack YAML (which carries
    `minCopies`), so **Portainer Git redeploys briefly return autoscaled services to `minCopies`
    during rollouts**. The scale-gate yields while `UpdateStatus.State === "updating"` on the app
    stack and scales back up once the rolling update finishes if load remains above threshold.
- **Adding Swarm nodes on demand is not in v1:** Swarm autoscaling adjusts container replica counts
  on your existing Swarm nodes only (`billing: "kept"`); creating or draining Swarm worker nodes on
  demand is out of scope for v1.

> The Swarm autoscaler runs on your Swarm manager (`dataNodeId`) as a local systemd service (on your
> own Swarm) or a separate static non-Git Portainer stack `opscrew-<app>-scaler` (on Portainer
> Swarm). It holds no Portainer, cloud, GitHub, or registry credential, checks its hashed recipe on
> every run, and changes only the replica counts of `opscrew-<app>`'s allowlisted services within
> `[min, max]`. Because Docker Swarm has no per-service access control, the scale-gate mounts the
> manager's Docker socket (`/var/run/docker.sock`), and on multi-node Swarms the global
> `metrics-collector` also mounts `/var/run/docker.sock` on every Linux node (bind-mounting a Unix
> socket `read_only` does not restrict Docker API writes); anyone with root on a Swarm node, in its
> `docker` group, or with Portainer administrator access can exceed the recipe's limits or reach
> other stacks on the Swarm. With worker queue triggers, whoever can change the app's image can
> change what the backlog command prints, and so when it scales, but never past the approved counts.

## Encrypting the traffic between the nodes

**The traffic between containers on different nodes is not encrypted by default.** That includes what
the app and its database send each other when they run on different nodes, passwords too. On a Swarm
with one node nothing leaves the node. With several, have the Swarm's own traffic go over a private
connection between them (a network of your provider's that only they are on, or WireGuard), or let
Docker encrypt it with `target.overlayEncrypted: true` in `opscrew/plan.yaml`:

```yaml
target:
  overlayEncrypted: true
```

It is off unless you set it, because it asks something of the nodes, which OpsCrew never changes:

- **Every firewall between the nodes must let IP protocol 50 (ESP) through,** the nodes' own and your
  provider's in front of them, besides the ports a Swarm needs anyway (TCP 2377, TCP and UDP 7946 and
  UDP 4789). ESP is a protocol of its own, not a port: a firewall that knows only TCP and UDP drops it.
  Then services on different nodes can't reach each other, while Swarm still shows every copy as
  healthy, since each health check runs inside its own container.
- **Linux nodes only.** On a Windows node, containers on an encrypted network lose their connection
  without an error.
- **It costs CPU time and 26 more bytes of every packet,** so large transfers between nodes get slower.
  (Containers get packets of 1424 bytes on an ordinary 1500-byte network, instead of 1450.)

Design and provision say this before you approve anything. To stop using it, remove the line; `false`
isn't accepted.

**Set it before the first deploy if you can.** Docker can't change a network that exists, and a deploy
leaves it as it is without a word. So when the app's networks differ from the plan, in either direction,
`npx opscrew provision` stops before it changes anything and gives the steps for your Swarm: you remove
the stack (in Portainer its services and networks, not the stack itself), then run it again. The
volumes, and so your data, stay. The app is down until the next deploy has finished:

- **On your own Swarm,** that run deploys the app.
- **In a Portainer,** merge the pull request that run opens, whose deploy starts the app. When it opens
  none, open **Stacks** → `opscrew-<app>` in Portainer and choose **Pull and redeploy**. Do that before
  you change any of the app's values or provision again: until then, a changed value makes Portainer
  deploy the stack's file from before, which brings the old networks back.

## Changing a password or secret

`npx opscrew rotate <service>` (such as `db`) gives a service new passwords, and `npx opscrew rotate app`
the app its own secrets, on your own Swarm and on one in your Portainer. The plan, the approval and the
names are those of [every other target](credential-rotation.md). What differs is how the app gets to the
new values, since a Swarm replaces its copies one by one:

1. **The service takes the new password while it runs,** if it can. Some then accept the old one too
   until the end.
2. **The stack is sent again, in up to three steps under the one approval,** with the image that runs
   now: a service that takes a password only when it starts, then the app with its workers and
   companions, then the other services. OpsCrew goes on only when every copy, on every node, is healthy
   on the step's values and none from before is left. The release command doesn't run again.
3. **The old password is dropped** last.

**What you notice:** each service whose password changes starts again once, so it answers no one for a
few seconds, and its open connections close. MySQL, Valkey, Redis and Dragonfly accept both passwords
until every copy of the app has moved. PostgreSQL, MongoDB, MariaDB and the others of the
[short swap](credential-rotation.md#services) don't: from the change on, a copy can't open a new
connection until it is replaced. Swarm replaces one copy after another: each takes up to about a
minute, and the time your app may take to start
([`deploy.healthTimeoutSeconds`](zero-downtime.md#an-app-that-starts-slowly)) on top. So with five
copies the last one waits up to about five minutes, or fifteen for an app that may take two minutes to
start. The approval names the figure for your app. For PostgreSQL behind PgBouncer, or a service that
takes its password only at its start (Meilisearch, Typesense), the app's old copies can't use the
service at all until they are replaced. Rotated together with others, such a service starts again
first, which adds its own restart. Choose a quiet moment.

**Before it starts,** the app must run as its last deploy left it, with every copy healthy and no release
command running. On your own Swarm, also as this computer last deployed it. OpsCrew says what differs
and changes nothing.

**Until it has ended, nothing else deploys the app.** `npx opscrew provision` stops on every computer
before it changes anything there. For a Portainer, the app's deploys in GitHub are paused, and that
pause is also how another computer's provision knows of the rotation. When GitHub doesn't tell, for
example because your token can't read the repository's variables, provision says so before you
approve its stack plan.

**When it stops partway,** for example because a copy doesn't get healthy, run the same command again
and it goes on, or add `--undo` to go back to the old values. Undoing works until the old password
begins to be dropped. Deploys stay stopped until one of the two has run to its end. Both work only on
the computer that began it; if that one is gone, see
[below](#when-the-computer-that-began-it-is-gone).
`docker stack ps opscrew-<app>` on the manager shows which copy doesn't run and why.

**It ends only once the stack has the new values.** When someone gave the stack the old ones again
meanwhile, by hand with Docker or in Portainer, OpsCrew stops and says so. Run the same command again:
once you approve it, it sends the new values once more.

On your own Swarm, a service's one-time setup (`db-init`) runs again during a rotation. It can fail
with a wrong password until the last step, where it succeeds; that changes nothing in the database.

**The old value stays in Docker for a while.** Docker keeps a service's settings from before its last
update (`PreviousSpec`) until the next one, and those of ended tasks until Swarm drops them from its
history (five for each copy by default). Only someone who can use Docker on a manager, also through
Portainer, can read them, and they see the present values there too. Once the rotation has ended, the
old password opens nothing. The previous key that Laravel and Better Auth keep on purpose is
[still in use](credential-rotation.md#the-apps-own-secrets).

A secret you gave the app yourself, such as a payment provider's key, isn't rotated here: make the new
one at the provider, change it in your file of values and run `npx opscrew provision`.

### When the computer that began it is gone

The new passwords of an unfinished rotation are only on the computer that began it. When that
computer is lost, no other one can finish or undo the rotation, and its hold on your own Swarm, or for
a Portainer its pause in GitHub, goes on stopping every deploy. That is the same for a Portainer
without a Swarm, whose stack shows there whether every container runs (step 2). End it by hand:

1. Make sure that nobody runs the rotation any more.
2. **Look at the app** on the manager: `docker stack ps opscrew-<app>` shows whether every copy runs.
   Then open the app and try something that reads its data. `npx opscrew logs` shows a login that
   failed.
3. **Delete the hold** on the manager: `rm /srv/apps/<app>/.snapshots/.held`. For a Portainer, end the
   pause instead: in the GitHub repository, open Settings → Secrets and variables → Actions →
   Variables, and take the app's entry (`<app>/<environment>`, such as `shop/prod`) out of
   `OPSCREW_DEPLOY_PAUSED`. Delete the variable when that is its only entry.
4. **Run `npx opscrew provision`** on the computer you deploy from now. Passwords it doesn't have yet,
   it takes over from the Swarm. If it says that it keeps another one than the app has, the app already
   runs on the new one: take that service's old password out of `generated_values.json`
   ([where it is](builders.md#an-installer-that-asks-for-the-databases-password); PostgreSQL's is
   `dbPassword`) and run it again. For a Portainer, it takes none over: it names those that
   this computer doesn't have or has another one of, and says how to bring the app's here.
5. **Rotate a service again when the app can't log in to it,** also when that shows only now: the lost
   rotation had changed its password, and the Swarm's settings don't have the new one.
   `npx opscrew rotate <service>` gives both another. PostgreSQL takes it without the lost one. For a
   service that asks for it, such as Neo4j, first follow its own documentation for a lost password and
   set the one that the stack has.

## Variables named like OpsCrew's own

A Swarm stack has one environment for all its services, and OpsCrew's and Docker Compose's own
variables are in it. An app variable whose name starts like theirs is kept there under another name,
with `OPSCREW_APPENV_` in front: `OPSCREW_TOKEN` is `OPSCREW_APPENV_OPSCREW_TOKEN` among the stack's
variables in Portainer. The app, its workers, scheduled jobs, release command and companions still
get it as `OPSCREW_TOKEN`, and you set it under that name (`npx opscrew values`, your values file).

## Migrations and one-time setups

Two kinds of work have to end before a new version of the app starts:

- **The release command** (`app.releaseCommand`), usually the database migrations.
- **A service's one-time setup:** PostgreSQL's [two logins](databases.md#two-logins) and extensions,
  or MongoDB's replica set.

A plan that has either is deployed in stages, each started only once the one before is done:

1. **The data services** get the plan's settings, and each one's setup runs as a service of its own,
   `<service>-init` (`db-init` for a database `db`). It checks first what is there already, so it is
   safe to repeat. The [companions the release command needs](companions.md#a-release-command-that-needs-a-companion)
   (`app.dependsOn`) start here too when they are missing or stopped, and have to be healthy. One
   without a health check has to stay up.
2. **The release command** runs once, in the service `release`: the new image, with the login that
   owns the database. The app, its workers and its cron go on in the old version meanwhile. On the
   first deploy they aren't there yet.
3. **The new version** starts.

The app never gets the owner's password. The service `release` has it only while the command runs;
afterwards it holds an idle container with no password in it.

**When a stage fails, the new version isn't started and the old one keeps serving.** The deploy
fails and says what failed. `npx opscrew logs --service release` (or `--service db-init`) shows what
the command wrote. Fix it and deploy again. A migration that stopped partway may have made some of
its changes already, as anywhere, so write migrations that can run again.

What differs between the two kinds of Swarm:

| | In your Portainer | Your own, over SSH |
|---|---|---|
| What runs the stages | The deploy workflow in GitHub Actions | `npx opscrew provision`, after one approval that covers every stage |
| A release command may take, unless [your plan says otherwise](when-a-deploy-fails.md#a-release-command-that-needs-longer) | 20 minutes, at most 120 | 60 minutes, at most 300 |
| Data services and setups may take | 20 minutes | 20 minutes for the data services, then 20 for each setup |
| Each companion in `app.dependsOn` adds | 5 minutes, or what its health check may take | The same |
| Where a failure shows | In the workflow, which names the exit code. `npx opscrew logs`, or Portainer under **Stacks**, shows the output | In your terminal, with the last lines the command wrote and the app's secrets masked |
| Going back to an earlier version | `npx opscrew rollback` runs no release command | Not with `rollback`: see [below](#a-new-version-goes-live-with-opscrew-provision) |

In your Portainer, the workflow learns how far the stack is from the app's site: the file
`/.well-known/opscrew-version` has a second line with the deploy's number, the stage, and the
service it waits for, or for a failure the service and its exit code. Everyone who can open the site
can read it. It never has a password or a line of output. That is why
GitHub must reach the site for a release command. What happens when it can't depends on how visitors
reach the app:

- **Behind your own reverse proxy**, the workflow looks first, and stops before it changes anything. A
  plan with only one-time setups still deploys then, in one step: the setups run beside the new
  version, which may restart until they are done, and which also starts when a setup fails. The
  workflow says so in a notice. An app without a domain is always deployed that way. The approval of
  `npx opscrew provision` says which of these your app gets.
- **With Caddy or a Cloudflare Tunnel**, the site comes up with the stack, so the workflow writes the
  first stage and waits. When GitHub never gets an answer, it stops after 20 minutes, says that it
  couldn't read the site, and starts neither the release command nor the new version.

If a deploy is cut off between two stages, `npx opscrew drift` says so. On your own Swarm it names what
may be running (the data services, the release command or the new version) and what to run to go on. In
your Portainer it says that the deploy branch holds a stage, and the next run of the workflow goes on
from there.

**Two deploys of one app at the same time.** In your Portainer, GitHub Actions runs them one after the
other. On your own Swarm, when two `npx opscrew provision` deploy in stages, the first that changes
something goes on. The other one stops, before it changes anything or before its next stage. Neither
stops a release command of the other that is still running: OpsCrew says that it runs, and how to stop
it when it hangs.

**An app that is on a Swarm already** with one PostgreSQL login keeps it, and `npx opscrew provision`
says how to [switch to two](databases.md#switching-an-existing-database). A deploy takes no snapshot
on a Swarm, so take one first: `npx opscrew snapshot` on your own Swarm, or a backup of your own on
one in your Portainer. An app with neither a release command nor a setup is deployed as before.

## Deploying to your own Swarm over SSH

When you run Docker Swarm without Portainer, connect OpsCrew directly to a **Swarm manager node**
over SSH (`target.provider: own`, `target.swarm: true` in `opscrew/plan.yaml`):

1. Run `npx opscrew interview`, pick **Your own server**, and set `server.swarm` to `yes`.
2. Run `npx opscrew design`. OpsCrew sets `target.swarm: true` and `deploy.snapshots: false` (with
   no `dataEncryption`, `shares`, `home`, or `created`).
3. Run `npx opscrew provision`. The first run changes nothing on your Swarm, since there is no image
   to run yet: it writes the GitHub Actions workflow that builds the app's image and opens its pull
   request.
4. Merge the pull request and wait until the workflow has built the image.
5. Check out the updated branch and run `npx opscrew provision` again. OpsCrew inspects the manager
   read-only (`docker info`, `docker stack ls`, `docker service ls`), renders `swarm-stack.yaml` with
   local config files (`./configs/<key>`) and the image named by its digest, builds a SHA-256
   hash-bound Swarm host plan, asks for approval, and streams secrets solely over stdin
   into `docker stack deploy` (never written to disk or CLI arguments). With a release command or a
   one-time setup, the approval covers [every stage](#migrations-and-one-time-setups).

`npx opscrew provision` then waits until every service runs and passes its health check, at most 10
minutes and the same containers stay up for 30 seconds, before it says that the app is deployed. On top
comes twice the longest that a service may take to start, since a version that Swarm goes back to has
to start again too: [`deploy.healthTimeoutSeconds`](zero-downtime.md#an-app-that-starts-slowly), the
start period and tries of a [health check of your own](apps-without-web.md), or 5 minutes for an app
with [companions](companions.md), more when their health checks need it. Each further copy of the app
or a worker adds a minute and the app's time to start, since Swarm replaces them one after another.
When a service doesn't get there, it names the service and what Docker says of it.

### Moving between Docker Compose and your Swarm

OpsCrew deletes nothing from your volumes in either direction, but Compose (`<app>_…`) and Swarm
(`opscrew-<app>_…`) use different volume names, so the new side starts empty. Copy your data first if
you want to keep it.

- **To the Swarm, with `app.single: true`:** if a standalone Docker Compose copy of the app still
  runs in `/srv/apps/<app>` (or Docker can't check), the `provision` that would deploy the app's
  image refuses before it changes anything. Run `docker compose down` in `/srv/apps/<app>` (without
  `-v`, so your Compose volumes stay), then run it again. The first run, which only opens the
  workflow's pull request, goes on while the Compose copy serves.
- **Back to Compose (`server.swarm` set to `no`):** `provision` refuses for every app while
  `.opscrew/own-swarm.json` or the stack `opscrew-<app>` still exists (or if `docker stack ls` fails
  on an active Swarm manager). Run `docker stack rm opscrew-<app>`, wait until `docker ps` no longer
  shows its containers, and delete `.opscrew/own-swarm.json` if present. Or, when that file is still
  on this computer, set `server.swarm` back to `yes`, run `opscrew design` and `opscrew destroy`,
  then set it to `no` again and run `opscrew design` before `opscrew provision`.

### A new version goes live with `opscrew provision`

**A push to your branch never deploys to your own Swarm.** It builds the new image and stops there:
GitHub gets no login to your servers. When the workflow has finished, run `npx opscrew provision` on
the computer you deploy from. It finds the newest image the workflow built, shows its digest in the
plan and deploys it once you approve it. The end of the workflow, the pull request and provision
itself say so too.

- **The image tag** `opscrew-<environment>.next` in GitHub Container Registry names that newest
  image. The stack itself runs the digest, so a later build never changes what you approved.
- **The app's values** stay on your computer: OpsCrew sends them to the manager. Only values the
  image's build needs are stored in GitHub Actions.
- **Old images** of this environment stay in the registry: GitHub doesn't know which one your Swarm
  runs, so the workflow deletes none of them. Delete the ones you no longer need in the package's
  settings on GitHub.
- **Going back to an earlier version:** `opscrew rollback` can't do it here. Revert the change
  (`git revert <commit>`), push, wait until the workflow has built the image, and run
  `npx opscrew provision`.
- **The scheduled check** (`opscrew scan` in GitHub Actions, with its alert issues) isn't set up for
  an app on your own Swarm yet, and provision says so. Run `npx opscrew verify` and
  `npx opscrew drift` yourself.
- **Only from GitHub:** the repository must be on GitHub, and the environment built from its own
  branch by GitHub's machines, not by a runner of your own. `opscrew promote` to or from an
  environment on your own Swarm isn't there yet; OpsCrew says so before it changes anything.

An app you set up with an earlier OpsCrew, which had no image to run, needs no change: run
`npx opscrew provision` and go through the steps above from step 3. It keeps the passwords the earlier
run made.

### A database's patch on a Swarm

A newer OpsCrew can bring a newer patch of your database, cache or queue, and that service restarts
once with it, for a few seconds. There is no pull request for it on your own Swarm: `npx opscrew
provision` compares the images your Swarm runs with those it would deploy, and the approval names each
service that moves, with both versions.

- **Take a snapshot first:** a deploy takes none on a Swarm. Say no, run `npx opscrew snapshot`, then run
  `npx opscrew provision` again and approve it.
- **Nothing goes to an older version.** A service whose image is newer than OpsCrew's stays on it. When
  OpsCrew can't read which images run, it stops before it changes anything and says what to check on the
  manager.
- **An image OpsCrew doesn't know,** under a tag without its full version, stays too. Provision
  says so and gives the `docker service update` command for when you know it is older.

`npx opscrew rotate` moves nothing to another image: it starts each service again on the one it runs.

On a Swarm in your Portainer, the patch comes with provision's pull request, as on
[every other target](supply-chain.md#when-an-image-changes). Back the data up before you merge it (see
[Backups](#backups)).

### A private image

Every node that runs the app must be able to pull its image. A private repository's image is private
too, and then Docker on the manager needs its own login. On the manager, as the user OpsCrew connects
with, run:

```bash
docker login ghcr.io
```

Give your GitHub user name and, as the password, a classic token with only `read:packages`. Docker
keeps that login on the manager and hands it to the nodes with each deploy
(`--with-registry-auth`); OpsCrew never sees or stores it. Docker writes it to `~/.docker/config.json`
there without encryption, unless you set up one of
[Docker's credential helpers](https://docs.docker.com/reference/cli/docker/login/#credential-stores).

Swarm keeps the login it got with the last deploy. So before the token expires, log in with a new one
**and run `npx opscrew provision` once more**; otherwise a node that has to pull the image later
can't.

Before it asks for your approval, `npx opscrew provision` checks that the manager can read the image,
and stops with this command when it can't. Making the package public on GitHub works too.

### Multi-manager Swarms over SSH

Unlike Portainer (which is limited to a single manager because Portainer's API can hop between
managers), **your own Swarm over SSH supports multi-manager clusters (`managers >= 1`)**:

- OpsCrew pins stateful services (databases and persistent volumes) by the inspected manager's node
  ID (`node.id == <dataNodeId>`), never by `node.role == manager`.
- Stateless services (the web app, workers, tunnel connector) can schedule across any node in the
  cluster.
- On first deploy, OpsCrew records `{ "clusterId": "...", "dataNodeId": "..." }` in
  `.opscrew/own-swarm.json` (local only, never committed, no secrets). Any subsequent `provision`,
  `drift`, or `destroy` refuses if SSH reaches a different cluster or manager node, so databases
  never start on empty volumes.
- Worker nodes (`ControlAvailable: false`) are always refused before any change.

### Verify, drift and destroy on your own Swarm

- `npx opscrew verify` checks that the server is an active manager matching `.opscrew/own-swarm.json`,
  that `opscrew-<app>` exists, and that every service has all desired replicas running.
- `npx opscrew drift` compares the live Swarm manager, stack presence, service replicas, and the
  recorded cluster/data-node pin read-only.
- `npx opscrew destroy` builds a hash-bound removal plan requiring `allowDestroy` and typing
  `opscrew-<app>`, runs `docker stack rm`, cleans up the stack files and `.opscrew/own-swarm.json`,
  and leaves your server, Swarm cluster, and named data volumes intact. The timers of the scheduled
  snapshots, the autoscaler and each add-on that no other app uses have an approval of their own, asked
  before anything changes. One you don't approve stays, and `npx opscrew destroy` asks for it again.
  `--plan-only` shows every plan with its hash and changes nothing. A script can't approve these
  removals: run it in a terminal.
- `npx opscrew stop`, `start` and `restart` don't work on your own Swarm yet. They stop before they
  change anything and name the command to run on the manager: `docker service scale` or
  `docker service update --force`, with the app's services, its workers' and `cron`'s.
- `npx opscrew rotate` gives a service or the app [new passwords and secrets](#changing-a-password-or-secret).

## Reading logs

`npx opscrew logs` works for an app on your own Docker Swarm over SSH and on a Swarm in Portainer,
read-only, with every line masked by the redactor, and scoped strictly to this app's stack
(`opscrew-<app>`, or the environment's stack name):

```bash
npx opscrew logs                             # the web process's latest 200 lines
npx opscrew logs --service worker --tail 50  # a worker's latest 50 lines
npx opscrew logs --service db --since 15m    # a backing service's lines of the last 15 minutes
npx opscrew logs --service release           # the one-shot release command service
npx opscrew logs --service db-init           # a service's one-time setup (<service>-init)
npx opscrew logs --follow                    # stream new lines until Ctrl-C
```

- **What it reads:** the web process (`app`, default), enabled workers, cron (`cron` or any cron
  job's name), companions, backing services, `edge` (the Caddy in the app's stack), and by name
  also the one-shot services `release` and `<service>-init`. Tasks on all nodes of the Swarm are
  included, the finished ones Swarm still keeps too (five finished tasks per replica by default).
- **When a service isn't there right now:** a deploy adds `release` (which stays idle so its last
  output remains readable) and `<service>-init` when the plan needs them, and a newly added part
  isn't on the Swarm until the next deploy. When a requested service isn't in the stack yet,
  `opscrew logs` says so plainly and lists the stack's services that are.
- **When a node is unavailable:** if one node in the Swarm is down, `opscrew logs` still shows the
  lines from the reachable nodes and notes which node could not be reached in the first line.
  During `--follow`, a node that goes down over SSH simply stops sending lines; through Portainer
  (which polls), `opscrew logs` notes the unavailable node once and keeps streaming from the
  remaining nodes.
- **How it reads:** over SSH, `docker service logs` on the Swarm manager after checking the
  recorded Swarm cluster and data-node pin; in Portainer, through Portainer's Docker API with
  `PORTAINER_API_KEY` (checking the manager and recorded node pin, and polling every 2 seconds when
  following).
- **Options:** `--tail`, `--since` and `--follow` work on both paths. `--failed` keeps no separate
  `.failed-deploy/` file on a Swarm because Swarm rolls failed tasks back itself and keeps the logs
  of the finished tasks Swarm still keeps on each service. The MCP tool `opscrew_logs` reads the
  same Swarm services (without following), capped at 500 lines and 64 KiB.

## Moves

OpsCrew doesn't move an app to or from a Swarm yet. [Moving to another provider](retarget.md) and
[moving the Cloudflare setup to another account](cloudflare-move.md) stop before they change
anything when either side runs on a Swarm.

## The single manager

OpsCrew deploys to a Swarm with one manager for now. With more, it stops before it changes anything:

```text
The Docker Swarm of environment "<environment>" has 3 managers; OpsCrew deploys only to a Swarm with one manager for now.
```

Demote the other managers to workers (`docker node demote <node>` on the manager), or pick a
standalone Docker environment, then run the command again.

This keeps what OpsCrew reads from Portainer coming from the same node every time: with several
managers, Portainer's facts could come from another manager between two plans. The stack plan is
also bound to the Swarm's cluster id, so a plan made for one Swarm is never applied to another.

## Your data stays on its node

A Swarm volume lives on one node. A database whose task moves to another node starts there on an
empty volume. So every service that keeps data, the backing services and an app, worker or
companion with a SQLite or files volume, runs once and stops before its new version starts, and is
pinned to one node by the node's id (`node.id == <id>`). It is never pinned by the node's role or
name: a second manager or a renamed node would move the data to an empty volume. The stack's Caddy
and its small `stamp` service run on that node too, as does `companion_folders`, which gives the new
folder of a [companion](companions.md#an-app-that-brings-its-own-database) with a `user` its owner. The app without data, its workers and the
tunnel's connector may run on any node.

The node is the one Portainer reaches, the manager, and OpsCrew records it at the app's first
deploy, in `.opscrew/portainer-swarm.json` on your computer (`.opscrew/environments/<env>/` for
another [environment](environments.md)). It holds only the node's id:

```json
{
  "dataNodeId": "<the node's id>"
}
```

Every later plan uses that node. When Portainer reaches another node, OpsCrew stops before it
changes anything, with "OpsCrew never moves the app's data to another node", names both nodes and
says what to do. Connect Portainer's environment to the recorded node again, then run the command
again.

If the file is damaged, OpsCrew can't tell where the data is and stops. Write the node's id back
into it as above: `docker node ls` on the manager lists it, and Portainer shows it under **Swarm**
→ the node that runs the app's database.

Without the file, `npx opscrew drift` doesn't compare the Swarm stack's file (it says so), and the
next `npx opscrew provision` records the node Portainer reaches.

### Moving the data to another node on purpose

OpsCrew never moves the data itself. To move it:

1. Stop the app's stack in Portainer, so nothing writes to the data.
2. Copy each of the app's volumes (`opscrew-<app>_…`) from the old node to the new one, under the
   same names. A copy of the volume's folder works, for example with `tar` in a small container on
   each node.
3. Make the new node the one Portainer's environment reaches.
4. Delete `.opscrew/portainer-swarm.json` (or the environment's copy).
5. Run `npx opscrew provision`. It pins the data to the node Portainer reaches now, shows the stack
   plan and applies it once you approve its hash.

Once the app runs on the new node with its data, remove the old copies on the old node yourself.

## Settings files are Swarm configs

The settings files of the stack, such as the Caddyfile, the crontab and the services' own files,
are [Swarm configs](https://docs.docker.com/engine/swarm/configs/), since a Swarm stack has no folder
of its own in Portainer.

- **Named by their content:** each one is `opscrew-<app>-<file>-<12 hex digits of its SHA-256>`,
  shortened to fit Swarm's name limit. Swarm can't change a config in place, so a changed file
  becomes a new config.
- **Labelled with the app:** OpsCrew creates each one with the label `opscrew.app=<app>`, before
  the stack, and the stack plan lists each name and SHA-256, so its hash covers the files. Before
  creating one, OpsCrew checks its content against that SHA-256.
- **Never someone else's:** a config of a planned name with other content stops OpsCrew. Remove or
  rename it yourself (`docker config rm <name>`), then run the command again.
- **Old ones removed after an update:** neither Swarm nor Portainer removes a stack's old configs.
  After a successful update, OpsCrew removes the app's configs that the new stack no longer uses,
  as part of the same stack plan. It removes only configs with the app's label and the app's name
  at the start, since a name alone could be another app's (`shop` and `shop-api`).
- **In-use ones left for the next run:** while Swarm still finishes the rolling update, an old task
  may still use an old config, and Docker refuses to remove it. OpsCrew leaves it, says "stays for
  now: a service still uses it while Swarm finishes the update", and the next
  `npx opscrew provision` removes it. That is never an error.

`npx opscrew destroy` removes all the app's configs after its stack.

## When a new version fails

The deploy workflow writes the new image to the `opscrew-deploy` branch, as on a single Docker
host, and Portainer updates the stack. Because Swarm starts each new task before it stops the old
one, the old version can keep answering the site's health check while Swarm restores it. So the
workflow doesn't trust the health check alone: a small `swarm-status` service in the app's stack
tells it how the rollout went.

- **What it reads:** the app's service and that service's running tasks, through a read-only proxy to
  Docker. With a [release command or a one-time setup](#migrations-and-one-time-setups), also the
  data services, the setups and `release` of this app, each named one by one. Every other request is
  refused. It is the only service with access to Docker, it has no ports and it is on a network of
  its own, shared only with `stamp`, which writes the version the site reports. Docker's answer about
  a service holds its settings; `stamp` keeps only the state and the exit code.
- **When the version counts as deployed:** only once Swarm says the update completed and every
  running task runs the new image.
- **When the rollout fails:** when Swarm pauses the update or rolls it back, the workflow fails at
  once with a plain message and writes the previous image back, as it does when the health check
  fails. It never reports a failed rollout as deployed.

No new credential reaches GitHub Actions for this.

## Backups

- **On your own Swarm over SSH:** manual `npx opscrew snapshot`, `npx opscrew restore <id>`,
  `npx opscrew restore --drill`, and scheduled snapshots and restore drills
  (`snapshots.schedule` / `snapshots.drills.schedule` installed as systemd timers on the data node)
  are supported. Online databases and caches dump inside their running container on the data node;
  for a volume that needs its services stopped, OpsCrew records their replica counts in
  `.snapshots/.swarm-scale`, scales them to `0` (never `docker stop`), archives or restores with
  `--network none`, and scales them back.
  - **What stops for a folder of the app** is what mounts it, as on a single server: the app, its
    workers and its cron, then each [companion](companions.md) that uses it. A snapshot stops them for
    SQLite, for a folder with
    [`snapshot: stopped`](snapshots.md#folders-a-database-writes-to) and for `storage.files` without
    a `snapshot`; one with `live` is copied while everything runs, and `none` is left out.
  - **A restore stops the app and every companion,** also one that mounts no folder, because it may
    write to a database that goes back. It is refused while the stack still runs a service the plan no
    longer has: run `npx opscrew provision` first, which removes it. Caches and queues stay as they
    are, and the approval names them. A snapshot of another version is refused
    ([the version rule](snapshots.md#the-version-rule)). So is one with a service's own files, such as
    RabbitMQ's, from before that service's password was [rotated](credential-rotation.md): they hold the old
    password, which OpsCrew can't set again on a Swarm. Take a snapshot after each rotation, or
    restore the other parts with `--only`.
  - A companion that writes to a `stopped` folder gets 120 seconds to stop (Swarm's own limit is 10).
    The next `npx opscrew provision` sets that, which restarts it once. The app, its workers and its
    cron get the same time as in a deploy (for the app `deploy.drainSeconds` and a few seconds), also
    when they write to such a folder.
  - **OpsCrew can't tell when that time wasn't enough:** Swarm then kills the container and keeps no
    reliable record of it, so the copy counts as good. It is like one taken after a power cut.
  - **Everything stops once,** together, for all the copies of a snapshot that need it. What can be
    copied while it runs is copied first.
  - **A copy that is cut off,** because the connection is lost or the server restarts, leaves the
    services at `0`: Swarm keeps them there. The next snapshot, by hand or on the schedule, starts
    them first, whatever it copies itself. Until then `npx opscrew status` says what is stopped, and
    that `npx opscrew snapshot` starts it.
  - **A command that outlives its connection** goes on, on the data node, and OpsCrew never starts
    another beside it: the next snapshot or restore waits up to 30 seconds for it, then stops and
    says so. When a restore's load may still be running, OpsCrew doesn't load the earlier copy over
    it either: the app stays stopped, and you finish the restore once that load has ended.
    `npx opscrew status` says whether it still runs. If it hangs, for example on a lock in the
    database, end it on the manager: `docker service update --force opscrew-<app>_<service>` restarts
    that database, and Swarm keeps its data. Then restore again; a run that lost its connection gives
    way within 2 minutes. When only Docker's client of a load was killed, OpsCrew ends the load the
    same way itself and says so.
  - **One at a time.** Each snapshot or restore holds the app (`.snapshots/.held`) from its start to
    its end, so a deploy, a rotation, the autoscaler and another snapshot wait or stop. A run by hand
    that hasn't been heard of for 2 minutes gives way to the next one; a scheduled one that was
    killed does at once. When it had stopped nothing yet, deploys and the autoscaler go on then too.
    While a deploy's release command runs, no snapshot or restore starts.
  - **Nothing else may use the folder.** When a container still mounts it after those services
    stopped, such as a service the plan no longer has or a container you started yourself, OpsCrew
    names it, copies nothing and starts everything again.
  - **Only when it fits:** when less than 1 GiB or 10% of the disk would stay free beside a copy of
    the folders, OpsCrew stops nothing and takes no snapshot.
  - **A restore copies the data as it is now first,** into a snapshot of its own that it names, with
    everything that uses the data stopped, and puts that copy back when the restore fails. When that
    fails too, or the restore is cut off, the app stays stopped, so it never starts on half-restored
    data: `npx opscrew restore <id>` with the named snapshot, or any other, finishes it, and
    `npx opscrew status` says so until then. OpsCrew makes
    no copy of data an earlier restore left half changed.
  - **The schedule deletes only its own snapshots** (`snapshots.schedule.keep`). Those taken by hand,
    a restore's copies included, stay until you delete their folders on the data node,
    `/srv/apps/<app>/.snapshots/<id>`: `npx opscrew snapshot list` and `delete` don't reach a Swarm
    yet, so they refuse and name that folder. `npx opscrew status` shows only the last one.
  - **A drill removes its containers with their volumes;** what a stopped drill left, the next one
    removes. Drills of an earlier OpsCrew could leave anonymous Docker volumes holding restored data on
    the data node, and nothing marks them as OpsCrew's: `docker volume ls --filter dangling=true` lists
    the volumes no container uses, and `docker volume rm <name>` removes one once you know it isn't
    needed.
- **In your Portainer:** scheduled online database/cache snapshots and scheduled restore drills
  of the databases (`snapshots.schedule` / `snapshots.drills.schedule`) are supported via a separate static
  stack (`opscrew-<app>-snapshots`) pinned to the data node with no Docker socket and no Portainer
  API token. They copy databases and caches, and **no folder of the app**: one with
  `snapshot: live` (`storage.files` or `storage.volumes`) is not in them, so back it up yourself;
  `npx opscrew design` names it. Schedules that require stopping a service (SQLite, `storage.files`
  without a `snapshot`, `snapshots.schedule.stop`, or `deploy.snapshotStop`) and
  manual `opscrew snapshot`, `opscrew restore`, and `opscrew restore --drill` commands are refused
  on a Portainer Swarm because Portainer's Docker proxy cannot pin one-off containers to the data
  node, join the non-`attachable` `internal` overlay network, or lock out webhook deploys while
  scaling services to `0`. For those workflows, use your own Swarm over SSH or a standalone
  Portainer host.

- **No copy off the server, on either:** OpsCrew makes none on a Swarm yet. Provision refuses a plan
  with `snapshots.offsite`, and so do `npx opscrew snapshot offsite on` and
  `npx opscrew restore <id> --from offsite`, before anything changes. Turn the setting off with
  `npx opscrew snapshot offsite off`, and copy the snapshots off the data node yourself: the folder
  `/srv/apps/<app>/.snapshots` on your own Swarm, the volume `opscrew-<app>_snapshots` in Portainer.

### Restoring a scheduled dump on a Portainer Swarm

Scheduled snapshots on a Portainer Swarm write dumps into the `opscrew-<app>_snapshots` volume on
the Swarm's **data node**: `<id>/<service>.dump` for a database, `<id>/<service>.rdb` for Valkey,
Redis or Dragonfly. Each `<id>` folder holds the copy of one service. Dragonfly saves each copy in
its own data volume first, as `opscrew-snapshot.rdb`, and that file stays there until the next one
replaces it: leave room in the volume for one more copy of its data.

To restore a copy by hand, as root on the data node, run these steps in one terminal, to the end.
**Until step 7 is done, don't deploy and don't run `npx opscrew provision`:** either may start what you
stopped, and the app would write while you restore. Nothing copies this service either until then, and
`npx opscrew status` says so.

1. **Stop the service's scheduled snapshots**, so that no new copy replaces the one you restore. Name
   the service, here `db`:

   ```sh
   SERVICE=db
   docker service scale "opscrew-<app>-snapshots_snapshot-$SERVICE=0"
   until [ -z "$(docker ps -q --filter "label=com.docker.swarm.service.name=opscrew-<app>-snapshots_snapshot-$SERVICE")" ]; do sleep 1; done
   ```

2. **Scale the app to `0`** so nothing writes while you restore, and wait until its tasks stop.
   `docker service ls` shows how many copies each service runs now, which you need in step 6. Do the
   same for each worker (`opscrew-<app>_<worker>`) and for `opscrew-<app>_cron`, if the app has them:

   ```sh
   docker service scale opscrew-<app>_app=0
   docker service ps opscrew-<app>_app
   ```

3. **Locate the copy** on the data node (each folder is a UTC timestamp `<id>` with `about.json`,
   which names its service, and the copy):

   ```sh
   SNAP_DIR="$(docker volume inspect --format '{{.Mountpoint}}' opscrew-<app>_snapshots)"
   ls -1 "$SNAP_DIR"/*
   ```

   Then name the one to restore. It shows the file, and an error when that `<id>` has no copy of this
   service:

   ```sh
   COPY="$(ls "$SNAP_DIR/<id>/$SERVICE".*)"
   ls -l "$COPY"
   ```

4. **For a database, find its running container** on the data node by its Swarm labels:

   ```sh
   DB_CID="$(docker ps -q --filter label=com.docker.stack.namespace=opscrew-<app> --filter "label=com.docker.swarm.service.name=opscrew-<app>_$SERVICE" --filter status=running | head -n 1)"
   ```

5. **Put the copy back.** Each block here looks for the copy first and stops at the first command that
   fails, so a wrong `<id>` changes nothing. It ends with `Restored`: without that word, the copy isn't
   back, and you do the step again once you fixed what the error says.

   A database's dump loads into that container using the container's own environment variables (never
   passing a password on a command line):

   - **PostgreSQL** without `logins: separate` under the service's `options` in `opscrew/plan.yaml`:

     ```sh
     [ -s "$COPY" ] && docker exec -i "$DB_CID" sh -c 'export PGPASSWORD="$POSTGRES_PASSWORD" && psql -X -q -h 127.0.0.1 -U app -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS app WITH (FORCE)" -c "CREATE DATABASE app OWNER app TEMPLATE template0" && pg_restore -h 127.0.0.1 -U app -d app --no-owner --single-transaction' < "$COPY" && echo Restored
     ```

   - **PostgreSQL with [two logins](databases.md#two-logins)** (`logins: separate`): the dump loads as
     `app_owner`, never as the superuser, so nothing in it runs with more rights than the app's own:

     ```sh
     [ -s "$COPY" ] && docker exec -i "$DB_CID" sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -q -h 127.0.0.1 -U app -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS app WITH (FORCE)" -c "CREATE DATABASE app OWNER app_owner TEMPLATE template0" && PGPASSWORD="$OPSCREW_OWNER_PASSWORD" pg_restore -h 127.0.0.1 -U app_owner -d app --no-owner --single-transaction' < "$COPY" && echo Restored
     ```

     The deploy in step 7 then gives `app_runtime`, the login the app uses, whatever right is missing.
     Tables `app_runtime` had made itself, as pg-boss does, belong to `app_owner` now:
     [hand them back](databases.md#repairing-a-database-an-earlier-version-restored) before you start the
     app. An extension only a superuser may create, such as PostGIS, stops the load with
     `permission denied to create extension`.

   - **MySQL:**

     ```sh
     [ -s "$COPY" ] && docker exec -i "$DB_CID" sh -c 'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD" && mysql -h 127.0.0.1 -u root -e "DROP DATABASE IF EXISTS app; CREATE DATABASE app" && mysql -h 127.0.0.1 -u root --max-allowed-packet=1G app' < "$COPY" && echo Restored
     ```

   - **MariaDB:**

     ```sh
     [ -s "$COPY" ] && docker exec -i "$DB_CID" sh -c 'export MYSQL_PWD="$MARIADB_ROOT_PASSWORD" && mariadb -h 127.0.0.1 -u root -e "DROP DATABASE IF EXISTS app; CREATE DATABASE app" && mariadb -h 127.0.0.1 -u root --max-allowed-packet=1G app' < "$COPY" && echo Restored
     ```

   - **MongoDB:**

     ```sh
     [ -s "$COPY" ] && docker exec -i "$DB_CID" sh -c 'umask 077 && trap "rm -f /tmp/opscrew-mongo.yaml" EXIT && printf "password: '\''%s'\''\n" "$MONGO_INITDB_ROOT_PASSWORD" > /tmp/opscrew-mongo.yaml && HOME=/tmp mongosh --quiet --nodb --eval '\''const c = connect("mongodb://127.0.0.1:27017/admin"); c.auth("app", process.env.MONGO_INITDB_ROOT_PASSWORD); c.getSiblingDB("app").dropDatabase()'\'' && mongorestore --host 127.0.0.1 --username app --authenticationDatabase admin --config /tmp/opscrew-mongo.yaml --nsInclude="app.*" --archive --gzip' < "$COPY" && echo Restored
     ```

   **Valkey, Redis or Dragonfly:** the service's `options.mode` in `opscrew/plan.yaml` says whether it
   is a cache or a queue.

   ```sh
   DATA_DIR="$(docker volume inspect --format '{{.Mountpoint}}' "opscrew-<app>_${SERVICE}_data")"
   OWNER="$(stat -c %u:%g "$DATA_DIR")"
   ```

   - **Dragonfly as a cache** loads the copy while it runs, and answers `OK`:

     ```sh
     [ -s "$COPY" ] && cp "$COPY" "${DATA_DIR:?}/opscrew-snapshot.rdb" &&
       chown "$OWNER" "$DATA_DIR/opscrew-snapshot.rdb" &&
       docker exec "$(docker ps -q --filter "label=com.docker.swarm.service.name=opscrew-<app>_$SERVICE")" sh -c 'REDISCLI_AUTH="$DFLY_requirepass" redis-cli DFLY LOAD opscrew-snapshot.rdb' | tee /dev/stderr | grep -qx OK &&
       rm "$DATA_DIR/opscrew-snapshot.rdb" && echo Restored
     ```

   - **The others** load it when they start, so stop the service first:

     ```sh
     [ -s "$COPY" ] && docker service scale "opscrew-<app>_$SERVICE=0" &&
       until [ -z "$(docker ps -q --filter "label=com.docker.swarm.service.name=opscrew-<app>_$SERVICE")" ]; do sleep 1; done
     ```

     Then, for **Valkey or Redis as a queue**:

     ```sh
     [ -s "$COPY" ] && cp "$COPY" "${DATA_DIR:?}/restore.rdb" &&
       rm -rf "$DATA_DIR/appendonlydir" && mkdir "$DATA_DIR/appendonlydir" &&
       mv "$DATA_DIR/restore.rdb" "$DATA_DIR/appendonlydir/appendonly.aof.1.base.rdb" &&
       echo "file appendonly.aof.1.base.rdb seq 1 type b" > "$DATA_DIR/appendonlydir/appendonly.aof.manifest" &&
       chown -R "$OWNER" "$DATA_DIR/appendonlydir" &&
       docker service scale "opscrew-<app>_$SERVICE=1" && echo Restored
     ```

     For **Dragonfly as a queue**:

     ```sh
     [ -s "$COPY" ] && cp "$COPY" "${DATA_DIR:?}/restore.rdb" &&
       rm -f "$DATA_DIR"/dump* && mv "$DATA_DIR/restore.rdb" "$DATA_DIR/dump.rdb" &&
       chown "$OWNER" "$DATA_DIR/dump.rdb" &&
       docker service scale "opscrew-<app>_$SERVICE=1" && echo Restored
     ```

     For **Valkey or Redis as a cache**, whose last line keeps later starts from loading the copy
     again:

     ```sh
     [ -s "$COPY" ] && cp "$COPY" "${DATA_DIR:?}/dump.rdb" &&
       chown "$OWNER" "$DATA_DIR/dump.rdb" &&
       docker service scale "opscrew-<app>_$SERVICE=1" &&
       rm "$DATA_DIR/dump.rdb" && echo Restored
     ```

6. **Scale the app back up** to the count it had (`1` or your `app.replicas` value), and its workers
   and `cron` with it:

   ```sh
   docker service scale opscrew-<app>_app=<replicas>
   ```

7. **Start the scheduled snapshots again.** The next copy is made once the newest one is a whole
   interval old:

   ```sh
   docker service scale "opscrew-<app>-snapshots_snapshot-$SERVICE=1"
   ```

   After you restored a PostgreSQL with two logins, also run the app's deploy workflow again: **Run
   workflow** on its page in the repository's **Actions** tab.

The copies of a service you took out of the plan stay: its schedule is gone, and OpsCrew deletes only
copies of the services it still snapshots. Once you no longer need them, list them on the data node
(`SNAP_DIR` as in step 3) and delete each folder it names:

```sh
grep -l '"name":"<service>"' "$SNAP_DIR"/*/about.json
rm -rf "$SNAP_DIR/<id>"
```

## Moving to another Cloudflare account

[Moving the app's Cloudflare setup to another account](cloudflare-move.md) isn't supported for an
app on a Swarm yet: the move starts the app's next tunnel connector as a standalone stack beside
the app's network, which has no Swarm form. `npx opscrew cloudflare move --to <account>` stops before it
changes anything, with "Moving an app on a Docker Swarm to another Cloudflare account isn't supported yet".
Move it while the app runs on a standalone Docker environment, or move its DNS records by hand.

## Removing the app

`npx opscrew destroy` works as on [a single Docker host](portainer-target.md#removing-the-app): you
type the app's name, and it removes the app's stacks, then its Swarm configs, the registry entry
and what OpsCrew created on Cloudflare and GitHub. The app's data volumes stay unless you add
`--delete-data`, which needs the data node up. When that node is gone for good, so is its data: leave
`--delete-data` out.

Three kinds of stacks beside the app's own have an approval of their own, by the hash of their removal:

| Stack | Name you type | In a script |
|---|---|---|
| Scheduled snapshots, `opscrew-<app>-snapshots` | The app's name, typed once for it and the app | `--confirm <app>` |
| Autoscaler, `opscrew-<app>-scaler` | `<app>-<env>`, for example `shop-prod` | `--confirm <app>-<env>` with `--approve <hash>`, beside `--confirm <app>` |
| An [add-on](#add-ons-and-monitoring-on-a-swarm) that no other app uses | The stack's name | Not possible: remove it in Portainer (**Stacks**) |

`npx opscrew destroy --plan-only` shows each with its hash and changes nothing. A stack whose removal you
don't approve, or whose file Portainer doesn't give, stays. `destroy` says so and lists it at the end: remove
it in Portainer yourself, because the app's record is closed by then.
