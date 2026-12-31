import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import type { z } from "zod";
import {
  type ArtifactError,
  CLOUD_TARGET_PROVIDER_IDS,
  DeclaredAppSchema,
  DeployPlanSchema,
  formatPublicPort,
  hasMailPublicPorts,
  MAX_PUBLIC_PORTS,
  MAX_SHARED_PORTS,
  PublicPortSchema,
  PublicPortsSchema,
  parseArtifact,
  publicPortsOf,
  rendersServerFirewall,
  serializeArtifact,
  serverPublicPortsOf,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = (name: string) => readFile(new URL(name, FIXTURES), "utf8");

function issuesOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message })) ?? [];
}

describe("PublicPortSchema & PublicPortsSchema (FR-6701, FR-6702)", () => {
  it("accepts valid TCP/UDP ports, same port on both protocols, optional containerPort and purpose", () => {
    const parsed = PublicPortsSchema.parse([
      { port: 25, protocol: "tcp", containerPort: 2525, purpose: "SMTP inbound" },
      { port: 27015, protocol: "tcp", purpose: "Game query" },
      { port: 27015, protocol: "udp", purpose: "Game traffic" },
    ]);
    expect(parsed).toEqual([
      { port: 25, protocol: "tcp", containerPort: 2525, purpose: "SMTP inbound" },
      { port: 27015, protocol: "tcp", purpose: "Game query" },
      { port: 27015, protocol: "udp", purpose: "Game traffic" },
    ]);
  });

  it("refuses reserved host SSH and web-edge ports (22/tcp, 80/tcp, 443/tcp, 443/udp)", () => {
    for (const bad of [
      { port: 22, protocol: "tcp" },
      { port: 80, protocol: "tcp" },
      { port: 443, protocol: "tcp" },
      { port: 443, protocol: "udp" },
    ] as const) {
      const issues = issuesOf(PublicPortSchema.safeParse(bad));
      expect(issues).toEqual([
        expect.objectContaining({ path: "port", message: expect.stringContaining("reserved") }),
      ]);
    }
    // 22/udp and 80/udp are not reserved for SSH or HTTP/3.
    expect(PublicPortSchema.safeParse({ port: 22, protocol: "udp" }).success).toBe(true);
    expect(PublicPortSchema.safeParse({ port: 80, protocol: "udp" }).success).toBe(true);
  });

  it("refuses duplicate (port, protocol) pairs, empty arrays, and >32 entries", () => {
    expect(issuesOf(PublicPortsSchema.safeParse([]))).toEqual([
      expect.objectContaining({ message: expect.stringContaining("at least one") }),
    ]);
    expect(
      issuesOf(
        PublicPortsSchema.safeParse([
          { port: 25565, protocol: "tcp" },
          { port: 25565, protocol: "tcp" },
        ]),
      ),
    ).toEqual([
      expect.objectContaining({
        path: "1.port",
        message: expect.stringContaining("duplicate public port 25565/tcp"),
      }),
    ]);
    const tooMany = Array.from({ length: MAX_PUBLIC_PORTS + 1 }, (_, i) => ({
      port: 20000 + i,
      protocol: "udp" as const,
    }));
    expect(issuesOf(PublicPortsSchema.safeParse(tooMany))).toEqual([
      expect.objectContaining({ message: expect.stringContaining(`at most ${MAX_PUBLIC_PORTS}`) }),
    ]);
  });

  it("refuses blank or multi-line purpose strings and unknown keys", () => {
    expect(PublicPortSchema.safeParse({ port: 587, protocol: "tcp", purpose: "   " }).success).toBe(
      false,
    );
    expect(
      PublicPortSchema.safeParse({ port: 587, protocol: "tcp", purpose: "line1\nline2" }).success,
    ).toBe(false);
    expect(PublicPortSchema.safeParse({ port: 587, protocol: "tcp", extra: true }).success).toBe(
      false,
    );
  });

  it("helpers report ports, mail port detection, and concise formatting (FR-6704)", () => {
    expect(publicPortsOf({ app: {} })).toEqual([]);
    expect(hasMailPublicPorts({ app: {} })).toBe(false);
    expect(hasMailPublicPorts({ app: { publicPorts: [{ port: 27015, protocol: "udp" }] } })).toBe(
      false,
    );
    expect(hasMailPublicPorts({ app: { publicPorts: [{ port: 25, protocol: "udp" }] } })).toBe(
      false,
    );
    expect(hasMailPublicPorts({ app: { publicPorts: [{ port: 465, protocol: "tcp" }] } })).toBe(
      true,
    );
    expect(formatPublicPort({ port: 25, protocol: "tcp" })).toBe("25/tcp");
    expect(formatPublicPort({ port: 25, protocol: "tcp", containerPort: 25 })).toBe("25/tcp");
    expect(formatPublicPort({ port: 25, protocol: "tcp", containerPort: 2525 })).toBe(
      "25->2525/tcp",
    );
  });
});

describe("DeployPlan app.publicPorts rules (FR-6702, FR-6703)", () => {
  async function webPlan() {
    return parseArtifact("plan", await fixture("plan.yaml"), "plan.yaml");
  }

  async function noWebPlan() {
    return parseArtifact("plan", await fixture("plan-no-web.yaml"), "plan-no-web.yaml");
  }

  it("accepts publicPorts on a created cloud server with recreate (both web and no-web apps)", async () => {
    const web = await webPlan();
    const mailPlan = DeployPlanSchema.parse({
      ...web,
      app: {
        ...web.app,
        publicPorts: [
          { port: 25, protocol: "tcp", purpose: "SMTP" },
          { port: 465, protocol: "tcp", purpose: "SMTPS" },
          { port: 993, protocol: "tcp", purpose: "IMAPS" },
        ],
      },
      deploy: { ...web.deploy, strategy: "recreate" },
    });
    expect(publicPortsOf(mailPlan)).toHaveLength(3);
    expect(hasMailPublicPorts(mailPlan)).toBe(true);
    expect(parseArtifact("plan", serializeArtifact("plan", mailPlan), "plan.yaml")).toEqual(
      mailPlan,
    );

    const noWeb = await noWebPlan();
    const gamePlan = DeployPlanSchema.parse({
      ...noWeb,
      app: {
        ...noWeb.app,
        publicPorts: [{ port: 27015, protocol: "udp", purpose: "CS2 gameplay" }],
      },
    });
    expect(publicPortsOf(gamePlan)).toEqual([
      { port: 27015, protocol: "udp", purpose: "CS2 gameplay" },
    ]);
  });

  it("accepts publicPorts on an own server with access: public and no home", async () => {
    const noWeb = await noWebPlan();
    const ownPublic = DeployPlanSchema.safeParse({
      ...noWeb,
      app: { ...noWeb.app, publicPorts: [{ port: 25565, protocol: "tcp" }] },
      target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
      cost: {
        monthly: { amount: 0, currency: "EUR" },
        breakdown: [],
        pricesIncludeVat: false,
        source: "static",
        asOf: "2026-12-06T10:00:00.000Z",
      },
    });
    expect(ownPublic.error?.issues ?? []).toEqual([]);
  });

  it("refuses rolling deploy strategy when app.publicPorts is set", async () => {
    const web = await webPlan();
    const issues = issuesOf(
      DeployPlanSchema.safeParse({
        ...web,
        app: { ...web.app, publicPorts: [{ port: 25, protocol: "tcp" }] },
        deploy: { ...web.deploy, strategy: "rolling" },
      }),
    );
    expect(issues).toEqual([
      expect.objectContaining({
        path: "deploy.strategy",
        message: expect.stringContaining('"recreate"'),
      }),
    ]);
  });

  it("refuses unsupported targets (own tunnel, own home, portainer, localhost, serverless)", async () => {
    const web = await webPlan();
    const base = {
      ...web,
      app: { ...web.app, publicPorts: [{ port: 25565, protocol: "tcp" as const }] },
      deploy: { ...web.deploy, strategy: "recreate" as const },
      cost: {
        monthly: { amount: 0, currency: "EUR" as const },
        breakdown: [],
        pricesIncludeVat: false,
        source: "static" as const,
        asOf: "2026-12-06T10:00:00.000Z",
      },
    };

    const tunnel = issuesOf(
      DeployPlanSchema.safeParse({
        ...base,
        target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "tunnel" },
      }),
    );
    expect(tunnel.some((i) => i.path === "target.access")).toBe(true);

    const localhost = issuesOf(
      DeployPlanSchema.safeParse({
        ...base,
        dns: { provider: "none", proxied: false },
        target: {
          provider: "localhost",
          mode: "local-compose",
          arch: "amd64",
          ports: { https: 443, http: 80 },
          image: "local-build",
          edge: "caddy",
        },
      }),
    );
    expect(localhost.some((i) => i.path === "target.provider")).toBe(true);

    const portainer = issuesOf(
      DeployPlanSchema.safeParse({
        ...base,
        target: {
          provider: "portainer",
          mode: "portainer-stack",
          environmentId: 2,
          arch: "amd64",
          redeploy: "updater",
          web: { mode: "caddy" },
        },
      }),
    );
    expect(portainer.some((i) => i.path === "target.provider")).toBe(true);
  });

  it("accepts publishMode (host | ingress) and publicPorts on Own Swarm and Portainer Swarm, refusing publishMode on non-Swarm targets (FR-11321)", async () => {
    const web = await webPlan();
    const zeroCost = {
      monthly: { amount: 0, currency: "EUR" as const },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static" as const,
      asOf: "2026-12-06T10:00:00.000Z",
    };
    const ownSwarm = {
      provider: "own" as const,
      mode: "vps-compose" as const,
      arch: "amd64" as const,
      access: "public" as const,
      swarm: true as const,
    };
    const portainerSwarm = {
      provider: "portainer" as const,
      mode: "portainer-stack" as const,
      environmentId: 2,
      arch: "amd64" as const,
      redeploy: "updater" as const,
      web: { mode: "proxy" as const, port: 8080 },
      swarm: true as const,
    };

    for (const target of [ownSwarm, portainerSwarm]) {
      const ok = DeployPlanSchema.safeParse({
        ...web,
        cost: zeroCost,
        target,
        app: {
          ...web.app,
          publicPorts: [
            { port: 25565, protocol: "tcp", publishMode: "host", purpose: "Game" },
            { port: 25565, protocol: "udp", publishMode: "ingress", purpose: "Query" },
          ],
        },
        deploy: { ...web.deploy, strategy: "rolling" },
      });
      expect(ok.error?.issues ?? []).toEqual([]);

      // Companion publicPorts with publishMode also accepted on Swarm targets.
      const withCompanion = DeployPlanSchema.safeParse({
        ...web,
        cost: zeroCost,
        target,
        companions: [
          {
            name: "relay",
            image: {
              repository: "ghcr.io/acme/relay",
              tag: "v1",
              digest: `sha256:${"a".repeat(64)}`,
            },
            memoryMb: 256,
            publicPorts: [{ port: 9000, protocol: "udp", publishMode: "host" }],
          },
        ],
        deploy: { ...web.deploy, strategy: "rolling" },
      });
      expect(withCompanion.error?.issues ?? []).toEqual([]);
    }

    // Non-Swarm cloud server refuses publishMode on app.publicPorts and companions[].publicPorts.
    const nonSwarmApp = issuesOf(
      DeployPlanSchema.safeParse({
        ...web,
        app: {
          ...web.app,
          publicPorts: [{ port: 25565, protocol: "tcp", publishMode: "host" }],
        },
        deploy: { ...web.deploy, strategy: "recreate" },
      }),
    );
    expect(nonSwarmApp).toEqual([
      expect.objectContaining({
        path: "app.publicPorts.0.publishMode",
        message: expect.stringContaining("target.swarm"),
      }),
    ]);

    const nonSwarmCompanion = issuesOf(
      DeployPlanSchema.safeParse({
        ...web,
        companions: [
          {
            name: "relay",
            image: {
              repository: "ghcr.io/acme/relay",
              tag: "v1",
              digest: `sha256:${"a".repeat(64)}`,
            },
            memoryMb: 256,
            publicPorts: [{ port: 9000, protocol: "udp", publishMode: "ingress" }],
          },
        ],
        deploy: { ...web.deploy, strategy: "recreate" },
      }),
    );
    expect(nonSwarmCompanion).toEqual([
      expect.objectContaining({
        path: "companions.0.publicPorts.0.publishMode",
        message: expect.stringContaining("target.swarm"),
      }),
    ]);
  });

  it("accepts containerized gameServer on Swarm targets while refusing linuxgsm and gameServer.agent (FR-11323)", async () => {
    const noWeb = await noWebPlan();
    const zeroCost = {
      monthly: { amount: 0, currency: "EUR" as const },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static" as const,
      asOf: "2026-12-06T10:00:00.000Z",
    };
    const ownSwarm = {
      provider: "own" as const,
      mode: "vps-compose" as const,
      arch: "amd64" as const,
      access: "public" as const,
      swarm: true as const,
    };
    const portainerSwarm = {
      provider: "portainer" as const,
      mode: "portainer-stack" as const,
      environmentId: 2,
      arch: "amd64" as const,
      redeploy: "updater" as const,
      web: { mode: "proxy" as const, port: 8080 },
      swarm: true as const,
    };

    for (const target of [ownSwarm, portainerSwarm]) {
      const dockerGame = DeployPlanSchema.safeParse({
        ...noWeb,
        cost: zeroCost,
        target,
        app: {
          ...noWeb.app,
          publicPorts: [{ port: 25565, protocol: "tcp", publishMode: "host" }],
        },
        gameServer: { runtime: "docker" },
      });
      expect(dockerGame.error?.issues ?? []).toEqual([]);

      const linuxgsmGame = issuesOf(
        DeployPlanSchema.safeParse({
          ...noWeb,
          cost: zeroCost,
          target,
          gameServer: {
            runtime: "linuxgsm",
            linuxgsm: { serverScript: "mcserver" },
          },
        }),
      );
      expect(linuxgsmGame).toEqual([
        expect.objectContaining({
          path: "gameServer.runtime",
          message: expect.stringContaining("Docker Swarm"),
        }),
      ]);

      const agentGame = issuesOf(
        DeployPlanSchema.safeParse({
          ...noWeb,
          cost: zeroCost,
          target,
          gameServer: {
            runtime: "docker",
            agent: {
              enabled: true,
              allowedActions: ["status", "restart"],
            },
          },
        }),
      );
      expect(agentGame).toEqual([
        expect.objectContaining({
          path: "gameServer.agent",
          message: expect.stringContaining("Docker Swarm"),
        }),
      ]);

      // L1: refuse explicit publishMode: "ingress" on a gameServer (app and companions).
      const ingressGame = issuesOf(
        DeployPlanSchema.safeParse({
          ...noWeb,
          cost: zeroCost,
          target,
          app: {
            ...noWeb.app,
            publicPorts: [{ port: 25565, protocol: "tcp", publishMode: "ingress" }],
          },
          gameServer: { runtime: "docker" },
        }),
      );
      expect(ingressGame).toEqual([
        expect.objectContaining({
          path: "app.publicPorts.0.publishMode",
          message: expect.stringContaining('cannot be "ingress" for a game server'),
        }),
      ]);
    }

    // L4: Portainer Swarm proxy-mode target.web.port collides with TCP publicPorts (not UDP) of an
    // app with a web process. Without one nothing publishes target.web.port, so the port is free.
    const web = await webPlan();
    const onProxyPort = (plan: typeof web, protocol: "tcp" | "udp", companion: boolean) => {
      const publicPorts = [{ port: 8080, protocol }];
      return (
        DeployPlanSchema.safeParse({
          ...plan,
          cost: zeroCost,
          target: portainerSwarm,
          ...(companion
            ? {
                companions: [
                  {
                    name: "relay",
                    image: {
                      repository: "ghcr.io/acme/relay",
                      tag: "v1",
                      digest: `sha256:${"a".repeat(64)}`,
                    },
                    memoryMb: 256,
                    publicPorts,
                  },
                ],
              }
            : { app: { ...plan.app, publicPorts } }),
          deploy: {
            ...plan.deploy,
            strategy: plan.app.port === undefined ? "recreate" : "rolling",
          },
        }).error?.issues ?? []
      ).map(({ path, message }) => ({ path: path.join("."), message }));
    };
    for (const companion of [false, true]) {
      expect(onProxyPort(web, "tcp", companion)).toEqual([
        expect.objectContaining({
          path: companion ? "companions.0.publicPorts.0.port" : "app.publicPorts.0.port",
          message: expect.stringContaining("target.web.port"),
        }),
      ]);
      expect(onProxyPort(web, "udp", companion)).toEqual([]);
      expect(onProxyPort(noWeb, "tcp", companion)).toEqual([]);
    }
  });

  it("refuses scaling and app.servers when app.publicPorts is set", async () => {
    const web = await webPlan();
    const withScaling = issuesOf(
      DeployPlanSchema.safeParse({
        ...web,
        app: { ...web.app, publicPorts: [{ port: 25565, protocol: "tcp" }] },
        deploy: { ...web.deploy, strategy: "recreate" },
        scaling: { canary: { enabled: true } },
      }),
    );
    expect(withScaling.some((i) => i.path === "scaling")).toBe(true);
  });

  it("refuses collisions with WireGuard UDP port and Gitea SSH TCP port", async () => {
    const web = await webPlan();
    const wgKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    const wgCollision = issuesOf(
      DeployPlanSchema.safeParse({
        ...web,
        app: { ...web.app, publicPorts: [{ port: 51820, protocol: "udp" }] },
        deploy: { ...web.deploy, strategy: "recreate" },
        network: {
          range: "10.200.0.0/24",
          members: [{ name: "app", address: "10.200.0.1", port: 51820, publicKey: wgKey }],
        },
      }),
    );
    expect(wgCollision.some((i) => i.path === "app.publicPorts.0.port")).toBe(true);

    const giteaCollision = issuesOf(
      DeployPlanSchema.safeParse({
        ...web,
        app: { ...web.app, publicPorts: [{ port: 2222, protocol: "tcp" }] },
        deploy: { ...web.deploy, strategy: "recreate" },
        gitea: {
          enabled: true,
          version: "28.4.0",
          hostname: "git.example.com",
          adminEmail: "ops@example.com",
          ssh: { enabled: true, port: 2222 },
        },
      }),
    );
    expect(giteaCollision.some((i) => i.path === "app.publicPorts.0.port")).toBe(true);
  });

  it("takes app.publicPortsIpv6 only beside a public port", async () => {
    const app = (extra: object) => ({ schemaVersion: 1, app: { port: 8080, ...extra } });
    const ports = [{ port: 25, protocol: "tcp" }];
    expect(
      DeclaredAppSchema.parse(app({ publicPorts: ports, publicPortsIpv6: true })).app
        ?.publicPortsIpv6,
    ).toBe(true);
    // Leaving it out is the one way to turn it off.
    expect(DeclaredAppSchema.safeParse(app({ publicPortsIpv6: false })).success).toBe(false);

    const plan = parse(await fixture("plan.yaml"));
    const issues = (extra: object, rest: object = {}) =>
      DeployPlanSchema.safeParse({
        ...plan,
        ...rest,
        app: { ...plan.app, ...extra },
        deploy: { ...plan.deploy, strategy: "recreate" },
      })
        .error?.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .filter((issue) => issue.startsWith("app.publicPortsIpv6")) ?? [];
    expect(issues({ publicPorts: ports, publicPortsIpv6: true })).toEqual([]);
    expect(issues({ publicPortsIpv6: true })).toEqual([
      "app.publicPortsIpv6: needs a port in app.publicPorts or companions[].publicPorts; add one, or remove it",
    ]);
    const swarm = {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    };
    expect(issues({ publicPorts: ports, publicPortsIpv6: true }, { target: swarm })).toEqual([
      "app.publicPortsIpv6: does nothing here: a Docker Swarm (target.swarm) publishes ports through its own networks; remove it",
    ]);
  });

  it("DeclaredAppSchema accepts valid app.publicPorts and refuses reserved/duplicate ports", () => {
    const ok = DeclaredAppSchema.parse({
      schemaVersion: 1,
      app: {
        port: 8080,
        healthPath: "/healthz/live",
        publicPorts: [
          { port: 25, protocol: "tcp", purpose: "SMTP" },
          { port: 465, protocol: "tcp", purpose: "SMTPS" },
        ],
      },
    });
    expect(ok.app?.publicPorts).toHaveLength(2);

    expect(
      DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        app: {
          healthCheck: { kind: "process" },
          publicPorts: [{ port: 22, protocol: "tcp" }],
        },
      }).success,
    ).toBe(false);
  });
});

describe("target.sharedPorts and serverPublicPortsOf (feature 094, FR-9406 and FR-9407)", () => {
  const shared = (port: number, protocol: "tcp" | "udp" = "udp", app = "second-game") => ({
    app,
    port,
    protocol,
  });

  /** The no-web game's plan on a server OpsCrew created, with its 27015/udp and `sharedPorts`. */
  async function cloudPlan(sharedPorts: unknown[]) {
    const noWeb = parseArtifact("plan", await fixture("plan-no-web.yaml"), "plan-no-web.yaml");
    return {
      ...noWeb,
      app: { ...noWeb.app, publicPorts: [{ port: 27015, protocol: "udp" }] },
      target: { ...noWeb.target, sharedPorts },
    };
  }

  it("returns the app's, the companions' and sharedPorts' ports, in that order", async () => {
    expect(
      serverPublicPortsOf({
        app: { publicPorts: [{ port: 27015, protocol: "udp", purpose: "Game traffic" }] },
        companions: [
          { enabled: true, publicPorts: [{ port: 25, protocol: "tcp" }] },
          { enabled: false, publicPorts: [{ port: 26, protocol: "tcp" }] },
        ],
        target: { provider: "hetzner", sharedPorts: [shared(2466), shared(2467)] },
      }),
    ).toEqual([
      { port: 27015, protocol: "udp", purpose: "Game traffic" },
      { port: 25, protocol: "tcp" },
      { port: 2466, protocol: "udp" },
      { port: 2467, protocol: "udp" },
    ]);
    expect(serverPublicPortsOf({ app: {}, target: { provider: "own" } })).toEqual([]);
    const plan = DeployPlanSchema.parse(await cloudPlan([shared(2466), shared(2467)]));
    expect(plan.target).toMatchObject({ sharedPorts: [shared(2466), shared(2467)] });
    expect(serverPublicPortsOf(plan)).toEqual([
      { port: 27015, protocol: "udp" },
      { port: 2466, protocol: "udp" },
      { port: 2467, protocol: "udp" },
    ]);
  });

  it("says OpsCrew renders the firewall from them for every cloud provider's server, also one without a cloud firewall", () => {
    expect(CLOUD_TARGET_PROVIDER_IDS).toEqual(expect.arrayContaining(["kamatera", "upcloud"]));
    for (const provider of CLOUD_TARGET_PROVIDER_IDS) {
      expect(rendersServerFirewall({ provider })).toBe(true);
    }
    for (const provider of ["own", "portainer", "localhost", "hosting", "aws", "github-pages"]) {
      expect(rendersServerFirewall({ provider })).toBe(false);
    }
  });

  it("refuses sharedPorts on an own target", async () => {
    const noWeb = parse(await fixture("plan-no-web.yaml"));
    const own = { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" };
    const text = stringify({ ...noWeb, target: { ...own, sharedPorts: [shared(2466)] } });
    let issues: unknown[] = [];
    try {
      parseArtifact("plan", text, "plan.yaml");
    } catch (error) {
      issues = (error as ArtifactError).issues;
    }
    expect(issues).toEqual([
      {
        path: "target.sharedPorts",
        message: "is not a known field (check the spelling or remove it)",
      },
    ]);
  });

  it(`refuses more than ${MAX_SHARED_PORTS} entries`, async () => {
    const tooMany = Array.from({ length: MAX_SHARED_PORTS + 1 }, (_, i) => shared(30000 + i));
    expect(issuesOf(DeployPlanSchema.safeParse(await cloudPlan(tooMany)))).toEqual([
      {
        path: "target.sharedPorts",
        message:
          "may list at most 128 ports; the server's firewalls open no more for the other apps",
      },
    ]);
  });

  it("refuses a duplicate", async () => {
    const twice = [shared(2466), shared(2466, "udp", "third-game")];
    expect(issuesOf(DeployPlanSchema.safeParse(await cloudPlan(twice)))).toEqual([
      {
        path: "target.sharedPorts.1.port",
        message:
          "repeats 2466/udp; list each port and protocol once, as two apps can't share a port",
      },
    ]);
  });

  it("refuses one of the plan's own ports, 22/tcp, 80/tcp, 443/tcp and 443/udp", async () => {
    expect(issuesOf(DeployPlanSchema.safeParse(await cloudPlan([shared(27015)])))).toEqual([
      {
        path: "target.sharedPorts.0",
        message:
          "is 27015/udp, this app's own public port too, and two apps can't share a port; move second-game or this app to another port, then remove this entry",
      },
    ]);
    for (const [port, protocol, use] of [
      [22, "tcp", "host SSH administration"],
      [80, "tcp", "OpsCrew's web edge"],
      [443, "tcp", "OpsCrew's web edge"],
      [443, "udp", "OpsCrew's web edge"],
    ] as const) {
      const plan = await cloudPlan([shared(port, protocol)]);
      expect(issuesOf(DeployPlanSchema.safeParse(plan))).toEqual([
        {
          path: "target.sharedPorts.0.port",
          message: `${port}/${protocol} is reserved for ${use}, which the server opens on its own; remove this entry`,
        },
      ]);
    }
    // 22/udp and 80/udp are neither SSH nor the web edge.
    const udp = await cloudPlan([shared(22), shared(80)]);
    expect(DeployPlanSchema.safeParse(udp).error?.issues ?? []).toEqual([]);
  });
});

describe("target.sharedWeb (feature 108, FR-10804)", () => {
  /** The plan of an app without a website on a server OpsCrew created, with `target` changes. */
  async function noWeb(target: Record<string, unknown>, changes: Record<string, unknown> = {}) {
    const plan = parseArtifact("plan", await fixture("plan-no-web.yaml"), "plan-no-web.yaml");
    return { ...plan, ...changes, target: { ...plan.target, ...target } };
  }

  it("takes cloudflare for every provider OpsCrew creates servers at, and leaves it out when absent", async () => {
    for (const provider of CLOUD_TARGET_PROVIDER_IDS) {
      const parsed = DeployPlanSchema.safeParse(
        await noWeb({ provider, backups: false, sharedWeb: "cloudflare" }),
      );
      expect(parsed.error?.issues ?? [], provider).toEqual([]);
      expect(parsed.data?.target, provider).toMatchObject({ sharedWeb: "cloudflare" });
    }
    expect(DeployPlanSchema.parse(await noWeb({})).target).not.toHaveProperty("sharedWeb");
  });

  it("takes no other value", async () => {
    for (const sharedWeb of ["any", "edge", true, null]) {
      const [issue, ...more] = issuesOf(DeployPlanSchema.safeParse(await noWeb({ sharedWeb })));
      expect(issue?.path).toBe("target.sharedWeb");
      expect(more).toEqual([]);
    }
  });

  it("refuses it on the plan of an app that serves the web, whose own setting decides", async () => {
    const plan = await noWeb({ sharedWeb: "cloudflare" });
    const { healthCheck: _none, ...app } = plan.app;
    const web = { ...plan, app: { ...app, port: 3000, healthPath: "/health" } };
    expect(issuesOf(DeployPlanSchema.safeParse(web))).toEqual([
      {
        path: "target.sharedWeb",
        message:
          "is only for an app without a website: this app serves the web, so its own dns.proxied decides which addresses reach ports 80 and 443; remove target.sharedWeb",
      },
    ]);
  });

  it("takes it for a native game, which has no website whatever its port says", async () => {
    const plan = await noWeb({ sharedWeb: "cloudflare" });
    const { healthCheck: _none, ...app } = plan.app;
    const game = {
      ...plan,
      app: { ...app, port: 3000, healthPath: "/health" },
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "vhserver" } },
    };
    expect(DeployPlanSchema.safeParse(game).error?.issues ?? []).toEqual([]);
  });

  it("refuses it on the user's own server and on an extra server", async () => {
    const plan = await noWeb({});
    const own = { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" };
    const target = { ...own, sharedWeb: "cloudflare" };
    expect(DeployPlanSchema.safeParse({ ...plan, target }).success).toBe(false);
    const { edge: _edge, ...cloud } = plan.target as Record<string, unknown>;
    const servers = [{ name: "data", target: { ...cloud, sharedWeb: "cloudflare" } }];
    const refused = DeployPlanSchema.safeParse({ ...plan, servers });
    expect(JSON.stringify(refused.error?.issues)).toContain("sharedWeb");
  });
});
