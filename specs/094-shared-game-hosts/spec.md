# Specification: Several native LinuxGSM game servers on one machine (094)

**Issue:** opened by the lead from this spec · **Roadmap:** "Game server follow-ups", `094` ·
**Requested by:** the lead of OpsCrew's hosted dashboard, relayed by the founder (2026-12-17) ·
**Approval:** the ADR 0043 amendment needs the founder (plan.md, F1) · **Target:** 0.2.18

## Why

Since feature 082, OpsCrew runs a game natively with LinuxGSM, but only one per server.
- **What's refused today.** A second native game is refused next to an app OpsCrew created a server
  for. On the user's own server, the claim rules refuse two games without domains.
- **What owners do.** They often run two or three small game servers on one machine. Today each
  needs its own server, at its own monthly price.

**What OpsCrew already has:**
- **Each game is its own instance.** A native game already gets its own Linux user, folder,
  LinuxGSM installation, units, helpers and bounds, so two games share no files (research.md R5).
- **One port to move.** Most games' default ports collide. OpsCrew must move the second game's
  ports and open them in every firewall.
- **One check to add.** OpsCrew must refuse a server too small for all its games.

## Scope

**In:**
- A native game as the second app on a server OpsCrew created for a first app (ADR 0035), and a
  native game first app that other apps join.
- Several native games on the user's own server, each its own app.
- **Ports:**
  - the plan names each of the game's ports and where it is set;
  - design picks one offset that moves them all onto free ports;
  - the host step writes them into the game's LinuxGSM config or config file;
  - every firewall opens them: ufw, the server's own firewall and the cloud firewall.
- **Capacity:** the games' memory and disk, refused with the size that would fit.
- **Isolation:**
  - removal touches one game only;
  - each game keeps its own pre-update backup;
  - the standing approval stays per game;
  - the origin-IP rule stays.
- **Fixes this needs:**
  - ufw on servers OpsCrew created opens a native game's ports (likely an 082 bug, plan.md Q4);
  - a second app's ports reach the cloud firewall;
  - a teardown closes the app's own ports.

**Out:**
- The hosted dashboard's side. It builds its own screens separately.
- Several games in one Linux user (LinuxGSM's `./gameserver-2` method, research.md R2).
- **Moving and resizing:**
  - moving a native game beside another app with `opscrew retarget` (refused, "Later");
  - resizing the server from the second app's folder (the first app's folder resizes it).
- **Ports beyond the offset:**
  - ports the owner picks one by one;
  - moving the ports of a game that is already installed (design keeps them, plan.md D3);
  - `opscrew game migrate` (feature 092) with a `portOffset`: a native game can't move to a server
    that it shares, where an offset is set, so it is refused there (`shared-native-destination`).
- **Other limits:**
  - processor accounting across games (`cpuQuotaPercent` stays per game);
  - a web app joining a server whose first app has no web (refused).

## User Scenarios & Testing

### User Story 1 - A second game on a server OpsCrew created (Priority: P1)

An owner runs a Valheim server on a server OpsCrew created. They add a second Valheim world as a
second app, with `target.shares` naming the first.

**Acceptance:**
1. **Given** the first game uses 2456/udp and 2457/udp, **when** the second app runs `opscrew
   design`, **then** its plan gets `portOffset: 10`, `app.publicPorts` 2466/udp and 2467/udp, and
   the summary says so.
2. **When** the second app runs `opscrew provision`, **then** one hash-approved host plan:
   - creates the second game's user, folder and LinuxGSM installation;
   - writes `port="2466"` into its instance config;
   - opens 2466/udp and 2467/udp in ufw, tagged with its name.

   It ends with the next step: open the ports in the cloud firewall from the first app's folder.
3. **When** the first app then runs `opscrew design` and `opscrew provision`, **then** its plan's
   `target.sharedPorts` lists the second game's ports, and the cloud firewall opens them.
4. **Given** the first app's plan doesn't list them yet, **when** the first app runs `opscrew
   provision`, **then** it refuses before any change and names the second game and its ports.

### User Story 2 - Several games on the user's own server (Priority: P1)

An owner adds a second native game to their own server, where a first one already runs.

**Acceptance:**
1. Neither game has a domain, and the claim isn't refused for it: neither serves the web.
2. The second game's ports move by the offset, and ufw opens them.
3. Each game's record lists its own ports, memory and `web: false`.

### User Story 3 - Ports move only when the defaults are taken (Priority: P1)

**Acceptance:**
1. **Given** a free server, **then** the game keeps its defaults (`portOffset: 0`).
2. **Given** a default port is held by another game, a container, a listener (on the loopback
   address too), SSH, WireGuard or an add-on, **then** design picks the smallest multiple of 10,
   up to 1000, that frees every one of the game's ports, its loopback-only ports included.
3. **Given** the game is installed, **when** design runs again, **then** it keeps the offset. If one
   of its ports is now taken, design refuses and names who holds it.
4. **Given** no offset up to 1000 frees every port, **then** design refuses and names the holders.

### User Story 4 - A server too small is refused with a size that fits (Priority: P1)

**Acceptance:**
1. **Given** the games' memory, the system's reserve and the agents don't fit the server's memory,
   **then** design and provision refuse before any change.
   - On a server OpsCrew created, the message names the cheapest size of the first app's provider
     there that holds them all, with its memory, its disk and its monthly price. It says the first
     app's folder changes the size.
   - On the user's own server, it names the memory and the free disk needed.
2. **Given** the free disk is under the game's `diskGb` plus 10 GB, **then** the same refusal names
   the disk.

### User Story 5 - One game's removal, update or backup never touches another (Priority: P1)

**Acceptance:**
1. `opscrew destroy` of one game removes only its own:
   - user, folder, units, helpers and sudoers file;
   - bounds, credentials, backups and install marker;
   - ufw rules and record.
2. An update of one game takes the world backup into its own folder, within its own limits.
3. One game's agent reads only its own bounds. A request never names an app.
4. Removing the first app's server while a second game runs is refused, as for any second app
   today.

### User Story 6 - A public game never sits on an edge-protected web app's address (Priority: P1)

**Acceptance:**
1. A native game with public ports is refused next to an app behind Cloudflare's proxy or a
   tunnel. This holds both as a second app and on the user's own server.
2. An app behind the proxy or a tunnel is refused next to a public game.

### User Story 7 - Existing plans keep working (Priority: P1)

**Acceptance:**
1. Every existing plan and declared app parses to the same value.
2. A plan without `linuxgsm.ports` renders its steps and hashes as before. Two changes are listed
   in the changelog:
   - ufw on servers OpsCrew created, for native games with public ports (Q4);
   - the memory counted for native games that set `linuxgsm.memoryMb` (Q6).

### Edge Cases

- **Two games with the same script** (two Valheim worlds). Separate users mean separate tmux
  sessions, configs and SteamCMD copies (research.md R2, R5).
- **A port derived from another one** (Valheim's query port is the game port plus 1). It is listed
  with `set: "derived"`. OpsCrew writes nothing for it, checks it is free and opens it.
- **A port with two settings** (Arma Reforger's `bindPort` and `publicPort`). One entry with two
  targets.
- **`secrets-<script>.cfg` sets a managed port variable.** It loads last and would win, so the step
  is blocked. The finding names the file and the variable, never a value.
- **The game's config file is missing after install,** or the field is missing. The step is
  blocked and names the file and the pointer.
- **A port below 1024.** Refused: the game user can't bind it.
- **An old record of a native game, written before `web` existed.** It reads as a web app. The
  finding says to run that app's `opscrew provision` again.
- **The first app's server can't be reached from its design.** `sharedPorts` keeps its previous
  value, and design says so. Provision then refuses or warns, as FR-9427 says.
- **A second game's ports change** (a new plan before install). Its own old ufw rules go. Other
  games' rules stay.
- **The first app is a native game without web, and a web app wants to join.** Refused: neither the
  cloud firewall nor ufw opens 80 and 443 there.
- **Both games update at once.** Each runs its own SteamCMD in its own home. Each backup checks the
  shared disk's free space against its own `minFreeDiskMb`.

## Requirements

### The plan (shared: `packages/plan-schema`)

- **FR-9401:** `gameServer.linuxgsm.ports`, optional, 1 to 16 entries.
  - **Each entry:**
    - `name` matches `^[a-z][a-z0-9-]{0,31}$`, unique;
    - `protocol` is `tcp` or `udp`;
    - `default` is a port;
    - `public` is a boolean, default `true`;
    - `set` is `"derived"` (the game derives it from another entry, and OpsCrew writes nothing),
      `"agent"` (091's RCON sync writes it, only with `agent.rcon` on the same moved port; plan.md
      Q9), or 1 to 4 targets.
  - **A target is one of:**
    - `{ lgsm: <variable> }`, the variable matching `^(?:[a-z][a-z0-9]{0,30})?port$` (Valheim's is `port` alone);
    - `{ file, format, pointer }`, with feature 089's formats, extension check and pointer rules.
      The path is relative to `serverfiles`. It goes through no folder named `lgsm` or
      `config-lgsm` and names no `secrets-*` file. Port-named fields are allowed here.
  - **Across entries:**
    - at least one entry has targets;
    - no two entries share a port and protocol;
    - no two targets name the same variable or the same file and pointer.
- **FR-9402:** `gameServer.linuxgsm.portOffset`, an integer from 0 to 1000, only with `ports`.
  Every entry's `default + portOffset` lies in 1024 to 65535.
- **FR-9403:** With `ports` set:
  - the public entries' moved ports are exactly the native game's `app.publicPorts`, with the same
    protocols;
  - a non-public entry is never in `app.publicPorts`;
  - `agent.query.port` (090), when set, is a moved `udp` entry's port;
  - `agent.rcon.port` (091), when set, is a moved entry's port (plan.md Q9).
- **FR-9404:** `gameServer.linuxgsm.diskGb`, an integer from 1 to 4096: the disk the game's
  installation and worlds need.
- **FR-9405:** `runtime: linuxgsm` with `target.shares` parses when `linuxgsm.memoryMb`,
  `linuxgsm.diskGb` and `linuxgsm.ports` are set. Without them it is refused, and the message names
  the missing fields.
- **FR-9406:** `target.sharedPorts`, only on a server OpsCrew creates:
  - up to 128 entries `{ app, port, protocol }`, each `app` an app name;
  - no two entries share a port and protocol;
  - none is one of the plan's own public ports, 22/tcp, 80/tcp, 443/tcp or 443/udp.
- **FR-9407:** `serverPublicPortsOf(plan)` is exported: `allPublicPortsOf(plan)` plus
  `target.sharedPorts`.
- **FR-9408:** A declared app's game accepts `linuxgsm.ports` and `linuxgsm.diskGb`. It never
  accepts `portOffset` or `target.sharedPorts`: those are design's.
- **FR-9409:** A `writableConfigs` grant (089) never names a field or file key that a `ports` target
  writes.

### Ports: design (`packages/agents`)

- **FR-9410:** For a native game with `ports`, design picks the offset. A port is taken when any of
  these holds it:
  - SSH, or OpsCrew's web ports;
  - a listener on any address, the loopback address included, other than this game's own;
  - another record's public ports;
  - the first app's ports, from its plan;
  - WireGuard, or an add-on;
  - a Docker publication.
- **FR-9411:** A game not yet installed gets the smallest multiple of 10, from 0 to 1000, for
  which every entry's port is free. An installed game keeps its offset. When one of its ports is
  now held by something else, design refuses and names the holder.
- **FR-9412:** When no offset up to 1000 works, design refuses and names every holder.
- **FR-9413:** Design writes the moved ports into `app.publicPorts`, `agent.query.port` and
  `agent.rcon.port`, along with `portOffset`. The summary lists the game's ports and the offset.

### Ports and firewalls on the server (`packages/connectors/ssh-host`)

- **FR-9414:** With `ports` set, the `linuxgsm` step writes every entry that has targets, as the
  game user, while the game is stopped.
  - **LinuxGSM variables** go in one managed block at the end of
    `lgsm/config-lgsm/<script>/<script>.cfg`.
  - **File targets** go through the ports helper, which uses feature 089's adapters and keeps every
    other byte.
  - **Inspection** reports which values differ.
  - **A step that changes a value** stops the game, writes, and starts it again. Its title says the
    game restarts.
- **FR-9415:** The step is blocked when `secrets-<script>.cfg` assigns a managed variable, or when
  a file target or its field is missing. The finding names the file and the variable or pointer,
  never a value.
- **FR-9416:** On a server OpsCrew created, the `linuxgsm` step's parameters carry the game's public
  ports.
  - It allows each one in ufw with the comment `opscrew-game-port <app>`.
  - It removes rules with its own comment that the plan no longer lists.
  - It never touches another comment.
  - This holds for a first game and for a second game.
- **FR-9417:** Removing a game (`opscrew destroy`, `--undo-host`) removes its own ports from ufw.
  - On a server OpsCrew created: the rules with its own comment.
  - On the user's own server: its `opscrew-public-port` rules that no other active record lists.
- **FR-9418:** A second app's teardown removes its native game through its login's Docker root.
- **FR-9419:** On the user's own server, the ufw step removes a stale `opscrew-public-port` rule
  when no other active record lists that port, also while other apps share the server.
- **FR-9420:** App records gain `web: false` for an app with no web. A record without `web` reads
  as a web app. The no-domain findings skip a claim with no web and a record with `web: false`.
  The finding for an old native-game record says to provision that app again.
- **FR-9421:** A second app's claim carries its public ports and its LinuxGSM ports. They're
  checked against the first app's ports and every record's.
- **FR-9422:** The first app's description gains its ports (public and LinuxGSM) and whether it
  serves the web.
- **FR-9423:** A second app with web is refused on a server whose first app has no web.
- **FR-9424:** The access-mode rule keeps refusing a public game next to an app behind the proxy or
  a tunnel, on both paths.

### Firewalls in the first app's plan (`packages/iac-templates`, `packages/agents`)

- **FR-9425:** The cloud firewall and the server's own firewall use `serverPublicPortsOf(plan)`. A
  plan without `sharedPorts` renders byte for byte as before.
- **FR-9426:** The first app's design reads the records (`otherAppsOnServer`) and writes
  `target.sharedPorts` from every active second app's public ports. When the server can't be
  reached, it keeps the previous list and says so.
- **FR-9427:** The first app's provision refuses before any infrastructure change when an active
  record's public port is missing from `sharedPorts`.
  - The message names the app and its ports, and the command to run.
  - When the server can't be reached, it refuses unless `--skip-other-apps-check`, but only when
    the plan lists ports in `sharedPorts` and the app was deployed before
    (`deployment.firstDeployAt`). Otherwise it warns and goes on (amended 2026-12-23), since a refusal
    would block an ordinary app's provision, one that continues a first provision that stopped,
    and one that opens SSH again. The ports the plan lists stay open. A `plan.yaml` from before
    another app joined closes that app's ports, so the warning names each public port the
    infrastructure plan removes, before the approval.
  - It also refuses when an active record's port is one of the first app's own ports, naming the
    app and the port; so does design.
- **FR-9428:** A second app's provision ends with the next step: `opscrew design`, then `opscrew
  provision`, in the first app's folder, naming the ports. Until the first app's plan lists them,
  the second app's `opscrew status` says its ports aren't open in the cloud firewall yet.

### Capacity (`packages/agents`)

- **FR-9430:** A native game's memory is `linuxgsm.memoryMb`, plus 64 MB with its agent. Its record
  stores that figure. A game without `memoryMb`, alone on its server, is counted as today.
- **FR-9431:** Design and provision refuse a game when the server's memory can't hold:
  - all the apps' memory;
  - the system's reserve;
  - the edge, counted only when an app there serves the web.
- **FR-9432:** They refuse when the free disk is under `diskGb` plus 10 GB, except for a game that is
  installed there already.
- **FR-9433:** The refusal names what fits.
  - On a server OpsCrew created: the cheapest size of the first app's provider at its location
    that holds every app (memory, disk, monthly price), and the first app's folder as the place to
    change it.
  - On the user's own server: the memory and the free disk needed.
- **FR-9434:** `diskGb` adds to the disk sizing asks for when a game gets its own server.

### Design, provision and other commands (`packages/agents`)

- **FR-9435:** Design accepts a native game with `shares`, and a native first app. The summary
  names:
  - the other apps on the server;
  - this game's ports and offset;
  - its memory and disk;
  - the reach across games: one line, plan.md "Security model".
- **FR-9436:** Provision installs a second native game through the second app's login with Docker
  root, as on a first server OpsCrew created.
- **FR-9437:** `opscrew retarget` refuses to move a native game beside another app. The message
  says to provision it as a second app instead.
- **FR-9438:** `gameServerBoundsDisclosure` and the bounds manifest's shape don't change.

### Isolation, SecOps and the approval

- **FR-9440:** Each game's host steps name only its own user, home, units, helpers and sudoers
  file. The same holds for its bounds, credentials, backups, install marker and ufw rules. Removing
  one game removes nothing of another's.
- **FR-9441:** Each game's pre-update world backup goes into its own home, within its own limits.
- **FR-9442:** The standing approval stays per app and environment. Each agent reads only its own
  bounds.
- **FR-9443:** The policy `game-server-linuxgsm-single-app` changes:
  - it no longer refuses `target.shares`;
  - an error rule refuses a shared native game without `memoryMb`, `diskGb` and `ports`;
  - an error rule refuses a `writableConfigs` grant on a `ports` target.
- **FR-9444:** The ADR 0043 amendment (plan.md, F1) is confirmed by the founder and recorded before
  any code of this feature merges. The lead records the ADR 0035 amendment.

### The guide and the order

- **FR-9450:** `docs/guide/game-server-agent.md` gets a section, "Several games on one server".
  `shared-server.md`, `several-apps.md` and `public-ports.md` say what changes.
- **FR-9451:** The feature ships whole in 0.2.18. No release is cut between the schema's merge and
  the feature's.

## Success Criteria

- **SC-9401:** Two Valheim worlds run on one server OpsCrew created: the first on 2456 and 2457, the
  second on 2466 and 2467. Both answer from outside (the founder's live check, F2).
- **SC-9402:** Every existing plan renders byte for byte as before. The exceptions are the two
  listed in User Story 7, each named in the changelog.
- **SC-9403:** With two games on a fake host, destroying one leaves every file, unit, sudoers file,
  ufw rule and record of the other.
- **SC-9404:** A server too small is refused before any change, with a size that fits.
- **SC-9405:** No secret appears in a plan, finding, summary, audit entry, log line or fixture.
- **SC-9406:** A public game next to an edge-protected or tunnelled web app is refused on both
  paths.

## Security & Trust Boundaries

- **Every change is a hash-approved plan.**
  - The ports, the offset, the ufw rules and `sharedPorts` are plan parameters, bound by each
    plan's hash.
  - The second game's host plan holds only its own parts (ADR 0035 D3). The amendment adds its own
    ufw rules.
  - The cloud firewall changes only through the first app's plan.
- **Writes go through the game user.** The ports writer runs as the game user, never as root, inside
  the game's home. A link planted by the game can't make root write elsewhere.
- **The values are checked.** Every value written is an integer the schema checked. The managed
  block holds only `name="<digits>"` lines, so nothing a shell would run gets in.
- **The look before harm** (ADR 0035 D6) covers second games as records. The first app's provision
  also refuses to close a second app's ports in the cloud firewall.
- **The reach across games** (research.md R5): every game agent runs as `deploy`, so a tampered
  agent can use the other games' bounded actions. `deploy` already becomes root through Docker
  (ADR 0043 D7), so this adds no reach. The amendment and the summary say it plainly.
- **No secrets.** Findings name files, variables and pointers, never values. Fixtures are synthetic.
  Secret-shaped values are `fakeSecret(kind)` or `{{FAKE:<kind>}}` markers.
