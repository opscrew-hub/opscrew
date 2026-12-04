# Implementation Plan: Apps without a web process (feature 068)

**Branch**: `068-apps-without-web` | **Spec**: [spec.md](spec.md) | **Research**: [research.md](research.md)

## Summary

`app.healthCheck` (`process` or `command`) replaces `app.port` and `app.healthPath` for an app
without a web process. The `app` service is then deployed, checked and rolled back the way a worker
is today, with no proxy, site, edge, domain or HTTP check. The plan refuses the targets and settings
that need a web process. One helper, `webProcessOf`, is the only way code reads the port and the
health route.

## Dependencies

- **066:** `DeclaredAppSchema` is on `main` (T6601). Its wiring in analyse, interview and design
  (PR #140) touches `packages/agents/src/{declared,design,interview,analyze}/**`. T6806 and T6807
  start after #140 merges. T6801 to T6805 don't depend on it.
- **067:** built side by side. Both add fields to `app` and to `DeclaredWebSchema`, and 067 changes
  the firewall. 067's public ports must not assume a web process: a game server is an app without
  a web process with a UDP port. Whoever merges second rebases the shared files.

## Constitution check

- **I (approvals):** unchanged. The plan is approved by its hash as today, and the deploy runs the
  same workflow. No new standing approval: the rollback already exists for workers.
- **II (plain files):** one new field in `plan.yaml` and `declared.yaml`, each documented.
- **IV (secrets):** the command is written into the Compose file like the release command. The
  guide says never to put a secret in it (read one from the environment instead).
- **Smallest change:** a web app's plan, files and snapshots stay as they are (SC-6801).

## Design

1. **The schema** (plan-schema, shared file):
   - `HealthCheckSchema` in a new `src/health-check.ts`: a discriminated union on `kind`, with
     `process` and `command` (`command: CommandLineSchema`). The schema description of each field
     says what it checks.
   - `app.port: PortSchema.optional()`, `app.healthPath: UrlPathSchema.optional()`,
     `app.healthCheck: HealthCheckSchema.optional()`.
   - `checkHealthCheck(plan, ctx)`, called from `DeployPlanObjectSchema`, holds FR-6802 and
     FR-6803's rules with their messages (research Q2). It uses `onOneServer` and the existing
     target guards; it names no provider.
   - `DeployPlanSchema`'s transform fills `healthPath: "/health"` when `port` is set and
     `healthPath` isn't.
   - `webProcessOf(plan)` and `requireWebProcess(plan, what)` exported from the root. The second
     throws `OpsCrewError("INTERNAL", "A plan without a web process reached <what>.")`.
   - `DeclaredWebSchema` gets `healthCheck` and its refusal with `port`, `healthPath` or
     `maxBodyMb` ("is for an app without a web process; remove app.port, app.healthPath and
     app.maxBodyMb, or remove app.healthCheck").
   - `pnpm gen:schemas` regenerates `plan.schema.json` and `declared.schema.json`.
2. **Every reader** of the two fields moves to `requireWebProcess` (research R2), in the same pull
   request as the schema: once `port` is optional, no package typechecks until its readers move.
   The type checker lists them. The move changes no output for a web app. Later tasks replace the
   call with a branch on `webProcessOf` where a plan without a web process can arrive (the server
   paths); on the refused targets' paths the throw stays, and the schema rules keep it
   unreachable.
3. **The Compose file and the runtime files** (iac-templates, `runtime/**`):
   - `renderCompose` and `renderServerCompose` leave out `PORT`, `app-proxy`, its volume and the
     edge network.
   - `appHealthcheck` returns `{ disable: true }` for `process`, and for `command` the command
     rendered by `oneOffStart`'s rule with interval 30 s, timeout 10 s, retries 3, start period
     60 s, start interval 2 s.
   - `renderRuntimeFiles` leaves out the edge Compose file. The site renderers (`renderCaddyfile`,
     `nginxSite`, OpenLiteSpeed's) are not called for such a plan: `render.ts` skips them.
4. **The start script** (iac-templates, `workflow/switch.ts`, `snapshot-script.ts`):
   - `switchLines` without a web process: `writeEnv`, `docker compose up -d --no-deps
     --remove-orphans app`, then for `command` a wait of at most `DEPLOY_TIMEOUT_SECONDS` for
     `{{.State.Health.Status}}` = `healthy` while the restart count stays, then the 30-second check
     of `startProcesses` for `app`. On failure: `keep_failed app "$id" health` or `process`, the
     message, `exit 1`.
   - Messages:
     - process: "The app container did not keep running for 30 seconds after it started with the
       new version, so the deploy failed and OpsCrew puts the previous version back, if there is
       one. Read its last lines with `<failedLogs>`, then fix the app or its command and push
       again.";
     - command: "The new version did not pass its health check (`<command>`, app.healthCheck in
       <plan>) within 60 seconds, so OpsCrew removed it and puts the previous version back. Its
       last lines are kept on the server: `<failedLogs>`. Run the command in the container to see
       why it fails."
   - `holdRequests`, `pauseRequests`, `ENSURE_APP_PROXY`, `install_edge`, the edge lock and
     `afterSwitch` return nothing for such a plan.
   - `edgeCommands` removes an earlier site (FR-6808): every `SITE_FILES` extension of the app in
     `"$EDGE_DIR"/sites`, a reload under the lock when one was there, and `sharedKamalProxy(remove
     <app>)`.
   - The rollback (`rollbackCommands`) uses the same switch.
5. **The workflows** (iac-templates, `workflow/{index,gitlab,bitbucket-pipelines,azure-pipelines,
   forgejo-gitea}.ts`): no `health` step and no `edgeCheckStep`; the GitLab, Bitbucket and Azure
   lines print "The app has no web process: the start step checked it on the server."
   `rollbackStep`'s condition needs no change. The runbook (`runbook/**`) says how to read the
   app's logs and health instead of naming a URL.
6. **verify and status** (agents, `verify/**`, `status/**`):
   - `runVerify` branches before `siteUrl`. It reports the skipped site checks, then
     `appProcessCheck(shell, plan)`: one `docker inspect --format
     '{{.State.Status}} {{.State.Restarting}} {{.RestartCount}} {{if .State.Health}}{{.State.Health.Status}}{{end}}'`
     of `app`'s container through the deploy user's shell. It fails when the container is not
     running or is restarting, or, with `command`, is not healthy, and warns when the restart count
     is above 0.
   - `plannedComponents` names `app` "the app's process"; `expectsAppProxy` is false; the `app`
     line shows the health status with `command`.
7. **Server operations** (agents):
   - `waitAppReady(remote, plan, options)` in `retarget/server-ops.ts` calls `waitAppHealthy` for a
     web app and, without one, polls the same `docker inspect` as verify until it passes the check
     of design 4.
   - `move/window.ts` and `replica/promote.ts` use it; their messages say "its process check"
     instead of the URL.
   - `retarget` and `dns` refuse such a plan first (research L3).
   - The drill's line (`snapshot/drill-core.ts`) names the command or "the process keeps running".
8. **Design and the interview** (agents; after #140):
   - `optionToPlan` takes `noWeb: HealthCheck | undefined`. With it: no port or health route,
     `healthCheck`, `dns: { provider: "none", proxied: false }`, `deploy: { strategy: "recreate",
     reason: "the app has no web process, so a new version starts once the old one stopped: two
     copies would both run its work" }`, `app.build.probe: "none"`.
   - `noWeb` comes from the fragment's `healthCheck`, else the previous plan's (a kept edit), else
     `{ kind: "process" }` when `facts.appKind` is `worker`.
   - `deriveCodeChanges` leaves out `health-endpoint` and `port-config`; sizing leaves out the edge
     and the app's kamal-proxy.
   - The target options leave out the targets of FR-6803 with the reason "the app has no web
     process, which runs only on a server OpsCrew creates or your own server"; the managed-cloud
     and server-less designs refuse with the same reason.
   - `declaredForTarget` (#140) never strips `healthCheck`.
   - The interview skips `domain`, `dnsProvider` and the own server's serving question.
   - `environments/shared-parts.ts` compares `app.healthCheck` beside the port.
9. **Docs:** `docs/guide/apps-without-web.md`, linked from `docs/guide/index.md`; a line in
   `when-a-deploy-fails.md` for the two new failures; `declared-app.md` lists `healthCheck`.

## Waves and pull requests

1. **PR 1, the schema and the readers** (shared files): T6801, then T6802 stacked on it. The
   control-plane team can validate fragments against `declared.schema.json` once it merges.
2. **PR 2, the deploy path:** T6803 (Compose and runtime files), then T6804 (start script and
   workflows).
3. **PR 3, verify, status and the server operations:** T6805 (in parallel with PR 2's T6804).
4. **PR 4, design and the interview** (after #140): T6806, then T6807.
5. **PR 5, docs and the end:** T6808 (lead), T6809 (lead).

Between PR 1 and PR 3 a hand-written plan without a web process validates, but provision stops at
the first `requireWebProcess` with `INTERNAL`. No release ships 068 until PR 4 has merged.
