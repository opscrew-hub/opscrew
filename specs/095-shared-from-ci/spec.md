# Specification: A second app on a shared server, set up from CI (095)

**Issue:** [#438](https://github.com/opscrew-hub/opscrew/issues/438) · **Roadmap:** "Game server
follow-ups", `095` · **Requested by:** the lead of OpsCrew's hosted dashboard, approved by the
founder (2026-12-18) · **Approval:** recorded in ADR 0035's amendment of 2026-12-18 · **Target:**
0.2.18 · **Builds on:** 041 (OpsCrew in the user's GitHub Actions), 094 (`target.sharedPorts`)

## Why

ADR 0035 lets a second app run on the server OpsCrew created for a first app. Today only a terminal
can set it up. The second app's design and provision read the first app's plan, server address,
pinned host key and deploy login from the first app's repository folder and OpsCrew home on the
same computer (D2).

A user who deploys only through GitHub Actions (041) has no such computer. They can't add a second
app, a second game (094) included, without first rebuilding the first app's OpsCrew home on a
computer.

**What OpsCrew already has:**
- **The first app's key is needed once.** It authorizes the second app's own deploy key. From then
  on the second app logs in with its own key and never reads the first app's folder
  (`secondAppLogin`, "joined").
- **Each change is two runs (041).** A plan run writes the plan's hash into `report.json`; an apply
  run takes that hash and refuses if the plan changed.
- **Records live on the server.** A second app's record (`/etc/opscrew/apps`) is what the first
  app's design reads for `target.sharedPorts` (094).

## Scope

**In:**
- **The server's facts, exported by the first app.** A read-only command in the first app's
  project writes a facts file: the server's address, its pinned host key, and the first app's
  description as the second app needs it.
- **A join request, from the second app.** The second app's interview and design read the facts
  file instead of the first app's folder. They make the second app's own deploy key and write a
  join request: its name, environment, repository and the public half of its key.
- **The join, approved in the first app's project.** The first app plans the host step that
  authorizes that key (ADR 0035 D3's key line) and applies it only with the plan's hash, typed in
  by a person when they start the run.
- **The second app's provision with its own key,** pinned to the host key from the facts file.
- **Both routes:** each step runs the same from a terminal or a GitHub Actions run (041). From a
  terminal, a user can now also set up a second app without the first app's folder.

**Out:**
- The first app's deploy key anywhere outside its own project and its CI secrets.
- Any standing approval, and any change to the server agent (ADR 0036), which stays read-only.
- The dashboard's own workflow and screens: the core gives commands, files and reports (041's
  split).
- A second app on a server the user owns (not one OpsCrew created): unchanged.

## User Scenarios & Testing

### User Story 1: A second game added from CI alone (Priority: P1)

A user's first game runs on a server OpsCrew created; they deploy only through GitHub Actions.
They add a second game in another repository without any computer of their own.

**Why this priority:** this is the whole feature. Without it, Actions-only users can't share a
server at all.

**Independent test:** with fakes for GitHub, the server and the provider, run the steps (the first
app's export, the second app's interview and join request, the first app's join plan and approval,
the second app's design and provision, the first app's design and provision) in two separate project folders that
share no OpsCrew home. Both apps end up recorded and running, and the first app's key was never
read in the second project.

**Acceptance scenarios:**
1. **Given** a provisioned first app, **when** its export runs, **then** the facts file holds the
   server's address, the host key exactly as the first app pins it, and the first app's
   description, and no secret.
2. **Given** the facts file in the second project, **when** the second app's interview and
   join request run, **then** they read nothing of the first app's folder or OpsCrew home, and the
   join request holds only the second app's name, environment, repository and public key.
3. **Given** the join request in the first project, **when** the join plan runs, **then** its
   summary names the second app, its repository and its key's fingerprint, and its report holds the
   plan's hash; **when** the apply run gets that hash, **then** it adds that key line only; **when**
   it gets another hash, **then** it changes nothing.
4. **Given** the join applied, **when** the second app provisions, **then** it logs in with its own
   key only, refuses a server whose host key differs from the facts file's, and installs itself as
   today's second apps do.
5. **Given** a second game installed, **when** the first app's design and provision run, **then**
   `target.sharedPorts` takes its ports, as from a terminal (094).

### User Story 2: The same steps from a terminal, without the first app's folder (Priority: P2)

A user who has only the second app's repository on their computer, and the facts file, sets up the
second app from their terminal. The first app's join runs where its key lives (its CI or another
computer).

**Why this priority:** the same files and commands serve both routes, so the terminal gets this for
free and stays the fallback.

**Independent test:** the same steps, each run as a terminal command instead of a CI run.

**Acceptance scenarios:**
1. **Given** only the facts file, **when** the second app's interview runs in a terminal, **then**
   it takes the facts file in place of the first app's folder.
2. **Given** the first app's folder is on this computer, **when** the interview runs as today,
   **then** nothing changes: the existing route (`server.shares` with the folder) behaves byte for
   byte as before.

### User Story 3: Removing the second app (Priority: P3)

**Acceptance scenarios:**
1. **Given** a second app joined from CI, **when** its destroy runs, **then** it removes its own
   key line, folders and record with its own key, as today (ADR 0035 D5), and the first app's next
   design drops its ports.

### Edge Cases

- **A stale facts file:** the server was replaced or its host key changed since the export. The
  second app's login refuses, changes nothing and says to export the facts again from the first
  app.
- **A join request for another server:** the request names a first app or environment that isn't
  the one planning it. The join plan refuses before any change.
- **A tampered join request:** the person sees the second app's repository and key fingerprint in
  the plan before typing its hash. A request changed after the plan run changes the hash, so the
  apply refuses.
- **The same second app twice:** a join request for an app already joined with the same key plans
  no change; with another key, the plan shows the key replaced, and the old line goes.
- **The first app can't take a second app** (D6's refusals: a preview environment, public SSH
  closed, a private network, a move in progress): the export refuses with today's reason, and
  nothing is written.
- **A public repository:** the facts file holds the server's address, which OpsCrew never commits.
  The file never goes into a commit or a pull request.

## Requirements

### Functional requirements

- **FR-9501 Export.** A read-only command in the first app's project writes the facts file. It
  holds the server's address, its host key as the first app's state pins it, the first app's name
  and environment, and the description the host adapter reads (`hostDescription`: hostnames,
  access, memory). It refuses, changing nothing, where today's first-app checks refuse.
- **FR-9502 No secret, never committed.** The facts file and the join request hold no secret; a
  test checks each against every secret the fixture project holds. Neither is ever written to a
  file Git tracks or to a pull request: in CI they travel as the run's output (`report.json`) and
  come in as an input, and the address stays out of every committed file, as today.
- **FR-9503 The second app reads the facts.** Its interview takes the facts file in place of the
  first app's folder (`server.shares` names one or the other), and its design and provision read
  nothing of the first app's folder or OpsCrew home.
- **FR-9504 Join request.** After its interview took the facts, the second app makes its own deploy
  key, kept as its other state is (041), and writes a join request: its name, environment,
  repository and public key. Its design and provision come after the join, since they read the
  server with that key (research R1).
- **FR-9505 Join plan.** The first app plans the host step that adds exactly that key line and
  nothing else. The summary names the second app, its repository and the key's fingerprint, and
  says plainly (D7) that the second app's deploy key can reach the first app's data through Docker.
- **FR-9506 Person-typed approval.** The join applies only with the plan's hash given at the
  apply: from a terminal, the usual approval; in CI, the hash a person typed in when starting the
  run. CI never takes a hash from its own earlier output by itself, and nothing is approved
  standing.
- **FR-9507 Pinned host key.** The second app pins the host key from the facts file and refuses a
  server that presents another, changing nothing.
- **FR-9508 Own key only.** The second app's runs never read, receive or hold the first app's key.
- **FR-9509 Ports afterwards.** The first app's design and provision take a joined second game's
  record into `target.sharedPorts` from CI as from a terminal (094).
- **FR-9510 Terminal route unchanged.** With the first app's folder on the computer, every command
  behaves byte for byte as before.
- **FR-9511 Reports.** Each new command writes its versioned `report.json` (041), with what the
  user must do next: export → "give this to the second app's project", join request → "plan the
  join in the first app's project", join → "provision the second app".
- **FR-9512 Plain English.** Every refusal says what to do next and ends "Nothing was changed."

### Key entities

- **Server facts:** address, pinned host key, first app's name, environment and host description.
  Not secret, but private.
- **Join request:** the second app's name, environment, repository and public deploy key.
- **Join plan:** the first app's host plan adding one key line, bound to its hash.

## Success Criteria

- **SC-1:** a second app is set up on a shared server with no computer holding the first app's
  folder or OpsCrew home: all the steps pass in two isolated project folders.
- **SC-2:** no secret appears in the facts file, the join request or any report (tested against
  every fixture secret).
- **SC-3:** the first app's key is read only in the first app's project (tested by a fake that
  fails any other read).
- **SC-4:** a join applied with a hash nobody typed, or a changed request, changes nothing (tested).
- **SC-5:** every existing shares test passes unchanged (the terminal route).

## Assumptions

- 041's state handling (keys kept encrypted in the repository or GitHub secrets) and its two-run
  approval apply to the new commands as to the others.
- The dashboard (or the user) carries the facts file and the join request between the two
  repositories' runs. The core only writes and reads them.
- 094 lands first: `target.sharedPorts` and its records exist.
