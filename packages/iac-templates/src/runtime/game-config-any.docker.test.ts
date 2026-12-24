/**
 * Feature 089 (T8921 and T8922): any game's settings files through both agents, in containers.
 *
 * - One file of each format, in the shape of a real game's, with every setting of it granted as
 *   `opscrew game settings --allow-all` grants them (SC-8912): both agents read all of them, and
 *   write all that owners may change.
 * - Insurgency: Sandstorm's `Game.ini`, empty until someone fills it, and The Front's
 *   `ServerConfig_.ini`, which isn't there: a change adds the section, or the file, and a rollback
 *   takes it away again. Behind a folder that is a link, nothing is read or made.
 * - OpenRA's `settings.yaml`, empty or without the setting's top-level block: a change adds the block.
 *
 * It pulls the pinned images, so it runs only with OPSCREW_DOCKER_TESTS=1. It removes its
 * containers and temp folders, pass or fail, and the images it pulled.
 */
import { readFileSync } from "node:fs";
import { expandFakeSecrets } from "@opscrew/core/testing";
import {
  type GameConfigField,
  type GameConfigFormat,
  gameConfigPointerIssue,
} from "@opscrew/plan-schema";
import { GAME_CONFIG_ADAPTERS, isGameConfigRefusal, listGameConfig } from "@opscrew/server-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bytesOf,
  cleanUp,
  dockerRuntime,
  type GameFiles,
  namesIn,
  nativeRuntime,
  ownerOf,
  type Runner,
  type Runtime,
  sh,
  skipReason,
} from "./__fixtures__/game-config-containers";

const reason = skipReason();
if (reason) {
  console.warn(`[iac-templates] skipping any game's settings in containers (089): ${reason}`);
}

type Value = string | number | boolean;
interface Shape {
  readonly path: string;
  readonly format: GameConfigFormat;
  readonly text: string;
  readonly fields: readonly GameConfigField[];
}

/** One of server-agent's fixtures, with every setting a plan may grant. */
function shape(fixture: string, format: GameConfigFormat): Shape {
  const url = new URL(
    `../../../server-agent/src/game-config/__fixtures__/${fixture}`,
    import.meta.url,
  );
  const text = expandFakeSecrets(readFileSync(url, "utf8"));
  const adapter = GAME_CONFIG_ADAPTERS[format];
  const doc = adapter.parse(new TextEncoder().encode(text));
  if (isGameConfigRefusal(doc)) throw new Error(`${fixture}: ${doc.code}`);
  const values = listGameConfig(adapter, doc, { knownSecrets: [], redact: (one) => one });
  const fields = values.flatMap((value) => {
    if (value.state !== "listed") return [];
    const allowed = (access: "read" | "read-write") =>
      gameConfigPointerIssue(value.pointer, format, access) === undefined;
    if (!allowed("read")) return [];
    const access = value.writable && allowed("read-write") ? "read-write" : "read";
    return [{ ...value.field, access } as GameConfigField];
  });
  return { path: `any/${fixture.slice(fixture.lastIndexOf("/") + 1)}`, format, text, fields };
}

/** A plan grants at most eight typed files, so the formats are in two parts. */
const FIRST = [
  shape("json/armar-server.json", "json"),
  shape("ini/ark-game-user-settings.ini", "ini"),
  shape("properties/server.properties", "properties"),
  shape("keyvalue/plain.txt", "keyvalue"),
  shape("cvars/source.cfg", "cvars"),
  shape("xml/sdtdserver.xml", "xml"),
  shape("yaml/spigot.yml", "yaml"),
  shape("assignments/arma3.cfg", "armacfg"),
];
/** A setting in a block that OpenRA's file doesn't have. */
const NEW_BLOCK = "/Extra/Name";
const OPENRA_FILE = shape("blocks/openra.yaml", "miniyaml");
const OPENRA: Shape = {
  ...OPENRA_FILE,
  fields: [
    ...OPENRA_FILE.fields,
    { pointer: NEW_BLOCK, type: "string", maxLength: 64, access: "read-write" },
  ],
};
const SECOND = [
  shape("assignments/server_config.sii", "sii"),
  shape("assignments/velocity.toml", "toml"),
  shape("assignments/jc2.lua", "lua"),
  shape("blocks/unturned.txt", "unturned"),
  OPENRA,
];

const players = (pointer: string) => ({ pointer, type: "integer", min: 1, max: 100 });
const SANDSTORM = {
  path: "sandstorm/Game.ini",
  format: "ini",
  fields: [players("/~1Script~1Insurgency.INSMultiplayerMode/MinimumPlayers")],
};
const FRONT = {
  path: "front/ServerConfig_.ini",
  format: "ini",
  fields: [
    { pointer: "/BaseServerConfig/ServerName", type: "string", maxLength: 64 },
    players("/BaseServerConfig/MaxPlayers"),
  ],
};
const LINKED = { ...FRONT, path: "linked/ServerConfig_.ini" };

const gameFiles = (
  shapes: readonly Shape[],
  grants: readonly object[] = [],
  files: Readonly<Record<string, string>> = {},
): GameFiles => ({
  grants: [...shapes.map(({ path, format, fields }) => ({ path, format, fields })), ...grants],
  files: { ...Object.fromEntries(shapes.map(({ path, text }) => [path, text])), ...files },
});
const REST = gameFiles(SECOND, [SANDSTORM, FRONT, LINKED], {
  [SANDSTORM.path]: "",
  "front/notes.txt": "x",
});

/** A value of the field's type that isn't `value`. */
function other(field: GameConfigField, value: unknown): Value {
  if (field.type === "string") return "Other";
  if (field.type === "boolean") return value !== true;
  if (field.type === "integer") return value === 7 ? 8 : 7;
  return value === 0.5 ? 0.25 : 0.5;
}

/** `items` in parts of at most 50, the most one request names. */
const parts = <T>(items: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / 50) }, (_, at) =>
    items.slice(at * 50, (at + 1) * 50),
  );

interface Reply {
  readonly ok: boolean;
  readonly code?: string;
  readonly revision?: string;
  readonly fields?: readonly { readonly pointer: string; readonly state: string; value?: Value }[];
}

const RUNTIMES = [
  ["the Docker agent", dockerRuntime],
  ["the native agent", nativeRuntime],
] as const;

describe.skipIf(reason !== undefined).each(RUNTIMES)("any game through %s (089)", (_, make) => {
  /** Starts a runtime before the tests of a block, and gives what they ask it with. */
  function started(name: string, files: GameFiles) {
    const game = { replies: [] as string[] } as {
      rt: Runtime;
      runner: Runner;
      replies: string[];
      ask(op: string, file: string, more?: Record<string, unknown>): Promise<Reply>;
    };
    let id = 0;
    beforeAll(async () => {
      game.rt = make(name, files);
      game.runner = game.rt.runner();
      expect(await game.runner.next()).toMatchObject({ type: "hello" });
      game.ask = async (op, file, more = {}) => {
        const request = { requestId: `${op}-${++id}`, action: "config-edit", op, file, ...more };
        const reply = await game.runner.ask(request);
        game.replies.push(JSON.stringify(reply));
        return reply as unknown as Reply;
      };
    }, 600_000);
    afterAll(async () => {
      await game.runner?.close();
    });
    return game;
  }

  describe.each([
    ["first", FIRST, gameFiles(FIRST)],
    ["second", SECOND, REST],
  ] as const)("the %s formats", (name, shapes, files) => {
    const game = started(name, files);

    it.each(shapes)(
      "reads every setting of a $format file and writes all that owners may change",
      async ({ path, format, text, fields }) => {
        const file = `${game.rt.folder}/${path}`;
        const adapter = GAME_CONFIG_ADAPTERS[format];
        /** Every granted setting, by name, in as many requests as that takes. */
        const readAll = async () => {
          const replies: Reply[] = [];
          for (const part of parts(fields)) {
            const pointers = part.map(({ pointer }) => pointer);
            const reply = await game.ask("read", path, { pointers });
            expect(reply).toMatchObject({
              ok: true,
              fields: pointers.map((pointer) => ({ pointer })),
            });
            replies.push(reply);
          }
          expect(new Set(replies.map(({ revision }) => revision)).size).toBe(1);
          return {
            revision: replies[0]?.revision,
            values: new Map(
              replies.flatMap((one) => one.fields ?? []).map((one) => [one.pointer, one]),
            ),
          };
        };

        expect(fields.length).toBeGreaterThan(1);
        const before = await readAll();
        for (const { pointer, state } of before.values.values()) {
          // Only Unturned's and OpenRA's files have names whose value is left to the game.
          const states = ["unturned", "miniyaml"].includes(format) ? ["set", "missing"] : ["set"];
          expect(states, pointer).toContain(state);
        }

        const writable = fields.filter(({ access }) => access === "read-write");
        expect(writable.length).toBeGreaterThan(0);
        const wanted = new Map<string, Value>();
        let { revision } = before;
        let bytes = text;
        let last = { bytes, revision };
        for (const part of parts(writable)) {
          const set = Object.fromEntries(
            part.map((field) => [
              field.pointer,
              other(field, before.values.get(field.pointer)?.value),
            ]),
          );
          for (const [pointer, value] of Object.entries(set)) wanted.set(pointer, value);
          const reply = await game.ask("patch", path, { revision, set });
          expect(reply).toMatchObject({ ok: true, changed: Object.keys(set) });
          last = { bytes, revision };
          revision = reply.revision;
          // What the adapter gives for the same change: nothing else in the file differs.
          const doc = adapter.parse(new TextEncoder().encode(bytes));
          if (isGameConfigRefusal(doc)) throw new Error(doc.code);
          const out = adapter.patch(doc, new Map(Object.entries(set)), fields);
          if (isGameConfigRefusal(out)) throw new Error(out.code);
          bytes = new TextDecoder().decode(out);
          expect(bytesOf(game.rt.container, file)).toBe(bytes);
        }
        const after = await readAll();
        for (const [pointer, one] of before.values) {
          const value = wanted.get(pointer);
          expect(after.values.get(pointer)).toMatchObject(
            value === undefined ? one : { state: "set", value },
          );
        }
        expect(await game.ask("rollback", path, { revision })).toMatchObject({
          ok: true,
          revision: last.revision,
        });
        expect(bytesOf(game.rt.container, file)).toBe(last.bytes);
        expect(ownerOf(game.rt.container, file)).toBe(`${game.rt.owner}:644`);
      },
      120_000,
    );

    if (shapes === SECOND) {
      it("adds the section to an empty file, and takes it away again", async () => {
        const { container, folder } = game.rt;
        const pointer = SANDSTORM.fields[0]?.pointer ?? "";
        const read = await game.ask("read", SANDSTORM.path);
        expect(read).toMatchObject({ ok: true, fields: [{ pointer, state: "missing" }] });
        expect(read).not.toHaveProperty("fileMissing");
        const patch = await game.ask("patch", SANDSTORM.path, {
          revision: read.revision,
          set: { [pointer]: 4 },
        });
        expect(patch).toMatchObject({ ok: true, changed: [pointer] });
        expect(bytesOf(container, `${folder}/${SANDSTORM.path}`)).toBe(
          "[/Script/Insurgency.INSMultiplayerMode]\nMinimumPlayers=4\n",
        );
        const back = await game.ask("rollback", SANDSTORM.path, { revision: patch.revision });
        expect(back).toMatchObject({ ok: true, revision: read.revision });
        expect(bytesOf(container, `${folder}/${SANDSTORM.path}`)).toBe("");
      });

      it("adds the top-level block to OpenRA's file, empty or not, and takes it away again", async () => {
        const { container, folder } = game.rt;
        const file = `${folder}/${OPENRA.path}`;
        for (const [before, after] of [
          ["", "Extra:\n\tName: Friday night\n"],
          ["Game:\n    Scale: 1", "Game:\n    Scale: 1\n\nExtra:\n    Name: Friday night"],
        ] as const) {
          const encoded = Buffer.from(before).toString("base64");
          sh(container, "0", `printf %s '${encoded}' | base64 -d > ${file}`);
          const read = await game.ask("read", OPENRA.path, { pointers: [NEW_BLOCK] });
          expect(read).toMatchObject({ ok: true, fields: [{ state: "missing" }] });
          const patch = await game.ask("patch", OPENRA.path, {
            revision: read.revision,
            set: { [NEW_BLOCK]: "Friday night" },
          });
          expect(patch).toMatchObject({ ok: true, changed: [NEW_BLOCK] });
          expect(bytesOf(container, file)).toBe(after);
          expect(ownerOf(container, file)).toBe(`${game.rt.owner}:644`);
          const back = await game.ask("rollback", OPENRA.path, { revision: patch.revision });
          expect(back).toMatchObject({ ok: true, revision: read.revision });
          expect(bytesOf(container, file)).toBe(before);
        }
      });

      it("creates a file that isn't there, as the game's user, and removes it again", async () => {
        const { container, folder, owner, recovery } = game.rt;
        const set = { "/BaseServerConfig/ServerName": "Friday night" };
        const read = await game.ask("read", FRONT.path);
        expect(read).toMatchObject({
          ok: true,
          fileMissing: true,
          fields: [{ state: "missing" }, { state: "missing" }],
        });
        const patch = await game.ask("patch", FRONT.path, { revision: read.revision, set });
        expect(patch).toMatchObject({ ok: true, changed: Object.keys(set) });
        const file = `${folder}/${FRONT.path}`;
        expect(bytesOf(container, file)).toBe("[BaseServerConfig]\nServerName=Friday night\n");
        expect(ownerOf(container, file)).toBe(`${owner}:644`);
        expect(namesIn(container, `${folder}/front`)).toEqual(["ServerConfig_.ini", "notes.txt"]);
        const stale = await game.ask("patch", FRONT.path, { revision: read.revision, set });
        expect(stale).toMatchObject({ ok: false, code: "stale-revision" });
        const back = await game.ask("rollback", FRONT.path, { revision: patch.revision });
        expect(back).toMatchObject({ ok: true, revision: read.revision });
        expect(namesIn(container, `${folder}/front`)).toEqual(["notes.txt"]);
        expect(namesIn(container, recovery)).toEqual([]);
      });

      it("reads and makes nothing in a folder that is missing, or a link", async () => {
        const { container, folder, owner } = game.rt;
        const revision = `r1.${"0".repeat(64)}`;
        const set = { "/BaseServerConfig/ServerName": "x" };
        expect(await game.ask("read", LINKED.path)).toMatchObject({ code: "missing-folder" });
        sh(container, "0", `ln -s front ${folder}/linked && chown -h ${owner} ${folder}/linked`);
        expect(await game.ask("read", LINKED.path)).toMatchObject({ code: "path-escape" });
        expect(await game.ask("patch", LINKED.path, { revision, set })).toMatchObject({
          code: "path-escape",
        });
        expect(namesIn(container, `${folder}/front`)).toEqual(["notes.txt"]);
      });
    }

    it("puts no written value in an audit line", () => {
      const audit = sh(game.rt.container, "0", `cat ${game.rt.audit}`);
      expect(audit.split("\n").length).toBeGreaterThan(shapes.length);
      expect(audit).not.toMatch(/"(?:Other|Friday night)"/);
      for (const secret of game.rt.secrets) {
        for (const text of [audit, ...game.replies]) expect(text).not.toContain(secret);
      }
    });
  });
});

afterAll(cleanUp, 120_000);
