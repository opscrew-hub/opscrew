# Contract: `opscrew shares` commands and their CI runs (095)

**Audience:** the CLI (`packages/cli`), and the hosted dashboard, which dispatches 041's
`opscrew-cloud.yml` runs and carries files between two repositories.

Every command takes `--app <key>` and `--env <name>` as every OpsCrew command does, writes its
`report.json` with `--report <file>` (041), and refuses before any change with a message that ends
"Nothing was changed." and a hint saying what to do next.

## `opscrew shares export` (the first app's project; read-only)

| Flag | Terminal | CI (`OPSCREW_ACTIONS_RUN=1`) |
|---|---|---|
| `--out <file>` | Required. Refused inside the repository folder. | Refused. |
| `--seal-for <owner/repo>` | Refused. | Required: the second app's repository. |
| `--seal-key-id <id>`, `--seal-key <base64>` | Refused. | Required: that repository's Actions public key (non-secret). |

Report: `status: "ok"`; in CI `secrets[]` holds one entry `{ name: "OPSCREW_SHARED_SERVER", keyId,
encryptedValue, place: { kind: "repository", repository: "<owner/repo>" } }`. `nextSteps`: "Give
the facts to the second app's project, then run `opscrew interview` there and answer the server
question with them."

Refusals: today's first-app checks (spec edge cases), no address or pinned host key on this
computer, a missing or extra flag for the route.

## `opscrew interview` (the second app's project), `server.shares` answer

- A folder: today's route, unchanged.
- A file: the facts, refused inside the repository folder.
- `$OPSCREW_SHARED_SERVER`: the facts from that environment variable (the dashboard's run passes the
  repository's secret of that name).

## `opscrew shares request` (the second app's project; local state only)

| Flag | Meaning |
|---|---|
| `--out <file>` | Optional: write the request there; without it, print it. |

Makes the app's deploy key when it has none (kept as its other state, 041's recovery copy in CI).
Report: `joinRequest` (data-model.md), `nextSteps`: "Run `opscrew shares join` in the project of
"<first app>" with this request, then approve its plan."

Refusals: the app does not share another app's server (no `own.shares`).

## `opscrew shares join` (the first app's project; changes the server)

| Flag | Meaning |
|---|---|
| `--request <file or JSON>` | Required. A value starting with `{` is read as the request itself (CI's `args`). |
| `--plan-only` | Plan, print the summary and hash, stop (041 run 1). |
| `--approve <hash>` | Apply only this plan (041 run 2; the dispatch's `hash` input, typed by a person). |

Report: run 1 `status: "needs-approval"` with one `plans[]` entry (`kind: "host"`, its title naming
the second app, details with its repository, key fingerprint and D7's disclosure, `planHash`); run 2
`status: "ok"`, `nextSteps`: "Run `opscrew design` and `opscrew provision` in the second app's
project."

Refusals: research R5's findings; a hash that is not this plan's (nothing applied).

## What the dashboard does (not built in the core)

1. Dispatch `shares export` in the first repository with the second repository's public key; on
   `ok`, write the `secrets[]` entry into the second repository.
2. Dispatch `interview` in the second repository with `server.shares: $OPSCREW_SHARED_SERVER` and the
   secret passed as that environment variable; then `shares request`.
3. Dispatch `shares join --request '<joinRequest JSON>' --plan-only` in the first repository; show
   the plan; dispatch the apply with the hash the person types.
4. Dispatch design, adapt, provision in the second repository; then design and provision in the
   first.
