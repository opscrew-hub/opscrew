# Contract: `opscrew benchmark` and its files (106)

**Audience:** the CLI (`packages/cli`), the MCP server, and the hosted dashboard, which runs the command
from its workflow (041) and shows both files. The schemas are `BenchmarkPlanFileSchema` and
`BenchmarkReportSchema` in `packages/agents/src/benchmark/report.ts`.

Every command takes `--app <key>` and `--env <name>` as every OpsCrew command does, and
`--server-name <name>` for one of the app's extra servers (default: the app's own, named `app`).

## Commands

| Command | Does | stdout with `--json` |
|---|---|---|
| `--internet-terms` | Prints what the internet test does and publishes. Needs no plan and no server. | `opscrew-benchmark-internet-terms` |
| `--plan-only [--for <jobs>] [--internet] [--run-id <id>]` | Looks at the server (read-only) and prints the plan and its hash. | `opscrew-benchmark-plan` |
| `--approve <hash> [the same --for and --internet] [--run-id <id>] [--previous <file>]` | Plans again, runs it when the hash is the same, follows it, prints the report. | `opscrew-benchmark-report` |
| `--approve <hash> … --no-wait` | Starts the approved run, makes sure that the server's own part is at work, and ends. `--fetch` gets the report later. | `opscrew-benchmark-started` |
| `--fetch <id>` | Prints the report of a finished run, for 24 hours after its end, or as long as this computer keeps it (the last 10 of an environment). | `opscrew-benchmark-report` |
| `--stop [<id>]` | Stops the run at work, or only this one, and removes what is left. | `opscrew-benchmark-stop` |
| `--check` | Only looks. | refused: `--plan-only --json` says the same |

- With `--json`, stdout holds exactly one JSON document, for an error too. Progress is dropped; problems
  also go to stderr.
- `--json` asks nothing, so a run needs `--approve`. A hash given is the approval, in a terminal too.
- **A run id** is 12 characters `0-9a-f`, unique per run. Give the apply run the id from the plan, so the
  report can be fetched when the job that waits is cut off. An id that already ran is refused with
  `INVALID_INPUT`, also after its report was read or removed: the server keeps the last 50 ids in memory
  until it restarts. A start that was cut off doesn't use up its id when its cleanup reached the server
  before a test began. After that the run is stopped, its id stays used, and `--fetch` gets its report.
- **A run that was cut off** on this computer is followed first by the next `opscrew benchmark` for the
  same server, instead of starting another. An ephemeral runner knows of none: use `--fetch`.
- `opscrew advise --benchmark <file>` takes a report file.

## The hash

It covers the server (its id and hardware), the tests with their settings, tools and versions, the
limits, the apps that get slower, and with `--internet` the exact consent text, the provider and the
privacy policy's address. It covers no free memory, free disk, load, time or run id, so it holds in a
later run on another machine. A test that doesn't fit when its turn comes is left out and named in the
report's `skipped`. After a change of the server, of what runs there or of OpsCrew's version it may
differ: the run is refused with `APPROVAL_REFUSED`, and the hint has the new hash.

The hash isn't used up: the same plan may run again with it, under another run id.

## Exit codes

| Code | Meaning | stdout with `--json` |
|---|---|---|
| 0 | Planned, started with `--no-wait`, completed, fetched (whatever the fetched run's outcome was), or stopped and clean | the document |
| 1 | Refused, not approved, or something else is at work on the server | `opscrew-benchmark-error` |
| 1 | The run ended early or failed | `opscrew-benchmark-report`, with its figures until then |
| 1 | `--stop` could not remove everything | `opscrew-benchmark-stop` |
| 1 | `--fetch`: the server has no report of this run (`BENCHMARK_REPORT_MISSING`): it never ran there, its report was read or a day has passed, or the server restarted | `opscrew-benchmark-error` |
| 2 | An error: bad input, a server out of reach | `opscrew-benchmark-error` |

Read `kind` to tell the documents apart, not the exit code.

## What every document has

`kind`, `schemaVersion` (1) and `cliVersion`. A field is added without a new `schemaVersion`; one that
changes its meaning or goes away raises it. Times are ISO 8601 in UTC. Texts are plain, without colours or
Markdown. No document holds an address, a domain, a container's name, a path or a secret. Both files stay
far below 1 MB.

## `opscrew-benchmark-plan`

```json
{
  "kind": "opscrew-benchmark-plan",
  "schemaVersion": 1,
  "cliVersion": "0.2.18",
  "runId": "0123456789ab",
  "app": "shop",
  "environment": "prod",
  "serverId": "00112233445566778899aabbccddeeff",
  "server": "app",
  "hardware": { "cpu": "AMD EPYC-Rome Processor", "cores": 2, "memoryMb": 3819, "arch": "amd64", "virtualization": "kvm" },
  "createdAt": "2026-12-24T12:00:00.000Z",
  "hash": "<64 characters 0-9a-f>",
  "tests": [
    { "id": "cpu-one", "title": "CPU, one core", "seconds": 21, "memoryBytes": 67108864, "writesBytes": 0 },
    { "id": "internet", "title": "Internet speed", "seconds": 45, "memoryBytes": 268435456, "writesBytes": 0, "trafficBytes": 3300000000 }
  ],
  "totalSeconds": 402,
  "maxSeconds": 1404,
  "writesBytes": 5368709120,
  "skipped": [{ "id": "web", "title": "The app's web address", "code": "no-address", "message": "…" }],
  "skippedNow": [],
  "affectedApps": [{ "app": "shop", "environment": "prod" }, { "app": "blog", "environment": null }],
  "reportWaitsSeconds": 86400,
  "leftovers": false,
  "internet": { "provider": "M-Lab (Measurement Lab)", "privacyPolicy": "https://…", "consent": "…" }
}
```

- `app` is `null` for a server measured before it has an app. `serverId` is a keyed hash of the server's
  own id (plan.md, decision 13), the same for every app there, or `null` when it has none.
- `virtualization`: `none` for a machine of its own, else the kind, such as `kvm`.
- `tests[].id`: `cpu-one`, `cpu-all`, `memory`, `disk`, `tls`, `web` or `web-<app>`, `wake`, `game`,
  `sqlite`, `service-<name>` (`service-<app>-<name>` for another app's,
  `service-<kind>` for one asked with `--for`), `cpu-end`, `internet`.
- `trafficBytes`, only for the internet test: about what it moves at 1 Gbit/s; a faster connection moves
  more.
- `totalSeconds` is what is expected; the server ends the run after `maxSeconds` whatever happens. **A
  plan with many services can pass 14 minutes**: read `totalSeconds` before starting a job with a time
  limit. The run goes on without the job, and `--fetch` gets its report.
- `skipped`: what this server can't be tested for. `skippedNow`: tests of the plan that would not fit in
  what is free at this moment; not covered by the hash.
- `code` in both: `memory`, `disk`, `small-server`, `no-docker`, `not-running`, `no-address`,
  `not-brought`, `not-reached`, `failed`.
- `affectedApps[].environment` is known only for the command's own app.
- `internet` is absent unless `--internet` was given. `--internet-terms --json` prints the same
  `provider`, `privacyPolicy` and `consent`, with `trafficBytes` and `testsADay` (4), before any plan.
  The caller counts the tests of a day (decision 14): a workflow's runner knows of none.

## `opscrew-benchmark-started`

What `--no-wait` prints: `runId`, `planHash`, `startedAt`, `endsAt` (the planned end) and `latestEnd` (after
`maxSeconds`), with the fields every document has. A run that can't start gives the same
`opscrew-benchmark-error` as without the flag, with `running` when another one is at work.

## `opscrew-benchmark-report`

The plan's fields up to `hardware`, then:

```json
{
  "kind": "opscrew-benchmark-report",
  "planHash": "<64 characters 0-9a-f>",
  "startedAt": "2026-12-24T12:00:00.000Z",
  "endedAt": "2026-12-24T12:06:42.000Z",
  "outcome": "stopped",
  "reason": { "code": "memory", "message": "The server's free memory fell below 200 MB, so OpsCrew stopped the benchmark." },
  "figures": [
    {
      "id": "cpu-one.rate",
      "test": "cpu-one",
      "title": "CPU, one core: Rounds of a fixed calculation",
      "value": 1272.3,
      "unit": "per second",
      "higherIsBetter": true,
      "low": 1268.1,
      "high": 1280.4,
      "runs": 3,
      "meaning": "One core's speed decides how long a single page, query or game step takes, however many cores there are.",
      "verdict": null,
      "comparableWith": "0123456789abcdef",
      "previous": { "value": 1310.2, "at": "2026-12-20T09:14:00.000Z" }
    }
  ],
  "skipped": [{ "id": "service-db", "title": "PostgreSQL (db)", "code": "not-reached", "message": "The benchmark ended before its turn." }],
  "stealPercent": 0.5,
  "udpErrors": 0,
  "internet": { "measured": false, "message": "…" },
  "cleanup": { "complete": true, "left": [] }
}
```

- `outcome`: `completed` (`reason` is `null`), `stopped` or `failed`. `reason.code`: `ids` (the run's
  id could not be recorded, so nothing was measured; `failed`), `memory`,
  `pressure`, `killed`, `disk`, `app`, `asked`, `folder`, `time`, `interrupted`, `nothing-measured`,
  `log-lost`.
- `value` is the middle one of `runs`; `low` and `high` are the lowest and the highest.
- `unit`: `per second`, `MB/s`, `Mbit/s`, `ms`, `µs` or `%`.
- `verdict` is `null` or `{ good, limit, source }`. **It is `null` for every figure today:** no official
  source gives a limit for any of them (research.md).
- `comparableWith`: two figures mean the same only when their `id` and this are equal. It changes with a
  tool's version or a test's settings, not with a new build of the same image.
- `previous`: the figure in the newest earlier report of this server that can be compared, from this
  computer's records and `--previous`; absent when there is none.
- `stealPercent`: the share of the CPU time the CPU tests asked for that the host gave to others while they ran;
  `null` when unknown. A host that doesn't report it reads as 0.
- `cleanup.left`: `files`, `containers`, `the run itself`. When it isn't empty, `--stop` tries again.

## `opscrew-benchmark-error`

```json
{
  "kind": "opscrew-benchmark-error",
  "error": {
    "code": "PHASE_PRECONDITION",
    "message": "…",
    "hint": "…",
    "running": { "what": "benchmark", "runId": "0123456789ab", "endsAt": "2026-12-24T12:10:00.000Z" }
  }
}
```

`running` is there when something else is at work on the server:

| `what` | Means | With |
|---|---|---|
| `benchmark` | Another benchmark, or the run asked for with `--fetch` isn't finished | `runId`, `endsAt` when known |
| `hold` | A restore, a rotation or a move of an app that isn't finished | `app` |
| `app-command` | A deploy or another command on an app; OpsCrew can't say which | `app` |
| `move` | A move of the app's service or server | `app` |

**A command that a benchmark refuses** (a snapshot, a restore, a drill, a rotation, a rollback, a move, a
reboot, start, stop and restart) ends with exit code 1 and `PHASE_PRECONDITION`; its message and hint name
the run's id and its planned end. The command in the hint is whole: it has the `--app`, `--env` and
`--server-name` that reach that benchmark. In event mode (096) its `result` line has the same `running` object. **A
deploy isn't refused:** it waits for the benchmark to end, up to its own time limit.

## `opscrew-benchmark-stop`

`{ "kind": "opscrew-benchmark-stop", "runId": "0123456789ab", "found": true, "cleanup": { "complete": true, "left": [] } }`

`runId` is `null` when no benchmark was at work. `found` is `false` when nothing of one was there. What a
stopped run measured until then comes from `--fetch <runId>`.

## In a workflow (041)

1. `opscrew --report opscrew-report.json benchmark --plan-only --json > plan.json`: the plan;
   `opscrew-report.json` has `status: "needs-approval"` and the hash in `plans[]` (`kind: "host-apply"`).
2. `opscrew benchmark --json --approve <hash> --run-id <the plan's runId> > report.json`, with the same
   `--for`, `--internet` and `--server-name`.
3. When that job was cut off: `opscrew benchmark --json --fetch <runId>` in another one.

With `--no-wait` step 2 ends once the run is at work, and step 3 gets the report after `latestEnd`.
`--previous` is refused there: compare when the report is read. A run that is already over when its start
is checked prints its `opscrew-benchmark-report` instead, with exit 1 unless it completed. When the server
doesn't confirm that the run is at work, after three tries, the command follows it to its end.

**One id, one run.** Every plan proposes a new `runId`. A job that is retried asks `--fetch <runId>` first and
starts only when that finds nothing: a start repeated with the id of a run that began is refused, from
any computer, and never removes that run's report. When a second job's start with the same id is cut off, its
cleanup leaves the first job's run alone. A server out of reach is `COMMAND_FAILED`, with exit code 2.

**The login.** On a server OpsCrew created, the benchmark logs in as the user `deploy` with the app's own
deploy key and the host key pinned at provisioning, and becomes root there through Docker, as OpsCrew's
other commands on such a server do. `opscrew secrets restore` restores that key and the server's address
from the recovery copy, so a workflow's run can use it. The runner must also reach the server over SSH:
with public SSH closed, or limited to addresses the runner doesn't have, only a runner inside can. On a
server of the user's own the login is the user's admin login, which stays on their computer: a workflow
has none, so show the terminal command there.

## In MCP

`opscrew_benchmark { serverName?, for?, internet? }` shows the plan's text in the approval dialog, runs it
after the user approves, and returns the report as text and as data. A run that didn't complete is an
error result with the report in it. Cancelling the call doesn't stop the run: the next call returns its
report.
