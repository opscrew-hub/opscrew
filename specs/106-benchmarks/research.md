# 106 research: server benchmarks and tuning

All URLs were read on 2026-12-24. "unconfirmed" = not found in an official source in this pass. "custom" = our own choice, no source.

Short names used below:
- KD = https://raw.githubusercontent.com/torvalds/linux (kernel source and docs; `master` unless a tag is named)
- DK = https://salsa.debian.org/kernel-team/linux (Debian kernel config, branches debian/6.1/bookworm and debian/6.12/trixie)
- Kernels read: Debian 12 = 6.1, Debian 13 = 6.12, Ubuntu 24.04 GA = 6.8 (packages.debian.org, packages.ubuntu.com pages for linux-image). HWE kernels on Ubuntu differ.

## R1. Tools

| Tool | Licence | Measures reliably | Machine output |
|---|---|---|---|
| sysbench | GPL-2.0 | CPU events/s (1 and N threads), memory, fileio | none found; parse text (unconfirmed that no JSON exists) |
| fio | GPL-2.0 | disk IOPS, bandwidth, latency percentiles | `--output-format=json` or `json+` |
| pgbench | PostgreSQL licence | PostgreSQL tps and latency for one fixed workload | text; `--log`, `--aggregate-interval` files; no JSON |
| redis-benchmark | Redis 8: RSALv2, SSPLv1 or AGPLv3; 7.2 and older BSD-3 | command rate and latency from one client box | `--csv` |
| valkey-benchmark | BSD-3 | same | `--csv` |
| wrk | modified Apache 2.0 | peak HTTP rate | none (Lua script only) |
| ab | Apache-2.0 | simple peak rate; "does not implement HTTP/1.x fully" | `-g` (TSV), `-e` (CSV) |
| oha | MIT | rate and latency, also at a fixed rate | `--output-format json` |
| k6 | AGPL-3.0 | scripted scenarios | `--out json=FILE`, `handleSummary()` |
| vegeta | MIT | latency at a constant rate | `report -type=json` |
| iperf3 | BSD | TCP/UDP throughput, UDP jitter and loss, needs a second machine | `-J` / `--json`, `--json-stream` |
| cyclictest (rt-tests) | GPL-2.0 (unconfirmed: header not captured) | scheduler wake-up latency (matters for game ticks, audio) | `-q`, `--histfile=PATH`; `--json` unconfirmed (not in the source copy read) |
| sockperf | BSD-3 style | UDP/TCP latency percentiles, needs a server side | text; `--full-log` CSV (flag name unconfirmed) |

Sources: each repo's licence through https://api.github.com/repos/<owner>/<repo>/license (akopytov/sysbench, axboe/fio, valkey-io/valkey, hatoo/oha, grafana/k6, tsenart/vegeta, apache/httpd), licence files of redis/redis, wg/wrk, esnet/iperf, Mellanox/sockperf, https://www.postgresql.org/docs/current/pgbench.html, https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/benchmarks/, https://raw.githubusercontent.com/valkey-io/valkey-doc/main/topics/benchmark.md, https://httpd.apache.org/docs/2.4/programs/ab.html, https://raw.githubusercontent.com/hatoo/oha/master/README.md, https://raw.githubusercontent.com/tsenart/vegeta/master/README.md, https://grafana.com/docs/k6/latest/get-started/results-output/, https://raw.githubusercontent.com/esnet/iperf/master/docs/invoking.rst, https://git.kernel.org/pub/scm/utils/rt-tests/rt-tests.git

Pitfalls

| Topic | Fact | Source |
|---|---|---|
| fio direct I/O | `direct=1` is usually O_DIRECT; ZFS on Solaris and OpenBSD don't support it | https://raw.githubusercontent.com/axboe/fio/master/HOWTO.rst |
| direct I/O on tmpfs | fails on older kernels, newer ones may accept it and measure RAM (unconfirmed). Refuse tmpfs as a target | custom |
| overlayfs | the container's writable layer adds copy-on-write cost; Docker says use volumes for write-heavy work. Benchmark a volume or bind mount on the same filesystem as the app's data | https://docs.docker.com/engine/storage/drivers/ |
| libaio in Docker | `io_setup`, `io_submit` are in the default seccomp allow list, so libaio works | https://raw.githubusercontent.com/moby/profiles/main/seccomp/default.json |
| io_uring in Docker | `io_uring_setup/enter/register` blocked by default | https://docs.docker.com/engine/security/seccomp/ |
| coordinated omission | wrk hides slow responses in its percentiles; use wrk2, `vegeta` or `oha -q N --latency-correction` for p99 | https://raw.githubusercontent.com/giltene/wrk2/master/README.md, oha README |
| pgbench | runs of seconds are meaningless ("at least a few minutes"); `-s` must be >= the largest `-c`; dead rows and autovacuum change results; pgbench itself can be the bottleneck | pgbench docs, "Good Practices" |
| pgbench latency | average only by default; p99 needs `--log` and our own percentile | pgbench docs |
| redis-benchmark | one box for client and server shares CPU; default is TCP loopback; VMs are slower; `-P` changes the figure a lot | redis benchmarks page |
| ab `-t` | implies `-n 50000`; a later `-n` must override it | ab docs |
| iperf3 UDP | default rate is 1 Mbit/s: set `-b` | iperf invoking.rst |

## R2. Bringing tools and leaving nothing

| Tool | Official image that has it | Debian trixie package | Note |
|---|---|---|---|
| pgbench | `postgres` (Docker official; installs `postgresql-N`, which ships `/usr/lib/postgresql/17/bin/pgbench` in Debian's package) | `postgresql-17` | confirmed by package file list; the image uses the PGDG package of the same name |
| redis-benchmark | `redis` official image builds Redis with `make deploy`; presence of the binary expected, not confirmed from the Dockerfile. Check with `--version` | `redis-tools` (file list has `/usr/bin/redis-benchmark`) | |
| valkey-benchmark | `valkey/valkey` (builds and installs all `valkey*` binaries) | unchecked | |
| k6 | `grafana/k6` (vendor image) | no | unchecked |
| sysbench, fio, iperf3 | no official image | expected (unchecked) | build in a throwaway `debian:*-slim` container |
| rt-tests, sockperf, wrk | no | yes (2.6, 3.7, 4.1.0) | |
| oha | no | no package | release binary (checksum pinned) |

Sources: https://raw.githubusercontent.com/docker-library/postgres/master/17/bookworm/Dockerfile, https://packages.debian.org/trixie/amd64/postgresql-17/filelist, https://packages.debian.org/trixie/amd64/redis-tools/filelist, https://github.com/redis/docker-library-redis, https://github.com/valkey-io/valkey-container, https://packages.debian.org/trixie/{rt-tests,sockperf,wrk,oha}

Recommended order
1. Docker present: `docker run --rm` with a pinned digest. Remove pulled images only if they were not there before. Label every container and volume.
2. No Docker (native LinuxGSM server): do not install Docker. Either (a) `apt-get download` + `dpkg-deb -x` into a temp folder, with apt lists and cache pointed at that folder (nothing registered in dpkg; missing libraries are the risk), or (b) install with `--no-install-recommends`, record exactly which packages were new, purge only those. (b) still leaves apt logs; say so in the report. Never `autoremove` blindly.
3. LinuxGSM already installs some tools per game (https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/master/lgsm/data/debian-12.csv): never purge what was there before.

Does a container change figures?
- CPU: no virtualisation layer; cgroup limits and the host's other load do change it. No official overhead figure (unconfirmed).
- Disk: yes on the writable layer; use a volume.
- Network: bridge networking adds NAT and userland-proxy; use `--network host` for network tests (https://docs.docker.com/engine/network/drivers/host/).
- Sysctls: a bridged container sees its own netns values, not the host's (R5). `--network host` for load tests gives the host's behaviour, which is not what a bridged app gets. Test the running app through its real path.

## R3. Safe defaults (all custom unless sourced)

| Test | Duration | Disk written | RAM needed |
|---|---|---|---|
| CPU (sysbench) | 2 x 15 s | ~0 | ~50 MB |
| fio | 4-5 jobs x 30 s | file 512 MB-1 GB, but time-based writes total several GB. Cap with `--io_size` or rate | ~100 MB |
| pgbench | init + 3 min read/write + 1 min read (docs ask for minutes) | ~15 MB per scale unit plus WAL, up to some GB | 250 MB-1 GB |
| redis-benchmark | 100k-1M requests | 0 with persistence off | dataset + client, set `--maxmemory` |
| HTTP | 30-60 s per level | 0 | 50-100 MB |
| iperf3 / sockperf | 10-30 s | 0 | small; uses bandwidth that may be billed |

| Server | Holds (decide on MemAvailable, not total) |
|---|---|
| 1 GB | CPU, fio (512 MB file), HTTP at low concurrency, Redis at 64 MB. pgbench only scale 10 and only if >= 500 MB available |
| 2 GB | all of the above, pgbench scale 25, Redis 256 MB |
| 4 GB | pgbench scale 50-100 (>= clients), Redis 512 MB |

Run one test at a time. Require free disk >= planned writes + 2 GB or 15 %.

Stopping and not outliving SSH
- `ssh` loss does not stop a `docker run` container reliably: the daemon owns it. Put a limit inside: `docker run --rm --init --memory=... --memory-swap=... --cpus=... <image> timeout --kill-after=10 120 <tool>` (https://docs.docker.com/engine/containers/resource_constraints/).
- Start the whole run as one transient unit: `systemd-run --unit=opscrew-bench --collect -p RuntimeMaxSec=1800 -p MemoryMax=... -p MemorySwapMax=0 <runner>`; then poll its result file. SSH loss is harmless and the runner cleans up in `ExecStopPost=`. `RuntimeMaxSec` does nothing for `Type=oneshot` (https://raw.githubusercontent.com/systemd/systemd/main/man/systemd.service.xml).
- Containers are not children of that unit: cleanup must also remove them by label. `MemoryMax` of the unit does not cover them.
- PSI: write e.g. `some 150000 1000000` to `/proc/pressure/memory` and poll(); windows 500 ms-10 s; unprivileged users only multiples of 2 s (KD/master/Documentation/accounting/psi.rst). PSI is built in and on by default in Debian 12/13 kernels (DK config). Simpler: the runner reads `/proc/pressure/{memory,io}` every second. Abort thresholds are custom: memory `full avg10` > 10, MemAvailable < 200 MB, any new `oom_kill` in /proc/vmstat.
- `ManagedOOMMemoryPressure=kill` works only where systemd-oomd runs (https://raw.githubusercontent.com/systemd/systemd/main/man/systemd.resource-control.xml).
- Give the benchmark a high `OOMScoreAdjust` so the app is never the victim (custom).
- A power cut or SIGKILL still leaves files: fixed directory, labels, and a sweep at the next run.

## R4. Reading results

| Figure | What it says | Official threshold? |
|---|---|---|
| CPU steal | "involuntary wait" (KD/v6.12/Documentation/filesystems/proc.rst) | none. The scripts' 5 % is custom |
| Synced write | database commit cost; fio `--fdatasync=1`, or `pg_test_fsync` (average µs per wal_sync_method, https://www.postgresql.org/docs/current/pgtestfsync.html) | none for PostgreSQL. etcd only: about 50 sequential IOPS typical minimum, 500 for heavy load (https://etcd.io/docs/v3.6/op-guide/hardware/). The "p99 fsync < 10 ms" rule was not found: unconfirmed |
| Single-core speed | sysbench 1-thread events/s; compare only same sysbench version and options | none |
| p99 latency | only meaningful at a fixed request rate | none; it is the app owner's target |
| Intrinsic latency | `redis-cli --intrinsic-latency 100` on the server shows the VM's floor (https://redis.io/docs/latest/operate/oss_and_stack/management/optimization/latency/) | none |
| UDP `RcvbufErrors` | since boot: take a delta during a test or a live window | custom (> 0 delta) |
| Minecraft tick | 20 TPS / 50 ms | unconfirmed here (not fetched) |

Report raw figures with "compared with your last run", not pass/fail (custom). Run 3 times and give the spread.

## R5. Tuning

Scope column: "host" = only in the initial network namespace or global; "netns" = each container has its own (set with `docker run --sysctl` / compose `sysctls`; Docker refuses sysctls that change the host; https://docs.docker.com/reference/cli/docker/container/run/). Source for scope: KD/<tag>/net/core/sysctl_net_core.c.

Key facts
- `net.core.somaxconn`: netns. A new container starts at 4096, not at the host's value.
- `net.core.rmem_max/wmem_max/*_default`: host only on 6.1 and 6.8 (absent in containers); on 6.12 visible in containers but read-only.
- `net.core.netdev_max_backlog`, `default_qdisc`: host only.
- `net.ipv4.*` (ip_local_port_range, tcp_max_syn_backlog, tcp_congestion_control, tcp_tw_reuse): netns. A new namespace copies the host's congestion control (net/ipv4/tcp_ipv4.c, 6.12); other values start at kernel defaults (unconfirmed per key). Changing the host needs a container restart to affect congestion control.
- Kernel `master` docs show rmem_max default 4194304; the 6.1/6.8/6.12 sources give SK_RMEM_MAX = 256 x SKB_TRUESIZE(256), about 212992. Read the live value.

Defaults (all three releases unless said): somaxconn 4096; netdev_max_backlog 1000; rmem_max/wmem_max ~212992; ip_local_port_range 32768-60999; tcp_max_syn_backlog scaled by RAM (min 128); udp_mem computed from RAM; congestion control cubic (Kconfig default, no override seen); default_qdisc set to fq_codel by systemd's 50-default.conf (v252/255/257); swappiness 60; overcommit_memory 0; THP `always` on Debian 12/13 (DK config), Ubuntu 24.04 unconfirmed; nf_conntrack_max = 262144 above 4 GB, 65536 above 1 GB, else RAM/131072 (nf_conntrack_core.c 6.12, 64-bit); nr_open 1048576; systemd service open-files soft 1024 (unconfirmed number), hard 524288.

Sources: KD/master/Documentation/networking/ip-sysctl.rst, admin-guide/sysctl/{net,vm,fs}.rst, networking/nf_conntrack-sysctl.rst, admin-guide/mm/transhuge.rst.

All sysctls below apply live (no reboot); persist in `/etc/sysctl.d/`. "-" in Source = custom.

### Web / API

| Setting | Value and source | Scope | Risk / note |
|---|---|---|---|
| somaxconn + app's listen backlog | raise only if `ListenOverflows` grows; kernel docs point to it with tcp_max_syn_backlog (ip-sysctl) | netns | default 4096 is already high; guides' "65535" has no source |
| tcp_max_syn_backlog | "if server suffers from overload, try increasing" (ip-sysctl) | netns | ~304 bytes per entry |
| file limits | set `LimitNOFILE=` / compose `ulimits` for the service (systemd.exec) | per service | `fs.file-max` edits are usually pointless |
| BBR + fq | BBR may use fq; since pacing falls back internally, fq is optional but cheaper (net/ipv4/tcp_bbr.c, v6.12 header comment) | cc: netns; qdisc: host | module is `=m` on Debian; fairness to cubic flows; new default_qdisc applies to new interfaces only (reboot or `tc`). Gain claims ("2-25x") are situational |
| nf_conntrack_max | raise when count nears max (Docker hosts use conntrack) | host (the docs say only the bucket count is writable in the initial netns alone; treat both as host) | memory; module must be loaded when sysctl.d runs |
| tcp_tw_reuse, tcp_fin_timeout | leave: "should not be changed without advice of technical experts" (ip-sysctl, tw_reuse default 2) | netns | guides set 1 without a source |

### Database (PostgreSQL, MySQL, MongoDB)

| Setting | Value and source | Scope | Risk / note |
|---|---|---|---|
| vm.overcommit_memory | PostgreSQL: 2 (https://www.postgresql.org/docs/current/kernel-resources.html) | host | with 2, other apps' allocations can fail; conflicts with Redis (1) |
| postmaster OOM score | -1000 with PG_OOM_ADJUST_* (same page) | container/unit | alternative to overcommit=2 |
| huge pages | explicit `vm.nr_hugepages` for large shared_buffers (same page) | host | reserved memory; not for small servers |
| THP, MongoDB 8 | `always`, defrag `defer+madvise`, max_ptes_none 0, overcommit_memory 1 (https://www.mongodb.com/docs/manual/tutorial/transparent-huge-pages/) | host | opposite of Redis; older MongoDB differs; needs a systemd unit to persist |
| THP, PostgreSQL / MySQL | no statement found (unconfirmed) | host | leave |
| swappiness | no database source read; "1" is folklore (unconfirmed) | host | leave unless swapping is observed |
| I/O scheduler | choose none/mq-deadline/kyber/bfq via /sys/block/DEV/queue/scheduler (KD/v6.12/Documentation/block/switching-sched.rst); no vendor value read | host | does not persist: udev rule. Leave on virtual disks |

### Redis / Valkey

Source: https://redis.io/docs/latest/operate/oss_and_stack/management/admin/ and the latency page.

| Setting | Value | Scope | Risk / note |
|---|---|---|---|
| vm.overcommit_memory | 1 | host | a runaway process is OOM-killed instead of refused |
| THP | `never`, then restart Redis | host (/sys) | affects all apps; needs unit or kernel cmdline to persist; `madvise` as alternative is custom |
| swap | enabled, size = RAM; set `maxmemory` | host / Redis | guides saying "disable swap" contradict the docs |
| somaxconn >= tcp-backlog | from redis.conf comments (unconfirmed in this pass) | netns | |

### Game server over UDP

| Setting | Value and source | Scope | Risk / note |
|---|---|---|---|
| rmem_max / wmem_max | raise only if RcvbufErrors grows during play; value custom. Only matters if the server asks for bigger buffers (SO_RCVBUF) or rmem_default is raised | host | memory per socket |
| udp_mem | leave: boot-computed (ip-sysctl) | host unless per netns (unconfirmed) | unit is pages; guides paste byte values |
| netdev_max_backlog | raise only if /proc/net/softnet_stat drops grow (net.rst describes the queue) | host | |
| CPU governor `performance` | bare metal only (KD/master/Documentation/admin-guide/pm/cpufreq.rst) | host | heat and power; Debian x86 default: schedutil (6.12), ondemand (6.1) per DK config; intel_pstate has its own modes |
| swappiness | low value is custom; with zram or zswap the kernel doc says values above 100 can be right (vm.rst, range 0-200) | host | the 10 in the script has no source |
| BBR | TCP only: does nothing for UDP game traffic | - | popular "BBR for ping" claim is wrong |

Keep the governor after reboot: a `/etc/tmpfiles.d/` `w` line (/sys is allowed; https://raw.githubusercontent.com/systemd/systemd/main/man/tmpfiles.d.xml) or a oneshot unit. A oneshot unit is better: it handles a missing path and undo is `disable` (custom).

### Radio / streaming (Icecast)

| Setting | Value and source | Scope | Risk / note |
|---|---|---|---|
| Icecast `clients`, `sources`, `queue-size`, `burst-size` | app config first; defaults in sample 100 clients, 102400 queue, 65536 burst (https://icecast.org/docs/icecast-2.4.1/config-file.html) | app | bandwidth = listeners x bitrate is the real limit |
| open files | above listener count (LimitNOFILE / ulimits) | service | |
| BBR + fq | plausible for lossy listeners; no Icecast source | cc netns, qdisc host | |
| wmem_max, somaxconn | only on observed drops; custom | see above | |

### Bots with many outgoing connections

| Setting | Value and source | Scope | Risk / note |
|---|---|---|---|
| ip_local_port_range | widen, e.g. 1024-65535 is custom; keep first/second of different parity (ip-sysctl); reserve service ports with ip_local_reserved_ports | netns | can take a service's port |
| nf_conntrack_max | watch count vs max (bridged containers are NATed) | host | |
| open files | per service | service | |
| tcp_keepalive_time | only if a NAT drops idle connections (MongoDB advises lowering it for that reason, production notes) | netns | |
| tcp_tw_reuse | leave at 2 | netns | |

Conflicts for a mixed server: overcommit (PostgreSQL 2, Redis and MongoDB 1) and THP (Redis never, MongoDB always) are host-wide. Tuning must be planned per server, not per app.

## R6. The two scripts

A contributor's benchmark and game-server scripts were the starting point. What they do well (a temporary
Redis, a synced-write test, CPU steal, saved originals, zram) is kept. What an unattended run needs
beyond them is in plan.md.

## R7. What the build found (T10602, 2026-12-24)

- **Debian's tools without installing them:** private apt lists, `--download-only`, then `dpkg-deb -x` into the
  run's own folder: 43 MB to download, 126 MB unpacked, about 7 seconds. `cyclictest` needs `SYS_NICE`.
- **In the services' own images:** `postgres` has `pgbench`; Valkey and Redis have their `*-benchmark`, and
  Dragonfly answers to Valkey's; `mongo` has `mongosh`; Kafka's scripts load Redpanda too. `mysql:8.4` has no
  `mysqlslap`, so MySQL and MariaDB are loaded by Debian's `sysbench`.
- **`oha`** (MIT, 1.17.0, pinned by SHA-256 for both architectures). Its S3 signing lacks a header that Garage
  needs, so requests are presigned. Garage stores identical blocks once, so each object is different.
- **M-Lab's NDT 7:** the Go client publishes no binaries, so `@m-lab/ndt7` 0.1.5 (Apache-2.0, pinned) runs in the
  pinned Node image. It takes 10 seconds each way and moves about 2.5 to 3.3 GB at 1 Gbit/s. M-Lab allows 40
  tests a day for one client and recommends 4, asks for informed consent and publishes results with the IP
  address.
- **Licences of the other clients:** `nats` Apache-2.0; RabbitMQ's PerfTest MPL 2.0, GPL 2 or Apache 2.0.
