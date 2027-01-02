# Research: load balancers of more providers (126)

Read on 2027-01-02. Code and docs from the local checkout of `main` at `05a268976`. No product code was
run or changed. No cloud resource was made and nobody logged in. No live provider behaviour was tried.
"Not documented" means the pages read here don't say it. It doesn't mean the provider can't do it.
"Excerpt" marks a fact taken from a search result of an official page, not from the page itself
(several price pages refused the fetch). Check those again before a price goes into a plan.

Scope: `specs/roadmap.md` entries `126` and `112`; facts of 112 are in
[112's research](../112-provider-load-balancing/research.md).

**The promise:** no server holds a key that can change the balancer. Servers join and leave the traffic
only by what the balancer's own health check sees.

## What 112 needs from a balancer

**R1.** What was built (`packages/iac-templates/src/runtime/health-gate.ts`,
`packages/providers/{hetzner,digitalocean}/load-balancer/main.tf`):

- TLS ends at the balancer with the Cloudflare Origin CA certificate. It sends plain HTTP over a private
  network to `app-proxy:18090`.
- The health check is HTTP, on **its own port** 18091 (the gate). The gate answers 503 while a copy is out.
  Port 18090 keeps serving open requests.
- Retries are a fixed 3. The drain wait is `interval x 3 + drainSeconds`.
- OpenTofu lists every kept web server as a target for good.
- Code reads the provider's facts from `loadBalancer` in `declaration.json` (`defaultSize`, `sizes`,
  `priceKey`, `currency`, `minHealthIntervalSeconds`, `sourceFiltering`) and from
  `terraform.loadBalancerModule`. There is also a read-only health API
  (`packages/contracts/src/connector.ts:377`, `:459`).

**R2. The check port decides the gate's shape.** Where a balancer can't check another port than the one it
sends visitors to, one of two things is needed:

- an HTTP check on a path of its own on the traffic port, which the server answers 503 while out (a new
  gate, in front of the traffic listener); or
- for TCP checks only, refusing new connections on the traffic port while out. Whether open connections
  then survive at the balancer is not documented by any provider that needs this.

## Part 1: the providers (all read 2027-01-02)

### Sources

- Linode [LN-1] https://techdocs.akamai.com/cloud-computing/docs/nodebalancer
  [LN-2] https://techdocs.akamai.com/cloud-computing/docs/configuration-options-for-nodebalancers
  [LN-3] https://techdocs.akamai.com/cloud-computing/docs/getting-started-with-nodebalancers
  [LN-4] https://techdocs.akamai.com/cloud-computing/docs/using-proxy-protocol-with-nodebalancers
  [LN-5] https://www.akamai.com/cloud/pricing/nodebalancers
  [LN-6] https://raw.githubusercontent.com/linode/linode-api-docs/development/openapi.json
  [LN-7] https://github.com/linode/terraform-provider-linode/tree/main/docs/resources
  (`nodebalancer`, `nodebalancer_config`, `nodebalancer_node`, `lock`)
- Vultr [VU-1] https://docs.vultr.com/vultr-load-balancer-feature-reference
  [VU-2] https://github.com/vultr/terraform-provider-vultr/blob/master/website/docs/r/load_balancer.html.markdown
  [VU-3] https://www.vultr.com/products/load-balancers/ (excerpt)
- Scaleway [SC-1] https://github.com/scaleway/docs-content/tree/main/pages/load-balancer
  (`faq`, `concepts`, `reference-content/configuring-health-checks`, `configuring-backends`,
  `load-balancers-limitations`, `public-private-accessibility`)
  [SC-2] https://github.com/scaleway/terraform-provider-scaleway/tree/master/docs/resources
  (`lb`, `lb_ip`, `lb_backend`, `lb_frontend`, `lb_acl`, `lb_private_network`)
  [SC-3] https://www.scaleway.com/en/pricing/network/ (excerpt)
- UpCloud [UC-1] https://developers.upcloud.com/api/1.3/upcloud-openapi.json
  [UC-2] https://developers.upcloud.com/1.3/17-managed-loadbalancer/
  [UC-3] https://github.com/UpCloudLtd/terraform-provider-upcloud/tree/main/docs/resources
  [UC-4] https://upcloud.com/pricing/ (excerpt)
  [UC-5] https://upcloud.com/docs/guides/managed-load-balancer-forwarding-client-ip/ (excerpt)
- IONOS [IO-1] https://docs.ionos.com/cloud/network-services/network-load-balancer/overview
  [IO-2] https://docs.ionos.com/cloud/network-services/network-load-balancer/configure-nlb
  [IO-3] https://docs.ionos.com/cloud/network-services/application-load-balancer/how-tos/create-target-groups
  [IO-4] https://cloud.ionos.com/network/application-load-balancer
  [IO-5] https://docs.ionos.com/cloud/support/general-information/price-list/ionos-cloud-eur-en
  (version v2026-12-01)
  [IO-6] https://github.com/ionos-cloud/terraform-provider-ionoscloud/tree/master/docs/resources
- OVHcloud Public Cloud [OV-1] https://docs.ovhcloud.com/en/guides/public-cloud/network-services/load-balancer-concepts
  [OV-2] https://docs.ovhcloud.com/en/guides/public-cloud/network-services/getting-started-load-balancer
  [OV-3] https://docs.ovhcloud.com/en/guides/public-cloud/network-services/weight-load-balancer-member
  [OV-4] https://www.ovhcloud.com/en/public-cloud/load-balancer/
  [OV-5] https://www.ovhcloud.com/en/public-cloud/prices/ (excerpt)
  [OV-6] https://github.com/ovh/terraform-provider-ovh/tree/master/docs/resources (`cloud_loadbalancer*`)
- OVHcloud Load Balancer, called IPLB here [IP-1] https://www.ovhcloud.com/en/network/load-balancer/
  [IP-2] https://github.com/ovh/terraform-provider-ovh/tree/master/docs/resources (`iploadbalancing*`)
- Kamatera [KA-1] https://www.kamatera.com/products/load-balancers/
  [KA-2] https://github.com/Kamatera/terraform-provider-kamatera/tree/master/docs
- Contabo [CT-1] https://docs.contabo.com/docs/network-services/load-balancer/
  [CT-2] https://api.contabo.com/
  [CT-3] https://contabo.com/blog/contabo-wrapped-2026-the-year-we-built-for-bigger-workloads/
  [CT-4] https://github.com/contabo/terraform-provider-contabo/tree/main/docs
- netcup [NC-1] https://www.netcup.com/en/helpcenter/documentation/server/network-server
  [NC-2] https://helpcenter.netcup.com/en/wiki/server/ip (excerpt)
- Proxmox [PX-1] https://pve.proxmox.com/pve-docs/pve-admin-guide.html (excerpts)
  [PX-2] https://pve.proxmox.com/wiki/Roadmap (excerpt)

### R3. Is there one, with an API and a resource

Versions are the newest release on GitHub. The pin is what OpsCrew's server module uses today.

| Provider | Product | API | Resource (newest; pin) |
|---|---|---|---|
| linode | NodeBalancer [LN-1] | yes [LN-6] | `linode_nodebalancer`, `_config`, `_node` (v4.11.0; `~> 4.10.0`) [LN-7] |
| vultr | Load Balancer [VU-1] | yes [VU-2] | `vultr_load_balancer` (v2.34.1; `~> 2.33.2`) [VU-2] |
| scaleway | Load Balancer [SC-1] | yes | `scaleway_lb`, `_ip`, `_backend`, `_frontend`, `_private_network` (v2.97.0; `~> 2.49.0`) [SC-2] |
| upcloud | Managed Load Balancer | yes [UC-1] | `upcloud_loadbalancer`, `_backend`, `_frontend`, `_static_backend_member` (v5.53.0; `~> 5.49`) [UC-3] |
| ionos | Network (NLB) and Application (ALB) Load Balancer | yes | `ionoscloud_networkloadbalancer`, `ionoscloud_application_loadbalancer`, `_forwardingrule`, `ionoscloud_target_group` (v6.7.44; `~> 6.7.42`) [IO-6] |
| ovhcloud | Public Cloud Load Balancer (Octavia) | yes | `ovh_cloud_loadbalancer`, `_listener`, `_pool`, `_pool_member` (v2.27.0; the files are also at v2.25.0; `~> 2.25.0`) [OV-6] |
| ovhcloudvps | OVHcloud Load Balancer (IPLB), a separate service | yes | `ovh_iploadbalancing`, `_http_farm`, `_http_farm_server`, `_tcp_farm`, `_refresh` and more [IP-2] |
| kamatera | "Cloud Load Balancers" [KA-1] | resize by API is mentioned; no endpoints documented | none (v0.9.4 has `server` and `network` only) [KA-2] |
| contabo | Load Balancer, "Labs", no SLA, Hub Europe, one per customer [CT-1] | guide says "Control Panel and API"; the published API spec has no such endpoint [CT-2] | none (v0.1.44) [CT-4] |
| netcup | none documented; failover IPs can be routed to another server [NC-1, NC-2] | - | none |
| proxmox | none in Proxmox VE; HTTP ingress is a roadmap item [PX-1, PX-2] | - | none |

netcup and Proxmox are left out of the tables below.

### R4. Layers, TLS and PROXY protocol

| Provider | L4 / L7 | TLS passthrough | PROXY protocol to targets |
|---|---|---|---|
| linode | TCP / HTTP, HTTPS (1.1) | yes, TCP mode [LN-1, LN-2] | v1, v2, TCP mode only [LN-4] |
| vultr | TCP / HTTP, HTTPS | yes, TCP [VU-1] | on or off; version not documented [VU-1, VU-2] |
| scaleway | TCP / HTTP | yes, TCP [SC-1] | v1, v2, v2-ssl, v2-ssl-cn [SC-1, SC-2] |
| upcloud | `tcp` / `http` modes [UC-1] | not documented by that name; `tcp` mode is a layer 4 proxy [UC-3] | v1, v2 [UC-1] |
| ionos NLB | TCP only [IO-1] | yes by design (layer 4) [IO-1] | none, v1, v2, v2ssl, per target [IO-6] |
| ionos ALB | L7 [IO-4] | not documented | per target in the target group [IO-6] |
| ovhcloud | TCP / HTTP, HTTPS, TERMINATED_HTTPS | TCP listener and pool; the word "passthrough" is not used [OV-1] | PROXY and PROXYV2 pools [OV-1] |
| ovhcloudvps | TCP, UDP / HTTP farms | TCP farm [IP-2] | v1, v2, v2-ssl, v2-ssl-cn [IP-2] |
| kamatera | TCP, UDP, HTTP, HTTPS; offloading | not documented [KA-1] | not documented |
| contabo | TCP, TLS / HTTP, HTTPS | yes, "TLS" listener [CT-1] | not available in Labs [CT-1] |

### R5. Health checks, removal and open connections

| Provider | Kinds | Own check port | Interval; failures to remove | Open connections |
|---|---|---|---|---|
| linode | TCP, HTTP status, HTTP body; also passive [LN-2] | **no** (no such field) [LN-6, LN-7] | 2-3600 s; 1-30 [LN-2] | not documented for a failed check. Node mode `drain`: no new traffic, pinned connections go on [LN-6] |
| vultr | HTTP, HTTPS, TCP [VU-1] | yes, `port` [VU-2] | default 15 s; default 5; minimum not documented [VU-2] | not documented |
| scaleway | TCP, HTTP, HTTPS and database kinds [SC-1] | yes, `health_check_port` [SC-2] | at least 1 s; default 3. The Terraform default is 60 s and 2 retries, so set both [SC-1, SC-2] | a choice: `none` or `shutdown_sessions` [SC-2] |
| upcloud | TCP, HTTP [UC-1] | **no** (no such field) [UC-1] | 1-86400 s; 1-100 [UC-1] | a choice: empty or `shutdown-sessions` [UC-1]; the words for each are not documented |
| ionos NLB | **TCP only** [IO-1] | no [IO-6] | default 2000 ms; retries 3 [IO-2, IO-6] | not documented |
| ionos ALB | TCP, HTTP path with expected status or body [IO-3] | no [IO-6] | default 2000 ms; retries 3 [IO-3] | not documented |
| ovhcloud | HTTP, HTTPS, TCP, PING, TLS-HELLO [OV-1] | yes, per member `monitor.port` [OV-6] | `delay` seconds; 1-10 [OV-6] | not documented for a failed check. Weight 0 keeps existing connections [OV-3] |
| ovhcloudvps | HTTP, TCP, and others [IP-2] | `probe.port` exists; its text is unclear [IP-2] | **30-3600 s**; failure count not documented [IP-2] | `on_marked_down: shutdown-sessions` is a choice [IP-2] |
| kamatera | HTTP, TCP, UDP, string match [KA-1] | not documented | not documented | not documented |
| contabo | **passive only** [CT-1] | no | 5 failures, then about 30 s paused. A server that accepts a connection and then fails is not detected [CT-1] | not documented |

The time until a dead target gets no traffic is about interval times failures. No provider documents an
exact time.

### R6. Targets

| Provider | By private address | Where | Limits | Listed before it exists or is healthy |
|---|---|---|---|---|
| linode | private IPv4, VPC ("may not be available to all users"), or public IPv6 [LN-1, LN-7] | same data center [LN-3] | Basic: 1,000 nodes a port, 10,000 connections (excerpt of [LN-1]) | by `address:port`; not documented |
| vultr | instances in a VPC [VU-1] | same location [VU-1] | 15 forwarding rules; instance limit not stated [VU-1] | by instance ID [VU-2], so it must exist (inference) |
| scaleway | yes, Private Network [SC-1] | same region and VPC [SC-1] | per size [SC-1]; 50,000 sessions per server and port | by IP (`server_ips`); not documented |
| upcloud | static member IP on a private network [UC-2] | same zone [UC-2] | 1,000 or 50,000 sessions a node [UC-4] | by IP; `enabled` flag; not documented |
| ionos | private target LAN [IO-1] | same virtual data center [IO-6] | weight 0-256; counts not documented | by IP; not documented |
| ovhcloud | private subnet [OV-1] | 1-AZ, 3-AZ or Local Zone regions [OV-2] | size S: 10k sessions [OV-4] | by IP; a member without a monitor is `NO_MONITOR` [OV-1]; not documented further |
| ovhcloudvps | public address, or vRack. Whether a VPS can join a vRack is not documented | any OVHcloud server, any data center [IP-1] | Pack 1: 10 servers a farm (excerpt of [IP-1]) | by address; not documented |
| kamatera | not documented | backends may be outside Kamatera [KA-1] | throughput per size [KA-1] | by IP; not documented |
| contabo | **no**: public IPv4 only [CT-1] | own Contabo servers only [CT-1] | 10 [CT-1] | not documented |

### R7. Address, deletion protection, redundancy

| Provider | Static address | Deletion protection | Redundancy, in the provider's words |
|---|---|---|---|
| linode | IPv4 and IPv6. A reserved IPv4 stays after deletion [LN-1] | yes, `linode_lock` on a `nodebalancer` [LN-7] | "Highly available with built-in redundancy" [LN-1] |
| vultr | IPv4 and IPv6 shown [VU-2]; reserving them is not documented | not documented | not documented beyond "fully managed"; `nodes` 1-99, odd [VU-2] |
| scaleway | flexible IPv4, IPv6 optional; kept after deletion if wanted [SC-1] | not documented | "a replica Load Balancer is immediately spawned" and takes the IP [SC-1] |
| upcloud | floating public IPv4 only [UC-2]; networks are IPv4 only [UC-3] | not documented | "Production" plans have 2 or more nodes; the smaller plans have 1 [UC-4] |
| ionos | reserved public IP [IO-2]; IPv6 not documented | not documented | NLB: "deployed in a highly available setup" [IO-1]. ALB: not documented on the pages read |
| ovhcloud | floating IP, attached to the balancer [OV-1, OV-2]; IPv6 not documented | not documented | "built on a distributed architecture", 99.99% SLA [OV-4] |
| ovhcloudvps | fixed IPv4 and IPv6 [IP-1] | not documented | multi-active across regions; SLA 99.5% on Pack 1 [IP-1] |
| kamatera | not documented | not documented | not documented |
| contabo | its own IPv4; no IPv6 servers [CT-1] | not documented | "runs with a hot standby of its own" [CT-3] |

### R8. The visitor's address and blocking other paths

| Provider | Visitor's address | Filter who reaches the balancer | Servers closed to all else |
|---|---|---|---|
| linode | PROXY (TCP); header in HTTP mode not documented on the pages read | Cloud Firewall, inbound [LN-3] | private or VPC addresses [LN-1] |
| vultr | `X-Forwarded-For` by default, or PROXY [VU-1] | balancer firewall rules, with a `cloudflare` source [VU-1, VU-2] | VPC [VU-1] |
| scaleway | `X-Forwarded-For`, or PROXY [SC-1] | frontend ACLs by source range [SC-2] | Private Network [SC-1] |
| upcloud | forwarded headers by a frontend rule [UC-3, UC-5] | frontend rules with `src_ip` [UC-3] | private network [UC-2] |
| ionos NLB | PROXY only; else NAT [IO-1] | no: its rules are automatic and can't be changed [IO-1] | target LAN and NIC firewall rules [IO-1] |
| ionos ALB | header not documented | `SOURCE_IP` rule conditions [IO-6] | target LAN |
| ovhcloud | `insert_headers.x_forwarded_for`, or PROXY [OV-6] | listener `allowed_cidrs` [OV-6] | private subnet [OV-1] |
| ovhcloudvps | `X-Forwarded-For` (HTTP) or PROXY [IP-1] | not documented on the pages read | a firewall on the VPS that admits the balancer's addresses (`iploadbalancing_nat_ips` data source) [IP-2] |
| kamatera | not documented | not documented | not documented |
| contabo | not documented; no PROXY [CT-1] | not documented | targets are public |

### R9. Smallest price a month

| Provider | Price | Currency and VAT | Traffic |
|---|---|---|---|
| linode | 10 (0.015 an hour) [LN-5] | USD; VAT not documented | no charge for outbound data processing [LN-5] |
| vultr | 10, may differ by location (excerpt, [VU-3]) | USD; VAT not documented. Whether more `nodes` cost more: not documented | billed on the instances (excerpt) |
| scaleway | LB-S 0.0274 an hour, about 20, plus IPv4 0.005 an hour (excerpt, [SC-3]) | EUR; VAT not documented | 200 Mbit/s; a traffic charge is not documented |
| upcloud | Essentials 0, Development 10 (1 node each); Production S 30 (2 nodes) (excerpt, [UC-4]) | EUR; VAT not documented | not documented |
| ionos | 0.02 an hour a forwarding rule, about 14.60, NLB and ALB [IO-4, IO-5]; reserved IPv4 5 per 30 days | EUR, without tax [IO-5] (ALB EUR rate from an excerpt) | no processing fee; ordinary outbound traffic: 2 TB free, then per GB [IO-5] |
| ovhcloud | size S 0.0095 an hour, about 6.94; floating IP about 2.33; the gateway's price was not read (excerpt, [OV-5]) | USD, without VAT | not documented |
| ovhcloudvps | from 22.99 [IP-1] | USD; VAT not documented | 2 TB, then 0.0111 a GB [IP-1] |
| kamatera | from 19 [KA-1] | USD; VAT not documented | incoming free; outgoing not documented |
| contabo | 0, "free for now" [CT-3] | - | unlimited [CT-3] |

### R10. Weights and sticky sessions

| Provider | Weights | Sticky |
|---|---|---|
| linode | 1-255 [LN-7] | client table or cookie [LN-2] |
| vultr | not documented | cookie [VU-1] |
| scaleway | not documented | cookie or source IP [SC-1] |
| upcloud | 0-100 [UC-1] | cookie [UC-1] |
| ionos | 0-256 [IO-6] | `SOURCE_IP` algorithm [IO-2, IO-3] |
| ovhcloud | 0-256 [OV-3, OV-6] (the guide also says 1-256) | cookie, app cookie or source IP [OV-6] |
| ovhcloudvps | yes [IP-2] | cookie or source IP [IP-2] |
| kamatera | not documented | "session persistence" [KA-1] |
| contabo | not documented | not available in Labs [CT-1] |
| hetzner (built) | none in the Terraform provider | cookie (`hcloud_load_balancer_service`) |
| digitalocean (built) | none in the Terraform provider | cookie (`digitalocean_loadbalancer`) |

The last two rows are from
https://github.com/hetznercloud/terraform-provider-hcloud/blob/main/docs/resources/load_balancer_service.md
and
https://github.com/digitalocean/terraform-provider-digitalocean/blob/main/docs/resources/loadbalancer.md.

### R11. Verdict

| Provider | Verdict | Why, or what would settle it |
|---|---|---|
| vultr | **qualifies** | HTTP check on its own port; 112's gate fits. Redundancy and open connections are not documented. No VAT or node price read |
| scaleway | **qualifies** | HTTP check on its own port; drain is a setting. Redundancy is replacement, not a standby |
| ovhcloud | **qualifies** | member monitor port; weights. Needs a gateway and floating IP. Open connections not documented |
| linode | **qualifies, with another gate** | no check port. An HTTP check path on the traffic port can carry the gate (R2) |
| upcloud | **qualifies, with another gate** | the same. Only "Production" plans (30 EUR) have two nodes |
| ionos ALB | **unclear** | HTTP check, no check port (gate as linode). Settle: redundancy in words, that a 503 takes a target out, and the visitor's address header. NLB doesn't fit 112: TCP checks only, no source filter |
| ovhcloudvps | **unclear** | IPLB probes every 30 s at the fastest. Settle: failure count, what `probe.port` does, private path to a VPS. With 3 failures removal takes about 90 s (assumption) |
| kamatera | **doesn't** | no Terraform resource, no documented API for creating one or for its targets and checks |
| contabo | **doesn't** | no active health check, so a gate can't take a copy out. Also public targets only, no API endpoint in the spec, no resource, Labs |
| netcup | **doesn't** | no managed balancer documented |
| proxmox | **doesn't** | no balancer in the product |

"Qualifies" means on paper. 112's own open point (T11205, a real-balancer trial) applies to each.

## Part 2: canary releases behind a provider's balancer

### R12. How a canary works today

- `scaling.canary.enabled` adds a `canary` Compose profile, a deploy mode `canary` and a cookie rule in
  the front proxy (`docs/guide/scaling.md`, "Canary and percentage rollouts").
- `canary start` dispatches the deploy workflow, approved by a hash. It runs the release command, then
  starts the canary on **every web server**. Each server's `app-proxy` gets `rollout deploy`,
  `rollout set --percent` and `rollout enable` (`packages/iac-templates/src/workflow/switch.ts:2315-2319`).
- The split is made by each server's `kamal-proxy`: an FNV-32a hash of the `kamal-rollout` cookie against
  the percentage. A request without the cookie goes to the current release
  (https://github.com/basecamp/kamal-proxy/blob/v0.10.2/internal/server/rollout_controller.go). So every
  server decides the same way for the same visitor, with no shared state.
- The cookie is set by the front proxy on `app` (Caddy, nginx or OpenLiteSpeed).
- `set`, `promote` and `abort` are host plans over SSH from the user's computer, approved by hash
  (`packages/agents/src/scaling/canary.ts`, `packages/connectors/ssh-host/src/canary.ts`).
- `abort` is a command somebody runs. No automatic abort of a running canary was found. A start that
  fails is cleaned up by the workflow.
- The autoscaler and self-start wait while a canary runs.
- ADR 0042 says nothing else about canaries behind a balancer. The plan check refuses the pair
  (`packages/plan-schema/src/placement.ts`, around line 909) because the balancer skips the proxy that
  sets the cookie.

### R13. Ways behind a balancer without a key on any server

| | A. Each server splits | B. Weights in the balancer | C. A canary target counted in by its health check |
|---|---|---|---|
| How | something on each web server's request path sets the cookie; `kamal-proxy` splits as today | the canary is a member of its own; an approved plan sets weights | a listed target's gate opens only during a canary |
| Share | 1-99% of visitors, as today | by integer weights, roughly 1-99%, by requests or connections | its part of the targets: 50% with 2, 33% with 3; other shares only with weights set in advance |
| Providers | any balancer | linode, upcloud, ovhcloud, ionos, IPLB. Not Hetzner, DigitalOcean; not documented for vultr, scaleway | any with a health check |
| Same visitor, same version | yes (cookie hash) | only with the balancer's sticky sessions | only with the balancer's sticky sessions |
| Undo at once | `canary abort` over SSH on each server, as today | a second apply by whoever holds the provider token; `opscrew provision` must not put old weights back | close the gate: interval x failures, plus open connections. A canary that fails its check leaves by itself |
| Who can undo by itself | nobody today; a program on a server could, with no cloud key | nobody on a server (that would need a key) | the balancer, for health failures only; not for errors the check doesn't see |
| New parts | a cookie-setting layer on copies. There is no Caddy on this path today: `app-proxy` is `kamal-proxy` plus a small Perl gate | members per release, weight plans, an abort plan | a server (or a second port as a member of its own) that runs the new release; most balancers have one target port per service |
| Safety model (Principle I) | host plans by hash, as today. No new standing approval | every change is a provider change, so it needs a plan approved by hash. A pipeline that applies it would hold a provider token; no workflow template holds one today (a `grep` of `packages/iac-templates/src/workflow`), and a runner on a server would break the promise. An abort approved in advance would be new wording | opening and closing a gate is a host change: a hash-approved plan. An automatic close would be a new bounded operation |

Notes:

- A: the first request of a new visitor has no cookie, so it goes to the current release. The cookie
  could also come from the app itself; then nothing is added on the server, but OpsCrew can't check it.
- B: two members on one address with two ports is an inference from the `address:port` form. It was not
  tried.
- All three keep today's rule for migrations: both releases use one database, so changes must only add.

## Part 3: a lost main server, and deploys while it is down

### R14. What is on the main server (`app`)

| Thing | On `app` | Elsewhere |
|---|---|---|
| Deploy entry point | the workflow runs the upload, the pre-release snapshot and the release command there first, then the copies one by one (`docs/guide/scaling.md`, "Serial rolling deploys") | the workflow reaches each copy by SSH itself (`copy_server_sh`, `SERVER_HOST_<NAME>`) |
| Database and services | unless `services[].server` places them elsewhere | a standby, if set up; promoted by hand |
| Scheduled jobs | cron and `single: true` workers, always (`scaling.md:88-89`) | none |
| Scaling programs | autoscaler, pool program, crash-loop rollback, with their state and the copy-control keys | each kept copy has the self-start timer |
| Pool's provider token | yes, for servers on demand | the user's computer |
| Registry login | none stored: the workflow logs in on each server with its own token and logs out | the same on copies. Created servers get the image from `app` |
| Images | its own | each kept copy holds the release it runs |
| Settings (`.env`) | its own | each copy has its own; created servers get theirs from `app` |
| Snapshots | `.snapshots` on `app` for what runs there (`docs/guide/snapshots.md`) | a database on another server keeps its own; off-server copies only if `snapshot offsite on` |
| Certificates | with `kind: edge`, the front proxy's | with `kind: provider`, TLS ends at the balancer; the certificate is at the provider and its key on the user's computer |
| Monitoring | if on `app` | a dedicated monitoring server |

### R15. What `retarget --server-lost app` does without a balancer

From `docs/guide/retarget.md`, "When the old server is lost", and
`packages/agents/src/retarget/lost*.ts`:

1. Checks that the server is really gone. One that OpsCrew made must be deleted at the provider; one of
   the user's must not answer.
2. Deletes servers made on demand, with the pool's token from the user's computer.
3. Wants any database with a standby promoted first (`opscrew db promote`).
4. Creates or takes a new server. The plan also removes the lost one's leftovers (firewall, SSH key). It
   deletes no server, volume or snapshot.
5. Restores the data from the newest complete off-server copy, or starts named parts empty.
6. Starts the app (the branch's latest version, or the last promoted one) and points the DNS records at
   the new server.
7. Needs public SSH open on the other servers.

It refuses, among others: a provider's load balancer (`lost-refusals.ts`, around line 177), a Cloudflare
Tunnel on the lost server, encrypted data, a PostgreSQL upgraded in place, mail and game servers, an app
without a web process, home servers, Swarms and shared servers.

### R16. What is missing behind a balancer

For a replacement:

- The move has no path for `kind: provider`: it switches DNS address records. Behind a balancer the
  records point at the balancer and should stay.
- The balancer's targets come from OpenTofu state. The new server must be put in (target, private
  network address, firewall or source rule, gate port) and the lost one taken out, by a plan from the
  user's computer. Today's prepare/active/rollback stages are written for turning the balancer on and off
  (`packages/agents/src/provision/load-balancer.ts`), not for swapping one server.
- `deployment.loadBalancer.serverPrivateIps` records addresses per server name. Whether the new `app` can
  take the old address was not checked.
- The surviving copies keep serving and start themselves after 10 minutes. The new `app` must take over
  from copies that may be in the load on an older release, and install the controllers, keys and private
  network again. No code for this order was found.
- The new `app` must not get visitors before its gate opens. With a database that was on `app`, the other
  copies answer errors until it is restored; their gates follow the app's health path.

For deploys while `app` is down:

- The workflow starts on `app`: upload, snapshot and release command run there. No path skips it.
- Migrations run only on `app`. With the database elsewhere, there is no other place named to run them.
- Cron and single workers have no second home.
- Created servers (refused behind a balancer today) would get no release, since `app` sends it.

## Open questions

1. Is a different gate for balancers without a check port (R2) wanted, or only vultr, scaleway and
   ovhcloud first?
2. A real-balancer trial per provider (costs money, so the founder's go-ahead): open and WebSocket
   connections, every target unhealthy, removal time.
3. The excerpt prices and the VAT notes need a check on the live price pages.
4. IONOS ALB and OVHcloud's IPLB: the points in R11.
5. Do `vultr`, `scaleway` and `ovhcloud` need newer module pins for the balancer resources? The resources'
   presence at the pinned versions was checked only for `ovhcloud`.

## Part 4: joining the private network, prices, and the certificate's key (T12601)

Read on 2027-01-02 from the providers' own pages, their public price catalogues, and the docs and source of the
Terraform providers at the versions OpsCrew pins today. Nothing was tried on a real account.

### R17. What joining the private network does to a running server

| Provider | Restart | The interface inside the server | The server's addresses | Leaving again |
|---|---|---|---|---|
| scaleway | **no**: "Private Network interfaces will appear on your resources without any reboot" [J-1] | automatic: DHCP scripts in Scaleway's images, started by a udev rule [J-2] | one more, private; kept until it is detached [J-1] | detaching the interface |
| ovhcloud | **no** restart is described; the page speaks of attaching "while the instance is running (hot-plug)" [J-3]. The resource changes `networks` in place [J-4] | **by hand**: "The configuration of this new interface is rarely automatic" [J-3] | one more, private. **Two risks:** the order of interfaces can change at the next reboot, and the private one "may sometimes pass as the default route", which makes the server unreachable from its public address [J-3] | same risks |
| vultr | **yes, in the console:** "to restart the instance and attach a VPC network" [J-5]. For the API, which Terraform uses, it isn't documented (the API reference refused the fetch) | not documented for cloud servers; on bare metal cloud-init does it at a restart (excerpt, [J-6]). MTU 1450 [J-5] | one more, private; a change of the public one isn't documented | not documented |
| linode | **yes**: "verify that Network Helper is enabled and reboot the Linode" [J-7]. The Terraform provider adds the address in place, and reboots the server only when its resource has `config` blocks [J-8]. OpsCrew's has none, so the reboot would be OpsCrew's to do | Network Helper, at the reboot | one more, private. "Network Helper sorts IP addresses numerically. This may result in the gateway being updated" [J-7] | **can't be undone**: "it can't be disabled" [J-9] |
| upcloud | **yes, a full stop:** "The server state must be stopped" [J-10]. The Terraform provider asks for a soft stop, forces it after 2 minutes, then starts the server [J-11] | **by hand**, a netplan file [J-12] | one more, private; public and utility interfaces with the same `index` are kept [J-11] | another stop |

- Linode: private IPv4 isn't supported on servers with the newer "Linode interfaces", and which kind a new server gets
  is an account setting [J-7, J-9]. Their quantity is limited [J-13]. OpsCrew's module doesn't set the kind, so it has to be checked.
  A VPC needs a reboot too. Backends by public IPv6 need no joining, but only through the `v4beta` API, which "may not be
  available to all accounts" [J-14], and they'd carry plain HTTP over public addresses.
- UpCloud: every server is already on the account's utility network, but a balancer's networks are documented only as
  public or SDN private ones [J-10, UC-2], so that one can't be counted on.
- Vultr: without a VPC its balancer reaches servers over the public network [VU-1]. That needs no joining, and sends plain HTTP
  over public addresses.

### R18. Prices

| Provider | Monthly, without VAT unless noted | From |
|---|---|---|
| scaleway | LB-S 20.00, LB-GP-M 41.98, LB-GP-L 74.97 EUR (0.0274, 0.0575, 0.1027 an hour x 730), **plus** its IPv4 3.65 (0.005 an hour). The same in every zone. VAT isn't mentioned | Scaleway's public catalogue API [P-1]. The price page refused the fetch |
| ovhcloud | S 6.00, M 15.00, L 40.00, XL 150.00 EUR, **plus** gateway S 2.00 and floating IP 1.97: 9.97 for the smallest | OVHcloud's public catalogue, IE, as `static-prices.ts` already uses [P-2] |
| linode | 10 USD (0.015 an hour), no charge for outbound data. Tax isn't mentioned. Premium: 0.225 an hour | the live page [LN-5] |
| vultr | "start at $10.00 per month per instance, and the price can vary by data center region". **What more `nodes` cost isn't documented** | Vultr's billing page [P-3]. The product page, the price page and the API reference refused the fetch |
| upcloud | Production S (2 nodes) 30, Production M (5 nodes) 75 EUR; VAT isn't mentioned | **an excerpt only**: both pages refused the fetch. To be read in a browser before it goes into a price list |

### R19. What keeps serving when one of the balancer's machines fails (FR-12604)

- linode: "Highly available with built-in redundancy" [LN-1]. ovhcloud: R7's words. upcloud: Production S and M.
- scaleway: "a replica Load Balancer is immediately spawned and deployed" and takes over the address [SC-1]: a short gap, no standby.
- vultr: nothing says that one node survives a failure, and nothing says what three cost (R18). So by FR-12604's wording no
  Vultr size can be offered yet.

### R20. The certificate's key

Hetzner and DigitalOcean get the certificate through their API, and the modules only name it: today the key is in
**no** state (`ensureLoadBalancerOriginCertificate`, and the comments in both modules). D5 describes it otherwise.

| Provider | Where its key goes at the pinned version |
|---|---|
| upcloud | a certificate bundle of the account, referred to by ID [UC-3]: can be made through the API as today |
| ovhcloud | a secret in Key Manager, referred to by the listener [OV-6]: can be made through the API as today |
| scaleway | a certificate that belongs to one balancer (`scaleway_lb_certificate`) [SC-2], so the balancer comes first. A separate API step or the state |
| vultr | inside the balancer: `ssl { private_key }` [VU-2]. In the state |
| linode | inside the port's settings: `ssl_key` [LN-7]. In the state |

Only OpenTofu encrypts the state; with Terraform it is plain text on the user's computer (ADR 0002, ADR 0042).

### R21. Pins

Every resource these modules need is documented at the version pinned today, so no pin changes: `vultr_load_balancer`, `vultr_vpc`
(v2.33.2), `scaleway_lb*`, `scaleway_instance_private_nic` (v2.49.0), `ovh_cloud_loadbalancer*`, `ovh_cloud_network_private_vrack*`, `ovh_cloud_gateway`,
`ovh_cloud_floating_ip`, `ovh_cloud_key_manager_secret` (v2.25.0), `linode_nodebalancer*` (v4.10.0), `upcloud_loadbalancer*` (v5.49.0).

### R22. What building Scaleway and OVHcloud added (T12602)

Read on 2027-01-02. "Recorded" means: seen by running the pinned Terraform provider against a local stand-in.

- **OVHcloud, one network or two.** A public address needs a gateway in the balancer's network [OV-6]. In the servers' own
  network that gateway would be a second way out for every server, so the balancer has a network of its own
  (`10.126.2.0/24`) and only its members' subnet is the servers' (`10.126.1.0/24`). The API says of `gatewayIp`:
  "When omitted, the subnet has no gateway." [T-1]
- **OVHcloud, telling the balancer apart.** The balancer's machines take addresses from the subnet's allocation pool, and no
  single one is promised. The pool is the upper half of the servers' network and OpsCrew gives servers addresses from the
  lower half, so the servers' firewalls admit the upper half.
- **OVHcloud, the certificate.** The listener takes the Key Manager container's `container_ref` [T-2]. OVHcloud's published
  API model doesn't list that field. A postcondition stops the plan before any change when it is missing.
- **OVHcloud, the vRack.** New projects get one by themselves; an older project needs one ordered, free, and the project
  added to it [J-3].
- **OVHcloud, no volumes (recorded).** Version 2.25 reads a server without extra volumes back as `null`, so
  `volume_ids = []` ends in "Provider produced inconsistent result after apply". The module now sends `null`.
- **OVHcloud, in place (recorded).** A second network and a second security-group rule update the server and the group in
  place. Turning the balancer off deletes only the balancer's own resources.
- **Scaleway, the server.** The interface is `scaleway_instance_private_nic`, a resource of its own; the server's block in
  the root doesn't change at all.
- **Scaleway, the key's permissions.** `LoadBalancersFullAccess`, `VPCFullAccess`, `PrivateNetworksFullAccess`,
  `IPAMFullAccess` [T-3]. The website refused the fetch; its source was read.
- **Scaleway, the API.** Certificates and server checks by the types of Scaleway's own SDK [T-4].

**Not shown by any document, so for a live test:** that OVHcloud's balancer takes the certificate and key as two plain-text
PEM secrets, that a security group covers an interface added to a running server, how many addresses one Scaleway ACL rule
takes (Cloudflare has 15 IPv4 ranges), what the standby machine's check reports there, and how long a replacement takes.

- [T-1] https://eu.api.ovh.com/v2/publicCloud.json (OVHcloud's published API model)
- [T-2] https://github.com/ovh/terraform-provider-ovh/blob/v2.25.0/docs/resources/cloud_loadbalancer_listener.md
- [T-3] https://github.com/scaleway/docs-content (`permission-sets.mdx`)
- [T-4] https://github.com/scaleway/scaleway-sdk-go (`api/lb/v1/lb_sdk.go`)

### R23. What building Linode and UpCloud added (T12603)

Read on 2027-01-02. "Planned" means: seen in a plan of the pinned Terraform provider against a local stand-in.

- **Linode, how often it checks.** A check may take 5 seconds (D3) and has to be over before the next one, so the shortest
  interval is 6 seconds.
- **Linode, where its requests come from.** `192.168.255.0/24`, in the region's private network `192.168.128.0/17`. That the
  checks come from there too is inferred, not documented. Linode's customers in a region share the network, so the servers'
  firewalls name that range only.
- **Linode, the key.** `ssl_key` is an attribute of the port's configuration [J-14], so it is in the state (FR-12612).
- **Linode, new servers** are made with `interface_generation = "legacy_config"` and Network Helper on, or they couldn't join.
- **UpCloud, the stop.** The provider stops a server only when it isn't stopped yet [J-11]. OpsCrew stops it softly first and
  waits, so its forced stop after two minutes is never reached. Adding the interface updates the server in place (planned).
- **UpCloud, the address.** The nodes have addresses of their own, which aren't promised to stay. A floating IP address can be
  attached to the service, at most one a node, in the same zone [UC-1]; the Terraform provider does it with `ip_addresses`.
  Its release policy is `keep`, or UpCloud would delete it with the balancer and the provider's own delete would fail.
- **UpCloud, who may come in.** There is no allow list, only rules of a frontend, and the provider replaces a rule to change
  it. So the frontend's default is a backend without a server, and one rule sends the allowed networks on: with no rule the
  balancer is closed, not open. A rule takes at most 40 networks [UC-1].
- **UpCloud, no setting** for how long a check may take, and none for the balancing method [UC-1].
- **UpCloud, its checks by name.** The metrics give each member's `check_status` but no address [UC-1], so a member is named
  after its server.
- **UpCloud, prices.** The price API names no balancer [UC-1], and the price page answers only a browser. A search engine's
  excerpts of it on 2027-01-02 say Production S 30 and M 75 EUR, and 3.47 EUR for a floating IPv4 address (two older product
  pages say 3.15). **To be read by hand before the release.**
- The Linode and UpCloud path on the traffic port was tried on the pinned kamal-proxy image, v0.10.5.

**Not shown by any document, so for a live test:** whether NodeBalancers take a PKCS#8 P-256 key, whether the two balancers add
`X-Forwarded-For` to their own checks, what UpCloud's DHCP does on a server whose interface has a fixed address, and what
UpCloud's balancer answers for a backend without a server (taken to be a 503).

### Sources of part 4

- [J-1] https://github.com/scaleway/docs-content/blob/main/pages/vpc/faq.mdx
- [J-2] https://github.com/scaleway/docs-content/blob/main/pages/instances/reference-content/manual-configuration-private-ips.mdx
- [J-3] https://docs.ovhcloud.com/en/guides/public-cloud/network-services/vrack
- [J-4] https://github.com/ovh/terraform-provider-ovh/blob/v2.25.0/docs/resources/cloud_instance.md
- [J-5] https://docs.vultr.com/products/compute/instances/cloud-compute/networking/vpc and
  https://docs.vultr.com/products/compute/instances/optimized-cloud-compute/networking/vpc
- [J-6] https://docs.vultr.com/products/compute/instances/bare-metal/networking/vpc
- [J-7] https://techdocs.akamai.com/cloud-computing/docs/managing-ip-addresses-on-a-compute-instance
- [J-8] https://github.com/linode/terraform-provider-linode/blob/v4.10.0/linode/instance/resource.go (lines 703-724, 785-800, 970-1003)
- [J-9] https://github.com/linode/terraform-provider-linode/blob/v4.10.0/docs/resources/instance.md
- [J-10] https://developers.upcloud.com/1.3/13-networks/
- [J-11] https://github.com/UpCloudLtd/terraform-provider-upcloud/tree/v5.49.0/internal (`service/server/{server,utils,interfaces}.go`,
  `utils/server.go`)
- [J-12] https://upcloud.com/docs/guides/attaching-new-ip-addresses/
- [J-13] https://techdocs.akamai.com/linode-api/changelog/sep-30-2026-nodebalancers-and-flexible-backend-connectivity
- [J-14] https://github.com/linode/terraform-provider-linode/blob/v4.10.0/docs/resources/nodebalancer.md
- [P-1] https://api.scaleway.com/product-catalog/v2alpha1/public-catalog/products?product_types=load_balancer
- [P-2] https://eu.api.ovh.com/v1/order/catalog/public/cloud?ovhSubsidiary=IE
- [P-3] https://docs.vultr.com/support/platform/billing/how-are-vultr-load-balancers-priced
