# A second app on another app's server

A server OpsCrew created for one app at one of
[the cloud providers OpsCrew creates servers on](index.md#where-your-app-runs) can run more apps, from
other repositories or from the [same one](several-apps.md). The second app gets its own hostnames, its
own containers, data and deploy key, and its own deploys and approvals. It shares the server, its
setup and its proxy with the app OpsCrew created the server for. It adds no server to pay for.

A [server of yours](own-server.md) that already runs an OpsCrew app can take a second app the same
way: you name the app already there, and OpsCrew takes the server's login from it (see
[When the other app is on a server of yours](#when-the-other-app-is-on-a-server-of-yours)).

On this page, `shop` is the first app: OpsCrew created its server, at `shop.example.com`. `blog`
is the second app, at `blog.example.com`, beside it.

## When to share a server, and when not to

Share a server when the apps are small, belong to the same people, and may go down together: a
shop and its blog, a site and its admin tool. Both are served by one proxy on one machine, so a
restart, a resize or an outage of the server takes both down.

Give an app a server of its own when:

- **other people may change it.** Both apps run as the same `deploy` user, which can become root
  through Docker (see [Who can reach what](#who-can-reach-what)). Whoever can change one app's deploy
  can reach the other's data and secrets.
- **it needs a lot of memory or CPU**, or must not slow the first app down.
- **it needs previews, a private network, a VPN, closed public SSH, Beszel or Portainer** on its
  server: none of these is offered on a shared server (see
  [What the first app can no longer do](#what-the-first-app-can-no-longer-do)).
- **it needs a server-wide kernel setting**, as [OpenSearch and Elasticsearch](search-and-analytics.md)
  do.

An app can also be a **native LinuxGSM game**, first or second. The steps are the same, with one more
at the end that opens the game's ports: see
[Several games on one server](game-server-agent.md#several-games-on-one-server).

The first app can be a **bot, a worker or a game**, without a website, and the second app its
website or panel. See [A website beside a bot or a game](#a-website-beside-a-bot-or-a-game).

## Step by step

1. **Set up the first app as usual**, on a server OpsCrew creates, and provision it **on this
   computer**. The second app reads the first app's plan, its server's address and its deploy key
   from its repository folder and from this computer's OpsCrew home, so the first app's repository
   must be on this computer, where it was provisioned.

2. **In the second app's repository, run the interview** and choose **A server another of your
   OpsCrew apps runs on (one OpsCrew created, or one of yours)**:

   ```bash
   cd /home/you/code/blog
   npx opscrew interview
   ```

   OpsCrew asks for the first app's repository folder, for example `/home/you/code/shop`. When that
   repository has several apps, it asks which one runs on the server; when it has several
   environments, which one (prod by default). It asks nothing else about the server: its address,
   SSH login and way of serving come from the first app, and there is no region to choose. There
   is no budget either: the interview asks the budget last, once it knows the server, so it skips
   the question here, and an answers file with `server.shares` needs no `budgetMonthly`. A wrong
   folder stops the interview, saying why.

   In scripts, put the answers in a file and pass `--answers <file>`:

   ```yaml
   provider: own
   server.shares: /home/you/code/shop
   server.shares-app: admin    # only when that repository has several apps
   server.shares-env: prod     # only when it has several environments
   ```

   Running the interview again with another `server.shares` replaces the folder, for example on a
   second computer or after you moved the repository.

3. **`npx opscrew design`** connects to the server through the first app's deploy login, reads it
   (it changes nothing) and runs the checks below. It offers one option, beside `shop` on its
   server, with no price, and shows the [shared-access warning](#who-can-reach-what).

4. **`npx opscrew adapt`**, as for any app.

5. **`npx opscrew provision`** shows three plans and asks for each separately, each approved by its
   hash, as every plan:

   - the **Cloudflare plan**, when the domain is on Cloudflare: `blog`'s hostnames in the rules
     OpsCrew keeps in your zone (see [Your domain on Cloudflare](cloudflare.md));
   - the **infrastructure plan**: the DNS records of `blog.example.com`, pointing at the first
     app's server;
   - the **host plan**: `blog`'s folders, its record on the server and its own deploy key, added to
     the `deploy` user's keys. It changes nothing of the server's setup, and every other key line
     stays as it is. Its approval repeats the [shared-access warning](#who-can-reach-what).

   It then stores the deploy secrets on GitHub, or the Git platform `blog`'s repository is on (the
   server's address, its host key and `blog`'s own deploy key), and opens a pull request with the
   deploy workflow. Merging it runs the first deploy. Provisioning again shows no changes.

From then on, `blog`'s commands log in with its own deploy key. `shop` keeps serving throughout:
the second app's provision, deploys and removal never restart the first app's containers. The edge
is shared, though, so a deploy that brings a newer version of it (after you update OpsCrew)
restarts the edge once, for both apps.

## From GitHub Actions or without the first app's folder

The steps above need both repositories on the computer that provisioned the first app. When the
second app is set up on another computer, or in GitHub Actions from the hosted dashboard, the first
app's project hands over the server's **facts** instead, and lets the second app in with a plan you
approve. The first app's deploy key never leaves its own project. This works for a server OpsCrew
created; for a [server of yours](#when-the-other-app-is-on-a-server-of-yours), answer the second
app's server questions with its own login.

1. **In the first app's repository, export the facts.** This changes nothing:

   ```bash
   cd /home/you/code/shop
   npx opscrew shares export --out ~/shop-server-facts.json
   ```

   The facts are the first app's name, environment and plan, the server's address, its SSH port and
   its host key. They hold no password or key, but they do hold the server's address, so the file
   must be outside the repository folder (OpsCrew refuses a path inside it) and never committed.
   Export stops, as step 2's checks do, when the first app can't take a second one.

2. **In the second app's repository, run the interview** and answer the server question with the
   facts file instead of a folder:

   ```yaml
   provider: own
   server.shares: /home/you/shop-server-facts.json
   ```

   OpsCrew asks nothing about the first app's apps or environments: the facts name them. It saves
   the server's address on this computer only, and pins its host key, so a different server at
   that address later stops every command. Running the interview again asks for the facts again.

3. **Still in the second app's repository, make the join request:**

   ```bash
   npx opscrew shares request --out ~/blog-join.json
   ```

   It makes the app's deploy key when it has none, and writes a short request: the app's name,
   environment, repository, its public key, and which first app it joins. Without `--out` it
   prints the request. Either repository can be on GitHub, GitLab, Forgejo, Gitea, Bitbucket or
   Azure DevOps, the two on different ones too. The request names a GitHub repository as
   `owner/repo` and any other by its `https://` address, never with the user name or token your
   `origin` remote may hold.

   For your own instance on a port other than 443, a repository cloned over SSH doesn't say the
   port: set `GITLAB_HOST`, `FORGEJO_HOST`, `GITEA_HOST` or `AZURE_DEVOPS_HOST` to the host with its
   port, such as `git.example.com:8443`, for every OpsCrew command in that repository. Otherwise
   OpsCrew takes the address without the port for another repository.

   A project or repository on Azure DevOps may have spaces in its name; the request and the plan
   then show the address with `%20` for each. Other characters than letters, digits, spaces, dots,
   dashes and underscores can't be named: rename the project or repository first.

4. **In the first app's repository, let it in:**

   ```bash
   npx opscrew shares join --request ~/blog-join.json
   ```

   Its host plan adds one line to the `deploy` user's keys: the second app's key. Every other line
   stays as it is. The summary names the second app's repository and its key's fingerprint, and
   repeats the [shared-access warning](#who-can-reach-what): that key can run Docker as `deploy`,
   so it reaches every app on the server. When the second app is already on the server with another
   key (a request made again, or on another computer), the summary names that key's fingerprint
   and says it stops working: whatever still uses it can no longer log in. OpsCrew refuses a
   request whose key is already another app's deploy key, the first app's included. You approve the
   plan by its hash, as every plan. A request changed after the plan was shown changes the hash, so
   an approval of the old one changes nothing. In a script, `--plan-only` shows the plan and its
   hash, and `--approve <hash>` applies exactly that plan.

5. **In the second app's repository, run `design`, `adapt` and `provision`** as in steps 3 to 5
   above. They read the first app's plan from the facts and log in with the second app's own key.
   A server that refuses that key stops them, saying the first app's project hasn't run step 4.
   That also happens when the first app's project runs `provision` between steps 4 and 5: it
   removes the joined key, which no app's record on the server names yet. Run step 4 again.

6. **In the first app's repository, run `design` and `provision`** again, so its plan takes in
   the second app (a game server's ports, for example).

Use the same OpsCrew release in both repositories: a second app whose release can't read the first
app's plan in the facts stops and says so.

From the hosted dashboard, with both repositories on GitHub, the same steps run as GitHub Actions
runs in each repository (see [Running OpsCrew in GitHub Actions](actions-runs.md)), and nothing goes
through your computer:

- **step 1** runs in the first repository with `--seal-for <owner/repo>` and the second
  repository's Actions public key (`--seal-key-id`, `--seal-key`) instead of `--out`. The facts
  leave the run only sealed to that key, and the dashboard stores them as the second repository's
  secret `OPSCREW_SHARED_SERVER`. `--out` is refused there, so the address never lands in the
  runner's workspace;
- **steps 2 and 3** run in the second repository, the interview answering
  `server.shares: $OPSCREW_SHARED_SERVER` from that secret;
- **step 4** runs in the first repository as two runs: a plan run that shows you the plan and its
  hash, and, once you type that hash in the dashboard, the apply run. Nobody else can approve it;
- **steps 5 and 6** run as any design and provision runs do.

The first repository's run page names the second app's repository.

## When the other app is on a server of yours

The same interview option takes an app on a [server you already have](own-server.md), when that
app is served at the server's public address: behind Cloudflare's proxy, or DNS only. Name its
repository folder as in step 2. The second app takes that app's address, SSH port, login, key path
(or the SSH agent) and way of serving from this computer, with the server's host key OpsCrew
already checked, so nothing about the server is asked again.

From then on, `blog` is simply one more app on your server, as in
[Several apps on one server](own-server.md#several-apps-on-one-server): its own deploy key, its own
record, host plans approved by their hash, and the checks and warnings described there. Nothing
refers to `shop`'s folder afterwards, so you can move or delete that folder.

The interview refuses an app served through a
[Cloudflare Tunnel](own-server.md#the-cloudflare-tunnel) or on a [server at home](home-hosting.md).
There, each app gets parts of its own from its own answers (its tunnel, or its address updater and
token), so they can't be copied from the other app. Choose **A server you already have** instead and answer the server's questions with its own
login: several apps on one server work there too. It also refuses a preview environment, an app
that is itself a second app, one not provisioned on this computer, and one in the middle of a
[move](retarget.md).

The rest of this page is about a server OpsCrew created.

## What design checks

Before anything is written, design stops, saying what to change, when:

- **the name** of the second app is already taken on the server, by the first app or another app
  there, or is read there as another app's preview (`shop-pr-3`);
- **a hostname** of the second app is already served there;
- **the way of serving differs.** All websites on a server are served the same way: behind
  [Cloudflare's proxy](origin-protection.md), or DNS only. When `shop` is behind Cloudflare's proxy,
  its server's firewall lets web traffic in only from Cloudflare (unless you
  [opened it on purpose](#when-the-firewall-is-open-on-purpose)), so `blog` is served behind it too,
  and its domain must be on your Cloudflare account. When `shop` is DNS only, so is `blog`. An app
  with public ports counts too: its players or callers use the server's own address. An app with
  neither a website nor public ports, such as a bot, fits beside both;
- **a domain is more than one level below its zone** beside a proxied first app:
  `blog.example.com` works, `www.blog.example.com` doesn't, because Cloudflare's free certificate
  covers only one level. Use a name one level deep, or give the app a server of its own;
- **the proxy differs.** The server runs one [reverse proxy](reverse-proxy.md) for every app on it.
  A second app with no proxy chosen yet takes the server's; one whose plan names another
  (`target.edge`) is refused, naming both;
- **the memory doesn't fit.** The server's memory, minus the memory limits of the first app and of
  every other app there (including 32 MB for each additional app's own `kamal-proxy`), OpsCrew's
  edge and the system, must hold the second app's components. Design warns when less than 15% would
  stay free. Provision runs this check again before it plans anything, so a memory limit raised by
  hand in the plan (`app.memoryMb`, or a worker's or a service's) that no longer fits is refused
  before any change;
- **the app needs a server-wide kernel setting**, which only the first app's server setup may change;
- **a game joins a website behind Cloudflare's proxy.** A game's players connect straight to the
  server, so the website must be DNS only;
- **a native game doesn't fit:** its `diskGb` and 10 GB more must be free on the server's disk, and
  `memoryMb`, `diskGb` and `ports` must be set.

Design also needs the second app's repository to have its `origin` remote, on GitHub or another Git
platform OpsCrew supports, and it reads Cloudflare's published IP ranges, because it checks the host
plan provision will make.

The first app must itself be a fit. Design refuses a first app that has previews on its server or
is itself a preview environment, has [public SSH](public-ssh.md) closed, runs a
[private network or a VPN](private-network.md), is itself a second app on another app's server, or
is in the middle of a [move](retarget.md).

## Who can reach what

At the Docker network level, each app is isolated on its own private `internal` network behind its
own `kamal-proxy` container (32 MB): a compromised container in `blog` cannot connect directly to
`shop`'s containers or databases, cannot reach the shared front proxy on `opscrew-edge`, and cannot
reach `shop` or forge `X-Forwarded-For` / `X-Forwarded-Proto` / `X-Forwarded-Host` through
`blog`'s `kamal-proxy` (which knows only `blog`'s routes).

At the server level, however, both apps still run as the same `deploy` user, and that user can
become root through Docker. So anyone who can change `blog`'s deploy workflow or its deploy key can
reach `shop`'s data and secrets too. Design, and the approval of the host plan, say so plainly.
Share a server only between apps the same people may change. Each app's
[agent for the hosted dashboard](server-agent.md) has its own token and reads only its own app's
containers, but the other app's deploys can read that token too, as the same user.

## Ports other than the web's

When the second app opens [public ports](public-ports.md) of its own, a game's or a mail server's,
the cloud provider's firewall must open them too, and that firewall belongs to the first app. So
after the second app's provision, go to the first app's folder and run:

```bash
npx opscrew design
npx opscrew provision
```

Design reads the other apps' ports from the server and lists them in the first app's plan, as
`target.sharedPorts`. You never write that list yourself. The first app's provision then opens them.

- `npx opscrew status` in the second app's folder names the ports that are still closed.
- If a port isn't in the list, the first app's provision stops and says to run design.
- If both apps want the same port, the first app's design and provision stop and name it.
- If OpsCrew can't reach the server to check, provision stops only when the plan lists other apps'
  ports and `npx opscrew verify` has already passed for the first app. Otherwise it warns and goes
  on: the listed ports stay open, and the firewall closes a port that isn't listed. When the plan
  closes a public port in the cloud provider's firewall, the warning names it. If another app uses
  that port, don't approve the plan: run design first, once the server can be reached.

Run the same two commands after you remove an app that had ports, to close them.

## A website beside a bot or a game

A server OpsCrew creates has ports 80 and 443 open from the start, also when its app is a bot, a
worker or a game. Nothing answers there until a website runs. So a website can join such a server
later, with the [same steps](#step-by-step), or [from the facts](#from-github-actions-or-without-the-first-apps-folder).
The first website's deploy also starts the server's [reverse proxy](reverse-proxy.md), and design
counts the proxy's memory. The first app keeps running throughout.

How the website is served depends on what already runs there:

| On the server | The new website |
|---|---|
| Only apps without a website and without public ports, such as a Discord bot | Behind Cloudflare's proxy when its domain is on Cloudflare, else DNS only |
| An app with [public ports](public-ports.md), such as a game | DNS only. Players connect to the server's own address, so Cloudflare's proxy can't hide it. Design says so |
| Another website | The same way as that website |

### The last step for a website behind Cloudflare

The cloud provider's firewall belongs to the first app, and it still lets everyone reach ports 80
and 443. Until that changes, visitors can also reach the website past Cloudflare's proxy. So after
the website's provision, **before its first deploy**, go to the first app's folder and run:

```bash
npx opscrew design
npx opscrew provision
```

Design finds the website on the server and sets `target.sharedWeb: cloudflare` in the first app's
plan. You never write it yourself. The first app's provision then limits ports 80 and 443 to
Cloudflare's addresses.

- Design says so, the website's `provision` ends with this step, and its `status`, `verify` and
  `secure` repeat it until the first app's provision has changed the firewall. After its design
  alone the ports are still open, so they then name only `opscrew provision`.
- When the website was set up from the server's facts, its commands know the firewall as it was when
  you exported them. If you took the step after that, export the facts again and run the website's
  interview with them.
- If the first app's plan can't be read, the website's commands say so and go on.
- If the first app's plan disagrees with the websites on the server, the first app's provision stops
  before any change, names the website and says to run design.
- If OpsCrew can't reach the server to check, provision warns and goes on, or stops, as it does for
  [public ports](#ports-other-than-the-webs).
- When the first app gets a website of its own later, design serves it the same way as the websites
  already there. Until the first app's next provision, its firewall stays as it was. The website's
  commands name that provision when the firewall doesn't fit the website, or when OpsCrew
  [doesn't know whom it lets in](#when-opscrew-doesnt-know-whom-the-firewall-lets-in).
- When the website [moves there](retarget.md#moving-onto-another-apps-server) with its data, the
  move's summary and its last lines say this step too. Take it once the move has switched.

After you remove the last website behind Cloudflare, `destroy` says that the first app's plan still
limits the ports, or that it may when the first app's folder isn't on this computer. The bot or the game doesn't need them. But a later website that isn't behind
Cloudflare's proxy needs the step below first.

### When a website can't be reached

Once ports 80 and 443 are limited to Cloudflare, a website with DNS only can't be reached there, and
its certificate can't be issued. This happens when such a website joins after one behind Cloudflare
left, or when you switch the only website to DNS only. The website's design, `provision`, `status`,
`verify` and `secure` say so. After the website's provision, run the same two commands in the first
app's folder:

```bash
npx opscrew design
npx opscrew provision
```

Design sees how the website is served and removes `target.sharedWeb`, and provision opens the ports
to everyone.

`npx opscrew retarget` doesn't move a website with DNS only onto a server whose firewall was last
provisioned that way. It stops before any change and names these commands. Run them first, then
start the move again. It looks once more before it switches the website over.

### When OpsCrew doesn't know whom the firewall lets in

Each `provision` of the first app that finishes records in its plan whom it opened ports 80 and 443
to (`deployment.webPortsOpenTo` in `opscrew/plan.yaml`). The website's commands go by that record,
never by what the first app's plan or files ask for: a provision you didn't approve, or one that
failed, leaves those behind too.

OpsCrew doesn't know it, and doesn't guess, when:

- the first app was last provisioned by an OpsCrew that didn't record it yet, and its plan changed
  since then;
- the first app's last provision stopped halfway;
- the server's facts were exported in one of these states.

The website's design, `provision`, `status`, `verify` and `secure` then say that they can't tell
whether visitors reach the website, and go on. `retarget` doesn't move a website there, and stops
before the switch if it finds out later. In the first app's folder, run:

```bash
npx opscrew provision
```

If you use the server's facts, export them there again and run the website's interview with them.

Two things OpsCrew can't see from the website's side: a provision that stopped halfway on another
computer or in GitHub Actions, and rules someone changed in the provider's console. `npx opscrew
drift` in the first app's folder shows such changes.

### When the firewall is open on purpose

A first app behind Cloudflare's proxy can keep ports 80 and 443 open to everyone, with
`security.httpAllowedFrom: any` in its plan. A website beside it can then be reached past
Cloudflare's proxy too, and its design, `provision`, `status`, `verify` and `secure` say so. To close
that way, set `security.httpAllowedFrom: edge` in the first app's plan and run
`npx opscrew provision` there, or give the website a server of its own.

### Other providers and your own server

The step is only for Cloudflare. A first app's website behind [Bunny.net](bunny.md) or
[Gcore](gcore.md) keeps ports 80 and 443 open, one behind [Fastly](fastly.md) opens them to Fastly's
addresses only, and the server's reverse proxy checks that each request came through that provider,
as their guides describe.

A website behind Cloudflare's proxy doesn't fit beside such a first app. Beside Bunny.net or Gcore,
visitors can also reach it past Cloudflare's proxy. Beside Fastly they can't reach it at all, and
`retarget` doesn't move a website there. The website's commands say so: serve both apps behind
Cloudflare's proxy, or give the website a server of its own.

On a [server of yours](own-server.md#several-apps-on-one-server) there is no last step: the
website's own provision sets the server's firewall.

## What the first app can no longer do

While a second app runs on the server, the first app's commands that would break it or remove it
stop before any change, name the app and its repository, and say what to do: remove it with
`npx opscrew destroy` in its repository, or move it to a server of its own with
`npx opscrew retarget` there, then run the command again.

| The first app's command | Why |
|---|---|
| `opscrew destroy` | it deletes the server |
| `opscrew retarget` | the move ends by deleting the server |
| a `provision` that replaces the server (another location, for example) | the new server starts empty |
| `opscrew restore --server <id>` | the whole disk goes back to the snapshot |
| `opscrew secure --close-public-ssh` | the second app's deploys come over public SSH |
| switching between Cloudflare's proxy and DNS only | it changes which addresses reach the web ports, for every app |
| a [private network or a VPN](private-network.md) (`opscrew vpn add`) | a server on a private network takes no second app |
| [Beszel](beszel.md) and [Portainer](portainer.md) | they would run on the server, beside every app |

**A resize** (another server type) still works when the new type holds every app: the first app,
every app there, the edge and the system. Otherwise provision refuses. When it fits, the plan says
that the other apps restart with the server.

`npx opscrew status` in the first app's repository lists the other apps ("Also on this server:
blog"), `npx opscrew drift` doesn't count their key lines and files as drift, and
[`npx opscrew advise`](advise.md) counts their memory.

### `--skip-other-apps-check`

To look for other apps, the first app's commands log in to the server. When they can't (the server
is off, or this computer isn't the one that provisioned the app), a command that could break another
app stops. A `provision` that only needs the other apps' ports
[doesn't always stop](#ports-other-than-the-webs): it can warn and go on. With
`--skip-other-apps-check`, a command goes on:

- when OpsCrew can't look at the server for other apps, with a warning;
- when the only apps there have been removed with their data kept (an `opscrew destroy` without
  `--delete-data`): it warns that their data will be lost.

It never goes on past an app that runs there: OpsCrew still looks, and an app it finds still stops
the command. The flag is on `destroy`, `retarget`, `provision` (and `dns`), `restore`, `secure`,
`addon`, `portainer` and `vpn`.

## What the second app can't do

- **A whole-server snapshot** or restore: the server is the first app's. `blog`'s own data still has
  its [snapshots and restores](snapshots.md) (`npx opscrew snapshot`), and the server itself is
  backed up with `shop`.
- **Add-ons that run on the server:** Beszel and Portainer.
- **Closing public SSH.**
- **Previews** on that server.

Its `npx opscrew secure` checks its own site. The server's hardening (SSH, the firewall, the
deeper checks) is the first app's: run `npx opscrew secure` in its repository.

Deploys, `verify`, `status`, logs, `drift` of its own parts and
[`rotate deploy-key`](credential-rotation.md) work as for any app. A new
[environment](environments.md) of the second app (`npx opscrew env add staging`) is offered the
same server by default, and becomes one more app there, with its own name and hostname.

## Which commands need the first app's folder

`design`, `provision` (and its `--plan-only`), `rotate deploy-key` and `shares request` of the second
app read the first app's plan from its repository folder on this computer, to check that the two apps
fit together. Without that folder they stop before any change and say so. Keep it where the interview
found it, or run the interview again with its new place.

While the second app's own key isn't on the server, OpsCrew logs in with the first app's deploy key,
which it finds through that folder. So the first `provision` needs the folder, and so does a
`destroy` you repeat after an earlier one removed the app's key and then stopped.

Once the second app is set up, its other commands log in with its own key and need no folder. They
also run on another computer or in GitHub Actions with the recovery copy, whichever system recorded
the folder (Windows, macOS or Linux): `restart`, `snapshot`, `canary`, `logs`, `status`, `verify`,
`secure` and `destroy`, for example. Without the folder:

- **`drift`** compares only the second app's own parts on the server, and adds a note that it did not
  check its hostnames and ports against the first app's;
- **`status`, `verify` and `secure`** say when they can't tell whether the server's firewall lets the
  second app's visitors in, because the first app's plan says that.

To run `design` and `provision` in GitHub Actions too, switch the second app to the server's facts.
Export them in the first app's project ([step 1](#from-github-actions-or-without-the-first-apps-folder)),
then run the second app's interview with the facts in `server.shares`. An app that is already set up
keeps its key on the server, so it needs no new join.

A second app set up [from the server's facts](#from-github-actions-or-without-the-first-apps-folder)
reads the first app's plan from the facts instead, so these commands need no folder. Three things
still need the first app's folder on this computer, and stop before any change without it, also
with the facts:

- moving the second app beside another app with `npx opscrew retarget --to own`;
- [moving the app to another Cloudflare account](cloudflare-move.md);
- `npx opscrew env add` putting a new environment on the shared server. Give the environment a
  server of its own, or run the interview with the first app's folder.

Removing a second app set up from the facts also forgets its login, so setting it up again starts
from step 2 with fresh facts.

## Removing the second app

In the second app's repository:

```bash
npx opscrew destroy
```

Its plan removes `blog`'s containers, its folders, its record, its deploy key line and its DNS
records. Every other key line, the first app, the proxy and the server's setup stay as they are.
A native game's service, agent and rules in the server's own firewall go with it. If the app had
[ports of its own](#ports-other-than-the-webs), the last lines say how to close them in the cloud
provider's firewall. If it was the last website behind Cloudflare beside a first app without one,
they say how to [open the web ports again](#the-last-step-for-a-website-behind-cloudflare).
Without `--delete-data`, its data is kept on the server, and the first app's commands above still
stop for it until you delete it with `npx opscrew destroy --delete-data`, or go on past it with
`--skip-other-apps-check`.

## Moving an app on or off

To give the second app a server of its own, move it with
[`npx opscrew retarget`](retarget.md), for example `npx opscrew retarget --to hetzner`. The move
leaves the first app and the proxy running, and its finish removes the second app from the shared
server as `destroy` does.

An app that already runs somewhere else, with its data, moves onto another app's server with
`npx opscrew retarget --to own` and `server.shares` in its answers, instead of a fresh setup: see
[Moving onto another app's server](retarget.md#moving-onto-another-apps-server).
