import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@opscrew/core/testing";
import type { GameConfigFormat } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { GAME_AGENT_HEAP } from "./game-agent";
import { renderGameAgentScript } from "./game-agent-script";

// The Docker agent has a small heap, so a file with very many settings must be refused rather than
// end it. This runs the agent's own script, with its own heap limit, on files of up to 1 MiB.

const SIZE = 1024 * 1024;
/** As many `unit`s as fit in a file of the largest size, between `head` and `tail`. */
const full = (unit: string, head = "", tail = "") =>
  head + unit.repeat(Math.floor((SIZE - head.length - tail.length) / unit.length)) + tail;
/**
 * `count` settings that fill a file of the largest size: just under the cap, which most formats
 * reach with an item for each name and each value. The `€` makes Node keep two bytes a character.
 */
const long = (
  unit: (name: string, value: string) => string,
  head = "",
  tail = "",
  count = 7_900,
): string => {
  const value = `€${"1".repeat(Math.floor((SIZE - 100) / count) - unit("a00000", "").length - 3)}`;
  const units = Array.from({ length: count }, (_, at) => unit(`a${at + 10_000}`, value));
  return head + units.join("") + tail;
};

/** Per format: a field to set, files that hold too much, and files the agent must take. */
const CASES: [GameConfigFormat, string, string[], string[]][] = [
  [
    "json",
    "/z",
    [full("1,", '{"z":1,"b":[', "1]}"), full("{},", '{"z":1,"b":[', "1]}"), full("[],", "[")],
    [long((name, value) => `"${name}":"${value}",`, "{", '"z":1}')],
  ],
  [
    "ini",
    "/S/z",
    [full("\n", "[S]\nz=1\n"), full("a=\n", "[S]\nz=1\n"), full("[a]\n", "[S]\nz=1\n")],
    [long((name, value) => `${name}=${value}\n`, "[S]\nz=1\n")],
  ],
  ["ini", "/S/O/z", [], [long((name, value) => `${name}="${value}",`, "[S]\nO=(", "z=1)\n")]],
  [
    "properties",
    "/z",
    [full("\n", "z=1\n"), full("a\n", "z=1\n"), full("\\\n", "z=1\n")],
    [long((name, value) => `${name}=${value}\n`, "z=1\n")],
  ],
  [
    "keyvalue",
    "/z",
    [full("\n", "z=1\n"), full("a=\n", "z=1\n")],
    [long((name, value) => `${name}=${value}\n`, "z=1\n")],
  ],
  [
    "cvars",
    "/z",
    [full("a\n", "z 1\n"), full("a;", "z 1\n"), full("say a b\n", "z 1\n"), full("a ", "z 1\n")],
    [long((name, value) => `${name} ${value}\n`, "z 1\n")],
  ],
  [
    "xml",
    "/s/@z",
    [full("<a/>", '<s z="1">', "</s>"), full('<a b=""/>', '<s z="1">', "</s>")],
    [
      long((name, value) => `<${name}>${value}</${name}>`, '<s z="1">', "</s>"),
      full("&amp;", '<s z="1"><a>', "</a></s>"),
    ],
  ],
  [
    "yaml",
    "/z",
    [full("a:\n", "z: 1\n"), full("#\n", "z: 1\n")],
    [
      long((name, value) => `${name}: ${value}\n`, "z: 1\n"),
      full("1,", "z: 1\nb: [", "1]\n"),
      full("- 1\n", "z: 1\nb:\n"),
    ],
  ],
  [
    "armacfg",
    "/z",
    [full("a=1;", "z=1;\n"), full("class a{};", "z=1;\n"), full("//\n", "z=1;\n")],
    [long((name, value) => `${name}=${value};\n`, "z=1;\n"), full("1,", "z=1;\nb[]={", "1};\n")],
  ],
  [
    "sii",
    "/z",
    [full("a:1\n", "z:1\n"), full("#\n", "z:1\n")],
    [long((name, value) => `${name}: ${value}\n`, "z:1\n")],
  ],
  [
    "toml",
    "/z",
    [full("[a]\n", "z=1\n"), full("[a.b.c.d.e.f.g.h.i.j.k]\n", "z=1\n")],
    [long((name, value) => `${name} = "${value}"\n`, "z=1\n"), full("1,", "z=1\nb=[", "1]\n")],
  ],
  [
    "lua",
    "/s/z",
    [full("a=1,", "s={z=1,", "}"), full("{},", "s={z=1,", "}"), full("1,", "s={z=1,", "}")],
    [long((name, value) => `${name}="${value}",\n`, "s={z=1,\n", "}\n")],
  ],
];

/** Reads and patches each file in argv's folder, printing one reply code or `ok` per line. */
const DRIVER = `
// The rest of the agent needs memory too: 6 MiB that stay in use.
globalThis.inUse = new Array(786_432).fill(0.5);
const [root, casesFile] = process.argv.slice(2);
const cases = JSON.parse(fs.readFileSync(casesFile, "utf8"));
for (const { file, format, pointer } of cases) {
  const editor = TYPED_CONFIG.createGameConfigEditor({
    entries: [{ path: file, format, fields: [{ pointer, access: "read-write", type: "integer", min: 0, max: 9 }] }],
    files: TYPED_CONFIG.nodeConfigFiles({ dataRoot: root + "/data", recoveryRoot: root + "/recovery" }),
    revisionKey: new Uint8Array(32).fill(7),
    checks: { knownSecrets: [], redact: (text) => text },
  });
  const ask = async (more) => (await editor.handle({ action: "config-edit", file, ...more }, { running: false })).reply;
  const read = await ask({ op: "read" });
  const patch = read.ok ? await ask({ op: "patch", revision: read.revision, set: { [pointer]: 2 } }) : read;
  fs.writeSync(1, file + " " + (patch.ok ? "ok" : patch.code) + "\\n");
}
`;

describe("the Docker agent's heap and its config adapters", () => {
  it.each(CASES)(
    "is enough for any %s file of up to 1 MiB",
    async (format, pointer, over, fits) => {
      const root = (await tempDir("opscrew-game-config-heap-")).replaceAll("\\", "/");
      mkdirSync(join(root, "data"));
      const files = [...over, ...fits].map((text, index) => {
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(SIZE);
        const file = `${format}-${index}.txt`;
        writeFileSync(join(root, "data", file), text);
        return { file, format, pointer };
      });
      writeFileSync(join(root, "cases.json"), JSON.stringify(files));
      const script = renderGameAgentScript({ typedConfigs: true });
      const main = script.indexOf("main().catch(");
      expect(main).toBeGreaterThan(-1);
      writeFileSync(join(root, "agent.mjs"), script.slice(0, main) + DRIVER);
      const system = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
      const run = spawnSync(
        process.execPath,
        [GAME_AGENT_HEAP, join(root, "agent.mjs"), root, join(root, "cases.json")],
        { env: system, encoding: "utf8", timeout: 60_000 },
      );
      expect(run.stdout.trim().split("\n")).toEqual([
        ...over.map((_, index) => `${format}-${index}.txt too-large`),
        ...fits.map((_, index) => `${format}-${over.length + index}.txt ok`),
      ]);
      expect([run.status, run.stderr]).toEqual([0, ""]);
    },
    90_000,
  );
});
