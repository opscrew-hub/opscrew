---
name: opscrew-troubleshoot
description: Find out why an app OpsCrew deployed is failing, slow or using too much, from its status, resource figures, alerts and logs, all read-only with secrets masked, and when a recent release is the cause, how to roll it back (with `opscrew_rollback` in a dialog, or in the terminal); with self-hosted monitoring on, how to open its Grafana dashboards and what each shows; and what to change (a larger or smaller server, backups, security updates, tokens about to expire), each proposal with its figures and price. Use when the user asks "why is my app failing?", "why is it down?", "it's slow", "how much memory (or CPU, or disk) does it use?", "undo the last release", "roll back", "how do I see the logs (or figures) of last week?", "open Grafana", "is monitoring working?", "is it the right size?", "how fast is my server?", "can it cost less?", "what should I change?", or about an OpsCrew alert issue.
---

# Troubleshooting with OpsCrew

The tools here only read, and change nothing on the server, in the Portainer or on Cloudflare,
except `opscrew_rollback`, `opscrew_restore` and `opscrew_benchmark` (below): they run only after the
user approves in OpsCrew's dialog. Secrets in log lines arrive masked; never try to recover them.

1. **Status first.** Call `opscrew_status` (with `app` and `environment` when the repository has
   several). Read, in this order:
   - **Components:** which part (`app`, a worker, a cron job, a service such as `db`) is stopped or
     has no container. `stopped` in the data means that the app is stopped on purpose, with
     `opscrew stop` or, in a Portainer, by stopping its stack: nothing is broken, and
     `npx opscrew start` starts it. Without `stopped`, a line that starts `The app:` says what holds
     the app or what is wrong, and what to do: follow it, and don't suggest `npx opscrew start`
     where it says not to (a move holds the app).
   - **Resources (read now):** the server's load against its CPUs, memory used of total, the disk,
     and each container's CPU, memory against its limit, restarts and uptime. On Cloudflare's
     hosting: the last day's requests, errors and CPU time per request against the free plan.
   - **Flags:** each line starting `Warning:` or `High:` says what a figure means and what to do:
     memory at 90% of a limit (the container is stopped and restarted at the limit), the disk at 85%
     or 95%, a restart since the last deploy.
   - **Not available:** figures this target can't give (the host's disk in a Portainer; everything
     on GitHub Pages). Say so; don't guess them.
   - **Scheduled check:** whether GitHub turned it off (it says how to turn it on again) and its open
     alerts, each a GitHub issue with a link.
   - **Several servers:** an app whose services run on servers of their own shows each server by
     name with its components and figures, then the private network: each link between the servers
     (`links` in the data: up or down, the last handshake, the round trip measured from the app's
     server), each device's last handshake, the grants and whether public SSH is open. A link
     down, or a line saying a service is not published on its server's private address, explains a
     database or cache the app can't reach: pass on the command the line names
     (`npx opscrew provision`). A long round trip explains slow pages that make many queries in a
     row. A device that never connects to a server added later needs a new configuration, which
     the user makes in their terminal (`npx opscrew vpn add <name> --again`): it holds a private
     key, so it never goes through this chat.
   - **Monitoring:** with self-hosted monitoring on, one line says whether every server sent to its
     stack within the last 5 minutes. See "History: self-hosted monitoring" below.
2. **Then the logs of the failing part.** Call `opscrew_logs` with `service` set to that part and a
   short `since` (`15m`, `1h`; `2h` at most at first). Without `service` it reads the web process
   (`app`); `edge` is the proxy in front of the app. Keep `tail` at 200 or less, and never ask for
   more than 500 lines: the tool returns at most 500 lines and 64 KiB (`truncated: true` means older
   lines were left out, so narrow `since` instead of raising `tail`). It never follows; for live
   lines the user runs `npx opscrew logs --follow` in a terminal.
3. **Explain** the cause in plain English, with the lines or figures that show it, and the fix:
   - **Restarts, or memory near the limit:** the app runs out of memory. Raise the part's `memoryMb`
     in `opscrew/plan.yaml` and provision again (`npx opscrew provision` shows the plan first), or
     fix what holds memory.
   - **Disk filling up:** old images and logs usually fill it; the flag names the command.
   - **High load against the CPUs, or slow requests:** a bigger server type, or the slow code path the
     lines show.
   - **Errors in the lines:** point to the code, and offer a fix the user approves.
   - **Missing or wrong non-secret config flag:** call `opscrew_values_list` (read-only) to see
     which declared variables are set or unset and inspect plain (`secret: false`) values (secret
     values are never returned). To change a declared `secret: false` flag without re-running full
     `npx opscrew provision`, use `opscrew_values_set` (user-approved in a dialog, optionally with
     `redeploy: true`) or `npx opscrew values set --from-file <file> --redeploy`; for any
     `secret: true` variable, tell the user to run `npx opscrew values set <NAME>` in their own
     terminal so the secret never enters chat.
   - **The app's email doesn't arrive:** the user runs `npx opscrew mail test` in their own terminal
     (`--help` shows its flags). It sends one email with the app's own mail settings, after they
     approve it, and says how far it came. For a mail server of their own, `npx opscrew mail dns`
     sets its DKIM record or DMARC policy.
   - **It started with the latest release:** see "A release that deploys fine but is wrong" below.
4. If the server does not answer, say so and suggest `npx opscrew verify` in a terminal; it checks
   the app from the outside.
5. For what to change, see "What to change: advise" below.
   - **Restarting one part** (a stuck worker, say): `npx opscrew restart --service <name>` in the user's
     terminal; without `--service` the whole app.
   - **The app's data is locked** (its `Data:` line says so after the server restarted, and visitors get a
     503 page): `npx opscrew unlock` in the user's terminal opens it with their key and starts the app.
   - **The server waits for a reboot:** `npx opscrew reboot` on a server OpsCrew created; on their own server
     the user runs `sudo reboot` with their own login.
6. When the cause is in the data itself, or the user asks you to look something up in the production
   database, follow the `opscrew-database-access` skill: this computer can get a read-only login.

## What to change: advise

Call `opscrew_advise` (read only, with `app` and `environment` when the repository has several)
when the user asks "is it the right size?", "why is it slow?", "can it cost less?" or "what should
I change?", and after `opscrew_status` shows high memory, a container at its memory limit, a
filling disk or load above the CPUs. It reads the servers' figures, the plan, the interview's budget, the providers'
prices, Dependabot and the tokens' expiry, and lists proposals, the most urgent first (now, soon,
when convenient). Each has an id, its reasons with their figures (over 14 days with self-hosted
monitoring, else one reading), its monthly price before and after, and how to apply it.

- Explain each proposal with its figures and its price, and pass on the proposal's own warning
  (offline time, one way).
- **Applying stays in the terminal.** For a proposal whose apply is `Apply: opscrew advise --apply
  <id>`, the user runs `npx opscrew advise --apply <id>` (with the `--app`/`--env` it shows): it
  changes only `opscrew/plan.yaml`, then `npx opscrew provision` shows the change and applies it
  once they approve its hash. For the others, pass on the command it names, or what to do by hand.
- Without history it never proposes a smaller server; its last line says that
  `npx opscrew addon enable monitoring` gives two weeks of figures so it can. **That costs money by
  default:** it adds a small server of its own, with a monthly price. So when the user wants to pay less,
  say that first and don't lead with it: `npx opscrew addon enable monitoring --on app` runs it on the app's
  server for no extra price, when that has room (OpsCrew refuses when it hasn't).
- What it couldn't read is listed with why (a missing token, a server out of reach): say so rather
  than guessing.

## How fast is the server: benchmark

Call `opscrew_benchmark` when the user asks "how fast is my server?", "is this server good enough
for my database (or game)?" or "is the provider slowing me down?", or when `opscrew_advise` and the
figures in `opscrew_status` don't explain a slow app. It measures the CPU, memory, disk and a
throwaway copy of each database, cache or queue there.

- **Say first** that it takes about five minutes or more, and that the apps on the server stay
  online but answer more slowly meanwhile. The user approves the plan in OpsCrew's dialog.
- **Set `internet` only when the user asks for the internet speed:** M-Lab publishes that result
  with the server's public IP address. The dialog says so too.
- **Explain the figures with the report's own sentences.** It gives no grades, because no official
  limits exist: don't call a figure good or bad on your own, or compare it with other providers from
  memory.
- When the call is cut off, the run goes on: call the tool again for its report. In a terminal it is
  `npx opscrew benchmark`; `--stop` ends it and removes everything it brought.
- A command that refuses because a benchmark runs says when it is planned to end: wait, or stop it.

## A release that deploys fine but is wrong

A broken page or a new bug right after a deploy that passed its checks usually comes from that
release. Read `deploys` in `opscrew_status`'s data: `running` (the version live now, with its
commit, message and time), `previous` (the one before it) and `paused` (deploys paused by an
earlier rollback, or by a move). When the problem started with the running version, or the user
asks to undo a release:

1. **First state the database caveat**, in these words or close to them:
   - the data and the database schema stay as they are now;
   - the release command (migrations) doesn't run;
   - so the earlier version must work with the newer schema: a migration that removed or renamed
     something it uses breaks it;
   - putting data back is a choice of its own: on a server or this computer the rollback asks how
     to treat the database (the `opscrew-deploy` skill's "Rolling back"), and
     `opscrew_restore` (or `npx opscrew restore <id>`) puts a snapshot's data back without
     changing the version (the `opscrew-snapshots` skill).
2. **Then, once the user asks for it, roll back:** call `opscrew_rollback` (with `environment`
   when the app has several). It goes back to the previous version; the user answers its questions
   (how to treat the database, the app's queues) and approves in OpsCrew's dialog, which shows the
   version running and the one it goes back to. Never answer or approve for them. Pass `to` only
   with a version the user names: `npx opscrew rollback --list` in their terminal shows the
   versions still available. When the client can't show dialogs, the tool refuses and changes
   nothing; then ask the user to run the command it gives in their terminal: `npx opscrew rollback`
   (add `--env <name>` when the app has several environments, `--to <one of them>` to go back
   further), which asks the same questions there.
3. **Afterwards** the environment's automatic deploys stay paused, so the next push doesn't bring
   the bad release back. Once the fix is pushed, the user runs `npx opscrew rollback --resume` (add
   `--deploy` to deploy the branch's latest commit now). Then call `opscrew_status` to confirm.

When `paused` is a move's window, a rollback is refused until the move ends: say so instead.

What each target gives: on a server or the user's own computer, every part's lines; in a Portainer,
the same through its API; on Cloudflare's hosting (a server-rendered app), the requests with their
status and errors, within Cloudflare's free allowance; GitHub Pages and a static site on Cloudflare
keep no request logs, so the tool shows the last deploy runs instead.

Never read `.env` files, secrets files or private keys yourself, and never ask the user to paste a
token into the chat.

## History: self-hosted monitoring

`opscrew_status` and `opscrew_logs` show the moment's figures and the latest lines. For weeks of
figures and searchable logs, OpsCrew can run a private monitoring stack: Prometheus keeps the
figures, Loki the log lines, and Grafana shows them in dashboards.

**Where the data is.** Everything runs on the user's own servers: by default a small server of its
own at the app's provider, or the app's server (`--on app`). No third party gets the data, and
Grafana sends nothing to grafana.com. Nobody on the internet reaches it: only the user's devices on
the app's private network, and the SSH tunnel. Secrets in log lines are masked on each server before
they are sent, so the stack only ever holds masked lines.

**Is it working?** Call `opscrew_addon_status` (read-only). With monitoring on, it shows the
stack's containers and their memory, when each server's last figures and last log line arrived, the
disk taken by figures and by logs, and the retention (figures 15 days and logs 7 by default). A
server that sent nothing for more than 5 minutes is flagged with what to check: its agent (Grafana
Alloy) and its link on the private network. When the stack itself doesn't answer, pass on the
command it names (`npx opscrew provision`).

**Opening the dashboards.** The user runs `npx opscrew addon open monitoring` in their terminal
(never through a tool):
- on a device of the app's private network, it prints Grafana's private address; they open it with
  the WireGuard tunnel on;
- otherwise (also when another environment owns the monitoring server and OpsCrew created it: its
  firewall lets in only that environment's devices) it opens an SSH tunnel and keeps it open until Ctrl+C: they open
  `http://localhost:3000` while it runs (`--port <local>` picks another port);
- when public SSH is closed and the computer is not a device, it says so, with the command that adds
  it as one (`npx opscrew vpn add <name> --this-computer`).

They log in as `admin`. The password is `monitoring.grafanaAdminPassword` in OpsCrew's generated
values on the computer that turned monitoring on, and in the recovery copy
(`npx opscrew secrets restore` on another computer). Tell them where it is; never read that file or
ask for the password.

**The six dashboards,** in Grafana's folder **OpsCrew**, each with a choice of app, environment and
server:
- **Servers:** CPU, load, memory, disk in use and free, and network traffic, per server.
- **Containers:** each container's CPU, its memory against its limit, and its restarts.
- **HTTP traffic,** per hostname: requests, the share of 4xx and 5xx answers, and response times
  (the median and the slowest 5%).
- **Caddy:** requests in flight, its memory and CPU, and its own errors.
- **Postgres,** when the environment has Postgres: connections against the limit, transactions,
  cache hits, the database's size, deadlocks, and the age of the longest-running query.
- **Logs:** the lines by app, environment and service, with a box to search the text.

HTTP traffic and Caddy need Caddy, the default reverse proxy, and an app with no domain yet has no
HTTP figures. MySQL, MariaDB, MongoDB and the other services are on the Containers dashboard.

**Turning it on or off.** `opscrew_addon_enable` and `opscrew_addon_disable` with
`addon: "monitoring"` only write the plan, after saying the server, its price, the retention and
the disk it takes. Nothing changes until the user runs `npx opscrew provision` in their terminal,
which shows each change for their approval by its hash.
