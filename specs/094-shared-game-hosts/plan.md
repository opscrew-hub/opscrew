# Implementation Plan: Several native LinuxGSM game servers on one machine (094)

**Issue:** opened by the lead from this spec · **Spec:** [spec.md](spec.md) · **Research:**
[research.md](research.md)

## Summary

A server can hold several native games, each its own app.

- **Instances.** Nothing new: each game already has its own Linux user, home, LinuxGSM installation,
  units, helpers and bounds (research.md R5). This feature lifts the refusals (R1) and proves the
  isolation with tests.
- **Ports.**
  - **The plan** names each port of the game, where it is set, and one offset.
  - **Design** picks the smallest offset that frees them all.
  - **The `linuxgsm` host step** writes them as the game user.
  - **ufw** opens them per game.
  - **The cloud firewall and the server's own firewall** open the second apps' ports through the
    first app's plan.
- **Capacity.** A native game counts its `memoryMb` and `diskGb`. A server too small is refused,
  with the size that fits.
- **Safety.**
  - The standing approval stays per game, and removal stays per game.
  - The origin-IP rule stays.
  - ADR 0043 gets an amendment, which the founder confirms (F1). ADR 0035 gets one from the lead.

## Technical Context

- **Language:** TypeScript (strict ESM). The host steps are bash. The ports helper is plain
  JavaScript run by the server's `nodejs` (Debian's or Ubuntu's, 18.15 or newer), as the native
  agent already is.
- **Reuse:** feature 089's adapters through `GAME_CONFIG_SCRIPT` (`@opscrew/server-agent`), 067's
  public ports and `publicPortHostFindings`, 080's offers, and ADR 0035's shares.
- **No new dependency.**
- **Testing:** Vitest.
  - Host plans are planned against synthetic host facts and applied to the fake host, as the
    ssh-host tests do today.
  - The ports helper is rendered into a temp folder and run under Node on synthetic configs.
  - Nothing reaches a cloud, a server, a game or a model.

## Constitution Check

- **I (Safety gate).**
  - The ports, the offset, the ufw rules and `sharedPorts` are plan parameters, bound by each host
    or infrastructure plan's hash.
  - The standing approval of each game is unchanged: one app and environment, its own bounds.
  - ADR 0043 gets an amendment for several games on one server, which the founder confirms (F1).
    No constitution change: each game stays "one app and environment", and ports and firewalls
    stay outside the standing approval, as the constitution already says.
- **II (The user owns everything).** Every file stays on the user's server, readable.
- **IV (Secrets never leak).** No credential changes hands. Findings name files and variables, never
  values.
- **V (Deterministic first).** No model. The offset, the fit and the firewall lists are
  deterministic.
- **VI (Contracts first).** The plan-schema change is its own lead task (T9402). No change to
  `packages/contracts` or `packages/providers/registry`.
- **VII (Test first).** Every task starts with failing tests on synthetic fixtures.
- **X (Lean dependencies).** No new dependency.

## Decisions

### D1. One Linux user per game

LinuxGSM's separate-users method (research.md R2), which OpsCrew already uses. It works for every
game, and the documentation calls it the more secure one. Several instances in one user would share
a home, SteamCMD and the tmux socket's folder, and "most but not all" games support it. The cost is
disk, which `diskGb` counts.

### D2. The plan names the ports and one offset (shared: `packages/plan-schema`)

```yaml
gameServer:
  runtime: linuxgsm
  linuxgsm:
    serverScript: vhserver
    memoryMb: 4096
    diskGb: 8
    ports:
      - { name: game, protocol: udp, default: 2456, set: [{ lgsm: port }] }
      - { name: query, protocol: udp, default: 2457, set: derived }
    portOffset: 10                 # design's
app:
  publicPorts:
    - { port: 2466, protocol: udp }
    - { port: 2467, protocol: udp }
```

Arma Reforger, with one port in two fields and a loopback-only RCON port:

```yaml
    ports:
      - name: game
        protocol: udp
        default: 2001
        set:
          - { file: armarserver_config.json, format: json, pointer: /bindPort }
          - { file: armarserver_config.json, format: json, pointer: /publicPort }
      - name: query
        protocol: udp
        default: 17777
        set: [{ file: armarserver_config.json, format: json, pointer: /a2s/port }]
      - { name: rcon, protocol: udp, default: 19999, public: false, set: agent }   # Q9
```

- **One offset, not a port each.** A derived port (Valheim's query port, `port + 1`) moves with its
  source only when every port moves by the same amount. One number is also easy to read in the
  summary.
- **The plan carries the per-game knowledge.** The owner or the dashboard's catalog supplies it in
  the declared app, as for the rest of a declared game. OpsCrew ships no list of games.
- **Without `ports`,** a game is as today: alone on its server, its ports as the plan gives them.

### D3. Design picks the offset

- **Taken ports.** A port is taken when any of these holds it:
  - SSH, or OpsCrew's web ports;
  - a listener on any address (loopback included) that isn't this game's;
  - another record's public ports;
  - the first app's ports, from its plan;
  - WireGuard, or an add-on;
  - a Docker publication.

  This reuses `publicPortHostFindings`' reading of the host facts (research.md R4).
- **A game not yet installed** gets the smallest multiple of 10 from 0 to 1000 that frees every
  entry. Steps of 10 keep a game's neighbouring ports together and give a layout people read at a
  glance: "the second Valheim is 10 up" (Q2).
- **An installed game keeps its offset.** Its players and its server-browser entries know those
  ports. When one of them is taken, design refuses and names the holder.
- **The picker is a pure function** over the entries and the set of taken ports, so it is tested
  without a host.

### D4. The `linuxgsm` step writes the ports, as the game user

- **LinuxGSM variables** go in one managed block at the end of the instance config
  `lgsm/config-lgsm/<script>/<script>.cfg`:

  ```sh
  # opscrew-ports begin (OpsCrew writes this block from the approved plan)
  port="2466"
  # opscrew-ports end
  ```

  The instance config loads after `_default.cfg` and `common.cfg`, and LinuxGSM never replaces it
  (research.md R3).
  - The block holds only `name="<digits>"` lines, from values the schema checked.
  - The step is blocked when `secrets-<script>.cfg` assigns one of the names, since it loads last
    and would win.
  - If the instance config doesn't exist yet, the step writes the block as the whole file. LinuxGSM
    then keeps it, since it copies the template only when the file is missing.
- **File targets** go through a root-owned helper,
  `/usr/local/libexec/opscrew-linuxgsm-ports-<app>`. It is rendered by `packages/iac-templates`
  from 089's `GAME_CONFIG_SCRIPT` and a small entry point.
  - Its SHA-256 is a step parameter.
  - It runs with Node as the game user. It takes its targets on standard input and changes one
    value per target with 089's adapter, keeping every other byte.
  - Its check mode reports the targets that differ, for the step's inspection.
  - The step installs `nodejs` only when the plan has file targets and no agent already brings it.
- **As the game user, never root.** The writes happen inside a home the game can change. Root
  following a link planted there could write anywhere.
- **A changed value restarts the game.** The step stops the game, writes, and starts it again. The
  step's title says the game restarts (Q10). Unchanged values leave the step in place.
- **Why the host step, not the agent** (Q1): it is approved by hash and works without the agent.
  The agent's standing approval doesn't grow. 091's RCON sync is the one exception (Q9).

### D5. Firewalls

- **ufw on a server OpsCrew created** (the 082 gap, Q4). The `linuxgsm` step's parameters carry the
  game's public ports.
  - It runs `ufw allow <port>/<protocol> comment 'opscrew-game-port <app>'` for each one.
  - It removes rules with its own comment that the plan no longer lists.
  - Removal deletes every rule with its own comment.
  - A per-app comment lets a second game manage its own rules without knowing the first app's,
    which has no record (ADR 0035 D4).
- **ufw on the user's own server.** The existing `ufwStep` keeps its `opscrew-public-port` comment,
  so existing plans keep their hashes. A stale rule goes when no other active record lists its
  port, also while other apps share the server. A teardown closes the app's own ports the same way
  (Q7).
- **The cloud firewall and the server's own firewall** read `serverPublicPortsOf(plan)`.
  - That is `allPublicPortsOf(plan)` plus `target.sharedPorts`, which the first app's design
    writes from the second apps' records (Q3).
  - The first app's provision refuses when a record's port is missing from it. Otherwise it would
    close a running game's ports (ADR 0035 D6).
  - Docker second apps' public ports go into the same list (Q8). They have the same gap today.
- **Ports that aren't public** (a loopback RCON port) are kept in the game's record as
  `loopbackPorts`, optional and left out when there are none, so another game never takes them while
  the first is stopped.
- **Order for a second game.**
  1. Its provision installs it and opens ufw.
  2. It prints the first app's next step.
  3. The first app's design and provision open the cloud firewall.

  The second app's `status` says the ports aren't open in the cloud firewall until the first app's
  plan lists them.

### D6. Capacity

- **Memory.** `appMemoryLimits` counts a native game as `linuxgsm.memoryMb`, plus 64 MB with its
  agent, instead of `app.memoryMb` (Q6). The record stores that figure, so every app's fit check
  counts the game right. The edge's memory counts only when an app on the server serves the web.
- **Disk.** Free disk must be at least `diskGb` plus 10 GB (`OWN_SERVER_APP_FREE_DISK_GB`). Each
  user has its own SteamCMD and game files (D1), so disk adds up.
- **What fits.**
  - **On a server OpsCrew created:** `cheapestServerOffer` over the first app's provider's offers
    at its location, for the total memory and disk, gives the size and its monthly price. The
    message says the first app's folder changes the size, since the server is the first app's.
  - **On the user's own server:** the memory and the free disk needed.
- **Alone on its server,** `diskGb` adds to the disk `sizeFor` asks for.
- **Required when sharing** (Q5): `memoryMb`, `diskGb` and `ports`. Without them OpsCrew can neither
  count the game nor move its ports.

### D7. Records, claims and the first app's description

- **Records gain `web: false`** for an app with no web.
  - The no-domain rules are about port 80, so they skip apps without web.
  - A record without the field reads as a web app. Its finding says to provision that app again,
    which rewrites the record.
- **A second app's claim carries its public and LinuxGSM ports.** `hostDescription` of the first
  app gains its ports and `web`, so `secondAppConflicts` checks ports both ways.
- **A second app with web is refused** on a first app without web. Neither its cloud firewall nor
  cloud-init's ufw opens 80 and 443 there (Later).
- **The access-mode rule stays.** A public game never shares a server with an app behind the proxy
  or a tunnel.

### D8. Removal and isolation

- Removal uses the existing per-app script (research.md R5). A second app's teardown now adds
  `linuxGsmTeardownStep` through its Docker root, as the install does.
- Each game's backups, bounds, credentials and sudoers file already carry its name. A two-game test
  on the fake host proves that removing one leaves the other whole (T9413).
- The first app's server can't be destroyed or replaced while a second game's record is there
  (ADR 0035 D6, unchanged).

### D9. Byte identity

- A plan without `ports`, `diskGb` and `sharedPorts` renders byte for byte as before, with two
  exceptions, both named in the changelog:
  - **ufw on servers OpsCrew created:** the `linuxgsm` step of a native game with public ports
    changes (Q4);
  - **the memory counted:** the record and host plan of a native game that sets `linuxgsm.memoryMb`
    change (Q6).
- A task that changes a rendered output bumps its revision in `TEMPLATE_REVISIONS` and says so.

### D10. Where the code goes

- **`packages/plan-schema`** (T9402):
  - in `src/game-server.ts`: `ports`, `portOffset`, `diskGb` and their checks;
  - `target.sharedPorts`, and `serverPublicPortsOf` in `src/public-ports.ts`;
  - `checkGameServer`'s shares rule in `src/plan.ts`;
  - the declared app's fields;
  - the generated schemas.
- **`packages/iac-templates`:**
  - `src/runtime/linuxgsm-ports.ts`, the helper's renderer (T9404);
  - `serverPublicPortsOf` in `src/infra/*` (T9406).
- **`packages/connectors/ssh-host`:**
  - `facts.ts`, `findings.ts`, `plan.ts`, `steps.ts` and `types.ts`: records, claims, the first
    app's ports, own-server ufw and teardown (T9403);
  - `linuxgsm.ts` and a new `linuxgsm-ports.ts`: the ports, created-server ufw and removal (T9405).
- **`packages/secops`:** `src/policies/game-server.ts` (T9407).
- **`packages/agents`:**
  - `design/game-ports.ts`, the picker (T9408);
  - `design/game-capacity.ts` and `shared/memory.ts` (T9409);
  - `secure/server-firewall.ts` (T9406);
  - `shares/*` and `shared/own-server-design.ts` (T9410);
  - `design/run.ts` and `declared/apply.ts` (T9411);
  - `provision/*`, `destroy/*`, `status/*` and `retarget/*` (T9412).
- **`docs/guide/`:** T9414.

## Security model

- **What a game's host plan may touch:** its own user, home, units, helpers, sudoers file, bounds,
  credentials, marker and ufw rules with its own comment. Plus, through the game user, the ports in
  its own config.
- **What it may not touch:** another game's anything, and the server's shared setup (ADR 0035 D3).
  ufw is the exception, for its own rules only (the ADR 0035 amendment).
- **The ports writer:**
  - it runs as the game user, never as root;
  - its code is root-owned, and its digest is approved;
  - its input is integers the schema checked, and file paths relative to `serverfiles`, never
    through `lgsm` or `secrets-*`.
- **The agent never changes a port.** A `writableConfigs` grant can't name a ports target (FR-9409,
  FR-9443), and 089 already treats port-named fields as read-only.
- **The reach across games.** Every game agent runs as `deploy`. A tampered agent can read the other
  games' `game-agent.env` and run their helpers through sudo, each within that game's bounds.
  `deploy` already becomes root through Docker (ADR 0043 D7, ADR 0035 D7), so this adds no reach.
  - The summary says, in one line: "Every game on this server runs its agent as the same deploy
    login: a change to one game's deploy workflow or key reaches the others."
  - The guide and the amendment say the same. A user who needs a boundary gives the game its own
    server.

## Needs the founder

### F1. The ADR 0043 amendment (proposed wording, not yet confirmed)

The lead appends it to `docs/adr/0043-game-server-standing-approval.md` once the founder confirms
it (T9401). It replaces "Single-app-per-server in v1 (refused with `shares`)" of the 2026-12-14
amendment.

> ## Amendment (2026-12-17, #<issue>): several native games on one server
>
> **Context.** Owners run two or three small game servers on one machine. Each native game already
> has its own Linux user, home, LinuxGSM installation, units, helpers, sudoers file, bounds,
> credentials and backups, all named after its app. What kept them apart was the refusal in the
> 2026-12-14 amendment, the games' clashing default ports and no check of the server's size.
>
> **Decision.**
> - **Several native games per server.** This replaces "Single-app-per-server in v1 (refused with
>   `shares`)". A native game may be a second app on a server OpsCrew created (ADR 0035), the first
>   app others join, or one of several apps on the user's own server. Each stays its own app and
>   environment, with everything listed above its own.
> - **The standing approval stays per game.** Each agent reads only its own root-owned bounds. A
>   request never names an app. No bound is shared or added up across games.
> - **Ports stay outside the standing approval** (D5). The plan names each port, where it is set,
>   and one offset. The root-owned `linuxgsm` host step writes them as the game user, under the host
>   plan's hash. The agent never changes a port: a `writableConfigs` grant may not name one.
> - **Firewalls stay outside it too.** Each game's host step opens only its own ports in ufw, tagged
>   with its name, and removes only its own. The cloud firewall and the server's own firewall open a
>   second app's ports only through the first app's approved plan.
> - **Removal and updates stay per game.** Removing one game removes nothing of another's. Each
>   game's pre-update world backup goes into its own home, within its own limits.
> - **The origin-IP rule stays.** A public game never shares a server with an app behind
>   Cloudflare's proxy or a tunnel.
>
> **What this widens (D7's disclosure).** Every game's agent runs as `deploy`. A tampered agent of
> one game can read the other games' agent credentials and run their helpers through sudo, each
> within that game's bounds. `deploy` already becomes root through Docker (D7), so this adds no
> reach. The design summary, the host plan's approval and the guide say so for every shared server.

No constitution change. Principle I's game-server approval is "for one app and environment", and
each game stays one. Its list of what stays outside the approval already names firewall ports and
sizes.

### F2. The live check (costs money)

On one server OpsCrew creates (the smallest size that fits two Valheim worlds):
1. Provision a Valheim world.
2. Add a second as a second app.
3. Run the first app's design and provision.
4. Check both from outside.
5. Destroy the second, and check that the first still answers and its files are whole.
6. Destroy the first.

The same check also confirms Q4's bug before the fix lands. The steps go in the pull request.

## The ADR 0035 amendment (the lead's)

The lead appends it to `docs/adr/0035-shared-created-server.md` (T9401):

> ## Amendment (2026-12-17, #<issue>): native games and ports on a shared server
>
> - **D3 grows by one part.** A second app that is a native game also plans its own ufw rules for
>   its own public ports, tagged with its name, through the login's Docker access.
> - **The first app's plan lists the second apps' public ports** (`target.sharedPorts`), which its
>   design reads from their records. Its provision refuses while a record's port is missing (D6's
>   look), since applying would close that app's ports.
> - **A native game may be a first or a second app.** A second app with web is refused on a first
>   app without web.
> - **Records say whether an app serves the web,** so apps without web need no domain to share a
>   server.

The lead also updates `AGENTS.md`'s `src/shares` line ("puts a second app on a server…") to say
that it covers native games.

## Lead decisions (answered 2026-12-17: each as recommended)

Each question has a recommendation. D1 to D10 stand as written unless the lead changes one.

- **Q1, where the ports are written.**
  - In the root `linuxgsm` host step, as the game user (D4).
  - Or at each agent start, through the data helper, as 091's RCON sync does.

  Recommendation: the host step. It is approved by hash, works without the agent, and leaves the
  standing approval as it is.
- **Q2, the offset's step.** 10 or 1. Recommendation: 10 (D3).
- **Q3, the cloud firewall.**
  - `target.sharedPorts`, written by the first app's design (D5).
  - The second app's provision changing the first app's infrastructure, which breaks ADR 0035 D3.
  - A firewall per second app. That needs every provider module changed, and some providers limit
    firewalls per server.

  Recommendation: `sharedPorts`.
- **Q4, the created-server ufw gap.** research.md R4 reads it as an 082 bug. Recommendation: fix
  it here (D5), since this feature needs the same code. The lead reports it on 094's issue as a
  finding when opening it, and F2 confirms it live.
- **Q5, required fields when sharing.** Recommendation: `memoryMb`, `diskGb` and `ports` are
  required for every native game on a shared server (D6).
- **Q6, the memory counted.** Counting `linuxgsm.memoryMb` changes the record and the host plan's
  hash for native games that set it: one approval at their next provision. Recommendation: accept
  it, and name it in the changelog.
- **Q7, teardown closes the app's own ports for every app on the user's own server,** not only
  games. Today they stay open after a destroy. Recommendation: yes. It is the same code, and an
  open port left behind is a finding of its own.
- **Q8, Docker second apps' public ports in `sharedPorts`.** They have the same gap today.
  Recommendation: yes.
- **Q9, RCON's port and feature 091.**
  - 091's native sync writes `/rcon/port` from the bounds into Arma Reforger's config.
  - A `ports` entry for that port uses `set: agent`, so the two never write the same field. It is
    valid only with `agent.rcon` and the same moved port.
  - Recommendation: T9402 merges after 091's T9104 and includes `agent`. If 091's schema hasn't
    merged by then, T9402 leaves `agent` out, and the lead writes it into T9104's Accept.
- **Q10, restarts.** A changed port restarts the game in the host step. Recommendation: say so in
  the step's title and in the approval, as written (D4).

## Shared files

- **`packages/plan-schema`:** T9402 only, by the lead, in its own pull request.
- **`docs/adr/0043-…`, `docs/adr/0035-…` and `AGENTS.md`'s `src/shares` line:** the lead (T9401).
- **No task edits** `packages/contracts`, `packages/providers/registry`, `CLAUDE.md`, root
  configuration or the lockfile.

## Order

1. **Wave 1:**
   - T9401: the lead records the amendments once the founder confirms F1.
   - T9402: the schema, by the lead, in its own pull request. It merges only after T9401 (and,
     per Q9, after 091's T9104).
2. **Wave 2,** in parallel, after T9402:
   - T9403, T9405 (after T9404 and 089's T8907), T9406, T9407, T9408, T9409;
   - T9404 needs only 089's T8907.
3. **Wave 3,** after wave 2: T9410, then T9411 and T9412 in parallel.
4. **Wave 4:** T9413 and T9414, then T9415 (the lead's gate and the founder's live check).
5. **No release is cut** between T9402's merge and the feature's. The feature ships whole in 0.2.18.

## Not settled here

- **The catalog's port data** belongs to the dashboard's side. The plan's `ports` shape stays as
  written; the dashboard maps the catalog's spelling onto it. A game the catalog can't describe
  gets no `ports` and stays alone on its server.
- **Which games keep their ports in which files** is the catalog's knowledge. research.md R3 gives
  Valheim, Arma Reforger and Minecraft as the examples the tests use.

## Later

- **Moving a native game beside another app** with `opscrew retarget`.
- **A web app joining a server whose first app has no web:** cloud-init's ufw and the cloud
  firewall would need 80 and 443 opened through the first app's plan.
- **Ports the owner picks one by one,** and moving an installed game's ports on request, with a
  warning about its players.
- **Processor accounting** across games, beyond each game's `cpuQuotaPercent`.
- **A Linux user per game agent,** so agents can't read each other's credentials. It only helps
  once `deploy` no longer becomes root through Docker.
- **A check after start** that the game listens only on its approved ports.
- **Several games in one Linux user,** if disk ever matters more than isolation.
- **Resizing the server from the second app's folder.**
