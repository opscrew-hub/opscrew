# Data model: A second app on a shared server, set up from CI (095)

## Server facts (`SharedServerFactsSchema`, agents `shares/facts.ts`)

Written by `opscrew shares export` in the first app's project; read by the second app's interview.
Not secret, but private: never committed, never in a plain report.

| Field | Type | Rule |
|---|---|---|
| `schemaVersion` | `1` | Another value refuses: "update OpsCrew in both repositories". |
| `kind` | `"opscrew-shared-server"` | Tells a facts file from a folder or another JSON file. |
| `app` | app key or absent | The first app's key in its repository (absent: its first app). |
| `environment` | environment name | The first app's environment. |
| `plan` | `DeployPlan` | The first app's `opscrew/plan.yaml` as parsed; a cloud target, not itself a second app, no previews, not mid-move (the export's and the reader's checks). |
| `address` | `{ ipv4, ipv6? }` | The server's public addresses (`ServerAddress`). |
| `login` | `{ host, port }` | Where the deploy login reaches the server. |
| `hostKey` | `{ type, key }` | The server's host key exactly as the first app pinned it; the fingerprint is computed, never trusted from the file. |

Strict object: an unknown field refuses. No key file path, no token, no secret value.

## Facts reference (`own.shares`, agents `shared/server-record.ts`)

`own.shares` is either today's folder reference `{ root, app?, environment }` or
`{ facts: <server facts> }`. With `facts`:
- `own.user` is `deploy`, `own.keyPath` the second app's own deploy key, `own.host`/`own.port` the
  facts' `login`, `own.hostKey` the facts' fingerprint, and `own.joined` is `true` (required).
- The facts' host key is pinned in the second app's `known_hosts` under `login`.

## Join request (`JoinRequestSchema`, agents `shares/request.ts`)

Written by `opscrew shares request` in the second app's project; read by `opscrew shares join` in
the first app's project. Not secret, no address.

| Field | Type | Rule |
|---|---|---|
| `schemaVersion` | `1` | |
| `kind` | `"opscrew-join-request"` | |
| `app` | app name | The second app's name (`plan.app.name` or, before design, the name the interview chose). |
| `environment` | environment name | The second app's environment. |
| `repository` | `owner/repo` | Shown in the join plan; the second app's record later names it too. |
| `publicKey` | `ssh-ed25519 <base64>` | The second app's deploy key, type and key only (the comment is dropped). |
| `first` | `{ app?, environment, name }` | The first app it asks to join; the join refuses another. |

## Join plan (`HostPlan`, `purpose: "join"`, connector-ssh-host)

One step, `deploy-key` (`secondAppKeyStep`): `keys` the line `ssh-ed25519 <key> opscrew-join
<app>`, `drop` the request's key and the key of the app's existing record, `others` the SHA-256 of
every other line as inspected, `runAs: "login"`. Findings as research R5. Hashed and approved as
every host plan.

## Report fields (`@opscrew/contracts` `RunReport`, `@opscrew/core` `RunReportSchema`)

- `secrets[].place` gains `{ kind: "repository"; repository: string }` (`owner/repo`): a sealed
  secret for another repository of the user's, written there by the dashboard when `status` is
  `ok`. Only `opscrew shares export` uses it.
- `joinRequest?`: the join request above, as written by `opscrew shares request`.

Both optional; `schemaVersion` stays `1`.
