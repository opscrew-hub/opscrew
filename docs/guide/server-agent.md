# OpsCrew's agent on the server: live logs for the dashboard

OpsCrew's hosted dashboard shows your app's logs, its containers' state and each deploy's progress.
Without help, each of those reads runs a job in your repository's CI (GitHub Actions, for example),
which connects to the server: correct, but it takes most of a minute. OpsCrew's agent is a small process next to your
app that answers the dashboard in about a second, and sends new log lines as they come.

It runs only when you use the dashboard. A deployment that doesn't use it never runs an agent, and
`npx opscrew logs` and `npx opscrew status` in your terminal ([logs and status](logs-and-status.md))
don't need one.

## Where it runs

From a repository on GitHub, GitLab, Forgejo, Gitea, Azure DevOps or Bitbucket, on your app's
server, when it is:

- a server OpsCrew created;
- a [server you already have](own-server.md), served publicly or through a
  [Cloudflare Tunnel](own-server.md#the-cloudflare-tunnel), including one [at home](home-hosting.md);
- a [server shared with another app](shared-server.md), where each app has its own agent and token.

Not yet:

- **[a Portainer you already run](portainer-target.md),** [this computer](localhost.md),
  [your own Docker Swarm](docker-swarm.md), a [hosting account](hosting-accounts.md), a site
  without a server of its own ([Cloudflare's hosting](cloudflare-hosting.md),
  [GitHub Pages](github-pages.md)), or a [mail server](mail-server.md);
- **[previews](previews.md);**
- **[a server of its own for a service](split-placement.md):** the agent offers only the parts of
  the app on the app's server.

There, on GitHub, the dashboard keeps reading through GitHub Actions. When the environment has the
dashboard's token anyway, `npx opscrew provision` installs nothing and says why.

## What it reads, and what it can't do

The agent only reads:

- **the logs** of your app's web process (`app`), its workers, its cron jobs (`cron`) and its
  services on the app's server, such as `db`;
- **each of those parts' state:** whether it runs, whether its health check passes, how often it
  restarted, its memory against its limit, how many bytes it received and sent over the network
  since it started, and its image;
- **the server's memory:** how much it has and how much is still available, for the whole server and
  not by app;
- **the deploy's progress:** each step on the server (the upload, the release command, the start
  and the switch), and whether it succeeded or failed;
- **the app's env files,** only to mask their values;
- **for an app whose workers scale on their queue,** which of them autoscaling keeps stopped here
  ([below](#with-autoscaling)).

It never offers the reverse proxy the server's apps share, one-off containers such as the release
command, other apps' containers, or itself.

It can't change anything. It has no shell, and the dashboard has no message that runs a command,
starts or stops a container, or writes a file. Someone who took over the dashboard could read your
app's logs, and nothing more.

A container that stops by itself is reported to the dashboard as a failure. One that was asked to
stop isn't: the agent leaves alone a death within two minutes of the request, or within the
container's own stop grace period and 30 seconds more when that is longer: a worker's
`stopGraceSeconds`, up to 600, or for a PHP app its longest request and 10 seconds. It counts no
grace period longer than 3610 seconds, the longest a plan can give.

A container that keeps failing is reported at most once a minute, and the agent sends at most 30
such reports an hour. When it held some back, it sends the newest of them once the minute is over,
with the number of the others. So the dashboard also learns of the last failure of a container that
then stays down. A failure isn't reported when it happens while the agent isn't connected. A report
is lost, with the number it carries, when the connection breaks as it is sent or when the agent
restarts before sending it. Otherwise the numbers add up to every failure.

### With autoscaling

When the app [scales](scaling.md), the agent also tells the dashboard, for each part, how many of
its containers run on the app's server and, for a worker that scales, whether autoscaling keeps it
stopped there. So a worker stopped because its queue is empty doesn't look like one that crashed.

- **What it can read for that:** when a worker scales, the agent's container gets one more read-only
  mount, the folder `.controllers/active-workers` in the app's folder. It holds one small file per
  scaled worker, with the names of the servers whose copy may run, such as `app` and `w-2`. It holds
  no address, key or command, and the agent sends only its conclusion, never the names. The rest of
  `.controllers`, with the key for the copies' servers, isn't mounted.
- **When it can't tell,** because a file is missing, half-written or not such a list, it says nothing
  about that worker.
- **A worker's stop isn't reported as a failure** while autoscaling keeps it stopped. If Docker
  starts the container again, or the agent can't tell, it is: Docker never restarts one that was
  asked to stop.
- **Copies on other servers are unknown to it.** The agent runs only on the app's server, so its
  counts never include them.
- **A worker you stop by hand** also leaves the controller's list, so it shows as kept stopped by
  autoscaling until the controller starts it again.

An app without scaling has no such mount, and its agent reports as before.

## The read-only Docker proxy

The agent never touches Docker's socket. It reads Docker through a small proxy next to it
(`opscrew-agent-proxy`), which passes only reads:

- Docker's ping;
- the list of containers: the proxy passes the whole server's list, other apps' container names
  included, and the agent asks only for your app's, by its Compose project, and checks each answer;
- the details, logs and figures of your app's own containers, by their names.

The proxy refuses everything else with an error: creating, starting, stopping or removing a
container, running a command in one, and the details, logs and figures of another app's container.
The proxy has no network at all. The agent (`opscrew-agent`) runs on a network of its own, apart
from your app's, as the server's `deploy` user, with a read-only file system and no Linux
capability.

## What it masks

Every log line, error and status field passes OpsCrew's masking on the server, before it is sent.
It masks:

- **every value of 8 characters or more** in your app's `app.env` and in each service's env file,
  not only those with a secret's name, since a framework's key often has none. The app's own
  addresses stay readable (the host lists, `APP_URL` and Symfony's `DEFAULT_URI`), and so does a
  value under 8 characters;
- **the agent's own token;**
- **the query string of each kamal-proxy request line,** shown as `<opscrew:query>`, since a link's
  query can hold a one-time token (kamal-proxy's container masks it already);
- **anything shaped like a known kind of secret,** such as an API token or a private key.

A masked value shows as `[REDACTED:<name>]`. The agent reads the env files again when a deploy
changes them, and a value it read once stays masked while it runs. A
[credential rotation](credential-rotation.md) or a
[service's move to another server](split-placement.md) replaces the files instead, so OpsCrew
starts the agent again after it, and the agent masks the new values. A setting such as `production`
is masked as well; that is the cost of masking every value.

When the agent can't read one of the env files, it stops rather than send lines it couldn't mask.

It never sends any container's settings or environment values, the content of any file other than
masked log lines, or the server's addresses. Its own log, on the server, says only what it does
(connected, refused, reconnecting), never a token or a log line.

A busy app's lines are held to 200 a second per stream; the dashboard is told how many were left
out.

## One connection, outbound

The agent opens one encrypted WebSocket connection (`wss://`) to the dashboard, and checks the
dashboard's certificate. Nothing on your server listens for the dashboard and no port is opened, so
it works behind a home router and when [only Cloudflare reaches your server](origin-protection.md).

When the dashboard can't be reached, the agent tries again, waiting from 1 second up to a minute
between tries. When the dashboard refuses its token, it stops trying and says so in its own log,
until it is started again, as each deploy starts it.

## The token and the address

Both are stored where your repository is, unless the app's
[deploy secrets stay on your server](server-secrets.md#every-day): then `npx opscrew values set` takes
them. On GitHub:

- **The token:** one per app environment, a GitHub secret named as the environment's other deploy
  secrets are: `OPSCREW_AGENT_TOKEN` for the first app's prod, `OPSCREW_STAGING_AGENT_TOKEN` for its
  staging, and `OPSCREW_<APP>_AGENT_TOKEN` or `OPSCREW_<APP>_<ENV>_AGENT_TOKEN` for another
  [app](several-apps.md), such as `OPSCREW_DOCS_STAGING_AGENT_TOKEN`. It is kept in the deploy job's
  GitHub environment when it has one, else in the repository. On the dashboard's side the token
  names exactly one app environment, so it reads only that environment's agent.
- **The address:** the repository variable `OPSCREW_AGENT_URL`, the dashboard's `wss://` address
  (`wss://app.opscrew.dev/agent`), shared by every app in the repository.

On the other hosts the names are the same, but for Bitbucket's:

| Host | Address | Token | Where |
|---|---|---|---|
| [GitLab](gitlab.md#the-dashboards-agent) | `OPSCREW_AGENT_URL` | `OPSCREW_AGENT_TOKEN` | the project's CI/CD variables, for the app's GitLab environment |
| [Azure DevOps](azure-devops.md#the-dashboards-agent) | `OPSCREW_AGENT_URL` | `OPSCREW_AGENT_TOKEN` | the environment's variable group |
| [Forgejo](forgejo.md#the-dashboards-agent), [Gitea](gitea.md#the-dashboards-agent) | `OPSCREW_AGENT_URL` | `OPSCREW_AGENT_TOKEN` | the repository's Actions variables and secrets |
| [Bitbucket](bitbucket.md#the-dashboards-agent) | in `OPSCREW_AGENT_CONNECTION` | in `OPSCREW_AGENT_CONNECTION` | one secured variable of the deployment environment, `<address> <token>` |

When a host doesn't say whether the token is there (your token may not look, or the host is down),
provision leaves the agent as the last one had it and says so. Only a token that is gone removes it.

OpsCrew reads only whether the token exists, never its value. Each deploy writes the address and
the token to `agent.env` in the app's folder on the server, readable only by the `deploy` user, and
never into a log.

## Who can use the token

Anything with the deploy user's access on the server can read the token, and send the dashboard
false logs with it: false lines, a false state or a false deploy's progress for that environment.
That includes whoever can log in as the deploy user, the deploy workflow, and on a shared server the
other apps' deploys, which run as the same user.

The token gives nothing on the server itself, and the dashboard can't change the server with it.
Whoever has the deploy user's access can already reach Docker, which is more. Give that access only
to people you'd trust with the app.

## Adding it and removing it

**Adding it:** once the dashboard has stored the token and the address, run:

```bash
npx opscrew provision
```

Its pull request adds the agent's script (`agent/agent.mjs` in the app's runtime folder, such as
`opscrew/runtime/`), its proxy's allow-list (`agent/Caddyfile` beside it) and the two services to
the app's Compose file, and says what the agent does. Merge it, and the deploy that follows starts
the agent. The agent's image is OpsCrew's pinned Node image, and every later deploy writes
`agent.env` again and restarts the agent. The agent never fails a deploy: when its image can't be
pulled or it doesn't start, the deploy says so, and the app's new version serves.

When the environment has the token but no valid `OPSCREW_AGENT_URL`,
provision installs no agent and says what to set. Without the token it installs none and says
nothing, since the address serves every app in the repository; on GitLab it says so when the token
is there for all environments instead of the app's own. On Bitbucket the deploy checks the
variable's form instead: with one of another form it warns and goes on without the agent.

`npx opscrew status` then shows `OpsCrew's agent for the dashboard: running` under the app's
containers, or `stopped` with what to do.

**Removing it:** delete the token (on Bitbucket the variable `OPSCREW_AGENT_CONNECTION`), from the
dashboard or where your repository is, then run `npx opscrew provision` again. Its pull request
removes the two services and the agent's files (`agent/` in the runtime folder), and the deploy after
it removes the agent's containers and deletes its files on the server: `agent.env`, the deploy's
progress and the `agent/` folder.

`npx opscrew destroy`, and the removal of an app from a server you own or a shared server, remove
the agent with the app's containers and delete `agent.env`, even when the data is kept. Destroy
also deletes the environment's token on GitHub with its other deploy secrets. On another host it
deletes no secret: it lists the token with the others for you to delete. The variable
`OPSCREW_AGENT_URL` stays.

## What it costs

At most 96 MB of the server's memory: 64 MB for the agent and 32 MB for its proxy, each a hard
limit. On a server that holds other OpsCrew apps, `npx opscrew provision` counts them when it
checks that everything fits, and the other apps' agents too. While the dashboard is unreachable,
it costs nothing more.
