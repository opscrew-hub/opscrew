---
name: opscrew-deploy
description: Take the user's app from this repository to a hardened production deployment on their own cloud, a server they already have, a Portainer they already run (on a NAS or any Docker host), a Kubernetes cluster they already run, a shared hosting account they already pay for (cPanel, Plesk, DirectAdmin or SFTP), or for a site with no server Cloudflare's hosting or GitHub Pages, with OpsCrew (scan, analyze, interview, design, prepare the code, then provision), and turn Portainer on or off. Use when the user wants to deploy, host, launch or "put online" their app, deploy to their own server, home server, NAS, Portainer, Kubernetes cluster or shared hosting (cPanel and the like), or move it off Lovable, Bolt, Replit or v0 hosting.
---

# Deploy this app with OpsCrew

OpsCrew gives you deterministic, safe tools through its MCP server (`opscrew_*`). You do the
reasoning and talk to the user; OpsCrew does detection, pricing, rendering and anything that touches
infrastructure. Follow these steps in order and keep the user informed in plain English.

## Rules (always)

- Never run `tofu`, `terraform`, the provider's own CLI (such as `hcloud`), `aws`, `gcloud`, `az`,
  `ssh` or `curl` yourself for this flow. Infrastructure changes happen only through OpsCrew, after
  the user approves a plan.
- Never ask the user to paste tokens, passwords, passphrases, private keys or `.env` values into
  this chat, and never print them. Secrets are entered in the user's own terminal by
  `opscrew provision`.
- Do not edit files under `opscrew/`, `.opscrew/` or `.github/workflows/opscrew-deploy*.yml`;
  OpsCrew writes and validates those. The one exception is a setting in `opscrew/plan.yaml` or
  `opscrew/declared.yaml` that a guide or the `opscrew-capabilities` skill names, once the user agrees to it.
- Tell the user what each step will do and what it costs before doing it.

## Reference files

This skill bundles detailed references in `references/` next to this file. Read the matching
reference file before giving target-specific or day-2 guidance:

- `references/targets-and-providers.md` — Read during **Steps 3–4** for target-specific interview
  and design rules (`own`, `portainer`, `kubernetes`, `hosting`, `cloudflare-workers`,
  `github-pages`, home hosting), cloud-provider caveats, components, builders, reverse proxies (`caddy`, `nginx`,
  `openlitespeed`), and object storage.
- `references/provisioning-plans.md` — Read during **Step 7** for multi-plan hashes
  (`cloudflarePlanHash`, `storagePlanHash`, `hostPlanHash`, `stackPlanHash`,
  `postgresRebuildPlanHash`), hosting plans A/B, recovery copy (`keyOut`), origin protection, and
  workers/cron rollout behavior.
- `references/day2-and-operations.md` — Read **before starting** or **after the first deploy** for
  domains, environments, PR previews (including `--share-server` / `--app-zone`), promotion,
  rollback details, localhost, runner machines & hardening, monorepos / multi-app repos, Portainer
  add-on, split placement, VPN devices, teardown (`destroy`), retargeting (`retarget`), and
  Cloudflare account moves.
- `references/bug-reporting.md` — Read when an OpsCrew command or tool produces concrete evidence
  of a likely OpsCrew product bug.

When the user asks for anything these steps don't cover, and always **before you say that OpsCrew can't
do something**, use the `opscrew-capabilities` skill: every feature by what a user asks for, with its tool or
terminal command and guide.

## Steps

1. **Scan.** Call `opscrew_scan`. Summarise critical and high findings in plain English and offer to
   fix them first (see the `opscrew-scan` skill). Do not continue to deployment while a live secret
   is committed in the repository unless the user explicitly accepts the risk.
2. **Understand the app.** Call `opscrew_detect` and describe the stack back to the user in two or
   three sentences (framework, database, where it came from). Correct obvious misunderstandings by
   asking the user.
3. **Interview.** Call `opscrew_interview_questions`. If the user already stated where they want to
   deploy (for example `"own"`, `"hetzner"`, `"portainer"`, or `"hosting"` — `"localhost"` is for
   non-prod environments via `opscrew_env_add`), pass `provider` right away; otherwise pass
   `provider` once the user picks a target so OpsCrew filters out irrelevant questions and returns
   only that target's follow-ups. Then call `opscrew_save_requirements` with the answers.
   - Ask **only** the essential questions returned by default. Do not ask for `region` or
     `budgetMonthly` on `own`, `proxmox`, `portainer`, `kubernetes`, `hosting`, or `localhost` (and
     do not ask for `region` on `cloudflare-workers` or `github-pages`), and do not ask `dnsProvider` when no
     domain is given.
   - Never propose or assume defaults for user-preference questions (`provider`,
     `expectedMonthlyUsers`, `region`, `budgetMonthly`, `domain`, `dnsProvider`) — ask the user
     directly using the question's options when it has them.
   - Only offer to customize advanced settings (`uptime`, backups/`dataCriticality`, `signImages`,
     `deployTags`, `encryptData`, and advanced server connection options) if the user asks — call
     `opscrew_interview_questions` with `advanced: true` then; otherwise let OpsCrew apply the
     predefined defaults (or previous saved values).
   - Where to run the app: any cloud provider OpsCrew creates servers on (`npx opscrew providers`
     lists them and the variables each needs), a server the user already has (`own`, including a
     home server), an existing Portainer (`portainer`), a Kubernetes cluster they run
     (`kubernetes`), a shared hosting account (`hosting`), or (where it fits a site with no server) `cloudflare-workers` or `github-pages`.
   - Never ask for SSH keys, passphrases, Portainer tokens (`PORTAINER_API_KEY`), hosting tokens, or
     passwords in chat, and never write a private server/Portainer address into a file, commit, or
     PR.
   - When the user picks `own`, `portainer`, `kubernetes`, `hosting`, `cloudflare-workers`, `github-pages`, home
     hosting, background workers, hosted services, or S3 storage, read
     `references/targets-and-providers.md` for the exact questions and rules.
4. **Design.** Call `opscrew_design_options`. Present each option with its monthly cost, whether it
   fits the budget and its trade-offs; say which one OpsCrew recommends and why. When prices are
   marked as static estimates, say so. After the user chooses, call `opscrew_select_design`.
   - Pass on components (workers, cron jobs, services, memory limits, licences), builder choice,
     zero-downtime switch caveats (migrations must keep working with the running version; servers
     under 1 GB and Portainer pause briefly on restart), and reverse proxy (`caddy`, `nginx`,
     `openlitespeed`). If the budget currency differs from provider prices, say OpsCrew uses an
     approximate rate (search for today's rate only if the user asks for exact conversion).
   - Before the user approves a plan on `own`, `portainer`, `kubernetes`, `hosting`, `cloudflare-workers`,
     `github-pages`, OpenLiteSpeed, or a cloud provider with billing/snapshot/location caveats, read
     `references/targets-and-providers.md` and pass on every provider/target caveat.
5. **Prepare the code.** Read `opscrew/plan.yaml` (`codeChanges`). Apply the pending changes by
   following the `opscrew-adapt` skill. Show the user the diff and let them commit it (or commit it
   for them only after they say so). The changes must be merged into the deploy branch before the
   first deploy.
6. **Preview the infrastructure (optional).** Call `opscrew_render` and `opscrew_plan` to show which
   files OpsCrew will add and exactly which cloud resources it will create, with cost and policy
   checks.
7. **Provision.** Prefer the user's own terminal, because it is the only place where they can type
   production values (API keys for their app) directly into OpsCrew:

   ```bash
   npx opscrew provision
   ```

   It checks credentials, shows each plan and asks for approval, creates/configures the target,
   stores deploy secrets in CI, and opens a pull request with the infrastructure and deploy
   workflow. Merging that pull request deploys the app, except on the user's own Docker Swarm: there
   it only builds the image, and `npx opscrew provision` run again afterwards puts it live (so does
   every later version), and except with `runner` `none`, where the user runs `npx opscrew release`
   after the merge. On the user's Kubernetes cluster the pods wait for the first image, which the
   merge builds.

   If the user wants to approve from chat instead, call `opscrew_plan`, show them the plan, cost
   and policy results, then call `opscrew_apply` with every returned plan hash (`planHash`, plus
   any `cloudflarePlanHash`, `storagePlanHash`, `backupsPlanHash`, `hostPlanHash`, `stackPlanHash`,
   `pagesPlanHash`, `pagesVerificationPlanHash`, `runnerHostPlanHashes`, `otherPlanHashes`, or
   `postgresRebuildPlanHash` alone when rebuilding Postgres; `opscrew_plan`'s text spells the call
   out). `plans` lists every plan that waits. `later` says what is left for another run: pass it on.
   `notChecked` names what OpsCrew couldn't look at, which may need nothing: say so, and go on with
   step 8 unless `opscrew/plan.yaml` changed since the last provision. OpsCrew asks the user in a dialog
   (destroying plans require typing the server/app name); never claim approval yourself. Unless
   `OPSCREW_APP_ENV_FILE` is set, the user still runs `npx opscrew provision` in their terminal
   afterwards to store app secrets.

   Read `references/provisioning-plans.md` whenever provisioning involves a Cloudflare plan,
   object storage (`storagePlanHash`), an own server (`hostPlanHash`), Portainer (`stackPlanHash`),
   a hosting account (terminal-only), a recovery copy (`keyOut`), origin protection, or
   workers/cron jobs.
8. **Check.** After the first deploy finishes, call `opscrew_verify` and `opscrew_secure` and walk
   the user through anything that failed. Point them to `opscrew/RUNBOOK.md` for day-to-day
   operations. For an app in the user's Portainer behind their own reverse proxy, ask where the
   proxy serves it and pass that address as `url` to `opscrew_verify` (`--url` in a terminal).
   Neither tool checks a Kubernetes cluster: call `opscrew_status`, `opscrew_logs` and
   `opscrew_drift` there instead.

   **The deeper check**, only when the user asks for it: `opscrew_secure` with `deep: true`
   (`npx opscrew secure --deep`) also runs Lynis on the server and ssh-audit and testssl.sh in
   Docker on the user's computer, read-only, in a few minutes. Present each tool's findings by
   severity, and known noise apart with its reason. Without Docker the two outside audits are
   skipped with how to enable them; in a Portainer only testssl.sh runs. Any fix OpsCrew can make
   happens only through its approved plans, never by itself.

## Before you start and later

- **Preflight, drift, status, app values, and recovery copy.** On a fresh clone call
  `opscrew_init_check` first (`npx opscrew init --fix` adds `.opscrew/` to `.gitignore`). Call
  `opscrew_drift` to check outside changes (never prints values), `opscrew_status` for
  proxy/certificates/components/recovery state, `opscrew_values_list` to inspect declared variables
  (set/unset status and plain values only — never secrets), `opscrew_values_set` to update declared
  non-secret (`secret: false`) flags without re-running full `opscrew provision` (secrets still stay
  in the user's terminal via `npx opscrew values set <NAME>`), and
  `opscrew_secrets_status|restore|rotate|folder` for `opscrew/secrets.sops.json` (never read key
  files). See `references/day2-and-operations.md` for full details.
- **No Git host yet, or WordPress.** A project that is only a folder goes to a private repository with
  `npx opscrew publish --to github|gitlab|forgejo|gitea`. After a WordPress app's first deploy,
  `npx opscrew wordpress install` makes its tables and first admin. Both run in the user's terminal.
- **Rolling back.** To undo a release that deploys fine but is wrong, call `opscrew_rollback` once
  the user asks; when the client can't show dialogs it refuses, and the user runs
  `npx opscrew rollback` in their terminal. Follow the `opscrew-troubleshoot` skill's
  "A release that deploys fine but is wrong" first. On a server or this computer, rollback asks how
  to treat the database (in the dialog, or `--database snapshot|migrations|keep`):
  - **snapshot** (default outside prod): restores pre-release data snapshot when migrations changed
    schema/data and losing recent writes is acceptable;
  - **migrations**: runs down migrations when `app.migrations` is set and recent rows must stay;
  - **keep** (default on prod): keeps current DB when changes are backwards-compatible (for
    destructive prod changes, suggest fixing forward).
  A snapshot or down migration requires the user to type the app's name (`--confirm <name>` in
  scripts); never pass or type it yourself. To restore data without changing the app version, use
  the `opscrew-snapshots` skill. See `references/day2-and-operations.md` for snapshot coverage and
  serverless rollbacks.
- **Tearing down, retargeting, and moving Cloudflare.** `npx opscrew destroy`,
  `npx opscrew retarget --to <provider>`, `npx opscrew cloudflare move --to <account>`,
  `npx opscrew domain buy|connect`, and `npx opscrew vpn add|grant` are terminal-only on purpose
  (every typed confirmation and private key stays in the user's terminal). Read
  `references/day2-and-operations.md` before guiding the user through any of these or through
  environments, PR previews, promotion, localhost, runner machines, monorepos / several apps,
  Portainer add-on, or split placement. To look at production data, follow the
  `opscrew-database-access` skill.

If a tool returns an error, read its message and hint to the user and suggest the next step; do not
work around OpsCrew's checks. When an OpsCrew command or tool gives concrete evidence of a likely
OpsCrew defect (not a normal configuration error or a duplicate issue), follow
`references/bug-reporting.md` to prepare a redacted, user-reviewed bug report.
