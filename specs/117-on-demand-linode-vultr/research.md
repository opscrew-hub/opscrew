# Servers on demand at Linode and Vultr: can the pool's credential be confined? (117 research, 2026-12-27)

Vendor documentation and repository `origin/main` (dcd800607) only. Nothing was called with a credential, signed
in to or run at a provider. All URLs were read on 2026-12-27. Marks used:

- **(search)**: the fact comes from a search excerpt of the official page, not a full read.
- **(spec)**: Akamai's OpenAPI file v4.229.1,
  https://raw.githubusercontent.com/linode/linode-api-openapi/main/openapi.json
- **(govultr)**: Vultr's own Go client, https://github.com/vultr/govultr
- **unconfirmed**: not found in what was read. Settle it by a live test or with the vendor.

## Summary

| Provider | Verdict | Boundary | Before it can be declared |
|---|---|---|---|
| Linode (Akamai) | PASSES with a set-up | a second Akamai account that holds only the pool, plus a token with two scopes | live test |
| Vultr | PASSES with a set-up, one gate | a second organization (self-service), a service user in it with a minimal policy | live test that the pool key cannot make another key |

Neither confines a creating credential inside the account or organization that holds the user's other servers.
This agrees with roadmap entry `117`. It corrects 100's research in one point: a second Vultr organization is
documented and self-service (R9), so a second Vultr account is neither needed nor, it seems, allowed (R10).

## The rule being met

- **R1.** ADR 0042, amendment of 2026-12-23, point 13: everything the token lists is the pool's; OpsCrew's own
  credential reads something outside that the pool's token gets 403 or 404 for; the account or project is the
  pool's where the API names it; the credential is not an owner's or administrator's and can't make users or
  credentials. UpCloud and IONOS stay out because the documentation does not rule out that the credential gives
  itself more access (`specs/100-worker-autoscaling/research.md`, T10012;
  `packages/contracts/src/server-pool.ts`). DigitalOcean passed with a separate Team and custom scopes, although
  the same person owns that team, so the scopes are what bound the token.

## Linode (Akamai Cloud)

- **R2. Token scopes are by product, never by resource.** `linodes:read_write` is "all endpoints related to your
  Linodes"; `firewall:read_write` all firewall endpoints (spec, `securitySchemes`). Deleting needs only
  `linodes:read_write` and `delete_linode` (spec, `DELETE /linode/instances/{id}`). A token with that scope in the
  user's main account can delete every Linode its user can reach.
- **R3. IAM roles cannot express "only what it created", as documented.** `account_linode_creator` only allows
  creating; view, update and delete come from `linode_viewer`/`linode_contributor`/`linode_admin` on named,
  existing Linodes. Account-level roles cover existing and future entities.
  https://techdocs.akamai.com/cloud-computing/docs/identity-access-cm-available-roles ,
  https://techdocs.akamai.com/linode-api/reference/put-iam-users-role-permissions (spec). No tag or group scope
  is mentioned. Whether a creator gets any right on what it creates is **unconfirmed**: neither the role pages,
  the migration page (https://techdocs.akamai.com/cloud-computing/docs/migration-grants-identity-and-access) nor
  the create reference says. IAM is generally available since 2026-03-31
  (https://techdocs.akamai.com/linode-api/changelog/mar-31-2026-iam-cm-ga).
- **R4. Legacy grants** (`add_linodes`, per-Linode `read_only`/`read_write`) are marked deprecated (spec,
  `/account/users/{username}/grants`). The grant a creator gets is **unconfirmed**. Don't build on them.
- **R5. Child accounts** are part of a partner arrangement
  (https://www.linode.com/docs/products/platform/accounts/guides/parent-child-accounts/ , titled "for Akamai
  Partners", (search)). Not for an ordinary customer.
- **R6. A separate account is a hard boundary, and Akamai allows one** (read on 2026-12-28).
  - **Said outright:** "There is no restriction on the number of Linode accounts you may have. However, if we
    determine that you are creating multiple accounts in an attempt to bypass restrictions or limits on an
    existing account, we may prevent you from creating new accounts." It is the accepted answer to Linode's own
    question, about 4.5 years old, written as "we", without a staff label.
    https://www.akamai.com/cloud/community/questions/22948/my-signup-was-flagged-as-fraudulent-behavior
  - **The same in two more answers:** "You are more than welcome to have multiple accounts", with separate bills,
    logins and API tokens (https://www.akamai.com/cloud/community/questions/18844/how-do-i-become-a-linode-reseller).
    Only the user name must be new: email, phone, address and card can be the same
    (https://www.akamai.com/cloud/community/questions/23584/can-i-create-different-account-with-the-same-credit-card).
  - **The contract doesn't limit it.** No clause on the number of accounts was found in the Master Services
    Agreement (1.4.0, https://www.akamai.com/legal/msa, read through a page reader) or in the Acceptable Use
    Policy (V7, in force since 2026-08-01, https://www.akamai.com/legal/acceptable-use-policy, read in full).
  - **What follows for the user:** the sign-up details must be true and match the card's holder. A second account
    is never a way around a limit on the number of servers: that is raised by a support ticket. A business can
    redeem one promo code ever, so the second account brings no new credit
    (https://www.akamai.com/legal/promotion-redemption-rules-conditions). Each account gets its own invoice.
  - **Still open:** no current contract says it in so many words. A new account can be held for a manual
    review (https://techdocs.akamai.com/cloud-computing/docs/getting-started).
- **R7. The token cannot widen itself.** Creating tokens needs `account:read_write`, a new token has at most its
  parent's scopes, and scopes can't be changed afterwards
  (https://techdocs.akamai.com/linode-api/reference/post-personal-access-token). Creating users needs
  `account:read_write` (spec). No writing operation in the spec is open to any token without a scope, except
  `POST /monitor/services/{type}/metrics`, which only reads figures. So a token with `linodes:read_write` and
  `firewall:read_write` meets "can't make users or credentials" by documentation.
- **R8. Expiry** is optional and tokens can't be renewed (same page). **IP restriction: none documented.**

## Vultr

- **R9. A customer can make more organizations.** Console, user name, Manage User, Organizations, Create
  Organization. Needs a verified email, at least one active funded organization of one's own, none suspended,
  fewer than 10 owned, and no SSO or SCIM user. Billing is new or copied ("Copy Existing"); each organization is
  invoiced separately. https://docs.vultr.com/platform/iam/organizations/create ,
  https://docs.vultr.com/support/platform/iam/organizations/what-gets-copied-when-i-create-an-organization-from-an-existing-one
- **R10. A second account is not allowed:** "you shall not have more than one Account at any given time"
  (https://www.vultr.com/legal/tos/ , (search) of a copy indexed long ago; the live page answered 403, so the
  current wording is **unconfirmed**). Never tell users to open one.
- **R11. Organizations are isolated,** also on the API: resources belong to the organization they were made in.
  https://docs.vultr.com/support/platform/iam/are-my-resources-and-data-isolated-between-organizations . Keys are
  listed per organization (https://docs.vultr.com/platform/api/current-user/list-api-key). Which organization a
  request acts in, for a person who is in several, is **unconfirmed**; a service user made in the pool's
  organization avoids the question.
- **R12. Inside one organization there is no usable scoping.** Policies can name `instance:`, `database:`, `vpc:`,
  `loadbalancer:`, `kubernetes:` and `baremetal:` ids; no SSH key or firewall, no tags, no conditions on policy
  statements (`Effect`, `Action`, `Resource` only, (govultr) `organization.go`). How a resource id affects
  `compute.instance.Create` and lists is **unconfirmed**, and a new server's id is not known in advance.
  https://docs.vultr.com/support/platform/iam/what-is-resource-scoping-in-iam
- **R13. "Projects" as a boundary: none found.** No project scope appears in the IAM pages read.
- **R14. Sub-accounts** are switched on by Vultr (Sales or Support), bill to the parent
  (https://docs.vultr.com/platform/other/sub-accounts/create-a-sub-account ,
  https://docs.vultr.com/platform/other/sub-accounts/faq). Their isolation and API keys are not described. Not
  needed once organizations are used.
- **R15. Service users** are API-only identities with their own keys, added directly to an organization
  (https://docs.vultr.com/platform/iam/service-user/how-to-create-a-service-user ,
  https://docs.vultr.com/support/platform/iam/what-is-a-user-in-vultr-iam). Users get only what policies, groups
  and roles give them (https://docs.vultr.com/support/platform/iam/what-are-permission-policies). Deny by default
  and the precedence of `Deny` are **unconfirmed** as stated rules.
- **R16. Actions a pool would need:** `compute.instance.Create/Delete/List/Read`,
  `compute.sshkey.Create/Delete/List/Read`, `network.firewall.Create/Delete/List/Read`.
  https://docs.vultr.com/platform/iam/policies/iam-policy-actions-map/compute-actions ,
  https://docs.vultr.com/platform/iam/policies/iam-policy-actions-map/network-actions . Whether create needs
  anything more is **unconfirmed**.
- **R17. The gate: keys that make keys.** `POST https://api.vultr.com/v2/apikeys` makes a new key for the current
  user with the current key, and the key can be set never to expire
  (https://docs.vultr.com/platform/api/current-user/new-api-key). That page names no permission. The actions
  reference says `account.user.Create` is "Create user or API key"
  (https://docs.vultr.com/platform/iam/policies/iam-policy-actions-map/account-actions). That a user without it
  is refused on their **own** `/v2/apikeys` is **unconfirmed**. If it is not refused, Vultr fails point 13 as
  IONOS does.
- **R18. IP allowlist:** per user, not per key; open to all IPv4 and IPv6 until those two entries are disabled;
  set by root or a user with Manage Users
  (https://docs.vultr.com/platform/iam/organizations/manage-user-api-access/how-to-manage-vultr-api-access-control-for-users).
  **Expiry:** optional per key
  (https://docs.vultr.com/platform/iam/organizations/manage-user-api-access/how-to-create-an-api-key-for-a-user).

## Running a pool: Linode

- **R19. Billing.** Hourly, "always rounded up to the nearest hour", monthly cap for most plans (none for G8, GPU,
  extra IPv4 from 2026-07-01). Powered off still bills.
  https://techdocs.akamai.com/cloud-computing/docs/understanding-how-billing-works . The definition already says
  `counts: "started-hour"`.
- **R20. Create** (`POST /linode/instances`,
  https://techdocs.akamai.com/linode-api/reference/post-linode-instance and spec): `tags`, `label`,
  `metadata.user_data` (base64, at most 65535 bytes, needs a region with `Metadata` and a cloud-init image),
  `authorized_keys` inline (no SSH key resource), `firewall_id` (for legacy configuration interfaces),
  `booted` defaults to true. Without `firewall_id` an account's default firewall applies.
- **R21. Names and idempotency.** No idempotency key documented. Label: letters, digits, `-`, `_`, `.`, no `--`,
  3 to 64 characters. Firewall labels **must be unique** and are 3 to 32 characters (spec). That instance labels
  are unique per account is widely assumed but **unconfirmed** in official text ((search) only). Tag length 3 to
  50 (spec, `POST /tags`). `<app>-<env>-<pool id>-<copy>` can exceed 32 and 64: plan a shortened name.
- **R22. Rate limits:** 20 creates per 15 s, 200 paginated GETs a minute, 1600 other calls a minute, 429 beyond.
  https://techdocs.akamai.com/linode-api/reference/rate-limits
- **R23. Limits and boot time.** An account limit is raised by support ticket
  (https://techdocs.akamai.com/cloud-computing/docs/troubleshooting-cloud-manager-errors); the default number is
  **unconfirmed**. IPv4 caps per data centre since 2026-10-28
  (https://techdocs.akamai.com/cloud-computing/changelog/oct-28-2026-ipv4-limits , (search)). Deploy takes "from
  about 3 minutes" for distribution images
  (https://techdocs.akamai.com/cloud-computing/docs/create-a-compute-instance). Check the install rehearsal and
  the controller's waiting times against that.
- **R24. Network.** Cloud Firewall is free, stateful, one per Linode, 25 rules; rules don't apply to VLAN traffic
  (https://techdocs.akamai.com/cloud-computing/docs/cloud-firewall). VPC and VLAN exist; the pool needs neither
  (WireGuard over public addresses, 100 research).
- **R25. Delete:** unreserved IPs are given up; disks, backups, profiles and interfaces are deleted; volumes are
  only detached; reserved IPs stay and bill; billing stops. Refused while cloning or restoring, or with a resource
  lock (spec, `DELETE /linode/instances/{id}`).

## Running a pool: Vultr

- **R26. Billing.** Hourly, metered in one-hour units from deployment, cap 672 h a month for Cloud Compute,
  Optimized and Bare Metal (730-hour model for GPU and VX1). Stopped servers bill until destroyed.
  https://docs.vultr.com/support/platform/billing/how-am-i-billed-for-my-servers
- **R27. Create:** `POST /v2/instances` with `label`, `tags`, `user_data`, `sshkey_id`, `firewall_group_id` (as
  `packages/providers/vultr/module/main.tf` uses them; (govultr) `instance.go`). No idempotency key documented
  ((search)). Whether labels or SSH key contents are unique: **unconfirmed**. Without a unique name there is no
  create lock; the package must find one (see open question 4).
- **R28. Rate limit:** 30 requests a second per source IP, 429 beyond.
  https://docs.vultr.com/support/platform/api/what-rate-limits-apply-to-the-vultr-api
- **R29. Limits and boot time.** Caps on instance count and monthly instance cost, raised by a request form
  (https://docs.vultr.com/platform/billing/manage-account-limits). "Copy Existing" copies limits (R9). Default
  numbers **unconfirmed**. Boot time: only marketing ("seconds"), **unconfirmed**.
- **R30. Network.** Firewall group attached at create; the repository's module records a stateful default-deny
  inbound. VPC exists and is not needed. Whether firewall groups cost nothing: **unconfirmed**.
- **R31. Delete:** `DELETE /v2/instances/{id}` (`specs/037-more-server-providers/research.md`). Backups,
  snapshots, reserved IPs and block storage are separate resources; a reserved IP bills until deleted
  (https://docs.vultr.com/support/products/network/are-reserved-ips-free , from 100 research). That the ordinary
  IPv4 goes with the server, and the status while deleting: **unconfirmed**.

## Set-up, probe and refusals

### Linode

- **R32. The user:** opens a second Akamai account (own username; the same card may be used), and there makes a Personal
  Access Token with **Linodes: Read/Write** and **Firewalls: Read/Write**, everything else "No Access", with an
  expiry they will renew. Sets `OPSCREW_CONTROLLER_LINODE_TOKEN`.
- **R33. Read-only probe.**
  1. `GET /v4/linode/instances` and `/v4/networking/firewalls`: every item carries the pool's id.
  2. With OpsCrew's own `LINODE_TOKEN`, pick a real Linode outside the pool; the pool token's
     `GET /v4/linode/instances/{id}` must be refused (404 expected, code **unconfirmed**).
  3. Refused: `/v4/account`, `/account/users`, `/profile/tokens`, `/volumes`, private `/images`,
     `/nodebalancers`, `/vpcs`, `/domains`, `/lke/clusters`, `/databases/instances`, object storage keys, events.
     The package lists these from the spec's GET operations. A refusal proves the scope is absent.
  4. `GET /v4/profile` answers without a scope (spec): record `username`, and refuse if it equals the username
     OpsCrew's own token shows. Equal or not, only step 2 proves separate accounts, since two users of one
     account have different names.
- **R34. Refuse:** the same token as `LINODE_TOKEN`; any extra scope that step 3 finds; anything listed without
  the pool's id; an outside Linode the pool token can read; no outside Linode to test with (as for DigitalOcean).
  A restricted user in the main account is refused by step 2 or 1.
  A scope with nothing to read cannot be seen; say so in the guide.

### Vultr

- **R35. The user:** creates an organization for the pool alone ("Copy Existing" reuses the payment method), adds
  a **service user**, attaches one policy with only R16's actions, enables its API access, makes a key with an
  expiry, and optionally limits the user to the app server's address. Sets
  `OPSCREW_CONTROLLER_VULTR_API_KEY`. A limit to the app server alone also refuses the install probe and any
  create made from the user's computer, so the text must say to allow that address too.
- **R36. Read-only probe.**
  1. `GET /v2/users/me/policies` (https://docs.vultr.com/platform/iam/user-assignments/how-to-list-current-user-policies),
     with the current user's groups and roles: the allowed actions are exactly R16's or fewer, with no wildcard.
     Whether such a user may read this without an `iam.user.*` action is **unconfirmed**; add only
     `iam.user.ListPolicies/ListGroups/ListRoles` if needed. This is the closest to OVHcloud's check of rights.
  2. Lists of instances, firewall groups and SSH keys show only the pool's.
  3. A server outside the pool, picked with `VULTR_API_KEY`: the pool key's `GET /v2/instances/{id}` is refused.
  4. Refused: `/v2/account` (`account.billing.Read`), `/v2/users`, `/v2/apikeys`, `/v2/policies`,
     `/v2/organizations`, bare metal, block storage, snapshots, reserved IPs, VPCs, load balancers, databases,
     Kubernetes, DNS. The status Vultr uses for a refusal is **unconfirmed**.
  A refused `GET /v2/apikeys` shows that `account.user.List` is missing, not `account.user.Create`; R17's live
  test is what settles creating.
- **R37. Refuse:** the same key as `VULTR_API_KEY`; a root or owner key (it reads account, users or keys); any
  managed or wildcard policy; any action outside R16 and the read-own-rights ones; anything listed without the
  pool's id; no outside server to test with.

## Files a pool provider needs (from DigitalOcean's, commit 55f2f32f4, #581)

- **R38.** In the provider package:
  - `declaration.json`: `controllerToken` with `envVars`, `place` (`account` for Linode, `organization` for
    Vultr) and `setup` (one or two sentences, at most 300 characters, no full stop inside, no link; `place` must
    start with a consonant, as `scripts/gen-providers.ts` checks, so **`account` and `organization` are refused**
    today: widen the pattern and the texts' `a`/`an`, or choose other words);
  - `src/pool.ts` and `src/pool.test.ts` (`ServerPoolApi`: `list`, `create`, `delete`, `hourlyPrice`, `probe`),
    on the helpers in `packages/core/src/pool-provider.ts`;
  - `src/definition.ts` (`serverPool`), `src/client.ts` (export the token's variables and `readToken`),
    `src/connector.ts` (use them), `src/declaration.test.ts`, `src/definition.test.ts`.
- **R39.** Generated by `pnpm gen:providers` and the bundle steps, never by hand: `packages/contracts/src/generated/
  cloud-providers.ts`, `packages/controllers/src/generated/pool-bundle.ts` and `bundle.ts`,
  `packages/server-agent/src/generated/bundle.ts`, the plugin manifests.
- **R40.** Outside the package: the provider's entry in the comment of `packages/contracts/src/server-pool.ts`
  (shared file); tests that list pool providers (`packages/agents/src/advise/rules/on-demand.test.ts`, its
  `__fixtures__/rule-readings.ts`, `packages/agents/src/drift/pool.test.ts`,
  `packages/agents/src/shared/pool-place.test.ts`); docs `docs/guide/{linode,vultr,scaling,provider-packages,
  mcp-clients,credential-rotation}.md`, `docs/e2e-coverage.md`; the roadmap entry and `specs/117-*`.

## Additional Akamai Cloud API v4 reference facts (R41–R45)

- **R41 (Linode Interfaces vs legacy `firewall_id` & post-create verification):** Akamai's OpenAPI spec for
  `POST /v4/linode/instances` (`https://techdocs.akamai.com/linode-api/reference/post-linode-instance`)
  documents `interface_generation` (`"legacy_config" | "linode"`) and states that top-level `firewall_id`
  applies to legacy configuration interfaces (`interface_generation: "legacy_config"`). Passing
  `interface_generation: "legacy_config"` alongside `firewall_id` selects the legacy interface path explicitly;
  `GET /v4/linode/instances/{linodeId}/firewalls`
  (`https://techdocs.akamai.com/linode-api/reference/get-linode-firewalls`) lists the firewalls actually
  attached to a Linode (requires `linodes:read_only`), allowing post-create verification that the copy's
  deny-all firewall is attached.
- **R42 (Naive UTC timestamps):** Akamai API v4 returns ISO-8601 UTC timestamps without a timezone suffix
  (e.g. `"2026-12-28T10:00:00"`), documented across `GET /v4/linode/instances` and `GET /v4/networking/firewalls`
  (`https://techdocs.akamai.com/linode-api/reference/get-linode-instances`). Normalizing missing timezone
  offsets by appending `"Z"` prevents local-timezone skew; lock age should compare against the HTTP `Date`
  response header.
- **R43 (Public `GET /v4/images`):** `GET /v4/images`
  (`https://techdocs.akamai.com/linode-api/reference/get-images`) returns public distribution images even
  without an `images` OAuth scope (or unauthenticated), so a `200` on `/v4/images` does not indicate
  `images:read_only` access.
- **R44 (Firewall fields, label rules, and `root_pass`):** `GET /v4/networking/firewalls`
  (`https://techdocs.akamai.com/linode-api/reference/get-firewalls`) returns `id`, `label` (3–32 chars,
  alphanumeric / `.` / `_` / `-`, no consecutive `--`, unique per account), `created`, `status`
  (`"enabled" | "disabled" | "deleted"`), and `rules` (`inbound_policy`, `outbound_policy`, `inbound`,
  `outbound`). `POST /v4/linode/instances` requires `root_pass` whenever `image` is specified
  (`https://techdocs.akamai.com/linode-api/reference/post-linode-instance`).
- **R45 (Out-of-scope endpoints & `GET /v4/profile` `restricted`):** Akamai's OpenAPI spec gates
  `GET /v4/profile/sshkeys` behind `account:read_only`
  (`https://techdocs.akamai.com/linode-api/reference/get-ssh-keys`), `GET /v4/longview/clients` behind
  `longview:read_only` (`https://techdocs.akamai.com/linode-api/reference/get-longview-clients`), and
  `GET /v4/networking/ips` behind `ips:read_only`
  (`https://techdocs.akamai.com/linode-api/reference/get-ips`). `GET /v4/profile`
  (`https://techdocs.akamai.com/linode-api/reference/get-profile`) returns `username` and `restricted`
  (boolean: `true` for restricted sub-users, `false` for unrestricted account users), allowing the probe to
  distinguish a separate account's unrestricted user from a restricted sub-user inside the main account.

## Recommendation

1. **Build Linode first,** with R32 to R34: the boundary is the account, the scopes and the ban on making tokens
   are documented, and the probe is DigitalOcean's shape. The founder accepted the second account
   on 2026-12-28 (R6).
2. **Build Vultr only after R17's live test** shows that a service user with R16's policy gets refused on
   `POST /v2/apikeys` (and on changing its own user, policies and allowlist). The test is cheap and needs no
   server. If that request succeeds, leave Vultr out and record why, as for IONOS.
3. In neither case allow a credential of the account or organization that holds the app's other servers, also
   not a restricted user or a resource-scoped policy.

## Open questions

1. Settled on 2026-12-28: OpsCrew asks for a second Akamai account (R6).
2. **Founder:** who provides the test accounts? Linode: a second account with a payment method. Vultr: a second
   organization with a payment method, billed separately. Plus a little server time (one hour minimum each).
3. **Live, Vultr:** R17; refusal status codes; whether the service user can read its own policies; whether the
   current wording of the terms is still R10's.
4. **Live, both:** what stops two creates of one name. Linode: is a duplicate instance label refused (else use a
   unique firewall label as the lock)? Vultr: is a duplicate SSH key or name refused (DigitalOcean's and
   OVHcloud's locks rely on that)? If nothing is refused, read the list again before and after, as Scaleway's
   package does with stopped servers.
5. **Live, Linode (optional):** does a restricted user with `account_linode_creator` get `linode_admin` on what
   it creates? If yes, a second user in the main account might do, and the second account would not be needed.
6. **Live, both:** delete removes the ordinary IPv4; create-to-ready time; default instance limits of a new
   account or organization.
