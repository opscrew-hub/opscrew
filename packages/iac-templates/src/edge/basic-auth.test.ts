// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose and GitHub Actions syntax in test assertions.
import { spawnSync } from "node:child_process";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import {
  PORTAINER_STACK_VARIABLES,
  portainerStackEnvKeys,
  renderPortainerStack,
} from "../portainer-target";
import { renderPreviewRecipe } from "../previews";
import { renderCaddyfile, renderEdgeSite } from "../runtime";
import { renderWorkflow, renderWorkflowFiles } from "../workflow";
import { switchCommands } from "../workflow/switch";
import { BASIC_AUTH_ENTRY_ERE, basicAuthShellCheck, basicAuthSnippet } from "./basic-auth";
import { OPENLITESPEED_CHECK } from "./openlitespeed";

const BCRYPT_HASH = "$2b$10$.TtQJ4Jr6isd4Hp.mVfZeuh6Gws4rOQ/vdBczhDx.19NFK0Y84Dle";

function withBasicAuth(
  options: {
    edge?: "caddy" | "nginx" | "openlitespeed";
    domain?: string;
    proxied?: boolean;
    healthPath?: string;
    realm?: string;
  } = {},
) {
  const base = testPlan({ domain: options.domain ?? "staging.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      ...(options.healthPath === undefined ? {} : { healthPath: options.healthPath }),
    },
    target: {
      ...base.target,
      ...(options.edge === undefined ? {} : { edge: options.edge }),
    },
    dns: {
      ...base.dns,
      ...(options.proxied === undefined ? {} : { proxied: options.proxied }),
    },
    security: {
      ...base.security,
      basicAuth: {
        username: "preview",
        ...(options.realm === undefined ? {} : { realm: options.realm }),
      },
    },
  });
}

describe("HTTP Basic Auth across Caddy, nginx, and OpenLiteSpeed (055)", () => {
  const ctx = testContext({ acmeEmail: "ops@example.com" });

  it("renders Caddy site importing 0600 basic-auth.caddy with no hash in git", () => {
    const plan = withBasicAuth({ domain: "staging.example.com", healthPath: "/api/health" });
    const file = renderCaddyfile(plan, ctx);
    expect(file.content).toContain("\timport /etc/caddy/tls/shop/basic-auth.caddy");
    expect(file.content).not.toContain("$2b$");

    const snippet = basicAuthSnippet(
      "caddy",
      { realm: "Restricted", healthPath: "/api/health" },
      `preview:${BCRYPT_HASH}`,
    );
    expect(snippet).toContain("@opscrew_basic_auth {");
    expect(snippet).toContain("\tnot path /api/health");
    expect(snippet).toContain('basic_auth @opscrew_basic_auth bcrypt "Restricted" {');
    expect(snippet).toContain(`\tpreview ${BCRYPT_HASH}`);
  });

  it("propagates Caddy basic-auth.caddy import into preview recipes without committing hashes", () => {
    const base = testPlan({ domain: "example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      environment: {
        name: "preview",
        previews: { domain: "previews.example.net", cap: 3, lifetimeDays: 7 },
      },
      app: { ...base.app, name: "shop-preview", healthPath: "/healthz" },
      dns: { provider: "cloudflare", zone: "previews.example.net", proxied: true, www: false },
      security: {
        ...base.security,
        httpAllowedFrom: "edge",
        basicAuth: { username: "reviewer", realm: "PR Preview" },
      },
    });
    const recipe = renderPreviewRecipe(plan, {
      repository: "acme/shop",
      imageName: "ghcr.io/acme/shop",
      env: { app: "NODE_ENV=production\n", services: {} },
    });
    const caddy = recipe.find((f) => f.path.endsWith(".caddy"));
    expect(caddy?.content).toContain("\timport /etc/caddy/tls/shop-preview/basic-auth.caddy");
    expect(caddy?.content).not.toContain("$2b$");
  });

  it("wires OPSCREW_BASIC_AUTH into Portainer stack tmpfs entrypoint with no hash in YAML", () => {
    const base = testPlan({ domain: "staging.example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, healthPath: "/health" },
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 1,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "caddy" },
      },
      security: {
        ...base.security,
        basicAuth: { username: "ops" },
      },
    });
    const stack = renderPortainerStack(plan, ctx);
    expect(portainerStackEnvKeys(plan).opscrew).toContain(PORTAINER_STACK_VARIABLES.basicAuth);
    expect(stack.content).toContain("OPSCREW_BASIC_AUTH: ${OPSCREW_BASIC_AUTH}");
    expect(stack.content).toContain("import /etc/caddy/tls/shop/basic-auth.caddy");
    expect(stack.content).toContain("not path /health /.well-known/opscrew-version");
    // Compose interpolates entrypoint strings, so `$` is doubled to `$$` in the rendered YAML.
    expect(stack.content).toContain("grep -Eq");
    expect(stack.content).toContain(BASIC_AUTH_ENTRY_ERE.replace(/\$/g, () => "$$"));
    expect(stack.content).not.toContain(BCRYPT_HASH);
  });

  it("renders nginx server-level auth_basic referencing 0600 tls htpasswd without committing hashes", () => {
    const plan = withBasicAuth({
      edge: "nginx",
      domain: "staging.example.com",
      proxied: false,
      healthPath: "/healthz",
      realm: "Staging",
    });
    const files = renderEdgeSite(plan, ctx);
    const conf = files.find((f) => f.path.endsWith("/shop.conf"));
    const httpConf = files.find((f) => f.path.endsWith("/shop.http.conf"));
    expect(files.some((f) => f.path.endsWith(".htpasswd"))).toBe(false);
    expect(conf?.content).toContain('auth_basic "Staging";');
    expect(conf?.content).toContain(
      "auth_basic_user_file /etc/nginx/tls/shop/basic-auth.htpasswd;",
    );
    expect(conf?.content).toContain("location = /healthz {\n\t\tauth_basic off;");
    expect(httpConf?.content).toContain(
      "location /.well-known/acme-challenge/ {\n\t\tauth_basic off;",
    );
  });

  it("renders OpenLiteSpeed realm using container auth copy, protected context /, and exact health regex context", () => {
    const plan = withBasicAuth({
      edge: "openlitespeed",
      domain: "staging.example.com",
      proxied: false,
      healthPath: "/api/health.json",
      realm: "Private Beta",
    });
    const files = renderEdgeSite(plan, ctx);
    const vhconf = files.find((f) => f.path.endsWith("/shop.vhconf"));
    expect(files.some((f) => f.path.endsWith(".htpasswd"))).toBe(false);
    expect(vhconf?.content).toContain("realm opscrew_basic_auth {");
    expect(vhconf?.content).toContain(
      "location              /usr/local/lsws/conf/auth/shop.htpasswd",
    );
    expect(vhconf?.content).toContain("realm                   opscrew_basic_auth");
    expect(vhconf?.content).toContain("authName                Private Beta");
    expect(vhconf?.content).not.toContain('authName                "Private Beta"');
    expect(vhconf?.content).toContain("required                valid-user");
    expect(vhconf?.content).toContain("context exp:^/api/health\\.json$ {");
    // OpenLiteSpeed's root check() copies basic-auth.htpasswd into 0750/0640 root:nogroup for nobody workers.
    expect(OPENLITESPEED_CHECK).toContain(
      "install -d -m 0750 -o root -g nogroup /usr/local/lsws/conf/auth",
    );
    expect(OPENLITESPEED_CHECK).toContain(
      'install -m 0640 -o root -g nogroup "$_ba_src" "/usr/local/lsws/conf/auth/$_ba_app.htpasswd"',
    );
    expect(OPENLITESPEED_CHECK).toContain(
      "OpenLiteSpeed refused the configuration: these Basic Auth files are missing or empty:$missing_auth",
    );
  });

  it("uploads OPSCREW_BASIC_AUTH in GitHub Actions workflow, cleans up other proxy files, and keeps non-auth scripts unchanged", () => {
    const caddyPlan = withBasicAuth({ edge: "caddy", domain: "staging.example.com" });
    const workflow = renderWorkflowFiles(caddyPlan, ctx)
      .map((f) => f.content)
      .join("\n");
    expect(workflow).toContain("OPSCREW_BASIC_AUTH: ${{ secrets.OPSCREW_BASIC_AUTH }}");
    expect(workflow).toContain("basic-auth.caddy.new");
    expect(workflow).toContain(`grep -Eq '${BASIC_AUTH_ENTRY_ERE}'`);

    const nginxPlan = withBasicAuth({ edge: "nginx", domain: "staging.example.com" });
    const turningOn = switchCommands(nginxPlan, [], {
      originTls: false,
      additions: false,
      basicAuth: true,
    }).join("\n");
    expect(turningOn).toContain(
      'mv -f "$EDGE_DIR"/tls/shop/basic-auth.htpasswd "$EDGE_DIR"/tls/shop/basic-auth.htpasswd.previous',
    );
    expect(turningOn).toContain(
      'mv -f "$EDGE_DIR"/tls/shop/basic-auth.htpasswd.new "$EDGE_DIR"/tls/shop/basic-auth.htpasswd',
    );
    expect(turningOn).toContain(
      'if [ -f "$EDGE_DIR"/tls/shop/basic-auth.htpasswd.previous ]; then mv -f "$EDGE_DIR"/tls/shop/basic-auth.htpasswd.previous "$EDGE_DIR"/tls/shop/basic-auth.htpasswd; else rm -f "$EDGE_DIR"/tls/shop/basic-auth.htpasswd; fi',
    );
    // Switching from Caddy to nginx cleans up stale basic-auth.caddy after reload succeeds.
    expect(turningOn).toContain('"$EDGE_DIR"/tls/shop/basic-auth.caddy');

    const base = testPlan({ domain: "staging.example.com" });
    const plainNginx = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, edge: "nginx" },
    });
    // Plans without Basic Auth emit no basic-auth lines at all (preserving existing deploy snapshots),
    // and remove the app's tls dir when neither originTls nor originToken nor basicAuth is active.
    const withoutBasicAuth = switchCommands(plainNginx, [], {
      originTls: false,
      additions: false,
    }).join("\n");
    expect(withoutBasicAuth).not.toContain("basic-auth");
    expect(withoutBasicAuth).toContain('rm -rf "$EDGE_DIR"/tls/shop');
  });

  it("keeps baseline security headers on Caddy 401 responses via handle_errors (server and Portainer)", () => {
    const serverPlan = withBasicAuth({ domain: "staging.example.com", healthPath: "/health" });
    const serverCaddy = renderCaddyfile(serverPlan, ctx).content;
    const expectedErrorBlock = [
      "\thandle_errors {",
      "\t\theader {",
      '\t\t\tStrict-Transport-Security "max-age=31536000; includeSubDomains"',
      "\t\t\t-Server",
      "\t\t\t-X-Powered-By",
      "\t\t}",
      '\t\theader ?X-Content-Type-Options "nosniff"',
      '\t\theader ?X-Frame-Options "SAMEORIGIN"',
      '\t\theader ?Referrer-Policy "strict-origin-when-cross-origin"',
      '\t\trespond "{err.status_code} {err.status_text}" {err.status_code}',
      "\t}",
    ].join("\n");
    expect(serverCaddy).toContain("\timport /etc/caddy/tls/shop/basic-auth.caddy");
    expect(serverCaddy).toContain(expectedErrorBlock);

    const base = testPlan({ domain: "staging.example.com" });
    const portainerPlan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, healthPath: "/health" },
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 1,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "caddy" },
      },
      security: {
        ...base.security,
        basicAuth: { username: "ops" },
      },
    });
    const portainerStack = renderPortainerStack(portainerPlan, ctx).content;
    expect(portainerStack).toContain("import /etc/caddy/tls/shop/basic-auth.caddy");
    expect(portainerStack).toContain("handle_errors {");
    expect(portainerStack).toContain(
      'Strict-Transport-Security "max-age=31536000; includeSubDomains"',
    );
    expect(portainerStack).toContain('header ?X-Content-Type-Options "nosniff"');
    expect(portainerStack).toContain('header ?X-Frame-Options "SAMEORIGIN"');
    expect(portainerStack).toContain('header ?Referrer-Policy "strict-origin-when-cross-origin"');
    expect(portainerStack).toContain(
      'respond "{err.status_code} {err.status_text}" {err.status_code}',
    );
  });

  it("uploads OPSCREW_BASIC_AUTH in GitLab CI and Azure Pipelines workflows", () => {
    const base = withBasicAuth({ edge: "caddy", domain: "staging.example.com" });
    const gitlabPlan = DeployPlanSchema.parse({
      ...base,
      cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
    });
    const gitlab = renderWorkflow(gitlabPlan, ctx).content;
    expect(gitlab).toContain("OPSCREW_BASIC_AUTH");
    expect(gitlab).toContain("basic-auth.caddy.new");
    expect(gitlab).toContain(`grep -Eq '${BASIC_AUTH_ENTRY_ERE}'`);

    const azurePlan = DeployPlanSchema.parse({
      ...base,
      cicd: {
        provider: "azure-pipelines",
        registry: "ghcr",
        registryHost: "ghcr.io/acme",
        branch: "main",
      },
    });
    const azure = renderWorkflow(azurePlan, ctx).content;
    expect(azure).toContain("OPSCREW_BASIC_AUTH");
    expect(azure).toContain("basic-auth.caddy.new");
    expect(azure).toContain(`grep -Eq '${BASIC_AUTH_ENTRY_ERE}'`);
  });

  it("rejects malformed hashes with spaces, braces, or extra tokens in basicAuthShellCheck", () => {
    const sh = spawnSync("sh", ["-c", "command -v grep"], { encoding: "utf8" });
    if (sh.status !== 0) return;
    const runCheck = (raw: string) =>
      spawnSync("sh", ["-c", `IFS=: read -r _ba_user _ba_hash; ${basicAuthShellCheck("exit 1")}`], {
        input: `${raw}\n`,
        encoding: "utf8",
      }).status;
    expect(runCheck(`preview:${BCRYPT_HASH}`)).toBe(0);
    expect(runCheck(`preview:${BCRYPT_HASH} }\nrespond "pwn"`)).not.toBe(0);
    expect(runCheck(`preview:${BCRYPT_HASH} extra`)).not.toBe(0);
    expect(runCheck("preview:$2b$10$short")).not.toBe(0);
    expect(runCheck(`bad user:${BCRYPT_HASH}`)).not.toBe(0);
    expect(runCheck("")).not.toBe(0);
  });
});
