# Specification: An admin page's port, over the VPN or public (120)

**Feature:** `120` · **Target release:** 0.2.18 · **Origin:** the roadmap (the founder, 2026-12-27) and
[#684](https://github.com/opscrew-hub/opscrew/issues/684) · **Facts:** [research.md](research.md)

## Goal

An app, a companion or a game often has a page for its admins on a port of its own. The owner opens it
from a device they let in, and nobody else reaches it. When they ask for a public page, it is never
reachable without HTTPS and a gate in front.

## What is missing

- `opscrew vpn grant` lets a device in to a database or cache only.
- A game's page, such as 7 Days to Die's dashboard, is closed by the firewall with no way to open it but
  `publicPorts`, which opens it to everyone over plain HTTP.

## Functional requirements

### Wave 1: over the app's private network

- **FR-12001 (the field):** `adminPorts` lists the pages. Each has a `name`, a TCP `port` and, for a
  companion's page, its `companion`. Without one it belongs to the app or the game.
- **FR-12002 (closed by default):** a listed page is open to nobody until a device is granted.
- **FR-12003 (a grant):** `opscrew vpn grant <device> <name>` lets that one device reach that one port,
  through host plans approved by hash. Their text says that it opens an admin page, and names the page
  and the device. `opscrew vpn revoke` and `opscrew destroy` close it again.
- **FR-12004 (no login of ours):** OpsCrew makes no login for a page. The command prints the address to
  open, that the VPN encrypts it although the browser says "not secure", and where the page's first login
  comes from.
- **FR-12005 (a password first):** for a game page OpsCrew knows, the grant reads the game's settings on the
  server and is refused while the password is empty or the shipped default. For any other page the
  user confirms that its admin password is set (`--password-set` without a terminal).
- **FR-12006 (refusals):** a port that is also public, 22, 80, 443, a console port (RCON or Telnet), a
  service's port; a name that a service or another page has; Multi Theft Auto's `httpport`, which its
  players download from; an app without the WireGuard network, or with only a mesh; an own server
  whose ufw isn't on with incoming traffic denied. Each says what to do instead.
- **FR-12007 (games known):** 7 Days to Die, Killing Floor 2, Killing Floor 1, Red Orchestra and Unreal
  Tournament 99. The guide says for each how to turn its page on and set its first login.

### Wave 2: public (approved by the founder, 2026-12-28)

- **FR-12008 (the floor):** a public page needs a domain, HTTPS on a hostname of its own, and Cloudflare
  Access or a list of allowed addresses. The design summary and the approval say that it is an admin page.
- **FR-12009 (no way around):** the page's own port stays closed to the internet.

## Out of scope

- A page that is only a path on the app's visitor port: this field opens ports.
- FiveM's txAdmin, as the roadmap says.
- A certificate inside the VPN.

## Success criteria

- **SC-12001:** with one device granted, the port answers that device, and not another device of the same
  network nor the internet. After `revoke` it answers nobody.
- **SC-12002:** a plan without `adminPorts` renders byte-identical files and host plans, except for the
  shared-edge `opscrew-edge-host` preservation check added in Wave 2 so deploying another app on a shared
  server does not detach a native game's public admin page.
- **SC-12003:** Unreal Tournament's `admin`/`admin` and Killing Floor 2's empty password each refuse the
  grant, and no secret is printed.
