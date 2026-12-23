import { ALLOY_HTTP_PORT, BESZEL_AGENT_PORT, type HostFacts } from "@opscrew/connector-ssh-host";
import { BESZEL_PORT, PORTAINER_PORT, TUNNEL_ORIGIN_PORT } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  GameServerSchema,
  LinuxGsmPortsSchema,
  WIREGUARD_FIRST_PORT,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createdServerFacts, secondAppRecord, testPlan } from "../testing";
import {
  installedPortOffset,
  type OwnPlanPorts,
  pickGamePortOffset,
  type TakenPorts,
  takenPorts,
} from "./game-ports";

/** Valheim's ports (plan.md D2): the game port, and the query port the game derives from it. */
const valheim = LinuxGsmPortsSchema.parse([
  { name: "game", protocol: "udp", default: 2456, set: [{ lgsm: "port" }] },
  { name: "query", protocol: "udp", default: 2457, set: "derived" },
]);

/** Arma Reforger's ports (plan.md D2), with RCON on the loopback address only. */
const reforger = LinuxGsmPortsSchema.parse([
  {
    name: "game",
    protocol: "udp",
    default: 2001,
    set: [{ file: "armarserver_config.json", format: "json", pointer: "/bindPort" }],
  },
  {
    name: "query",
    protocol: "udp",
    default: 17777,
    set: [{ file: "armarserver_config.json", format: "json", pointer: "/a2s/port" }],
  },
  { name: "rcon", protocol: "udp", default: 19999, public: false, set: "derived" },
]);

const taken = (entries: Record<string, string>): TakenPorts => new Map(Object.entries(entries));

/** A server OpsCrew created, with nothing on it but SSH, and `more` of its facts. */
function facts(more: Partial<HostFacts> = {}): HostFacts {
  return { ...createdServerFacts(), ...more };
}

const ADDON = {
  installed: true,
  composeSha256: null,
  running: true,
  secretFile: false,
  dataVolume: false,
  tunnelId: null,
};

describe("pickGamePortOffset", () => {
  it("keeps the defaults when they are free", () => {
    expect(pickGamePortOffset(valheim, taken({}))).toEqual({ offset: 0 });
    // Ports the game doesn't use don't move it.
    expect(pickGamePortOffset(valheim, taken({ "2456/tcp": "SSH" }))).toEqual({ offset: 0 });
  });

  it("moves Valheim's two ports by 10 when 2456/udp is held", () => {
    expect(pickGamePortOffset(valheim, taken({ "2456/udp": 'the app "first"' }))).toEqual({
      offset: 10,
    });
    // The derived query port counts as much as the game port.
    expect(pickGamePortOffset(valheim, taken({ "2457/udp": "java" }))).toEqual({ offset: 10 });
    // The smallest multiple of 10 that frees both.
    const held = taken({ "2456/udp": "a", "2467/udp": "b", "2477/udp": "c" });
    expect(pickGamePortOffset(valheim, held)).toEqual({ offset: 30 });
  });

  it("moves the offset for a held port the game only uses on the loopback address", () => {
    expect(pickGamePortOffset(reforger, taken({ "19999/udp": "java" }))).toEqual({ offset: 10 });
  });

  it("keeps an installed game's offset while its ports are free, even when a smaller one is", () => {
    expect(pickGamePortOffset(valheim, taken({}), 10)).toEqual({ offset: 10 });
    expect(pickGamePortOffset(valheim, taken({ "2476/udp": "java" }), 10)).toEqual({ offset: 10 });
  });

  it("refuses an installed game whose port is now held, naming the holder", () => {
    const result = pickGamePortOffset(valheim, taken({ "2467/udp": 'the app "inventory"' }), 10);
    expect(result).toEqual({
      refused: expect.stringContaining('2467/udp is held by the app "inventory"'),
    });
    if (!("refused" in result)) throw new Error("expected a refusal");
    expect(result.refused).toContain("portOffset 10");
    expect(result.refused).toContain("2466/udp and 2467/udp");
  });

  it("refuses when no offset up to 1000 frees every port, naming every holder", () => {
    const all: Record<string, string> = {};
    for (let offset = 0; offset <= 1000; offset += 10) {
      all[`${2456 + offset}/udp`] = offset % 20 === 0 ? 'the app "first"' : "the program java";
    }
    const result = pickGamePortOffset(valheim, taken(all));
    if (!("refused" in result)) throw new Error("expected a refusal");
    expect(result.refused).toContain("No portOffset from 0 to 1000");
    expect(result.refused).toContain('the app "first" and the program java');
  });

  it("skips an offset that would move a port over 65535", () => {
    const high = LinuxGsmPortsSchema.parse([
      { name: "game", protocol: "udp", default: 65530, set: [{ lgsm: "port" }] },
    ]);
    const result = pickGamePortOffset(high, taken({ "65530/udp": "the program java" }));
    if (!("refused" in result)) throw new Error("expected a refusal");
    expect(result.refused).toContain("the program java");
  });
});

describe("installedPortOffset", () => {
  const listens = (app: string, ...ports: string[]): Pick<HostFacts, "listeners"> => ({
    listeners: ports.map((spec) => {
      const [port, proto] = spec.split("/");
      return {
        proto: proto as "tcp" | "udp",
        address: "0.0.0.0",
        port: Number(port),
        process: "game",
        linuxGsmApp: app,
      };
    }),
  });
  const record = (...publicPorts: string[]) => [
    { ...secondAppRecord({ app: "world2" }), publicPorts },
  ];

  it("takes the offset where the game listens on every port OpsCrew writes, derived ones or not", () => {
    const all = listens("world2", "2466/udp", "2467/udp", "40123/udp");
    expect(installedPortOffset(valheim, all, [], "world2")).toEqual({ offset: 10 });
    const game = listens("world2", "2466/udp");
    expect(installedPortOffset(valheim, game, [], "world2")).toEqual({ offset: 10 });
    const written = listens("world2", "2011/udp", "17787/udp");
    expect(installedPortOffset(reforger, written, [], "world2")).toEqual({ offset: 10 });
  });

  it("takes no offset from a part of the ports OpsCrew writes, but the record's (R5)", () => {
    const query = listens("world2", "2457/udp");
    expect(installedPortOffset(valheim, query, [], "world2")).toEqual({ unknown: ["2457/udp"] });
    expect(installedPortOffset(valheim, query, record("2456/udp", "2457/udp"), "world2")).toEqual({
      offset: 0,
    });
    const rcon = listens("world2", "2011/udp", "20009/udp");
    expect(installedPortOffset(reforger, rcon, [], "world2")).toEqual({
      unknown: ["20009/udp", "2011/udp"],
    });
  });

  it("never takes a game its owner moved by one for one on its own ports (R5)", () => {
    // Valheim set up by v0.2.17 on 2457 and 2458: 2457 is also the query port's default.
    const moved = listens("world2", "2457/udp", "2458/udp");
    for (const records of [[], record("2457/udp", "2458/udp")]) {
      expect(installedPortOffset(valheim, moved, records, "world2")).toEqual({
        unknown: ["2457/udp", "2458/udp"],
      });
    }
  });

  it("goes by what it listens on before its record, which may list the ports of a wrong plan", () => {
    const now = listens("world2", "2466/udp", "2467/udp");
    expect(installedPortOffset(valheim, now, record("2456/udp", "2457/udp"), "world2")).toEqual({
      offset: 10,
    });
  });

  it("takes the offset of its record while it is stopped, never another app's", () => {
    const other = listens("shop", "2456/udp", "2457/udp");
    expect(installedPortOffset(valheim, other, record("2476/udp", "2477/udp"), "world2")).toEqual({
      offset: 20,
    });
    const shops = [{ ...secondAppRecord({ app: "shop" }), publicPorts: ["2456/udp", "2457/udp"] }];
    expect(installedPortOffset(valheim, other, shops, "world2")).toEqual({ unknown: [] });
  });

  it("says which ports it listens on when none fits an offset", () => {
    const own = listens("world2", "3001/udp", "3000/udp");
    expect(installedPortOffset(valheim, own, record("2456/udp", "2457/udp"), "world2")).toEqual({
      unknown: ["3000/udp", "3001/udp"],
    });
    expect(installedPortOffset(valheim, listens("world2"), [], "world2")).toEqual({ unknown: [] });
  });
});

describe("takenPorts", () => {
  it("counts SSH's ports and OpsCrew's web ports", () => {
    const sshd = createdServerFacts().sshd;
    if (sshd === null) throw new Error("expected sshd");
    const ports = takenPorts(
      facts({ sshd: { ...sshd, ports: [22, 2222] } }),
      undefined,
      [],
      "game",
    );
    expect(ports.get("22/tcp")).toBe("SSH");
    expect(ports.get("2222/tcp")).toBe("SSH");
    expect(ports.get("80/tcp")).toBe("OpsCrew's web edge");
    expect(ports.get("443/tcp")).toBe("OpsCrew's web edge");
    expect(ports.get("443/udp")).toBe("OpsCrew's web edge");
  });

  it("counts listeners on every address, the loopback one too, but not this game's own", () => {
    const base = createdServerFacts();
    const ports = takenPorts(
      facts({
        listeners: [
          ...base.listeners,
          { proto: "udp", address: "127.0.0.1", port: 19999, process: "java" },
          {
            proto: "udp",
            address: "0.0.0.0",
            port: 2456,
            process: "valheim",
            linuxGsmApp: "first",
          },
          { proto: "udp", address: "0.0.0.0", port: 2466, process: "valheim", linuxGsmApp: "game" },
          { proto: "tcp", address: "0.0.0.0", port: 8081, process: "docker-proxy" },
          { proto: "udp", address: "0.0.0.0", port: 3000, process: "" },
        ],
      }),
      undefined,
      [],
      "game",
    );
    expect(ports.get("19999/udp")).toBe("the program java");
    expect(ports.get("2456/udp")).toBe('the game "first"');
    expect(ports.has("2466/udp")).toBe(false);
    expect(ports.get("8081/tcp")).toBe("a Docker container");
    expect(ports.get("3000/udp")).toBe("another program");
  });

  it("counts the other active records' public ports, not this app's or a removed app's", () => {
    const records = [
      { ...secondAppRecord({ app: "inventory" }), publicPorts: ["2456/udp", "2457/udp"] },
      { ...secondAppRecord({ app: "game" }), publicPorts: ["2466/udp"] },
      { ...secondAppRecord({ app: "old", state: "data-kept" }), publicPorts: ["2476/udp"] },
    ];
    const ports = takenPorts(facts(), undefined, records, "game");
    expect(ports.get("2456/udp")).toBe('the app "inventory"');
    expect(ports.get("2457/udp")).toBe('the app "inventory"');
    expect(ports.has("2466/udp")).toBe(false);
    expect(ports.has("2476/udp")).toBe(false);
  });

  it("counts the ports another game keeps for itself, also while it is stopped (L6)", () => {
    const record = {
      ...secondAppRecord({ app: "world2" }),
      publicPorts: ["2456/udp"],
      loopbackPorts: ["25575/tcp"],
    };
    const ports = takenPorts(facts(), undefined, [record], "game");
    expect(ports.get("25575/tcp")).toBe('the app "world2"');
    expect(takenPorts(facts(), undefined, [record], "world2").has("25575/tcp")).toBe(false);
  });

  it("counts the first app's public ports and every LinuxGSM port, from its plan", () => {
    const plan = testPlan();
    const first: DeployPlan = {
      ...plan,
      app: { ...plan.app, name: "first", publicPorts: [{ port: 25565, protocol: "tcp" }] },
      gameServer: GameServerSchema.parse({
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver", ports: reforger, portOffset: 10 },
      }),
    };
    const ports = takenPorts(facts(), first, [], "game");
    expect(ports.get("25565/tcp")).toBe('the app "first"');
    expect(ports.get("2011/udp")).toBe('the app "first"');
    expect(ports.get("17787/udp")).toBe('the app "first"');
    // Its loopback-only RCON port too.
    expect(ports.get("20009/udp")).toBe('the app "first"');
    expect(ports.has("2001/udp")).toBe(false);
  });

  it("counts WireGuard: the first app's network on its server, and OpsCrew's interfaces' sockets", () => {
    const plan = testPlan();
    const member = (name: string, port: number) => ({
      name,
      address: "10.200.4.1",
      port,
      publicKey: plan.app.name,
    });
    const first: DeployPlan = {
      ...plan,
      network: {
        members: [member("app", 51820), member("db", 51821)],
        devices: [],
        grants: [],
        publicSsh: true,
      },
    };
    const base = createdServerFacts();
    const ports = takenPorts(
      facts({
        wireguardInterfaces: ["wg-opscrew0", "wg-opscrew2"],
        listeners: [
          ...base.listeners,
          { proto: "udp", address: "0.0.0.0", port: 51822, process: "" },
        ],
      }),
      first,
      [],
      "game",
    );
    expect(ports.get("51820/udp")).toBe("an OpsCrew WireGuard private network");
    expect(ports.get("51822/udp")).toBe("an OpsCrew WireGuard private network");
    // The database server's member listens on its own server.
    expect(ports.has("51821/udp")).toBe(false);
  });

  it("counts the add-ons: Portainer, Beszel's hub and the tunnel connector", () => {
    const base = createdServerFacts();
    const ports = takenPorts(
      facts({
        portainer: ADDON,
        addons: { ...base.addons, beszel: ADDON },
        tunnels: [{ ...ADDON, app: "inventory" }],
      }),
      undefined,
      [],
      "game",
    );
    expect(ports.get(`${PORTAINER_PORT}/tcp`)).toBe("Portainer");
    expect(ports.get(`${BESZEL_PORT}/tcp`)).toBe("Beszel's monitoring hub");
    expect(ports.get(`${TUNNEL_ORIGIN_PORT}/tcp`)).toBe("OpsCrew's Cloudflare Tunnel connector");
    expect(takenPorts(facts(), undefined, [], "game").has(`${PORTAINER_PORT}/tcp`)).toBe(false);
  });

  it("counts Beszel's agent and Alloy whenever a plan turns them on, running or not", () => {
    // Only the add-ons `takenPorts` reads: the rest of `observability` doesn't matter here.
    const withAddons = (observability: Record<string, { enabled: boolean }>) =>
      ({ observability }) as unknown as OwnPlanPorts;
    const agent = `${BESZEL_AGENT_PORT}/tcp`;
    const alloy = `${ALLOY_HTTP_PORT}/tcp`;
    const none = takenPorts(facts(), undefined, [], "game");
    expect(none.has(agent)).toBe(false);
    expect(none.has(alloy)).toBe(false);

    const own = takenPorts(
      facts(),
      undefined,
      [],
      "game",
      withAddons({ beszel: { enabled: true } }),
    );
    expect(own.get(agent)).toBe("Beszel's monitoring agent");
    expect(own.has(alloy)).toBe(false);
    const first = { ...testPlan(), ...withAddons({ grafanaCloud: { enabled: true } }) };
    expect(takenPorts(facts(), first, [], "game").get(alloy)).toBe(
      "Grafana Alloy's monitoring agent",
    );
    const monitoring = withAddons({ monitoring: { enabled: true } });
    expect(takenPorts(facts(), undefined, [], "game", monitoring).has(alloy)).toBe(true);

    // Installed and stopped on the server.
    const base = createdServerFacts();
    const stopped = takenPorts(
      facts({ addons: { ...base.addons, alloy: { ...ADDON, running: false } } }),
      undefined,
      [],
      "game",
    );
    expect(stopped.get(alloy)).toBe("Grafana Alloy's monitoring agent");
  });

  it("counts the game's own network and OpsCrew's interfaces in the host record, up or not", () => {
    expect(WIREGUARD_FIRST_PORT).toBe(51820);
    const own: OwnPlanPorts = {
      network: {
        members: [{ name: "app", address: "10.200.4.1", port: 51821, publicKey: "game" }],
        devices: [],
        grants: [],
        publicSsh: true,
      },
    };
    const record = {
      schemaVersion: 1 as const,
      apps: ["other"],
      opscrewVersion: "0.2.17",
      changes: [],
      networks: { "wg-opscrew3": "other" },
    };
    const ports = takenPorts(facts({ record }), undefined, [], "game", own);
    expect(ports.get("51821/udp")).toBe("an OpsCrew WireGuard private network");
    expect(ports.get("51823/udp")).toBe("an OpsCrew WireGuard private network");
    expect(ports.has("51822/udp")).toBe(false);
  });

  it("counts Docker's publications, ranges included, on any address", () => {
    const container = (name: string, ports: string) => ({
      name,
      project: name,
      ports,
      running: true,
    });
    const ports = takenPorts(
      facts({
        containers: [
          container("mc", "0.0.0.0:25565->25565/tcp, [::]:25565->25565/tcp"),
          container("voice", "127.0.0.1:9987-9989->9987-9989/udp"),
          container("web", "3000/tcp"),
        ],
      }),
      undefined,
      [],
      "game",
    );
    expect(ports.get("25565/tcp")).toBe("the container mc");
    expect(ports.get("9987/udp")).toBe("the container voice");
    expect(ports.get("9989/udp")).toBe("the container voice");
    expect(ports.has("9990/udp")).toBe(false);
    // Exposed, not published.
    expect(ports.has("3000/tcp")).toBe(false);
  });

  it("feeds the picker: a held loopback port moves the game", () => {
    const base = createdServerFacts();
    const ports = takenPorts(
      facts({
        listeners: [
          ...base.listeners,
          { proto: "udp", address: "127.0.0.1", port: 19999, process: "java" },
        ],
      }),
      undefined,
      [],
      "game",
    );
    expect(pickGamePortOffset(reforger, ports)).toEqual({ offset: 10 });
  });
});
