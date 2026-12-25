# Plan: Benchmark a server for its job, and tune it (106)

**Spec:** [spec.md](spec.md) · **Research:** [research.md](research.md) ("R<n>")

## Decisions

1. **Two parts that share only the look.** The benchmark is a plan of its own that leaves nothing
   but the last runs' ids, in memory (`/run/opscrew-benchmark-ids`), so no id runs twice. Tuning
   is ordinary desired state in `opscrew/plan.yaml`, applied by the host plan OpsCrew already has. So the
   safety model doesn't change: both are approved by hash, and no standing approval is added.
2. **Tools run in throwaway containers** where Docker is there (R2):
   - `pgbench`, `mysqlslap` or `mariadb-slap` from the app's own database image; for MongoDB a short
     timed script in its image's `mongosh`; `redis-benchmark` or `valkey-benchmark` from its cache image,
     and Valkey's against Dragonfly, which speaks the same protocol;
   - the other services, each to be confirmed by T10602 the same way: `sqlite3` with a timed script;
     `clickhouse-benchmark` and `cypher-shell` from their own images; Kafka's own producer and consumer
     performance scripts for Kafka and Redpanda; RabbitMQ's PerfTest; `nats bench`; the search engines'
     HTTP API with `oha`; Garage's S3 API with signed requests. A new kind of service without a test
     fails a unit test, so none is forgotten later. T10602 confirms that each image has its tool;
   - `sysbench`, `fio` and `rt-tests` (`cyclictest`) from Debian's packages, installed inside a
     `debian` slim container pinned by digest in `pins.ts`;
   - memory with `sysbench memory` (in order and `rnd`) and TLS with `openssl speed`, in that same
     container. The memory test's block stays below the container's limit, so it can't push an app out;
   - HTTP at a fixed rate with `oha`, a release binary pinned by checksum. `wrk` and `ab` understate
     slow answers (R1), and p99 needs a fixed rate.
3. **Without Docker** (a native game server), the Debian packages are unpacked into the run's folder and
   never installed (R2, option a). A tool that then doesn't start is left out, and the report says so.
   No package is installed on the host in any case.
4. **One folder, one unit, one label.** The run lives in `/var/lib/opscrew-benchmark/<run id>`, in a
   transient `systemd-run` unit with a time limit, so a lost connection changes nothing (R3). Each
   container has `opscrew.benchmark=<run id>`, a memory and CPU limit, no capabilities it doesn't need,
   and an inner `timeout`. `ExecStopPost=` removes everything by label and by the run's own list. Images
   are removed only when the run pulled them.
5. **The disk test** writes one file of at most 1 GB with `--io_size`, on the file system that holds the
   app's data, in the run's folder or a volume, never on a container's writable layer (R1).
6. **The guard** is part of the runner: it reads memory, pressure, the kernel's kill counter, free disk
   and each app's health every second (FR-10606). The benchmark's containers have a high
   `oom_score_adj`, so the kernel never picks the app first.
7. **Three short runs of each test,** the middle one reported with the spread. The whole run aims at about
   five minutes, ten with a database.
8. **Steal is taken over the whole run** and shown next to every CPU figure. There is no official limit
   (R4), so OpsCrew says what share was taken and what that means, not "oversold".
9. **Tuning rules are a table in code,** one row per setting: the job, the evidence, the value, the
   source, the scope (host or container), the conflicts, and how it persists. Rows of the first version:

   | Setting | Proposed when | Value | Source |
   |---|---|---|---|
   | `vm.overcommit_memory` | Redis or Valkey runs there and no PostgreSQL outside a container memory limit | 1 | Redis |
   | transparent huge pages | Redis or Valkey runs there, no MongoDB | `madvise`, or `never` when Redis is alone | Redis |
   | `net.core.rmem_max`, `wmem_max` | UDP receive errors grew during the look or a run | twice the live value, at most 8 MB | the kernel's counter; value ours |
   | `net.core.netdev_max_backlog` | softnet drops grew | twice the live value, at most 8000 | the kernel's counter; value ours |
   | `net.core.somaxconn`, `tcp_max_syn_backlog` | listen overflows grew; set on the container when the app runs in one | twice the live value | kernel, ip-sysctl |
   | `nf_conntrack_max` | more than 75 % in use | twice the live value | kernel, nf_conntrack |
   | `ip_local_port_range` | more than 75 % in use by outgoing connections (bots) | widened, with the plan's own ports reserved | kernel, ip-sysctl |
   | open files | a service is above 75 % of its limit | twice, on that service only | systemd, Docker |
   | CPU governor | bare metal, and it isn't `performance` for a game server | `performance`, by a unit of OpsCrew's | kernel, cpufreq |
   | BBR with `fq` | radio or web with a lossy network (retransmits above 2 % during the look) | on | kernel |
   | `vm.swappiness` | the server swaps while memory is free, and there is no zram | 10 | ours; said so |

   A value of our own is called that in the proposal. BBR is never proposed for a game's UDP.
10. **The existing `sysctl` step grows** instead of a second one: today it takes one key and only "at
    least". Each setting gets a rule (`at least` or `exactly`), and `/sys` values get one small unit,
    `opscrew-tuning.service`. The step already keeps the values from before for the undo.
11. **Radio and game figures:** `cyclictest` shows how steady the CPU is for a game's tick. UDP is read
    from the kernel's counters while the game runs; there is no synthetic UDP score.
    The status query during a run is the one that shows what players would feel; simulated players aren't
    built, because each game has its own protocol.

12. **Internet speed by M-Lab's NDT 7** (FR-10619; a contributor's idea of a free service, 2026-12-24). Its
    [developer terms](https://www.measurementlab.net/develop/) let any tool use it, commercial ones too,
    without a key, when the user agreed to it first. Its official Go client runs in a throwaway container,
    pinned like the other tools; T10602 confirms its licence and how it's published. M-Lab asks for at
    most 4 tests a day, so OpsCrew runs one per benchmark and refuses a fifth in a day. Not used:
    Speedtest's command (its site couldn't be read; its licence is for personal use as far as we know),
    Cloudflare's (no terms for other tools found) and LibreSpeed's public servers (no terms found).

13. **One id per server** in both files (FR-10620): a keyed hash of `/etc/machine-id`, as systemd advises
    for such ids. It is the same for every app on the server, says nothing about it, and needs no file.
14. **The four internet tests a day** are counted by the caller: the terminal in the app's private records,
    the dashboard for its own runs. A count on the server would leave a file there.

## Tests

Fakes for the commands. Everything the server runs is also run for real in a Docker-gated test (a Debian
container with systemd and Docker), because leftovers and interrupted runs can't be shown by a fake.
