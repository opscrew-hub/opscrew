# Plan: a website beside an app without one (108)

## Found in the code (`main`, 2026-12-24)

- **The web ports are open on every created app server.** `packages/iac-templates/src/infra/index.ts` gives
  `module "server"` no `web` argument, the module's default is `true`, and `httpAllowedCidrs` returns every
  address unless the plan's own edge has compact ranges. So a bot's or game's server has 80 and 443 open in the
  provider's firewall and in ufw. `webProblem` (`packages/agents/src/shares/first-app.ts`) and
  `firstAppWithoutWeb` (`packages/connectors/ssh-host/src/findings.ts`) say otherwise.
- **`claimFindings` compares the way of serving with every active app,** also one without a website, whose
  record says `public`. So a bot blocks a site behind Cloudflare on the user's own server too.
- **A bot's own host plan removes the web filter:** `webFilterStep` takes a filter away when the app being
  set up wants none, trusting that all apps are served the same way. `ufwStep` does the same with web rules.
- **Each deploy brings up the shared proxy** when its app serves the web, so the first website starts it.
  T10802 proves that on a game's server.

## Decisions

- **D1. A field in the first app's plan, `target.sharedWeb`,** beside `target.sharedPorts`: only the first app's
  plan holds the cloud firewall, and its approval must show the change. One value, `cloudflare`; absent means
  every address. It is refused on a plan whose own app serves the web (that app's setting decides) and with a mail
  server.
- **D2. `httpAllowedCidrs` returns Cloudflare's ranges with `sharedWeb`.** The ranges come from where a proxied
  plan gets them (`ctx.cloudflareRanges`), so provision fetches them for such a plan too. Where the firewall is the
  server's own, the change goes the way a change of ranges goes there today.
- **D3. The step comes after the site's provision,** as with ports, since design reads the site's record. The
  gap is closed by the order: nothing answers on the server before the site's first deploy.
- **D4. The rule in one place.** One function says whether an app takes part in the way of serving (it serves
  the web, or has public ports). `claimFindings`, the first-app check, design's choice for a second app and the
  user's own servers use it.
- **D5. On the user's own server** an app that takes no part keeps what the others need: the wanted filter and
  web rules come from the other active records. It plans no change to them, and its removal takes them away only
  when no website is left.
- **D6. Records say `web: false` for every app without a website.** Found while building: only native games did.
  A bot's, worker's or Docker game's record is corrected at that app's next provision; until then, on the user's
  own server, it counts as a website and nothing is closed for it. A record of a native game from before 094
  keeps its finding (provision that app again).
- **D7. Another edge than Cloudflare** stays as it is for a second app today: the ports are open to all, and the
  origin header or mTLS is the gate.
- **D8. Whom the web ports were opened to is recorded** in `deployment.webPortsOpenTo` when an apply finishes, for
  every app on a server OpsCrew created. The rendered files prove nothing, since `--plan-only` and a declined
  approval change them too. Without a record, the plan counts only while its provisioned hash matches; otherwise
  it is unknown, and `retarget` refuses until the first app's next provision (review of #577).

## The ADR

ADR 0035 gets an amendment (2026-12-24, confirmed by the founder the same day): the sentence that refuses a
second app with web next to a first app without web goes, and `target.sharedWeb` joins `target.sharedPorts`.
No approval changes: the firewall change is in the first app's own hash-approved plan.
