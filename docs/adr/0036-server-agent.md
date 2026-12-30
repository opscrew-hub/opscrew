# ADR 0036: OpsCrew's agent on the server, for the hosted dashboard's live logs and status

**Status**: Accepted (2026-12-26, #664; proposed 2026-11-21, feature 040, shipped in 0.2.13). The
founder approved it on the day it was proposed, at the hosted dashboard's request: its logs come from a GitHub Actions job, a 47-second median from request to
output, too slow for what should answer at once. The protocol below is what the dashboard builds
against; any change is announced to the dashboard's lead first. What the feature's research settled
is at the end of "Consequences".

## Context

The hosted dashboard shows an app's logs, its containers' state and a deploy's progress. Today it
gets them by dispatching a `logs` job in the user's GitHub Actions, which SSHes to the server:
correct, but slow. Everything that changes the server stays in Actions and in plans approved by
their hash (constitution I); only reading needs to be fast.

## Decision

1. **A small agent, only where it's asked for.** `opscrew provision` installs it beside the app, as
   a container in the app's Compose project, on a server OpsCrew created (Hetzner Cloud,
   DigitalOcean, Contabo), a server of the user's, and a Portainer (in the stack).
   - It is installed only when the environment has an agent token (5). A deployment that doesn't
     use the dashboard never runs one.
   - There is none on a static site or a hosting account.
   - `opscrew provision` removes it when the token goes. Leaving the dashboard costs nothing.
2. **It only reads.** The agent sees the containers through a read-only Docker socket proxy that
   allows only the calls it needs: list, inspect, logs, stats. The agent itself never gets the
   socket.
   - **What it can do:** stream a service's logs, report the containers' state, and report a
     deploy's progress, read from the files the deploy writes.
   - **What it can't do:** no shell, no command, no write, no other file.
3. **Redaction before anything leaves the server.** Every log line and message passes the core's
   redactor, loaded with the values of the app's `app.env` and the agent's own token.
4. **One outbound connection.** A WebSocket (`wss://`) to the URL the deployment names, for example
   the dashboard's `wss://app.opscrew.dev/agent`, with the token as `Authorization: Bearer <token>`
   on the upgrade request.
   - Nothing listens inbound, so it works behind a home router and with the Cloudflare-only
     filter.
   - It reconnects with an exponential backoff, from 1 s to at most 60 s, with jitter.
   - **A token refused** (HTTP 401 or 403 on the upgrade) stops it reconnecting. It logs that the
     token was refused and waits for the next deploy, which writes `agent.env` again and restarts
     it.
   - **Liveness:** it answers every `ping` at once. The dashboard pings every 20 s, and counts it
     offline after 60 s with no message.
5. **The token.**
   - **One per environment,** minted by the dashboard and stored through the GitHub App, where the
     deploy job reads the environment's other secrets.
   - **Its name,** in every mode, is the one OpsCrew gives the environment's other deploy secrets
     (`deploySecretName`): `OPSCREW_<APP>_<ENV>_AGENT_TOKEN`, with the app's key and the
     environment's name in upper case and `_` for `-`. The first app's own part, and prod's, are
     left out:
     - `OPSCREW_AGENT_TOKEN` for the first app's prod;
     - `OPSCREW_STAGING_AGENT_TOKEN` for its staging;
     - `OPSCREW_DOCS_AGENT_TOKEN` and `OPSCREW_DOCS_STAGING_AGENT_TOKEN` for an app `docs`.

     GitHub falls back from a missing environment secret to a repository secret of the same name,
     and a name of its own per environment keeps one environment's agent from ever connecting with
     another's token.
   - **Where it's stored:**
     - **With a GitHub environment:** in the one the deploy job runs in (`production`, `<env>`,
       `<app>-production` or `<app>-<env>`, as `githubEnvironmentFor` names them).
     - **With prefixed repository secrets**, where there is no deploy environment: in the
       repository.
   - **The URL:** a repository variable, `OPSCREW_AGENT_URL`.
   - **To the server:** the deploy workflow writes both to the agent's own env file there
     (`agent.env`, mode 0600, owned by the deploy user), the way the app's other secrets reach the
     server, and never into a log.
   - **On the dashboard's side,** the token names exactly one app's environment. A token can read
     only that environment's agent.
6. **The protocol is versioned JSON, one object per WebSocket text message.** Every message has
   `v` (the protocol's major version, `1`) and `type`.
   - **Requests carry an `id`.** The dashboard picks it, the agent echoes it, and several requests
     can run at once.
   - **Unknown fields are ignored.** An unknown `type` gets an `error` with code `unknown_type`.
   - **A higher major version** gets the error `unsupported_version`, and the connection stays
     open.
   - **The limits:**
     - each message at most 64 KiB;
     - a follow stops after 30 minutes;
     - at most 4 follows at once;
     - log lines at most 200 a second per stream, beyond which the agent sends `dropped` counts
       instead.

### Messages, version 1

**From the agent:**

| `type` | Fields | When |
|---|---|---|
| `hello` | `agent` (its version), `app` (the app's name in `opscrew/plan.yaml`), `environment` (its name, `prod` for the default), `opscrew` (the CLI version that installed it), `services` (names) | first, on each connection; for display only, since the token alone decides which environment it is |
| `log` | `id`, `service`, `ts` (RFC 3339), `stream` (`stdout` \| `stderr`), `line` (redacted) | per line of a `logs` request |
| `dropped` | `id`, `count` | lines left out by the rate limit |
| `end` | `id`, `reason` (`done` \| `cancelled` \| `limit` \| `gone`) | a `logs` request finished |
| `status` | `id`, `services`: `[{name, state, health?, restarts, startedAt?, memoryMb, memoryLimitMb?, image}]` (`startedAt` is absent for a container that never started) | reply to `status` |
| `deploy` | `deploy` (the GitHub Actions run id, as a string), `step`, `state` (`running` \| `done` \| `failed`), `at` | as the deploy's steps change, with no request |
| `error` | `id?`, `code`, `message` (plain English, redacted) | a request it can't do |
| `pong` | `id` | reply to `ping` |

**From the dashboard:**

| `type` | Fields | Does |
|---|---|---|
| `logs` | `id`, `service`, `since?` (RFC 3339, or a duration: a number then `s`, `m`, `h` or `d`), `tail?` (lines, at most 5000), `follow?` (boolean) | streams lines, then `end` |
| `cancel` | `id` | stops that request |
| `status` | `id` | one `status` reply |
| `ping` | `id` | `pong` |

**Error codes:** `unknown_type`, `unsupported_version`, `no_such_service`, `too_many_follows`,
`bad_request`, `unavailable` (Docker didn't answer).

## Consequences

- **Fast reads:** logs and status answer in about a second, not 47.
- **Changes stay as they are:** in Actions and in plans approved by their hash.
- **A process on the server that holds a token.** It is read-only by construction (the socket
  proxy, no command message), it redacts, it is only outbound, and it is removed with the token.
- **A contract kept in two places.** The message shapes are a zod schema in the core, exported for
  the dashboard. A field is added with the same `v`; a removal or a change of meaning raises `v`.
- **What the feature settled** ([its research](../../specs/040-server-agent/research.md), R1 to R10):
  - **The image** (R1): none of OpsCrew's own. The agent is one generated script, `agent.mjs`, on the
    Node image that OpsCrew pins, and it speaks WebSocket by itself (R2).
  - **A Portainer has no agent yet** (R5), although decision 1 names it: its stack has no files on the
    host, and the proxy would need the host's Docker socket.
  - **The deploy steps** (R3): the ones that run on the server, read from `.deploy-progress`. The
    build and the outside check are in the Git host's own run.
  - **The URL** (R6): `OPSCREW_AGENT_URL`, so a self-hosted dashboard names its own; only `wss://`.
  - **Docker** (R4): the add-ons' read-only proxy, with a list of its own. The agent is on a network
    of its own, on the app's server only (R7).
  - **Redaction** (R8, R10): every value of 8 or more characters in the app's env files, and it stops
    when it can't read them.
  - **Installing** (R9): with the app's own files, in the deploy's pull request, not by a host plan.
- **Still open:** the live pass on a real server (T4015 of the feature).

## Amendments

- **2026-12-04, a deploy's end and the containers' own restarts (the core's lead, for the
  dashboard).** Three messages from the agent join version 1, with the same `v`, since they only
  add. The agent still only reads.
  - **What it reads:**
    - Docker's event stream (`GET /events`) through the same proxy, which allows it as a read. The
      agent asks Docker to filter it at the source to the app's Compose project (`type=container`,
      `event=die`, `oom`, `restart` and `kill`, `label=com.docker.compose.project=<project>`), so
      another app's events on a shared server never reach it.
    - A file the start script now keeps: `.deploy-output` in the app's folder, beside
      `.deploy-progress`, mounted read-only.
      - **What it holds:** the last 256 KiB of the start script's output (mode 0640), stdout and
        stderr together, while the workflow's log still gets all of it.
      - **When it's written:** at the script's end, before the `failed` progress line.
      - **When it goes:** with the agent's other files.
  - **Masking:** the agent masks the output and a container's stderr with the same redaction as
    log lines, before it splits or cuts them. The start of a file the 256 KiB cap cut, up to its
    first newline, is left out, since the cap could have cut a value there.
  - **The rate limit:** at most one `container_event` per service in 60 s, and 30 an hour for the
    whole agent, across its connections.
  - **Size:** every message stays within 64 KiB. A part whose JSON escapes would pass it holds
    less, so with escape-heavy text there can be fewer than 256 KiB in all.

**From the agent, added:**

| `type` | Fields | When |
|---|---|---|
| `deploy_telemetry` | `deploy` (the `deploy` messages' id), `outcome` (`done` \| `failed`), `at` (RFC 3339, the end's line), `steps`: `[{name, state (done \| failed \| skipped), durationMs}]` (`upload`, `release`, `start`, `switch`, in order; `skipped` for a step with no line), `service?`, `exitCode?`, `oomKilled`, `outputBytes` (0 to 262144; 0 when `done`) | after the `deploy` line that ends a deploy (`switch done`, or any step `failed`), with no request; sent again with the newest deploy's lines on a new connection |
| `deploy_output` | `deploy`, `part` (from 1), `parts`, `text` (at most 32 KiB, so 8 parts at most; masked) | after `deploy_telemetry`, when `outputBytes` is above 0: the tail of the failed deploy's output, in order |
| `container_event` | `service`, `kind` (`restart` \| `oom`), `at`, `exitCode?`, `restarts`, `image`, `startedAt?`, `stderrTail` (the last stderr lines, masked, at most 16 KiB), `suppressed` (events of that service held back beside this one, since the last one sent) | one of the offered services' containers stopped by itself, outside a deploy, within the rate limit |

**How the fields are filled:**

- **`service`, `exitCode` and `oomKilled` of `deploy_telemetry`** describe the last offered
  container that stopped by itself while the deploy ran:
  - `exitCode` is Docker's exit code from its `die` event;
  - `oomKilled` is true after an `oom` event for that container, or when Docker's
    `State.OOMKilled` says so;
  - without such a stop, `service` and `exitCode` are absent and `oomKilled` is false (a health
    check that never passes stops nothing by itself).
- **`kind`** is `oom` on the same terms, `restart` otherwise.
- **`restarts` and `startedAt`** are Docker's `RestartCount` and `State.StartedAt` when the
  container stopped.
- **Not sent:**
  - a stop during a deploy, while the newest progress line ends nothing and is under an hour old;
  - a stop within two minutes of a `kill` event, which a deploy's, a rollback's or the user's own
    `docker stop`, `restart`, `down` or `rm -f` sends first.

## Amendment: stops that scaling planned (2026-12-23, feature 100, T10009)

- **A planned stop lasts as long as the service's own grace period.** A stop within that period plus
  30 seconds of its stop signal is not sent, and never less than the two minutes above. The agent
  reads the grace period and the signal from Docker. Other signals keep the two minutes.
- **Two optional fields in each entry of `status`'s `services`,** only for an app that scales:
  - `running`: how many of the service's containers run on this server;
  - `stoppedByAutoscaling`: whether autoscaling keeps this worker stopped here. Absent means that the
    agent can't tell, never `false`. It is not sent for the web process.
- **Copies on other servers are unknown to the agent,** which runs on the app's server only.
- **One more read-only mount,** only when a worker scales: `.controllers/active-workers`, which holds
  server names and nothing else. The rest of `.controllers`, with the copies' SSH key, stays out.
- The protocol's version stays 1. A reader that doesn't know the fields ignores them.

## Amendment: the last crash of a burst, network bytes and the server's memory (2026-12-30)

- **The newest held `container_event` is sent.** The rate limit above let only a later event carry
  the count of those held back, so a container that died five times in 15 seconds and then stayed
  down was told of once. Now, when a service's 60 seconds end with events held, the agent sends the
  newest held one.
  - **`suppressed`** in it is the number held less one, since it stands for itself: `1 + suppressed`,
    added up over the events, is the number of deaths. Those five make one event with `suppressed: 0`
    and, 60 seconds after it, one with `suppressed: 3`.
  - **Its fields** are the death's own: `at`, the exit code and stderr's last lines are from then, not
    from when it's sent.
  - **It counts** toward both limits. Past the hour's 30, it waits until one of them is an hour old.
  - **Between connections** it's kept in the agent's memory, and goes out on the next one.
  - **What is lost:** an event already handed to a connection that then breaks, with the count it
    carries; what the agent held when it restarted; and a death while no connection is open, which
    the agent doesn't see. Nothing acknowledges an event. Otherwise the sum is exact.
- **`network` in each entry of `status`'s `services`,** optional: `{rxBytes, txBytes}`, what the
  container received and sent since it started, over all its interfaces.
  - It comes from the same Docker figures as the memory, so the proxy allows nothing new. No
    connection and no address is in it.
  - Absent means unknown, never zero: for a container on the server's own network, a stopped or
    missing one, or an answer from Docker without the figure.
  - Like the entry's other fields, it describes the service's newest container. A new `startedAt` or
    a smaller figure starts a new count.
- **`host` in `status`,** optional: `{memoryMb, memoryAvailableMb}`, the memory of the server the
  agent runs on, and how much of it programs can still take (the kernel's `MemTotal` and
  `MemAvailable`). It covers the whole server, other apps included, and names none of them.
- The protocol's version stays 1, and the message shapes only gain optional fields. A reader that
  doesn't know them ignores them.
