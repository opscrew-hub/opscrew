# Research: A second app on a shared server, set up from CI (095)

Sources: this repository only (ADR 0035 and its 2026-12-18 amendment, ADR 0036, features 030, 041
and 094, and the code named below). No outside source was needed: every question is about how
OpsCrew already works. GitHub's own behaviour (public artifacts, sealed secrets, dispatch inputs) is
as 041's `research.md` recorded it.

## R1. When the second app's key can be joined

**Today (030):** the second app's interview reads the first app's folder; its design logs in with
the first app's deploy key (`secondAppLogin` before `own.joined`) to read the server's size and
records; its provision applies the second-app host plan with that key, whose `deploy-key` step adds
the second app's key line; `recordJoined` then sets `own.joined`, and every later command uses the
second app's own key.

**Without the first app's key,** the second app can't read the server at all until its key is
authorized. So the join comes before the second app's design, not after it.

- **Decision:** the order is export (first) → interview with the facts (second) → join request
  (second) → join (first) → design, adapt, provision as today (second) → design and provision
  (first, for `target.sharedPorts`). The spec's FR-9504 and its first story say this order.
- **Rationale:** the second app's design reads the server's facts and other apps' records through a
  login; with its own key that login exists only after the join.
- **Rejected:** carrying the server's inspection in the facts file. Design would then fit the app
  against a stale picture, and provision would still need the login.

## R2. How the facts travel in CI

The facts hold the server's address, which OpsCrew never commits (constitution IV, ADR 0035). A
`report.json` is uploaded as an Actions artifact; on a public repository anyone signed in to GitHub
can download it, and `workflow_dispatch` inputs show in the run's page.

- **Decision:** in CI, the export seals the facts to the **second** repository's Actions public key
  (given as non-secret flags, as 041's `secrets_key_id`/`secrets_key` are) and puts the sealed box
  in `report.json`'s `secrets[]` as `OPSCREW_SHARED_SERVER`, with a new place
  `{ kind: "repository", repository: "<owner>/<repo>" }`. The dashboard writes it as that
  repository's secret. The second repository's `opscrew-cloud.yml` passes that one secret to the
  run as an environment variable; the interview's answer `$OPSCREW_SHARED_SERVER` reads it.
  Once read, the facts live in the second app's `.opscrew/server.json` (`own.shares.facts`), which
  041's recovery copy already keeps encrypted between runs.
- **From a terminal:** `--out <file>`, refused inside the first app's repository folder; the
  interview refuses a facts file inside the second app's repository folder. Neither is ever
  committed.
- **Rejected:** the facts in plain in the artifact or in a dispatch input (public on a public
  repository); sealing to an age recipient of the second app (it has none before its first run).

## R3. What the facts file holds

Design and provision of a second app use the first app's plan (`shares.first`): its edge, how it is
served, its web process, its memory, its name, and `hostDescription(plan)`. Retarget and the
Cloudflare move use the first app's folder and state as well.

- **Decision:** the facts hold `{ schemaVersion: 1, app, environment, plan, address, login: { host,
  port }, hostKey: { type, key } }`, where `plan` is the first app's whole `opscrew/plan.yaml` as
  parsed. `plan.yaml` is committed in the first app's repository and holds no secret, so nothing
  new leaks; design and provision then take a `FirstAppView` (the `FirstApp` without `paths` and
  `keyFile`) and need no other change.
- **Version skew:** the second app parses the plan with its own schema. A plan it can't parse
  refuses with "update OpsCrew in both repositories to the same release". Nothing was changed.
- **Commands that need the first app's folder** (moving a second app beside its first app with
  `retarget`, the Cloudflare move, `env add` of a second app's environment on the shared server)
  refuse with a facts reference: "this needs the first app's folder on this computer". They are
  out of 095's scope (spec: Out), and the refusal changes nothing.

## R4. The login with a facts reference

`secondAppLogin` already has the joined branch: the app's own key and its own pinned host key, and
the first app's folder unread.

- **Decision:** with a facts reference, the interview records `own` as
  `{ host, port, hostKey, user: "deploy", keyPath: <own deploy key>, shares: { facts }, joined:
  true }` and pins the facts' host key in the second app's `known_hosts`. Every later command takes
  the existing joined branch. A login refused because the key is not authorized yet stops with
  "the first app's project hasn't joined this app: run `opscrew shares join` there with this app's
  request (`opscrew shares request`)". Nothing was changed.
- **Changed host key:** the existing stop, worded for the facts ("export the facts again from the
  first app").
- **Rationale:** the smallest change: no new login path, the folder route untouched (FR-9510).

## R5. The join plan

The second app's host plan already changes only its own key lines (`secondAppKeyStep`: the other
lines of the deploy user's `authorized_keys` pinned by their SHA-256, run as the login).

- **Decision:** `planJoin(facts, request, firstApp)` in `@opscrew/connector-ssh-host` returns a host
  plan with the new purpose `join` and one step, `deploy-key`, built by `secondAppKeyStep` with the
  request's key line; `drop` is the request's key plus the key of the app's record on the server,
  if one exists (the same app joined again with another key: the old line goes). The first app's
  login inspects the server as the second app's does (deploy, root through Docker in the pinned
  image), so it reads the records.
- **Refusals (blocked findings, before any change):** the request's app is the first app itself or
  another app on the server (a record with that name and another repository); the request names
  another first app or environment than the one planning it; the key is not an `ssh-ed25519` key
  (the only kind OpsCrew makes). `PublicKeyLineSchema` already refuses options such as `command=`
  (a line must start with the key's type). The request's comment is dropped: the line written is
  `ssh-ed25519 <key> opscrew-join <app>`, so no text from the request reaches the server.
- **Summary:** names the second app, its repository and its key's SHA-256 fingerprint, and says D7's
  disclosure: "This key can run Docker on the server, so it can reach the data of every app there,
  this app's included."
- **Approval:** the host plan's hash, as every host plan (constitution I). In CI, `--plan-only`
  then `--approve <hash>` (041), the hash typed by a person in the dispatch's `hash` input.

## R6. A join between the join and the second app's provision

The first app's own `deploy-key` step writes exactly the deploy keys of the apps with records on
the server. A joined key has no record until the second app provisions.

- **Decision:** accepted and documented. If the first app provisions in between, its plan shows the
  joined key removed (its summary already says "any other key stops working"); the second app's
  next command then stops with R4's "not joined" message, and the join runs again. It fails closed.
- **Rejected:** a placeholder record written by the join. Other apps' checks read records for
  memory, hostnames and ports, and a half record would need a new kind in each of them.

## R7. The join request in CI

The request holds the second app's name, environment, repository and public key: nothing secret,
and no address.

- **Decision:** `report.json` gets an optional `joinRequest` field; the dashboard passes it to the
  first repository's run as `--request <json>` in `args`. From a terminal, `--out <file>` and
  `--request <file>`.
- **Privacy note:** the second repository's name shows in the first repository's run page. Both
  repositories are the same user's; the name is needed so the person approving sees which
  repository gets the key. Recorded, not hidden.
