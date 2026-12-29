import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  type AdminPort,
  adminPortsOf,
  cloudflareAccessAdminPortsOf,
  DeclaredAppSchema,
  DeployPlanSchema,
  hasPublicAdminPorts,
  isNativeGamePage,
  publicAdminPortsOf,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
type Fields = Record<string, unknown>;

async function fixture(name: string): Promise<Fields & { app: Fields; target: Fields }> {
  return parse(await readFile(new URL(name, FIXTURES), "utf8"));
}

/** Every issue of parsing `plan`, as `path: message`. */
const issuesOf = (plan: unknown) =>
  (DeployPlanSchema.safeParse(plan).error?.issues ?? []).map(
    (issue) => `${issue.path.join(".")}: ${issue.message}`,
  );

const PAGE: AdminPort = { name: "dashboard", port: 8080 };
const COMPANION = {
  name: "search",
  image: { repository: "example/search", tag: "1", digest: `sha256:${"a".repeat(64)}` },
  memoryMb: 256,
};

/** The fixture's web app on port 3000 with Postgres `db`, deployed with recreate, with `fields`. */
async function webPlan(fields: Fields = {}) {
  const base = await fixture("plan.yaml");
  return {
    ...base,
    deploy: { strategy: "recreate" },
    adminPorts: [PAGE],
    ...fields,
  };
}

/** A native game's plan: `script` with `linuxgsm`, its public ports, and one page. */
async function gamePlan(
  script: string,
  page: Fields,
  linuxgsm: Fields = {},
  publicPorts: unknown[] = [{ port: 26900, protocol: "udp" }],
) {
  const base = await fixture("plan-no-web.yaml");
  return {
    ...base,
    app: { ...base.app, publicPorts },
    gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: script, ...linuxgsm } },
    adminPorts: [page],
  };
}

describe("adminPorts (feature 120)", () => {
  it("lists the pages of the app, a companion and a game (FR-12001)", async () => {
    const plan = DeployPlanSchema.parse(
      await webPlan({
        companions: [COMPANION],
        adminPorts: [PAGE, { name: "search-admin", port: 9001, companion: "search" }],
      }),
    );
    expect(adminPortsOf(plan)).toEqual([
      PAGE,
      { name: "search-admin", port: 9001, companion: "search" },
    ]);
    expect(adminPortsOf(plan).map((page) => isNativeGamePage(plan, page))).toEqual([false, false]);

    const game = DeployPlanSchema.parse(await gamePlan("sdtdserver", PAGE));
    expect(isNativeGamePage(game, PAGE)).toBe(true);
    expect(isNativeGamePage(game, { companion: "search" })).toBe(false);
  });

  it("leaves a plan without the field as it was", async () => {
    const plan = DeployPlanSchema.parse(await fixture("plan.yaml"));
    expect(plan).not.toHaveProperty("adminPorts");
    expect(adminPortsOf(plan)).toEqual([]);
  });

  it("is set in the plan, not in the declared app", () => {
    expect(DeclaredAppSchema.safeParse({ schemaVersion: 1, adminPorts: [PAGE] }).success).toBe(
      false,
    );
  });

  it("refuses an empty list, a field it doesn't know and a reserved name", async () => {
    expect(issuesOf(await webPlan({ adminPorts: [] }))).toEqual([
      "adminPorts: must list at least one page, or leave adminPorts out",
    ]);
    expect(issuesOf(await webPlan({ adminPorts: [{ ...PAGE, public: true }] }))).toHaveLength(1);
    expect(issuesOf(await webPlan({ adminPorts: [{ ...PAGE, name: "proxy" }] }))).toEqual([
      expect.stringContaining("adminPorts.0.name: is a name OpsCrew uses itself"),
    ]);
  });

  it.each([
    [22, "SSH"],
    [80, "OpsCrew's web edge"],
    [443, "OpsCrew's web edge"],
  ])("refuses port %i", async (port, what) => {
    expect(issuesOf(await webPlan({ adminPorts: [{ ...PAGE, port }] }))).toEqual([
      `adminPorts.0.port: ${port} is kept for ${what}; choose the port the page itself listens on`,
    ]);
  });

  it("refuses a public port of the app or of a companion", async () => {
    const expected =
      "adminPorts.0.port: 8080/tcp is a public port too, open to everyone; take it out of publicPorts, or remove this page";
    const { app } = await fixture("plan.yaml");
    const withPort = (entry: Fields) => webPlan({ app: { ...app, publicPorts: [entry] } });
    expect(issuesOf(await withPort({ port: 8080, protocol: "tcp" }))).toEqual([expected]);
    // The page's own port in the container, public under another number.
    expect(issuesOf(await withPort({ port: 9000, protocol: "tcp", containerPort: 8080 }))).toEqual([
      expected,
    ]);
    expect(issuesOf(await withPort({ port: 8080, protocol: "udp" }))).toEqual([]);
    const companions = [{ ...COMPANION, publicPorts: [{ port: 8080, protocol: "tcp" }] }];
    expect(issuesOf(await webPlan({ companions }))).toEqual([expected]);
  });

  it("refuses a public port of another app on the server, and Gitea's SSH port", async () => {
    const { target } = await fixture("plan.yaml");
    const sharedPorts = [{ app: "shop", port: 8080, protocol: "tcp" }];
    expect(issuesOf(await webPlan({ target: { ...target, sharedPorts } }))).toEqual([
      "adminPorts.0.port: 8080/tcp is a public port of shop, another app on this server; move the page to another port",
    ]);
    const gitea = {
      enabled: true,
      version: "28.4.0",
      hostname: "git.example.com",
      adminEmail: "ops@example.com",
      ssh: { enabled: true, port: 8080 },
    };
    expect(issuesOf(await webPlan({ gitea }))).toContain(
      "adminPorts.0.port: 8080/tcp is the public SSH port of self-hosted Gitea (gitea.ssh.port); move the page to another port",
    );
  });

  it("refuses the port the app's visitors use", async () => {
    expect(issuesOf(await webPlan({ adminPorts: [{ ...PAGE, port: 3000 }] }))).toEqual([
      "adminPorts.0.port: 3000 is app.port, where the app's visitors come in; an admin page needs a port of its own, so remove this page",
    ]);
  });

  it("refuses two pages on one port", async () => {
    expect(issuesOf(await webPlan({ adminPorts: [PAGE, { ...PAGE, name: "other" }] }))).toEqual([
      "adminPorts.1.port: 8080/tcp is already the port of the page dashboard; two pages can't share a port on the server",
    ]);
  });

  it("refuses the name of a service or of another page (D2)", async () => {
    expect(issuesOf(await webPlan({ adminPorts: [{ ...PAGE, name: "db" }] }))).toEqual([
      'adminPorts.0.name: "db" is the name of a service; give the page another name',
    ]);
    expect(issuesOf(await webPlan({ adminPorts: [PAGE, { ...PAGE, port: 8081 }] }))).toEqual([
      'adminPorts.1.name: "dashboard" is the name of another page; give each its own',
    ]);
  });

  it("refuses the page of a companion the plan doesn't run", async () => {
    const adminPorts = [{ ...PAGE, companion: "search" }];
    const expected =
      'adminPorts.0.companion: names no enabled companion of the plan: "search"; name one in companions, or leave companion out for the app\'s own page';
    expect(issuesOf(await webPlan({ adminPorts }))).toEqual([expected]);
    const companions = [{ ...COMPANION, enabled: false }];
    expect(issuesOf(await webPlan({ adminPorts, companions }))).toEqual([expected]);
  });

  it("needs recreate for a page of the app itself, not for a companion's (D4)", async () => {
    const rolling = { deploy: { strategy: "rolling" }, companions: [COMPANION] };
    expect(issuesOf(await webPlan(rolling))).toEqual([
      expect.stringContaining('deploy.strategy: must be "recreate" when adminPorts lists a page'),
    ]);
    const adminPorts = [{ ...PAGE, companion: "search" }];
    expect(issuesOf(await webPlan({ ...rolling, adminPorts }))).toEqual([]);
  });

  it("refuses an app that runs on several servers", async () => {
    const { app } = await fixture("plan.yaml");
    expect(issuesOf(await webPlan({ app: { ...app, servers: ["app"] } }))).toContain(
      "app.servers: is refused when adminPorts lists a page of the app itself: the page is on one server only; remove app.servers, or remove the page",
    );
  });

  it("refuses a target without a server of the app's own, and a Docker Swarm", async () => {
    const refusal = (what: string) =>
      `adminPorts: can't go with ${what}: an admin page opens over the private network of a server OpsCrew creates or your own server; choose such a target, or remove adminPorts`;
    const localhost = {
      provider: "localhost",
      mode: "local-compose",
      arch: "amd64",
      ports: { https: 443, http: 80 },
      image: "registry",
      edge: "caddy",
    };
    expect(issuesOf(await webPlan({ target: localhost }))).toContain(
      refusal("the localhost target"),
    );
    // A Swarm of the user's own, and one in a Portainer.
    const own = { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" };
    expect(issuesOf(await webPlan({ target: own }))).toEqual([]);
    expect(issuesOf(await webPlan({ target: { ...own, swarm: true } }))).toContain(
      refusal("a Docker Swarm"),
    );
    const portainer = {
      provider: "portainer",
      mode: "portainer-stack",
      environmentId: 1,
      arch: "amd64",
      redeploy: "updater",
      web: { mode: "caddy" },
      swarm: true,
    };
    expect(issuesOf(await webPlan({ target: portainer }))).toContain(refusal("a Docker Swarm"));
  });
});

describe("a native game's page", () => {
  const CONSOLE =
    "is the game's console (RCON or Telnet), which takes commands and is no page; remove this page";
  const udp = (port: number) => ({ port, protocol: "udp" });
  const game = { name: "game", protocol: "udp", default: 26900, set: [{ lgsm: "port" }] };
  const page = { name: "web", protocol: "tcp", default: 8080, public: false, set: "derived" };

  it("refuses 7 Days to Die's Telnet port, listed or not", async () => {
    expect(issuesOf(await gamePlan("sdtdserver", { ...PAGE, port: 8081 }))).toEqual([
      `adminPorts.0.port: 8081/tcp ${CONSOLE}`,
    ]);
    // Listed under a name that doesn't say it is the console.
    const console = { ...page, name: "admin", default: 8081 };
    const linuxgsm = { ports: [game, console], portOffset: 10 };
    expect(
      issuesOf(await gamePlan("sdtdserver", { ...PAGE, port: 8091 }, linuxgsm, [udp(26910)])),
    ).toEqual([`adminPorts.0.port: 8091/tcp ${CONSOLE}`]);
  });

  it("refuses a listed port that is written where the game reads its console's port", async () => {
    const console = {
      ...page,
      name: "admin",
      default: 21026,
      set: [
        { file: "storage/starbound_server.config", format: "json", pointer: "/rconServerPort" },
      ],
    };
    const linuxgsm = { ports: [game, console] };
    expect(issuesOf(await gamePlan("sbserver", { ...PAGE, port: 21026 }, linuxgsm))).toEqual([
      `adminPorts.0.port: 21026/tcp ${CONSOLE}`,
    ]);
  });

  it("refuses the port of the agent's RCON", async () => {
    const plan = await gamePlan("cssserver", { ...PAGE, port: 27015 }, {}, [udp(27015)]);
    const agent = {
      enabled: true,
      console: "rcon",
      allowedActions: ["status"],
      rcon: { port: 27015, passwordVar: "RCON_PASSWORD", protocol: "source" },
    };
    expect(issuesOf({ ...plan, gameServer: { ...plan.gameServer, agent } })).toContain(
      `adminPorts.0.port: 27015/tcp ${CONSOLE}`,
    );
  });

  it("refuses Multi Theft Auto's httpport, which its players download from", async () => {
    expect(
      issuesOf(await gamePlan("mtaserver", { ...PAGE, port: 22005 }, {}, [udp(22003)])),
    ).toEqual([
      "adminPorts.0.port: 22005/tcp is Multi Theft Auto's httpport, which its players download the game's files from; list it in app.publicPorts instead, and remove this page",
    ]);
  });

  it("needs a public: false entry in linuxgsm.ports, where the offset moves it (D7)", async () => {
    const moved = (port: number, ports: unknown[]) =>
      gamePlan("sdtdserver", { ...PAGE, port }, { ports, portOffset: 10 }, [udp(26910)]);
    expect(issuesOf(await moved(8090, [game, page]))).toEqual([]);
    const missing =
      "adminPorts.0.port: 8080/tcp is where no port in gameServer.linuxgsm.ports moves to; list the page there with protocol: tcp and public: false, and set this to where it moves";
    expect(issuesOf(await moved(8080, [game, page]))).toEqual([missing]);
    expect(issuesOf(await moved(8080, [game]))).toEqual([missing]);
    const open = await gamePlan(
      "sdtdserver",
      { ...PAGE, port: 8090 },
      { ports: [game, { ...page, public: true }], portOffset: 10 },
      [udp(26910), { port: 8090, protocol: "tcp" }],
    );
    expect(issuesOf(open)).toEqual([
      expect.stringContaining("adminPorts.0.port: 8090/tcp is a public port too"),
    ]);
  });
});

describe("public admin pages (feature 120, wave 2, FR-12008)", () => {
  const ACCESS = {
    hostname: "admin.example.com",
    cloudflareAccess: { allowedEmails: ["ops@example.com"] },
  };
  const CIDRS = {
    hostname: "admin.example.com",
    allowedCidrs: ["203.0.113.10/32", "2001:db8::/32"],
  };

  it("accepts a public page on a web app behind Cloudflare Access or allowedCidrs", async () => {
    const withAccess = DeployPlanSchema.parse(
      await webPlan({
        dns: {
          provider: "cloudflare",
          domain: "shop.example.com",
          zone: "example.com",
          proxied: true,
          www: false,
        },
        security: { httpAllowedFrom: "edge" },
        adminPorts: [{ ...PAGE, public: ACCESS }],
      }),
    );
    expect(hasPublicAdminPorts(withAccess)).toBe(true);
    expect(publicAdminPortsOf(withAccess)).toHaveLength(1);
    expect(cloudflareAccessAdminPortsOf(withAccess)).toHaveLength(1);

    const withCidrs = DeployPlanSchema.parse(
      await webPlan({
        dns: {
          provider: "cloudflare",
          domain: "shop.example.com",
          zone: "example.com",
          proxied: false,
          www: false,
        },
        adminPorts: [{ ...PAGE, public: CIDRS }],
      }),
    );
    expect(hasPublicAdminPorts(withCidrs)).toBe(true);
    expect(cloudflareAccessAdminPortsOf(withCidrs)).toHaveLength(0);
  });

  it("accepts a public page on a native LinuxGSM game with a Cloudflare zone or external zone", async () => {
    const cfGame = DeployPlanSchema.parse({
      ...(await gamePlan("sdtdserver", { ...PAGE, public: ACCESS })),
      dns: { provider: "cloudflare", zone: "example.com", proxied: true, www: false },
      security: { httpAllowedFrom: "edge" },
    });
    expect(hasPublicAdminPorts(cfGame)).toBe(true);
    expect(cloudflareAccessAdminPortsOf(cfGame)).toHaveLength(1);

    const cidrGame = DeployPlanSchema.parse({
      ...(await gamePlan("sdtdserver", { ...PAGE, public: CIDRS })),
      dns: { provider: "none", zone: "example.com", proxied: false, www: false },
    });
    expect(hasPublicAdminPorts(cidrGame)).toBe(true);
    expect(cloudflareAccessAdminPortsOf(cidrGame)).toHaveLength(0);
  });

  it("refuses bare IP, plain HTTP scheme, or port in hostname", async () => {
    for (const bad of [
      "203.0.113.10",
      "http://admin.example.com",
      "https://admin.example.com",
      "admin.example.com:8080",
    ]) {
      expect(
        issuesOf(await webPlan({ adminPorts: [{ ...PAGE, public: { ...CIDRS, hostname: bad } }] })),
        bad,
      ).toEqual([expect.stringContaining("adminPorts.0.public.hostname:")]);
    }
  });

  it("refuses no gate, both gates, HTTP Basic Auth, or empty lists", async () => {
    expect(
      issuesOf(
        await webPlan({ adminPorts: [{ ...PAGE, public: { hostname: "admin.example.com" } }] }),
      ),
    ).toEqual([expect.stringContaining("must set either cloudflareAccess or allowedCidrs")]);

    expect(
      issuesOf(
        await webPlan({
          adminPorts: [{ ...PAGE, public: { ...ACCESS, allowedCidrs: CIDRS.allowedCidrs } }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("choose either cloudflareAccess or allowedCidrs"));

    expect(
      issuesOf(
        await webPlan({
          adminPorts: [
            {
              ...PAGE,
              public: { hostname: "admin.example.com", basicAuth: { username: "admin" } },
            },
          ],
        }),
      ),
    ).toContainEqual(expect.stringContaining("Unrecognized key"));

    expect(
      issuesOf(
        await webPlan({
          adminPorts: [{ ...PAGE, public: { hostname: "admin.example.com", allowedCidrs: [] } }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("adminPorts.0.public.allowedCidrs:"));

    expect(
      issuesOf(
        await webPlan({
          adminPorts: [
            {
              ...PAGE,
              public: { hostname: "admin.example.com", cloudflareAccess: { allowedEmails: [] } },
            },
          ],
        }),
      ),
    ).toContainEqual(
      expect.stringContaining("adminPorts.0.public.cloudflareAccess.allowedEmails:"),
    );
  });

  it.each(["0.0.0.0/0", "::/0", "10.0.0.0/0", "2001:db8::/0"])(
    "refuses wildcard CIDR %s in allowedCidrs",
    async (wildcard) => {
      expect(
        issuesOf(
          await webPlan({
            adminPorts: [
              { ...PAGE, public: { hostname: "admin.example.com", allowedCidrs: [wildcard] } },
            ],
          }),
        ),
      ).toContainEqual(
        `adminPorts.0.public.allowedCidrs.0: ${wildcard} opens the admin page to the whole internet; list only specific IPv4 (/16 to /32) or IPv6 (/32 to /128) CIDR ranges`,
      );
    },
  );

  it("refuses public without a domain in the plan", async () => {
    expect(
      issuesOf(
        await webPlan({
          dns: { provider: "none", proxied: false, www: false },
          adminPorts: [{ ...PAGE, public: CIDRS }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("adminPorts.0.public: requires a domain"));

    expect(issuesOf(await gamePlan("sdtdserver", { ...PAGE, public: CIDRS }))).toContainEqual(
      expect.stringContaining("adminPorts.0.public: requires a domain"),
    );
  });

  it("refuses hostname collisions with the app domain, www., another page, or add-ons", async () => {
    const baseDns = {
      provider: "cloudflare",
      domain: "shop.example.com",
      zone: "example.com",
      proxied: false,
      www: true,
    };
    expect(
      issuesOf(
        await webPlan({
          dns: baseDns,
          adminPorts: [{ ...PAGE, public: { ...CIDRS, hostname: "shop.example.com" } }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("must differ from the app's domain"));

    expect(
      issuesOf(
        await webPlan({
          dns: baseDns,
          adminPorts: [{ ...PAGE, public: { ...CIDRS, hostname: "www.shop.example.com" } }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("must differ from the app's domain"));

    expect(
      issuesOf(
        await webPlan({
          dns: baseDns,
          adminPorts: [
            { ...PAGE, public: CIDRS },
            { name: "other", port: 8081, public: CIDRS },
          ],
        }),
      ),
    ).toContainEqual(expect.stringContaining("already used by the admin page dashboard"));

    const gitea = {
      enabled: true,
      version: "28.4.0",
      hostname: "admin.example.com",
      adminEmail: "ops@example.com",
    };
    expect(
      issuesOf(
        await webPlan({
          dns: baseDns,
          gitea,
          adminPorts: [{ ...PAGE, public: CIDRS }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("must differ from gitea.hostname"));
  });

  it("enforces Cloudflare Access origin-bypass, zone, and Universal SSL rules", async () => {
    // Non-Cloudflare DNS
    expect(
      issuesOf(
        await webPlan({
          dns: { provider: "none", domain: "shop.example.com", proxied: false, www: false },
          adminPorts: [{ ...PAGE, public: ACCESS }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("adminPorts.0.public.cloudflareAccess:"));

    // Cloudflare DNS-only (not proxied)
    expect(
      issuesOf(
        await webPlan({
          dns: {
            provider: "cloudflare",
            domain: "shop.example.com",
            zone: "example.com",
            proxied: false,
            www: false,
          },
          adminPorts: [{ ...PAGE, public: ACCESS }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("adminPorts.0.public.cloudflareAccess:"));

    // Cloudflare proxied with httpAllowedFrom: any (direct IP bypass!)
    expect(
      issuesOf(
        await webPlan({
          dns: {
            provider: "cloudflare",
            domain: "shop.example.com",
            zone: "example.com",
            proxied: true,
            www: false,
          },
          security: { httpAllowedFrom: "any" },
          adminPorts: [{ ...PAGE, public: ACCESS }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("security.httpAllowedFrom:"));

    // Outside dns.zone
    expect(
      issuesOf(
        await webPlan({
          dns: {
            provider: "cloudflare",
            domain: "shop.example.com",
            zone: "example.com",
            proxied: true,
            www: false,
          },
          security: { httpAllowedFrom: "edge" },
          adminPorts: [{ ...PAGE, public: { ...ACCESS, hostname: "admin.other.net" } }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("must be inside example.com"));

    // Deep subdomain not covered by Universal SSL
    expect(
      issuesOf(
        await webPlan({
          dns: {
            provider: "cloudflare",
            domain: "shop.example.com",
            zone: "example.com",
            proxied: true,
            www: false,
          },
          security: { httpAllowedFrom: "edge" },
          adminPorts: [{ ...PAGE, public: { ...ACCESS, hostname: "deep.admin.example.com" } }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("must be one level below example.com"));
  });

  it("refuses allowedCidrs in Cloudflare Tunnel mode or behind a dynamic-IP edge", async () => {
    expect(
      issuesOf(
        await webPlan({
          target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "tunnel" },
          dns: {
            provider: "cloudflare",
            domain: "shop.example.com",
            zone: "example.com",
            proxied: true,
            www: false,
          },
          adminPorts: [{ ...PAGE, public: CIDRS }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("adminPorts.0.public.allowedCidrs:"));

    expect(
      issuesOf(
        await webPlan({
          dns: { provider: "bunny", domain: "shop.example.com", proxied: true, www: false },
          adminPorts: [{ ...PAGE, public: CIDRS }],
        }),
      ),
    ).toContainEqual(expect.stringContaining("adminPorts.0.public.allowedCidrs:"));
  });

  it("accepts cloudflareAccess in Cloudflare Tunnel mode without requiring httpAllowedFrom: edge", async () => {
    const plan = DeployPlanSchema.parse(
      await webPlan({
        target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "tunnel" },
        dns: {
          provider: "cloudflare",
          domain: "shop.example.com",
          zone: "example.com",
          proxied: true,
          www: false,
        },
        adminPorts: [{ ...PAGE, public: ACCESS }],
      }),
    );
    expect(cloudflareAccessAdminPortsOf(plan)).toHaveLength(1);
  });

  it("refuses broad IPv4 (< /16) and IPv6 (< /32) CIDR ranges in allowedCidrs (L4)", async () => {
    const baseDns = {
      provider: "cloudflare" as const,
      domain: "shop.example.com",
      zone: "example.com",
      proxied: false,
      www: false,
    };
    // 0.0.0.0/1 + 128.0.0.0/1 together cover the whole IPv4 internet
    const halfInternet = issuesOf(
      await webPlan({
        dns: baseDns,
        adminPorts: [
          {
            ...PAGE,
            public: { hostname: "admin.example.com", allowedCidrs: ["0.0.0.0/1", "128.0.0.0/1"] },
          },
        ],
      }),
    );
    expect(halfInternet).toContainEqual(
      expect.stringContaining("adminPorts.0.public.allowedCidrs.0: 0.0.0.0/1 is too broad"),
    );
    expect(halfInternet).toContainEqual(
      expect.stringContaining("adminPorts.0.public.allowedCidrs.1: 128.0.0.0/1 is too broad"),
    );

    // IPv4 /8 and /15 refused; /16 accepted
    expect(
      issuesOf(
        await webPlan({
          dns: baseDns,
          adminPorts: [
            {
              ...PAGE,
              public: {
                hostname: "admin.example.com",
                allowedCidrs: ["10.0.0.0/8", "198.50.0.0/15"],
              },
            },
          ],
        }),
      ),
    ).toEqual([
      expect.stringContaining("IPv4 ranges must be /16 or more specific"),
      expect.stringContaining("IPv4 ranges must be /16 or more specific"),
    ]);

    // IPv6 /3 and /31 refused; /32 accepted
    expect(
      issuesOf(
        await webPlan({
          dns: baseDns,
          adminPorts: [
            {
              ...PAGE,
              public: {
                hostname: "admin.example.com",
                allowedCidrs: ["2000::/3", "2001:db8::/31"],
              },
            },
          ],
        }),
      ),
    ).toEqual([
      expect.stringContaining("IPv6 ranges must be /32 or more specific"),
      expect.stringContaining("IPv6 ranges must be /32 or more specific"),
    ]);

    const boundaryOk = DeployPlanSchema.parse(
      await webPlan({
        dns: baseDns,
        adminPorts: [
          {
            ...PAGE,
            public: {
              hostname: "admin.example.com",
              allowedCidrs: [
                "198.51.0.0/16",
                "2001:db8::/32",
                "::ffff:192.0.2.0/120",
                "::ffff:203.0.113.10/128",
              ],
            },
          },
        ],
      }),
    );
    expect(publicAdminPortsOf(boundaryOk)).toHaveLength(1);

    // Round-2 Nit 1: refuse IPv4-mapped IPv6 ranges broader than /112 (including ::ffff:0:0/96).
    for (const bad of [
      "::ffff:0:0/96",
      "::ffff:0.0.0.0/96",
      "0:0:0:0:0:ffff:0:0/96",
      "::ffff:10.0.0.0/104",
      "::FFFF:0:0/111",
    ]) {
      expect(
        issuesOf(
          await webPlan({
            dns: baseDns,
            adminPorts: [
              { ...PAGE, public: { hostname: "admin.example.com", allowedCidrs: [bad] } },
            ],
          }),
        ),
        bad,
      ).toContainEqual(expect.stringContaining("IPv4-mapped IPv6 range broader than IPv4 /16"));
    }
  });

  it("refuses public admin pages in preview environments (L7)", async () => {
    const issues = issuesOf(
      await webPlan({
        environment: {
          name: "preview",
          previews: {
            domain: "preview.example.com",
            max: 3,
            ttlHours: 24,
            cleanup: "on-close",
          },
        },
        dns: {
          provider: "cloudflare",
          zone: "example.com",
          proxied: true,
          www: false,
        },
        security: { httpAllowedFrom: "edge" },
        adminPorts: [{ ...PAGE, public: ACCESS }],
      }),
    );
    expect(issues).toContainEqual(
      expect.stringContaining("adminPorts.0.public: is refused in a preview environment"),
    );
  });

  it("refuses public admin pages with Bunny, Gcore, dnssrv, or home mode (L2)", async () => {
    for (const provider of ["bunny", "gcore", "dnssrv"] as const) {
      const issues = issuesOf(
        await webPlan({
          dns: {
            provider,
            domain: "shop.example.com",
            zone: "example.com",
            proxied: false,
            www: false,
          },
          adminPorts: [{ ...PAGE, public: CIDRS }],
        }),
      );
      expect(issues).toContainEqual(
        expect.stringContaining(`is not supported with dns.provider "${provider}" yet`),
      );
    }

    const homeIssues = issuesOf(
      await webPlan({
        target: {
          provider: "own",
          mode: "vps-compose",
          arch: "amd64",
          access: "public",
          home: { ipv4: true },
        },
        dns: {
          provider: "cloudflare",
          domain: "shop.example.com",
          zone: "example.com",
          proxied: true,
          www: false,
        },
        security: { httpAllowedFrom: "edge" },
        adminPorts: [{ ...PAGE, public: ACCESS }],
      }),
    );
    expect(homeIssues).toContainEqual(
      expect.stringContaining("cannot be used in home mode (target.home)"),
    );
  });

  it("refuses a bare-metal LinuxGSM game server in Cloudflare Tunnel mode (L3)", async () => {
    const plan = await gamePlan("sdtdserver", { ...PAGE, public: ACCESS });
    const issues = issuesOf({
      ...plan,
      target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "tunnel" },
      dns: {
        provider: "cloudflare",
        zone: "example.com",
        proxied: false,
        www: false,
      },
    });
    expect(issues).toContainEqual(
      expect.stringContaining(
        "adminPorts.0.public: cannot be used on a bare-metal LinuxGSM game server in Cloudflare Tunnel mode",
      ),
    );
  });
});
