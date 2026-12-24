import { readdirSync, readFileSync } from "node:fs";
import { expandFakeSecrets } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { isMap, isScalar, isSeq, type Node, type Pair, parseDocument } from "yaml";
import type { FieldValue, GameConfigField } from "./adapter";
import { formatGameConfigPointer } from "./pointer";
import { yamlAdapter } from "./yaml";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const utf8 = (text: string) => new TextEncoder().encode(text);

const fixture = (name: string): string =>
  expandFakeSecrets(readFileSync(new URL(`./__fixtures__/yaml/${name}`, import.meta.url), "utf8"));

const rw = { access: "read-write" } as const;
const string = (pointer: string): GameConfigField => ({
  pointer,
  ...rw,
  type: "string",
  maxLength: 256,
});
const integer = (pointer: string): GameConfigField => ({
  pointer,
  ...rw,
  type: "integer",
  min: -100000,
  max: 100000,
});
const number = (pointer: string): GameConfigField =>
  ({ ...integer(pointer), type: "number" }) as GameConfigField;
const flag = (pointer: string, text?: [string, string]): GameConfigField => ({
  pointer,
  ...rw,
  type: "boolean",
  ...(text ? { text } : {}),
});

function parsed(text: string) {
  const doc = yamlAdapter.parse(utf8(text));
  if ("code" in doc) throw new Error(`refused: ${doc.code} at ${doc.line}`);
  return doc;
}

/** What each pointer reads as: its value, or its state. */
const reads = (text: string, fields: readonly GameConfigField[]) =>
  yamlAdapter
    .read(parsed(text), fields)
    .map((read) => (read.state === "set" ? read.value : `<${read.state}>`));

function patch(text: string, field: GameConfigField, value: FieldValue) {
  const out = yamlAdapter.patch(parsed(text), new Map([[field.pointer, value]]), [field]);
  return "code" in out ? out : decode(out);
}

describe("each server's file", () => {
  it.each<[string, GameConfigField, FieldValue, FieldValue, string, string]>([
    [
      "spigot.yml",
      integer("/world-settings/default/mob-spawn-range"),
      8,
      6,
      "mob-spawn-range: 8",
      "mob-spawn-range: 6",
    ],
    [
      "spigot.yml",
      string("/messages/restart"),
      "Server isn't up",
      "It's back",
      "'Server isn''t up'",
      "'It''s back'",
    ],
    [
      "spigot.yml",
      string("/messages/server-full"),
      "The server is full!",
      "Full: try later",
      "The server is full!",
      "'Full: try later'",
    ],
    [
      "spigot.yml",
      number("/world-settings/default/merge-radius/item"),
      2.5,
      3,
      "item: 2.5",
      "item: 3",
    ],
    ["spigot.yml", flag("/commands/log"), true, false, "log: true", "log: false"],
    [
      "bukkit.yml",
      string("/settings/shutdown-message"),
      "Server closed",
      "Back soon",
      "Server closed",
      "Back soon",
    ],
    ["bukkit.yml", integer("/spawn-limits/monsters"), 70, 50, "monsters: 70", "monsters: 50"],
    [
      "paper-global.yml",
      number("/packet-limiter/all-packets/max-packet-rate"),
      500,
      450.5,
      "max-packet-rate: 500.0",
      "max-packet-rate: 450.5",
    ],
    [
      "paper-global.yml",
      string("/packet-limiter/overrides/minecraft:place_recipe/action"),
      "DROP",
      "KICK",
      "action: DROP",
      "action: KICK",
    ],
    [
      "paper-global.yml",
      integer("/collisions/max-pushed-entities"),
      -1,
      8,
      "entities: -1",
      "entities: 8",
    ],
    ["waterfall.yml", integer("/player_limit"), -1, 100, "player_limit: -1", "player_limit: 100"],
    [
      "waterfall.yml",
      string("/servers/lobby/motd"),
      "&1Just another Waterfall - Forced Host",
      "&2 Hi # all",
      "'&1Just another Waterfall - Forced Host'",
      "'&2 Hi # all'",
    ],
  ])("in %s, reads and patches only %o's value", (name, field, before, value, from, to) => {
    for (const text of [fixture(name), fixture(name).replace(/\n/g, "\r\n")]) {
      expect(reads(text, [field])).toEqual([before]);
      const after = patch(text, field, value);
      expect(text.split(from)).toHaveLength(2);
      expect(after).toBe(text.replace(from, () => to));
      expect(reads(after as string, [field])).toEqual([value]);
    }
  });

  it("keeps an address of only colons and a text that starts with a percent sign", () => {
    const text = fixture("scpsl.txt");
    const kept = ["/ipv6_bind_ip", "/pd_exit_message", "/ban_message", "/kick_message"];
    for (const pointer of kept) {
      expect(reads(text, [string(pointer)]), pointer).toEqual(["<invalid>"]);
      expect(patch(text, string(pointer), "x"), pointer).toEqual({ code: "unsupported-content" });
    }
    expect(reads(text, [string("/server_name"), flag("/idle_enabled")])).toEqual([
      "OpsCrew fixture server",
      true,
    ]);
    expect(patch(text, integer("/max_players"), 30)).toBe(text.replace(": 20\n", ": 30\n"));
    expect(patch(text, flag("/idle_enabled"), false)).toBe(
      text.replace("idle_enabled: true", "idle_enabled: false"),
    );
  });

  it("parses every fixture, and keeps what a value can't be placed in", () => {
    for (const name of readdirSync(new URL("./__fixtures__/yaml/", import.meta.url))) {
      expect("code" in yamlAdapter.parse(utf8(fixture(name))), name).toBe(false);
    }
    expect(
      reads(
        fixture("waterfall.yml"),
        ["/listeners", "/permissions/default", "/groups"].map(string),
      ),
    ).toEqual(Array(3).fill("<invalid>"));
    expect(reads(fixture("paper-global.yml"), [string("/messages/no-permission")])).toEqual([
      "<invalid>",
    ]);
  });
});

describe("what a file may hold", () => {
  it.each([
    ["a tab in indentation", "a:\n\tb: 1\n", 2],
    ["a tab after spaces", "a:\n  \tb: 1\n", 2],
    ["an anchor", "a: 1\nb: &x 1\n", 2],
    ["an alias", "a: 1\nb: *x\n", 2],
    ["a tag", "a: 1\nb: !!str 1\n", 2],
    ["an anchor in a list", "a:\n  - &x 1\n", 2],
    ["a tag in a flow list", "a: 1\nb: [!x 1]\n", 2],
    ["an alias in a flow mapping", "a: 1\nb: {c: *x}\n", 2],
    ["an anchor before a mapping", "a: &x\n  b: 1\n", 1],
    ["an anchored key", "a: 1\n&x b: 1\n", 2],
    ["a merge key", "a: 1\n<<: 1\n", 2],
    ["a quoted merge key", 'a: 1\n"<<": 1\n', 2],
    ["a merge key in a flow mapping", "a: 1\nb: {<<: 1}\n", 2],
    ["a complex key", "a: 1\n? b\n: 1\n", 2],
    ["a flow collection as a key", "a: 1\n[b]: 1\n", 2],
    ["a YAML directive", "%YAML 1.2\n---\na: 1\n", 1],
    ["a tag directive after a comment", "# x\n%TAG ! x\n---\na: 1\n", 2],
    ["a second document", "a: 1\n---\nb: 1\n", 2],
    ["a document's end", "a: 1\n...\n", 2],
    ["content after ---", "--- a: 1\n", 1],
    ["uneven children", "a:\n    b: 1\n  c: 1\n", 3],
    ["deeper children", "a:\n  b: 1\n    c: 1\n", 3],
    ["children of a scalar", "a: 1\n  b: 1\n", 2],
    ["a list deeper than its keys", "a:\n  - 1\n  b: 1\n", 3],
    ["a mapping on a key's line", "a: b: 1\n", 1],
    ["a list on a key's line", "a: - 1\n", 1],
    ["a text below its key and a comment", "a:\n  # x\n  y\n", 3],
    ["a line that is no key", "a: 1\nb\n", 2],
    ["text after a quoted value", "a: 1\nb: 'x' y\n", 2],
    ["a comment without a space", "a: 1\nb: 'x'#y\n", 2],
    ["an unclosed quote", "a: 1\nb: 'x\n", 2],
    ["an unknown escape", 'a: 1\nb: "\\q"\n', 2],
    ["an unclosed list", "a: 1\nb: [1, 2\n", 2],
    ["a reserved character", "a: 1\nb: @x\n", 2],
    ["a backtick", "a: 1\nb: `x`\n", 2],
    // A text that starts with % or is only :: is skipped, where it surely ends on its key's line.
    ["a percent sign first in a list", "a:\n  - %x\n", 2],
    ["a percent sign first in a flow list", "a: 1\nb: [%x]\n", 2],
    ["a percent sign first below its key", "a: 1\nb:\n  %x\n", 3],
    ["a percent sign first in a key", "a:\n  %b: 1\n", 2],
    ["a percent sign first with a line below", "a: 1\nb: %x\n  y\n", 3],
    ["a percent sign first with a key below", "a: 1\nb: %x\n  c: 1\n", 3],
    ["a percent sign first with a list below", "a: 1\nb: %x\n- c\n", 3],
    ["a percent sign first with a line after a comment", "a: 1\nb: %x # y\n\n  z\n", 4],
    ["a percent sign first and a key on the line", "a: 1\nb: %x: 1\n", 2],
    ["a percent sign first and a colon last", "a: 1\nb: %x:\n", 2],
    ["colons in a list", "a:\n  - ::\n", 2],
    ["colons in a flow list", "a: 1\nb: [::]\n", 2],
    ["colons below their key", "a: 1\nb:\n  ::\n", 3],
    ["colons with a line below", "a: 1\nb: ::\n  y\n", 3],
    ["colons and more", "a: 1\nb: :: 1\n", 2],
    ["other colons", "a: 1\nb: :::\n", 2],
    ["an address that ends in colons", "a: 1\nb: fe80::\n", 2],
    ["a control character", "a: 1\nb: \u0007\n", 2],
    ["a line end of YAML 1.1", "a: 1\nb: x\u0085c: 1\n", 2],
    ["another line end of YAML 1.1", "a: 1\n# x\u2028b: 1\n", 2],
    ["a byte order mark inside", "a: 1\nb: \ufeffx\n", 2],
    ["a lone carriage return", "a: 1\nb: x\rc: 1\n", 2],
    ["a root that is a list", "- 1\n", 1],
    ["a root that is a scalar", "x\n", 1],
    ["a block scalar's shallower line", "a: |\n    x\n  y\n", 3],
  ])("refuses %s", (_what, text, line) => {
    expect(yamlAdapter.parse(utf8(text))).toEqual({ code: "unsupported-content", line });
  });

  it("refuses nesting deeper than any file has", () => {
    const deep = Array.from({ length: 80 }, (_, depth) => `${" ".repeat(depth)}a:\n`).join("");
    expect(yamlAdapter.parse(utf8(deep))).toMatchObject({ code: "unsupported-content" });
    expect(yamlAdapter.parse(utf8(`a:\n  ${"- ".repeat(100000)}1\n`))).toMatchObject({
      code: "unsupported-content",
    });
    expect(yamlAdapter.parse(utf8(`a: ${"[".repeat(100000)}\n`))).toMatchObject({
      code: "unsupported-content",
    });
  });
});

describe("a value both versions of YAML agree on", () => {
  it.each([
    ...["yes", "No", "on", "OFF", "y", "true", "null", "~", "", "1", "01", "0x1F", "0o7", "1_000"],
    ...[
      "1.0",
      ".",
      ".5",
      "1.",
      "1e3",
      "12:30",
      "12:30:45",
      "-.inf",
      ".NaN",
      "2026-01-02",
      "=",
      "+5",
    ],
  ])("isn't text when it is a plain %s", (plain) => {
    const text = `a: ${plain}\n`;
    expect(reads(text, [string("/a")])).toEqual(["<invalid>"]);
    // Written as text, it is quoted.
    expect(patch("a: x\n", string("/a"), plain)).toBe(`a: '${plain}'\n`);
    expect(patch(text, string("/a"), "x")).toBe(plain === "" ? "a: x \n" : "a: x\n");
  });

  it.each([
    "01",
    "1_000",
    "0x1F",
    "1e3",
    "+5",
    "12:30",
    "1.",
    "'5'",
    '"5"',
    "-0",
    "9007199254740993",
  ])("isn't a number when it is %s", (plain) => {
    expect(reads(`a: ${plain}\n`, [integer("/a"), number("/a")])).toEqual(
      ["<invalid>", "<invalid>"].map((state, index) =>
        index === 1 && plain.length > 10 ? 9007199254740992 : state,
      ),
    );
  });

  it("is a boolean only without quotes, in the granted spelling", () => {
    expect(reads("a: 'true'\nb: yes\nc: allow\n", [flag("/a"), flag("/b")])).toEqual([
      "<invalid>",
      "<invalid>",
    ]);
    expect(reads("a: yes\n", [flag("/a", ["yes", "no"])])).toEqual([true]);
    expect(patch("a: yes\n", flag("/a", ["yes", "no"]), false)).toBe("a: no\n");
    expect(patch("a: yes\n", flag("/a", ["yes", "no # x"]), false)).toEqual({
      code: "invalid-value",
    });
  });

  it("isn't a number YAML 1.1 would read as text", () => {
    expect(patch("a: 1.5\n", number("/a"), 1e-7)).toEqual({ code: "invalid-value" });
    expect(patch("a: 1.5\n", number("/a"), 1e21)).toEqual({ code: "invalid-value" });
  });
});

describe("finding a key", () => {
  it("is ambiguous when it is repeated, by its text", () => {
    const text = "a: 1\n'a': 2\nb:\n  c: 1\nb:\n  c: 2\nd: 1\n";
    expect(reads(text, ["/a", "/b/c", "/b", "/d"].map(integer))).toEqual([
      ...Array(3).fill("<ambiguous>"),
      1,
    ]);
    expect(patch(text, integer("/a"), 3)).toEqual({ code: "ambiguous" });
  });

  it("reads quoted keys and keys with : and ~", () => {
    const text = "'it''s': 1\n\"a\\tb\": 2\nm:n: 3\n~x/y: 4\n";
    const pointers = [["it's"], ["a\tb"], ["m:n"], ["~x/y"]].map(formatGameConfigPointer);
    expect(reads(text, pointers.map(integer))).toEqual([1, 2, 3, 4]);
  });

  it.each([
    ["a: 1\n", "/b", "a: 1\nb: 5\n"],
    ["a: 1", "/b", "a: 1\nb: 5"],
    ["a: 1\r\n", "/b", "a: 1\r\nb: 5\r\n"],
    ["a:", "/b", "a:\nb: 5"],
    ["a:\n    c: 1 # x\n\nd: 2\n", "/a/b", "a:\n    c: 1 # x\n    b: 5\n\nd: 2\n"],
    // No value on one line there: before the first key.
    ["a:\n  # x\n  c:\n  - 1\n", "/a/b", "a:\n  # x\n  b: 5\n  c:\n  - 1\n"],
    ["a: 1\nc: |+\n  x\n\n", "/b", "a: 1\nb: 5\nc: |+\n  x\n\n"],
    ["a: 1\n", "/yes", "a: 1\n'yes': 5\n"],
  ])("adds a missing one to %j", (text, pointer, after) => {
    expect(reads(text, [integer(pointer)])).toEqual(["<missing>"]);
    expect(patch(text, integer(pointer), 5)).toBe(after);
  });

  it.each([
    ["a:\n", "/a/b", "<missing>"],
    ["a: 1\n", "/a/b", "<missing>"],
    ["a: 1\n", "/c/b", "<missing>"],
    ["", "/b", "<missing>"],
    ["a: {b: 1}\n", "/a/b", "<invalid>"],
    ["a:\n- b: 1\n", "/a/b", "<invalid>"],
    ["a:\n  b: 1\n", "/a", "<invalid>"],
  ])("has no place in %j for %s", (text, pointer, state) => {
    expect(reads(text, [integer(pointer)])).toEqual([state]);
    expect(patch(text, integer(pointer), 5)).toEqual({ code: "unsupported-content" });
  });

  it("fills a key without a value", () => {
    expect(reads("a:\nb: 1\n", [string("/a")])).toEqual(["<invalid>"]);
    expect(patch("a:\nb: 1\n", string("/a"), "x")).toBe("a: x\nb: 1\n");
    expect(patch("a:   # c\nb: 1\n", string("/a"), "x")).toBe("a: x   # c\nb: 1\n");
  });
});

/** Values that try to leave their quotes, their line or their type. */
const ATTACKS = [
  ...["x: y", "x:", "x #y", "#x", "- x", "? x", ": x", "&x", "*x", "!x", "!!str x", "| ", "|", ">"],
  ...["'", "''", "x' #", '"', 'x" #', "\\", 'x\\"', "\\n", "%x", "@x", "`x`", "{a: 1}", "[1]", "{"],
  ...[",", " x", "x ", "", "---", "...", "<<", "=", "~", "null", "yes", "1.0", "0", "x\u00a0"],
];

describe("breaking out of a value", () => {
  it.each(ATTACKS)("writes %j as nothing but its text", (value) => {
    for (const before of ["a: x\n", "a: 'x'\n", 'a: "x"\n', "a:\n", "b: 1\n"]) {
      for (const text of [`p:\n  ${before.replace("\n", " # c\n")}  z: 2\n`, `p:\n  ${before}`]) {
        const after = patch(text, string("/p/a"), value);
        if (typeof after !== "string") throw new Error(`refused: ${after.code}`);
        for (const version of ["1.1", "1.2"] as const) {
          const read = parseDocument(after, { version });
          expect(read.errors).toEqual([]);
          const was = parseDocument(text, { version }).toJS();
          expect(read.toJS()).toEqual({ ...was, p: { ...was.p, a: value } });
          expect(after.split("\n")).toHaveLength(
            text.split("\n").length + (/b:/.test(text) ? 1 : 0),
          );
        }
      }
    }
  });

  it.each(["x\ny", "x\ry", "x\ty", "\u0000", "x\u0085y", "x\u2028y", "\ufeffx", "\ud800"])(
    "refuses %j",
    (value) => {
      for (const text of ["a: x\n", "a: 'x'\n", 'a: "x"\n', "a:\n", "b: 1\n"]) {
        expect(patch(text, string("/a"), value)).toEqual({ code: "invalid-value" });
      }
    },
  );
});

// ---------------------------------------------------------------------------------------------
// The comparison with the `yaml` library.
// ---------------------------------------------------------------------------------------------

/** A seeded generator of numbers from 0 to 1 (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const PLAIN = [
  ...["x", "hello world", "true", "False", "yes", "no", "on", "null", "~", "0", "1", "-5", "007"],
  ...["1_000", "0x1f", "0o17", "1.5", "-0.25", "1.", ".5", "1e3", "12:30", "1:2:3", "2026-01-02"],
  ...["127.0.0.1", "1.20.4", "a:b", "http://x/y", "a#b", "-x", "?x", ":x", "=", "it's", 'a "b"'],
  ...[
    "<red>hi",
    "x - y",
    "a, b",
    "a [b]",
    "x\\y",
    "é ü",
    "$x",
    "/",
    ".inf",
    "+1",
    "n",
    "Off",
    "a  b",
  ],
];
const KEYS = [
  ...["a", "b", "c", "key-one", "key_two", "Three", "x y", "minecraft:chest", "1", "2.5", "true"],
  ...["no", "-k", "k#1", "'q'", '"r s"', "'t: u'", '"v\\"w"', "k.l", "~m", "null", "/x", "é"],
];

/** Writes random documents in every form the scanner knows, and some it doesn't. */
class Generator {
  constructor(readonly random: () => number) {}
  int(below: number): number {
    return Math.floor(this.random() * below);
  }
  chance(of: number): boolean {
    return this.random() < of;
  }
  pick<T>(from: readonly T[]): T {
    return from[this.int(from.length)] as T;
  }
  comment(): string {
    return this.chance(0.15) ? `${this.pick([" ", "  ", "\t"])}# ${this.pick(PLAIN)}` : "";
  }
  between(indent: string): string {
    if (this.chance(0.9)) return "";
    return this.pick(["\n", `${indent}# note: x\n`, "# left\n", "   \n", `${indent}  # deep\n`]);
  }
  quoted(): string {
    const text = this.pick(PLAIN);
    if (this.chance(0.5)) return `'${text.replace(/'/g, "''")}'`;
    const more = this.pick(["", "\\n", "\\t", "\\x41", "\\u00e9", "\\\\", "\\/", '\\"', "\\_"]);
    return `"${text.replace(/["\\]/g, "\\$&")}${more}"`;
  }
  flow(depth = 0): string {
    const scalar = () => (this.chance(0.3) ? this.quoted() : this.pick(["a", "1", "x y", "-2"]));
    const item = () => (depth < 2 && this.chance(0.2) ? this.flow(depth + 1) : scalar());
    const items = Array.from({ length: this.int(4) }, item);
    return this.chance(0.5)
      ? `[${items.join(this.pick([", ", ","]))}]`
      : `{${items.map((one, index) => `${this.pick(["k", "'l'"])}${index}: ${one}`.replace(/'(\d)/, "$1'")).join(", ")}}`;
  }
  /** What follows a key's `:` or a list's `-`, whose own lines are deeper than `indent`. */
  value(indent: string, depth: number, inList: boolean): string {
    const deeper = `${indent}${this.pick(["  ", " ", "    "])}`;
    const roll = this.random();
    if (!inList && roll < 0.05) {
      return ` ${this.pick(["::", "%nick has left", "%a% b", "%"])}${this.comment()}\n`;
    }
    if (roll < 0.4) return ` ${this.pick(PLAIN)}${this.comment()}\n`;
    if (roll < 0.55) return `${this.pick([" ", "   "])}${this.quoted()}${this.comment()}\n`;
    if (roll < 0.6) return `${this.comment()}\n`;
    if (roll < 0.65) return ` ${this.flow()}${this.comment()}\n`;
    if (roll < 0.7) {
      const head = this.pick(["|", ">", "|-", ">+", "|+"]);
      const lines = [this.pick(PLAIN), this.pick(["", "  more: x", "# no comment"]), "end"];
      return ` ${head}${this.comment()}\n${lines.map((line) => (line === "" ? "\n" : `${deeper}${line}\n`)).join("")}`;
    }
    if (roll < 0.73) return ` first line\n${deeper}second line\n`;
    if (roll < 0.75) return ` "first line\n${deeper}second"\n`;
    if (depth > 3) return " z\n";
    if (roll < 0.85) {
      const at = inList || this.chance(0.5) ? deeper : indent;
      return `${this.comment()}\n${this.list(at, depth + 1)}`;
    }
    return `${this.comment()}\n${this.mapping(deeper, depth + 1)}`;
  }
  list(indent: string, depth: number): string {
    let out = "";
    for (let left = 1 + this.int(3); left > 0; left--) {
      if (depth < 3 && this.chance(0.3)) {
        const inner = this.mapping(`${indent}  `, depth + 1);
        out += `${indent}- ${inner.slice(indent.length + 2)}`;
      } else {
        out += `${indent}-${this.value(indent, depth, true)}`;
      }
      out += this.between(indent);
    }
    return out;
  }
  mapping(indent: string, depth: number): string {
    const keys = [...KEYS].sort(() => this.random() - 0.5).slice(0, 1 + this.int(4));
    if (this.chance(0.03)) keys.push(keys[0] as string);
    return keys
      .map(
        (key) =>
          `${indent}${key}${this.pick([":", ":", ":", " :"])}${this.value(indent, depth, false)}`,
      )
      .map((entry, index) => (index === 0 ? entry : this.between(indent) + entry))
      .join("");
  }
  document(): string {
    let text = this.pick(["", "", "# head\n", "---\n", "# x\n---\n"]) + this.mapping("", 0);
    if (this.chance(0.2)) text = text.replace(/\n$/, "");
    if (this.chance(0.2)) text = text.replace(/\n/g, "\r\n");
    return text;
  }
  /** The document with one to three characters changed. */
  broken(text: string): string {
    const parts = [
      ...":-#'\"[]{},|>&*!%@?\t\n \\~",
      "  ",
      ": ",
      " #",
      "- ",
      "\n  ",
      "\n---\n",
      "<<: ",
    ];
    let out = text;
    for (let left = 1 + this.int(3); left > 0; left--) {
      const at = this.int(out.length + 1);
      out =
        out.slice(0, at) + (this.chance(0.7) ? this.pick(parts) : "") + out.slice(at + this.int(3));
    }
    return out;
  }
}

/** The texts this format keeps though YAML refuses them, written as ones that YAML reads. */
function withoutKept(text: string): string {
  let out = text.replace(/^([^#\n]*:[ ]+)::(?=[ \t]*(?:[ \t]#.*)?\r?$)/gm, "$1\u00d7\u00d7");
  for (;;) {
    const { errors } = parseDocument(out, { uniqueKeys: false, prettyErrors: false });
    const at = errors.find(({ code, pos }) => code === "BAD_SCALAR_START" && out[pos[0]] === "%");
    if (at === undefined) return out;
    out = `${out.slice(0, at.pos[0])}\u00d7${out.slice(at.pos[0] + 1)}`;
  }
}

type Leaf = { value: unknown; oneLine: boolean; escapedSlash: boolean };

/** Every key path of the document's mappings, as the library reads them in one version. */
function libraryReads(text: string, version: "1.1" | "1.2"): Map<string, Leaf[]> | undefined {
  const doc = parseDocument(text, { version, uniqueKeys: false, prettyErrors: false });
  if (doc.errors.length > 0) return undefined;
  const found = new Map<string, Leaf[]>();
  const walk = (node: Node | null, path: string[]) => {
    if (!isMap(node)) return;
    for (const { key, value } of node.items as Pair<Node, Node | null>[]) {
      if (!isScalar(key)) continue;
      const tokens = [...path, key.type === "PLAIN" ? (key.source ?? "") : String(key.value)];
      const pointer = formatGameConfigPointer(tokens);
      const raw = value?.range ? text.slice(value.range[0], value.range[1]) : "";
      const leaf: Leaf = {
        value: isScalar(value) ? value.value : isMap(value) || isSeq(value) ? node : null,
        oneLine: isScalar(value) && !/\n/.test(raw) && !/^[|>\u00d7]/.test(raw),
        escapedSlash: /^".*\\\//.test(raw),
      };
      // On the key's own line, which is where this format places a value.
      const keyEnd = key.range?.[1] ?? 0;
      const start = value?.range?.[0] ?? keyEnd;
      if (raw !== "" && text.slice(keyEnd, start).includes("\n")) leaf.oneLine = false;
      found.set(pointer, [...(found.get(pointer) ?? []), leaf]);
      if (isMap(value) && !value.flow) walk(value, tokens);
    }
  };
  walk(doc.contents, []);
  return found;
}

it("reads 5,000 random documents as the yaml library does in YAML 1.1 and 1.2, or refuses them", () => {
  const random = seeded(565);
  const make = new Generator(random);
  let whole = 0;
  let accepted = 0;
  for (let count = 0; count < 5000; count++) {
    const valid = count % 2 === 0;
    const text = valid ? make.document() : make.broken(make.document());
    const doc = yamlAdapter.parse(utf8(text));
    const known = withoutKept(text);
    const one = libraryReads(known, "1.1");
    const two = libraryReads(known, "1.2");
    const where = JSON.stringify(text);
    if ("code" in doc) {
      // Every document made whole is one the scanner takes.
      if (valid) expect(where, `refused at ${doc.line}`).toBe("");
      continue;
    }
    if (valid) whole++;
    accepted++;
    if (one === undefined || two === undefined) {
      expect(where, "the library refuses it").toBe("");
      continue;
    }
    expect([...one.keys()], where).toEqual([...two.keys()]);
    const types = [string, integer, number, flag] as const;
    for (const [pointer, leaves] of two) {
      const other = one.get(pointer) ?? [];
      if (pointer.split("/").length > 9) continue;
      const got = yamlAdapter.read(
        doc,
        types.map((type) => type(pointer)),
      );
      const at = `${pointer} in ${where}`;
      const parentRepeated = pointer
        .split("/")
        .some((_, index, all) => (two.get(all.slice(0, index).join("/"))?.length ?? 1) > 1);
      if (leaves.length > 1 || parentRepeated) {
        for (const read of got) expect(read.state, at).toBe("ambiguous");
        continue;
      }
      const [leaf] = leaves as [Leaf];
      for (const read of got) {
        if (read.state !== "set") {
          expect(read.state, at).toBe("invalid");
          continue;
        }
        // What it reads is what both versions read.
        expect([read.value, leaf.oneLine], at).toEqual([leaf.value, true]);
        expect(read.value, at).toEqual(other[0]?.value);
      }
      // And it reads all the text that both versions agree on,
      // but `=` and `<<`, a type of its own in YAML 1.1 that the library leaves out, and what is almost a time or number.
      const almost = /^(?:=|<<)$|^[-+]0[ob]|^\d{4}-\d\d?-\d\d?[Tt \t]/;
      const plainText = typeof leaf.value === "string" && !almost.test(leaf.value);
      if (leaf.oneLine && !leaf.escapedSlash && plainText) {
        if (typeof other[0]?.value === "string") expect(got[0]?.state, at).toBe("set");
      }
    }

    // One change, of a value there is or of a missing key, is the only one both versions see.
    const places = [...two.keys()].filter((pointer) => pointer.split("/").length < 9);
    const pointer = make.pick([...places, "/new", `${make.pick(["", ...places])}/new`]);
    const [field, value] = make.pick<[GameConfigField, FieldValue]>([
      [string(pointer), make.pick([...PLAIN, ...ATTACKS])],
      [integer(pointer), make.int(100)],
      [flag(pointer), make.chance(0.5)],
    ]);
    const out = yamlAdapter.patch(doc, new Map([[pointer, value]]), [field]);
    if ("code" in out) {
      expect(["unsupported-content", "ambiguous"], where).toContain(out.code);
      continue;
    }
    for (const [version, before] of [
      ["1.1", one],
      ["1.2", two],
    ] as const) {
      const after = libraryReads(withoutKept(decode(out)), version);
      const at = `${pointer} = ${JSON.stringify(value)} in ${where}`;
      expect(after?.get(pointer)?.[0]?.value, at).toEqual(value);
      const others = (read: Map<string, Leaf[]> | undefined) =>
        JSON.stringify(
          [...(read ?? [])]
            .filter(([key]) => key !== pointer)
            .map(([key, leaves]) => [
              key,
              leaves.map((leaf) => (isMap(leaf.value) ? "" : leaf.value)),
            ]),
        );
      expect(others(after), at).toBe(others(before));
    }
  }
  expect(whole).toBe(2500);
  // Broken ones are often still valid, or the comparison would show nothing.
  expect(accepted).toBeGreaterThan(2900);
}, 120_000);

it("scans a megabyte of anything quickly", () => {
  const size = 1024 * 1024 - 16;
  const units = ["a: 1\n", "a:\n", "- ", " ", "\n", "x", "#\n", "[", "a: [", "'", "''", '"', "\\"];
  for (const unit of [...units, "a: b\n b\n", " #", "  \n", "- a\n", "a: |\n", ":", "a:"]) {
    for (const head of ["", "a: ", "a: x", "a:\n  "]) {
      const text = head + unit.repeat(Math.floor(size / unit.length));
      const start = performance.now();
      const doc = yamlAdapter.parse(utf8(text));
      if (!("code" in doc)) yamlAdapter.read(doc, [string("/a"), string("/zz")]);
      expect(performance.now() - start, JSON.stringify([head, unit])).toBeLessThan(3000);
    }
  }
}, 120_000);
