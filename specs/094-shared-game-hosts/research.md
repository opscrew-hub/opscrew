# Research: Several native LinuxGSM game servers on one machine (094)

**Date:** 2026-12-17 · **Issue:** opened by the lead from this spec · **Requested by:** the lead of
OpsCrew's hosted dashboard, relayed by the founder (roadmap, "Game server follow-ups", `094`) ·
**Sources:** the OpsCrew code at `origin/main` (48fa1a812), LinuxGSM's documentation, LinuxGSM's
repository at the commit OpsCrew pins (`TOOLS.linuxgsm` in `packages/iac-templates/src/pins.ts`:
v26.6.0, commit `9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f`), and LinuxGSM's game config
repository. Nothing else.

## R1. What refuses a second native game today

Feature 082 kept bare-metal LinuxGSM to one app per server (ADR 0043's 2026-12-14 amendment,
"single-app-per-server in v1, refused with shares"; 082 R4 and FR-8202). Each of these refuses or
skips it:

- **The plan.** `checkGameServer` in `packages/plan-schema/src/plan.ts` (about line 1488) refuses
  `runtime: linuxgsm` with `target.shares`.
- **Design.** `withFreshDeclaredGame` in `packages/agents/src/design/run.ts` (about line 3085)
  and a second check near line 3242 refuse a declared native game with `shares`.
- **Sharing.** `sharingProblem` in `packages/agents/src/shares/first-app.ts:141-142` refuses a
  LinuxGSM first app: "requires a dedicated server".
- **SecOps.** The policy `game-server-linuxgsm-single-app` in
  `packages/secops/src/policies/game-server.ts` (about line 183) refuses `target.shares`.
- **Provision.** `applyOwnLinuxGsm` in `packages/agents/src/provision/linuxgsm.ts` returns without
  doing anything when `plan.target.shares` is set.
- **Destroy.** The second app's teardown in `packages/connectors/ssh-host/src/plan.ts` (about line
  2847) adds `linuxGsmTeardownStep` only when no Docker root image is given, so a second app's
  native game would never be removed.
- **Several apps on the user's own server** (no `shares`). `claimFindings` in
  `packages/connectors/ssh-host/src/findings.ts:70-112` refuses an app without a domain next to
  another app (`noDomainNextToApps`, `appWithoutDomain`). The reason in its comment is port 80: a
  web app with no domain answers every name. A native game has no web (`DesiredHost.web: false`),
  but records don't say so (`AppRecordSchema` in `facts.ts` has no `web` field). Two games
  without domains are refused for a reason that doesn't apply to them.

Nothing else in the native layout needs a second server. R5 lists what each game already owns.

## R2. LinuxGSM's own guidance on several servers on one machine

LinuxGSM's documentation, "Multiple Game Servers"
(<https://docs.linuxgsm.com/features/multiple-game-servers>), describes two methods:

- **Separate users,** one LinuxGSM installation per user. The steps are: create a user, install
  the game, and "Change the instance config adjusting ports numbers from the default".
  - Pros: "More secure, by keeping instances separate with there own user."
  - Cons: "Requires more disk space as server files can not be shared."
- **One user, several instances:** copies of the script (`./gameserver-2`), each with its own
  instance config (`gameserver-2.cfg`). Script names must differ, because "LinuxGSM uses the script
  name as the tmux session name". The page warns: "Most but not all game servers work with this
  method."
- For both, it warns: "You need to understand how ports work in order to avoid port overlapping."

OpsCrew already uses the separate-users method: one Linux user, one home and one LinuxGSM
installation per app (R5). This feature keeps it: it works for every game, and it is the one the
page calls more secure. The cost is disk space, which the capacity check counts (R6).

## R3. Where a game's ports live

From `linuxgsm.sh` at the pinned commit
(<https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh>):

- **The names.** `selfname` is the script's file name (line 32), and `sessionname` is the tmux
  session's name, taken from it (line 43). `configdir="${lgsmdir}/config-lgsm"` and
  `configdirserver="${configdir}/${gameservername}"` (lines 47-48).
- **The load order** (lines 499-534). Bash `source`s these files in turn, and a later file wins:
  1. `_default.cfg`, which LinuxGSM replaces on update;
  2. `common.cfg`;
  3. `secrets-common.cfg`;
  4. `${selfname}.cfg`, the instance config;
  5. `secrets-${selfname}.cfg`.
- **The instance config is created only when missing.** LinuxGSM copies `instance-template.cfg`
  when `${selfname}.cfg` doesn't exist (lines 519-520), so it never overwrites the owner's file.

The game's ports are set in one of three ways:

- **A LinuxGSM variable.** Valheim's `lgsm/config-default/config-lgsm/vhserver/_default.cfg`
  sets `port="2456"` (line 14). Its header says not to edit the file and to copy settings into
  `common.cfg` or the instance config.
- **Derived from another port.** In `lgsm/modules/info_game.sh`, `fn_info_game_vh` (lines
  2301-2312) sets `queryport="$((port + 1))"`. A Valheim server uses two ports, and moving `port`
  moves both.
- **The game's own config file.** `info_game.sh` reads these from the game's files, which LinuxGSM
  doesn't set itself:
  - Arma Reforger (`fn_info_game_armar`, lines 920-930): `.bindPort`, `.a2s.port` and
    `.rcon.port` in its JSON config;
  - Minecraft (`fn_info_game_mc`, lines 1555-1566): `server-port`, `query.port` and `rcon.port` in
    `server.properties`.

Where those files come from:

- **They're downloaded at install time, unpinned.** In `lgsm/modules/install_config.sh`,
  `fn_default_config_remote` (lines 20-31) downloads the game's default config from
  `https://raw.githubusercontent.com/GameServerManagers/Game-Server-Configs/main`, the `main`
  branch and not a commit. Arma Reforger's is at lines 303-307, Minecraft's at 584-588.
- **LinuxGSM never sets ports in them.** `fn_set_config_vars` sets only the server's name and
  the admin password.
- **One port can have two settings.** At commit `ab4b0d0989d8e7446906b19349545d3cdba369b4` of
  Game-Server-Configs, `armar/server.json` has `"bindPort": 2001` and `"publicPort": 2001` for the
  same port, plus `a2s.port` 17777 and `rcon.port` 19999.

**What follows for OpsCrew:**
- To move a game's ports, OpsCrew must know, for each port, which LinuxGSM variable or which
  config field holds it, or that the game derives it.
- That is per-game knowledge. The plan carries it, like the rest of a declared game, from the
  owner or the dashboard's catalog, so OpsCrew ships no list of games.
- A LinuxGSM variable goes in the instance config. That file wins over `_default.cfg` and
  `common.cfg` and survives updates. Only `secrets-${selfname}.cfg` comes after it, so a port set
  there would win.
- A field in the game's file is written with feature 089's adapters (JSON, INI, properties,
  key=value). They change one value and keep every other byte.

Arma Reforger's startup parameters weren't checked: Bohemia's wiki page returned HTTP 403 to the
fetch. Nothing in this design relies on them; the JSON fields above are what LinuxGSM reads.

## R4. Firewalls today

- **The cloud firewall** of a server OpsCrew created gets `var.public_ports` from
  `allPublicPortsOf(plan)`, the app's and its companions' public ports. The callers are in
  `packages/iac-templates/src/infra/index.ts` (about lines 449, 475, 567 and 734-738) and
  `infra/own.ts` (about lines 111, 172 and 352-377). Only the first app's plan renders that
  firewall. A second app's ports never reach it (ADR 0035 D3: the server's shared setup is the
  first app's). This is true today for a Docker second app with `app.publicPorts` too.
- **The server's own nftables firewall** (`server-firewall.sh.tftpl`, written by
  `packages/agents/src/secure/server-firewall.ts`) also reads `allPublicPortsOf` of the first app's
  plan.
- **ufw on a server OpsCrew created.** `shared/cloud-init.yaml.tftpl` (lines 128-135) denies
  incoming traffic by default and allows only 22/tcp, plus 80/tcp, 443/tcp and 443/udp with
  `web`. The provider modules pass cloud-init only the SSH key, the key check and `web`.
  - Docker's published ports bypass ufw (Docker writes its own chains), so Docker games work.
  - A native game listens on the host itself, so ufw drops its traffic.
  - Nothing in the `linuxgsm` host plan opens ufw (`packages/connectors/ssh-host/src/linuxgsm.ts`
    has no `ufw`).
  - **Likely bug in feature 082:** a native game on a server OpsCrew created can't be reached on
    its public ports. The code reads that way. No live check has confirmed it yet (plan.md Q4).
- **ufw on the user's own server.** `ufwStep` in `plan.ts` (about lines 1286-1420) adds the app's
  public ports with the comment `opscrew-public-port`. Before it adds them,
  `publicPortHostFindings` (lines 1182-1283) checks them against SSH, WireGuard, add-ons, other
  records, containers and listeners. Two gaps:
  - **Stale rules stay while other apps share the server.** The step removes stale
    `opscrew-public-port` rules only when no other app is there, so a port that moves stays open.
  - **A teardown never closes the app's ports.** `rulesToRemove` runs only in `planUndo`
    (`--undo-host`).
- **A second app's host plan** (`secondAppPlan`, about lines 2641-2715) has no ufw step.
  `secondAppConflicts` (about line 2585) builds the claim without `publicPorts`, so a second app's
  ports are never checked against the first app's or the other second apps'.

## R5. What each game already owns

`packages/connectors/ssh-host/src/linuxgsm.ts` and `native-game-agent.ts` key every name by the
app:

- **Its own user and files:**
  - the user `gamesrv-<app>`, shortened with a hash past 32 characters;
  - its home `/srv/gamesrv/<app>` (0750), with `.tmux` (0700) inside;
  - the world backups in `/srv/gamesrv/<app>/game-backups`;
  - the install marker `/etc/opscrew/gamesrv/<app>.installing`.
- **Its own services and helpers:**
  - the unit `opscrew-gamesrv-<app>.service`, and the journal helper with its sudoers rule;
  - the agent's unit `opscrew-game-agent-<app>.service`, which runs as `deploy`;
  - the helpers `/usr/local/libexec/opscrew-linuxgsm-{data,tail,send,update}-<app>`;
  - the sudoers file `/etc/sudoers.d/opscrew-game-agent-<app>`, which lets `deploy` run those
    helpers as `gamesrv-<app>` and nothing else;
  - the bounds manifest `/etc/opscrew/game-agent/<app>/bounds.json`, owned by root;
  - the agent's credentials in `/srv/apps/<app>/game-agent.env`.
- **Removal is per app.** The removal script:
  - stops the user's processes and empties its crontab and temporary files;
  - removes the home with `rm -rf --one-file-system`;
  - deletes the user;
  - removes the shared parent folders only when they're empty (`rmdir`).
  - It never removes apt packages or the i386 architecture.
- **LinuxGSM's own state stays inside the home:** SteamCMD, the tmux socket (`.tmux`) and the
  config. Two games with the same script (two Valheim worlds) therefore share no tmux session and
  no config.

**What the games share:**
- the `deploy` login;
- the parent folders `/srv/gamesrv` and `/etc/opscrew/gamesrv`;
- the apt packages and the i386 architecture;
- Node, when an agent is on;
- the disk, the memory and the processors.

**The reach across games.** Every game agent runs as `deploy`. `deploy` can:
- read every game's `game-agent.env`;
- run every game's helpers through sudo, each within that game's root-owned bounds.

So a tampered agent of one game reaches the bounded actions of the others. This is no new reach:
ADR 0043 D7 and ADR 0035 D7 already say that `deploy` can become root through Docker. ADR 0043
should still say so for several games (plan.md, F1).

## R6. Capacity today

- **Memory.**
  - `requireServerFit` and `requireCloudServerFit` (`packages/agents/src/provision/server-fit.ts`)
    and design's `secondAppDesign` and `requireSecondAppFits`
    (`packages/agents/src/shared/own-server-design.ts`) add up the apps' memory, the system's
    reserve (`SYSTEM_RESERVE_MB`, 384) and the edge.
  - `appMemoryLimits` (`packages/agents/src/shared/memory.ts`) counts "the app" as
    `plan.app.memoryMb`, even for a native game. A native game's real limit is
    `gameServer.linuxgsm.memoryMb` (systemd's `MemoryMax`, optional, 256 to 262144). Its agent
    adds `GAME_AGENT_MEMORY_MB`, 64.
  - `serverEdgeMemoryMb` counts Caddy's default whenever apps share a server, even when none of
    them serves the web.
- **Disk.**
  - Host facts carry `memoryBytes` and `diskFreeBytes`.
  - Sizing (`packages/agents/src/design/sizing.ts`) keeps `OWN_SERVER_APP_FREE_DISK_GB`, 10 GB,
    free for an app.
  - `sizeFor(..., extraDiskGb)` and `cheapestServerOffer(offers, location, { memoryMb, vcpus },
    minDiskGb)` (`design/servers.ts`) pick the cheapest offer that fits.
  - Nothing knows a native game's disk use. The plan has no field for it.

## R7. The origin-IP rule as it is

- **The rule.** `claimFindings` refuses an app whose access mode differs from the other apps'
  (`accessModeConflict`).
- **The modes.** `accessMode` in `plan.ts` (about line 2276) gives:
  - `web-filter` for an app behind Cloudflare's proxy;
  - `tunnel` for a tunnel;
  - `public` otherwise.
- **For a second app,** `hostDescription(first.plan).access` gives the first app's mode.
- **So today,** a public native game can't share a server with an edge-protected web app on
  either path. That would publish the address the proxy hides. 067's warning about proxied
  domains (`packages/agents/src/shared/public-ports.ts`) covers the single-app case.
- This feature keeps the rule and tests it for native games.

## R8. Commands that look before they harm another app

`requireNoOtherApps` and `otherAppsOnServer` (`packages/agents/src/shares/guard.ts`) are called by:
- provision (a replace, delete or resize of the server);
- destroy (deleting the server);
- retarget (moving the first app off);
- reboot;
- app control;
- a whole-server snapshot restore;
- Portainer;
- the add-ons;
- closing public SSH;
- the private network;
- status;
- advise.

They read the records on the server. A second game is a record like any other second app, so
every one of these already sees it. Nothing new is needed there beyond the records being right.

## R9. Open issues and pull requests

- **No issue covers ufw for native ports** on created servers.
- **Related open work:**
  - #371 (feature 092);
  - #385 (feature 090);
  - #383 (feature 091);
  - pull requests #422 (090 wave 2) and #417 (089 wave 2, draft).
- **Closed work this builds on:** #367, #346 (082), #398, #381 and #162 (ADR 0043).
- **Feature 089's adapters and fragment** (`GAME_CONFIG_SCRIPT`, task T8907) haven't merged yet.
  T9404 depends on them.
- **Feature 091's native RCON** writes `/rcon/port` into Arma Reforger's config through the data
  helper (091 plan, "Native sync"). Its schema tasks (T9103, T9104) haven't merged. Q9 in plan.md
  covers the order.
