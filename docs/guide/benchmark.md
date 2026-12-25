# Measuring a server: `opscrew benchmark`

`npx opscrew benchmark` measures what a server can do for the apps on it: the CPU, the memory, the
disk, and each database, cache or queue that runs there. You see the tests and what they cost
before anything runs, and it removes everything it brought afterwards.

```bash
npx opscrew benchmark                           # look, show the plan, ask, run, report
npx opscrew benchmark --check                   # only look at the server and say what is there
npx opscrew benchmark --env staging             # the server of another environment
npx opscrew benchmark --server-name data        # one of the app's extra servers
npx opscrew benchmark --for web,postgres        # what a server without an app yet will be for
npx opscrew benchmark --stop                    # stop a benchmark and remove what is left of it
```

It works on servers OpsCrew created and on [a server of your own](own-server.md), there also before
the app has a plan: `opscrew interview` offers it once it knows your server. It doesn't run on
[your own computer](localhost.md), in [your Portainer](portainer-target.md), on
[a hosting account](hosting-accounts.md) or on a target without a server, and says why.

## What a run does

1. **It looks** at the server's hardware, its free memory and disk, and what runs there. Nothing
   changes.
2. **It shows the plan:** each test with its time, memory and disk writes, what is left out and why,
   and which apps get slower. You approve that plan by its SHA-256 hash, like every plan of OpsCrew.
3. **It runs the tests one at a time,** each three times, and reports the middle figure with the
   lowest and the highest.
4. **It removes everything it brought,** then says so, or names what is still there.

It takes about five minutes, and one or two more for each database, cache or queue. A server with
many services can take 15 minutes or longer; the plan says how long before you approve.

The run belongs to the server. When your connection drops it goes on, and the next
`npx opscrew benchmark` picks it up and prints its report. Ctrl+C stops it and still prints what was
measured until then.

To start one without waiting for it, as in a job with a time limit, add `--no-wait` to
`npx opscrew benchmark --approve <hash>`. The command ends once the benchmark is at work on the
server. It says when the benchmark should end, and names the commands that fetch its report and stop
it. The benchmark removes everything it brought without your computer. One that is over by then
gives its report at once.

## What a live app feels

- **Your apps stay online but answer more slowly** while the tests run. Pick a quiet hour.
- **No test touches an app's database, cache, files or volumes.** Each service is measured in a
  throwaway copy of the same image with made-up data and the same memory limit. Of what runs there,
  the benchmark calls only an app's own health address, at a fixed rate any app should answer with
  ease, and a game's own status query.
- **It stops by itself** when less than 200 MB of memory or 2 GB of disk is free, when programs wait
  for memory, when the kernel ends another program for lack of memory, or when an app that was
  healthy stops answering; the report names the app. A throwaway copy that reaches its own memory
  limit loses only its own test. OpsCrew reads in the kernel's log which it was. When the whole
  server was out of memory, or the log doesn't tell, the benchmark stops.
- **A test that doesn't fit is left out,** and the plan says which one and why. Below 1 GB of memory
  only the CPU, the disk and the network are tested.
- **Other work on the server waits or refuses.** A deploy waits until the benchmark ends, an app's
  first one too. Only an app that has no folder on the server yet can't be held: the plan says so,
  and its first deploy is best merged after the benchmark. A restore,
  a snapshot, a rotation, a rollback, a move, a restart or `opscrew stop` refuses to start, and says
  when the benchmark is planned to end. A benchmark refuses to start beside any of those, too.
- **What OpsCrew does by itself pauses:** [automatic scaling](scaling.md), the rollback after a
  crash loop and scheduled restore drills leave the apps alone until the benchmark ends.

## What is brought and removed

Nothing is installed. The tools ([sysbench](https://github.com/akopytov/sysbench),
[fio](https://github.com/axboe/fio), [OpenSSL](https://www.openssl.org/),
[oha](https://github.com/hatoo/oha) and, for games and streams, cyclictest) run in throwaway
[Docker](https://www.docker.com/) containers. On a server without Docker, such as one with only a
native game server, they are unpacked into the run's own folder.

At the end, also after a failure, a stop or a lost connection, OpsCrew removes the containers and their
volumes, the folder, and the images the server didn't have before, the one it becomes root in on a
server it created included. An image that something else uses by then stays. It removes only what
carries this run's own mark, never something of yours with a similar name. If the server restarts in
the middle, the next benchmark first removes what was left; `npx opscrew benchmark --stop` does it
at once, and [`opscrew advise`](advise.md) names it.

One empty file can stay: the lock a deploy takes in the app's folder, `.start.lock`. The app's first
deploy makes it anyway; before that one, the benchmark makes it to hold the deploy back.

The finished report waits in the server's memory, not on its disk, for 24 hours at most. It is
gone once OpsCrew has fetched it. What stays there until the server restarts is a small list of the
ids of the last 50 benchmarks, which only root can read: an id that ran is refused, so a job that is
retried doesn't run its benchmark twice.

## What each figure means

The report says under each figure what it means for an app. No figure gets a grade: there is no
official limit for any of them, so OpsCrew gives none.

| Test | When | What it shows |
|---|---|---|
| **CPU, one core** | Always | How fast a single page, query or game step is worked out, however many cores there are |
| **CPU, all cores** | More than one core | How much the server can do at the same time |
| **CPU, one core again at the end** | Always | Whether the server slows down under steady load |
| **Memory** | From 1 GB of memory | Reading and writing in order (files, long lists) and at random places (databases, caches), on one core and on all |
| **Disk** | Always | Writing one large file (backups, uploads), small reads and writes at random places (databases), and writes that wait until the disk has them for good: a database can't save one user's changes faster than that |
| **HTTPS handshakes** | A web app | How many new visitors a second one core can greet |
| **The web address of an app** | A web app | How long the app's health address takes on the server itself: the middle time and the slowest 1 in 100 |
| **How steady the CPU is** | A game, a stream or a bot | How late a waiting program wakes. A game with 20 steps a second has 50 ms for each |
| **The game's own status query** | A game OpsCrew knows the query port of | The answer time while the server is quiet and while another core is busy, and the queries without an answer |
| **SQLite** | An app with SQLite | Reads, and transactions kept for good, by one program |
| **Each service** | Each [database, cache](databases.md), [queue](brokers.md), [search or analytics engine](search-and-analytics.md) and self-hosted [object storage](object-storage.md) there | Its usual work with made-up data: reads and writes, messages, searches or files a second, and the delay of each |
| **Internet speed** | Only with `--internet` | Download, upload, delay and lost data, [measured by M-Lab](#the-internet-speed) |

A service's figure is the most it did with made-up data. Your app's own queries are often heavier, so
count on a part of it.

**CPU time given to others.** On a virtual server, the host can give some of the CPU time to its other
customers. The report says how much it was of the time the CPU tests asked for, while they were at
work: about that much lower are their figures. Some hosts don't tell, and then it reads as none. A
share that stays high at different times of day is the provider's to explain.

**Dropped UDP packets.** Games, calls and streams use UDP; packets the server dropped during the run
are named.

## The internet speed

`--internet` measures the internet speed with
[M-Lab](https://www.measurementlab.net/) (Measurement Lab), an open research project. It never runs
without this flag, because:

- **M-Lab publishes every result together with the server's public IP address,** and that can't be
  undone. See [M-Lab's privacy policy](https://www.measurementlab.net/privacy/).
- **It moves up to about 3.3 GB** at 1 Gbit/s, and more on a faster connection. Your provider may
  count or bill it.

The plan repeats both before you approve. `npx opscrew benchmark --internet-terms` prints them
without running anything. OpsCrew starts at most four internet tests of a server in 24 hours, as
M-Lab asks. It counts those of every app on this computer, not those started elsewhere.

## Comparing, and what OpsCrew does with a report

The last 10 reports of an environment stay on this computer, in `.opscrew/`. Each new report shows
the figure from before beside the new one, when the server, the test and its tools are the same.
`--previous <file>` compares with a report from somewhere else.

For a year, or until the server's hardware changes:

- **[`opscrew advise`](advise.md)** uses the newest report. It proposes a faster disk when a
  database runs on one with fewer than 100 writes a second that wait for the disk; asks you to talk
  to the provider when the host gave more than 2 % of the CPU time the CPU tests asked for to others,
  and more than the runs differed among themselves; and proposes a server with cores of its own when a game misses a whole
  step (50 ms). These thresholds are OpsCrew's own. `--benchmark <file>` gives advise a report from
  somewhere else.
- **`opscrew design`** names the figures when it proposes a server of your own of the same size, with
  their date: it knows only the size, not whether they are from that very server.

A report holds no address, domain or secret. An opaque id tells that two reports are of the same
server.

## In scripts, and for the dashboard

```bash
npx opscrew benchmark --plan-only --json                     # the plan and its hash
npx opscrew benchmark --json --approve <hash>                # run exactly this plan; the report
npx opscrew benchmark --json --approve <hash> --run-id <id>  # with the id the plan proposed
npx opscrew benchmark --json --fetch <id>                    # the report of a run by its id
npx opscrew benchmark --json --stop <id>                     # stop this run
```

A plan's hash holds on another computer and later, as long as the server's hardware and the tests
are the same: what is free at the moment isn't part of it. A test that no longer fits when its turn
comes is left out, and the report says so. The JSON is described in
[the command's contract](../../specs/106-benchmarks/contracts/commands.md).

| Exit code | Meaning |
|---|---|
| 0 | Done, started with `--no-wait`, or a finished report fetched |
| 1 | Refused or not approved, something else is at work on the server, the run stopped early or failed (its report is still printed), or something is still left after `--stop` |
| 2 | An error, such as a server that can't be reached |

## Options

| Flag | What it does |
|---|---|
| `--server-name <name>` | One of the app's [extra servers](split-placement.md) instead of its own |
| `--for <jobs>` | What the server is for, beside what runs there: `web`, `game`, `radio`, `bot`, `worker`, `sqlite`, or a kind of service such as `postgres` or `valkey`, separated by commas |
| `--check` | Only looks, and says what is there |
| `--plan-only` | Shows the plan and its hash without running it |
| `--approve <hash>` | Runs the plan with this hash without asking |
| `--no-wait` | With `--approve`: ends once the benchmark is at work on the server, instead of following it. Not with `--previous` |
| `--run-id <id>` | Gives the run the id the plan proposed |
| `--fetch <id>` | Prints the report of a finished run, within 24 hours |
| `--stop [id]` | Stops the benchmark at work, or only this one, and removes what is left |
| `--internet` | Also measures [the internet speed](#the-internet-speed) |
| `--internet-terms` | Prints what that does and publishes; runs nothing |
| `--previous <file>` | Compares with this earlier report of the same server |
| `--json` | Prints the plan, the start, the report or the error as JSON |
| `--app <key>`, `--env <name>` | Another [app](several-apps.md) or [environment](environments.md), as every command takes them |

## The login it uses

On a server OpsCrew created, the benchmark logs in as the deploy user with the app's deploy key. On
your own server it uses the login you gave in the interview, which must be root or have sudo without
a password.

A [GitHub Actions run](actions-runs.md) can use the first one: its restored recovery copy holds the
deploy key and the server's address. The runner must also reach the server over SSH, so with public
SSH closed or limited to your own addresses, use a [self-hosted runner](runners.md) that can. For
your own server, run the command in your terminal.

## From your AI app

`opscrew_benchmark` shows the plan in OpsCrew's dialog, runs it once you approve, and returns the
report. When the AI app gives up waiting, the benchmark goes on: the next call returns its report.
The internet test is only asked for when you say so.

## What it doesn't do

- **Give a score or compare you with others.** It reports your server's figures and what they mean.
- **Simulate players or listeners.** Each game has its own protocol; the status query while another
  core is busy is what OpsCrew can measure.
- **Tune the server.** It changes no setting. [`opscrew advise`](tuning.md) proposes one when the server
  shows that it needs it.
