# Closing your app for maintenance

Before a change that must not meet a visitor's request or a background job, such as a large database
migration, close the app and open it again afterwards:

```bash
npx opscrew maintenance on --reason "Moving to the new schema"   # close the app
npx opscrew maintenance off                                       # open it again
npx opscrew maintenance page                                      # write the page, to change it
```

`--app <key>` chooses [another app](several-apps.md) and `--env <name>`
[another environment](environments.md).

While the app is closed, every address of it answers with a maintenance page, and its web copies,
workers and cron jobs are stopped on every server. Its databases, caches and queues keep running. It
stays closed until `opscrew maintenance off`: a deploy, a restore or a restart of the server does not
open it.

To take an app offline without a page, or to stop its databases too, use
[`opscrew stop`](start-stop.md).

## What each command does

**`opscrew maintenance on`**, on every server of the app:

1. Visitors get the page, as `503 Service Unavailable` with `Retry-After` and
   `Cache-Control: no-store`, so search engines and caches don't keep it. The one path that answers
   `200` is the app's health path [behind a load balancer](#behind-a-load-balancer).
2. The web copies finish the requests they have, within the time a deploy gives them
   (`deploy.drainSeconds`), and stop. That includes copies on
   [servers created on demand](scaling.md), which are deleted.
3. The workers and cron stop, each once its job is done or its own time to stop is over.

It ends by saying what stopped on each server. Run it again on a closed app to change the page or the
reason. Without `--reason` it keeps the one it has, and says so; `--reason ""` removes it.

**`opscrew maintenance off`**:

1. The web copies start, and OpsCrew checks each one's health directly while nobody else reaches it.
2. The workers and cron start.
3. Visitors get in.

If a copy fails its check, OpsCrew names it, stops what it started and leaves the app closed. There is
no option to open it anyway: deploy a fix, then run the command again.

Copies that the autoscaler had stopped stay stopped until it needs them. If `opscrew stop` was cut on
its way and left the app stopped on some of its servers, `off` starts the databases there first. When
GitHub doesn't answer, `off` can't check whether a deploy runs: it says so in the plan and goes on
once you approve it. Let a running deploy end first: while it changes the servers, `off` may stop with
the app still closed, or a server may stay closed or close again. Run `off` again after the deploy.
`on` waits until GitHub answers. For a repository on another host, such as [GitLab](gitlab.md), both
ask that host, and go on with the same sentence in the plan when it can't say.

When two people run `on` or `off` at the same time, only the first goes on. The other stops and says
that the app was closed or opened meanwhile.

If either command stops on its way, for example because a server doesn't answer, the app stays closed.
The error names the server and what still runs there. Run the same command again to finish. The one
exception is the last step of `off` with a cloud provider's load balancer: the web servers behind it
open one after the other, so for a moment, or after a failure there, some answer while others still
show the page.

## Your own page

Without a page of your own, visitors get a small one of OpsCrew's. To change it:

```bash
npx opscrew maintenance page      # writes opscrew/maintenance.html
```

Edit the file, commit it, and the next `opscrew maintenance on` shows it. A further app has its own at
`opscrew/apps/<key>/maintenance.html`. OpsCrew writes the file only when it isn't there, and never
changes or deletes it. The command changes nothing on a server.

- **Keep everything in the one file:** put styles in a `<style>` element and small images in the page
  as `data:` addresses. The app's own address answers every path with this page, so a stylesheet or an
  image there would not load. OpsCrew warns when the page asks for one. Files on another address work.
- **At most 512 KiB, saved as UTF-8.** `on` refuses a larger or an empty file, a link in its place, and
  a page in which OpsCrew's scan finds a secret, before it changes anything.
- **Visitors get the copy on the server.** `on` puts it there, so a later change or deletion in the repository
  doesn't reach them until you run `on` again: with your page as it is then, or OpsCrew's when it's gone.
  `off` needs `opscrew/plan.yaml`. If you deleted the `opscrew` folder, bring it back from Git first.
- **What you approve is what visitors get:** the plan names the page and its SHA-256, and the hash you
  approve covers it.

The reason you give with `--reason` (one line, 200 characters at most) never appears on the page. Only
OpsCrew's own output shows it, such as `opscrew status`.

[Your own additions](reverse-proxy.md) to a Caddy site wait too: the page answers before their
`respond`, `handle`, `route` and `reverse_proxy` rules. Only a `redir` still sends visitors on, and a
`basic_auth` still asks for its password first. Neither reaches the app.

### Behind a load balancer

Behind a cloud provider's load balancer, a small container on each web server, `<app>-closed-page`,
shows the page, and `off` removes it. If it can't start, OpsCrew warns, and visitors get a plain
"Service Unavailable" instead: the app is closed all the same.

The load balancer keeps asking for the app's health path, and drops a server that doesn't answer it
with `200`. On that one path the page is therefore a `200`, for visitors too, since the two can't be
told apart. When it is `/`, as for most static sites, that is the home page: every other path answers
`503`. To keep search engines from reading the page as the home page's own, give the app a health path
of its own, such as `/health`.

## While the app is closed

| | What happens |
|---|---|
| **A deploy, `opscrew rollback`, `opscrew promote`** | It runs, its release command included, and the new version is started and checked on each server without a visitor. Then it stops again, also when the deploy fails or is cut on its way. The run says that the app stays closed. A canary is refused: it would get no visitors. |
| **A server added to the plan** | The deploy brings it the page and closes the app there before anything starts. For each further server it asks the app's own server whether the app is closed. If that server can't be reached then, the deploy fails and rolls back. |
| **Restores, snapshots, `opscrew rotate`** | They work as always and leave the app closed. |
| **`opscrew restore --server`** | The snapshot of the whole server may be from before you closed the app. OpsCrew closes the app there again right after the rebuild; until then it may run and let visitors in, and the approval says so. The approval also names the page and its SHA-256: OpsCrew's own when yours can't be used, with the reason. If the snapshot is from before OpsCrew could close an app, it tells you to run `opscrew provision`. When no server answers beforehand, OpsCrew can't tell whether the app is closed, and says that instead. |
| **A restart of the server, of Docker or of the proxy** | The page comes back, and the web copies, workers and cron stay stopped. With [encryption at rest](encryption-at-rest.md), unlocking the data starts the databases and leaves the app closed. |
| **Autoscaling, the crash-loop rollback** | They start and stop nothing. |
| **`opscrew start`, `stop`, `restart`** | Refused before they ask for anything: they name `opscrew maintenance off`. |
| **Moving the app** to another server or Cloudflare account, or **one of its services** to another of its servers | Refused, since the move would open it. Open the app first. While a move is unfinished, `on` is refused. `off` works during a service's move, and during a move to another server until its maintenance window begins. |
| **A move to another server that began before you closed the app** (from another copy of the repository, for example) | It goes no further, and its maintenance window doesn't start. Open the app with `off` and go on with `opscrew retarget`, or undo the move with `opscrew retarget --abort`, which leaves the app closed on the old server. |
| **`opscrew status`, `opscrew verify`** | They say that it is closed, `status` also since when and why. Checks of the app's own answers are skipped. |
| **[The scheduled check](alerts.md), the uptime Worker** | They raise no alert that the app is down. The Worker says once that it is closed and once that it is open again. |
| **`opscrew destroy`** | It works, and removes the page too. |

Other apps on the same server answer all the time.

## Approval, scripts and GitHub Actions

Both commands print a plan first and change nothing before you approve it. Closing also asks for the
app's name. In a script, or in [GitHub Actions](actions-runs.md), make the plan first and approve its
hash, which works once:

```bash
npx opscrew maintenance on --env staging --reason "The move" --plan-only --report opscrew-report.json
npx opscrew maintenance on --env staging --reason "The move" --approve <plan-hash> --confirm shop-staging
```

Give the same `--reason` in both runs. A deploy, a start, a stop or a change of the page between them
makes the hash invalid. `maintenance off` takes no `--confirm`.

Your AI agent can do the same through OpsCrew's MCP server, with `opscrew_maintenance`: you approve
in a dialog.

`--json` prints the result:

```json
{
  "verb": "on",
  "environment": "staging",
  "closed": true,
  "since": "2026-12-24T10:00:00Z",
  "reason": "The move",
  "page": { "source": "own", "file": "opscrew/maintenance.html", "sha256": "<64 hex digits>" },
  "changed": true,
  "summary": "Closed the app shop-staging in staging: visitors get opscrew/maintenance.html.",
  "planHash": "<64 hex digits>",
  "servers": [{ "name": "app", "services": ["app", "mailer", "cron"] }],
  "warnings": []
}
```

- `servers` lists what stopped (`on`) or started (`off`) on each server.
- `reason` is there only when one was given. For OpsCrew's own page, `page.source` is `opscrew` and
  there is no `page.file`.
- `off` has `"closed": false` and neither `since`, `reason` nor `page`. When the app wasn't closed,
  `changed` is `false`, `servers` is empty and there is no `planHash`.

While the app is closed, `opscrew status --json` has:

```json
{ "closed": { "since": "2026-12-24T10:00:00Z", "reason": "The move", "servers": ["app"] } }
```

`closed.open` lists servers the app is not closed on, when a command stopped on its way. `closed` is
absent for an open app.

## Where it works

On servers OpsCrew created, [a server you already have](own-server.md), [a computer at
home](home-hosting.md) and [a server shared with another app](shared-server.md), with any of OpsCrew's
proxies or a cloud provider's load balancer.

Elsewhere `on` refuses before it changes anything and says what to do instead: `opscrew stop` on your
own computer, in Portainer and for an app without a website, and your provider's own controls on a
hosting account, Docker Swarm, Cloudflare's hosting, GitHub Pages and the managed clouds.

**An app provisioned with an earlier OpsCrew** needs one `npx opscrew provision`, and the deploy after
it, before it can be closed: its proxy's site and OpsCrew's programs on the server have to know a
closed app. `on` says so before it changes anything.
