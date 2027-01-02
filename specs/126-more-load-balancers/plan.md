# Implementation plan: load balancers of more providers (126)

## Decisions (lead, 2027-01-02)

- **D1. One contract, no provider's id in shared code.** The facts a balancer needs are fields of `loadBalancer` in the
  provider's `declaration.json`, its module is `load-balancer/` in the package, and its health comes through
  `loadBalancers` of the connector. New fields say whether it checks its own port (`checkPort: own | traffic`), and
  what joining the private network does to a running server. What in `iac-templates` and `agents` still assumes
  Hetzner or DigitalOcean moves into these.
- **D2. The check on the traffic port** (Linode, UpCloud). `app-proxy` already holds the gate's listener. A second
  service in the same kamal-proxy sends one path (`--path-prefix`, in the pinned version) to it, so the gate, its
  on/off file and the drain stay as they are. The path is OpsCrew's own, can't collide with the app's, and says
  only 200 or 503. A plan whose app serves that path is refused.
- **D3. Retries and waits** come from the same constants for every provider (112's D3). A provider whose checks
  can't be set to them doesn't qualify.
- **D4. Open connections.** Where the provider has the choice (Scaleway, UpCloud), the module keeps them when a check
  fails. Elsewhere the guide says that it isn't documented. The drain is OpsCrew's own either way.
- **D5. TLS** ends at the balancer with the Cloudflare Origin CA certificate. As today, OpsCrew gives the provider the key
  through its API and the module only names the certificate (UpCloud, OVHcloud, and Scaleway in a step after the
  balancer is made). Linode takes the key only inside the resource, so there it is in the state, which has to be
  OpenTofu's encrypted one. The key is nowhere on a server. Where it goes is a field of the declaration.
- **D6. Canary: each server splits** (research R13, A). kamal-proxy on every server already sends the same visitor to
  the same release, by a hash of the `kamal-rollout` cookie. Only the cookie is missing, since the balancer skips
  the front proxy. With both set, each web server runs the app's pinned Caddy between port 18090 and kamal-proxy,
  which sets that cookie exactly as the front proxy does, from one function. Weights in the balancer are not
  used: three of six lack them, an abort would need the provider's token, and a visitor could change release.
- **D7. Turning a canary on or off in the plan** changes who listens on port 18090. Each server leaves the load first
  (its gate), changes, and comes back healthy before the next one.
- **D8. A lost main server.** The replacement is made and filled as today, with the gate closed. Then one infrastructure
  plan puts it in the balancer's targets in the lost one's place, and the gate opens once the app is healthy. The
  remaining servers' targets must be unchanged in that plan, or it is refused before the approval. DNS stays.
- **D9. Who leads meanwhile.** Copies that started by themselves (112, FR-11204) keep serving. The new main server first
  brings up the release that they run, so two releases never mix because of the replacement. Its controllers
  start last, and take over from the state they find (FR-11205).
- **D10. No change of the safety model.** Every step is a plan approved by hash. Nothing acts by itself that doesn't
  today. If the building shows otherwise, it stops and goes to the founder.
- **D11. Not proved until a live test:** the time each provider takes, open connections, and every target failing at
  once. The guide marks them, as in 112.

- **D12. Joining** (research R17). Scaleway: nothing to do. OVHcloud: the interface is configured by a host plan, matched by
  its MAC address, with no default route and no DNS from it; the change undoes itself unless OpsCrew reaches the
  server again over its public address within two minutes. UpCloud: the same file, and a soft stop that OpsCrew
  asks for and waits on, never a forced one. Linode: OpsCrew reboots the server after the address is added. A
  server with the newer "Linode interfaces" is refused before anything changes. The approval says that
  Linode's private address can't be removed.
- **D13. Prices** come from the provider's API or public catalogue where there is one. UpCloud's page can't be read by a
  program; its price is checked by hand before the release.

## Shared files

`packages/contracts` and the declaration schema (D1), `packages/plan-schema/src/placement.ts` (the canary's refusal and the
reserved path). Approved by the lead.

## Constitution check

- **I:** D10. **IV:** D5; the gate's path says nothing about the app. **X:** a new container only with a canary behind a
  provider's balancer (D6), from an image already pinned.
