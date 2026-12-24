import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { newPoolSlots, poolWantedText } from "./pool";
import { BOOT, NOON, RECIPE, refusal, World } from "./pool.test-world";
import { type PoolProvider, poolProgram, poolProgramInput } from "./pool-program";

const TOKEN = fakeSecret("hcloud-token");
const FIRST_BOOT = `#cloud-config\nwrite_files: [${fakeSecret("hcloud-token", "boot")}]\n`;
const recipeText = (recipe: object = RECIPE) => `${JSON.stringify(recipe, null, 2)}\n`;

function setup() {
  const world = new World();
  world.bootData = FIRST_BOOT;
  const given: unknown[] = [];
  const provider: PoolProvider = {
    id: "hetzner",
    serverPool: (options) => {
      given.push({ ...options, redactor: undefined });
      return world.api;
    },
  };
  const run = (more: Partial<Parameters<typeof poolProgramInput>[0]> = {}) =>
    poolProgram(
      poolProgramInput({
        recipe: recipeText(),
        recipeSha256: sha256Hex(recipeText()),
        boot: BOOT,
        wanted: poolWantedText(BOOT, [{ name: "web-2", word: "new" }]),
        slots: newPoolSlots(BOOT),
        run: "r1",
        credential: JSON.stringify({ OPSCREW_CONTROLLER_HCLOUD_TOKEN: TOKEN }),
        firstBoot: { "web-2": FIRST_BOOT },
        ...more,
      }),
      [provider],
    );
  return { world, given, run };
}

describe("the pool program's input and output", () => {
  it("gives the provider the pool's own credential and says the file and what comes next", async () => {
    const { world, given, run } = setup();
    const asked = await run();
    expect(given).toEqual([
      {
        credentials: { OPSCREW_CONTROLLER_HCLOUD_TOKEN: TOKEN },
        app: "shop",
        environment: "prod",
        poolId: "0a1b2c3d4e5f",
        location: "nbg1",
        redactor: undefined,
      },
    ]);
    expect(asked).toEqual([
      `file slots 1 0 ${BOOT} ${NOON}`,
      expect.stringMatching(/^file web-2 asked r1 new - \d+ - 0$/),
      expect.stringMatching(/^file web-3 none /),
      expect.stringMatching(/^file w-2 none /),
      "file end",
      "again",
      "result ok",
    ]);
    const slots = asked.flatMap((line) => (line.startsWith("file ") ? [line.slice(5)] : []));
    const made = await run({ slots: `${slots.join("\n")}\n` });
    expect(world.took()).toEqual(["create web-2"]);
    expect(made).toContainEqual("note server-made Made a cpx22 in nbg1 for web-2.");
    expect(made.at(-1)).toBe("result ok");
  });

  it("tells a missing file from an empty one", async () => {
    const { world, run } = setup();
    world.server("web-2", { ready: true });
    for (const wanted of [undefined, ""]) {
      const said = await run({ wanted });
      expect(said.some((line) => line.startsWith("trouble wanted refused-state "))).toBe(true);
      expect(said.at(-1)).toBe("result refused");
    }
    const none = await run({ wanted: poolWantedText(BOOT, []) });
    expect(none.join("\n")).not.toContain("trouble wanted");
  });

  it("takes neither file of another start for this one's", async () => {
    const { world, run } = setup();
    world.server("web-2", { ready: true });
    const boot = BOOT.replace(/1$/, "2");
    const said = (await run({ boot })).join("\n");
    expect(said).toContain("trouble wanted refused-state ");
    expect(said).toContain("trouble record refused-state ");
    expect(said).toContain(`file slots 1 1 ${boot} ${NOON}\n`);
    // Without a name for this start, only files without one are its own.
    expect((await run({ boot: "-" })).join("\n")).toContain("trouble wanted refused-state ");
    const nameless = { wanted: poolWantedText("-", []), slots: newPoolSlots("-") };
    expect((await run({ boot: "-", ...nameless })).join("\n")).not.toContain("trouble ");
  });

  it("does nothing with a recipe that isn't the approved one", async () => {
    const { world, given, run } = setup();
    for (const more of [
      { recipe: recipeText({ ...RECIPE, location: "fsn1" }) },
      { recipeSha256: "0".repeat(64) },
      // Another pool's id would make it this one's program for that pool's servers.
      { recipe: recipeText({ ...RECIPE, poolId: "ffffffffffff" }) },
      ...[undefined, "", "web"].map((poolId) => {
        const without = recipeText({ ...RECIPE, poolId });
        return { recipe: without, recipeSha256: sha256Hex(without) };
      }),
      { recipe: "{}", recipeSha256: sha256Hex("{}") },
      { recipe: "", recipeSha256: sha256Hex("") },
    ]) {
      const said = await run(more);
      expect(said).toEqual([
        expect.stringMatching(/^trouble recipe recipe-changed /),
        "result refused",
      ]);
    }
    expect([given, world.calls]).toEqual([[], []]);
  });

  it("refuses a provider it doesn't have, and a credential it can't read", async () => {
    const { run } = setup();
    const other = recipeText({ ...RECIPE, provider: "elsewhere" });
    expect(await run({ recipe: other, recipeSha256: sha256Hex(other) })).toEqual([
      expect.stringMatching(/^trouble provider refused-state /),
      "result refused",
    ]);
    for (const credential of ["", "not json", '{"A":1}']) {
      expect(await run({ credential })).toEqual([
        expect.stringMatching(/^trouble credential refused-state /),
        "result refused",
      ]);
    }
  });

  it("never says a secret, whatever an answer has in it", async () => {
    const { world, run } = setup();
    const slots = `slots 1 0 ${BOOT} 1\nweb-2 asked r1 new - 1 - 0\nend\n`;
    for (const said of [TOKEN, FIRST_BOOT, Buffer.from(FIRST_BOOT).toString("base64")]) {
      world.failing.create = refusal(`refused\n${said}\nBearer ${TOKEN}`);
      const lines = await run({ slots });
      expect(world.took()).toEqual(["create web-2"]);
      expect(lines.find((line) => line.startsWith("trouble create:web-2"))).toContain("refused");
      const all = lines.join("\n");
      expect(all).not.toContain(TOKEN);
      expect(all).not.toContain(FIRST_BOOT.split("\n")[1]);
      expect(all).not.toContain(Buffer.from(FIRST_BOOT).toString("base64"));
    }
  });

  it("fails on input that was cut short, before it asks anyone", async () => {
    const { world } = setup();
    await expect(poolProgram("recipe e30=\n", [])).rejects.toThrow("cut short");
    expect(world.calls).toEqual([]);
  });
});
