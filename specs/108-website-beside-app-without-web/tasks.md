# Tasks: a website beside an app without one (108)

Read `spec.md` and `plan.md` first, then ADR 0035 and feature 094's FR-9420 to FR-9428. One branch,
`claude/108-website-joins`, one pull request. Test first, offline, no secret-shaped literal.

- [x] T10801 `target.sharedWeb` and the firewalls (FR-10804, SC-2, SC-3)
  - **Owns:** `packages/plan-schema` (the field, its refusals, the generated schema), `httpAllowedCidrs` and
    what fetches the ranges in `packages/iac-templates` and `packages/agents`, SecOps' firewall policies where
    they read the web ports' sources.
  - **Accept:** each provider's planned firewall with the field lets only Cloudflare's IPv4 and IPv6 ranges reach
    80/tcp, 443/tcp and 443/udp, tested over the registry; a plan without it renders byte for byte as before; the
    field is refused on a web app's plan, on an own server and with a mail server; `secure` and `drift` of the first
    app accept the new rules and report a server that still has the old ones.
  - **Effort:** high.
- [x] T10802 Joining (FR-10801, FR-10802, FR-10803, FR-10808, FR-10809, SC-1)
  - **Owns:** `packages/agents/src/shares`, `packages/agents/src/shared/own-server-design.ts`, design's choice
    of serving for a second app, `claimFindings` and `firstAppWithoutWeb` in `packages/connectors/ssh-host`.
  - **Accept:** a site joins a bot, a worker, a Docker game and a native game, from the folder and from the facts
    file; next to public ports it is DNS only, with the reason; behind Cloudflare next to a bot; a second site
    must match the first; the reverse proxy starts with the first site's deploy on a server that never had one,
    also at a native game's; its memory is counted; the first app's rendered files stay the same; the wrong
    refusal is gone.
  - **Depends:** T10801. **Effort:** high.
- [x] T10803 The step, and what the commands say (FR-10805, FR-10806, FR-10807)
  - **Owns:** `packages/agents/src/provision`, `status/other-apps.ts`, `verify`, `secure`, `destroy` and `retarget`
    where they name shared ports today, and the runbook.
  - **Accept:** each line appears only while it is true; `provision` of the first app refuses each disagreement
    with the records and goes on, warns or refuses as FR-9427 does when it can't look; `--skip-other-apps-check` as
    there; from the facts file the lines say what they can't know.
  - **Depends:** T10802. **Effort:** high.
- [x] T10804 The user's own server (FR-10810)
  - **Owns:** `ufwStep`, `webFilterStep` and the removal steps in `packages/connectors/ssh-host/src/plan.ts`,
    drift's reading of them.
  - **Accept:** a bot and a site behind Cloudflare's proxy, and a bot and a tunnelled site, in both orders: set
    up, provision each again (no change planned), remove each; the filter and the web rules are there exactly
    while a site needs them; a bot with a public port keeps today's refusals.
  - **Depends:** T10802. **Effort:** high.
- [x] T10805 The guide (FR-10811)
  - **Owns:** `docs/guide/shared-server.md`, `own-server.md`, `public-ports.md`, `game-server-agent.md` and
    `actions-runs.md` where they say it can't be done or name `target.sharedPorts`; `docs/e2e-coverage.md`'s row for
    SC-4.
  - **Effort:** medium.
