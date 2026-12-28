import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  type AdminPort,
  adminPortsOf,
  DeclaredAppSchema,
  DeployPlanSchema,
  isNativeGamePage,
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
