# Research: 120, an admin page's port, over the VPN or public

Sources are official or project sources unless marked. All web pages read 2026-12-27. File:line references are
`origin/main` at `dcd800607`. Nothing was run; no game page was opened live.
"LGSM configs" = `github.com/GameServerManagers/Game-Server-Configs` at `0908d34`; "LGSM" =
`github.com/GameServerManagers/LinuxGSM` at `98be8a9`.

## How `vpn grant` works today

**R1. The command.** `opscrew vpn grant <device> <service> [--full]` (packages/cli/src/commands/vpn.ts:195)
refuses event mode, builds the phase deps with any `--approve` hashes, calls `vpnGrant` (vpn.ts:220) and
prints the password once (vpn.ts:229).

**R2. `vpnGrant`** (packages/agents/src/vpn/grants.ts:347), in order:
1. Checks: the plan has servers; the device is on the network (grants.ts:110); the service is an enabled
   database or cache (grants.ts:121; `GRANTABLE_KINDS`, packages/plan-schema/src/placement.ts:266); the device
   name is free as a login; the service's server has a public address (grants.ts:165); no previews share it.
2. `--full` is confirmed. A password is generated and kept in the generated values.
3. `{device, service, access}` goes into `network.grants` before any host plan (grants.ts:389;
   schema at placement.ts:207).
4. Host plan `grant` creates the database login (grants.ts:398; skipped for Valkey, Redis, Dragonfly).
5. Host plans `network` and `network-filter` admit the device (grants.ts:401). The sources are the app's
   server, copies, standby and granted devices (packages/agents/src/network/steps.ts:113, 146).
6. On the app's server the port is published only by the next deploy: `publishedAddress`
   (packages/iac-templates/src/runtime/network.ts:70) gives the WireGuard address once a grant exists, and
   Compose gets `<address>:<port>:<port>` (runtime/components.ts:441). `deployStep` (grants.ts:300) tells the
   user to run `opscrew provision`.
7. `vpn revoke` reverses it: filter first, then login (grants.ts:481-487).

**R3. Where ports are published now.**

| What | Where | Source |
| --- | --- | --- |
| Service on the app's server | not on the host; WireGuard address once granted, or for copies and a standby | runtime/network.ts:70 |
| Service on an extra server | WireGuard (or tailnet) address | same |
| Services beside a native game | also `127.0.0.1` | runtime/network.ts:23, 30 |
| Beszel hub, Portainer UI | WireGuard address, for every device, no grant | agents/src/network/inputs.ts:27; components.ts:595 |
| `app.publicPorts`, `companions[].publicPorts` | every address (public) | declared.ts:278; runtime/companions.ts:206 |
| A native LinuxGSM game | the game binds on the host itself; OpsCrew's ufw and cloud firewall decide | specs/094-shared-game-hosts/plan.md:166-175 |

The dashboards are the precedent for a web page over the VPN.

**R4. The filter covers Docker only, so a native game needs a new rule.** `network-filter` sits in
`DOCKER-USER` (packages/connectors/ssh-host/src/network-filter.ts, header). A native game's page is a host
process, so its traffic goes through `INPUT`, where ufw decides. On `wg-opscrewN`, ufw lets in only SSH
(ssh-host/src/steps.ts:1906), plus container-pool rules for published ports. So a native page needs
`ufw allow in on <wg> from <device> to <address> port <n> proto tcp`, in a hash-approved step, removed by
revoke and destroy. Publicly the page is closed only by the firewalls: ufw default deny (steps.ts:1270) and
the server's firewall. On the user's own server the plan must verify ufw is on with default deny, or refuse.
Not checked: whether every own-server path guarantees that.

**R5. What must change.**
- Grants must accept an admin port's name beside a service: the checks at grants.ts:121 and in
  placement.ts (`network.grants`), and an `access` value for a page (there is no read-only page).
- No database login and no generated password for a page: skip step 4; print the URL and how to get the
  first login.
- `publishedAddress`/`publishedOnNetwork` publish a companion's admin port on the WireGuard address when
  granted; `networkFilterRules` then works unchanged in kind.
- Native game: no publish step; the ufw rule of R4.
- The app itself: a second published port meets rolling deploys. `publicPorts` already demands
  `strategy: recreate` for that reason (public-ports.ts, `checkPublicPorts`). See open question 4.
- Approval text and title: "Let device X open the admin page Y", not "login".
- Limits that stay: a server without a public address (Cloudflare Tunnel) takes no device (grants.ts:165);
  mesh-only (Tailscale/Headscale) has no WireGuard devices or grants (placement.ts:1160).

## The plan field

**R6. Proposal: one top-level list.**

```yaml
adminPorts:                  # pages for the app's admins
  - name: dashboard          # `opscrew vpn grant laptop dashboard`; unique among services and admin ports
    port: 8080               # TCP, the port it listens on (a game: after portOffset)
    companion: grafana       # optional; absent: the app or the native game
    public:                  # absent (default): the private network only
      hostname: admin.example.com        # required: HTTPS only
      cloudflareAccess: { allowedEmails: [...] }   # exactly one of these three
      # allowedCidrs: [...]
      # basicAuth: { username: admin }
```

- A native game with `linuxgsm.ports`: `port` must be a `public: false` entry there, so offsets move it on
  shared hosts, as RCON's is (game-server.ts:2791, 3293). 7 Days to Die and KF2 both default to 8080, KF1
  and Red Orchestra to 8075.
- `cloudflareAccess` and `basicAuth` reuse 055's shapes (plan.ts:210, 230); no password enters the plan.
- A list of its own, not a flag on `publicPorts`, because `publicPorts` means "open to everyone" and must
  equal a game's public ports (game-server.ts:3362).
- Grants stay per device in `network.grants` as `{device, service: <name>, access}`.
- A first version can ship without `public` and add it later without a breaking change.

**R7. Refusals.** The same TCP port in any `publicPorts` or a `public: true` game port; 22, 80, 443; the
RCON or Telnet port; a database's port; a port whose page can be claimed or has a default password, until it
is changed (R12); MTA's `httpport` (R11); `public` without a domain.

## The games' pages

"First visitor can claim it" means: without a secret, a stranger can make themselves the admin.

| Page | Port (TCP) | On by default | HTTP/HTTPS | First login | Claimable |
| --- | --- | --- | --- | --- | --- |
| 7 Days to Die | 8080 | no | HTTP (unconfirmed) | in-game `createwebuser` | not by a web visitor (unconfirmed); see R8 |
| KF2 | 8080 | no | HTTP (community) | `AdminPassword` in ini, user `Admin` | no: blank means no login (unconfirmed) |
| MTA | 22005 | yes | HTTP | a server account in ACL `Admin` | no |
| KF1 | 8075 | yes in LGSM's config | HTTP (community) | `admin` + random password by LGSM | no |
| Red Orchestra | 8075 | no in LGSM's copy | HTTP (community) | `AdminPassword` in ini | unconfirmed |
| UT99 | 8076 | yes in LGSM's config | HTTP | `admin` / `admin` | yes, in effect |

**R8. 7 Days to Die.** `WebDashboardEnabled=false`, `WebDashboardPort=8080`, and `WebDashboardUrl` for use
behind a reverse proxy, which its comment shows with `https://` (LGSM configs `sdtd/serverconfig.xml:50-55`;
LinuxGSM uses the game's shipped file instead of this copy, LGSM `install_config.sh:275-277`). The dashboard
arrived in Alpha 21 (https://7daystodie.com/a21-official-release-notes/, search result; page not fetchable).
The first web user is made with `createwebuser` while connected in game
(https://community.7daystodie.com/threads/how-to-create-a-admin-user-for-dashboard.32645/, search result
only). A community wiki says the shipped `serveradmin.xml` opens `createwebuser` to level 1000, so any
player can make a web user of their own player level
(https://7d2dmodding.wiki.gg/wiki/Setting_Up_a_Dedicated_Server, not official, written for 3.1).
Unconfirmed: the protocol (no official statement), whether the server console or Telnet can create the
first user, and what a level-1000 web user sees. Check live before a public option.

**R9. Killing Floor 2.** `[IpDrv.WebServer]` `ListenPort=8080`, `bEnabled=false` (LGSM configs
`kf2/KFWeb.ini`). `AdminPassword=` is blank (`kf2/LinuxServer-KFGame.ini:32`). LinuxGSM has no
`install_config.sh` branch for KF2, so it sets no password. That a blank password blocks login and that the
user is `Admin` comes from a search summary of Tripwire's wiki
(http://www.wiki.killingfloor2.com/index.php?title=Dedicated_Server_%28Killing_Floor_2%29; the page refused
the fetch). HTTPS: no source found.

**R10. Killing Floor 1, Red Orchestra, Unreal Tournament 99** (the engine's `UWeb` server).
- KF1: `bEnabled=True`, `ListenPort=8075`, `AdminName=admin`, `AdminPassword=ADMINPASSWORD` (LGSM configs
  `kf/Default.ini:303, 496-497, 512`). LinuxGSM replaces the placeholder with `admin` plus 8 random
  characters (LGSM `install_config.sh:146, 569-572`). So the page is already running, closed by the firewall.
- Red Orchestra: the copy has `bEnabled=False`, `ListenPort=8075`, empty `AdminName` (`ro/default.ini:299,
  487-488`). LinuxGSM has no install branch for it, so the game's shipped file applies; its values are
  unconfirmed. Tripwire's wiki refused the fetch.
- UT99: `bEnabled=True`, `ListenPort=8076`, `AdminUsername=admin`, `AdminPassword=admin`
  (`ut99/Default.ini:515-516, 523-524`); the replacement above doesn't touch these lines. OldUnreal's guide
  warns that someone will take over a server left at admin/admin
  (https://www.oldunreal.com/wiki/index.php?title=UnrealTournament_Server_Guide, community project).
  **Today the firewall is all that protects these; this feature must set a password before any grant.**
- That `UWeb` uses HTTP Basic (the browser's login prompt) is not confirmed by any source read.

**R11. Multi Theft Auto.** `httpport` 22005, `httpserver` on (LGSM configs `mta/mtaserver.conf`;
https://wiki.multitheftauto.com/wiki/Server_mtaserver.conf). The `webadmin` resource starts by default and
is "accessible only via HTTP" (https://wiki.multitheftauto.com/wiki/Resource:Webadmin). Login is HTTP Basic
against server accounts; without it the visitor is the guest; failed logins are rate limited
(https://github.com/multitheftauto/mtasa-blue `Server/mods/deathmatch/logic/CHTTPD.cpp:451-475`, master).
`auth_serial_http` (on) also requires an authorized serial for `Admin` accounts from a new address, with
`127.0.0.1` excepted (`mtaserver.conf:248-254`), so the owner's device needs authorizing, and a proxy on the
same host would skip the check.
**The same port serves players' resource downloads** when `httpdownloadurl` is empty (mtaserver.conf's
comment, mtasa-blue master). So it can't be VPN-only or protected as a whole without breaking joins. MTA
doesn't fit this field unless downloads move to another web server. That would be work of its own.

**R12. Refuse-until-set.** No source read shows any of the six letting the first web visitor choose the password. UT99's admin/admin
is as bad, and KF2/RO with blank values give no login. The rule should be: a password OpsCrew generated (or
saw the user set) before a grant or `public`.

## Public: the least protection

**R13. HTTPS is the floor.** These pages speak HTTP (R8-R11), and Caddy's docs say "basic auth is not secure
over plain HTTP" (https://caddyserver.com/docs/caddyfile/directives/basic_auth). The same holds for any
login form.

| Protection | Without a domain | Breaks a page? | Protects against |
| --- | --- | --- | --- |
| HTTPS on its own hostname | no (see below) | unconfirmed per page | eavesdropping only; anyone can try to log in |
| Basic Auth in front | possible, but useless without HTTPS | yes for MTA; likely KF1/RO/UT | strangers reaching the page |
| Cloudflare Access | no | ports in URLs stripped; needs 443 | strangers, by email identity |
| Address allowlist | yes | no | strangers; no encryption |

- **Without a domain.** Let's Encrypt issues certificates for public IP addresses (short-lived, about 6
  days; https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability). Caddy's documented default for
  an IP is its local CA (https://caddyserver.com/docs/automatic-https). Whether OpsCrew's edges can get the
  Let's Encrypt kind is unconfirmed. So: no domain, no public option in the first version.
- **Basic Auth.** A request has one `Authorization` field for the origin (RFC 9110 11.6.2), and a reverse
  proxy is the origin to the browser. So a Basic login in front of a page that logs in with Basic collides
  (my inference; not tested). `security.basicAuth` exists only behind OpsCrew's edge (plan.ts:3907).
- **Cloudflare Access.** Needs a public hostname in a zone on Cloudflare
  (https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/),
  and "does not support port numbers in URLs"
  (https://developers.cloudflare.com/fundamentals/reference/network-ports/). So the page gets its own
  hostname on 443, and the origin must not be reachable around Cloudflare (055 already demands this).
- **Allowlist.** `publicPorts` has no source field today (public-ports.ts:47), so it needs new firewall work
  for each provider and ufw. Home addresses change.
- **A native game has no web edge** (public-ports.ts:221: "A native game serves none"). Every public variant
  with HTTPS needs an edge added to the game host. That is the larger part of the public work.

## HTTP or a certificate inside WireGuard

**R14.** WireGuard already encrypts and authenticates the path. A browser still treats `http://10.x` as not a
secure context: only loopback and `localhost` are excepted, so service workers and other APIs are
unavailable (https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts). Chrome 154's default
"Always Use Secure Connections" warns about public sites only; private addresses are exempt
(https://blog.google/security/https-by-defau/). Users with the strict setting do get a warning
(https://security.googleblog.com/2025/07/advancing-protection-in-chrome-on.html). The address bar will still
show the page as not secure (not verified per browser).

A certificate there needs either a local CA installed on every device (Caddy's docs, above) or a public
name pointing at a private address with DNS-01, which is extra credentials and setup. Public CAs don't
validate a private address.

## Recommendation

1. **Ship VPN-only first**, with `adminPorts` (no `public` yet, or `public` refused), 7 Days to Die first,
   then KF2 and KF1. Plain HTTP inside WireGuard; the output says the tunnel encrypts it and why the browser
   may still say "not secure". Each grant is a plan approved by hash that names the admin page.
2. **Public afterwards:** HTTPS on its own hostname (domain required) **plus** a gate in front: Cloudflare
   Access where the domain is on Cloudflare, else an address allowlist. Basic Auth only for a page checked
   live not to use `Authorization`. Never plain HTTP publicly. HTTPS with only the page's own login is not
   enough: UT99 ships admin/admin, and the lockout behaviour of most of these pages is unknown.
3. **Leave MTA out** until players' downloads move off its port.

## Open questions

1. **Founder:** is the floor in recommendation 2 (HTTPS and a gate) right? It means no public page without a
   domain.
2. **Founder:** may `public` ship after VPN-only? The roadmap entry (line 147) asks for both.
3. **Founder (safety model):** a device grant to a host process adds a ufw opening on the WireGuard
   interface. Also, should Beszel's and Portainer's every-device access stay as the exception?
4. The app's own second port: require `strategy: recreate`, or publish it another way? A private page that
   is only a path on `app.port` isn't covered by a port field at all.
5. Mesh-only apps: refuse, or cover through the generated ACL?
6. Live checks: 7 Days to Die's protocol, first-user path and player-level web users; `UWeb`'s login scheme;
   Red Orchestra's shipped values; KF2's blank password.
7. Who sets the first password for KF2, RO and UT99: OpsCrew generates it and writes the ini (my
   suggestion), or the user?
