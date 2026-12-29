// Feature 120: an admin page is published on the app's server's WireGuard address, only once a
// device is granted it (FR-12002, D3).
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testCloudflareAccount, testContext } from "../__fixtures__/plans";
import { withPlacement, withServices } from "../catalog/__fixtures__/plans";
import { renderEdgeCompose } from "../edge";
import { renderInfra } from "../infra";
import { renderWorkflow } from "../workflow";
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

  it("joins opscrew-edge on Docker without publishing any host port (FR-12009) and gates Caddy with client_ip", () => {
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
      services: Record<string, { ports?: string[]; networks?: Record<string, unknown> }>;
      networks: Record<string, unknown>;
    };
    // FR-12009: zero host ports published for public admin pages.
    expect(compose.services.app?.ports).toBeUndefined();
    expect(compose.services.search?.ports).toEqual(["7700:7700/tcp"]);
    expect(compose.services.app?.networks).toMatchObject({
      internal: {},
      "opscrew-edge": { aliases: ["shop-admin-app"] },
    });
    expect(compose.services.search?.networks).toMatchObject({
      internal: {},
      "opscrew-edge": { aliases: ["shop-admin-search"] },
    });
    expect(compose.networks["opscrew-edge"]).toEqual({ external: true });

    const [site] = renderEdgeSite(plan, ctx);
    expect(site?.content).toContain("admin.example.com {");
    expect(site?.content).toContain("@opscrew_admin_denied not client_ip 203.0.113.10/32");
    expect(site?.content).toContain('respond @opscrew_admin_denied "403 Forbidden" 403');
    expect(site?.content).toContain("reverse_proxy shop-admin-app:8080");
    expect(site?.content).toContain("search-admin.example.com {");
    expect(site?.content).toContain("reverse_proxy shop-admin-search:9001");
  });

  it("renders nginx and OpenLiteSpeed sites with IP allowlists, certbot SANs, and no plain-HTTP proxy before cert", () => {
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
    expect(conf).toContain("set $opscrew_upstream http://shop-admin-app:8080;");
    // Before first certbot cert: never proxy the admin page over plain HTTP!
    expect(httpConf).toContain("server_name admin.example.com;");
    expect(httpConf).toContain("return 403;");
    expect(httpConf).not.toContain("shop-admin-app:8080");

    const olsPlan = webWithPublicPages("openlitespeed", [page], false);
    const olsFiles = renderEdgeSite(olsPlan, ctx);
    const adminVh =
      olsFiles.find((f) => f.path.endsWith("/shop-admin-dashboard.vhconf"))?.content ?? "";
    const adminHttpVh =
      olsFiles.find((f) => f.path.endsWith("/shop-admin-dashboard.http.vhconf"))?.content ?? "";
    const mapFile = olsFiles.find((f) => f.path.endsWith("/shop.map"))?.content ?? "";
    expect(mapFile).toContain("map shop-admin-dashboard admin.example.com");
    expect(adminVh).toContain("allow                   203.0.113.10/32, 2001:db8::/32");
    expect(adminVh).toContain("deny                    ALL");
    expect(adminVh).toContain("address                 shop-admin-app:8080");
    expect(adminHttpVh).toContain("RewriteRule ^ - [F]");
  });

  it("adds the shared edge with host-gateway on a native LinuxGSM game host and wires the deploy workflow", () => {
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
      services: { caddy?: { extra_hosts?: string[] } };
    };
    expect(edgeDoc.services.caddy?.extra_hosts).toEqual(["host.docker.internal:host-gateway"]);

    // Without public native admin pages, renderEdgeCompose stays byte-identical (no extra_hosts).
    const plainWeb = webWithPublicPages("caddy", [DASHBOARD], true);
    const plainEdge = parse(renderEdgeCompose(plainWeb).content) as {
      services: { caddy?: { extra_hosts?: string[] } };
    };
    expect(plainEdge.services.caddy?.extra_hosts).toBeUndefined();

    const [site] = renderEdgeSite(plan, ctx);
    expect(site?.content).toContain("admin.example.com {");
    expect(site?.content).toContain("reverse_proxy host.docker.internal:8080");
    expect(site?.content).not.toContain(":80 {");

    const workflow = renderWorkflow(plan, ctx).content;
    expect(workflow).toContain("Install the edge for the game's public admin pages");

    // Static upstream on nginx for native game so /etc/hosts (host.docker.internal) resolves.
    const nginxNative = nativeWithPublicPage(
      "nginx",
      { hostname: "admin.example.com", allowedCidrs: ["203.0.113.10/32"] },
      false,
    );
    const nginxConf =
      renderEdgeSite(nginxNative, ctx).find(
        (f) => f.path.endsWith(".conf") && !f.path.endsWith(".http.conf"),
      )?.content ?? "";
    expect(nginxConf).toContain("proxy_pass http://host.docker.internal:8080;");
    expect(nginxConf).not.toContain("set $opscrew_upstream http://host.docker.internal:8080;");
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
