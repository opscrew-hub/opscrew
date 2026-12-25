import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@opscrew/core/testing";
import type { GameConfigFormat } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { GAME_AGENT_HEAP } from "./game-agent";
import { renderGameAgentScript } from "./game-agent-script";

// The Docker agent has a small heap, so a file with very many settings must be refused rather than
// end it. This runs the agent's own script on files of up to 1 MiB, with a fifth less heap than the
// agent has, so that a run that needs a little more than usual doesn't fail by chance (#593).

/**
 * The agent's heap limit less a fifth, and the 1 MiB semi-space Node.js takes in a container as
 * small as the agent's: on a larger machine it takes up to 64 MiB, which hides what the agent lacks.
 */
const HEAP = [
  `--max-old-space-size=${Math.floor(Number(GAME_AGENT_HEAP.split("=")[1]) * 0.8)}`,
  "--max-semi-space-size=1",
];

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

/** The most escapes a file may hold. */
const ESCAPES = 65_536;
/** A file of the largest size with {@link ESCAPES} times `unit` between `head` and `tail`. */
const escapes = (unit: string, head: string, tail: string) => {
  const rest = SIZE - ESCAPES * unit.length - head.length - tail.length - 3;
  return `${head}${unit.repeat(ESCAPES)}€${"x".repeat(rest)}${tail}`;
};

/** `depth` levels of `open` and `close` around a 1, in an object with `z`. */
const nested = (open: string, close: string, depth: number) =>
  `{"z":1,"a":${open.repeat(depth)}1${close.repeat(depth)}}`;

/**
 * Per format: a field to set, files that hold too much, files the agent must take, and files that
 * are refused for another reason.
 */
const CASES: [GameConfigFormat, string, string[], string[], string[]?][] = [
  [
    "json",
    "/z",
    [
      ...[full("1,", '{"z":1,"b":[', "1]}"), full("{},", '{"z":1,"b":[', "1]}"), full("[],", "[")],
      ...[
        full(" ", '{"z":1', "}"),
        full("\t", '{"z":1,"b":', "1}"),
        full(" ", '{"z":1,"b":[', "1]}"),
      ],
      ...[full("\\n", '{"z":1,"b":"', '"}'), full('\\"', '{"', '":1,"z":1}')],
    ],
    [
      long((name, value) => `"${name}":"${value}",`, "{", '"z":1}'),
      ...["\\n", "\\u0416", '\\"'].flatMap((unit) => [
        escapes(unit, '{"z":1,"b":"', '"}'),
        escapes(unit, '{"', '":1,"z":1}'),
      ]),
      ...[full("/", '{"', '":1,"z":1}'), full("\n  ", '{"z":1', "}"), nested("[", "]", 190)],
    ],
    [
      ...[nested("[", "]", 2_000), nested('{"a":', "}", 2_000)],
      ...[nested("[", "]", 250_000), nested('{"a":', "}", 150_000)],
    ],
  ],
  [
    "ini",
    "/S/z",
    [full("\n", "[S]\nz=1\n"), full("a=\n", "[S]\nz=1\n"), full("[a]\n", "[S]\nz=1\n")],
    [
      long((name, value) => `${name}=${value}\n`, "[S]\nz=1\n"),
      long((name, value) => `${name}=${value}\n`, `[S]\nz=1\n[${"s".repeat(1_024)}]\n`),
      long((name, value) => `${name}=${value}\n`, `[S]\nz=1\n[€${"s".repeat(1_023)}]\n`),
    ],
    [`[S]\nz=1\n[${"s".repeat(5_000)}]\n${"a=1\n".repeat(3_900)}`],
  ],
  ["ini", "/S/O/z", [], [long((name, value) => `${name}="${value}",`, "[S]\nO=(", "z=1)\n")]],
  [
    "properties",
    "/z",
    [full("\n", "z=1\n"), full("a\n", "z=1\n"), full("\\\n", "z=1\n")].concat(
      ["\\u0041", "\\:", "\\\\", "\\n"].flatMap((unit) => [
        full(unit, "z=1\na="),
        full(unit, "z=1\n"),
      ]),
    ),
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
    [long((name, value) => `${name} ${value}\n`, "z 1\n"), escapes("\\n", 'z 1\na "', '"')],
  ],
  [
    "xml",
    "/s/@z",
    [full("<a/>", '<s z="1">', "</s>"), full('<a b=""/>', '<s z="1">', "</s>")],
    [
      long((name, value) => `<${name}>${value}</${name}>`, '<s z="1">', "</s>"),
      escapes("\\n", '<s z="1"><p a="', '"/></s>'),
      full("&amp;", '<s z="1"><a>', "</a></s>"),
      ...["A", "&#65;"].map((unit) => full(unit, '<s z="1"><p a="', '"/></s>')),
      ...["aA", "Pw"].map((unit) => full(unit, '<s z="1"><p a="', '"/></s>')),
    ],
  ],
  [
    "yaml",
    "/z",
    [
      ...[full("a:\n", "z: 1\n"), full("#\n", "z: 1\n")],
      ...["\\n", "\\u0041", '\\"'].map((unit) => full(unit, 'z: 1\na: "', '"')),
      full("''", "z: 1\na: '", "'"),
    ],
    [
      long((name, value) => `${name}: ${value}\n`, "z: 1\n"),
      ...["\\n", "\\u0416", '\\"'].map((unit) => escapes(unit, 'z: 1\na: "', '"')),
      escapes("''", "z: 1\na: '", "'"),
      full("1,", "z: 1\nb: [", "1]\n"),
      full("- 1\n", "z: 1\nb:\n"),
    ],
  ],
  [
    "armacfg",
    "/z",
    [full("a=1;", "z=1;\n"), full("class a{};", "z=1;\n"), full("//\n", "z=1;\n")].concat(
      full('""', 'z=1;\na="', '";'),
    ),
    [
      long((name, value) => `${name}=${value};\n`, "z=1;\n"),
      full("1,", "z=1;\nb[]={", "1};\n"),
      escapes('""', 'z=1;\na="', '";'),
    ],
  ],
  [
    "sii",
    "/z",
    [full("a:1\n", "z:1\n"), full("#\n", "z:1\n")],
    [long((name, value) => `${name}: ${value}\n`, "z:1\n"), escapes("\\n", 'z:1\na:"', '"')],
  ],
  [
    "toml",
    "/z",
    [full("[a]\n", "z=1\n"), full("[a.b.c.d.e.f.g.h.i.j.k]\n", "z=1\n")].concat(
      ["\\n", "\\u0041"].map((unit) => full(unit, 'z=1\na="', '"')),
    ),
    [
      long((name, value) => `${name} = "${value}"\n`, "z=1\n"),
      full("1,", "z=1\nb=[", "1]\n"),
    ].concat(["\\n", "\\u0416"].map((unit) => escapes(unit, 'z=1\na="', '"'))),
  ],
  [
    "lua",
    "/s/z",
    [full("a=1,", "s={z=1,", "}"), full("{},", "s={z=1,", "}"), full("1,", "s={z=1,", "}")].concat(
      ["\\n", "\\\\"].map((unit) => full(unit, 's={z=1,a="', '"}')),
    ),
    [long((name, value) => `${name}="${value}",\n`, "s={z=1,\n", "}\n")].concat(
      ["\\n", "\\\\"].map((unit) => escapes(unit, 's={z=1,a="', '"}')),
    ),
  ],
  [
    "unturned",
    "/z",
    [full("a\n", "z 1\n"), full("//\n", "z 1\n"), full("a\n{\n}\n", "z 1\n")].concat(
      full("{\n}\n", "z 1\nb\n[\n", "]\n"),
    ),
    [
      long((name, value) => `${name} ${value}\n`, "z 1\n"),
      ...[full("\n", "z 1\n"), full("x\n", "z 1\nb\n[\n", "]\n")],
      ...[escapes("\\n", "z 1\na ", "\n"), escapes('\\"', 'z 1\na "', '"\n')],
    ],
  ],
  [
    "miniyaml",
    "/z",
    [full("a:\n", "z: 1\n"), full("#\n", "z: 1\n")],
    [
      long((name, value) => `${name}: ${value}\n`, "z: 1\n"),
      ...[full("\n", "z: 1\n"), escapes("\\#", "z: 1\na: ", "\n")],
    ],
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
    async (format, pointer, over, fits, refused = []) => {
      const root = (await tempDir("opscrew-game-config-heap-")).replaceAll("\\", "/");
      mkdirSync(join(root, "data"));
      const files = [...over, ...fits, ...refused].map((text, index) => {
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
        [...HEAP, join(root, "agent.mjs"), root, join(root, "cases.json")],
        { env: system, encoding: "utf8", timeout: 60_000 },
      );
      expect(run.stdout.trim().split("\n")).toEqual([
        ...over.map((_, index) => `${format}-${index}.txt too-large`),
        ...fits.map((_, index) => `${format}-${over.length + index}.txt ok`),
        ...refused.map(
          (_, index) => `${format}-${over.length + fits.length + index}.txt unsupported-content`,
        ),
      ]);
      expect([run.status, run.stderr]).toEqual([0, ""]);
    },
    90_000,
  );
});
