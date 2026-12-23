import type { AppRecord, HostFacts } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  createdServerFacts,
  SERVER_IPV4,
  secondAppRecord,
  sharedServerProject,
  testPlan,
} from "../testing";
import { firstAppSharedPorts, requirePortsApart, sharedPortsOf } from "./ports";

/** A second app's record with its public `ports` and, for a native game, `web: false`. */
function withPorts(app: string, ports: string[], web?: false): AppRecord {
  return {
    ...secondAppRecord({ app }),
    publicPorts: ports,
    ...(web === undefined ? {} : { web }),
  };
}

/** A second Valheim world, moved by 10, and a Docker Minecraft server. */
const world2 = withPorts("world2", ["2467/udp", "2466/udp"], false);
const minecraft = withPorts("minecraft", ["25565/tcp"]);

/** The first app `shop`, with its own public port 7777/udp. */
function firstPlan(): DeployPlan {
  const base = testPlan({ deployed: true, domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, publicPorts: [{ port: 7777, protocol: "udp" }] },
    deploy: { ...base.deploy, strategy: "recreate" },
  });
}

describe("sharedPortsOf", () => {
  it("lists every active second app's public ports, a Docker app's too, sorted", () => {
    expect(sharedPortsOf([world2, minecraft])).toEqual([
      { app: "world2", port: 2466, protocol: "udp" },
      { app: "world2", port: 2467, protocol: "udp" },
      { app: "minecraft", port: 25565, protocol: "tcp" },
    ]);
  });

  it("sorts a port's tcp before its udp, and lists each port and protocol once", () => {
    const voice = withPorts("voice", ["9987/udp", "9987/tcp", "9987/udp"]);
    const again = withPorts("again", ["9987/tcp"]);
    expect(sharedPortsOf([voice, again])).toEqual([
      { app: "again", port: 9987, protocol: "tcp" },
      { app: "voice", port: 9987, protocol: "udp" },
    ]);
  });

  it("leaves out the apps with their data kept and apps without ports", () => {
    const kept: AppRecord = {
      ...secondAppRecord({ app: "archive", state: "data-kept" }),
      publicPorts: ["3000/tcp"],
    };
    expect(sharedPortsOf([kept, secondAppRecord()])).toEqual([]);
    expect(sharedPortsOf([])).toEqual([]);
  });
});

describe("requirePortsApart", () => {
  /** What refuses `records` (and the ports `listed` before) beside `plan`. */
  const refused = (
    plan: DeployPlan,
    records: AppRecord[],
    listed: Parameters<typeof requirePortsApart>[2] = [],
  ) => {
    try {
      requirePortsApart(plan, records, listed, "opscrew provision");
    } catch (error) {
      return error as Error & { code: string; hint: string };
    }
    return undefined;
  };

  it("refuses a port that is the first app's own too, naming the app and the port", () => {
    const error = refused(firstPlan(), [withPorts("clash", ["7777/udp", "7778/udp"]), world2]);
    expect(error?.code).toBe("PHASE_PRECONDITION");
    expect(error?.message).toBe(
      'This app uses a port that another app on its server has already: 7777/udp ("clash"). Only one app on a server can use a port. Nothing was changed.',
    );
    expect(error?.hint).toContain("then run `opscrew provision` again");
    expect(refused(firstPlan(), [], [{ app: "gone", port: 7777, protocol: "udp" }])?.message).toBe(
      'This app uses a port that another app on its server has already: 7777/udp ("gone"). Only one app on a server can use a port. Nothing was changed.',
    );
  });

  it("counts a native first app's LinuxGSM ports, and the ports another game keeps for itself", () => {
    const base = testPlan({ deployed: true, postgres: false });
    const game = DeployPlanSchema.parse({
      ...base,
      app: {
        name: "shop",
        healthCheck: { kind: "process" },
        publicPorts: [{ port: 2456, protocol: "udp" }],
        env: [],
      },
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: {
          serverScript: "vhserver",
          ports: [
            { name: "game", protocol: "udp", default: 2456, set: [{ lgsm: "port" }] },
            { name: "rcon", protocol: "tcp", default: 25575, public: false, set: "derived" },
          ],
        },
      },
    });
    const rcon: AppRecord = { ...world2, loopbackPorts: ["25575/tcp"] };
    expect(refused(game, [withPorts("minecraft", ["25575/tcp"]), rcon])?.message).toContain(
      'has already: 25575/tcp ("minecraft") and 25575/tcp ("world2").',
    );
    expect(refused(game, [world2, minecraft])).toBeUndefined();
  });

  it("passes other protocols, apps with their data kept and ports apart", () => {
    const kept: AppRecord = {
      ...secondAppRecord({ app: "archive", state: "data-kept" }),
      publicPorts: ["7777/udp"],
    };
    expect(
      refused(firstPlan(), [withPorts("voice", ["7777/tcp"]), world2, minecraft, kept]),
    ).toBeUndefined();
  });
});

/**
 * The first app's deps and plan (with the `shared` ports its design listed before), and its
 * server, whose inspection reports `facts` or throws `fails`.
 */
async function firstAppDesign(o: { facts?: HostFacts; fails?: Error; shared?: unknown[] } = {}) {
  const project = await sharedServerProject();
  const deps = { ...project.deps, paths: project.first };
  const saved = await readArtifact("plan", project.first.files.plan);
  const plan = DeployPlanSchema.parse({
    ...saved,
    target: { ...saved.target, ...(o.shared === undefined ? {} : { sharedPorts: o.shared }) },
  });
  const services = {
    remote: (host: string): RemoteExec => ({
      host,
      run: async () => {
        throw new Error("the fake inspection should have handled this");
      },
    }),
    inspect: async () => {
      if (o.fails !== undefined) throw o.fails;
      return o.facts ?? createdServerFacts();
    },
  };
  return { project, deps, plan, services };
}

const listed = [
  { app: "world2", port: 2466, protocol: "udp" },
  { app: "world2", port: 2467, protocol: "udp" },
];

describe("firstAppSharedPorts", () => {
  it("lists the second apps' ports from their records on the server", async () => {
    const t = await firstAppDesign({ facts: createdServerFacts([world2, minecraft]) });
    expect(await firstAppSharedPorts(t.deps, t.plan, { services: t.services })).toEqual([
      ...listed,
      { app: "minecraft", port: 25565, protocol: "tcp" },
    ]);
    expect(t.deps.reporter.text()).not.toContain("couldn't look");
  });

  it("refuses a port the new plan uses itself, from a record or, without a look, from the list before", async () => {
    const designed = firstPlan();
    const clash = withPorts("clash", ["7777/udp"]);
    const t = await firstAppDesign({ facts: createdServerFacts([clash]) });
    await expect(
      firstAppSharedPorts(t.deps, t.plan, { services: t.services, designed }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining('7777/udp ("clash")'),
      hint: expect.stringContaining("then run `opscrew design` again"),
    });
    const away = await firstAppDesign({
      shared: [{ app: "clash", port: 7777, protocol: "udp" }],
      fails: new Error("connection refused"),
    });
    await expect(
      firstAppSharedPorts(away.deps, away.plan, { services: away.services, designed }),
    ).rejects.toMatchObject({ message: expect.stringContaining('7777/udp ("clash")') });
  });

  it("drops the ports of an app that left the server", async () => {
    const t = await firstAppDesign({ shared: listed });
    expect(await firstAppSharedPorts(t.deps, t.plan, { services: t.services })).toEqual([]);
  });

  it("keeps the ports listed before when the server can't be reached, and says so", async () => {
    const t = await firstAppDesign({ shared: listed, fails: new Error("connection refused") });
    expect(await firstAppSharedPorts(t.deps, t.plan, { services: t.services })).toEqual(listed);
    const said = t.deps.reporter.text();
    expect(said).toContain(
      "OpsCrew couldn't look at the server for other apps (it could not be reached over SSH)",
    );
    expect(said).toContain('2466/udp and 2467/udp of "world2"');
    expect(said).not.toContain(SERVER_IPV4);
  });

  it("says so too when there were none before", async () => {
    const t = await firstAppDesign({ fails: new Error("connection refused") });
    expect(await firstAppSharedPorts(t.deps, t.plan, { services: t.services })).toEqual([]);
    expect(t.deps.reporter.text()).toContain("lists no other app's public ports, as before");
  });

  it("keeps the ports listed before of an app whose record it can't read", async () => {
    const facts: HostFacts = {
      ...createdServerFacts([minecraft]),
      apps: [...createdServerFacts([minecraft]).apps, { name: "world2", record: null }],
    };
    const t = await firstAppDesign({ facts, shared: listed });
    expect(await firstAppSharedPorts(t.deps, t.plan, { services: t.services })).toEqual([
      ...listed,
      { app: "minecraft", port: 25565, protocol: "tcp" },
    ]);
    expect(t.deps.reporter.text()).toContain('can\'t read the record of "world2"');
  });
});
