// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Caddy placeholders and nginx variables, not JavaScript templates.
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderPortainerStack } from "../portainer-target";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderEdgeSite } from "../runtime";
import { makesIpv6Network } from "../runtime/public-network";
import { caddyfile, caddySite } from "../runtime/services";
import { TUNNEL_CONNECTOR_ADDRESSES } from "../tunnel";
import { localhostPlan } from "./__fixtures__/localhost";
import { renderAddonProxySite } from "./addon-proxy";
import { type EdgeProxy, ipv6Edge, renderEdgeCompose } from "./index";
import { openlitespeedConf } from "./openlitespeed";
import { translateVercelRouting } from "./vercel-routing";

const RANGES = ["173.245.48.0/20", "2400:cb00::/32"];
const OTHERS = [
  "Forwarded",
  "X-Client-IP",
  "X-Cluster-Client-IP",
  "True-Client-IP",
  "CF-Connecting-IPv6",
  "Fastly-Client-IP",
];
const ALL = [...OTHERS, "CF-Connecting-IP"];
/** The ones OpenLiteSpeed would pass on; Caddy and nginx drop a header with a `_` themselves. */
const UNDERSCORED = [
  "X_Forwarded_For",
  "X_Forwarded-For",
  "X-Forwarded_For",
  "X_Real_IP",
  "X_Real-IP",
  "X-Real_IP",
  "X_Client_IP",
  "CF_Connecting_IP",
];

/** What else describes the site, written both ways. */
const SITE = ["X-Forwarded-Scheme", "X-Forwarded-Ssl", "X-Forwarded-Port"];
const UNDERSCORED_SITE = [
  "X_Forwarded_Host",
  "X_Forwarded_Proto",
  "X_Forwarded_Scheme",
  "X_Forwarded_Ssl",
  "X_Forwarded_Port",
  "X-Forwarded_Proto",
];

/** OpenLiteSpeed's conditions for a WebSocket; the last one reads the path as it came. */
const WEBSOCKET =
  "RewriteCond %{HTTP:Upgrade} ^websocket$ [NC]\nRewriteCond %{REQUEST_URI} !^/\\.well-known/acme-challenge/\nRewriteCond %{THE_REQUEST} ^\\S+\\s(/\\S*)\n";

const on = (plan: DeployPlan, edge: EdgeProxy) =>
  DeployPlanSchema.parse({ ...plan, target: { ...plan.target, edge } });
const proxied = testPlan({ domain: "shop.example.com" });
const direct = DeployPlanSchema.parse({
  ...proxied,
  dns: { ...proxied.dns, proxied: false },
  security: { ...proxied.security, httpAllowedFrom: "any" },
});
/** Proxied, on a server that accepts visitors from everywhere. */
const openToAll = DeployPlanSchema.parse({
  ...proxied,
  security: { ...proxied.security, httpAllowedFrom: "any" },
});
const tunnelled = testPlan({ provider: "own", access: "tunnel", domain: "shop.example.com" });
const own = testPlan({ provider: "own", domain: "shop.example.com" });
/** Proxied, on a server OpsCrew created for another app, whose firewall may let everyone in. */
const second = DeployPlanSchema.parse({
  ...own,
  target: { ...own.target, shares: { app: "blog", provider: "hetzner" } },
});
/** The proxied app behind `provider`, which proves itself with a header. */
const behind = (provider: "bunny" | "gcore") =>
  DeployPlanSchema.parse({
    ...proxied,
    dns: { provider, domain: "shop.example.com", proxied: true, www: false },
    security: { ...proxied.security, httpAllowedFrom: "edge" },
  });
const site = (plan: DeployPlan, edge: EdgeProxy) =>
  renderEdgeSite(on(plan, edge), testContext({ cloudflareRanges: RANGES }))[0]?.content ?? "";

describe("visitors over IPv6 and a Kubernetes cluster", () => {
  it("takes no Docker network on a cluster, where OpsCrew runs no server", () => {
    const base = testPlan({ postgres: false, domain: "shop.example.com" });
    const { snapshots: _snapshots, ...deploy } = base.deploy;
    const plan = DeployPlanSchema.parse({
      ...base,
      deploy,
      services: [],
      target: {
        provider: "kubernetes",
        mode: "kubernetes",
        namespace: "shop-prod",
        clusterKind: "eks",
      },
    });
    expect(ipv6Edge(plan)).toBe(false);
    expect(makesIpv6Network(plan)).toBe(false);
  });
});

describe("the client's address on Caddy", () => {
  it("is in X-Forwarded-For and X-Real-IP, and in no other header", () => {
    const content = site(proxied, "caddy");
    expect(content).toContain("\trequest_header X-Real-IP {client_ip}\n");
    expect(content).toContain("\trequest_header X-Forwarded-For {client_ip}\n");
    expect(content).toContain("\t\theader_up X-Forwarded-For {client_ip}\n");
    expect(content).toContain("\t\theader_up X-Real-IP {http.request.header.X-Real-IP}\n");
    for (const name of OTHERS) expect(content).toContain(`\trequest_header -${name}\n`);
    expect(content).not.toMatch(/request_header -\S*_/);
  });

  it("is the connection's own on a site with no provider in front, whatever the edge trusts", () => {
    // The edge trusts Cloudflare for the server's other apps, and a Cloudflare Worker can write
    // CF-Connecting-IP on its requests to this one.
    const unchecked = DeployPlanSchema.parse({
      ...behind("bunny"),
      security: { ...proxied.security, httpAllowedFrom: "any" },
    });
    for (const plan of [direct, unchecked]) {
      const content = site(plan, "caddy");
      expect(content).toContain("\trequest_header X-Real-IP {remote_host}\n");
      expect(content).toContain("\trequest_header X-Forwarded-For {remote_host}\n");
      expect(content).toContain("\t\theader_up X-Forwarded-For {remote_host}\n");
      expect(content).toContain("\t\theader_up X-Real-IP {http.request.header.X-Real-IP}\n");
      expect(content).not.toContain("client_ip");
      for (const name of ALL) expect(content).toContain(`\trequest_header -${name}\n`);
    }
  });

  it("is the connection's own on an add-on's site, unless only Cloudflare reaches the server", () => {
    const addon = (plan: DeployPlan) =>
      renderAddonProxySite({
        plan: on(plan, "caddy"),
        name: "opscrew-gitea",
        label: "Gitea",
        hostname: "git.example.com",
        upstream: "opscrew-gitea:3000",
        maxBodyMb: 512,
      })[0]?.content;
    for (const plan of [direct, openToAll]) {
      expect(addon(plan)).toContain("\trequest_header X-Real-IP {remote_host}\n");
      expect(addon(plan)).not.toContain("client_ip");
    }
    for (const plan of [proxied, tunnelled]) {
      expect(addon(plan)).toContain("\trequest_header X-Real-IP {client_ip}\n");
      expect(addon(plan)).not.toContain("remote_host");
    }
  });

  it("keeps the edge provider's own header on requests from its ranges", () => {
    for (const plan of [openToAll, second]) {
      const content = site(plan, "caddy");
      expect(content).toContain(
        `\t@opscrew_not_from_edge not remote_ip ${RANGES.join(" ")}\n\trequest_header @opscrew_not_from_edge -CF-Connecting-IP\n`,
      );
      expect(content).not.toContain("\trequest_header -CF-Connecting-IP\n");
      for (const name of OTHERS) expect(content).toContain(`\trequest_header -${name}\n`);
    }
  });

  it("keeps it from any address where only Cloudflare reaches the server", () => {
    // Over IPv6 such a request can come from an address of Docker's.
    for (const plan of [proxied, own]) {
      const content = site(plan, "caddy");
      expect(content).not.toMatch(/opscrew_not_from_edge|-CF-Connecting-IP\n/);
      for (const name of OTHERS) expect(content).toContain(`\trequest_header -${name}\n`);
    }
  });

  it("is the one a shared-header edge names, read after its token check", () => {
    const bunny = site(behind("bunny"), "caddy");
    expect(bunny).toContain("\tmap {http.request.header.X-Real-IP} {opscrew_client} {\n");
    expect(bunny).toContain("\trequest_header X-Real-IP {opscrew_client}\n");
    const gcore = site(behind("gcore"), "caddy");
    expect(gcore).toContain(
      '\tmap {http.request.header.X-Forwarded-For} {opscrew_client} {\n\t\t"~([^, ]+) *$" "${1}"\n\t\tdefault ""\n\t}\n',
    );
  });

  it("is the last public one behind the user's own proxy, which keeps its X-Forwarded-For", () => {
    const content = caddyfile({ mode: "proxy", hosts: [], upstream: "app:3000" }).join("\n");
    expect(content).toContain("\t\ttrusted_proxies_strict\n");
    expect(content).toContain("\trequest_header X-Real-IP {client_ip}\n");
    expect(content).not.toContain("header_up X-Forwarded-For");
    for (const name of ALL) expect(content).toContain(`\trequest_header -${name}\n`);
  });

  it("holds on this computer, on an add-on's site and in vercel.json's rewrites", () => {
    const local = renderEdgeSite(localhostPlan(), {
      localhost: { hostname: "shop.localhost" },
    })[0]?.content;
    const [addon] = renderAddonProxySite({
      plan: on(proxied, "caddy"),
      name: "opscrew-gitea",
      label: "Gitea",
      hostname: "git.example.com",
      upstream: "opscrew-gitea:3000",
      maxBodyMb: 512,
    });
    for (const content of [local, addon?.content]) {
      expect(content).toContain("\trequest_header X-Real-IP {client_ip}\n");
      for (const name of OTHERS) expect(content).toContain(`\trequest_header -${name}\n`);
    }
    expect(local).toContain("\trequest_header -CF-Connecting-IP\n");
    const { text } = translateVercelRouting(
      {
        source: "vercel.json",
        redirects: [],
        headers: [],
        unsupported: [],
        rewrites: [{ index: 0, source: "/a", destination: "/b" }],
      } as unknown as Parameters<typeof translateVercelRouting>[0],
      { proxy: "caddy", hostnames: ["shop.example.com"], upstream: "shop-kamal-proxy:80" },
    );
    expect(text.match(/header_up X-Real-IP \{http\.request\.header\.X-Real-IP\}/g)).toHaveLength(2);
    // The site's own answer, whether a provider is in front of it or not.
    expect(
      text.match(/header_up X-Forwarded-For \{http\.request\.header\.X-Real-IP\}/g),
    ).toHaveLength(2);
    expect(text).not.toContain("client_ip");
  });
});

describe("the hostname and the scheme", () => {
  it("are Caddy's own on every site, whatever a proxy it trusts passes on", () => {
    const [addon] = renderAddonProxySite({
      plan: on(proxied, "caddy"),
      name: "opscrew-gitea",
      label: "Gitea",
      hostname: "git.example.com",
      upstream: "opscrew-gitea:3000",
      maxBodyMb: 512,
      ctx: { cloudflareRanges: RANGES },
    });
    const sites = [direct, proxied, behind("bunny")].map((plan) => site(plan, "caddy"));
    for (const content of [...sites, addon?.content]) {
      expect(content).toContain("\trequest_header -X-Forwarded-Host\n");
      // Caddy then sends the scheme the request came over.
      expect(content).toContain("\trequest_header -X-Forwarded-Proto\n");
      expect(content).not.toContain("X-Forwarded-Proto https");
    }
    expect(site(tunnelled, "caddy")).toContain("\trequest_header -X-Forwarded-Host\n");
  });

  it("come with the client's address alone in X-Forwarded-For, also in the user's additions", () => {
    for (const plan of [proxied, tunnelled]) {
      expect(site(plan, "caddy")).toContain("\trequest_header X-Forwarded-For {client_ip}\n");
    }
    // The provider's list is read from the header itself, after its token check.
    expect(site(behind("gcore"), "caddy")).not.toContain("\trequest_header X-Forwarded-For ");
  });

  it("come without the other headers about the site", () => {
    for (const plan of [direct, proxied, behind("bunny"), tunnelled]) {
      const [caddy, nginx, openlitespeed] = (["caddy", "nginx", "openlitespeed"] as const).map(
        (edge) => site(plan, edge),
      );
      for (const name of SITE) expect(caddy).toContain(`\trequest_header -${name}\n`);
      for (const name of [...SITE, ...UNDERSCORED_SITE]) {
        expect(openlitespeed).toContain(`RequestHeader unset ${name}\n`);
      }
      for (const name of SITE) expect(nginx).toContain(`\tproxy_set_header ${name} "";\n`);
    }
  });

  it("stay the user's own proxy's behind it", () => {
    const content = caddyfile({ mode: "proxy", hosts: [], upstream: "app:3000" }).join("\n");
    expect(content).not.toMatch(/X[-_]Forwarded[-_](?:Host|Proto|Scheme|Ssl|Port)/);
    expect(content).not.toContain("\trequest_header X-Forwarded-For");
  });

  it("are nginx's own", () => {
    for (const plan of [direct, proxied, behind("bunny")]) {
      const content = site(plan, "nginx");
      expect(content).toContain("\tproxy_set_header X-Forwarded-Host $host;\n");
      expect(content).toContain("\tproxy_set_header X-Forwarded-Proto $scheme;\n");
    }
  });
});

describe("the client's address behind a Cloudflare Tunnel", () => {
  const connector = () => TUNNEL_CONNECTOR_ADDRESSES.join(" ");
  const caddyMain = (plan: DeployPlan, ranges: readonly string[] = []) => {
    const doc = parse(renderEdgeCompose(plan, ranges).content) as {
      configs: Record<string, { content: string }>;
    };
    return doc.configs.caddyfile?.content;
  };

  it("sees the connector at the gateways of Docker's default networks", () => {
    expect(TUNNEL_CONNECTOR_ADDRESSES).toHaveLength(31);
    expect(TUNNEL_CONNECTOR_ADDRESSES).toEqual(
      expect.arrayContaining(["172.17.0.1", "172.31.0.1", "192.168.0.1", "192.168.240.1"]),
    );
    for (const address of TUNNEL_CONNECTOR_ADDRESSES) {
      expect(address).toMatch(/^(172\.(1[7-9]|2\d|3[01])\.0|192\.168\.\d+)\.1$/);
    }
  });

  it("is on Caddy the one its connector names in CF-Connecting-IP, and from nobody else", () => {
    // Cloudflare's own addresses never reach a tunnelled edge.
    for (const ranges of [[], RANGES]) {
      expect(caddyMain(on(tunnelled, "caddy"), ranges)).toContain(
        `\tservers {\n\t\ttrusted_proxies static ${connector()}\n\t\tclient_ip_headers CF-Connecting-IP\n\t}\n`,
      );
    }
    const content = site(tunnelled, "caddy");
    expect(content).toContain("\trequest_header X-Real-IP {client_ip}\n");
    expect(content).toContain("\t\theader_up X-Forwarded-For {client_ip}\n");
    expect(content).toContain(
      `\t@opscrew_not_from_edge not remote_ip ${connector()}\n\trequest_header @opscrew_not_from_edge -CF-Connecting-IP\n`,
    );
    for (const name of OTHERS) expect(content).toContain(`\trequest_header -${name}\n`);
  });

  it("tells the app about HTTPS, which Cloudflare ends", () => {
    const caddy = site(tunnelled, "caddy");
    expect(caddy).toContain("\trequest_header X-Forwarded-Proto https\n");
    expect(caddy).toContain("\t\theader_up X-Forwarded-Proto https\n");
    expect(site(tunnelled, "nginx")).toContain("\tproxy_set_header X-Forwarded-Proto https;\n");
  });

  it("is on nginx the one its connector names in CF-Connecting-IP, and from nobody else", () => {
    const content = site(tunnelled, "nginx");
    for (const address of TUNNEL_CONNECTOR_ADDRESSES) {
      expect(content).toContain(`\tset_real_ip_from ${address};\n`);
      expect(content).toContain(`\t${address} 1;\n`);
    }
    for (const range of RANGES) expect(content).not.toContain(range);
    expect(content).toContain("\treal_ip_header CF-Connecting-IP;\n");
    expect(content).toContain("geo $realip_remote_addr $opscrew_from_edge_shop {\n");
    expect(content).toContain("\tproxy_set_header CF-Connecting-IP $opscrew_edge_address_shop;\n");
    expect(content).toContain("\tproxy_set_header X-Real-IP $remote_addr;\n");
    expect(content).toContain("\tproxy_set_header X-Forwarded-For $remote_addr;\n");
    for (const name of OTHERS) expect(content).toContain(`\tproxy_set_header ${name} "";\n`);
  });

  it("holds on an add-on's site", () => {
    for (const [edge, line] of [
      ["caddy", `\t@opscrew_not_from_edge not remote_ip ${connector()}\n`],
      ["nginx", "\tset_real_ip_from 172.18.0.1;\n"],
    ] as const) {
      const [addon] = renderAddonProxySite({
        plan: on(tunnelled, edge),
        name: "opscrew-gitea",
        label: "Gitea",
        hostname: "git.example.com",
        upstream: "opscrew-gitea:3000",
        maxBodyMb: 512,
        ctx: { cloudflareRanges: RANGES },
      });
      expect(addon?.content).toContain(line);
      expect(addon?.content).not.toContain(RANGES[0]);
    }
  });

  it("keeps each visitor on one copy", () => {
    const content = caddySite({
      mode: "tunnel",
      hosts: ["shop.example.com"],
      upstream: "shop-kamal-proxy:80",
      loadBalance: { upstreams: ["10.0.0.3:18090"], policy: "ip_hash", healthPath: "/up" },
    }).join("\n");
    expect(content).toContain("\t\tlb_policy client_ip_hash\n");
  });

  it("is in a stack the one its connector, a container there, names", () => {
    const { content } = renderPortainerStack(
      portainerTestPlan({ web: { mode: "tunnel" }, domain: "shop.example.com" }),
      testContext(),
    );
    const caddy = (parse(content) as { configs: Record<string, { content: string }> }).configs
      .caddyfile?.content;
    expect(caddy).toContain(
      "{\n\tservers {\n\t\ttrusted_proxies static private_ranges\n\t\tclient_ip_headers CF-Connecting-IP\n\t}\n}\n",
    );
    expect(caddy).toContain("\t@opscrew_not_from_edge not remote_ip private_ranges\n");
    expect(caddy).toContain("\trequest_header X-Real-IP {client_ip}\n");
    expect(caddy).toContain("\trequest_header -X-Forwarded-Host\n");
  });

  it("is read from CF-Connecting-IP by OpenLiteSpeed too, which keeps that header", () => {
    const plan = on(tunnelled, "openlitespeed");
    expect(renderEdgeCompose(plan).content).toContain("172.18.0.1T");
    expect(site(tunnelled, "openlitespeed")).not.toContain(
      "RequestHeader unset CF-Connecting-IP\n",
    );
  });
});

describe("the client's address on nginx", () => {
  it("is in X-Forwarded-For and X-Real-IP, and in no other header", () => {
    const content = site(direct, "nginx");
    expect(content).toContain("\tproxy_set_header X-Real-IP $remote_addr;\n");
    for (const name of ALL) expect(content).toContain(`\tproxy_set_header ${name} "";\n`);
    expect(content).not.toContain("geo ");
  });

  it("keeps it from any address where only Cloudflare reaches the server", () => {
    const content = site(proxied, "nginx");
    for (const range of RANGES) expect(content).toContain(`\tset_real_ip_from ${range};\n`);
    expect(content).toContain("\treal_ip_header CF-Connecting-IP;\n");
    expect(content).not.toContain("proxy_set_header CF-Connecting-IP ");
    expect(content).not.toContain("geo ");
    for (const name of OTHERS) expect(content).toContain(`\tproxy_set_header ${name} "";\n`);
  });

  it("keeps the edge provider's own header on requests from its ranges", () => {
    for (const plan of [openToAll, second]) {
      const content = site(plan, "nginx");
      expect(content).toContain(
        'geo $realip_remote_addr $opscrew_from_edge_shop {\n\tdefault 0;\n\t173.245.48.0/20 1;\n\t2400:cb00::/32 1;\n}\nmap $opscrew_from_edge_shop $opscrew_edge_address_shop {\n\t1 $http_cf_connecting_ip;\n\tdefault "";\n}\n',
      );
      expect(content).toContain(
        "\tproxy_set_header CF-Connecting-IP $opscrew_edge_address_shop;\n",
      );
      for (const name of OTHERS) expect(content).toContain(`\tproxy_set_header ${name} "";\n`);
    }
  });

  it("leaves X-Real-IP to the user's additions when they send it", () => {
    const plan = on(proxied, "nginx");
    const sent = (extra: object) =>
      renderEdgeSite(plan, testContext({ cloudflareRanges: RANGES, ...extra }))[0]?.content.match(
        /proxy_set_header X-Real-IP /g,
      ) ?? [];
    expect(sent({ additions: true })).toHaveLength(1);
    expect(sent({ additions: true, additionsRealIp: true })).toHaveLength(0);
  });

  it("is the one a shared-header edge names", () => {
    const content = site(behind("gcore"), "nginx");
    expect(content).toContain(
      'map $http_x_forwarded_for $opscrew_client_shop {\n\t"~([^, ]+) *$" $1;\n\tdefault "";\n}\n',
    );
    expect(content).toContain("\tproxy_set_header X-Real-IP $opscrew_client_shop;\n");
    expect(site(behind("bunny"), "nginx")).toContain("map $http_x_real_ip $opscrew_client_shop {");
  });

  it("is what the request zone counts by, not the server of a provider in front", () => {
    for (const provider of ["bunny", "gcore"] as const) {
      expect(site(behind(provider), "nginx")).toContain(
        "\nlimit_req_zone $opscrew_client_shop zone=opscrew_shop:1m rate=10r/s;\n",
      );
    }
    for (const plan of [direct, proxied, tunnelled]) {
      expect(site(plan, "nginx")).toContain(
        "\nlimit_req_zone $binary_remote_addr zone=opscrew_shop:1m rate=10r/s;\n",
      );
    }
  });
});

describe("the client's address on OpenLiteSpeed", () => {
  it("is in X-Forwarded-For only", () => {
    const content = site(direct, "openlitespeed");
    for (const name of ["X-Real-IP", ...ALL, ...UNDERSCORED]) {
      expect(content).toContain(`RequestHeader unset ${name}\n`);
    }
    expect(content).toContain(
      `${WEBSOCKET}RewriteRule ^ ws://openlitespeed-relay:8080/https/-/shop-kamal-proxy:80/%{REMOTE_ADDR}%{ENV:OPSCREW_ASKED} [E=OPSCREW_ASKED:%1,P,NE]\n`,
    );
  });

  describe("on a site with no provider in front, when it came from a header", () => {
    // The edge reads Cloudflare's header for its other sites, from every address of Cloudflare's: a
    // Worker's requests come from those too, with the header its author wrote.
    const FROM_HEADER = "RewriteCond %{ENV:PROXY_REMOTE_ADDR} !^$\n";
    const PATH = "/https/-/shop-kamal-proxy:80/";
    const auth = "  realm                   opscrew_basic_auth\n";
    const contexts = (content: string) =>
      [...content.matchAll(/^context (\S*opscrew-relay\S*) \{\n([\s\S]*?)^\}/gm)].map(
        ([, path, lines]) => ({ path, auth: lines?.includes(auth) }),
      );
    const withAuth = (plan: DeployPlan) =>
      DeployPlanSchema.parse({
        ...plan,
        security: { ...plan.security, basicAuth: { username: "preview" } },
      });
    const OPEN = String.raw`exp:^/\.opscrew-relay/https/-/shop-kamal-proxy:80/[^/]+/api/health$`;

    it("is the connection's instead, through the relay", () => {
      const content = site(direct, "openlitespeed");
      expect(content).toContain(
        [
          `${FROM_HEADER}${WEBSOCKET}RewriteRule ^ ws://openlitespeed-relay:8080${PATH}%{ENV:PROXY_REMOTE_ADDR}%{ENV:OPSCREW_ASKED} [E=OPSCREW_ASKED:%1,P,NE]\n`,
          `${FROM_HEADER}RewriteRule ^(.*)$ /.opscrew-relay${PATH}%{ENV:PROXY_REMOTE_ADDR}$1 [L]\n`,
        ].join(""),
      );
      expect(content).toContain(
        "extprocessor shop-opscrew-relay {\n  type                    proxy\n  address                 openlitespeed-relay:8080\n",
      );
      expect(contexts(content)).toEqual([{ path: `/.opscrew-relay${PATH}`, auth: false }]);
      // Before any other rule but the error page's: nobody asks for that context themselves.
      expect(content).toContain(
        "RewriteRule ^/opscrew-error\\.html$ - [L]\nRewriteRule ^/\\.opscrew-relay(/|$) - [F]\n",
      );
      expect(content).not.toMatch(/PROXY_REMOTE_ADDR\} !\^\$\nRewriteRule \^ - \[F\]/);
    });

    it("needs the same password, but at the health path", () => {
      expect(contexts(site(withAuth(direct), "openlitespeed"))).toEqual([
        { path: `/.opscrew-relay${PATH}`, auth: true },
        { path: OPEN, auth: false },
      ]);
    });

    it("is refused on a site with the user's additions, whose rules would see the header's", () => {
      for (const plan of [direct, withAuth(direct)]) {
        const content =
          renderEdgeSite(on(plan, "openlitespeed"), {
            ...testContext({ cloudflareRanges: RANGES }),
            additions: true,
          })[0]?.content ?? "";
        expect(content).toContain("\ninclude /usr/local/lsws/conf/sites/shop.additions\n");
        expect(content).toContain(
          `${FROM_HEADER}RewriteCond %{REQUEST_URI} !^/api/health$\nRewriteRule ^ - [F]\n${FROM_HEADER}`,
        );
        // A rule of theirs that rewrites a path can reach nothing but the health path there.
        expect(contexts(content)).toEqual([{ path: OPEN, auth: false }]);
      }
    });

    it("is the connection's on an add-on's site too", () => {
      const addon = (plan: DeployPlan) =>
        renderAddonProxySite({
          plan: on(plan, "openlitespeed"),
          name: "opscrew-gitea",
          label: "Gitea",
          hostname: "git.example.com",
          upstream: "opscrew-gitea:3000",
          maxBodyMb: 512,
        }).find(({ filename }) => filename.endsWith(".vhconf"))?.content ?? "";
      expect(contexts(addon(direct))).toEqual([
        { path: "/.opscrew-relay/https/-/opscrew-gitea:3000/", auth: false },
      ]);
      expect(contexts(addon(proxied))).toEqual([]);
    });

    it("needs none of it behind a provider or a tunnel, or on this computer", () => {
      const local = renderEdgeSite(localhostPlan({ edge: "openlitespeed" }), {
        localhost: { hostname: "shop.localhost" },
      })[0]?.content;
      const others = [proxied, tunnelled, behind("bunny"), behind("gcore")];
      for (const content of [local, ...others.map((plan) => site(plan, "openlitespeed"))]) {
        expect(content).not.toMatch(/\.opscrew-relay|shop-opscrew-relay/);
      }
    });
  });

  it("keeps the edge provider's own header, and takes a request where X-Real-IP won once more", () => {
    const won =
      "RewriteCond %{ENV:PROXY_REMOTE_ADDR} !^$\nRewriteCond %{HTTP:X-Real-IP} !^$\nRewriteCond %{REMOTE_ADDR}=%{HTTP:CF-Connecting-IP} !^(.*)=\\1$\n";
    const outside = "RewriteCond %{SERVER_PORT} !^8088$\n";
    const inside = `${outside}RewriteRule ^/\\.opscrew-again(/|$) - [F]\n`;
    // An X-Real-IP that is no address leaves the one of Cloudflare's server.
    const unread =
      "RewriteCond %{ENV:PROXY_REMOTE_ADDR} ^$\nRewriteCond %{HTTP:X-Real-IP} !^$\nRewriteRule ^ - [F]\n";
    const again = [
      `${won}RewriteCond %{HTTP:CF-Connecting-IP} !^$\n${outside}RewriteCond %{HTTP:Upgrade} !websocket [NC]\nRewriteRule ^(.*)$ /.opscrew-again$1 [L]\n`,
      `${won}RewriteRule ^ - [F]\nRewriteRule ^/\\.opscrew-again(/.*)$ $1\n`,
    ].join("");
    const rules = `${inside}${unread}${again}`;
    const content = site(proxied, "openlitespeed");
    expect(content).not.toContain("RequestHeader unset CF-Connecting-IP\n");
    expect(content).toContain("RequestHeader unset X-Real-IP\n");
    expect(content).toContain(rules);
    // The site names what it needs itself: an edge without Cloudflare's ranges loads it too.
    expect(content).toContain("extprocessor shop-opscrew-again {\n");
    expect(content).toMatch(/ handler +shop-opscrew-again\n/);
    expect(site(tunnelled, "openlitespeed")).toContain(rules);
    // On a server open to everyone a visitor may come directly, with the right address.
    for (const plan of [openToAll, second]) {
      expect(site(plan, "openlitespeed")).toContain(`${inside}${again}`);
    }
    for (const plan of [direct, behind("bunny"), behind("gcore")]) {
      expect(site(plan, "openlitespeed")).not.toContain("%{HTTP:X-Real-IP}");
    }
    expect(site(tunnelled, "openlitespeed")).not.toContain(
      "RequestHeader unset CF-Connecting-IP\n",
    );
  });

  it("trusts only a provider whose address is in the header OpenLiteSpeed reads", () => {
    const cloudflare = openlitespeedConf(false, RANGES, "cloudflare");
    expect(cloudflare).toContain("useIpInProxyHeader        2\n");
    expect(cloudflare).toContain(`ALL, 127.0.0.1T, ${RANGES[0]}T`);
    expect(cloudflare).toContain("127.0.0.1:8088\n");
    const fastly = openlitespeedConf(false, RANGES, "fastly");
    expect(fastly).toContain(" ALL\n");
    expect(fastly).not.toMatch(/useIpInProxyHeader|8088/);
  });

  it("keeps Cloudflare's own header on an add-on's site", () => {
    const [addon] = renderAddonProxySite({
      plan: on(proxied, "openlitespeed"),
      name: "opscrew-gitea",
      label: "Gitea",
      hostname: "git.example.com",
      upstream: "opscrew-gitea:3000",
      maxBodyMb: 512,
      ctx: { cloudflareRanges: RANGES },
    }).filter(({ filename }) => filename.endsWith(".vhconf"));
    expect(addon?.content).toContain("RequestHeader unset X-Real-IP\n");
    expect(addon?.content).not.toContain("RequestHeader unset CF-Connecting-IP\n");
  });

  it("keeps X-Real-IP behind Bunny.net", () => {
    const content = site(behind("bunny"), "openlitespeed");
    expect(content).not.toContain("RequestHeader unset X-Real-IP\n");
  });

  it("keeps X-Forwarded-For behind Gcore, never cut short", () => {
    const content = site(behind("gcore"), "openlitespeed");
    expect(content).not.toContain("RequestHeader unset X-Forwarded-For\n");
    expect(content).toContain("RewriteCond %{HTTP:X-Forwarded-For} ^.{161}\nRewriteRule ^ - [F]\n");
    expect(site(behind("bunny"), "openlitespeed")).toContain(
      "RequestHeader unset X-Forwarded-For\n",
    );
  });
});
