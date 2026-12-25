# Benchmark a server for its job, and tune it (106)

**Issue:** [#566](https://github.com/opscrew-hub/opscrew/issues/566) · **For:** 0.2.18 (the founder,
2026-12-24) · **Research:** [research.md](research.md)

## Why

A user can't tell whether a server is fast enough for what they want to run on it, or whether its
settings hold it back. Benchmark scripts exist, but they install tools and leave them, load the live
database, and end in figures without a meaning.

## User stories

- **US1. Is this server right for my app?** After adding a server, the user approves a benchmark. A few
  minutes later they read what the server can do for this app. Nothing is left on the server but a short list of the
  last runs' ids in memory, until it restarts.
- **US2. My game server stutters.** The benchmark shows how fast and how steady one core is, whether the
  host takes CPU time away, and whether UDP packets are dropped. OpsCrew proposes the settings that
  help, the user approves a plan, and a second benchmark shows the difference.
- **US3. A live server.** The approval says the app gets slower and for how long. The run stops by
  itself when the server gets into trouble.
- **US4. Undo.** The user takes the tuning out, and every setting has its old value again.

## Requirements

**The look**
- **FR-10601:** `opscrew benchmark` first reads the server, changing nothing: CPU model and cores, bare
  metal or virtual, memory in all and available, free disk, swap and zram, load, pressure, CPU steal,
  UDP receive errors, listen overflows, conntrack use, and which apps run there. `--check` stops here.
- **FR-10602:** The tests follow from the plan's app: web, every service
  OpsCrew can run for an app (`SelfHostedServiceKindSchema`, and SQLite), game,
  radio, bot or worker. `--for <job>` sets it for a server without an app. A server with several apps
  gets the tests of all of them, once each. The contributor's scripts are a starting point, not the limit
  (the founder, 2026-12-24). Every server gets the first three tests:
  - **CPU:** one core, all cores, and one core again at the end of the run, which shows a server that
    slows down under steady load;
  - **memory:** read and write speed in order, and at random places, for one core and for all;
  - **disk:** random reads and writes, and synced writes;
  - **web:** the health address at a fixed rate, and how many TLS handshakes a second the CPU can do;
  - **each service the app has** (the founder, 2026-12-24: all of them), always as a throwaway server of
    the app's own image, version and memory limit:
    - databases (PostgreSQL, MySQL, MariaDB, MongoDB, SQLite): reads, and reads and writes;
    - caches (Valkey, Redis, Dragonfly): reads and writes;
    - search (OpenSearch, Elasticsearch, Meilisearch, Typesense): adding documents, and searches;
    - ClickHouse and Neo4j: inserting made-up rows or nodes, and queries over them;
    - brokers (RabbitMQ, NATS, Kafka, Redpanda): messages in and out a second, and their delay;
    - Garage: storing and reading small and large files;
  - **game, radio and bot:** how late the CPU wakes a waiting program, and for a running game how fast it
    answers its own status query, idle and while one other core is busy.
- **FR-10619:** The internet speed (download, upload, delay) is measured only when the user asks for it
  (`--internet`, or its own question in the interview, no by default). Before that OpsCrew says that the
  test is M-Lab's, that M-Lab publishes the result with the server's public IP address and that this can't
  be undone, how much traffic it can use, with a link to M-Lab's privacy policy. The run's plan names it.
  Without it the report says that the internet speed wasn't measured.
- **FR-10603:** A test that the available memory or disk can't hold is left out or made smaller, and the
  report says so. Below 1 GB of memory only CPU, disk and network tests run.

**The run**
- **FR-10604:** The run is a plan approved by its hash. It names the server, each test with its duration
  and limits, how much it writes to disk, the total time, the tools it brings, and each app on the
  server that gets slower meanwhile.
- **FR-10605:** No test touches an app's database, cache, files or volumes. Databases are throwaway
  servers of the app's own image, version and memory limit. HTTP tests call only the app's health
  address on that server, and game tests only the status query its health check already uses; no other
  address can be given.
- **FR-10606:** One test at a time. The run stops when available memory falls below 200 MB, memory
  pressure stays high, the kernel kills a process, free disk falls below 2 GB, or an app on the server
  that was healthy stops answering. What was measured until then is reported.
- **FR-10607:** Everything the run brought is removed: containers, volumes, images it pulled, tools and
  files. That also holds when a test fails, the connection drops or the user presses Ctrl+C. After a
  power cut `advise` and `benchmark` say what is left, and `benchmark` removes it. Nothing that was there before is removed, also when it has the same name.
- **FR-10608:** It never runs beside a deploy, a restore, a rotation, a move or another benchmark, and
  each of those refuses while it runs, saying when it ends.

**The report**
- **FR-10609:** Each figure comes with one sentence on what it means for this app, the spread of its
  runs, and the last run's figure when there is one. It says "good" or "bad" only where an official
  source gives a limit. The CPU time the host took during the run is always shown.
- **FR-10610:** The report is kept on the user's computer beside the app's other private records, in
  `--json` too. It holds no address, container name, path or secret.
- **FR-10620:** The plan and the report are JSON files with a schema version, meant for the hosted dashboard
  too; `contracts/commands.md` is their contract. The approval's hash holds in a later run on another
  machine, so it covers no reading that changes by the minute. A test that no longer fits at run time is
  left out and named in the report. A run that stops early or fails also ends in a report, with the
  outcome, the reason's code and whether everything was removed.
- **FR-10621:** The run goes on when the connection drops. Its finished report then waits in `/run` on the
  server until it is fetched by its run id, for at most a day; the plan says so. A running benchmark can
  be stopped by its run id.
- **FR-10611:** `advise` uses it for one year or until the server changes: a slow synced write with a
  database there, a steal above the run's own spread, one core too slow for a game that asks for more.
  `design` names the figures when it proposes a size on that server.

**Tuning**
- **FR-10612:** `advise` proposes a setting only for a job the server has, and only on evidence: a
  counter that grew, a limit nearly reached, or an official instruction for a service that runs there.
  Each proposal gives the reason, the source, and the old and new value.
- **FR-10613:** Accepted settings are part of the plan (`tuning`) and are applied by `provision`'s host
  plan, approved by its hash. They survive a restart. `drift` and `verify` see a changed one.
- **FR-10614:** The value from before is kept on the server. Taking a setting out of the plan, or
  `destroy --undo-host`, puts it back, unless someone else changed it since; then it is named and left.
- **FR-10615:** Host-wide settings are decided per server, over every app on it. When two services want
  different values, nothing is proposed and the report says why.
- **FR-10616:** OpsCrew never lowers a value that the server's owner set higher.

**Where it's offered**
- **FR-10617:** The interview offers it when a server is added. `provision` names the command at its end
  on a new server. It is in the MCP server, with the approval in its dialog, and the hosted dashboard
  gets the plan and the report as JSON.
- **FR-10618:** It works on servers OpsCrew created and on the user's own. Clouds without a server,
  shared hosting and Portainer are refused with the reason.

## Success criteria

- **SC-10601:** On a real container host, a list of packages, containers, images, volumes, files under
  `/etc`, `/var/lib`, `/usr` and `/tmp`, and units is the same before and after a run, a failed run, a
  run whose connection was cut, and a stopped one.
- **SC-10602:** A test database in the app's own container has the same data and the same transaction
  counter after a run.
- **SC-10603:** Tuning, a restart and an undo leave every setting at its first value.
- **SC-10604:** No report, plan, log or audit entry holds the server's address or a secret.

## Not in this feature

- Simulated players: each game has its own protocol.
- Changing a game's, a database's or a web server's own configuration.
- Comparing servers of different users, or publishing results.
- A benchmark that runs on a schedule.
