# A website joins a server created for a bot or a game (108)

**Issue:** [#573](https://github.com/opscrew-hub/opscrew/issues/573) · **For:** 0.2.18 (Mihailo, 2026-12-24)

## Why

A second app may run on a server OpsCrew created for a first one (features 030, 094, 095), but not when the
second is a website and the first a game or a bot: design refuses it and asks for another server (FR-9423).
A community that runs a game server or a Discord bot usually wants a small website beside it.

The refusal says that the server's firewalls keep ports 80 and 443 closed. That is wrong: every app server
OpsCrew creates opens both, in the provider's firewall and in its own (`plan.md`, "Found in the code"). What
is missing is small: who decides how the web ports are guarded when the first app has no website.

## User stories

- **US1. A bot's server gets a website behind Cloudflare.** The site joins as any second app does. One last
  step in the bot's folder makes the server's firewall let web traffic in only from Cloudflare.
- **US2. A game's server gets a website.** Players connect straight to the server, so the site is DNS only.
  It needs no step in the game's folder.
- **US3. The same on a server the user owns.** A website behind Cloudflare's proxy or a tunnel and a bot run
  side by side, whichever came first.

## Requirements

- **FR-10801:** A website may join a server OpsCrew created whose first app serves no web: a bot or worker, a
  Docker game or a native game. It works from the first app's folder and from its facts file (feature 095). A mail
  server still shares with nobody. This replaces FR-9423.
- **FR-10802 The way of serving:**
  - next to a first app with public ports, the site is DNS only, as FR-9424 says, and design says why;
  - next to one without, the site is served as it would be on a server of its own: behind Cloudflare's proxy
    or DNS only.
- **FR-10803:** An app without a website and without public ports fits every way of serving. Two websites on
  one server are still served the same way, and by one reverse proxy: the first website there chooses both.
- **FR-10804:** While the websites on the server are behind Cloudflare's proxy, the first app's plan says so
  in `target.sharedWeb: cloudflare`, and the server's firewall lets only Cloudflare's addresses reach ports 80 and
  443. The first app's design reads it from the records, as it does `target.sharedPorts`. When the server
  can't be reached, the last value stays, and design says so. A plan without the field renders as before, byte
  for byte.
- **FR-10805:** The site's `provision` ends with that step (`opscrew design`, then `opscrew provision` in the
  first app's folder) and says to take it before the site's first deploy. Until it is taken, `status`, `verify`
  and `secure` in the site's folder say that the site can also be reached past Cloudflare. Taken means
  provisioned: after `design` alone the lines stay, and name the `opscrew provision` that is left. A DNS-only
  site gets no such line.
- **FR-10806:** The first app's `provision` refuses, before any change, a plan that disagrees with the records:
  it lacks `sharedWeb` while a site there is behind Cloudflare, or has it while one is DNS only. The error names
  the site and `opscrew design`. When the server can't be looked at, or a record can't be read, FR-9427's rules
  hold.
- **FR-10807:** Removing or moving the last such site says that the first app's plan still limits the web ports,
  with the two commands. The first app works on when they aren't run, but a later site that isn't behind
  Cloudflare can't be reached until they are: its `design`, `provision`, `status`, `verify` and `secure` say so,
  with the commands.
- **FR-10808:** The first app isn't touched: no container or game restarts, and its deploys, snapshots and
  updates go on as before. The memory check counts the reverse proxy the first website brings.
- **FR-10809:** When the first app gets a website of its own later, design holds it to the way of serving and
  the reverse proxy the server has.
- **FR-10810 The user's own server:** an app without a website and without public ports neither blocks nor
  changes how the websites there are guarded. Its provision keeps the filter, the tunnel's closed ports and the
  web rules another active app needs. While a program that isn't OpsCrew's listens on 80 or 443, it keeps the
  web rules and says so; otherwise the step that removes unused ones names that in its title.
- **FR-10811:** The guide pages that call this impossible say how it works, with the DNS-only rule next to a
  game and the last step. They also say that a server OpsCrew creates has 80 and 443 open from the start, with
  nothing answering there until a website runs.

## Out of scope

- A website behind Cloudflare's proxy next to a game. The game's address is public, so the proxy would hide
  nothing.
- Closing ports 80 and 443 on servers without a website. Nothing listens there, and every site would then need
  a step in the first app's folder before its first visitor.

## Success criteria

- **SC-1:** On the fakes, a site joins a bot's and a native game's server at every provider in the registry,
  from the folder and from the facts file, and the first app's rendered files don't change until its own design
  runs.
- **SC-2:** With `sharedWeb`, the planned firewall of every provider lets only Cloudflare's ranges reach 80 and
  443, IPv4 and IPv6, and the game's or bot's other rules are the same as before.
- **SC-3:** Every existing plan renders byte for byte as before.
- **SC-4:** After the release: one live test, a Discord bot's server with a site behind Cloudflare.
