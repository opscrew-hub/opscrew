# Implementation plan: An admin page's port (120)

## Decisions (lead, 2026-12-27)

- **D1, a list of its own:** top-level `adminPorts`, not a flag on `publicPorts`. That field means "open to
  everyone" and must equal a game's public ports. `public` isn't in the schema until wave 2: a field
  lands with the code that acts on it.
- **D2, the same grants:** a page's grant is an entry of `network.grants`, `{device, service: <name>, access:
  admin}`. `vpnGrant` skips the database login and the generated password for it. Names are unique
  among services and pages, so the command needs no new word.
- **D3, Docker pages:** the port is published on the server's WireGuard address, only once a grant exists,
  through `publishedAddress`. The existing `network-filter` admits the device.
- **D4, a page of the app itself needs `deploy.strategy: recreate`,** as `publicPorts` does: two copies can't hold
  the port during a rolling deploy. A companion's page has no such limit.
- **D5, a game without Docker:** the game listens on the host, so `network-filter` doesn't cover it. A
  new step in the hash-approved host plan adds one ufw rule: in on the WireGuard interface, from the device's
  address, to the server's WireGuard address and that TCP port. Revoke and destroy remove exactly that rule.
  Nothing standing changes, so the safety model stays as it is.
- **D6, the host must be closed first:** on an own server the plan checks that ufw is active with incoming
  traffic denied, and that no rule already opens the port to everyone. Otherwise it stops.
- **D7, `linuxgsm.ports`:** with offsets, a game's page must be a `public: false` entry there, as RCON's port is,
  so the port moves with the game on a shared host.
- **D8, the password check reads, never writes:** one table lists each known page's settings file, the key of
  its password and the values that count as not set. The server answers only "set" or "not set", so the
  password never leaves it. The user sets it with the config edits OpsCrew already has. OpsCrew doesn't
  generate one: that would be a second way to change a game's files.
- **D9, plain HTTP inside the VPN:** WireGuard encrypts it. A certificate would need a local CA on every
  device or a public name for a private address.
- **D10, Beszel and Portainer stay as they are:** open to every device of the network, without a grant.

## Shared files

`packages/plan-schema`: `adminPorts`, and the `admin` access of `network.grants`. No contract, no
provider and no dependency changes.

## Constitution check

- **I:** each opening is part of a host plan approved by hash. No standing approval is added.
- **IV:** no password is read out, printed or written; the check returns one of two words.
- **IX:** each refusal says what to do next.

## Founder's decision, for wave 2

A page may be public with a domain, HTTPS on its own hostname, and Cloudflare Access or a list of allowed
addresses, and nothing weaker (the founder, 2026-12-28). A game without Docker has no web server in front, so
wave 2 adds one to its host. HTTP Basic Auth isn't enough of a gate here: some of these pages may use the same
header for their own login, and both then fail.
