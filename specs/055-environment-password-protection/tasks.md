# Tasks: Environment Password Protection (055)

- [x] T5501: Research Caddy, nginx/musl, OpenLiteSpeed, and Cloudflare Access v5 requirements (`research.md`, `spec.md`, `plan.md`, `tasks.md`).
- [x] T5502: Implement `bcryptjs`-backed OpenBSD `$2b$` bcrypt helper and cross-implementation test vectors in `@opscrew/core`.
- [x] T5503: Add `security.basicAuth` (username + realm only, no hash in git) and `security.cloudflareAccess` schemas, cross-field rules, tests, and regenerate `schemas/plan.schema.json`.
- [x] T5504: Render HTTP Basic Auth with health-route exemption across Caddy (including Portainer & previews), nginx, and OpenLiteSpeed (`AUTH_DIR` worker copy), plus `OPSCREW_BASIC_AUTH` upload and proxy-switch cleanup in `switch.ts`, with unit tests.
- [x] T5505: Extend `modules/cloudflare-access` and wire `module "access"` (with `depends_on = [module.access]` on `module "dns"` and `module "worker"`) into `serverless.ts`, `tunnel.ts`, `index.ts`, `own.ts`, and `cloudflare.ts`, with unit tests.
- [x] T5506: Wire `security.cloudflareAccess` through `siteRulesDesired`, `sharedDesired`, `provisionCloudflareWorkers`, and `cloudflare-move`, and wire `OPSCREW_BASIC_AUTH` through provision, localhost, retarget, previews, and Portainer, with unit tests.
- [x] T5507: Add SecOps policy checks (`basic-auth-root-health-path`, `environment-protection-callbacks`, `cloudflare-access-applied` including held-back move state) and unit tests.
- [x] T5508: Add `--basic-auth` / `--basic-auth-stdin` / `--no-basic-auth` / `--access-email` / `--no-access` to `setEnvironment` and `opscrew env set`, with unit tests.
- [x] T5509: Update `docs/guide/previews.md` and `docs/guide/reverse-proxy.md`, verify `shared-prose.test.ts`, Biome, typecheck, and all affected Vitest suites.
