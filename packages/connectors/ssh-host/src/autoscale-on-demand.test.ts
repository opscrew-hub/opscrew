// Feature 100 (T10019): the scaling controller of copies whose servers are created on demand. It says
// in `pool.wanted` which servers it needs and reads in `pool.slots` which are there; the program that
// makes and deletes them is `opscrew-pool@<app>`.
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { type PoolRecipe, parsePoolSlots, parsePoolWanted } from "@opscrew/controllers";
import { BOOT, NOON, RECIPE, World } from "@opscrew/controllers/testing";
import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { Fleet, IMAGE, posix, T0, WEB, workersOf } from "./__fixtures__/fleet";
import { SH_AVAILABLE, shSyntax } from "./__fixtures__/helpers";
import {
  AUTOSCALE_POOL_SCRIPT_VERSION,
  AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION,
  AUTOSCALE_WORKERS_SCRIPT_VERSION,
  autoscaleRecipeText,
  autoscaleServiceDropInText,
  autoscaleStep,
  autoscaleStepScripts,
  parseAutoscaleFacts,
  planAutoscale,
  renderAutoscaleScript,
} from "./autoscale";
import { CREATED_COPIES_SCRIPT } from "./created-copies";
import { type DesiredAutoscale, DesiredAutoscaleSchema, type DesiredPool } from "./types";

const SLOW = 900_000;

function poolOf(...names: string[]): DesiredPool {
  const { schemaVersion, controller, app, environment, ...pool } = RECIPE;
  const [slot] = pool.slots;
  return {
    ...pool,
    slots: names.map((name) => ({ ...slot, name }) as PoolRecipe["slots"][0]),
    created: {
      interface: "wg-opscrew4",
      firstBoot: "#cloud-config\n",
      servers: names.map((name, i) => ({ name, address: `10.99.0.${12 + i}`, service: "app" })),
    },
  };
}

const WEB_POOL = {
  ...WEB,
  poolMode: "on-demand" as const,
  billing: "per-copy" as const,
  statelessCopies: ["web-2", "web-3"],
  maxCopies: 3,
  monthlyBudgetCap: { amount: 60, currency: "EUR" as const },
  pricing: {
    billing: "per-copy" as const,
    provider: "hetzner",
    serverType: "cpx22",
    unitMonthlyCost: 10,
    fixedMonthlyCost: 30,
    currency: "EUR" as const,
    asOf: "2026-12-23",
  },
  copies: ["web-2", "web-3"].map((name, i) => ({
    name,
    address: `10.99.0.${12 + i}`,
    sshPort: 22,
  })),
};

/** The web copies on demand, with `mailer`'s and `reports`' copies too when asked for. */
function web(workers = false): DesiredAutoscale {
  return DesiredAutoscaleSchema.parse({
    ...WEB_POOL,
    ...(workers ? { workers: MIXED } : {}),
    pool: poolOf("web-2", "web-3", ...(workers ? ["w-2", "w-3", "r-2"] : [])),
  });
}

const MIXED = workersOf([{ copies: ["w-2", "w-3"] }, { worker: "reports", copies: ["r-2"] }]);

function workers(more: Parameters<typeof workersOf>[0] = [{ copies: ["w-2", "w-3"] }]) {
  const { environment, copyKeySha256, nodeImage } = WEB;
  const scaled = workersOf(more);
  return DesiredAutoscaleSchema.parse({
    environment,
    copyKeySha256,
    nodeImage,
    workers: scaled,
    pool: poolOf(...scaled.servers.map((server) => server.name)),
  });
}

/** The fleet with its pool's two files. */
class Pool {
  private constructor(readonly fleet: Fleet) {}

  static async create(desired: DesiredAutoscale, slots: Record<string, string> = {}) {
    const pool = new Pool(await Fleet.create(desired));
    for (const worker of ["mailer", "reports"]) {
      pool.fleet.set("app", worker, 1);
      pool.fleet.backlog(worker, "echo 5");
    }
    pool.slots(slots);
    pool.says("");
    return pool;
  }

  /** What the program has: a state per name, with its server's id (12 when none is given). */
  slots(slots: Record<string, string>): void {
    this.fleet.write("apps/shop/.controllers/pool.slots", slotsText(slots, this.boot));
  }
  /** What names the server's start: `-` where nothing does. */
  get boot(): string {
    return this.fleet.read("boot_id").trim() || "-";
  }
  restart(boot = BOOT.replace(/1$/, "2")): void {
    this.fleet.write("boot_id", `${boot}\n`);
  }
  /** `pool.wanted` as an earlier run left it. */
  says(...lines: string[]): void {
    const text = lines.filter((line) => line !== "").map((line) => `${line}\n`);
    this.fleet.write(
      "apps/shop/.controllers/pool.wanted",
      `wanted 1 ${this.boot}\n${text.join("")}end\n`,
    );
  }
  file(name: string): string | undefined {
    const path = join(this.fleet.ctrl, name);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  }
  lose(...names: string[]): void {
    for (const name of names) rmSync(join(this.fleet.ctrl, name), { force: true });
  }
  /** `pool.wanted`'s lines, which the program must be able to read. */
  get wanted(): string[] {
    const text = this.file("pool.wanted");
    expect([text, parsePoolWanted(text)?.boot]).toEqual([text, this.boot]);
    return (text ?? "").split("\n").slice(1, -2);
  }
  get copies(): string[] {
    return (this.file("active-copies") ?? "").split("\n").filter((line) => line !== "");
  }
  /** Web copies that run what `app` runs. */
  runs(...names: string[]): void {
    for (const name of names) this.fleet.write(name, "true\n");
    this.stamped(...names);
  }
  /** Copies that `app` last saw on its own release. */
  stamped(...names: string[]): void {
    for (const name of names) this.fleet.write(`stamped-${name}`, "");
  }
  /** What the round before the lock finds of a server, whatever it is; undefined: what it sees. */
  found(name: string, verdict?: string): void {
    if (verdict !== undefined) this.fleet.write(`found-${name}`, `${verdict}\n`);
    else rmSync(join(this.fleet.root, `found-${name}`), { force: true });
  }
  has(what: string, yes = true, text = ""): void {
    if (yes) this.fleet.write(what, text);
    else rmSync(join(this.fleet.root, what), { force: true });
  }
  silent(name: string, silent = true): void {
    if (silent) this.fleet.write(`silent-${name}`, "");
    else rmSync(join(this.fleet.root, `silent-${name}`), { force: true });
  }
  cpu(percent: number): void {
    this.fleet.write("web-cpu", `${percent}\n`);
  }
  /** Which servers' copy commands a run asks. */
  asked(run: () => void): string[] {
    this.fleet.write("asked-ssh", "");
    run();
    const asked = this.fleet.read("asked-ssh").split("\n");
    rmSync(join(this.fleet.root, "asked-ssh"));
    return [...new Set(asked.map((line) => line.split(" ")[1] ?? ""))].filter((s) => s !== "");
  }
  get said(): string[] {
    return this.fleet.actions.map((a) => `${a.action}${a.alertOwner === true ? "!" : ""}`);
  }
  /** Opens an alert in `actions.log`, as an earlier run left it. */
  alert(holder = "i", controller = "autoscale"): void {
    const line = {
      time: "2026-10-12T09:00:00Z",
      controller,
      recipeHash: "a".repeat(64),
      action: "refused-state",
      reason: "x",
      holder,
      alertOwner: true,
    };
    const log = this.fleet.read("apps/shop/.controllers/actions.log");
    this.fleet.write("apps/shop/.controllers/actions.log", `${log}${JSON.stringify(line)}\n`);
  }
  get mark(): string {
    return (this.file("autoscale.run") ?? "").split(" ")[1] ?? "";
  }
}

function slotsText(slots: Record<string, string>, boot = BOOT): string {
  const lines = Object.entries(slots).map(([name, text]) => {
    const [state, id] = text.split(" ");
    return `${name} ${state} ${id ?? "12"} used 1 2 - 0\n`;
  });
  const text = `slots 1 ${lines.length} ${boot} ${NOON}\n${lines.join("")}end\n`;
  expect(parsePoolSlots(text)).toBeDefined();
  return text;
}

describe.runIf(SH_AVAILABLE)("web copies on servers made on demand", () => {
  it(
    "asks for a server, waits for its first boot, and only then starts a copy",
    async () => {
      const pool = await Pool.create(web());
      pool.cpu(95);
      expect(pool.asked(() => expect(pool.fleet.run(0)).toEqual([]))).toEqual([]);
      expect(pool.wanted).toEqual(["web-2 new"]);
      // The ask is no change: no cooldown, and the load counts from where it began.
      const hot = pool.fleet.state.cpuHotSinceMs;
      expect(hot).toBe(T0 * 1000);
      expect(pool.fleet.state).not.toHaveProperty("lastScaleAtMs");
      expect(pool.fleet.state).not.toHaveProperty("lease");

      let at = 0;
      for (const state of ["none -", "asked run-1", "making 12"]) {
        pool.slots({ "web-2": state });
        at += 60;
        expect(pool.asked(() => expect(pool.fleet.run(at)).toEqual([]))).toEqual([]);
        expect(pool.wanted).toEqual(["web-2 new"]);
      }
      pool.slots({ "web-2": "ready 12" });
      pool.silent("web-2");
      expect(pool.fleet.run(240)).toEqual([]);
      expect(pool.wanted).toEqual([`web-2 new 12 ${T0 + 240} 1`]);
      expect(pool.fleet.run(300)).toEqual([]);
      expect(pool.wanted).toEqual([`web-2 new 12 ${T0 + 240} 2`]);
      expect(pool.fleet.state).toMatchObject({ cpuHotSinceMs: hot });
      expect([pool.said, pool.mark]).toEqual([[], "ok"]);

      pool.silent("web-2", false);
      expect(pool.fleet.run(360)).toEqual(["start web-2", "curl", "edge upstreams"]);
      expect(pool.wanted).toEqual(["web-2 used"]);
      expect(pool.copies).toEqual(["web-2"]);
      expect(pool.fleet.state).toMatchObject({ lastScaleAtMs: (T0 + 360) * 1000 });
      expect(pool.said).toEqual(["scale-out"]);
      expect(pool.fleet.run(420)).toEqual([]);
      expect(pool.wanted).toEqual(["web-2 used"]);
    },
    SLOW,
  );

  it(
    "drops an ask once the load is gone, while no server is made",
    async () => {
      const pool = await Pool.create(web());
      pool.cpu(95);
      pool.fleet.run(0);
      pool.cpu(50);
      expect(pool.fleet.run(60)).toEqual([]);
      expect(pool.wanted).toEqual([]);
      // Made already: the server is there for the next copy until the program deletes it.
      pool.says("web-2 new");
      pool.slots({ "web-2": "making 12" });
      pool.fleet.run(120);
      expect(pool.wanted).toEqual(["web-2 new"]);
      pool.slots({ "web-2": "ready 12" });
      pool.fleet.run(180);
      expect(pool.wanted).toEqual([]);
    },
    SLOW,
  );

  it.each([
    [{ "web-2": "waiting 9", "web-3": "spare 13" }, ["start web-3", "curl", "edge upstreams"]],
    [{ "web-2": "spare 12", "web-3": "ready 13" }, ["start web-3", "curl", "edge upstreams"]],
    [{ "web-2": "none -", "web-3": "ready 13" }, ["start web-3", "curl", "edge upstreams"]],
    [{ "web-2": "waiting 9", "web-3": "none -" }, []],
  ])(
    "takes what is there before it asks for more, and never a slot that waits: %j",
    async (slots, events) => {
      const pool = await Pool.create(web(), slots);
      pool.cpu(95);
      expect(pool.fleet.run(0)).toEqual(events);
      expect(pool.wanted).toEqual([events.length > 0 ? "web-3 used" : "web-3 new"]);
    },
    SLOW,
  );

  it(
    "changes nothing when no slot can have a server now, and says no refusal",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "waiting 9", "web-3": "waiting -" });
      pool.cpu(95);
      expect(pool.fleet.run(0)).toEqual([]);
      expect([pool.wanted, pool.said, pool.mark]).toEqual([[], [], "ok"]);
    },
    SLOW,
  );

  it(
    "lets a server go only in a run that saw its copy stopped",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "ready 12" });
      pool.says("web-2 used");
      pool.runs("web-2");
      pool.cpu(5);
      pool.fleet.write("decision", `${JSON.stringify(SCALE_IN)}\n`);
      expect(pool.fleet.run(0)).toEqual(["edge upstreams", "stop web-2"]);
      expect(pool.wanted).toEqual(["web-2 used"]);
      rmSync(join(pool.fleet.root, "decision"));
      pool.cpu(50);
      expect(pool.fleet.run(60)).toEqual([]);
      expect(pool.wanted).toEqual([]);
    },
    SLOW,
  );

  it(
    "keeps a server whose copy ran and doesn't answer, looks at the others, and says so",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "ready 12", "web-3": "ready 13" });
      pool.says("web-2 used", "web-3 used");
      pool.runs("web-2");
      pool.silent("web-2");
      pool.cpu(95);
      for (const at of [0, 300]) {
        expect(pool.fleet.run(at)).toEqual([]);
        expect(pool.wanted).toEqual(["web-2 used"]);
      }
      expect(pool.said).toEqual(["refused-state", "refused-state!"]);
      expect(pool.fleet.actions[1]?.reason).toContain("web-2");
      // The program says it doesn't run any more: still not the controller's to give up.
      pool.slots({ "web-2": "down 12", "web-3": "spare 13" });
      pool.fleet.run(360);
      expect(pool.wanted).toEqual(["web-2 used"]);
      // One whose copy is known to be stopped holds nothing back when it is silent.
      pool.silent("web-2", false);
      pool.silent("web-3");
      pool.slots({ "web-2": "ready 12", "web-3": "spare 13" });
      expect(pool.fleet.run(420)).toEqual([]);
      expect([pool.wanted, pool.mark]).toEqual([["web-2 used"], "ok"]);
    },
    SLOW,
  );

  it(
    "gives up a server that never answered in 15 minutes, by its id and by how often it was asked",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "ready 12" });
      pool.silent("web-2");
      pool.found("web-2", "gone");
      // A clock that was put forward: the time alone gives nothing up.
      pool.says(`web-2 new 12 ${T0 - 7200} 3`);
      pool.fleet.run(0);
      expect(pool.wanted).toEqual([`web-2 new 12 ${T0 - 7200} 4`]);
      pool.says(`web-2 new 12 ${T0 + 7200} 20`);
      pool.fleet.run(60);
      expect(pool.wanted).toEqual([`web-2 new 12 ${T0 + 60} 21`]);
      pool.says(`web-2 new 12 ${T0 - 780} 14`);
      pool.fleet.run(120);
      expect(pool.wanted).toEqual(["web-2 failed 12"]);
      for (const state of ["ready 12", "leaving 12", "deleting 12"]) {
        pool.slots({ "web-2": state });
        pool.fleet.run(180);
        expect(pool.wanted).toEqual(["web-2 failed 12"]);
      }
      pool.slots({ "web-2": "waiting 12" });
      pool.fleet.run(240);
      expect(pool.wanted).toEqual([]);
      // Nor while the private network of `app` itself doesn't work.
      pool.found("web-2", "silent");
      pool.says(`web-2 new 12 ${T0 - 7200} 40`);
      pool.slots({ "web-2": "ready 12" });
      pool.fleet.run(270);
      expect(pool.wanted).toEqual([`web-2 new 12 ${T0 - 7200} 41`]);
      pool.found("web-2", "gone");
      // The next one under this name counts from its own first look.
      pool.says("web-2 failed 12");
      pool.slots({ "web-2": "ready 14" });
      pool.fleet.run(300);
      expect(pool.wanted).toEqual([`web-2 new 14 ${T0 + 300} 1`]);
      expect(pool.said).toEqual([]);
    },
    SLOW,
  );

  it.each(["asked run-9", "making 13", "leaving 13", "deleting 13"])(
    "changes no web copy while web-3 is %s, and goes on with the workers",
    async (state) => {
      const pool = await Pool.create(web(true), { "web-2": "ready 12", "web-3": state });
      pool.says("web-2 used", "web-3 new");
      pool.runs("web-2");
      pool.fleet.write("apps/shop/.controllers/active-copies", "web-2\n");
      pool.fleet.set("app", "mailer", 0);
      pool.fleet.backlog("mailer", "echo 50");
      pool.cpu(5);
      expect(pool.fleet.run(0)).toEqual(["start app mailer"]);
      expect(pool.copies).toEqual(["web-2"]);
      expect(pool.wanted).toContain("web-2 used");
      expect(pool.said).toEqual(["scale-out"]);
      // Nor does it take an ask of its own for the web: that would be a second change.
      pool.cpu(95);
      pool.fleet.backlog("mailer", "echo 5");
      expect(pool.fleet.run(60)).toEqual([]);
      expect(pool.wanted.filter((line) => line.startsWith("web-"))).toHaveLength(
        /^(asked|making)/.test(state) ? 2 : 1,
      );
    },
    SLOW,
  );

  it(
    "asks for another server when a create failed, and leaves what it may have made to the program",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "unsure -", "web-3": "none -" });
      pool.says("web-2 new");
      pool.cpu(95);
      expect(pool.fleet.run(0)).toEqual([]);
      expect(pool.wanted).toEqual(["web-3 new"]);
      expect(pool.said).toEqual([]);
    },
    SLOW,
  );

  it(
    "wants a server back that is about to go, when its copy runs after all",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "leaving 12" });
      pool.runs("web-2");
      expect(pool.fleet.run(0)).toEqual([]);
      expect(pool.wanted).toEqual(["web-2 used"]);
    },
    SLOW,
  );

  it.each([
    ["leaving 12", ["web-2 used"]],
    ["deleting 12", ["web-2 used"]],
    ["waiting 12", ["web-2 used"]],
  ])(
    "starts nothing on a server that became %s after it asked for it",
    async (state, wanted) => {
      const pool = await Pool.create(web(), { "web-2": "spare 12" });
      pool.cpu(95);
      pool.fleet.write("then-slots", slotsText({ "web-2": state }));
      const root = posix(pool.fleet.root);
      pool.fleet.write(
        "meanwhile.sh",
        `cp '${root}/then-slots' '${root}/apps/shop/.controllers/pool.slots'\n`,
      );
      expect(pool.fleet.run(0)).toEqual([]);
      expect(pool.wanted).toEqual(wanted);
      expect(pool.fleet.state).not.toHaveProperty("lastScaleAtMs");
      expect(pool.fleet.state).toMatchObject({ cpuHotSinceMs: T0 * 1000 });
      expect(pool.said).toEqual([]);
    },
    SLOW,
  );

  it(
    "changes nothing without the program's record, and leaves its own word as it is",
    async () => {
      const pool = await Pool.create(web(true), { "web-2": "ready 12" });
      pool.says("web-2 used");
      pool.runs("web-2");
      pool.cpu(95);
      const whole = pool.file("pool.slots") as string;
      for (const text of [undefined, "", whole.replace("end\n", ""), whole.replace("ready", "x")]) {
        if (text === undefined) pool.lose("pool.slots");
        else pool.fleet.write("apps/shop/.controllers/pool.slots", text);
        expect(pool.asked(() => expect(pool.fleet.run(0)).toEqual([]))).toEqual([]);
        expect([pool.wanted, pool.mark]).toEqual([["web-2 used"], "refused"]);
      }
      // Its own program alerts when it can't write the record.
      expect(pool.said).toEqual(["refused-state"]);
    },
    SLOW,
  );

  it(
    "waits without a word for the program's first run after the install",
    async () => {
      const pool = await Pool.create(web());
      pool.lose("pool.slots");
      pool.fleet.write("apps/shop/.controllers/pool.run", `${T0} new ${T0}\n`);
      pool.fleet.run(30);
      expect([pool.said, pool.mark]).toEqual([[], "unlisted"]);
      pool.fleet.write("apps/shop/.controllers/pool.run", `${T0 + 60} refused ${T0 + 60}\n`);
      pool.fleet.run(90);
      expect([pool.said, pool.mark]).toEqual([["refused-state"], "refused"]);
    },
    SLOW,
  );

  it.each([
    ["missing", undefined],
    ["cut short", `wanted 1 ${BOOT}\nweb-3 used\n`],
    ["damaged", `wanted 1 ${BOOT}\nweb-2 perhaps\nend\n`],
    // As in an image of the server from before web-2 and web-3, which was put back.
    ["from another start", `wanted 1 ${BOOT.replace(/1$/, "3")}\nend\n`],
    ["from an OpsCrew that didn't write the start", "wanted 1\nend\n"],
  ])(
    "looks at every server when its own word is %s: a copy that runs or can't be read stays wanted",
    async (_what, text) => {
      const pool = await Pool.create(web(true), {
        "web-2": "ready 12",
        "web-3": "ready 13",
        "w-2": "down 14",
        "w-3": "making 15",
        "r-2": "asked run-1",
      });
      pool.runs("web-2");
      pool.silent("web-3");
      pool.silent("w-2");
      if (text === undefined) pool.lose("pool.wanted");
      else pool.fleet.write("apps/shop/.controllers/pool.wanted", text);
      expect(pool.fleet.run(0)).toEqual([]);
      expect(pool.wanted.toSorted()).toEqual(["w-2 used", "w-3 new", "web-2 used", "web-3 used"]);
      pool.silent("web-3", false);
      pool.silent("w-2", false);
      pool.fleet.run(60);
      expect(pool.wanted.toSorted()).toEqual(["w-3 new", "web-2 used"]);
    },
    SLOW,
  );

  it(
    "takes a copy whose server is gone out of the front, and makes sure it isn't deleted if it comes back",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "ready 12", "web-3": "ready 13" });
      pool.says("web-2 used", "web-3 used");
      pool.runs("web-2", "web-3");
      pool.fleet.write("apps/shop/.controllers/active-copies", "web-2\nweb-3\n");
      pool.slots({ "web-2": "waiting 12", "web-3": "ready 13" });
      expect(pool.fleet.run(0)).toEqual(["edge upstreams"]);
      expect(pool.copies).toEqual(["web-3"]);
      expect(pool.wanted).toEqual(["web-2 gone", "web-3 used"]);
      expect(pool.fleet.run(60)).toEqual([]);
      expect(pool.wanted).toEqual(["web-2 gone", "web-3 used"]);
      // Back: its copy runs, so it stays, silent or not.
      pool.slots({ "web-2": "ready 12", "web-3": "ready 13" });
      pool.silent("web-2");
      pool.fleet.run(120);
      expect(pool.wanted).toEqual(["web-2 used", "web-3 used"]);
      pool.says("web-2 gone", "web-3 used");
      pool.slots({ "web-2": "none 12", "web-3": "ready 13" });
      pool.fleet.run(180);
      expect(pool.wanted).toEqual(["web-3 used"]);
    },
    SLOW,
  );

  it(
    "keeps the front's list when it can't be told that a server is gone, and tries again after the cooldown",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "waiting 12" });
      pool.says("web-2 used");
      pool.fleet.write("apps/shop/.controllers/active-copies", "web-2\n");
      const front = pool.fleet.read("apps/shop/.controllers/start.sh");
      pool.fleet.write("apps/shop/.controllers/start.sh", `${front}exit 1\n`);
      // An update may ask for a certificate, and those are limited.
      for (const [at, events] of [
        [0, ["edge upstreams"]],
        [60, []],
        [300, ["edge upstreams"]],
      ] as const) {
        expect(pool.fleet.run(at)).toEqual(events);
        expect(pool.copies).toEqual(["web-2"]);
        expect([pool.said, pool.mark]).toEqual([["refused-state!"], "refused"]);
      }
      pool.fleet.write("apps/shop/.controllers/start.sh", front);
      expect(pool.fleet.run(600)).toEqual(["edge upstreams"]);
      expect([pool.copies, pool.said]).toEqual([[], ["refused-state!", "scale-in"]]);
      expect(pool.fleet.state).not.toHaveProperty("upstreamsTriedAtMs");
    },
    SLOW,
  );

  it(
    "stops a copy that runs without traffic, after its drain time, and takes it first when it is hot",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "ready 12", "web-3": "ready 13" });
      pool.says("web-3 used");
      pool.runs("web-3");
      pool.fleet.write("apps/shop/.controllers/active-copies", "");
      const state = (ago: number) =>
        pool.fleet.write(
          "apps/shop/.controllers/autoscale.state.json",
          `{"armed":true,"cooldownSeconds":300,"activeStatelessCopies":[],"lastScaleAtMs":${(T0 - ago) * 1000}}\n`,
        );
      // An earlier run took it out of the front seconds ago and ended there.
      state(5);
      expect(pool.fleet.run(0)).toEqual([]);
      state(400);
      expect(pool.fleet.run(0)).toEqual(["stop web-3"]);
      expect(pool.said).toEqual(["scale-in"]);
      expect(pool.wanted).toEqual(["web-3 used"]);

      pool.runs("web-3");
      pool.cpu(95);
      expect(pool.fleet.run(60)).toEqual(["start web-3", "curl", "edge upstreams"]);
      expect(pool.copies).toEqual(["web-3"]);
    },
    SLOW,
  );

  it.each([
    ["held", ".snapshots/.held", ""],
    ["stopped", ".stopped", ""],
    ["stopped", ".maintenance", "{}"],
    ["paused", ".controllers/paused", "{}"],
  ])(
    "leaves its word alone while the app is %s: a server on its way gets ready and waits",
    async (mark, file, text) => {
      const pool = await Pool.create(web(), { "web-2": "making 12" });
      pool.says("web-2 new");
      pool.cpu(95);
      pool.fleet.write(`apps/shop/${file}`, text);
      for (const [at, state] of [
        [0, "making 12"],
        [7200, "ready 12"],
      ] as const) {
        pool.slots({ "web-2": state });
        expect(pool.asked(() => expect(pool.fleet.run(at)).toEqual([]))).toEqual([]);
        expect([pool.wanted, pool.mark]).toEqual([["web-2 new"], mark]);
      }
      rmSync(join(pool.fleet.root, "apps/shop", file));
      expect(pool.fleet.run(7260)).toEqual(["start web-2", "curl", "edge upstreams"]);
      expect(pool.wanted).toEqual(["web-2 used"]);
    },
    SLOW,
  );

  it(
    "asks for no server while app has no release for its copy, and takes back what it asked for",
    async () => {
      const pool = await Pool.create(web(true), { "web-3": "spare 12", "w-2": "spare 13" });
      rmSync(join(pool.fleet.ctrl, "created"), { recursive: true });
      pool.says("web-2 new");
      pool.cpu(95);
      pool.fleet.set("app", "mailer", 0);
      pool.fleet.backlog("mailer", "echo 500");
      const starts = [0, 300, 600].map((at) => {
        const events = pool.fleet.run(at);
        expect(pool.wanted).toEqual([]);
        return events.filter((event) => event.startsWith("start"));
      });
      // The load doesn't take the turn of a worker's copy on app, which needs no server.
      expect(starts).toEqual([["start app mailer"], [], []]);
      expect(pool.said).toEqual(["scale-out"]);
      // A deploy gave app one.
      pool.fleet.write("apps/shop/.controllers/created/image", `${IMAGE}\n`);
      expect(pool.fleet.run(900)).toContain("start web-3");
      expect(pool.wanted).toContain("web-3 used");
    },
    SLOW,
  );

  it(
    "starts no copy, says nothing and opens no alert once the pool is being taken away",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "spare 12" });
      const remove = `remove 1 ${BOOT}\nend\n`;
      pool.fleet.write("apps/shop/.controllers/pool.wanted", remove);
      pool.cpu(95);
      for (const at of [0, 60, 7200]) expect(pool.fleet.run(at)).toEqual([]);
      expect(pool.file("pool.wanted")).toBe(remove);
      // Cut off by a restart: nothing scales until the removal goes on, or a provision ends it.
      pool.restart();
      pool.slots({ "web-2": "spare 12" });
      expect(pool.fleet.run(7260)).toEqual([]);
      expect(pool.file("pool.wanted")).toBe(remove);
      // `refused-state` counts as an alert, also when nobody is told.
      expect([pool.said, pool.mark]).toEqual([[], "ok"]);
    },
    SLOW,
  );

  it(
    "waits after a restart until the program has looked, and says nothing of it",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "ready 12" });
      pool.says("web-2 used");
      pool.runs("web-2");
      pool.fleet.write("apps/shop/.controllers/active-copies", "web-2\n");
      pool.cpu(95);
      const before = pool.file("pool.wanted");
      pool.restart();
      expect(pool.asked(() => expect(pool.fleet.run(0)).toEqual([]))).toEqual([]);
      expect([pool.said, pool.mark, pool.file("pool.wanted")]).toEqual([[], "unlisted", before]);
      pool.slots({ "web-2": "ready 12", "web-3": "ready 13" });
      expect(pool.fleet.run(60)).toEqual(["start web-3", "curl", "edge upstreams"]);
      expect(pool.wanted).toEqual(["web-2 used", "web-3 used"]);
    },
    SLOW,
  );

  it.each([
    ["nothing", ""],
    ["that it never answered", `web-2 new 12 ${T0 - 7200} 20`],
    ["that it is given up", "web-2 failed 12"],
  ])(
    "gives up no server on the word of an earlier start: %s",
    async (_what, word) => {
      const pool = await Pool.create(web(), { "web-2": "ready 12" });
      pool.says(word);
      // Last seen on app's release: silence alone gives it up no more than that word does.
      pool.stamped("web-2");
      pool.silent("web-2");
      pool.restart();
      pool.slots({ "web-2": "ready 12" });
      for (const at of [0, 60, 1200]) {
        expect(pool.fleet.run(at)).toEqual([]);
        expect(pool.wanted).toEqual(["web-2 used"]);
      }
    },
    SLOW,
  );

  it.each([
    ["", "-"],
    ["not one\n", "-"],
    [`${BOOT}\n`, BOOT],
  ])(
    "writes which start its word is from, and `-` where nothing says so: %j",
    async (text, boot) => {
      const pool = await Pool.create(web());
      pool.fleet.write("boot_id", text);
      pool.fleet.write("apps/shop/.controllers/pool.slots", slotsText({}, boot));
      pool.cpu(95);
      for (const at of [0, 60]) {
        pool.fleet.run(at);
        expect(pool.file("pool.wanted")).toBe(`wanted 1 ${boot}\nweb-2 new\nend\n`);
      }
      expect([pool.said, pool.mark]).toEqual([[], "ok"]);
    },
    SLOW,
  );

  it(
    "leaves an app of the same server alone whose copies are on servers that stay",
    async () => {
      const fleet = await Fleet.create({ ...WEB, workers: workersOf() });
      fleet.write("autoscale.sh", renderAutoscaleScript({ workers: true, pool: true }));
      fleet.set("app", "mailer", 1);
      fleet.backlog("mailer", "echo 5");
      fleet.write("web-cpu", "95\n");
      expect(fleet.run(0)).toEqual(["start web-2", "curl", "edge upstreams"]);
      expect(existsSync(join(fleet.ctrl, "pool.wanted"))).toBe(false);
      fleet.write("silent-web-2", "");
      fleet.run(60);
      expect(fleet.actions.at(-1)).toMatchObject({ action: "refused-state" });
    },
    SLOW,
  );
});

describe.runIf(SH_AVAILABLE)("an alert, while a server may be there that no copy uses", () => {
  const LEFT = ["asked run-9", "unsure -", "making 13", "down 13", "leaving 13", "deleting 13"];

  it.each(LEFT)(
    "stays open for the web copies while web-3 is %s, and closes with only a spare",
    async (state) => {
      const pool = await Pool.create(web(), { "web-2": "ready 12", "web-3": state });
      pool.says("web-2 used");
      pool.runs("web-2");
      if (state.startsWith("down")) pool.silent("web-3");
      pool.fleet.write("apps/shop/.controllers/active-copies", "web-2\n");
      pool.alert();
      // The other program's alert is its own to close.
      pool.alert("h", "pool");
      for (const at of [0, 60]) expect(pool.fleet.run(at)).toEqual([]);
      expect(pool.said).toEqual(["refused-state!", "refused-state!"]);
      pool.silent("web-3", false);
      pool.slots({ "web-2": "ready 12", "web-3": "spare 13" });
      expect(pool.fleet.run(120)).toEqual(["edge upstreams"]);
      expect(pool.fleet.actions.slice(2)).toMatchObject([
        { controller: "autoscale", action: "resumed" },
      ]);
      expect(pool.fleet.run(180)).toEqual([]);
      expect(pool.said).toHaveLength(3);
    },
    SLOW,
  );

  it(
    "stays open while the program's record is missing or damaged",
    async () => {
      const pool = await Pool.create(web(true), { "web-2": "spare 12" });
      pool.alert();
      const whole = pool.file("pool.slots") as string;
      pool.lose("pool.slots");
      pool.fleet.run(0);
      pool.fleet.write("apps/shop/.controllers/pool.slots", whole.replace("end\n", ""));
      pool.fleet.run(60);
      expect(new Set(pool.said.map((line) => line.replace("!", "")))).toEqual(
        new Set(["refused-state"]),
      );
      pool.fleet.write("apps/shop/.controllers/pool.slots", whole);
      pool.fleet.run(120);
      expect(pool.said.at(-1)).toBe("resumed");
    },
    SLOW,
  );

  it.each(LEFT)(
    "stays open for a worker while its w-3 is %s, and closes with only a spare",
    async (state) => {
      const pool = await Pool.create(workers(), { "w-3": state });
      if (state.startsWith("down")) pool.silent("w-3");
      pool.alert("i:mailer");
      for (const at of [0, 60]) expect(pool.fleet.run(at)).toEqual([]);
      expect(pool.said).toEqual(["refused-state!"]);
      pool.silent("w-3", false);
      pool.slots({ "w-3": "spare 13" });
      pool.fleet.run(120);
      expect(pool.fleet.actions.slice(1)).toMatchObject([
        { action: "resumed", holder: "run-120:mailer" },
      ]);
    },
    SLOW,
  );

  it(
    "stays open after a worker's failed start until its server is gone, or the next start works",
    async () => {
      const failed = async () => {
        const pool = await Pool.create(workers(), { "w-2": "ready 12", "w-3": "waiting 13" });
        pool.fleet.backlog("mailer", "echo 50");
        pool.fleet.write("refuse-w-2", "opscrew-copy-control: refused release\n");
        pool.fleet.run(0);
        expect(pool.said).toEqual(["refused-state!"]);
        rmSync(join(pool.fleet.root, "refuse-w-2"));
        return pool;
      };
      const calm = await failed();
      calm.fleet.backlog("mailer", "echo 5");
      for (const [at, state] of [
        [60, "leaving 12"],
        [120, "deleting 12"],
      ] as const) {
        calm.slots({ "w-2": state, "w-3": "waiting 13" });
        calm.fleet.run(at);
        expect(calm.said).toEqual(["refused-state!"]);
      }
      calm.slots({ "w-2": "waiting 12", "w-3": "waiting 13" });
      calm.fleet.run(180);
      expect(calm.said).toEqual(["refused-state!", "resumed"]);

      // Its server went, so the next attempt asks for one first: the alert waits for that start.
      const busy = await failed();
      busy.slots({ "w-2": "none -", "w-3": "waiting 13" });
      for (const at of [60, 300, 360]) expect(busy.fleet.run(at)).toEqual([]);
      expect([busy.wanted, busy.said]).toEqual([["w-2 new"], ["refused-state!"]]);
      busy.slots({ "w-2": "ready 14", "w-3": "waiting 13" });
      expect(busy.fleet.run(420)).toEqual(["start w-2 mailer"]);
      expect(busy.said).toEqual(["refused-state!", "scale-out"]);
    },
    SLOW,
  );
});

const SCALE_IN = {
  action: "scale-in",
  targetCopies: 1,
  targetActiveCopies: [],
  removeCopy: "web-2",
  reason: "calm",
};

describe.runIf(SH_AVAILABLE)("workers' copies on servers made on demand", () => {
  it(
    "asks for a server, starts its copy there, and lets it go two runs after the stop",
    async () => {
      const pool = await Pool.create(workers());
      pool.fleet.backlog("mailer", "echo 50");
      expect(pool.asked(() => expect(pool.fleet.run(0)).toEqual([]))).toEqual([]);
      expect(pool.wanted).toEqual(["w-2 new"]);
      expect(pool.fleet.state.workers[0]).not.toHaveProperty("scaledAtMs");
      expect(pool.fleet.state.workers[0]).toMatchObject({ side: "high", sideSinceMs: T0 * 1000 });
      pool.slots({ "w-2": "making 12" });
      expect(pool.fleet.run(60)).toEqual([]);
      pool.slots({ "w-2": "ready 12" });
      pool.silent("w-2");
      expect(pool.fleet.run(120)).toEqual([]);
      expect(pool.wanted).toEqual([`w-2 new 12 ${T0 + 120} 1`]);
      expect([pool.said, pool.mark]).toEqual([[], "ok"]);
      pool.silent("w-2", false);
      expect(pool.fleet.run(180)).toEqual(["start w-2 mailer"]);
      expect(pool.wanted).toEqual(["w-2 used"]);
      expect(pool.fleet.active()).toEqual(["app", "w-2"]);

      pool.fleet.backlog("mailer", "echo 0");
      expect(pool.fleet.run(600)).toEqual(["stop w-2 mailer"]);
      expect(pool.fleet.run(660)).toEqual([]);
      expect(pool.wanted).toEqual(["w-2 used"]);
      pool.fleet.set("w-2", "mailer", 0);
      expect(pool.fleet.run(720)).toEqual([]);
      expect(pool.wanted).toEqual([]);
      expect(pool.said).toEqual(["scale-out", "scale-in", "drained"]);
    },
    SLOW,
  );

  it(
    "starts on app before any other server, then where a server is",
    async () => {
      const pool = await Pool.create(workers([{ copies: ["w-2", "w-3"], minCopies: 0 }]), {
        "w-3": "spare 13",
      });
      pool.fleet.set("app", "mailer", 0);
      pool.fleet.backlog("mailer", "echo 50");
      expect(pool.fleet.run(0)).toEqual(["start app mailer"]);
      expect(pool.wanted).toEqual([]);
      expect(pool.fleet.run(300)).toEqual(["start w-3 mailer"]);
      expect(pool.wanted).toEqual(["w-3 used"]);
      expect(pool.fleet.run(600)).toEqual([]);
      expect(pool.wanted.toSorted()).toEqual(["w-2 new", "w-3 used"]);
    },
    SLOW,
  );

  it(
    "changes no copy of a worker whose server is on its way, and goes on with the others",
    async () => {
      const pool = await Pool.create(web(true), { "w-2": "making 12", "r-2": "ready 14" });
      pool.says("w-2 new");
      pool.fleet.backlog("mailer", "echo 0");
      pool.fleet.set("w-3", "mailer", 1);
      pool.fleet.backlog("reports", "echo 50");
      expect(pool.fleet.run(0)).toEqual(["start r-2 reports"]);
      expect(pool.wanted.toSorted()).toEqual(["r-2 used", "w-2 new"]);
      pool.cpu(95);
      expect(pool.fleet.run(60)).toEqual([]);
      expect(pool.wanted.toSorted()).toEqual(["r-2 used", "w-2 new", "web-2 new"]);
    },
    SLOW,
  );

  it(
    "keeps every name when the web copies' part ends early",
    async () => {
      const pool = await Pool.create(web(true), { "web-2": "ready 12", "w-2": "ready 14" });
      pool.says("web-2 used", "w-2 used");
      pool.silent("web-2");
      pool.fleet.set("w-2", "mailer", 1);
      pool.fleet.write("apps/shop/.controllers/active-workers/mailer", "app\nw-2\n");
      expect(pool.fleet.run(0)).toEqual([]);
      expect(pool.wanted.toSorted()).toEqual(["w-2 used", "web-2 used"]);
    },
    SLOW,
  );

  it(
    "goes on without a word when the plan drops every worker",
    async () => {
      const pool = await Pool.create(web(true));
      pool.fleet.run(0);
      expect(pool.fleet.state.workers).toHaveLength(2);
      // What provision puts there then. The controller's state file stays as it was.
      pool.fleet.write("apps/shop/.controllers/autoscale.json", autoscaleRecipeText("shop", web()));
      for (const at of [60, 120]) {
        expect(pool.fleet.run(at)).toEqual([]);
        expect([pool.said, pool.mark]).toEqual([[], "ok"]);
        expect(pool.fleet.state).not.toHaveProperty("workers");
      }
    },
    SLOW,
  );

  it(
    "ends a stop whose server is gone",
    async () => {
      const pool = await Pool.create(workers(), { "w-2": "ready 12" });
      pool.says("w-2 used");
      pool.fleet.set("w-2", "mailer", 1);
      pool.fleet.write("apps/shop/.controllers/active-workers/mailer", "app\nw-2\n");
      pool.fleet.backlog("mailer", "echo 0");
      expect(pool.fleet.run(0)).toEqual(["stop w-2 mailer"]);
      pool.slots({ "w-2": "waiting 12" });
      expect(pool.fleet.run(60)).toEqual([]);
      expect(pool.fleet.active()).toEqual(["app"]);
      expect(pool.wanted).toEqual(["w-2 gone"]);
      expect(pool.fleet.state.workers[0]).not.toHaveProperty("draining");
      expect(pool.fleet.actions.at(-1)?.reason).toContain("is gone");
    },
    SLOW,
  );

  it(
    "keeps a server whose worker ran and doesn't answer, and says so",
    async () => {
      const pool = await Pool.create(workers(), { "w-2": "ready 12", "w-3": "ready 13" });
      pool.says("w-2 used", "w-3 used");
      pool.stamped("w-2");
      pool.silent("w-2");
      for (const at of [0, 300]) {
        expect(pool.fleet.run(at)).toEqual([]);
        expect(pool.wanted).toEqual(["w-2 used"]);
      }
      expect([pool.said, pool.mark]).toEqual([["refused-state!"], "refused"]);
    },
    SLOW,
  );
});

describe.runIf(SH_AVAILABLE)("the release and the settings of created copies", () => {
  it(
    "has every copy brought up to date before it takes the app's lock, also while it only waits",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "ready 12" });
      pool.fleet.run(0);
      expect(pool.fleet.read("rounds")).toBe("round 600\n");
      for (const file of ["apps/shop/.controllers/paused", "locked"]) {
        pool.has(file, true, "{}");
        pool.fleet.run(60);
        pool.has(file, false);
      }
      expect(pool.fleet.read("rounds")).toBe("round 600\n".repeat(3));
      // It took minutes, and a new recipe was approved meanwhile: the next run reads that one.
      const { root } = pool.fleet;
      const recipe = `${posix(root)}/apps/shop/.controllers/autoscale.json`;
      pool.has(
        "in-round.sh",
        true,
        `echo ${T0 + 500} > '${posix(root)}/now'; echo >> '${recipe}'\n`,
      );
      pool.cpu(95);
      expect(pool.fleet.run(120)).toEqual([]);
      expect([pool.wanted, pool.said]).toEqual([[], []]);
      pool.has("in-round.sh", true, `echo ${T0 + 900} > '${posix(root)}/now'\n`);
      pool.fleet.run(180);
      expect(pool.fleet.state).toMatchObject({ lastScaleAtMs: (T0 + 900) * 1000 });
    },
    SLOW,
  );

  it(
    "leaves a copy alone while a deploy brings it along: it keeps its server and gets no other change",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "ready 12", "web-3": "ready 13" });
      pool.says("web-2 used");
      pool.fleet.write("apps/shop/.controllers/active-copies", "web-2\n");
      // Between two containers it would say that nothing runs, and its server would go.
      pool.has("at-work-web-2");
      pool.cpu(95);
      expect(pool.asked(() => expect(pool.fleet.run(0)).toEqual([]))).toEqual(["web-3"]);
      expect([pool.wanted, pool.copies, pool.said]).toEqual([["web-2 used"], ["web-2"], []]);
      expect(pool.fleet.state).toMatchObject({ activeStatelessCopies: ["web-2"] });
      pool.has("at-work-web-2", false);
      pool.runs("web-2");
      expect(pool.fleet.run(60)).toEqual(["start web-3", "curl", "edge upstreams"]);
      expect(pool.wanted.toSorted()).toEqual(["web-2 used", "web-3 used"]);

      const worker = await Pool.create(workers(), { "w-2": "ready 12", "w-3": "ready 13" });
      worker.says("w-2 used");
      worker.fleet.write("apps/shop/.controllers/active-workers/mailer", "app\nw-2\n");
      worker.fleet.backlog("mailer", "echo 0");
      worker.has("at-work-w-2");
      expect(worker.asked(() => expect(worker.fleet.run(0)).toEqual([]))).toEqual(["w-3"]);
      expect([worker.wanted, worker.fleet.active()]).toEqual([["w-2 used"], ["app", "w-2"]]);
      worker.has("at-work-w-2", false);
      worker.fleet.set("w-2", "mailer", 1);
      expect(worker.fleet.run(60)).toEqual(["stop w-2 mailer"]);
      expect(worker.wanted).toEqual(["w-2 used"]);
    },
    SLOW,
  );

  it(
    "starts a copy once its image and files are there, and says why one didn't start",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "ready 12" });
      pool.cpu(95);
      pool.has("unprepared-web-2");
      expect(pool.fleet.run(0)).toEqual(["unprepared web-2"]);
      // The next run's round sends them: this wasn't an attempt.
      expect([pool.wanted, pool.copies, pool.said]).toEqual([["web-2 used"], [], []]);
      expect(pool.fleet.state).not.toHaveProperty("lastScaleAtMs");
      pool.has("unprepared-web-2", false);
      pool.has("broken-web-2", true, "The new version did not pass its health check.\n");
      expect(pool.fleet.run(60, 1)).toEqual([]);
      expect([pool.copies, pool.said]).toEqual([[], ["refused-state!"]]);
      expect(pool.fleet.actions[0]?.reason).toContain(
        "Starting copy web-2 failed: The new version did not pass its health check.",
      );
      const worker = await Pool.create(workers(), { "w-2": "ready 12" });
      worker.fleet.backlog("mailer", "echo 50");
      worker.has("unprepared-w-2");
      expect(worker.fleet.run(0)).toEqual(["unprepared w-2"]);
      expect(worker.said).toEqual([]);
      worker.has("unprepared-w-2", false);
      worker.has("broken-w-2", true, "Docker didn't start it.\n");
      worker.fleet.run(60);
      expect(worker.fleet.actions.at(-1)?.reason).toContain("failed: Docker didn't start it.");
    },
    SLOW,
  );

  it(
    "gives requests only to a copy on the current release when the list of those that serve is lost",
    async () => {
      const pool = await Pool.create(web(), { "web-2": "ready 12", "web-3": "ready 13" });
      pool.says("web-2 used", "web-3 used");
      pool.runs("web-2", "web-3");
      pool.found("web-3", "out its files didn't get there.");
      pool.fleet.run(0);
      expect(pool.copies).toEqual(["web-2"]);
      expect(pool.said).toContain("refused-state!");
      expect(pool.fleet.actions[0]?.reason).toContain("web-3 isn't on the release");
      expect(pool.fleet.actions[0]?.reason).toContain("its files didn't get there.");
    },
    SLOW,
  );

  it(
    "gives up a server at once that is silent for minutes on another release, and asks for a new one",
    async () => {
      const pool = await Pool.create(web(true), { "web-2": "ready 12", "w-2": "ready 14" });
      pool.says("web-2 used", "w-2 used");
      pool.runs("web-2");
      pool.fleet.write("apps/shop/.controllers/active-copies", "");
      pool.fleet.set("w-2", "mailer", 1);
      pool.fleet.write("apps/shop/.controllers/active-workers/mailer", "app\nw-2\n");
      for (const name of ["web-2", "w-2"]) {
        pool.silent(name);
        pool.found(name, "silent");
      }
      pool.fleet.run(0);
      expect(pool.wanted.toSorted()).toEqual(["w-2 used", "web-2 used"]);
      for (const name of ["web-2", "w-2"]) pool.found(name, "gone");
      pool.fleet.run(60);
      expect(pool.wanted.toSorted()).toEqual(["w-2 failed 14", "web-2 failed 12"]);
      const reasons = pool.fleet.actions.map((action) => String(action.reason));
      for (const name of ["web-2", "w-2"]) {
        expect(
          reasons.filter((r) => r.startsWith(`The server ${name} hasn't answered`)),
        ).toHaveLength(1);
      }
      // They answer again before they are deleted: they go all the same, and nothing starts there.
      for (const name of ["web-2", "w-2"]) {
        pool.silent(name, false);
        pool.found(name);
      }
      expect(pool.fleet.run(120)).toEqual([]);
      expect(pool.wanted.toSorted()).toEqual(["w-2 failed 14", "web-2 failed 12"]);
    },
    SLOW,
  );

  it(
    "replaces a server that an earlier first-boot file made in a quiet moment, one at a time",
    async () => {
      const desired = web();
      const pool = await Pool.create(desired, { "web-2": "ready 12", "web-3": "ready 13" });
      pool.says("web-2 used", "web-3 used");
      pool.runs("web-2", "web-3");
      pool.fleet.write("apps/shop/.controllers/active-copies", "web-2\nweb-3\n");
      for (const name of ["web-2", "web-3"]) pool.found(name, "old");
      pool.cpu(95);
      expect(pool.fleet.run(0)).toEqual([]);
      pool.cpu(50);
      expect(pool.fleet.run(60)).toEqual(["edge upstreams", "stop web-2"]);
      expect(pool.copies).toEqual(["web-3"]);
      expect(pool.fleet.actions.at(-1)?.reason).toContain("made before the last change");
      // Stopped and made by the earlier file: it goes, and nothing starts there again.
      pool.found("web-2", "gone");
      expect(pool.fleet.run(120)).toEqual([]);
      expect(pool.wanted).toEqual(["web-2 failed 12", "web-3 used"]);
      pool.slots({ "web-2": "waiting 12", "web-3": "ready 13" });
      expect(pool.fleet.run(180)).toEqual([]);
      expect(pool.fleet.run(420)).toEqual(["edge upstreams", "stop web-3"]);
    },
    SLOW,
  );

  it(
    "ends a worker's last job on such a server, also when the recipe keeps that many",
    async () => {
      const pool = await Pool.create(workers([{ copies: ["w-2", "w-3"], minCopies: 2 }]), {
        "w-2": "ready 12",
      });
      pool.says("w-2 used");
      pool.fleet.set("w-2", "mailer", 1);
      pool.fleet.write("apps/shop/.controllers/active-workers/mailer", "app\nw-2\n");
      pool.found("w-2", "old");
      expect(pool.fleet.run(0)).toEqual(["stop w-2 mailer"]);
      expect(pool.fleet.actions.at(-1)?.reason).toContain("made before the last change");
      pool.fleet.set("w-2", "mailer", 0);
      pool.found("w-2", "gone");
      pool.fleet.run(60);
      expect(pool.wanted).toContain("w-2 failed 12");
    },
    SLOW,
  );
});

/** The controller and the program together, minute by minute, each with its own clock. */
class Both {
  readonly world: World;
  /** `app`'s clock against the provider's, in seconds. */
  skew = 0;
  /** Seconds from a create to a copy command that answers; undefined never. */
  answers: number | undefined = 120;
  controller = true;
  private constructor(readonly pool: Pool) {
    this.world = new World({ slots: poolOf("web-2", "web-3").slots });
    this.world.wanted = undefined;
    this.world.between = () => this.exchange();
  }

  static async create(): Promise<Both> {
    const both = new Both(await Pool.create(web()));
    both.pool.lose("pool.wanted");
    return both;
  }

  get minute(): number {
    return (this.world.now - NOON) / 60;
  }

  private exchange(): void {
    if (this.world.slots !== undefined) {
      this.pool.fleet.write("apps/shop/.controllers/pool.slots", this.world.slots);
    }
    this.world.wanted = this.pool.file("pool.wanted");
  }

  /** What each server's copy command and its copy do now. */
  private servers(): void {
    for (const name of ["web-2", "web-3"]) {
      const [server] = this.world.servers(name);
      const age = server ? this.world.now - Date.parse(server.createdAt) / 1000 : -1;
      const up = server?.ready === true && this.answers !== undefined && age >= this.answers;
      this.pool.silent(name, !up);
      // A new server has no copy yet.
      if (server === undefined) {
        this.pool.fleet.write(name, "false\n");
        this.pool.has(`stamped-${name}`, false);
      }
      if (this.pool.fleet.read(name) === "true\n") this.world.serving.add(name);
      else this.world.serving.delete(name);
    }
  }

  /** Every file of the controllers on `app`, as an image of it has them. */
  image(): Map<string, string> {
    const { ctrl } = this.pool.fleet;
    return new Map(
      readdirSync(ctrl)
        .filter((name) => statSync(join(ctrl, name)).isFile())
        .map((name) => [name, readFileSync(join(ctrl, name), "utf8")]),
    );
  }

  /** `app` starts again, from an image that was put back when there is one. */
  restart(image?: Map<string, string>): void {
    const { fleet } = this.pool;
    if (image !== undefined) {
      this.pool.lose(...this.image().keys());
      for (const [name, text] of image) fleet.write(`apps/shop/.controllers/${name}`, text);
    }
    this.world.restart({
      wanted: this.pool.file("pool.wanted"),
      slots: this.pool.file("pool.slots"),
    });
    fleet.write("boot_id", `${this.world.bootId}\n`);
  }

  async minutes(count: number, step = 1): Promise<void> {
    for (let i = 0; i < count; i += step) {
      this.world.now += 60 * step;
      this.servers();
      if (this.controller) this.pool.fleet.run(this.world.now - NOON + this.skew);
      this.servers();
      this.exchange();
      await this.world.run();
      this.exchange();
    }
  }
}

describe.runIf(SH_AVAILABLE)("the controller and the program that makes the servers", () => {
  it(
    "makes one server for a busy site, uses it again within its hour, and deletes it at its end",
    async () => {
      const both = await Both.create();
      both.pool.cpu(95);
      await both.minutes(8);
      expect(both.pool.copies).toEqual(["web-2"]);
      both.pool.cpu(40);
      await both.minutes(5);
      expect(both.world.took()).toEqual(["create web-2"]);
      both.pool.cpu(5);
      await both.minutes(6);
      expect([both.pool.copies, both.pool.wanted]).toEqual([[], []]);
      expect(both.world.state("web-2")).toBe("spare");
      both.pool.cpu(95);
      await both.minutes(3);
      expect(both.pool.copies).toEqual(["web-2"]);
      expect(both.world.took()).toEqual([]);
      both.pool.cpu(5);
      await both.minutes(8);
      both.pool.cpu(40);
      while (both.minute < 54) await both.minutes(1);
      expect(both.world.servers()).toHaveLength(1);
      await both.minutes(6);
      expect(both.world.took()).toEqual(["delete web-2"]);
      expect(both.world.servers()).toEqual([]);
    },
    SLOW,
  );

  it.each([
    [0, 0],
    [1, 0],
    [2, 0],
    [1, 3600],
    [1, -3600],
  ])(
    "deletes no server that serves when every file on app is lost, with %i copies and a clock %i s off",
    async (copies, skew) => {
      const both = await Both.create();
      both.skew = 7200;
      if (copies > 0) {
        both.pool.cpu(95);
        while (both.pool.copies.length < copies) await both.minutes(1);
      }
      both.pool.cpu(40);
      both.world.took();
      both.skew += skew;
      both.pool.lose("pool.wanted", "pool.slots", "autoscale.state.json", "active-copies");
      both.world.slots = undefined;
      both.world.wanted = undefined;
      await both.minutes(70);
      expect(both.world.took()).toEqual([]);
      expect(both.world.servers()).toHaveLength(copies);
      expect(both.pool.copies).toHaveLength(copies);
    },
    SLOW,
  );

  it.each([[true], [false]])(
    "deletes no server made after the image that app was put back from (it runs: %s)",
    async (runs) => {
      const both = await Both.create();
      await both.minutes(3);
      const image = both.image();
      both.pool.cpu(95);
      while (both.pool.copies.length < 1) await both.minutes(1);
      both.pool.cpu(40);
      both.world.took();
      if (!runs) for (const server of both.world.servers()) server.ready = false;
      both.world.boots = undefined;
      both.restart(image);
      expect(both.pool.copies).toEqual([]);
      if (runs) both.pool.cpu(95);
      await both.minutes(4);
      both.pool.cpu(40);
      await both.minutes(130);
      expect(both.world.took()).toEqual([]);
      expect(both.world.servers("web-2")).toHaveLength(1);
      expect(both.pool.wanted).toEqual(["web-2 used"]);
      expect(both.pool.copies).toEqual(runs ? ["web-2"] : []);
    },
    SLOW,
  );

  it(
    "goes on within minutes after a plain restart, with what runs and with what it needs",
    async () => {
      const both = await Both.create();
      both.pool.cpu(95);
      while (both.pool.copies.length < 1) await both.minutes(1);
      both.pool.cpu(40);
      await both.minutes(6);
      both.world.took();
      both.restart();
      both.pool.cpu(95);
      await both.minutes(3);
      expect(both.world.took()).toEqual(["create web-3"]);
      await both.minutes(6);
      expect(both.pool.copies).toEqual(["web-2", "web-3"]);
      expect(both.pool.said).not.toContain("refused-state!");
    },
    SLOW,
  );

  it(
    "gives up a server that never answers, and makes the next one after its paid hour",
    async () => {
      const both = await Both.create();
      both.answers = undefined;
      both.pool.cpu(95);
      while (both.world.servers("web-2").length === 0) await both.minutes(1);
      const from = both.minute;
      while (both.world.servers("web-2").length > 0) await both.minutes(1);
      expect(both.minute - from).toBeGreaterThanOrEqual(15);
      expect(both.minute - from).toBeLessThan(25);
      both.answers = 120;
      // Meanwhile the other slot serves.
      await both.minutes(8);
      expect(both.pool.copies).toEqual(["web-3"]);
      expect(both.world.took()).toEqual(["create web-2", "delete web-2", "create web-3"]);
    },
    SLOW,
  );

  it(
    "logs under its own name, so none of its lines closes an alert of the program's",
    async () => {
      const both = await Both.create();
      const { fleet } = both.pool;
      // The two write one log, each under its own name.
      const alert = {
        time: "2026-10-12T10:00:00Z",
        controller: "pool",
        recipeHash: "a".repeat(64),
        action: "refused-state",
        reason: "No server could be made for web-2.",
        holder: "h",
        alertOwner: true,
      };
      fleet.write("apps/shop/.controllers/actions.log", `${JSON.stringify(alert)}\n`);
      both.pool.cpu(95);
      await both.minutes(8);
      expect(both.pool.copies).toEqual(["web-2"]);
      const log = both.pool.file("actions.log") ?? "";
      const lines = log.split("\n").filter((line) => line !== "");
      expect(lines.length).toBeGreaterThan(1);
      const own = lines.filter((line) => line.includes('"controller":"pool"'));
      expect(own).toEqual([JSON.stringify(alert)]);
      expect(lines.at(-1)).toContain('"controller":"autoscale"');
    },
    SLOW,
  );

  it(
    "keeps a server that serves while the controller doesn't run, for as long as that is",
    async () => {
      const both = await Both.create();
      both.pool.cpu(95);
      while (both.pool.copies.length < 1) await both.minutes(1);
      both.pool.cpu(40);
      both.controller = false;
      await both.minutes(130);
      expect(both.world.took()).toEqual(["create web-2"]);
    },
    SLOW,
  );
});

describe("the controller of a pool on demand in a host plan", () => {
  const desired = web(true);

  it("installs the script for servers on demand, and says so in root's drop-in", () => {
    for (const each of [web(), desired, workers()]) {
      const plan = planAutoscale({ app: "shop", desired: each });
      expect(plan.steps.map((step) => step.id)).toEqual(["pool", "pool-rehearsal", "autoscale"]);
      const step = plan.steps[2];
      if (step === undefined) throw new Error("no step");
      expect(step.params).toMatchObject({
        onDemand: "wg-opscrew4",
        scriptVersion: AUTOSCALE_POOL_SCRIPT_VERSION,
      });
      const scripts = autoscaleStepScripts(step);
      for (const script of [scripts.check, scripts.apply, scripts.verify]) {
        expect(shSyntax(script)).toEqual({ ok: true, stderr: "" });
      }
      const files = (scripts.payload ?? "").split("\n").map((l) => Buffer.from(l, "base64"));
      const script = files[0]?.toString("utf8") ?? "";
      expect(shSyntax(script)).toEqual({ ok: true, stderr: "" });
      expect(script).toContain(`version ${AUTOSCALE_POOL_SCRIPT_VERSION}\n`);
      const dropIn = files[4]?.toString("utf8");
      expect(dropIn).toContain("\nEnvironment=OPSCREW_POOL=yes\n");
      // Root says whether the private network works, before every run, and never stops one.
      expect(dropIn).toContain(
        `\nExecStartPre=+-/bin/sh ${CREATED_COPIES_SCRIPT} shop tunnel wg-opscrew4\n`,
      );
      expect(dropIn).toContain("\nTimeoutStartSec=2700\n");
      expect(files[6]?.toString("utf8")).toBe(autoscaleRecipeText("shop", each));
    }
  });

  it("is in place once its files are, and a controller of kept servers isn't", () => {
    const step = planAutoscale({ app: "shop", desired }).steps[2];
    const file = (sha256: unknown) => ({ mode: "644", owner: "root", sha256: String(sha256) });
    const { params } = step ?? { params: {} as Record<string, unknown> };
    const dropIn = (pool: boolean) =>
      sha256Hex(
        autoscaleServiceDropInText({
          app: "shop",
          recipeSha256: String(params.recipeSha256),
          bundleSha256: String(params.bundleSha256),
          copyKeySha256: desired.copyKeySha256,
          nodeImage: desired.nodeImage,
          workers: true,
          ...(pool ? { pool: { interface: "wg-opscrew4" } } : {}),
        }),
      );
    const facts = (pool: boolean) => ({
      ...parseAutoscaleFacts(`version ${AUTOSCALE_POOL_SCRIPT_VERSION}`),
      script: { ...file(params.scriptSha256), mode: "755" },
      bundle: file(params.bundleSha256),
      service: file(params.serviceSha256),
      timer: file(params.timerSha256),
      instances: [
        {
          app: "shop",
          dropIn: file(dropIn(pool)),
          timerDropIn: file(
            sha256Hex(
              [
                "# /etc/systemd/system/opscrew-autoscale@shop.timer.d/interval.conf",
                "# Managed by OpsCrew: approved timer interval for shop (ADR 0042 D10).",
                "[Timer]",
                "OnUnitActiveSec=",
                "OnUnitActiveSec=60s",
                "",
              ].join("\n"),
            ),
          ),
          recipe: file(params.recipeSha256),
          timer: { enabled: true, active: true },
        },
      ],
    });
    expect(autoscaleStep(facts(true), "shop", desired)?.state).toBe("in-place");
    expect(autoscaleStep(facts(false), "shop", desired)?.state).toBe("change");
  });

  it("has one text, whatever the copies on demand are", () => {
    const text = renderAutoscaleScript({ pool: true });
    expect(renderAutoscaleScript({ pool: true, workers: false })).toBe(text);
    expect(renderAutoscaleScript({ pool: true, workers: true })).toBe(text);
    const hashes = [web(), workers(), desired].map(
      (each) => planAutoscale({ app: "shop", desired: each }).steps[2]?.params.scriptSha256,
    );
    expect(new Set(hashes)).toEqual(new Set([sha256Hex(text)]));
  });

  it("keeps the controller of kept servers as it was, and can put it back after a pool", () => {
    for (const script of [renderAutoscaleScript(), renderAutoscaleScript({ workers: true })]) {
      expect(script).not.toMatch(/OPSCREW_POOL|pool\.(wanted|slots)|on-demand|provisioned/);
    }
    const kept = { ...WEB, workers: workersOf() };
    const step = planAutoscale({ app: "shop", desired: kept }).steps[0];
    expect(step?.params).not.toHaveProperty("onDemand");
    expect(step?.params).toMatchObject({ scriptVersion: AUTOSCALE_WORKERS_SCRIPT_VERSION });
    const facts = (version: number) =>
      parseAutoscaleFacts(`version ${version}\nscript 755 root ${"9".repeat(64)}`);
    expect(autoscaleStep(facts(AUTOSCALE_POOL_SCRIPT_VERSION), "shop", kept)?.state).toBe("change");
    expect(
      autoscaleStep(facts(AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION + 1), "shop", kept)?.state,
    ).toBe("blocked");
  });

  it("refuses copies on demand without their pool, and a copy the pool doesn't have", () => {
    const { pool, ...without } = web();
    expect(DesiredAutoscaleSchema.safeParse(without).success).toBe(false);
    expect(DesiredAutoscaleSchema.safeParse({ ...without, pool, poolMode: "kept" }).success).toBe(
      false,
    );
    expect(DesiredAutoscaleSchema.safeParse({ ...without, pool: poolOf("web-2") }).success).toBe(
      false,
    );
    const { pool: _pool, ...alone } = workers();
    expect(DesiredAutoscaleSchema.safeParse({ ...alone, pool: poolOf("w-2") }).success).toBe(false);
  });
});
