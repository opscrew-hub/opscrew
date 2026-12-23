import { KAMAL_PROXY_MEMORY_MB } from "@opscrew/iac-templates";
import { type DeployPlan, GameServerSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { serverEdgeMemoryMb } from "../shared/memory";
import { makeFacts, makeRequirements, offer, testPlan } from "../testing";
import { type CreatedServer, type FitApp, gameExtraDiskGb, gameServerFit } from "./game-capacity";
import { sizeFor } from "./sizing";

const gameServer = GameServerSchema.parse({
  runtime: "linuxgsm",
  linuxgsm: { serverScript: "vhserver", memoryMb: 2048, diskGb: 8 },
  agent: { enabled: true, console: "linuxgsm", allowedActions: ["status"] },
});

/** A second Valheim world with its agent: 2,048 MB and 64 MB for the agent, 8 GB of disk. */
function game(): DeployPlan {
  const plan = testPlan();
  return {
    ...plan,
    app: {
      ...plan.app,
      name: "world2",
      port: undefined,
      healthPath: undefined,
      healthCheck: { kind: "process" },
    },
    services: [],
    gameServer,
  };
}

const GAME_MB = 2048 + 64;
const shop: FitApp = { name: "shop", memoryMb: 1024, web: true };
const inventory: FitApp = { name: "inventory", memoryMb: 512, web: false };

/** Hetzner-like sizes in nbg1, and sizes design never picks. */
const offers = [
  offer({ id: "cx23", vcpus: 2, memoryGb: 4, diskGb: 40, price: 4.99 }),
  offer({ id: "cx33", vcpus: 4, memoryGb: 8, diskGb: 80, price: 7.99 }),
  offer({ id: "cx43", vcpus: 8, memoryGb: 16, diskGb: 160, price: 14.99 }),
  offer({ id: "cx34", vcpus: 4, memoryGb: 8, diskGb: 80, price: 6.99, location: "fsn1" }),
  offer({ id: "cax21", vcpus: 4, memoryGb: 8, diskGb: 80, price: 5.99, architecture: "arm" }),
];

const created: CreatedServer = {
  first: "shop",
  provider: "hetzner",
  location: "nbg1",
  serverType: "cx23",
  offers,
};

describe("gameServerFit", () => {
  it("fits a server with room for every app, the edge, the system and the game's disk", () => {
    const server = { memoryGb: 8, diskFreeGb: 30 };
    expect(gameServerFit({ plan: game(), server, others: [shop, inventory], created })).toBe(
      undefined,
    );
    expect(gameServerFit({ plan: game(), server, others: [] })).toBe(undefined);
  });

  it("refuses on memory, naming the cheapest size that holds every app on a created server", () => {
    const edgeMb = serverEdgeMemoryMb(game(), true);
    const needMb = 384 + edgeMb + GAME_MB + 1024 + KAMAL_PROXY_MEMORY_MB + 512;
    expect(needMb).toBeGreaterThan(4096);
    const refusal = gameServerFit({
      plan: game(),
      server: { memoryGb: 4, diskFreeGb: 30 },
      others: [shop, inventory],
      created,
    });
    expect(refusal?.message).toBe(
      `The server of "shop" is too small for this game. It has 4096 MB of memory, and needs ${needMb} MB: ${GAME_MB} MB for this game, ${1024 + KAMAL_PROXY_MEMORY_MB + 512} MB for the other apps on it ("shop" ${1024 + KAMAL_PROXY_MEMORY_MB} MB and "inventory" 512 MB), ${edgeMb} MB for OpsCrew's edge and 384 MB for the system.`,
    );
    // Not the arm size, nor the one in another location, though each is cheaper.
    expect(refusal?.hint).toContain(
      "size in Nuremberg (nbg1) that holds every app is cx33, with 8 GB of memory and 80 GB of disk, at €7.99/month.",
    );
    expect(refusal?.hint).toContain("Hetzner");
    expect(refusal?.hint).toContain(
      `The server is "shop"'s, so its folder changes the size: set target.serverType to cx33 in that app's opscrew/plan.yaml and run \`opscrew provision\` there`,
    );
  });

  it("refuses on disk under diskGb plus 10 GB, and looks for a size with that much more disk", () => {
    const refusal = gameServerFit({
      plan: game(),
      server: { memoryGb: 16, diskFreeGb: 12 },
      others: [shop],
      created: { ...created, serverType: "cx33" },
    });
    expect(refusal?.message).toBe(
      `The server of "shop" is too small for this game. It has 12 GB of free disk, and this game needs 18 GB: its diskGb, 8 GB, and 10 GB for its updates and logs.`,
    );
    // cx33's 80 GB with the 6 GB missing: cx43.
    expect(refusal?.hint).toContain("is cx43, with 16 GB of memory and 160 GB of disk, at €14.99");
  });

  it("checks no disk for a game that is installed there, only its memory (FR-9432)", () => {
    const server = { memoryGb: 16, diskFreeGb: 3 };
    expect(gameServerFit({ plan: game(), server, others: [shop], installed: true, created })).toBe(
      undefined,
    );
    expect(gameServerFit({ plan: game(), server, others: [shop], created })).toBeDefined();
    const short = gameServerFit({
      plan: game(),
      server: { memoryGb: 3, diskFreeGb: 3 },
      others: [shop],
      installed: true,
    });
    expect(short?.message).toContain("It has 3072 MB of memory");
    expect(short?.message).not.toContain("free disk");
    expect(short?.hint).toMatch(
      /^Give your server at least \d+ MB of memory, or move an app off it, then/,
    );
  });

  it("says so when no size of the provider there holds every app", () => {
    // Too small, as above, and the provider has no size there but the server's own.
    const refusal = gameServerFit({
      plan: game(),
      server: { memoryGb: 4, diskFreeGb: 30 },
      others: [shop, inventory],
      created: { ...created, offers: offers.slice(0, 1) },
    });
    expect(refusal?.hint).toBe(
      'No Hetzner size in Nuremberg (nbg1) holds every app on the server of "shop". Give this game a server of its own, or move an app off that one.',
    );
  });

  it("names the memory and free disk needed on the user's own server", () => {
    const edgeMb = serverEdgeMemoryMb(game(), true);
    const needMb = 384 + edgeMb + GAME_MB + 1024 + KAMAL_PROXY_MEMORY_MB;
    const refusal = gameServerFit({
      plan: game(),
      server: { memoryGb: 3, diskFreeGb: 10 },
      others: [shop],
    });
    expect(refusal?.message).toMatch(/^Your server is too small for this game\. It has 3072 MB/);
    expect(refusal?.message).toContain("It has 10 GB of free disk, and this game needs 18 GB");
    expect(refusal?.hint).toBe(
      `Give your server at least ${needMb} MB of memory and 18 GB of free disk, or move an app off it, then run this command again.`,
    );
  });

  it("counts no edge when no app on the server serves the web", () => {
    // 384 + 2,112 + 512 = 3,008 MB fit in 3 GB without the edge; a web app's edge doesn't.
    const server = { memoryGb: 3, diskFreeGb: 30 };
    expect(gameServerFit({ plan: game(), server, others: [inventory] })).toBe(undefined);
    expect(
      gameServerFit({ plan: game(), server, others: [{ ...inventory, web: true }] }),
    ).toBeDefined();
  });
});

describe("gameExtraDiskGb", () => {
  it("adds the game's diskGb to the disk sizeFor asks for a server of its own", () => {
    expect(gameExtraDiskGb({ gameServer })).toBe(8);
    expect(gameExtraDiskGb({ gameServer }, 5)).toBe(13);
    expect(gameExtraDiskGb({})).toBe(0);
    const size = (extraDiskGb: number) =>
      sizeFor(
        makeFacts(),
        makeRequirements(),
        undefined,
        "caddy",
        undefined,
        true,
        undefined,
        false,
        extraDiskGb,
      ).diskGb;
    expect(size(gameExtraDiskGb({ gameServer }))).toBe(size(0) + 8);
  });
});
