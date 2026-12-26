# ADR 0014: Cloudflare resources shared by several OpsCrew apps

- Status: accepted
- Date: 2026-10-17
- Decision makers: founder, lead

## Context

Each OpsCrew app's Terraform owned two whole zone rule sets: the WAF custom rules and the
configuration rules. A zone holds one rule set of each kind. So a second OpsCrew app in the same
zone, or a zone with rules of the user's own, could not get its probe block and strict TLS rule,
and destroying an app deleted rule sets others relied on.

The account's Zero Trust organization and one-time-PIN identity provider had the same problem.
The first app created them, and its destroy deleted them under every other app's Access.

Terraform's Cloudflare provider can only own a whole rule set. Research and a live spike
(specs/011-shared-cloudflare-zone/research.md) confirmed that the Rulesets API adds, changes and
deletes single rules, and that rules carry a stable `ref` the client chooses.

## Decision

- **One shared rule per phase.** OpsCrew keeps one rule of its own per phase in a zone, found by
  its fixed `ref`: `opscrew-block-probes` and `opscrew-strict-tls`. Its hostname set is the union
  of every OpsCrew app's hostnames in the zone. Each app adds and removes only the hostnames it
  recorded in `.opscrew/cloudflare.json`.
- **A typed adapter.** These rules, plus the Zero Trust organization and the one-time-PIN identity
  provider, leave Terraform. A typed part of `@opscrew/connector-cloudflare` inspects them, plans
  one app's change, and applies it behind an approval of the new kind `cloudflare-apply`, bound to
  the plan's SHA-256 hash. It re-reads OpsCrew's rule just before writing and stops if the rule
  changed since the plan.
- **Rules OpsCrew did not create** are never changed or reordered. A `PUT` is sent only to a
  missing entrypoint.
- **Zero Trust pieces** are created when absent and never deleted.
- **Later zone-wide settings** are set per hostname where the user's plan allows it. Otherwise
  OpsCrew reads the setting first and never overwrites one that already differs.

## Consequences

- **Provision** gains one more approval before the IaC plan. Both hashes are printed for
  `--approve`. Destroy removes this app's hostnames under its typed confirmation.
- **Rule slots:** a Free zone fits any number of OpsCrew apps in two rule slots, limited only by
  the 4,096-character expression, roughly 60 to 100 hostnames. (Later addenda add a probe rule
  for WordPress sites, one for WordPress sites with `xmlrpc.php` open, and one for apps that check
  only the start of the path, up to five slots.)
- **Concurrency:** Cloudflare has no locking, so two applies at the same moment in one zone are
  caught by the re-check, not prevented.
- **Constitution 1.5.0:** Principle I names the Cloudflare shared-resources adapter.

## Addendum: a second probe rule for WordPress sites (feature 083, T8313, 2026-12-17)

- **The second rule:** a zone with WordPress sites holds a second rule in the custom-rules phase, `opscrew-block-probes-wordpress`. It lists those sites' hostnames and leaves `/wp-admin` and `/wp-login.php` open; the common rule `opscrew-block-probes` stays as it was for every other app.
  - **Its cost:** one more custom-rule slot in the zone.
- **Moving between the rules:** a site moves between the two rules in one plan, approved by hash like any other.
  - **The order:** in every phase, rules the plan deletes are planned and applied before rules it adds, so the move fits on a full zone.
  - **No hostname in both:** a hostname the other probe rule lists, and the app's record doesn't own there, stops the plan with `hostname-claimed`.

## Addendum: a third probe rule for WordPress sites with `xmlrpc.php` open (feature 083, T8315, 2026-12-17)

- **The third rule:** `opscrew-block-probes-wordpress-xmlrpc`, in the custom-rules phase. It lists the hostnames of WordPress sites whose plan sets `security.wordpressXmlrpc: true`, and blocks `/.env`, `/.git` and `/phpmyadmin` only. Jetpack and the WordPress mobile apps reach `xmlrpc.php` through it.
  - **Its cost:** one more custom-rule slot, so a zone can hold up to three of OpsCrew's probe rules (of Free's five custom rules).
- **One rule per hostname:** a hostname is in exactly one of the three probe rules. It moves between them under the second addendum's rules: one hash-approved plan, with deletes before adds, and `hostname-claimed` when another rule lists it.

## Addendum: a probe rule that checks only the start of the path (#629, 2026-12-26)

- **Why:** the common rule matches its paths anywhere, so behind it a file server or a Git host can't serve files and repositories whose own names hold one of them.
- **The rule:** `opscrew-block-probes-root`, in the custom-rules phase, for apps whose plan sets `security.probeRule: root`. It blocks the common rule's six paths at the start of the path. A path that starts with a second slash, or holds a dot segment, an encoded dot or a character encoded twice, is checked anywhere. The rule looks for those parts in `raw.http.request.uri.path`, the path as it was sent, which is what the server gets by default. Cloudflare's default normalization removes dot segments without merging slashes, so `/a//../.env` is `/a/.env` in `http.request.uri.path` and `/.env` to a server that merges slashes first. Cloudflare lists no plan that the field needs.
  - **Its cost:** one more custom-rule slot, only in a zone with such an app, so a zone can hold up to four of OpsCrew's probe rules (of Free's five custom rules). The approval says so.
- **One rule per hostname, as before:** turning the setting on or off moves the hostname in one hash-approved plan. A WordPress site doesn't take the setting.
