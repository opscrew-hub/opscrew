// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Swarm YAML, Nginx, and OpenLiteSpeed assertions, not JS templates.
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { PORTAINER_STACK_VARIABLES } from "../portainer-target/stack";
import {
  SWARM_CERTBOT_VOLUMES,
  SWARM_EDGE_AUTH_DIR,
  SWARM_EDGE_TLS_DIR,
  SWARM_EDGE_VERSION_DIR,
  SWARM_NGINX_AUTH_DIR,
  SWARM_NGINX_TLS_DIR,
  swarmEdgeProxy,
} from "./edge";
import { renderSwarmStack, requireSwarmStackSupport, swarmStackServices } from "./stack";

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";

type SwarmDoc = {
  version: string;
  services: Record<string, Record<string, unknown>>;
  networks: Record<string, Record<string, unknown>>;
  volumes?: Record<string, unknown>;
  configs?: Record<string, Record<string, unknown>>;
};

function ownSwarmEdgePlan(
  edge: "caddy" | "nginx" | "openlitespeed",
  overrides: Record<string, unknown> = {},
): DeployPlan {
  const base = portainerTestPlan({ web: { mode: "caddy" }, proxied: false });
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, snapshots: false },
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
      edge,
    },
    ...overrides,
  });
}

function portainerSwarmEdgePlan(
  edge: "caddy" | "nginx" | "openlitespeed",
  web: { mode: "caddy" } | { mode: "tunnel" } | { mode: "proxy"; port: number } = { mode: "caddy" },
  overrides: Record<string, unknown> = {},
): DeployPlan {
  const base = portainerTestPlan({ web, proxied: web.mode === "tunnel" });
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, snapshots: false },
    target: { ...base.target, swarm: true, edge },
    ...overrides,
  });
}

describe("Non-Caddy web servers on Swarm (Feature 113, T11314, FR-11319)", () => {
  it("renders Nginx on Own Swarm and Portainer Swarm with Docker DNS resolver, dynamic upstream, tmpfs Basic Auth, and unauthenticated version endpoint", () => {
    for (const plan of [
      ownSwarmEdgePlan("nginx", {
        security: { basicAuth: { username: "ops", realm: "Restricted" } },
      }),
      portainerSwarmEdgePlan(
        "nginx",
        { mode: "proxy", port: 8080 },
        {
          security: { basicAuth: { username: "ops", realm: "Restricted" } },
        },
      ),
    ]) {
      expect(swarmEdgeProxy(plan)).toBe("nginx");
      expect(() => requireSwarmStackSupport(plan, {})).not.toThrow();

      const rendered = renderSwarmStack(plan, testContext(), {
        configs: "file",
        dataNodeId: NODE,
      });
      const doc = parse(rendered.stack.content) as SwarmDoc;
      expect(doc.services.caddy).toBeUndefined();
      const nginx = doc.services.nginx;
      expect(nginx).toBeDefined();
      expect(nginx?.image).toBe(IMAGES.nginx.ref);
      expect(nginx?.read_only).toBe(true);
      expect(nginx?.networks).toEqual(["edge"]);
      expect(
        (nginx?.deploy as { placement?: { constraints?: string[] } } | undefined)?.placement
          ?.constraints,
      ).toEqual([`node.id == ${NODE}`]);

      // Version volume mounted :ro + tmpfs mount for Basic Auth (never top-level tmpfs:).
      expect(nginx?.tmpfs).toBeUndefined();
      expect(nginx?.volumes).toEqual(
        expect.arrayContaining([
          `version:${SWARM_EDGE_VERSION_DIR}:ro`,
          { type: "tmpfs", target: "/tmp" },
        ]),
      );
      // A folder in memory of its own would be root's: Nginx, an ordinary user, makes its own in /tmp.
      expect(JSON.stringify(nginx)).not.toContain("/run/opscrew-");
      expect((nginx?.entrypoint as string[] | undefined)?.[2]).toContain(
        `umask 077\nmkdir -p -m 0700 ${SWARM_NGINX_AUTH_DIR}\n`,
      );
      expect(
        (nginx?.environment as Record<string, string> | undefined)?.[
          PORTAINER_STACK_VARIABLES.basicAuth
        ],
      ).toBe(`\${${PORTAINER_STACK_VARIABLES.basicAuth}}`);

      // Nginx config uses Docker embedded DNS resolver, dynamic upstream, and auth_basic off on version + health.
      const conf = rendered.configs.find((c) => c.path === "configs/nginx_conf")?.content ?? "";
      expect(conf).toContain("resolver 127.0.0.11 valid=10s ipv6=off;");
      expect(conf).toContain("set $upstream http://app:3000;");
      expect(conf).toContain("proxy_pass $upstream;");
      expect(conf).toContain(`location = /.well-known/opscrew-version {\n\t\t\tauth_basic off;`);
      expect(conf).toContain(`alias ${SWARM_EDGE_VERSION_DIR}/version;`);
      expect(conf).toContain('auth_basic "Restricted";');
      expect(conf).toContain(`auth_basic_user_file ${SWARM_NGINX_AUTH_DIR}/basic-auth.htpasswd;`);
      expect(conf).toContain(`location = ${plan.app.healthPath} {\n\t\t\tauth_basic off;`);
      // Zero password hashes in rendered Swarm config.
      expect(conf).not.toMatch(/\$2[aby]\$/);
    }
  });

  it("renders OpenLiteSpeed on Own Swarm and Portainer Swarm with ADR 0031 PID-1 wrapper, init: true, page cache off, Basic Auth, and version endpoint", () => {
    for (const plan of [
      ownSwarmEdgePlan("openlitespeed", {
        security: { basicAuth: { username: "ops", realm: "Restricted" } },
      }),
      portainerSwarmEdgePlan(
        "openlitespeed",
        { mode: "proxy", port: 8080 },
        {
          security: { basicAuth: { username: "ops", realm: "Restricted" } },
        },
      ),
    ]) {
      expect(swarmEdgeProxy(plan)).toBe("openlitespeed");
      expect(() => requireSwarmStackSupport(plan, {})).not.toThrow();

      const rendered = renderSwarmStack(plan, testContext(), {
        configs: "file",
        dataNodeId: NODE,
      });
      const doc = parse(rendered.stack.content) as SwarmDoc;
      expect(doc.services.caddy).toBeUndefined();
      const ols = doc.services.openlitespeed;
      expect(ols).toBeDefined();
      expect(ols?.image).toBe(IMAGES.openlitespeed.ref);
      expect(ols?.init).toBe(true);
      expect(ols?.networks).toEqual(["edge"]);
      expect(ols?.tmpfs).toBeUndefined();
      expect(ols?.volumes).toEqual(
        expect.arrayContaining([
          `version:${SWARM_EDGE_VERSION_DIR}:ro`,
          { type: "tmpfs", target: SWARM_EDGE_AUTH_DIR },
        ]),
      );
      expect(
        (ols?.environment as Record<string, string> | undefined)?.[
          PORTAINER_STACK_VARIABLES.basicAuth
        ],
      ).toBe(`\${${PORTAINER_STACK_VARIABLES.basicAuth}}`);
      const entrypoint = (ols?.entrypoint as string[] | undefined)?.[2] ?? "";
      expect(entrypoint).toContain("^openlitespeed \\(lshttpd - main\\)");
      expect(entrypoint).toContain("/usr/local/lsws/bin/openlitespeed -t");
      expect(entrypoint).toContain("trap stop TERM INT QUIT");

      const httpd = rendered.configs.find((c) => c.path === "configs/ols_httpd")?.content ?? "";
      const vhconf = rendered.configs.find((c) => c.path === "configs/ols_vhconf")?.content ?? "";
      expect(httpd).toContain("disableWebAdmin           1");
      expect(httpd).toContain("enableCache             0");
      expect(httpd).toContain("enablePrivateCache      0");
      expect(vhconf).toContain("enableCache             0");
      expect(vhconf).toContain("enablePrivateCache      0");
      expect(vhconf).toContain("address                 app:3000");
      expect(vhconf).toContain("context /.well-known/opscrew-version {");
      // Its own copy, which is there before the first version is: it refuses a missing file.
      expect(vhconf).toContain("location                /usr/local/lsws/opscrew-version\n");
      expect(entrypoint).toContain(`cat ${SWARM_EDGE_VERSION_DIR}/version`);
      expect(entrypoint.indexOf("\nversion\n")).toBeGreaterThan(0);
      expect(entrypoint.indexOf("\nversion\n")).toBeLessThan(
        entrypoint.indexOf("\nuntil check; do"),
      );
      expect(entrypoint).toContain("  wait $$!\n  version\n");
      expect(vhconf).toContain("realm opscrew_basic_auth {");
      expect(vhconf).toContain(`location              ${SWARM_EDGE_AUTH_DIR}/basic-auth.htpasswd`);
      expect(vhconf).toContain(`context exp:^${plan.app.healthPath}$ {`);
      expect(vhconf).not.toMatch(/\$2[aby]\$/);
    }
  });

  it("supports Cloudflare Tunnel, tmpfs Origin Cert, and dataNodeId-pinned certbot TLS sidecar for both Nginx and OpenLiteSpeed", () => {
    for (const edge of ["nginx", "openlitespeed"] as const) {
      // 1. Cloudflare Tunnel mode: cloudflared service present, no ports published on edge, no certbot.
      const tunnelPlan = portainerSwarmEdgePlan(edge, { mode: "tunnel" });
      const tunnelRendered = renderSwarmStack(tunnelPlan, testContext(), {
        configs: "external",
        dataNodeId: NODE,
      });
      const tunnelDoc = parse(tunnelRendered.stack.content) as SwarmDoc;
      expect(tunnelDoc.services[edge]?.ports).toBeUndefined();
      expect(tunnelDoc.services.cloudflared).toBeDefined();
      expect(tunnelDoc.services.certbot).toBeUndefined();

      // 2. Tmpfs Origin Certificate mode: OPSCREW_ORIGIN_TLS env + tmpfs mount, no certbot, no refusal.
      const originPlan = portainerSwarmEdgePlan(edge, { mode: "caddy" });
      const originCtx = { ...testContext(), originTls: { hostnames: ["shop.example.com"] } };
      expect(() => requireSwarmStackSupport(originPlan, originCtx)).not.toThrow();
      const originRendered = renderSwarmStack(originPlan, originCtx, {
        configs: "external",
        dataNodeId: NODE,
      });
      const originDoc = parse(originRendered.stack.content) as SwarmDoc;
      expect(originDoc.services.certbot).toBeUndefined();
      expect(originDoc.services[edge]?.volumes).toEqual(
        expect.arrayContaining([
          { type: "tmpfs", target: edge === "nginx" ? "/tmp" : SWARM_EDGE_TLS_DIR },
        ]),
      );
      expect(
        (originDoc.services[edge]?.environment as Record<string, string> | undefined)?.[
          PORTAINER_STACK_VARIABLES.originTls
        ],
      ).toBe(`\${${PORTAINER_STACK_VARIABLES.originTls}}`);
      const cfgAll = originRendered.configs.map((c) => c.content).join("\n");
      const tlsDir = edge === "nginx" ? SWARM_NGINX_TLS_DIR : SWARM_EDGE_TLS_DIR;
      expect(cfgAll).toContain(`${tlsDir}/origin.pem`);
      expect(cfgAll).toContain(`${tlsDir}/origin.key`);
      expect(cfgAll).toContain(`${tlsDir}/pull.pem`);

      // 3. Direct HTTPS without Origin Cert: dataNodeId-pinned certbot sidecar + shared volumes.
      const certbotPlan = ownSwarmEdgePlan(edge);
      const certbotRendered = renderSwarmStack(certbotPlan, testContext(), {
        configs: "file",
        dataNodeId: NODE,
      });
      const certbotDoc = parse(certbotRendered.stack.content) as SwarmDoc;
      const certbot = certbotDoc.services.certbot;
      expect(certbot).toBeDefined();
      expect(certbot?.image).toBe(IMAGES.certbot.ref);
      const certbotDeploy = certbot?.deploy as {
        replicas: number;
        update_config: { order: string };
        placement: { constraints: string[] };
      };
      expect(certbotDeploy.replicas).toBe(1);
      expect(certbotDeploy.update_config.order).toBe("stop-first");
      expect(certbotDeploy.placement.constraints).toEqual([`node.id == ${NODE}`]);
      for (const vol of SWARM_CERTBOT_VOLUMES) {
        expect(certbotDoc.volumes?.[vol]).toBeDefined();
      }
      expect(certbotDoc.services[edge]?.ports).toBeDefined();

      // The web server starts before there is a certificate, which certbot gets through it.
      const script = (certbot?.entrypoint as string[] | undefined)?.[2] ?? "";
      const web = edge === "nginx" ? "nginx:8080" : "openlitespeed:80";
      expect(script.indexOf(`http://${web}/.well-known/acme-challenge/opscrew-ready`)).toBeLessThan(
        script.indexOf("until certbot certonly"),
      );
      const certbotConfigs = certbotRendered.configs.map((c) => c.content).join("\n");
      expect(certbotConfigs).not.toContain("/etc/letsencrypt/live/");
      expect(certbot?.cap_add).toEqual(edge === "nginx" ? ["CHOWN"] : undefined);
      if (edge === "nginx") {
        expect(certbotConfigs).toContain("ssl_certificate $opscrew_certificate;");
        expect(certbotConfigs).toContain("ssl_certificate_key $opscrew_certificate;");
        expect(certbotConfigs).toContain("default /etc/letsencrypt/opscrew-edge.pem;");
      } else {
        const wrapper = (certbotDoc.services[edge]?.entrypoint as string[] | undefined)?.[2] ?? "";
        expect(wrapper.indexOf("\ncertificate\n")).toBeGreaterThan(0);
        expect(wrapper.indexOf("\ncertificate\n")).toBeLessThan(
          wrapper.indexOf("\nuntil check; do"),
        );
      }
    }
  });
});

describe("large bodies through a Swarm's nginx", () => {
  it("go on as they come in every location that proxies, never to its folder in memory", () => {
    const security = { basicAuth: { username: "ops" } };
    for (const plan of [
      ownSwarmEdgePlan("nginx", { security }),
      portainerSwarmEdgePlan("nginx", { mode: "caddy" }, { security }),
      portainerSwarmEdgePlan("nginx", { mode: "proxy", port: 8080 }, { security }),
      portainerSwarmEdgePlan("nginx", { mode: "tunnel" }),
    ]) {
      const { configs } = renderSwarmStack(plan, testContext(), {
        configs: "file",
        dataNodeId: NODE,
      });
      const conf = configs.find((c) => c.path === "configs/nginx_conf")?.content ?? "";
      const proxies = [...conf.matchAll(/^\t\tlocation [^\n]*\{\n([\s\S]*?)^\t\t\}/gm)]
        .map(([, body = ""]) => body)
        .filter((body) => body.includes("proxy_pass "));
      expect(proxies.length).toBeGreaterThan(0);
      expect(conf.match(/proxy_pass /g)).toHaveLength(proxies.length);
      for (const body of proxies) {
        expect(body).toContain("\t\t\tproxy_request_buffering off;\n");
        expect(body).toContain("\t\t\tproxy_buffering off;\n");
      }
    }
  });
});

describe("the visitor's address on a Swarm's nginx and OpenLiteSpeed", () => {
  const configsOf = (plan: DeployPlan, ctx = testContext()) =>
    renderSwarmStack(plan, ctx, { configs: "external", dataNodeId: NODE })
      .configs.map((c) => c.content)
      .join("\n");
  const originCtx = { ...testContext(), originTls: { hostnames: ["shop.example.com"] } };

  it("is the one nginx sees, in X-Forwarded-For and X-Real-IP only", () => {
    const conf = configsOf(portainerSwarmEdgePlan("nginx"));
    expect(conf).toContain("proxy_set_header X-Forwarded-For $remote_addr;");
    expect(conf).not.toContain("$proxy_add_x_forwarded_for");
    for (const name of ["Forwarded", "CF-Connecting-IP", "True-Client-IP", "X-Forwarded-Port"]) {
      expect(conf).toContain(`proxy_set_header ${name} "";`);
    }
    expect(conf).toContain("proxy_set_header X-Forwarded-Host $host;");
    expect(conf).not.toContain("real_ip_header");
  });

  it("comes from Cloudflare's header behind a tunnel or with its client certificate", () => {
    const tunnel = configsOf(portainerSwarmEdgePlan("nginx", { mode: "tunnel" }));
    expect(tunnel).toContain("set_real_ip_from 10.0.0.0/8;");
    expect(tunnel).not.toContain("set_real_ip_from 0.0.0.0/0;");
    expect(tunnel).toContain("proxy_set_header X-Forwarded-Proto https;");
    const origin = configsOf(portainerSwarmEdgePlan("nginx"), originCtx);
    expect(origin).toContain("set_real_ip_from 0.0.0.0/0;");
    for (const conf of [tunnel, origin]) {
      expect(conf).toContain("real_ip_header CF-Connecting-IP;");
      expect(conf).not.toContain('proxy_set_header CF-Connecting-IP "";');
    }
  });

  it("extends the user's own proxy's X-Forwarded-For and keeps its site headers", () => {
    const conf = configsOf(portainerSwarmEdgePlan("nginx", { mode: "proxy", port: 8080 }));
    expect(conf).toContain("real_ip_header X-Forwarded-For;");
    expect(conf).toContain("proxy_set_header X-Forwarded-For $opscrew_forwarded;");
    expect(conf).not.toContain("proxy_set_header X-Forwarded-Host");
    expect(conf).not.toContain('proxy_set_header X-Forwarded-Port "";');
  });

  it("leaves OpenLiteSpeed's requests no other header that names an address", () => {
    const conf = configsOf(portainerSwarmEdgePlan("openlitespeed"));
    for (const name of ["X-Real-IP", "Forwarded", "CF-Connecting-IP", "X_Real_IP"]) {
      expect(conf).toContain(`RequestHeader unset ${name}\n`);
    }
    const tunnel = configsOf(portainerSwarmEdgePlan("openlitespeed", { mode: "tunnel" }));
    expect(tunnel).not.toContain("RequestHeader unset CF-Connecting-IP\n");
    expect(tunnel).toContain("RequestHeader unset X-Real-IP\n");
  });

  it("knows every service of the stack by name with each web server, so a restore doesn't refuse one", () => {
    for (const edge of ["caddy", "nginx", "openlitespeed"] as const) {
      const plan = portainerSwarmEdgePlan(edge);
      const known = swarmStackServices(plan);
      const { stack } = renderSwarmStack(plan, testContext(), {
        configs: "file",
        dataNodeId: NODE,
      });
      const unknown = Object.keys((parse(stack.content) as SwarmDoc).services).filter(
        (name) => !known.has(name),
      );
      expect(unknown, edge).toEqual([]);
    }
  });

  it("sends OpenLiteSpeed's WebSockets to the app by the last rewrite rule, in every web mode", () => {
    for (const web of [
      { mode: "caddy" },
      { mode: "tunnel" },
      { mode: "proxy", port: 8080 },
    ] as const) {
      const vhconf = configsOf(portainerSwarmEdgePlan("openlitespeed", web));
      expect(vhconf, web.mode).not.toContain("websocket /");
      expect(vhconf, web.mode).toMatch(
        /RewriteRule \^ ws:\/\/openlitespeed-relay:8080\/[^ ]*\/app:\d+\/%\{REMOTE_ADDR\}%\{ENV:OPSCREW_ASKED\} \[E=OPSCREW_ASKED:%1,P,NE\]\n {2}END_rules/,
      );
    }
  });
});
