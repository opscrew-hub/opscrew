# Tuning a server for its job

Linux comes with settings that suit most servers. Some jobs need another value: Redis asks for one
in its own instructions, and a busy game server can lose packets because a buffer is too small.
OpsCrew proposes such a setting only when your server has that job **and** shows that it needs it.
It says why, where the advice comes from, and the old and the new value. You accept each one, and
OpsCrew puts the old value back when you take it out again.

A server that shows no need gets no proposal. A list of "best" kernel settings from the internet
isn't one.

## How it goes

1. **Look.** `npx opscrew advise` reads the server's settings and watches the kernel's own counters
   for 10 seconds, without changing anything. Run it while the server is busy, for example with
   players on it: a quiet server shows no losses.
2. **Accept.** Each proposal has an id. This writes that one setting to `tuning` in
   `opscrew/plan.yaml`, and nothing on the server yet:

   ```bash
   npx opscrew advise --apply reliability.app.tuning-overcommit
   ```

3. **Apply.** `npx opscrew provision` shows a plan with every setting's old and new value, and sets
   them once you approve the plan's hash. A setting for one container comes with the app's next
   deploy instead: merge the pull request that provision opens.

A [benchmark](benchmark.md) before and after shows whether it helped. When packets were lost during
a benchmark, advise counts that as a sign too, until you have accepted the setting for it.

You can also write a setting yourself:

```yaml
tuning:
  - setting: vm.overcommit_memory
    value: 1
  - setting: net.core.rmem_max
    value: 425984
    server: db            # an extra server's name; without it, the app's own server
  - setting: open-files
    value: 2048
    service: app          # one container, instead of the whole server
```

## The settings of a whole server

Everything on the server gets these, other apps too.

| Setting | Proposed when | Value | What it risks |
|---|---|---|---|
| `vm.overcommit_memory` | Redis or Valkey runs there, and no PostgreSQL without a memory limit | `1`, as [Redis asks](https://redis.io/docs/latest/operate/oss_and_stack/management/admin/). [PostgreSQL](https://www.postgresql.org/docs/current/kernel-resources.html) wants `2` when it has the server's whole memory | A program that asks for far too much memory isn't refused at once; when memory runs out, the kernel stops a program |
| `transparent-hugepages` | A Redis or Valkey runs there that has them on, no MongoDB from 8.0 does, and the setting is `always`. A current Redis or Valkey turns them off for itself, so it needs nothing | `never`, as [Redis asks](https://redis.io/docs/latest/operate/oss_and_stack/management/admin/), when nothing else runs there; otherwise `madvise`, OpsCrew's own choice. [MongoDB](https://www.mongodb.com/docs/manual/tutorial/transparent-huge-pages/) wants them on from version 8.0, and off before | A program that gains from large pieces of memory without asking for them gets slower. Restart Redis or Valkey once afterwards |
| `net.core.rmem_max` | UDP packets were dropped because a program's [receive buffer](https://docs.kernel.org/admin-guide/sysctl/net.html) was full | Twice the value, at most 8 MB (own) | Each larger buffer takes its memory. It helps only a program that asks for a larger one |
| `net.core.wmem_max` | UDP packets couldn't be sent because a program's [send buffer](https://docs.kernel.org/admin-guide/sysctl/net.html) or the network card's queue was full; the kernel counts both as one | Twice the value, at most 8 MB (own) | The same, and it doesn't help when it was the card's queue |
| `net.core.netdev_max_backlog` | The kernel dropped packets because [too many waited for the CPU](https://docs.kernel.org/admin-guide/sysctl/net.html) | Twice the value, at most 8000 (own) | A longer queue hides a CPU that is too slow |
| `net.core.somaxconn` and `net.ipv4.tcp_max_syn_backlog` | Connections to a program outside the containers were refused because [its queue was full](https://docs.kernel.org/networking/ip-sysctl.html) | Twice the value (own) | A program that is too slow only answers later |
| `net.netfilter.nf_conntrack_max` | The [table of connections](https://docs.kernel.org/networking/nf_conntrack-sysctl.html) the firewall follows is more than 75% full | Twice the value (own) | Each connection takes a little memory |
| `cpu-governor` | A game runs on a machine of its own, not a virtual server, and the CPU [slows down when idle](https://docs.kernel.org/admin-guide/pm/cpufreq.html) | `performance` | More power and heat |
| `net.ipv4.tcp_congestion_control` with `net.core.default_qdisc` | A web app, or an app people connect to over TCP such as a radio, had to send more than 2% (own limit) of its data again, out of at least 1000 packets | [`bbr`](https://github.com/torvalds/linux/blob/v6.12/net/ipv4/tcp_bbr.c) with `fq` | Other connections on the same line can get a smaller share. It is complete only after a restart of the server |
| `vm.swappiness` | The server moves memory to or from the disk ([swap](https://docs.kernel.org/admin-guide/sysctl/vm.html)) while at least 25% is free, and it has no compressed swap | `10` (own) | The kernel keeps fewer files in memory when memory is short |

**(own)** marks a value that OpsCrew chose. The source says what the setting does and what the
counter means, but gives no number. The proposal says so too.

`fq` is left out when you chose another packet scheduler yourself. BBR is for TCP, so OpsCrew never
proposes it for a game's UDP.

## The settings of one container

A container has its own copy of these, so nothing else on the server notices. The next deploy gives
them.

| Setting | Proposed when | Value | What it risks |
|---|---|---|---|
| `net.core.somaxconn` and `net.ipv4.tcp_max_syn_backlog` | Connections to the container were refused because [its queue was full](https://docs.kernel.org/networking/ip-sysctl.html) | Twice the value (own) | A program that is too slow only answers later |
| `net.ipv4.ip_local_port_range` | Its outgoing connections, a bot's for example, use more than 75% of [the ports for them](https://docs.kernel.org/networking/ip-sysctl.html) | `15000 64999` (own); the ports the app itself listens on are kept out | A program that opens a port of its own in that range can find it taken |
| `open-files` | A program has more than 75% of [the files and connections](https://docs.docker.com/reference/compose-file/services/#ulimits) open that it may have | Twice the value, at most 1,048,576 (own) | A program that never closes them takes more memory before it fails |

`open-files` is the limit a program starts with; it may still raise it itself.

## When OpsCrew proposes nothing, and says why

Under **Would help, and isn't proposed**, advise names what a program needs and can't get:

- **Two programs want opposite values,** such as an older Redis and MongoDB 8 with huge pages. The server has
  one value for both.
- **Another app on the server asks for another value** in its plan. Agree on one.
- **You set the value yourself.** For a setting with one right value, OpsCrew replaces only Linux's
  usual one.
- **The program asked for a short queue itself.** The kernel's setting changes nothing then; raise
  the program's own, often called `backlog`.
- **More doesn't help.** The value is at its most already, so the program or the CPU is too slow.

## Several apps on one server

The settings belong to the server, so OpsCrew works them out from what every app there asks for:

- **Sizes and limits:** the highest value an app asks for. OpsCrew never lowers a higher one that
  you set.
- **Settings with one right value:** the apps must agree. When they don't, provision stops before
  it changes anything and names both apps.

When you remove one app, the others keep what they ask for.

## Seeing what is set

- `npx opscrew status` lists the plan's settings.
- `npx opscrew drift` and `npx opscrew verify` read the server and say when a value is no longer
  what the plan says, or wouldn't be after a restart. `npx opscrew provision` puts it back.

The settings survive a restart. OpsCrew keeps them in these files, and changes none of yours:

| Where | What |
|---|---|
| `/etc/sysctl.d/90-opscrew-tuning.conf` | the kernel settings |
| `/etc/modules-load.d/opscrew-tuning.conf` | loads the firewall's connection table early enough for its limit |
| `opscrew-tuning.service` | sets `transparent-hugepages` and `cpu-governor` at every start, which no `sysctl` file can |
| `/etc/opscrew/tuning` | what each app asks for, and each value from before OpsCrew |

**Your own `sysctl` files** stay as they are. Linux reads the files of `/etc/sysctl.d` and its other
folders in the order of their names, and the last one wins:

- **A size or limit that your file sets as high or higher:** OpsCrew leaves it to your file, so a
  restart never lowers it.
- **A file of yours that comes before OpsCrew's** and sets something else: the plan names it
  before you approve, and `verify` names it afterwards.
- **A file of yours that comes after OpsCrew's,** such as `99-mine.conf`: it wins at the next
  restart. The plan, `drift` and `verify` name the file. Take the line out of it, or change
  `tuning`.

**Settings of a newer OpsCrew.** When a newer version set something there that yours doesn't know,
or a line in OpsCrew's files isn't one it writes, provision and `destroy --undo-host` change
nothing, and name it and its file. Update OpsCrew, then run the command again. If you wrote that
line yourself, move it to a file of your own in `/etc/sysctl.d`. `status`, `drift` and `verify` name
it too. An app that asks for no settings isn't held up.

Removing the app then leaves the server's settings:

- **`npx opscrew destroy`** removes the app and says how to finish. On an extra server of yours it
  stops before that server's first change instead: update OpsCrew, then run it again.
- **A move away from the server, or an app on another app's server:** no command puts the settings
  back later. Delete `/etc/opscrew/tuning/apps/<app>` on that server. When another OpsCrew app runs
  there, an updated OpsCrew then puts back what no app there asks for, the next time it provisions
  one. When none does, put the values back by hand: those from before are in
  `/etc/opscrew/tuning/state`.

## Undoing it

Take the entry out of `tuning` in `opscrew/plan.yaml` (or remove `tuning` altogether) and run
`npx opscrew provision`. The plan shows the value from before OpsCrew, and puts it back once you
approve. A container's setting goes with the next deploy.

- **You changed the value since:** it stays as you set it, and the plan names it.
- **A `sysctl` file of yours sets the value it has now:** it stays too.
- **Another app still asks for it:** it stays for that app.
- **`npx opscrew destroy`** takes back what only that app asked for, on
  [a server you already had](own-server.md#removing-the-app-and-undoing-opscrews-changes).
  `destroy --undo-host` takes back everything that is left.
- **After BBR:** new connections of the server itself use the old setting at once. A container that
  is running keeps BBR until it restarts, and the network card keeps `fq` until the server does.

## Where there is no tuning

OpsCrew tunes a server it created, and one you gave it that runs the app in Docker Compose. It
refuses `tuning` in the plan, and proposes nothing, where the kernel isn't its to change:

- **[a Portainer](portainer-target.md) and [your own computer](localhost.md):** the machine runs
  things OpsCrew doesn't know;
- **[a hosting account](hosting-accounts.md):** the host decides;
- **[AWS](aws.md), [Azure](azure.md) and [Google Cloud](gcp.md), and hosting without a server:** the
  cloud runs the machines;
- **your own Docker Swarm:** a container can run on any of its machines;
- **[preview environments](previews.md):** they come and go on a shared server.

Also:

- **Servers on demand** ([autoscaling](scaling.md)) don't get the settings of a whole server.
- **A LinuxGSM game** runs in no container, so advise doesn't propose more open files for it. The
  settings of the whole server work as for any other app.
- **A move to another server** ([`opscrew retarget`](retarget.md)) leaves the old server's settings
  behind, because the new one hasn't shown that it needs them. Run advise there. A container's
  settings move with it.
