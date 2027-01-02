# Specification: load balancers of more providers, canaries behind them, and a lost main server (126)

**Feature:** `126` · **Target release:** 0.2.19 · **Origin:** 112's open part, on the roadmap since 2027-01-01 ·
**Facts:** [research.md](research.md) · **Bounds:** ADR 0042 (its amendment of 2026-12-27), constitution I

## Goal

An app on several servers can use its provider's load balancer at four more providers. It can try a release on
a share of its visitors there, and it gets a new main server when the old one is gone. As in 112, no server holds
a key that can change the balancer.

## Functional requirements

**More providers**

- **FR-12601:** `scaling.loadBalancer.kind: provider` works on Scaleway, OVHcloud Public Cloud, Akamai (Linode)
  and UpCloud as it does on Hetzner and DigitalOcean: the same plan fields, steps, approval, `status` and removal,
  with web autoscaling of kept servers.
- **FR-12602:** a server joins and leaves only by its health check. Where a balancer can't check another port than
  the one that visitors use, the check is a path of OpsCrew's own on that port.
- **FR-12603:** only the balancer reaches the servers' traffic and check ports. Where the balancer itself can filter
  by source, it lets in only Cloudflare. Where it can't, the plan asks for `httpAllowedFrom: any`, as today.
- **FR-12604:** design offers only sizes that, by the provider's words, survive a failure of one of the balancer's own
  machines, and shows the price with its currency. On UpCloud those are the plans with two nodes or more. At
  Scaleway a new balancer takes over the address, so design and the guide name the short gap.
- **FR-12605:** a new server joins the provider's private network when it is made. Where joining restarts a running
  server (Linode, UpCloud), that is a step before the balancer's: one server at a time, each with a plan
  approved by hash that says what stops and for how long, and the next only once this one is healthy. The main
  server comes last, and its approval says that the app is down meanwhile.
- **FR-12613:** turning the balancer off removes it and closes its ports. The servers stay in the private network, so
  none restarts.
- **FR-12606:** the other providers stay refused, each with its reason in the guide: no health check that can take a
  server out (Contabo), no API for it (Kamatera), none at all (netcup, Proxmox), and not settled yet (Vultr,
  IONOS, OVHcloud VPS).
- **FR-12612:** where the provider takes the certificate's key only inside the balancer's resource (Linode), the plan
  needs OpenTofu, which encrypts the state, and is refused with Terraform. Elsewhere the key is in no state.

**Canary releases**

- **FR-12607:** `scaling.canary` works behind a provider's balancer at all six providers, with the same commands,
  shares and approvals as behind the app's own front server. The same visitor stays on the same release.
- **FR-12608:** `canary abort` brings every visitor back to the current release within seconds, without the
  balancer or the provider's API.

**A lost main server**

- **FR-12609:** `opscrew retarget --server-lost app` works for an app behind a provider's balancer. The other servers
  go on serving. The new server gets visitors only after its health check passes, and DNS doesn't change.
- **FR-12610:** it takes the steps and refusals it has without a balancer: the server must be really gone, a
  standby is promoted first, data comes from the copies off the server, and each plan is approved by hash.
- **FR-12611:** stopped at any step, the same command goes on. At no step does a plan take a serving server out of the
  balancer, or delete a server, a volume or a snapshot.

## Out of scope in this version

- **Deploys while the main server is gone,** without replacing it. Uploads, migrations and scheduled jobs have one
  home, and a second one would mean two servers that both believe they are the main one. Until it is replaced, the
  app serves the release it has. This stays on the roadmap.
- Servers on demand behind a provider's balancer, a server that only balances, and a pair of them.
- Vultr: its pages don't say whether one node survives a failure, what more nodes cost, or what its API does to a
  running server (R17 to R19). IONOS's and OVHcloud's separate balancer for VPS, until R11's questions are answered.

## Success criteria

- **SC-12601:** adding a seventh provider with a fitting balancer changes only its own package and generated lists.
- **SC-12602:** in the container test, scaling in and a closed gate lose no request, with both kinds of check.
- **SC-12603:** with two servers and a canary at 20 percent, one visitor never changes release while the balancer
  sends their requests to both. After `abort` nobody gets the canary.
- **SC-12604:** a lost main server is replaced in the test while a client keeps calling the app, and none of its
  requests fails because of the replacement.
- **SC-12605:** plans without these combinations, and existing ones on Hetzner and DigitalOcean, render
  byte-identical files and host plans. Two things differ: the deploy script of a copy behind an existing
  balancer finds its proxy among two addresses, and a server with
  autoscaling or crash-loop rollback asks to approve a new controller program.
