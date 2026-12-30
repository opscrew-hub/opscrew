import { UnusableServerError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import {
  newPoolSlots,
  type PoolRecipe,
  parsePoolSlots,
  parsePoolWanted,
  poolSlotsText,
  poolWantedText,
} from "./pool";
import { BOOT, iso, NOON, RECIPE, refusal, World } from "./pool.test-world";

const NEW = (name: string) => ({ name, word: "new" }) as const;

/** A world where `names` were asked for and their servers are ready. */
async function ready(world: World, ...names: string[]): Promise<World> {
  world.want(...names);
  for (let i = 0; i < 4 * names.length && names.some((n) => world.state(n) !== "ready"); i += 1) {
    await world.minutes(1);
  }
  expect(names.map((name) => world.state(name))).toEqual(names.map(() => "ready"));
  world.took();
  return world;
}

describe("the pool's files", () => {
  it("reads back what it writes", () => {
    const names = [
      { name: "web-2", word: "used" as const },
      { name: "web-3", word: "failed" as const, id: "fr-par-1%2F12" },
      { name: "w-2", word: "new" as const },
      { name: "w-3", word: "gone" as const },
    ];
    expect(parsePoolWanted(poolWantedText(BOOT, names))).toEqual({
      boot: BOOT,
      remove: false,
      names: new Map(names.map((item) => [item.name, item])),
    });
    expect(parsePoolWanted(`remove 1 ${BOOT}\nend\n`)).toEqual({
      boot: BOOT,
      remove: true,
      names: new Map(),
    });
    const slot = {
      name: "web-2",
      state: "ready" as const,
      id: "12",
      used: true,
      created: NOON,
      since: NOON + 90,
      until: undefined,
      fails: 0,
    };
    for (const more of [
      { boot: BOOT, readAt: NOON + 120 },
      { boot: "-", readAt: undefined },
    ]) {
      const record = { ...more, listed: 3, slots: [slot] };
      expect(parsePoolSlots(poolSlotsText(record))).toEqual(record);
    }
    expect(parsePoolSlots(newPoolSlots(BOOT))).toEqual({
      boot: BOOT,
      listed: 0,
      readAt: undefined,
      slots: [],
    });
  });

  it("takes a file that is missing, empty, cut short or edited for one that says nothing", () => {
    const wanted = poolWantedText(BOOT, [
      { name: "web-2", word: "used" },
      { name: "web-3", word: "used" },
    ]);
    for (const text of [
      undefined,
      "",
      "end\n",
      wanted.slice(0, -1),
      wanted.slice(0, wanted.indexOf("web-3")),
      wanted.replace("web-3 used", "web-3"),
      wanted.replace("web-3 used", "../x used"),
      wanted.replace("web-3", "web-2"),
      wanted.replace("wanted 1", "wanted 2"),
      `${wanted}web-4 used\n`,
      `remove 1 ${BOOT}\nweb-2 used\nend\n`,
      // One of an OpsCrew that didn't write which start of the server it is from.
      "wanted 1\nweb-2 used\nend\n",
      "remove 1\nend\n",
    ]) {
      expect([text, parsePoolWanted(text)]).toEqual([text, undefined]);
    }
    expect(parsePoolWanted(`wanted 1 ${BOOT}\nend\n`)?.names.size).toBe(0);
    const slots = `slots 1 1 ${BOOT} ${NOON}\nweb-2 ready 12 used 1 2 - 0\nend\n`;
    expect(parsePoolSlots(slots)?.slots).toHaveLength(1);
    for (const text of [
      undefined,
      "",
      slots.slice(0, -10),
      slots.replace("ready", "well"),
      slots.replace(` ${BOOT} ${NOON}`, ""),
    ]) {
      expect([text, parsePoolSlots(text)]).toEqual([text, undefined]);
    }
  });
});

describe("a server on demand", () => {
  it("is asked for on disk first, made once, and ready when the provider says so", async () => {
    const world = new World().want(NEW("web-2"));
    await world.run();
    expect(world.calls).toEqual(["list", "list", "hourlyPrice cpx22", "create web-2"]);
    expect(world.state("web-2")).toBe("making");
    expect(world.last).toMatchObject({ refused: false, notes: [{ action: "server-made" }] });
    await world.minutes(1);
    expect(world.state("web-2")).toBe("making");
    await world.minutes(1);
    expect(world.state("web-2")).toBe("ready");
    await world.minutes(30);
    expect(world.servers()).toHaveLength(1);
    expect(world.troubles).toEqual([]);
  });

  it("is a spare once it isn't wanted, until the last five minutes of its paid hour", async () => {
    const world = await ready(new World(), "web-2");
    const made = Date.parse(world.servers()[0]?.createdAt ?? "") / 1000;
    world.want();
    await world.run();
    expect(world.state("web-2")).toBe("spare");
    while (world.now + 60 < made + 55 * 60) await world.minutes(1);
    expect(world.took()).toEqual([]);
    expect(world.state("web-2")).toBe("spare");
    await world.minutes(1);
    expect(world.took()).toEqual(["delete web-2"]);
    expect(world.now - made).toBeLessThan(56 * 60);
    expect(world.resources).toEqual([]);
    expect(world.state("web-2")).toBe("waiting");
    expect(world.last?.notes).toMatchObject([{ action: "server-deleted" }]);
  });

  it("waits a whole hour more when its last minutes went by", async () => {
    const world = await ready(new World(), "web-2");
    const made = Date.parse(world.servers()[0]?.createdAt ?? "") / 1000;
    world.want();
    await world.run();
    world.now = made + 59.5 * 60;
    await world.run();
    world.now = made + 61 * 60;
    await world.run();
    expect(world.took()).toEqual([]);
    world.now = made + 115 * 60;
    await world.run();
    expect(world.took()).toEqual(["delete web-2"]);
  });

  it("is the same server when it is wanted again within its paid hour", async () => {
    const world = await ready(new World(), "web-2");
    const [server] = world.servers();
    world.want();
    await world.minutes(10);
    expect(world.state("web-2")).toBe("spare");
    world.want("web-2");
    await world.minutes(60);
    expect(world.state("web-2")).toBe("ready");
    expect(world.took()).toEqual([]);
    expect(world.servers()).toEqual([server]);
  });

  it("stays when it is wanted again after the program wrote that it leaves", async () => {
    const world = await ready(new World({ startedHours: false }), "web-2");
    world.want();
    await world.minutes(5);
    expect(world.state("web-2")).toBe("spare");
    const seen: (string | undefined)[] = [];
    world.between = () => {
      seen.push(world.state("web-2"));
      world.want("web-2");
    };
    await world.minutes(1);
    expect(seen).toEqual(["leaving"]);
    expect(world.took()).toEqual([]);
    expect(world.state("web-2")).toBe("ready");
  });

  it("has five minutes as a spare where no hour is paid ahead", async () => {
    const world = await ready(new World({ startedHours: false }), "web-2");
    world.want();
    await world.minutes(5);
    expect(world.took()).toEqual([]);
    await world.minutes(1);
    expect(world.took()).toEqual(["delete web-2"]);
    // Nothing is paid for its time after that: the slot is free at once.
    world.want(NEW("web-2"));
    await world.minutes(2);
    expect(world.took()).toEqual(["create web-2"]);
  });

  it("gets no new one before the hour paid for the last one has ended", async () => {
    const world = new World();
    let paidHours = 0;
    const from = world.now;
    // Every 56 minutes the controller lets it go, and asks again as soon as it can.
    while (world.now < from + 24 * 3600) {
      const [server] = world.servers();
      const age = server === undefined ? 0 : world.now - Date.parse(server.createdAt) / 1000;
      if (server !== undefined && age > 40 * 60) world.want();
      else world.want(NEW("web-2"));
      await world.minutes(1);
      for (const call of world.took()) if (call === "create web-2") paidHours += 1;
    }
    expect(paidHours).toBeGreaterThan(20);
    expect(paidHours).toBeLessThanOrEqual(24);
  });

  it("has a full hour to wait when nothing says what its slot had", async () => {
    const world = new World().want(NEW("web-2"));
    world.slots = undefined;
    await world.minutes(59);
    expect(world.took()).toEqual([]);
    await world.minutes(3);
    expect(world.took()).toEqual(["create web-2"]);
  });

  it("is made at once in a slot that the plan added", async () => {
    const world = await ready(new World(), "web-2");
    world.recipe = {
      ...world.recipe,
      slots: [
        ...RECIPE.slots,
        { ...(RECIPE.slots[0] as PoolRecipe["slots"][number]), name: "web-4" },
      ],
    };
    world.want("web-2", NEW("web-4"));
    await world.minutes(1);
    expect(world.took()).toEqual(["create web-4"]);
  });

  it("comes one at a time", async () => {
    const world = new World().want(NEW("web-2"), NEW("web-3"), NEW("w-2"));
    for (const count of [1, 2, 3]) {
      await world.run();
      expect(world.servers()).toHaveLength(count);
    }
  });
});

describe("what a pool that goes leaves", () => {
  it("deletes every server at once, spares too, and says when nothing is left", async () => {
    const world = await ready(new World(), "web-2", "w-2");
    world.server("web-9", { ready: true });
    world.addition("web-3");
    world.wanted = `remove 1 ${BOOT}\nend\n`;
    await world.run();
    expect(world.took().sort()).toEqual([
      "delete w-2",
      "delete web-2",
      "delete web-3",
      "delete web-9",
    ]);
    await world.run();
    expect(parsePoolSlots(world.slots)?.listed).toBe(0);
  });

  it.each([
    ["a short restart", 0, 0],
    ["a long one", 20, 0],
    ["a long one, asked for some minutes later", 20, 3],
  ])(
    "takes an empty list for all gone only after five minutes of it, also after %s",
    async (_what, minutesOff, idle) => {
      const removing = async () => {
        const world = new World().want();
        await world.minutes(5);
        world.now += minutesOff * 60;
        world.restart();
        await world.minutes(idle);
        world.wanted = `remove 1 ${world.bootId}\nend\n`;
        await world.minutes(5 - idle);
        expect(["web-2", "w-2"].map((name) => world.state(name))).toEqual(["unsure", "unsure"]);
        return world;
      };
      const gone = await removing();
      await gone.minutes(2);
      for (const name of ["web-2", "w-2"]) {
        expect(["waiting", "none"]).toContain(gone.state(name));
      }
      expect(gone.took()).toEqual([]);

      // A server that the first lists missed goes like any other.
      const back = await removing();
      back.server("web-2", { ready: true });
      await back.minutes(1);
      expect(back.took()).toEqual(["delete web-2"]);
    },
  );
});

describe("a create that fails", () => {
  it("waits longer before each next try: 2, 5, 15, 30, then 60 minutes", async () => {
    const world = new World().want(NEW("web-2"));
    world.failing.create = refusal("nbg1 has no cpx22 left (resource_unavailable).");
    const tries: number[] = [];
    for (let minute = 0; minute < 260; minute += 1) {
      await world.minutes(1);
      if (world.took().includes("create web-2")) tries.push(minute);
    }
    const waits = tries.slice(1).map((at, i) => at - (tries[i] ?? 0));
    expect(waits.slice(0, 6)).toEqual([2, 5, 15, 30, 60, 60]);
    expect(world.troubles).toEqual(["create:web-2"]);
    world.failing = {};
    await world.minutes(62);
    expect(world.state("web-2")).toBe("ready");
    world.want("web-2");
    await world.minutes(1);
    expect(world.troubles).toEqual([]);
  });

  it.each([
    [true, 61],
    [false, 2],
  ])(
    "waits for the end of the hour paid for a server it made and deleted again (whole hours: %s)",
    async (startedHours, minutes) => {
      const world = new World({ startedHours }).want(NEW("web-2"));
      world.failing.create = () =>
        Promise.reject(
          new UnusableServerError("It had no firewall, so the server was deleted.", {
            hint: "Try again.",
            madeAt: iso(world.now),
          }),
        );
      await world.minutes(1);
      expect(world.took()).toEqual(["create web-2"]);
      expect(world.last?.troubles[0]?.reason).toContain(`tries again in ${minutes} minutes`);
      world.failing = {};
      await world.minutes(minutes - 1);
      expect(world.took()).toEqual([]);
      await world.minutes(2);
      expect(world.took()).toEqual(["create web-2"]);
    },
  );

  it("says why, and lets the other slots go on", async () => {
    const world = new World().want(NEW("web-2"), NEW("web-3"));
    world.failing.create = refusal("The project's limit of 5 servers is reached.");
    await world.run();
    expect(world.last).toMatchObject({
      refused: true,
      troubles: [
        {
          key: "create:web-2",
          action: "refused-state",
          reason: expect.stringContaining("limit of 5 servers"),
        },
      ],
    });
    world.failing = {};
    await world.run();
    expect(world.took()).toEqual(["create web-2", "create web-3"]);
    expect(new Set(world.last?.still)).toEqual(new Set(["create:web-2"]));
  });

  it("finds the server whose create got no answer", async () => {
    const world = new World().want(NEW("web-2"));
    world.failing.create = () => {
      world.server("web-2");
      return Promise.reject(new Error("socket hang up"));
    };
    await world.run();
    expect(world.state("web-2")).toBe("unsure");
    // The controller's word may be gone by now: the server is found all the same.
    world.want();
    world.failing = { list: refusal("503") };
    await world.minutes(30);
    expect(world.state("web-2")).toBe("unsure");
    world.failing = {};
    await world.minutes(1);
    expect(world.state("web-2")).toBe("spare");
    world.want("web-2");
    await world.minutes(1);
    expect(world.took()).toEqual(["create web-2"]);
    expect(world.troubles).toEqual([]);
  });

  it("isn't on record as having no server until the list shows none, two minutes after the call", async () => {
    const world = new World().want(NEW("web-2"));
    world.failing.create = refusal("socket hang up");
    await world.run();
    world.want();
    const states: (string | undefined)[] = [];
    for (let minute = 0; minute < 3; minute += 1) {
      states.push(world.state("web-2"));
      await world.minutes(1);
    }
    expect(states).toEqual(["unsure", "unsure", "none"]);
    // What wasn't even asked of the provider made nothing.
    const dear = new World().want(NEW("web-2"));
    dear.price = { amount: 1, currency: "EUR" };
    await dear.run();
    expect(dear.took()).not.toContain("create web-2");
    expect(dear.state("web-2")).toBe("waiting");
  });

  it("keeps the slot taken by an address that a failed create left, until that is gone too", async () => {
    const world = new World().want(NEW("web-2"));
    let addresses = 0;
    world.failing.create = () => {
      if (world.resources.length === 0) world.addition("web-2");
      addresses = Math.max(addresses, world.resources.length);
      return Promise.reject(new Error("out of stock"));
    };
    await world.run();
    // Wanted: tried again with it, after the same waits.
    for (let minute = 0; minute < 30; minute += 1) {
      await world.minutes(1);
      expect(["unsure", "asked"]).toContain(world.state("web-2"));
      expect(world.troubles).toEqual(["create:web-2"]);
    }
    expect(world.took().filter((call) => call === "create web-2")).toHaveLength(4);
    expect(addresses).toBe(1);
    // Not wanted: deleted, and the slot is free only once the list shows nothing.
    world.want();
    world.failing.delete = refusal("the address is locked");
    await world.minutes(20);
    expect(world.state("web-2")).toBe("deleting");
    expect(world.troubles).toEqual(["create:web-2", "delete:web-2"]);
    world.failing = {};
    await world.minutes(1);
    expect(world.resources).toEqual([]);
    expect(world.state("web-2")).toBe("unsure");
    await world.minutes(2);
    expect(world.state("web-2")).toBe("waiting");
  });

  // The provider makes the server after all, once its address is already deleted.
  it.each(["delete", "list"])(
    "waits five minutes for a server that may still come when the pool goes, after the %s that showed nothing",
    async (shows) => {
      const removing = async () => {
        const world = new World().want(NEW("web-2"));
        world.failing.create = () => {
          world.addition("web-2");
          return Promise.reject(new Error("socket hang up"));
        };
        await world.run();
        world.failing = shows === "list" ? { delete: refusal("503") } : {};
        world.wanted = `remove 1 ${BOOT}\nend\n`;
        await world.run();
        if (shows === "list") {
          expect(world.state("web-2")).toBe("deleting");
          world.resources = [];
          world.failing = {};
          await world.run();
        }
        await world.minutes(4);
        expect([world.resources, world.state("web-2")]).toEqual([[], "unsure"]);
        world.took();
        return world;
      };
      const never = await removing();
      await never.minutes(1);
      expect(never.state("web-2")).toBe("none");

      const late = await removing();
      late.server("web-2");
      await late.minutes(1);
      expect([late.took(), late.resources]).toEqual([["delete web-2"], []]);
    },
  );

  it("waits as long for one that a killed run asked for when the pool goes", async () => {
    const world = new World().want(NEW("web-2"));
    world.kill = { at: 4, when: "before" };
    await world.run();
    expect(world.state("web-2")).toBe("asked");
    world.wanted = `remove 1 ${BOOT}\nend\n`;
    await world.minutes(4);
    expect(world.state("web-2")).toBe("asked");
    // Only the address came of it: its slot has no server's hour to wait for.
    world.addition("web-2");
    await world.minutes(1);
    expect([world.resources, world.state("web-2")]).toEqual([[], "unsure"]);
    await world.minutes(6);
    expect(world.state("web-2")).toBe("none");
  });

  it("keeps the slot taken when an address of its server shows up again", async () => {
    const world = await ready(new World(), "web-2");
    world.want();
    await world.minutes(65);
    expect(world.took()).toEqual(["delete web-2"]);
    world.addition("web-2");
    world.want({ name: "web-2", word: "used" });
    await world.run();
    expect(["unsure", "asked", "making"]).toContain(world.state("web-2"));
    world.want();
    world.resources = [];
    world.addition("web-2");
    await world.minutes(2);
    expect(world.resources).toEqual([]);
  });

  it("isn't over because its record was lost: the run that finds it so ends nothing", async () => {
    const world = new World().want(NEW("web-2"));
    world.failing.create = refusal("out of stock");
    await world.run();
    for (const lost of [undefined, "slots 1 1\nweb-2 unsu"]) {
      world.slots = lost;
      await world.minutes(1);
      expect(world.troubles).toContain("record");
      await world.minutes(1);
      expect(world.troubles).not.toContain("record");
    }
  });

  it("uses the address it left, or deletes it once the name isn't wanted", async () => {
    const world = new World().want(NEW("web-2"));
    world.failing.create = () => {
      world.addition("web-2");
      return Promise.reject(new Error("out of stock"));
    };
    await world.run();
    await world.minutes(1);
    expect(world.took()).toEqual(["create web-2"]);
    world.failing = {};
    world.want();
    await world.minutes(1);
    expect(world.took()).toEqual(["delete web-2"]);
    expect(world.resources).toEqual([]);
    // What the refused create cost in waiting isn't forgotten with the address, and neither is its server.
    expect(world.state("web-2")).toBe("unsure");
    await world.minutes(2);
    expect(world.state("web-2")).toBe("waiting");
  });

  it("deletes a server that isn't ready after 15 minutes, and counts it as one", async () => {
    const world = new World().want(NEW("web-2"));
    world.boots = undefined;
    await world.minutes(15);
    expect(world.took()).toEqual(["create web-2"]);
    await world.minutes(1);
    expect(world.took()).toEqual(["delete web-2"]);
    expect(world.troubles).toEqual(["create:web-2"]);
    // Its hour is paid: the slot waits for the end of it, not only for the first step.
    await world.minutes(44);
    expect(world.took()).toEqual([]);
    await world.minutes(3);
    expect(world.took()).toEqual(["create web-2"]);
  });

  it("gives no copy to a server that is unfit for one, and leaves one that has a copy", async () => {
    const world = new World().want(NEW("web-2"));
    // Cut off between the create and the check of its answer.
    world.failing.create = () => {
      world.server("web-2", { unfit: true });
      return Promise.reject(new Error("it was cut off"));
    };
    await world.run();
    while (world.servers().length > 0) {
      await world.minutes(1);
      expect(["ready", "spare"]).not.toContain(world.state("web-2"));
    }
    expect(world.took()).toEqual(["create web-2", "delete web-2"]);

    const serves = await ready(new World(), "web-2");
    serves.serving.add("web-2");
    serves.took();
    for (const server of serves.servers()) server.unfit = true;
    await serves.minutes(120);
    expect(serves.took()).toEqual([]);
    expect(serves.state("web-2")).toBe("ready");
    expect(serves.troubles).toEqual([]);
  });

  it("stays a failed create until the server it left is used or gone", async () => {
    const world = new World().want(NEW("web-2"));
    world.failing.create = () => {
      world.server("web-2");
      return Promise.reject(new Error("it failed halfway"));
    };
    world.boots = undefined;
    await world.run();
    // Paid for, listed, and never ready: it is deleted, and nothing in between looks like an end.
    while (world.servers().length > 0) {
      expect(world.troubles).toContain("create:web-2");
      await world.minutes(1);
    }
    expect(world.took()).toEqual(["create web-2", "delete web-2"]);
    expect(world.troubles).toEqual(["create:web-2"]);
    world.failing = {};
    world.boots = 60;
    while (world.state("web-2") !== "ready") {
      await world.minutes(1);
      expect(world.troubles).toContain("create:web-2");
    }
    // Ready isn't used yet: it may never answer the controller.
    await world.minutes(3);
    expect(world.troubles).toEqual(["create:web-2"]);
    world.want("web-2");
    await world.minutes(1);
    expect(world.troubles).toEqual([]);
  });

  it("deletes a server that never answered the controller, and only that one", async () => {
    const world = await ready(new World(), "web-2");
    const [server] = world.servers();
    world.want({ name: "web-2", word: "failed", id: "7" });
    await world.minutes(1);
    expect(world.took()).toEqual([]);
    world.want({ name: "web-2", word: "failed", id: server?.id });
    await world.minutes(1);
    expect(world.took()).toEqual(["delete web-2"]);
    expect(world.troubles).toEqual(["create:web-2"]);
  });

  it("deletes two servers the controller gave up together, and forgets neither before", async () => {
    const world = await ready(new World(), "web-2", "web-3");
    const failed = world.servers().map(({ name, id }) => ({ name, word: "failed" as const, id }));
    expect(failed).toHaveLength(2);
    world.want(...failed);
    world.failing = { delete: refusal("503") };
    await world.minutes(3);
    expect(world.servers()).toHaveLength(2);
    expect(["web-2", "web-3"].map((name) => world.state(name))).toEqual(["deleting", "deleting"]);
    world.failing = {};
    await world.minutes(20);
    expect(world.resources).toEqual([]);
    // The pool stays: the load gets new servers under the same names.
    world.want(NEW("web-2"), NEW("web-3"));
    await world.minutes(60);
    expect(world.servers()).toHaveLength(2);
  });

  it.each([
    ["a price that rose", { amount: 0.0137, currency: "EUR" } as const, "0.0137 EUR"],
    ["a price in another currency", { amount: 0.0136, currency: "USD" } as const, "USD"],
    ["a price that can't be read", new Error("503"), "can't be read"],
    ["no price where there should be one", undefined, "no price"],
  ])("makes nothing at %s", async (_what, price, text) => {
    const world = new World().want(NEW("web-2"));
    world.price = price;
    await world.minutes(1);
    expect(world.took()).toEqual([]);
    expect(world.last?.troubles).toMatchObject([
      {
        key: "create:web-2",
        action: "refused-budget",
        reason: expect.stringContaining(text),
      },
    ]);
    world.price = RECIPE.slots[0]?.hourlyPrice;
    await world.minutes(3);
    expect(world.took()).toEqual(["create web-2"]);
  });

  it("takes the approved figure where the provider's API has no prices, if the recipe says so", async () => {
    const world = new World({ apiPrices: false }).want(NEW("web-2"));
    world.price = undefined;
    await world.run();
    expect(world.took()).toEqual(["create web-2"]);
  });

  it("makes nothing without the name's first-boot data, or past the approved count", async () => {
    const world = new World().want(NEW("web-2"));
    world.bootData = undefined;
    await world.run();
    expect(world.took()).toEqual([]);
    expect(world.last?.troubles[0]?.reason).toContain("first-boot");

    const full = new World().want("web-3", "w-2", "web-8", NEW("web-2"));
    for (const name of ["web-3", "w-2", "web-8"]) full.server(name, { ready: true });
    await full.minutes(1);
    expect(full.took()).toEqual([]);
    expect(full.last?.troubles.find((t) => t.key === "create:web-2")?.reason).toContain(
      "3 servers",
    );
  });

  it("never makes a name outside the recipe", async () => {
    const world = new World().want(NEW("web-8"));
    await world.minutes(5);
    expect(world.took()).toEqual([]);
  });
});

describe("a delete that fails", () => {
  it.each([
    ["is refused", refusal("The server is locked.")],
    ["isn't answered", () => Promise.reject(new Error("timeout"))],
  ])("is tried every run when it %s, and the slot stays taken", async (_what, fails) => {
    const world = await ready(new World({ startedHours: false }), "web-2");
    world.want();
    world.failing.delete = fails;
    await world.minutes(8);
    expect(world.state("web-2")).toBe("deleting");
    expect(world.took().length).toBeGreaterThan(1);
    expect(world.troubles).toEqual(["delete:web-2"]);
    // Wanted again: its delete may still be carried out, so it finishes first.
    world.want(NEW("web-2"));
    await world.minutes(1);
    expect(world.took()).toEqual(["delete web-2"]);
    world.failing = {};
    await world.minutes(3);
    expect(world.took()).toEqual(["delete web-2", "create web-2"]);
  });

  it("goes on until the address and the disk are gone too", async () => {
    const world = await ready(new World({ startedHours: false }), "web-2");
    world.addition("web-2", "address");
    world.addition("web-2", "disk");
    world.want();
    await world.minutes(4);
    const all = world.api.delete;
    world.api.delete = async (name) => {
      world.resources = world.resources.filter((r) => r.kind !== "server");
      world.calls.push(`delete ${name}`);
      return world.resources;
    };
    await world.minutes(3);
    expect(world.state("web-2")).toBe("deleting");
    expect(world.troubles).toEqual(["delete:web-2"]);
    world.api.delete = all;
    await world.minutes(1);
    expect(world.resources).toEqual([]);
    expect(world.state("web-2")).not.toBe("deleting");
  });

  it("isn't said to be done while something of the server is listed", async () => {
    const world = await ready(new World({ startedHours: false }), "web-2");
    world.addition("web-2");
    world.api.delete = async () => {
      world.resources = world.resources.filter((r) => r.kind !== "server");
      return world.resources;
    };
    world.want();
    await world.minutes(8);
    expect(world.state("web-2")).toBe("deleting");
    // Wanted again, so the next server takes over what is left.
    world.want(NEW("web-2"));
    const notes: string[] = [];
    for (let minute = 0; minute < 5; minute += 1) {
      await world.minutes(1);
      notes.push(...(world.last?.notes ?? []).map((note) => note.reason));
    }
    expect(notes).toEqual(["Made a cpx22 in nbg1 for web-2."]);
  });
});

describe("a provider that can't be trusted", () => {
  it("changes nothing in a run whose list fails, and keeps what it knew", async () => {
    const world = await ready(new World({ startedHours: false }), "web-2");
    world.want(NEW("web-3"));
    world.failing.list = refusal("Hetzner Cloud answered 503.");
    const before = world.slots;
    await world.minutes(30);
    expect(world.took()).toEqual([]);
    expect(world.slots).toBe(before);
    expect(world.last).toMatchObject({ refused: true, troubles: [{ key: "list" }] });
    expect(world.last?.troubles[0]?.reason).toContain("503");
  });

  it("keeps every server when only the list answers", async () => {
    const world = await ready(new World(), "web-2");
    world.serving.add("web-2");
    const fails = refusal("Hetzner Cloud answered 500.");
    world.failing = { create: fails, delete: fails, hourlyPrice: fails };
    world.want("web-2", NEW("web-3"));
    await world.minutes(90);
    expect(world.servers()).toHaveLength(1);
    expect(world.state("web-2")).toBe("ready");
  });

  it("doesn't take a server that is off one list for gone", async () => {
    const world = await ready(new World({ startedHours: false }), "web-2");
    world.serving.add("web-2");
    const [server] = world.servers();
    world.resources = [];
    await world.minutes(2);
    expect(world.took()).toEqual([]);
    expect(world.state("web-2")).toBe("unsure");
    // Back, and restarting: it served, so it isn't one that never got ready.
    world.resources = [{ ...server, ready: false } as never];
    world.boots = undefined;
    await world.minutes(40);
    expect(world.took()).toEqual([]);
    expect(world.state("web-2")).toBe("down");
    expect(world.troubles).toEqual(["down:web-2"]);
  });

  it("keeps a server that comes back after the controller saw it gone, and makes none for it", async () => {
    const world = await ready(new World(), "web-2");
    world.serving.add("web-2");
    const [server] = world.servers();
    world.resources = [];
    await world.minutes(1);
    expect(world.state("web-2")).toBe("unsure");
    world.want({ name: "web-2", word: "gone" });
    await world.minutes(4);
    // The controller waits for something else now, so its word stays through the end of the hour.
    world.resources = [server as never];
    await world.minutes(65);
    expect(world.took()).toEqual([]);
    expect(world.state("web-2")).toBe("ready");
    // Gone for good: nothing asks for another.
    world.resources = [];
    world.serving.clear();
    await world.minutes(130);
    expect(world.took()).toEqual([]);
    expect(world.state("web-2")).toBe("none");
  });

  it("takes a server that vanished for gone only once it stayed off the list for five minutes", async () => {
    const world = await ready(new World(), "web-2");
    world.wanted = `remove 1 ${BOOT}\nend\n`;
    // The credential of another project: its list is empty, and the server is still there.
    world.resources = [];
    await world.run();
    expect(world.state("web-2")).toBe("unsure");
    await world.minutes(4);
    expect(world.state("web-2")).toBe("unsure");
    await world.minutes(2);
    expect(["waiting", "none"]).toContain(world.state("web-2"));
    expect(world.took()).toEqual([]);
  });

  it("deletes servers that both died, which it keeps until then, once the pool goes", async () => {
    const world = await ready(new World(), "web-2", "web-3");
    world.resources = world.resources.map((server) => ({ ...server, ready: false }) as never);
    world.boots = undefined;
    await world.minutes(90);
    expect([world.state("web-2"), world.state("web-3")]).toEqual(["down", "down"]);
    expect(world.took()).toEqual([]);
    world.wanted = `remove 1 ${BOOT}\nend\n`;
    await world.minutes(2);
    expect(world.took().sort()).toEqual(["delete web-2", "delete web-3"]);
    expect(world.resources).toEqual([]);
  });

  it("leaves two servers of one name alone while it is wanted", async () => {
    const world = await ready(new World(), "web-2");
    world.server("web-2");
    world.boots = undefined;
    await world.minutes(40);
    expect(world.took()).toEqual([]);
    expect(world.troubles).toContain("twice:web-2");
    world.want();
    await world.minutes(60);
    expect(world.took()).toEqual(["delete web-2"]);
    expect(world.resources).toEqual([]);
  });

  it("deletes nothing, and makes nothing that had to wait, when nothing says what time it is", async () => {
    const world = await ready(new World(), "web-2");
    world.tellsTime = false;
    world.want();
    await world.minutes(120);
    expect(world.took()).toEqual([]);
    expect(world.troubles).toContain("time");
    world.slots = undefined;
    world.want("web-2", NEW("web-3"));
    await world.minutes(120);
    expect(world.took()).toEqual([]);
  });

  it("says a server of another type or place than approved", async () => {
    const world = new World().want("web-2");
    world.server("web-2", { ready: true, serverType: "cpx51" });
    await world.minutes(1);
    expect(world.took()).toEqual([]);
    expect(world.troubles).toEqual(["other:web-2"]);
  });

  it("never takes one that it didn't ask for for a create that came to nothing", async () => {
    const world = new World().want();
    await world.minutes(2);
    expect(world.state("web-2")).toBe("none");
    // Somebody else's, or this program's before its files were changed: a copy may run there.
    world.server("web-2");
    world.serving.add("web-2");
    world.boots = undefined;
    world.want("web-2");
    await world.minutes(90);
    expect(world.took()).toEqual([]);
    expect(world.state("web-2")).toBe("down");
  });

  it("says whether one that is off stays: only while a copy may have work there", async () => {
    const world = await ready(new World(), "web-2", "web-3");
    for (const server of world.servers()) server.ready = false;
    world.boots = undefined;
    world.want("web-2");
    await world.minutes(1);
    const said = (name: string) =>
      world.last?.troubles.find((t) => t.key === `down:${name}`)?.reason;
    expect(said("web-2")).toContain("keeps it, as a copy may have work there");
    expect(said("web-3")).toContain("deletes it at the end of its paid hour");
    await world.minutes(60);
    expect(world.took()).toEqual(["delete web-3"]);
  });

  it("keeps a server outside the recipe unless it knows that nothing runs there", async () => {
    const world = await ready(new World(), "web-2", "web-3");
    world.want("web-2");
    await world.minutes(1);
    expect(world.state("web-3")).toBe("spare");
    // The plan drops both: only the spare is known to have no running copy.
    world.recipe = { ...world.recipe, slots: RECIPE.slots.filter((s) => s.name === "w-2") };
    world.want();
    await world.minutes(120);
    expect(world.took()).toEqual(["delete web-3"]);
    expect(world.troubles).toEqual(["stranger:web-2"]);
  });

  it("says that the address of a server outside the recipe still costs money", async () => {
    const world = await ready(new World(), "web-2");
    world.recipe = { ...world.recipe, slots: RECIPE.slots.filter((s) => s.name !== "web-2") };
    world.want();
    await world.minutes(1);
    expect(world.troubles).toEqual(["stranger:web-2"]);
    // Deleted at the provider, as the alert says, but not what belongs to it.
    world.resources = [];
    world.addition("web-2");
    for (let minute = 0; minute < 130; minute += 1) {
      await world.minutes(1);
      if (minute > 0) expect(world.troubles).toEqual(["stranger:web-2"]);
    }
    expect(world.took()).toEqual([]);
    const [said] = world.last?.troubles ?? [];
    expect(said?.reason).toContain("an address");
    expect(said?.reason).toContain("costs money");
    expect(world.last?.refused).toBe(true);
    world.resources = [];
    await world.minutes(5);
    expect(world.troubles).toEqual([]);
  });
});

describe("files that are lost", () => {
  it.each([[[]], [["web-2"]], [["web-2", "web-3", "w-2"]]])(
    "keeps every server when all of `app`'s are, with %j running",
    async (names) => {
      const world = new World();
      if (names.length > 0) await ready(world, ...names);
      for (const name of names) world.serving.add(name);
      world.wanted = undefined;
      world.slots = undefined;
      await world.minutes(70);
      expect(world.took()).toEqual([]);
      expect(world.servers()).toHaveLength(names.length);
      expect(names.map((name) => world.state(name))).toEqual(names.map(() => "ready"));
      expect(world.troubles).toEqual(names.length > 0 ? ["wanted"] : []);
      // The controller looked, and says what runs.
      world.want(...names);
      await world.minutes(70);
      expect(world.took()).toEqual([]);
      expect(world.troubles).toEqual([]);
    },
  );

  it("deletes nothing while the controller hasn't said, whatever was on its way", async () => {
    const world = new World().want(NEW("web-2"));
    world.boots = undefined;
    await world.minutes(1);
    world.took();
    for (const wanted of [undefined, "", "wanted 1\nweb-"]) {
      world.wanted = wanted;
      await world.minutes(30);
      expect(world.took()).toEqual([]);
    }
  });

  it("never deletes one that isn't ready when nothing says that it never was", async () => {
    const world = await ready(new World(), "web-2");
    world.serving.add("web-2");
    for (const server of world.servers()) server.ready = false;
    world.boots = undefined;
    world.slots = undefined;
    await world.minutes(120);
    expect(world.took()).toEqual([]);
    expect(world.state("web-2")).toBe("down");
  });
});

describe("a restart of app, which may have been put back from an image", () => {
  it.each([
    ["before it was asked for", 3, true],
    ["before it was asked for", 3, false],
    ["before it was asked for", 120, true],
    ["before it was asked for", 120, false],
    ["while it was made", 3, true],
    ["while it was made", 3, false],
    ["while it was made", 120, true],
    ["while it was made", 120, false],
  ])(
    "deletes no server when the image is from %s, ready for %i minutes since (it runs: %s)",
    async (when, minutes, runs) => {
      const world = new World().want();
      await world.minutes(3);
      if (when === "while it was made") world.want(NEW("web-2"));
      await world.run();
      const image = world.image();
      await ready(world, "web-2");
      world.serving.add("web-2");
      await world.minutes(minutes);
      if (!runs) for (const server of world.servers()) server.ready = false;
      world.boots = undefined;

      world.restart(image);
      // The controller hasn't looked yet.
      await world.minutes(130);
      expect(world.took()).toEqual([]);
      expect(world.troubles).toContain("wanted");
      // It has: the copy runs, or doesn't say.
      world.want("web-2");
      await world.minutes(130);
      expect(world.took()).toEqual([]);
      expect(world.state("web-2")).toBe(runs ? "ready" : "down");
      expect(world.troubles).toEqual(runs ? [] : ["down:web-2"]);
    },
  );

  it("goes on after a short restart, without the hour that a lost record costs", async () => {
    const world = new World().want();
    await world.minutes(5);
    world.want(NEW("web-2"));
    world.now += 120;
    world.restart();
    // What the controller asked for before doesn't count: it looks again first.
    await world.minutes(2);
    expect(world.took()).toEqual([]);
    world.want(NEW("web-2"));
    await world.minutes(1);
    expect(world.took()).toEqual(["create web-2"]);
  });

  it("keeps a wait for the end of a paid hour, and a server on its way, over a short restart", async () => {
    const world = await ready(new World(), "web-2");
    world.want();
    while (world.servers().length > 0) await world.minutes(1);
    const until = world.now + 4 * 60;
    world.took();
    world.restart();
    while (world.now < until) {
      await world.minutes(1);
      world.want(NEW("web-2"));
    }
    expect(world.took()).toEqual([]);
    await world.minutes(4);
    expect(world.took()).toEqual(["create web-2"]);
    world.restart();
    world.want(NEW("web-2"));
    await world.minutes(3);
    expect(world.state("web-2")).toBe("ready");
    expect(world.took()).toEqual([]);
  });

  it.each([
    ["app was off for longer", 20, undefined],
    ["the program never ran before it", 0, newPoolSlots(BOOT)],
    ["the record doesn't say which start it is from", 0, "slots 1 0\nend\n"],
  ])("waits for an hour at most when %s", async (_what, minutesOff, slots) => {
    const world = new World().want();
    await world.minutes(5);
    world.now += minutesOff * 60;
    world.restart(slots === undefined ? undefined : { wanted: world.wanted, slots });
    await world.minutes(1);
    world.want(NEW("web-2"));
    await world.minutes(58);
    expect(world.took()).toEqual([]);
    await world.minutes(4);
    expect(world.took()).toEqual(["create web-2"]);
  });

  it.each([
    ["a short restart", 0],
    ["half an hour off", 30],
  ])(
    "says after %s that an address of a deleted server still costs money, and deletes it once it may",
    async (_what, minutesOff) => {
      const world = await ready(new World({ startedHours: false }), "web-2");
      world.addition("web-2");
      const { delete: whole } = world.api;
      world.api.delete = async () => {
        world.resources = world.resources.filter((r) => r.kind !== "server");
        return world.resources;
      };
      world.want();
      await world.minutes(8);
      expect([world.state("web-2"), world.troubles]).toEqual(["deleting", ["delete:web-2"]]);

      // The app is stopped or its deploys are paused, so the controller says nothing after the start.
      world.now += minutesOff * 60;
      world.restart();
      for (let minute = 0; minute < 15; minute += 1) {
        await world.minutes(1);
        expect(world.troubles).toEqual(expect.arrayContaining(["delete:web-2", "wanted"]));
        expect(world.last?.notes).toEqual([]);
      }
      const { reason } = world.last?.troubles.find((t) => t.key === "wanted") ?? {};
      expect(reason).toContain("costs money");

      world.api.delete = whole;
      world.want();
      await world.minutes(2);
      expect([world.resources, world.troubles]).toEqual([[], []]);
    },
  );

  it("takes no server away on the word of an earlier start", async () => {
    const world = await ready(new World(), "web-2");
    world.wanted = `remove 1 ${world.bootId}\nend\n`;
    world.restart();
    await world.minutes(5);
    expect(world.took()).toEqual([]);
    expect(world.troubles).toContain("wanted");
    // What goes on with it is the command, not the scaling controller.
    expect((await world.run())?.troubles.find(({ key }) => key === "wanted")?.reason).toMatch(
      /restarted while .*Run `npx opscrew provision`, or `npx opscrew destroy`.*again, with `--app <key>` and `--env <name>`/,
    );
    world.wanted = `remove 1 ${world.bootId}\nend\n`;
    await world.minutes(1);
    expect(world.took()).toEqual(["delete web-2"]);
  });

  it("works all the same where nothing names a start", async () => {
    const world = new World();
    world.bootId = "-";
    world.slots = newPoolSlots("-");
    await ready(world, "web-2");
    world.want();
    await world.minutes(65);
    expect(world.took()).toEqual(["delete web-2"]);
    // A file that names one is still from another start.
    world.server("web-3", { ready: true });
    world.serving.add("web-3");
    world.wanted = poolWantedText(BOOT, []);
    await world.minutes(65);
    expect(world.took()).toEqual([]);
  });
});

describe("the world of these tests", () => {
  it("fails a run in which the program does what it never may, though it catches the error", async () => {
    const world = await ready(new World({ startedHours: false }), "web-2");
    world.serving.add("web-2");
    world.want();
    await expect(world.minutes(10)).rejects.toThrow("deleted web-2, whose copy serves");
    const two = new World().want(NEW("web-2"));
    // Made by somebody after the list.
    two.api.hourlyPrice = async () => {
      two.server("web-2");
      return RECIPE.slots[0]?.hourlyPrice;
    };
    await expect(two.run()).rejects.toThrow("made two servers web-2");
  });
});

describe("a program that is killed", () => {
  /** One server's whole life, with each change of mind the controller can have. */
  async function life(world: World): Promise<void> {
    world.want(NEW("web-2"), NEW("web-3"));
    await world.minutes(8);
    world.want("web-2", "web-3");
    for (const name of ["web-2", "web-3"]) {
      if (world.state(name) === "ready") world.serving.add(name);
    }
    await world.minutes(5);
    world.serving.delete("web-3");
    world.want("web-2");
    await world.minutes(60);
    world.want("web-2", NEW("web-3"));
    await world.minutes(15);
    world.serving.delete("web-2");
    world.want();
    await world.minutes(125);
  }

  it("ends the same wherever it is killed", async () => {
    const whole = new World();
    await life(whole);
    expect(whole.resources).toEqual([]);
    const calls = whole.calls.length;
    const changes = whole.calls.flatMap((call, i) => (call === "list" ? [] : [i + 1]));
    expect(changes.length).toBeGreaterThan(6);
    // Every call that isn't a list, and the lists around it.
    const points = new Set(changes.flatMap((i) => [i - 1, i, i + 1]));
    for (const at of points) {
      if (at < 1 || at > calls) continue;
      for (const when of ["before", "after"] as const) {
        const world = new World();
        world.kill = { at, when };
        await life(world);
        expect([at, when, world.resources]).toEqual([at, when, []]);
      }
    }
  }, 60_000);

  it("waits two minutes before it asks again for a server nobody saw", async () => {
    const world = new World().want(NEW("web-2"));
    world.kill = { at: 4, when: "before" };
    await world.run();
    expect(world.took()).toEqual(["create web-2"]);
    expect(world.state("web-2")).toBe("asked");
    await world.minutes(1);
    expect(world.took()).toEqual([]);
    await world.minutes(1);
    expect(world.took()).toEqual(["create web-2"]);
  });
});
