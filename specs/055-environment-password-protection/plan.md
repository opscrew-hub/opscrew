# Plan: Environment Password Protection (055)

## Key Decisions

- **Decision A (`bcryptjs` in `@opscrew/core`):** Use the vetted `bcryptjs` package (`genSaltSync` / `hashSync`, cost 10 default) instead of a hand-rolled Blowfish implementation. Enforce >= 12 characters, <= 72 UTF-8 bytes, and reject NUL bytes.
- **Decision B (No hashes in git):** `security.basicAuth` in `plan.yaml` holds only `username` and `realm`. The `<username>:<bcrypt-hash>` entry lives only in OpsCrew's local private `generated_values.json` (covered by SOPS recovery copy) and is delivered as `OPSCREW_BASIC_AUTH` (deploy secret for GitHub Actions / GitLab / Azure Pipelines, Portainer stack env variable written into Caddy's tmpfs, or host-plan secret for previews).

## Architecture

1. **`@opscrew/core` (`src/crypto/bcrypt.ts`)**
   - `bcryptjs`-backed `$2b$` hashing (`hashBasicAuthPassword`, `isBcryptHash`, `BCRYPT_HASH_PATTERN`, `formatHtpasswdLine`).
   - Verified against cross-implementation OpenBSD/Go bcrypt vectors (including multi-byte UTF-8) and input boundary checks.

2. **`@opscrew/plan-schema` (`src/plan.ts`, `schemas/plan.schema.json`)**
   - Add `BasicAuthSchema` (`security.basicAuth`: `username`, `realm` — no `passwordHash`) and `CloudflareAccessSchema` (`security.cloudflareAccess`).
   - Enforce target, DNS, firewall (`httpAllowedFrom: "edge"` or tunnel for proxied server Access), Workers (`workersDev: false` and `previewUrls: false`), and safe `app.healthPath` (`^/[A-Za-z0-9._~/-]*$`) rules in `DeployPlanObjectSchema.superRefine`.
   - Regenerate `schemas/plan.schema.json`.

3. **`@opscrew/iac-templates`**
   - Add `src/edge/basic-auth.ts`: `BASIC_AUTH_FILE`, `BASIC_AUTH_ENTRY_ERE`, `BasicAuthSite`, `basicAuthContainerPath`, `basicAuthSiteFor`, `basicAuthShellCheck`, `basicAuthShellRender`, `basicAuthSnippet`.
   - Update `src/runtime/services.ts` (`caddySite` / `caddyfile`), `src/edge/nginx.ts` (`nginxSite`), `src/edge/openlitespeed.ts` (`openlitespeedSite` + `OPENLITESPEED_CHECK` copying `basic-auth.htpasswd` into `0750/0640 root:nogroup` `/usr/local/lsws/conf/auth/<app>.htpasswd`), `src/runtime/index.ts` (`renderCaddyfile`, `renderEdgeSite`), and `src/portainer-target/stack.ts` (tmpfs entrypoint reading `OPSCREW_BASIC_AUTH`) to render Basic Auth without committing hashes.
   - Update `src/workflow/shared.ts`, `src/workflow/index.ts`, `src/workflow/pipeline-shell.ts`, and `src/workflow/switch.ts` to validate `OPSCREW_BASIC_AUTH` against `BASIC_AUTH_ENTRY_ERE`, upload `0600` `/srv/edge/tls/<app>/basic-auth.{caddy,htpasswd}` across GitHub Actions, GitLab CI, and Azure Pipelines, clean up replaced proxies' `basic-auth.<ext>` files after reload, and keep non-Basic-Auth deploy scripts unchanged.
   - Extend `modules/cloudflare-access/{main.tf,variables.tf}` with `app_hostnames`, `app_allowed_emails`, and `app_health_path` (prefix bypass application for non-root health paths).
   - Wire `module "access"` into `src/infra/serverless.ts`, `src/infra/tunnel.ts`, `src/infra/index.ts`, `src/infra/own.ts`, and `src/infra/cloudflare.ts` with `depends_on = [module.access]` on `module "worker"` and `module "dns"`. Standalone Access roots declare only `access_applications`.

4. **`@opscrew/agents` & `@opscrew/connector-ssh-host`**
   - Update `src/serverless/cloudflare/rules.ts` and `src/provision/shared-cloudflare.ts` so `security.cloudflareAccess` requests the Zero Trust org + one-time PIN IdP in the hash-approved Cloudflare plan.
   - Update `src/serverless/cloudflare/provision.ts` to run `applySharedCloudflare` before rendering/planning when Access is enabled, passing `oneTimePinIdentityProviderId` to `deploymentRenderContext`.
   - Update `src/provision/zero-trust.ts`, `src/init/checks.ts`, `src/provision/credentials.ts`, and `src/provision/plan-apply.ts` with `CLOUDFLARE_ACCESS_PERMISSIONS`.
   - Update `src/cloudflare-move/{marks.ts,switch-access.ts,finish-site.ts}` so Cloudflare account moves preserve `security.cloudflareAccess` (grouped multi-destination Access apps, tunnel CNAMEs only for tunnel-backed entries).
   - Update `src/environments/set.ts` (writing `plan.yaml` before `generated_values.json`), `src/shared/app-secrets.ts`, `src/provision/secrets.ts`, `src/provision/run.ts`, `src/localhost/provision.ts`, `src/retarget/steps.ts`, `src/provision/portainer-flow.ts`, `src/drift/portainer.ts`, and `src/previews/setup.ts` to persist, validate, and deliver `basicAuth` via private secrets.

5. **`@opscrew/secops` (`src/policies/plan.ts`)**
   - Add `basic-auth-root-health-path`, `environment-protection-callbacks`, and `cloudflare-access-applied` policy checks.

6. **`packages/cli` (`src/commands/env.ts`)**
   - Add `--basic-auth <username>`, `--basic-auth-stdin`, `--realm <text>`, `--no-basic-auth`, `--access-email <email...>`, and `--no-access` to `opscrew env set`.
   - Prompt for the password twice interactively (using `cancelled(...)` on cancel), never accept a plaintext password as a CLI flag, and register plaintext password + hash with `deps.redactor`.

7. **Docs (`docs/guide/previews.md`, `docs/guide/reverse-proxy.md`)**
   - Document Basic Auth (`OPSCREW_BASIC_AUTH` secret model) across Caddy, nginx, and OpenLiteSpeed, Cloudflare Access (`httpAllowedFrom: "edge"` caveat, token permissions, git-stored emails), health-route exemption, and webhook/OAuth warnings.
