import { fakeSecret } from "@opscrew/core/testing";
import { GAME_RCON_NAME_ID_PARAM, GAME_RCON_NAME_ID_PATTERN } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GAME_CONTROL_REFUSAL_CODES, MODERATION_REFUSAL_CODES } from "../../game-controls/dispatch";
import { FakeSourceServer } from "../__fixtures__/fake-source";
import { answer, loginAccepted } from "../__fixtures__/source/packets";
import { RCON_LIMITS, type RconCheck } from "../adapter";
import { sourceAdapter } from "../source";
import {
  formatPlayerName,
  NAME_ID_PARAM,
  NAME_ID_PATTERN,
  type RconNameArgSpec,
  refusalMessage,
} from "./common";
import { type NameArgEntry, nameEntryId, resolveNameArg } from "./name-arg";

const PASSWORD = fakeSecret("generic-password", "name-arg-test").replace("-", "");
const redact = (text: string) => text.replaceAll(PASSWORD, "[REDACTED]");

/** Factorio-like bare-word spec (research.md R12: no spaces, no quotes, compared without case). */
const BARE_SPEC: RconNameArgSpec = {
  allowedPattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$",
  encode: { style: "bare" },
  compare: "case-insensitive",
};

/** Project Zomboid-like quoted spec with no escape (research.md R12: spaces kept, case+part). */
const QUOTED_NO_ESCAPE_SPEC: RconNameArgSpec = {
  allowedPattern: '^[^\\x00-\\x1F\\x7F"\\\\;]{1,64}$',
  encode: { style: "quoted", quote: '"' },
  compare: "case-insensitive-substring",
};

/** Quoted spec with backslash escapes for `\` and `"`, exact matching. */
const QUOTED_BACKSLASH_SPEC: RconNameArgSpec = {
  allowedPattern: "^[^\\x00-\\x1F\\x7F]{1,64}$",
  encode: {
    style: "quoted",
    quote: '"',
    escapes: [
      ["\\", "\\\\"],
      ['"', '\\"'],
    ],
  },
  compare: "exact",
};

/** Quoted spec with doubled-quote escaping (`""`), substring matching. */
const QUOTED_DOUBLED_SPEC: RconNameArgSpec = {
  allowedPattern: "^[^\\x00-\\x1F\\x7F\\\\]{1,64}$",
  encode: {
    style: "quoted",
    quote: '"',
    escapes: [['"', '""']],
  },
  compare: "substring",
};

/** Single-quoted spec with backslash escaping. */
const SINGLE_QUOTED_SPEC: RconNameArgSpec = {
  allowedPattern: "^[^\\x00-\\x1F\\x7F]{1,64}$",
  encode: {
    style: "quoted",
    quote: "'",
    escapes: [
      ["\\", "\\\\"],
      ["'", "\\'"],
    ],
  },
  compare: "exact",
};

const entriesOf = (...rawNames: string[]): NameArgEntry[] =>
  rawNames.map((rawName) => ({ id: nameEntryId(rawName), rawName }));

/** Simulates a bare-word whitespace-splitting game parser (e.g. Factorio `/kick <name> <reason>`). */
function splitBareCommand(line: string): string[] {
  return line.split(" ");
}

/**
 * Simulates a quote-preserving tokenizer with NO escapes (e.g. Project Zomboid's
 * `kickuser "<name>" -r "Kicked"`): keeps spaces inside `"..."` verbatim and splits outside.
 */
function tokenizeQuotedNoEscape(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && line[i] === " ") i += 1;
    if (i >= line.length) break;
    if (line[i] === '"') {
      i += 1;
      const start = i;
      while (i < line.length && line[i] !== '"') i += 1;
      if (i >= line.length) throw new Error("unterminated quote");
      tokens.push(line.slice(start, i));
      i += 1;
    } else {
      const start = i;
      while (i < line.length && line[i] !== " ") i += 1;
      tokens.push(line.slice(start, i));
    }
  }
  return tokens;
}

/** Simulates a backslash-escaped quoted tokenizer (supports `"` or `'`). */
function tokenizeQuotedBackslash(line: string, quote: '"' | "'"): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && line[i] === " ") i += 1;
    if (i >= line.length) break;
    if (line[i] === quote) {
      i += 1;
      let token = "";
      while (i < line.length && line[i] !== quote) {
        if (line[i] === "\\") {
          i += 1;
          if (i >= line.length) throw new Error("trailing backslash");
        }
        token += line[i];
        i += 1;
      }
      if (i >= line.length) throw new Error("unterminated quote");
      tokens.push(token);
      i += 1;
    } else {
      const start = i;
      while (i < line.length && line[i] !== " ") i += 1;
      tokens.push(line.slice(start, i));
    }
  }
  return tokens;
}

/** Simulates a doubled-quote (`""`) tokenizer. */
function tokenizeQuotedDoubled(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && line[i] === " ") i += 1;
    if (i >= line.length) break;
    if (line[i] === '"') {
      i += 1;
      let token = "";
      while (i < line.length) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            token += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        token += line[i];
        i += 1;
      }
      tokens.push(token);
    } else {
      const start = i;
      while (i < line.length && line[i] !== " ") i += 1;
      tokens.push(line.slice(start, i));
    }
  }
  return tokens;
}

describe("name-arg contracts and synthetic ids (T9123)", () => {
  it("keeps name-unsafe and name-shared in the control refusal code contracts and refusalMessage", () => {
    expect(MODERATION_REFUSAL_CODES).toContain("name-unsafe");
    expect(MODERATION_REFUSAL_CODES).toContain("name-shared");
    expect(GAME_CONTROL_REFUSAL_CODES).toContain("name-unsafe");
    expect(GAME_CONTROL_REFUSAL_CODES).toContain("name-shared");
    expect(refusalMessage("name-unsafe", "roster")).toContain("nothing was sent");
    expect(refusalMessage("name-unsafe", "ban list")).toContain("nothing was sent");
    expect(refusalMessage("name-shared", "roster")).toContain("nothing was sent");
    expect(refusalMessage("name-shared", "ban list")).toContain("nothing was sent");
  });

  it("matches plan-schema's 32-hex SHA-256 name id pattern and produces deterministic 32-hex ids", () => {
    expect(NAME_ID_PATTERN).toBe(GAME_RCON_NAME_ID_PATTERN);
    expect(NAME_ID_PARAM).toEqual(GAME_RCON_NAME_ID_PARAM);
    const id = nameEntryId("Alice");
    expect(id).toMatch(new RegExp(NAME_ID_PATTERN));
    expect(id).toBe("3bc51062973c458d5a6f2d8d64a02324");
    expect(nameEntryId("Alice")).not.toBe(nameEntryId("alice"));
  });
});

describe("resolveNameArg round-trip decoding (T9123)", () => {
  it("decodes bare-word lines back to the exact listed name", () => {
    for (const rawName of ["Alice", "bob_42", "Player.One-9", "a"]) {
      const res = resolveNameArg({
        spec: BARE_SPEC,
        entries: entriesOf(rawName, "OtherPlayer"),
        targetId: nameEntryId(rawName),
        expectedName: formatPlayerName(rawName, redact).name,
        redact,
        kind: "roster",
      });
      expect(res.ok, rawName).toBe(true);
      if (!res.ok) continue;
      const line = `/kick ${res.encoded} Kicked`;
      const tokens = splitBareCommand(line);
      expect(tokens).toEqual(["/kick", rawName, "Kicked"]);
    }
  });

  it("decodes quoted-no-escape lines (including spaces and leading/trailing spaces) back to the exact listed name", () => {
    for (const rawName of [
      "Alice",
      "John Doe",
      "  padded  ",
      "Player 'One'",
      "Hero #1",
      "user@home",
      "123abc",
    ]) {
      const res = resolveNameArg({
        spec: QUOTED_NO_ESCAPE_SPEC,
        entries: entriesOf(rawName, "Zed"),
        targetId: nameEntryId(rawName),
        expectedName: formatPlayerName(rawName, redact).name,
        redact,
        kind: "roster",
      });
      expect(res.ok, rawName).toBe(true);
      if (!res.ok) continue;
      const line = `kickuser ${res.encoded} -r "Kicked"`;
      const tokens = tokenizeQuotedNoEscape(line);
      expect(tokens).toEqual(["kickuser", rawName, "-r", "Kicked"]);
    }
  });

  it("decodes quoted lines with backslash escapes (quotes, backslashes, trailing backslash, spaces, semicolons) back to the exact listed name", () => {
    for (const rawName of [
      'Alice "Ace"',
      "a\\b",
      "trailing\\",
      'mix \\" and \\\\ and ; here',
      "two  spaces",
    ]) {
      const res = resolveNameArg({
        spec: QUOTED_BACKSLASH_SPEC,
        entries: entriesOf(rawName, "Other"),
        targetId: nameEntryId(rawName),
        kind: "roster",
      });
      expect(res.ok, rawName).toBe(true);
      if (!res.ok) continue;
      const line = `kick ${res.encoded} "Kicked"`;
      const tokens = tokenizeQuotedBackslash(line, '"');
      expect(tokens).toEqual(["kick", rawName, "Kicked"]);
    }
  });

  it("decodes quoted lines with doubled-quote escapes and single-quoted lines back to the exact listed name", () => {
    const doubledName = 'Alice "The Ace"';
    const doubled = resolveNameArg({
      spec: QUOTED_DOUBLED_SPEC,
      entries: entriesOf(doubledName, "Bob"),
      targetId: nameEntryId(doubledName),
      kind: "roster",
    });
    expect(doubled.ok).toBe(true);
    if (doubled.ok) {
      expect(tokenizeQuotedDoubled(`kick ${doubled.encoded} "Kicked"`)).toEqual([
        "kick",
        doubledName,
        "Kicked",
      ]);
    }

    const singleName = "O'Malley \\ Clan";
    const single = resolveNameArg({
      spec: SINGLE_QUOTED_SPEC,
      entries: entriesOf(singleName, "Bob"),
      targetId: nameEntryId(singleName),
      kind: "roster",
    });
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(tokenizeQuotedBackslash(`kick ${single.encoded} 'Kicked'`, "'")).toEqual([
        "kick",
        singleName,
        "Kicked",
      ]);
    }
  });
});

describe("resolveNameArg refusals (T9123)", () => {
  const unsafeNames: [string, string, RconNameArgSpec][] = [
    ["double quote in bare mode", 'Alice"Bob', BARE_SPEC],
    ["double quote in unescaped quoted mode", 'Alice "Ace"', QUOTED_NO_ESCAPE_SPEC],
    ["single quote in bare mode", "O'Malley", BARE_SPEC],
    ["semicolon in bare mode", "Alice;quit", BARE_SPEC],
    ["semicolon excluded by quoted pattern", "Alice;quit", QUOTED_NO_ESCAPE_SPEC],
    ["backslash in bare mode", "a\\b", BARE_SPEC],
    ["backslash in unescaped quoted mode", "a\\b", QUOTED_NO_ESCAPE_SPEC],
    ["trailing backslash in unescaped quoted mode", "Alice\\", QUOTED_NO_ESCAPE_SPEC],
    ["space in bare mode", "John Doe", BARE_SPEC],
    ["LF line break", "Alice\nBob", QUOTED_BACKSLASH_SPEC],
    ["CR line break", "Alice\rBob", QUOTED_BACKSLASH_SPEC],
    ["CRLF line break", "Alice\r\nBob", QUOTED_BACKSLASH_SPEC],
    ["Unicode line separator U+2028", "Alice\u2028Bob", QUOTED_BACKSLASH_SPEC],
    ["Unicode paragraph separator U+2029", "Alice\u2029Bob", QUOTED_BACKSLASH_SPEC],
    ["NUL byte", "Alice\0Bob", QUOTED_BACKSLASH_SPEC],
    ["tab control char", "Alice\tBob", QUOTED_BACKSLASH_SPEC],
    ["ANSI escape control char", "Alice\x1b[31mRed", QUOTED_BACKSLASH_SPEC],
    ["DEL control char", "Alice\x7f", QUOTED_BACKSLASH_SPEC],
    ["bidi RLO direction char U+202E", "Alice\u202EboB", QUOTED_BACKSLASH_SPEC],
    ["bidi isolate char U+2066", "Alice\u2066Bob", QUOTED_BACKSLASH_SPEC],
    ["RTL mark U+200F", "Alice\u200F", QUOTED_BACKSLASH_SPEC],
    ["Arabic letter mark U+061C", "Alice\u061C", QUOTED_BACKSLASH_SPEC],
    ["UTF-8 replacement char U+FFFD", "Alice\uFFFDBob", QUOTED_BACKSLASH_SPEC],
    ["lone high surrogate U+D800", "Alice\uD800Bob", QUOTED_BACKSLASH_SPEC],
    ["lone low surrogate U+DC00", "Alice\uDC00Bob", QUOTED_BACKSLASH_SPEC],
    ["reversed surrogate pair", "Alice\uDC00\uD800Bob", QUOTED_BACKSLASH_SPEC],
    ["IPv4 address", "203.0.113.4", QUOTED_BACKSLASH_SPEC],
    ["IPv4 address in bare mode", "192.0.2.1", BARE_SPEC],
    ["IPv4 address with port", "203.0.113.4:27015", QUOTED_BACKSLASH_SPEC],
    ["padded IPv4 address", " 203.0.113.4 ", QUOTED_NO_ESCAPE_SPEC],
    ["IPv6 loopback ::1", "::1", QUOTED_BACKSLASH_SPEC],
    ["IPv6 unspecified ::", "::", QUOTED_BACKSLASH_SPEC],
    ["IPv6 address", "2001:db8::1", QUOTED_BACKSLASH_SPEC],
    ["IPv4-mapped IPv6 address", "::ffff:192.0.2.1", QUOTED_BACKSLASH_SPEC],
    ["bracketed IPv6", "[::1]", QUOTED_BACKSLASH_SPEC],
    ["bracketed IPv6 with port", "[::1]:27015", QUOTED_BACKSLASH_SPEC],
    ["bracketed full IPv6 with port", "[2001:db8::1]:27015", QUOTED_BACKSLASH_SPEC],
    ["IPv6 with zone id", "fe80::1%eth0", QUOTED_BACKSLASH_SPEC],
    ["@a selector", "@a", QUOTED_BACKSLASH_SPEC],
    ["@s[type=player] selector", "@s[type=player]", QUOTED_BACKSLASH_SPEC],
    ["padded selector", " @p ", QUOTED_NO_ESCAPE_SPEC],
    ["wildcard *", "*", QUOTED_BACKSLASH_SPEC],
    ["wildcard ?", "?", QUOTED_BACKSLASH_SPEC],
    ["zero slot number", "0", BARE_SPEC],
    ["integer slot number", "42", BARE_SPEC],
    ["negative number", "-1", QUOTED_BACKSLASH_SPEC],
    ["SteamID64 number", "76561198000000000", QUOTED_NO_ESCAPE_SPEC],
    ["padded number", " 17 ", QUOTED_NO_ESCAPE_SPEC],
    ["#userid slot syntax", "#12", QUOTED_BACKSLASH_SPEC],
    ["hex literal", "0x1a", BARE_SPEC],
    ["UUID id", "550e8400-e29b-41d4-a716-446655440001", BARE_SPEC],
    ["32-hex GUID / hash id", "a1b2c3d4e5f60718293a4b5c6d7e8f90", BARE_SPEC],
    ["Steam2 id", "STEAM_0:1:123456", QUOTED_BACKSLASH_SPEC],
    ["Steam3 id", "[U:1:123456]", QUOTED_BACKSLASH_SPEC],
    ["empty name", "", QUOTED_BACKSLASH_SPEC],
    ["whitespace-only name", "   ", QUOTED_NO_ESCAPE_SPEC],
    ["overlong name (never cut)", "a".repeat(65), QUOTED_NO_ESCAPE_SPEC],
    ["overlong bare name (never cut)", "a".repeat(61), BARE_SPEC],
  ];

  it.each(unsafeNames)(
    "refuses %s as name-unsafe without modifying or cutting it",
    (_, rawName, spec) => {
      const res = resolveNameArg({
        spec,
        entries: entriesOf(rawName, "SafePlayer"),
        targetId: nameEntryId(rawName),
        kind: "roster",
      });
      expect(res).toEqual({ ok: false, code: "name-unsafe" });
    },
  );

  it("allows normal dotted/colon names and valid Unicode surrogate pairs when the dialect pattern permits them", () => {
    const unicodeSpec: RconNameArgSpec = {
      allowedPattern: "^.{1,64}$",
      encode: {
        style: "quoted",
        quote: '"',
        escapes: [
          ['"', '\\"'],
          ["\\", "\\\\"],
        ],
      },
      compare: "exact",
    };
    for (const okName of [
      "Player1",
      "a.b",
      "v1.2",
      "1.2.3",
      "999.1.2.3",
      "203.0.113.4:99999",
      "a:b",
      "foo::bar",
      "Hero😀",
    ]) {
      const res = resolveNameArg({
        spec: unicodeSpec,
        entries: entriesOf(okName, "Other"),
        targetId: nameEntryId(okName),
        kind: "roster",
      });
      expect(res.ok, okName).toBe(true);
    }
    // Even with `^.{1,64}$`, broken bytes (U+FFFD and lone surrogates) are always refused.
    for (const broken of ["Hero\uFFFD", "Hero\uD800", "Hero\uDC00", "Hero\uDC00\uD800"]) {
      expect(
        resolveNameArg({
          spec: unicodeSpec,
          entries: entriesOf(broken, "Other"),
          targetId: nameEntryId(broken),
          kind: "roster",
        }),
        broken,
      ).toEqual({ ok: false, code: "name-unsafe" });
    }
  });

  it("matches case-insensitive names in both lower and upper case (Greek sigma ς/σ and long s ſ/s)", () => {
    const ciSpec: RconNameArgSpec = {
      allowedPattern: "^.{1,64}$",
      encode: {
        style: "quoted",
        quote: '"',
        escapes: [
          ['"', '\\"'],
          ["\\", "\\\\"],
        ],
      },
      compare: "case-insensitive",
    };
    const ciSubSpec: RconNameArgSpec = { ...ciSpec, compare: "case-insensitive-substring" };
    const exactSpec: RconNameArgSpec = { ...ciSpec, compare: "exact" };

    // Greek final sigma (ς, U+03C2) and medial sigma (σ, U+03C3) differ in toLowerCase() but both uppercase to Σ.
    for (const [a, b] of [
      ["ας", "ασ"],
      ["ſam", "sam"],
    ] as const) {
      expect(
        resolveNameArg({
          spec: ciSpec,
          entries: entriesOf(a, b),
          targetId: nameEntryId(a),
          kind: "roster",
        }),
        `case-insensitive ${a} vs ${b}`,
      ).toEqual({ ok: false, code: "name-shared" });

      expect(
        resolveNameArg({
          spec: ciSubSpec,
          entries: entriesOf(a, `prefix-${b}-suffix`),
          targetId: nameEntryId(a),
          kind: "roster",
        }),
        `case-insensitive-substring ${a} in ${b}`,
      ).toEqual({ ok: false, code: "name-shared" });

      // Under exact comparison, distinct code points remain distinct.
      expect(
        resolveNameArg({
          spec: exactSpec,
          entries: entriesOf(a, b),
          targetId: nameEntryId(a),
          kind: "roster",
        }),
        `exact ${a} vs ${b}`,
      ).toMatchObject({ ok: true });
    }
  });

  it("enforces bare-word invariants even if a dialect writes an overly broad allowedPattern", () => {
    const looseBare: RconNameArgSpec = {
      allowedPattern: "^.{1,64}$",
      encode: { style: "bare" },
      compare: "exact",
    };
    for (const bad of ["two words", 'a"b', "a'b", "a;b", "a\\b", "a\nb", "42", "@a"]) {
      expect(
        resolveNameArg({
          spec: looseBare,
          entries: entriesOf(bad),
          targetId: nameEntryId(bad),
          kind: "roster",
        }),
      ).toEqual({ ok: false, code: "name-unsafe" });
    }
  });

  it("refuses unanchored allowedPattern, top-level alternation bypass, and custom rejectPatterns", () => {
    const unanchored: RconNameArgSpec = {
      allowedPattern: "[A-Za-z]+",
      encode: { style: "bare" },
      compare: "exact",
    };
    expect(
      resolveNameArg({
        spec: unanchored,
        entries: entriesOf("Alice"),
        targetId: nameEntryId("Alice"),
        kind: "roster",
      }),
    ).toEqual({ ok: false, code: "name-unsafe" });

    // Top-level alternation `^Alice|Bob$` must still be wrapped as `^(?:^Alice|Bob$)$`.
    const alternation: RconNameArgSpec = {
      allowedPattern: "^Alice|Bob$",
      encode: { style: "bare" },
      compare: "exact",
    };
    expect(
      resolveNameArg({
        spec: alternation,
        entries: entriesOf("AliceExtra"),
        targetId: nameEntryId("AliceExtra"),
        kind: "roster",
      }),
    ).toEqual({ ok: false, code: "name-unsafe" });

    const withReject: RconNameArgSpec = {
      ...BARE_SPEC,
      rejectPatterns: ["^(?:all|bots)$"],
    };
    expect(
      resolveNameArg({
        spec: withReject,
        entries: entriesOf("all"),
        targetId: nameEntryId("all"),
        kind: "roster",
      }),
    ).toEqual({ ok: false, code: "name-unsafe" });
  });

  it("refuses shared names across exact, case-insensitive, substring, and case-insensitive-substring rules", () => {
    // Two players with the exact same name -> name-shared in every comparison mode.
    for (const spec of [
      BARE_SPEC,
      QUOTED_NO_ESCAPE_SPEC,
      QUOTED_BACKSLASH_SPEC,
      QUOTED_DOUBLED_SPEC,
    ]) {
      expect(
        resolveNameArg({
          spec,
          entries: entriesOf("Alice", "Alice"),
          targetId: nameEntryId("Alice"),
          kind: "roster",
        }),
      ).toEqual({ ok: false, code: "name-shared" });
    }

    // Differing only by case: refused under case-insensitive and case-insensitive-substring, allowed under exact.
    expect(
      resolveNameArg({
        spec: BARE_SPEC,
        entries: entriesOf("Alice", "alice"),
        targetId: nameEntryId("Alice"),
        kind: "roster",
      }),
    ).toEqual({ ok: false, code: "name-shared" });
    expect(
      resolveNameArg({
        spec: QUOTED_NO_ESCAPE_SPEC,
        entries: entriesOf("Alice", "alice"),
        targetId: nameEntryId("Alice"),
        kind: "roster",
      }),
    ).toEqual({ ok: false, code: "name-shared" });
    expect(
      resolveNameArg({
        spec: QUOTED_BACKSLASH_SPEC,
        entries: entriesOf("Alice", "alice"),
        targetId: nameEntryId("Alice"),
        kind: "roster",
      }),
    ).toMatchObject({ ok: true, encoded: '"Alice"' });

    // A name that is part of another (`Al` vs `Alice`): refused under substring modes, allowed under exact/case-insensitive.
    expect(
      resolveNameArg({
        spec: QUOTED_DOUBLED_SPEC,
        entries: entriesOf("Al", "Alice"),
        targetId: nameEntryId("Al"),
        kind: "roster",
      }),
    ).toEqual({ ok: false, code: "name-shared" });
    expect(
      resolveNameArg({
        spec: QUOTED_NO_ESCAPE_SPEC,
        entries: entriesOf("al", "Alice"),
        targetId: nameEntryId("al"),
        kind: "roster",
      }),
    ).toEqual({ ok: false, code: "name-shared" });
    expect(
      resolveNameArg({
        spec: BARE_SPEC,
        entries: entriesOf("Al", "Alice"),
        targetId: nameEntryId("Al"),
        kind: "roster",
      }),
    ).toMatchObject({ ok: true, encoded: "Al" });

    // Longer name (`Alice`) when shorter (`Al`) is also online is unique even under substring mode.
    expect(
      resolveNameArg({
        spec: QUOTED_NO_ESCAPE_SPEC,
        entries: entriesOf("Al", "Alice"),
        targetId: nameEntryId("Alice"),
        kind: "roster",
      }),
    ).toMatchObject({ ok: true, encoded: '"Alice"' });
  });

  it("refuses missing entries (player-gone / ban-gone), changed display names (player-changed), and corrupt duplicate ids (ambiguous)", () => {
    expect(
      resolveNameArg({
        spec: BARE_SPEC,
        entries: entriesOf("Bob"),
        targetId: nameEntryId("Alice"),
        kind: "roster",
      }),
    ).toEqual({ ok: false, code: "player-gone" });

    expect(
      resolveNameArg({
        spec: BARE_SPEC,
        entries: entriesOf("Bob"),
        targetId: nameEntryId("Alice"),
        kind: "ban",
      }),
    ).toEqual({ ok: false, code: "ban-gone" });

    expect(
      resolveNameArg({
        spec: BARE_SPEC,
        entries: entriesOf("Alice"),
        targetId: nameEntryId("Alice"),
        expectedName: "DifferentName",
        redact,
        kind: "roster",
      }),
    ).toEqual({ ok: false, code: "player-changed" });

    expect(
      resolveNameArg({
        spec: BARE_SPEC,
        entries: [
          { id: "dup-id", rawName: "Alice" },
          { id: "dup-id", rawName: "Bob" },
        ],
        targetId: "dup-id",
        kind: "roster",
      }),
    ).toEqual({ ok: false, code: "ambiguous" });
  });
});

describe("resolveNameArg inside an RCON session: zero acting commands on every refusal (T9123)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends zero acting command packets for every refusal and exactly one for an allowed name", async () => {
    const cases: [string, RconNameArgSpec, string[], string, string][] = [
      ["quote", QUOTED_NO_ESCAPE_SPEC, ['Alice "Ace"'], 'Alice "Ace"', "name-unsafe"],
      ["semicolon", BARE_SPEC, ["Alice;quit"], "Alice;quit", "name-unsafe"],
      ["backslash", QUOTED_NO_ESCAPE_SPEC, ["Alice\\"], "Alice\\", "name-unsafe"],
      ["line break", QUOTED_BACKSLASH_SPEC, ["Alice\nBob"], "Alice\nBob", "name-unsafe"],
      ["selector", QUOTED_BACKSLASH_SPEC, ["@a"], "@a", "name-unsafe"],
      ["number", BARE_SPEC, ["42"], "42", "name-unsafe"],
      ["substring collision", QUOTED_NO_ESCAPE_SPEC, ["Al", "Alice"], "Al", "name-shared"],
      ["duplicate name", BARE_SPEC, ["Alice", "Alice"], "Alice", "name-shared"],
    ];

    for (const [label, spec, roster, chosenRaw, expectedCode] of cases) {
      const fake = new FakeSourceServer({
        login: () => [{ bytes: loginAccepted() }],
        command: (p) => [{ bytes: answer(p.id, roster.join("\n")) }],
      });
      const adapter = sourceAdapter({ connectTcp: fake.connectTcp, host: "app", port: 27015 });
      let encoded = "";
      const pending = adapter.runSession(
        [
          {
            command: "players",
            check: (): RconCheck => {
              const resolved = resolveNameArg({
                spec,
                entries: entriesOf(...roster),
                targetId: nameEntryId(chosenRaw),
                kind: "roster",
              });
              if (!resolved.ok) return { stop: true, code: resolved.code };
              encoded = resolved.encoded;
              return { stop: false };
            },
          },
          {
            get command() {
              return `kick ${encoded}`;
            },
          },
        ],
        { password: PASSWORD },
      );
      await vi.advanceTimersByTimeAsync(RCON_LIMITS.commandTimeoutMs);
      const results = await pending;
      // Only the roster read ran; ZERO acting commands were sent.
      expect(fake.commands, label).toBe(1);
      expect(
        fake.packets.filter((p) => p.type === 2 && p.body.startsWith("kick ")),
        label,
      ).toHaveLength(0);
      expect(results[1], label).toEqual({ receipt: "none", code: expectedCode });
    }

    // Valid name: reads roster, then sends exactly one acting command with the encoded name.
    const okFake = new FakeSourceServer({
      login: () => [{ bytes: loginAccepted() }],
      command: (p) => [{ bytes: answer(p.id, p.body === "players" ? "John Doe" : "kicked") }],
    });
    const okAdapter = sourceAdapter({ connectTcp: okFake.connectTcp, host: "app", port: 27015 });
    let encoded = "";
    const okPending = okAdapter.runSession(
      [
        {
          command: "players",
          check: (): RconCheck => {
            const resolved = resolveNameArg({
              spec: QUOTED_NO_ESCAPE_SPEC,
              entries: entriesOf("John Doe", "Zed"),
              targetId: nameEntryId("John Doe"),
              kind: "roster",
            });
            if (!resolved.ok) return { stop: true, code: resolved.code };
            encoded = resolved.encoded;
            return { stop: false };
          },
        },
        {
          get command() {
            return `kickuser ${encoded} -r "Kicked"`;
          },
        },
      ],
      { password: PASSWORD },
    );
    await vi.advanceTimersByTimeAsync(RCON_LIMITS.commandTimeoutMs);
    const okResults = await okPending;
    expect(okFake.commands).toBe(2);
    expect(okFake.packets.filter((p) => p.type === 2).map((p) => p.body)).toEqual([
      "players",
      'kickuser "John Doe" -r "Kicked"',
    ]);
    expect(okResults[1]).toEqual({ receipt: "answered", answer: "kicked" });
  });
});
