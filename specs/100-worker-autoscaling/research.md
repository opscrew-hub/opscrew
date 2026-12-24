# On-demand pool credentials: which providers can be bounded (T10011 research, 2026-12-23)

Official documentation only. Nothing was called, signed in to or run. "Search summary" means the fact comes
from a search excerpt of the official page, not a full read. "Repo 035 research" means
`specs/035-providers-first-wave/research.md`, whose URLs are repeated here. Nothing is live-tested.

## Summary

| Provider | Verdict | Boundary to use | Confidence | Main gap |
|---|---|---|---|---|
| Scaleway | CLEAR | IAM application, project-scoped policy, on a dedicated Project | high | probe behaviour outside the project |
| OVHcloud | CLEAR | service account + IAM policy on one Public Cloud project URN | medium-high | service account never expires; some routes may not work with it |
| UpCloud | CLEAR | API sub-account that starts with nothing and gets rights only on what it creates | medium | that a token carries only the sub-account's rights is not documented |
| DigitalOcean | POSSIBLE | a separate Team holding only the pool (not a Project) | medium-high | no page states outright that a token can't reach another team |
| IONOS Cloud | POSSIBLE | sub-user in a group with Edit on one dedicated data center, no other privilege | medium | what a non-admin with Edit can create/delete is not confirmed |
| Vultr | POSSIBLE | a separate organization (second account) | medium | how to get one is not documented; in-org scoping does not cover create, keys, firewalls |
| Linode (Akamai) | POSSIBLE | a separate Akamai account | low-medium | in-account IAM: a restricted creator is not documented to get rights on what it creates |
| Kamatera | NO | keys are not documented as limitable; only a wholly separate account | medium | sub-user API keys not documented |

"CLEAR" means the provider documents a hard boundary inside the user's own account. It still needs one live test.

## Common to all

- **Private network.** Hetzner's pool does not use a provider network. It runs WireGuard between public
  addresses, with a cloud firewall that opens only the WireGuard UDP port (`packages/providers/hetzner/src/definition.ts`,
  `poolResourcesHcl`; `packages/agents/src/provision/autoscale-pool.ts`). That works at any provider whose server has
  a public IPv4, accepts that UDP port and runs a first-boot script. No provider VPC is needed.
- **Probe design (recommendation).** A listing-only probe is vacuous when the rest of the account is empty, or
  when a list is silently filtered. In addition to "everything listed is the pool's", OpsCrew should use its own
  provisioning credential to pick a real resource outside the pool (the app server) and have the controller
  credential `GET` it, expecting 403 or 404. It should also call account-level endpoints (billing, users, tokens) and
  expect refusal. A read-only probe cannot prove that "create" is confined; that rests on the provider's model.

## Scaleway: CLEAR

1. Boundary. A rule pairs permission sets with a scope of one, several or all Projects
   (https://www.scaleway.com/en/developers/api/iam, search summary). Applications start with no permission
   (https://www.scaleway.com/en/docs/iam/reference-content/policy/). Per-resource restriction is not offered, so the
   pool needs its own Project. Project-scoped sets: `InstancesFullAccess`, `SSHKeysFullAccess`
   (https://www.scaleway.com/en/docs/iam/reference-content/permission-sets/, search summary; direct fetch gave 403).
   Never grant `IAMManager` or `OrganizationManager` (organization-scoped; can rewrite policies, same page), and
   check the rule uses `project_ids`, not `organization_id` (https://cli.scaleway.com/iam/).
2. Expiry: `expires_at` on the API key (https://www.scaleway.com/en/developers/api/iam/api-keys). IP: policy condition
   on `request.ip`, also `request.time`
   (https://www.scaleway.com/en/docs/iam/reference-content/understanding-request-level-conditions/). Without IAM
   permission sets it cannot make keys or raise rights (inference from default deny).
3. Probe. List servers, IPs, security groups, volumes without a project
   filter and with another project's id (expect 403), and `GET /iam/v1alpha1/api-keys` (expect 403). Exact status
   codes: not documented here.
4. Own SSH key, security group and user data inside the project; WireGuard as above. Private network permission
   set name: not confirmed (not needed).
5. Hourly while powered on, including standby; 60-minute minimum per resource
   (https://www.scaleway.com/en/docs/billing/faq/, search summary). Powered off: compute stops, storage and flexible
   IPv4 still bill (https://www.scaleway.com/en/docs/instances/faq/). IPs bill from reservation to deletion
   (https://www.scaleway.com/en/docs/ipam/reference-content/understanding-ip-billing/).
6. `terminate` destroys local disks but only detaches Block Storage (`sbs_volume`)
   (https://www.scaleway.com/en/developers/api/instance/v1/instances, search summary; the Block Storage FAQ
   disagrees). A flexible IP survives (Instances FAQ). The controller must delete IP and volume and confirm 404
   (404 polling is an inference).
7. Provider `scaleway/scaleway ~> 2.49.0`: the module already uses server, IP and security group resources. Deleting
   SBS volumes needs `BlockStorage` rights; set name not checked.

## OVHcloud Public Cloud: CLEAR

1. Boundary. All actions are denied by default; a policy names identities, resources (URN) and allowed actions
   (https://docs.ovhcloud.com/en/guides/account-and-service-management/account-information/iam-policies-api).
   Resource `urn:v1:<eu|ca>:resource:publicCloudProject:<id>`, actions `publicCloudProject:apiovh:*` or narrower
   (same guide; policy shape also in
   https://docs.ovhcloud.com/en/guides/manage-and-operate/iam/authenticate-api-openstack-with-service-account).
   A dedicated project for the pool; creating a project is free but needs a payment method (repo 035 research;
   catalogue). IAM grants add up, so no other policy may name this account.
2. Expiry: the client id and secret have no time limit; revoke by policy or deletion
   (https://docs.ovhcloud.com/en/guides/manage-and-operate/api/manage-service-account). A policy can carry
   `expiredAt` and an IPv4 `request.IP` condition (IAM guide above). It can manage service accounts only if a policy
   grants `me/api/oauth2/client` actions (service account guide). Access token lifetime 3599 s (repo 035 research).
3. Probe. `GET /v2/publicCloud/project` or `/cloud/project` must show only the pool project (exact filtering not
   documented); `GET` the app's project and `/me/bill` must be refused. Errors name
   `unauthorizedActionsByIAM` (repo 035 research).
4. SSH key, security group (region-level, inside the project) and user data: yes (repo 035 research, sections 4, 8, 9).
   The region must be activated on the project first (`POST /cloud/project/{id}/region`), best by the user's
   provisioning credential.
5. Per second after a 1-minute minimum; stopped or paused instances bill in full; hourly billing ends at delete
   (https://docs.ovhcloud.com/en/guides/public-cloud/cross-functional/analyze-billing). Snapshots, backups and
   volumes survive and bill (same).
6. `DELETE` then the instance shows `DELETING` until gone; v2 has no `DELETED` status (repo 035 research). The public
   address goes with the instance for plain public networking: not documented in what was read.
7. Provider `ovh/ovh ~> 2.25.0`: `ovh_cloud_instance`, `_security_group`, `_ssh_key` are already used; OAuth2 client
   credentials are supported (repo 035 research). Whether every route works with a service account: unverified there.

## UpCloud: CLEAR (token inheritance to be live-tested)

1. Boundary. A new API sub-account has no access to existing servers or storage and full rights on what it creates
   (https://upcloud.com/docs/guides/getting-started-upcloud-api-basic-auth/); permission entries are added
   automatically, and only the main account can grant or revoke
   (https://developers.upcloud.com/1.3/18-permissions/). On create, `network` access defaults to `*`: set it to an
   empty list; leave server, storage and tag lists empty and `roles` empty
   (https://developers.upcloud.com/1.3/3-accounts/). No project is needed. Sub-accounts cannot create tags
   (https://developers.upcloud.com/1.3/12-tags/, search summary): mark pool servers with labels.
2. Token: `expires_at` required, at most 8760 h; `allowed_ip_ranges`; `can_create_tokens` default false
   (https://developers.upcloud.com/1.3/24-api-tokens/). The yearly expiry means a rotation reminder is needed.
   Whether a sub-account's token carries only its rights: **not documented** (that page, and
   https://upcloud.com/docs/guides/managing-api-tokens/). Basic auth with the sub-account is the documented fallback.
3. Probe. `GET /1.3/server`, `/storage/private`, `/network`, `/ip_address` show only own or nothing (filtering is
   implied by the permissions model, not stated); `GET` the app server's UUID must be 403; the account list is
   main-account only (accounts page). Billing visibility: not documented.
4. SSH keys and `user_data` are inline in server create; per-server firewall (repo 035 research, sections 2, 4, 9;
   https://upcloud.com/docs/products/networking/firewall/). The firewall is stateless, so reply ports need rules.
   Trial accounts have a locked firewall (https://upcloud.com/pricing/).
5. By the starting hour, capped at 28 days a month; deleting stops charges (https://upcloud.com/pricing/). Starter
   and Premium plans bill while shut down; Cloud Native does not
   (https://upcloud.com/docs/products/cloud-servers/configurations/, search summary).
6. Stop first, then `DELETE /1.3/server/{uuid}?storages=1&backups=delete`; storage is kept by default and server
   addresses are released (https://developers.upcloud.com/1.3/8-servers/, search summary). Confirm by 404 (not
   documented). Floating IPs are separate; the pool should not use any.
7. Provider `UpCloudLtd/upcloud ~> 5.49`: `upcloud_server` used; `upcloud_firewall_rules` exists. Token support in
   the provider and its use under a sub-account: live test.

## DigitalOcean: POSSIBLE (condition: a separate Team for the pool)

1. Boundary. Custom scopes are per endpoint and action (`droplet:create`, `droplet:delete`, `ssh_key:create`,
   `firewall:create`, `tag:create`), with no project or resource limit documented
   (https://docs.digitalocean.com/reference/api/scopes/,
   https://docs.digitalocean.com/reference/api/create-personal-access-token/). **Projects are not a boundary**: the
   docs describe them only as organization (https://docs.digitalocean.com/products/projects/). A token with
   `droplet:delete` in the user's main team can delete every Droplet there. A separate Team has its own resources,
   roles and billing; extra teams are free and need a payment method
   (https://docs.digitalocean.com/platform/teams/, https://docs.digitalocean.com/platform/teams/how-to/create/).
   That a token cannot cross teams is an inference from this model; **not stated**.
2. Expiry: chosen at creation; the list of choices is not documented on the page. IP restriction: not documented.
   No token-creating scope is listed; scopes cannot be edited afterwards (token page).
3. Probe. `GET /v2/droplets`, `/volumes`, `/firewalls`, `/account/keys`, `/reserved_ips`, `/snapshots`, `/vpcs`,
   `/load_balancers` show only the pool; `GET` the app's Droplet id is 404/403; `GET /v2/customers/my/balance` is
   403 (no `billing:read`). Note each list needs its read scope, so the token needs read scopes for what it probes,
   and a missing scope proves nothing about that resource type.
4. SSH key, firewall (by tag) and user data inside the team: yes, the module already uses these resources.
5. Per second, minimum 60 s or $0.01; powered off still bills; destroy ends it
   (https://docs.digitalocean.com/products/droplets/details/pricing/). An unassigned reserved IPv4 bills $5/month
   (https://docs.digitalocean.com/products/networking/reserved-ips/details/pricing/).
6. Delete of the Droplet: reserved IPs, volumes and snapshots can outlive it; the API has a selective destroy that
   lists them (https://docs.digitalocean.com/reference/api/reference/droplets/, search summary). Confirm by 404
   (not read). The ordinary public address goes with the Droplet: not documented in what was read.
7. Provider `digitalocean/digitalocean ~> 2.106`: droplet, firewall, ssh_key, tag used. The minimal scope set the
   provider needs (it also reads account-level data such as sizes and images): not documented; live test.

## IONOS Cloud: POSSIBLE (condition: sub-user restricted to one dedicated data center)

1. Boundary. A regular user starts with nothing; groups are the only way to privileges and resources; other data
   centers, images, snapshots and IP blocks are visible only when added to the user's group; administrators see
   everything (https://docs.ionos.com/cloud/set-up-ionos-cloud/management/identity-access-management/user-management,
   search summary). So: the user's admin creates the pool data center (VDC), a group with no privileges, shares the
   VDC with Edit, and adds a non-admin sub-user. Without "Create Data Center" the user cannot make other VDCs.
   Whether Edit alone allows creating and deleting servers in that VDC is **not confirmed** (the Cubes and set-up
   pages word it as needing Create Data Center:
   https://docs.ionos.com/cloud/compute-services/compute-engine/how-tos/set-up-dedicated-core).
2. Tokens have no documented scope; they act as their user
   (https://docs.ionos.com/cloud/ai/mcp-server/configuration/authentication). TTL 60 s to 365 days
   (https://docs.ionos.com/cloud/api-reference/security/authentication/tokens/create-new-tokens). IP restriction: not
   documented. That endpoint accepts an existing token, so a stolen token can likely mint more for the same
   sub-user (up to 100): expiry does not bound theft; delete the sub-user. It cannot raise rights without admin.
3. Probe. `GET /cloudapi/v6/datacenters` shows exactly the pool VDC; `GET` the app VDC is 403/404;
   `GET /um/users` and `/um/groups` refused; `ipblocks`, `snapshots`, `images?private` show nothing foreign.
   The refusal codes and what `/contracts` shows a sub-user: not documented.
4. SSH key and `user_data` go on the boot volume, cloud-init on public Linux images
   (https://docs.ionos.com/cloud/compute-services/compute-engine/how-tos/boot-cloud-init.md); firewall per NIC
   (https://docs.ionos.com/cloud/network-services/vdc-networking/firewall.md). Dynamic public IP needs no IP block.
5. To the minute (https://cloud.ionos.com/compute/cloud-cubes). An OS shutdown keeps billing; API stop releases
   CPU/RAM but volumes and reserved IPs bill
   (https://docs.ionos.com/cloud/compute-services/compute-engine/compute-engine-faq.md). Reserved IPv4 EUR 5 per 30
   days (https://docs.ionos.com/cloud/support/general-information/price-list/ionos-cloud-eur-en).
6. Deleting a server leaves its volumes billing (repo 035 research, `ionosctl server delete`, search summary); delete
   both and follow `GET /cloudapi/v6/requests/{id}/status` to `DONE` (same research). Dynamic address freed on stop
   or delete (stop: DCD FAQ, search summary).
7. Provider `ionos-cloud/ionoscloud ~> 6.7.42`: server, NIC firewall resources used; `IONOS_TOKEN` supported.
   The pool root must take the existing VDC id and not create a data center or an IP block. Also: IONOS sells to
   businesses only (https://cloud.ionos.com/prices).

## Vultr: POSSIBLE (condition: a separate organization)

1. Boundary. Organizations are strictly separate tenants, on the API too
   (https://docs.vultr.com/support/platform/iam/are-my-resources-and-data-isolated-between-organizations). Inside one
   organization, policies can name `instance:<uuid>` or `vpc:<uuid>`
   (https://docs.vultr.com/support/platform/iam/what-is-resource-scoping-in-iam), but the listed resource types have
   no SSH key or firewall, and scoping of `compute.instance.Create` and of lists is not documented. New pool UUIDs
   are unknown in advance, so in-organization scoping cannot work for a creating controller. Every account has one
   organization and a user can be invited into others
   (https://docs.vultr.com/support/platform/iam/what-is-an-organization-and-why-do-i-need-one-to-use-iam); creating a
   second one in one account: not documented, so assume a second account. Sub-accounts need Vultr Sales and bill to
   the parent (https://docs.vultr.com/platform/other/sub-accounts/create-a-sub-account); their isolation: not
   documented there.
2. Keys: optional expiry per key
   (https://docs.vultr.com/platform/iam/organizations/manage-user-api-access/how-to-create-an-api-key-for-a-user),
   per-user IP allowlist (https://docs.vultr.com/platform/iam/organizations/manage-user-api-access/how-to-manage-vultr-api-access-control-for-users). Creating keys needs root or Manage
   Users (first page, search summary): give the pool user neither.
3. Probe. In the pool organization: list instances, firewall groups, SSH keys, block storage, reserved IPs,
   snapshots and users; only pool items, and user/billing calls refused. `GET /v2/account` shows which account the
   key belongs to (its organization fields: not checked).
4. SSH key, firewall group, user data inside the organization: yes (module resources; `specs/037-more-server-providers/research.md`).
5. Hourly, one hour minimum, monthly cap 672 h
   (https://docs.vultr.com/support/platform/billing/how-am-i-billed-for-my-servers); stopped instances bill until
   destroyed (https://docs.vultr.com/support/platform/billing/are-stopped-instances-still-billed-on-vultr); a
   reserved IP bills $3/month until deleted (https://docs.vultr.com/support/products/network/are-reserved-ips-free).
6. `DELETE /v2/instances/{id}` (037 research); confirm by 404 (not read). Ordinary IP removal on destroy: not
   documented in what was read. Backups and snapshots survive (037 research, R5).
7. Provider `vultr/vultr ~> 2.33.2`: instance, firewall group, SSH key used. The module also has a `terraform_data`
   step; check what it calls before reusing it on `app`.

## Linode (Akamai): POSSIBLE (condition: a separate account)

1. Boundary. IAM is on for Linodes, firewalls, volumes, images and VPC
   (https://techdocs.akamai.com/cloud-computing/docs/identity-and-access-cm). `account_linode_creator` grants only
   `create_linode`; view and delete come from per-entity `linode_viewer` / `linode_contributor` / `linode_admin`
   on named Linodes (https://techdocs.akamai.com/cloud-computing/docs/identity-access-cm-available-roles). That a
   creator gets `linode_admin` on what it creates is **not documented**, so a restricted user may be unable to delete
   its own copies; account-wide roles would reach every server. A restricted user sees only Linodes assigned to it
   (https://techdocs.akamai.com/cloud-computing/docs/cloud-iam-rbac-vs-grant-linodes). Parent/child accounts are a
   partner feature. A separate account is a hard boundary; whether Akamai's terms allow a second one: not checked.
   If a live test shows the creator does get admin on its copies, a restricted user becomes CLEAR.
   SSH keys are listed only under `account_admin`/`account_viewer`: pass keys inline instead.
2. PAT expiry optional; a new token never exceeds its parent's scopes; creating needs `account:read_write`
   (https://techdocs.akamai.com/linode-api/reference/post-personal-access-token). Scopes `linodes:read_write`,
   `firewall:read_write` only. IP restriction: not documented.
3. Probe (separate account). List instances, firewalls, volumes, IPs, images, NodeBalancers, VPCs: only pool;
   `GET /v4/account` and `/account/users` refused (no `account` scope).
4. Cloud Firewall, `authorized_keys` and metadata user data in create
   (https://techdocs.akamai.com/linode-api/reference/post-linode-instance).
5. Hourly with monthly cap; powered off still bills; G8, GPU and extra IPv4 have no cap
   (https://techdocs.akamai.com/cloud-computing/docs/understanding-how-billing-works). The repo records
   started-hour counting.
6. Delete releases the ordinary IPv4; reserved IPs and volumes remain
   (https://techdocs.akamai.com/cloud-computing/docs/stop-further-billing, billing FAQ; search summary). Confirm by
   404 (not read).
7. Provider `linode/linode ~> 4.10.0`: `linode_instance`, `linode_firewall` already used.

## Kamatera: NO

1. API keys are created with only a description; no scope or permission option is documented
   (https://www.kamatera.com/knowledgebase/how-to-deploy-terraform-on-a-kamatera-vps/). Sub-users and groups can be
   given access to chosen servers in the console
   (https://www.kamatera.com/faq/answer/assign-permissions-to-servers/,
   https://www.kamatera.com/faq/answer/group-management/); whether a sub-user can hold an API key, whether the
   key is limited to those servers, and whether it can create servers without reaching others: **not documented**.
   What it offers instead: the kept pool (version 1), or a wholly separate Kamatera account.
2. Expiry and IP restriction for keys: not documented. The bearer token from a key lasts one hour
   (https://www.kamatera.com/knowledgebase/api-documentation/).
3. No probe can show isolation beyond "lists only pool servers" in a separate account.
4. No cloud firewall through the API or Terraform (an in-server firewall is needed); `startup_script` exists, user
   data is not in the provider (repo 035 research, sections 2, 4, 9;
   https://www.kamatera.com/knowledgebase/how-to-set-up-a-firewall-on-kamatera/).
5. By the minute (https://www.kamatera.com/pricing/), post-paid; powered off still bills disk and IP
   (https://www.kamatera.com/faq/answer/will-i-be-charged-for-my-hourly-server-even-when-its-powered-off/);
   terminate ends it.
6. `DELETE /service/server/{id}/terminate` (`confirm`, `force`), a queued job (API documentation page). IP and disk
   removal on terminate: implied by billing ending, not stated.
7. Provider `Kamatera/kamatera ~> 0.9.4` (community tier): `kamatera_server` and `_network` only.

## Before building (T10012)

- Live-test for each CLEAR/POSSIBLE provider: the controller credential against one server outside the pool.
- UpCloud: token from a sub-account. IONOS: a non-admin with Edit only. Linode: rights on a self-created server.
- ADR 0042 D5's probe wording ("every server ... it can list is the pool's own") holds for all, but add the negative
  `GET` above, and a check that the credential is not an admin/root/owner user (IONOS, Vultr, Linode, UpCloud).

## T10012: what building the other providers showed (2026-12-24)

This replaces the verdicts above where they differ. Nothing was run at a real provider.

- **Scaleway: built.** An API key with `InstancesFullAccess` on one project. Mark: the tag
  `opscrew-pool-id:<id>`. Servers are made stopped, the list is read again, extras go, then one starts.
  Own security group with inbound drop. Prices from the public catalogue, started hours. Sources:
  `scaleway/docs-content` (billing FAQ, instances, IAM, VPC DNS) and the recorded answers in
  `scaleway-cli` and `terraform-provider-scaleway`.
- **OVHcloud: built.** A service account with a policy on one project and five actions:
  `publicCloudProject:apiovh:get`, `instance/*`, `reference/*`, `securityGroup/*`, `sshKey/*`. A wider
  `apiovh:*` holds `user/create`, `user/token/create` and `user/s3Credentials/create`, so a stolen account
  could outlive its removal; the probe refuses any right beyond the five. Servers have no tags, so the pool
  id is in every name. SSH key names are unique in a project, which makes the key a lock. Sources:
  https://eu.api.ovh.com/v1/cloud.json, /v2/iam.json, /v2/publicCloud.json; docs.ovhcloud.com on IAM
  policies and service accounts.
- **DigitalOcean: built.** A token with custom scopes in a team of the pool's own. Mark: a tag, and the id
  in the name, because tags arrive after the Droplet. A team takes an SSH key only once, which rules out a
  second server for a name. One firewall by tag with nothing inbound. Sources: its OpenAPI file, the pages
  on scopes, teams, firewalls and prices. No page says outright that a token is bound to one team, so the
  probe requires a Droplet in another team.
- **UpCloud: out.** "A subaccount can only query and modify its own details", which include
  rights such as `server_access` and `allow_api` (https://developers.upcloud.com/1.3/3-accounts/), so a stolen token could
  widen itself, and a probe can't find out without changing the account. Workspaces are in open beta, "not
  yet recommended for production environments"
  (https://upcloud.com/docs/changelog/2026-06-24-workspaces-open-beta/). To look at again: whether a
  sub-account's token is refused a `PUT` of those fields (free to try).
- **IONOS: out.** Any token can make more tokens, up to 100 per user and one year by default
  (https://docs.ionos.com/cloud/api-reference/security/authentication/tokens/create-new-tokens); they
  survive the first one's deletion. Point 13 refuses a credential that can make credentials.
- **DNS** works at all three with 169.254.0.0/16 blocked: their resolvers aren't link-local.
- **Not confirmed from documentation:** Scaleway's answer to a list without a project for a key of one
  project; whether OVHcloud's five actions are enough for every call; whether DigitalOcean takes a key
  derived from a hash. The live tests settle these.
