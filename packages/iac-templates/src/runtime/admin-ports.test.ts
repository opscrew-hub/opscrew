// Feature 120: an admin page is published on the app's server's WireGuard address, only once a
// device is granted it (FR-12002, D3).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { withPlacement, withServices } from "../catalog/__fixtures__/plans";
import { renderEdgeCompose } from "../edge";
import { renderInfra } from "../infra";
import { renderWorkflow, renderWorkflowFiles } from "../workflow";
import { nativePlan } from "../workflow/__fixtures__/native-servers";
import {
  certbotHosts,
  checkAdminPagePorts,
  publishedOnNetwork,
  publishedPages,
  renderCompose,
  renderEdgeSite,
  renderRuntimeFiles,
} from "./index";
import { makesIpv6Network } from "./public-network";

const DASHBOARD = { name: "dashboard", port: 8080 };
const SEARCH = { name: "search-admin", port: 9001, companion: "search" };

/** The web app with a companion `search` and a laptop on its network, without pages. */
function basePlan(kind: "valkey" | "postgres" = "valkey"): DeployPlan {
  const plan = withPlacement(withServices([{ kind }]), { devices: ["laptop"] });
  return DeployPlanSchema.parse({
    ...plan,
    deploy: { ...plan.deploy, strategy: "recreate" },
    companions: [
      {
        name: "search",
        image: { repository: "example/search", tag: "1", digest: `sha256:${"a".repeat(64)}` },
        memoryMb: 256,
        publicPorts: [{ port: 7700, protocol: "tcp" }],
      },
    ],
  });
}

/** `plan` with `adminPorts`, the laptop granted each page in `granted`. */
function withPages(
  plan: DeployPlan,
  adminPorts: DeployPlan["adminPorts"],
  granted: readonly string[] = [],
): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    adminPorts,
    network: {
      ...plan.network,
      grants: granted.map((service) => ({ device: "laptop", service, access: "admin" })),
    },
  });
}

const portsOf = (plan: DeployPlan) => {
  const { services } = parse(renderCompose(plan).content) as {
    services: Record<string, { ports?: string[] }>;
  };
  return { app: services.app?.ports, search: services.search?.ports };
};

describe("an admin page in Docker (feature 120)", () => {
  it("is not published at all without a grant: the files are the same as without the page", () => {
    const plan = basePlan();
    const listed = withPages(plan, [DASHBOARD, SEARCH]);
    expect(publishedPages(listed)).toEqual([]);
    expect(renderCompose(listed)).toEqual(renderCompose(plan));
    expect(portsOf(listed)).toEqual({ app: undefined, search: ["7700:7700/tcp"] });
  });

  it("is published on the WireGuard address alone once a device is granted it", () => {
    const plan = withPages(basePlan(), [DASHBOARD, SEARCH], ["dashboard", "search-admin"]);
    expect(portsOf(plan)).toEqual({
      app: ["10.200.4.1:8080:8080"],
      search: ["7700:7700/tcp", "10.200.4.1:9001:9001"],
    });
    expect(publishedPages(plan)).toEqual([
      { page: "dashboard", service: "app", port: 8080, address: "10.200.4.1" },
      { page: "search-admin", service: "search", port: 9001, address: "10.200.4.1" },
    ]);
    // Never on every address, which Compose does for a port without one.
    for (const port of ["8080", "9001"]) {
      const lines = renderCompose(plan).content.split("\n");
      const bound = lines.filter((line) => line.includes(`:${port}`));
      expect(bound.map((line) => line.trim())).toEqual([`- 10.200.4.1:${port}:${port}`]);
    }
  });

  it("publishes only the page that is granted", () => {
    const plan = withPages(basePlan(), [DASHBOARD, SEARCH], ["search-admin"]);
    expect(portsOf(plan)).toEqual({
      app: undefined,
      search: ["7700:7700/tcp", "10.200.4.1:9001:9001"],
    });
  });

  it("is no service's port, which the deploy repairs before the release command", () => {
    const plan = withPages(basePlan(), [DASHBOARD], ["dashboard"]);
    expect(publishedOnNetwork(plan, "app")).toEqual([]);
  });

  it("leaves a native game's own page to the host", () => {
    const base = withPlacement(nativePlan("hetzner"), { devices: ["laptop"] });
    const plan = withPages(base, [DASHBOARD], ["dashboard"]);
    expect(publishedPages(plan)).toEqual([]);
    expect(renderCompose(plan)).toEqual(renderCompose(base));
  });

  it("refuses the port of a service or a dashboard, before anything is rendered (FR-12006)", () => {
    const page = { ...DASHBOARD, port: 5432 };
    const plan = withPages(basePlan("postgres"), [page]);
    const refusal = "The admin page dashboard can't use port 5432: it is the service db's port.";
    expect(() => checkAdminPagePorts(plan)).toThrow(refusal);
    expect(() => renderCompose(plan)).toThrow(refusal);
    expect(() => checkAdminPagePorts(withPages(basePlan(), [page]))).not.toThrow();

    const portainer = { enabled: true, version: "2.33.1", access: "local" as const };
    const beside = withPages({ ...basePlan(), portainer }, [{ ...DASHBOARD, port: 9443 }]);
    expect(() => checkAdminPagePorts(beside)).toThrow("it is Portainer's port");
  });
});

describe("public admin pages (feature 120, wave 2, T12007)", () => {
  const ctx = testContext({
    acmeEmail: "ops@example.com",
    cloudflare: testCloudflareAccount(),
    cloudflareRanges: ["173.245.48.0/20"],
  });

  function webWithPublicPages(
    edge: "caddy" | "nginx" | "openlitespeed",
    adminPorts: DeployPlan["adminPorts"],
    proxied = true,
  ): DeployPlan {
    const base = basePlan();
    return DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, edge },
      dns: {
        provider: "cloudflare",
        domain: "shop.example.com",
        zone: "example.com",
        proxied,
        www: false,
      },
      security: { ...base.security, httpAllowedFrom: proxied ? "edge" : "any" },
      adminPorts,
    });
  }

  function nativeWithPublicPage(
    edge: "caddy" | "nginx" | "openlitespeed",
    pub: NonNullable<NonNullable<DeployPlan["adminPorts"]>[number]["public"]>,
    proxied = true,
  ): DeployPlan {
    const base = nativePlan("hetzner");
    return DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, edge },
      dns: {
        provider: "cloudflare",
        zone: "example.com",
        proxied,
        www: false,
      },
      security: { ...base.security, httpAllowedFrom: proxied ? "edge" : "any" },
      adminPorts: [{ ...DASHBOARD, public: pub }],
    });
  }

  /** The same plan on a server that also accepts visitors who don't come through Cloudflare. */
  const openToAll = (plan: DeployPlan) =>
    DeployPlanSchema.parse({
      ...plan,
      security: { ...plan.security, httpAllowedFrom: "any" },
    });

  const gated = {
    ...DASHBOARD,
    public: { hostname: "admin.example.com", allowedCidrs: ["203.0.113.10/32"] },
  };
  const confOf = (plan: DeployPlan) =>
    renderEdgeSite(plan, ctx).find(
      (f) => f.path.endsWith(".conf") && !f.path.endsWith(".http.conf"),
    )?.content ?? "";

  it("tells a page the visitor's address as the app's site does, behind Cloudflare too", () => {
    const [caddy] = renderEdgeSite(openToAll(webWithPublicPages("caddy", [gated])), ctx);
    const page = caddy?.content.slice(caddy.content.indexOf("# Public admin page")) ?? "";
    expect(page).toContain("request_header X-Real-IP {client_ip}");
    expect(page).toContain("@opscrew_not_from_edge not remote_ip 173.245.48.0/20");
    expect(page).not.toContain("request_header -CF-Connecting-IP\n");

    const ols = renderEdgeSite(webWithPublicPages("openlitespeed", [gated]), ctx);
    const vhost = ols.find((f) => f.path.endsWith("/shop_admin_dashboard.vhconf"))?.content ?? "";
    // The allow list reads Cloudflare's address for the visitor, never a visitor's X-Real-IP.
    expect(vhost).toContain("context /.opscrew-again/ {");
  });

  it("gives nginx's pages the maps once, and IPv6 listeners, with or without a web site", () => {
    for (const plan of [
      webWithPublicPages("nginx", [gated]),
      nativeWithPublicPage("nginx", gated.public),
    ].map(openToAll)) {
      const conf = confOf(plan);
      expect(conf.match(/^geo \$realip_remote_addr /gm)).toHaveLength(1);
      const listeners = conf.match(/^\tlisten 8443 ssl;$/gm)?.length ?? 0;
      expect(conf.match(/include \/tmp\/\S*\/https\.con\[f\];/g)).toHaveLength(listeners);
    }
  });

  it("reads a page's visitor on nginx as the site does where only Cloudflare reaches the server", () => {
    const access = {
      ...DASHBOARD,
      public: {
        hostname: "admin.example.com",
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
    };
    const onOwnServer = (plan: DeployPlan) =>
      DeployPlanSchema.parse({
        ...plan,
        target: { ...testPlan({ provider: "own" }).target, edge: "nginx" },
      });
    for (const page of [gated, access]) {
      const created = webWithPublicPages("nginx", [page]);
      for (const plan of [created, onOwnServer(created)]) {
        const conf = confOf(plan);
        const [site = "", block = ""] = conf.split("# Public admin page ");
        for (const part of [site, block]) {
          expect(part).toContain("\treal_ip_header CF-Connecting-IP;\n");
          expect(part).not.toContain("$opscrew_edge_address_");
          expect(part).not.toContain("proxy_set_header CF-Connecting-IP ");
        }
      }
    }
  });

  it("puts OpenLiteSpeed's relay on the network to the host for a game's page, for its WebSockets", () => {
    const networks = (plan: DeployPlan) => {
      const { services } = parse(renderEdgeCompose(plan).content) as {
        services: Record<string, { networks: string[] }>;
      };
      return services["openlitespeed-relay"]?.networks;
    };
    expect(networks(nativeWithPublicPage("openlitespeed", gated.public))).toEqual([
      "opscrew-edge",
      "opscrew-edge-host",
    ]);
    expect(networks(webWithPublicPages("openlitespeed", [gated]))).toEqual(["opscrew-edge"]);
  });

  it("puts a game's public page on the edge's network with IPv6 too", () => {
    const plan = nativeWithPublicPage("caddy", gated.public, false);
    expect(makesIpv6Network(plan)).toBe(true);
    const edge = parse(renderEdgeCompose(plan).content) as {
      services: { caddy: { networks: string[] } };
    };
    expect(edge.services.caddy.networks).toEqual([
      "opscrew-edge",
      "opscrew-edge-host",
      "opscrew-edge-public",
    ]);
    expect(renderWorkflow(plan, ctx).content).toContain("public_network() {");
  });

  it("keeps app and companions off opscrew-edge (B1), routes via app-proxy without host ports (FR-12009), and gates Caddy with client_ip", () => {
    const plan = webWithPublicPages(
      "caddy",
      [
        {
          ...DASHBOARD,
          public: { hostname: "admin.example.com", allowedCidrs: ["203.0.113.10/32"] },
        },
        {
          ...SEARCH,
          public: {
            hostname: "search-admin.example.com",
            cloudflareAccess: { allowedEmails: ["ops@example.com"] },
          },
        },
      ],
      true,
    );
    const compose = parse(renderCompose(plan).content) as {
      services: Record<string, { ports?: string[]; networks?: string[] | Record<string, unknown> }>;
      networks: Record<string, unknown>;
    };
    // FR-12009: zero host ports published for public admin pages.
    expect(compose.services.app?.ports).toBeUndefined();
    expect(compose.services.search?.ports).toEqual(["7700:7700/tcp"]);
    // B1: neither app nor companions ever join opscrew-edge; only app-proxy bridges networks.
    expect(compose.services.app?.networks).toEqual(["internal"]);
    expect(compose.services.search?.networks).toEqual(["internal"]);
    expect(compose.services["app-proxy"]?.networks).toEqual({
      internal: {},
      "opscrew-edge": { aliases: ["shop-kamal-proxy"] },
    });
    expect(compose.networks["opscrew-edge"]).toEqual({ external: true });

    const [site] = renderEdgeSite(plan, ctx);
    expect(site?.content).toContain("admin.example.com {");
    expect(site?.content).toContain("@opscrew_admin_denied not client_ip 203.0.113.10/32");
    expect(site?.content).toContain('respond @opscrew_admin_denied "403 Forbidden" 403');
    expect(site?.content).toContain("reverse_proxy shop-kamal-proxy:80");
    expect(site?.content).toContain("search-admin.example.com {");

    // Deploy script registers each Docker public admin page on app-proxy by hostname and port.
    const workflow = renderWorkflowFiles(plan, ctx)
      .map((f) => f.content)
      .join("\n");
    expect(workflow).toContain(
      'kamal-proxy deploy shop-admin-dashboard --target "${_ap_name#/}:8080" --host admin.example.com --force',
    );
    expect(workflow).toContain(
      'kamal-proxy deploy shop-admin-search-admin --target "${_ap_name#/}:9001" --host search-admin.example.com --force',
    );
  });

  it("includes app-proxy on a no-web Docker app when it has a public admin page (B1)", () => {
    const base = basePlan();
    const noWeb = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        port: undefined,
        healthPath: undefined,
        healthCheck: { kind: "process" },
        publicPorts: [{ port: 25565, protocol: "tcp" }],
      },
      dns: {
        provider: "cloudflare",
        zone: "example.com",
        proxied: false,
        www: false,
      },
      adminPorts: [
        {
          ...DASHBOARD,
          public: { hostname: "admin.example.com", allowedCidrs: ["203.0.113.10/32"] },
        },
      ],
    });
    const compose = parse(renderCompose(noWeb).content) as {
      services: Record<string, { networks?: string[] | Record<string, unknown> }>;
      volumes: Record<string, unknown>;
      networks: Record<string, unknown>;
    };
    expect(compose.services.app?.networks).toEqual(["internal"]);
    expect(compose.services["app-proxy"]?.networks).toEqual({
      internal: {},
      "opscrew-edge": { aliases: ["shop-kamal-proxy"] },
    });
    expect(compose.volumes).toHaveProperty("kamal-proxy-config");
    expect(compose.networks["opscrew-edge"]).toEqual({ external: true });
    const workflow = renderWorkflowFiles(noWeb, ctx)
      .map((f) => f.content)
      .join("\n");
    expect(workflow).toContain("docker compose up -d --no-deps app-proxy");
    expect(workflow).toContain("kamal-proxy deploy shop-admin-dashboard");
  });

  it("renders nginx and OpenLiteSpeed sites with IP allowlists, certbot SANs, collision-free OLS vhosts (L6), and no plain-HTTP proxy before cert", () => {
    const page = {
      ...DASHBOARD,
      public: { hostname: "admin.example.com", allowedCidrs: ["203.0.113.10/32", "2001:db8::/32"] },
    };
    const nginxPlan = webWithPublicPages("nginx", [page], false);
    expect(certbotHosts(nginxPlan, ctx)).toEqual(["shop.example.com", "admin.example.com"]);
    const nginxFiles = renderEdgeSite(nginxPlan, ctx);
    const conf = nginxFiles.find((f) => f.path.endsWith("/shop.conf"))?.content ?? "";
    const httpConf = nginxFiles.find((f) => f.path.endsWith("/shop.http.conf"))?.content ?? "";
    expect(conf).toContain("server_name admin.example.com;");
    expect(conf).toContain("allow 203.0.113.10/32;");
    expect(conf).toContain("allow 2001:db8::/32;");
    expect(conf).toContain("deny all;");
    expect(conf).toContain("set $opscrew_upstream http://shop-kamal-proxy:80;");
    // Before first certbot cert: never proxy the admin page over plain HTTP!
    const adminHttpBlock = httpConf.slice(httpConf.indexOf("# Public admin page dashboard"));
    expect(adminHttpBlock).toContain("server_name admin.example.com;");
    expect(adminHttpBlock).toContain("return 403;");
    expect(adminHttpBlock).not.toContain("proxy_pass");
    expect(adminHttpBlock).not.toContain("shop-kamal-proxy");

    const olsPlan = webWithPublicPages("openlitespeed", [page], false);
    const olsFiles = renderEdgeSite(olsPlan, ctx);
    // L6: underscore separator prevents collision with any app named `<app>-admin-<page>`.
    const adminVh =
      olsFiles.find((f) => f.path.endsWith("/shop_admin_dashboard.vhconf"))?.content ?? "";
    const adminHttpVh =
      olsFiles.find((f) => f.path.endsWith("/shop_admin_dashboard.http.vhconf"))?.content ?? "";
    const mapFile = olsFiles.find((f) => f.path.endsWith("/shop.map"))?.content ?? "";
    expect(mapFile).toContain("map shop_admin_dashboard admin.example.com");
    // A single IPv4 address goes bare; `2001:db8::/32` is a network and keeps its length.
    expect(adminVh).toContain("allow                   203.0.113.10, 2001:db8::/32\n");
    expect(adminVh).toContain("deny                    ALL");
    expect(adminVh).toContain("address                 shop-kamal-proxy:80");
    expect(adminHttpVh).toContain("RewriteRule ^ - [F]");
    // L6: deploy workflow prunes removed OpenLiteSpeed admin vhconf files.
    const olsWorkflow = renderWorkflowFiles(olsPlan, ctx)
      .map((f) => f.content)
      .join("\n");
    expect(olsWorkflow).toContain("sites/shop_admin_*.vhconf");
  });

  it("attaches only the front edge proxy to opscrew-edge-host (B2) on a native LinuxGSM game host and cleans up on removal (B3)", () => {
    const plan = nativeWithPublicPage(
      "caddy",
      {
        hostname: "admin.example.com",
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
      true,
    );
    const runtimeFiles = renderRuntimeFiles(plan, ctx);
    const edgeFile = runtimeFiles.find((f) => f.path.endsWith("/edge/compose.yaml"));
    expect(edgeFile).toBeDefined();
    const edgeDoc = parse(edgeFile?.content ?? "") as {
      services: {
        caddy?: { networks?: string[]; extra_hosts?: string[] };
        "kamal-proxy"?: { networks?: string[] };
      };
      networks: Record<string, unknown>;
    };
    // B2: only the front proxy joins opscrew-edge-host; kamal-proxy stays on opscrew-edge alone.
    expect(edgeDoc.services.caddy?.networks).toEqual([
      "opscrew-edge",
      "opscrew-edge-host",
      "opscrew-edge-public",
    ]);
    expect(edgeDoc.services.caddy?.extra_hosts).toBeUndefined();
    expect(edgeDoc.services["kamal-proxy"]?.networks).toEqual(["opscrew-edge"]);
    expect(edgeDoc.networks["opscrew-edge-host"]).toEqual({ external: true });

    // Without public native admin pages, renderEdgeCompose stays byte-identical (no opscrew-edge-host).
    const plainWeb = webWithPublicPages("caddy", [DASHBOARD], true);
    const plainEdge = parse(renderEdgeCompose(plainWeb).content) as {
      services: { caddy?: { networks?: string[] } };
      networks: Record<string, unknown>;
    };
    expect(plainEdge.services.caddy?.networks).toEqual(["opscrew-edge", "opscrew-edge-public"]);
    expect(plainEdge.networks["opscrew-edge-host"]).toBeUndefined();

    const [site] = renderEdgeSite(plan, ctx);
    expect(site?.content).toContain("admin.example.com {");
    expect(site?.content).toContain("reverse_proxy 172.30.254.1:8080");
    expect(site?.content).not.toContain(":80 {");

    const workflow = renderWorkflow(plan, ctx).content;
    expect(workflow).toContain("Install the edge for the game's public admin pages");
    expect(workflow).toContain(
      "docker network create --subnet 172.30.254.0/28 --gateway 172.30.254.1 opscrew-edge-host",
    );

    // Static upstream on nginx for native game pointing at the fixed bridge gateway.
    const nginxNative = nativeWithPublicPage(
      "nginx",
      { hostname: "admin.example.com", allowedCidrs: ["203.0.113.10/32"] },
      false,
    );
    const nginxEdgeDoc = parse(renderEdgeCompose(nginxNative).content) as {
      services: {
        nginx?: { networks?: string[] };
        certbot?: { networks?: string[] };
        "kamal-proxy"?: { networks?: string[] };
      };
    };
    expect(nginxEdgeDoc.services.nginx?.networks).toEqual([
      "opscrew-edge",
      "opscrew-edge-host",
      "opscrew-edge-public",
    ]);
    expect(nginxEdgeDoc.services.certbot?.networks).toEqual(["opscrew-edge"]);
    expect(nginxEdgeDoc.services["kamal-proxy"]?.networks).toEqual(["opscrew-edge"]);
    const nginxConf =
      renderEdgeSite(nginxNative, ctx).find(
        (f) => f.path.endsWith(".conf") && !f.path.endsWith(".http.conf"),
      )?.content ?? "";
    expect(nginxConf).toContain("proxy_pass http://172.30.254.1:8080;");
    expect(nginxConf).not.toContain("set $opscrew_upstream http://172.30.254.1:8080;");

    // Round-2 Nit 2: a native game with ONLY private adminPorts (and no prior publicAdminPages)
    // gets NO extra "Remove stale edge sites" workflow step.
    const baseNative = nativePlan("hetzner");
    const privateOnly = DeployPlanSchema.parse({
      ...baseNative,
      adminPorts: [DASHBOARD],
    });
    expect(renderWorkflow(privateOnly, ctx).content).not.toContain("Remove stale edge sites");

    // B3: when public is removed after previously being provisioned (`deployment.publicAdminPages`),
    // workflow removes stale edge site files.
    const removedPublic = DeployPlanSchema.parse({
      ...baseNative,
      adminPorts: [DASHBOARD],
      deployment: {
        ...baseNative.deployment,
        publicAdminPages: [
          { name: "dashboard", hostname: "admin.example.com", gate: "cloudflare-access" },
        ],
      },
    });
    const removedWorkflow = renderWorkflow(removedPublic, ctx).content;
    expect(removedWorkflow).toContain("Remove stale edge sites for the game's admin pages");
    expect(removedWorkflow).toContain("sites/bot.$_ext");
    expect(removedWorkflow).toContain("sites/bot_admin_*.vhconf");
  });

  it("prunes stale <app>-admin-* routes BEFORE deploying new routes (Round-2 B1), preserves opscrew-edge-host on shared servers (L1), and cleans up no-web app-proxy routes (L4)", () => {
    // Round-2 B1: renaming a Docker public admin page while keeping its hostname must remove the
    // old `<app>-admin-*` route BEFORE calling `kamal-proxy deploy` so kamal-proxy does not fail
    // with "host settings conflict with another service".
    const renamed = webWithPublicPages(
      "caddy",
      [
        {
          name: "panel",
          port: 8080,
          public: { hostname: "admin.example.com", allowedCidrs: ["203.0.113.10/32"] },
        },
      ],
      false,
    );
    const startSh =
      renderWorkflowFiles(renamed, ctx).find((f) => f.path.endsWith("deploy-start.sh"))?.content ??
      "";
    const pruneAt = startSh.indexOf('remove "$_ap_svc"');
    const deployAt = startSh.indexOf("deploy shop-admin-panel --target");
    expect(pruneAt).toBeGreaterThan(-1);
    expect(deployAt).toBeGreaterThan(pruneAt);

    // Round-2 L1: a web app WITHOUT native admin pages still preserves `opscrew-edge-host` in
    // `/srv/edge/compose.yaml` on Caddy, nginx, and OpenLiteSpeed when another app on the server
    // created `opscrew-edge-host`.
    for (const proxy of ["caddy", "nginx", "openlitespeed"] as const) {
      const otherApp = DeployPlanSchema.parse({
        ...testPlan(),
        target: { ...testPlan().target, edge: proxy },
      });
      const files = renderWorkflowFiles(otherApp, ctx);
      const otherStart =
        files.find((f) => f.path.endsWith("deploy-start.sh"))?.content ??
        files.find((f) => f.kind === "workflow")?.content ??
        "";
      expect(otherStart, proxy).toContain("docker network inspect opscrew-edge-host");
      expect(otherStart, proxy).toContain(`($1 == "${proxy}:")`);
      // Execute the rendered awk program on the real edge/compose.yaml when awk is available.
      const awkLine = otherStart
        .split("\n")
        .find((line) => line.includes("awk '") && line.includes("opscrew-edge-host"));
      const awkProgram = awkLine?.match(/awk '([^']+)'/)?.[1];
      expect(awkProgram, proxy).toBeDefined();
      if (awkProgram !== undefined) {
        const res = spawnSync("awk", [awkProgram], {
          input: renderEdgeCompose(otherApp).content,
          encoding: "utf8",
        });
        if (res.error === undefined && res.status === 0) {
          const transformed = parse(res.stdout) as {
            services: Record<string, { networks?: string[] }>;
            networks: Record<string, unknown>;
          };
          expect(transformed.services[proxy]?.networks, proxy).toEqual([
            "opscrew-edge",
            "opscrew-edge-host",
            "opscrew-edge-public",
          ]);
          expect(transformed.services["kamal-proxy"]?.networks, proxy).toEqual(["opscrew-edge"]);
          if (transformed.services.certbot !== undefined) {
            expect(transformed.services.certbot.networks, proxy).toEqual(["opscrew-edge"]);
          }
          if (proxy === "openlitespeed") {
            expect(transformed.services["openlitespeed-relay"]?.networks).toEqual([
              "opscrew-edge",
              "opscrew-edge-host",
            ]);
          }
          expect(transformed.networks["opscrew-edge-host"], proxy).toEqual({ external: true });
        }
      }
    }

    // The step stops unless both the proxy's own entry and the network's declaration went in.
    const shared = renderEdgeCompose(DeployPlanSchema.parse(testPlan())).content;
    const caddyScript =
      renderWorkflowFiles(DeployPlanSchema.parse(testPlan()), ctx).find((f) =>
        f.path.endsWith("deploy-start.sh"),
      )?.content ?? "";
    const from = caddyScript.indexOf("if ! grep -Fq 'opscrew-edge-host'");
    const keep = caddyScript.slice(from, caddyScript.indexOf("\n  fi\n", from) + 6);
    const dir = mkdtempSync(join(tmpdir(), "opscrew-edge-host-"));
    try {
      const preserve = (compose: string) => {
        writeFileSync(join(dir, "edge.yaml"), compose);
        return spawnSync(
          "sh",
          ["-c", `docker() { echo 172.30.254.0/28; }\n_edge_file=edge.yaml\n${keep}`],
          { cwd: dir, encoding: "utf8" },
        );
      };
      const whole = preserve(shared);
      expect(whole.status, whole.stderr).toBe(0);
      const half = preserve(shared.replace(/^ {6}- opscrew-edge$/gm, "      - other-network"));
      expect(half.status).toBe(1);
      expect(half.stderr).toContain("Could not preserve opscrew-edge-host");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Round-2 L4: removing all Docker public admin pages from a no-web Docker app still prunes
    // leftover `<app>-admin-*` routes when app-proxy is running (without starting a new app-proxy).
    const baseNoWeb = testPlan();
    const noWebRemoved = DeployPlanSchema.parse({
      ...baseNoWeb,
      app: {
        ...baseNoWeb.app,
        port: undefined,
        healthPath: undefined,
        healthCheck: { kind: "process" },
      },
      deploy: { ...baseNoWeb.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false, www: false },
      adminPorts: [DASHBOARD],
    });
    const noWebFiles = renderWorkflowFiles(noWebRemoved, ctx);
    const noWebStart =
      noWebFiles.find((f) => f.path.endsWith("deploy-start.sh"))?.content ??
      noWebFiles.find((f) => f.kind === "workflow")?.content ??
      "";
    expect(noWebStart).toContain('if [ -n "$(docker compose ps -q app-proxy');
    expect(noWebStart).toContain('remove "$_ap_svc"');
  });

  it("renders Cloudflare Access, proxied DNS with depends_on = [module.access], and keeps the admin port out of public_ports", () => {
    const plan = nativeWithPublicPage(
      "caddy",
      {
        hostname: "admin.example.com",
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
      true,
    );
    const files = renderInfra(plan, ctx);
    const main = files.find((f) => f.path.endsWith("/main.tf"))?.content ?? "";
    const outputs = files.find((f) => f.path.endsWith("/outputs.tf"))?.content ?? "";
    const tfvars = JSON.parse(
      files.find((f) => f.path.endsWith("/terraform.tfvars.json"))?.content ?? "{}",
    ) as {
      admin_page_access?: Record<string, { hostname: string; allowed_emails: string[] }>;
      public_ports?: { port: number; protocol: string }[];
    };
    expect(main).toContain('module "access"');
    expect(main).toContain("admin_pages                       = var.admin_page_access");
    expect(main).toContain('module "admin_page_dns_dashboard"');
    expect(main).toContain('domain      = "admin.example.com"');
    expect(main).toContain("proxied     = true");
    expect(main).toContain("depends_on = [module.access]");
    expect(main).not.toContain('module "dns"');
    expect(outputs).toContain('output "admin_page_urls"');
    expect(outputs).toContain('"dashboard" = "https://admin.example.com"');
    expect(tfvars.admin_page_access).toEqual({
      dashboard: { hostname: "admin.example.com", allowed_emails: ["ops@example.com"] },
    });
    // FR-12009: admin port 8080 is NEVER in public_ports!
    expect((tfvars.public_ports ?? []).some((p) => p.port === 8080)).toBe(false);
  });
});
